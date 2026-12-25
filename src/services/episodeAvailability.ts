import { getApiBaseUrl } from '../utils/apiBaseUrl';
// Serviço de verificação de disponibilidade real de episódios nos servidores homologados (WatchPlayer e VIP Player)

const getApiBase = getApiBaseUrl;

interface AvailableEpisodesResponse {
  success: boolean;
  id: string;
  season: number;
  availableEpisodes: number[];
  /** Sondagem inconclusiva (transitório/429/timeout): NÃO é ausência. */
  inconclusiveEpisodes?: number[];
  totalAvailable: number;
  cached?: boolean;
  // true => resposta definitiva derivada do catálogo local (confiável p/ ocultar eps fantasmas)
  // false => resposta baseada em sondagem de rede (não ocultar eps declarados pelo TMDB)
  verifiedFromCatalog?: boolean;
}

export interface EpisodeAvailabilityInfo {
  episodes: number[];
  /** Episódios não confirmados na sondagem — manter visíveis/clicáveis. */
  inconclusiveEpisodes?: number[];
  verifiedFromCatalog: boolean;
  requested: number;
  /** Temporada a que esta disponibilidade pertence (anti-vazamento
   * da temporada anterior ao trocar). */
  season?: number;
  /** Título a que esta disponibilidade pertence: season sozinha não
   * amarra — a T1 da série anterior vazava p/ a T1 da nova. */
  tmdbId?: number;
}

function fullRange(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i + 1);
}

// Cache em memória no cliente para transições ultra-rápidas
// TTL curto pra evitar problema de cache stale quando catálogo server-side ganha
// temporadas novas (ex: T5 do Ghosts adicionado depois do cache populado)
const clientAvailabilityCache = new Map<string, { timestamp: number; episodes: number[]; inconclusiveEpisodes?: number[]; verifiedFromCatalog: boolean }>();
const clientSeasonsCache = new Map<string, { timestamp: number; seasons: number[] }>();
const clientPlayableCache = new Map<string, { playable: boolean; expires: number }>();
// Tetos FIFO: TTL só invalidava a leitura, nunca removia — sessão
// longa (home + maratona) acumulava entrada por título/temporada.
const AVAILABILITY_CACHE_MAX = 200;
const SEASONS_CACHE_MAX = 200;
const PLAYABLE_CACHE_MAX = 2000;
function setCapped<K, V>(cache: Map<K, V>, key: K, value: V, max: number): void {
  if (cache.has(key)) cache.delete(key);
  while (cache.size >= max) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}
function getClientPlayableCacheKey(id: number, type?: string): string {
  if (type === 'movie') return `movie:${id}`;
  if (type === 'tv' || type === 'series') return `tv:${id}`;
  return `any:${id}`;
}
const CLIENT_CACHE_TTL = 3 * 60 * 1000; // 3 minutos (reduzido de 15min)

export type PlayableCheckItem = number | { id: number; type?: 'movie' | 'tv' | 'series' };

/**
 * Consulta em lote quais IDs possuem reprodução disponível no catálogo oficial
 */
export async function checkPlayableBatch(items: PlayableCheckItem[]): Promise<Set<number>> {
  const result = new Set<number>();
  const toFetchItems: { id: number; type?: 'movie' | 'tv' | 'series' }[] = [];

  for (const item of items) {
    const id = typeof item === "number" ? item : item.id;
    const type = typeof item === "object" ? item.type : undefined;
    if (!id) continue;

    const cacheKey = getClientPlayableCacheKey(id, type);
    const cachedPlayable = clientPlayableCache.get(cacheKey);
    if (cachedPlayable && cachedPlayable.expires > Date.now()) {
      if (cachedPlayable.playable) {
        result.add(id);
      }
    } else {
      toFetchItems.push({ id, type });
    }
  }

  if (toFetchItems.length === 0) {
    return result;
  }

  try {
    const res = await fetch(`${getApiBase()}/api/check-playable-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: toFetchItems,
        ids: toFetchItems.map(i => i.id)
      })
    });
    if (res.ok) {
      const data = await res.json();
      const movieSet = new Set<number>(data.playableMovieIds || []);
      const seriesSet = new Set<number>(data.playableSeriesIds || []);
      const allSet = new Set<number>(data.playableIds || []);

      for (const item of toFetchItems) {
        const isMovie = item.type === 'movie';
        const isTv = item.type === 'tv' || item.type === 'series';

        let isPlayable = false;
        if (isMovie) {
          isPlayable = movieSet.has(item.id);
        } else if (isTv) {
          isPlayable = seriesSet.has(item.id);
        } else {
          isPlayable = allSet.has(item.id);
        }

        const cacheKey = getClientPlayableCacheKey(item.id, item.type);
        // Negativo só 60s: título de estreia entra a qualquer minuto e o
        // cache eterno da sessão escondia ele da home até recarregar.
        setCapped(clientPlayableCache, cacheKey, { playable: isPlayable, expires: Date.now() + (isPlayable ? CLIENT_CACHE_TTL : 60000) }, PLAYABLE_CACHE_MAX);
        if (isPlayable) {
          result.add(item.id);
        }
      }
    }
  } catch (err) {
    console.warn("[episodeAvailability] Falha ao verificar batch de reprodução:", err);
  }

  return result;
}

/**
 * Consulta a API do backend para saber quais temporadas de uma série
 * realmente possuem episódios ativos e verificados nos servidores homologados.
 */
export interface AvailableSeasonsState {
  seasons: number[];
  /**
   * true = temporadas provadas por catálogo/sonda do servidor;
   * false = inconclusivo (rede fora ou nenhuma fonte confirmada) —
   * seasons é só fallback e NÃO pode ser exibido como verdade.
   */
  verified: boolean;
}

export async function getAvailableSeasonsState(
  tmdbId: number | string,
  candidateSeasons?: number[],
  forceRefresh?: boolean
): Promise<AvailableSeasonsState> {
  const fallbackSeasons = candidateSeasons && candidateSeasons.length > 0 ? candidateSeasons : [1];
  const idStr = String(tmdbId).trim();
  if (!idStr || isNaN(Number(idStr))) {
    return { seasons: fallbackSeasons, verified: false };
  }

  const cacheKey = `${idStr}:${(candidateSeasons || []).slice().sort((a, b) => a - b).join(",")}`;
  const cached = !forceRefresh ? clientSeasonsCache.get(cacheKey) : null;
  if (cached && Date.now() - cached.timestamp < CLIENT_CACHE_TTL) {
    // Se temos candidateSeasons e cached.seasons não contém todas as temporadas candidatas,
    // não use o cache para permitir que novas temporadas (ex: T2) sejam descobertas na VPS!
    const hasAllCandidates = !candidateSeasons || candidateSeasons.every(c => cached.seasons.includes(c));
    if (cached.seasons && cached.seasons.length > 0 && hasAllCandidates) {
      return { seasons: cached.seasons, verified: true };
    }
  }

  try {
    const candidatesParam = candidateSeasons && candidateSeasons.length > 0
      ? `&candidate_seasons=${encodeURIComponent(candidateSeasons.join(","))}`
      : "";
    const refreshParam = forceRefresh ? "&force_refresh=true" : "";
    const res = await fetch(`${getApiBase()}/api/series-seasons-available?tmdb_id=${encodeURIComponent(idStr)}${candidatesParam}${refreshParam}&_cb=${Date.now()}`, {
      cache: "no-store",
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.success && Array.isArray(data.seasons) && data.seasons.length > 0) {
        // hasCatalog=false é o fallback [1] do servidor sem nenhuma
        // fonte confirmada: inconclusivo, não temporada provada.
        const verified = data.hasCatalog !== false;
        if (verified) {
          setCapped(clientSeasonsCache, cacheKey, {
            timestamp: Date.now(),
            seasons: data.seasons,
          }, SEASONS_CACHE_MAX);
        }
        return { seasons: data.seasons, verified };
      }
    }
  } catch (err) {
    console.warn("[episodeAvailability] Falha ao consultar temporadas disponíveis:", err);
  }

  return { seasons: fallbackSeasons, verified: false };
}

export async function getAvailableSeasonsForSeries(
  tmdbId: number | string,
  candidateSeasons?: number[],
  forceRefresh?: boolean
): Promise<number[]> {
  const state = await getAvailableSeasonsState(tmdbId, candidateSeasons, forceRefresh);
  return state.seasons;
}

/**
 * Consulta a API do backend para saber quais episódios da temporada
 * realmente possuem streaming ativo nos servidores (eliminando episódios fantasmas).
 *
 * Retorna também se a resposta veio de um catálogo local definitivo
 * (verifiedFromCatalog === true) ou de sondagens de rede não-conclusivas.
 * Quando não-conclusiva, o front deve manter todos os episódios declarados
 * pelo TMDB — uma falha de probe não significa que um episódio não existe
 * (ex: HxH 2011, onde IDs de fonte podem não seguir a numeração do TMDB).
 */
export async function getAvailableEpisodes(
  tmdbId: number | string,
  season: number,
  totalSeasonEpisodes: number = 24
): Promise<EpisodeAvailabilityInfo> {
  const idStr = String(tmdbId).trim();
  if (!idStr) {
    return { episodes: fullRange(totalSeasonEpisodes), verifiedFromCatalog: false, requested: totalSeasonEpisodes, season, tmdbId: Number(idStr) || undefined };
  }

  const cacheKey = `${idStr}_${season}`;
  const cached = clientAvailabilityCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CLIENT_CACHE_TTL) {
    return {
      episodes: cached.episodes,
      inconclusiveEpisodes: cached.inconclusiveEpisodes || [],
      verifiedFromCatalog: cached.verifiedFromCatalog,
      requested: totalSeasonEpisodes,
      season,
      tmdbId: Number(idStr) || undefined,
    };
  }

  try {
    const res = await fetch(
      `${getApiBase()}/api/check-season?tmdbId=${encodeURIComponent(idStr)}&season=${season}&count=${totalSeasonEpisodes}`
    );

    if (!res.ok) {
      // Fallback gracioso em caso de instabilidade: não filtra nada
      return { episodes: fullRange(totalSeasonEpisodes), verifiedFromCatalog: false, requested: totalSeasonEpisodes, season, tmdbId: Number(idStr) || undefined };
    }

    const data: AvailableEpisodesResponse = await res.json();
    if (data && data.success && Array.isArray(data.availableEpisodes) && data.availableEpisodes.length > 0) {
      const info: EpisodeAvailabilityInfo = {
        episodes: data.availableEpisodes,
        inconclusiveEpisodes: Array.isArray(data.inconclusiveEpisodes) ? data.inconclusiveEpisodes : [],
        verifiedFromCatalog: Boolean(data.verifiedFromCatalog),
        requested: totalSeasonEpisodes,
        season,
        tmdbId: Number(idStr) || undefined,
      };
      // Com inconclusivo no meio, não congela no cache do cliente:
      // re-sonda na próxima abertura em vez de segurar o transitório.
      if (!info.inconclusiveEpisodes?.length) {
        setCapped(clientAvailabilityCache, cacheKey, {
          timestamp: Date.now(),
          episodes: info.episodes,
          inconclusiveEpisodes: info.inconclusiveEpisodes,
          verifiedFromCatalog: info.verifiedFromCatalog,
        }, AVAILABILITY_CACHE_MAX);
      }
      return info;
    }
  } catch (err) {
    console.warn("[episodeAvailability] Falha ao consultar disponibilidade nos servidores:", err);
  }

  // Fallback padrão se não conseguir verificar: não filtra nada
  return { episodes: fullRange(totalSeasonEpisodes), verifiedFromCatalog: false, requested: totalSeasonEpisodes, season, tmdbId: Number(idStr) || undefined };
}
