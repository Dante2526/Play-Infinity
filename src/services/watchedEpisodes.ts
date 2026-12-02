import { db, auth } from "./firebase";
import { doc, getDoc, setDoc } from "firebase/firestore";

const STORAGE_KEY = "playinfinity_watched_episodes";

let cachedWatchedRaw: string | null | undefined = undefined;
let cachedWatchedStore: Record<string, boolean> = {};

function getStore(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === cachedWatchedRaw) return cachedWatchedStore;
    const parsed = raw ? JSON.parse(raw) : {};
    cachedWatchedRaw = raw;
    cachedWatchedStore = parsed && typeof parsed === "object" ? parsed : {};
    return cachedWatchedStore;
  } catch {
    cachedWatchedRaw = undefined;
    cachedWatchedStore = {};
    return {};
  }
}

// Timer para evitar spam de writes no Firestore (Debounce de 5s)
let syncTimeout: any = null;

function syncWatchedToCloud(store: Record<string, boolean>) {
  if (syncTimeout) clearTimeout(syncTimeout);
  
  syncTimeout = setTimeout(async () => {
    const user = auth.currentUser;
    if (!user) return; // Só sincroniza se estiver logado
    
    try {
      const userRef = doc(db, "usuarios", user.uid);
      await setDoc(userRef, { episodiosAssistidos: store }, { merge: true });
    } catch (e) {
      console.warn("[Firestore Sync] Falha ao sincronizar episódios:", e);
    }
  }, 5000);
}

/** Descarta o debounce e envia as marcações pendentes para o Firebase imediatamente. */
function flushPendingWatchedSync(): void {
  if (!syncTimeout) return;
  clearTimeout(syncTimeout);
  syncTimeout = null;

  const user = auth.currentUser;
  if (!user) return;

  const store = getStore();
  setDoc(doc(db, "usuarios", user.uid), { episodiosAssistidos: store }, { merge: true })
    .catch((e) => {
      console.warn("[Firestore Sync] Falha no flush de episódios:", e);
    });
}

// Garante que marcações ("vi esse EP") cheguem ao Firebase mesmo se o usuário
// fechar o app dentro dos 5s do debounce (sincronização entre dispositivos).
if (typeof window !== "undefined") {
  const doFlush = () => flushPendingWatchedSync();
  window.addEventListener("pagehide", doFlush);
  window.addEventListener("beforeunload", doFlush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") doFlush();
  });
}

export async function fetchWatchedFromCloud(): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  
  try {
    let snap = await getDoc(doc(db, "usuarios", user.uid));
    if (!snap.exists()) {
      snap = await getDoc(doc(db, "users", user.uid));
    }
    if (snap.exists()) {
      const data = snap.data();
      const remoteWatched = data.episodiosAssistidos || data.watchedEpisodes;
      if (remoteWatched) {
        // Mescla episódios da nuvem com os locais
        const local = getStore();
        const merged = { ...local, ...remoteWatched };
        saveStore(merged);
      }
    }
  } catch (e) {
    console.warn("[Firestore Fetch] Erro ao baixar episódios:", e);
  }
}

function saveStore(store: Record<string, boolean>) {
  try {
    const serialized = JSON.stringify(store);
    localStorage.setItem(STORAGE_KEY, serialized);
    cachedWatchedRaw = serialized;
    cachedWatchedStore = store;
    window.dispatchEvent(new CustomEvent("playinfinity:watched_updated", { detail: store }));
    syncWatchedToCloud(store);
  } catch (e) {
    console.error("Erro ao salvar episódios assistidos:", e);
  }
}

export function makeEpisodeKey(seriesId: number | string, season: number, episode: number): string {
  return `${seriesId}_s${season}_e${episode}`;
}

export function isEpisodeWatched(seriesId: number | string, season: number, episode: number): boolean {
  if (!seriesId) return false;
  const store = getStore();
  return !!store[makeEpisodeKey(seriesId, season, episode)];
}

export function markEpisodeWatched(seriesId: number | string, season: number, episode: number, watched: boolean = true): void {
  if (!seriesId) return;
  const store = { ...getStore() };
  const key = makeEpisodeKey(seriesId, season, episode);
  if (watched) {
    store[key] = true;
  } else {
    delete store[key];
  }
  saveStore(store);
}

export function toggleEpisodeWatched(seriesId: number | string, season: number, episode: number): boolean {
  if (!seriesId) return false;
  const current = isEpisodeWatched(seriesId, season, episode);
  markEpisodeWatched(seriesId, season, episode, !current);
  return !current;
}

export function markSeasonWatched(seriesId: number | string, season: number, episodeCount: number, watched: boolean = true): void {
  if (!seriesId) return;
  const store = { ...getStore() };
  for (let ep = 1; ep <= episodeCount; ep++) {
    const key = makeEpisodeKey(seriesId, season, ep);
    if (watched) {
      store[key] = true;
    } else {
      delete store[key];
    }
  }
  saveStore(store);
}

export function getSeasonWatchedCount(seriesId: number | string, season: number, episodeCount: number): number {
  if (!seriesId) return 0;
  const store = getStore();
  let count = 0;
  for (let ep = 1; ep <= episodeCount; ep++) {
    if (store[makeEpisodeKey(seriesId, season, ep)]) count++;
  }
  return count;
}

export function isSeasonFullyWatched(seriesId: number | string, season: number, episodeCount: number): boolean {
  if (!seriesId || episodeCount <= 0) return false;
  const store = getStore();
  const prefix = `${seriesId}_s${season}_e`;
  let maxWatchedEp = 0;
  for (const key of Object.keys(store)) {
    if (key.startsWith(prefix) && store[key]) {
      const epNum = parseInt(key.slice(prefix.length), 10);
      if (!isNaN(epNum) && epNum > maxWatchedEp) {
        maxWatchedEp = epNum;
      }
    }
  }
  const effectiveEpisodeCount = Math.max(episodeCount, maxWatchedEp);
  return getSeasonWatchedCount(seriesId, season, effectiveEpisodeCount) >= effectiveEpisodeCount;
}

export function getAllWatchedEpisodes(): Record<string, boolean> {
  return getStore();
}

/**
 * Retorna a primeira temporada disponível que ainda não foi concluída.
 * Ex.: T1 concluída → retorna T2; T1 e T2 concluídas → retorna T3.
 * Se todas estiverem concluídas, retorna a última temporada disponível.
 */
export function getInitialUnwatchedSeason(
  seriesId: number | string,
  availableSeasons: number[],
  getEpisodeCount: (season: number) => number
): number {
  if (!availableSeasons || availableSeasons.length === 0) return 1;
  const sorted = [...availableSeasons].sort((a, b) => a - b);
  if (!seriesId || sorted.length === 1) return sorted[0];

  for (const s of sorted) {
    const count = getEpisodeCount(s);
    if (count <= 0) return s;
    if (!isSeasonFullyWatched(seriesId, s, count)) {
      return s;
    }
  }
  return sorted[sorted.length - 1];
}
