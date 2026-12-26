
import { LRUCache } from "lru-cache";

export interface AnimeDirectStreamItem {
  url?: string;
  quality?: string;
  source?: string;
  streamUrl?: string;
  subtitleUrl?: string;
  isBlogger?: boolean;
  timestamp: number;
}

// 1. Anime Direct Stream Cache - Limit to 100 items (metadata only, lightweight)
export const animeDirectStreamCache = new LRUCache<string, AnimeDirectStreamItem>({
  max: 100,
  ttl: 1000 * 60 * 30, // 30 mins
});

// 2. Vixsrc Stream Cache - Limit to 50 items (URLs only)
export const vixsrcStreamCache = new LRUCache<string, { masterUrl: string; embedUrl: string; timestamp: number }>({
  max: 50,
  ttl: 1000 * 60 * 15, // 15 mins
});

// 3. Live Chunk Cache (M3U8 text/manifests only, avoid hoarding multi-MB video buffers) - Max 30 items
export const liveChunkCache = new LRUCache<string, { buffer: Buffer; contentType: string; expires: number }>({
  max: 30,
  // Teto em BYTES além do de entradas: manifesto reescrito pode passar de
  // 2MB e 30 entradas cheias estourariam o heap de 384MB do worker.
  maxSize: 8 * 1024 * 1024,
  sizeCalculation: (value) => Math.max(1, value.buffer?.length || 1),
  ttl: 1000 * 10, // 10 seconds
});

export const liveVariantRefreshCache = new LRUCache<string, string>({
  max: 50,
  ttl: 1000 * 60 * 5, // 5 mins
});

// 4. Search Cache - Limit to 50 items
export const searchCache = new LRUCache<string, any>({
  max: 50,
  ttl: 1000 * 60 * 5,
});

// 5. Season Episode Availability Cache - guarda quais episódios de uma temporada
// realmente têm streaming disponível no servidor de origem, evitando reconsultar
// (e sobrecarregar) o WatchPlayer a cada vez que alguém abre a mesma série/temporada.
export interface SeasonAvailabilityCacheEntry {
  episodes: number[];
  /** Episódios cuja sondagem foi inconclusiva (transitório/429/timeout):
   * não são ausência — o front mantém visível e re-sonda depois. */
  inconclusiveEpisodes?: number[];
  timestamp: number;
  /**
   * true somente quando a resposta veio do catálogo local (definitiva: o front
   * pode ocultar episódios "fantasma"). Resultado de sondagem de rede é false
   * e PRECISA continuar false no cache hit — sem guardar a flag junto, o hit
   * perdia a distinção e o front tratava sondagem parcial como definitiva.
   */
  verifiedFromCatalog: boolean;
}

export const SEASON_AVAILABILITY_TTL_MS = 1000 * 60 * 20; // 20 minutos (resultado completo)
export const SEASON_AVAILABILITY_PROBED_TTL_MS = 1000 * 60 * 5; // sondagem completa: 5 minutos
export const SEASON_AVAILABILITY_NEGATIVE_TTL_MS = 1000 * 60; // vazio/parcial transitório: 60s

/**
 * Política pura de TTL do /api/check-season.
 *
 * Resultado vazio ou parcial (catálogo ainda sem a temporada, ou sondagem de
 * rede que falhou no meio) NÃO pode ficar 20 min no cache: um episódio que
 * entra no ar / uma falha transitória de probe ficaria escondido esse tempo
 * todo. Esses casos ganham só um TTL negativo curto (60s), suficiente para
 * não martelar a origem em rajada sem congelar a grade. Resultado completo
 * do catálogo mantém 20 min; sondagem que achou todos os episódios pedidos
 * fica 5 min (não é definitiva, a origem pode cair).
 */
export function seasonAvailabilityCacheTtlMs(input: {
  episodeCount: number;
  requestedCount: number;
  verifiedFromCatalog: boolean;
}): number {
  const complete = input.requestedCount > 0 && input.episodeCount >= input.requestedCount;
  if (!complete) return SEASON_AVAILABILITY_NEGATIVE_TTL_MS;
  return input.verifiedFromCatalog
    ? SEASON_AVAILABILITY_TTL_MS
    : SEASON_AVAILABILITY_PROBED_TTL_MS;
}

export const seasonAvailabilityCache = new LRUCache<string, SeasonAvailabilityCacheEntry>({
  max: 200,
  ttl: SEASON_AVAILABILITY_TTL_MS,
});

// 6. TMDB Response Cache - acelera o catálogo para Smart TVs e conexões lentas.
// A janela FRESCA é 15 min (TMDB_CACHE_FRESH_MS no tmdbProxy); o LRU guarda
// a entrada por até 12h, mas quem decide o stale é o proxy: lista serve
// stale-while-revalidate até 12h, busca/detalhes/temporada só usam stale
// em erro transitório até 2h. Expirar seco fazia a home inteira esperar o
// TMDB frio a cada 15 min.
export const tmdbCache = new LRUCache<string, { status: number; data: any; fetchedAt?: number }>({
  max: 400,
  // Resposta TMDB (credits/append) pode ter MBs: teto em bytes aprox.
  // pelo JSON serializado, além do teto de entradas.
  maxSize: 16 * 1024 * 1024,
  sizeCalculation: (value) => {
    try { return Math.max(1, JSON.stringify(value.data)?.length || 1); }
    catch { return 1024; }
  },
  ttl: 1000 * 60 * 60 * 12, // 12h (stale-while-revalidate após 15 min)
});

// 7. WatchPlayer Working Prefix Cache - rota/prefixo funcional de séries do
// WatchPlayer (/tvshow/, /series/, /serie/) com TTL de 24h. Singleton de
// módulo compartilhado: /api/watchplayer-stream escreve o prefixo que
// funcionou e /api/check-season lê — um único Map, nunca duas cópias
// (Fase 3 da refatoração; antes vivia em videoScrapers.ts).
export const watchPlayerWorkingPrefixCache = new Map<string, { prefix: string; timestamp: number }>();
export const WATCH_PLAYER_WORKING_PREFIX_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas em milissegundos
export const WATCH_PLAYER_WORKING_PREFIX_MAX_ENTRIES = 1000;
// Teto no próprio Map, não só no escritor atual (setBoundedMapEntry):
// um .set() futuro sem bound não pode crescer sem limite num processo
// longevo. Evicção FIFO da entrada mais antiga ao atingir o teto.
{
  const rawSet = watchPlayerWorkingPrefixCache.set.bind(watchPlayerWorkingPrefixCache);
  watchPlayerWorkingPrefixCache.set = (key, value) => {
    if (!watchPlayerWorkingPrefixCache.has(key)) {
      while (watchPlayerWorkingPrefixCache.size >= WATCH_PLAYER_WORKING_PREFIX_MAX_ENTRIES) {
        const oldest = watchPlayerWorkingPrefixCache.keys().next().value as string;
        watchPlayerWorkingPrefixCache.delete(oldest);
      }
    }
    return rawSet(key, value);
  };
}
