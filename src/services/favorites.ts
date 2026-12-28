import { providerCatalogs, featured, featuredCarousel, top10, releases, newest, animes, doramas, lgbtContent, kidsContent } from "../data";
import { CatalogItem, getAvailabilitySnapshotVersion, isMediaAvailable } from "../utils/mediaUtils";
import { getDetails, formatImageUrl, formatResponsiveBackdropUrl, TMDBDetails, FALLBACK_POSTER_IMAGE, FALLBACK_BACKDROP_IMAGE } from "./tmdb";
import { db, auth } from "./firebase";
import { fetchUserDocShared, resolveUserDocRef } from "./userDocCloudFetch";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { firestoreQuotaBackoffRemainingMs, noteFirestoreError, noteFirestoreSuccess } from "./firestoreQuotaBackoff";
import { DEFAULT_PROFILE_ID, extractTmdbCertification, readActiveProfileId, sanitizeProfileId, scopedStorageKey } from "./profileScope";
import {
  scheduleCacheSignature as buildScheduleCacheSignature,
  scheduleCacheMatches as matchesScheduleCache,
} from "../utils/scheduleCache";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import {
  applySourceVerdicts,
  isReleasedScheduleEpisode,
  type EpisodeAudio,
  type SourceVerdict,
} from "../utils/episodeSourceGate";
import { mapTmdbEpisodeToSource } from "../utils/tmdbSourceSeasonMapping.ts";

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
  // Fonte confirmada em algum servidor p/ ESTE episódio (check-playable
  // -batch com season/episode alvo). undefined = ainda não provado
  // (inconclusivo/cache antigo): não notifica. false = sem fonte.
  sourceConfirmed?: boolean;
  audio?: EpisodeAudio;
  // Metadados kids da série (detalhes TMDB): sino/calendário filtram
  // pelo título real, não só título/id.
  certification?: string;
  adult?: boolean;
  original_language?: string;
  genre_ids?: number[];
  isAnime?: boolean;
  isDorama?: boolean;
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
let cachedCatalogSnapshotVersion = -1;
let cachedCatalogTitleMap: Map<string, CatalogItem> | null = null;
let cachedCatalogMap: Map<number, CatalogItem> | null = null;
let cachedCatalogTypedMap: Map<string, CatalogItem> | null = null;

// Catálogo completo inicial para busca de itens por ID (Memoizado O(1))
// Indexado por chave composta `${type}:${id}` para não mesclar Filme e Série com o mesmo TMDB ID
export const getAllCatalogItems = (): CatalogItem[] => {
  // Filtro de disponibilidade não congela na 1ª chamada: snapshot
  // runtime novo (título confirmado/morto) reconstrói o catálogo.
  const snapshotVersion = getAvailabilitySnapshotVersion();
  if (cachedCatalogItems && cachedCatalogSnapshotVersion === snapshotVersion) {
    return cachedCatalogItems;
  }
  cachedCatalogSnapshotVersion = snapshotVersion;
  cachedCatalogTitleMap = null;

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
  getAllCatalogItems();
  if (!cachedCatalogTypedMap) return undefined;
  return cachedCatalogTypedMap!.get(`${type}:${Number(id)}`);
};

export const getCatalogByIdMap = (): Map<number, CatalogItem> => {
  getAllCatalogItems();
  if (!cachedCatalogMap) cachedCatalogMap = new Map();
  return cachedCatalogMap!;
};

export const getCatalogByTitleMap = (): Map<string, CatalogItem> => {
  getAllCatalogItems();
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

// ── Tombstones de favoritos (remoção não ressuscita no merge) ──────────
// Antes o merge local+nuvem era união pura: remover num aparelho e
// abrir noutro (lista velha) trazia o favorito de volta. Padrão do
// histórico: tombstone por perfil com timestamp, local + nuvem
// (`favoritosRemovidos` / `favoritosRemovidosPorPerfil`), e timestamp
// de favoritação também sincronizado — re-favoritar depois da remoção
// (timestamp maior) vence o tombstone; legado sem timestamp perde
// pro tombstone (a lista velha não prova re-favoritação).
const FAVORITE_TOMBSTONES_KEY = "playinfinity_favorite_tombstones";
const FAVORITE_TOMBSTONE_MAX_AGE_MS = 2 * 365 * 24 * 60 * 60 * 1000;
const FAVORITE_TOMBSTONE_MAX_ENTRIES = 1000;

export type FavoriteTimestampMap = Record<number, number>;

/** Merge de mapas de timestamp: por id vale o MAIOR (mais recente). */
export function mergeFavoriteTimestampMaps(
  local: FavoriteTimestampMap | null | undefined,
  remote: Record<string, unknown> | FavoriteTimestampMap | null | undefined,
  now = Date.now(),
): FavoriteTimestampMap {
  const merged: FavoriteTimestampMap = {};
  for (const source of [local, remote]) {
    if (!source || typeof source !== "object") continue;
    for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
      const id = Number(key);
      const ts = Number(value);
      if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(ts) || ts <= 0) continue;
      // Carimbo futuro absurdo (relógio quebrado) não envenena o merge
      // pra sempre: clamp em agora + 1 dia de tolerância.
      const clamped = Math.min(ts, now + 24 * 60 * 60 * 1000);
      if (clamped > (merged[id] || 0)) merged[id] = clamped;
    }
  }
  const entries = Object.entries(merged)
    .filter(([, ts]) => now - ts <= FAVORITE_TOMBSTONE_MAX_AGE_MS)
    .sort((a, b) => b[1] - a[1])
    .slice(0, FAVORITE_TOMBSTONE_MAX_ENTRIES);
  return Object.fromEntries(entries.map(([id, ts]) => [Number(id), ts]));
}

/**
 * União local+nuvem filtrada por tombstone: id removido só volta se
 * foi re-favoritado DEPOIS da remoção (timestamp de favoritação maior
 * que o tombstone). Sem tombstone, comportamento legado intacto.
 */
export function mergeFavoriteIdsWithTombstones(
  localIds: number[],
  remoteIds: unknown,
  tombstones: FavoriteTimestampMap,
  favoriteTimestamps: FavoriteTimestampMap,
): number[] {
  const union = new Set<number>();
  for (const id of [...(localIds || []), ...(Array.isArray(remoteIds) ? remoteIds : [])]) {
    const num = Number(id);
    if (Number.isInteger(num) && num > 0) union.add(num);
  }
  return [...union].filter((id) => {
    const removedAt = tombstones?.[id] || 0;
    if (!removedAt) return true;
    return (favoriteTimestamps?.[id] || 0) > removedAt;
  });
}

export const getFavoriteTombstones = (
  profileId: string = readActiveProfileId(),
): FavoriteTimestampMap => {
  try {
    const saved = localStorage.getItem(scopedStorageKey(FAVORITE_TOMBSTONES_KEY, profileId));
    if (saved) return mergeFavoriteTimestampMaps(JSON.parse(saved), null);
  } catch {}
  return {};
};

export const saveFavoriteTombstones = (
  tombstones: FavoriteTimestampMap,
  profileId: string = readActiveProfileId(),
) => {
  try {
    localStorage.setItem(
      scopedStorageKey(FAVORITE_TOMBSTONES_KEY, profileId),
      JSON.stringify(mergeFavoriteTimestampMaps(tombstones, null)),
    );
  } catch {}
};

/**
 * Tipo conhecido de cada favorito (filme vs série homônima de mesmo id)
 * p/ a audiência do push não avisar episódio novo pra quem favoritou o
 * FILME. Metadado dinâmico (o que o usuário favoritou) vence o catálogo
 * estático; desconhecido fica fora do mapa (legado = sem prova).
 */
export function buildFavoriteTypeMap(
  ids: number[],
  profileId: string = readActiveProfileId(),
): Record<number, 'movie' | 'series'> {
  const types: Record<number, 'movie' | 'series'> = {};
  try {
    const dynamicMeta = getStoredDynamicFavoritesMeta(profileId);
    const staticById = new Map<number, CatalogItem>();
    for (const item of getStaticFavoriteItems(ids)) {
      staticById.set(Number(item.id), item);
      if (item.tmdbId) staticById.set(Number(item.tmdbId), item);
    }
    const storedTypes = getStoredFavoriteTypes(profileId);
    for (const id of ids) {
      const num = Number(id);
      const known = dynamicMeta[num]?.type || storedTypes[num] || staticById.get(num)?.type;
      if (known === 'movie' || known === 'series') types[num] = known;
    }
  } catch {}
  return types;
}

/**
 * União dos favoritos de TODOS os perfis (campo plano consultável por
 * array-contains no push; `favoritosPorPerfil` aninhado não é).
 */
function collectAllProfileFavoriteIds(currentProfileId: string, currentIds: number[]): number[] {
  const union = new Set<number>(currentIds.map(Number).filter((n) => Number.isInteger(n) && n > 0));
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || (key !== FAVORITES_STORAGE_KEY && !key.startsWith(`${FAVORITES_STORAGE_KEY}__p_`))) continue;
      if (key === scopedStorageKey(FAVORITES_STORAGE_KEY, currentProfileId)) continue;
      const parsed = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          const num = Number(id);
          if (Number.isInteger(num) && num > 0) union.add(num);
        }
      }
    }
  } catch {}
  return [...union];
}

// Timers por perfil para evitar spam de writes no Firestore (Debounce de 5s)

const syncTimeouts = new Map<string, any>();

function syncFavoritesToCloud(ids: number[], profileId: string = readActiveProfileId()) {
  const pid = sanitizeProfileId(profileId);
  const existing = syncTimeouts.get(pid);
  if (existing) clearTimeout(existing);
  // Conta capturada no agendamento: trocar de conta nos 5s do debounce
  // não pode gravar os favoritos da conta anterior na nova.
  const capturedUid = auth.currentUser?.uid;

  const timer = setTimeout(async () => {
    syncTimeouts.delete(pid);
    const user = auth.currentUser;
    if (!user || user.uid !== capturedUid) return; // Só sincroniza logado, na mesma conta
    if (firestoreQuotaBackoffRemainingMs() > 0) return; // quota: próximo toggle/login reenvia

    try {
      // Estado fresco no disparo (não o capturado): toggle rápido
      // durante o debounce grava a lista/tombstone mais recentes.
      const currentIds = getFavoriteIds(pid);
      const tombstones = getFavoriteTombstones(pid);
      const timestamps = mergeFavoriteTimestampMaps(getFavoriteTimestamps(pid), null);
      const types = buildFavoriteTypeMap(currentIds, pid);
      const allProfiles = collectAllProfileFavoriteIds(pid, currentIds);
      // Doc real (legado users/ incluso); nenhum doc = não cria sombra.
      const userRef = await resolveUserDocRef(user.uid);
      if (!userRef || auth.currentUser?.uid !== capturedUid) return;
      if (pid === DEFAULT_PROFILE_ID) {
        await setDoc(userRef, {
          favoritos: currentIds,
          favoritosRemovidos: tombstones,
          favoritosTimestamps: timestamps,
          favoritosTipos: types,
          favoritosTodosPerfis: allProfiles,
        }, { merge: true });
      } else {
        // Merge profundo: preserva os favoritos dos outros perfis e o
        // campo legado `favoritos` (perfil principal/cliente antigo).
        await setDoc(userRef, {
          favoritosPorPerfil: { [pid]: currentIds },
          favoritosRemovidosPorPerfil: { [pid]: tombstones },
          favoritosTimestampsPorPerfil: { [pid]: timestamps },
          favoritosTiposPorPerfil: { [pid]: types },
          favoritosTodosPerfis: allProfiles,
        }, { merge: true });
      }
      noteFirestoreSuccess();
    } catch (e) {
      noteFirestoreError(e);
      console.warn("[Firestore Sync] Falha ao sincronizar favoritos:", e);
    }
  }, 5000);
  syncTimeouts.set(pid, timer);
}

export async function fetchFavoritesFromCloud(): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  if (firestoreQuotaBackoffRemainingMs() > 0) return;
  const capturedUid = user.uid;

  try {
    const snap = await fetchUserDocShared(user.uid);
    // Conta trocou durante o fetch: não mescla favoritos da anterior.
    if (auth.currentUser?.uid !== capturedUid) return;
    if (snap.exists && snap.data) {
      const data = snap.data;
      const activeProfileId = readActiveProfileId();
      const sameIdSet = (a: number[], b: unknown) => {
        if (!Array.isArray(b)) return false;
        const setA = new Set(a.map(Number));
        const setB = new Set(b.map(Number));
        return setA.size === setB.size && [...setA].every((id) => setB.has(id));
      };
      const mergeRemote = (
        pid: string,
        remoteFavorites: unknown,
        remoteTombstones: unknown,
        remoteTimestamps: unknown,
        remoteTypes?: unknown,
      ) => {
        const hasRemote = Array.isArray(remoteFavorites)
          || (remoteTombstones && typeof remoteTombstones === "object")
          || (remoteTimestamps && typeof remoteTimestamps === "object")
          || (remoteTypes && typeof remoteTypes === "object");
        if (!hasRemote) return;
        const local = getFavoriteIds(pid);
        const tombstones = mergeFavoriteTimestampMaps(
          getFavoriteTombstones(pid),
          remoteTombstones as Record<string, unknown>,
        );
        const timestamps = mergeFavoriteTimestampMaps(
          getFavoriteTimestamps(pid),
          remoteTimestamps as Record<string, unknown>,
        );
        // União filtrada por tombstone: removido não ressuscita da
        // lista velha; re-favoritado depois da remoção volta.
        const merged = mergeFavoriteIdsWithTombstones(local, remoteFavorites, tombstones, timestamps);
        saveFavoriteTombstones(tombstones, pid);
        saveFavoriteTimestamps(timestamps, pid);
        // Tipo da nuvem importa de verdade: sem ele o favorito série
        // homônimo de filme nunca era importado como série.
        saveStoredFavoriteTypes(
          mergeFavoriteTypes(getStoredFavoriteTypes(pid), remoteTypes),
          pid,
        );
        // Empurra de volta quando o merge difere da nuvem (tombstone
        // local mais novo, id removido ainda na lista remota): sem
        // isso o próximo aparelho ressuscitava o removido. Qualquer
        // perfil, não só o ativo — o merge já é a verdade unida.
        const differsFromRemote = !sameIdSet(merged, remoteFavorites)
          || JSON.stringify(tombstones) !== JSON.stringify(
            mergeFavoriteTimestampMaps(null, remoteTombstones as Record<string, unknown>),
          );
        saveFavoriteIds(merged, pid, { sync: differsFromRemote });
      };
      mergeRemote(
        DEFAULT_PROFILE_ID,
        data.favoritos || data.favorites,
        data.favoritosRemovidos,
        data.favoritosTimestamps,
        data.favoritosTipos,
      );
      const byProfile = data.favoritosPorPerfil || {};
      const tombByProfile = data.favoritosRemovidosPorPerfil || {};
      const tsByProfile = data.favoritosTimestampsPorPerfil || {};
      const typesByProfile = data.favoritosTiposPorPerfil || {};
      const profileIds = new Set([
        ...Object.keys(byProfile),
        ...Object.keys(tombByProfile),
        ...Object.keys(tsByProfile),
        ...Object.keys(typesByProfile),
      ]);
      for (const rawPid of profileIds) {
        const pid = sanitizeProfileId(rawPid);
        if (pid === DEFAULT_PROFILE_ID) continue;
        mergeRemote(pid, byProfile[rawPid], tombByProfile[rawPid], tsByProfile[rawPid], typesByProfile[rawPid]);
      }
      // Volta o cache para o perfil ativo (mergeRemote passeou perfis).
      getFavoriteIds(activeProfileId);
    }
  } catch (e) {
    noteFirestoreError(e);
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
  // Tombstones são da conta: não vazam pra próxima no mesmo aparelho
  // (filtrariam os favoritos baixados da conta nova).
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && (key.startsWith(FAVORITE_TOMBSTONES_KEY) || key.startsWith(FAVORITE_TYPES_KEY))) {
        localStorage.removeItem(key);
      }
    }
  } catch {}
  // Troca de conta: superfícies relêem o escopo novo em vez de
  // segurar favoritos/agenda da conta anterior.
  try { window.dispatchEvent(new CustomEvent("playinfinity:favorites_updated")); } catch {}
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
    // Troca de tipo (homônimo): classificação/idioma/gêneros/imdb do
    // título anterior NÃO acompanham — herdar decidia o gate kids e a
    // identidade da obra nova com dado da velha.
    const previous = meta[id];
    const sameIdentity = !previous || !item.type || previous.type === item.type;
    if (!sameIdentity) meta[id] = undefined as any;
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
    const types = getStoredFavoriteTypes();
    types[id] = meta[id].type;
    saveStoredFavoriteTypes(types);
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
    const types = getStoredFavoriteTypes();
    if (types[id]) { delete types[id]; saveStoredFavoriteTypes(types); }
  } catch {}
};

// Tipo conhecido de cada favorito, separado do metadado dinâmico:
// a nuvem manda `favoritosTipos` sem título/capa — importar como meta
// criava card fantasma "Sem título" que bloqueava a resolução TMDB e
// o homônimo estático (filme) aparecia no lugar da série favoritada.
export const FAVORITE_TYPES_KEY = "playinfinity_favorite_types";
export type FavoriteTypeMap = Record<number, 'movie' | 'series'>;

export const getStoredFavoriteTypes = (
  profileId: string = readActiveProfileId(),
): FavoriteTypeMap => {
  try {
    const saved = localStorage.getItem(scopedStorageKey(FAVORITE_TYPES_KEY, profileId));
    if (saved) {
      const parsed = JSON.parse(saved);
      const out: FavoriteTypeMap = {};
      for (const [key, value] of Object.entries(parsed || {})) {
        const id = Number(key);
        if (Number.isInteger(id) && id > 0 && (value === 'movie' || value === 'series')) out[id] = value;
      }
      return out;
    }
  } catch {}
  return {};
};

export const saveStoredFavoriteTypes = (
  types: FavoriteTypeMap,
  profileId: string = readActiveProfileId(),
): void => {
  try {
    localStorage.setItem(scopedStorageKey(FAVORITE_TYPES_KEY, profileId), JSON.stringify(types));
  } catch {}
};

/** Importa tipos da nuvem: local conhecido (meta/toggle) vence o remoto. */
export function mergeFavoriteTypes(
  local: FavoriteTypeMap,
  remote: unknown,
): FavoriteTypeMap {
  const merged: FavoriteTypeMap = {};
  if (remote && typeof remote === 'object') {
    for (const [key, value] of Object.entries(remote as Record<string, unknown>)) {
      const id = Number(key);
      if (Number.isInteger(id) && id > 0 && (value === 'movie' || value === 'series')) merged[id] = value;
    }
  }
  return { ...merged, ...(local || {}) };
}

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
    // Tombstone da remoção: sem ele o merge com a lista velha de outro
    // aparelho/nuvem ressuscitava o favorito removido.
    const tombstones = getFavoriteTombstones(profileId);
    tombstones[itemId] = Date.now();
    saveFavoriteTombstones(tombstones, profileId);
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
    const storedTypes = getStoredFavoriteTypes();
    const knownType = known?.type || storedTypes[Number(itemId)]
      || (tmdbId ? storedTypes[Number(tmdbId)] : undefined);
    // Tipo conhecido de outro tipo = o favorito é do homônimo numérico.
    if (knownType && knownType !== type) return false;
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
  const storedTypes = getStoredFavoriteTypes();
  const idsNum = ids.map(Number).filter(n => Number.isFinite(n) && n > 0);

  return idsNum
    .map(id => {
      const staticItem = allItems.find(i => i.id === Number(id) || Number(i.tmdbId) === Number(id));
      const dynamicItem = dynamicMeta[Number(id)];
      // Favorito dinâmico de outro tipo vence o estático homônimo: era o
      // título que o usuário favoritou, não o filme/série de mesmo id.
      if (dynamicItem && staticItem && dynamicItem.type !== staticItem.type) return dynamicItem;
      // Tipo conhecido (nuvem/toggle) difere do estático homônimo e
      // não há meta dinâmico: não exibe a obra errada — resolve no TMDB.
      if (staticItem && storedTypes[Number(id)] && storedTypes[Number(id)] !== staticItem.type) return null;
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
      const knownType = knownMeta?.type || getStoredFavoriteTypes()[id];
      if (id === 1101412 || knownType === 'movie') {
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

      if (knownType !== 'series') {
        try {
          const movie = await getDetails(id, 'movie');
          if (movie && movie.id === id) {
            const item = buildCatalogItemFromTmdb(movie, 'movie');
            tmdbFavoriteCache.set(id, item);
            saveDynamicFavoriteMeta(item);
            return item;
          }
        } catch { /* não resolvível via TMDB */ }
      }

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
        type: knownType || 'series',
        genres: [],
        synopsis: "Sincronizando detalhes do título...",
        duration: knownType === 'movie' ? "Filme" : "Série",
        playerUrl: knownType === 'movie'
          ? `https://v1.watchplay.shop/movie/${id}`
          : `https://v1.watchplay.shop/tvshow/${id}/1/1`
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

/**
 * Agenda nasce do TMDB (next/last_episode_to_air), mas o app inteiro
 * (detalhes/player/histórico) usa a numeração da FONTE. Série cuja
 * fonte numera por partes (Black Clover: TMDB T2 = fonte T5) tinha a
 * notificação anunciando "T2E13" e a confirmação de fonte checando o
 * T2E13 antigo do catálogo. Remapeia ANTES de verificar/exibir/abrir;
 * confirmação gravada na numeração errada não atravessa.
 */
export function remapScheduleEpisodeToSource(ep: SeriesScheduleEpisode): SeriesScheduleEpisode {
  const mapped = mapTmdbEpisodeToSource(ep.tmdbId || ep.seriesId, ep.seasonNumber, ep.episodeNumber);
  if (mapped.season === ep.seasonNumber && mapped.episode === ep.episodeNumber) return ep;
  return {
    ...ep,
    id: `tmdb-${ep.seriesId}-${mapped.season}-${mapped.episode}`,
    seasonNumber: mapped.season,
    episodeNumber: mapped.episode,
    episodeTitle: String(ep.episodeTitle || "").replace(
      /^T\d+:E\d+/,
      `T${mapped.season}:E${mapped.episode}`,
    ),
    playerUrl: ep.playerUrl
      ? ep.playerUrl.replace(/(\/tvshow\/\d+\/)\d+\/\d+/, `$1${mapped.season}/${mapped.episode}`)
      : ep.playerUrl,
    sourceConfirmed: undefined,
    audio: undefined,
  };
}

/**
 * Confirma fonte de cada episódio JÁ LANÇADO da agenda na mesma
 * evidência do catálogo/seletor (check-playable-batch com o episódio
 * alvo). Um pedido por episódio: a resposta do batch funde itens da
 * mesma série, e T2E3 com fonte não pode confirmar o T2E4 sem fonte.
 * Falha de rede = inconclusivo (null), nunca ausência nem confirmação.
 */
async function verifyReleasedEpisodeSources(
  episodes: SeriesScheduleEpisode[],
  todayStr: string,
): Promise<SeriesScheduleEpisode[]> {
  const targets = episodes.filter((ep) => isReleasedScheduleEpisode(ep, todayStr));
  if (targets.length === 0) return episodes;
  const verdicts = new Map<string, SourceVerdict | null>();
  let cursor = 0;
  await Promise.all([0, 1, 2, 3].map(async () => {
    while (cursor < targets.length) {
      const ep = targets[cursor++];
      const tmdbId = Number(ep.tmdbId || ep.seriesId);
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        const res = await fetch(`${getApiBaseUrl()}/api/check-playable-batch`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            // Estrito: só o episódio exato confirma/dá áudio — temporada
            // listada ou sonda do E1 não anunciam episódio sem fonte.
            exactEpisode: true,
            items: [{
              id: tmdbId,
              type: "tv",
              name: ep.seriesTitle,
              season: ep.seasonNumber,
              episode: ep.episodeNumber,
            }],
          }),
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));
        if (!res.ok) { verdicts.set(ep.id, null); continue; }
        const data = await res.json();
        const item = Array.isArray(data?.items)
          ? data.items.find((i: any) => Number(i?.id) === tmdbId && i?.type === "tv"
              && (i?.season === undefined || Number(i.season) === ep.seasonNumber)
              && (i?.episode === undefined || Number(i.episode) === ep.episodeNumber))
          : null;
        // playableSeriesIds só como fallback de servidor antigo sem
        // `items`: com items, ausência do episódio exato é ausência.
        const playable = Boolean(item)
          || (!Array.isArray(data?.items)
            && Array.isArray(data?.playableSeriesIds) && data.playableSeriesIds.includes(tmdbId));
        const audio: EpisodeAudio = item?.audio === "dub" || item?.audio === "sub" ? item.audio : null;
        verdicts.set(ep.id, { playable, audio: playable ? audio : null });
      } catch {
        verdicts.set(ep.id, null);
      }
    }
  }));
  return applySourceVerdicts(episodes, verdicts, todayStr);
}

/** Mescla agenda nova com entradas preservadas das séries que falharam. */
export function mergePreservedSchedule(
  fresh: SeriesScheduleEpisode[],
  cached: SeriesScheduleEpisode[],
  failedIds: Set<number>,
): SeriesScheduleEpisode[] {
  if (!failedIds.size) return fresh;
  const freshIds = new Set(fresh.map((ep) => ep.id));
  const preserved = (cached || []).filter((ep) =>
    (failedIds.has(Number(ep.seriesId)) || (ep.tmdbId ? failedIds.has(Number(ep.tmdbId)) : false))
    && !freshIds.has(ep.id));
  return [...fresh, ...preserved];
}

function readCachedScheduleEpisodes(favoriteIds: number[]): SeriesScheduleEpisode[] {
  try {
    const raw = localStorage.getItem("playinfinity_schedule_cache_v3");
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!parsed || !Array.isArray(parsed.episodes)) return [];
    // Mesmo escopo (perfil+ids, uid compatível), validade estendida:
    // preservar em falha transitória não pode ressuscitar agenda de
    // outro escopo nem viver para sempre (teto de 7 dias).
    const age = Date.now() - (Number(parsed.savedAt) || 0);
    if (!(age >= 0 && age < 7 * 24 * 60 * 60 * 1000)) return [];
    const [cachedUid, cachedProfile, cachedIds] = String(parsed.signature || "").split("|");
    const [uid, profile, ids] = scheduleCacheSignature(favoriteIds).split("|");
    if (cachedProfile !== profile || cachedIds !== ids) return [];
    if (cachedUid !== uid && cachedUid !== "guest" && uid !== "guest") return [];
    return parsed.episodes;
  } catch { return []; }
}

// Busca do cronograma dinâmico e status oficial via TMDB para as séries seguidas
export const fetchDynamicScheduleForFavorites = async (favoriteIds: number[]): Promise<SeriesScheduleEpisode[]> => {
  const allCatalog = getAllCatalogItems();
  const idsToFetch = Array.from(new Set(favoriteIds));
  const todayStr = localDateString();

  const results: SeriesScheduleEpisode[] = [];
  const failedIds = new Set<number>();

  await Promise.all(
    idsToFetch.map(async (id) => {
      try {
        const localItem = allCatalog.find(i => i.id === id || i.tmdbId === id);
        if (localItem && localItem.type === 'movie') return;

        const dynamicMeta = getStoredDynamicFavoritesMeta()[id];
        if (dynamicMeta && dynamicMeta.type === 'movie') return;
        if (getStoredFavoriteTypes()[id] === 'movie') return;

        // ID fantasma 1101412 (A Queda 2 - filme) nunca deve ser buscado como série
        if (id === 1101412 || Number(localItem?.tmdbId) === 1101412 || Number(dynamicMeta?.tmdbId) === 1101412) return;

        const tmdbId = localItem?.tmdbId || id;
        const data = await getDetails(Number(tmdbId), 'tv') as any;
        // Falha TMDB não apaga a agenda da série: preserva o cache.
        if (!data || !data.id) { failedIds.add(id); failedIds.add(Number(tmdbId)); return; }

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
            certification: extractTmdbCertification(data) || dynamicMeta?.certification || (localItem as any)?.certification,
            adult: data.adult === true,
            original_language: data.original_language || dynamicMeta?.original_language,
            genre_ids: (data.genres || []).map((g: any) => g.id).filter(Boolean),
            isAnime: Boolean(dynamicMeta?.isAnime || (localItem as any)?.isAnime),
            isDorama: Boolean(dynamicMeta?.isDorama || (localItem as any)?.isDorama),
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
              certification: extractTmdbCertification(data) || dynamicMeta?.certification || (localItem as any)?.certification,
              adult: data.adult === true,
              original_language: data.original_language || dynamicMeta?.original_language,
              genre_ids: (data.genres || []).map((g: any) => g.id).filter(Boolean),
              isAnime: Boolean(dynamicMeta?.isAnime || (localItem as any)?.isAnime),
              isDorama: Boolean(dynamicMeta?.isDorama || (localItem as any)?.isDorama),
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
            certification: extractTmdbCertification(data) || dynamicMeta?.certification || (localItem as any)?.certification,
            adult: data.adult === true,
            original_language: data.original_language || dynamicMeta?.original_language,
            genre_ids: (data.genres || []).map((g: any) => g.id).filter(Boolean),
            isAnime: Boolean(dynamicMeta?.isAnime || (localItem as any)?.isAnime),
            isDorama: Boolean(dynamicMeta?.isDorama || (localItem as any)?.isDorama),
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
        failedIds.add(id);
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

  // Lançamento no TMDB não é fonte: episódio lançado só entra no
  // sino/calendário de hoje com fonte confirmada (bug Sweetpea T2).
  // Séries que falharam mantêm as entradas anteriores (não grava
  // agenda vazia por 6h por uma falha transitória do TMDB).
  const withPreserved = mergePreservedSchedule(
    results.map(remapScheduleEpisodeToSource),
    readCachedScheduleEpisodes(favoriteIds).map(remapScheduleEpisodeToSource),
    failedIds,
  );
  const verified = await verifyReleasedEpisodeSources(withPreserved, todayStr);

  return verified.sort((a, b) => {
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
        dynamicList.forEach(rawEp => {
          // Cache antigo pode ter episódio na numeração do TMDB
          // (Black Clover "T2E13" confirmado no episódio antigo):
          // remapeia e descarta a confirmação da numeração errada.
          const ep = remapScheduleEpisodeToSource(rawEp);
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
