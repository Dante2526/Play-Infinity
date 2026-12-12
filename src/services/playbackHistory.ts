import { getAllCatalogItems } from "./favorites";
import { getDetails } from "./tmdb";
import { db, auth } from "./firebase";
import { doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
const CHAIR_PHOTO_ID = "photo-1489599849927-2ee91cede3ba";

/**
 * Remove sufixos de episódios/temporadas que tenham sido concatenados acidentalmente ao título da série.
 * Exemplo: "Lupin - T4:E1 Capítulo 1" -> "Lupin"
 */
export function stripSeriesEpisodeSuffix(title?: string): string {
  if (!title || typeof title !== "string") return "";
  return title
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|Season\s*\d+|\d+ª\s*Temp(?:orada)?|Epis[óo]dio\s*\d+|Ep\.?\s*\d+).*$/i, "")
    .trim();
}

export function isInvalidOrChairPhoto(url?: string): boolean {
  if (!url || typeof url !== "string") return true;
  return url.includes(CHAIR_PHOTO_ID);
}

function normalizeTitle(t?: string): string {
  if (!t) return "";
  return t
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveMediaCovers(item: {
  id: string | number;
  tmdbId?: number;
  title?: string;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
}): { imageUrl?: string; backdropUrl?: string; posterUrl?: string } {
  let img = !isInvalidOrChairPhoto(item.imageUrl) ? item.imageUrl : undefined;
  let backdrop = !isInvalidOrChairPhoto(item.backdropUrl) ? item.backdropUrl : undefined;
  let poster = !isInvalidOrChairPhoto(item.posterUrl) ? item.posterUrl : undefined;

  // Se estiver faltando backdrop ou imagem de capa, resolve via catálogo global
  if (!img || !backdrop || !poster) {
    try {
      const catalog = getAllCatalogItems();
      const numId = Number(item.id);
      const numTmdb = item.tmdbId ? Number(item.tmdbId) : undefined;
      const normalizedItemTitle = normalizeTitle(item.title);

      // 1. Prioridade máxima: correspondência exata por ID numérico ou TMDB ID
      let found = catalog.find(c => 
        (numId && c.id === numId) ||
        (numTmdb && (c.tmdbId === numTmdb || c.id === numTmdb))
      );

      // 2. Segunda prioridade: correspondência exata de título normalizado
      if (!found && normalizedItemTitle) {
        found = catalog.find(c => normalizeTitle(c.title) === normalizedItemTitle);
      }

      // 3. Terceira prioridade: se houver sufixos de áudio ("Dublado", "Legendado"),
      // compara apenas se o título base for estritamente idêntico (evita colisões como "Alien" vs "Aliens")
      if (!found && normalizedItemTitle) {
        const cleanBase = normalizedItemTitle.replace(/\b(dublado|legendado|dual|audio|completo)\b/g, "").trim();
        if (cleanBase.length >= 3) {
          found = catalog.find(c => {
            const cBase = normalizeTitle(c.title).replace(/\b(dublado|legendado|dual|audio|completo)\b/g, "").trim();
            return cBase === cleanBase;
          });
        }
      }

      if (found) {
        if (!backdrop && !isInvalidOrChairPhoto(found.backdropUrl)) {
          backdrop = found.backdropUrl;
        }
        if (!poster && !isInvalidOrChairPhoto(found.posterUrl)) {
          poster = found.posterUrl;
        }
        if (!img) {
          img = backdrop || poster || found.imageUrl;
        }
      }
    } catch(e){console.warn("Silenced error:", e);}
  }

  if (!img) {
    img = backdrop || poster;
  }
  if (!backdrop && img) {
    backdrop = img;
  }
  if (!poster && img) {
    poster = img;
  }

  return { imageUrl: img, backdropUrl: backdrop, posterUrl: poster };
}

export interface PlaybackHistoryItem {
  id: string | number;
  tmdbId?: number;
  imdbId?: string;
  title: string;
  type: 'movie' | 'series';
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  currentTime: number;
  duration: number;
  progressPercent: number;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  playerUrl?: string;
  quality?: string;
  isCam?: boolean;
  isAnime?: boolean;
  serverKey?: string;
  /** Episódio finalizado (≥96%): marcador de concluído, sem resume nos créditos. */
  completed?: boolean;
  updatedAt: number;
}

/** Identidade do conteúdo em reprodução, para não salvar progresso de um
 *  episódio/título no registro de outro após troca rápida. */
export function playbackIdentityKey(
  mediaId: string | number | null | undefined,
  season?: number | null,
  episode?: number | null,
): string {
  return `${mediaId ?? ''}:${season ?? ''}:${episode ?? ''}`;
}

export function shouldSaveProgressForIdentity(
  statusIdentity: string | null | undefined,
  currentIdentity: string,
): boolean {
  return !!statusIdentity && statusIdentity === currentIdentity;
}

/** Sync agendado só pode escrever na conta que o agendou. */
export function shouldSyncForUid(
  capturedUid: string | null | undefined,
  currentUid: string | null | undefined,
): boolean {
  return !!capturedUid && capturedUid === currentUid;
}

/** Merge de tombstones: por chave vale o MAIOR timestamp (remoção mais
 *  recente vence), nunca o spread que deixava a nuvem sobrescrever uma
 *  remoção local mais nova com um valor antigo. */
export function mergeDeletedStores(
  local: Record<string, number>,
  remote: Record<string, number>,
): Record<string, number> {
  const merged: Record<string, number> = { ...local };
  for (const [key, ts] of Object.entries(remote || {})) {
    const value = Number(ts) || 0;
    if (value > (merged[key] || 0)) merged[key] = value;
  }
  return merged;
}

/** Poda o store para os `maxItems` mais recentes, devolvendo os podados
 *  para o chamador registrar tombstone (senão o merge com a nuvem
 *  ressuscita item podado). */
export function pruneHistoryStore(
  store: Record<string, PlaybackHistoryItem>,
  maxItems: number,
): { store: Record<string, PlaybackHistoryItem>; pruned: PlaybackHistoryItem[] } {
  const entries = Object.entries(store);
  if (entries.length <= maxItems) return { store, pruned: [] };
  entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  const kept: Record<string, PlaybackHistoryItem> = {};
  const pruned: PlaybackHistoryItem[] = [];
  entries.forEach(([key, item], index) => {
    if (index < maxItems) kept[key] = item;
    else pruned.push(item);
  });
  return { store: kept, pruned };
}

const STORAGE_KEY = "playinfinity_playback_history";
const DELETED_STORAGE_KEY = "playinfinity_deleted_history";
const MAX_HISTORY_ITEMS = 25;
const GHOST_HISTORY_IDS = new Set(['1101412']);

let cachedDeletedRaw: string | null | undefined = undefined;
let cachedDeletedStore: Record<string, number> = {};
let cachedHistoryRaw: string | null | undefined = undefined;
let cachedHistoryStore: Record<string, PlaybackHistoryItem> = {};

function normalizeHistoryMediaType(type?: string): 'movie' | 'series' {
  const normalized = typeof type === 'string' ? type.trim().toLowerCase() : '';
  return normalized === 'series' || normalized === 'tv' ? 'series' : 'movie';
}

function getDeletedStore(): Record<string, number> {
  try {
    const raw = localStorage.getItem(DELETED_STORAGE_KEY);
    if (raw === cachedDeletedRaw) return cachedDeletedStore;
    const parsed = raw ? JSON.parse(raw) : {};
    cachedDeletedRaw = raw;
    cachedDeletedStore = parsed && typeof parsed === 'object' ? parsed : {};
    return cachedDeletedStore;
  } catch {
    cachedDeletedRaw = undefined;
    cachedDeletedStore = {};
    return {};
  }
}

function saveDeletedStore(store: Record<string, number>) {
  try {
    const serialized = JSON.stringify(store);
    localStorage.setItem(DELETED_STORAGE_KEY, serialized);
    cachedDeletedRaw = serialized;
    cachedDeletedStore = store;
  } catch (e) {
    console.warn("Erro ao salvar itens removidos do historico:", e);
  }
}

function makeDeletedKey(id: string | number, type?: 'movie' | 'series'): string {
  return type ? `${normalizeHistoryMediaType(type)}:${String(id)}` : String(id);
}

function markAsDeletedLocally(id: string | number, type?: 'movie' | 'series') {
  const store = { ...getDeletedStore() };
  const key = makeDeletedKey(id, type);
  store[key] = Date.now();
  // Mantém apenas os últimos 50 registros de remoção
  const entries = Object.entries(store);
  if (entries.length > 50) {
    entries.sort((a, b) => b[1] - a[1]);
    const pruned: Record<string, number> = {};
    for (let i = 0; i < 50; i++) {
      pruned[entries[i][0]] = entries[i][1];
    }
    saveDeletedStore(pruned);
    return pruned;
  }
  saveDeletedStore(store);
  return store;
}

function unmarkAsDeletedLocally(id: string | number, type?: 'movie' | 'series') {
  const current = getDeletedStore();
  const typedKey = makeDeletedKey(id, type);
  const legacyKey = String(id);
  if (current[typedKey] || current[legacyKey]) {
    const store = { ...current };
    delete store[typedKey];
    if (!type) {
      delete store[legacyKey];
    } else if (store[legacyKey]) {
      // Remove tombstone legado genérico apenas para permitir reassistir item antes da migração
      delete store[legacyKey];
    }
    saveDeletedStore(store);
  }
}

function makeHistoryKey(id: string | number, type: 'movie' | 'series' = 'movie', _season?: number, _episode?: number): string {
  return `${normalizeHistoryMediaType(type)}:${String(id)}`;
}

function getStore(): Record<string, PlaybackHistoryItem> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedHistoryRaw = raw;
      cachedHistoryStore = {};
      return cachedHistoryStore;
    }
    if (raw === cachedHistoryRaw) return cachedHistoryStore;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      cachedHistoryRaw = raw;
      cachedHistoryStore = {};
      return cachedHistoryStore;
    }

    // Purgar IDs fantasmas conhecidos (ex: 1101412) do store local
    let hasGhost = false;
    for (const key of Object.keys(parsed)) {
      const it = parsed[key];
      if (it && (GHOST_HISTORY_IDS.has(String(it.id)) || GHOST_HISTORY_IDS.has(String(it.tmdbId)))) {
        delete parsed[key];
        hasGhost = true;
      }
    }
    if (hasGhost) {
      try {
        const serialized = JSON.stringify(parsed);
        localStorage.setItem(STORAGE_KEY, serialized);
        cachedHistoryRaw = serialized;
        cachedHistoryStore = parsed;
        return cachedHistoryStore;
      } catch {}
    }
    cachedHistoryRaw = raw;
    cachedHistoryStore = parsed;
    return cachedHistoryStore;
  } catch {
    cachedHistoryRaw = undefined;
    cachedHistoryStore = {};
    return {};
  }
}

// Timer para evitar spam de writes no Firestore (Debounce de 10s)
let syncTimeout: any = null;
// Conta que agendou o sync pendente: trocar de conta dentro do debounce
// NÃO pode gravar o histórico da conta A no documento da conta B.
let pendingSyncUid: string | null = null;

/** Remove campos undefined/null recursivamente — Firestore rejeita undefined */
function sanitizeForFirestore(obj: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeForFirestore(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function syncStoreToCloud(store: Record<string, PlaybackHistoryItem>) {
  if (syncTimeout) clearTimeout(syncTimeout);
  const capturedUid = auth.currentUser?.uid || null;
  pendingSyncUid = capturedUid;

  syncTimeout = setTimeout(async () => {
    syncTimeout = null;
    pendingSyncUid = null;
    const user = auth.currentUser;
    // Conta trocou (ou deslogou) dentro do debounce: aborta em vez de
    // escrever o histórico capturado na conta errada.
    if (!user || !shouldSyncForUid(capturedUid, user.uid)) return;

    try {
      const userRef = doc(db, "usuarios", user.uid);
      const deletedStore = getDeletedStore();
      await updateDoc(userRef, { 
        historicoReproducao: sanitizeForFirestore(store as unknown as Record<string, any>),
        historicoRemovido: deletedStore
      });
    } catch (e: any) {
      if (e.code === 'not-found' && shouldSyncForUid(capturedUid, auth.currentUser?.uid)) {
        try {
          const userRef = doc(db, "usuarios", user.uid);
          const deletedStore = getDeletedStore();
          await setDoc(userRef, {
            historicoReproducao: sanitizeForFirestore(store as unknown as Record<string, any>),
            historicoRemovido: deletedStore
          }, { mergeFields: ["historicoReproducao", "historicoRemovido"] });
        } catch (setErr) {
          console.warn("[Firestore Sync] Falha ao criar documento inicial de histórico:", setErr);
        }
      } else {
        console.warn("[Firestore Sync] Falha ao sincronizar histórico:", e);
      }
    }
  }, 10000);
}

/** Sincronização imediata (sem debounce) usada em remoções manuais ou finalização */
async function syncStoreToCloudImmediate(store: Record<string, PlaybackHistoryItem>, deletedMap?: Record<string, number>) {
  if (syncTimeout) {
    clearTimeout(syncTimeout);
    syncTimeout = null;
  }
  pendingSyncUid = null;
  const user = auth.currentUser;
  if (!user) return;
  const capturedUid = user.uid;

  const deletedStore = deletedMap || getDeletedStore();
  const payload = {
    historicoReproducao: sanitizeForFirestore(store as unknown as Record<string, any>),
    historicoRemovido: deletedStore
  };
  try {
    const userRef = doc(db, "usuarios", user.uid);
    await updateDoc(userRef, payload);
  } catch (e: any) {
    if (e.code === 'not-found' && shouldSyncForUid(capturedUid, auth.currentUser?.uid)) {
      try {
        const userRef = doc(db, "usuarios", user.uid);
        await setDoc(userRef, payload, { mergeFields: ["historicoReproducao", "historicoRemovido"] });
      } catch {}
    } else if (e.code !== 'not-found') {
      console.warn("[Firestore Sync Immediate] Falha:", e);
    }
  }
  if (!shouldSyncForUid(capturedUid, auth.currentUser?.uid)) return;
  // Também limpa a coleção legada "users" se existir, evitando ressurreição em fetchHistoryFromCloud
  updateDoc(doc(db, "users", user.uid), payload).catch(() => {});
}

/** Descarta o debounce e envia o histórico pendente para o Firebase imediatamente. */
function flushPendingHistorySync(): void {
  if (!syncTimeout) return;
  clearTimeout(syncTimeout);
  syncTimeout = null;
  const capturedUid = pendingSyncUid;
  pendingSyncUid = null;

  const user = auth.currentUser;
  // Flush só vale para a conta que agendou; conta nova não recebe o
  // histórico local acumulado na conta anterior.
  if (!user || !shouldSyncForUid(capturedUid, user.uid)) return;

  const store = getStore();
  const deletedStore = getDeletedStore();
  const userRef = doc(db, "usuarios", user.uid);
  updateDoc(userRef, { 
    historicoReproducao: sanitizeForFirestore(store as unknown as Record<string, any>),
    historicoRemovido: deletedStore
  })
    .catch((e: any) => {
      if (e.code === 'not-found' && shouldSyncForUid(capturedUid, auth.currentUser?.uid)) {
        return setDoc(doc(db, "usuarios", user.uid), {
          historicoReproducao: sanitizeForFirestore(store as unknown as Record<string, any>),
          historicoRemovido: deletedStore 
        }, { mergeFields: ["historicoReproducao", "historicoRemovido"] })
          .catch(() => {});
      }
      console.warn("[Firestore Sync] Falha no flush do histórico:", e);
    });
}

// Garante que o progresso final chegue ao Firebase mesmo se o usuário fechar
// o app/tab dentro dos 10s do debounce (paradigma "parou no PC, continua no celular").
if (typeof window !== "undefined") {
  const doFlush = () => flushPendingHistorySync();
  window.addEventListener("pagehide", doFlush);
  window.addEventListener("beforeunload", doFlush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") doFlush();
  });
}

export async function fetchHistoryFromCloud(): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  const capturedUid = user.uid;
  // Fetch lento + troca de conta: o histórico da conta anterior não pode
  // entrar no localStorage (nem ser re-sincronizado na conta nova).
  const stillSameUser = () => shouldSyncForUid(capturedUid, auth.currentUser?.uid);

  try {
    let snap = await getDoc(doc(db, "usuarios", user.uid));
    if (!stillSameUser()) return;
    if (!snap.exists()) {
      snap = await getDoc(doc(db, "users", user.uid));
      if (!stillSameUser()) return;
    }
    if (snap.exists()) {
      const data = snap.data();
      const remoteHistory = data.historicoReproducao || data.playbackHistory;
      const remoteDeleted: Record<string, number> = data.historicoRemovido || {};
      
      // Unifica tombstone de remoção local com nuvem (maior timestamp vence)
      const localDeleted = getDeletedStore();
      const mergedDeleted: Record<string, number> = mergeDeletedStores(localDeleted, remoteDeleted);
      saveDeletedStore(mergedDeleted);

      if (remoteHistory) {
        const localRaw = getStore();
        const local: Record<string, PlaybackHistoryItem> = {};
        for (const item of Object.values(localRaw)) {
          if (!item || !item.id) continue;
          const k = makeHistoryKey(item.id, normalizeHistoryMediaType(item.type || item.mediaType));
          if (!local[k] || (item.updatedAt || 0) >= (local[k].updatedAt || 0)) {
            local[k] = item;
          }
        }
        const remoteList: PlaybackHistoryItem[] = Array.isArray(remoteHistory)
          ? (remoteHistory as PlaybackHistoryItem[])
          : Object.values(remoteHistory as Record<string, PlaybackHistoryItem>);
        const remoteMap: Record<string, PlaybackHistoryItem> = {};
        for (const item of remoteList) {
          if (!item || !item.id) continue;
          const k = makeHistoryKey(item.id, normalizeHistoryMediaType(item.type || item.mediaType));
          if (!remoteMap[k] || (item.updatedAt || 0) >= (remoteMap[k].updatedAt || 0)) {
            remoteMap[k] = item;
          }
        }

        const merged: Record<string, PlaybackHistoryItem> = {};
        const allKeys = new Set([...Object.keys(local), ...Object.keys(remoteMap)]);

        let purgedGhostFromCloud = false;
        let filteredRemoteByTombstone = false;
        for (const key of allKeys) {
          const a = local[key];
          const b = remoteMap[key];
          const item = (b && (!a || (b.updatedAt || 0) >= (a.updatedAt || 0))) ? b : a;
          if (!item) continue;

          // Se for o ID fantasma 1101412, remove da nuvem permanentemente
          if (GHOST_HISTORY_IDS.has(String(item.id)) || GHOST_HISTORY_IDS.has(String(item.tmdbId))) {
            mergedDeleted[String(item.id)] = Date.now();
            purgedGhostFromCloud = true;
            continue;
          }

          // Se o item foi removido pelo usuário (em qualquer dispositivo) e não foi reassistido depois, ignora!
          const itemType = normalizeHistoryMediaType(item.type || item.mediaType);
          const deletedCandidates = [
            mergedDeleted[makeDeletedKey(item.id, itemType)] || 0,
            mergedDeleted[String(item.id)] || 0,
            mergedDeleted[makeDeletedKey(item.id, itemType === 'series' ? 'movie' : 'series')] || 0,
          ];
          if (item.tmdbId !== undefined && item.tmdbId !== null) {
            deletedCandidates.push(
              mergedDeleted[makeDeletedKey(item.tmdbId, itemType)] || 0,
              mergedDeleted[String(item.tmdbId)] || 0,
              mergedDeleted[makeDeletedKey(item.tmdbId, itemType === 'series' ? 'movie' : 'series')] || 0
            );
          }
          const deletedAt = Math.max(...deletedCandidates);
          if (deletedAt > 0 && deletedAt >= (item.updatedAt || 0)) {
            if (b) filteredRemoteByTombstone = true;
            continue;
          }

          merged[key] = item;
        }

        if (!stillSameUser()) return;

        // Merge também respeita o teto: podado ganha tombstone, senão o
        // próximo merge com a nuvem ressuscita o item além do limite.
        const { store: finalMerged, pruned } = pruneHistoryStore(merged, MAX_HISTORY_ITEMS);
        for (const item of pruned) {
          const itemType = normalizeHistoryMediaType(item.type || item.mediaType);
          const key = makeDeletedKey(item.id, itemType);
          mergedDeleted[key] = Math.max(mergedDeleted[key] || 0, Date.now());
          if (item.tmdbId !== undefined && item.tmdbId !== null) {
            const tmdbKey = makeDeletedKey(item.tmdbId, itemType);
            mergedDeleted[tmdbKey] = Math.max(mergedDeleted[tmdbKey] || 0, Date.now());
          }
        }

        if (purgedGhostFromCloud || filteredRemoteByTombstone || pruned.length > 0) {
          saveDeletedStore(mergedDeleted);
          syncStoreToCloudImmediate(finalMerged, mergedDeleted);
        }

        try {
          const serialized = JSON.stringify(finalMerged);
          localStorage.setItem(STORAGE_KEY, serialized);
          cachedHistoryRaw = serialized;
          cachedHistoryStore = finalMerged;
          window.dispatchEvent(new CustomEvent("playinfinity:history_updated", { detail: finalMerged }));
        } catch (e) {
          console.error("Erro ao aplicar historico mesclado:", e);
        }
      }
    }
  } catch (e) {
    console.warn("[Firestore Fetch] Erro ao baixar histórico:", e);
  }
}

function saveStore(store: Record<string, PlaybackHistoryItem>) {
  try {
    const serialized = JSON.stringify(store);
    localStorage.setItem(STORAGE_KEY, serialized);
    cachedHistoryRaw = serialized;
    cachedHistoryStore = store;
    window.dispatchEvent(new CustomEvent("playinfinity:history_updated", { detail: store }));
    syncStoreToCloud(store);
  } catch (e) {
    console.error("Erro ao salvar histórico de reprodução:", e);
  }
}

// Cache por temporada: "última temporada da série" não muda com frequência.
const seriesLastSeasonCache = new Map<number, Promise<{ season: number; episodeCount: number } | null>>();

/** Descobre (via TMDB) se o episódio atual é o último da série — única situação
 *  em que uma série deve sair do "Continue Assistindo" ao ser finalizada. */
function fetchSeriesFinale(tmdbId: number): Promise<{ season: number; episodeCount: number } | null> {
  if (GHOST_HISTORY_IDS.has(String(tmdbId))) return Promise.resolve(null);
  const cached = seriesLastSeasonCache.get(tmdbId);
  if (cached) return cached;

  const promise = (async (): Promise<{ season: number; episodeCount: number } | null> => {
    try {
      const data: any = await getDetails(tmdbId, 'tv');
      if (!data || !data.id) return null;
      const seasons: any[] = (data.seasons || []).filter((s: any) => Number(s.season_number) > 0);
      if (seasons.length === 0) return null;
      seasons.sort((a: any, b: any) => Number(a.season_number) - Number(b.season_number));
      const lastSeason = seasons[seasons.length - 1];
      return {
        season: Number(lastSeason.season_number),
        episodeCount: Math.max(1, Number(lastSeason.episode_count) || 1),
      };
    } catch {
      return null;
    }
  })();

  seriesLastSeasonCache.set(tmdbId, promise);
  return promise;
}

/** Remove a série do histórico/Continue Assistindo somente se o episódio finalizado
 *  for o último da última temporada (séries com várias temporadas continuam lá). */
function maybeRemoveFinishedSeries(item: { id: string | number; tmdbId?: number; season?: number; episode?: number }, key: string): void {
  const tmdbId = Number(item.tmdbId || item.id);
  const season = Number(item.season);
  const episode = Number(item.episode);
  if (!tmdbId || !season || !episode) return;

  fetchSeriesFinale(tmdbId)
    .then(finale => {
      if (!finale) return;
      if (season === finale.season && episode >= finale.episodeCount) {
        const store = { ...getStore() };
        const legacyKey = String(item.id);
        let removed = false;
        if (store[key]) {
          delete store[key];
          removed = true;
        }
        if (store[legacyKey] && normalizeHistoryMediaType(store[legacyKey].type || store[legacyKey].mediaType) === 'series') {
          delete store[legacyKey];
          removed = true;
        }
        if (removed) {
          // Tombstone: sem ele, o merge com a nuvem ressuscita a série
          // finalizada no próximo fetch.
          markAsDeletedLocally(item.id, 'series');
          if (item.tmdbId) markAsDeletedLocally(item.tmdbId, 'series');
          saveStore(store);
        }
      }
    })
    .catch(() => {});
}

/**
 * Salva ou atualiza o progresso de reprodução atual de um título
 */
export function savePlaybackProgress(item: {
  id: string | number;
  tmdbId?: number;
  imdbId?: string;
  title: string;
  type?: 'movie' | 'series';
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  currentTime: number;
  duration: number;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  playerUrl?: string;
  quality?: string;
  isCam?: boolean;
  isAnime?: boolean;
  serverKey?: string;
}): void {
  const canonicalId = item.tmdbId || item.id;
  if (!canonicalId || !item.duration || item.duration <= 0 || item.currentTime < 2) {
    return;
  }

  const effectiveType = normalizeHistoryMediaType(item.type || item.mediaType);
  const store = { ...getStore() };
  const key = makeHistoryKey(canonicalId, effectiveType, item.season, item.episode);
  const legacyKey = String(canonicalId);
  const legacyEntry = store[legacyKey];
  const legacyMatchesType =
    legacyEntry && normalizeHistoryMediaType(legacyEntry.type || legacyEntry.mediaType) === effectiveType;
  const progressPercent = Math.min(100, Math.max(0, Math.round((item.currentTime / item.duration) * 100)));

  // Conteúdo finalizado (>96%):
  // - Filmes: sai do "Continue Assistindo" com tombstone (sem ele o merge
  //   com a nuvem ressuscita o filme concluído).
  // - Séries: grava marcador de concluído (completed) em vez de descartar —
  //   descartar mantinha o progresso antigo (~90%) e o resume voltava nos
  //   créditos. Só sai da fileira se for o ÚLTIMO episódio da ÚLTIMA
  //   temporada (maybeRemoveFinishedSeries, após salvar o marcador).
  const isCompleted = progressPercent >= 96;
  if (isCompleted && effectiveType !== 'series') {
    let removed = false;
    if (store[key]) {
      delete store[key];
      removed = true;
    }
    if (legacyMatchesType) {
      delete store[legacyKey];
      removed = true;
    }
    markAsDeletedLocally(canonicalId, effectiveType);
    if (String(item.id) !== String(canonicalId)) {
      markAsDeletedLocally(item.id, effectiveType);
    }
    if (removed) {
      saveStore(store);
    } else {
      // Nada local para remover, mas o tombstone precisa subir para a
      // cópia da nuvem não ressuscitar no próximo merge.
      syncStoreToCloud(store);
    }
    return;
  }

  unmarkAsDeletedLocally(canonicalId, effectiveType);
  if (String(item.id) !== String(canonicalId)) {
    unmarkAsDeletedLocally(item.id, effectiveType);
  }
  const existing = store[key] || (legacyMatchesType ? legacyEntry : undefined);
  if (legacyMatchesType && legacyKey !== key) {
    delete store[legacyKey];
  }
  // Remove cópias irmãs (ex.: salvas antes com imdbId "tt..." ou id interno diferente do tmdbId)
  for (const existingKey of Object.keys(store)) {
    if (existingKey === key) continue;
    const entry = store[existingKey];
    if (!entry) continue;
    const entryType = normalizeHistoryMediaType(entry.type || entry.mediaType);
    if (entryType !== effectiveType) continue;
    const sameCanonical =
      (item.tmdbId && (String(entry.tmdbId) === String(item.tmdbId) || String(entry.id) === String(item.tmdbId))) ||
      (item.imdbId && entry.imdbId === item.imdbId);
    if (sameCanonical) {
      delete store[existingKey];
    }
  }
  const cleanTitle = effectiveType === 'series' ? (stripSeriesEpisodeSuffix(item.title) || item.title) : item.title;
  const resolvedCovers = resolveMediaCovers({
    id: canonicalId,
    tmdbId: item.tmdbId ?? existing?.tmdbId,
    title: cleanTitle,
    imageUrl: item.imageUrl || existing?.imageUrl,
    backdropUrl: item.backdropUrl || existing?.backdropUrl,
    posterUrl: item.posterUrl || existing?.posterUrl,
  });

  store[key] = {
    id: canonicalId,
    tmdbId: item.tmdbId ?? existing?.tmdbId,
    imdbId: item.imdbId ?? existing?.imdbId,
    title: cleanTitle,
    type: effectiveType,
    mediaType: effectiveType,
    season: item.season,
    episode: item.episode,
    currentTime: Math.round(item.currentTime),
    duration: Math.round(item.duration),
    progressPercent,
    imageUrl: resolvedCovers.imageUrl || existing?.imageUrl,
    backdropUrl: resolvedCovers.backdropUrl || existing?.backdropUrl,
    posterUrl: resolvedCovers.posterUrl || existing?.posterUrl,
    playerUrl: (effectiveType === 'series' && (item.tmdbId || canonicalId) && item.season && item.episode)
      ? `https://v1.watchplay.shop/tvshow/${item.tmdbId || canonicalId}/${item.season}/${item.episode}`
      : (item.playerUrl || existing?.playerUrl),
    quality: item.quality || existing?.quality,
    isCam: item.isCam ?? existing?.isCam,
    isAnime: item.isAnime ?? existing?.isAnime,
    serverKey: item.serverKey || existing?.serverKey,
    completed: isCompleted,
    updatedAt: Date.now(),
  };

  // Mantém apenas os MAX_HISTORY_ITEMS mais recentes; podado ganha
  // tombstone para o merge com a nuvem não ressuscitar o item.
  const { store: prunedStore, pruned } = pruneHistoryStore(store, MAX_HISTORY_ITEMS);
  for (const prunedItem of pruned) {
    const prunedType = normalizeHistoryMediaType(prunedItem.type || prunedItem.mediaType);
    markAsDeletedLocally(prunedItem.id, prunedType);
    if (prunedItem.tmdbId) markAsDeletedLocally(prunedItem.tmdbId, prunedType);
  }
  saveStore(prunedStore);

  if (isCompleted && effectiveType === 'series') {
    maybeRemoveFinishedSeries({ ...item, id: canonicalId }, key);
  }
}

/**
 * Retorna todos os itens salvos em ordem decrescente de atualização
 */
export function getPlaybackHistory(): PlaybackHistoryItem[] {
  const store = getStore();
  let updated = false;

  const rawItems = Object.values(store).map(item => {
    const effectiveType = normalizeHistoryMediaType(item.type || item.mediaType);
    if (effectiveType === 'series') {
      const cleaned = stripSeriesEpisodeSuffix(item.title);
      if (cleaned && cleaned !== item.title) {
        item = { ...item, title: cleaned };
        updated = true;
      }
    }
    if (isInvalidOrChairPhoto(item.imageUrl) || isInvalidOrChairPhoto(item.backdropUrl) || !item.imageUrl) {
      const fixed = resolveMediaCovers(item);
      if (fixed.imageUrl && fixed.imageUrl !== item.imageUrl) {
        item = {
          ...item,
          imageUrl: fixed.imageUrl,
          backdropUrl: fixed.backdropUrl || item.backdropUrl,
          posterUrl: fixed.posterUrl || item.posterUrl,
        };
        updated = true;
      }
    }
    return item;
  });

  // Deduplica por (tipo + ID da mídia), evitando colisão entre Filme e Série de mesmo ID TMDB
  const uniqueItemsMap = new Map<string, PlaybackHistoryItem>();
  for (const item of rawItems) {
    const key = makeHistoryKey(item.id, normalizeHistoryMediaType(item.type || item.mediaType));
    const existing = uniqueItemsMap.get(key);
    if (!existing || item.updatedAt > existing.updatedAt) {
      uniqueItemsMap.set(key, item);
    }
  }

  const items = Array.from(uniqueItemsMap.values());

  // Se havia duplicatas (chaves antigas com S/E ou sem prefixo de tipo) ou atualizou imagens, normaliza e salva limpo
  const hasLegacyKeys = Object.keys(store).some(k => !k.includes(':'));
  if (updated || items.length < rawItems.length || hasLegacyKeys) {
    try {
      const cleanStore: Record<string, PlaybackHistoryItem> = {};
      items.forEach(item => {
        const k = makeHistoryKey(item.id, normalizeHistoryMediaType(item.type || item.mediaType));
        cleanStore[k] = item;
      });
      const serialized = JSON.stringify(cleanStore);
      localStorage.setItem(STORAGE_KEY, serialized);
      cachedHistoryRaw = serialized;
      cachedHistoryStore = cleanStore;
    } catch(e){console.warn("Silenced error:", e);}
  }

  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Retorna o progresso salvo de um item específico
 */
export function getItemPlayback(id: string | number, type: 'movie' | 'series', season?: number, episode?: number): PlaybackHistoryItem | null {
  if (!id) return null;
  const store = getStore();
  const normalizedType = normalizeHistoryMediaType(type);
  const key = makeHistoryKey(id, normalizedType, season, episode);
  if (store[key]) return store[key];
  const legacy = store[String(id)];
  if (legacy && normalizeHistoryMediaType(legacy.type || legacy.mediaType) === normalizedType) {
    return legacy;
  }
  return null;
}

/**
 * Remove um item do histórico de forma permanente, registrando tombstone e sincronizando com Firestore imediatamente
 */
export function removePlaybackItem(
  id: string | number,
  type?: 'movie' | 'series',
  _season?: number,
  _episode?: number,
  extra?: { tmdbId?: string | number; imdbId?: string; title?: string }
): void {
  if (!id && !extra?.tmdbId) return;
  const targetIdStr = id ? String(id) : String(extra?.tmdbId);
  const extraTmdbStr = extra?.tmdbId !== undefined && extra?.tmdbId !== null ? String(extra.tmdbId) : null;
  const extraImdb = extra?.imdbId ? String(extra.imdbId).trim() : null;
  const extraNormTitle = extra?.title ? normalizeTitle(stripSeriesEpisodeSuffix(extra.title) || extra.title) : "";
  const normalizedType = type ? normalizeHistoryMediaType(type) : undefined;
  const targetKey = normalizedType ? makeHistoryKey(targetIdStr, normalizedType) : null;

  let updatedDeleted = markAsDeletedLocally(targetIdStr, normalizedType);
  if (extraTmdbStr && extraTmdbStr !== targetIdStr) {
    updatedDeleted = markAsDeletedLocally(extraTmdbStr, normalizedType);
  }

  const store = { ...getStore() };

  for (const key of Object.keys(store)) {
    const entry = store[key];
    const entryType = entry ? normalizeHistoryMediaType(entry.type || entry.mediaType) : undefined;
    const entryIdStr = entry?.id !== undefined && entry?.id !== null ? String(entry.id) : "";
    const entryTmdbStr = entry?.tmdbId !== undefined && entry?.tmdbId !== null ? String(entry.tmdbId) : "";
    const entryNormTitle = entry?.title ? normalizeTitle(stripSeriesEpisodeSuffix(entry.title) || entry.title) : "";

    const idMatches =
      key === targetIdStr ||
      key === targetKey ||
      entryIdStr === targetIdStr ||
      (extraTmdbStr !== null && (entryIdStr === extraTmdbStr || entryTmdbStr === extraTmdbStr || key === makeHistoryKey(extraTmdbStr, entryType || 'movie'))) ||
      (entryTmdbStr !== "" && entryTmdbStr === targetIdStr) ||
      (extraImdb !== null && entry?.imdbId === extraImdb);
    if (!idMatches) continue;

    // Permite remover registros legados que foram salvos com tipo divergente ("movie" vs "series")
    // desde que o título normalizado coincida (ou nenhum título foi informado para diferenciar colisão de ID TMDB)
    const sameType = !normalizedType || !entryType || entryType === normalizedType;
    const sameTitleLegacy = Boolean(extraNormTitle && entryNormTitle && extraNormTitle === entryNormTitle);
    if (!sameType && !sameTitleLegacy) continue;

    if (entryIdStr) updatedDeleted = markAsDeletedLocally(entryIdStr, entryType);
    if (entryTmdbStr) updatedDeleted = markAsDeletedLocally(entryTmdbStr, entryType);
    delete store[key];
  }

  try {
    const serialized = JSON.stringify(store);
    localStorage.setItem(STORAGE_KEY, serialized);
    cachedHistoryRaw = serialized;
    cachedHistoryStore = store;
    window.dispatchEvent(new CustomEvent("playinfinity:history_updated", { detail: store }));
    // Sincroniza imediatamente com o Firestore para que outros dispositivos (como o celular/app Android)
    // recebam a remoção imediatamente sem risco de ressuscitar o item
    syncStoreToCloudImmediate(store, updatedDeleted);
  } catch (e) {
    console.error("Erro ao remover item do historico:", e);
  }
}

/**
 * Procura no histórico ("Continue Assistindo") se o episódio exato clicado na grade
 * já tem tempo salvo em andamento (> 5s e não finalizado) para retomar de onde parou.
 */
export function findSavedEpisodeResume(
  history: PlaybackHistoryItem[],
  identifiers: { id?: string | number; tmdbId?: string | number; imdbId?: string },
  season: number,
  episode: number
): { currentTime: number; serverKey?: string } | null {
  if (!Array.isArray(history) || history.length === 0) return null;
  const targetSeason = Number(season);
  const targetEpisode = Number(episode);
  if (!Number.isFinite(targetSeason) || !Number.isFinite(targetEpisode)) return null;

  const candidateIds = new Set<string>();
  if (identifiers.tmdbId !== undefined && identifiers.tmdbId !== null && String(identifiers.tmdbId).trim() !== "") {
    candidateIds.add(String(identifiers.tmdbId).trim());
  }
  if (identifiers.id !== undefined && identifiers.id !== null && String(identifiers.id).trim() !== "") {
    candidateIds.add(String(identifiers.id).trim());
  }
  const cleanImdb = identifiers.imdbId ? String(identifiers.imdbId).trim() : "";

  const match = history.find((h) => {
    if (!h) return false;
    const isSeriesEntry = normalizeHistoryMediaType(h.mediaType || h.type) === "series";
    if (!isSeriesEntry) return false;
    const idMatches =
      (h.tmdbId !== undefined && h.tmdbId !== null && candidateIds.has(String(h.tmdbId).trim())) ||
      (h.id !== undefined && h.id !== null && candidateIds.has(String(h.id).trim())) ||
      (Boolean(cleanImdb) && h.imdbId === cleanImdb);
    if (!idMatches) return false;
    return Number(h.season) === targetSeason && Number(h.episode) === targetEpisode;
  });

  if (!match) return null;
  const savedTime = Number(match.currentTime) || 0;
  const duration = Number(match.duration) || 0;
  const progress = Number(match.progressPercent) || (duration > 0 ? (savedTime / duration) * 100 : 0);
  if (savedTime <= 5) return null;
  if (match.completed) return null;
  if (duration > 0 && progress >= 95) return null;

  return {
    currentTime: Math.floor(savedTime),
    serverKey: match.serverKey,
  };
}

export function getSavedEpisodeResume(
  identifiers: { id?: string | number; tmdbId?: string | number; imdbId?: string },
  season: number,
  episode: number
): { currentTime: number; serverKey?: string } | null {
  return findSavedEpisodeResume(getPlaybackHistory(), identifiers, season, episode);
}

