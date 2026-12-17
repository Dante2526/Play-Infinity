import { providerCatalogs, featured, featuredCarousel, top10, releases, newest, animes, doramas, lgbtContent, kidsContent } from "../data";
import { CatalogItem, isMediaAvailable } from "../utils/mediaUtils";
import { getDetails, formatImageUrl, formatResponsiveBackdropUrl, TMDBDetails, FALLBACK_POSTER_IMAGE, FALLBACK_BACKDROP_IMAGE } from "./tmdb";
import { db, auth } from "./firebase";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { DEFAULT_PROFILE_ID, extractTmdbCertification, readActiveProfileId, sanitizeProfileId, scopedStorageKey } from "./profileScope";
import {
  scheduleCacheSignature as buildScheduleCacheSignature,
  scheduleCacheMatches as matchesScheduleCache,
} from "../utils/scheduleCache";

export interface SeriesScheduleEpisode {
  id: string;
  seriesId: number;
  seriesTitle: string;
  seriesPoster: string;
  seriesBackdrop?: string;
  provider: string;
  seasonNumber: number;
  episodeNumber: number;
  episodeTitle: string;
  synopsis: string;
  airDate: string; // YYYY-MM-DD
  airTime: string; // HH:mm
  dayOfWeek: string; // 'Segunda-feira', 'Terça-feira', etc.
  playerUrl?: string;
  tmdbId?: number;
  imdbId?: string;
  status: 'released' | 'today' | 'upcoming' | 'season_ended' | 'series_ended';
  seriesStatus?: 'Ended' | 'Returning Series' | 'In Production' | 'Canceled' | string;
  nextAirDate?: string;
  lastAirDate?: string;
}

const FAVORITES_STORAGE_KEY = "playinfinity_user_favorites";

export { SCHEDULE_CACHE_TTL_MS } from "../utils/scheduleCache";

/** Assinatura conta+perfil+favoritos do cache da agenda (ver utils/scheduleCache). */
export function scheduleCacheSignature(favoriteIds: number[]): string {
  return buildScheduleCacheSignature(favoriteIds, auth.currentUser?.uid, readActiveProfileId());
}

/** Cache da agenda válido p/ conta/perfil/favoritos atuais? */
export function scheduleCacheMatches(parsed: any, favoriteIds: number[]): boolean {
  return matchesScheduleCache(parsed, favoriteIds, auth.currentUser?.uid, readActiveProfileId());
}

/** Data local YYYY-MM-DD (UTC virava o dia às 21h no Brasil). */
export function localDateString(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Cache singleton para evitar reconstrução desnecessária do Map a cada verificação
let cachedCatalogItems: CatalogItem[] | null = null;
let cachedCatalogMap: Map<number, CatalogItem> | null = null;
let cachedCatalogTypedMap: Map<string, CatalogItem> | null = null;

// Catálogo completo inicial para busca de itens por ID (Memoizado O(1))
// Indexado por chave composta `${type}:${id}` para não mesclar Filme e Série com o mesmo TMDB ID
export const getAllCatalogItems = (): CatalogItem[] => {
  if (cachedCatalogItems) {
    return cachedCatalogItems;
  }

  const map = new Map<string, CatalogItem>();
  
  const addItems = (items: any[]) => {
    if (!items) return;
    items.forEach(item => {
      if (item.id) {
        const normalizedType: 'movie' | 'series' = item.type === 'series' ? 'series' : 'movie';
        const compositeKey = `${normalizedType}:${item.id}`;
        const prev = map.get(compositeKey);
        map.set(compositeKey, {
          ...prev,
          ...item,
          type: item.type || prev?.type || normalizedType,
          tmdbId: item.tmdbId ?? prev?.tmdbId,
          imdbId: item.imdbId ?? prev?.imdbId,
          isAnime: Boolean(item.isAnime || prev?.isAnime),
          isDorama: Boolean(item.isDorama || prev?.isDorama),
          isLgbt: Boolean(item.isLgbt || prev?.isLgbt),
        } as CatalogItem);
      }
    });
  };

  if (featured) {
    map.set(`movie:${featured.id}`, {
      id: featured.id,
      tmdbId: featured.tmdbId,
      imdbId: featured.imdbId,
      title: featured.title,
      imageUrl: featured.imageUrl,
      posterUrl: featured.posterUrl,
      type: 'movie',
      genres: featured.genres,
      synopsis: featured.description,
      year: parseInt(String(featured.year)) || undefined,
      rating: `${featured.rating} ★`,
      duration: featured.duration,
      quality: featured.quality,
      playerUrl: featured.playerUrl
    });
  }

  addItems(featuredCarousel);
  addItems(top10);
  addItems(releases);
  addItems(newest);
  addItems(animes);
  addItems(doramas);
  addItems(lgbtContent);
  addItems(kidsContent);

  Object.entries(providerCatalogs).forEach(([_, items]) => {
    addItems(items);
  });

  cachedCatalogItems = Array.from(map.values()).filter(isMediaAvailable);
  cachedCatalogMap = new Map<number, CatalogItem>();
  cachedCatalogTypedMap = new Map<string, CatalogItem>();
  for (const item of cachedCatalogItems) {
    const t: 'movie' | 'series' = item.type === 'series' ? 'series' : 'movie';
    cachedCatalogTypedMap.set(`${t}:${item.id}`, item);
    if (item.tmdbId) cachedCatalogTypedMap.set(`${t}:${item.tmdbId}`, item);
    if (!cachedCatalogMap.has(item.id)) cachedCatalogMap.set(item.id, item);
    if (item.tmdbId && !cachedCatalogMap.has(item.tmdbId)) cachedCatalogMap.set(item.tmdbId, item);
  }
  return cachedCatalogItems;
};

export const getCatalogItemByTypeAndId = (id: number, type: 'movie' | 'series'): CatalogItem | undefined => {
  if (!cachedCatalogTypedMap) {
    getAllCatalogItems();
  }
  return cachedCatalogTypedMap!.get(`${type}:${Number(id)}`);
};

export const getCatalogByIdMap = (): Map<number, CatalogItem> => {
  if (!cachedCatalogMap) {
    getAllCatalogItems();
  }
  return cachedCatalogMap!;
};

let cachedCatalogTitleMap: Map<string, CatalogItem> | null = null;
export const getCatalogByTitleMap = (): Map<string, CatalogItem> => {
  if (!cachedCatalogTitleMap) {
    cachedCatalogTitleMap = new Map<string, CatalogItem>();
    for (const item of getAllCatalogItems()) {
      const k = item.title?.trim().toLowerCase();
      if (k && !cachedCatalogTitleMap.has(k)) {
        cachedCatalogTitleMap.set(k, item);
      }
    }
  }
  return cachedCatalogTitleMap;
};

// Inicialmente vazio para contas novas
const DEFAULT_FAVORITE_IDS: number[] = [];

let cachedFavRaw: string | null | undefined = undefined;
let cachedFavIds: number[] = DEFAULT_FAVORITE_IDS;
let cachedFavProfileId: string = DEFAULT_PROFILE_ID;

// Favoritos por perfil: principal usa a chave/campo legados; demais
// perfis usam chave sufixada e o campo irmão `favoritosPorPerfil`.
export const getFavoriteIds = (profileId: string = readActiveProfileId()): number[] => {
  const pid = sanitizeProfileId(profileId);
  try {
    const saved = localStorage.getItem(scopedStorageKey(FAVORITES_STORAGE_KEY, pid));
    if (pid !== cachedFavProfileId) {
      cachedFavProfileId = pid;
      cachedFavRaw = undefined;
      cachedFavIds = DEFAULT_FAVORITE_IDS;
    }
    if (saved === cachedFavRaw) {
      return [...cachedFavIds];
    }
    if (saved) {
      const parsed = JSON.parse(saved);
      cachedFavRaw = saved;
      cachedFavIds = Array.isArray(parsed) ? parsed : DEFAULT_FAVORITE_IDS;
      return [...cachedFavIds];
    }
    cachedFavRaw = saved;
    cachedFavIds = DEFAULT_FAVORITE_IDS;
  } catch (e) {
    console.error("Erro ao carregar favoritos do localStorage:", e);
  }
  return [...DEFAULT_FAVORITE_IDS];
};

// Timers por perfil para evitar spam de writes no Firestore (Debounce de 5s)

const syncTimeouts = new Map<string, any>();

function syncFavoritesToCloud(ids: number[], profileId: string = readActiveProfileId()) {
  const pid = sanitizeProfileId(profileId);
  const existing = syncTimeouts.get(pid);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(async () => {
    syncTimeouts.delete(pid);
    const user = auth.currentUser;
    if (!user) return; // Só sincroniza se estiver logado

    try {
      const userRef = doc(db, "usuarios", user.uid);
      if (pid === DEFAULT_PROFILE_ID) {
        await setDoc(userRef, { favoritos: ids }, { merge: true });
      } else {
        // Merge profundo: preserva os favoritos dos outros perfis e o
        // campo legado `favoritos` (perfil principal/cliente antigo).
        await setDoc(userRef, { favoritosPorPerfil: { [pid]: ids } }, { merge: true });
      }
    } catch (e) {
      console.warn("[Firestore Sync] Falha ao sincronizar favoritos:", e);
    }
  }, 5000);
  syncTimeouts.set(pid, timer);
}

export async function fetchFavoritesFromCloud(): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  
  try {
    let snap = await getDoc(doc(db, "usuarios", user.uid));
    if (!snap.exists()) {
      snap = await getDoc(doc(db, "users", user.uid));
    }
    if (snap.exists()) {
      const data = snap.data();
      const activeProfileId = readActiveProfileId();
      const mergeRemote = (pid: string, remoteFavorites: unknown) => {
        if (!Array.isArray(remoteFavorites)) return;
        // Mescla favoritos da nuvem com os locais e remove duplicatas
        const local = getFavoriteIds(pid);
        const merged = Array.from(new Set([...local, ...remoteFavorites]));
        saveFavoriteIds(merged, pid, { sync: pid === activeProfileId });
      };
      mergeRemote(DEFAULT_PROFILE_ID, data.favoritos || data.favorites);
      const byProfile = data.favoritosPorPerfil || {};
      for (const pid of Object.keys(byProfile)) {
        mergeRemote(sanitizeProfileId(pid), byProfile[pid]);
      }
      // Volta o cache para o perfil ativo (mergeRemote passeou perfis).
      getFavoriteIds(activeProfileId);
    }
  } catch (e) {
    console.warn("[Firestore Fetch] Erro ao baixar favoritos:", e);
  }
}

export const saveFavoriteIds = (
  ids: number[],
  profileId: string = readActiveProfileId(),
  options?: { sync?: boolean },
) => {
  const pid = sanitizeProfileId(profileId);
  try {
    const serialized = JSON.stringify(ids);
    localStorage.setItem(scopedStorageKey(FAVORITES_STORAGE_KEY, pid), serialized);
    if (pid === readActiveProfileId()) {
      cachedFavProfileId = pid;
      cachedFavRaw = serialized;
      cachedFavIds = [...ids];
      // Dispara evento para sincronizar em outros componentes
      window.dispatchEvent(new CustomEvent("playinfinity:favorites_updated", { detail: ids }));
    }
    if (options?.sync !== false) syncFavoritesToCloud(ids, pid);
  } catch (e) {
    console.error("Erro ao salvar favoritos no localStorage:", e);
  }
};

/** Zera o cache em memória de favoritos (troca de conta). */
export const clearLocalFavoritesState = (): void => {
  cachedFavRaw = undefined;
  cachedFavIds = DEFAULT_FAVORITE_IDS;
  cachedFavProfileId = DEFAULT_PROFILE_ID;
  for (const timer of syncTimeouts.values()) clearTimeout(timer);
  syncTimeouts.clear();
};

const FAVORITE_TIMESTAMPS_KEY = "playinfinity_favorite_timestamps";
export const DYNAMIC_FAVORITES_META_KEY = "playinfinity_dynamic_favorites_meta";

export const getStoredDynamicFavoritesMeta = (
  profileId: string = readActiveProfileId(),
): Record<number, CatalogItem> => {
  try {
    const saved = localStorage.getItem(scopedStorageKey(DYNAMIC_FAVORITES_META_KEY, profileId));
    if (saved) return JSON.parse(saved);
  } catch {}
  return {};
};

export const saveDynamicFavoriteMeta = (item: Partial<CatalogItem> & { id: number }): void => {
  if (!item || !item.id) return;
  try {
    const meta = getStoredDynamicFavoritesMeta();
    const id = Number(item.id);
    const tmdbId = Number(item.tmdbId || item.id);
    meta[id] = {
      id,
      tmdbId,
      title: item.title || meta[id]?.title || "Sem título",
      imageUrl: item.imageUrl || item.posterUrl || meta[id]?.imageUrl || "",
      posterUrl: item.posterUrl || item.imageUrl || meta[id]?.posterUrl || "",
      backdropUrl: item.backdropUrl || item.posterUrl || meta[id]?.backdropUrl || "",
      type: item.type === 'series' ? 'series' : 'movie',
      genres: item.genres || meta[id]?.genres || [],
      synopsis: item.synopsis || meta[id]?.synopsis || "Sem sinopse disponível em português.",
      year: item.year || meta[id]?.year || undefined,
      rating: item.rating || meta[id]?.rating || undefined,
      duration: item.duration || (item.type === 'series' ? "Série" : "Filme"),
      match: item.match || meta[id]?.match || undefined,
      playerUrl: item.playerUrl || meta[id]?.playerUrl || (item.type === 'series'
        ? `https://v1.watchplay.shop/tvshow/${tmdbId}/1/1`
        : `https://v1.watchplay.shop/movie/${tmdbId}`),
      imdbId: item.imdbId || meta[id]?.imdbId,
      // Metadados kids: sem eles o favorito dinâmico cegava o filtro do
      // perfil criança (adulto/anime voltava como se fosse seguro).
      adult: item.adult ?? meta[id]?.adult,
      original_language: item.original_language || meta[id]?.original_language,
      genre_ids: item.genre_ids || meta[id]?.genre_ids,
      isAnime: item.isAnime ?? meta[id]?.isAnime,
      isDorama: item.isDorama ?? meta[id]?.isDorama,
      certification: item.certification || meta[id]?.certification
    };
    localStorage.setItem(scopedStorageKey(DYNAMIC_FAVORITES_META_KEY, readActiveProfileId()), JSON.stringify(meta));
  } catch {}
};

export const removeDynamicFavoriteMeta = (itemId: number): void => {
  try {
    const meta = getStoredDynamicFavoritesMeta();
    const id = Number(itemId);
    if (meta[id]) {
      delete meta[id];
      localStorage.setItem(scopedStorageKey(DYNAMIC_FAVORITES_META_KEY, readActiveProfileId()), JSON.stringify(meta));
    }
  } catch {}
};

export const getFavoriteTimestamps = (
  profileId: string = readActiveProfileId(),
): Record<number, number> => {
  try {
    const saved = localStorage.getItem(scopedStorageKey(FAVORITE_TIMESTAMPS_KEY, profileId));
    if (saved) return JSON.parse(saved);
  } catch {}
  return {};
};

export const saveFavoriteTimestamps = (
  timestamps: Record<number, number>,
  profileId: string = readActiveProfileId(),
) => {
  try {
    localStorage.setItem(scopedStorageKey(FAVORITE_TIMESTAMPS_KEY, profileId), JSON.stringify(timestamps));
  } catch {}
};

export const toggleFavorite = (itemId: number, meta?: Partial<CatalogItem>): boolean => {
  const profileId = readActiveProfileId();
  const current = getFavoriteIds(profileId);
  const knownMeta = getStoredDynamicFavoritesMeta(profileId)[Number(itemId)];
  // Ids são só números (legado/nuvem): filme e série de mesmo id colidem.
  // Favoritar o outro tipo não pode DESfavoritar o primeiro em silêncio —
  // troca o metadado conhecido para o título que o usuário acabou de pedir.
  const typeSwap = current.includes(itemId) && !!meta?.type && !!knownMeta?.type && knownMeta.type !== meta.type;
  const exists = current.includes(itemId) && !typeSwap;
  let updated: number[];
  
  const timestamps = getFavoriteTimestamps(profileId);

  if (typeSwap) {
    updated = current;
    timestamps[itemId] = Date.now();
    if (meta) saveDynamicFavoriteMeta({ ...meta, id: itemId });
  } else if (exists) {
    updated = current.filter(id => id !== itemId);
    delete timestamps[itemId];
    removeDynamicFavoriteMeta(itemId);
  } else {
    updated = [...current, itemId];
    // Salva o timestamp exato de quando foi favoritado (em ms)
    timestamps[itemId] = Date.now();
    if (meta) {
      saveDynamicFavoriteMeta({ ...meta, id: itemId });
    }
  }
  
  saveFavoriteTimestamps(timestamps, profileId);
  saveFavoriteIds(updated, profileId);
  return !exists;
};

export const isItemFavorite = (itemId: number, tmdbId?: number, type?: 'movie' | 'series'): boolean => {
  const favs = getFavoriteIds();
  const matched = favs.includes(Number(itemId)) || (!!tmdbId && favs.includes(Number(tmdbId)));
  if (!matched) return false;
  if (type) {
    const meta = getStoredDynamicFavoritesMeta();
    const known = meta[Number(itemId)] || (tmdbId ? meta[Number(tmdbId)] : undefined);
    // Metadado conhecido de outro tipo = o favorito é do homônimo numérico.
    if (known?.type && known.type !== type) return false;
  }
  return true;
};

// Constrói um CatalogItem a partir dos detalhes do TMDB (para favoritos fora do catálogo estático)
const buildCatalogItemFromTmdb = (details: TMDBDetails, type: 'movie' | 'series'): CatalogItem => ({
  id: details.id,
  tmdbId: details.id,
  title: (details.title || details.name || "Sem título").toUpperCase(),
  imageUrl: formatImageUrl(details.poster_path, 'w500'),
  posterUrl: formatImageUrl(details.poster_path, 'w500'),
  backdropUrl: formatResponsiveBackdropUrl(details.backdrop_path || details.poster_path),
  type,
  genres: (details.genres || []).map(g => g.name),
  synopsis: details.overview || "Sem sinopse disponível em português.",
  year: parseInt((details.release_date || details.first_air_date || "").substring(0, 4)) || undefined,
  rating: details.vote_average ? `${details.vote_average.toFixed(1)} ★` : undefined,
  duration: type === 'series' ? "Série" : "Filme",
  playerUrl: type === 'series'
    ? `https://v1.watchplay.shop/tvshow/${details.id}/1/1`
    : `https://v1.watchplay.shop/movie/${details.id}`,
  imdbId: details.imdb_id,
  adult: details.adult === true,
  // Classificação TMDB dos detalhes: sem ela o favorito some do perfil
  // criança (regra estrita 2026-12-16), mesmo sendo título infantil.
  certification: extractTmdbCertification(details) || undefined,
  original_language: details.original_language,
  genre_ids: (details.genres || []).map(g => g.id).filter(Boolean),
  isAnime: (details.genres || []).some(g => g.id === 16) && details.original_language === 'ja',
});

// Cache para não refazer chamadas ao TMDB a cada render/abertura do perfil
const tmdbFavoriteCache = new Map<number, CatalogItem>();

// Resolve favoritos contra o catálogo estático casando por id OU tmdbId,
// incluindo também metadados salvos localmente para entrega síncrona instantânea (0ms).
export const getStaticFavoriteItems = (ids: number[]): CatalogItem[] => {
  const allItems = getAllCatalogItems();
  const dynamicMeta = getStoredDynamicFavoritesMeta();
  const idsNum = ids.map(Number).filter(n => Number.isFinite(n) && n > 0);

  return idsNum
    .map(id => {
      const staticItem = allItems.find(i => i.id === Number(id) || Number(i.tmdbId) === Number(id));
      const dynamicItem = dynamicMeta[Number(id)];
      // Favorito dinâmico de outro tipo vence o estático homônimo: era o
      // título que o usuário favoritou, não o filme/série de mesmo id.
      if (dynamicItem && staticItem && dynamicItem.type !== staticItem.type) return dynamicItem;
      if (staticItem) return staticItem;
      if (dynamicItem) return dynamicItem;
      return null;
    })
    .filter((i): i is CatalogItem => !!i);
};

// Resolve favoritos completos: estáticos e cache local primeiro, depois busca no TMDB os IDs que
// não estão no catálogo local (ex: séries como "Você" encontradas só via busca/direto).
export async function resolveFavoriteItems(ids: number[]): Promise<CatalogItem[]> {
  const idsNum = Array.from(new Set(ids.map(Number).filter(n => Number.isFinite(n) && n > 0)));
  const initialItems = getStaticFavoriteItems(idsNum);
  const foundIds = new Set<number>();
  initialItems.forEach(i => { foundIds.add(Number(i.id)); if (i.tmdbId) foundIds.add(Number(i.tmdbId)); });

  const missing = idsNum.filter(id => !foundIds.has(Number(id)));

  const dynamic = await Promise.all(
    missing.map(async (id): Promise<CatalogItem> => {
      if (tmdbFavoriteCache.has(id)) {
        return tmdbFavoriteCache.get(id)!;
      }

      // Se já sabemos que é filme (ou é o ID fantasma 1101412), resolve direto como filme
      const knownMeta = getStoredDynamicFavoritesMeta()[id];
      if (id === 1101412 || (knownMeta && knownMeta.type === 'movie')) {
        try {
          const movie = await getDetails(id, 'movie');
          if (movie && movie.id === id) {
            const item = buildCatalogItemFromTmdb(movie, 'movie');
            tmdbFavoriteCache.set(id, item);
            saveDynamicFavoriteMeta(item);
            return item;
          }
        } catch { /* ignora */ }
      }

      try {
        const tv = await getDetails(id, 'tv');
        if (tv && tv.id === id) {
          const item = buildCatalogItemFromTmdb(tv, 'series');
          tmdbFavoriteCache.set(id, item);
          saveDynamicFavoriteMeta(item);
          return item;
        }
      } catch { /* tenta como filme */ }

      try {
        const movie = await getDetails(id, 'movie');
        if (movie && movie.id === id) {
          const item = buildCatalogItemFromTmdb(movie, 'movie');
          tmdbFavoriteCache.set(id, item);
          saveDynamicFavoriteMeta(item);
          return item;
        }
      } catch { /* não resolvível via TMDB */ }

      // Se falhou no TMDB mas temos metadados salvos no storage
      const meta = getStoredDynamicFavoritesMeta()[id];
      if (meta) {
        tmdbFavoriteCache.set(id, meta);
        return meta;
      }

      // Fallback seguro: NUNCA excluir o ID do usuário da tela
      const fallbackItem: CatalogItem = {
        id,
        tmdbId: id,
        title: `Conteúdo #${id}`,
        imageUrl: FALLBACK_POSTER_IMAGE,
        posterUrl: FALLBACK_POSTER_IMAGE,
        backdropUrl: FALLBACK_BACKDROP_IMAGE,
        type: 'series',
        genres: [],
        synopsis: "Sincronizando detalhes do título...",
        duration: "Série",
        playerUrl: `https://v1.watchplay.shop/tvshow/${id}/1/1`
      };
      return fallbackItem;
    })
  );

  const resultMap = new Map<number, CatalogItem>();
  initialItems.forEach(item => {
    resultMap.set(Number(item.id), item);
    if (item.tmdbId) resultMap.set(Number(item.tmdbId), item);
  });
  dynamic.forEach(item => {
    if (item) {
      resultMap.set(Number(item.id), item);
      if (item.tmdbId) resultMap.set(Number(item.tmdbId), item);
    }
  });

  const seenIds = new Set<number>();
  const resolved: CatalogItem[] = [];
  for (const id of idsNum) {
    const item = resultMap.get(id);
    if (item && !seenIds.has(Number(item.id))) {
      seenIds.add(Number(item.id));
      resolved.push(item);
    }
  }
  return resolved;
}

// Cronograma de episódios estáticos (apenas séries com episódios futuros confirmados oficialmente)
export const SERIES_EPISODE_SCHEDULE: Record<number, Omit<SeriesScheduleEpisode, 'status'>[]> = {};

export const getDayOfWeekFromDate = (dateStr: string): string => {
  const days = [
    'Domingo',
    'Segunda-feira',
    'Terça-feira',
    'Quarta-feira',
    'Quinta-feira',
    'Sexta-feira',
    'Sábado'
  ];
  try {
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      const d = new Date(parseInt(parts[0]), parseInt(parts[1]) - 1, parseInt(parts[2]));
      return days[d.getDay()] || 'Em Breve';
    }
    const d = new Date(dateStr + "T12:00:00");
    return days[d.getDay()] || 'Em Breve';
  } catch {
    return 'Em Breve';
  }
};

// Busca do cronograma dinâmico e status oficial via TMDB para as séries seguidas
export const fetchDynamicScheduleForFavorites = async (favoriteIds: number[]): Promise<SeriesScheduleEpisode[]> => {
  const allCatalog = getAllCatalogItems();
  const idsToFetch = Array.from(new Set(favoriteIds));
  const todayStr = localDateString();

  const results: SeriesScheduleEpisode[] = [];

  await Promise.all(
    idsToFetch.map(async (id) => {
      try {
        const localItem = allCatalog.find(i => i.id === id || i.tmdbId === id);
        if (localItem && localItem.type === 'movie') return;

        const dynamicMeta = getStoredDynamicFavoritesMeta()[id];
        if (dynamicMeta && dynamicMeta.type === 'movie') return;

        // ID fantasma 1101412 (A Queda 2 - filme) nunca deve ser buscado como série
        if (id === 1101412 || Number(localItem?.tmdbId) === 1101412 || Number(dynamicMeta?.tmdbId) === 1101412) return;

        const tmdbId = localItem?.tmdbId || id;
        const data = await getDetails(Number(tmdbId), 'tv') as any;
        if (!data || !data.id) return;

        const seriesTitle = (data.name || localItem?.title || "Série").toUpperCase();
        const seriesPoster = data.poster_path 
          ? `https://image.tmdb.org/t/p/w500${data.poster_path}`
          : localItem?.imageUrl || "";
        const seriesBackdrop = data.backdrop_path
          ? `https://image.tmdb.org/t/p/w1280${data.backdrop_path}`
          : localItem?.backdropUrl || seriesPoster;
        const provider = localItem?.provider || data.networks?.[0]?.name || "";

        const nextEp = data.next_episode_to_air;
        const lastEp = data.last_episode_to_air;

        // Caso 1: A série tem próximo episódio oficialmente agendado no TMDB
        if (nextEp && nextEp.air_date) {
          const airDate = nextEp.air_date;
          let status: 'today' | 'upcoming' | 'released' = 'upcoming';
          if (airDate === todayStr) {
            status = 'today';
          } else if (airDate < todayStr) {
            status = 'released';
          }

          results.push({
            id: `tmdb-${id}-${nextEp.season_number}-${nextEp.episode_number}`,
            seriesId: id,
            seriesTitle,
            seriesPoster,
            seriesBackdrop,
            provider,
            seasonNumber: nextEp.season_number,
            episodeNumber: nextEp.episode_number,
            episodeTitle: nextEp.name || `Episódio ${nextEp.episode_number}`,
            synopsis: nextEp.overview || "",
            airDate,
            airTime: "",
            dayOfWeek: getDayOfWeekFromDate(airDate),
            playerUrl: `https://v1.watchplay.shop/tvshow/${tmdbId}/${nextEp.season_number}/${nextEp.episode_number}`,
            tmdbId,
            imdbId: localItem?.imdbId,
            status,
            seriesStatus: data.status,
            nextAirDate: airDate
          });

          // Se também houver um último episódio recém-lançado (últimos 30 dias), adiciona aos resultados para notificações e histórico
          if (lastEp && lastEp.air_date && lastEp.air_date <= todayStr && (lastEp.season_number !== nextEp.season_number || lastEp.episode_number !== nextEp.episode_number)) {
            results.push({
              id: `tmdb-${id}-${lastEp.season_number}-${lastEp.episode_number}`,
              seriesId: id,
              seriesTitle,
              seriesPoster,
              seriesBackdrop,
              provider,
              seasonNumber: lastEp.season_number,
              episodeNumber: lastEp.episode_number,
              episodeTitle: lastEp.name || `Episódio ${lastEp.episode_number}`,
              synopsis: lastEp.overview || "",
              airDate: lastEp.air_date,
              airTime: "",
              dayOfWeek: getDayOfWeekFromDate(lastEp.air_date),
              playerUrl: `https://v1.watchplay.shop/tvshow/${tmdbId}/${lastEp.season_number}/${lastEp.episode_number}`,
              tmdbId,
              imdbId: localItem?.imdbId,
              status: lastEp.air_date === todayStr ? 'today' : 'released',
              seriesStatus: data.status,
              lastAirDate: lastEp.air_date
            });
          }
        } 
        // Caso 2: Não há próximo episódio agendado (temporada finalizada ou série encerrada)
        else if (lastEp) {
          const isEnded = data.status === 'Ended' || data.status === 'Canceled';
          const status = isEnded ? 'series_ended' : 'season_ended';
          const airDate = lastEp.air_date || todayStr;

          results.push({
            id: `tmdb-${id}-${lastEp.season_number}-${lastEp.episode_number}`,
            seriesId: id,
            seriesTitle,
            seriesPoster,
            seriesBackdrop,
            provider,
            seasonNumber: lastEp.season_number,
            episodeNumber: lastEp.episode_number,
            episodeTitle: isEnded 
              ? `T${lastEp.season_number}:E${lastEp.episode_number} - ${lastEp.name || 'Episódio Final'}`
              : `T${lastEp.season_number}:E${lastEp.episode_number} - ${lastEp.name || 'Fim de Temporada'}`,
            synopsis: lastEp.overview || "",
            airDate,
            airTime: "",
            dayOfWeek: getDayOfWeekFromDate(airDate),
            playerUrl: `https://v1.watchplay.shop/tvshow/${tmdbId}/${lastEp.season_number}/${lastEp.episode_number}`,
            tmdbId,
            imdbId: localItem?.imdbId,
            status,
            seriesStatus: data.status,
            lastAirDate: airDate
          });
        }
      } catch (err) {
        console.warn(`[CalendarService] Erro ao sincronizar série ${id}:`, err);
      }
    })
  );

  const statusPriority: Record<string, number> = {
    today: 1,
    upcoming: 2,
    season_ended: 3,
    released: 4,
    series_ended: 5
  };

  return results.sort((a, b) => {
    const pA = statusPriority[a.status] || 99;
    const pB = statusPriority[b.status] || 99;
    if (pA !== pB) return pA - pB;
    return a.airDate.localeCompare(b.airDate);
  });
};

// Obter episódios com fallback síncrono inicial + cache dinâmico do TMDB
export const getScheduleForFavorites = (favoriteIds: number[]): SeriesScheduleEpisode[] => {
  const todayStr = localDateString();
  const episodes: SeriesScheduleEpisode[] = [];
  const addedIds = new Set<string>();

  // 1. Carrega episódios estáticos pré-configurados
  favoriteIds.forEach(id => {
    const seriesEpisodes = SERIES_EPISODE_SCHEDULE[id];
    if (seriesEpisodes && seriesEpisodes.length > 0) {
      seriesEpisodes.forEach(ep => {
        let status: 'released' | 'today' | 'upcoming' = 'upcoming';
        if (ep.airDate === todayStr) {
          status = 'today';
        } else if (ep.airDate < todayStr) {
          status = 'released';
        }

        episodes.push({
          ...ep,
          status
        });
        addedIds.add(ep.id);
      });
    }
  });

  // 2. Mescla com os episódios dinâmicos salvos no cache do TMDB
  try {
    const cached = localStorage.getItem("playinfinity_schedule_cache_v3");
    if (cached) {
      const parsedCache = JSON.parse(cached);
      // Mesmo contrato do calendário/sino: escopo (conta/perfil/ids) e
      // validade. Antes lia qualquer cache e só filtrava por id — a
      // agenda de outro perfil/conta entrava se os ids coincidissem.
      const dynamicList: SeriesScheduleEpisode[] = scheduleCacheMatches(parsedCache, favoriteIds)
        ? parsedCache.episodes
        : [];
      if (Array.isArray(dynamicList)) {
        dynamicList.forEach(ep => {
          const isFav = favoriteIds.includes(ep.seriesId) || (ep.tmdbId ? favoriteIds.includes(ep.tmdbId) : false);
          if (isFav && !addedIds.has(ep.id)) {
            let status: SeriesScheduleEpisode['status'] = ep.status || 'upcoming';
            if (status !== 'season_ended' && status !== 'series_ended') {
              if (ep.airDate === todayStr) {
                status = 'today';
              } else if (ep.airDate < todayStr) {
                status = 'released';
              } else {
                status = 'upcoming';
              }
            }
            episodes.push({
              ...ep,
              status
            });
            addedIds.add(ep.id);
          }
        });
      }
    }
  } catch(e){console.warn("Silenced error:", e);}

  episodes.sort((a, b) => a.airDate.localeCompare(b.airDate) || a.airTime.localeCompare(b.airTime));
  return episodes;
};
