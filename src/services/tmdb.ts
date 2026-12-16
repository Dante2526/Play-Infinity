import { getApiBaseUrl } from '../utils/apiBaseUrl';
// A chave de API do TMDB foi movida para o servidor para segurança (evitar vazamento no DevTools).
// As requisições agora passam pelo proxy /api/tmdb definido em server.ts.

import { titleSimilarity } from "../utils/mediaUtils";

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
  media_type?: 'movie' | 'tv';
  genre_ids: number[];
  popularity?: number;
  adult?: boolean;
  original_language?: string;
  /** Selo confirmado pelo backend (batch/snapshot); ausente = desconhecido. */
  audioHint?: 'dub' | 'sub' | null;
  /** Temporada/episódio recente confirmado (lançamento de temporada nova). */
  releaseSeason?: number;
  releaseEpisode?: number;
}

export interface TMDBResponse {
  page: number;
  results: TMDBItem[];
  total_pages: number;
  total_results: number;
}

export interface Episode {
  id: number;
  name: string;
  overview: string;
  episode_number: number;
  season_number: number;
  still_path: string;
  air_date: string;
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
  origin_country?: string[];
  original_language?: string;
  videos?: { results?: any[] };
  recommendations?: TMDBResponse;
  adult?: boolean;
  /** Classificação indicativa (append release_dates/content_ratings). */
  release_dates?: { results?: Array<{ iso_3166_1: string; release_dates?: Array<{ certification?: string }> }> };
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
    for (const [id, entry] of Object.entries(parsed)) {
      if (entry && typeof entry === "object" && Array.isArray((entry as any).seasons) && typeof (entry as any).timestamp === "number") {
        if (now - (entry as any).timestamp < TV_SEASONS_CACHE_TTL) {
          clean[id] = entry as CachedSeasonEntry;
        }
      } else if (Array.isArray(entry)) {
        // Formato legado sem timestamp: aceita no primeiro load, mas
        // carimba agora — sem isso ele nunca expirava.
        clean[id] = { timestamp: now, seasons: entry };
      }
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

/**
 * Requisição bruta à rota interna /api/tmdb (Express proxy seguro).
 * Devolve o status HTTP real (distingue 404 de timeout/erro de rede) e registra
 * a URL em todo warning — sem isso não dá pra saber qual recurso falhou no DevTools.
 * Possui cache em memória (10 min) e deduplicação de chamadas concorrentes.
 */
const getTmdbApiBase = getApiBaseUrl;

async function fetchTmdbRaw<T>(url: string, opts?: { silent?: boolean; cache?: boolean }): Promise<TmdbFetchOutcome<T>> {
  const now = Date.now();
  const cached = opts?.cache === false ? undefined : _clientTmdbCache.get(url);
  if (cached && now < cached.expiresAt) {
    return cached.outcome as TmdbFetchOutcome<T>;
  }

  const existingInflight = _clientTmdbInflight.get(url);
  if (existingInflight) {
    return existingInflight as Promise<TmdbFetchOutcome<T>>;
  }

  const requestPromise = (async (): Promise<TmdbFetchOutcome<T>> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      let controller: AbortController | null = null;
      if (typeof AbortController !== 'undefined') {
        controller = new AbortController();
        timeoutId = setTimeout(() => {
          try { controller?.abort(); } catch(e){console.warn("Silenced error:", e);}
        }, 9000);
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
        // Stale-if-error: cache vencido ainda serve melhor que vazio.
        if (cached?.outcome.ok) return cached.outcome as TmdbFetchOutcome<T>;
        return { ok: false, status: res.status, data: null };
      }

      const data = await res.json();
      if (data && typeof data === "object") {
        if (!("status_code" in data) || (data as any).status_code === 1) {
          const outcome: TmdbFetchOutcome<T> = { ok: true, status: res.status, data: data as T };
          if (_clientTmdbCache.size > 300) {
            const firstKey = _clientTmdbCache.keys().next().value;
            if (firstKey) _clientTmdbCache.delete(firstKey);
          }
          if (opts?.cache !== false) _clientTmdbCache.set(url, { outcome, expiresAt: Date.now() + CLIENT_TMDB_CACHE_TTL });
          return outcome;
        }
      }
      return { ok: false, status: res.status, data: null };
    } catch (err: any) {
      // silent também vale aqui: catalog-season/season com fallback próprio
      // não deve poluir o console com warning amarelo a cada timeout.
      if (!opts?.silent) {
        if (err?.name === 'AbortError') {
          console.warn(`[TMDB Service] Requisição abortada por timeout de 9s (${url}). Ativando fallback instantâneo...`);
        } else {
          console.warn(`[TMDB Service] Proxy local inacessível (${err?.message || err}) em ${url}. Ativando fallback...`);
        }
      }
      if (cached?.outcome.ok) return cached.outcome as TmdbFetchOutcome<T>;
      return { ok: false, status: 0, data: null };
    } finally {
      clearTimeout(timeoutId);
      _clientTmdbInflight.delete(url);
    }
  })();

  _clientTmdbInflight.set(url, requestPromise);
  return requestPromise;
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

export const searchMulti = async (query: string): Promise<TMDBResponse> => {
  if (!query || !query.trim()) return DEFAULT_EMPTY_RESPONSE;
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/search/multi?query=${encodeURIComponent(query.trim())}&language=pt-BR&page=1`, DEFAULT_EMPTY_RESPONSE);
};

// ==== Auto-correção de identidade do card ====
// Cards podem chegar com id/tipo equivocados no catálogo (ex.: título de Harry
// Potter e a Câmara Secreta colado num id de filme 1101412 → marcado como série,
// sem nunca existir em /tv). Quando a consulta no tipo pedido responde 404 de
// forma DEFINITIVA (não é timeout), resolve o verdadeiro id/tipo buscando o
// título no TMDB e reusando a semântica de similaridade do repo (>= 0.5).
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
    if (titleSimilarity(opts.title, candidateTitle) >= 0.5) {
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
        return { r, media_type, s: titleSimilarity(opts.title, r.title || r.name || "") };
      })
      .filter((c: any) => c.media_type && c.s >= 0.5 && Number(c.r.id) !== opts.id)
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
};
const FAIL_MEMO_KEY = "play-infinity:tmdb-lookup-failures";
const _failMemo = new Map<string, LookupFailMemo>();
(function readFailMemo() {
  try {
    if (typeof sessionStorage !== "undefined") {
      const raw = sessionStorage.getItem(FAIL_MEMO_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          for (const k of Object.keys(parsed)) {
            _failMemo.set(k, parsed[k]);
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

export const lookupDetails = async (id: number, type: 'movie' | 'tv'): Promise<DetailsLookup> => {
  const memoKey = `${type}:${id}`;
  const memo = _failMemo.get(memoKey);

  if (memo) {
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
    `language=pt-BR&append_to_response=videos,recommendations,${t === 'movie' ? 'release_dates' : 'content_ratings'}&include_video_language=pt,pt-BR,en,null`;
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
      crossDetails = alt.data;
    }
  }

  if (!outcome.ok && outcome.status === 404) {
    // Só 404 é definitivo. Timeout/429/5xx memoizados prendiam o título
    // sem detalhes a sessão inteira por uma falha transitória.
    _failMemo.set(memoKey, {
      status: outcome.status,
      crossType,
      cross: crossDetails ? { id: crossDetails.id, title: crossDetails.title, name: crossDetails.name } : null,
    });
    persistFailMemo();
  }

  let result: TMDBDetails = outcome.ok && outcome.data ? outcome.data : DEFAULT_DETAILS;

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
  // Black Clover's catalogue splits the original run into parts. The last
  // TMDB season is a different run, not a substitute for missing source parts.
  if (seriesId === 73223) return seasonNumber;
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
  if (seriesId === 73223) {
    const listing = await fetchTmdbRaw<{ episodes: number[] }>(`${getApiBaseUrl()}/api/catalog-season?tmdb_id=${seriesId}&season=${seasonNumber}`, { silent: true, cache: false });
    const numbers = listing.ok && Array.isArray(listing.data?.episodes)
      ? [...new Set(listing.data.episodes.filter(n => Number.isInteger(n) && n > 0 && n <= 9999))].sort((a, b) => a - b)
      : [];
    // Do not replace an unavailable listing with the 170-episode TMDB grouping.
    return {
      ...DEFAULT_SEASON, season_number: seasonNumber, name: `Temporada ${seasonNumber}`,
      catalogEpisodes: true, episode_count: numbers.length,
      episodes: numbers.map(n => ({ id: 0, name: `Episódio ${n}`, episode_number: n,
        season_number: seasonNumber, overview: '', still_path: '', air_date: '' })),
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
        return catalogVerified.length > 0
          ? { ...remapped.data, catalogVerifiedEpisodes: catalogVerified }
          : remapped.data;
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

export const getSimilarRecommendations = async (id: number, type: 'movie' | 'tv'): Promise<TMDBResponse> => {
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/${type}/${id}/recommendations?language=pt-BR&page=1`, DEFAULT_EMPTY_RESPONSE);
};

/** TMDB /similar (gênero/keywords): complementa /recommendations, que
 *  às vezes vem vazio/curto para títulos de nicho. Mesmo proxy/cache. */
export const getSimilarTitles = async (id: number, type: 'movie' | 'tv'): Promise<TMDBResponse> => {
  return fetchTmdbSafe<TMDBResponse>(`${BASE_URL}/${type}/${id}/similar?language=pt-BR&page=1`, DEFAULT_EMPTY_RESPONSE);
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
export const getProviderSeries = async (provider: string, page: number = 1, sortBy: string = 'popularity.desc', releaseDateLte?: string, genreId?: number, releaseDateGte?: string): Promise<TMDBResponse> => {
  let networkId: number | string = 213; // default Netflix
  const p = provider.toLowerCase();

  if (p.includes('netflix')) {
    networkId = 213;
  } else if (p.includes('disney')) {
    networkId = 2739;
  } else if (p.includes('max') || p.includes('hbo')) {
    networkId = '49|3186'; // HBO + Max Originals (só 49 escondia os originais Max)
  } else if (p.includes('prime') || p.includes('amazon')) {
    networkId = 1024;
  } else if (p.includes('apple')) {
    networkId = 2552;
  } else if (p.includes('paramount')) {
    networkId = 4330;
  } else if (p.includes('globo')) {
    networkId = '60|3290'; // TV Globo (novelas) + Globoplay (originais)
  }

  let url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=${sortBy}&page=${page}&with_networks=${networkId}&watch_region=BR`;
  if (releaseDateLte) url += `&first_air_date.lte=${releaseDateLte}&vote_count.gte=0&include_adult=false`;
  if (releaseDateGte) url += `&first_air_date.gte=${releaseDateGte}`;
  // "Melhor avaliados" sem piso de votos: 10,0 com 1 voto lidera a grade.
  else if (sortBy === 'vote_average.desc') url += `&vote_count.gte=10&include_adult=false`;
  if (genreId) url += `&with_genres=${TV_GENRE_REMAP[genreId] || genreId}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getProviderMovies = async (provider: string, page: number = 1, sortBy: string = 'popularity.desc', releaseDateLte?: string, genreId?: number, releaseDateGte?: string): Promise<TMDBResponse> => {
  let providerId = 8;
  const p = provider.toLowerCase();

  if (p.includes('netflix')) providerId = 8;
  else if (p.includes('disney')) providerId = 337;
  else if (p.includes('max') || p.includes('hbo')) providerId = 1899;
  else if (p.includes('prime') || p.includes('amazon')) providerId = 119;
  else if (p.includes('apple')) providerId = 350;
  else if (p.includes('paramount')) providerId = 531;
  else if (p.includes('globo')) providerId = 307;

  let url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=${sortBy}&page=${page}&with_watch_providers=${providerId}&watch_region=BR`;
  if (releaseDateLte) url += `&primary_release_date.lte=${releaseDateLte}&vote_count.gte=0&include_adult=false`;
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

export const discoverMovies = async (page: number = 1, genreId?: number, sortBy: string = 'popularity.desc', year?: number, yearRange?: { from: number; to: number }): Promise<TMDBResponse> => {
  let url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=${sortBy}&page=${page}&include_adult=false&vote_count.gte=10`;
  if (sortBy === 'primary_release_date.desc') {
    const today = new Date().toISOString().split('T')[0];
    url += `&primary_release_date.lte=${today}`;
  }
  if (genreId) url += `&with_genres=${genreId}`;
  if (yearRange) url += `&primary_release_date.gte=${yearRange.from}-01-01&primary_release_date.lte=${yearRange.to}-12-31`;
  else if (year) url += `&primary_release_year=${year}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const discoverSeries = async (page: number = 1, genreId?: number, sortBy: string = 'popularity.desc', year?: number, yearRange?: { from: number; to: number }): Promise<TMDBResponse> => {
  const tvSortBy = sortBy === 'primary_release_date.desc' ? 'first_air_date.desc' : sortBy;
  let url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=${tvSortBy}&page=${page}&include_adult=false&vote_count.gte=10`;
  if (tvSortBy === 'first_air_date.desc') {
    const today = new Date().toISOString().split('T')[0];
    url += `&first_air_date.lte=${today}`;
  }
  if (genreId) {
    const tvGenre = TV_GENRE_REMAP[genreId] || String(genreId);
    url += `&with_genres=${tvGenre}`;
  }
  if (yearRange) url += `&first_air_date.gte=${yearRange.from}-01-01&first_air_date.lte=${yearRange.to}-12-31`;
  else if (year) url += `&first_air_date_year=${year}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getGenreIdByName = (name: string): number | undefined => {
  const entry = Object.entries(genreMap).find(([_, val]) => val.toLowerCase() === name.toLowerCase());
  return entry ? parseInt(entry[0]) : undefined;
};

export const getMovieReleases = async (page: number = 1): Promise<TMDBResponse> => {
  const today = new Date().toISOString().split('T')[0];
  const providers = "8|119|337|1899|350|531|307";
  const oneYearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&primary_release_date.gte=${oneYearAgo}&primary_release_date.lte=${today}&vote_count.gte=5&include_adult=false&with_watch_providers=${providers}&watch_region=BR&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getSeriesReleases = async (page: number = 1): Promise<TMDBResponse> => {
  const today = new Date().toISOString().split('T')[0];
  const providers = "8|119|337|1899|350|531|307";
  const oneYearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&first_air_date.gte=${oneYearAgo}&first_air_date.lte=${today}&vote_count.gte=3&include_adult=false&with_watch_providers=${providers}&watch_region=BR&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

// Fonte extra de lançamentos por data de estreia (sem filtro de provider BR):
// título recém-lançado ainda sem popularidade/provider não fica invisível —
// quem decide se entra na fileira é a confirmação de fonte no backend.
export const getMovieReleasesByDate = async (page: number = 1): Promise<TMDBResponse> => {
  const today = new Date().toISOString().split('T')[0];
  const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=primary_release_date.desc&primary_release_date.gte=${sixMonthsAgo}&primary_release_date.lte=${today}&vote_count.gte=5&include_adult=false&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getSeriesReleasesByDate = async (page: number = 1): Promise<TMDBResponse> => {
  const today = new Date().toISOString().split('T')[0];
  const sixMonthsAgo = new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=first_air_date.desc&first_air_date.gte=${sixMonthsAgo}&first_air_date.lte=${today}&vote_count.gte=3&include_adult=false&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

// Séries com episódio no ar nos últimos 90 dias (air_date do episódio, não a
// estreia da série): temporada nova de série antiga vira candidata a
// lançamento. A confirmação usa a temporada/episódio recente, não só S1E1.
export const getSeriesRecentEpisodes = async (page: number = 1): Promise<TMDBResponse> => {
  const today = new Date().toISOString().split('T')[0];
  const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&air_date.gte=${ninetyDaysAgo}&air_date.lte=${today}&vote_count.gte=10&include_adult=false&page=${page}`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getAnimes = async (page: number = 1): Promise<TMDBResponse> => {
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_genres=16&with_original_language=ja&vote_count.gte=20&include_adult=false`;
  return fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
};

export const getDoramas = async (page: number = 1): Promise<TMDBResponse> => {
  // Streaming providers no Brasil: Netflix (8), Prime Video (119), Disney+ (337), Max (1899), Rakuten Viki (344), Apple TV+ (350), Globoplay (307), Paramount+ (531)
  const streamingProvidersBR = '8|119|337|1899|344|350|307|531|619';
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_origin_country=KR&with_watch_providers=${streamingProvidersBR}&watch_region=BR&with_watch_monetization_types=flatrate|free|ads&vote_count.gte=5&include_adult=false`;
  const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  
  // Fallback se a consulta com watch_providers retornar poucos itens
  if (!res.results || res.results.length === 0) {
    const fallbackUrl = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_origin_country=KR&with_genres=18&vote_count.gte=20&include_adult=false`;
    return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
  }
  return res;
};

/**
 * Busca conteúdos familiares e infantis (Animação + Família) para a Área Kids
 */
export const getKidsContent = async (page: number = 1): Promise<TMDBResponse> => {
  const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${page}&with_genres=16,10751&without_genres=27,80,53,10752,99&without_original_language=ja,ko,zh&include_adult=false&vote_count.gte=10`;
  const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  if (!res.results || res.results.length === 0) {
    const fallbackUrl = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${page}&with_genres=16,10751&without_genres=27,80,53,10752,99&without_original_language=ja,ko,zh&include_adult=false&vote_count.gte=5`;
    return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
  }
  return res;
};

/**
 * Busca séries e desenhos animados infantis para a Área Kids
 */
export const getKidsSeries = async (page: number = 1): Promise<TMDBResponse> => {
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_genres=10762&without_genres=18,80,27,10768,99,10759&without_original_language=ja,ko,zh&include_adult=false&vote_count.gte=2`;
  const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  if (!res.results || res.results.length === 0) {
    const fallbackUrl = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_genres=10762&without_genres=18,80,27,10768,99,10759&without_original_language=ja,ko,zh&include_adult=false&vote_count.gte=1`;
    return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
  }
  return res;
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
  const url = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false&vote_count.gte=5`;
  const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  if (!res.results || res.results.length === 0) {
    const fallbackUrl = `${BASE_URL}/discover/movie?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false&vote_count.gte=1`;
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
  const url = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false&vote_count.gte=5`;
  const res = await fetchTmdbSafe<TMDBResponse>(url, DEFAULT_EMPTY_RESPONSE);
  if (!res.results || res.results.length === 0) {
    const fallbackUrl = `${BASE_URL}/discover/tv?language=pt-BR&sort_by=popularity.desc&page=${page}&with_keywords=${withKeywords}&include_adult=false&vote_count.gte=1`;
    return fetchTmdbSafe<TMDBResponse>(fallbackUrl, DEFAULT_EMPTY_RESPONSE);
  }
  return res;
};


export interface TrailerVideo {
  id: string;
  key: string; // ID do YouTube
  name: string;
  site: string;
  type: string;
  isDubbed: boolean;
  isSubtitled: boolean;
  language: string;
  official?: boolean;
}

export function rankAndFormatTrailerVideos(rawVideos: any[]): TrailerVideo[] {
  if (!Array.isArray(rawVideos) || rawVideos.length === 0) return [];

  // Filtra estritamente vídeos do YouTube com chave válida
  const youtubeVideos = rawVideos.filter(
    v => v && v.site === 'YouTube' && typeof v.key === 'string' && v.key.trim().length >= 5
  );

  if (youtubeVideos.length === 0) return [];

  // Deduplica por chave do YouTube (key), priorizando entradas PT-BR
  const uniqueMap = new Map<string, any>();
  for (const v of youtubeVideos) {
    const existing = uniqueMap.get(v.key);
    if (!existing) {
      uniqueMap.set(v.key, v);
    } else if (v.iso_639_1 === 'pt' || v.iso_3166_1 === 'BR') {
      uniqueMap.set(v.key, v);
    }
  }

  const candidates = Array.from(uniqueMap.values());

  const scoreVideo = (v: any) => {
    let score = 0;
    const lowerName = (v.name || '').toLowerCase();
    // Fronteira de palavra: 'dub' casava "Dublin", 'leg' casava "Legend".
    const isDub = /\b(dublado|dublada|dub)\b/.test(lowerName) || lowerName.includes('áudio br') || lowerName.includes('audio br');
    const isLeg = /\b(legendado|legendada|leg|sub)\b/.test(lowerName);
    const isShort = lowerName.includes('#shorts') || lowerName.includes('shorts') || lowerName.includes('short');
    const isBts = lowerName.includes('behind the scenes') || lowerName.includes('bastidores') || lowerName.includes('making of');

    if (isDub) score += 3000;
    if (isLeg) score += 2000;
    if (v.iso_639_1 === 'pt' || v.iso_3166_1 === 'BR') score += 1200;

    if (v.type === 'Trailer') score += 800;
    else if (v.type === 'Teaser') score += 400;
    else if (v.type === 'Clip') score += 100;
    else score += 50;

    if (v.official) score += 300;

    if (isShort) score -= 1500;
    if (isBts) score -= 1000;

    return score;
  };

  candidates.sort((a, b) => scoreVideo(b) - scoreVideo(a));

  return candidates.map((v) => {
    const lowerName = (v.name || '').toLowerCase();
    const isDubbed = /\b(dublado|dublada|dub)\b/.test(lowerName) || lowerName.includes('áudio br') || lowerName.includes('audio br');
    // Trailer em pt sem marcador explícito pode ser dublado: não rotula
    // legendado só pelo idioma.
    const isSubtitled = !isDubbed && /\b(legendado|legendada|leg|sub)\b/.test(lowerName);

    return {
      id: v.id,
      key: v.key.trim(),
      name: v.name || (v.type === 'Teaser' ? 'Teaser Oficial' : 'Trailer Oficial'),
      site: v.site,
      type: v.type || 'Trailer',
      isDubbed,
      isSubtitled,
      language: v.iso_639_1 || 'pt',
      official: Boolean(v.official)
    };
  });
}

/**
 * Busca todos os trailers e teasers oficiais disponíveis para um filme ou série no TMDB,
 * consultando simultaneamente as trilhas em Português (PT-BR) e Global,
 * priorizando versões dubladas em português (PT-BR) e legendadas.
 */
export const getTrailerList = async (id: number, type: 'movie' | 'tv'): Promise<TrailerVideo[]> => {
  if (!id || isNaN(Number(id))) return [];

  try {
    // 1. Busca em paralelo vídeos em Português do Brasil (pt-BR) e no catálogo global (en-US / all)
    const ptUrl = `${BASE_URL}/${type}/${id}/videos?language=pt-BR`;
    const allUrl = `${BASE_URL}/${type}/${id}/videos`;

    const [ptRes, allRes] = await Promise.all([
      fetch(ptUrl, options).catch(() => null),
      fetch(allUrl, options).catch(() => null)
    ]);

    let rawVideos: any[] = [];

    if (ptRes && ptRes.ok) {
      try {
        const ptData = await ptRes.json();
        if (Array.isArray(ptData?.results)) {
          rawVideos.push(...ptData.results);
        }
      } catch(e){console.warn("Silenced error:", e);}
    }

    if (allRes && allRes.ok) {
      try {
        const allData = await allRes.json();
        if (Array.isArray(allData?.results)) {
          rawVideos.push(...allData.results);
        }
      } catch(e){console.warn("Silenced error:", e);}
    }

    return rankAndFormatTrailerVideos(rawVideos);
  } catch (err) {
    console.warn(`[getTrailerList] Erro ao buscar trailers para ${type}/${id}:`, err);
    return [];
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
      // A numeração da fonte pode diferir do TMDB (ex.: Lupin fonte S4 = T3) —
      // resolve a temporada real antes de montar a URL de stills. O número
      // do episódio vai como está: não há mapeamento de episódio fonte→TMDB
      // disponível aqui (limitação conhecida quando a fonte funde partes).
      const tmdbSeason = await resolveTmdbSeasonNumber(tmdbId, season as number);
      const epUrl = `/api/tmdb/tv/${tmdbId}/season/${tmdbSeason}/episode/${episode}/images`;
      const epOutcome = await fetchTmdbRaw<any>(epUrl);
      if (epOutcome.ok && Array.isArray(epOutcome.data?.stills)) {
        epOutcome.data.stills.forEach((img: any) => pushUnique(img?.file_path));
      }
      return collected;
    }

    // Filme: backdrops do próprio filme (ilustrativos, sem timestamp).
    const movieUrl = `/api/tmdb/movie/${tmdbId}/images`;
    const movieOutcome = await fetchTmdbRaw<any>(movieUrl);
    if (movieOutcome.ok && Array.isArray(movieOutcome.data?.backdrops)) {
      movieOutcome.data.backdrops.slice(0, 30).forEach((img: any) => pushUnique(img?.file_path));
    }
    return collected;
  } catch (err) {
    console.warn(`[getTimelinePreviewImages] Erro ao carregar imagens de prévia:`, err);
  }
  return [];
};



