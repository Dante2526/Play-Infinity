import { db, auth } from "./firebase";
import { fetchUserDocShared } from "./userDocCloudFetch";
import { doc, getDoc, setDoc, updateDoc, runTransaction, serverTimestamp, deleteField, FieldPath } from "firebase/firestore";
import { DEFAULT_PROFILE_ID, readActiveProfileId, sanitizeProfileId, scopedStorageKey } from "./profileScope";
import { firestoreQuotaBackoffRemainingMs, isFirestoreQuotaError, noteFirestoreError, noteFirestoreSuccess } from "./firestoreQuotaBackoff";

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
/** Teto de bytes por perfil (values+meta no documento): 3000 entradas
 *  com metadado estouravam ~240KB por perfil e, somadas ao histórico
 *  de até 5 perfis, o documento de 1 MiB. Poda tombstone antigo
 *  primeiro, depois assistido mais antigo. */
export const MAX_WATCHED_CLOUD_BYTES = 90_000;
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
    if (!entry || typeof entry !== 'object' || key.length > 64) continue;
    meta[key] = {
      watched: entry.watched === true,
      updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
      uid: typeof entry.uid === 'string' && entry.uid ? entry.uid.slice(0, 128) : undefined,
    };
  }
  const valuesObj = rawValues && typeof rawValues === 'object'
    ? rawValues as Record<string, any>
    : {};
  for (const [key, value] of Object.entries(valuesObj)) {
    if (key === META_KEY || key.length > 64) continue;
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

/** Bytes estimados de uma entrada no documento: chave aparece em
 *  values E meta, mais overhead de campo/mapa do Firestore. UID não
 *  sobe na nuvem (documento já é do dono), então não conta. */
export function estimateWatchedEntryBytes(key: string): number {
  let keyBytes = 0;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    keyBytes += code < 0x80 ? 1 : code < 0x800 ? 2 : 3;
  }
  return keyBytes * 2 + 56;
}

export function estimateWatchedStoreBytes(store: WatchedStore): number {
  let total = 0;
  for (const key of Object.keys(store.values || {})) total += estimateWatchedEntryBytes(key);
  return total;
}

function capWatchedStore(store: WatchedStore, now: number = Date.now()): WatchedStore {
  const keys = Object.keys(store.values);
  const totalBytes = estimateWatchedStoreBytes(store);
  if (keys.length <= MAX_WATCHED_EPISODE_ENTRIES && totalBytes <= MAX_WATCHED_CLOUD_BYTES) {
    return store;
  }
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
  const drop = new Set<string>();
  let remainingBytes = totalBytes;
  let remainingCount = keys.length;
  for (const key of sorted) {
    if (remainingCount <= MAX_WATCHED_EPISODE_ENTRIES && remainingBytes <= MAX_WATCHED_CLOUD_BYTES) break;
    // Nunca poda a marcação mais recente (a última da ordenação).
    if (key === sorted[sorted.length - 1]) break;
    drop.add(key);
    remainingBytes -= estimateWatchedEntryBytes(key);
    remainingCount--;
  }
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
/** Bloqueio permanente por assinatura (mesma regra do histórico):
 *  marcação nova não rearma; só encolher ou flush manual. */
export interface PermanentWatchedBlock {
  profileId: string;
  codeClass: string;
  bytes: number;
  hash: string;
}
let permanentBlock: PermanentWatchedBlock | null = null;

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
  const quotaWait = firestoreQuotaBackoffRemainingMs();
  const delay = Math.max(delayMs ?? Math.max(0, dirtySince + CLOUD_SYNC_MAX_WAIT_MS - Date.now()), quotaWait);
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
    // UID não sobe: o documento já é do dono e repetir o uid em cada
    // uma de até 3000 entradas comia o orçamento de bytes.
    out[key] = { watched: entry.watched, updatedAt: entry.updatedAt };
  }
  return out;
}

export function isPermanentWatchedSyncError(error: any): boolean {
  const code = String(error?.code || '');
  return code.endsWith('failed-precondition') || code.endsWith('invalid-argument') ||
    code.endsWith('permission-denied');
}

export function watchedPayloadSignature(store: WatchedStore): { bytes: number; hash: string } {
  const serialized = stableStringify({
    values: store.values || {},
    meta: sanitizeMetaForFirestore(store.meta || {}),
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < serialized.length; i++) {
    hash ^= serialized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return { bytes: estimateWatchedStoreBytes(store), hash: (hash >>> 0).toString(16) };
}

export function shouldRetryAfterPermanentWatchedBlock(
  block: PermanentWatchedBlock | null,
  current: { bytes: number; hash: string },
  manual: boolean = false,
): boolean {
  if (!block || manual) return true;
  return current.bytes < block.bytes;
}

/** Diff por chave: só o que mudou entra; chave podada/removida vira
 *  deleteField — poda local finalmente apaga na nuvem em vez de o
 *  mapa inteiro regravado ressuscitar/manter tudo. */
export function diffWatchedCloudMaps(
  remote: Record<string, any>,
  next: Record<string, any>,
): { set: Record<string, any>; deleteKeys: string[] } {
  const set: Record<string, any> = {};
  const deleteKeys: string[] = [];
  for (const [key, value] of Object.entries(next || {})) {
    if (stableStringify(remote?.[key]) !== stableStringify(value)) set[key] = value;
  }
  for (const key of Object.keys(remote || {})) {
    if (!(key in (next || {}))) deleteKeys.push(key);
  }
  return { set, deleteKeys };
}

function isPlainMap(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function incrementalAvailable(): boolean {
  return typeof deleteField === 'function' && typeof FieldPath === 'function';
}

function incrementalArgs(
  basePath: string[],
  remote: Record<string, any>,
  next: Record<string, any>,
): any[] {
  const { set, deleteKeys } = diffWatchedCloudMaps(remote, next);
  const args: any[] = [];
  for (const [key, value] of Object.entries(set)) {
    args.push(new FieldPath(...basePath, key), value);
  }
  for (const key of deleteKeys) {
    args.push(new FieldPath(...basePath, key), deleteField());
  }
  return args;
}

async function pushWatchedToCloud(
  capturedUid: string,
  local: WatchedStore,
  legacyMirror: boolean,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<WatchedStore> {
  const pid = sanitizeProfileId(profileId);
  const isDefault = pid === DEFAULT_PROFILE_ID;
  const valuesPath = isDefault
    ? ["episodiosAssistidos"]
    : ["episodiosAssistidosPorPerfil", pid, "values"];
  const metaPath = isDefault
    ? ["episodiosAssistidosMeta"]
    : ["episodiosAssistidosPorPerfil", pid, "meta"];
  interface RemoteWatched {
    store: WatchedStore;
    rawValues: unknown;
    rawMeta: unknown;
    hasLegacyField: boolean;
  }
  const remoteFromData = (data: any): RemoteWatched => {
    const rawValues = isDefault
      ? (data.episodiosAssistidos || data.watchedEpisodes || {})
      : (data.episodiosAssistidosPorPerfil?.[pid]?.values || {});
    const rawMeta = isDefault
      ? (data.episodiosAssistidosMeta || {})
      : (data.episodiosAssistidosPorPerfil?.[pid]?.meta || {});
    return {
      store: sanitizeWatchedStore(rawValues, rawMeta),
      rawValues,
      rawMeta,
      hasLegacyField: isDefault && 'watchedEpisodes' in data,
    };
  };
  const cloudFields = (result: WatchedStore, deleteLegacyField = false) => isDefault
    ? {
        episodiosAssistidos: result.values,
        episodiosAssistidosMeta: sanitizeMetaForFirestore(result.meta),
        episodiosAssistidosAtualizadoEm: serverTimestampValue(),
        ...(deleteLegacyField && incrementalAvailable()
          ? { watchedEpisodes: deleteField() }
          : {}),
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
  // Campo remoto não-mapa (array legado): FieldPath dentro dele é
  // invalid-argument p/ sempre — migração fullFields uma vez.
  const needsFullMigration = (remote: RemoteWatched) =>
    !isPlainMap(remote.rawValues) || !isPlainMap(remote.rawMeta);
  const writeIncremental = (
    write: (args: any[]) => void,
    remote: RemoteWatched,
    result: WatchedStore,
  ) => {
    const diffArgs = [
      ...incrementalArgs(valuesPath, isPlainMap(remote.rawValues) ? remote.rawValues : {}, result.values),
      ...incrementalArgs(metaPath, isPlainMap(remote.rawMeta) ? remote.rawMeta : {}, sanitizeMetaForFirestore(result.meta)),
    ];
    if (!diffArgs.length && !(remote.hasLegacyField && isDefault)) return false; // diff vazio: nem timestamp (corrida à toa)
    const args = [
      ...diffArgs,
      new FieldPath("episodiosAssistidosAtualizadoEm"), serverTimestampValue(),
      ...(remote.hasLegacyField && isDefault
        ? [new FieldPath("watchedEpisodes"), deleteField()]
        : []),
    ];
    write(args);
    return true;
  };
  if (typeof runTransaction === 'function') {
    let txWrote = false;
    let txResult: WatchedStore | null = null;
    // Irmão do histórico: contenção ganha até 2 novas tentativas com
    // leitura fresca antes da escrita direta (log 2027-01-01).
    for (let txAttempt = 0; ; txAttempt++) {
    try {
      const merged = await runTransaction(db, async (tx) => {
        txWrote = false;
        const userRef = doc(db, "usuarios", capturedUid);
        const snap = await tx.get(userRef);
        let remote: RemoteWatched = {
          store: { values: {}, meta: {} }, rawValues: {}, rawMeta: {}, hasLegacyField: false,
        };
        let legacyRemote: RemoteWatched | null = null;
        if (snap.exists()) {
          remote = remoteFromData(snap.data() || {});
        } else {
          const legacySnap = await tx.get(doc(db, "users", capturedUid));
          if (legacySnap.exists()) {
            legacyRemote = remoteFromData(legacySnap.data() || {});
            remote = legacyRemote;
          }
        }
        const result = txResult = mergeWatchedStores(local, remote.store, capturedUid);
        // Legada (só users/): só doc legado; nenhum doc: não escreve.
        if (!snap.exists() && !legacyRemote) return result;
        const targetRef = snap.exists() ? userRef : doc(db, "users", capturedUid);
        if (incrementalAvailable() && typeof (tx as any).update === 'function' &&
            !needsFullMigration(remote)) {
          txWrote = writeIncremental((args) => (tx as any).update(targetRef, ...args), remote, result) || txWrote;
        } else {
          txWrote = true;
          tx.set(targetRef, cloudFields(result, remote.hasLegacyField), { merge: true });
        }
        if (snap.exists() && legacyRemote && isDefault) {
          const legacyRef = doc(db, "users", capturedUid);
          if (incrementalAvailable() && typeof (tx as any).update === 'function' &&
              !needsFullMigration(legacyRemote)) {
            txWrote = writeIncremental((args) => (tx as any).update(legacyRef, ...args), legacyRemote, result) || txWrote;
          } else {
            txWrote = true;
            tx.set(legacyRef, {
              episodiosAssistidos: result.values,
              episodiosAssistidosMeta: sanitizeMetaForFirestore(result.meta),
              ...(legacyRemote.hasLegacyField && incrementalAvailable()
                ? { watchedEpisodes: deleteField() }
                : {}),
            }, { merge: true });
          }
        }
        return result;
      });
      if (legacyMirror && isDefault) {
        updateDoc(doc(db, "users", capturedUid), {
          episodiosAssistidos: merged.values,
          episodiosAssistidosMeta: sanitizeMetaForFirestore(merged.meta),
          ...(incrementalAvailable() ? { watchedEpisodes: deleteField() } : {}),
        }).catch(() => {});
      }
      return merged;
    } catch (e: any) {
      // failed-precondition/aborted aqui é contenção da transação: o
      // doc do usuário é escrito por vários syncs (histórico, presença,
      // outra aba) e a precondição de updateTime perde a corrida —
      // log 2026-12-27: commit 400 repetido e o sync era marcado
      // permanente, morrendo de vez. Escrita direta incremental (só
      // FieldPaths do diff, sem precondição) não perde essa corrida;
      // se a causa for doc grande demais, ela falha igual e aí sim o
      // bloqueio permanente do flush vale.
      const code = String(e?.code || '');
      if (code !== 'unimplemented' && !code.endsWith('failed-precondition') && !code.endsWith('aborted')) throw e;
      // Sem escrita (diff vazio) o commit é só-verify e perde a
      // corrida à toa (400 no console 2026-12-30): nada a gravar,
      // sucesso silencioso — remoto novo entra pelo listener.
      if (!txWrote && txResult && code !== 'unimplemented') return txResult;
      if (code !== 'unimplemented' && txAttempt < 2) continue;
      console.warn("[Firestore Sync] Transação de episódios perdeu a corrida/indisponível, escrita direta incremental:", e);
    }
    break;
    }
  }
  // Sem transação: lê, mescla e grava só o diff (poda apaga na nuvem).
  let remote: RemoteWatched = {
    store: { values: {}, meta: {} }, rawValues: {}, rawMeta: {}, hasLegacyField: false,
  };
  let docExists = false;
  let targetCollection: "usuarios" | "users" | null = null;
  try {
    let snap = await getDoc(doc(db, "usuarios", capturedUid));
    if (snap.exists()) targetCollection = "usuarios";
    else {
      snap = await getDoc(doc(db, "users", capturedUid));
      if (snap.exists()) targetCollection = "users";
    }
    if (snap.exists()) {
      docExists = true;
      remote = remoteFromData(snap.data() || {});
    }
  } catch {}
  const merged = mergeWatchedStores(local, remote.store, capturedUid);
  if (!targetCollection) return merged;
  const targetRef = doc(db, targetCollection, capturedUid);
  if (docExists && incrementalAvailable() && !needsFullMigration(remote)) {
    const args: any[] = [];
    writeIncremental((a) => args.push(...a), remote, merged);
    if (args.length) await (updateDoc as any)(targetRef, ...args);
  } else {
    await setDoc(targetRef, cloudFields(merged, remote.hasLegacyField), { merge: true });
  }
  if (legacyMirror && isDefault && targetCollection === "usuarios") {
    updateDoc(doc(db, "users", capturedUid), {
      episodiosAssistidos: merged.values,
      episodiosAssistidosMeta: sanitizeMetaForFirestore(merged.meta),
      ...(incrementalAvailable() ? { watchedEpisodes: deleteField() } : {}),
    }).catch(() => {});
  }
  return merged;
}

async function flushWatchedCloud(immediate: boolean, manual: boolean = false): Promise<void> {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const user = auth?.currentUser;
  if (!user || !dirtyUid || dirtyUid !== user.uid) return;
  if (!manual && firestoreQuotaBackoffRemainingMs() > 0) { scheduleWatchedCloudSync(); return; }
  if (permanentBlock && permanentBlock.profileId === dirtyProfileId &&
      !shouldRetryAfterPermanentWatchedBlock(
        permanentBlock, watchedPayloadSignature(getStore(dirtyProfileId)), manual)) return;
  if (syncInFlight) {
    if (immediate) flushQueuedImmediate = true;
    return syncInFlight;
  }
  const capturedUid = user.uid;
  const capturedProfileId = dirtyProfileId;
  const genAtStart = mutationGen;
  const cycleStartedAt = Date.now();
  const signatureAtStart = watchedPayloadSignature(getStore(capturedProfileId));
  syncInFlight = (async () => {
    try {
      const merged = await pushWatchedToCloud(capturedUid, getStore(capturedProfileId), immediate, capturedProfileId);
      noteFirestoreSuccess();
      retryAttempt = 0;
      permanentBlock = null;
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
      if (isPermanentWatchedSyncError(e)) {
        permanentBlock = {
          profileId: capturedProfileId,
          codeClass: String((e as any)?.code || 'permanent'),
          bytes: signatureAtStart.bytes,
          hash: signatureAtStart.hash,
        };
        console.warn("[Firestore Sync] Escrita de assistidos recusada (sem retry até encolher/manual):", e);
      } else if (isFirestoreQuotaError(e)) {
        const wait = noteFirestoreError(e);
        retryAttempt++;
        console.warn(`[Firestore Sync] Quota do Firestore estourada — episódios aguardam ${Math.ceil(wait / 60000)}min sem tentar.`);
        if (dirtyUid === capturedUid && dirtyProfileId === capturedProfileId) {
          scheduleWatchedCloudSync(wait);
        }
      } else {
        retryAttempt++;
        console.warn("[Firestore Sync] Falha ao sincronizar episódios (retry agendado):", e);
        if (dirtyUid === capturedUid && dirtyProfileId === capturedProfileId) {
          scheduleWatchedCloudSync(watchedCloudRetryDelayMs(retryAttempt));
        }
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
export function flushWatchedEpisodesCloud(options?: { manual?: boolean }): Promise<void> {
  return flushWatchedCloud(true, options?.manual === true);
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
  permanentBlock = null;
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
  if (firestoreQuotaBackoffRemainingMs() > 0) return;
  const capturedUid = user.uid;
  const stillSameUser = () => auth?.currentUser?.uid === capturedUid;

  try {
    const snap = await fetchUserDocShared(user.uid);
    if (!stillSameUser()) return;
    if (!snap.exists) {
      if (dirtyUid === capturedUid) void flushWatchedCloud(true);
      return;
    }
    const data = snap.data || {};
    const activeProfileId = readActiveProfileId();
    const applyRemote = async (pid: string, remote: WatchedStore) => {
      const merged = mergeWatchedStores(getStore(pid), remote, capturedUid);
      persistStore(merged, pid);
      if (pid === readActiveProfileId()) {
        try {
          window.dispatchEvent(new CustomEvent("playinfinity:watched_updated", { detail: watchedOnlyValues(merged) }));
        } catch {}
      }
      if (pid !== activeProfileId) {
        // Poda oportunista de inativo: remoto acima do teto de
        // bytes/contagem encolhe na nuvem agora (diff com
        // deleteField), sem esperar o perfil virar ativo.
        const remoteOverCap =
          Object.keys(remote.values).length > MAX_WATCHED_EPISODE_ENTRIES ||
          estimateWatchedStoreBytes(remote) > MAX_WATCHED_CLOUD_BYTES;
        if (remoteOverCap && stillSameUser()) {
          try {
            const pushed = await pushWatchedToCloud(capturedUid, merged, false, pid);
            if (stillSameUser()) persistStore(mergeWatchedStores(getStore(pid), pushed, capturedUid), pid);
          } catch (e) {
            if (isPermanentWatchedSyncError(e)) {
              const signature = watchedPayloadSignature(merged);
              permanentBlock = {
                profileId: pid,
                codeClass: String((e as any)?.code || 'permanent'),
                bytes: signature.bytes,
                hash: signature.hash,
              };
            }
            console.warn("[Firestore Fetch] Poda de assistidos de perfil inativo falhou:", e);
          }
        }
        return;
      }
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
    await applyRemote(DEFAULT_PROFILE_ID, sanitizeWatchedStore(
      data.episodiosAssistidos || data.watchedEpisodes || {},
      data.episodiosAssistidosMeta || {},
    ));
    const byProfile = data.episodiosAssistidosPorPerfil || {};
    for (const pid of Object.keys(byProfile)) {
      if (!stillSameUser()) return;
      await applyRemote(sanitizeProfileId(pid), sanitizeWatchedStore(
        byProfile[pid]?.values || {},
        byProfile[pid]?.meta || {},
      ));
    }
  } catch (e) {
    noteFirestoreError(e);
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

export function markSeasonWatched(seriesId: number | string, season: number, episodeCount: number, watched: boolean = true, episodeNumbers?: number[]): void {
  if (!seriesId || !Number.isInteger(Number(season)) || Number(season) <= 0) return;
  const count = Math.floor(Number(episodeCount));
  // Números reais quando conhecidos: grade verificada pode ser não-contígua
  // (ex.: 1, 2, 5) e só episódios lançados devem ser marcados — marcar
  // 1..count acertava episódio sem fonte e episódio futuro.
  const numbers = Array.isArray(episodeNumbers)
    ? [...new Set(episodeNumbers.filter(n => Number.isInteger(n) && n > 0))]
    : null;
  if (numbers ? numbers.length === 0 : (!Number.isFinite(count) || count <= 0)) return;
  const profileId = readActiveProfileId();
  const store = getStore(profileId);
  const values = { ...store.values };
  const meta = { ...store.meta };
  const now = Date.now();
  const uid = auth?.currentUser?.uid;
  for (const ep of numbers ?? Array.from({ length: count }, (_, i) => i + 1)) {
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

export function isSeasonFullyWatched(seriesId: number | string, season: number, episodeCount: number, episodeNumbers?: number[]): boolean {
  if (!seriesId) return false;
  if (Array.isArray(episodeNumbers)) {
    const numbers = [...new Set(episodeNumbers.filter(n => Number.isInteger(n) && n > 0))];
    if (numbers.length === 0) return false;
    const { values } = getStore();
    return numbers.every(ep => values[makeEpisodeKey(seriesId, season, ep)]);
  }
  if (episodeCount <= 0) return false;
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

/** Assistidos de UM perfil (plano por dono / união entre perfis). */
export function getAllWatchedEpisodesForProfile(profileId: string): Record<string, boolean> {
  return watchedOnlyValues(getStore(sanitizeProfileId(profileId)));
}

/** Quando cada episódio foi marcado assistido num perfil (meta). */
export function getWatchedAtForProfile(profileId: string): Record<string, number> {
  const store = getStore(sanitizeProfileId(profileId));
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(store.meta)) {
    if (entry.watched && entry.updatedAt > 0) out[key] = entry.updatedAt;
  }
  return out;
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
