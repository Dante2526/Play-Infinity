import { db, auth } from "./firebase";
import { fetchUserDocShared, resolveUserDocRef } from "./userDocCloudFetch";
import { isAdminEmail, readCachedSubscription } from "../utils/subscriptionStatus";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { firestoreQuotaBackoffRemainingMs, noteFirestoreError, noteFirestoreSuccess } from "./firestoreQuotaBackoff";
import {
  DEFAULT_PROFILE_ID,
  PROFILES_STORAGE_KEY,
  PROFILES_UPDATED_EVENT,
  PROFILE_SWITCHED_EVENT,
  sanitizeProfileId,
  resetActiveProfileCache,
} from "./profileScope";

export {
  DEFAULT_PROFILE_ID,
  PROFILES_STORAGE_KEY,
  PROFILES_UPDATED_EVENT,
  PROFILE_SWITCHED_EVENT,
} from "./profileScope";

/**
 * Perfis de visualização (adulto/criança) da conta — nome + avatar
 * simples (preset de cor/ícone, sem upload e sem custo).
 *
 * Migração/retrocompatibilidade: sem nenhum dado gravado, existe só o
 * perfil padrão "Principal" (adulto), que herda histórico/favoritos/
 * onde-parei atuais porque os serviços usam as chaves/campos legados
 * para ele (ver profileScope). A lista de perfis sincroniza na nuvem
 * no campo irmão `perfis` (cliente antigo ignora e não apaga: writes
 * dele são merge por campo). O perfil ATIVO é por aparelho (TV da sala
 * pode estar na criança enquanto o celular está no adulto).
 */

export type ProfileKind = "adult" | "kids";

export interface ViewerProfile {
  id: string;
  name: string;
  kind: ProfileKind;
  /** Preset de avatar (cor+ícone) — ver PROFILE_AVATARS. */
  avatar: string;
  createdAt: number;
  updatedAt: number;
}

export interface ProfilesStore {
  profiles: ViewerProfile[];
  activeId: string;
  /** Tombstones de perfis apagados (id -> ts), p/ merge não ressuscitar. */
  deleted: Record<string, number>;
  updatedAt: number;
}

/**
 * Limite de perfis por plano (decisão do dono 2026-12-17):
 * base/legado/teste (R$ 12,99) = 1 perfil normal + 1 Kids
 * (2 no total, contando o Principal); Plus (R$ 17) = 2 perfis
 * normais + 1 Kids (3 no total). Vitalício/admin = quantos
 * quiser, sem teto. Conta que já tem mais que o teto não perde
 * nada: perfis existentes seguem usáveis/editáveis, só não cria
 * novo até ficar abaixo do teto daquele tipo.
 */
export const PROFILE_LIMIT_ADULT_BASE = 1;
export const PROFILE_LIMIT_ADULT_PLUS = 2;
export const PROFILE_LIMIT_KIDS = 1;

export interface ProfilePlanStatus {
  isPremium?: boolean;
  isPlus?: boolean;
  isVitalicio?: boolean;
  isAdmin?: boolean;
}

export interface ProfileLimits {
  /** null = sem limite daquele tipo. */
  adult: number | null;
  kids: number | null;
  unlimited: boolean;
}

export function profileLimitsForPlan(status?: ProfilePlanStatus | null): ProfileLimits {
  if (status?.isVitalicio || status?.isAdmin) {
    return { adult: null, kids: null, unlimited: true };
  }
  // Plus só com plano ativo (isPremium): Plus vencido volta ao
  // teto do base, igual download/telas. Sem prova de plano, vale
  // o teto do base (1 + Kids) como padrão.
  const adult = status?.isPlus && status?.isPremium
    ? PROFILE_LIMIT_ADULT_PLUS
    : PROFILE_LIMIT_ADULT_BASE;
  return { adult, kids: PROFILE_LIMIT_KIDS, unlimited: false };
}

/** Rótulo honesto do teto p/ mensagens, por plano. */
export function profileLimitLabel(status?: ProfilePlanStatus | null): string {
  const limits = profileLimitsForPlan(status);
  if (limits.unlimited) return "quantos perfis quiser";
  return limits.adult === PROFILE_LIMIT_ADULT_PLUS
    ? "2 perfis + 1 Kids (3 no total)"
    : "1 perfil + 1 Kids (2 no total)";
}

export function countProfilesByKind(
  profiles: Array<Pick<ViewerProfile, "kind">>,
): { adult: number; kids: number } {
  let adult = 0;
  let kids = 0;
  for (const profile of profiles || []) {
    if (profile?.kind === "kids") kids += 1;
    else adult += 1;
  }
  return { adult, kids };
}

/** Pode criar um perfil novo deste tipo sem passar do teto do plano? */
export function canCreateProfileKind(
  profiles: Array<Pick<ViewerProfile, "kind">>,
  kind: ProfileKind,
  status?: ProfilePlanStatus | null,
): boolean {
  const limits = profileLimitsForPlan(status);
  const cap = kind === "kids" ? limits.kids : limits.adult;
  if (cap === null) return true;
  return countProfilesByKind(profiles)[kind] < cap;
}

/**
 * Pode trocar o tipo deste perfil? Editar nome/avatar nunca é
 * barrado; trocar adulto<->kids só se o resultado couber no teto
 * (conta acima do teto que troca p/ caber é liberada).
 */
export function canChangeProfileKind(
  profiles: ViewerProfile[],
  id: string,
  nextKind: ProfileKind,
  status?: ProfilePlanStatus | null,
): boolean {
  const limits = profileLimitsForPlan(status);
  if (limits.unlimited) return true;
  const target = (profiles || []).find((profile) => profile.id === id);
  if (!target || target.kind === nextKind) return true;
  const counts = countProfilesByKind(profiles);
  counts[target.kind] -= 1;
  counts[nextKind] += 1;
  return counts.adult <= (limits.adult ?? Infinity) &&
    counts.kids <= (limits.kids ?? Infinity);
}

export const PROFILE_AVATARS: Array<{ id: string; label: string; gradient: string }> = [
  { id: "laranja", label: "Laranja", gradient: "from-orange-600 to-amber-400" },
  { id: "azul", label: "Azul", gradient: "from-blue-600 to-cyan-400" },
  { id: "verde", label: "Verde", gradient: "from-emerald-600 to-lime-400" },
  { id: "roxo", label: "Roxo", gradient: "from-violet-600 to-fuchsia-400" },
  { id: "rosa", label: "Rosa", gradient: "from-pink-600 to-rose-400" },
  { id: "vermelho", label: "Vermelho", gradient: "from-red-600 to-orange-400" },
];

export function profileAvatarGradient(avatar: string | undefined): string {
  return PROFILE_AVATARS.find((a) => a.id === avatar)?.gradient || PROFILE_AVATARS[0].gradient;
}

export function defaultViewerProfile(now = 0): ViewerProfile {
  return {
    id: DEFAULT_PROFILE_ID,
    name: "Principal",
    kind: "adult",
    avatar: "laranja",
    createdAt: now,
    updatedAt: now,
  };
}

function sanitizeProfile(raw: any): ViewerProfile | null {
  if (!raw || typeof raw !== "object") return null;
  const id = sanitizeProfileId(raw.id);
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 24) : "";
  return {
    id,
    name: name || (id === DEFAULT_PROFILE_ID ? "Principal" : "Perfil"),
    kind: raw.kind === "kids" ? "kids" : "adult",
    avatar: PROFILE_AVATARS.some((a) => a.id === raw.avatar) ? raw.avatar : "laranja",
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : 0,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
  };
}

/** Normaliza qualquer formato gravado; sempre existe o perfil padrão. */
export function sanitizeProfilesStore(raw: unknown): ProfilesStore {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, any>) : {};
  const deleted: Record<string, number> = {};
  if (obj.deleted && typeof obj.deleted === "object") {
    for (const [id, ts] of Object.entries(obj.deleted)) {
      const cleanId = sanitizeProfileId(id);
      if (cleanId !== DEFAULT_PROFILE_ID && Number(ts) > 0) deleted[cleanId] = Number(ts);
    }
  }
  const byId = new Map<string, ViewerProfile>();
  const list = Array.isArray(obj.profiles) ? obj.profiles : [];
  for (const rawProfile of list) {
    const profile = sanitizeProfile(rawProfile);
    if (!profile) continue;
    // Tombstone mais novo que a última edição = perfil apagado.
    if (deleted[profile.id] && deleted[profile.id] >= profile.updatedAt) continue;
    const current = byId.get(profile.id);
    if (!current || profile.updatedAt >= current.updatedAt) byId.set(profile.id, profile);
  }
  if (!byId.has(DEFAULT_PROFILE_ID)) byId.set(DEFAULT_PROFILE_ID, defaultViewerProfile());
  const profiles = [...byId.values()]
    .sort((a, b) =>
      a.id === DEFAULT_PROFILE_ID ? -1 : b.id === DEFAULT_PROFILE_ID ? 1 : a.createdAt - b.createdAt,
    );
  // Sem corte: conta acima do teto mantém todos os perfis.
  const activeId = profiles.some((p) => p.id === obj.activeId)
    ? sanitizeProfileId(obj.activeId)
    : DEFAULT_PROFILE_ID;
  return {
    profiles,
    activeId,
    deleted,
    updatedAt: Number.isFinite(Number(obj.updatedAt)) ? Number(obj.updatedAt) : 0,
  };
}

/**
 * Merge local x nuvem por perfil (updatedAt vence; tombstone vence
 * edição antiga). O perfil ativo local é preservado (é por aparelho).
 */
export function mergeProfilesStores(localRaw: unknown, remoteRaw: unknown): ProfilesStore {
  const local = sanitizeProfilesStore(localRaw);
  const remote = sanitizeProfilesStore(remoteRaw);
  const deleted: Record<string, number> = { ...local.deleted };
  for (const [id, ts] of Object.entries(remote.deleted)) {
    deleted[id] = Math.max(deleted[id] || 0, ts);
  }
  const byId = new Map<string, ViewerProfile>();
  for (const profile of [...remote.profiles, ...local.profiles]) {
    const current = byId.get(profile.id);
    if (!current || profile.updatedAt >= current.updatedAt) byId.set(profile.id, profile);
  }
  const merged = sanitizeProfilesStore({
    profiles: [...byId.values()],
    activeId: local.activeId,
    deleted,
    updatedAt: Math.max(local.updatedAt, remote.updatedAt),
  });
  return merged;
}

// ---------------------------------------------------------------------------
// Storage local + eventos
// ---------------------------------------------------------------------------

let cachedRaw: string | null | undefined = undefined;
let cachedStore: ProfilesStore = sanitizeProfilesStore(null);

export function getProfilesStore(): ProfilesStore {
  try {
    const raw = localStorage.getItem(PROFILES_STORAGE_KEY);
    if (raw === cachedRaw) return cachedStore;
    cachedRaw = raw;
    cachedStore = sanitizeProfilesStore(raw ? JSON.parse(raw) : null);
    return cachedStore;
  } catch {
    return cachedStore;
  }
}

export function listViewerProfiles(): ViewerProfile[] {
  return getProfilesStore().profiles;
}

export function getActiveProfile(): ViewerProfile {
  const store = getProfilesStore();
  return store.profiles.find((p) => p.id === store.activeId) || store.profiles[0];
}

export function isKidsProfileActive(): boolean {
  return getActiveProfile().kind === "kids";
}

function persistProfilesStore(store: ProfilesStore, opts: { switched?: boolean; sync?: boolean } = {}): ProfilesStore {
  const clean = sanitizeProfilesStore(store);
  cachedStore = clean;
  try {
    const serialized = JSON.stringify(clean);
    localStorage.setItem(PROFILES_STORAGE_KEY, serialized);
    cachedRaw = serialized;
  } catch { /* segue em memória */ }
  resetActiveProfileCache();
  try {
    window.dispatchEvent(new CustomEvent(PROFILES_UPDATED_EVENT, { detail: clean }));
    if (opts.switched) {
      window.dispatchEvent(new CustomEvent(PROFILE_SWITCHED_EVENT, { detail: clean }));
      // Superfícies de histórico/favoritos/assistidos relêem do escopo
      // do novo perfil sem precisar conhecer perfis.
      window.dispatchEvent(new CustomEvent("playinfinity:history_updated"));
      window.dispatchEvent(new CustomEvent("playinfinity:favorites_updated"));
      window.dispatchEvent(new CustomEvent("playinfinity:watched_updated"));
    }
  } catch {}
  if (opts.sync !== false) syncProfilesToCloud(clean);
  return clean;
}

/** Zera caches em memória (troca de conta; storage limpo pelo safeStorage). */
export function clearLocalProfilesState(): void {
  // Timer pendente da conta anterior não grava na próxima.
  if (syncTimer) { clearTimeout(syncTimer); syncTimer = null; }
  cachedRaw = undefined;
  cachedStore = sanitizeProfilesStore(null);
  resetActiveProfileCache();
}

function newProfileId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `p${Date.now().toString(36)}${rand}`.slice(0, 40);
}

export function createViewerProfile(
  input: {
    name: string;
    kind: ProfileKind;
    avatar?: string;
  },
  liveStatus?: ProfilePlanStatus | null,
): ViewerProfile | null {
  const kind: ProfileKind = input.kind === "kids" ? "kids" : "adult";
  // Trava por plano (decisão do dono 2026-12-17): base/legado/
  // teste têm 1 perfil normal + 1 Kids, Plus tem 2 + 1 Kids;
  // vitalício/admin sem teto. Criar
  // exige plano pago ativo (isPremium cobre base/Plus/legado) ou
  // vitalício — download segue Plus/vitalício, isto é só perfil.
  // A UI decide com o status vivo e mostra a mensagem do teto;
  // aqui, status vivo ou cache DESTE dono confirmando, barra
  // criação direta fora da UI. Sem prova de plano, não barra por
  // plano (a UI decide), mas o teto do base (1+Kids) é o padrão.
  let status: ProfilePlanStatus | null = liveStatus ?? null;
  try {
    if (isAdminEmail(auth?.currentUser?.email)) {
      status = { ...status, isAdmin: true, isVitalicio: true };
    } else if (!status) {
      const cached = readCachedSubscription();
      const uid = auth?.currentUser?.uid;
      if (cached && uid && cached.uid === uid) status = cached;
    }
    if (status && !(status.isVitalicio || status.isAdmin || status.isPremium)) {
      return null;
    }
  } catch { /* cache ilegível: UI decide */ }
  const store = getProfilesStore();
  if (!canCreateProfileKind(store.profiles, kind, status)) return null;
  const now = Date.now();
  const profile: ViewerProfile = {
    id: newProfileId(),
    name: (input.name || "").trim().slice(0, 24) || (kind === "kids" ? "Criança" : "Perfil"),
    kind,
    avatar: PROFILE_AVATARS.some((a) => a.id === input.avatar)
      ? (input.avatar as string)
      : kind === "kids"
        ? "verde"
        : "azul",
    createdAt: now,
    updatedAt: now,
  };
  persistProfilesStore({
    ...store,
    profiles: [...store.profiles, profile],
    updatedAt: now,
  });
  return profile;
}

export function updateViewerProfile(
  id: string,
  patch: Partial<Pick<ViewerProfile, "name" | "kind" | "avatar">>,
  liveStatus?: ProfilePlanStatus | null,
): ViewerProfile | null {
  const store = getProfilesStore();
  const targetId = sanitizeProfileId(id);
  const existing = store.profiles.find((p) => p.id === targetId);
  if (!existing) return null;
  // Troca de tipo respeita o mesmo teto do plano (base 1+Kids,
  // Plus 2+Kids; vitalício
  // livre). Nome/avatar editam sempre, mesmo acima do teto.
  let status: ProfilePlanStatus | null = liveStatus ?? null;
  try {
    if (isAdminEmail(auth?.currentUser?.email)) {
      status = { ...status, isAdmin: true, isVitalicio: true };
    } else if (!status) {
      const cached = readCachedSubscription();
      const uid = auth?.currentUser?.uid;
      if (cached && uid && cached.uid === uid) status = cached;
    }
  } catch { /* sem prova: teto padrão do base, 1+Kids */ }
  const nextKind: ProfileKind = targetId === DEFAULT_PROFILE_ID
    ? "adult"
    : patch.kind === "kids" ? "kids" : patch.kind === "adult" ? "adult" : existing.kind;
  if (!canChangeProfileKind(store.profiles, targetId, nextKind, status)) return null;
  const now = Date.now();
  const updated: ViewerProfile = {
    ...existing,
    name: typeof patch.name === "string" && patch.name.trim()
      ? patch.name.trim().slice(0, 24)
      : existing.name,
    // O perfil padrão herda os dados legados: virar criança filtraria o
    // catálogo dele, então o tipo dele é fixo adulto.
    kind: nextKind,
    avatar: PROFILE_AVATARS.some((a) => a.id === patch.avatar) ? (patch.avatar as string) : existing.avatar,
    updatedAt: now,
  };
  persistProfilesStore({
    ...store,
    profiles: store.profiles.map((p) => (p.id === targetId ? updated : p)),
    updatedAt: now,
  });
  return updated;
}

/**
 * Apaga um perfil (nunca o padrão) e os dados locais escopados dele.
 * Dados na nuvem do perfil ficam órfãos no campo por-perfil (sem o
 * perfil na lista, nenhum cliente os lê); apagar de lá exigiria
 * reescrever os mapas inteiros e arriscar os outros perfis.
 */
export function deleteViewerProfile(id: string): boolean {
  const targetId = sanitizeProfileId(id);
  if (targetId === DEFAULT_PROFILE_ID) return false;
  const store = getProfilesStore();
  if (!store.profiles.some((p) => p.id === targetId)) return false;
  const now = Date.now();
  try {
    const suffix = `__p_${targetId}`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.endsWith(suffix)) localStorage.removeItem(key);
    }
  } catch {}
  const wasActive = store.activeId === targetId;
  persistProfilesStore(
    {
      profiles: store.profiles.filter((p) => p.id !== targetId),
      activeId: wasActive ? DEFAULT_PROFILE_ID : store.activeId,
      deleted: { ...store.deleted, [targetId]: now },
      updatedAt: now,
    },
    { switched: wasActive },
  );
  return true;
}

/** Troca rápida de perfil neste aparelho. */
export function switchViewerProfile(id: string): ViewerProfile {
  const store = getProfilesStore();
  const targetId = sanitizeProfileId(id);
  const target = store.profiles.find((p) => p.id === targetId) || store.profiles[0];
  if (target.id === store.activeId) return target;
  // Ativo é por aparelho: não sincroniza a troca para a nuvem.
  persistProfilesStore({ ...store, activeId: target.id }, { switched: true, sync: false });
  return target;
}

// ---------------------------------------------------------------------------
// Nuvem: campo irmão `perfis` (cliente antigo ignora, não apaga)
// ---------------------------------------------------------------------------

let syncTimer: ReturnType<typeof setTimeout> | null = null;

function syncProfilesToCloud(store: ProfilesStore): void {
  if (syncTimer) clearTimeout(syncTimer);
  // Conta capturada no agendamento: troca rápida de conta nos 800ms
  // não grava perfis da anterior no doc da nova.
  const capturedUid = auth?.currentUser?.uid;
  syncTimer = setTimeout(async () => {
    syncTimer = null;
    const user = auth?.currentUser;
    if (!user || user.uid !== capturedUid) return;
    if (firestoreQuotaBackoffRemainingMs() > 0) return;
    try {
      const { activeId: _activeId, ...cloudStore } = store;
      const userRef = await resolveUserDocRef(user.uid);
      if (!userRef || auth?.currentUser?.uid !== capturedUid) return;
      await setDoc(userRef, { perfis: cloudStore }, { merge: true });
      noteFirestoreSuccess();
    } catch (e) {
      noteFirestoreError(e);
      console.warn("[Firestore Sync] Falha ao sincronizar perfis:", e);
    }
  }, 800);
}

/** Aplica a lista de perfis vinda da nuvem (snapshot/fetch), sem loop. */
export function applyRemoteProfiles(remoteRaw: unknown): boolean {
  if (!remoteRaw || typeof remoteRaw !== "object") return false;
  const merged = mergeProfilesStores(getProfilesStore(), remoteRaw);
  const local = getProfilesStore();
  if (JSON.stringify(merged.profiles) === JSON.stringify(local.profiles) &&
      JSON.stringify(merged.deleted) === JSON.stringify(local.deleted)) {
    return false;
  }
  const activeChanged = merged.activeId !== local.activeId;
  persistProfilesStore(merged, { switched: activeChanged, sync: false });
  return true;
}

export async function fetchProfilesFromCloud(): Promise<void> {
  const user = auth?.currentUser;
  if (!user) return;
  if (firestoreQuotaBackoffRemainingMs() > 0) return;
  const capturedUid = user.uid;
  try {
    const snap = await fetchUserDocShared(user.uid);
    if (auth?.currentUser?.uid !== capturedUid || !snap.exists) return;
    const data = snap.data || {};
    if (data.perfis) {
      applyRemoteProfiles(data.perfis);
    } else if (getProfilesStore().profiles.length > 1) {
      // Conta antiga sem campo perfis, mas este aparelho já criou
      // perfis: sobe a lista (migração) sem tocar nos campos legados.
      syncProfilesToCloud(getProfilesStore());
    }
  } catch (e) {
    noteFirestoreError(e);
    console.warn("[Firestore Fetch] Erro ao baixar perfis:", e);
  }
}
