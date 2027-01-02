/**
 * Sync do Continuar lendo de HQ/mangá com o Firestore.
 *
 * Pedido do Near (2026-12-27): o progresso morava só no
 * localStorage do aparelho — trocar de aparelho/navegador ou limpar
 * os dados perdia o ponto de leitura. Agora ele mora no doc do
 * usuário, por perfil, igual histórico/favoritos:
 *
 *   hqProgressoPorPerfil:         { [perfil]: { [seriesId]: entrada } }
 *   hqProgressoRemovidoPorPerfil: { [perfil]: { [seriesId]: removidoEm } }
 *
 * Regras de convivência (mesmas dos irmãos):
 * - local continua sendo a verdade imediata da leitura; a nuvem é
 *   merge por `updatedAt` + tombstone de remoção (removido não
 *   ressuscita da cópia velha de outro aparelho);
 * - escrita é transação read-merge-write do mapa do perfil: dois
 *   aparelhos lendo séries diferentes não se apagam;
 * - virar página marca dirty (persistido) e agenda push com throttle
 *   de 15s (não é debounce: ler sem parar não adia pra sempre);
 *   remover/limpar agenda em 2s; pagehide/aba oculta tenta flush;
 * - disjuntor de quota compartilhado manda: quota estourada não
 *   tenta, o dirty fica e o próximo fetch/login/push reenvia;
 * - erro que não é quota (ex.: regras ainda não publicadas) entra
 *   em backoff 1min→5min→15min, sem martelar escrita negada;
 * - progresso local antigo (pré-sync) sobe sozinho no primeiro
 *   fetch/snapshot em que a nuvem não tem o perfil.
 */
import { doc, getDoc, runTransaction, FieldPath } from "firebase/firestore";
import { auth, db } from "./firebase";
import { resolveUserDocRef } from "./userDocCloudFetch";
import {
  firestoreQuotaBackoffRemainingMs,
  noteFirestoreError,
  noteFirestoreSuccess,
} from "./firestoreQuotaBackoff";
import { readActiveProfileId, sanitizeProfileId } from "./profileScope";
import {
  hqProgressSignature,
  mergeHqProgress,
  normalizeHqProgressStore,
  normalizeHqProgressTombstones,
  readHqProgress,
  readHqProgressTombstones,
  writeHqProgressStore,
  type HqProgressStore,
  type HqProgressTombstones,
} from "./hqProgress";

export const HQ_PROGRESS_UPDATED_EVENT = "playinfinity:hq_progress_updated";
export const HQ_PROGRESS_CLOUD_FIELD = "hqProgressoPorPerfil";
export const HQ_PROGRESS_REMOVED_CLOUD_FIELD = "hqProgressoRemovidoPorPerfil";

const PUSH_THROTTLE_MS = 15_000;
const PUSH_IMMEDIATE_MS = 2_000;
const FETCH_CACHE_MS = 10 * 60_000;
const FAILURE_BACKOFF_MS = [60_000, 300_000, 900_000];

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inflightPushes = new Set<string>();
const rerunPushes = new Set<string>();
const fetchInflight = new Map<string, Promise<HqProgressStore>>();
const fetchCacheAt = new Map<string, number>();
const failureCount = new Map<string, number>();
const retryNotBefore = new Map<string, number>();
const dirtyScopes = new Map<string, { uid: string; profileId: string }>();
let flushListenersRegistered = false;

function scopeKey(uid: string, profileId: string): string {
  return `${uid}|${profileId}`;
}

function dirtyStorageKey(uid: string, profileId: string): string {
  return `pi:hq-progress-dirty:v1:${encodeURIComponent(uid)}:${encodeURIComponent(profileId)}`;
}

function readDirtyAt(uid: string, profileId: string): number {
  try {
    return Number(localStorage.getItem(dirtyStorageKey(uid, profileId))) || 0;
  } catch {
    return 0;
  }
}

function writeDirtyAt(uid: string, profileId: string, at: number | null) {
  try {
    if (at) localStorage.setItem(dirtyStorageKey(uid, profileId), String(at));
    else localStorage.removeItem(dirtyStorageKey(uid, profileId));
  } catch {}
}

function dispatchUpdated(uid: string, profileId: string) {
  try {
    window.dispatchEvent(
      new CustomEvent(HQ_PROGRESS_UPDATED_EVENT, { detail: { uid, profileId } }),
    );
  } catch {}
}

/** Firestore rejeita `undefined`: payload da nuvem vai sem os vazios. */
function cloudStore(store: HqProgressStore): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const entry of Object.values(normalizeHqProgressStore(store))) {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry)) {
      if (value !== undefined) clean[key] = value;
    }
    out[entry.seriesId] = clean;
  }
  return out;
}

function registerFlushListeners() {
  if (flushListenersRegistered || typeof window === "undefined") return;
  flushListenersRegistered = true;
  const flushAll = () => {
    for (const { uid, profileId } of dirtyScopes.values()) {
      void flushHqProgressCloud(uid, profileId);
    }
  };
  window.addEventListener("pagehide", flushAll);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushAll();
  });
}

function schedulePush(uid: string, profileId: string, delayMs: number) {
  const key = scopeKey(uid, profileId);
  const existing = timers.get(key);
  if (existing && delayMs >= PUSH_THROTTLE_MS) return; // throttle: não adia
  if (existing) clearTimeout(existing);
  const quotaWait = firestoreQuotaBackoffRemainingMs();
  const failureWait = Math.max(0, (retryNotBefore.get(key) || 0) - Date.now());
  const delay = Math.max(delayMs, quotaWait > 0 ? quotaWait + 500 : 0, failureWait);
  const timer = setTimeout(() => {
    timers.delete(key);
    void pushHqProgressToCloud(uid, profileId);
  }, delay);
  timers.set(key, timer);
}

/**
 * Marca o progresso local como pendente de envio e agenda o push.
 * `immediate` p/ remover/limpar (2s); leitura usa throttle de 15s.
 */
export function markHqProgressDirty(
  uid: string | null | undefined,
  profileId: string | null | undefined,
  options?: { immediate?: boolean },
): void {
  if (!uid) return;
  const pid = sanitizeProfileId(profileId);
  registerFlushListeners();
  dirtyScopes.set(scopeKey(uid, pid), { uid, profileId: pid });
  writeDirtyAt(uid, pid, Date.now());
  schedulePush(uid, pid, options?.immediate ? PUSH_IMMEDIATE_MS : PUSH_THROTTLE_MS);
}

/** Flush explícito (fechar leitor/página, aba oculta). Quota manda. */
export async function flushHqProgressCloud(
  uid: string | null | undefined,
  profileId: string | null | undefined,
): Promise<void> {
  if (!uid) return;
  const pid = sanitizeProfileId(profileId);
  const key = scopeKey(uid, pid);
  const timer = timers.get(key);
  if (timer) {
    clearTimeout(timer);
    timers.delete(key);
  }
  if (firestoreQuotaBackoffRemainingMs() > 0) {
    schedulePush(uid, pid, PUSH_THROTTLE_MS);
    return;
  }
  await pushHqProgressToCloud(uid, pid);
}

async function pushHqProgressToCloud(uid: string, profileId: string): Promise<void> {
  const key = scopeKey(uid, profileId);
  if (auth.currentUser?.uid !== uid) return;
  if (firestoreQuotaBackoffRemainingMs() > 0) {
    schedulePush(uid, profileId, PUSH_THROTTLE_MS);
    return;
  }
  if (inflightPushes.has(key)) {
    rerunPushes.add(key);
    return;
  }
  inflightPushes.add(key);
  const dirtyAtAtStart = readDirtyAt(uid, profileId);
  try {
    const localStore = readHqProgress(localStorage, uid, profileId);
    const localTombstones = readHqProgressTombstones(localStorage, uid, profileId);
    // Doc real (legado users/ incluso); nenhum doc = não cria sombra
    // em usuarios/ (esconderia assinatura/perfis da conta legada).
    const userRef = await resolveUserDocRef(uid);
    if (!userRef) return;
    const runTx = () => runTransaction(db, async (tx) => {
      const snap = await tx.get(userRef);
      const data = snap.exists() ? snap.data() : {};
      const remoteStore = data?.[HQ_PROGRESS_CLOUD_FIELD]?.[profileId];
      const remoteTombstones = data?.[HQ_PROGRESS_REMOVED_CLOUD_FIELD]?.[profileId];
      const result = mergeHqProgress(
        localStore,
        remoteStore,
        localTombstones,
        remoteTombstones,
      );
      const payload = {
        [HQ_PROGRESS_CLOUD_FIELD]: { [profileId]: cloudStore(result.store) },
        [HQ_PROGRESS_REMOVED_CLOUD_FIELD]: { [profileId]: result.tombstones },
      };
      if (!snap.exists()) {
        // Doc sumiu entre resolver e transacionar: não recria sombra.
        return mergeHqProgress(localStore, undefined, localTombstones, undefined);
      } else {
        // Substitui o mapa do perfil inteiro (merge profundo nunca
        // apagaria série removida; o tombstone + replace apagam).
        tx.update(
          userRef,
          new FieldPath(HQ_PROGRESS_CLOUD_FIELD, profileId),
          cloudStore(result.store),
          new FieldPath(HQ_PROGRESS_REMOVED_CLOUD_FIELD, profileId),
          result.tombstones,
        );
      }
      return result;
    });
    // Irmão do histórico/assistidos: contenção (failed-precondition/
    // aborted — doc escrito por presença/outros syncs) ganha até 2
    // novas tentativas com leitura fresca antes de contar falha.
    let merged: Awaited<ReturnType<typeof runTx>>;
    for (let txAttempt = 0; ; txAttempt++) {
      try { merged = await runTx(); break; }
      catch (e: any) {
        const code = String(e?.code || '');
        if (txAttempt >= 2 || (!code.endsWith('failed-precondition') && !code.endsWith('aborted'))) throw e;
      }
    }
    noteFirestoreSuccess();
    failureCount.delete(key);
    retryNotBefore.delete(key);
    fetchCacheAt.set(key, Date.now());
    // Entrada de outro aparelho que entrou no merge volta pro local
    // (sem apagar página virada durante a transação).
    const currentLocal = readHqProgress(localStorage, uid, profileId);
    const currentTombstones = readHqProgressTombstones(localStorage, uid, profileId);
    const final = mergeHqProgress(
      currentLocal,
      merged.store,
      currentTombstones,
      merged.tombstones,
    );
    const before = hqProgressSignature(currentLocal, currentTombstones);
    writeHqProgressStore(localStorage, uid, profileId, final.store, final.tombstones);
    if (hqProgressSignature(final.store, final.tombstones) !== before) {
      dispatchUpdated(uid, profileId);
    }
    // Dirty só limpa se nada novo foi marcado durante o push.
    if (readDirtyAt(uid, profileId) === dirtyAtAtStart) {
      writeDirtyAt(uid, profileId, null);
      dirtyScopes.delete(key);
    } else {
      schedulePush(uid, profileId, PUSH_THROTTLE_MS);
    }
  } catch (error) {
    const quotaWait = noteFirestoreError(error);
    if (quotaWait > 0) {
      schedulePush(uid, profileId, PUSH_THROTTLE_MS);
    } else {
      const failures = (failureCount.get(key) || 0) + 1;
      failureCount.set(key, failures);
      const backoff =
        FAILURE_BACKOFF_MS[Math.min(failures - 1, FAILURE_BACKOFF_MS.length - 1)];
      retryNotBefore.set(key, Date.now() + backoff);
      console.warn("[Firestore Sync] Falha ao sincronizar progresso HQ:", error);
      schedulePush(uid, profileId, backoff);
    }
  } finally {
    inflightPushes.delete(key);
    if (rerunPushes.delete(key) && readDirtyAt(uid, profileId) > 0) {
      schedulePush(uid, profileId, PUSH_IMMEDIATE_MS);
    }
  }
}

/**
 * Aplica o progresso vindo do snapshot do doc do usuário (App já
 * escuta o doc: zero leitura extra) e agenda push-back quando o
 * local tem algo que a nuvem não tem (inclusive migração do
 * progresso pré-sync).
 */
export function applyRemoteHqProgress(data: any, uid: string): void {
  if (!data || typeof data !== "object" || !uid) return;
  const remoteByProfile = data[HQ_PROGRESS_CLOUD_FIELD] || {};
  const remoteRemovedByProfile = data[HQ_PROGRESS_REMOVED_CLOUD_FIELD] || {};
  const profileIds = new Set<string>([
    ...Object.keys(remoteByProfile),
    ...Object.keys(remoteRemovedByProfile),
    readActiveProfileId(),
  ]);
  for (const rawPid of profileIds) {
    const pid = sanitizeProfileId(rawPid);
    if (pid !== rawPid) continue; // perfil inválido não cai no principal
    const localStore = readHqProgress(localStorage, uid, pid);
    const localTombstones = readHqProgressTombstones(localStorage, uid, pid);
    const remoteStore = normalizeHqProgressStore(remoteByProfile[pid]);
    const remoteTombstones = normalizeHqProgressTombstones(remoteRemovedByProfile[pid]);
    const merged = mergeHqProgress(localStore, remoteStore, localTombstones, remoteTombstones);
    const localSignature = hqProgressSignature(localStore, localTombstones);
    const mergedSignature = hqProgressSignature(merged.store, merged.tombstones);
    if (mergedSignature !== localSignature) {
      writeHqProgressStore(localStorage, uid, pid, merged.store, merged.tombstones);
      dispatchUpdated(uid, pid);
    }
    const remoteSignature = hqProgressSignature(remoteStore, remoteTombstones);
    if (mergedSignature !== remoteSignature || readDirtyAt(uid, pid) > 0) {
      registerFlushListeners();
      dirtyScopes.set(scopeKey(uid, pid), { uid, profileId: pid });
      if (!readDirtyAt(uid, pid)) writeDirtyAt(uid, pid, Date.now());
      schedulePush(uid, pid, PUSH_IMMEDIATE_MS);
    }
  }
}

/**
 * Baixa e mescla o progresso do perfil (abrir Quadrinhos / login).
 * Cache de 10min por conta+perfil e dedupe: abrir a página não vira
 * leitura a cada visita; o snapshot do App mantém o tempo real.
 */
export async function fetchHqProgressFromCloud(
  uidArg?: string | null,
  profileIdArg?: string | null,
): Promise<HqProgressStore> {
  const uid = uidArg || auth.currentUser?.uid || null;
  const pid = sanitizeProfileId(profileIdArg || readActiveProfileId());
  if (!uid) return {};
  const local = () => readHqProgress(localStorage, uid, pid);
  if (auth.currentUser?.uid !== uid) return local();
  if (firestoreQuotaBackoffRemainingMs() > 0) return local();
  const key = scopeKey(uid, pid);
  const cachedAt = fetchCacheAt.get(key) || 0;
  if (Date.now() - cachedAt < FETCH_CACHE_MS) {
    // Cache vale mesmo sujo: reler o doc a cada abertura só queima
    // quota; o pendente é push, não fetch (snapshot mantém o real).
    if (readDirtyAt(uid, pid) > 0) schedulePush(uid, pid, PUSH_IMMEDIATE_MS);
    return local();
  }
  const existing = fetchInflight.get(key);
  if (existing) return existing;

  const run = (async (): Promise<HqProgressStore> => {
    try {
      let snap = await getDoc(doc(db, "usuarios", uid));
      if (!snap.exists()) snap = await getDoc(doc(db, "users", uid));
      if (auth.currentUser?.uid !== uid) return local();
      fetchCacheAt.set(key, Date.now());
      if (!snap.exists()) {
        // Sem doc: progresso local fica local (push não cria doc
        // sombra); sobe quando a conta tiver doc de verdade.
        const store = local();
        const tombstones = readHqProgressTombstones(localStorage, uid, pid);
        if (Object.keys(store).length > 0 || Object.keys(tombstones).length > 0) {
          markHqProgressDirty(uid, pid, { immediate: true });
        }
        return store;
      }
      noteFirestoreSuccess();
      applyRemoteHqProgress(snap.data(), uid);
      return local();
    } catch (error) {
      noteFirestoreError(error);
      console.warn("[Firestore Fetch] Erro ao baixar progresso HQ:", error);
      return local();
    } finally {
      fetchInflight.delete(key);
    }
  })();
  fetchInflight.set(key, run);
  return run;
}

/** Troca de conta: timers/caches do sync não vazam pra próxima. */
export function clearLocalHqProgressSyncState(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  inflightPushes.clear();
  rerunPushes.clear();
  fetchInflight.clear();
  fetchCacheAt.clear();
  failureCount.clear();
  retryNotBefore.clear();
  dirtyScopes.clear();
}
