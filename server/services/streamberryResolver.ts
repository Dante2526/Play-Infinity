/**
 * ============================================================================
 * PLAY INFINITY — RESOLVER STREAMBERRY (3ª FONTE LIVE + VIDARA HD + LULU HD)
 * ============================================================================
 *
 * Validado direto da VPS Oracle (06/12/2026):
 *   1. API pública JSON sem cookie e sem Cloudflare Challenge (0,38s da VPS):
 *      - Filme: GET https://streamberry.com.br/api/v1/movies/<slug>-<tmdbId> (ou <slug>)
 *      - Série: GET https://streamberry.com.br/api/v1/series/<slug>-<tmdbId> (ou <slug>)
 *        (já retorna seasons[].episodes[].players[] em 1 única requisição).
 *   2. 3ª Fonte Live de Catálogo: extrai fileIds de BYSE, MixDrop e StreamTape
 *      para lançamentos recentes que ainda não entraram no encontrei/vizer (zero
 *      banda extra na VPS Oracle).
 *   3. Vidara HD (srv_vidara): POST https://czzbgnw.com/api/stream { filecode }
 *      → master.m3u8 1080p Dublado PT-BR (token IP-bound → proxy HLS assinado).
 *   4. Lulu HD (srv_lulu): GET https://lplaygo.com/e/<id> → unpack Dean Edwards
 *      → master.m3u8 1080p Dublado PT-BR (exige Referer → proxy HLS assinado).
 */
import { HLS_PLAYER_ASSET_URL } from "../utils/playerAssets";

import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { isPrivateOrLocalHost } from "../utils/helpers";
import {
  classifyHttpFailureStatus,
  negativeCacheTtlMs,
  readTextWithCap,
  wrapResponseBodyWithTimeout,
  type HttpFailureKind,
} from "../utils/httpSecurity";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { ABR_ESTIMATE_EXPRESSION } from "../utils/playerAbr";
import { SCRUB_CAPTURE_SCRIPT } from "./scrubCaptureScript";
import { createSharedFileCache } from "./sharedFileCache";
import { createProviderCircuitBreaker } from "./providerCircuitBreaker";

// Corpo upstream com teto: excedeu lança (transitório p/ os catch dos
// chamadores) em vez de baixar HTML gigante sem limite na VPS de 1GB.
async function readUpstreamTextWithCap(res: Response, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const { text, exceeded } = await readTextWithCap(res, maxBytes);
  if (exceeded) throw new Error("upstream_body_too_large");
  return text;
}


export const STREAMBERRY_BASE = "https://streamberry.com.br";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const VIDARA_EMBED_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:czzbgnw\.com|vidara\.(?:to|so|org|net))$/i;
// luplaylu.com: destino atual do redirect de lplaygo.com/e/<id> (12/12/2026);
// sem ele o hop do redirect era rejeitado e o Lulu nunca resolvia.
const LULU_EMBED_HOST_RE = /^(?:[a-z0-9-]+\.)*(?:lplaygo\.com|luplaylu\.com|luluvdo\.com|lulustream\.com|luluvid\.com)$/i;
const STREAMBERRY_CDN_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:s1q2105\.com|97bf1\.com|cdn-tnmr\.org|tnmr\.org|czzbgnw\.com|lplaygo\.com|luplaylu\.com|vidara\.(?:to|so|org|net)|luluvdo\.com|lulustream\.com)$/i;

export type StreamberryProvider = "vidara" | "lulu";

export interface StreamberryPlayerEntry {
  serverName: string;
  embedUrl: string;
  /** "unknown" = sem evidência de áudio; nunca rotulado como dublado. */
  audio: "dub" | "leg" | "unknown";
  quality?: string;
}

export type StreamberryFailureKind = HttpFailureKind;

export interface StreamberryCatalogIds {
  byse?: string;
  mixdrop?: string;
  streamtape?: string;
  audio: "Dublado" | "Legendado" | "";
}

export interface StreamberryIdentity {
  provider: StreamberryProvider;
  id?: string;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name: string;
}

export interface StreamberryStreamResolution {
  /** Identidade p/ re-resolver quando o manifesto morre (pausa longa). */
  identity?: StreamberryIdentity;
  available: boolean;
  provider: StreamberryProvider;
  m3u8?: string;
  referer?: string;
  origin?: string;
  title?: string;
  /** Áudio desconhecido é "unknown" (B2), nunca convertido em legendado. */
  audio: "dub" | "leg" | "unknown";
  audioUnknown?: boolean;
  resolvedAt: number;
  failureKind?: StreamberryFailureKind;
  /** Negativo mais longo que o padrão (ex.: 429 rate-limit do upstream). */
  negativeTtlMs?: number;
  /** Upstream respondeu 429 (rate-limit por IP) na extração. */
  rateLimited?: boolean;
}

const CATALOG_TTL_OK = 6 * 60 * 60 * 1000; // 6h
const CATALOG_TTL_FAIL = 2 * 60 * 1000; // 2min só p/ falha definitiva (título fora do catálogo)
const CATALOG_TTL_FAIL_TRANSIENT = 60 * 1000; // transitória: no máx. 60s
const STREAM_TTL_OK = 2 * 60 * 60 * 1000; // 2h
const STREAM_TTL_FAIL = 45 * 1000; // 45s (recuperação rápida após timeout pontual)
const STREAM_TTL_FAIL_RATE_LIMITED = 5 * 60 * 1000; // 429: não martelar o upstream

/** TTL do cache negativo do catálogo conforme o tipo de falha (pura, testável). */
export function streamberryNegativeCacheTtlMs(kind: StreamberryFailureKind | undefined): number {
  return negativeCacheTtlMs(kind, CATALOG_TTL_FAIL, CATALOG_TTL_FAIL_TRANSIENT);
}

export { classifyHttpFailureStatus as classifyStreamberryFailureStatus };
const MAX_CACHE_ENTRIES = 600;

interface CachedPlayers {
  players: StreamberryPlayerEntry[];
  title?: string;
  resolvedAt: number;
  failureKind?: StreamberryFailureKind;
}

/**
 * Catálogo cacheado POR SÉRIE (payload bruto da API), não por episódio:
 * a API já devolve seasons[].episodes[].players[] numa requisição só, então
 * trocar de episódio não refaz a consulta. Episódio ausente revalida o
 * catálogo após CATALOG_TTL_FAIL (episódio novo não espera o TTL de 6h).
 */
interface CachedCatalog {
  data: any | null;
  title?: string;
  resolvedAt: number;
  failureKind?: StreamberryFailureKind;
}
const catalogCache = new Map<string, CachedCatalog>();
const catalogInFlight = new Map<string, Promise<CachedCatalog>>();
// Resolução de stream compartilhada entre workers PM2 (arquivo atômico).
const streamShared = createSharedFileCache<StreamberryStreamResolution>({
  name: "streamberry-resolve-cache.json",
  maxEntries: MAX_CACHE_ENTRIES,
  validate: (value): value is StreamberryStreamResolution => {
    const v = value as StreamberryStreamResolution | null;
    return !!v && typeof v === "object" && typeof v.available === "boolean" &&
      typeof v.resolvedAt === "number";
  },
});
const streamCache = {
  get: (key: string) => streamShared.get(key),
  set: (key: string, value: StreamberryStreamResolution) =>
    streamShared.set(key, value, value.resolvedAt + STREAM_TTL_OK),
  delete: (key: string) => streamShared.delete(key),
  clear: () => streamShared.clear(),
  get size() { return streamShared.size; },
  keys: () => streamShared.keys(),
};
const streamInFlight = new Map<string, Promise<StreamberryStreamResolution>>();
const streamberryBreaker = createProviderCircuitBreaker();
// Identidade por m3u8 PERSISTENTE e separada do cache de resolução
// (mesmo modelo do AniDigital): o wrapper guarda o streamUrl assinado
// da abertura e o reusa em TODA pausa longa. Se a identidade vivesse só
// no streamCache, um segmento .ts 403 invalidava a resolução e o
// manifesto seguinte (mesma URL antiga) achava identities=[] -> 502,
// e a 2ª pausa repetia o streamUrl morto sem ponte pra re-resolver.
// Invalidar a resolução NUNCA apaga esta ponte; ela expira sozinha
// (6h, TTL do catálogo — cobre sessão/pausas além dos 2h do stream).
const identityByUrlShared = createSharedFileCache<StreamberryIdentity>({
  name: "streamberry-identity-by-url.json",
  maxEntries: MAX_CACHE_ENTRIES,
  validate: (value): value is StreamberryIdentity => {
    const v = value as StreamberryIdentity | null;
    return !!v && typeof v === "object" && typeof v.name === "string" &&
      (v.provider === "vidara" || v.provider === "lulu") &&
      (v.type === "movie" || v.type === "tv");
  },
});

function recordStreamberryIdentity(
  m3u8: string | undefined,
  identity: StreamberryIdentity | undefined,
): void {
  if (!m3u8 || !identity?.name) return;
  try {
    // Hit de cache chama isto toda vez: só grava (persist em disco)
    // quando a ponte ainda não existe ou mudou de identidade.
    const existing = identityByUrlShared.get(m3u8);
    if (existing && existing.provider === identity.provider &&
        existing.name === identity.name && existing.id === identity.id &&
        existing.season === identity.season && existing.episode === identity.episode) return;
    identityByUrlShared.set(m3u8, identity, Date.now() + CATALOG_TTL_OK);
  } catch { /* mapa é best-effort */ }
}

/** URL de mídia pertence à pasta do m3u8 conhecido (variante/segmento)? */
function streamberryMediaUrlMatchesM3u8(m3u8: string, target: string, targetUrl: URL): boolean {
  if (m3u8 === target) return true;
  try {
    const knownUrl = new URL(m3u8);
    const dir = knownUrl.pathname.slice(0, knownUrl.pathname.lastIndexOf("/") + 1);
    return knownUrl.origin === targetUrl.origin && dir.length > 1 &&
      targetUrl.pathname.startsWith(dir);
  } catch { return false; }
}

export function clearStreamberryCache(): void {
  catalogCache.clear();
  catalogInFlight.clear();
  streamCache.clear();
  identityByUrlShared.clear();
  streamInFlight.clear();
  streamberryBreaker.reset();
  vidaraSessions.clear();
}

/**
 * Invalidação cirúrgica por URL de mídia morta (401/403/404/410 no proxy
 * HLS): derruba só as resoluções cujo m3u8 é essa URL ou cuja pasta é a
 * mesma (variante/segmento derivado do manifesto cacheado). Catálogo e
 * demais títulos ficam intactos — nada de clear global.
 */
export function invalidateStreamberryByMediaUrl(mediaUrl: string): number {
  return invalidateStreamberryIdentitiesByMediaUrl(mediaUrl).removed;
}

/** Como acima, devolvendo as identidades p/ o proxy re-resolver e
 *  servir o manifesto novo na mesma requisição (pausa longa). */
export function invalidateStreamberryIdentitiesByMediaUrl(mediaUrl: string): { identities: StreamberryIdentity[]; removed: number } {
  const target = String(mediaUrl || "").trim();
  if (!target) return { identities: [], removed: 0 };
  let targetUrl: URL | null = null;
  try { targetUrl = new URL(target); } catch { return { identities: [], removed: 0 }; }
  const identities: StreamberryIdentity[] = [];
  const seen = new Set<string>();
  const pushIdentity = (identity: StreamberryIdentity | undefined) => {
    if (!identity?.name) return;
    const key = `${identity.provider}:${identity.id || ""}:${identity.type}:` +
      `${identity.season || 0}:${identity.episode || 0}:${identity.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    identities.push(identity);
  };
  // Ponte persistente primeiro (exata ou pela pasta do segmento morto):
  // sobrevive à invalidação, então manifesto/2ª pausa com a URL antiga
  // ainda re-resolve mesmo depois do .ts 403 ter derrubado o cache.
  for (const knownM3u8 of [...identityByUrlShared.keys()]) {
    if (streamberryMediaUrlMatchesM3u8(knownM3u8, target, targetUrl)) {
      pushIdentity(identityByUrlShared.get(knownM3u8));
    }
  }
  let removed = 0;
  for (const key of [...streamCache.keys()]) {
    const cached = streamCache.get(key);
    if (!cached?.m3u8) continue;
    if (streamberryMediaUrlMatchesM3u8(cached.m3u8, target, targetUrl)) {
      // Resolução antiga sem ponte (persistida antes do mapa): grava a
      // identidade antes de derrubar, pra próxima pausa não ficar órfã.
      recordStreamberryIdentity(cached.m3u8, cached.identity);
      pushIdentity(cached.identity);
      streamCache.delete(key);
      removed += 1;
    }
  }
  return { identities, removed };
}

export function slugifyStreamberryTitle(title: string): string {
  if (!title || typeof title !== "string") return "";
  return title
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|Season\s*\d+|\d+ª\s*Temp(?:orada)?|Epis[óo]dio\s*\d+).*$/i, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 90);
}

/** Título normalizado p/ comparação (sem acentos/pontuação, lowercase). */
export function normalizeStreamberryTitle(t?: string): string {
  if (!t || typeof t !== "string") return "";
  return t
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|Season\s*\d+|\d+ª\s*Temp(?:orada)?|Epis[óo]dio\s*\d+).*$/i, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Compatibilidade de títulos; metadado ausente (vazio) nunca diverge. */
export function streamberryTitlesCompatible(requested: string, candidate: string): boolean {
  const a = normalizeStreamberryTitle(requested);
  const b = normalizeStreamberryTitle(candidate);
  if (!a || !b) return true;
  if (a === b) return true;
  if (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `)) return true;
  const aTokens = new Set(a.split(" ").filter(Boolean));
  const bTokens = new Set(b.split(" ").filter(Boolean));
  const shared = [...aTokens].filter((t) => bTokens.has(t)).length;
  const union = new Set([...aTokens, ...bTokens]).size;
  return union > 0 && shared / union >= 0.5;
}

export interface StreamberryDestinationInput {
  title: string;
  type: "movie" | "tv";
  year?: string | number;
  tmdbId?: string | number;
  /** Payload bruto da API (title/tmdbId/year/type quando presentes). */
  data: any;
}

export interface StreamberryDestinationCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Valida o destino da API antes de aceitar/cachear: só rejeita divergência
 * CLARA — tmdbId diferente, tipo (movie/tv) diferente, ano diferente
 * (tolerância de 1 ano) ou título divergente SEM corroboração do tmdbId
 * (com tmdbId igual, o site pode usar título original/PT diferente).
 * Metadado ausente nunca rejeita.
 */
export function validateStreamberryDestination(
  input: StreamberryDestinationInput
): StreamberryDestinationCheck {
  const data = input.data || {};
  const wantedTmdb = String(input.tmdbId || "").replace(/[^0-9]/g, "");
  const dataTmdb = String(data.tmdbId ?? data.tmdb_id ?? "").replace(/[^0-9]/g, "");
  if (wantedTmdb && dataTmdb && wantedTmdb !== dataTmdb) {
    return { ok: false, reason: "tmdb-divergente" };
  }

  const dataTypeRaw = String(data.type ?? data.mediaType ?? data.media_type ?? "").toLowerCase();
  const dataType = dataTypeRaw === "movie" || dataTypeRaw === "filme"
    ? "movie"
    : dataTypeRaw === "tv" || dataTypeRaw === "series" || dataTypeRaw === "serie" || dataTypeRaw === "série"
      ? "tv"
      : "";
  if (dataType && dataType !== input.type) {
    return { ok: false, reason: "tipo-divergente" };
  }

  const wantedYear = Number(String(input.year || "").replace(/[^0-9]/g, "").slice(0, 4)) || 0;
  if (wantedYear) {
    const dataYear =
      Number(String(data.year ?? data.releaseYear ?? "").replace(/[^0-9]/g, "").slice(0, 4)) ||
      Number(String(data.releaseDate ?? data.firstAirDate ?? data.first_air_date ?? "").slice(0, 4)) ||
      0;
    if (dataYear && Math.abs(dataYear - wantedYear) > 1) {
      return { ok: false, reason: "ano-divergente" };
    }
  }

  const tmdbCorroborates = Boolean(wantedTmdb && dataTmdb && wantedTmdb === dataTmdb);
  const dataTitle = String(data.title ?? data.name ?? "");
  if (dataTitle && !tmdbCorroborates && !streamberryTitlesCompatible(input.title, dataTitle)) {
    return { ok: false, reason: "titulo-divergente" };
  }

  return { ok: true };
}

export function isVidaraEmbedUrl(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && VIDARA_EMBED_HOST_RE.test(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isLuluEmbedUrl(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && LULU_EMBED_HOST_RE.test(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Valida se uma URL de mídia extraída de um embed homologado (Vidara/Lulu) é segura (HTTPS, pública, não-blacklisted). */
export function isSafeStreamberryMediaUrl(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes(".") || isServerBlacklisted(url)) return false;
    return true;
  } catch {
    return false;
  }
}

export function isStreamberryCdnUrl(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && STREAMBERRY_CDN_HOST_RE.test(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Referer aceito no proxy HLS assinado. O host espelho do Vidara ROTACIONA
 * (o embed anuncia `var MIRROR = 'https://<host>/e/<filecode>'` e o
 * navegador migra pra lá — validado 12/12/2026: POST no host antigo =
 * 429 sempre, POST no espelho = 200), então allowlist fixa não cobre.
 * A URL do proxy já é protegida por HMAC (u+r assinados); o referer só
 * vira header pro CDN. Aceita CDN conhecido ou qualquer host HTTPS
 * público fora da blacklist (privado é barrado na rota).
 */
export function isStreamberryRefererUrl(url: string): boolean {
  if (isStreamberryCdnUrl(url)) return true;
  return isSafeStreamberryMediaUrl(url);
}

/**
 * Extrai o host espelho anunciado no HTML do embed Vidara. Só aceita
 * HTTPS, fora da blacklist e com o MESMO filecode no path /e/<filecode>
 * (espelho de outro título/host arbitrário é descartado).
 */
export function parseVidaraMirrorUrl(html: string, filecode: string): string | null {
  const match = String(html || "").match(/var\s+MIRROR\s*=\s*'([^']+)'/);
  if (!match) return null;
  try {
    const parsed = new URL(match[1]);
    if (parsed.protocol !== "https:" || isServerBlacklisted(match[1])) return null;
    const mirrorFilecode = parsed.pathname.match(/\/e\/([a-zA-Z0-9_-]+)/)?.[1];
    if (!mirrorFilecode || mirrorFilecode !== filecode) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

import { unpackDeanEdwards } from "../utils/packer";
export { unpackDeanEdwards };

function setBounded<T>(
  map: { size: number; keys(): IterableIterator<string>; delete(key: string): unknown; set(key: string, value: T): unknown },
  key: string,
  value: T
) {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const firstKey = map.keys().next().value;
    if (firstKey !== undefined) map.delete(firstKey);
  }
  map.set(key, value);
}

/**
 * Fetch com deadline TOTAL (headers + leitura do corpo): o timer só é
 * limpo quando o corpo termina/é cancelado. Usos aqui leem JSON/HTML
 * pequeno logo em seguida — nunca stream de vídeo.
 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<Response> {
  const { timeoutMs = 5000, signal: outerSignal, ...rest } = init;
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (outerSignal?.aborted) controller.abort();
  else outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  const release = () => {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  };
  try {
    const res = await fetch(url, {
      ...rest,
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        "Accept-Language": "pt-BR,pt;q=0.9",
        ...(rest.headers as Record<string, string> | undefined),
      },
    });
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      try { await res.body?.cancel?.(); } catch {}
      controller.abort();
      release();
      const err = new Error("Streamberry: tempo limite excedido.");
      err.name = "TimeoutError";
      throw err;
    }
    return wrapResponseBodyWithTimeout(res, {
      totalTimeoutMs: remaining,
      onTimeout: () => controller.abort(),
      onSettled: release,
    });
  } catch (err) {
    release();
    throw err;
  }
}

function normalizePlayersList(rawPlayers: any[]): StreamberryPlayerEntry[] {
  if (!Array.isArray(rawPlayers)) return [];
  const list: StreamberryPlayerEntry[] = [];
  for (const p of rawPlayers) {
    if (!p || p.isActive === false) continue;
    const embedUrl = String(p.embedUrl || p.url || "").trim();
    if (!embedUrl || !embedUrl.startsWith("https://") || isServerBlacklisted(embedUrl)) continue;
    const serverName = String(p.serverName || p.name || "").trim();
    const audioRaw = `${p.audioType || ""} ${serverName}`.toUpperCase();
    const hasDub = /\bDUBLADO\b|\bDUB\b|\bNACIONAL\b|\bPT-?BR\b/.test(audioRaw);
    const hasLeg = /\bLEGENDADO\b|\bLEG\b|\bSUB\b/.test(audioRaw);
    // Sem evidência de áudio = "unknown" (nunca rotular como dublado).
    const audio: StreamberryPlayerEntry["audio"] = hasDub ? "dub" : hasLeg ? "leg" : "unknown";
    list.push({
      serverName,
      embedUrl,
      audio,
      quality: p.quality ? String(p.quality) : undefined,
    });
  }
  // Prioridade estrita PT-BR (AGENTS.md §1.4): Dublado → desconhecido → Legendado
  const audioRank = (a: StreamberryPlayerEntry["audio"]) => (a === "dub" ? 0 : a === "unknown" ? 1 : 2);
  list.sort((a, b) => audioRank(a.audio) - audioRank(b.audio));
  return list;
}

function extractEpisodePlayersFromSeries(seriesData: any, season: number, episode: number): StreamberryPlayerEntry[] {
  const seasons: any[] = Array.isArray(seriesData?.seasons) ? seriesData.seasons : [];
  if (!seasons.length) return [];

  const getSeasonNum = (s: any, idx: number) => Number(s?.seasonNumber ?? s?.number ?? idx + 1);
  const getEpNum = (ep: any, idx: number) => Number(ep?.episodeNumber ?? ep?.number ?? idx + 1);

  const exactSeason = seasons.find((s, i) => getSeasonNum(s, i) === season);
  if (exactSeason && Array.isArray(exactSeason.episodes)) {
    const exactEp = exactSeason.episodes.find((ep: any, i: number) => getEpNum(ep, i) === episode);
    if (exactEp) return normalizePlayersList(exactEp.players || []);
  }

  // Mapeamento contínuo TMDB (s=1 com episódio maior que a T1): soma os tamanhos das temporadas
  if (season === 1 && episode > 1 && seasons.length > 1) {
    const ordered = [...seasons].sort((a, b) => getSeasonNum(a, 0) - getSeasonNum(b, 0));
    let offset = 0;
    for (const sObj of ordered) {
      const eps: any[] = Array.isArray(sObj?.episodes) ? sObj.episodes : [];
      const maxInSeason = eps.reduce((acc, ep, i) => Math.max(acc, getEpNum(ep, i)), 0);
      if (maxInSeason <= 0) continue;
      if (episode <= offset + maxInSeason) {
        const relEp = episode - offset;
        const hit = eps.find((ep, i) => getEpNum(ep, i) === relEp);
        if (hit) return normalizePlayersList(hit.players || []);
        return [];
      }
      offset += maxInSeason;
    }
  }
  return [];
}

/**
 * Consulta a API pública do Streamberry e retorna a lista de players normalizada
 * (ordenada com Dublado PT-BR na frente). O payload do catálogo é cacheado
 * POR SÉRIE (não por episódio) e deduplicado; os players do episódio são
 * derivados localmente a cada chamada.
 */
interface StreamberryKeyOpts {
  id?: string | number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name: string;
  year?: string | number;
}

/** Chave do catálogo por série/filme (única fonte: fetch e peek). */
function streamberryCatalogKey(opts: StreamberryKeyOpts): string {
  const cleanName = String(opts.name || "")
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|\d+ª\s*Temp).*$/i, "")
    .trim();
  const tmdbNum = opts.id && /^\d+$/.test(String(opts.id)) ? String(opts.id) : "";
  const cleanYear = String(opts.year || "").replace(/[^0-9]/g, "").slice(0, 4);
  return `${opts.type}:${tmdbNum}:${slugifyStreamberryTitle(cleanName)}:${cleanYear}`;
}

/** Players do episódio derivados do payload cacheado (puro, sem rede). */
function deriveStreamberryPlayers(
  catalog: CachedCatalog,
  type: "movie" | "tv",
  season: number,
  episode: number,
): CachedPlayers {
  if (!catalog.data) {
    return { players: [], resolvedAt: catalog.resolvedAt, failureKind: catalog.failureKind || "transient" };
  }
  const players =
    type === "movie"
      ? normalizePlayersList(catalog.data.players || [])
      : extractEpisodePlayersFromSeries(catalog.data, season, episode);
  return {
    players,
    title: catalog.title,
    resolvedAt: catalog.resolvedAt,
    ...(players.length ? {} : { failureKind: "definitive" as const }),
  };
}

/**
 * Peek somente-leitura do catálogo cacheado: players FRESCOS do episódio
 * exato, ou null (sem cache, expirado ou episódio ausente). Nunca faz
 * fetch nem grava — hints de 1ª abertura listam Vidara/Lulu só com
 * evidência já paga. Catálogo é por worker (não compartilhado em disco).
 */
export function peekStreamberryPlayers(opts: StreamberryKeyOpts): CachedPlayers | null {
  if (!String(opts.name || "").trim()) return null;
  const cached = catalogCache.get(streamberryCatalogKey(opts));
  if (!cached?.data) return null;
  const derived = deriveStreamberryPlayers(
    cached,
    opts.type,
    Math.max(1, Number(opts.season) || 1),
    Math.max(1, Number(opts.episode) || 1),
  );
  if (!derived.players.length) return null;
  if (Date.now() - cached.resolvedAt >= CATALOG_TTL_OK) return null;
  return derived;
}

/** Chave do cache de stream resolvido (única fonte: resolver e peek). */
function streamberryStreamKey(opts: StreamberryKeyOpts & { provider: StreamberryProvider }): string {
  const s = Math.max(1, Number(opts.season) || 1);
  const e = Math.max(1, Number(opts.episode) || 1);
  const cleanYear = String(opts.year || "").replace(/[^0-9]/g, "").slice(0, 4);
  // Chave inclui tmdbId (quando houver), título e ano (remakes homônimos).
  const identity = `${opts.id || ""}:${slugifyStreamberryTitle(opts.name)}:${cleanYear}`;
  return `${opts.provider}:${opts.type}:${identity}:${opts.type === "tv" ? `${s}:${e}` : "0"}`;
}

/**
 * Peek somente-leitura do stream já resolvido (cache compartilhado entre
 * workers): resolução FRESCA e disponível, ou null. Sem fetch/gravação;
 * negativo cacheado não vira evidência de ausência.
 */
export function peekStreamberryStream(
  opts: StreamberryKeyOpts & { provider: StreamberryProvider },
): StreamberryStreamResolution | null {
  if (!String(opts.name || "").trim()) return null;
  const cached = streamCache.get(streamberryStreamKey(opts));
  if (!cached?.available || !cached.m3u8) return null;
  if (Date.now() - cached.resolvedAt >= STREAM_TTL_OK) return null;
  return cached;
}

export async function fetchStreamberryPlayers(opts: {
  id?: string | number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name: string;
  year?: string | number;
  force?: boolean;
  /** Deadline absoluto do chamador: limita a espera pelo catálogo. */
  deadlineAt?: number;
}): Promise<CachedPlayers> {
  const cleanName = String(opts.name || "")
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|\d+ª\s*Temp).*$/i, "")
    .trim();
  const s = Math.max(1, Number(opts.season) || 1);
  const e = Math.max(1, Number(opts.episode) || 1);
  const tmdbNum = opts.id && /^\d+$/.test(String(opts.id)) ? String(opts.id) : "";
  const cleanYear = String(opts.year || "").replace(/[^0-9]/g, "").slice(0, 4);
  // Chave do catálogo: série/filme inteiro, sem season/episode.
  const key = streamberryCatalogKey(opts);

  const derive = (catalog: CachedCatalog): CachedPlayers =>
    deriveStreamberryPlayers(catalog, opts.type, s, e);

  if (!opts.force) {
    const cached = catalogCache.get(key);
    if (cached) {
      const age = Date.now() - cached.resolvedAt;
      if (!cached.data) {
        if (age < streamberryNegativeCacheTtlMs(cached.failureKind)) return derive(cached);
      } else {
        const derived = derive(cached);
        // Hit com players: TTL longo. Episódio ausente: revalida após o
        // TTL curto pra episódio recém-publicado não esperar 6h.
        if (derived.players.length ? age < CATALOG_TTL_OK : age < CATALOG_TTL_FAIL) return derived;
      }
    }
  }

  const existing = catalogInFlight.get(key);
  if (existing) {
    if (!opts.force) return existing.then(derive);
    // force/refresh NÃO retorna o job em voo: aguarda e re-consulta (sem loop).
    await existing.catch(() => undefined);
    const newer = catalogInFlight.get(key);
    if (newer && newer !== existing) return newer.then(derive);
  }

  const job = (async (): Promise<CachedCatalog> => {
    // Stale-if-error: refresh forçado que falha transitório não destrói
    // catálogo positivo ainda válido.
    const previousCatalog = catalogCache.get(key);
    const staleCatalog = previousCatalog?.data &&
      Date.now() - previousCatalog.resolvedAt < CATALOG_TTL_OK ? previousCatalog : null;
    const slug = slugifyStreamberryTitle(cleanName);
    if (!slug) {
      const empty: CachedCatalog = { data: null, resolvedAt: Date.now(), failureKind: "definitive" };
      setBounded(catalogCache, key, empty);
      return empty;
    }
    // Freio do catálogo: API em falha transitória repetida falha rápido.
    if (!streamberryBreaker.allow("streamberry-catalog", { force: opts.force })) {
      return staleCatalog || { data: null, resolvedAt: Date.now(), failureKind: "transient" };
    }

    const section = opts.type === "movie" ? "movies" : "series";
    const candidates = [
      ...(tmdbNum ? [`${STREAMBERRY_BASE}/api/v1/${section}/${slug}-${tmdbNum}`] : []),
      `${STREAMBERRY_BASE}/api/v1/${section}/${slug}`,
    ];
    // Deadline do job de catálogo (compartilhado entre chamadores): o
    // orçamento do primeiro chamador limita, mas nunca abaixo de 1,5s pra
    // não envenenar o cache compartilhado com timeout alheio.
    const budgetMs = opts.deadlineAt
      ? Math.max(1500, Math.min(6000, opts.deadlineAt - Date.now()))
      : 6000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);

    try {
      // Consulta slug-tmdbId e slug em paralelo (corta latência fria)
      const results = await Promise.all(
        candidates.map(async (url): Promise<{ data: any; failureKind: StreamberryFailureKind }> => {
          try {
            const res = await fetchWithTimeout(url, {
              headers: { Referer: `${STREAMBERRY_BASE}/`, Accept: "application/json" },
              timeoutMs: Math.min(4500, budgetMs),
              signal: controller.signal,
            });
            if (!res.ok) {
              try { await res.body?.cancel?.(); } catch {}
              return { data: null, failureKind: classifyHttpFailureStatus(res.status) };
            }
            const data: any = await res.json().catch(() => null);
            if (!data || data.error) return { data: null, failureKind: "transient" };
            const check = validateStreamberryDestination({
              title: cleanName,
              type: opts.type,
              year: cleanYear || undefined,
              tmdbId: tmdbNum || undefined,
              data,
            });
            if (!check.ok) return { data: null, failureKind: "definitive" };
            return { data, failureKind: "definitive" };
          } catch {
            return { data: null, failureKind: "transient" };
          }
        })
      );

      const winner = results.find((r) => Boolean(r.data))?.data;
      if (winner) {
        streamberryBreaker.recordSuccess("streamberry-catalog");
        const hit: CachedCatalog = {
          data: winner,
          title: String(winner.title || cleanName),
          resolvedAt: Date.now(),
        };
        setBounded(catalogCache, key, hit);
        return hit;
      }

      const failureKind: StreamberryFailureKind = results.some((r) => r.failureKind === "transient")
        ? "transient"
        : "definitive";
      if (failureKind === "transient") streamberryBreaker.recordTransientFailure("streamberry-catalog");
      else streamberryBreaker.recordDefinitive("streamberry-catalog");
      if (failureKind === "transient" && staleCatalog) return staleCatalog;
      const empty: CachedCatalog = { data: null, resolvedAt: Date.now(), failureKind };
      catalogCache.delete(key);
      setBounded(catalogCache, key, empty);
      return empty;
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {
    if (catalogInFlight.get(key) === job) catalogInFlight.delete(key);
  });

  catalogInFlight.set(key, job);
  return job.then(derive);
}

/**
 * Extrai fileIds de BYSE, MixDrop e StreamTape dos players do Streamberry
 * (priorizando estritamente Dublado PT-BR) para usar o Streamberry como
 * 3ª fonte live de catálogo com zero banda extra na VPS Oracle.
 */
export function extractStreamberryCatalogIds(players: StreamberryPlayerEntry[]): StreamberryCatalogIds | null {
  if (!players.length) return null;
  const pickForAudio = (audio: StreamberryPlayerEntry["audio"]): StreamberryCatalogIds | null => {
    const subset = players.filter((p) => p.audio === audio);
    let byse: string | undefined;
    let mixdrop: string | undefined;
    let streamtape: string | undefined;
    for (const p of subset) {
      const u = p.embedUrl;
      if (!byse && /byse[a-z0-9-]*\.[a-z]+\/e\/([a-zA-Z0-9_-]+)/i.test(u)) {
        byse = u.match(/\/e\/([a-zA-Z0-9_-]+)/i)?.[1];
      } else if (!mixdrop && /(?:mixdrop|mxdrop)\.[a-z]+\/e\/([a-zA-Z0-9_-]+)/i.test(u)) {
        mixdrop = u.match(/\/e\/([a-zA-Z0-9_-]+)/i)?.[1];
      } else if (!streamtape && /streamtape\.[a-z]+\/e\/([a-zA-Z0-9_-]+)/i.test(u)) {
        streamtape = u.match(/\/e\/([a-zA-Z0-9_-]+)/i)?.[1];
      }
    }
    if (!byse && !mixdrop && !streamtape) return null;
    return {
      ...(byse ? { byse } : {}),
      ...(mixdrop ? { mixdrop } : {}),
      ...(streamtape ? { streamtape } : {}),
      // Desconhecido nunca é rotulado Dublado nem Legendado: '' = tier
      // desconhecido (entre dub e leg na seleção).
      audio: audio === "dub" ? "Dublado" : audio === "leg" ? "Legendado" : "",
    };
  };
  return pickForAudio("dub") || pickForAudio("unknown") || pickForAudio("leg");
}

/**
 * Sessão Vidara reutilizada entre extrações (por origem do embed):
 * host espelho descoberto + cookie. Sem reuso, cada título fazia
 * visita+POST com sessão nova — padrão de bot que o upstream limita.
 */
interface VidaraSession {
  mirrorOrigin: string;
  cookie: string;
  at: number;
}
const vidaraSessions = new Map<string, VidaraSession>();
const VIDARA_SESSION_TTL_MS = 10 * 60 * 1000;

/**
 * Backoff de 429 COMPARTILHADO entre workers PM2 (arquivo do cache
 * compartilhado): um 429 num worker cala o Vidara nos dois pelo TTL do
 * negativo. Antes o negativo era por título e o breaker por processo —
 * título novo no outro worker martelava de novo e renovava a janela.
 */
const VIDARA_RATE_LIMIT_KEY = "__vidara_rate_limited__";
function vidaraRateLimitedUntil(): number {
  const hit = streamShared.get(VIDARA_RATE_LIMIT_KEY);
  if (!hit?.rateLimited) return 0;
  return hit.resolvedAt + (hit.negativeTtlMs ?? STREAM_TTL_FAIL_RATE_LIMITED);
}
function recordVidaraRateLimited(): void {
  const now = Date.now();
  streamShared.set(
    VIDARA_RATE_LIMIT_KEY,
    {
      available: false,
      provider: "vidara",
      audio: "unknown",
      audioUnknown: true,
      resolvedAt: now,
      failureKind: "transient",
      negativeTtlMs: STREAM_TTL_FAIL_RATE_LIMITED,
      rateLimited: true,
    },
    now + STREAM_TTL_FAIL_RATE_LIMITED
  );
}

/**
 * Fila serial GLOBAL de extração Vidara (1 por vez neste processo):
 * startup/probe/prewarm de títulos diferentes não disparam POSTs
 * simultâneos no mesmo IP. Quem espera além do deadline desiste sem
 * tocar o upstream.
 */
let vidaraQueue: Promise<unknown> = Promise.resolve();
function enqueueVidaraExtraction<T>(job: () => Promise<T>): Promise<T> {
  const run = vidaraQueue.then(job, job);
  vidaraQueue = run.catch(() => undefined);
  return run;
}

type VidaraExtractResult = { m3u8: string; origin: string; referer: string; rateLimited?: boolean } | null;

async function postVidaraStream(
  origin: string,
  referer: string,
  filecode: string,
  cookie: string,
  signal: AbortSignal | undefined,
  deadlineAt: number
): Promise<VidaraExtractResult> {
  const res = await fetchWithTimeout(`${origin}/api/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/plain, */*",
      Origin: origin,
      Referer: referer,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    // Igual ao embed no navegador: detectCodecs() só devolve subconjunto
    // de ["av1","h265"] (geralmente []); avc1/mp4a nunca é enviado.
    body: JSON.stringify({ filecode, device: "web", codecs: [] }),
    timeoutMs: Math.max(1, Math.min(5000, deadlineAt - Date.now())),
    signal,
  });
  if (!res.ok) {
    const rateLimited = res.status === 429;
    try { await res.body?.cancel?.(); } catch {}
    if (rateLimited) recordVidaraRateLimited();
    return rateLimited ? { m3u8: "", origin, referer: `${origin}/`, rateLimited } : null;
  }
  const data: any = await res.json().catch(() => null);
  const rawUrl = String(data?.streaming_url || data?.file || "").replace(/\\\//g, "/").trim();
  if (!rawUrl || !isSafeStreamberryMediaUrl(rawUrl)) return null;
  const cdnHost = new URL(rawUrl).hostname;
  if (await isPrivateOrLocalHost(cdnHost)) return null;
  return { m3u8: rawUrl, origin, referer: `${origin}/` };
}

async function visitVidaraPage(
  url: string,
  signal: AbortSignal | undefined,
  deadlineAt: number
): Promise<{ cookie: string; html: string }> {
  const page = await fetchWithTimeout(url, {
    timeoutMs: Math.max(1, Math.min(4000, deadlineAt - Date.now())),
    signal,
  });
  const setCookies = (page.headers as any).getSetCookie?.() as string[] | undefined;
  const cookie = setCookies?.length ? setCookies.map((c) => c.split(";")[0]).join("; ") : "";
  const html = await readUpstreamTextWithCap(page, 2 * 1024 * 1024).catch(() => "");
  return { cookie, html: html.slice(0, 512 * 1024) };
}

/**
 * Extrai master.m3u8 do Vidara via POST /api/stream SEGUINDO O ESPELHO.
 *
 * Causa do 429 crônico (validado 12/12/2026 de IP novo, fora da VPS):
 * o embed anuncia `var MIRROR = 'https://<host-rotativo>/e/<filecode>'`
 * e o navegador migra pra lá antes de chamar a API. POST no host antigo
 * (czzbgnw.com) responde 429 "Too many requests" SEMPRE — não era só
 * janela de IP nem payload; POST no espelho, com visita+cookie, = 200
 * com streaming_url. Serializar/backoff no host antigo nunca destravava.
 *
 * Agora: descobre o espelho no HTML do embed (mesmo filecode), visita o
 * espelho (cookie), POSTa lá. Sessão (espelho+cookie) é reutilizada por
 * 10min — extração seguinte vai direto ao POST. Fila serial global +
 * backoff compartilhado entre workers impedem re-disparar o limite.
 */
export async function extractVidaraM3u8(
  embedUrl: string,
  signal?: AbortSignal,
  deadlineAt = Date.now() + 5000
): Promise<VidaraExtractResult> {
  if (!isVidaraEmbedUrl(embedUrl) || isServerBlacklisted(embedUrl)) return null;
  return enqueueVidaraExtraction(async (): Promise<VidaraExtractResult> => {
    try {
      const parsed = new URL(embedUrl);
      if (await isPrivateOrLocalHost(parsed.hostname)) return null;
      const filecode = parsed.pathname.match(/\/e\/([a-zA-Z0-9_-]+)/)?.[1];
      if (!filecode) return null;

      // Backoff compartilhado ativo: nem visita o upstream.
      if (vidaraRateLimitedUntil() > Date.now()) {
        return { m3u8: "", origin: parsed.origin, referer: `${parsed.origin}/`, rateLimited: true };
      }
      // Esperou na fila além do deadline: desiste sem tocar o upstream.
      if (deadlineAt - Date.now() <= 0 || signal?.aborted) return null;

      // Sessão quente: POST direto no espelho com o cookie guardado.
      const session = vidaraSessions.get(parsed.origin);
      if (session && Date.now() - session.at < VIDARA_SESSION_TTL_MS) {
        const direct = await postVidaraStream(
          session.mirrorOrigin,
          `${session.mirrorOrigin}/e/${filecode}`,
          filecode,
          session.cookie,
          signal,
          deadlineAt
        ).catch(() => null);
        if (direct?.m3u8 || direct?.rateLimited) return direct;
        // Sessão/espeho morreu: descarta e redescobre abaixo.
        vidaraSessions.delete(parsed.origin);
        if (deadlineAt - Date.now() <= 0 || signal?.aborted) return null;
      }

      // Descoberta: visita o embed, lê o espelho anunciado.
      const embedPage = await visitVidaraPage(embedUrl, signal, deadlineAt).catch(
        () => ({ cookie: "", html: "" })
      );
      const mirrorUrl = parseVidaraMirrorUrl(embedPage.html, filecode);
      let targetOrigin = parsed.origin;
      let targetReferer = embedUrl;
      let cookie = embedPage.cookie;
      if (mirrorUrl) {
        const mirror = new URL(mirrorUrl);
        if (mirror.origin !== parsed.origin) {
          if (await isPrivateOrLocalHost(mirror.hostname)) return null;
          const mirrorPage = await visitVidaraPage(mirrorUrl, signal, deadlineAt).catch(
            () => ({ cookie: "", html: "" })
          );
          targetOrigin = mirror.origin;
          targetReferer = mirrorUrl;
          cookie = mirrorPage.cookie || cookie;
        }
      }

      const result = await postVidaraStream(targetOrigin, targetReferer, filecode, cookie, signal, deadlineAt);
      if (result?.m3u8) {
        vidaraSessions.set(parsed.origin, { mirrorOrigin: targetOrigin, cookie, at: Date.now() });
      }
      return result;
    } catch {
      return null;
    }
  });
}

/**
 * Extrai master.m3u8 do Lulu (lplaygo.com) via unpack Dean Edwards com
 * proteção anti-SSRF. Os hops dividem o MESMO deadline do candidato
 * (antes: 3 hops × 5s = até 15s por candidato, em série sem limite).
 */
export async function extractLuluM3u8(
  embedUrl: string,
  signal?: AbortSignal,
  deadlineAt = Date.now() + 6000
): Promise<{ m3u8: string; origin: string; referer: string } | null> {
  if (!isLuluEmbedUrl(embedUrl) || isServerBlacklisted(embedUrl)) return null;
  try {
    let currentUrl = embedUrl;
    let html = "";
    let finalOrigin = new URL(embedUrl).origin;

    for (let hop = 0; hop < 3; hop++) {
      if (signal?.aborted || deadlineAt - Date.now() <= 0) return null;
      if (!isLuluEmbedUrl(currentUrl) || isServerBlacklisted(currentUrl)) return null;
      const parsed = new URL(currentUrl);
      if (await isPrivateOrLocalHost(parsed.hostname)) return null;
      finalOrigin = parsed.origin;
      const res = await fetchWithTimeout(currentUrl, {
        timeoutMs: Math.max(1, Math.min(5000, deadlineAt - Date.now())),
        redirect: "manual",
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        try { await res.body?.cancel?.(); } catch {}
        if (!loc) return null;
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch {}
        return null;
      }
      html = await readUpstreamTextWithCap(res, 2 * 1024 * 1024);
      break;
    }

    if (!html) return null;
    const unpacked = unpackDeanEdwards(html);
    const combined = `${html}\n${unpacked}`.replace(/\\\//g, "/");
    for (const m of combined.matchAll(/https?:\/\/[^"'\s\\<>]+\.m3u8[^"'\s\\<>]*/gi)) {
      const candidate = m[0].replace(/&amp;/g, "&").trim();
      if (isSafeStreamberryMediaUrl(candidate)) {
        const cdnHost = new URL(candidate).hostname;
        if (await isPrivateOrLocalHost(cdnHost)) continue;
        return { m3u8: candidate, origin: finalOrigin, referer: `${finalOrigin}/` };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Resolve stream HLS de Vidara HD via Streamberry (Dublado PT-BR primeiro). Lulu removido. */
export async function resolveStreamberryProviderStream(opts: {
  id?: string | number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name: string;
  year?: string | number;
  provider: StreamberryProvider;
  force?: boolean;
  /** Deadline TOTAL (catálogo + extração). Padrão 10s. */
  deadlineMs?: number;
}): Promise<StreamberryStreamResolution> {
  // Lulu removido em 2026-12-29 (origem morta): nenhum chamador fura a
  // trava da rota — falha imediata, sem rede nem cache (auditoria v209:
  // o cast consultava o provedor morto e esperava o deadline inteiro).
  if (opts.provider === "lulu") {
    return {
      available: false,
      provider: "lulu",
      audio: "unknown",
      audioUnknown: true,
      resolvedAt: Date.now(),
      failureKind: "definitive",
    };
  }
  const s = Math.max(1, Number(opts.season) || 1);
  const e = Math.max(1, Number(opts.episode) || 1);
  const key = streamberryStreamKey(opts);

  if (!opts.force) {
    const cached = streamCache.get(key);
    if (cached) {
      const ttl = cached.available ? STREAM_TTL_OK : (cached.negativeTtlMs ?? STREAM_TTL_FAIL);
      if (Date.now() - cached.resolvedAt < ttl) {
        // Hit antigo sem ponte persistente: registra antes de servir.
        if (cached.available) recordStreamberryIdentity(cached.m3u8, cached.identity);
        return cached;
      }
    }
  }

  const existing = streamInFlight.get(key);
  if (existing) {
    if (!opts.force) return existing;
    // force/refresh NÃO retorna o job em voo: aguarda e re-resolve (sem loop).
    // O force também é repassado ao catálogo (fetchStreamberryPlayers).
    await existing.catch(() => undefined);
    const newer = streamInFlight.get(key);
    if (newer && newer !== existing) return newer;
  }

  const job = (async (): Promise<StreamberryStreamResolution> => {
    const fail: StreamberryStreamResolution = {
      available: false,
      provider: opts.provider,
      // Falha nunca afirma dublagem.
      audio: "unknown",
      audioUnknown: true,
      resolvedAt: Date.now(),
      failureKind: "transient",
    };
    const previousStream = streamCache.get(key);
    const staleStream = previousStream?.available && previousStream.m3u8 &&
      Date.now() - previousStream.resolvedAt < STREAM_TTL_OK ? previousStream : null;
    // Deadline TOTAL do job; o abort propaga pra extração de cada candidato.
    const deadlineAt = Date.now() + Math.max(1, opts.deadlineMs ?? 10000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, deadlineAt - Date.now()));
    try {
      // Freio por provedor (vidara/lulu separados): extração transitória
      // repetida abre o breaker e falha rápido. Force fura.
      if (!streamberryBreaker.allow(opts.provider, { force: opts.force })) {
        if (staleStream) return staleStream;
        setBounded(streamCache, key, fail);
        return fail;
      }
      const cat = await fetchStreamberryPlayers({ ...opts, deadlineAt });
      if (!cat.players.length) {
        const kind = cat.failureKind || ("transient" as const);
        // Registrar SEMPRE: retornar sem record* vazava a sonda half-open
        // e matava o provedor no worker até restart.
        if (kind === "transient") streamberryBreaker.recordTransientFailure(opts.provider);
        else streamberryBreaker.recordDefinitive(opts.provider);
        if (kind === "transient" && staleStream) return staleStream;
        const definitiveFail = { ...fail, failureKind: kind };
        streamCache.delete(key);
        setBounded(streamCache, key, definitiveFail);
        return definitiveFail;
      }

      const matcher = opts.provider === "vidara" ? isVidaraEmbedUrl : isLuluEmbedUrl;
      const candidates = cat.players.filter((p) => matcher(p.embedUrl));
      if (!candidates.length) {
        streamberryBreaker.recordDefinitive(opts.provider);
        const definitiveFail = { ...fail, failureKind: "definitive" as const };
        streamCache.delete(key);
        setBounded(streamCache, key, definitiveFail);
        return definitiveFail;
      }

      // Promise.any por camada de áudio com cap de candidatos: Dublado
      // PT-BR primeiro, depois desconhecido, só então Legendado. A
      // primeira extração válida vence e aborta as irmãs — sem serial
      // ilimitado (Lulu era até 15s/candidato × N candidatos).
      const batches = [
        candidates.filter((c) => c.audio === "dub").slice(0, 4),
        candidates.filter((c) => c.audio === "unknown").slice(0, 3),
        candidates.filter((c) => c.audio === "leg").slice(0, 3),
      ];
      let sawRateLimited = false;
      for (const batch of batches) {
        if (!batch.length || deadlineAt - Date.now() <= 0 || sawRateLimited) continue;
        let winner: { cand: (typeof batch)[number]; extracted: { m3u8: string; origin: string; referer: string } } | null = null;
        if (opts.provider === "vidara") {
          // Vidara: extração SERIAL, um candidato por vez. O /api/stream
          // limita por IP (429) — disparar até 4 candidatos em paralelo
          // (visita ao embed + POST cada um) derrubava TODOS com 429 no IP
          // da VPS, mesmo com payload/cookies corretos (produção
          // 2026-12-12: lookup sempre available=false ~11s). Serial para
          // no primeiro sucesso e NÃO tenta o próximo após 429.
          for (const cand of batch) {
            if (deadlineAt - Date.now() <= 0 || controller.signal.aborted) break;
            const candidateDeadline = Math.min(deadlineAt, Date.now() + 6000);
            const extracted = await extractVidaraM3u8(cand.embedUrl, controller.signal, candidateDeadline);
            if (extracted?.rateLimited) { sawRateLimited = true; break; }
            if (extracted?.m3u8) { winner = { cand, extracted }; break; }
          }
        } else {
          const controllers = batch.map(() => new AbortController());
          const onJobAbort = () => controllers.forEach((c) => c.abort());
          if (controller.signal.aborted) onJobAbort();
          else controller.signal.addEventListener("abort", onJobAbort, { once: true });
          winner = await Promise.any(
            batch.map(async (cand, index) => {
              const candidateDeadline = Math.min(deadlineAt, Date.now() + 6000);
              const extracted = await extractLuluM3u8(cand.embedUrl, controllers[index].signal, candidateDeadline);
              if (!extracted?.m3u8) throw new Error("candidato sem m3u8");
              return { cand, extracted };
            })
          ).catch(() => null);
          controller.signal.removeEventListener("abort", onJobAbort);
          controllers.forEach((c) => c.abort());
        }
        if (winner) {
          streamberryBreaker.recordSuccess(opts.provider);
          const result: StreamberryStreamResolution = {
            available: true,
            provider: opts.provider,
            m3u8: winner.extracted.m3u8,
            origin: winner.extracted.origin,
            referer: winner.extracted.referer,
            title: cat.title || opts.name,
            audio: winner.cand.audio,
            ...(winner.cand.audio === "unknown" ? { audioUnknown: true } : {}),
            resolvedAt: Date.now(),
            identity: {
              provider: opts.provider,
              id: opts.id ? String(opts.id) : undefined,
              type: opts.type,
              season: opts.type === "tv" ? s : undefined,
              episode: opts.type === "tv" ? e : undefined,
              name: opts.name,
            },
          };
          setBounded(streamCache, key, result);
          recordStreamberryIdentity(result.m3u8, result.identity);
          return result;
        }
      }

      // Extração falhou (embed/token rotativo, 401/403/404/410): transitório,
      // cache negativo de 45s e invalidação de hit positivo anterior.
      // 429 (rate-limit): negativo de 5min pra não martelar o upstream.
      streamberryBreaker.recordTransientFailure(opts.provider);
      if (staleStream) return staleStream;
      const finalFail = sawRateLimited
        ? { ...fail, negativeTtlMs: STREAM_TTL_FAIL_RATE_LIMITED, rateLimited: true }
        : fail;
      streamCache.delete(key);
      setBounded(streamCache, key, finalFail);
      return finalFail;
    } finally {
      clearTimeout(timer);
    }
  })().finally(() => {
    if (streamInFlight.get(key) === job) streamInFlight.delete(key);
  });

  streamInFlight.set(key, job);
  return job;
}

/** Reescreve todas as URIs (variantes, segmentos e chaves) do manifesto HLS para o proxy same-origin. */
export function rewriteStreamberryPlaylist(
  text: string,
  playlistUrl: string,
  rewriteUri: (absUrl: string) => string
): string {
  // Base é a URL efetiva da playlist inteira: lastIndexOf("/") caía
  // dentro da query quando ela tinha "/" (assinatura com path) e
  // resolvia segmento relativo contra lixo. new URL(uri, playlistUrl)
  // também cobre absoluto, protocol-relative e query-only.
  const resolveTarget = (u: string): string => rewriteUri(new URL(u, playlistUrl).toString());
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.includes('URI="')) {
        return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${resolveTarget(uri)}"`);
      }
      if (trimmed.startsWith("#")) return trimmed;
      return resolveTarget(trimmed);
    })
    .join("\n");
}

/** Wrapper HTML same-origin para Vidara HD / Lulu HD (100% compatível com NetflixPlayerSkin). */
export function buildStreamberryWrapperHtml(
  proxiedManifestUrl: string,
  initialTime: number,
  audio: "dub" | "leg" | "unknown",
  label: string
): string {
  const safeStreamUrl = JSON.stringify(proxiedManifestUrl).replace(/</g, "\\u003c");
  const safeSeek = Math.max(0, Math.floor(Number(initialTime) || 0));
  const safeAudio = JSON.stringify(audio);
  const safeLabel = label.replace(/[<>&"']/g, "");

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>${safeLabel} Player</title>
<style>
  html, body { margin: 0; padding: 0; background: #000; overflow: hidden; width: 100%; height: 100%; }
  #container { width: 100%; height: 100%; position: relative; }
  video { width: 100%; height: 100%; object-fit: contain; }
</style>
</head>
<body>
<div id="container">
  <video id="video" playsinline webkit-playsinline></video>
</div>
<script src="${HLS_PLAYER_ASSET_URL}"><\/script>
<script>
(function() {
  var v = document.getElementById("video");
  ${buildPlayerAudioNormalizerScript("v")}
  var streamUrl = ${safeStreamUrl};
  window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "hls" };
  ${SCRUB_CAPTURE_SCRIPT}
  var initialSeek = ${safeSeek};
  var audioMode = ${safeAudio};
  var fatalReported = false;
  var appliedInitial = false;
  var autoPlayInFlight = false;
  var userPaused = false;
  var statusInterval = null;
  var hls = null;
  var pausedAtMs = null;
  var netRenewedOnce = false;
  /* HLS nativo (Safari/iOS sem MSE): sem hls.js não há recreate —
     renovação = reload do mesmo streamUrl (proxy re-resolve/re-assina)
     na posição, 1 retry por episódio de falha. */
  var nativeActive = false;
  var nativeRenewedOnce = false;
  var nativeReloadPos = 0;
  var pendingNetRenewal = false;
  function isOffline() { return typeof navigator !== "undefined" && navigator.onLine === false; }
  /* Recriar o HLS (destroy+attach) reseta rate/posição: captura
     antes, restaura no MANIFEST_PARSED. muted só reaplica se estava
     mudo (não atropelar fallback mudo do autoplay). */
  var pendingRate = null, pendingVolume = null, pendingMuted = null;
  function capturePlaybackPrefs() {
    pendingRate = v.playbackRate || 1;
    pendingVolume = typeof v.volume === "number" ? v.volume : 1;
    pendingMuted = !!v.muted;
  }
  function restorePlaybackPrefs() {
    if (pendingRate === null) return;
    try {
      v.playbackRate = pendingRate;
      v.volume = pendingVolume;
      if (pendingMuted !== null) v.muted = pendingMuted;
    } catch(e) {}
    pendingRate = null; pendingVolume = null; pendingMuted = null;
  }
  /* Renovação HLS de verdade (mesmo padrão do Saimo): manifesto VOD
     (ENDLIST) já parseado não é rebuscado por startLoad — ele só retoma
     fragmentos com as URLs de segmento velhas/expiradas. Recriar a
     instância na posição força manifesto/URLs frescos do proxy. */
  function recreateHlsAtPosition() {
    if (fatalReported || !window.Hls || !window.Hls.isSupported()) return;
    capturePlaybackPrefs();
    var pos = v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
    var dur = Number(v.duration) || 0;
    if (dur > 10 && pos >= dur - 5) pos = Math.min(pos, dur - 1);
    initialSeek = pos > 0 ? pos : 0;
    appliedInitial = false;
    try { if (hls) hls.destroy(); } catch(e) {}
    hls = null;
    startHls();
  }
  /* Retomada após pausa longa (>2min): URLs assinadas envelhecem
     pausadas — renova o HLS inteiro na posição em vez de só startLoad,
     e devolve o orçamento de recuperação de rede. */
  /* Renovação nativa: reload na posição com prefs capturadas —
     loadedmetadata/applySeek restaura posição+rate/volume/muted.
     autoPlay respeita userPaused (PLAY já limpou a flag). */
  function reloadNativeAtPosition() {
    capturePlaybackPrefs();
    var pos = v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
    var dur = Number(v.duration) || 0;
    if (dur > 10 && pos >= dur - 5) pos = Math.min(pos, dur - 1);
    initialSeek = pos > 0 ? pos : 0;
    appliedInitial = false;
    nativeReloadPos = initialSeek;
    try { v.src = streamUrl; v.load(); } catch(e) {}
    autoPlay();
  }
  /* true = renovou: chamador não dá play síncrono (hls.js desanexado
     pelo destroy / nativo recarregando; MANIFEST_PARSED ou o
     loadedmetadata+canplay dão play e restauram prefs). Offline não
     renova nem destrói a fonte: mantém pausedAtMs p/ renovar quando a
     rede voltar (online) ou no próximo PLAY já online — o buffer
     ainda pode tocar pausado. */
  function resumeAfterLongPause() {
    var longPause = pausedAtMs && Date.now() - pausedAtMs > 120000;
    if (longPause && isOffline()) return false;
    pausedAtMs = null;
    if (longPause && hls) {
      netRenewedOnce = false;
      recreateHlsAtPosition();
      return true;
    }
    if (longPause && nativeActive) {
      nativeRenewedOnce = false;
      reloadNativeAtPosition();
      return true;
    }
    return false;
  }
  function clampSeekTarget(target) {
    var t = Number(target);
    if (!isFinite(t)) return 0;
    var d = Number(v.duration);
    var upper = isFinite(d) && d > 0 ? d : Infinity;
    return Math.max(0, Math.min(t, upper));
  }
  /* pagehide: iframe removido/aba fechando não segue baixando segmento
     nem segurando worker do hls.js. */
  window.addEventListener("pagehide", function() {
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
    try { if (hls) hls.destroy(); } catch(e) {}
    hls = null;
  });

  function reportFatal(reason) {
    if (fatalReported) return;
    fatalReported = true;
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
    try { if (hls) hls.destroy(); } catch(e) {}
    try {
      window.parent.postMessage({
        type: "WATCHPLAY_ERROR",
        reason: reason || "${safeLabel}: erro fatal na reprodução",
        playerFrameUrl: window.location.href
      }, "*");
    } catch(e) {}
  }

  function autoPlay() {
    if (autoPlayInFlight || userPaused || !v) return;
    autoPlayInFlight = true;
    var p = v.play();
    if (p !== undefined) {
      p.then(function() {
        autoPlayInFlight = false;
      }).catch(function(err) {
        autoPlayInFlight = false;
        /* Só NotAllowedError é autoplay bloqueado (AbortError/
           NotSupportedError não forçam mute). */
        if (!err || err.name !== "NotAllowedError") return;
        v.muted = true;
        v.play().then(function() {
          try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
        }).catch(function() {});
      });
    } else {
      autoPlayInFlight = false;
    }
  }

  function applySeek() {
    /* Prefs no loadedmetadata (caminho nativo não tem MANIFEST_PARSED):
       reload nativo reseta rate p/ 1 — restaura aqui, uma vez. */
    if (v && v.readyState >= 1) restorePlaybackPrefs();
    if (!appliedInitial && v && v.readyState >= 1 && initialSeek > 0) {
      appliedInitial = true;
      var dur = Number(v.duration) || 0;
      var safeTarget = (dur > 10 && initialSeek >= dur - 5) ? Math.min(initialSeek, dur - 1) : initialSeek;
      if (hls && Math.abs((v.currentTime || 0) - safeTarget) < 3) return;
      try { v.currentTime = safeTarget; } catch(e) {}
    }
  }

  function sendStatus() {
    if (!v || fatalReported) return;
    var dur = v.duration || 0;
    var cur = v.currentTime || 0;
    var bufferedEnd = 0;
    if (v.buffered && v.buffered.length > 0) {
      bufferedEnd = v.buffered.end(v.buffered.length - 1);
    }
    try {
      window.parent.postMessage({
        type: "WATCHPLAY_STATUS",
        currentTime: cur,
        duration: dur,
        paused: !!v.paused,
        buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
        muted: !!v.muted,
        volume: typeof v.volume === "number" ? v.volume : 1,
        buffered: bufferedEnd,
        playbackRate: v.playbackRate || 1,
        readyState: v.readyState || 0,
        videoWidth: v.videoWidth || 0,
        videoHeight: v.videoHeight || 0,
        audioMode: audioMode
      }, "*");
    } catch(e) {}
  }

  statusInterval = setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 7 !== 0) return; sendStatus(); }, 300);

  v.addEventListener("loadedmetadata", applySeek);
  v.addEventListener("canplay", function() {
    applySeek();
    if (!userPaused && v.paused) {
      autoPlay();
    }
  });
  v.addEventListener("play", function() {
    applySeek();
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PLAYING" }, "*"); } catch(e) {}
  });
  v.addEventListener("pause", function() {
    if (!pausedAtMs) pausedAtMs = Date.now();
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PAUSED" }, "*"); } catch(e) {}
  });
  v.addEventListener("ended", function() {
    userPaused = true;
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*"); } catch(e) {}
  });
  /* Progresso real após o reload nativo devolve o orçamento de retry
     (análogo ao FRAG_LOADED do hls.js). */
  v.addEventListener("timeupdate", function() {
    if (nativeRenewedOnce && v.currentTime > nativeReloadPos + 2) nativeRenewedOnce = false;
  });
  v.addEventListener("error", function() {
    if (hls) return;
    if (isOffline()) { v._piErrorWhileOffline = true; return; }
    /* 1 retry nativo na posição (URL de segmento expirada após pausa
       longa/offline não é fonte morta); 2º erro seguido é fatal. */
    if (nativeActive && !nativeRenewedOnce && (v.currentTime > 0 || initialSeek > 0)) {
      nativeRenewedOnce = true;
      reloadNativeAtPosition();
      return;
    }
    reportFatal("${safeLabel}: erro de mídia no elemento de vídeo");
  });
  window.addEventListener("online", function() {
    if (pendingNetRenewal && hls && !userPaused) {
      pendingNetRenewal = false;
      netRenewedOnce = false;
      recreateHlsAtPosition();
      return;
    }
    if (v._piErrorWhileOffline && v.error && !hls) {
      v._piErrorWhileOffline = false;
      /* Voltou a rede: renova 1x na posição em vez de re-disparar o
         erro direto pro fatal. */
      if (nativeActive && !nativeRenewedOnce && (v.currentTime > 0 || initialSeek > 0)) {
        nativeRenewedOnce = true;
        reloadNativeAtPosition();
        return;
      }
      try { v.dispatchEvent(new Event("error")); } catch(e) {}
      return;
    }
    /* PLAY offline após pausa longa reteve pausedAtMs: se segue
       pausado querendo tocar, renova agora que a rede voltou. */
    if (!userPaused && v.paused && pausedAtMs) resumeAfterLongPause();
  });

  window.addEventListener("message", function(event) {
    if (event.source !== window.parent || !event.data) return;
    var d = event.data;
    if (d.type === "PAUSE" && v) { userPaused = true; pausedAtMs = Date.now(); v.pause(); sendStatus(); }
    if (d.type === "PLAY" && v) {
      userPaused = false;
      if (resumeAfterLongPause()) { sendStatus(); return; }
      v.play().then(sendStatus).catch(function(err) {
        if (err && err.name === "NotAllowedError") {
          v.muted = true;
          v.play().then(function() {
            try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
            sendStatus();
          }).catch(function() {});
        }
      });
    }
    if (d.type === "TOGGLE_PLAY" && v) {
      if (v.paused) {
        userPaused = false;
        if (resumeAfterLongPause()) { sendStatus(); return; }
        v.play().then(sendStatus).catch(function(err) {
          if (err && err.name === "NotAllowedError") {
            v.muted = true;
            v.play().then(function() {
              try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
              sendStatus();
            }).catch(function() {});
          }
        });
      } else {
        userPaused = true;
        pausedAtMs = Date.now();
        v.pause();
        sendStatus();
      }
    }
    if (d.type === "SEEK" && v && typeof d.targetTime === "number") {
      if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
      var seekTarget = clampSeekTarget(d.targetTime);
      if (v.readyState >= 1) { v.currentTime = seekTarget; if (d.resumePlay && v.paused) autoPlay(); sendStatus(); }
      else { initialSeek = seekTarget; appliedInitial = false; }
    }
    if (d.type === "SEEK_ABSOLUTE" && v && typeof d.time === "number") {
      if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
      var absTarget = clampSeekTarget(d.time);
      if (v.readyState >= 1) {
        v.currentTime = absTarget;
        if (d.resumePlay && v.paused) { autoPlay(); }
        sendStatus();
      } else {
        initialSeek = absTarget;
        appliedInitial = false;
      }
    }
    if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number") {
      if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
      var relBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
      var relTarget = typeof d.time === "number" && isFinite(d.time)
          ? clampSeekTarget(d.time)
          : clampSeekTarget(relBase + d.seconds);
      if (v.readyState >= 1) { v.currentTime = relTarget; }
      else { initialSeek = relTarget; appliedInitial = false; }
      if (d.resumePlay && v.paused) { autoPlay(); }
      sendStatus();
    }
    if (d.type === "SKIP_INTRO" && v) {
      var secIntro = typeof d.seconds === "number" ? d.seconds : 40;
      /* readyState<1: deferir como SEEK_RELATIVE — setar currentTime
         direto era sobrescrito pelo applySeek do initialSeek. */
      var introBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
      var introTarget = clampSeekTarget(introBase + secIntro);
      if (isFinite(v.duration) && v.duration > 0) introTarget = Math.min(introTarget, Math.max(0, v.duration - 5));
      if (v.readyState >= 1) { v.currentTime = introTarget; }
      else { initialSeek = introTarget; appliedInitial = false; }
      sendStatus();
    }
    if (d.type === "MUTE" && v) { v.muted = true; if (pendingMuted !== null) pendingMuted = true; sendStatus(); }
    if (d.type === "UNMUTE" && v) { v.muted = false; if (pendingMuted !== null) pendingMuted = false; sendStatus(); }
    if (d.type === "SET_VOLUME" && v && typeof d.volume === "number") {
      v.volume = Math.max(0, Math.min(1, d.volume));
      if (!d.preserveMuted) v.muted = (Math.max(0, Math.min(1, d.volume)) === 0);
      sendStatus();
    }
    if (d.type === "SET_MUTED" && v) { v.muted = !!d.muted; if (pendingMuted !== null) pendingMuted = !!d.muted; sendStatus(); }
    if (d.type === "SET_PLAYBACK_RATE" && v) {
      var rate = typeof d.rate === "number" ? d.rate : d.playbackRate;
      if (typeof rate === "number") { v.playbackRate = rate; sendStatus(); }
    }
    if (d.type === "REQUEST_STATUS") { sendStatus(); }
  });

  function startHls() {
    if (hls || fatalReported) return;
    nativeActive = false;
    hls = new window.Hls({
      enableWorker: true,
      maxBufferLength: 30, maxMaxBufferLength: 60, backBufferLength: 30, maxBufferSize: 40 * 1000 * 1000,
      abrEwmaDefaultEstimate: ${ABR_ESTIMATE_EXPRESSION},
      startPosition: initialSeek > 0 ? initialSeek : -1,
      manifestLoadingTimeOut: 10000,
      levelLoadingTimeOut: 10000,
      fragLoadingTimeOut: 20000
    });
    hls.loadSource(streamUrl);
    hls.attachMedia(v);
    hls.on(window.Hls.Events.MANIFEST_PARSED, function() {
      restorePlaybackPrefs();
      if (!userPaused) { autoPlay(); }
    });
    hls.on(window.Hls.Events.ERROR, function(event, data) {
      if (!data || !data.fatal) return;
      var details = data.details || "";
      /* Offline: erro de rede não recria nem mata a fonte — buffer
         segue e a renovação acontece no evento online. */
      if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && isOffline()) {
        pendingNetRenewal = true;
        return;
      }
      switch (data.type) {
        case window.Hls.ErrorTypes.NETWORK_ERROR:
          /* Segmento expirado no meio do VOD: startLoad reusaria as
             URLs velhas do manifesto ENDLIST já parseado. Recria uma
             vez na posição (manifesto/URLs frescos); flag fora da
             instância evita loop de recriação. */
          if (v.currentTime > 0 && !netRenewedOnce) {
            netRenewedOnce = true;
            recreateHlsAtPosition();
            break;
          }
          reportFatal("${safeLabel} HLS rede: " + details);
          break;
        case window.Hls.ErrorTypes.MEDIA_ERROR:
          /* Sem contador, recoverMediaError (que não lança síncrono)
             loopava p/ sempre em segmento corrompido/codec ruim, sem
             fallback. 1ª recupera, 2ª troca codec, 3ª+ fatal. */
          hls._mediaFails = (hls._mediaFails || 0) + 1;
          if (hls._mediaFails > 3) { reportFatal("${safeLabel} HLS mídia fatal: " + details); }
          else { try { if (hls._mediaFails === 2) hls.swapAudioCodec(); hls.recoverMediaError(); } catch(e) { reportFatal("${safeLabel} HLS mídia fatal: " + details); } }
          break;
        default:
          reportFatal("${safeLabel} HLS fatal: " + details);
          break;
      }
    });
    hls.on(window.Hls.Events.FRAG_LOADED, function() {
      netRenewedOnce = false;
    });
    hls.on(window.Hls.Events.FRAG_BUFFERED, function() {
      if (hls) hls._mediaFails = 0;
    });
  }

  if (window.Hls && window.Hls.isSupported()) {
    startHls();
  } else if (v.canPlayType && v.canPlayType("application/vnd.apple.mpegurl")) {
    nativeActive = true;
    v.src = streamUrl;
    v.load();
    autoPlay();
  } else {
    reportFatal("${safeLabel}: HLS não suportado neste navegador");
  }
})();
<\/script>
</body>
</html>`;
}
