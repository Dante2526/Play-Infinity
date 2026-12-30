/**
 * ============================================================================
 * PLAY INFINITY — RESOLVER MEUSANIMES / MEUSDORAMAS (SQLite + Modo Live + Blogger MP4)
 * ============================================================================
 *
 * Arquitetura (espelho de anidigitalResolver.ts + mixdrop/streamtape MP4):
 *   1. SQLite-first: consulta `data/meusanimes-catalog.db` por (tmdb_id, s, e)
 *      ou movies(tmdb_id) — resposta instantânea sem rede.
 *   2. Modo Live: quando o .db está ausente ou o episódio/título ainda não foi
 *      indexado, consulta ao vivo `serv01.meusdoramas.club/search.php?term=...`
 *      + `posts/get-video.php?tmdb=...&season_number=...&episode_number=...`
 *      priorizando estritamente versões DUBLADO PT-BR antes de legendado.
 *   3. Extração Blogger → GoogleVideo MP4: abre `blogger.com/video.g?token=...`,
 *      captura o cookie `NID` e extrai o stream `video/mp4` em 720p (`itag=22`)
 *      com fallback para 360p (`itag=18`), renovando automaticamente em 403/410.
 *   4. Wrapper HTML same-origin com protocolo WATCHPLAY completo para a
 *      `NetflixPlayerSkin` (play/pause, seek, velocidade, volume, PiP, scrub).
 */

import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import {
  classifyHttpFailureStatus,
  negativeCacheTtlMs,
  readTextWithCap,
  type HttpFailureKind,
} from "../utils/httpSecurity";
import { buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { SCRUB_CAPTURE_SCRIPT } from "./scrubCaptureScript";
import { getMeusAnimesStore, isMeusAnimesCatalogReady } from "./meusanimesSqliteStore";
import {
  loadCatalogs,
  getEncontreiSeriesSeasonsIndex,
  getEncontreiSeasonEpisodes,
  getVizerSeriesSeasonsIndex,
  getVizerEpisodeIndex,
} from "./catalogueStore";
import { SqliteEpisodeIndex } from "./vizerSqliteStore";
import { createSharedFileCache } from "./sharedFileCache";
import { createProviderCircuitBreaker } from "./providerCircuitBreaker";

export const MEUSANIMES_SITE_BASE = "https://meusanimes.blog";
export const MEUSANIMES_API_BASE = "https://serv01.meusdoramas.club";
export const MEUSANIMES_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const DUB_RE = /\b(dublado|dub|pt-?br|portugu[eê]s|nacional)\b/i;
const LEG_RE = /\b(legendado|leg|sub)\b/i;
const PREFIX_ID_RE = /^\s*\d+\s*[-–:]\s*/;

const RESOLVE_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2h para hits positivos
const RESOLVE_NEGATIVE_TTL_MS = 10 * 60 * 1000; // 10min para ausência confirmada
const BLOGGER_EXTRACT_CACHE_MAX = 400;
const BLOGGER_EXTRACT_DEFAULT_TTL_MS = 45 * 60 * 1000; // 45min (margem antes do expire do Google)

export interface MeusAnimesResolveOptions {
  tmdbId?: number;
  name?: string;
  type: "tv" | "movie";
  season?: number;
  episode?: number;
  audio?: "dub" | "leg";
  force?: boolean;
  signal?: AbortSignal;
}

export interface MeusAnimesResolveResult {
  sourceUrl: string | null;
  dub: boolean;
  leg: boolean;
  audio: "dub" | "leg";
  source: "sqlite" | "live" | "cache" | "none";
  title?: string;
  reason?: "not_found" | "transient" | "invalid" | "catalog_missing";
  failureKind?: HttpFailureKind;
}

export interface BloggerMp4Extracted {
  mp4Url: string;
  cookie: string;
  referer: string;
  itag: string;
  duration: number;
  expiresAt: number;
}

interface CachedResolveEntry {
  sourceUrl: string | null;
  dub: boolean;
  leg: boolean;
  audio: "dub" | "leg";
  title?: string;
  reason?: "not_found" | "transient";
  failureKind?: HttpFailureKind;
}

const resolveCache = createSharedFileCache<CachedResolveEntry>({
  name: "meusanimes-resolve-cache.json",
  maxEntries: 1500,
});

const breaker = createProviderCircuitBreaker({
  failureThreshold: 5,
  cooldownMs: 30_000,
});
const BREAKER_KEY = "meusanimes";

const bloggerMp4Cache = new Map<string, BloggerMp4Extracted>();
const inFlightResolve = new Map<string, Promise<MeusAnimesResolveResult>>();
const inFlightBlogger = new Map<string, Promise<BloggerMp4Extracted | null>>();

function isObviousPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true;
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) return true;
  return false;
}

/** Valida URL de fonte (Blogger video.g ou MP4 HTTPS seguro, nunca privado/blacklist). */
export function isSafeMeusAnimesSourceUrl(raw: string): boolean {
  if (!raw || typeof raw !== "string") return false;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (isObviousPrivateHost(host)) return false;
  if (isServerBlacklisted(raw)) return false;
  if ((host === "www.blogger.com" || host === "blogger.com") && u.pathname === "/video.g") {
    const token = u.searchParams.get("token") || "";
    return /^[A-Za-z0-9_-]{16,}$/.test(token);
  }
  // Aceita também MP4 direto retornado em array pela API do servidor
  if (/\.mp4$/i.test(u.pathname)) return true;
  return false;
}

/** Valida URL final de mídia MP4 extraída (googlevideo.com ou MP4 HTTPS permitido). */
export function isSafeMeusAnimesMediaUrl(raw: string): boolean {
  if (!raw || typeof raw !== "string") return false;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  if (isObviousPrivateHost(host)) return false;
  if (isServerBlacklisted(raw)) return false;
  if (host === "googlevideo.com" || host.endsWith(".googlevideo.com")) {
    return u.pathname.startsWith("/videoplayback");
  }
  if (/\.mp4$/i.test(u.pathname)) return true;
  return false;
}

export function normalizeMeusAnimesTitle(raw: string): string {
  return String(raw || "")
    .replace(PREFIX_ID_RE, "")
    .replace(DUB_RE, "")
    .replace(LEG_RE, "")
    .replace(/\(\d{4}\)/g, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function isDubTitle(raw: string): boolean {
  return DUB_RE.test(String(raw || ""));
}

function makeCacheKey(opts: MeusAnimesResolveOptions): string {
  const tid = Number.isInteger(opts.tmdbId) && (opts.tmdbId || 0) > 0 ? String(opts.tmdbId) : "";
  const norm = normalizeMeusAnimesTitle(opts.name || "");
  const s = opts.type === "tv" ? Number(opts.season || 1) : 0;
  const e = opts.type === "tv" ? Number(opts.episode || 1) : 0;
  const aud = opts.audio === "leg" ? "leg" : "dub";
  return `${opts.type}:${tid || norm}:${s}:${e}:${aud}`;
}

function combineAbortSignals(external: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("timeout")), timeoutMs);
  const onExternalAbort = () => ac.abort(external?.reason || new Error("aborted"));
  if (external) {
    if (external.aborted) ac.abort(external.reason || new Error("aborted"));
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: ac.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (external) external.removeEventListener("abort", onExternalAbort);
    },
  };
}

/**
 * Mapeia (temporada, episódio) do catálogo da UI (Encontrei/Vizer) para o
 * esquema de temporadas do MeusAnimes (que segue o TMDB).
 *
 * Exemplo real — Black Clover (TMDB 73223):
 *   - UI (Encontrei/Vizer): T1=51, T2=51, T3=52, T4=16 (soma=170), T5=9+
 *   - MeusAnimes (TMDB):    M1=170, M2=13
 * Resultado automático:
 *   - UI T1..T4 → M1 com offsets 0, 51, 102, 154
 *   - UI T5     → M2 com offset 0 (T5E10 → M2E10 Dublado; T5E11..13 → M2E11..13)
 *
 * Séries com numeração alinhada (M1 <= S1 + 5 e mesma estrutura) passam
 * direto sem remapeamento. Função pura e testável.
 */
export function mapUiSeasonToMeusAnimes(
  uiSeasonCounts: Map<number, number>,
  maSeasonCounts: Map<number, number>,
  requestedSeason: number,
  requestedEpisode?: number
): { season: number; episode: number | undefined; episodeOffset: number; remapped: boolean; uiLimit?: number } {
  const maSeasons = [...maSeasonCounts.keys()].filter((n) => Number.isInteger(n) && n >= 1).sort((a, b) => a - b);
  const uiSeasons = [...uiSeasonCounts.keys()].filter((n) => Number.isInteger(n) && n >= 1).sort((a, b) => a - b);

  if (maSeasons.length === 0 || uiSeasons.length === 0) {
    return { season: requestedSeason, episode: requestedEpisode, episodeOffset: 0, remapped: false };
  }

  // Só ativa remapeamento quando há evidência clara de agrupamento diferente:
  // uma temporada do MeusAnimes engloba múltiplas temporadas da UI (ex.: M1=170 vs S1=51).
  const firstMa = maSeasons[0];
  const firstUi = uiSeasons[0];
  const firstMaCount = maSeasonCounts.get(firstMa) || 0;
  const firstUiCount = uiSeasonCounts.get(firstUi) || 0;
  const hasSplitSeason =
    (firstUi === 1 && firstMa === 1 && firstMaCount > firstUiCount + 10 && uiSeasons.length > maSeasons.length) ||
    maSeasons.some((ms) => {
      const mc = maSeasonCounts.get(ms) || 0;
      const uc = uiSeasonCounts.get(ms) || 0;
      return uc > 0 && mc >= uc * 2 && uiSeasons.length > maSeasons.length;
    });

  if (!hasSplitSeason) {
    return { season: requestedSeason, episode: requestedEpisode, episodeOffset: 0, remapped: false };
  }

  // Alinha gulosamente cada temporada do MeusAnimes com 1 ou mais temporadas consecutivas da UI
  const mapping = new Map<number, { maSeason: number; offset: number; uiLimit?: number }>();
  let uiIdx = 0;

  for (let mIdx = 0; mIdx < maSeasons.length; mIdx++) {
    const maSeason = maSeasons[mIdx];
    const maCount = maSeasonCounts.get(maSeason) || 0;

    if (uiIdx >= uiSeasons.length) {
      // UI ainda não listou esta temporada extra no índice local — projeta próxima temporada sequencial
      const lastUiSeason = uiSeasons[uiSeasons.length - 1];
      // Sequencial a partir do maior já mapeado: M2->T5, M3->T6
      // (a fórmula antiga pulava M2 com 2+ temporadas extras).
      const projectedUiSeason = Math.max(lastUiSeason, ...mapping.keys()) + 1;
      if (projectedUiSeason > lastUiSeason && !mapping.has(projectedUiSeason)) {
        mapping.set(projectedUiSeason, { maSeason, offset: 0 });
      }
      continue;
    }

    const curUiSeason = uiSeasons[uiIdx];
    const curUiCount = uiSeasonCounts.get(curUiSeason) || 0;

    // Se a temporada atual do MeusAnimes absorve várias temporadas consecutivas da UI
    // (exige haver pelo menos mais uma temporada na UI para evitar capar a última temporada em andamento)
    if (curUiCount > 0 && curUiCount < maCount - 5 && uiIdx + 1 < uiSeasons.length) {
      let acc = 0;
      while (uiIdx < uiSeasons.length) {
        const s = uiSeasons[uiIdx];
        const c = uiSeasonCounts.get(s) || 0;
        if (acc > 0 && acc + c > maCount + 5) break;
        mapping.set(s, { maSeason, offset: acc, uiLimit: c > 0 ? c : undefined });
        acc += c;
        uiIdx++;
        if (acc >= maCount - 2) break;
      }
    } else {
      // Temporada 1:1 (ex.: M2 de Black Clover com UI T5)
      mapping.set(curUiSeason, { maSeason, offset: 0 });
      uiIdx++;
    }
  }

  // Caso UI só tenha S1..S4 no índice (somando M1=170) e o usuário peça S5,
  // e M2 exista no MeusAnimes: já foi projetado acima ou projetamos aqui.
  const directMapped = mapping.get(requestedSeason);
  if (directMapped) {
    return {
      season: directMapped.maSeason,
      episode: requestedEpisode !== undefined ? requestedEpisode + directMapped.offset : undefined,
      episodeOffset: directMapped.offset,
      remapped: directMapped.maSeason !== requestedSeason || directMapped.offset !== 0,
      uiLimit: directMapped.uiLimit,
    };
  }

  // Se requestedSeason está logo após a última temporada mapeada para M_k e M_{k+1} existe
  const maxMappedUi = Math.max(0, ...mapping.keys());
  if (requestedSeason > maxMappedUi && maxMappedUi > 0) {
    const lastMapped = mapping.get(maxMappedUi)!;
    const nextMaIdx = maSeasons.indexOf(lastMapped.maSeason) + (requestedSeason - maxMappedUi);
    if (nextMaIdx >= 0 && nextMaIdx < maSeasons.length) {
      const targetMa = maSeasons[nextMaIdx];
      return {
        season: targetMa,
        episode: requestedEpisode,
        episodeOffset: 0,
        remapped: targetMa !== requestedSeason,
      };
    }
  }

  return { season: requestedSeason, episode: requestedEpisode, episodeOffset: 0, remapped: false };
}

function collectUiSeasonCounts(tmdbId: number): Map<number, number> {
  const counts = new Map<number, number>();
  try {
    loadCatalogs();
    const encSeasons = getEncontreiSeriesSeasonsIndex().get(tmdbId) || [];
    const vizSeasons = getVizerSeriesSeasonsIndex().get(tmdbId) || [];
    const allSeasons = new Set<number>([...encSeasons, ...vizSeasons]);
    const vizerIdx = getVizerEpisodeIndex();

    for (const s of allSeasons) {
      if (!Number.isInteger(s) || s < 1) continue;
      const encEps = getEncontreiSeasonEpisodes(tmdbId, s);
      let vizEps: number[] = [];
      if (vizerIdx instanceof SqliteEpisodeIndex) {
        vizEps = vizerIdx.seasonEpisodes(tmdbId, s);
      }
      const mergedCount = new Set([...encEps, ...vizEps]).size;
      if (mergedCount > 0) counts.set(s, mergedCount);
    }
  } catch {
    /* catálogo indisponível: segue sem remapeamento */
  }
  return counts;
}

function collectMeusAnimesSeasonCounts(tmdbId: number): Map<number, number> {
  const counts = new Map<number, number>();
  const store = getMeusAnimesStore();
  if (!store) return counts;
  const seasons = store.seriesSeasonsIndex.get(tmdbId) || [];
  for (const s of seasons) {
    if (!Number.isInteger(s) || s < 1) continue;
    const eps = store.episodeIndex.seasonEpisodes(tmdbId, s);
    if (eps.length > 0) counts.set(s, eps.length);
  }
  return counts;
}

/**
 * Retorna os números de episódio (1-based na temporada da UI) disponíveis no
 * `meusanimes-catalog.db` para `(tmdbId, requestedSeason)`, aplicando o
 * mapeamento automático de temporadas quando necessário.
 * Usado por `/api/catalog-season` para listar episódios novos (ex.: Black Clover T5E10–E13).
 */
export function getMeusAnimesSeasonEpisodesForUiSeason(tmdbId: number, requestedSeason: number): number[] {
  if (!Number.isInteger(tmdbId) || tmdbId < 1 || !Number.isInteger(requestedSeason) || requestedSeason < 1) {
    return [];
  }
  const store = getMeusAnimesStore();
  if (!store) return [];

  const maCounts = collectMeusAnimesSeasonCounts(tmdbId);
  if (maCounts.size === 0) return [];
  const uiCounts = collectUiSeasonCounts(tmdbId);
  const mapped = mapUiSeasonToMeusAnimes(uiCounts, maCounts, requestedSeason);

  const rawEps = store.episodeIndex.seasonEpisodes(tmdbId, mapped.season);
  if (!rawEps.length) return [];

  if (mapped.episodeOffset > 0) {
    const out: number[] = [];
    for (const epNum of rawEps) {
      const localEp = epNum - mapped.episodeOffset;
      if (localEp >= 1 && (!mapped.uiLimit || localEp <= mapped.uiLimit)) {
        out.push(localEp);
      }
    }
    return out;
  }

  if (mapped.uiLimit) {
    return rawEps.filter((n) => n >= 1 && n <= mapped.uiLimit!);
  }
  return rawEps;
}

/**
 * Consulta somente-leitura no SQLite local (sem rede).
 * Também usada para hints de presença em `catalogueSources.ts`.
 */
export function lookupMeusAnimesSqlite(opts: {
  tmdbId?: number;
  type: "tv" | "movie";
  season?: number;
  episode?: number;
  audio?: "dub" | "leg";
}): (MeusAnimesResolveResult & { mappedSeason?: number; mappedEpisode?: number }) | null {
  const tid = Number(opts.tmdbId);
  if (!Number.isInteger(tid) || tid <= 0) return null;
  const store = getMeusAnimesStore();
  if (!store) return null;

  let payload: any = null;
  let mappedSeason: number | undefined;
  let mappedEpisode: number | undefined;

  if (opts.type === "tv") {
    const s = Math.max(1, Number(opts.season || 1));
    const e = Math.max(1, Number(opts.episode || 1));
    const maCounts = collectMeusAnimesSeasonCounts(tid);
    const uiCounts = maCounts.size > 0 ? collectUiSeasonCounts(tid) : new Map<number, number>();
    const mapped = mapUiSeasonToMeusAnimes(uiCounts, maCounts, s, e);
    mappedSeason = mapped.season;
    mappedEpisode = mapped.episode ?? e;

    payload = store.episodeIndex.get(`${tid}:${mappedSeason}:${mappedEpisode}`);
    // Fallback para lookup direto se o mapeamento não achou
    if (!payload && mapped.remapped) {
      payload = store.episodeIndex.get(`${tid}:${s}:${e}`);
      if (payload) {
        mappedSeason = s;
        mappedEpisode = e;
      }
    }
    // Suporte a numeração contínua na temporada 1 (mesma regra do AniDigital)
    if (!payload && s === 1 && e > 1) {
      const seasons = [...(store.seriesSeasonsIndex.get(tid) || [])]
        .filter((n: number) => Number.isInteger(n) && n >= 1)
        .sort((a: number, b: number) => a - b);
      if (seasons.length > 1) {
        let offset = 0;
        for (const seasonNum of seasons) {
          const epsInSeason = store.episodeIndex.seasonEpisodes(tid, seasonNum);
          if (epsInSeason.length > 0 && e <= offset + epsInSeason.length) {
            const targetEp = epsInSeason[e - offset - 1] ?? (e - offset);
            payload = store.episodeIndex.get(`${tid}:${seasonNum}:${targetEp}`);
            if (payload) {
              mappedSeason = seasonNum;
              mappedEpisode = targetEp;
            }
            break;
          }
          offset += epsInSeason.length;
        }
      }
    }
  } else {
    payload = store.movieIndex.get(tid) || store.episodeIndex.get(`${tid}:1:1`);
  }

  if (!payload || typeof payload !== "object") return null;

  const dubUrl = typeof payload?.dub?.url === "string" && isSafeMeusAnimesSourceUrl(payload.dub.url)
    ? payload.dub.url
    : null;
  const legUrl = typeof payload?.leg?.url === "string" && isSafeMeusAnimesSourceUrl(payload.leg.url)
    ? payload.leg.url
    : null;

  if (!dubUrl && !legUrl) return null;

  const preferLeg = opts.audio === "leg";
  const chosenUrl = preferLeg ? (legUrl || dubUrl) : (dubUrl || legUrl);
  const chosenAudio: "dub" | "leg" = chosenUrl === dubUrl ? "dub" : "leg";

  return {
    sourceUrl: chosenUrl,
    dub: Boolean(dubUrl),
    leg: Boolean(legUrl),
    audio: chosenAudio,
    source: "sqlite",
    title: typeof payload.title === "string" ? payload.title : undefined,
    mappedSeason,
    mappedEpisode,
  };
}

/**
 * Peek somente-leitura no cache de resolução live (sem rede) para hints
 * de presença em `catalogueSources.ts`.
 */
export function peekMeusAnimesCache(opts: {
  tmdbId?: number;
  name?: string;
  type: "tv" | "movie";
  season?: number;
  episode?: number;
}): { audioPriority: number; warm: boolean } | null {
  // Trava da sonda: sem catálogo, nem hint de presença de cache antigo —
  // o servidor não entra no seletor/cascata até o .db existir.
  if (!isMeusAnimesCatalogReady()) return null;
  const key = makeCacheKey({ ...opts, audio: "dub" });
  const hit = resolveCache.get(key);
  if (!hit || !hit.sourceUrl) return null;
  const warm = bloggerMp4Cache.has(hit.sourceUrl);
  return {
    audioPriority: hit.dub ? 0 : 2,
    warm,
  };
}

interface SearchCandidate {
  post_id: number;
  tmdb: string;
  title: string;
  is_movie: number;
  isDub: boolean;
  score: number;
}

async function searchLivePosts(term: string, signal?: AbortSignal): Promise<any[]> {
  const { signal: s, cleanup } = combineAbortSignals(signal, 6000);
  try {
    const res = await fetch(`${MEUSANIMES_API_BASE}/search.php?term=${encodeURIComponent(term)}`, {
      signal: s,
      headers: {
        "User-Agent": MEUSANIMES_UA,
        Accept: "application/json, text/plain, */*",
        Referer: `${MEUSANIMES_API_BASE}/`,
      },
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      const kind = classifyHttpFailureStatus(res.status);
      const err: any = new Error(`meusanimes_search_http_${res.status}`);
      err.failureKind = kind;
      throw err;
    }
    const { text, exceeded } = await readTextWithCap(res, 1024 * 1024);
    if (exceeded) throw new Error("meusanimes_search_too_large");
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } finally {
    cleanup();
  }
}

async function fetchLiveVideoUrl(siteTmdb: string, season: number, episode: number, signal?: AbortSignal): Promise<string | null> {
  const { signal: s, cleanup } = combineAbortSignals(signal, 6500);
  try {
    const url =
      `${MEUSANIMES_API_BASE}/posts/get-video.php?tmdb=${encodeURIComponent(siteTmdb)}` +
      `&season_number=${encodeURIComponent(String(season))}` +
      `&episode_number=${encodeURIComponent(String(episode))}`;
    const res = await fetch(url, {
      signal: s,
      headers: {
        "User-Agent": MEUSANIMES_UA,
        Accept: "application/json, text/plain, */*",
        Referer: `${MEUSANIMES_API_BASE}/`,
        Origin: MEUSANIMES_API_BASE,
      },
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      const err: any = new Error(`meusanimes_video_http_${res.status}`);
      err.failureKind = classifyHttpFailureStatus(res.status);
      throw err;
    }
    const { text, exceeded } = await readTextWithCap(res, 512 * 1024);
    if (exceeded) throw new Error("meusanimes_video_too_large");
    const parsed = JSON.parse(text);
    if (!parsed?.success || !parsed?.videoUrl) return null;

    if (Array.isArray(parsed.videoUrl)) {
      for (const item of parsed.videoUrl) {
        const candidate = typeof item?.file === "string" ? item.file.trim() : "";
        if (isSafeMeusAnimesSourceUrl(candidate)) return candidate;
      }
      return null;
    }
    const candidate = String(parsed.videoUrl).trim();
    return isSafeMeusAnimesSourceUrl(candidate) ? candidate : null;
  } finally {
    cleanup();
  }
}

function rankSearchCandidates(rows: any[], tmdbId?: number, name?: string): SearchCandidate[] {
  const tidStr = Number.isInteger(tmdbId) && (tmdbId || 0) > 0 ? String(tmdbId) : "";
  const normQuery = normalizeMeusAnimesTitle(name || "");
  const out: SearchCandidate[] = [];
  const seenTmdb = new Set<string>();

  for (const row of rows) {
    const rawTmdb = String(row?.tmdb || "").replace(/\D+/g, "");
    if (!rawTmdb || seenTmdb.has(rawTmdb)) continue;
    const title = String(row?.title || "");
    const normTitle = normalizeMeusAnimesTitle(title);
    const dub = isDubTitle(title);
    let score = 0;

    if (tidStr) {
      if (rawTmdb === tidStr) {
        score += 100;
      } else if (rawTmdb === `${tidStr}1` || rawTmdb === `${tidStr}2`) {
        // Padrão do site: sufixo 1 ou 2 = versão dublada do mesmo TMDB
        score += dub ? 120 : 90;
      } else {
        // Search por TMDB fez LIKE %tid%: só aceita se o título também bater
        if (!normQuery || (normTitle !== normQuery && !normTitle.includes(normQuery))) continue;
        score += 40;
      }
    } else if (normQuery) {
      if (normTitle === normQuery) score += 100;
      else if (normTitle.startsWith(normQuery) || normQuery.startsWith(normTitle)) score += 70;
      else if (normTitle.includes(normQuery)) score += 45;
      else continue;
    } else {
      continue;
    }

    if (dub) score += 25; // Prioridade mandatória para Dublado PT-BR
    seenTmdb.add(rawTmdb);
    out.push({
      post_id: Number(row?.post_id || 0),
      tmdb: rawTmdb,
      title,
      is_movie: Number(row?.is_movie || 0),
      isDub: dub,
      score,
    });
  }

  return out.sort((a, b) => b.score - a.score);
}

/**
 * Modo Live: busca direto no `serv01.meusdoramas.club` quando o episódio
 * não está no SQLite (ou o .db ainda não foi gerado).
 */
async function resolveLive(opts: MeusAnimesResolveOptions): Promise<MeusAnimesResolveResult> {
  const preferAudio: "dub" | "leg" = opts.audio === "leg" ? "leg" : "dub";
  if (!breaker.allow(BREAKER_KEY, { force: opts.force })) {
    return { sourceUrl: null, dub: false, leg: false, audio: preferAudio, source: "none", reason: "transient" };
  }

  const season = opts.type === "tv" ? Math.max(1, Number(opts.season || 1)) : 1;
  const episode = opts.type === "tv" ? Math.max(1, Number(opts.episode || 1)) : 1;
  const tidStr = Number.isInteger(opts.tmdbId) && (opts.tmdbId || 0) > 0 ? String(opts.tmdbId) : "";
  const cleanName = String(opts.name || "")
    .split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0]
    .trim();

  try {
    let rawRows: any[] = [];
    if (tidStr) {
      rawRows = await searchLivePosts(tidStr, opts.signal);
    }
    let candidates = rankSearchCandidates(rawRows, opts.tmdbId, cleanName);

    // Fallback por nome quando busca por TMDB não retornar nada
    if (candidates.length === 0 && cleanName.length >= 2) {
      const nameRows = await searchLivePosts(cleanName, opts.signal);
      candidates = rankSearchCandidates(nameRows, undefined, cleanName);
    }

    // Fallback direto com tmdb+1 / tmdb+2 / tmdb se search.php vier vazio
    if (candidates.length === 0 && tidStr) {
      candidates = [
        { post_id: 0, tmdb: `${tidStr}2`, title: `${cleanName} Dublado`, is_movie: opts.type === "movie" ? 1 : 0, isDub: true, score: 80 },
        { post_id: 0, tmdb: `${tidStr}1`, title: `${cleanName} Dublado`, is_movie: opts.type === "movie" ? 1 : 0, isDub: true, score: 79 },
        { post_id: 0, tmdb: tidStr, title: cleanName, is_movie: opts.type === "movie" ? 1 : 0, isDub: false, score: 70 },
      ];
    }

    // Ordena priorizando o áudio pedido (padrão: dub primeiro)
    const ordered = [...candidates].sort((a, b) => {
      if (preferAudio === "leg") {
        if (a.isDub !== b.isDub) return a.isDub ? 1 : -1;
      } else {
        if (a.isDub !== b.isDub) return a.isDub ? -1 : 1;
      }
      return b.score - a.score;
    }).slice(0, 4);

    let dubUrl: string | null = null;
    let legUrl: string | null = null;
    let matchedTitle: string | undefined;

    for (const cand of ordered) {
      const foundUrl = await fetchLiveVideoUrl(cand.tmdb, season, episode, opts.signal);
      if (!foundUrl) continue;
      if (cand.isDub) {
        if (!dubUrl) {
          dubUrl = foundUrl;
          matchedTitle = cand.title;
        }
        // Já achou dublado quando dublado era o desejado -> retorna imediato!
        if (preferAudio === "dub") break;
      } else {
        if (!legUrl) {
          legUrl = foundUrl;
          if (!matchedTitle) matchedTitle = cand.title;
        }
        if (preferAudio === "leg") break;
      }
    }

    breaker.recordSuccess(BREAKER_KEY);

    const chosenUrl = preferAudio === "leg" ? (legUrl || dubUrl) : (dubUrl || legUrl);
    if (!chosenUrl) {
      return { sourceUrl: null, dub: false, leg: false, audio: preferAudio, source: "none", reason: "not_found" };
    }
    const chosenAudio: "dub" | "leg" = chosenUrl === dubUrl ? "dub" : "leg";
    return {
      sourceUrl: chosenUrl,
      dub: Boolean(dubUrl),
      leg: Boolean(legUrl),
      audio: chosenAudio,
      source: "live",
      title: matchedTitle,
    };
  } catch (err: any) {
    const kind: HttpFailureKind = err?.failureKind || "transient";
    // Abort do cliente não é falha do upstream nem ausência: sem
    // breaker (cache negativo é evitado por quem chama ao ver abort).
    if (!opts.signal?.aborted) {
      if (kind === "transient") breaker.recordTransientFailure(BREAKER_KEY);
      else breaker.recordDefinitive(BREAKER_KEY);
    }
    return {
      sourceUrl: null,
      dub: false,
      leg: false,
      audio: preferAudio,
      source: "none",
      reason: "transient",
      failureKind: kind,
    };
  }
}

const DUB_UPGRADE_NEGATIVE_TTL_MS = 30 * 60 * 1000; // 30 min sem re-consultar quando dub ainda não saiu
const dubUpgradeCache = new Map<string, { url: string | null; title?: string; expiresAt: number }>();

/**
 * Resolve o episódio/filme no MeusAnimes:
 *   1. SQLite local (`meusanimes-catalog.db`) — instantâneo (com mapeamento de temporadas)
 *      - Se o usuário pede dublado (`audio: "dub"`) mas o SQLite só tem legendado
 *        (ex.: Black Clover T5E11–E13), faz uma checagem live leve (cacheada 30min):
 *        se o dublado já saiu, ele toma conta automaticamente; senão toca o legendado!
 *   2. Cache compartilhado de resoluções live
 *   3. Modo live (`serv01.meusdoramas.club`) com dedupe em voo
 */
export async function resolveMeusAnimesStream(opts: MeusAnimesResolveOptions): Promise<MeusAnimesResolveResult> {
  const preferAudio: "dub" | "leg" = opts.audio === "leg" ? "leg" : "dub";
  const hasId = Number.isInteger(opts.tmdbId) && (opts.tmdbId || 0) > 0;
  const hasName = Boolean(opts.name && opts.name.trim().length >= 2);
  if (!hasId && !hasName) {
    return { sourceUrl: null, dub: false, leg: false, audio: preferAudio, source: "none", reason: "invalid" };
  }

  // Trava da sonda (Near, 2026-12-30): sem o catálogo SQLite, não sonda —
  // nada de modo live/cache gastando orçamento de abertura na VPS. Abre
  // sozinha quando o .db aparecer; ausência aqui não é cacheada.
  if (!isMeusAnimesCatalogReady()) {
    return { sourceUrl: null, dub: false, leg: false, audio: preferAudio, source: "none", reason: "catalog_missing" };
  }

  // 1. SQLite-first (exceto quando force=true pede refresh ao vivo)
  if (!opts.force && hasId) {
    const sqlHit = lookupMeusAnimesSqlite(opts);
    if (sqlHit && sqlHit.sourceUrl) {
      // Se já tem dublado (ou usuário pediu legendado): retorno instantâneo!
      if (preferAudio === "leg" || sqlHit.dub) {
        return sqlHit;
      }
      // SQLite só tem legendado, mas queremos dublado: checa no modo live se o
      // dublado já foi lançado (cacheado 30min se ainda não saiu, 2h se já saiu).
      const liveS = sqlHit.mappedSeason ?? opts.season ?? 1;
      const liveE = sqlHit.mappedEpisode ?? opts.episode ?? 1;
      const upKey = `${opts.type}:${opts.tmdbId}:${liveS}:${liveE}`;
      const upCached = dubUpgradeCache.get(upKey);
      if (upCached && upCached.expiresAt > Date.now()) {
        if (upCached.url) {
          return {
            sourceUrl: upCached.url,
            dub: true,
            leg: true,
            audio: "dub",
            source: "live",
            title: upCached.title || sqlHit.title,
          };
        }
        return sqlHit;
      }
      try {
        const liveCheck = await resolveLive({
          ...opts,
          season: opts.type === "tv" ? liveS : undefined,
          episode: opts.type === "tv" ? liveE : undefined,
          audio: "dub",
        });
        if (liveCheck.sourceUrl && liveCheck.dub) {
          if (dubUpgradeCache.size >= 500) {
            const oldest = dubUpgradeCache.keys().next().value;
            if (oldest) dubUpgradeCache.delete(oldest);
          }
          dubUpgradeCache.set(upKey, {
            url: liveCheck.sourceUrl,
            title: liveCheck.title,
            expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS,
          });
          return {
            sourceUrl: liveCheck.sourceUrl,
            dub: true,
            leg: true,
            audio: "dub",
            source: "live",
            title: liveCheck.title || sqlHit.title,
          };
        }
        if (!opts.signal?.aborted) dubUpgradeCache.set(upKey, {
          url: null,
          expiresAt: Date.now() + DUB_UPGRADE_NEGATIVE_TTL_MS,
        });
      } catch {
        /* falha transitória na checagem de dublado mantém o legendado funcionando */
      }
      return sqlHit;
    }
  }

  // Mapeia (season, episode) também para o caminho live quando o título tem
  // divisão de temporadas diferente entre Encontrei/Vizer e MeusAnimes.
  let effectiveOpts = opts;
  if (opts.type === "tv" && hasId && opts.season !== undefined) {
    const tid = Number(opts.tmdbId);
    const maCounts = collectMeusAnimesSeasonCounts(tid);
    if (maCounts.size > 0) {
      const uiCounts = collectUiSeasonCounts(tid);
      const mapped = mapUiSeasonToMeusAnimes(uiCounts, maCounts, Math.max(1, Number(opts.season)), opts.episode);
      if (mapped.remapped) {
        effectiveOpts = { ...opts, season: mapped.season, episode: mapped.episode };
      }
    }
  }

  // 2. Cache compartilhado
  const cacheKey = makeCacheKey(effectiveOpts);
  if (!opts.force) {
    const cached = resolveCache.get(cacheKey);
    if (cached) {
      if (cached.sourceUrl) {
        return {
          sourceUrl: cached.sourceUrl,
          dub: cached.dub,
          leg: cached.leg,
          audio: cached.audio,
          source: "cache",
          title: cached.title,
        };
      }
      return {
        sourceUrl: null,
        dub: false,
        leg: false,
        audio: preferAudio,
        source: "none",
        reason: cached.reason || "not_found",
        failureKind: cached.failureKind,
      };
    }
  }

  // 3. Deduplicação em voo + Modo Live
  const existing = inFlightResolve.get(cacheKey);
  if (existing && !opts.force) return waitMeusShared(existing, opts.signal, preferAudio);

  // Tarefa compartilhada sem o signal do primeiro cliente (timeout
  // interno das buscas continua): desconexão dele não derruba os
  // outros nem grava cache negativo/breaker.
  const task = resolveLive({ ...effectiveOpts, signal: undefined })
    .then((result) => {
      if (result.sourceUrl) {
        resolveCache.set(
          cacheKey,
          {
            sourceUrl: result.sourceUrl,
            dub: result.dub,
            leg: result.leg,
            audio: result.audio,
            title: result.title,
          },
          Date.now() + RESOLVE_CACHE_TTL_MS
        );
      } else {
        const ttl = result.reason === "transient"
          ? negativeCacheTtlMs(result.failureKind || "transient", RESOLVE_NEGATIVE_TTL_MS)
          : RESOLVE_NEGATIVE_TTL_MS;
        resolveCache.set(
          cacheKey,
          {
            sourceUrl: null,
            dub: false,
            leg: false,
            audio: preferAudio,
            reason: result.reason === "transient" ? "transient" : "not_found",
            failureKind: result.failureKind,
          },
          Date.now() + ttl
        );
      }
      return result;
    })
    .finally(() => {
      if (inFlightResolve.get(cacheKey) === task) inFlightResolve.delete(cacheKey);
    });

  inFlightResolve.set(cacheKey, task);
  return waitMeusShared(task, opts.signal, preferAudio);
}

/** Espera individual no dedupe: abort só encerra a espera deste cliente. */
function waitMeusShared(
  task: Promise<MeusAnimesResolveResult>,
  signal: AbortSignal | undefined,
  preferAudio: "dub" | "leg",
): Promise<MeusAnimesResolveResult> {
  const aborted: MeusAnimesResolveResult = {
    sourceUrl: null, dub: false, leg: false, audio: preferAudio,
    source: "none", reason: "transient", failureKind: "transient",
  };
  if (!signal) return task;
  if (signal.aborted) return Promise.resolve(aborted);
  return Promise.race([
    task,
    new Promise<MeusAnimesResolveResult>((resolve) =>
      signal.addEventListener("abort", () => resolve(aborted), { once: true })),
  ]);
}

/**
 * Extrai a URL MP4 real do GoogleVideo (`itag=22` 720p HD ou `itag=18` 360p)
 * e o cookie `NID` a partir de uma URL `https://www.blogger.com/video.g?token=...`.
 */
export function parseBloggerVideoHtml(html: string): { mp4Url: string; itag: string; duration: number; expireSec: number } | null {
  const matches = [...String(html || "").matchAll(/https:\/\/[^"&\s\\]*googlevideo\.com\/videoplayback[^"&]+/g)];
  const parsed: Array<{ url: string; itag: string; duration: number; expireSec: number }> = [];
  for (const m of matches) {
    const decoded = m[0]
      .replace(/\\u003d/g, "=")
      .replace(/\\u0026/g, "&")
      .replace(/&amp;/g, "&");
    if (!isSafeMeusAnimesMediaUrl(decoded)) continue;
    try {
      const u = new URL(decoded);
      const itag = u.searchParams.get("itag") || "";
      const mime = u.searchParams.get("mime") || "";
      const duration = Number(u.searchParams.get("dur") || 0);
      const expireSec = Number(u.searchParams.get("expire") || 0);
      if (mime.includes("video/mp4") && (itag === "22" || itag === "18")) {
        parsed.push({ url: decoded, itag, duration: Number.isFinite(duration) ? duration : 0, expireSec });
      }
    } catch {
      /* ignore */
    }
  }
  if (parsed.length === 0) return null;
  // Prioridade: 720p HD (itag=22), fallback 360p (itag=18)
  const chosen = parsed.find((p) => p.itag === "22") || parsed[0];
  return {
    mp4Url: chosen.url,
    itag: chosen.itag,
    duration: chosen.duration,
    expireSec: chosen.expireSec,
  };
}

export function invalidateBloggerMp4Cache(sourceUrl: string): void {
  bloggerMp4Cache.delete(sourceUrl);
}

export async function extractMeusAnimesMp4(
  sourceUrl: string,
  opts: { force?: boolean; signal?: AbortSignal } = {}
): Promise<BloggerMp4Extracted | null> {
  if (!isSafeMeusAnimesSourceUrl(sourceUrl)) return null;

  // MP4 direto (quando API retornar array de arquivos diretos)
  try {
    const parsedUrl = new URL(sourceUrl);
    if (/\.mp4$/i.test(parsedUrl.pathname)) {
      return {
        mp4Url: sourceUrl,
        cookie: "",
        referer: `${MEUSANIMES_API_BASE}/`,
        itag: "direct",
        duration: 0,
        expiresAt: Date.now() + BLOGGER_EXTRACT_DEFAULT_TTL_MS,
      };
    }
  } catch {
    return null;
  }

  if (!opts.force) {
    const cached = bloggerMp4Cache.get(sourceUrl);
    if (cached && cached.expiresAt > Date.now() + 60_000) {
      return cached;
    }
  }

  const inflight = inFlightBlogger.get(sourceUrl);
  if (inflight && !opts.force) return waitBloggerShared(inflight, opts.signal);

  const task = (async (): Promise<BloggerMp4Extracted | null> => {
    const { signal, cleanup } = combineAbortSignals(undefined, 9000); // compartilhada: sem signal do 1º cliente
    try {
      const res = await fetch(sourceUrl, {
        signal,
        headers: {
          "User-Agent": MEUSANIMES_UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7",
          Referer: `${MEUSANIMES_API_BASE}/`,
        },
      });
      if (!res.ok) { await res.body?.cancel?.().catch(() => {}); return null; }
      const setCookies = typeof (res.headers as any).getSetCookie === "function"
        ? (res.headers as any).getSetCookie()
        : [];
      const cookie = (Array.isArray(setCookies) ? setCookies : [])
        .map((c: string) => String(c).split(";")[0].trim())
        .filter(Boolean)
        .join("; ");
      const { text, exceeded } = await readTextWithCap(res, 2 * 1024 * 1024);
      if (exceeded) return null;

      const parsed = parseBloggerVideoHtml(text);
      if (!parsed) return null;

      const now = Date.now();
      const googleExpMs = parsed.expireSec > 0 ? parsed.expireSec * 1000 - 5 * 60 * 1000 : now + BLOGGER_EXTRACT_DEFAULT_TTL_MS;
      const expiresAt = Math.min(now + BLOGGER_EXTRACT_DEFAULT_TTL_MS, Math.max(now + 5 * 60 * 1000, googleExpMs));

      const entry: BloggerMp4Extracted = {
        mp4Url: parsed.mp4Url,
        cookie,
        referer: "https://www.blogger.com/",
        itag: parsed.itag,
        duration: parsed.duration,
        expiresAt,
      };
      if (bloggerMp4Cache.size >= BLOGGER_EXTRACT_CACHE_MAX) {
        const firstKey = bloggerMp4Cache.keys().next().value;
        if (firstKey) bloggerMp4Cache.delete(firstKey);
      }
      bloggerMp4Cache.set(sourceUrl, entry);
      return entry;
    } catch {
      return null;
    } finally {
      cleanup();
    }
  })().finally(() => {
    if (inFlightBlogger.get(sourceUrl) === task) inFlightBlogger.delete(sourceUrl);
  });

  inFlightBlogger.set(sourceUrl, task);
  return waitBloggerShared(task, opts.signal);
}

function waitBloggerShared(
  task: Promise<BloggerMp4Extracted | null>,
  signal?: AbortSignal,
): Promise<BloggerMp4Extracted | null> {
  if (!signal) return task;
  if (signal.aborted) return Promise.resolve(null);
  return Promise.race([
    task,
    new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true })),
  ]);
}

/**
 * HTML wrapper same-origin com <video> MP4 progressivo e protocolo completo
 * WATCHPLAY para a NetflixPlayerSkin (play/pause, seek, velocidade, volume,
 * PiP, pular abertura, scrub thumbnails e auto-renovação em pausa longa).
 */
export function buildMeusAnimesWrapperHtml(
  streamUrl: string,
  initialTime: number,
  audio: "dub" | "leg",
  identity = ""
): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<title>MeusAnimes Player</title>
<style>
  html, body { margin: 0; padding: 0; background: #000; overflow: hidden; width: 100%; height: 100%; }
  #container { width: 100%; height: 100%; position: relative; }
  video { width: 100%; height: 100%; object-fit: contain; background: #000; }
</style>
</head>
<body>
<div id="container">
  <video id="video" playsinline webkit-playsinline preload="auto"></video>
</div>
<script>
(function() {
  var v = document.getElementById("video");
  ${buildPlayerAudioNormalizerScript("v")}
  var streamUrl = ${JSON.stringify(streamUrl)};
  window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "mp4" };
  ${SCRUB_CAPTURE_SCRIPT}
  var initialSeek = ${Number(initialTime) || 0};
  var audioMode = ${JSON.stringify(audio)};
  var identity = ${JSON.stringify(identity)};
  var fatalReported = false;
  var appliedInitial = false;
  var autoPlayInFlight = false;
  var userPaused = false;
  var statusInterval = null;
  var pausedAtMs = null;
  var renewedOnce = false;
  var reloadPos = 0;
  var pendingRate = null, pendingVolume = null, pendingMuted = null;

  function isOffline() { return typeof navigator !== "undefined" && navigator.onLine === false; }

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
    } catch (e) {}
    pendingRate = null; pendingVolume = null; pendingMuted = null;
  }

  function clampSeekTarget(target) {
    var t = Number(target);
    if (!isFinite(t)) return 0;
    var d = Number(v.duration);
    var upper = isFinite(d) && d > 0 ? d : Infinity;
    return Math.max(0, Math.min(t, upper));
  }

  function reloadAtPosition(forceRefresh) {
    capturePlaybackPrefs();
    var pos = v.currentTime || (!appliedInitial ? initialSeek : 0) || 0;
    var dur = Number(v.duration) || 0;
    if (dur > 10 && pos >= dur - 5) pos = Math.min(pos, dur - 1);
    initialSeek = pos > 0 ? pos : 0;
    appliedInitial = false;
    reloadPos = initialSeek;
    var sep = streamUrl.indexOf("?") >= 0 ? "&" : "?";
    var nextSrc = forceRefresh ? (streamUrl + sep + "refresh=1&_r=" + Date.now()) : streamUrl;
    try { v.src = nextSrc; v.load(); } catch (e) {}
    autoPlay();
  }

  function resumeAfterLongPause() {
    var longPause = pausedAtMs && Date.now() - pausedAtMs > 180000;
    if (longPause && isOffline()) return false;
    pausedAtMs = null;
    if (longPause) {
      renewedOnce = false;
      reloadAtPosition(true);
      return true;
    }
    return false;
  }

  function reportFatal(reason) {
    if (fatalReported) return;
    fatalReported = true;
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
    try {
      window.parent.postMessage({
        type: "WATCHPLAY_ERROR",
        reason: reason || "MeusAnimes: erro fatal na reprodução",
        playerFrameUrl: (window.location && window.location.href) || ""
      }, "*");
    } catch (e) {}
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
        if (!err || err.name !== "NotAllowedError") return;
        v.muted = true;
        v.play().then(function() {
          try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {}
        }).catch(function() {});
      });
    } else {
      autoPlayInFlight = false;
    }
  }

  function applySeek() {
    if (v && v.readyState >= 1) restorePlaybackPrefs();
    if (!appliedInitial && v && v.readyState >= 1 && initialSeek > 0) {
      appliedInitial = true;
      var dur = Number(v.duration) || 0;
      var safeTarget = (dur > 10 && initialSeek >= dur - 5) ? Math.min(initialSeek, dur - 1) : initialSeek;
      try { v.currentTime = safeTarget; } catch (e) {}
    }
  }

  function sendStatus() {
    if (!v || fatalReported) return;
    var dur = isFinite(v.duration) ? v.duration : 0;
    var cur = isFinite(v.currentTime) ? v.currentTime : 0;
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
        buffering: (v.readyState < 2 && !(dur > 0) && !(cur > 0)) || (v.readyState < 3 && !v.paused),
        muted: !!v.muted,
        volume: typeof v.volume === "number" ? v.volume : 1,
        buffered: bufferedEnd,
        playbackRate: v.playbackRate || 1,
        readyState: v.readyState || 0,
        videoWidth: v.videoWidth || 0,
        videoHeight: v.videoHeight || 0,
        audio: audioMode,
        identity: identity
      }, "*");
    } catch (e) {}
  }

  window.addEventListener("pagehide", function() {
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; }
  });

  statusInterval = setInterval(function() {
    var _v = document.querySelector("video");
    var _slow = document.hidden || (_v && _v.paused && !_v.ended);
    window.__piStatusTick = (window.__piStatusTick || 0) + 1;
    if (_slow && window.__piStatusTick % 7 !== 0) return;
    sendStatus();
  }, 300);

  v.addEventListener("loadedmetadata", function() { applySeek(); sendStatus(); });
  v.addEventListener("canplay", function() {
    applySeek();
    if (!userPaused && v.paused) autoPlay();
  });
  v.addEventListener("play", function() {
    applySeek();
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PLAYING" }, "*"); } catch (e) {}
  });
  v.addEventListener("pause", function() {
    if (!pausedAtMs) pausedAtMs = Date.now();
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PAUSED" }, "*"); } catch (e) {}
  });
  v.addEventListener("ended", function() {
    userPaused = true;
    try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*"); } catch (e) {}
  });
  v.addEventListener("timeupdate", function() {
    if (renewedOnce && v.currentTime > reloadPos + 2) renewedOnce = false;
  });
  v.addEventListener("error", function() {
    if (isOffline()) { v._piErrorWhileOffline = true; return; }
    if (!renewedOnce) {
      renewedOnce = true;
      reloadAtPosition(true);
      return;
    }
    reportFatal("MeusAnimes: erro de mídia no elemento de vídeo");
  });
  window.addEventListener("online", function() {
    if (v._piErrorWhileOffline && v.error) {
      v._piErrorWhileOffline = false;
      if (!renewedOnce) {
        renewedOnce = true;
        reloadAtPosition(true);
        return;
      }
      reportFatal("MeusAnimes: falha após reconexão");
      return;
    }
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
            try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {}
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
              try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {}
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
      if (v.readyState >= 1) { v.currentTime = absTarget; if (d.resumePlay && v.paused) autoPlay(); sendStatus(); }
      else { initialSeek = absTarget; appliedInitial = false; }
    }
    if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number") {
      if (d.resumePlay) { userPaused = false; pausedAtMs = null; }
      var relBase = v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0);
      var relTarget = typeof d.time === "number" && isFinite(d.time)
        ? clampSeekTarget(d.time)
        : clampSeekTarget(relBase + d.seconds);
      if (v.readyState >= 1) { v.currentTime = relTarget; if (d.resumePlay && v.paused) autoPlay(); }
      else { initialSeek = relTarget; appliedInitial = false; }
      sendStatus();
    }
    if (d.type === "SKIP_INTRO" && v) {
      var secIntro = typeof d.seconds === "number" ? d.seconds : 85;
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
    if (d.type === "REQUEST_STATUS" || d.type === "REQUEST_PLAYER_STATS") { sendStatus(); }
  });

  v.src = streamUrl;
  autoPlay();
})();
<\/script>
</body>
</html>`;
}
