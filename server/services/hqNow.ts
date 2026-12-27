/**
 * hqNow.ts — backend HQ (quadrinhos) via GraphQL público do HQ Now.
 *
 * Contrato com o cliente (rotas em server/routes/hqRoutes.ts):
 *  - Vitrine pública: home / publisher (DC=1, Marvel=3) / busca / série.
 *    Capas sempre pela nossa origem (/api/hq/cover/:id) — a URL upstream
 *    (static.hq-now.com) nunca aparece na resposta.
 *  - Leitura gated por hqTrial.ts (Plus/vitalício/teste): o ticket
 *    amarra uid+capítulo+vencimento (HMAC do PROXY_SECRET, prefixo de
 *    domínio próprio) e é generalizado pra id string — Jon/MangaLivre
 *    (hqProviders.ts) reusam ticket e o cache de imagem em disco
 *    compartilhado via getProxiedImage. As páginas são proxyadas por
 *    /api/hq/page/... — pictureUrl upstream nunca é exposta.
 *  - Metadados: cache em memória com TTL + dedupe de chamadas em voo e
 *    stale-while-revalidate: cache vencido responde stale:true NA HORA
 *    e atualiza em segundo plano (nunca segura a resposta no upstream);
 *    sem cache = espera o upstream ou 502 HQ_UPSTREAM_UNAVAILABLE.
 *    Listas (home/publisher/busca) não pedem nem devolvem synopsis —
 *    sinopse pesada só no detalhe da série.
 *  - Imagens (página/capa): cache em disco limitado
 *    (HQ_PAGE_CACHE_MAX_BYTES, default 2GB; HQ_PAGE_CACHE_DIR, default
 *    data/hq-cache) com prune LRU por mtime, teto de 8MB por imagem,
 *    só image/*, host validado (hq-now.com/subdomínio ou domínio
 *    configurado via env — troca de domínio sem deploy de código).
 *
 * Env: HQ_NOW_GRAPHQL_URL, HQ_NOW_SITE_URL, HQ_NOW_TIMEOUT_MS,
 * HQ_IMAGE_TIMEOUT_MS, HQ_METADATA_TTL_MS, HQ_TICKET_TTL_MS,
 * HQ_PAGE_CACHE_DIR, HQ_PAGE_CACHE_MAX_BYTES.
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { signProxyUrl, verifyProxySignature } from "../utils/helpers";
import { readBytesWithCap, readTextWithCap } from "../utils/httpSecurity";

export const HQ_PUBLISHERS: Record<number, string> = {
  1: "DC Comics",
  3: "Marvel Comics",
};

const DEFAULT_GRAPHQL_URL = "https://admin.hq-now.com/graphql";
const DEFAULT_SITE_URL = "https://hq-now.com";
const DEFAULT_PAGE_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_PAGE_MAX_BYTES = 8 * 1024 * 1024;
const GRAPHQL_BODY_CAP = 8 * 1024 * 1024;
const PUBLISHER_FETCH_LIMIT = 3000;

export class HqUpstreamError extends Error {
  statusCode: number;
  timeout: boolean;
  constructor(message: string, opts: { statusCode?: number; timeout?: boolean } = {}) {
    super(message);
    this.name = "HqUpstreamError";
    this.statusCode = opts.statusCode || 0;
    this.timeout = !!opts.timeout;
  }
}

export class HqUnavailableError extends Error {
  code: string;
  constructor(message: string, code = "HQ_UNAVAILABLE") {
    super(message);
    this.name = "HqUnavailableError";
    this.code = code;
  }
}

export type HqProviderId = "hqnow" | "jon" | "mangalivre" | "kamisama" | "orangemanga" | "oxe" | "kitsune" | "mangaflix" | "local";
export type HqKind = "comics" | "manga";
/** HQ Now mantém id numérico; Jon/MangaLivre usam id string prefixado. */
export type HqId = number | string;

export interface HqItem {
  id: HqId;
  provider: HqProviderId;
  kind: HqKind;
  name: string;
  publisherId: number | null;
  publisherName: string | null;
  status: string | number | null;
  available: boolean;
  coverUrl?: string;
  synopsis?: string;
  updatedAt?: string;
  updatedChapters?: unknown;
  impressionsCount?: number;
  collectionKey?: string | null;
}

export interface HqChapterSummary {
  id: HqId;
  provider: HqProviderId;
  kind: HqKind;
  name: string;
  number: number | null;
  readable: boolean;
}

export interface HqSeries extends HqItem {
  chapters: HqChapterSummary[];
}

export interface HqChapterInternal {
  id: HqId;
  provider: HqProviderId;
  kind: HqKind;
  name: string;
  number: number | null;
  seriesId: HqId | null;
  seriesName: string | null;
  pictures: string[];
  previousChapterId: HqId | null;
  nextChapterId: HqId | null;
}

export interface HqImage {
  buffer: Buffer;
  contentType: string;
  etag: string;
}

export interface HqHealthResult {
  name: string;
  url: string;
  category: "catalog";
  status: "ONLINE" | "OFFLINE" | "NAO_CONFIRMADO";
  latencyMs: number | null;
  statusCode: number;
  note?: string;
  error?: string;
}

type FetchFn = (url: string, init?: any) => Promise<any>;

export interface HqNowDeps {
  fetchFn?: FetchFn;
  cacheDir?: string;
  pageCacheMaxBytes?: number;
  pageMaxBytes?: number;
  metadataTtlMs?: number;
  graphqlTimeoutMs?: number;
  imageTimeoutMs?: number;
  ticketTtlMs?: number;
}

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function validHttpUrl(raw: string | undefined, fallback: string): string {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return fallback;
    if (u.username || u.password) return fallback;
    return u.toString().replace(/\/$/, "");
  } catch {
    return fallback;
  }
}

export function hqGraphqlUrl(): string {
  return validHttpUrl(process.env.HQ_NOW_GRAPHQL_URL, DEFAULT_GRAPHQL_URL);
}

export function hqSiteUrl(): string {
  return validHttpUrl(process.env.HQ_NOW_SITE_URL, DEFAULT_SITE_URL);
}

function toId(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(String(raw ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

function toNumberOrNull(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function stripHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const UNAVAILABLE_STATUS =
  /indispon|unavailable|inativ|inactive|removid|removed|bloquead|blocked|disabled|desativad/i;

/** Status indisponível do upstream => available:false (nunca verde falso). */
export function isHqAvailableStatus(status: unknown): boolean {
  if (status === false || status === 0) return false;
  if (typeof status === "string") {
    const normalized = status.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (UNAVAILABLE_STATUS.test(normalized)) return false;
  }
  return true;
}

function sanitizeUpdatedChapters(raw: unknown): unknown {
  if (typeof raw === "number" || typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.slice(0, 20).map((entry: any) => {
      if (entry && typeof entry === "object") {
        const out: Record<string, unknown> = {};
        const id = toId(entry.id);
        if (id) out.id = id;
        if (entry.name != null) out.name = String(entry.name);
        const number = toNumberOrNull(entry.number);
        if (number !== null) out.number = number;
        return out;
      }
      return entry;
    });
  }
  return undefined;
}

/** Normaliza um item cru do GraphQL pro contrato público (sem URL upstream).
 *  Listas chamam com includeSynopsis:false — mesmo se o upstream mandar
 *  sinopse/impressões, a lista sai leve (sinopse só no detalhe). */
export function normalizeHqItem(
  raw: any,
  opts: { includeSynopsis?: boolean } = {},
): HqItem | null {
  if (!raw || typeof raw !== "object") return null;
  const id = toId(raw.id);
  const name = String(raw.name ?? "").trim();
  if (!id || !name) return null;
  const publisherId = toId(raw.editoraId ?? raw.publisherId);
  const status =
    typeof raw.status === "string" || typeof raw.status === "number" ? raw.status : null;
  const item: HqItem = {
    id,
    provider: "hqnow",
    kind: "comics",
    name,
    publisherId,
    publisherName:
      String(raw.publisherName ?? "").trim() ||
      (publisherId ? HQ_PUBLISHERS[publisherId] || null : null),
    status,
    available: isHqAvailableStatus(raw.status),
    ...(validateHqImageUrl(raw.hqCover) ? { coverUrl: `/api/hq/cover/${id}` } : {}),
  };
  if (opts.includeSynopsis !== false) {
    const synopsis = stripHtml(raw.synopsis);
    if (synopsis) item.synopsis = synopsis;
    if (raw.updatedAt != null && String(raw.updatedAt).trim()) {
      item.updatedAt = String(raw.updatedAt);
    }
    const impressions = toNumberOrNull(raw.impressionsCount);
    if (impressions !== null) item.impressionsCount = impressions;
  }
  const updatedChapters = sanitizeUpdatedChapters(raw.updatedChapters);
  if (updatedChapters !== undefined) item.updatedChapters = updatedChapters;
  return item;
}

function hostRoot(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":");
}

/**
 * Valida URL de imagem upstream (anti-SSRF): só http/https, sem
 * credencial, sem IP literal/localhost, host hq-now.com ou subdomínio
 * (ou o domínio configurado em HQ_NOW_SITE_URL/HQ_NOW_GRAPHQL_URL e seus
 * subdomínios, pra troca de domínio). Relativas resolvem no site.
 * Retorna a URL absoluta ou null.
 */
export function validateHqImageUrl(
  raw: unknown,
  opts: { siteUrl?: string; graphqlUrl?: string } = {},
): string | null {
  const siteUrl = opts.siteUrl || hqSiteUrl();
  const graphqlUrl = opts.graphqlUrl || hqGraphqlUrl();
  let text = String(raw ?? "").trim();
  if (!text) return null;
  if (text.startsWith("//")) text = `https:${text}`;
  let url: URL;
  try {
    url = new URL(text, `${siteUrl}/`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== "80" && url.port !== "443") return null;
  const host = hostRoot(url.hostname);
  if (!host || host === "localhost" || isIpLiteral(host)) return null;

  const roots = new Set<string>(["hq-now.com"]);
  const exact = new Set<string>();
  for (const configured of [siteUrl, graphqlUrl]) {
    try {
      const configuredHost = hostRoot(new URL(configured).hostname);
      exact.add(configuredHost);
      // O site define o domínio-raiz aceito (static.<domínio> incluso);
      // o host GraphQL (admin.<domínio>) entra exato, sem abrir o pai.
      if (configured === siteUrl) roots.add(configuredHost);
    } catch {
      /* env inválida já caiu no default em hqSiteUrl/hqGraphqlUrl */
    }
  }
  const allowed =
    exact.has(host) || [...roots].some((root) => host === root || host.endsWith(`.${root}`));
  return allowed ? url.toString() : null;
}

/**
 * Anterior/próximo respeitando a ordem da lista de capítulos: lista
 * descendente (mais novo primeiro, padrão de site de HQ) inverte os
 * vizinhos de índice; ascendente usa os vizinhos diretos.
 */
export function computePrevNext<T extends HqId = number>(
  chapters: Array<{ id: T; number: number | null }>,
  currentId: T,
): { previousChapterId: T | null; nextChapterId: T | null } {
  const idx = chapters.findIndex((c) => c.id === currentId);
  if (idx < 0) return { previousChapterId: null, nextChapterId: null };
  let direction = 0;
  for (let i = 1; i < chapters.length; i++) {
    const a = chapters[i - 1].number;
    const b = chapters[i].number;
    if (a !== null && b !== null && a !== b) direction += Math.sign(b - a);
  }
  const descending = direction < 0;
  const previous = descending ? chapters[idx + 1] : chapters[idx - 1];
  const next = descending ? chapters[idx - 1] : chapters[idx + 1];
  return {
    previousChapterId: previous ? previous.id : null,
    nextChapterId: next ? next.id : null,
  };
}

/**
 * Prune LRU do cache de imagens em disco: apaga os pares
 * (.bin+.json) mais antigos por mtime até caber no teto.
 */
export async function pruneHqImageCache(
  dir: string,
  maxBytes: number,
): Promise<{ totalBytes: number; removed: number }> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return { totalBytes: 0, removed: 0 };
  }
  const entries: Array<{ base: string; bytes: number; mtimeMs: number }> = [];
  let total = 0;
  for (const name of names) {
    if (!name.endsWith(".bin")) continue;
    const base = name.slice(0, -4);
    try {
      const binStat = await fs.promises.stat(path.join(dir, name));
      let bytes = binStat.size;
      try {
        bytes += (await fs.promises.stat(path.join(dir, `${base}.json`))).size;
      } catch {
        /* sidecar ausente */
      }
      entries.push({ base, bytes, mtimeMs: binStat.mtimeMs });
      total += bytes;
    } catch {
      /* arquivo sumiu no meio do scan */
    }
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const entry of entries) {
    if (total <= maxBytes) break;
    await fs.promises.unlink(path.join(dir, `${entry.base}.bin`)).catch(() => {});
    await fs.promises.unlink(path.join(dir, `${entry.base}.json`)).catch(() => {});
    total -= entry.bytes;
    removed++;
  }
  return { totalBytes: total, removed };
}

function sniffRasterType(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return "image/png";
  }
  if (buffer.length >= 6 && /^GIF8[79]a/.test(buffer.subarray(0, 6).toString("ascii"))) {
    return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.length >= 12 && buffer.subarray(4, 12).toString("ascii").startsWith("ftypavif")) {
    return "image/avif";
  }
  return null;
}

const ITEM_FIELDS = "id name editoraId status publisherName hqCover synopsis impressionsCount";
// Campos leves de lista: sem synopsis/impressionsCount/updatedAt. Numa
// publisher de ~3000 séries a sinopse era o grosso do payload upstream
// (Marvel ~7,1s em produção); o card só usa nome/editora/status/capa.
const LIST_FIELDS = "id name editoraId status publisherName hqCover";

export function createHqNowService(deps: HqNowDeps = {}) {
  const fetchFn: FetchFn = deps.fetchFn || ((url, init) => globalThis.fetch(url, init));
  const metadataTtlMs = deps.metadataTtlMs ?? envInt("HQ_METADATA_TTL_MS", 5 * 60 * 1000);
  const graphqlTimeoutMs = deps.graphqlTimeoutMs ?? envInt("HQ_NOW_TIMEOUT_MS", 8000);
  const imageTimeoutMs = deps.imageTimeoutMs ?? envInt("HQ_IMAGE_TIMEOUT_MS", 15000);
  const ticketTtlMs = deps.ticketTtlMs ?? envInt("HQ_TICKET_TTL_MS", 6 * 60 * 60 * 1000);
  const pageMaxBytes = deps.pageMaxBytes ?? DEFAULT_PAGE_MAX_BYTES;
  const cacheDir = () =>
    deps.cacheDir || process.env.HQ_PAGE_CACHE_DIR || path.join(process.cwd(), "data", "hq-cache");
  const cacheMaxBytes = () =>
    deps.pageCacheMaxBytes ?? envInt("HQ_PAGE_CACHE_MAX_BYTES", DEFAULT_PAGE_CACHE_MAX_BYTES);

  // ---- cache de metadados (TTL + dedupe + stale-while-revalidate) ----
  const metaCache = new Map<string, { at: number; value: unknown; retryAfter?: number }>();
  const inflight = new Map<string, Promise<{ value: any; stale: boolean }>>();
  // Cache negativo curto: sem stale na mão, upstream fora fazia CADA
  // clique pagar o timeout inteiro e voltar 502 (log 2026-12-27:
  // /api/hq/series/3229 repetido). Falha recente responde na hora
  // pelo mesmo erro honesto, sem martelar o upstream/VPS.
  const failureCache = new Map<string, { at: number; error: unknown }>();
  const FAILURE_CACHE_MS = 20 * 1000;
  // Nome conhecido por série (listas/detalhe): permite a rota tentar
  // a mesma série no Jon quando o HQ Now cai sem cache do detalhe.
  const knownSeriesNames = new Map<number, string>();
  // Capa upstream por série (nunca exposta; alimenta /api/hq/cover/:id).
  const coverBySeries = new Map<number, string>();
  // Título/número conhecidos por capítulo: é o que permite a rota
  // tentar o fallback Jon quando o capítulo HQ Now está indisponível
  // ou o upstream caiu (sem título conhecido não há o que casar).
  const knownChapterMeta = new Map<
    number,
    { chapterId: number; seriesId: number | null; seriesName: string; number: number | null }
  >();

  function rememberChapterMeta(
    chapterId: number,
    seriesId: number | null,
    seriesName: string | null,
    number: number | null,
  ): void {
    if (!seriesName) return;
    if (knownChapterMeta.size > 10000) knownChapterMeta.clear();
    knownChapterMeta.set(chapterId, { chapterId, seriesId, seriesName, number });
  }

  function rememberCover(raw: any): void {
    const id = toId(raw?.id);
    if (!id) return;
    const cover = validateHqImageUrl(raw?.hqCover);
    if (cover) {
      if (coverBySeries.size > 5000) coverBySeries.clear();
      coverBySeries.set(id, cover);
    }
  }

  function rememberSeriesName(id: number | null, name: unknown): void {
    const text = String(name ?? "").trim();
    if (!id || !text) return;
    if (knownSeriesNames.size > 10000) knownSeriesNames.clear();
    knownSeriesNames.set(id, text);
  }

  function normalizeList(rawList: unknown): HqItem[] {
    if (!Array.isArray(rawList)) {
      throw new HqUpstreamError("HQ Now retornou lista inválida.");
    }
    const items: HqItem[] = [];
    for (const raw of rawList) {
      rememberCover(raw);
      rememberSeriesName(toId(raw?.id), raw?.name);
      const item = normalizeHqItem(raw, { includeSynopsis: false });
      if (item) items.push(item);
    }
    return items;
  }

  function refreshInBackground<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
  ): Promise<{ value: T; stale: boolean }> {
    const pending = inflight.get(key);
    if (pending) return pending as Promise<{ value: T; stale: boolean }>;
    const promise = (async () => {
      try {
        const value = await loader();
        if (!metaCache.has(key) && metaCache.size > 1000) {
          const oldest = metaCache.keys().next().value;
          if (oldest) metaCache.delete(oldest);
        }
        metaCache.set(key, { at: Date.now(), value });
        failureCache.delete(key);
        return { value, stale: false };
      } catch (err) {
        if (err instanceof HqUnavailableError) {
          // Indisponível confirmado (série/capítulo saiu): não serve o
          // stale pra sempre — despeja e a próxima chamada erra honesto.
          metaCache.delete(key);
          throw err;
        }
        const staleHit = metaCache.get(key);
        if (staleHit) {
          // Backoff curto: upstream fora não vira uma chamada por request.
          staleHit.retryAfter = Date.now() + Math.min(Math.max(ttlMs, 1000), 30 * 1000);
          return { value: staleHit.value as T, stale: true };
        }
        if (!(err instanceof HqUnavailableError)) {
          if (failureCache.size > 1000) failureCache.clear();
          failureCache.set(key, { at: Date.now(), error: err });
        }
        throw err;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, promise);
    return promise;
  }

  async function cached<T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<T>,
  ): Promise<{ value: T; stale: boolean }> {
    const hit = metaCache.get(key);
    if (hit) {
      if (Date.now() - hit.at < ttlMs) {
        return { value: hit.value as T, stale: false };
      }
      // SWR: vencido responde já (stale honesto) e atualiza ao fundo.
      // A resposta nunca espera os 1,2–7,1s do upstream com cache na mão.
      if (!inflight.has(key) && Date.now() >= (hit.retryAfter || 0)) {
        void refreshInBackground(key, ttlMs, loader).catch(() => {});
      }
      return { value: hit.value as T, stale: true };
    }
    const failure = failureCache.get(key);
    if (failure && Date.now() - failure.at < FAILURE_CACHE_MS) {
      throw failure.error;
    }
    return refreshInBackground(key, ttlMs, loader);
  }

  // ---- cliente GraphQL ----
  async function graphql(query: string): Promise<any> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, graphqlTimeoutMs);
    let response: any;
    try {
      response = await fetchFn(hqGraphqlUrl(), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          origin: hqSiteUrl(),
          referer: `${hqSiteUrl()}/`,
          "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        body: JSON.stringify({ query }),
        signal: controller.signal,
      });
    } catch (err: any) {
      if (timedOut || err?.name === "TimeoutError" || err?.name === "AbortError") {
        throw new HqUpstreamError(`Timeout ao consultar o HQ Now (${graphqlTimeoutMs}ms).`, {
          timeout: true,
        });
      }
      throw new HqUpstreamError(`Falha de rede ao consultar o HQ Now: ${err?.message || err}`);
    } finally {
      clearTimeout(timer);
    }
    if (!response || typeof response.status !== "number") {
      throw new HqUpstreamError("HQ Now retornou resposta inválida.");
    }
    if (response.status < 200 || response.status >= 300) {
      throw new HqUpstreamError(`HQ Now respondeu HTTP ${response.status}.`, {
        statusCode: response.status,
      });
    }
    let text: string;
    try {
      const capped = await readTextWithCap(response, GRAPHQL_BODY_CAP, {
        timeoutMs: graphqlTimeoutMs,
      });
      if (capped.exceeded) {
        throw new HqUpstreamError("Resposta do HQ Now excedeu o tamanho máximo.");
      }
      text = capped.text;
    } catch (err: any) {
      if (err instanceof HqUpstreamError) throw err;
      throw new HqUpstreamError(`Falha ao ler resposta do HQ Now: ${err?.message || err}`);
    }
    let payload: any;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new HqUpstreamError("HQ Now retornou JSON inválido.");
    }
    if (Array.isArray(payload?.errors) && payload.errors.length) {
      const message = String(payload.errors[0]?.message || "erro GraphQL").slice(0, 200);
      throw new HqUpstreamError(`HQ Now GraphQL: ${message}`);
    }
    if (!payload || typeof payload.data !== "object" || payload.data === null) {
      throw new HqUpstreamError("HQ Now retornou dados inválidos.");
    }
    return payload.data;
  }

  // Ids entram como literal inteiro já validado (aceito p/ Int e ID);
  // busca entra via JSON.stringify (string escapada).
  const queries = {
    // Tipo de recentes NÃO tem editoraId/status/publisherName (400 real).
    recent: `{ getRecentlyUpdatedHqs { id name hqCover updatedChapters } }`,
    mostViewed: `{ getHqsByFilters(orderByViews: true, limit: 24, loadCovers: true) { ${LIST_FIELDS} } }`,
    publisher: (publisherId: number) =>
      `{ getHqsByFilters(orderByViews: false, limit: ${PUBLISHER_FETCH_LIMIT}, publisherId: ${publisherId}, loadCovers: true) { ${LIST_FIELDS} } }`,
    search: (name: string) =>
      `{ getHqsByName(name: ${JSON.stringify(name)}) { ${LIST_FIELDS} } }`,
    series: (id: number) =>
      `{ getHqsById(id: ${id}) { ${ITEM_FIELDS} updatedAt capitulos { id name number } } }`,
    chapter: (id: number) =>
      `{ getChapterById(chapterId: ${id}) { id name number oneshot pictures { pictureUrl } hq { id name status capitulos { id name number } } } }`,
    probe: `{ getRecentlyUpdatedHqs { id } }`,
  };

  async function getHome(): Promise<{
    recent: HqItem[];
    mostViewed: HqItem[];
    stale: boolean;
    degraded: boolean;
  }> {
    const [recentResult, mostResult] = await Promise.allSettled([
      cached("home:recent", metadataTtlMs, async () =>
        normalizeList((await graphql(queries.recent)).getRecentlyUpdatedHqs).slice(0, 24),
      ),
      cached("home:most", metadataTtlMs, async () =>
        normalizeList((await graphql(queries.mostViewed)).getHqsByFilters).slice(0, 24),
      ),
    ]);
    if (recentResult.status === "rejected" && mostResult.status === "rejected") {
      throw recentResult.reason;
    }
    const recent = recentResult.status === "fulfilled" ? recentResult.value.value : [];
    const mostViewed = mostResult.status === "fulfilled" ? mostResult.value.value : [];
    const stale =
      (recentResult.status === "fulfilled" && recentResult.value.stale) ||
      (mostResult.status === "fulfilled" && mostResult.value.stale);
    const degraded = recentResult.status === "rejected" || mostResult.status === "rejected";
    return { recent, mostViewed, stale, degraded };
  }

  /** Catálogo inteiro da editora (cacheado) — a rota funde com o Jon
   *  e dedupe contra a lista toda antes de paginar. */
  async function getPublisherCatalog(
    publisherId: number,
  ): Promise<{ items: HqItem[]; stale: boolean }> {
    const { value, stale } = await cached(`publisher:${publisherId}`, metadataTtlMs, async () =>
      normalizeList((await graphql(queries.publisher(publisherId))).getHqsByFilters),
    );
    return { items: value, stale };
  }

  async function getPublisher(
    publisherId: number,
    offset: number,
    limit: number,
  ): Promise<{ items: HqItem[]; total: number; stale: boolean }> {
    const { items, stale } = await getPublisherCatalog(publisherId);
    return { items: items.slice(offset, offset + limit), total: items.length, stale };
  }

  async function search(name: string): Promise<{ items: HqItem[]; stale: boolean }> {
    const key = `search:${name.toLowerCase()}`;
    const { value, stale } = await cached(key, Math.min(metadataTtlMs, 2 * 60 * 1000), async () =>
      normalizeList((await graphql(queries.search(name))).getHqsByName).slice(0, 60),
    );
    return { items: value, stale };
  }

  async function getSeries(id: number): Promise<{ series: HqSeries; stale: boolean }> {
    const { value, stale } = await cached(`series:${id}`, metadataTtlMs, async () => {
      const rawList = (await graphql(queries.series(id))).getHqsById;
      const raw = Array.isArray(rawList) ? rawList[0] : rawList;
      if (!raw || typeof raw !== "object") {
        throw new HqUnavailableError("HQ não encontrada.", "HQ_NOT_FOUND");
      }
      rememberCover(raw);
      rememberSeriesName(id, raw?.name);
      const item = normalizeHqItem(raw); // detalhe mantém sinopse
      if (!item) throw new HqUnavailableError("HQ não encontrada.", "HQ_NOT_FOUND");
      const chapters: HqChapterSummary[] = (Array.isArray(raw.capitulos) ? raw.capitulos : [])
        .map((chapter: any) => {
          const chapterId = toId(chapter?.id);
          if (!chapterId) return null;
          const number = toNumberOrNull(chapter?.number);
          rememberChapterMeta(chapterId, id, item.name, number);
          return {
            id: chapterId,
            provider: "hqnow",
            kind: "comics",
            name: String(chapter?.name ?? "").trim() || `Capítulo ${chapter?.number ?? ""}`.trim(),
            number,
            readable: item.available,
          } as HqChapterSummary;
        })
        .filter(Boolean) as HqChapterSummary[];
      return { ...item, chapters } as HqSeries;
    });
    return { series: value, stale };
  }

  async function getChapter(id: number): Promise<HqChapterInternal> {
    const { value } = await cached(`chapter:${id}`, metadataTtlMs, async () => {
      const raw = (await graphql(queries.chapter(id))).getChapterById;
      if (!raw || typeof raw !== "object") {
        throw new HqUnavailableError("Capítulo indisponível.");
      }
      if (raw.hq && !isHqAvailableStatus(raw.hq.status)) {
        throw new HqUnavailableError("Capítulo indisponível.");
      }
      const pictures = (Array.isArray(raw.pictures) ? raw.pictures : [])
        .map((picture: any) => validateHqImageUrl(picture?.pictureUrl))
        .filter(Boolean) as string[];
      if (!pictures.length) {
        throw new HqUnavailableError("Capítulo indisponível.");
      }
      const siblings = (Array.isArray(raw.hq?.capitulos) ? raw.hq.capitulos : [])
        .map((chapter: any) => {
          const chapterId = toId(chapter?.id);
          return chapterId
            ? { id: chapterId, number: toNumberOrNull(chapter?.number) }
            : null;
        })
        .filter(Boolean) as Array<{ id: number; number: number | null }>;
      const { previousChapterId, nextChapterId } = computePrevNext(siblings, id);
      rememberChapterMeta(id, toId(raw.hq?.id), String(raw.hq?.name ?? "").trim() || null, toNumberOrNull(raw.number));
      return {
        id,
        provider: "hqnow",
        kind: "comics",
        name: String(raw.name ?? "").trim() || `Capítulo ${raw.number ?? ""}`.trim(),
        number: toNumberOrNull(raw.number),
        seriesId: toId(raw.hq?.id),
        seriesName: String(raw.hq?.name ?? "").trim() || null,
        pictures,
        previousChapterId,
        nextChapterId,
      } as HqChapterInternal;
    });
    return value;
  }

  // ---- ticket de leitura (amarrado uid + capítulo) ----
  function ticketPayload(uid: string, chapterId: HqId, expiresAt: number): string {
    return `hq-chapter:v1:${uid}:${chapterId}:${expiresAt}`;
  }

  function issueTicket(
    uid: string,
    chapterId: HqId,
    accessUntil?: number | null,
  ): { ticket: string; expiresAt: number } {
    // Acesso temporário (teste de 30 min) capa o ticket no fim da
    // janela: min(6h, fim da janela) — página não lê depois do teste.
    const ttlExpiry = Date.now() + ticketTtlMs;
    const expiresAt =
      typeof accessUntil === "number" && Number.isFinite(accessUntil)
        ? Math.min(ttlExpiry, accessUntil)
        : ttlExpiry;
    const sig = signProxyUrl(ticketPayload(uid, chapterId, expiresAt));
    const uidPart = Buffer.from(uid, "utf8").toString("base64url");
    return { ticket: `${expiresAt}.${uidPart}.${sig}`, expiresAt };
  }

  function verifyTicket(ticket: string, chapterId: HqId): { uid: string; expiresAt: number } | null {
    const match = /^(\d{10,16})\.([A-Za-z0-9_-]{1,256})\.([0-9a-f]{64})$/.exec(
      String(ticket || "").trim(),
    );
    if (!match) return null;
    const expiresAt = Number(match[1]);
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
    let uid = "";
    try {
      uid = Buffer.from(match[2], "base64url").toString("utf8");
    } catch {
      return null;
    }
    if (!uid) return null;
    return verifyProxySignature(ticketPayload(uid, chapterId, expiresAt), match[3])
      ? { uid, expiresAt }
      : null;
  }

  // ---- proxy de imagem com cache em disco ----
  // Compartilhado com Jon/MangaLivre (hqProviders.ts) via
  // getProxiedImage: mesmo diretório, mesmo teto/prune LRU, mesma
  // validação de conteúdo — cada provedor entra com a allowlist de
  // host dele (validate) e o referer do site dele.
  interface ProxiedImageOptions {
    validate?: (raw: unknown) => string | null;
    referer?: string;
    label?: string;
  }

  async function fetchImage(
    url: string,
    opts: ProxiedImageOptions = {},
  ): Promise<{ buffer: Buffer; contentType: string }> {
    const validate = opts.validate || ((raw: unknown) => validateHqImageUrl(raw));
    const label = opts.label || "HQ Now";
    let current = url;
    for (let hop = 0; hop <= 3; hop++) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, imageTimeoutMs);
      let response: any;
      try {
        response = await fetchFn(current, {
          redirect: "manual",
          headers: {
            accept: "image/avif,image/webp,image/png,image/jpeg,image/*",
            referer: opts.referer || `${hqSiteUrl()}/`,
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
          signal: controller.signal,
        });
      } catch (err: any) {
        if (timedOut || err?.name === "TimeoutError" || err?.name === "AbortError") {
          throw new HqUpstreamError(`Timeout ao buscar imagem (${label}).`, { timeout: true });
        }
        throw new HqUpstreamError(`Falha ao buscar imagem (${label}): ${err?.message || err}`);
      } finally {
        clearTimeout(timer);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.("location");
        const next = location ? validate(new URL(location, current).toString()) : null;
        if (!next) throw new HqUpstreamError(`${label} redirecionou a imagem pra host inválido.`);
        current = next;
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new HqUpstreamError(`Imagem (${label}) respondeu HTTP ${response.status}.`, {
          statusCode: response.status,
        });
      }
      const declaredLength = Number(response.headers?.get?.("content-length") || 0);
      if (declaredLength > pageMaxBytes) {
        throw new HqUpstreamError(`Imagem (${label}) excedeu o tamanho máximo.`);
      }
      let buffer: Buffer;
      try {
        const capped = await readBytesWithCap(response, pageMaxBytes);
        if (capped.exceeded) {
          throw new HqUpstreamError(`Imagem (${label}) excedeu o tamanho máximo.`);
        }
        buffer = Buffer.from(capped.bytes);
      } catch (err: any) {
        if (err instanceof HqUpstreamError) throw err;
        throw new HqUpstreamError(`Falha ao ler imagem (${label}): ${err?.message || err}`);
      }
      if (!buffer.length) throw new HqUpstreamError(`Imagem (${label}) veio vazia.`);
      const headerType = String(response.headers?.get?.("content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      let contentType: string | null = null;
      if (headerType.startsWith("image/")) {
        // HTML disfarçado de imagem não passa (exceto SVG, que é texto).
        if (headerType !== "image/svg+xml" && buffer[0] === 0x3c) {
          throw new HqUpstreamError(`${label} não retornou uma imagem válida.`);
        }
        contentType = headerType;
      } else {
        contentType = sniffRasterType(buffer);
      }
      if (!contentType) throw new HqUpstreamError(`${label} não retornou uma imagem válida.`);
      return { buffer, contentType };
    }
    throw new HqUpstreamError(`Imagem (${label}) redirecionou demais.`);
  }

  function imageCachePaths(key: string): { bin: string; meta: string } {
    const hash = crypto.createHash("sha256").update(key).digest("hex");
    const dir = cacheDir();
    return { bin: path.join(dir, `${hash}.bin`), meta: path.join(dir, `${hash}.json`) };
  }

  interface DiskImageMeta {
    url: string;
    contentType: string;
    etag: string;
  }
  // Meta (url/contentType/etag) em memória: hit de capa/página não relê
  // nem reparseia o .json, não re-hasheia o buffer pro ETag e não faz
  // utimes a cada request — só lê o .bin que vai na resposta.
  const imageMetaCache = new Map<string, DiskImageMeta>();
  const imageTouchAt = new Map<string, number>();
  const imageInflight = new Map<string, Promise<HqImage>>();
  const IMAGE_TOUCH_INTERVAL_MS = 60 * 60 * 1000; // LRU com granularidade de 1h basta

  function rememberImageMeta(key: string, meta: DiskImageMeta): void {
    if (!imageMetaCache.has(key) && imageMetaCache.size > 5000) imageMetaCache.clear();
    imageMetaCache.set(key, meta);
  }

  async function readDiskImage(
    key: string,
  ): Promise<{ buffer: Buffer; contentType: string; url: string; etag: string } | null> {
    const { bin, meta } = imageCachePaths(key);
    const known = imageMetaCache.get(key);
    if (known) {
      try {
        const buffer = await fs.promises.readFile(bin);
        if (buffer.length) return { buffer, ...known };
      } catch {
        /* podado/fora do disco: esquece o meta e cai pro fetch */
      }
      imageMetaCache.delete(key);
      return null;
    }
    try {
      const [buffer, metaText] = await Promise.all([
        fs.promises.readFile(bin),
        fs.promises.readFile(meta, "utf8"),
      ]);
      const parsed = JSON.parse(metaText);
      if (!buffer.length || typeof parsed?.url !== "string" || typeof parsed?.contentType !== "string") {
        return null;
      }
      const diskMeta: DiskImageMeta = {
        url: parsed.url,
        contentType: parsed.contentType,
        // ETag gravado na escrita; meta legado sem etag hasheia uma vez
        // e persiste pra nunca mais hashear esse arquivo.
        etag: typeof parsed.etag === "string" && parsed.etag ? parsed.etag : etagOf(buffer),
      };
      rememberImageMeta(key, diskMeta);
      if (!parsed.etag) {
        void fs.promises
          .writeFile(meta, JSON.stringify({ ...parsed, etag: diskMeta.etag }))
          .catch(() => {});
      }
      return { buffer, ...diskMeta };
    } catch {
      return null;
    }
  }

  async function getImageInternal(
    key: string,
    resolveUrl: () => Promise<string | null>,
    opts: ProxiedImageOptions = {},
  ): Promise<HqImage> {
    const disk = await readDiskImage(key);
    let url: string | null;
    try {
      url = await resolveUrl();
    } catch (err) {
      // Upstream fora mas imagem já em disco: serve o cache (ticket já
      // validado pela rota). Indisponível confirmado nunca serve cache.
      if (disk && err instanceof HqUpstreamError) {
        return { buffer: disk.buffer, contentType: disk.contentType, etag: disk.etag };
      }
      throw err;
    }
    if (!url) throw new HqUnavailableError("Imagem indisponível.", "HQ_IMAGE_UNAVAILABLE");
    if (disk && disk.url === url) {
      const lastTouch = imageTouchAt.get(key) || 0;
      if (Date.now() - lastTouch > IMAGE_TOUCH_INTERVAL_MS) {
        imageTouchAt.set(key, Date.now());
        const { bin } = imageCachePaths(key);
        const now = new Date();
        void fs.promises.utimes(bin, now, now).catch(() => {});
      }
      return { buffer: disk.buffer, contentType: disk.contentType, etag: disk.etag };
    }
    const fetched = await fetchImage(url, opts);
    const etag = etagOf(fetched.buffer); // hash uma vez, na escrita
    try {
      const { bin, meta } = imageCachePaths(key);
      await fs.promises.mkdir(cacheDir(), { recursive: true });
      const tmp = `${bin}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      await fs.promises.writeFile(tmp, fetched.buffer);
      await fs.promises.rename(tmp, bin);
      await fs.promises.writeFile(
        meta,
        JSON.stringify({ url, contentType: fetched.contentType, etag, at: Date.now() }),
      );
      rememberImageMeta(key, { url, contentType: fetched.contentType, etag });
      imageTouchAt.set(key, Date.now());
      await pruneHqImageCache(cacheDir(), cacheMaxBytes());
    } catch (err) {
      console.warn("[hqNow] Falha ao gravar cache de imagem:", (err as any)?.message || err);
    }
    return { buffer: fetched.buffer, contentType: fetched.contentType, etag };
  }

  function getImage(
    key: string,
    resolveUrl: () => Promise<string | null>,
    opts: ProxiedImageOptions = {},
  ): Promise<HqImage> {
    const pending = imageInflight.get(key);
    if (pending) return pending;
    const promise = getImageInternal(key, resolveUrl, opts).finally(() => {
      imageInflight.delete(key);
    });
    imageInflight.set(key, promise);
    return promise;
  }

  function etagOf(buffer: Buffer): string {
    return `"${crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 32)}"`;
  }

  async function getPageImage(chapterId: number, page: number): Promise<HqImage> {
    return getImage(`page:${chapterId}:${page}`, async () => {
      const chapter = await getChapter(chapterId);
      const url = chapter.pictures[page - 1];
      if (!url) throw new HqUnavailableError("Página indisponível.", "HQ_PAGE_UNAVAILABLE");
      return url;
    });
  }

  async function getCoverImage(seriesId: number): Promise<HqImage> {
    return getImage(`cover:${seriesId}`, async () => {
      const known = coverBySeries.get(seriesId);
      if (known) return known;
      await getSeries(seriesId);
      return coverBySeries.get(seriesId) || null;
    });
  }

  // ---- probe do monitor admin (leve + cacheado) ----
  let probeCache: { at: number; result: HqHealthResult } | null = null;
  async function probeHealth(fresh = false): Promise<HqHealthResult> {
    const ttl = probeCache?.result.status === "ONLINE" ? 60 * 1000 : 30 * 1000;
    if (!fresh && probeCache && Date.now() - probeCache.at < ttl) {
      return probeCache.result;
    }
    const start = Date.now();
    let result: HqHealthResult;
    try {
      const data = await graphql(queries.probe);
      if (!Array.isArray(data.getRecentlyUpdatedHqs)) {
        throw new HqUpstreamError("HQ Now retornou dados inválidos no probe.");
      }
      result = {
        name: "Catálogo HQ Now",
        url: hqSiteUrl(),
        category: "catalog",
        status: "ONLINE",
        latencyMs: Date.now() - start,
        statusCode: 200,
        note: `GraphQL respondeu com ${data.getRecentlyUpdatedHqs.length} HQ(s) atualizada(s) — catálogo de quadrinhos no ar.`,
      };
    } catch (err: any) {
      if (err instanceof HqUpstreamError && err.timeout) {
        result = {
          name: "Catálogo HQ Now",
          url: hqSiteUrl(),
          category: "catalog",
          status: "NAO_CONFIRMADO",
          latencyMs: null,
          statusCode: 0,
          note: "Timeout ao consultar o GraphQL do HQ Now — resultado inconclusivo neste probe; re-sonda automática.",
        };
      } else {
        result = {
          name: "Catálogo HQ Now",
          url: hqSiteUrl(),
          category: "catalog",
          status: "OFFLINE",
          latencyMs: null,
          statusCode: err instanceof HqUpstreamError ? err.statusCode : 0,
          error: String(err?.message || err),
        };
      }
    }
    probeCache = { at: Date.now(), result };
    return result;
  }

  /**
   * Aquece home + Marvel(3)/DC(1) em paralelo (só metadados, sem baixar
   * capa). Pra chamar no boot: a primeira visita não paga o upstream
   * frio. Nunca rejeita — devolve o que conseguiu aquecer.
   */
  async function warmCache(): Promise<{
    home: boolean;
    publishers: Record<number, boolean>;
  }> {
    const publisherIds = Object.keys(HQ_PUBLISHERS).map(Number);
    const [homeResult, ...publisherResults] = await Promise.allSettled([
      getHome(),
      ...publisherIds.map((id) => getPublisher(id, 0, 1)),
    ]);
    const publishers: Record<number, boolean> = {};
    publisherIds.forEach((id, index) => {
      publishers[id] = publisherResults[index]?.status === "fulfilled";
    });
    return { home: homeResult.status === "fulfilled", publishers };
  }

  // ---- controle admin (hqSettings): stats + limpar memória ----
  // Aditivo pro painel /api/admin/hq-control: troca de domínio precisa
  // descartar metadados/capas do host velho (coverBySeries não expira
  // sozinho) e "limpar cache" tem que limpar a memória também, não só
  // o disco. Inflight não é cancelado — só o cache assentado cai.
  function getCacheStats(): { metadataEntries: number; coverEntries: number; inflight: number } {
    return {
      metadataEntries: metaCache.size,
      coverEntries: coverBySeries.size,
      inflight: inflight.size,
    };
  }

  function clearMetadataCaches(): { metadataEntries: number; coverEntries: number } {
    const cleared = { metadataEntries: metaCache.size, coverEntries: coverBySeries.size };
    metaCache.clear();
    failureCache.clear();
    coverBySeries.clear();
    probeCache = null;
    return cleared;
  }

  function getKnownChapterMeta(chapterId: number) {
    return knownChapterMeta.get(chapterId) || null;
  }

  function getKnownSeriesName(seriesId: number): string | null {
    return knownSeriesNames.get(seriesId) || null;
  }

  return {
    getHome,
    getPublisher,
    getPublisherCatalog,
    getKnownChapterMeta,
    getKnownSeriesName,
    /** Proxy de imagem no cache em disco compartilhado (Jon/MangaLivre). */
    getProxiedImage: getImage,
    search,
    getSeries,
    getChapter,
    issueTicket,
    verifyTicket,
    getPageImage,
    getCoverImage,
    probeHealth,
    warmCache,
    getCacheStats,
    clearMetadataCaches,
  };
}

export type HqNowService = ReturnType<typeof createHqNowService>;

export const hqNowService = createHqNowService();

/** Warm do singleton pro boot do servidor (fire-and-forget seguro). */
export function warmHqNowCache(): Promise<{
  home: boolean;
  publishers: Record<number, boolean>;
}> {
  return hqNowService.warmCache();
}
