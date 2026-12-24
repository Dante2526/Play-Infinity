/**
 * hqLibrary.ts — biblioteca HQ própria (upload do admin).
 *
 * Arquivos enviados pelo painel (CBZ/ZIP nativo; CBR/PDF via ferramenta
 * do servidor quando existir) são extraídos UMA vez pra
 * data/hq-library/chapters/<uuid>/ (páginas numeradas + metadata.json).
 * É armazenamento permanente e SEPARADO do cache de páginas upstream
 * (data/hq-cache, LRU): nada aqui é podado por cache, deploy preserva
 * (data/ é compartilhado entre releases) e snapshot/Drive exclui data/
 * — ou seja, página enviada nunca entra no snapshot de código.
 * Backup de verdade é copiar data/hq-library/ da VPS.
 *
 * Segurança da ingestão (arquivo é do admin, mas arquivo pode vir de
 * qualquer lugar): teto de upload/extraído/páginas/página, razão de
 * compressão, CRC do ZIP, nome de entrada nunca vira caminho (página
 * é renumerada), symlink/criptografado/método exótico rejeitados,
 * imagem só com magic bytes conferindo a extensão, SVG fora.
 * Leitura segue o mesmo gate/ticket das outras fontes (hqRoutes).
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { execFile } from "child_process";
import { promisify } from "util";
import type { HqChapterInternal, HqImage, HqItem, HqSeries } from "./hqNow";
import { HqUnavailableError } from "./hqNow";

const execFileAsync = promisify(execFile);

export class HqLibraryError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "HQ_LIBRARY_INVALID") {
    super(message);
    this.name = "HqLibraryError";
    this.status = status;
    this.code = code;
  }
}

export interface HqLibraryPageMeta {
  file: string;
  contentType: string;
  bytes: number;
  sha256: string;
}

export interface HqLibraryChapterMeta {
  version: 1;
  id: string; // uuid (sem prefixo; id público é local:<uuid>)
  seriesSlug: string;
  seriesName: string;
  kind: "comics" | "manga";
  publisherName: string | null;
  synopsis: string | null;
  status: string | null;
  chapterName: string;
  number: number | null;
  order: number;
  collectionKey: string | null;
  format: string;
  originalName: string;
  uploadedAt: string;
  uploadedBy: string | null;
  totalBytes: number;
  pages: HqLibraryPageMeta[];
}

export interface HqLibraryUploadInput {
  seriesName: string;
  kind?: "comics" | "manga";
  publisherName?: string | null;
  synopsis?: string | null;
  status?: string | null;
  chapterName?: string;
  number?: number | null;
  order?: number | null;
  collectionKey?: string | null;
  originalName: string;
  uploadedBy?: string | null;
}

export interface HqLibraryDeps {
  rootDir?: string;
  maxUploadBytes?: number;
  maxExtractedBytes?: number;
  maxPages?: number;
  maxPageBytes?: number;
  maxLibraryBytes?: number;
  /** Ferramentas externas (CBR/PDF); null desliga, undefined = PATH. */
  unrarBin?: string | null;
  sevenZipBin?: string | null;
  pdftoppmBin?: string | null;
  extractTimeoutMs?: number;
}

const MB = 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HQ_LIBRARY_SERIES_PREFIX = "local:";
export const HQ_LIBRARY_CHAPTER_PREFIX = "local:";

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function slugifyHqLibrary(raw: unknown): string {
  const slug = String(raw ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120)
    .replace(/-+$/g, "");
  return slug || "sem-titulo";
}

function cleanText(raw: unknown, max: number): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
}

// ---------------------------------------------------------------------
// Imagens: magic bytes mandam, extensão só confirma.
// ---------------------------------------------------------------------

const IMAGE_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
};

export function sniffHqImage(buffer: Buffer): { ext: string; contentType: string } | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: "jpg", contentType: "image/jpeg" };
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { ext: "png", contentType: "image/png" };
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return { ext: "webp", contentType: "image/webp" };
  }
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.toString("ascii", 0, 6))) {
    return { ext: "gif", contentType: "image/gif" };
  }
  if (buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp" && /^(avif|avis)/.test(buffer.toString("ascii", 8, 12))) {
    return { ext: "avif", contentType: "image/avif" };
  }
  return null;
}

// ---------------------------------------------------------------------
// ZIP/CBZ: parser próprio do diretório central (sem dependência nova).
// Nome da entrada NUNCA vira caminho em disco — só ordena a página.
// ---------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

export function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  externalAttrs: number;
}

function parseZipEntries(buffer: Buffer): ZipEntry[] {
  // End of central directory: procura de trás pra frente (comentário ≤64k).
  let eocd = -1;
  const min = Math.max(0, buffer.length - 22 - 65536);
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new HqLibraryError("Arquivo não é um CBZ/ZIP válido.");
  const total = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (total === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new HqLibraryError("CBZ em formato ZIP64 não é suportado — recompacte como ZIP comum.");
  }
  if (centralOffset + centralSize > buffer.length) {
    throw new HqLibraryError("CBZ/ZIP corrompido (diretório central fora do arquivo).");
  }
  const entries: ZipEntry[] = [];
  let offset = centralOffset;
  for (let i = 0; i < total; i += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new HqLibraryError("CBZ/ZIP corrompido (entrada do diretório inválida).");
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const externalAttrs = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) throw new HqLibraryError("CBZ/ZIP corrompido (nome truncado).");
    const name = buffer.toString("utf8", nameStart, nameEnd);
    entries.push({ name, method, flags, crc, compressedSize, size, localOffset, externalAttrs });
    offset = nameEnd + extraLength + commentLength;
  }
  return entries;
}

function isSafeEntryName(name: string): boolean {
  if (!name || name.includes("\0")) return false;
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return false;
  return !normalized.split("/").some((part) => part === "..");
}

interface ExtractedPage {
  sourceName: string;
  buffer: Buffer;
  ext: string;
  contentType: string;
}

export interface HqLibraryLimits {
  maxExtractedBytes: number;
  maxPages: number;
  maxPageBytes: number;
}

function acceptPages(
  candidates: { sourceName: string; buffer: Buffer }[],
  limits: HqLibraryLimits,
): ExtractedPage[] {
  const pages: ExtractedPage[] = [];
  let total = 0;
  for (const candidate of candidates) {
    const sniffed = sniffHqImage(candidate.buffer);
    if (!sniffed) continue;
    if (candidate.buffer.length > limits.maxPageBytes) {
      throw new HqLibraryError(
        `Página "${candidate.sourceName}" passa do teto de ${Math.round(limits.maxPageBytes / MB)} MB.`,
        413,
        "HQ_LIBRARY_TOO_LARGE",
      );
    }
    total += candidate.buffer.length;
    if (total > limits.maxExtractedBytes) {
      throw new HqLibraryError("Capítulo extraído passa do teto de tamanho.", 413, "HQ_LIBRARY_TOO_LARGE");
    }
    pages.push({ sourceName: candidate.sourceName, buffer: candidate.buffer, ...sniffed });
    if (pages.length > limits.maxPages) {
      throw new HqLibraryError(`Capítulo passa do teto de ${limits.maxPages} páginas.`, 413, "HQ_LIBRARY_TOO_LARGE");
    }
  }
  pages.sort((a, b) => naturalCompare(a.sourceName, b.sourceName));
  if (!pages.length) {
    throw new HqLibraryError("Nenhuma página de imagem legível (JPG/PNG/WebP/GIF/AVIF) no arquivo.");
  }
  return pages;
}

function extractZipPages(buffer: Buffer, limits: HqLibraryLimits): ExtractedPage[] {
  const entries = parseZipEntries(buffer);
  if (entries.length > limits.maxPages + 200) {
    throw new HqLibraryError("Arquivo com entradas demais.", 413, "HQ_LIBRARY_TOO_LARGE");
  }
  const candidates: { sourceName: string; buffer: Buffer }[] = [];
  let declaredTotal = 0;
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, "/");
    if (name.endsWith("/")) continue;
    if (!isSafeEntryName(entry.name)) {
      throw new HqLibraryError(`Entrada insegura no arquivo: "${entry.name}".`);
    }
    // Symlink unix (tipo 0o120000 nos attrs externos) nunca entra.
    if (((entry.externalAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new HqLibraryError(`Entrada é link simbólico e foi recusada: "${entry.name}".`);
    }
    const base = name.split("/").pop() || "";
    if (base.startsWith(".") || name.startsWith("__MACOSX/")) continue;
    const ext = (base.split(".").pop() || "").toLowerCase();
    if (!IMAGE_TYPES[ext]) continue;
    if (entry.flags & 0x1) throw new HqLibraryError("CBZ com senha não é suportado.");
    if (entry.method !== 0 && entry.method !== 8) {
      throw new HqLibraryError(`Método de compressão não suportado na página "${entry.name}".`);
    }
    if (entry.size > limits.maxPageBytes) {
      throw new HqLibraryError(`Página "${entry.name}" passa do teto de tamanho.`, 413, "HQ_LIBRARY_TOO_LARGE");
    }
    declaredTotal += entry.size;
    if (declaredTotal > limits.maxExtractedBytes) {
      throw new HqLibraryError("Capítulo extraído passa do teto de tamanho (zip bomb?).", 413, "HQ_LIBRARY_TOO_LARGE");
    }
    if (entry.compressedSize > 0 && entry.size / entry.compressedSize > 200) {
      throw new HqLibraryError("Razão de compressão suspeita (zip bomb?).", 413, "HQ_LIBRARY_TOO_LARGE");
    }
    const local = entry.localOffset;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
      throw new HqLibraryError("CBZ/ZIP corrompido (cabeçalho local inválido).");
    }
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtraLength = buffer.readUInt16LE(local + 28);
    const dataStart = local + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buffer.length) throw new HqLibraryError("CBZ/ZIP corrompido (dados truncados).");
    const compressed = buffer.subarray(dataStart, dataEnd);
    let data: Buffer;
    try {
      data =
        entry.method === 0
          ? Buffer.from(compressed)
          : zlib.inflateRawSync(compressed, { maxOutputLength: limits.maxPageBytes + 1 });
    } catch {
      throw new HqLibraryError(`Não consegui descompactar a página "${entry.name}".`);
    }
    if (data.length !== entry.size) throw new HqLibraryError(`Página "${entry.name}" com tamanho divergente.`);
    if (crc32(data) !== entry.crc) throw new HqLibraryError(`Página "${entry.name}" falhou no CRC (arquivo corrompido).`);
    candidates.push({ sourceName: name, buffer: data });
  }
  return acceptPages(candidates, limits);
}

// ---------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------

export class HqLibraryService {
  private rootDir: string;
  private chaptersDir: string;
  private tmpDir: string;
  private maxUploadBytes: number;
  private limits: HqLibraryLimits;
  private maxLibraryBytes: number;
  private unrarBin: string | null | undefined;
  private sevenZipBin: string | null | undefined;
  private pdftoppmBin: string | null | undefined;
  private extractTimeoutMs: number;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(deps: HqLibraryDeps = {}) {
    this.rootDir =
      deps.rootDir || process.env.HQ_LIBRARY_DIR || path.join(process.cwd(), "data", "hq-library");
    this.chaptersDir = path.join(this.rootDir, "chapters");
    this.tmpDir = path.join(this.rootDir, ".tmp");
    this.maxUploadBytes = deps.maxUploadBytes ?? envInt("HQ_LIBRARY_MAX_UPLOAD_BYTES", 100 * MB);
    this.limits = {
      maxExtractedBytes: deps.maxExtractedBytes ?? envInt("HQ_LIBRARY_MAX_EXTRACTED_BYTES", 200 * MB),
      maxPages: deps.maxPages ?? envInt("HQ_LIBRARY_MAX_PAGES", 600),
      maxPageBytes: deps.maxPageBytes ?? envInt("HQ_LIBRARY_MAX_PAGE_BYTES", 8 * MB),
    };
    this.maxLibraryBytes = deps.maxLibraryBytes ?? envInt("HQ_LIBRARY_MAX_BYTES", 5 * 1024 * MB);
    this.unrarBin = deps.unrarBin;
    this.sevenZipBin = deps.sevenZipBin;
    this.pdftoppmBin = deps.pdftoppmBin;
    this.extractTimeoutMs = deps.extractTimeoutMs ?? envInt("HQ_LIBRARY_EXTRACT_TIMEOUT_MS", 120000);
  }

  /** Pasta temporária da biblioteca (upload em streaming do admin). */
  async uploadTempDir(): Promise<string> {
    await fs.promises.mkdir(this.tmpDir, { recursive: true });
    return fs.promises.mkdtemp(path.join(this.tmpDir, "upload-"));
  }

  get limitsPublic() {
    return {
      maxUploadBytes: this.maxUploadBytes,
      maxExtractedBytes: this.limits.maxExtractedBytes,
      maxPages: this.limits.maxPages,
      maxPageBytes: this.limits.maxPageBytes,
      maxLibraryBytes: this.maxLibraryBytes,
    };
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(async () => {
      // Lock em disco: PM2 tem 2 workers; extração é 1 por vez no total.
      await fs.promises.mkdir(this.rootDir, { recursive: true });
      const lockDir = path.join(this.rootDir, ".ingest-lock");
      const deadline = Date.now() + 180000;
      for (;;) {
        try {
          await fs.promises.mkdir(lockDir);
          break;
        } catch (err: any) {
          if (err?.code !== "EEXIST") throw err;
          const stat = await fs.promises.stat(lockDir).catch(() => null);
          if (stat && Date.now() - stat.mtimeMs > 10 * 60 * 1000) {
            await fs.promises.rm(lockDir, { recursive: true, force: true });
            continue;
          }
          if (Date.now() > deadline) {
            throw new HqLibraryError("Outra ingestão está em andamento. Tente de novo em instantes.", 503, "HQ_LIBRARY_BUSY");
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      try {
        return await fn();
      } finally {
        await fs.promises.rm(lockDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private readMeta(dirName: string): HqLibraryChapterMeta | null {
    if (!UUID_PATTERN.test(dirName)) return null;
    try {
      const raw = fs.readFileSync(path.join(this.chaptersDir, dirName, "metadata.json"), "utf8");
      const meta = JSON.parse(raw) as HqLibraryChapterMeta;
      if (!meta || meta.version !== 1 || meta.id !== dirName || !Array.isArray(meta.pages) || !meta.pages.length) {
        return null;
      }
      return meta;
    } catch {
      return null;
    }
  }

  listChapters(): HqLibraryChapterMeta[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.chaptersDir);
    } catch {
      return [];
    }
    return names
      .map((name) => this.readMeta(name))
      .filter((meta): meta is HqLibraryChapterMeta => !!meta)
      .sort(
        (a, b) =>
          naturalCompare(a.seriesName, b.seriesName) ||
          a.order - b.order ||
          naturalCompare(a.chapterName, b.chapterName),
      );
  }

  stats() {
    const chapters = this.listChapters();
    const bytes = chapters.reduce((sum, chapter) => sum + chapter.totalBytes, 0);
    return {
      chapters: chapters.length,
      series: new Set(chapters.map((chapter) => chapter.seriesSlug)).size,
      pages: chapters.reduce((sum, chapter) => sum + chapter.pages.length, 0),
      bytes,
      maxBytes: this.maxLibraryBytes,
      tools: {
        cbz: true,
        cbr: this.findTool(this.unrarBin, ["unrar"]) !== null || this.findTool(this.sevenZipBin, ["7z", "7zz"]) !== null,
        pdf: this.findTool(this.pdftoppmBin, ["pdftoppm"]) !== null,
      },
      limits: this.limitsPublic,
    };
  }

  private findTool(configured: string | null | undefined, candidates: string[]): string | null {
    if (configured === null) return null;
    const names = configured ? [configured] : candidates;
    for (const name of names) {
      if (name.includes("/")) {
        try {
          fs.accessSync(name, fs.constants.X_OK);
          return name;
        } catch {
          continue;
        }
      }
      for (const dir of (process.env.PATH || "").split(path.delimiter)) {
        if (!dir) continue;
        const full = path.join(dir, name);
        try {
          fs.accessSync(full, fs.constants.X_OK);
          return full;
        } catch {
          /* próximo */
        }
      }
    }
    return null;
  }

  private async extractWithTool(
    format: "cbr" | "pdf",
    buffer: Buffer,
    originalName: string,
  ): Promise<ExtractedPage[]> {
    await fs.promises.mkdir(this.tmpDir, { recursive: true });
    const work = await fs.promises.mkdtemp(path.join(this.tmpDir, "extract-"));
    try {
      const input = path.join(work, format === "pdf" ? "input.pdf" : "input.cbr");
      await fs.promises.writeFile(input, buffer, { mode: 0o600 });
      const outDir = path.join(work, "out");
      await fs.promises.mkdir(outDir);
      if (format === "pdf") {
        const bin = this.findTool(this.pdftoppmBin, ["pdftoppm"]);
        if (!bin) {
          throw new HqLibraryError(
            "PDF precisa do pdftoppm no servidor (não encontrado). Converta pra CBZ ou instale poppler-utils na VPS.",
            501,
            "HQ_LIBRARY_TOOL_MISSING",
          );
        }
        await execFileAsync(
          bin,
          ["-jpeg", "-r", "180", "-jpegopt", "quality=88", input, path.join(outDir, "page")],
          { timeout: this.extractTimeoutMs, maxBuffer: 4 * MB, windowsHide: true },
        ).catch((err: any) => {
          throw new HqLibraryError(`Falha ao converter o PDF: ${String(err?.message || err).slice(0, 200)}`);
        });
      } else {
        const unrar = this.findTool(this.unrarBin, ["unrar"]);
        const sevenZip = unrar ? null : this.findTool(this.sevenZipBin, ["7z", "7zz"]);
        if (!unrar && !sevenZip) {
          throw new HqLibraryError(
            "CBR precisa de unrar ou 7z no servidor (não encontrado). Converta pra CBZ ou instale unrar/p7zip na VPS.",
            501,
            "HQ_LIBRARY_TOOL_MISSING",
          );
        }
        // Extrai pra pasta temporária isolada; depois só imagens com
        // magic válido são lidas e renumeradas — caminho do arquivo
        // nunca é usado como destino final (zip-slip não alcança a
        // biblioteca). Symlink dentro da extração é ignorado na leitura.
        const args = unrar
          ? ["x", "-o+", "-p-", "-inul", input, `${outDir}${path.sep}`]
          : ["x", "-y", "-p-", `-o${outDir}`, input];
        await execFileAsync((unrar || sevenZip)!, args, {
          timeout: this.extractTimeoutMs,
          maxBuffer: 4 * MB,
          windowsHide: true,
        }).catch((err: any) => {
          throw new HqLibraryError(`Falha ao extrair o CBR: ${String(err?.message || err).slice(0, 200)}`);
        });
      }
      const candidates: { sourceName: string; buffer: Buffer }[] = [];
      const walk = async (dir: string, prefix: string): Promise<void> => {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (candidates.length > this.limits.maxPages + 200) {
            throw new HqLibraryError("Arquivo com páginas demais.", 413, "HQ_LIBRARY_TOO_LARGE");
          }
          const full = path.join(dir, entry.name);
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) await walk(full, rel);
          else if (entry.isFile()) {
            const ext = (entry.name.split(".").pop() || "").toLowerCase();
            if (!IMAGE_TYPES[ext]) continue;
            const stat = await fs.promises.stat(full);
            if (stat.size > this.limits.maxPageBytes) {
              throw new HqLibraryError(`Página "${rel}" passa do teto de tamanho.`, 413, "HQ_LIBRARY_TOO_LARGE");
            }
            candidates.push({ sourceName: rel, buffer: await fs.promises.readFile(full) });
          }
          // symlink/outro tipo: ignorado de propósito.
        }
      };
      await walk(outDir, "");
      void originalName;
      return acceptPages(candidates, this.limits);
    } finally {
      await fs.promises.rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async ingest(buffer: Buffer, input: HqLibraryUploadInput): Promise<HqLibraryChapterMeta> {
    if (!buffer.length) throw new HqLibraryError("Arquivo vazio.");
    if (buffer.length > this.maxUploadBytes) {
      throw new HqLibraryError(
        `Arquivo passa do teto de upload de ${Math.round(this.maxUploadBytes / MB)} MB.`,
        413,
        "HQ_LIBRARY_TOO_LARGE",
      );
    }
    const seriesName = cleanText(input.seriesName, 180);
    if (!seriesName) throw new HqLibraryError("Informe o nome da série.");
    const originalName = cleanText(path.basename(String(input.originalName || "capitulo.cbz")), 220);
    const ext = (originalName.split(".").pop() || "").toLowerCase();
    const isZipMagic = buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50;
    const isRarMagic =
      buffer.length >= 7 && buffer.subarray(0, 7).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));
    const isRar5Magic =
      buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]));
    const isPdfMagic = buffer.length >= 5 && buffer.toString("ascii", 0, 5) === "%PDF-";
    let format: string;
    let pages: ExtractedPage[];
    if (isZipMagic || ext === "cbz" || ext === "zip") {
      if (!isZipMagic) throw new HqLibraryError("Extensão CBZ/ZIP mas o conteúdo não é ZIP.");
      format = ext === "zip" ? "zip" : "cbz";
      pages = extractZipPages(buffer, this.limits);
    } else if (isRarMagic || isRar5Magic || ext === "cbr" || ext === "rar") {
      if (!isRarMagic && !isRar5Magic) throw new HqLibraryError("Extensão CBR/RAR mas o conteúdo não é RAR.");
      format = "cbr";
      pages = await this.extractWithTool("cbr", buffer, originalName);
    } else if (isPdfMagic || ext === "pdf") {
      if (!isPdfMagic) throw new HqLibraryError("Extensão PDF mas o conteúdo não é PDF.");
      format = "pdf";
      pages = await this.extractWithTool("pdf", buffer, originalName);
    } else {
      throw new HqLibraryError("Formato não suportado — envie CBZ, CBR ou PDF.");
    }

    return this.serialize(async () => {
      const currentBytes = this.listChapters().reduce((sum, chapter) => sum + chapter.totalBytes, 0);
      const totalBytes = pages.reduce((sum, page) => sum + page.buffer.length, 0);
      if (currentBytes + totalBytes > this.maxLibraryBytes) {
        throw new HqLibraryError(
          "Biblioteca própria cheia — apague capítulos ou aumente HQ_LIBRARY_MAX_BYTES.",
          413,
          "HQ_LIBRARY_FULL",
        );
      }
      const id = crypto.randomUUID();
      const number =
        input.number !== null && input.number !== undefined && Number.isFinite(Number(input.number))
          ? Number(input.number)
          : null;
      const order =
        input.order !== null && input.order !== undefined && Number.isFinite(Number(input.order))
          ? Number(input.order)
          : number ?? 0;
      const meta: HqLibraryChapterMeta = {
        version: 1,
        id,
        seriesSlug: slugifyHqLibrary(seriesName),
        seriesName,
        kind: input.kind === "manga" ? "manga" : "comics",
        publisherName: cleanText(input.publisherName, 120) || null,
        synopsis: cleanText(input.synopsis, 4000) || null,
        status: cleanText(input.status, 80) || null,
        chapterName:
          cleanText(input.chapterName, 220) ||
          (number !== null ? `Capítulo ${number}` : originalName.replace(/\.[^.]+$/, "")),
        number,
        order,
        collectionKey: cleanText(input.collectionKey, 120) || null,
        format,
        originalName,
        uploadedAt: new Date().toISOString(),
        uploadedBy: cleanText(input.uploadedBy, 180) || null,
        totalBytes,
        pages: pages.map((page, index) => ({
          file: `${String(index + 1).padStart(4, "0")}.${page.ext}`,
          contentType: page.contentType,
          bytes: page.buffer.length,
          sha256: crypto.createHash("sha256").update(page.buffer).digest("hex"),
        })),
      };
      await fs.promises.mkdir(this.tmpDir, { recursive: true });
      await fs.promises.mkdir(this.chaptersDir, { recursive: true });
      const staging = await fs.promises.mkdtemp(path.join(this.tmpDir, "chapter-"));
      try {
        for (const [index, page] of pages.entries()) {
          await fs.promises.writeFile(path.join(staging, meta.pages[index].file), page.buffer, { mode: 0o600 });
        }
        await fs.promises.writeFile(path.join(staging, "metadata.json"), JSON.stringify(meta, null, 2), {
          mode: 0o600,
        });
        // Publicação atômica: capítulo só aparece inteiro.
        await fs.promises.rename(staging, path.join(this.chaptersDir, id));
      } catch (err) {
        await fs.promises.rm(staging, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }
      return meta;
    });
  }

  async deleteChapter(id: string): Promise<boolean> {
    if (!UUID_PATTERN.test(id)) return false;
    return this.serialize(async () => {
      const dir = path.join(this.chaptersDir, id);
      if (!this.readMeta(id)) return false;
      await fs.promises.mkdir(this.tmpDir, { recursive: true });
      const trash = path.join(this.tmpDir, `deleted-${id}-${Date.now()}`);
      await fs.promises.rename(dir, trash);
      await fs.promises.rm(trash, { recursive: true, force: true });
      return true;
    });
  }

  private chaptersOfSeries(slug: string, kind?: "comics" | "manga"): HqLibraryChapterMeta[] {
    return this.listChapters()
      .filter((chapter) => chapter.seriesSlug === slug && (!kind || chapter.kind === kind))
      .sort((a, b) => a.order - b.order || naturalCompare(a.chapterName, b.chapterName));
  }

  private itemOf(chapters: HqLibraryChapterMeta[]): HqItem {
    const first = chapters[0];
    const latest = [...chapters].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))[0];
    return {
      id: `${HQ_LIBRARY_SERIES_PREFIX}${first.kind}:${first.seriesSlug}`,
      provider: "local",
      kind: first.kind,
      name: first.seriesName,
      publisherId: null,
      publisherName: first.publisherName,
      status: first.status,
      available: true,
      coverUrl: `/api/hq/cover/${encodeURIComponent(`${HQ_LIBRARY_SERIES_PREFIX}${first.kind}:${first.seriesSlug}`)}`,
      updatedAt: latest.uploadedAt,
      updatedChapters: chapters.length,
    };
  }

  listItems(kind?: "comics" | "manga"): HqItem[] {
    const bySlug = new Map<string, HqLibraryChapterMeta[]>();
    for (const chapter of this.listChapters()) {
      if (kind && chapter.kind !== kind) continue;
      const key = `${chapter.kind}:${chapter.seriesSlug}`;
      const list = bySlug.get(key) || [];
      list.push(chapter);
      bySlug.set(key, list);
    }
    return [...bySlug.values()]
      .map((chapters) => this.itemOf(chapters))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  }

  search(query: string, kind?: "comics" | "manga"): HqItem[] {
    const normalized = slugifyHqLibrary(query).replace(/-/g, " ");
    if (!normalized) return [];
    return this.listItems(kind).filter((item) =>
      slugifyHqLibrary(item.name).replace(/-/g, " ").includes(normalized),
    );
  }

  findByCollectionKey(collectionKey: string): HqItem | null {
    const chapters = this.listChapters().filter((chapter) => chapter.collectionKey === collectionKey);
    return chapters.length ? this.itemOf(chapters) : null;
  }

  chapterCountByCollectionKey(collectionKey: string): number {
    return this.listChapters().filter((chapter) => chapter.collectionKey === collectionKey).length;
  }

  getSeries(slug: string, kind?: "comics" | "manga"): { series: HqSeries; stale: boolean } {
    const chapters = this.chaptersOfSeries(slug, kind);
    if (!chapters.length) throw new HqUnavailableError("HQ não encontrada.", "HQ_NOT_FOUND");
    const item = this.itemOf(chapters);
    return {
      stale: false,
      series: {
        ...item,
        synopsis: chapters.find((chapter) => chapter.synopsis)?.synopsis || undefined,
        chapters: chapters.map((chapter) => ({
          id: `${HQ_LIBRARY_CHAPTER_PREFIX}${chapter.id}`,
          provider: "local" as const,
          kind: chapter.kind,
          name: chapter.chapterName,
          number: chapter.number,
          readable: true,
        })),
      },
    };
  }

  getChapter(id: string): HqChapterInternal {
    const meta = this.readMeta(id);
    if (!meta) throw new HqUnavailableError("Capítulo indisponível.");
    const siblings = this.chaptersOfSeries(meta.seriesSlug, meta.kind);
    const index = siblings.findIndex((chapter) => chapter.id === id);
    return {
      id: `${HQ_LIBRARY_CHAPTER_PREFIX}${meta.id}`,
      provider: "local",
      kind: meta.kind,
      name: meta.chapterName,
      number: meta.number,
      seriesId: `${HQ_LIBRARY_SERIES_PREFIX}${meta.kind}:${meta.seriesSlug}`,
      seriesName: meta.seriesName,
      pictures: meta.pages.map((page) => page.file),
      previousChapterId:
        index > 0 ? `${HQ_LIBRARY_CHAPTER_PREFIX}${siblings[index - 1].id}` : null,
      nextChapterId:
        index >= 0 && index < siblings.length - 1
          ? `${HQ_LIBRARY_CHAPTER_PREFIX}${siblings[index + 1].id}`
          : null,
    };
  }

  async getPageImage(id: string, page: number): Promise<HqImage> {
    const meta = this.readMeta(id);
    const pageMeta = meta?.pages[page - 1];
    if (!meta || !pageMeta || !/^\d{4}\.[a-z0-9]+$/.test(pageMeta.file)) {
      throw new HqUnavailableError("Página indisponível.", "HQ_PAGE_UNAVAILABLE");
    }
    const buffer = await fs.promises
      .readFile(path.join(this.chaptersDir, id, pageMeta.file))
      .catch(() => null);
    if (!buffer || !sniffHqImage(buffer)) {
      throw new HqUnavailableError("Página indisponível.", "HQ_PAGE_UNAVAILABLE");
    }
    return {
      buffer,
      contentType: pageMeta.contentType,
      etag: `"local-${pageMeta.sha256.slice(0, 32)}"`,
    };
  }

  async getCoverImage(slug: string, kind?: "comics" | "manga"): Promise<HqImage> {
    const chapters = this.chaptersOfSeries(slug, kind);
    if (!chapters.length) throw new HqUnavailableError("Imagem indisponível.", "HQ_IMAGE_UNAVAILABLE");
    return this.getPageImage(chapters[0].id, 1);
  }
}

export function createHqLibraryService(deps: HqLibraryDeps = {}): HqLibraryService {
  return new HqLibraryService(deps);
}

export const hqLibraryService = createHqLibraryService();
