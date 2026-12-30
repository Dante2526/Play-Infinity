/**
 * ============================================================================
 * PLAY INFINITY — MODO LIVE DO SAIMO TV VOD (FALLBACK EM MEMÓRIA, ZERO DISCO)
 * ============================================================================
 *
 * Quando um filme ou episódio novo não está em `data/saimo-catalog.db` (ou o
 * .db está ausente), consulta sob demanda o catálogo particionado por letra
 * do Saimo (`indice.txt` + `fichas.txt` + apenas a letra/pedaço do título).
 *
 * Características:
 *  - ZERO gravação em disco/SQLite: cache curto 100% em RAM com LRU + TTL.
 *  - Baixa apenas a partição da letra necessária (centenas de KB em vez do
 *    catálogo inteiro de ~100 MB).
 *  - Circuit-breaker rápido (2 falhas → cooldown de 5 min) + timeout de 5s:
 *    se `filmes-saimo.pages.dev` estiver em 522/fora, falha em 0ms sem
 *    atrasar o startup do player nem os demais provedores.
 *  - Base configurável via env `SAIMO_VOD_BASE_URL` (default:
 *    `https://filmes-saimo.pages.dev`), validada contra SSRF/hosts privados.
 */

import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { readTextWithCap } from "../utils/httpSecurity";
import { createProviderCircuitBreaker } from "./providerCircuitBreaker";

const DEFAULT_SAIMO_VOD_BASE = "https://filmes-saimo.pages.dev";
const SAIMO_LIVE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const INDEX_TTL_MS = 30 * 60 * 1000; // 30 min
const PARTITION_TTL_MS = 20 * 60 * 1000; // 20 min
const ITEM_CACHE_TTL_MS = 15 * 60 * 1000; // 15 min
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000; // 5 min
const FETCH_TIMEOUT_MS = 5_000;
const MAX_MOVIE_PARTITIONS = 6;
const MAX_SERIES_PIECES = 8;
const MAX_ITEM_CACHE = 400;

export interface SaimoLiveItem {
  id: number;
  title: string;
  year?: string;
  season?: number;
  episode?: number;
  servers: {
    saimo_dub: string[];
    saimo_leg: string[];
  };
  source: "live";
}

interface SaimoMetaCache {
  bases: string[];
  movieTitleByTmdb: Map<number, string>;
  seriesTitleByTmdb: Map<number, string>;
  movieTmdbByNorm: Map<string, number>;
  seriesTmdbByNorm: Map<string, number>;
  expiresAt: number;
}

const breaker = createProviderCircuitBreaker({
  failureThreshold: 2,
  cooldownMs: 5 * 60 * 1000, // 5 min se upstream estiver em 522/fora
});
const BREAKER_KEY = "saimo_vod_live";

let metaCache: SaimoMetaCache | null = null;
let metaInFlight: Promise<SaimoMetaCache | null> | null = null;

// Caches LRU em memória (nunca gravados em disco)
const moviePartitionCache = new Map<string, { text: string; expiresAt: number }>();
const seriesIndexCache = new Map<string, { text: string; expiresAt: number }>();
const seriesPieceCache = new Map<string, { text: string; expiresAt: number }>();
const itemCache = new Map<string, { item: SaimoLiveItem | null; expiresAt: number }>();

function isObviousPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) return true;
  return false;
}

export function getSaimoVodBaseUrl(): string {
  const raw = String(process.env.SAIMO_VOD_BASE_URL || DEFAULT_SAIMO_VOD_BASE).trim().replace(/\/+$/, "");
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return DEFAULT_SAIMO_VOD_BASE;
    if (isObviousPrivateHost(u.hostname)) return DEFAULT_SAIMO_VOD_BASE;
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return DEFAULT_SAIMO_VOD_BASE;
  }
}

export function normalizeSaimoTitle(s: string): string {
  return String(s || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s*\(\d{4}\)\s*$/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function saimoLetterForTitle(title: string): string {
  const norm = normalizeSaimoTitle(title);
  if (!norm) return "#";
  const ch = norm[0].toUpperCase();
  return ch >= "A" && ch <= "Z" ? ch : "#";
}

export function resolveSaimoStreamUrl(raw: string, bases: string[]): string {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return isServerBlacklisted(trimmed) ? "" : trimmed;
  }
  const colon = trimmed.indexOf(":");
  if (colon > 0) {
    const idxStr = trimmed.slice(0, colon);
    if (/^\d+$/.test(idxStr)) {
      const idx = Number(idxStr);
      const base = bases[idx];
      if (base) {
        const rest = trimmed.slice(colon + 1);
        const full = rest.includes(".") ? `${base}${rest}` : `${base}${rest}.mp4`;
        return isServerBlacklisted(full) ? "" : full;
      }
    }
  }
  return "";
}

export function parseSaimoIndice(text: string): string[] {
  const bases: string[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("base:")) continue;
    const parts = line.slice(5).trim().split(/\s+/);
    if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
      const idx = Number(parts[0]);
      while (bases.length <= idx) bases.push("");
      bases[idx] = parts[1];
    }
  }
  return bases;
}

export function parseSaimoFichas(text: string): {
  movieTitleByTmdb: Map<number, string>;
  seriesTitleByTmdb: Map<number, string>;
  movieTmdbByNorm: Map<string, number>;
  seriesTmdbByNorm: Map<string, number>;
} {
  const movieTitleByTmdb = new Map<number, string>();
  const seriesTitleByTmdb = new Map<number, string>();
  const movieTmdbByNorm = new Map<string, number>();
  const seriesTmdbByNorm = new Map<string, number>();

  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("capa:")) continue;
    const cols = line.split("\t");
    if (cols.length < 3) continue;
    const tipo = cols[0].trim();
    const titulo = cols[1].trim();
    const tmdbStr = cols[2].trim();
    if (!/^\d+$/.test(tmdbStr)) continue;
    const tid = Number(tmdbStr);
    const norm = normalizeSaimoTitle(titulo);
    if (tipo === "f") {
      if (!movieTitleByTmdb.has(tid)) movieTitleByTmdb.set(tid, titulo);
      if (norm && !movieTmdbByNorm.has(norm)) movieTmdbByNorm.set(norm, tid);
    } else if (tipo === "s") {
      if (!seriesTitleByTmdb.has(tid)) seriesTitleByTmdb.set(tid, titulo);
      if (norm && !seriesTmdbByNorm.has(norm)) seriesTmdbByNorm.set(norm, tid);
    }
  }
  return { movieTitleByTmdb, seriesTitleByTmdb, movieTmdbByNorm, seriesTmdbByNorm };
}

export function parseMovieFromPartition(
  txt: string,
  targetTmdbId: number,
  bases: string[],
  movieTmdbByNorm: Map<string, number>
): SaimoLiveItem | null {
  const dub: string[] = [];
  const leg: string[] = [];
  let matchedTitle = "";
  let matchedYear = "";

  for (const rawLine of String(txt || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("\t")) continue;
    const cols = line.split("\t");
    const titulo = cols[0].trim();
    const lineDub: string[] = [];
    const lineLeg: string[] = [];
    let extractedId: number | null = null;

    for (let i = 1; i < cols.length; i++) {
      const part = cols[i];
      if (part.startsWith("dub=") || part.startsWith("leg=")) {
        const isDub = part.startsWith("dub=");
        const list = part.slice(4).split(",");
        for (const u of list) {
          const resolved = resolveSaimoStreamUrl(u, bases);
          if (resolved) (isDub ? lineDub : lineLeg).push(resolved);
          if (!extractedId) {
            const m = /id=(\d+)/.exec(u);
            if (m) extractedId = Number(m[1]);
          }
        }
      }
    }
    if (!lineDub.length && !lineLeg.length) continue;

    const tid = extractedId || movieTmdbByNorm.get(normalizeSaimoTitle(titulo)) || null;
    if (tid !== targetTmdbId) continue;

    if (!matchedTitle) {
      matchedTitle = titulo;
      const ym = /\((\d{4})\)/.exec(titulo);
      matchedYear = ym ? ym[1] : "";
    }
    for (const u of lineDub) if (!dub.includes(u)) dub.push(u);
    for (const u of lineLeg) if (!leg.includes(u)) leg.push(u);
  }

  if (!dub.length && !leg.length) return null;
  return {
    id: targetTmdbId,
    title: matchedTitle || `Filme ${targetTmdbId}`,
    year: matchedYear,
    servers: { saimo_dub: dub, saimo_leg: leg },
    source: "live",
  };
}

export function findSeriesPiecesForTitle(seriesLetterTxt: string, targetNormTitle: string): number[] {
  const exactPieces = new Set<number>();
  const allPieces = new Set<number>();

  for (const rawLine of String(seriesLetterTxt || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes("\t")) continue;
    const cols = line.split("\t");
    if (cols.length < 3 || !/^\d+$/.test(cols[2].trim())) continue;
    const piece = Number(cols[2].trim());
    allPieces.add(piece);
    const norm = normalizeSaimoTitle(cols[0]);
    if (norm && targetNormTitle && (norm === targetNormTitle || norm.includes(targetNormTitle) || targetNormTitle.includes(norm))) {
      exactPieces.add(piece);
    }
  }

  if (exactPieces.size > 0) return [...exactPieces].sort((a, b) => a - b).slice(0, 3);
  // Se não bateu pelo nome, limita a 2 pedaços para não estourar tempo/banda
  return [...allPieces].sort((a, b) => a - b).slice(0, 2);
}

export function parseEpisodeFromSeriesPiece(
  pieceTxt: string,
  targetTmdbId: number,
  targetSeason: number,
  targetEpisode: number,
  bases: string[],
  seriesTmdbByNorm: Map<string, number>
): SaimoLiveItem | null {
  const dub: string[] = [];
  const leg: string[] = [];
  let currentTitle = "";
  let matchedTitle = "";
  let currentTmdbId: number | null = null;

  for (const rawLine of String(pieceTxt || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("@")) {
      const cols = line.slice(1).split("\t");
      currentTitle = (cols[0] || "").trim();
      currentTmdbId = seriesTmdbByNorm.get(normalizeSaimoTitle(currentTitle)) || null;
      continue;
    }
    if (!line.includes("\t")) continue;
    const cols = line.split("\t");
    if (cols.length < 4 || !/^\d+$/.test(cols[0]) || !/^\d+$/.test(cols[1])) continue;
    const s = Number(cols[0]);
    const e = Number(cols[1]);
    if (s !== targetSeason || e !== targetEpisode) continue;

    const versao = cols[2].trim().toLowerCase();
    const rawUrls = cols[3].split(",");
    let epTmdbId = currentTmdbId;
    const resolvedUrls: string[] = [];
    for (const u of rawUrls) {
      const res = resolveSaimoStreamUrl(u, bases);
      if (res) resolvedUrls.push(res);
      if (!epTmdbId) {
        const m = /id=(\d+)/.exec(u);
        if (m) epTmdbId = Number(m[1]);
      }
    }
    if (epTmdbId !== targetTmdbId || !resolvedUrls.length) continue;

    if (!matchedTitle) matchedTitle = currentTitle;
    const target = versao === "dub" ? dub : leg;
    for (const u of resolvedUrls) if (!target.includes(u)) target.push(u);
  }

  if (!dub.length && !leg.length) return null;
  return {
    id: targetTmdbId,
    title: matchedTitle || `Episódio ${targetEpisode}`,
    season: targetSeason,
    episode: targetEpisode,
    servers: { saimo_dub: dub, saimo_leg: leg },
    source: "live",
  };
}

function lruSet<T>(map: Map<string, T>, key: string, val: T, maxSize: number) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

async function fetchTextLive(url: string, maxBytes: number, externalSignal?: AbortSignal): Promise<string | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("timeout")), FETCH_TIMEOUT_MS);
  const onAbort = () => ac.abort(externalSignal?.reason || new Error("aborted"));
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      return null;
    }
    externalSignal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: { "User-Agent": SAIMO_LIVE_UA, Accept: "text/plain,*/*" },
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      if (res.status >= 500 || res.status === 429) {
        breaker.recordTransientFailure(BREAKER_KEY);
      }
      return null;
    }
    const { text, exceeded } = await readTextWithCap(res, maxBytes);
    if (exceeded) return null;
    // Guarda contra páginas HTML de erro (ex.: Cloudflare 522/502)
    if (text.trimStart().startsWith("<!DOCTYPE html") || text.trimStart().startsWith("<html")) {
      breaker.recordTransientFailure(BREAKER_KEY);
      return null;
    }
    breaker.recordSuccess(BREAKER_KEY);
    return text;
  } catch {
    // Cancelamento do cliente não é falha do upstream: não alimenta
    // o breaker (2 desconexões derrubavam o live pra todos por 5min).
    if (!externalSignal?.aborted) breaker.recordTransientFailure(BREAKER_KEY);
    return null;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onAbort);
  }
}

async function ensureSaimoMeta(signal?: AbortSignal): Promise<SaimoMetaCache | null> {
  const now = Date.now();
  if (metaCache && metaCache.expiresAt > now) return metaCache;
  if (!breaker.allow(BREAKER_KEY)) return null;
  if (metaInFlight) return waitSaimoShared(metaInFlight, signal);

  const base = getSaimoVodBaseUrl();
  // Tarefa compartilhada SEM o signal do primeiro cliente: desconexão
  // dele não aborta o download dos outros nem alimenta o breaker.
  // Timeout interno do fetchTextLive continua valendo.
  metaInFlight = (async () => {
    const [indiceTxt, fichasTxt] = await Promise.all([
      fetchTextLive(`${base}/indice.txt`, 512 * 1024),
      fetchTextLive(`${base}/fichas.txt`, 8 * 1024 * 1024),
    ]);
    if (!indiceTxt || !fichasTxt) return null;
    const bases = parseSaimoIndice(indiceTxt);
    if (!bases.length) return null;
    const fichas = parseSaimoFichas(fichasTxt);
    metaCache = {
      bases,
      ...fichas,
      expiresAt: Date.now() + INDEX_TTL_MS,
    };
    return metaCache;
  })().finally(() => {
    metaInFlight = null;
  });

  return waitSaimoShared(metaInFlight, signal);
}

/** Espera individual: abort do cliente só encerra a espera dele. */
function waitSaimoShared<T>(task: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return task;
  if (signal.aborted) return Promise.resolve(null);
  return Promise.race([
    task,
    new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })),
  ]);
}

async function getCachedPartition(
  cache: Map<string, { text: string; expiresAt: number }>,
  cacheKey: string,
  url: string,
  maxBytes: number,
  maxEntries: number,
  signal?: AbortSignal
): Promise<string | null> {
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.text;
  if (!breaker.allow(BREAKER_KEY)) return null;
  const text = await fetchTextLive(url, maxBytes, signal);
  if (text === null) return null;
  lruSet(cache, cacheKey, { text, expiresAt: Date.now() + PARTITION_TTL_MS }, maxEntries);
  return text;
}

/**
 * Busca filme ao vivo no Saimo VOD (somente em RAM, zero escrita em disco).
 */
export async function resolveSaimoMovieLive(
  tmdbId: number,
  opts: { name?: string; signal?: AbortSignal } = {}
): Promise<SaimoLiveItem | null> {
  if (!Number.isInteger(tmdbId) || tmdbId < 1) return null;
  const cacheKey = `m:${tmdbId}`;
  const cached = itemCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.item;

  const meta = await ensureSaimoMeta(opts.signal);
  if (!meta) return null;

  const title = meta.movieTitleByTmdb.get(tmdbId) || opts.name || "";
  if (!title) {
    lruSet(itemCache, cacheKey, { item: null, expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS }, MAX_ITEM_CACHE);
    return null;
  }

  const letter = saimoLetterForTitle(title);
  const encLetter = letter === "#" ? "%23" : letter;
  const base = getSaimoVodBaseUrl();
  const txt = await getCachedPartition(
    moviePartitionCache,
    `filmes:${letter}`,
    `${base}/filmes-${encLetter}.txt`,
    4 * 1024 * 1024,
    MAX_MOVIE_PARTITIONS,
    opts.signal
  );
  if (!txt) return null;

  const item = parseMovieFromPartition(txt, tmdbId, meta.bases, meta.movieTmdbByNorm);
  lruSet(
    itemCache,
    cacheKey,
    { item, expiresAt: Date.now() + (item ? ITEM_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS) },
    MAX_ITEM_CACHE
  );
  return item;
}

/**
 * Busca episódio de série ao vivo no Saimo VOD (somente em RAM, zero escrita em disco).
 */
export async function resolveSaimoEpisodeLive(
  tmdbId: number,
  season: number,
  episode: number,
  opts: { name?: string; signal?: AbortSignal } = {}
): Promise<SaimoLiveItem | null> {
  if (!Number.isInteger(tmdbId) || tmdbId < 1) return null;
  if (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1) return null;

  const cacheKey = `tv:${tmdbId}:${season}:${episode}`;
  const cached = itemCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.item;

  const meta = await ensureSaimoMeta(opts.signal);
  if (!meta) return null;

  const title = meta.seriesTitleByTmdb.get(tmdbId) || opts.name || "";
  if (!title) {
    lruSet(itemCache, cacheKey, { item: null, expiresAt: Date.now() + NEGATIVE_CACHE_TTL_MS }, MAX_ITEM_CACHE);
    return null;
  }

  const letter = saimoLetterForTitle(title);
  const encLetter = letter === "#" ? "%23" : letter;
  const base = getSaimoVodBaseUrl();
  const indexTxt = await getCachedPartition(
    seriesIndexCache,
    `series-idx:${letter}`,
    `${base}/series-${encLetter}.txt`,
    1 * 1024 * 1024,
    MAX_MOVIE_PARTITIONS,
    opts.signal
  );
  if (!indexTxt) return null;

  const pieces = findSeriesPiecesForTitle(indexTxt, normalizeSaimoTitle(title));
  let found: SaimoLiveItem | null = null;
  for (const p of pieces) {
    const pieceTxt = await getCachedPartition(
      seriesPieceCache,
      `series-p:${letter}:${p}`,
      `${base}/series-${encLetter}-${p}.txt`,
      6 * 1024 * 1024,
      MAX_SERIES_PIECES,
      opts.signal
    );
    if (!pieceTxt) continue;
    found = parseEpisodeFromSeriesPiece(pieceTxt, tmdbId, season, episode, meta.bases, meta.seriesTmdbByNorm);
    if (found) break;
  }

  lruSet(
    itemCache,
    cacheKey,
    { item: found, expiresAt: Date.now() + (found ? ITEM_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS) },
    MAX_ITEM_CACHE
  );
  return found;
}

/** Limpa caches em RAM e reseta breaker (usado em testes). */
export function clearSaimoLiveCache(): void {
  metaCache = null;
  metaInFlight = null;
  moviePartitionCache.clear();
  seriesIndexCache.clear();
  seriesPieceCache.clear();
  itemCache.clear();
  breaker.reset();
}
