import { db, auth } from "./firebase";
import { doc, getDoc, setDoc, updateDoc, runTransaction, serverTimestamp } from "firebase/firestore";
import { DEFAULT_PROFILE_ID, readActiveProfileId, sanitizeProfileId, scopedStorageKey } from "./profileScope";

/**
 * Episódios assistidos (Frente A — retrocompatível local + Firestore):
 *
 * Formato gravado continua sendo o mapa booleano conhecido
 * (`{ "123_s1_e2": true }`) em `playinfinity_watched_episodes` /
 * campo `episodiosAssistidos` — cliente antigo lê igual (inclusive
 * tombstone `false`, que ele já interpreta como "não assistido").
 * Ao lado vai o metadado por episódio `{ watched, updatedAt, uid }`:
 * local embutido na chave especial `__meta__` do mesmo storage (não
 * cria chave nova fora da limpeza de troca de conta) e na nuvem no
 * campo irmão `episodiosAssistidosMeta`. É o metadado que dá
 * timestamp/tombstone/uid para o merge por episódio: desmarcar num
 * aparelho não ressuscita mais pelo merge com outro (antes o
 * `delete` local perdia para o `true` da nuvem).
 *
 * Legado sem metadado entra com updatedAt 0: qualquer marcação/
 * desmarcação nova (com timestamp) vence o legado, e legado nunca
 * vence tombstone.
 *
 * Nuvem: transação read-merge-write, throttle max-wait de 5s, flag
 * "sujo" persistida + retry com backoff + reenvio no `online`.
 * Teto de entradas (assistidos + tombstones) com poda dos mais
 * antigos — tombstones primeiro.
 */

const STORAGE_KEY = "playinfinity_watched_episodes";
const DIRTY_STORAGE_KEY = "playinfinity_watched_dirty";
const META_KEY = "__meta__";
export const MAX_WATCHED_EPISODE_ENTRIES = 3000;
const CLOUD_SYNC_MAX_WAIT_MS = 5000;

export interface WatchedEpisodeMeta {
  watched: boolean;
  updatedAt: number;
  uid?: string;
}

export interface WatchedStore {
  values: Record<string, boolean>;
  meta: Record<string, WatchedEpisodeMeta>;
}

/** Backoff de retry da nuvem: 5s, 10s, 20s, 40s, teto 60s. */
export function watchedCloudRetryDelayMs(attempt: number): number {
  const a = Math.max(1, Math.floor(Number(attempt)) || 1);
  return Math.min(60000, 5000 * 2 ** (a - 1));
}

function sanitizeWatchedStore(rawValues: unknown, rawMeta: unknown): WatchedStore {
  const values: Record<string, boolean> = {};
  const meta: Record<string, WatchedEpisodeMeta> = {};
  const metaObj = rawMeta && typeof rawMeta === 'object'
    ? rawMeta as Record<string, any>
    : {};
  for (const [key, entry] of Object.entries(metaObj)) {
    if (!entry || typeof entry !== 'object') continue;
    meta[key] = {
      watched: entry.watched === true,
      updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
      uid: typeof entry.uid === 'string' && entry.uid ? entry.uid : undefined,
    };
  }
  const valuesObj = rawValues && typeof rawValues === 'object'
    ? rawValues as Record<string, any>
    : {};
  for (const [key, value] of Object.entries(valuesObj)) {
    if (key === META_KEY) continue;
    if (typeof value === 'boolean') {
      values[key] = value;
    } else if (value && typeof value === 'object' && typeof value.watched === 'boolean') {
      // Formato objeto (se algum cliente gravar assim): normaliza.
      values[key] = value.watched;
      if (!meta[key]) {
        meta[key] = {
          watched: value.watched,
          updatedAt: Number.isFinite(Number(value.updatedAt)) ? Number(value.updatedAt) : 0,
          uid: typeof value.uid === 'string' && value.uid ? value.uid : undefined,
        };
      }
    } else if (value) {
      values[key] = true;
    }
  }
  // Metadado sem valor correspondente (tombstone cuja chave booleana
  // um cliente antigo apagou): o metadado manda.
  for (const [key, entry] of Object.entries(meta)) {
    if (!(key in values)) values[key] = entry.watched;
  }
  return { values, meta };
}

function capWatchedStore(store: WatchedStore, now: number = Date.now()): WatchedStore {
  const keys = Object.keys(store.values);
  if (keys.length <= MAX_WATCHED_EPISODE_ENTRIES) return store;
  // Carimbo futuro (relógio adiantado) vale como "agora" na poda —
  // senão nunca sai e expulsa marcações reais (mesma regra do merge).
  const clampTs = (ts: number) => (ts > now + 5 * 60 * 1000 ? now : ts);
  const sorted = keys.sort((a, b) => {
    const ma = store.meta[a];
    const mb = store.meta[b];
    // Poda tombstone antigo antes de assistido antigo.
    const tombA = store.values[a] ? 1 : 0;
    const tombB = store.values[b] ? 1 : 0;
    if (tombA !== tombB) return tombA - tombB;
    return clampTs(ma?.updatedAt || 0) - clampTs(mb?.updatedAt || 0);
  });
  const drop = new Set(sorted.slice(0, keys.length - MAX_WATCHED_EPISODE_ENTRIES));
  const values: Record<string, boolean> = {};
  const meta: Record<string, WatchedEpisodeMeta> = {};
  for (const key of keys) {
    if (drop.has(key)) continue;
    values[key] = store.values[key];
    if (store.meta[key]) meta[key] = store.meta[key];
  }
  return { values, meta };
}

/**
 * Merge local x nuvem por episódio: vale o maior `updatedAt`; empate
 * => tombstone (desmarcado) vence; legado sem timestamp (0) perde
 * para qualquer marcação nova. Entradas locais com uid de outra
 * conta são descartadas (legado sem uid é aceito).
 */
export function mergeWatchedStores(
  local: WatchedStore,
  remote: WatchedStore,
  currentUid?: string | null,
  now: number = Date.now(),
): WatchedStore {
  // Relógio adiantado: carimbo futuro além do skew vale como "agora"
  // (mesma regra do histórico de reprodução) — desmarcação "do futuro"
  // não apaga marcação real posterior de outro aparelho p/ sempre.
  const clampTs = (ts: number) => (ts > now + 5 * 60 * 1000 ? now : ts);
  type Entry = WatchedEpisodeMeta & { suspect: boolean };
  const entryFor = (store: WatchedStore, key: string): Entry | null => {
    if (!(key in store.values) && !store.meta[key]) return null;
    const meta = store.meta[key];
    return {
      watched: key in store.values ? store.values[key] : !!meta?.watched,
      updatedAt: clampTs(meta?.updatedAt || 0),
      uid: meta?.uid,
      suspect: (meta?.updatedAt || 0) > now + 5 * 60 * 1000,
    };
  };
  const keys = new Set([
    ...Object.keys(local.values), ...Object.keys(local.meta),
    ...Object.keys(remote.values), ...Object.keys(remote.meta),
  ]);
  const values: Record<string, boolean> = {};
  const meta: Record<string, WatchedEpisodeMeta> = {};
  for (const key of keys) {
    let localEntry = entryFor(local, key);
    if (localEntry && currentUid && localEntry.uid && localEntry.uid !== currentUid) {
      localEntry = null;
    }
    const remoteEntry = entryFor(remote, key);
    let winner: Entry | null;
    if (!localEntry) winner = remoteEntry;
    else if (!remoteEntry) winner = localEntry;
    // Suspeito (relógio adiantado) perde p/ carimbo real.
    else if (localEntry.suspect !== remoteEntry.suspect) {
      winner = localEntry.suspect ? remoteEntry : localEntry;
    } else if (localEntry.updatedAt !== remoteEntry.updatedAt) {
      winner = localEntry.updatedAt > remoteEntry.updatedAt ? localEntry : remoteEntry;
    } else if (localEntry.watched !== remoteEntry.watched) {
      winner = localEntry.watched ? remoteEntry : localEntry;
    } else {
      winner = localEntry.uid ? localEntry : remoteEntry;
    }
    if (!winner) continue;
    values[key] = winner.watched;
    // Só grava metadado quando há timestamp/uid/tombstone para
    // preservar; legado puro continua legado (mapa booleano limpo).
    if (winner.updatedAt > 0 || winner.uid || !winner.watched) {
      meta[key] = { watched: winner.watched, updatedAt: winner.updatedAt, uid: winner.uid };
    }
  }
  return capWatchedStore({ values, meta });
}

// ---------------------------------------------------------------------------
// Storage local (falha de localStorage não bloqueia a nuvem)
// ---------------------------------------------------------------------------

// Caches por perfil (principal = chave legada; demais sufixados).
interface WatchedCacheEntry {
  raw: string | null | undefined;
  store: WatchedStore;
  authoritative: boolean;
}
const watchedCaches = new Map<string, WatchedCacheEntry>();
function watchedCache(profileId: string): WatchedCacheEntry {
  let entry = watchedCaches.get(profileId);
  if (!entry) {
    entry = { raw: undefined, store: { values: {}, meta: {} }, authoritative: false };
    watchedCaches.set(profileId, entry);
  }
  return entry;
}

function getStore(profileId: string = readActiveProfileId()): WatchedStore {
  const pid = sanitizeProfileId(profileId);
  const cache = watchedCache(pid);
  if (cache.authoritative) return cache.store;
  try {
    const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY, pid));
    if (raw === cache.raw) return cache.store;
    const parsed = raw ? JSON.parse(raw) : {};
    cache.raw = raw;
    cache.store = parsed && typeof parsed === 'object'
      ? sanitizeWatchedStore(parsed, parsed[META_KEY])
      : { values: {}, meta: {} };
    return cache.store;
  } catch {
    return cache.store;
  }
}

function persistStore(store: WatchedStore, profileId: string = readActiveProfileId()): boolean {
  const pid = sanitizeProfileId(profileId);
  const cache = watchedCache(pid);
  cache.store = store;
  try {
    const serialized = JSON.stringify({ ...store.values, [META_KEY]: store.meta });
    localStorage.setItem(scopedStorageKey(STORAGE_KEY, pid), serialized);
    cache.raw = serialized;
    cache.authoritative = false;
    return true;
  } catch (e) {
    cache.authoritative = true;
    console.warn("Erro ao salvar episódios assistidos local (segue em memória + nuvem):", e);
    return false;
  }
}

function watchedOnlyValues(store: WatchedStore): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(store.values)) {
    if (value) out[key] = true;
  }
  return out;
}

function stableStringify(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value) ?? '';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

// ---------------------------------------------------------------------------
// Nuvem: throttle max-wait + dirty/retry + transação read-merge-write
// ---------------------------------------------------------------------------

let syncTimer: any = null;
let syncInFlight: Promise<void> | null = null;
let flushQueuedImmediate = false;
let dirtyUid: string | null = null;
let dirtyProfileId: string = DEFAULT_PROFILE_ID;
let dirtySince = 0;
let mutationGen = 0;
let syncedGen = 0;
let retryAttempt = 0;

try {
  const bootProfileId = readActiveProfileId();
  const rawDirty = typeof localStorage !== 'undefined'
    ? (localStorage.getItem(scopedStorageKey(DIRTY_STORAGE_KEY, bootProfileId)) ||
       localStorage.getItem(DIRTY_STORAGE_KEY))
    : null;
  if (rawDirty) {
    const parsedDirty = JSON.parse(rawDirty);
    if (parsedDirty && typeof parsedDirty.uid === 'string' && parsedDirty.uid) {
      dirtyUid = parsedDirty.uid;
      dirtyProfileId = sanitizeProfileId(parsedDirty.profileId || bootProfileId);
      dirtySince = Number(parsedDirty.at) || Date.now();
      mutationGen = 1;
      syncedGen = 0;
    }
  }
} catch {}

function persistDirtyFlag() {
  try {
    const key = scopedStorageKey(DIRTY_STORAGE_KEY, dirtyProfileId);
    if (dirtyUid && mutationGen > syncedGen) {
      localStorage.setItem(key, JSON.stringify({ uid: dirtyUid, profileId: dirtyProfileId, at: dirtySince || Date.now() }));
    } else {
      localStorage.removeItem(key);
    }
  } catch {}
}

function scheduleWatchedCloudSync(delayMs?: number) {
  if (syncTimer || syncInFlight || !dirtyUid) return;
  const delay = delayMs ?? Math.max(0, dirtySince + CLOUD_SYNC_MAX_WAIT_MS - Date.now());
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void flushWatchedCloud(false);
  }, delay);
}

function markWatchedDirty(
  uid: string | null | undefined,
  mode: 'throttle' | 'immediate' | 'none' = 'throttle',
  profileId: string = readActiveProfileId(),
) {
  if (!uid) return;
  const pid = sanitizeProfileId(profileId);
  if (dirtyUid && mutationGen > syncedGen && dirtyProfileId !== pid && !syncInFlight) {
    void flushWatchedCloud(true);
  }
  if (!dirtyUid || dirtyUid !== uid || dirtyProfileId !== pid || mutationGen <= syncedGen) {
    dirtySince = Date.now();
  }
  dirtyUid = uid;
  dirtyProfileId = pid;
  mutationGen++;
  persistDirtyFlag();
  if (mode === 'immediate') void flushWatchedCloud(true);
  else if (mode === 'throttle') scheduleWatchedCloudSync();
}

function serverTimestampValue(): any {
  return typeof serverTimestamp === 'function' ? serverTimestamp() : Date.now();
}

function sanitizeMetaForFirestore(meta: Record<string, WatchedEpisodeMeta>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [key, entry] of Object.entries(meta)) {
    out[key] = entry.uid
      ? { watched: entry.watched, updatedAt: entry.updatedAt, uid: entry.uid }
      : { watched: entry.watched, updatedAt: entry.updatedAt };
  }
  return out;
}

async function pushWatchedToCloud(
  capturedUid: string,
  local: WatchedStore,
  legacyMirror: boolean,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<WatchedStore> {
  const pid = sanitizeProfileId(profileId);
  const isDefault = pid === DEFAULT_PROFILE_ID;
  const remoteFromData = (data: any): WatchedStore => isDefault
    ? sanitizeWatchedStore(
        data.episodiosAssistidos || data.watchedEpisodes || {},
        data.episodiosAssistidosMeta || {},
      )
    : sanitizeWatchedStore(
        data.episodiosAssistidosPorPerfil?.[pid]?.values || {},
        data.episodiosAssistidosPorPerfil?.[pid]?.meta || {},
      );
  const cloudFields = (result: WatchedStore) => isDefault
    ? {
        episodiosAssistidos: result.values,
        episodiosAssistidosMeta: sanitizeMetaForFirestore(result.meta),
        episodiosAssistidosAtualizadoEm: serverTimestampValue(),
      }
    : {
        episodiosAssistidosPorPerfil: {
          [pid]: {
            values: result.values,
            meta: sanitizeMetaForFirestore(result.meta),
          },
        },
        episodiosAssistidosAtualizadoEm: serverTimestampValue(),
      };
  if (typeof runTransaction === 'function') {
    try {
      const merged = await runTransaction(db, async (tx) => {
        const userRef = doc(db, "usuarios", capturedUid);
        const snap = await tx.get(userRef);
        let remote: WatchedStore = { values: {}, meta: {} };
        let legacyExists = false;
        if (snap.exists()) {
          remote = remoteFromData(snap.data() || {});
        } else {
          const legacySnap = await tx.get(doc(db, "users", capturedUid));
          if (legacySnap.exists()) {
            legacyExists = true;
            remote = remoteFromData(legacySnap.data() || {});
          }
        }
        const result = mergeWatchedStores(local, remote, capturedUid);
        tx.set(userRef, cloudFields(result), { merge: true });
        if (legacyExists && isDefault) {
          tx.set(doc(db, "users", capturedUid), {
            episodiosAssistidos: result.values,
            episodiosAssistidosMeta: sanitizeMetaForFirestore(result.meta),
          }, { merge: true });
        }
        return result;
      });
      if (legacyMirror && isDefault) {
        updateDoc(doc(db, "users", capturedUid), {
          episodiosAssistidos: merged.values,
          episodiosAssistidosMeta: sanitizeMetaForFirestore(merged.meta),
        }).catch(() => {});
      }
      return merged;
    } catch (e: any) {
      if (e?.code !== 'unimplemented') throw e;
      console.warn("[Firestore Sync] runTransaction indisponível (episódios), escrita direta:", e);
    }
  }
  const merged = mergeWatchedStores(local, { values: {}, meta: {} }, capturedUid);
  if (isDefault) {
    await setDoc(doc(db, "usuarios", capturedUid), {
      episodiosAssistidos: merged.values,
      episodiosAssistidosMeta: sanitizeMetaForFirestore(merged.meta),
    }, { mergeFields: ["episodiosAssistidos", "episodiosAssistidosMeta"] });
  } else {
    await setDoc(doc(db, "usuarios", capturedUid), cloudFields(merged), { merge: true });
  }
  return merged;
}

async function flushWatchedCloud(immediate: boolean): Promise<void> {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const user = auth?.currentUser;
  if (!user || !dirtyUid || dirtyUid !== user.uid) return;
  if (syncInFlight) {
    if (immediate) flushQueuedImmediate = true;
    return syncInFlight;
  }
  const capturedUid = user.uid;
  const capturedProfileId = dirtyProfileId;
  const genAtStart = mutationGen;
  const cycleStartedAt = Date.now();
  syncInFlight = (async () => {
    try {
      const merged = await pushWatchedToCloud(capturedUid, getStore(capturedProfileId), immediate, capturedProfileId);
      retryAttempt = 0;
      if (auth?.currentUser?.uid === capturedUid) {
        const final = mergeWatchedStores(getStore(capturedProfileId), merged, capturedUid);
        persistStore(final, capturedProfileId);
        if (capturedProfileId === readActiveProfileId()) {
          try {
            window.dispatchEvent(new CustomEvent("playinfinity:watched_updated", { detail: watchedOnlyValues(final) }));
          } catch {}
        }
        if (mutationGen === genAtStart && stableStringify(final) === stableStringify(merged)) {
          syncedGen = genAtStart;
          if (dirtyProfileId === capturedProfileId) {
            dirtyUid = null;
            dirtySince = 0;
          }
          persistDirtyFlag();
        } else if (dirtyProfileId === capturedProfileId) {
          if (mutationGen === genAtStart) mutationGen++;
          dirtyUid = capturedUid;
          dirtyProfileId = capturedProfileId;
          dirtySince = cycleStartedAt;
          persistDirtyFlag();
          scheduleWatchedCloudSync();
        } else {
          scheduleWatchedCloudSync();
        }
      }
    } catch (e) {
      retryAttempt++;
      console.warn("[Firestore Sync] Falha ao sincronizar episódios (retry agendado):", e);
      if (dirtyUid === capturedUid && dirtyProfileId === capturedProfileId) {
        scheduleWatchedCloudSync(watchedCloudRetryDelayMs(retryAttempt));
      }
    } finally {
      syncInFlight = null;
      if (flushQueuedImmediate) {
        flushQueuedImmediate = false;
        if (dirtyUid) void flushWatchedCloud(true);
      }
    }
  })();
  return syncInFlight;
}

/** Flush explícito (pagehide/fechar): envia agora o que estiver sujo. */
export function flushWatchedEpisodesCloud(): Promise<void> {
  return flushWatchedCloud(true);
}

/** Há marcações locais ainda não confirmadas na nuvem? */
export function isWatchedEpisodesCloudDirty(): boolean {
  return !!dirtyUid && mutationGen > syncedGen;
}

/**
 * Zera o estado em memória (caches/timers/flag suja) sem apagar o
 * localStorage — para o fluxo de troca de conta/cadastro chamar
 * junto de clearLocalUserData().
 */
export function clearLocalWatchedEpisodesState(): void {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  flushQueuedImmediate = false;
  dirtyUid = null;
  dirtyProfileId = DEFAULT_PROFILE_ID;
  dirtySince = 0;
  mutationGen = 0;
  syncedGen = 0;
  retryAttempt = 0;
  watchedCaches.clear();
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.startsWith(DIRTY_STORAGE_KEY)) localStorage.removeItem(key);
    }
  } catch {}
}

if (typeof window !== "undefined") {
  const doFlush = () => { void flushWatchedEpisodesCloud(); };
  window.addEventListener("pagehide", doFlush);
  window.addEventListener("beforeunload", doFlush);
  window.addEventListener("online", doFlush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") doFlush();
  });
}

export async function fetchWatchedFromCloud(): Promise<void> {
  const user = auth?.currentUser;
  if (!user) return;
  const capturedUid = user.uid;
  const stillSameUser = () => auth?.currentUser?.uid === capturedUid;

  try {
    let snap = await getDoc(doc(db, "usuarios", user.uid));
    if (!stillSameUser()) return;
    if (!snap.exists()) {
      snap = await getDoc(doc(db, "users", user.uid));
      if (!stillSameUser()) return;
    }
    if (!snap.exists()) {
      if (dirtyUid === capturedUid) void flushWatchedCloud(true);
      return;
    }
    const data = snap.data() || {};
    const activeProfileId = readActiveProfileId();
    const applyRemote = (pid: string, remote: WatchedStore) => {
      const merged = mergeWatchedStores(getStore(pid), remote, capturedUid);
      persistStore(merged, pid);
      if (pid === readActiveProfileId()) {
        try {
          window.dispatchEvent(new CustomEvent("playinfinity:watched_updated", { detail: watchedOnlyValues(merged) }));
        } catch {}
      }
      if (pid !== activeProfileId) return;
      if (stableStringify(merged) !== stableStringify(remote)) {
        // Local mais novo (offline) ou migração de legado: empurra de
        // volta pela transação, sem loop.
        markWatchedDirty(capturedUid, 'immediate', pid);
      } else if (dirtyUid === capturedUid && dirtyProfileId === pid) {
        syncedGen = mutationGen;
        dirtyUid = null;
        dirtySince = 0;
        persistDirtyFlag();
      }
    };
    if (!stillSameUser()) return;
    applyRemote(DEFAULT_PROFILE_ID, sanitizeWatchedStore(
      data.episodiosAssistidos || data.watchedEpisodes || {},
      data.episodiosAssistidosMeta || {},
    ));
    const byProfile = data.episodiosAssistidosPorPerfil || {};
    for (const pid of Object.keys(byProfile)) {
      if (!stillSameUser()) return;
      applyRemote(sanitizeProfileId(pid), sanitizeWatchedStore(
        byProfile[pid]?.values || {},
        byProfile[pid]?.meta || {},
      ));
    }
  } catch (e) {
    console.warn("[Firestore Fetch] Erro ao baixar episódios:", e);
  }
}

function saveStore(store: WatchedStore, profileId: string = readActiveProfileId()) {
  const pid = sanitizeProfileId(profileId);
  const capped = capWatchedStore(store);
  persistStore(capped, pid);
  if (pid === readActiveProfileId()) {
    try {
      window.dispatchEvent(new CustomEvent("playinfinity:watched_updated", { detail: watchedOnlyValues(capped) }));
    } catch {}
  }
  markWatchedDirty(auth?.currentUser?.uid, 'throttle', pid);
}

export function makeEpisodeKey(seriesId: number | string, season: number, episode: number): string {
  return `${seriesId}_s${season}_e${episode}`;
}

function isValidSeasonEpisode(season: number, episode: number): boolean {
  return Number.isInteger(Number(season)) && Number(season) > 0 &&
    Number.isInteger(Number(episode)) && Number(episode) > 0;
}

export function isEpisodeWatched(seriesId: number | string, season: number, episode: number): boolean {
  if (!seriesId) return false;
  return !!getStore().values[makeEpisodeKey(seriesId, season, episode)];
}

export function markEpisodeWatched(seriesId: number | string, season: number, episode: number, watched: boolean = true, sessionProfileId?: string): void {
  if (!seriesId || !isValidSeasonEpisode(season, episode)) return;
  // sessionProfileId: perfil dono da sessão de reprodução; sem ele,
  // o ativo no instante da marcação (uso fora do player).
  const profileId = sanitizeProfileId(sessionProfileId ?? readActiveProfileId());
  const store = getStore(profileId);
  const key = makeEpisodeKey(seriesId, season, episode);
  const uid = auth?.currentUser?.uid;
  saveStore({
    values: { ...store.values, [key]: watched },
    meta: {
      ...store.meta,
      [key]: { watched, updatedAt: Date.now(), uid: uid || undefined },
    },
  }, profileId);
}

export function toggleEpisodeWatched(seriesId: number | string, season: number, episode: number): boolean {
  if (!seriesId) return false;
  const current = isEpisodeWatched(seriesId, season, episode);
  markEpisodeWatched(seriesId, season, episode, !current);
  return !current;
}

export function markSeasonWatched(seriesId: number | string, season: number, episodeCount: number, watched: boolean = true): void {
  if (!seriesId || !Number.isInteger(Number(season)) || Number(season) <= 0) return;
  const count = Math.floor(Number(episodeCount));
  if (!Number.isFinite(count) || count <= 0) return;
  const profileId = readActiveProfileId();
  const store = getStore(profileId);
  const values = { ...store.values };
  const meta = { ...store.meta };
  const now = Date.now();
  const uid = auth?.currentUser?.uid;
  for (let ep = 1; ep <= count; ep++) {
    const key = makeEpisodeKey(seriesId, season, ep);
    values[key] = watched;
    meta[key] = { watched, updatedAt: now, uid: uid || undefined };
  }
  saveStore({ values, meta }, profileId);
}

export function getSeasonWatchedCount(seriesId: number | string, season: number, episodeCount: number): number {
  if (!seriesId) return 0;
  const { values } = getStore();
  let count = 0;
  for (let ep = 1; ep <= episodeCount; ep++) {
    if (values[makeEpisodeKey(seriesId, season, ep)]) count++;
  }
  return count;
}

export function isSeasonFullyWatched(seriesId: number | string, season: number, episodeCount: number): boolean {
  if (!seriesId || episodeCount <= 0) return false;
  const { values } = getStore();
  const prefix = `${seriesId}_s${season}_e`;
  let maxWatchedEp = 0;
  for (const key of Object.keys(values)) {
    if (key.startsWith(prefix) && values[key]) {
      const epNum = parseInt(key.slice(prefix.length), 10);
      if (!isNaN(epNum) && epNum > maxWatchedEp) {
        maxWatchedEp = epNum;
      }
    }
  }
  const effectiveEpisodeCount = Math.max(episodeCount, maxWatchedEp);
  return getSeasonWatchedCount(seriesId, season, effectiveEpisodeCount) >= effectiveEpisodeCount;
}

/** Mapa booleano compatível: só episódios assistidos (`true`). */
export function getAllWatchedEpisodes(): Record<string, boolean> {
  return watchedOnlyValues(getStore());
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
