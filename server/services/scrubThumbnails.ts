import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Prévia de scrub com frame REAL do episódio — protótipo backend (NÃO montado).
 *
 * Diagnóstico (v1.5.50, só código/fixtures locais, nenhum provedor real):
 * nenhum wrapper/manifesto dos servidores atuais expõe storyboard/sprites/
 * thumbnail VTT no código, e nenhum parser disso existia. Os rewrites de
 * playlist PRESERVAM tags com URI="..." (Byse/Saimo/Streamberry/AnimesDigital/
 * live-stream-proxy), então EXT-X-I-FRAME-STREAM-INF / EXT-X-IMAGE-STREAM-INF /
 * EXT-X-MEDIA de thumbnails, se um provedor passar a emitir, atravessam o
 * proxy — mas ninguém lê. Este módulo é a peça que lê (parsers puros) e a
 * peça que extrai 1 frame por bucket de tempo com cache em disco quando não
 * há storyboard nativo.
 *
 * Por que NÃO há rota montada ainda:
 * - ffmpeg/ffprobe NÃO são dependência nem são instalados pelo deploy
 *   (package.json sem ffmpeg; setup-vps.sh e .github/workflows/main.yml só
 *   instalam Node/PM2; os únicos usos de ffmpeg são scripts de teste local
 *   scripts/test-byse-browser.cjs e scripts/test-startup-browser.cjs).
 *   Montar a rota agora criaria endpoint morto (501) em produção.
 * - As resoluções internas reutilizáveis existem, mas parte vive dentro dos
 *   handlers (candidatos Saimo em handleSaimoStream, extração VIP em
 *   myembedRoutes, página WatchPlay sem URL de mídia extraída). A rota só
 *   deve nascer junto da extração dessas resoluções para serviços, para o
 *   thumbnail usar EXATAMENTE a mesma fonte/áudio que está tocando.
 *
 * Desenho exato da rota futura (quando ffmpeg existir na VPS):
 *   GET /api/scrub-thumbnail?server=<srv_*>&id=<tmdb>&type=tv|movie&s=&e=
 *       &audio=dub|leg&t=<segundos>&sig=<hmac>
 *   - sig = signProxyUrl("scrub:<server>:<id>:<type>:<s>:<e>:<audio>:<bucket>")
 *     (helpers.ts): sem assinatura válida, 403. As rotas de stream atuais
 *     não têm auth de usuário (só rate-limit + URL assinada/ticket), então o
 *     thumbnail segue o mesmo modelo — nunca URL do cliente, nunca SSRF:
 *     o servidor resolve a fonte internamente pela identidade e valida o
 *     host com a allowlist do próprio provedor antes de chamar este serviço.
 *   - bucket = floor(t/10)*10 (scrubBucket). Cache em data/scrub-thumbs/
 *     (data/ é symlink compartilhado entre releases: deploy-release.sh:70-76,
 *     sobrevive a deploy e é o mesmo disco pros 2 workers PM2).
 *   - Chave de cache: scrubCacheKey([server, identidade, audio, fileId/
 *     sourceId, bucket, largura]) — incluir o fileId/sourceId resolvido é
 *     obrigatório: trocar de cópia/encode sem trocar a chave mostraria frame
 *     de outro arquivo. Nome do arquivo é sha256 (nenhuma URL/token em disco
 *     nem em log; este serviço nunca loga URL/header).
 *   - Respostas: 200 image/jpeg (Cache-Control private, max-age=86400),
 *     404 sem fonte/frame, 429 fila cheia, 501 sem ffmpeg (degradação: o
 *     cliente mantém a prévia ilustrativa TMDB rotulada).
 *   - Custo por bucket frio: HLS = manifesto + 1 segmento (ffmpeg com -ss
 *     antes do -i busca só o segmento do tempo; playlist de I-frames, se
 *     existir, é ainda menor); MP4 = Range do moov + chunk do seek. Nunca o
 *     arquivo inteiro, nunca por hover — só por bucket de 10s ainda não
 *     cacheado, com dedup de inflight e concorrência máxima 2 no processo.
 *     Ressalva PM2 cluster (2 workers): o semáforo é por processo, então o
 *     teto real é 2×2=4 extrações; o cache em disco é compartilhado, mas
 *     dois workers podem extrair o mesmo bucket frio ao mesmo tempo (rename
 *     atômico torna isso inofensivo, só duplica 1 download raro).
 *   - Invalidação: TTL de 30 dias + teto de disco (prune por mtime). Frame
 *     de episódio não muda; se a cópia resolvida mudar, o fileId na chave
 *     muda junto. Negativo curto (60s) pra falha transitória não martelar
 *     o provedor a cada hover.
 *
 * Segurança da extração:
 * - validateSourceUrl é obrigatório e vem do provedor (allowlist dele);
 *   este serviço recusa qualquer URL que o validador não aprove e qualquer
 *   esquema que não seja http/https. Nunca aceite URL vinda do cliente.
 * - ffmpeg roda sem shell (spawn com argv), protocol_whitelist restrito,
 *   headers sanitizados (sem CRLF) e só nomes conhecidos. Ressalva: URL e
 *   headers vão no argv do processo (visíveis em `ps` local) — aceitável
 *   numa VPS single-tenant com tokens curtos; se isso incomodar, a evolução
 *   é baixar o segmento validado no Node e pipar bytes pro ffmpeg stdin.
 * - Segmentos dentro de um manifesto HLS são escolhidos pelo ffmpeg a
 *   partir do manifesto já validado (mesma confiança que os proxies já
 *   depositam no provedor). Para controle total de SSRF por segmento, use
 *   parseHlsMediaPlaylist + selectHlsSegmentAtTime, baixe o segmento com
 *   fetchWithValidatedRedirects + allowlist do provedor e extraia dos
 *   bytes — os parsers abaixo existem também pra isso.
 * - Uso interno apenas: thumbnail pequeno (320px) pra prévia do próprio
 *   player, sem redistribuição.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Parsers puros: storyboard nativo em HLS + thumbnail VTT
// ─────────────────────────────────────────────────────────────────────────────

export interface HlsStoryboardVariant {
  uri: string;
  bandwidth?: number;
  resolution?: string;
  codecs?: string;
}

export interface HlsStoryboard {
  /** EXT-X-I-FRAME-STREAM-INF: playlist só de keyframes (scrub nativo HLS). */
  iframeVariants: HlsStoryboardVariant[];
  /** EXT-X-IMAGE-STREAM-INF: playlist de imagens (storyboard HLS moderno). */
  imageVariants: HlsStoryboardVariant[];
  /** EXT-X-MEDIA apontando pra .vtt de thumbnails (padrão JW/Video.js). */
  thumbnailVttUrls: string[];
  /** Variantes de vídeo normais (EXT-X-STREAM-INF + URI na linha seguinte). */
  variants: HlsStoryboardVariant[];
}

/** Parse da lista de atributos HLS (chave=valor, valores entre aspas com vírgula). */
export function parseHlsAttributeList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const value = match[2].startsWith('"') ? match[2].slice(1, -1) : match[2];
    attrs[match[1].toUpperCase()] = value;
  }
  return attrs;
}

function resolveUri(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

function variantFromAttrs(attrs: Record<string, string>, uri: string, baseUrl: string): HlsStoryboardVariant {
  const bandwidth = Number(attrs.BANDWIDTH);
  return {
    uri: resolveUri(uri, baseUrl),
    ...(Number.isFinite(bandwidth) && bandwidth > 0 ? { bandwidth } : {}),
    ...(attrs.RESOLUTION ? { resolution: attrs.RESOLUTION } : {}),
    ...(attrs.CODECS ? { codecs: attrs.CODECS } : {}),
  };
}

/**
 * Lê um master HLS procurando storyboard nativo. Não faz rede: quem chama
 * busca o manifesto pela resolução interna do provedor e valida as URIs
 * devolvidas contra a allowlist dele antes de buscar qualquer uma.
 */
export function parseHlsStoryboard(masterText: string, baseUrl: string): HlsStoryboard {
  const out: HlsStoryboard = { iframeVariants: [], imageVariants: [], thumbnailVttUrls: [], variants: [] };
  const lines = String(masterText || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-I-FRAME-STREAM-INF:".length));
      if (attrs.URI) out.iframeVariants.push(variantFromAttrs(attrs, attrs.URI, baseUrl));
    } else if (line.startsWith("#EXT-X-IMAGE-STREAM-INF:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-IMAGE-STREAM-INF:".length));
      if (attrs.URI) out.imageVariants.push(variantFromAttrs(attrs, attrs.URI, baseUrl));
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-MEDIA:".length));
      if (!attrs.URI) continue;
      const label = `${attrs.NAME || ""} ${attrs["GROUP-ID"] || ""} ${attrs.TYPE || ""}`.toLowerCase();
      const isVtt = /\.vtt(\?|$)/i.test(attrs.URI);
      if (isVtt && /thumb|storyboard|preview|sprite/.test(label)) {
        out.thumbnailVttUrls.push(resolveUri(attrs.URI, baseUrl));
      }
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-STREAM-INF:".length));
      // URI da variante é a próxima linha não vazia e não-tag.
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j].trim();
        if (!next) continue;
        if (!next.startsWith("#")) out.variants.push(variantFromAttrs(attrs, next, baseUrl));
        break;
      }
    }
  }
  return out;
}

export interface HlsMediaSegment {
  uri: string;
  /** Início acumulado do segmento, em segundos. */
  start: number;
  duration: number;
  /** EXT-X-BYTERANGE aplicável a este segmento, se houver. */
  byteRange?: { length: number; offset?: number };
  /** Init segment (EXT-X-MAP) vigente neste ponto da playlist. */
  mapUri?: string;
  /** EXT-X-KEY com METHOD != NONE vigente (segmento criptografado). */
  encrypted: boolean;
}

export interface HlsMediaPlaylist {
  segments: HlsMediaSegment[];
  totalDuration: number;
  isVod: boolean;
  /** EXT-X-TILES de playlist de imagens (storyboard em sprite). */
  tiles?: { resolution?: string; layout?: string; duration?: number };
}

/** Parse de media playlist HLS com tempos acumulados (pra escolher 1 segmento). */
export function parseHlsMediaPlaylist(text: string, baseUrl: string): HlsMediaPlaylist {
  const segments: HlsMediaSegment[] = [];
  let pendingDuration: number | null = null;
  let pendingByteRange: { length: number; offset?: number } | undefined;
  let mapUri: string | undefined;
  let encrypted = false;
  let isVod = false;
  let tiles: HlsMediaPlaylist["tiles"];
  let cursor = 0;

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const duration = Number(line.slice("#EXTINF:".length).split(",")[0]);
      pendingDuration = Number.isFinite(duration) && duration > 0 ? duration : null;
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      const [lengthRaw, offsetRaw] = line.slice("#EXT-X-BYTERANGE:".length).split("@");
      const length = Number(lengthRaw);
      const offset = offsetRaw === undefined ? undefined : Number(offsetRaw);
      pendingByteRange = Number.isFinite(length) && length > 0
        ? { length, ...(offset !== undefined && Number.isFinite(offset) ? { offset } : {}) }
        : undefined;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-MAP:".length));
      mapUri = attrs.URI ? resolveUri(attrs.URI, baseUrl) : undefined;
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-KEY:".length));
      encrypted = !!attrs.METHOD && attrs.METHOD.toUpperCase() !== "NONE";
    } else if (line.startsWith("#EXT-X-TILES:")) {
      const attrs = parseHlsAttributeList(line.slice("#EXT-X-TILES:".length));
      const duration = Number(attrs.DURATION);
      tiles = {
        ...(attrs.RESOLUTION ? { resolution: attrs.RESOLUTION } : {}),
        ...(attrs.LAYOUT ? { layout: attrs.LAYOUT } : {}),
        ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
      };
    } else if (line.startsWith("#EXT-X-ENDLIST")) {
      isVod = true;
    } else if (!line.startsWith("#")) {
      if (pendingDuration === null) continue;
      segments.push({
        uri: resolveUri(line, baseUrl),
        start: cursor,
        duration: pendingDuration,
        ...(pendingByteRange ? { byteRange: pendingByteRange } : {}),
        ...(mapUri ? { mapUri } : {}),
        encrypted,
      });
      cursor += pendingDuration;
      pendingDuration = null;
      pendingByteRange = undefined;
    }
  }
  return { segments, totalDuration: cursor, isVod, ...(tiles ? { tiles } : {}) };
}

/** Segmento que contém `time` (+ offset dentro dele), ou null fora da playlist. */
export function selectHlsSegmentAtTime(
  playlist: HlsMediaPlaylist,
  time: number,
): { segment: HlsMediaSegment; offsetSeconds: number } | null {
  if (!Number.isFinite(time) || time < 0 || playlist.segments.length === 0) return null;
  for (const segment of playlist.segments) {
    if (time < segment.start + segment.duration) {
      return { segment, offsetSeconds: Math.max(0, time - segment.start) };
    }
  }
  // Tempo == duração total (hover em 100%): último segmento, no fim dele.
  const last = playlist.segments[playlist.segments.length - 1];
  if (time <= last.start + last.duration + 0.001) {
    return { segment: last, offsetSeconds: Math.max(0, last.duration - 0.1) };
  }
  return null;
}

export interface ThumbnailVttCue {
  start: number;
  end: number;
  url: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

function parseVttTimestamp(value: string): number {
  const match = value.trim().match(/^(?:(\d+):)?([0-5]?\d):([0-5]\d)[.,](\d{1,3})$/);
  if (!match) return NaN;
  const [, hours, minutes, seconds, millis] = match;
  const totalMinutes = hours === undefined ? Number(minutes) : Number(hours) * 60 + Number(minutes);
  return totalMinutes * 60 + Number(seconds) + Number(millis.padEnd(3, "0")) / 1000;
}

/**
 * Parse de WebVTT de thumbnails (sprite #xywh ou imagem por cue) no backend.
 * As URLs devolvidas são do provedor: antes de expor ao cliente, valide o
 * host e sirva via proxy assinado — nunca repasse a URL crua da CDN.
 */
export function parseThumbnailVtt(text: string, baseUrl: string): ThumbnailVttCue[] {
  const cues: ThumbnailVttCue[] = [];
  const blocks = String(text || "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0 || /^(WEBVTT|NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const timingIndex = lines.findIndex((l) => l.includes("-->"));
    if (timingIndex === -1) continue;
    const [startRaw, endRaw] = lines[timingIndex].split("-->");
    const start = parseVttTimestamp(startRaw || "");
    const end = parseVttTimestamp((endRaw || "").trim().split(/\s+/)[0] || "");
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    const payload = lines.slice(timingIndex + 1)[0]?.split(/\s+/)[0];
    if (!payload) continue;
    const xywh = payload.match(/#xywh=(?:pixel:)?(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/);
    if (payload.includes("#xywh=") && !xywh) continue; // recorte ilegível: descarta a cue
    const url = resolveUri(xywh ? payload.slice(0, xywh.index) : payload, baseUrl);
    cues.push({
      start,
      end,
      url,
      ...(xywh ? { x: Number(xywh[1]), y: Number(xywh[2]), w: Number(xywh[3]), h: Number(xywh[4]) } : {}),
    });
  }
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

// ─────────────────────────────────────────────────────────────────────────────
// Bucket + chave de cache
// ─────────────────────────────────────────────────────────────────────────────

export const SCRUB_BUCKET_SECONDS = 10;

export function scrubBucket(time: number, bucketSeconds = SCRUB_BUCKET_SECONDS): {
  index: number;
  start: number;
  end: number;
  /** Tempo de extração: centro do bucket (evita frame de transição na borda). */
  center: number;
} {
  const size = Number.isFinite(bucketSeconds) && bucketSeconds > 0 ? bucketSeconds : SCRUB_BUCKET_SECONDS;
  const safeTime = Number.isFinite(time) && time > 0 ? time : 0;
  const index = Math.floor(safeTime / size);
  return { index, start: index * size, end: index * size + size, center: index * size + size / 2 };
}

/**
 * Chave de cache opaca (sha256 hex). Inclua provedor, identidade do título/
 * episódio, áudio, fileId/sourceId resolvido, bucket e largura — nunca a
 * URL de mídia (token expira e vazaria pro nome do arquivo).
 */
export function scrubCacheKey(parts: Array<string | number>): string {
  return createHash("sha256").update(JSON.stringify(parts.map(String))).digest("hex");
}

// ─────────────────────────────────────────────────────────────────────────────
// Extração de 1 frame com ffmpeg (cache em disco, concorrência, timeout)
// ─────────────────────────────────────────────────────────────────────────────

const ALLOWED_HEADER_NAMES = new Set(["user-agent", "referer", "origin", "cookie", "accept-language"]);

/** Headers seguros pro ffmpeg: só nomes conhecidos, sem CRLF (injeção de header). */
export function sanitizeFfmpegHeaders(headers: Record<string, string> | undefined): string {
  if (!headers) return "";
  const lines: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    const cleanName = name.trim().toLowerCase();
    if (!ALLOWED_HEADER_NAMES.has(cleanName)) continue;
    const cleanValue = String(value || "").replace(/[\r\n]+/g, " ").trim();
    if (!cleanValue) continue;
    const canonical = cleanName.replace(/(^|-)([a-z])/g, (_m, dash, letter) => dash + letter.toUpperCase());
    lines.push(`${canonical}: ${cleanValue}`);
  }
  return lines.length ? lines.join("\r\n") + "\r\n" : "";
}

/**
 * Argv do ffmpeg pra 1 frame JPEG. -ss ANTES do -i: seek rápido (HLS baixa
 * só o segmento do tempo; MP4 faz Range no chunk do seek) ao custo de
 * pousar no keyframe próximo — precisão suficiente pra bucket de 10s.
 */
export function buildFfmpegThumbnailArgs(input: {
  sourceUrl: string;
  headers?: Record<string, string>;
  seekSeconds: number;
  width?: number;
}): string[] {
  const width = Math.max(64, Math.min(640, Math.floor(input.width || 320)));
  const seek = Math.max(0, Number.isFinite(input.seekSeconds) ? input.seekSeconds : 0);
  const headerBlock = sanitizeFfmpegHeaders(input.headers);
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-protocol_whitelist", "https,http,tls,tcp,crypto",
    ...(headerBlock ? ["-headers", headerBlock] : []),
    "-ss", seek.toFixed(3),
    "-i", input.sourceUrl,
    "-frames:v", "1",
    "-vf", `scale='min(${width},iw)':-2`,
    "-q:v", "5",
    "-f", "image2pipe",
    "-vcodec", "mjpeg",
    "pipe:1",
  ];
}

export type ScrubThumbnailRunner = (
  args: string[],
  limits: { timeoutMs: number; maxOutputBytes: number },
) => Promise<Buffer>;

export type ScrubThumbnailResult =
  | { status: "ok"; jpeg: Buffer; cache: "hit" | "miss" }
  /** ffmpeg ausente na máquina: rota futura responde 501 e o cliente degrada. */
  | { status: "unavailable" }
  /** Fila cheia: rota futura responde 429 (hover não pode enfileirar sem teto). */
  | { status: "busy" }
  /** URL recusada pelo validador do provedor ou esquema inválido: 403/400. */
  | { status: "rejected" }
  /** Extração falhou (fonte morta, timeout, saída inválida): 404/502. */
  | { status: "failed"; code: string };

export const SCRUB_THUMBNAIL_HTTP_STATUS: Record<ScrubThumbnailResult["status"], number> = {
  ok: 200,
  unavailable: 501,
  busy: 429,
  rejected: 403,
  failed: 404,
};

export interface ScrubThumbnailServiceOptions {
  /** Diretório do cache (produção: data/scrub-thumbs, compartilhado no PM2). */
  cacheDir: string;
  ffmpegPath?: string;
  /** Runner injetável (testes/mocks). Sem ele, spawn real sem shell. */
  runner?: ScrubThumbnailRunner;
  /** Probe de disponibilidade injetável. Sem ele, `ffmpeg -version` 1x. */
  probe?: () => Promise<boolean>;
  /** Extrações simultâneas neste processo (clamp 1..2; PM2 tem 2 workers). */
  maxConcurrent?: number;
  maxQueue?: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
  cacheTtlMs?: number;
  maxCacheBytes?: number;
  negativeTtlMs?: number;
  now?: () => number;
}

export interface ScrubThumbnailRequest {
  /** Partes da chave (ver scrubCacheKey). Nunca inclua a URL de mídia. */
  cacheKeyParts: Array<string | number>;
  /** URL interna já resolvida pelo provedor. NUNCA vinda do cliente. */
  sourceUrl: string;
  /** Allowlist do provedor dono da fonte. Obrigatório. */
  validateSourceUrl: (url: string) => boolean;
  headers?: Record<string, string>;
  seekSeconds: number;
  width?: number;
}

function defaultRunner(ffmpegPath: string): ScrubThumbnailRunner {
  return (args, limits) =>
    new Promise<Buffer>((resolve, reject) => {
      const child = spawn(ffmpegPath, args, { shell: false, stdio: ["ignore", "pipe", "ignore"] });
      const chunks: Buffer[] = [];
      let size = 0;
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(Object.assign(new Error("ffmpeg timeout"), { code: "timeout" })));
      }, limits.timeoutMs);
      timer.unref?.();
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limits.maxOutputBytes) {
          child.kill("SIGKILL");
          finish(() => reject(Object.assign(new Error("ffmpeg output too large"), { code: "output_too_large" })));
          return;
        }
        chunks.push(chunk);
      });
      child.on("error", (err: NodeJS.ErrnoException) => {
        finish(() => reject(Object.assign(err, { code: err.code || "spawn_error" })));
      });
      child.on("close", (code) => {
        finish(() => {
          if (code === 0 && size > 0) resolve(Buffer.concat(chunks));
          else reject(Object.assign(new Error(`ffmpeg exit ${code}`), { code: "ffmpeg_failed" }));
        });
      });
    });
}

function defaultProbe(ffmpegPath: string): () => Promise<boolean> {
  return () =>
    new Promise<boolean>((resolve) => {
      const child = spawn(ffmpegPath, ["-version"], { shell: false, stdio: "ignore" });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(false);
      }, 3000);
      timer.unref?.();
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
}

function isJpeg(buffer: Buffer): boolean {
  return buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8 &&
    buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
}

export function createScrubThumbnailService(options: ScrubThumbnailServiceOptions) {
  const cacheDir = options.cacheDir;
  const ffmpegPath = options.ffmpegPath || "ffmpeg";
  const runner = options.runner || defaultRunner(ffmpegPath);
  // Runner injetado (teste/mock) dispensa probe real, salvo probe explícito.
  const probe = options.probe || (options.runner ? async () => true : defaultProbe(ffmpegPath));
  const maxConcurrent = Math.max(1, Math.min(2, Math.floor(options.maxConcurrent || 2)));
  const maxQueue = Math.max(0, Math.floor(options.maxQueue ?? 8));
  const timeoutMs = Math.max(1000, options.timeoutMs || 12000);
  const maxOutputBytes = Math.max(16384, options.maxOutputBytes || 512 * 1024);
  const cacheTtlMs = options.cacheTtlMs ?? 30 * 24 * 60 * 60 * 1000;
  const maxCacheBytes = options.maxCacheBytes ?? 512 * 1024 * 1024;
  const negativeTtlMs = options.negativeTtlMs ?? 60000;
  const now = options.now || Date.now;

  let probeResult: Promise<boolean> | null = null;
  let active = 0;
  const waiters: Array<() => void> = [];
  const inflight = new Map<string, Promise<ScrubThumbnailResult>>();
  const negative = new Map<string, number>();

  const cacheFile = (key: string) => path.join(cacheDir, key.slice(0, 2), `${key}.jpg`);

  function readCache(key: string): Buffer | null {
    try {
      const file = cacheFile(key);
      const stat = fs.statSync(file);
      if (now() - stat.mtimeMs > cacheTtlMs) return null;
      const data = fs.readFileSync(file);
      return isJpeg(data) ? data : null;
    } catch {
      return null;
    }
  }

  function writeCache(key: string, jpeg: Buffer): void {
    try {
      const file = cacheFile(key);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, jpeg);
      fs.renameSync(tmp, file); // atômico: outro worker nunca lê JPEG parcial
      pruneCache();
    } catch {
      // Cache é otimização: falha de disco não derruba a resposta já extraída.
    }
  }

  function pruneCache(): void {
    try {
      const files: Array<{ file: string; size: number; mtimeMs: number }> = [];
      let total = 0;
      for (const shard of fs.readdirSync(cacheDir)) {
        const shardDir = path.join(cacheDir, shard);
        if (!fs.statSync(shardDir).isDirectory()) continue;
        for (const name of fs.readdirSync(shardDir)) {
          if (!name.endsWith(".jpg")) continue;
          const file = path.join(shardDir, name);
          const stat = fs.statSync(file);
          files.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
          total += stat.size;
        }
      }
      if (total <= maxCacheBytes) return;
      files.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const entry of files) {
        if (total <= maxCacheBytes) break;
        try {
          fs.unlinkSync(entry.file);
          total -= entry.size;
        } catch { /* outro worker já removeu */ }
      }
    } catch {
      // Melhor esforço: prune nunca quebra a extração.
    }
  }

  async function acquire(): Promise<boolean> {
    if (active < maxConcurrent) {
      active++;
      return true;
    }
    if (waiters.length >= maxQueue) return false;
    await new Promise<void>((resolve) => waiters.push(resolve));
    return true; // slot transferido por release(), active já contado
  }

  function release(): void {
    const next = waiters.shift();
    if (next) next();
    else active = Math.max(0, active - 1);
  }

  async function extract(request: ScrubThumbnailRequest, key: string): Promise<ScrubThumbnailResult> {
    if (!probeResult) probeResult = probe().catch(() => false);
    if (!(await probeResult)) return { status: "unavailable" };

    if (!(await acquire())) return { status: "busy" };
    try {
      // Outro worker pode ter populado o cache enquanto esperávamos na fila.
      const cached = readCache(key);
      if (cached) return { status: "ok", jpeg: cached, cache: "hit" };

      const args = buildFfmpegThumbnailArgs(request);
      const jpeg = await runner(args, { timeoutMs, maxOutputBytes });
      if (!isJpeg(jpeg) || jpeg.length > maxOutputBytes) {
        negative.set(key, now() + negativeTtlMs);
        return { status: "failed", code: "invalid_frame" };
      }
      negative.delete(key);
      writeCache(key, jpeg);
      return { status: "ok", jpeg, cache: "miss" };
    } catch (err) {
      const code = String((err as { code?: unknown })?.code || "extract_failed");
      if (code === "ENOENT") {
        probeResult = Promise.resolve(false);
        return { status: "unavailable" };
      }
      // Nunca logar err.message: pode conter a URL/token da fonte.
      negative.set(key, now() + negativeTtlMs);
      return { status: "failed", code };
    } finally {
      release();
    }
  }

  return {
    async getThumbnail(request: ScrubThumbnailRequest): Promise<ScrubThumbnailResult> {
      let parsed: URL;
      try {
        parsed = new URL(request.sourceUrl);
      } catch {
        return { status: "rejected" };
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { status: "rejected" };
      if (!request.validateSourceUrl(request.sourceUrl)) return { status: "rejected" };

      const key = scrubCacheKey(request.cacheKeyParts);
      const cached = readCache(key);
      if (cached) return { status: "ok", jpeg: cached, cache: "hit" };
      if ((negative.get(key) || 0) > now()) return { status: "failed", code: "negative_cache" };

      const pending = inflight.get(key);
      if (pending) return pending;
      const job = extract(request, key).finally(() => {
        if (inflight.get(key) === job) inflight.delete(key);
      });
      inflight.set(key, job);
      return job;
    },
    /** Diagnóstico sem rede: ffmpeg presente? (cacheado após a 1ª chamada) */
    async isAvailable(): Promise<boolean> {
      if (!probeResult) probeResult = probe().catch(() => false);
      return probeResult;
    },
  };
}
