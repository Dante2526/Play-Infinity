import { getApiBaseUrl } from '../utils/apiBaseUrl';
// A chave de API do TMDB foi movida para o servidor para segurança (evitar vazamento no DevTools).
// As requisições agora passam pelo proxy /api/tmdb definido em server.ts.

import { titleSimilarity } from "../utils/mediaUtils";
import { mapSourceSeasonToTmdb } from "../utils/tmdbSourceSeasonMapping.ts";
import { extractTmdbCertification } from "./profileScope";

const BASE_URL = '/api/tmdb';

const options = {
  method: 'GET',
  headers: {
    accept: 'application/json'
  }
};

// Types
export interface TMDBItem {
  id: number;
  title?: string;
  name?: string;
  overview: string;
  poster_path: string;
  backdrop_path: string;
  vote_average: number;
  release_date?: string;
  first_air_date?: string;
  media_type?: 'movie' | 'tv' | 'person';
  original_title?: string;
  original_name?: string;
  origin_country?: string[];
  /** Pessoa no /search/multi: obras conhecidas dela (funil de fonte da busca). */
  known_for?: TMDBItem[];
  genre_ids: number[];
  popularity?: number;
  adult?: boolean;
  original_language?: string;
  /** Selo confirmado pelo backend (batch/snapshot); ausente = desconhecido. */
  audioHint?: 'dub' | 'sub' | null;
  audioHintAt?: number;
  /** Classificação indicativa enriquecida via detalhes (listagem não traz). */
  certification?: string;
  /** Temporada/episódio recente confirmado (lançamento de temporada nova). */
  releaseSeason?: number;
  releaseEpisode?: number;
}

export interface TMDBResponse {
  page: number;
  results: TMDBItem[];
  total_pages: number;
  total_results: number;
  /** Falha transitória (rede/429) em alguma consulta da resposta —
   *  distinto de resultado vazio legítimo (total_pages pode vir > 0
   *  da consulta irmã que deu certo). Quem pagina não avança o cursor. */
  failed?: boolean;
}

/**
 * Data local YYYY-MM-DD. `toISOString()` é UTC: à noite no Brasil
 * (UTC-3) já é "amanhã" e o teto de lançamentos liberava estreia do
 * dia seguinte sob o chip do ano corrente.
 */
export function localDateString(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export interface Episode {
  id: number;
  name: string;
  overview: string;
  episode_number: number;
  season_number: number;
  still_path: string;
  air_date: string;
  runtime?: number | null;
}

export interface Season {
  // Source episode numbering, independent of TMDB grouping; not a media probe.
  catalogEpisodes?: boolean;
  // Números de episódios confirmados no catálogo local (/api/catalog-season).
  catalogVerifiedEpisodes?: number[];
  id: number;
  name: string;
  season_number: number;
  episode_count: number;
  poster_path: string;
  air_date?: string | null;
  episodes?: Episode[];
}

export interface TMDBDetails {
  id: number;
  title?: string;
  name?: string;
  overview: string;
  poster_path: string;
  backdrop_path: string;
  vote_average: number;
  release_date?: string;
  first_air_date?: string;
  runtime?: number;
  episode_run_time?: number[];
  genres: { id: number; name: string }[];
  seasons?: Season[];
  number_of_seasons?: number;
  last_episode_to_air?: { season_number?: number; episode_number?: number; air_date?: string | null } | null;
  last_air_date?: string;
  imdb_id?: string;
  /** Só via append_to_response=external_ids. Filme traz imdb_id no topo;
   * série NÃO — sem este append, details.imdb_id vinha sempre undefined
   * em TV e as fontes de marcador por IMDb (IntroDB/SkipDB) nunca eram
   * consultadas. lookupDetails expõe external_ids.imdb_id em imdb_id. */
  external_ids?: { imdb_id?: string | null; tvdb_id?: number | null };
  original_title?: string;
  original_name?: string;
  origin_country?: string[];
  original_language?: string;
  videos?: { results?: any[] };
  recommendations?: TMDBResponse;
  adult?: boolean;
  /** Classificação indicativa (append release_dates/content_ratings). */
  release_dates?: { results?: Array<{ iso_3166_1: string; release_dates?: Array<{ certification?: string; release_date?: string; type?: number }> }> };
  /** Streaming/aluguel por país (append watch/providers): evidência CAM. */
  'watch/providers'?: { results?: Record<string, { flatrate?: unknown[]; free?: unknown[]; ads?: unknown[]; rent?: unknown[]; buy?: unknown[] }> };
  content_ratings?: { results?: Array<{ iso_3166_1: string; rating?: string }> };
}

// Map Genres
const genreMap: Record<number, string> = {
  28: 'Ação', 12: 'Aventura', 16: 'Animação', 35: 'Comédia', 80: 'Crime',
  99: 'Documentário', 18: 'Drama', 10751: 'Família', 14: 'Fantasia',
  36: 'História', 27: 'Terror', 10402: 'Música', 9648: 'Mistério',
  10749: 'Romance', 878: 'Ficção científica', 10770: 'Cinema TV',
  53: 'Thriller', 10752: 'Guerra', 37: 'Faroeste', 10759: 'Ação e Aventura',
  10762: 'Infantil', 10763: 'Notícias', 10764: 'Reality', 10765: 'Ficção e Fantasia',
  10766: 'Novela', 10767: 'Talk Show', 10768: 'Guerra e Política'
};

export const getGenreNames = (genreIds: number[]) => {
  return genreIds.map(id => genreMap[id]).filter(Boolean);
};

// Format item
export const FALLBACK_POSTER_IMAGE = 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=500&q=80';
export const FALLBACK_BACKDROP_IMAGE = 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=1200&q=80';

export const formatImageUrl = (path: string | null | undefined, size: string = 'w500') => {
  if (!path || typeof path !== 'string' || path.trim() === '' || path === 'null' || path === 'undefined') {
    return size === 'original' || size === 'w1280' || size === 'w780' ? FALLBACK_BACKDROP_IMAGE : FALLBACK_POSTER_IMAGE;
  }
  if (path.startsWith('http')) return path;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `https://image.tmdb.org/t/p/${size}${cleanPath}`;
};

/**
 * Escolhe a largura ideal de backdrop TMDB conforme o viewport atual:
 * - Mobile (< 768px): w780 (~150–250 KB em vez de 2–4 MB do 'original' 4K)
 * - Tablet/Desktop: w1280 (~350–550 KB, nítido até telas Full HD)
 */
export const getResponsiveBackdropSize = (viewportWidth?: number): 'w780' | 'w1280' => {
  const width = typeof viewportWidth === 'number'
    ? viewportWidth
    : (typeof window !== 'undefined' ? window.innerWidth : 1280);
  return width < 768 ? 'w780' : 'w1280';
};

export const formatResponsiveBackdropUrl = (path: string | null | undefined, viewportWidth?: number): string => {
  return formatImageUrl(path, getResponsiveBackdropSize(viewportWidth));
};

export const buildBackdropSrcSet = (path: string | null | undefined): string | undefined => {
  if (!path || typeof path !== 'string' || path.trim() === '' || path === 'null' || path === 'undefined') {
    return undefined;
  }
  if (path.startsWith('http')) {
    const match = path.match(/^https:\/\/image\.tmdb\.org\/t\/p\/[^/]+(\/.+)$/);
    if (!match) return undefined;
    const clean = match[1];
    return `https://image.tmdb.org/t/p/w780${clean} 780w, https://image.tmdb.org/t/p/w1280${clean} 1280w`;
  }
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `https://image.tmdb.org/t/p/w780${cleanPath} 780w, https://image.tmdb.org/t/p/w1280${cleanPath} 1280w`;
};

const isValidImagePath = (path: string | null | undefined): path is string =>
  typeof path === 'string' && path.trim() !== '' && path !== 'null' && path !== 'undefined';

export const hasTmdbArtwork = (item: { poster_path?: string | null; backdrop_path?: string | null }): boolean =>
  isValidImagePath(item.poster_path) || isValidImagePath(item.backdrop_path);

export const formatPosterUrl = (item: { poster_path?: string | null; backdrop_path?: string | null }): string =>
  isValidImagePath(item.poster_path)
    ? formatImageUrl(item.poster_path, 'w500')
    : formatImageUrl(item.backdrop_path, 'w780');

// Fallbacks seguros para evitar crashes se a API falhar
const DEFAULT_EMPTY_RESPONSE: TMDBResponse = {
  page: 1,
  results: [],
  total_pages: 0,
  total_results: 0,
};

const DEFAULT_DETAILS: TMDBDetails = {
  id: 0,
  overview: "",
  poster_path: "",
  backdrop_path: "",
  vote_average: 0,
  genres: [],
};

const DEFAULT_SEASON: Season = {
  id: 0,
  name: "",
  season_number: 1,
  episode_count: 0,
  poster_path: "",
  episodes: [],
};

// Cache persistente das últimas temporadas conhecidas por série (via TMDB).
// Garante que abas reais (ex: T3 do HxH) nunca sumam quando a API do TMDB
// falhar temporariamente — a UI reusa a última lista conhecida com TTL de 15 min.
const TV_SEASONS_CACHE_KEY = "play-infinity:tmdb-seasons-cache";
const TV_SEASONS_CACHE_TTL = 15 * 60 * 1000; // 15 minutos (permite descobrir novas temporadas sem travar)

interface CachedSeasonEntry {
  timestamp: number;
  seasons: Season[];
}

function readSeasonsCache(): Record<string, CachedSeasonEntry> {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(TV_SEASONS_CACHE_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return {};

    const clean: Record<string, CachedSeasonEntry> = {};
    const now = Date.now();
    let migratedLegacy = false;
    for (const [id, entry] of Object.entries(parsed)) {
      if (entry && typeof entry === "object" && Array.isArray((entry as any).seasons) && typeof (entry as any).timestamp === "number") {
        if (now - (entry as any).timestamp < TV_SEASONS_CACHE_TTL) {
          clean[id] = entry as CachedSeasonEntry;
        }
      } else if (Array.isArray(entry)) {
        // Formato legado sem timestamp: aceita no primeiro load, mas
        // carimba agora — sem isso ele nunca expirava. O carimbo é
        // PERSISTIDO abaixo: só em memória, todo load re-carimbava e
        // a entrada legada vivia para sempre.
        migratedLegacy = true;
        clean[id] = { timestamp: now, seasons: entry };
      }
    }
    if (migratedLegacy) {
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.setItem(TV_SEASONS_CACHE_KEY, JSON.stringify(clean));
        }
      } catch { /* quota/privacidade */ }
    }
    return clean;
  } catch {
    return {};
  }
}

function writeSeasonsCache(cache: Record<string, CachedSeasonEntry>) {
  try {
    if (typeof localStorage !== "undefined") {
      // Preserva o timestamp de cada série: antes toda gravação renovava
      // TODAS as entradas e temporada velha nunca expirava enquanto
      // qualquer outra série fosse consultada.
      localStorage.setItem(TV_SEASONS_CACHE_KEY, JSON.stringify(cache));
    }
  } catch {
    // Quota/privacidade — falha silenciosa, não quebra o app
  }
}

const tvSeasonsCache: Record<string, CachedSeasonEntry> = readSeasonsCache();

type TmdbFetchOutcome<T> = { ok: boolean; status: number; data: T | null };

const _clientTmdbCache = new Map<string, { outcome: TmdbFetchOutcome<any>; expiresAt: number }>();
const _clientTmdbInflight = new Map<string, Promise<TmdbFetchOutcome<any>>>();
const CLIENT_TMDB_CACHE_TTL = 10 * 60 * 1000; // 10 minutos

// Cache persistente (localStorage) só das LISTAS da home/detalhes
// (discover/trending/popular/top_rated/similar/recommendations).
// Motivo: todo deploy reinicia os workers e zera o cache TMDB do
// servidor; a home dispara ~10 discover distintos de uma vez numa VPS
// de 1GB ainda no smoke pós-deploy e cada um passava dos 9s do cliente
// (fallback vazio, fileira some). Com a última lista boa salva, a home
// abre na hora com o stale e revalida em background — deploy e VPS
// lenta deixam de apagar o catálogo. Busca/detalhes/temporada NÃO
// entram: stale ali é resposta errada, não fileira velha.
const TMDB_LIST_CACHE_KEY = "play-infinity:tmdb-list-cache-v1";
const TMDB_LIST_STALE_MAX_MS = 24 * 60 * 60 * 1000; // stale servível: 24h
const TMDB_LIST_ENTRY_MAX_BYTES = 128 * 1024;
const TMDB_LIST_TOTAL_MAX_BYTES = 1536 * 1024;
const TMDB_LIST_RAW_MAX_BYTES = 4 * 1024 * 1024;
const TMDB_LIST_REVALIDATE_THROTTLE_MS = 60 * 1000;
const TMDB_LIST_REVALIDATE_MAX_ATTEMPTS = 200;
const TMDB_CLOCK_SKEW_MS = 60 * 1000;
const _tmdbListRevalidateAttemptAt = new Map<string, number>();

export function isTmdbListCacheUrl(url: string): boolean {
  return /^\/api\/tmdb\/(discover|trending)\//.test(url)
    || /^\/api\/tmdb\/(movie|tv)\/(popular|top_rated)(\?|$)/.test(url)
    || /^\/api\/tmdb\/(movie|tv)\/\d+\/(similar|recommendations)(\?|$)/.test(url);
}

type TmdbListCacheEntry = { at: number; data: any };

// Mesma normalização do proxy: ordem dos params e cache-busters não
// fragmentam o cache persistente (entrada salva numa ordem servia
// miss na outra e a fileira esperava a rede à toa).
function canonicalTmdbListKey(url: string): string {
  const [path, rawQuery = ""] = url.split("?", 2);
  const entries = [...new URLSearchParams(rawQuery).entries()]
    .filter(([key]) => !["api_key", "cb", "_cb", "cache_buster", "_"].includes(key))
    .sort(([aKey, aValue], [bKey, bValue]) => aKey.localeCompare(bKey) || aValue.localeCompare(bValue));
  const query = new URLSearchParams(entries).toString();
  return query ? `${path}?${query}` : path;
}

function tmdbByteLength(value: string): number {
  try { return new TextEncoder().encode(value).length; }
  catch { return value.length * 2; }
}

function cloneTmdbData<T>(data: T): T {
  try {
    if (typeof structuredClone !== "undefined") return structuredClone(data);
  } catch { /* cai pro JSON */ }
  try { return JSON.parse(JSON.stringify(data)); }
  catch { return data; }
}

// Lista boa de verdade: erro disfarçado de 200, vazio transitório ou
// item sem id nunca sobrescreve a última boa (envenenamento do cache).
function isUsableTmdbListData(data: any): boolean {
  return !!data && typeof data === "object" && !Array.isArray(data)
    && data.success !== false
    && (!("status_code" in data) || data.status_code === 1)
    && Array.isArray(data.results)
    && data.results.some((item: any) => item && typeof item === "object" && item.id != null && item.id !== "" && Number(item.id) > 0);
}

let _tmdbListCacheMemo: { raw: string; cache: Record<string, TmdbListCacheEntry> } | null = null;

function persistTmdbListCache(cache: Record<string, TmdbListCacheEntry>): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    if (Object.keys(cache).length === 0) {
      localStorage.removeItem(TMDB_LIST_CACHE_KEY);
      _tmdbListCacheMemo = null;
      return true;
    }
    const serialized = JSON.stringify(cache);
    localStorage.setItem(TMDB_LIST_CACHE_KEY, serialized);
    _tmdbListCacheMemo = { raw: serialized, cache };
    return true;
  } catch {
    _tmdbListCacheMemo = null;
    return false;
  }
}

function readTmdbListCache(): Record<string, TmdbListCacheEntry> {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(TMDB_LIST_CACHE_KEY) : null;
    if (!raw) { _tmdbListCacheMemo = null; return {}; }
    if (_tmdbListCacheMemo?.raw === raw) return _tmdbListCacheMemo.cache;
    // Raw gigante/envenenado não é parseado a cada abertura da home.
    if (tmdbByteLength(raw) > TMDB_LIST_RAW_MAX_BYTES) {
      persistTmdbListCache({});
      return {};
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      persistTmdbListCache({});
      return {};
    }
    const now = Date.now();
    const clean: Record<string, TmdbListCacheEntry> = {};
    let changed = false;
    for (const [url, entry] of Object.entries(parsed)) {
      const e = entry as TmdbListCacheEntry;
      const ageMs = e && typeof e.at === "number" && Number.isFinite(e.at) ? now - e.at : Number.NaN;
      if (isTmdbListCacheUrl(url) && Number.isFinite(ageMs)
          && ageMs >= -TMDB_CLOCK_SKEW_MS && ageMs <= TMDB_LIST_STALE_MAX_MS
          && isUsableTmdbListData(e.data)) {
        const key = canonicalTmdbListKey(url);
        if (key !== url) changed = true;
        if (!clean[key] || clean[key].at < e.at) clean[key] = e;
      } else {
        changed = true;
      }
    }
    _tmdbListCacheMemo = { raw, cache: clean };
    // Poda na leitura também: entrada vencida/futura/inválida não fica
    // ocupando quota até a próxima escrita acontecer.
    if (changed) persistTmdbListCache(clean);
    return clean;
  } catch {
    _tmdbListCacheMemo = null;
    return {};
  }
}

function readTmdbListEntry(url: string): TmdbListCacheEntry | undefined {
  if (!isTmdbListCacheUrl(url)) return undefined;
  const entry = readTmdbListCache()[canonicalTmdbListKey(url)];
  if (!entry) return undefined;
  const ageMs = Date.now() - entry.at;
  if (ageMs < -TMDB_CLOCK_SKEW_MS || ageMs > TMDB_LIST_STALE_MAX_MS) return undefined;
  // Clone: quem chama pode mutar results sem envenenar o cache.
  return { at: entry.at, data: cloneTmdbData(entry.data) };
}

function writeTmdbListEntry(url: string, data: any): void {
  if (!isTmdbListCacheUrl(url) || !isUsableTmdbListData(data)) return;
  try {
    if (typeof localStorage === "undefined") return;
    url = canonicalTmdbListKey(url);
    const entry: TmdbListCacheEntry = { at: Date.now(), data: cloneTmdbData(data) };
    if (tmdbByteLength(JSON.stringify(entry)) > TMDB_LIST_ENTRY_MAX_BYTES) return;
    const cache = { ...readTmdbListCache(), [url]: entry };
    // Poda eficiente: ordena 1x, mede cada entrada 1x e remove as mais
    // antigas até caber — sem sort+stringify do cache inteiro por item.
    const now = Date.now();
    const entries = Object.entries(cache)
      .filter(([, e]) => now - e.at >= -TMDB_CLOCK_SKEW_MS && now - e.at <= TMDB_LIST_STALE_MAX_MS)
      .sort((a, b) => a[1].at - b[1].at);
    const sizes = new Map(entries.map(([key, e]) => [key, tmdbByteLength(JSON.stringify(e)) + tmdbByteLength(key) + 8]));
    let total = [...sizes.values()].reduce((sum, size) => sum + size, 2);
    while (total > TMDB_LIST_TOTAL_MAX_BYTES && entries.length > 1) {
      const oldestIndex = entries.findIndex(([key]) => key !== url);
      if (oldestIndex < 0) break;
      const [oldestKey] = entries.splice(oldestIndex, 1)[0];
      total -= sizes.get(oldestKey) || 0;
    }
    const pruned = Object.fromEntries(entries);
    if (!persistTmdbListCache(pruned)) {
      // Quota: tenta de novo só com a entrada nova em vez de perder tudo.
      persistTmdbListCache({ [url]: entry });
    }
  } catch {
    // Quota/privacidade — cache é otimização, nunca quebra a home.
  }
}

function shouldRevalidateTmdbList(url: string): boolean {
  const now = Date.now();
  const last = _tmdbListRevalidateAttemptAt.get(url) || 0;
  // Relógio que andou pra trás: tentativa "futura" não bloqueia pra sempre.
  if (last <= now && now - last < TMDB_LIST_REVALIDATE_THROTTLE_MS) return false;
  _tmdbListRevalidateAttemptAt.delete(url);
  _tmdbListRevalidateAttemptAt.set(url, now);
  for (const [key, at] of _tmdbListRevalidateAttemptAt) {
    if (at > now || now - at >= TMDB_LIST_REVALIDATE_THROTTLE_MS) _tmdbListRevalidateAttemptAt.delete(key);
  }
  while (_tmdbListRevalidateAttemptAt.size > TMDB_LIST_REVALIDATE_MAX_ATTEMPTS) {
    const oldest = _tmdbListRevalidateAttemptAt.keys().next().value;
    if (!oldest) break;
    _tmdbListRevalidateAttemptAt.delete(oldest);
  }
  return true;
}

// Teto de revalidações simultâneas: 10 fileiras vencendo juntas não
// viram 10 fetches de uma vez na VPS de 1GB; o resto entra na fila.
const TMDB_LIST_REVALIDATE_MAX_ACTIVE = 3;
let _tmdbListRevalidateActive = 0;
const _tmdbListRevalidateQueue: string[] = [];

function scheduleTmdbListRevalidate(url: string): void {
  if (_tmdbListRevalidateQueue.includes(url)) return;
  _tmdbListRevalidateQueue.push(url);
  const pump = () => {
    while (_tmdbListRevalidateActive < TMDB_LIST_REVALIDATE_MAX_ACTIVE && _tmdbListRevalidateQueue.length > 0) {
      const next = _tmdbListRevalidateQueue.shift()!;
      _tmdbListRevalidateActive++;
      void fetchTmdbRaw(next, { silent: true, revalidate: true })
        .catch(() => {})
        .finally(() => { _tmdbListRevalidateActive--; pump(); });
    }
  };
  pump();
}

/**
 * Requisição bruta à rota interna /api/tmdb (Express proxy seguro).
 * Devolve o status HTTP real (distingue 404 de timeout/erro de rede) e registra
 * a URL em todo warning — sem isso não dá pra saber qual recurso falhou no DevTools.
 * Possui cache em memória (10 min) e deduplicação de chamadas concorrentes.
 */
const getTmdbApiBase = getApiBaseUrl;

async function fetchTmdbRaw<T>(url: string, opts?: { silent?: boolean; cache?: boolean; revalidate?: boolean; timeoutMs?: number }): Promise<TmdbFetchOutcome<T>> {
  const now = Date.now();
  const cached = opts?.cache === false ? undefined : _clientTmdbCache.get(url);
  // Revalidação em background ignora o cache de memória fresco: senão
  // ela "revalida" sem rede, o persistente nunca atualiza o timestamp
  // e toda leitura seguinte agenda outra tentativa.
  if (cached && now < cached.expiresAt && !opts?.revalidate) {
    // LRU de verdade + clone: mutação do chamador não envenena o cache.
    _clientTmdbCache.delete(url);
    _clientTmdbCache.set(url, cached);
    return { ...cached.outcome, data: cloneTmdbData(cached.outcome.data) } as TmdbFetchOutcome<T>;
  }

  // Lista da home com última resposta boa salva: serve o stale na hora
  // (fresco <10min nem revalida) e atualiza em background. É o que
  // impede deploy/VPS lenta de apagar as fileiras no timeout de 9s.
  const persisted = opts?.cache === false || opts?.revalidate ? undefined : readTmdbListEntry(url);
  if (persisted) {
    if (now - persisted.at >= CLIENT_TMDB_CACHE_TTL && !_clientTmdbInflight.has(url)
        && shouldRevalidateTmdbList(url)) {
      scheduleTmdbListRevalidate(url);
    }
    return { ok: true, status: 200, data: persisted.data as T };
  }

  // cache:false não entra no voo de quem aceita cache (podia receber
  // stale-if-error) nem o voo dele é reaproveitado por quem cacheia.
  const inflightKey = opts?.cache === false ? `${url}|nocache` : url;
  const existingInflight = _clientTmdbInflight.get(inflightKey);
  if (existingInflight) {
    // Clone por chamador: voo compartilhado não é objeto compartilhado
    // (mutação de um chamador envenenava o dado dos outros).
    return existingInflight.then(outcome => ({ ...outcome, data: cloneTmdbData(outcome.data) })) as Promise<TmdbFetchOutcome<T>>;
  }

  const requestPromise = (async (): Promise<TmdbFetchOutcome<T>> => {
    // Timeout de 9s ganha UMA segunda tentativa: o servidor espera até
    // 15s o TMDB e mantém o voo/cache — o retry junta nesse voo (ou lê
    // o cache recém-populado) em vez de cair no fallback vazio com a
    // resposta a poucos segundos de chegar.
    for (let attempt = 0; attempt < 2; attempt++) {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        let controller: AbortController | null = null;
        if (typeof AbortController !== 'undefined') {
          controller = new AbortController();
          timeoutId = setTimeout(() => {
            try { controller?.abort(); } catch(e){console.warn("Silenced error:", e);}
          }, opts?.timeoutMs ?? 9000);
        }

        const fetchOptions: RequestInit = {
          ...options,
          ...(controller ? { signal: controller.signal } : {})
        };

        const resolvedUrl = url.startsWith('/api') ? `${getTmdbApiBase()}${url}` : url;
        const res = await fetch(resolvedUrl, fetchOptions);

        if (!res.ok) {
          // silent: o chamador vai aplicar uma estratégia própria (ex.: remapeamento
          // de temporada) e só deve avisar no console se nada der certo.
          if (!opts?.silent) {
            console.warn(`[TMDB Service] Proxy local retornou status ${res.status} para ${url}. Ativando fallback de dados...`);
          }
          // Stale-if-error só em falha transitória: 404/401/403 é
          // definitivo e stale mascarando ele inventa título/lista
          // que o TMDB já disse que não existe (irmão do proxy).
          const transient = res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500;
          if (transient && cached?.outcome.ok) return { ...cached.outcome, data: cloneTmdbData(cached.outcome.data) } as TmdbFetchOutcome<T>;
          const staleList = transient && opts?.cache !== false ? readTmdbListEntry(url) : undefined;
          if (staleList) return { ok: true, status: 200, data: staleList.data as T };
          return { ok: false, status: res.status, data: null };
        }

        const data = await res.json();
        if (data && typeof data === "object" && !Array.isArray(data)
            && (data as any).success !== false
            && (!("status_code" in data) || (data as any).status_code === 1)) {
          // Lista vazia/inválida não apaga a última boa nem é gravada.
          if (isTmdbListCacheUrl(url) && !isUsableTmdbListData(data)) {
            if (cached?.outcome.ok) return { ...cached.outcome, data: cloneTmdbData(cached.outcome.data) } as TmdbFetchOutcome<T>;
            const staleList = opts?.cache === false ? undefined : readTmdbListEntry(url);
            if (staleList) return { ok: true, status: 200, data: staleList.data as T };
            return { ok: true, status: res.status, data: data as T };
          }
          const outcome: TmdbFetchOutcome<T> = { ok: true, status: res.status, data: data as T };
          if (opts?.cache !== false) {
            // Poda: vencidos fora; teto duro de 300 (LRU) antes de gravar.
            const pruneNow = Date.now();
            for (const [key, entry] of _clientTmdbCache) {
              if (entry.expiresAt <= pruneNow && key !== url) _clientTmdbCache.delete(key);
            }
            _clientTmdbCache.delete(url);
            while (_clientTmdbCache.size >= 300) {
              const firstKey = _clientTmdbCache.keys().next().value;
              if (!firstKey) break;
              _clientTmdbCache.delete(firstKey);
            }
            _clientTmdbCache.set(url, {
              outcome: { ...outcome, data: cloneTmdbData(data) },
              expiresAt: Date.now() + CLIENT_TMDB_CACHE_TTL,
            });
            writeTmdbListEntry(url, data);
          }
          return outcome;
        }
        if (cached?.outcome.ok) return { ...cached.outcome, data: cloneTmdbData(cached.outcome.data) } as TmdbFetchOutcome<T>;
        const staleList = opts?.cache === false ? undefined : readTmdbListEntry(url);
        if (staleList) return { ok: true, status: 200, data: staleList.data as T };
        return { ok: false, status: res.status, data: null };
      } catch (err: any) {
        // Retry só onde ele ajuda: lista em foreground sem stale salvo.
        // Busca/detalhes/temporada e revalidação em background não
        // dobram a espera (9s -> 18s) nem a carga na VPS.
        if (err?.name === 'AbortError' && attempt === 0 && isTmdbListCacheUrl(url)
            && opts?.cache !== false && !opts?.revalidate) {
          await new Promise(resolve => setTimeout(resolve, 250 + Math.random() * 500));
          continue;
        }
        // silent também vale aqui: catalog-season/season com fallback próprio
        // não deve poluir o console com warning amarelo a cada timeout.
        if (!opts?.silent) {
          if (err?.name === 'AbortError') {
            console.warn(`[TMDB Service] Requisição abortada por timeout de ${(opts?.timeoutMs ?? 9000) / 1000}s (${url}). Ativando fallback instantâneo...`);
          } else {
            console.warn(`[TMDB Service] Proxy local inacessível (${err?.message || err}) em ${url}. Ativando fallback...`);
          }
        }
        if (cached?.outcome.ok) return { ...cached.outcome, data: cloneTmdbData(cached.outcome.data) } as TmdbFetchOutcome<T>;
        const staleList = opts?.cache === false ? undefined : readTmdbListEntry(url);
        if (staleList) return { ok: true, status: 200, data: staleList.data as T };
        return { ok: false, status: 0, data: null };
      } finally {
        clearTimeout(timeoutId);
      }
    }
    return { ok: false, status: 0, data: null };
  })();

  _clientTmdbInflight.set(inflightKey, requestPromise);
  // Limpeza por identidade ao assentar: o finally dentro do voo apagava
  // antes de um retry/timeout assentar e podia remover voo novo.
  requestPromise.finally(() => {
    if (_clientTmdbInflight.get(inflightKey) === requestPromise) {
      _clientTmdbInflight.delete(inflightKey);
    }
  }).catch(() => {});
  return requestPromise.then(outcome => ({ ...outcome, data: cloneTmdbData(outcome.data) }));
}
/**
 * Wrapper de requisição resiliente ao TMDB:
 * Valida res.ok, status HTTP (401/404/429), timeout estrito de 6s e JSON seguro com fallback.
 */
async function fetchTmdbSafe<T>(url: string, fallback: T): Promise<T> {
  const outcome = await fetchTmdbRaw<T>(url);
  return outcome.ok && outcome.data ? outcome.data : fallback;
}

// API Calls
export const getTrending = async (type: 'movie' | 'tv' | 'all' = 'all', timeWindow: 'day' | 'week' = 'week'): Promise<TMDBResponse> => {
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/trending/${type}/${timeWindow}?language=pt-BR`, DEFAULT_EMPTY_RESPONSE);
};

export const getPopularMovies = async (): Promise<TMDBResponse> => {
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/movie/popular?language=pt-BR&page=1`, DEFAULT_EMPTY_RESPONSE);
};

export const getPopularSeries = async (): Promise<TMDBResponse> => {
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/tv/popular?language=pt-BR&page=1`, DEFAULT_EMPTY_RESPONSE);
};

export const getTopRated = async (type: 'movie' | 'tv'): Promise<TMDBResponse> => {
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/${type}/top_rated?language=pt-BR&page=1`, DEFAULT_EMPTY_RESPONSE);
};

export const searchMulti = async (query: string, page: number = 1): Promise<TMDBResponse> => {
  return (await searchMultiOutcome(query, page)).response;
};

/** Busca distinguindo falha transitória de resultado vazio legítimo:
 *  quem chama marca incomplete em vez de "nenhum título". */
export const searchMultiOutcome = async (
  query: string,
  page: number = 1,
): Promise<{ response: TMDBResponse; ok: boolean }> => {
  if (!query || !query.trim()) return { response: DEFAULT_EMPTY_RESPONSE, ok: true };
  const safePage = Math.max(1, Math.floor(page) || 1);
  const outcome = await fetchTmdbRaw<TMDBResponse>(
    `${BASE_URL}/search/multi?query=${encodeURIComponent(query.trim())}&language=pt-BR&page=${safePage}&include_adult=false`,
  );
  return {
    response: outcome.ok && outcome.data ? outcome.data : DEFAULT_EMPTY_RESPONSE,
    ok: outcome.ok,
  };
};

// ==== Auto-correção de identidade do card ====
// Cards podem chegar com id/tipo equivocados no catálogo (ex.: título de Harry
// Potter e a Câmara Secreta colado num id de filme 1101412 → marcado como série,
// sem nunca existir em /tv). Quando a consulta no tipo pedido responde 404 de
// forma DEFINITIVA (não é timeout), resolve o verdadeiro id/tipo buscando o
// título no TMDB e reusando a semântica de similaridade do repo (>= 0.8:
// substring/franquia vizinha não troca a obra).
// Nunca age sobre timeout/erro de rede (conteúdo pode estar só lento).

export interface CardIdentity {
  /** id TMDB final a usar (o correto, quando `corrected`). */
  id: number;
  /** tipo final a usar. */
  type: 'movie' | 'tv';
  /** true quando item era do tipo que não existe + título achou a obra certa. */
  corrected: boolean;
  /** detalhes do tipo final (DEFAULT_DETAILS se inútil). */
  details: TMDBDetails;
  /** true quando `details` traz informação utilizável (id != 0 ou temporadas). */
  detailsOk: boolean;
}

const _identityCache = new Map<string, CardIdentity & { ts: number }>();
const IDENTITY_CACHE_TTL = 30 * 60 * 1000;
// details completos por card: sem teto, navegar a home a sessão
// inteira retinha centenas de payloads TMDB vencidos pelo TTL.
const IDENTITY_CACHE_MAX = 150;
function setIdentityCache(sig: string, entry: CardIdentity & { ts: number }): void {
  if (_identityCache.has(sig)) _identityCache.delete(sig);
  while (_identityCache.size >= IDENTITY_CACHE_MAX) {
    _identityCache.delete(_identityCache.keys().next().value!);
  }
  _identityCache.set(sig, entry);
}

export const resolveCardIdentity = async (opts: { id: number; type: 'movie' | 'tv'; title?: string }): Promise<CardIdentity> => {
  const sig = `${opts.type}:${opts.id}:${(opts.title || "").trim().toLowerCase()}`;
  const cached = _identityCache.get(sig);
  if (cached && Date.now() - cached.ts < IDENTITY_CACHE_TTL) {
    return { id: cached.id, type: cached.type, corrected: cached.corrected, details: cached.details, detailsOk: cached.detailsOk };
  }

  const empty: CardIdentity = { id: opts.id, type: opts.type, corrected: false, details: DEFAULT_DETAILS, detailsOk: false };

  const original = await lookupDetails(opts.id, opts.type);
  const usable = (details: TMDBDetails | null) =>
    !!details && details.id !== 0 && !('status_code' in details);
  const usableWithSeasons = (details: TMDBDetails | null) =>
    usable(details) || (!!details && Array.isArray(details.seasons) && details.seasons.length > 0);

  // 1. O id existe no tipo pedido → sem correção.
  if (usableWithSeasons(original.details)) {
    const out: CardIdentity = { id: opts.id, type: opts.type, corrected: false, details: original.details, detailsOk: usableWithSeasons(original.details) };
    setIdentityCache(sig, { ...out, ts: Date.now() });
    return out;
  }

  // 2. O tipo pedido deu 404 mas o id existe no OUTRO tipo com o título batendo
  //    (ex.: filme catalogado como série) → adota o tipo real, mesmo id.
  if (original.status === 404 && original.crossType && usable(original.crossDetails) && opts.title) {
    const candidateTitle = original.crossDetails!.title || original.crossDetails!.name || "";
    if (Math.max(titleSimilarity(opts.title, candidateTitle), titleSimilarity(opts.title, original.crossDetails!.original_title || original.crossDetails!.original_name || "")) >= 0.8) {
      const out: CardIdentity = { id: opts.id, type: original.crossType, corrected: true, details: original.crossDetails || DEFAULT_DETAILS, detailsOk: true };
      setIdentityCache(sig, { ...out, ts: Date.now() });
      return out;
    }
  }

  // 3. 404 definitivo sem cross utilizável → procura pelo título.
  //    Prefere o tipo original do card; se não houver match forte, aceita o outro.
  if (original.status === 404 && opts.title && opts.title.trim()) {
    const resp = await searchMulti(opts.title);
    const prefsByType: Record<'movie' | 'tv', ('movie' | 'tv')[]> = {
      movie: ["movie", "tv"],
      tv: ["tv", "movie"],
    };
    const prefs = prefsByType[opts.type] || ["movie", "tv"];
    const candidates = (resp.results || [])
      .filter((r: any) => r && (r.media_type === "movie" || r.media_type === "tv" || !!(r.name && !r.title) || !!(r.title && !r.name)))
      .map((r: any) => {
        const media_type = r.media_type === "movie" || r.media_type === "tv" ? r.media_type : (r.name && !r.title ? "tv" : r.title && !r.name ? "movie" : null);
        return { r, media_type, s: Math.max(titleSimilarity(opts.title || "", r.title || r.name || ""), titleSimilarity(opts.title || "", r.original_title || r.original_name || "")) };
      })
      .filter((c: any) => c.media_type && c.s >= 0.8 && Number(c.r.id) !== opts.id)
      .sort((a: any, b: any) => b.s - a.s);

    const best = candidates.find((c: any) => prefs[0] === c.media_type) || candidates.find((c: any) => prefs[1] === c.media_type);
    if (best) {
      const adopted = await lookupDetails(Number(best.r.id), best.media_type as 'movie' | 'tv');
      const out: CardIdentity = {
        id: Number(best.r.id),
        type: best.media_type as 'movie' | 'tv',
        corrected: true,
        details: usableWithSeasons(adopted.details) ? adopted.details : DEFAULT_DETAILS,
        detailsOk: usableWithSeasons(adopted.details),
      };
      setIdentityCache(sig, { ...out, ts: Date.now() });
      return out;
    }
  }

  // 4. Nada utilizável → mantém identidade. Só memoiza o definitivo
  // (404 sem match forte): timeout/429/5xx memoizados prendiam o título
  // sem detalhes/trailer/similares por 30min por uma falha transitória.
  if (original.status === 404) setIdentityCache(sig, { ...empty, ts: Date.now() });
  return empty;
};

import { UNAVAILABLE_SEASONS } from "../data";;;

export interface DetailsLookup {
  /** Detalhes para a UI (mesmo contrato de getDetails — inclui cache de temporadas). */
  details: TMDBDetails;
  /** Status HTTP da consulta no tipo pedido (404 = o id não existe nesse tipo). */
  status: number;
  /** Tipo alternativo em que o id REALMENTE existe (ex.: filme catalogado como série). */
  crossType: 'movie' | 'tv' | null;
  /** Metadados do outro tipo — só preenchido quando status === 404 e o id existe lá. */
  crossDetails: TMDBDetails | null;
}

// Memo de FALHAS definitivas (status HTTP != 2xx) por `${type}:${id}`.
// Um card mal catalogado (ex.: id de filme marcado como série) reabre a página e
// refaz o mesmo 404 toda vez — esse memo elimina o refetch e o spam de logs
// dentro da sessão (memória) e entre reloads (sessionStorage, leve — só o resumo).
type LookupFailMemo = {
  status: number;
  crossType: 'movie' | 'tv' | null;
  cross: { id: number; title?: string; name?: string } | null;
  /** Carimbo p/ TTL: sessionStorage sobrevive a reload da aba e um 404
   *  de obra que o TMDB cadastrou depois ficava memoizado sem prazo. */
  ts: number;
};
const FAIL_MEMO_TTL = 30 * 60 * 1000;
const FAIL_MEMO_KEY = "play-infinity:tmdb-lookup-failures";
const _failMemo = new Map<string, LookupFailMemo>();
(function readFailMemo() {
  try {
    if (typeof sessionStorage !== "undefined") {
      const raw = sessionStorage.getItem(FAIL_MEMO_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          const now = Date.now();
          for (const k of Object.keys(parsed)) {
            const entry = parsed[k];
            // Sem carimbo (formato antigo) ou vencido: descarta e
            // re-sonda uma vez, em vez de memo eterno na sessão.
            if (entry && typeof entry.ts === "number" && now - entry.ts < FAIL_MEMO_TTL) {
              _failMemo.set(k, entry);
            }
          }
        }
      }
    }
  } catch {
    // Sem storage (privacidade/nativo) — memo apenas em memória, degrada ok.
  }
})();
function persistFailMemo() {
  // Teto: memo de 404 por título crescia sem limite na sessão/storage.
  while (_failMemo.size > 300) _failMemo.delete(_failMemo.keys().next().value!);
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(FAIL_MEMO_KEY, JSON.stringify(Object.fromEntries(_failMemo)));
    }
  } catch {
    // Quota cheia — falha silenciosa
  }
}

/**
 * Expõe external_ids.imdb_id como imdb_id top-level (contrato que
 * DetailsPage/player já leem). Só aceita formato tt<digits>; imdb_id
 * top-level existente (filme) nunca é sobrescrito. Pura p/ teste.
 */
export function exposeTmdbImdbId<T extends TMDBDetails>(details: T | null | undefined): T | null | undefined {
  if (!details || details.imdb_id) return details;
  const external = details.external_ids?.imdb_id;
  if (typeof external !== 'string' || !/^tt\d+$/.test(external.trim())) return details;
  return { ...details, imdb_id: external.trim() };
}

export const lookupDetails = async (id: number, type: 'movie' | 'tv'): Promise<DetailsLookup> => {
  const memoKey = `${type}:${id}`;
  const memo = _failMemo.get(memoKey);

  if (memo && Date.now() - memo.ts >= FAIL_MEMO_TTL) {
    _failMemo.delete(memoKey);
    persistFailMemo();
  } else if (memo) {
    // Falha já conhecida nesta sessão: devolve o resumo sem refetchar o 404.
    return {
      details: DEFAULT_DETAILS,
      status: memo.status,
      crossType: memo.crossType,
      crossDetails: memo.cross
        ? { id: memo.cross.id, title: memo.cross.title, name: memo.cross.name, overview: "", poster_path: "", backdrop_path: "", vote_average: 0, genres: [] }
        : null,
    };
  }

  // Classificação indicativa p/ perfil criança: filme usa
  // release_dates, série usa content_ratings (append por tipo).
  const detailsQueryFor = (t: 'movie' | 'tv') =>
    `language=pt-BR&append_to_response=videos,recommendations,watch/providers,${t === 'movie' ? 'release_dates' : 'content_ratings,external_ids'}&include_video_language=pt,en,null`;
  const detailsQuery = detailsQueryFor(type);
  const outcome = await fetchTmdbRaw<TMDBDetails>(`${BASE_URL}/${type}/${id}?${detailsQuery}`, { silent: true });

  let crossType: 'movie' | 'tv' | null = null;
  let crossDetails: TMDBDetails | null = null;

  // Fallback cruzado: alguns itens chegam com o tipo errado (ex.: filme tratado
  // como série → /tv/<id> responde 404). Só investiga o outro tipo quando o TMDB
  // respondeu 404 explicitamente — timeout/erro de rede não dispara 2ª chamada.
  // Quem consome decide se aceita o crossType (verifica similaridade de título).
  if (!outcome.ok && outcome.status === 404 && id && !isNaN(Number(id))) {
    const other: 'movie' | 'tv' = type === 'tv' ? 'movie' : 'tv';
    const alt = await fetchTmdbRaw<TMDBDetails>(`${BASE_URL}/${other}/${id}?${detailsQueryFor(other)}`, { silent: true });
    if (alt.ok && alt.data && alt.data.id && alt.data.id !== 0) {
      crossType = other;
      crossDetails = exposeTmdbImdbId(alt.data) ?? alt.data;
    }
  }

  if (!outcome.ok && outcome.status === 404) {
    // Só 404 é definitivo. Timeout/429/5xx memoizados prendiam o título
    // sem detalhes a sessão inteira por uma falha transitória.
    _failMemo.set(memoKey, {
      status: outcome.status,
      crossType,
      cross: crossDetails ? { id: crossDetails.id, title: crossDetails.title, name: crossDetails.name } : null,
      ts: Date.now(),
    });
    persistFailMemo();
  }

  let result: TMDBDetails = outcome.ok && outcome.data
    ? (exposeTmdbImdbId(outcome.data) ?? outcome.data)
    : DEFAULT_DETAILS;

  if (type === 'tv') {
    const validSeasons = (result?.seasons || []).filter(s => s.season_number > 0 && s.episode_count > 0);
    if (result && result.id && result.id !== 0 && validSeasons.length > 0) {
      // Sucesso: guarda as temporadas reais pra usar de fallback em falhas futuras
      tvSeasonsCache[String(id)] = { timestamp: Date.now(), seasons: validSeasons };
      writeSeasonsCache(tvSeasonsCache);
    } else if (result && (!Array.isArray(result.seasons) || validSeasons.length === 0)) {
      // Falha do TMDB: injeta as últimas temporadas conhecidas pra não colapsar a UI
      const cachedEntry = tvSeasonsCache[String(id)];
      const cached = cachedEntry && Date.now() - cachedEntry.timestamp < TV_SEASONS_CACHE_TTL
        ? cachedEntry.seasons : null;
      if (cached && cached.length > 0) {
        result = { ...result, seasons: cached, number_of_seasons: cached.length };
      }
    }
  }

  if (type === 'tv' && result && result.seasons && UNAVAILABLE_SEASONS[id]) {
    // Filtra as temporadas que estão marcadas como indisponíveis na configuração
    const unavailableList = UNAVAILABLE_SEASONS[id];
    result.seasons = result.seasons.filter(s => !unavailableList.includes(s.season_number));
    result.number_of_seasons = result.seasons.length;
  }

  return { details: result, status: outcome.status, crossType, crossDetails };
};

export const getDetails = async (id: number, type: 'movie' | 'tv'): Promise<TMDBDetails> => {
  return (await lookupDetails(id, type)).details;
};

// ---------------------------------------------------------------------------
// Classificação indicativa em lote (perfil criança)
//
// Listagem/discover do TMDB não traz certification — só os detalhes
// (release_dates/content_ratings). Sem enriquecer, o filtro kids
// (classificação conhecida ≤12, decisão do dono) esvaziava fileiras
// dinâmicas inteiras. Padrão das Sagas (getDetails por título), mas
// em lote com concorrência limitada e cache: positivo 7 dias,
// "sem classificação no TMDB" 24h (pode ser cadastrada depois),
// falha de rede não cacheia (transitório não vira ausência).
// ---------------------------------------------------------------------------
const CERT_CACHE_KEY = 'play-infinity:tmdb-certifications:v1';
const CERT_POSITIVE_TTL = 7 * 24 * 60 * 60 * 1000;
const CERT_NEGATIVE_TTL = 24 * 60 * 60 * 1000;
type CertCacheEntry = { certification: string | null; expiresAt: number };
const certCache = new Map<string, CertCacheEntry>();
const certInflight = new Map<string, Promise<string | null>>();
let certCacheLoaded = false;

function loadCertCache(): void {
  if (certCacheLoaded) return;
  certCacheLoaded = true;
  try {
    if (typeof localStorage === 'undefined') return;
    const parsed = JSON.parse(localStorage.getItem(CERT_CACHE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    for (const [key, entry] of Object.entries(parsed as Record<string, CertCacheEntry>)) {
      if (entry && typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
        certCache.set(key, entry);
      }
    }
  } catch { /* storage indisponível: cache só em memória */ }
}

function persistCertCache(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const now = Date.now();
    const alive = [...certCache.entries()].filter(([, e]) => e.expiresAt > now).slice(-600);
    localStorage.setItem(CERT_CACHE_KEY, JSON.stringify(Object.fromEntries(alive)));
  } catch { /* quota/privacidade */ }
}

export async function getCertification(id: number, type: 'movie' | 'tv'): Promise<string | null> {
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) return null;
  loadCertCache();
  const key = `${type}:${numericId}`;
  const cached = certCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.certification;
  const inflight = certInflight.get(key);
  if (inflight) return inflight;
  const promise = (async (): Promise<string | null> => {
    try {
      const details = await getDetails(numericId, type);
      // id 0 = falha/404: não cacheia ausência por falha transitória.
      if (!details || details.id !== numericId) return null;
      const certification = extractTmdbCertification(details);
      certCache.set(key, {
        certification,
        expiresAt: Date.now() + (certification ? CERT_POSITIVE_TTL : CERT_NEGATIVE_TTL),
      });
      persistCertCache();
      return certification;
    } catch {
      return null;
    } finally {
      certInflight.delete(key);
    }
  })();
  certInflight.set(key, promise);
  return promise;
}

export interface CertifiableItem {
  id?: number;
  tmdbId?: number;
  type?: string;
  media_type?: string;
  certification?: string | null;
}

/**
 * Enriquece itens visíveis sem classificação conhecida, em lote
 * (concorrência 4). Não afrouxa a regra kids: quem não provar
 * classificação continua fora do perfil criança.
 */
export async function enrichItemsCertification<T extends CertifiableItem>(items: T[]): Promise<T[]> {
  const pending = (items || []).filter((item) => {
    if (!item || (typeof item.certification === 'string' && item.certification.trim())) return false;
    const id = Number(item.tmdbId || item.id);
    return Number.isInteger(id) && id > 0;
  });
  if (!pending.length) return items;
  const found = new Map<string, string>();
  let cursor = 0;
  await Promise.all([0, 1, 2, 3].map(async () => {
    while (cursor < pending.length) {
      const item = pending[cursor++];
      const id = Number(item.tmdbId || item.id);
      const type: 'movie' | 'tv' =
        item.type === 'series' || item.type === 'tv' || item.media_type === 'tv' ? 'tv' : 'movie';
      const certification = await getCertification(id, type);
      if (certification) found.set(`${type}:${id}`, certification);
    }
  }));
  if (!found.size) return items;
  return items.map((item) => {
    const id = Number(item.tmdbId || item.id);
    const type = item.type === 'series' || item.type === 'tv' || item.media_type === 'tv' ? 'tv' : 'movie';
    const certification = found.get(`${type}:${id}`);
    return certification && !item.certification ? { ...item, certification } : item;
  });
}

// ---------------------------------------------------------------------------
// Remapeamento de temporadas fonte → TMDB
//
// A fonte de conteúdo (encontrei) numera temporadas por "partes" da Netflix,
// enquanto o TMDB costuma fundir as duas primeiras partes numa única temporada.
// Ex. real: Lupin (96677) — fonte S1..S4; TMDB T1 = Parte 1+2 (10 eps),
// T2 = Parte 3 (7 eps), T3 = Parte 4 (8 eps). Assim, /tv/96677/season/4
// responde 404 legítimo e o app precisa exibir os dados da T3.
// Consulta a lista real de temporadas (via getDetails, cache client de 10 min)
// e devolve a maior temporada válida <= à pedida; se a pedida existe, é ela.
// ---------------------------------------------------------------------------
const _seasonRemapCache = new Map<string, number>();
const SEASON_REMAP_CACHE_MAX = 300;

export const resolveTmdbSeasonNumber = async (seriesId: number, seasonNumber: number): Promise<number> => {
  if (!seriesId || !seasonNumber || seasonNumber <= 0) return seasonNumber;
  // Série por partes conhecida: a temporada da fonte mora em outra
  // temporada do TMDB (Black Clover fonte T4 = TMDB T1, fonte T5 =
  // TMDB T2; Lupin fonte S4 = TMDB T3). Nunca substitui parte da
  // fonte pela temporada seguinte do TMDB — é o mapeamento exato.
  const sourceRange = mapSourceSeasonToTmdb(seriesId, seasonNumber);
  if (sourceRange) return sourceRange.tmdbSeason;
  const memoKey = `${seriesId}:${seasonNumber}`;
  const memo = _seasonRemapCache.get(memoKey);
  if (memo !== undefined) return memo;

  const details = await getDetails(seriesId, 'tv');
  const valid = (details?.seasons || [])
    .filter(s => s.season_number > 0 && s.episode_count > 0)
    .map(s => s.season_number)
    .sort((a, b) => a - b);
  if (!valid.length) return seasonNumber; // TMDB sem dados da série — não remapeia

  let target = seasonNumber;
  if (!valid.includes(seasonNumber)) {
    const lower = valid.filter(n => n < seasonNumber);
    target = lower.length ? lower[lower.length - 1] : valid[0];
  }
  if (target !== seasonNumber) {
    while (_seasonRemapCache.size >= SEASON_REMAP_CACHE_MAX) {
      _seasonRemapCache.delete(_seasonRemapCache.keys().next().value!);
    }
    _seasonRemapCache.set(memoKey, target);
  }
  return target;
};

export const getSeasonDetails = async (seriesId: number, seasonNumber: number): Promise<Season> => {
  // Série por "partes" (Black Clover, Lupin): a numeração exibida é a
  // da fonte, mas nome/sinopse/still/DATA DE LANÇAMENTO de cada
  // episódio moram no TMDB em outra temporada/offset (fonte T4 do
  // Black Clover = TMDB T1 E155..170). Sem este enriquecimento a
  // grade nascia sintética ("Episódio N", sem data) mesmo com o TMDB
  // tendo tudo. Quem manda na lista continua sendo o catálogo: o
  // TMDB só preenche metadado do episódio que a fonte confirmou.
  const sourceRange = mapSourceSeasonToTmdb(seriesId, seasonNumber);
  if (sourceRange) {
    // Temporada da fonte pode ATRAVESSAR temporadas do TMDB (absolutos:
    // Steven T1/T3, Naruto T1) — busca todos os trechos, não só o 1º.
    const rangeSegments = sourceRange.segments?.length
      ? sourceRange.segments
      : [{ sourceEpisodeStart: 1, tmdbSeason: sourceRange.tmdbSeason, episodeOffset: sourceRange.episodeOffset, episodeCount: sourceRange.episodeCount }];
    const [listing, ...tmdbSeasons] = await Promise.all([
      fetchTmdbRaw<{ episodes: number[] }>(`${getApiBaseUrl()}/api/catalog-season?tmdb_id=${seriesId}&season=${seasonNumber}`, { silent: true, cache: false }),
      ...rangeSegments.map((seg) =>
        fetchTmdbRaw<Season>(`${BASE_URL}/tv/${seriesId}/season/${seg.tmdbSeason}?language=pt-BR`, { silent: true })),
    ]);
    const tmdbSeason = tmdbSeasons[0];
    const numbers = listing.ok && Array.isArray(listing.data?.episodes)
      ? [...new Set(listing.data.episodes.filter(n => Number.isInteger(n) && n > 0 && n <= 9999))].sort((a, b) => a - b)
      : [];
    const tmdbBySegment = rangeSegments.map((seg, i) => ({
      seg,
      byNumber: new Map<number, Episode>(
        (tmdbSeasons[i]?.ok && tmdbSeasons[i].data?.episodes ? tmdbSeasons[i].data.episodes : [])
          .map(ep => [ep.episode_number, ep]),
      ),
    }));
    const enrich = (n: number): Episode => {
      const hit = tmdbBySegment.find(({ seg }) =>
        n >= seg.sourceEpisodeStart
        && (seg.episodeCount === undefined || n < seg.sourceEpisodeStart + seg.episodeCount))
        || tmdbBySegment[tmdbBySegment.length - 1];
      const meta = hit?.byNumber.get(hit.seg.episodeOffset + n);
      return {
        id: meta?.id ?? 0,
        name: meta?.name?.trim() ? meta.name : `Episódio ${n}`,
        episode_number: n,
        season_number: seasonNumber,
        overview: meta?.overview ?? '',
        still_path: meta?.still_path ?? '',
        air_date: meta?.air_date ?? '',
        runtime: meta?.runtime ?? null,
      };
    };
    if (numbers.length > 0) {
      return {
        ...DEFAULT_SEASON, season_number: seasonNumber, name: `Temporada ${seasonNumber}`,
        catalogEpisodes: true, catalogVerifiedEpisodes: numbers, episode_count: numbers.length,
        episodes: numbers.map(enrich),
      };
    }
    // Catálogo vazio/indisponível: Black Clover nunca fabrica episódio
    // jogável a partir do agrupamento do TMDB (a fonte pode não ter a
    // dublagem ainda). Nas outras séries por partes, a fatia do TMDB
    // entra como metadado (mesma verdade de uma série comum), sem
    // catalogEpisodes — nada nasce "verificado" sem a fonte.
    if (seriesId === 73223) {
      return {
        ...DEFAULT_SEASON, season_number: seasonNumber, name: `Temporada ${seasonNumber}`,
        catalogEpisodes: true, episode_count: 0, episodes: [],
      };
    }
    if (tmdbSeason?.ok && tmdbSeason.data) {
      const slice = tmdbBySegment.flatMap(({ seg, byNumber }) =>
        [...byNumber.values()]
          .filter(ep => ep.episode_number > seg.episodeOffset + seg.sourceEpisodeStart - 1
            && (seg.episodeCount === undefined
              || ep.episode_number < seg.episodeOffset + seg.sourceEpisodeStart + seg.episodeCount))
          .map(ep => enrich(ep.episode_number - seg.episodeOffset)))
        .sort((a, b) => a.episode_number - b.episode_number);
      if (slice.length > 0) {
        return {
          ...tmdbSeason.data, season_number: seasonNumber,
          episode_count: slice.length, episodes: slice,
        };
      }
    }
    return {
      ...DEFAULT_SEASON, season_number: seasonNumber, name: `Temporada ${seasonNumber}`,
      catalogEpisodes: true, episode_count: 0, episodes: [],
    };
  }
  // Tentativa direta (silenciosa no !ok porque ainda há remapeamento a tentar).
  const [direct, catalog] = await Promise.all([
    fetchTmdbRaw<Season>(`${BASE_URL}/tv/${seriesId}/season/${seasonNumber}?language=pt-BR`, { silent: true }),
    fetchTmdbRaw<{ episodes: number[] }>(`${getApiBaseUrl()}/api/catalog-season?tmdb_id=${seriesId}&season=${seasonNumber}`, { silent: true }),
  ]);
  const catalogVerified = [...new Set(
    (catalog.ok && Array.isArray(catalog.data?.episodes) ? catalog.data.episodes : [])
      .filter((n): n is number => Number.isInteger(n) && n > 0 && n <= 9999)
  )].sort((a, b) => a - b);

  if (direct.ok && direct.data) {
    // TMDB costuma atrasar o cadastro de episódios novos; completa com os do catálogo.
    const eps = direct.data.episodes || [];
    const have = new Set(eps.map(e => e.episode_number));
    const extra = catalogVerified.filter(n => !have.has(n));
    const baseSeason = catalogVerified.length > 0
      ? { ...direct.data, catalogVerifiedEpisodes: catalogVerified }
      : direct.data;
    if (!extra.length) return baseSeason;
    const merged = [...eps, ...extra.map(n => ({ id: 0, name: `Episódio ${n}`, episode_number: n,
      season_number: seasonNumber, overview: '', still_path: '', air_date: '' }))]
      .sort((a, b) => a.episode_number - b.episode_number);
    return { ...baseSeason, episodes: merged, episode_count: Math.max(direct.data.episode_count || 0, merged.length) };
  }

  if (direct.status === 404) {
    const mapped = await resolveTmdbSeasonNumber(seriesId, seasonNumber);
    if (mapped !== seasonNumber) {
      const remapped = await fetchTmdbRaw<Season>(`${BASE_URL}/tv/${seriesId}/season/${mapped}?language=pt-BR`);
      if (remapped.ok && remapped.data) {
        console.info(`[TMDB Service] tv/${seriesId}: temporada ${seasonNumber} não existe no TMDB; exibindo dados da temporada ${mapped} (numeração da fonte difere do TMDB).`);
        // Extras verificados além da grade TMDB não somem no remapeamento
        // (a tentativa direta já mesclava; aqui eles desapareciam) e a
        // temporada exibida é a pedida, não a remapeada.
        const eps = remapped.data.episodes || [];
        const have = new Set(eps.map(e => e.episode_number));
        const extra = catalogVerified.filter(n => !have.has(n));
        const merged = [...eps.map(e => ({ ...e, season_number: seasonNumber })),
          ...extra.map(n => ({ id: 0, name: `Episódio ${n}`, episode_number: n,
            season_number: seasonNumber, overview: '', still_path: '', air_date: '' }))]
          .sort((a, b) => a.episode_number - b.episode_number);
        return {
          ...remapped.data,
          season_number: seasonNumber,
          episodes: merged,
          episode_count: Math.max(remapped.data.episode_count || 0, merged.length),
          ...(catalogVerified.length > 0 ? { catalogVerifiedEpisodes: catalogVerified } : {}),
        };
      }
    }
  }

  if (catalogVerified.length > 0) {
    return {
      ...DEFAULT_SEASON,
      season_number: seasonNumber,
      name: `Temporada ${seasonNumber}`,
      catalogEpisodes: true,
      catalogVerifiedEpisodes: catalogVerified,
      episode_count: catalogVerified.length,
      episodes: catalogVerified.map(n => ({
        id: 0,
        name: `Episódio ${n}`,
        episode_number: n,
        season_number: seasonNumber,
        overview: '',
        still_path: '',
        air_date: '',
      })),
    };
  }

  // Nada deu certo: avisa uma única vez (status 0 = timeout/rede, que o
  // fetchTmdbRaw já registrou no catch — evita warn duplicado).
  if (direct.status !== 0) {
    console.warn(`[TMDB Service] Proxy local retornou status ${direct.status} para ${BASE_URL}/tv/${seriesId}/season/${seasonNumber}. Ativando fallback de dados...`);
  }
  return DEFAULT_SEASON;
};

export interface TMDBCollectionPart {
  id: number;
  title: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  release_date: string;
}

export interface TMDBCollection {
  id: number;
  name: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  parts: TMDBCollectionPart[];
}

export const getCollection = async (collectionId: number): Promise<TMDBCollection | null> => {
  return fetchTmdbSafe<TMDBCollection | null>(`${BASE_URL}/collection/${collectionId}?language=pt-BR`, null);
};

export const getSimilarRecommendations = async (id: number, type: 'movie' | 'tv', page: number = 1): Promise<TMDBResponse> => {
  const safePage = Math.max(1, Math.floor(page) || 1);
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/${type}/${id}/recommendations?language=pt-BR&page=${safePage}`, DEFAULT_EMPTY_RESPONSE);
};

/** Sinopse em inglês quando o pt-BR vem vazio (exibida rotulada). */
export const fetchEnglishOverview = async (id: number, type: 'movie' | 'tv'): Promise<string> => {
  if (!id) return '';
  const outcome = await fetchTmdbRaw<TMDBDetails>(`${BASE_URL}/${type}/${id}?language=en-US`, { silent: true });
  return outcome.ok && typeof outcome.data?.overview === 'string' ? outcome.data.overview.trim() : '';
};

/** TMDB /similar (gênero/keywords): complementa /recommendations, que
 *  às vezes vem vazio/curto para títulos de nicho. Mesmo proxy/cache. */
export const getSimilarTitles = async (id: number, type: 'movie' | 'tv', page: number = 1): Promise<TMDBResponse> => {
  const safePage = Math.max(1, Math.floor(page) || 1);
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/${type}/${id}/similar?language=pt-BR&page=${safePage}`, DEFAULT_EMPTY_RESPONSE);
};

/**
 * Mescla recommendations + similar sem duplicar e sem o próprio título,
 * preservando a ordem do TMDB (recommendations primeiro: é o sinal mais
 * forte). Pura/determinística p/ teste sem rede.
 */
export function mergeSimilarResults(
  primary?: TMDBItem[] | null,
  secondary?: TMDBItem[] | null,
  selfId?: number,
  limit: number = 20,
): TMDBItem[] {
  const seen = new Set<number>();
  const out: TMDBItem[] = [];
  for (const item of [...(primary || []), ...(secondary || [])]) {
    const id = Number(item?.id);
    if (!Number.isInteger(id) || id <= 0 || id === Number(selfId) || seen.has(id)) continue;
    seen.add(id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

// TMDB Network IDs & Watch Provider IDs for streaming brands:
// Netflix: network 213, provider 8
// Disney+: network 2739, provider 337
// HBO / Max: network 49 / 3186, provider 1899 / 384
// Amazon Prime: network 1024, provider 119
// Apple TV+: network 2552, provider 350
// Globoplay: network 3290 (originais) + 60 TV Globo (novelas — Avenida
// Brasil/Vale Tudo são network 60, sem o 60 o card não mostra novela), provider 307
/**
 * Une as duas evidências de catálogo de séries de uma plataforma:
 * - watch provider BR: catálogo licenciado disponível no Brasil;
 * - network: originais da marca (inclui novela Globo network 60, que
 *   nem sempre está etiquetada no provider Globoplay).
 * Só rede escondia o catálogo licenciado (Max virava só originais
 * HBO/Max); só provider perdia original/novela sem etiqueta. Dedupe
 * por id e reordena pelo critério ativo. Pura p/ teste sem rede.
 */
export function mergeProviderSeriesResponses(
  responses: Array<TMDBResponse | null | undefined>,
  sortBy: string = 'popularity.desc',
): TMDBResponse {
  const byId = new Map<number, TMDBItem>();
  for (const response of responses) {
    for (const item of response?.results || []) {
      const id = Number(item?.id);
      if (!Number.isInteger(id) || id <= 0 || byId.has(id)) continue;
      byId.set(id, item);
    }
  }
  const results = [...byId.values()];
  const dateValue = (item: TMDBItem) => Date.parse(item.first_air_date || '') || 0;
  if (sortBy === 'first_air_date.desc') {
    results.sort((a, b) => dateValue(b) - dateValue(a) || (b.popularity || 0) - (a.popularity || 0));
  } else if (sortBy === 'vote_average.desc') {
    results.sort((a, b) => (b.vote_average || 0) - (a.vote_average || 0) || (b.popularity || 0) - (a.popularity || 0));
  } else {
    results.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
  }
  const valid = responses.filter((r): r is TMDBResponse => !!r);
  return {
    page: valid[0]?.page || 1,
    results,
    // Falha de UMA das consultas não some atrás do total da outra:
    // sem isto o cursor avançava e título só da consulta que falhou
    // pulava da grade até o próximo snapshot.
    failed: valid.some(r => r.failed) || undefined,
    total_pages: Math.max(0, ...valid.map(r => r.total_pages || 0)),
    // União pode repetir título entre as consultas: total é teto, não
    // contagem exata exibida; quem decide a grade é o filtro de fonte.
    total_results: Math.max(0, ...valid.map(r => r.total_results || 0)),
  };
}

/** Alias genérico da união acima p/ fileiras da home. */
export const mergeTmdbResponses = mergeProviderSeriesResponses;

/**
 * Fileira da home consome duas páginas do TMDB: uma só, depois do
 * filtro de fonte confirmada, deixava a fileira curta mesmo com
 * catálogo de sobra na página seguinte.
 */
async function fetchTwoTmdbPages(
  fetchPage: (page: number) => Promise<TMDBResponse>,
  page: number,
): Promise<TMDBResponse> {
  const [first, second] = await Promise.all([fetchPage(page), fetchPage(page + 1)]);
  return mergeTmdbResponses([first, second], 'popularity.desc');
}

export interface ProviderTmdbIds {
  networkId: number | string;
  providerId: number | string;
}

/**
 * Plataforma -> ids TMDB. Desconhecida retorna null: antes caía no
 * default Netflix em silêncio e a grade de outra plataforma aparecia
 * sob o nome errado.
 */
export function resolveProviderTmdbIds(provider: string): ProviderTmdbIds | null {
  const p = String(provider || '').toLowerCase();
  if (p.includes('netflix')) return { networkId: 213, providerId: 8 };
  if (p.includes('disney')) return { networkId: 2739, providerId: 337 };
  // HBO + Max Originals (só 49 escondia os originais Max);
  // Max atual + HBO Max legado (384) no watch provider.
  if (p.includes('max') || p.includes('hbo')) return { networkId: '49|3186', providerId: '1899|384' };
  if (p.includes('prime') || p.includes('amazon')) return { networkId: 1024, providerId: 119 };
  if (p.includes('apple')) return { networkId: 2552, providerId: 350 };
  if (p.includes('paramount')) return { networkId: 4330, providerId: 531 };
  // TV Globo (novelas) + Globoplay (originais)
  if (p.includes('globo')) return { networkId: '60|3290', providerId: 307 };
  return null;
}

export const getProviderSeries = async (provider: string, page: number = 1, sortBy: string = 'popularity.desc', releaseDateLte?: string, genreId?: number, releaseDateGte?: string): Promise<TMDBResponse> => {
  const ids = resolveProviderTmdbIds(provider);
  if (!ids) return DEFAULT_EMPTY_RESPONSE;
  // Romance não existe como gênero de TV: consulta vazia honesta em
  // vez de with_genres=10749 (nenhuma série carrega esse id).
  const tvGenre = genreId ? tvGenreForMovieGenre(genreId) : undefined;
  if (genreId && !tvGenre) return DEFAULT_EMPTY_RESPONSE;
  const suffix = () => {
    let extra = '';
    if (releaseDateLte) extra += `&first_air_date.lte=${releaseDateLte}&include_adult=false`;
    if (releaseDateGte) extra += `&first_air_date.gte=${releaseDateGte}`;
    // "Melhor avaliados" sem piso de votos: 10,0 com 1 voto lidera a grade.
    else if (sortBy === 'vote_average.desc') extra += `&vote_count.gte=10&include_adult=false`;
    if (tvGenre) extra += `&with_genres=${tvGenre}`;
    return extra;
  };
  const base = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=${sortBy}&page=${page}&watch_region=BR`;
  // Raw (não Safe): distingue falha transitória de vazio legítimo —
  // Safe devolvia o mesmo vazio p/ os dois e a união mascarava a
  // metade que falhou atrás do total da metade boa.
  const [byProvider, byNetwork] = await Promise.all([
    fetchTmdbRaw<TMDBResponse>(`${base}&with_watch_providers=${ids.providerId}&with_watch_monetization_types=flatrate|free|ads${suffix()}`),
    fetchTmdbRaw<TMDBResponse>(`${base}&with_networks=${ids.networkId}${suffix()}`),
  ]);
  const asResponse = (outcome: TmdbFetchOutcome<TMDBResponse>): TMDBResponse =>
    outcome.ok && outcome.data ? outcome.data : { ...DEFAULT_EMPTY_RESPONSE, failed: true };
  return mergeProviderSeriesResponses([asResponse(byProvider), asResponse(byNetwork)], sortBy);
};

export const getProviderMovies = async (provider: string, page: number = 1, sortBy: string = 'popularity.desc', releaseDateLte?: string, genreId?: number, releaseDateGte?: string): Promise<TMDBResponse> => {
  const ids = resolveProviderTmdbIds(provider);
  if (!ids) return DEFAULT_EMPTY_RESPONSE;
  // Mesmo providerId das séries: Max filme inclui o legado 384
  // (antes só 1899 — filme etiquetado HBO Max sumia da grade).
  let url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=${sortBy}&page=${page}&with_watch_providers=${ids.providerId}&watch_region=BR&with_watch_monetization_types=flatrate|free|ads`;
  if (releaseDateLte) url += `&primary_release_date.lte=${releaseDateLte}&include_adult=false`;
  if (releaseDateGte) url += `&primary_release_date.gte=${releaseDateGte}`;
  else if (sortBy === 'vote_average.desc') url += `&vote_count.gte=10&include_adult=false`;
  if (genreId) url += `&with_genres=${genreId}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

const TV_GENRE_REMAP: Record<number, string> = {
  28: '10759', // Ação -> Action & Adventure (TV)
  12: '10759', // Aventura -> Action & Adventure (TV)
  14: '10765', // Fantasia -> Sci-Fi & Fantasy (TV)
  878: '10765', // Ficção científica -> Sci-Fi & Fantasy (TV)
  53: '9648|80', // Thriller -> Mystery | Crime (TV)
  27: '9648|10765', // Terror -> Mystery | Sci-Fi & Fantasy (TV)
};

/**
 * Gênero de filme -> filtro de gênero de TV. null = não existe em TV
 * (Romance 10749): quem chama decide (grade de séries vazia honesta /
 * Todos só com filmes), nunca with_genres impossível nem Drama
 * disfarçado de Romance.
 */
export function tvGenreForMovieGenre(genreId: number): string | null {
  if (genreId === 10749) return null;
  return TV_GENRE_REMAP[genreId] || String(genreId);
}

const normalizeGenreName = (name: string): string =>
  String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/**
 * Chips de gênero da grade. Em séries, Ação/Aventura são o MESMO id
 * de TV (10759) e Fantasia/Ficção científica o mesmo (10765): dois
 * chips geravam a grade idêntica. Série mostra o chip composto;
 * Romance/Terror/Thriller não existem como gênero de TV (Terror e
 * Thriller têm remap aproximado, mas o chip promete o que a TV não
 * entrega — fora das séries, como já era).
 */
export function catalogGenreChips(type: 'all' | 'movie' | 'series'): string[] {
  if (type === 'series') {
    return [
      'Ação e Aventura', 'Animação', 'Comédia', 'Crime', 'Documentário',
      'Drama', 'Família', 'Ficção e Fantasia', 'Mistério',
    ];
  }
  return [
    'Ação', 'Aventura', 'Animação', 'Comédia', 'Crime', 'Documentário',
    'Drama', 'Família', 'Fantasia', 'Ficção científica', 'Mistério',
    'Romance', 'Terror', 'Thriller',
  ];
}

/** Normaliza o gênero selecionado ao trocar o tipo da grade. */
export function normalizeGenreForType(genre: string, type: 'all' | 'movie' | 'series'): string {
  if (!genre || genre === 'all') return 'all';
  if (type === 'series') {
    if (['Romance', 'Terror', 'Thriller'].includes(genre)) return 'all';
    if (genre === 'Ação' || genre === 'Aventura') return 'Ação e Aventura';
    if (genre === 'Fantasia' || genre === 'Ficção científica') return 'Ficção e Fantasia';
    return genre;
  }
  if (genre === 'Ação e Aventura') return 'Ação';
  if (genre === 'Ficção e Fantasia') return 'Ficção científica';
  return genre;
}

/**
 * Item carrega o gênero do chip? Comparação sem caixa/acento (o
 * fallback local usava includes() exato e 'Ficção Científica' do
 * catálogo estático não casava com 'Ficção científica' do chip) e
 * chip composto de TV casa com qualquer um dos gêneros de filme.
 */
export function hasGenreName(genres: string[] | undefined, genre: string): boolean {
  if (!genre || genre === 'all') return true;
  const wanted = normalizeGenreName(genre);
  const aliases: Record<string, string[]> = {
    'acao e aventura': ['acao', 'aventura', 'acao e aventura'],
    'ficcao e fantasia': ['ficcao cientifica', 'fantasia', 'ficcao e fantasia'],
  };
  const accepted = aliases[wanted] || [wanted];
  return (genres || []).some((g) => accepted.includes(normalizeGenreName(g)));
}

export const discoverMovies = async (page: number = 1, genreId?: number, sortBy: string = 'popularity.desc', year?: number, yearRange?: { from: number; to: number }): Promise<TMDBResponse> => {
  // Sem piso de votos fora da ordenação por nota: vote_count.gte=10
  // escondia lançamento do ano com fonte confirmada e poucos votos —
  // quem decide se entra na grade é a confirmação de fonte.
  let url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=${sortBy}&page=${page}&include_adult=false`;
  if (sortBy === 'vote_average.desc') url += '&vote_count.gte=10';
  const today = localDateString();
  if (sortBy === 'primary_release_date.desc') {
    url += `&primary_release_date.lte=${today}`;
  }
  if (genreId) url += `&with_genres=${genreId}`;
  if (yearRange) url += `&primary_release_date.gte=${yearRange.from}-01-01&primary_release_date.lte=${yearRange.to >= new Date().getFullYear() ? today : `${yearRange.to}-12-31`}`;
  else if (year) {
    url += `&primary_release_year=${year}`;
    // Ano corrente não mostra estreia futura sob "Lançamentos".
    if (year >= new Date().getFullYear()) url += `&primary_release_date.lte=${today}`;
  }
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const discoverSeries = async (page: number = 1, genreId?: number, sortBy: string = 'popularity.desc', year?: number, yearRange?: { from: number; to: number }): Promise<TMDBResponse> => {
  const tvGenre = genreId ? tvGenreForMovieGenre(genreId) : undefined;
  if (genreId && !tvGenre) return DEFAULT_EMPTY_RESPONSE;
  const tvSortBy = sortBy === 'primary_release_date.desc' ? 'first_air_date.desc' : sortBy;
  let url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=${tvSortBy}&page=${page}&include_adult=false`;
  if (tvSortBy === 'vote_average.desc') url += '&vote_count.gte=10';
  const today = localDateString();
  if (tvSortBy === 'first_air_date.desc') {
    url += `&first_air_date.lte=${today}`;
  }
  if (tvGenre) url += `&with_genres=${tvGenre}`;
  if (yearRange) url += `&first_air_date.gte=${yearRange.from}-01-01&first_air_date.lte=${yearRange.to >= new Date().getFullYear() ? today : `${yearRange.to}-12-31`}`;
  else if (year) {
    url += `&first_air_date_year=${year}`;
    if (year >= new Date().getFullYear()) url += `&first_air_date.lte=${today}`;
  }
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getGenreIdByName = (name: string): number | undefined => {
  const wanted = normalizeGenreName(name);
  const entry = Object.entries(genreMap).find(([_, val]) => normalizeGenreName(val) === wanted);
  return entry ? parseInt(entry[0]) : undefined;
};

export const getMovieReleases = async (page: number = 1): Promise<TMDBResponse> => {
  const today = localDateString();
  const providers = "8|119|337|1899|350|531|307";
  const oneYearAgo = localDateString(new Date(Date.now() - 365 * 24 * 60 * 60 * 1000));
  const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&primary_release_date.gte=${oneYearAgo}&primary_release_date.lte=${today}&include_adult=false&with_watch_providers=${providers}&watch_region=BR&with_watch_monetization_types=flatrate|free|ads&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getSeriesReleases = async (page: number = 1): Promise<TMDBResponse> => {
  const today = localDateString();
  const providers = "8|119|337|1899|350|531|307";
  const oneYearAgo = localDateString(new Date(Date.now() - 365 * 24 * 60 * 60 * 1000));
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&first_air_date.gte=${oneYearAgo}&first_air_date.lte=${today}&include_adult=false&with_watch_providers=${providers}&watch_region=BR&with_watch_monetization_types=flatrate|free|ads&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

// Fonte extra de lançamentos por data de estreia (sem filtro de provider BR):
// título recém-lançado ainda sem popularidade/provider não fica invisível —
// quem decide se entra na fileira é a confirmação de fonte no backend.
export const getMovieReleasesByDate = async (page: number = 1): Promise<TMDBResponse> => {
  const today = localDateString();
  const sixMonthsAgo = localDateString(new Date(Date.now() - 180 * 24 * 60 * 60 * 1000));
  const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=primary_release_date.desc&primary_release_date.gte=${sixMonthsAgo}&primary_release_date.lte=${today}&include_adult=false&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getSeriesReleasesByDate = async (page: number = 1): Promise<TMDBResponse> => {
  const today = localDateString();
  const sixMonthsAgo = localDateString(new Date(Date.now() - 180 * 24 * 60 * 60 * 1000));
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=first_air_date.desc&first_air_date.gte=${sixMonthsAgo}&first_air_date.lte=${today}&include_adult=false&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

// Séries com episódio no ar nos últimos 90 dias (air_date do episódio, não a
// estreia da série): temporada nova de série antiga vira candidata a
// lançamento. A confirmação usa a temporada/episódio recente, não só S1E1.
export const getSeriesRecentEpisodes = async (page: number = 1): Promise<TMDBResponse> => {
  const today = localDateString();
  const ninetyDaysAgo = localDateString(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&air_date.gte=${ninetyDaysAgo}&air_date.lte=${today}&include_adult=false&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getAnimes = async (page: number = 1): Promise<TMDBResponse> => {
  return fetchTwoTmdbPages(async (pg) => {
    const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${pg}&with_genres=16&with_original_language=ja&include_adult=false`;
    return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  }, page);
};

export const getDoramas = async (page: number = 1): Promise<TMDBResponse> => {
  // Streaming providers no Brasil: Netflix (8), Prime Video (119), Disney+ (337), Max (1899), Rakuten Viki (344), Apple TV+ (350), Globoplay (307), Paramount+ (531)
  const streamingProvidersBR = '8|119|337|1899|344|350|307|531|619';
  return fetchTwoTmdbPages(async (pg) => {
    const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${pg}&with_origin_country=KR&with_watch_providers=${streamingProvidersBR}&watch_region=BR&with_watch_monetization_types=flatrate|free|ads&include_adult=false`;
    const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
    // Fallback se a consulta com watch_providers retornar poucos itens
    if (!res.results || res.results.length === 0) {
      const fallbackUrl = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${pg}&with_origin_country=KR&with_genres=18&include_adult=false`;
      return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
    }
    return res;
  }, page);
};

/**
 * Busca conteúdos familiares e infantis (Animação + Família) para a Área Kids
 */
export const getKidsContent = async (page: number = 1): Promise<TMDBResponse> => {
  return fetchTwoTmdbPages(async (pg) => {
    const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${pg}&with_genres=16,10751&without_genres=27,80,53,10752,99&without_original_language=ja,ko,zh&include_adult=false`;
    const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
    if (!res.results || res.results.length === 0) {
      const fallbackUrl = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${pg}&with_genres=16,10751&without_genres=27,80,53,10752,99&without_original_language=ja,ko,zh&include_adult=false`;
      return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
    }
    return res;
  }, page);
};

/**
 * Busca séries e desenhos animados infantis para a Área Kids
 */
export const getKidsSeries = async (page: number = 1): Promise<TMDBResponse> => {
  return fetchTwoTmdbPages(async (pg) => {
    const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${pg}&with_genres=10762&without_genres=18,80,27,10768,99,10759&without_original_language=ja,ko,zh&include_adult=false`;
    const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
    if (!res.results || res.results.length === 0) {
      const fallbackUrl = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${pg}&with_genres=10762&without_genres=18,80,27,10768,99,10759&without_original_language=ja,ko,zh&include_adult=false`;
      return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
    }
    return res;
  }, page);
};

// Seed verificada diretamente no dataset TMDB: 1862 ("coming out").
// Demais IDs oficiais (lgbt, gay, lesbian, queer, transgender, bisexual, etc.)
// são resolvidos dinamicamente via /api/tmdb/search/keyword e filtrados por allowlist
// para evitar qualquer ID chutado ou ruído (ex.: "enola gay").
export const VERIFIED_LGBT_SEED_KEYWORD_IDS = [1862] as const;
const LGBT_KEYWORDS_CACHE_KEY = 'play-infinity:tmdb-lgbt-keywords:v1';
const LGBT_KEYWORDS_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const LGBT_KEYWORD_QUERY_TERMS = [
  'lgbt',
  'gay',
  'lesbian',
  'queer',
  'transgender',
  'bisexual',
  'homosexuality',
  'coming out',
] as const;

const ALLOWED_LGBT_KEYWORD_NAMES = new Set([
  'lgbt',
  'lgbtq',
  'lgbtq+',
  'lgbtqia',
  'lgbtqia+',
  'lgbt teen',
  'lgbt romance',
  'gay',
  'gay man',
  'gay men',
  'gay couple',
  'gay relationship',
  'gay romance',
  'gay interest',
  'gay theme',
  'gay love',
  'gay teenager',
  'gay kiss',
  'gay marriage',
  'gay pride',
  'gay rights',
  'gay subtext',
  'gay bar',
  'lesbian',
  'lesbian couple',
  'lesbian relationship',
  'lesbian romance',
  'lesbian love',
  'lesbian interest',
  'lesbian kiss',
  'lesbian teenager',
  'queer',
  'queer cinema',
  'queer romance',
  'queer identity',
  'transgender',
  'transgender woman',
  'transgender man',
  'transgender girl',
  'transgender boy',
  'bisexual',
  'bisexual woman',
  'bisexual man',
  'coming out',
  'homosexual',
  'homosexuality',
  'male homosexuality',
  'female homosexuality',
  'same-sex relationship',
  'same-sex romance',
  'same-sex marriage',
  'same-sex love',
  'drag queen',
  'non-binary',
  'nonbinary',
]);

let _lgbtKeywordCache: { ids: number[]; expiresAt: number } | null = null;
let _lgbtKeywordInflight: Promise<number[]> | null = null;

export const resetLgbtKeywordCacheForTests = () => {
  _lgbtKeywordCache = null;
  _lgbtKeywordInflight = null;
};

/**
 * Resolve IDs oficiais de keywords LGBTQIA+ diretamente via proxy /api/tmdb/search/keyword,
 * com cache em memória/localStorage e fallback seguro para a seed verificada (1862).
 */
export const resolveLgbtKeywordIds = async (): Promise<number[]> => {
  const now = Date.now();
  if (_lgbtKeywordCache && now < _lgbtKeywordCache.expiresAt) {
    return _lgbtKeywordCache.ids;
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(LGBT_KEYWORDS_CACHE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          Array.isArray(parsed.ids) &&
          parsed.ids.length > VERIFIED_LGBT_SEED_KEYWORD_IDS.length &&
          typeof parsed.expiresAt === 'number' &&
          now < parsed.expiresAt
        ) {
          const cleanIds = parsed.ids.map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
          if (cleanIds.length > 0) {
            _lgbtKeywordCache = { ids: cleanIds, expiresAt: parsed.expiresAt };
            return cleanIds;
          }
        }
      }
    }
  } catch {
    // Sem acesso a localStorage ou JSON inválido — segue para busca ao vivo
  }

  if (_lgbtKeywordInflight) {
    return _lgbtKeywordInflight;
  }

  _lgbtKeywordInflight = (async (): Promise<number[]> => {
    try {
      const resolvedSet = new Set<number>(VERIFIED_LGBT_SEED_KEYWORD_IDS);
      const responses = await Promise.all(
        LGBT_KEYWORD_QUERY_TERMS.map((term) =>
          fetchTmdbSafe<{ results?: { id?: number; name?: string }[] }>(
            `${BASE_URL}/search/keyword?query=${encodeURIComponent(term)}&page=1`,
            { results: [] }
          )
        )
      );

      for (const resp of responses) {
        for (const entry of resp?.results || []) {
          const id = Number(entry?.id);
          const name = String(entry?.name || '').trim().toLowerCase();
          if (Number.isInteger(id) && id > 0 && ALLOWED_LGBT_KEYWORD_NAMES.has(name)) {
            resolvedSet.add(id);
          }
        }
      }

      const seedSet = new Set<number>(VERIFIED_LGBT_SEED_KEYWORD_IDS);
      const extraSorted = Array.from(resolvedSet)
        .filter((id) => !seedSet.has(id))
        .sort((a, b) => a - b);
      const finalIds = [...VERIFIED_LGBT_SEED_KEYWORD_IDS, ...extraSorted].slice(0, 35);

      const resolvedDynamically = finalIds.length > VERIFIED_LGBT_SEED_KEYWORD_IDS.length;
      const expiresAt = Date.now() + (resolvedDynamically ? LGBT_KEYWORDS_CACHE_TTL : 60 * 1000);
      _lgbtKeywordCache = { ids: finalIds, expiresAt };

      if (resolvedDynamically && typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(
            LGBT_KEYWORDS_CACHE_KEY,
            JSON.stringify({ ids: finalIds, expiresAt })
          );
        } catch {
          // Falha silenciosa de quota/privacidade
        }
      }

      return finalIds;
    } finally {
      _lgbtKeywordInflight = null;
    }
  })();

  return _lgbtKeywordInflight;
};

/**
 * Busca filmes com temática LGBTQIA+ ordenados por popularidade em PT-BR
 */
export const getLgbtMovies = async (page: number = 1): Promise<TMDBResponse> => {
  const keywordIds = await resolveLgbtKeywordIds();
  const withKeywords = keywordIds.join('|');
  const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false`;
  const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  if (!res.results || res.results.length === 0) {
    const fallbackUrl = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false`;
    return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
  }
  return res;
};

/**
 * Busca séries com temática LGBTQIA+ ordenadas por popularidade em PT-BR
 */
export const getLgbtSeries = async (page: number = 1): Promise<TMDBResponse> => {
  const keywordIds = await resolveLgbtKeywordIds();
  const withKeywords = keywordIds.join('|');
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false`;
  const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  if (!res.results || res.results.length === 0) {
    const fallbackUrl = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false`;
    return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
  }
  return res;
};


export type TrailerLocale = 'pt-BR' | 'pt-PT' | 'pt' | 'en' | '';

export interface TrailerVideo {
  id: string;
  key: string; // ID do YouTube
  name: string;
  site: string;
  type: string;
  isDubbed: boolean;
  isSubtitled: boolean;
  language: string;
  /** Locale provado: PT-BR e PT-PT não são a mesma promessa na UI. */
  locale?: TrailerLocale;
  official?: boolean;
}

export interface TrailerTitleContext {
  localizedTitle?: string;
  originalTitle?: string;
}

function normalizeTrailerTitle(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function rankAndFormatTrailerVideos(
  rawVideos: any[],
  context: TrailerTitleContext = {}
): TrailerVideo[] {
  if (!Array.isArray(rawVideos) || rawVideos.length === 0) return [];

  // Filtra estritamente vídeos do YouTube com chave válida
  const youtubeVideos = rawVideos.filter(
    v => v && v.site === 'YouTube' && typeof v.key === 'string' && v.key.trim().length >= 5
  );

  if (youtubeVideos.length === 0) return [];

  // Classificação de idioma do trailer (regra do dono: PT-BR primeiro,
  // inglês SÓ na falta de português):
  //  4 = PT-BR; 3,5 = português sem região provada; 3 = PT-PT;
  //  2 = inglês; 1 = sem idioma; 0 = outro idioma.
  // TMDB às vezes registra trailer em português com iso 'en'/'es'/null:
  // nome com dublado/legendado, ou título localizado distinto do
  // original + "trailer oficial", é a evidência real.
  // Fronteira de palavra: 'dub' casava "Dublin", 'leg' casava "Legend".
  const localizedTitle = normalizeTrailerTitle(context.localizedTitle);
  const originalTitle = normalizeTrailerTitle(context.originalTitle);
  const classify = (v: any) => {
    const lowerName = (v.name || '').toLowerCase();
    const normalizedName = normalizeTrailerTitle(v.name);
    const isDubBrName = /\b(dublado|dublada)\b/.test(lowerName) || lowerName.includes('áudio br') || lowerName.includes('audio br');
    const isDubPtName = /\b(dobrado|dobrada)\b/.test(lowerName);
    const isDubName = isDubBrName || isDubPtName || v.isDubbed === true;
    const isLegName = /\b(legendado|legendada)\b/.test(lowerName) || v.isSubtitled === true;
    const iso = typeof v.iso_639_1 === 'string' ? v.iso_639_1.toLowerCase() : '';
    const country = typeof v.iso_3166_1 === 'string' ? v.iso_3166_1.toUpperCase() : '';
    const explicitLocale = typeof v.locale === 'string' ? v.locale : '';
    const localizedPortugueseName = Boolean(
      localizedTitle && localizedTitle !== originalTitle &&
      normalizedName.includes(localizedTitle) &&
      /\b(trailer|teaser) oficial\b/.test(normalizedName)
    );

    let locale: TrailerLocale = '';
    let langTier: number;
    if (explicitLocale === 'pt-BR' || isDubBrName || country === 'BR' ||
        /\bpt-?br\b/.test(lowerName) || lowerName.includes('português brasil') ||
        lowerName.includes('portugues brasil')) {
      locale = 'pt-BR'; langTier = 4;
    } else if (explicitLocale === 'pt-PT' || isDubPtName || country === 'PT' ||
        /\bpt-?pt\b/.test(lowerName) || lowerName.includes('português portugal') ||
        lowerName.includes('portugues portugal') || (iso === 'pt' && country === 'PT')) {
      locale = 'pt-PT'; langTier = 3;
    } else if (explicitLocale === 'pt' || localizedPortugueseName ||
        isLegName || lowerName.includes('português') ||
        lowerName.includes('portugues')) {
      // "Legendado" sozinho não prova região; iso pt sem país vindo da
      // consulta pt-BR é tratado abaixo como PT-BR.
      locale = 'pt'; langTier = 3.5;
    } else if (iso === 'pt') {
      locale = 'pt-BR'; langTier = 4;
    } else if (iso === 'en') {
      locale = 'en'; langTier = 2;
    } else if (!iso) {
      langTier = 1;
    } else {
      langTier = 0;
    }
    const isShort = lowerName.includes('#shorts') || /\bshorts?\b/.test(lowerName);
    const isBts = lowerName.includes('behind the scenes') || lowerName.includes('bastidores') || lowerName.includes('making of');
    // Pool: trailer/teaser de verdade primeiro. Short vertical, bastidores
    // e clip/featurette não são o trailer — só entram se não houver
    // trailer/teaser em idioma nenhum (aí o português volta a mandar).
    const isTrailerType = v.type === 'Trailer' || v.type === 'Teaser';
    const pool = isTrailerType && !isShort && !isBts ? 2 : isTrailerType || v.type === 'Clip' ? 1 : 0;
    return { lowerName, isDubName, isLegName, langTier, locale, pool, isShort, isBts };
  };

  // Deduplica por chave do YouTube, mantendo a entrada de maior evidência
  // de português (mesmo vídeo pode vir nas buscas pt e en com iso distinto).
  const uniqueMap = new Map<string, any>();
  for (const v of youtubeVideos) {
    const existing = uniqueMap.get(v.key);
    if (!existing || classify(v).langTier > classify(existing).langTier) {
      uniqueMap.set(v.key, v);
    }
  }

  const candidates = Array.from(uniqueMap.values());

  // Ordem lexicográfica, sem soma de pontos que deixe inglês passar
  // português: pool → idioma (PT-BR > PT > EN > sem idioma > outro) →
  // dublado > legendado > sem marcador (só dentro do português; "Dub/Sub"
  // em inglês não ganha selo nem prioridade) → Trailer > Teaser > Clip →
  // oficial → mais recente.
  const rankOf = (v: any) => {
    const c = classify(v);
    const dubLeg = c.langTier >= 3 ? (c.isDubName ? 2 : c.isLegName ? 1 : 0) : 0;
    const typeRank = v.type === 'Trailer' ? 3 : v.type === 'Teaser' ? 2 : v.type === 'Clip' ? 1 : 0;
    const published = typeof v.published_at === 'string' ? v.published_at : '';
    return [c.pool, c.langTier, dubLeg, typeRank, v.official ? 1 : 0, published] as const;
  };
  candidates.sort((a, b) => {
    const ra = rankOf(a); const rb = rankOf(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] < rb[i]) return 1;
      if (ra[i] > rb[i]) return -1;
    }
    return 0;
  });

  return candidates.map((v) => {
    const c = classify(v);
    // Selo Dub/Leg é promessa PT-BR na UI: só com evidência de português.
    // Trailer em pt sem marcador explícito pode ser dublado: não rotula
    // legendado só pelo idioma.
    const isDubbed = c.langTier >= 3 && c.isDubName;
    const isSubtitled = c.langTier >= 3 && !isDubbed && c.isLegName;

    return {
      id: v.id,
      key: v.key.trim(),
      name: v.name || (v.type === 'Teaser' ? 'Teaser Oficial' : 'Trailer Oficial'),
      site: v.site,
      type: v.type || 'Trailer',
      isDubbed,
      isSubtitled,
      language: c.langTier >= 3 ? 'pt' : (typeof v.iso_639_1 === 'string' ? v.iso_639_1 : ''),
      locale: c.locale,
      official: Boolean(v.official)
    };
  });
}

function isRealTrailer(v: TrailerVideo): boolean {
  const name = (v?.name || '').toLowerCase();
  return (v?.type === 'Trailer' || v?.type === 'Teaser') &&
    !name.includes('#shorts') && !/\bshorts?\b/.test(name) &&
    !name.includes('behind the scenes') && !name.includes('bastidores') &&
    !name.includes('making of');
}

/** Há trailer/teaser em português (PT-BR, PT ou PT-PT) nesta lista? */
export function hasPortugueseTrailer(list: TrailerVideo[]): boolean {
  return Array.isArray(list) && list.some(v =>
    isRealTrailer(v) && (v.locale?.startsWith('pt') || v.language === 'pt' || v.isDubbed || v.isSubtitled));
}

/** Há trailer PT-BR de verdade (teaser/clip não encerra a busca)? */
export function hasBrazilianTrailer(list: TrailerVideo[]): boolean {
  return Array.isArray(list) && list.some(v =>
    isRealTrailer(v) && v.type === 'Trailer' && v.locale === 'pt-BR');
}

/**
 * Busca trailers do filme/série: TMDB primeiro (pt + en/null) e, se
 * não houver trailer PT-BR de verdade, a reserva oficial do YouTube
 * no servidor. O TMDB frequentemente só cadastra o trailer em inglês
 * mesmo com a versão PT-BR já publicada pelo canal oficial brasileiro
 * (ex.: Netflix Brasil) — sem a reserva, o inglês vencia por ausência
 * de cadastro, não por ausência de trailer em português.
 */
const trailerListCache = new Map<string, { list: TrailerVideo[]; expiresAt: number }>();
const trailerListInflight = new Map<string, Promise<TrailerVideo[]>>();

export const getTrailerList = async (
  id: number,
  type: 'movie' | 'tv',
  context: TrailerTitleContext & { appendedRawVideos?: any[] } = {}
): Promise<TrailerVideo[]> => {
  if (!id || isNaN(Number(id))) return [];

  const cacheKey = `${type}:${id}:${normalizeTrailerTitle(context.localizedTitle)}`;
  const cached = trailerListCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.list;
  if (cached) trailerListCache.delete(cacheKey);
  const inflight = trailerListInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async (): Promise<TrailerVideo[]> => {
    const ptUrl = `${BASE_URL}/${type}/${id}/videos?language=pt-BR&include_video_language=pt`;
    const allUrl = `${BASE_URL}/${type}/${id}/videos?language=en-US&include_video_language=en,null`;

    const [ptRes, allRes] = await Promise.all([
      fetch(ptUrl, options).catch(() => null),
      fetch(allUrl, options).catch(() => null)
    ]);

    const rawVideos: any[] = Array.isArray(context.appendedRawVideos)
      ? [...context.appendedRawVideos]
      : [];
    for (const response of [ptRes, allRes]) {
      if (!response?.ok) continue;
      try {
        const data = await response.json();
        if (Array.isArray(data?.results)) rawVideos.push(...data.results);
      } catch (e) { console.warn("Silenced error:", e); }
    }

    let ranked = rankAndFormatTrailerVideos(rawVideos, context);

    // Sem trailer PT-BR no TMDB (só inglês, só PT-PT ou só teaser),
    // procura no canal oficial do YouTube antes de aceitar o inglês.
    if (!hasBrazilianTrailer(ranked)) {
      try {
        const youtubeRes = await fetch(
          `${getApiBaseUrl()}/api/trailer-youtube-pt?id=${encodeURIComponent(id)}&type=${type}`,
          options
        ).catch(() => null);
        if (youtubeRes?.ok) {
          const data = await youtubeRes.json().catch(() => null);
          const results = Array.isArray(data?.results) ? data.results : [];
          const youtubeRaw = results
            .filter((v: any) => v && typeof v.key === 'string' && v.official === true)
            .map((v: any) => ({
              id: `youtube:${v.key}`,
              key: v.key,
              site: 'YouTube',
              type: v.type === 'Teaser' ? 'Teaser' : 'Trailer',
              name: v.name,
              iso_639_1: 'pt',
              iso_3166_1: v.locale === 'pt-BR' ? 'BR' : v.locale === 'pt-PT' ? 'PT' : '',
              locale: v.locale,
              isDubbed: v.isDubbed === true,
              isSubtitled: v.isSubtitled === true,
              official: true,
            }));
          if (youtubeRaw.length > 0) {
            ranked = rankAndFormatTrailerVideos([...rawVideos, ...youtubeRaw], context);
          }
        }
      } catch (e) { console.warn("Silenced error:", e); }
    }

    // Positivo PT dura 24h na sessão; sem PT, 30min (trailer PT pode
    // ser publicado/cadastrado depois; transitório não vira ausência).
    const ttl = hasPortugueseTrailer(ranked) ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000;
    if (trailerListCache.size >= 300 && !trailerListCache.has(cacheKey)) {
      trailerListCache.delete(trailerListCache.keys().next().value!);
    }
    trailerListCache.set(cacheKey, { list: ranked, expiresAt: Date.now() + ttl });
    return ranked;
  })();

  trailerListInflight.set(cacheKey, promise);
  try {
    return await promise;
  } catch (err) {
    console.warn(`[getTrailerList] Erro ao buscar trailers para ${type}/${id}:`, err);
    return rankAndFormatTrailerVideos(context.appendedRawVideos || [], context);
  } finally {
    if (trailerListInflight.get(cacheKey) === promise) trailerListInflight.delete(cacheKey);
  }
};

/**
 * Retorna o melhor trailer oficial único para um filme ou série no TMDB
 */
export const getTrailer = async (id: number, type: 'movie' | 'tv'): Promise<TrailerVideo | null> => {
  const list = await getTrailerList(id, type);
  return list.length > 0 ? list[0] : null;
};

/**
 * Miniaturas ILUSTRATIVAS para a barra de progresso (scrubber).
 *
 * Honestidade (reclamação do dono: "não é do episódio específico"):
 * - Série: SOMENTE stills do episódio específico (temporada resolvida
 *   fonte→TMDB + episódio). NUNCA completa com stills de outros episódios
 *   da temporada nem com backdrops da série — antes, com <8 stills, a
 *   lista misturava outros episódios/backdrops e a prévia mostrava cena
 *   de outro episódio como se fosse deste. Sem still do episódio (ou sem
 *   temporada/episódio), retorna [] e o card mostra só o tempo.
 * - Filme: backdrops são cenas do próprio título (sem risco de outro
 *   título/episódio), então são mantidos — mas também sem timestamp.
 * - Nenhuma imagem do TMDB tem timestamp: a ordem devolvida é a do TMDB
 *   (sem significado temporal) e o mapeamento proporcional na skin é
 *   apenas ilustrativo. Quem renderiza DEVE rotular (ScrubPreviewCard
 *   isIllustrative + badge "Deste episódio"/"Do filme"). Prévia real do
 *   segundo exige storyboard do arquivo (ver player/storyboard.ts).
 * - 1 still só: retorna esse still; a skin o mostra em toda a timeline
 *   rotulado como imagem ilustrativa deste episódio — não finge frames
 *   diferentes por posição.
 */
export const getTimelinePreviewImages = async (
  tmdbId: number,
  mediaType: 'movie' | 'tv' | 'series',
  season?: number,
  episode?: number
): Promise<string[]> => {
  try {
    if (!tmdbId || isNaN(Number(tmdbId))) return [];
    const isTv = mediaType === 'tv' || mediaType === 'series';
    const collected: string[] = [];
    const pushUnique = (filePath: unknown) => {
      if (typeof filePath !== 'string' || !filePath) return;
      const fullUrl = `https://image.tmdb.org/t/p/w300${filePath.startsWith('/') ? filePath : `/${filePath}`}`;
      if (!collected.includes(fullUrl)) collected.push(fullUrl);
    };

    if (isTv) {
      // Série sem temporada/episódio válidos: nenhuma prévia. (Antes caía
      // no ramo de filme e buscava /movie/{id}/images — outro título.)
      // Temporada/episódio 0 (especiais) são válidos no TMDB.
      if (!Number.isInteger(season) || !Number.isInteger(episode) || (season as number) < 0 || (episode as number) < 0) {
        return [];
      }
      // A numeração da fonte pode diferir do TMDB (ex.: Lupin fonte S4 = T3,
      // Black Clover fonte T4E1 = TMDB T1E155) — resolve temporada E
      // offset do episódio antes de montar a URL de stills.
      const sourceRange = mapSourceSeasonToTmdb(tmdbId, season as number);
      // Trecho certo quando a temporada da fonte atravessa o TMDB
      // (Steven/Naruto): episódio além do 1º trecho mora em outra T.
      const rangeSeg = sourceRange?.segments?.find((seg) =>
        (episode as number) >= seg.sourceEpisodeStart
        && (seg.episodeCount === undefined
          || (episode as number) < seg.sourceEpisodeStart + seg.episodeCount));
      const tmdbSeason = rangeSeg?.tmdbSeason ?? sourceRange?.tmdbSeason
        ?? await resolveTmdbSeasonNumber(tmdbId, season as number);
      const tmdbEpisode = (episode as number) + (rangeSeg?.episodeOffset ?? sourceRange?.episodeOffset ?? 0);
      const epUrl = `/api/tmdb/tv/${tmdbId}/season/${tmdbSeason}/episode/${tmdbEpisode}/images`;
      const epOutcome = await fetchTmdbRaw<any>(epUrl, { silent: true, timeoutMs: 4000 }); // prévia scrub é enfeite: sem warning nem espera de 9s
      if (epOutcome.ok && Array.isArray(epOutcome.data?.stills)) {
        epOutcome.data.stills.forEach((img: any) => pushUnique(img?.file_path));
      }
      return collected;
    }

    // Filme: backdrops do próprio filme (ilustrativos, sem timestamp).
    const movieUrl = `/api/tmdb/movie/${tmdbId}/images`;
    const movieOutcome = await fetchTmdbRaw<any>(movieUrl, { silent: true, timeoutMs: 4000 });
    if (movieOutcome.ok && Array.isArray(movieOutcome.data?.backdrops)) {
      movieOutcome.data.backdrops.slice(0, 30).forEach((img: any) => pushUnique(img?.file_path));
    }
    return collected;
  } catch (err) {
    console.warn(`[getTimelinePreviewImages] Erro ao carregar imagens de prévia:`, err);
  }
  return [];
};



