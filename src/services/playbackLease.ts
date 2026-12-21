import { auth } from "./firebase";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { safeSessionStorage } from "../utils/safeStorage";
import { buildDeviceSessionPayload } from "./deviceSessionService";
import { readActiveProfileId, readActiveProfileName } from "./profileScope";

/**
 * Cliente fino do limite de telas simultâneas (servidor decide:
 * server/services/playbackLeases.ts). Uma sessão por abertura de
 * reprodução, por "slot" local (vod/live/cast): acquire ANTES de
 * tocar, heartbeat enquanto o player está aberto (pausado segura a
 * tela), release ao fechar. Troca de episódio/servidor/fallback/
 * título da sala/zap/mini/PiP reusam a sessão — só heartbeat.
 *
 * FAIL-OPEN: erro de rede/servidor/token nunca bloqueia; só o 409
 * (SCREEN_LIMIT/LEASE_REVOKED) é prova positiva. Sem lease por
 * fail-open, o heartbeat segue tentando registrar a sessão; se outra
 * tela ocupou a vaga nesse meio-tempo, o 409 revoga com overlay.
 *
 * Plus: 2 telas só em perfis diferentes (servidor compara o
 * profileId da sessão; base = 1 tela em qualquer perfil).
 * Offline/download local e trailer NÃO passam por aqui (isentos).
 * Login/dispositivos não são tocados: 3 aparelhos logados sem tocar
 * não criam lease nenhum.
 */

export type PlaybackLeaseKind = "vod" | "live" | "cast";
export type PlaybackLeaseSlot = "vod" | "live" | "cast";

export interface ActiveScreenInfo {
  label: string;
  deviceType: string;
  /** Nome do perfil que está tocando (Plus nomeia no overlay). */
  profileName: string;
  kind: PlaybackLeaseKind;
  startedAt: number;
}

export type PlaybackLeaseBlockReason = "limit" | "same-profile";

export interface PlaybackLeaseResult {
  status: "granted" | "blocked" | "fail-open";
  active: ActiveScreenInfo[];
  limit: number | null;
  reason: PlaybackLeaseBlockReason | null;
}

/** Heartbeat padrão; o servidor pode ajustar na resposta. */
export const PLAYBACK_LEASE_HEARTBEAT_MS = 25_000;
const ACQUIRE_TIMEOUT_MS = 4_000;

/**
 * Quem precisa de lease: reprodução streaming/cast. Arquivo local
 * (offline/download) e trailer são isentos — decisão pura p/ teste.
 */
export function playbackLeaseNeeded(input: {
  kind: PlaybackLeaseKind | "trailer";
  isOfflineLocal: boolean;
}): boolean {
  if (input.isOfflineLocal) return false;
  return input.kind === "vod" || input.kind === "live" || input.kind === "cast";
}

interface LeaseSession {
  slot: PlaybackLeaseSlot;
  kind: PlaybackLeaseKind;
  sessionId: string;
  leaseId: string | null;
  uid: string | null;
  state: "pending" | "granted" | "fail-open" | "blocked" | "revoked";
  heartbeatMs: number;
  timer: ReturnType<typeof setInterval> | null;
  onRevoked: ((active: ActiveScreenInfo[], reason: PlaybackLeaseBlockReason | null) => void) | null;
  /** Cast: quando false (sessão encerrada), o heartbeat libera sozinho. */
  stillActive: (() => boolean) | null;
  heartbeatInFlight: boolean;
  /** Sobe no pagehide: operação em voo da página morta não ressuscita
   *  lease já liberado quando o token finalmente resolve. */
  generation: number;
}

const sessions = new Map<PlaybackLeaseSlot, LeaseSession>();
/** Último token visto (memória): release após signOut/pagehide usa ele. */
let lastToken: string | null = null;
let lastTokenUid: string | null = null;
let lastTokenAtMs = 0;
let lifecycleBound = false;

const storageKey = (slot: PlaybackLeaseSlot) => `pi_playback_lease_${slot}`;

function newSessionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch { /* TV antiga */ }
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Sessão da abertura: sessionStorage guarda sessionId+leaseId p/ o
 * reload da mesma aba renovar o mesmo lease (sem autobloqueio);
 * fechar o player limpa, e a próxima abertura ganha sessão nova.
 */
function loadStoredSession(slot: PlaybackLeaseSlot, uid: string | null): { sessionId: string; leaseId: string | null } {
  try {
    const raw = safeSessionStorage.getItem(storageKey(slot));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.sessionId === "string" && parsed.sessionId &&
          (!parsed.uid || !uid || parsed.uid === uid)) {
        return {
          sessionId: parsed.sessionId,
          leaseId: typeof parsed.leaseId === "string" && parsed.leaseId ? parsed.leaseId : null,
        };
      }
    }
  } catch { /* storage bloqueado: sessão só em memória */ }
  return { sessionId: newSessionId(), leaseId: null };
}

function storeSession(session: LeaseSession): void {
  try {
    safeSessionStorage.setItem(storageKey(session.slot), JSON.stringify({
      sessionId: session.sessionId,
      leaseId: session.leaseId,
      uid: session.uid,
    }));
  } catch { /* best-effort */ }
}

function clearStoredSession(slot: PlaybackLeaseSlot): void {
  try { safeSessionStorage.removeItem(storageKey(slot)); } catch { /* best-effort */ }
}

async function currentToken(): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) return lastToken;
  try {
    // getIdToken pendurado (rede/token refresh) não pode prender
    // acquire/heartbeat/release: teto de 3s, cai p/ último token.
    const token = await Promise.race([
      user.getIdToken(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("getIdToken timeout")), 3_000)),
    ]);
    lastToken = token;
    lastTokenUid = user.uid;
    lastTokenAtMs = Date.now();
    return token;
  } catch {
    return lastTokenUid === user.uid ? lastToken : null;
  }
}

function leaseRequestBody(session: LeaseSession): Record<string, unknown> {
  const device = buildDeviceSessionPayload();
  let profileId = "";
  let profileName = "";
  try {
    profileId = readActiveProfileId();
    profileName = readActiveProfileName();
  } catch { /* perfil padrão */ }
  return {
    deviceId: device.id,
    sessionId: session.sessionId,
    leaseId: session.leaseId || "",
    label: device.name,
    deviceType: device.type,
    profileId,
    profileName,
    kind: session.kind,
  };
}

export interface LeaseRequestSnapshot {
  body: Record<string, unknown>;
  token: string | null;
}

/**
 * Snapshot síncrono do pedido (corpo + token em memória): pagehide/
 * release/signOut capturam ANTES de zerar leaseId/sair da conta.
 * Sem isto o postLease aguardava getIdToken e só então lia
 * session.leaseId — já zerado no pagehide (leaseId:"" não remove
 * nada no servidor) — e o fetch keepalive nem era disparado se a
 * página morresse durante o await. Token de outra conta (troca de
 * usuário no meio) nunca assina o release da sessão antiga.
 */
export function captureLeaseSnapshot(
  body: Record<string, unknown>,
  token: string | null,
  tokenUid: string | null,
  sessionUid: string | null,
): LeaseRequestSnapshot {
  return {
    body: { ...body },
    token: token && (!tokenUid || !sessionUid || tokenUid === sessionUid) ? token : null,
  };
}

function snapshotSession(session: LeaseSession, leaseIdOverride?: string): LeaseRequestSnapshot {
  const body = leaseRequestBody(session);
  if (leaseIdOverride) body.leaseId = leaseIdOverride;
  // ID token vive ~1h: snapshot só assina com token fresco (<45min,
  // heartbeat renova a cada tick); velho cai p/ getIdToken no envio.
  const freshToken = Date.now() - lastTokenAtMs < 45 * 60_000 ? lastToken : null;
  return captureLeaseSnapshot(body, freshToken, lastTokenUid, session.uid);
}

async function postLease(
  operation: "acquire" | "heartbeat" | "release" | "takeover",
  session: LeaseSession,
  options?: {
    keepalive?: boolean;
    timeoutMs?: number;
    snapshot?: LeaseRequestSnapshot;
    /** Reavaliado após o await do token, antes do fetch: sessão
     *  liberada/pagehide no meio cancela o envio (sem ressuscitar). */
    shouldSend?: () => boolean;
  },
): Promise<{ status: number; data: any } | null> {
  // Corpo capturado já na chamada (antes de qualquer await): quem
  // zera leaseId depois (pagehide) não muda o pedido em voo. Com
  // token no snapshot o fetch sai SÍNCRONO (keepalive de verdade no
  // pagehide); sem token em memória, cai p/ getIdToken como antes.
  const snapshot = options?.snapshot ?? snapshotSession(session);
  // Token do snapshot só p/ release explícito (pagehide/fechar/
  // signOut): acquire/heartbeat sempre renovam via getIdToken —
  // reusar o token em memória p/ sempre expiraria em ~1h e o
  // heartbeat passaria a levar 401 com o player aberto.
  const token = options?.snapshot
    ? (snapshot.token ?? (await currentToken()))
    : await currentToken();
  if (!token) return null;
  if (options?.shouldSend && !options.shouldSend()) return null;
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), options?.timeoutMs ?? ACQUIRE_TIMEOUT_MS)
    : null;
  try {
    const res = await fetch(`${getApiBaseUrl()}/api/playback-lease/${operation}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(snapshot.body),
      keepalive: options?.keepalive === true,
      signal: controller?.signal,
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseActive(data: any): ActiveScreenInfo[] {
  if (!Array.isArray(data?.active)) return [];
  return data.active
    .filter((item: any) => item && typeof item.label === "string")
    .map((item: any) => ({
      label: item.label,
      deviceType: typeof item.deviceType === "string" ? item.deviceType : "mobile",
      profileName: typeof item.profileName === "string" ? item.profileName : "",
      kind: item.kind === "live" || item.kind === "cast" ? item.kind : "vod",
      startedAt: typeof item.startedAt === "number" ? item.startedAt : 0,
    }));
}

function parseReason(data: any): PlaybackLeaseBlockReason | null {
  return data?.reason === "same-profile" ? "same-profile"
    : data?.reason === "limit" ? "limit" : null;
}

function stopHeartbeat(session: LeaseSession): void {
  if (session.timer) {
    clearInterval(session.timer);
    session.timer = null;
  }
}

function startHeartbeat(session: LeaseSession): void {
  stopHeartbeat(session);
  session.timer = setInterval(() => {
    void heartbeat(session);
  }, session.heartbeatMs);
}

async function heartbeat(session: LeaseSession): Promise<void> {
  if (session.heartbeatInFlight) return;
  if (sessions.get(session.slot) !== session) return;
  if (session.state === "blocked" || session.state === "revoked") return;
  // Cast encerrado fora da página (fechar player/logout): libera a
  // tela em vez de segurar lease de uma TV que já parou.
  if (session.stillActive && !session.stillActive()) {
    releasePlaybackLease(session.slot);
    return;
  }
  session.heartbeatInFlight = true;
  const generation = session.generation;
  try {
    const result = await postLease("heartbeat", session, {
      timeoutMs: 8_000,
      shouldSend: () =>
        sessions.get(session.slot) === session && session.generation === generation,
    });
    if (sessions.get(session.slot) !== session || session.generation !== generation) {
      // Liberou/pagehide enquanto o heartbeat voava e o servidor
      // (re)criou lease: devolve na hora em vez de segurar a tela
      // até o TTL. Se a página voltou (bfcache), heartbeat novo
      // readquire em seguida — o intervalo de 25s não vira janela.
      const orphanLeaseId =
        result?.status === 200 && typeof result.data?.leaseId === "string"
          ? result.data.leaseId
          : null;
      if (orphanLeaseId && (sessions.get(session.slot) !== session || orphanLeaseId !== session.leaseId)) {
        void postLease("release", session, {
          keepalive: true,
          timeoutMs: 3_000,
          snapshot: snapshotSession(session, orphanLeaseId),
        });
      }
      // heartbeat() já barra blocked/revoked na entrada.
      if (sessions.get(session.slot) === session &&
          typeof document !== "undefined" && document.visibilityState === "visible") {
        setTimeout(() => { void heartbeat(session); }, 0);
      }
      return;
    }
    if (!result) return; // rede: fail-open, tenta no próximo tick
    if (result.status === 409) {
      // Prova positiva: outro aparelho assumiu (takeover) ou a vaga
      // foi ocupada enquanto estávamos sem lease. Pausa com overlay.
      session.state = "revoked";
      session.leaseId = null;
      stopHeartbeat(session);
      storeSession(session);
      try { session.onRevoked?.(parseActive(result.data), parseReason(result.data)); } catch { /* overlay */ }
      return;
    }
    if (result.status === 200 && result.data?.success) {
      if (typeof result.data.leaseId === "string" && result.data.leaseId) {
        session.leaseId = result.data.leaseId;
        session.state = "granted";
        storeSession(session);
      }
      if (typeof result.data.heartbeatMs === "number" && result.data.heartbeatMs >= 5_000 &&
          result.data.heartbeatMs !== session.heartbeatMs) {
        session.heartbeatMs = result.data.heartbeatMs;
        startHeartbeat(session);
      }
    }
    // 401/5xx: fail-open silencioso, próximo tick tenta de novo.
  } finally {
    session.heartbeatInFlight = false;
  }
}

/**
 * pagehide: release keepalive de todas as sessões (fechar aba/app
 * libera rápido; o TTL de 75s é a rede de segurança). Se a página
 * voltar do bfcache, pageshow/visibility disparam heartbeat imediato
 * e a sessão readquire — ou descobre revogação se outro assumiu.
 */
function bindLifecycle(): void {
  if (lifecycleBound || typeof window === "undefined") return;
  lifecycleBound = true;
  window.addEventListener("pagehide", () => {
    for (const session of sessions.values()) {
      // Timer para no pagehide: heartbeat em página morta/bfcache só
      // gastava bateria e podia readquirir lease já liberado.
      stopHeartbeat(session);
      session.generation += 1;
      if (session.state === "blocked" || session.state === "revoked") continue;
      // Snapshot ANTES de zerar: o corpo leva o leaseId real e o
      // token em memória dispara o fetch keepalive síncrono.
      const snapshot = snapshotSession(session);
      session.leaseId = null;
      void postLease("release", session, { keepalive: true, timeoutMs: 3_000, snapshot });
    }
  });
  const revive = () => {
    for (const session of sessions.values()) {
      if (session.state !== "blocked" && session.state !== "revoked") {
        startHeartbeat(session);
        void heartbeat(session);
      }
    }
  };
  window.addEventListener("pageshow", revive);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") revive();
  });
}

function getOrCreateSession(
  slot: PlaybackLeaseSlot,
  kind: PlaybackLeaseKind,
  onRevoked?: (active: ActiveScreenInfo[], reason: PlaybackLeaseBlockReason | null) => void,
): LeaseSession {
  const existing = sessions.get(slot);
  if (existing) {
    existing.kind = kind;
    if (onRevoked) existing.onRevoked = onRevoked;
    return existing;
  }
  const uid = auth.currentUser?.uid || null;
  const stored = loadStoredSession(slot, uid);
  const session: LeaseSession = {
    slot,
    kind,
    sessionId: stored.sessionId,
    leaseId: stored.leaseId,
    uid,
    state: "pending",
    heartbeatMs: PLAYBACK_LEASE_HEARTBEAT_MS,
    timer: null,
    onRevoked: onRevoked || null,
    stillActive: null,
    heartbeatInFlight: false,
    generation: 0,
  };
  sessions.set(slot, session);
  storeSession(session);
  bindLifecycle();
  return session;
}

/**
 * Acquire antes de reproduzir. Sessão já concedida neste slot
 * (troca de título/episódio da sala, reabrir o mesmo player) só
 * renova — nunca autobloqueia. `takeover` é o "Assistir aqui"
 * explícito: encerra o outro aparelho no servidor.
 */
export async function acquirePlaybackLease(
  slot: PlaybackLeaseSlot,
  kind: PlaybackLeaseKind,
  options?: {
    takeover?: boolean;
    onRevoked?: (active: ActiveScreenInfo[], reason: PlaybackLeaseBlockReason | null) => void;
  },
): Promise<PlaybackLeaseResult> {
  const session = getOrCreateSession(slot, kind, options?.onRevoked);
  session.uid = auth.currentUser?.uid || session.uid;

  // Sem conta (dev) não há o que limitar: fail-open sem heartbeat.
  if (!auth.currentUser) {
    session.state = "fail-open";
    return { status: "fail-open", active: [], limit: null, reason: null };
  }
  if (session.state === "granted" && !options?.takeover) {
    void heartbeat(session);
    return { status: "granted", active: [], limit: null, reason: null };
  }

  const wasPlaying = session.state === "granted" || session.state === "fail-open";
  const generation = session.generation;
  const result = await postLease(options?.takeover ? "takeover" : "acquire", session, {
    shouldSend: () =>
      sessions.get(slot) === session && session.generation === generation,
  });
  if (sessions.get(slot) !== session || session.generation !== generation) {
    // Fechou/pagehide enquanto adquiria: não ressuscita sessão
    // liberada — e se o fetch já tinha saído e o servidor criou o
    // lease depois do release, devolve esse lease órfão na hora.
    const orphanLeaseId =
      result?.status === 200 && typeof result.data?.leaseId === "string"
        ? result.data.leaseId
        : null;
    if (orphanLeaseId && (sessions.get(session.slot) !== session || orphanLeaseId !== session.leaseId)) {
      void postLease("release", session, {
        keepalive: true,
        timeoutMs: 3_000,
        snapshot: snapshotSession(session, orphanLeaseId),
      });
    }
    if (sessions.get(slot) === session) {
      // pagehide no meio: sessão segue p/ o bfcache; heartbeat do
      // revive readquire. Sem heartbeat novo em página morta.
      session.leaseId = null;
      session.state = "fail-open";
      storeSession(session);
    }
    return { status: "fail-open", active: [], limit: null, reason: null };
  }
  if (result?.status === 409) {
    session.state = wasPlaying ? "revoked" : "blocked";
    session.leaseId = null;
    stopHeartbeat(session);
    storeSession(session);
    const active = parseActive(result.data);
    const reason = parseReason(result.data);
    // Já estava tocando (fail-open/revogado): pausa já, sem esperar
    // o próximo heartbeat descobrir.
    if (wasPlaying) {
      try { session.onRevoked?.(active, reason); } catch { /* overlay */ }
    }
    return {
      status: "blocked",
      active,
      limit: typeof result.data?.limit === "number" ? result.data.limit : null,
      reason,
    };
  }
  if (result?.status === 200 && result.data?.success &&
      typeof result.data.leaseId === "string" && result.data.leaseId) {
    session.leaseId = result.data.leaseId;
    session.state = "granted";
    if (typeof result.data.heartbeatMs === "number" && result.data.heartbeatMs >= 5_000) {
      session.heartbeatMs = result.data.heartbeatMs;
    }
    storeSession(session);
    startHeartbeat(session);
    return {
      status: "granted",
      active: [],
      limit: typeof result.data.limit === "number" ? result.data.limit : null,
      reason: null,
    };
  }
  // Fail-open (rede/servidor/token): toca e o heartbeat registra
  // quando der; só um 409 futuro pode revogar.
  session.state = "fail-open";
  startHeartbeat(session);
  return { status: "fail-open", active: [], limit: null, reason: null };
}

/** Sessão concedida/registrando neste slot (reabertura sem fricção). */
export function hasPlaybackLeaseSession(slot: PlaybackLeaseSlot): boolean {
  const session = sessions.get(slot);
  return !!session && (session.state === "granted" || session.state === "fail-open");
}

/** Cast: heartbeat libera sozinho quando a sessão de cast acaba. */
export function setPlaybackLeaseStillActive(
  slot: PlaybackLeaseSlot,
  checker: (() => boolean) | null,
): void {
  const session = sessions.get(slot);
  if (session) session.stillActive = checker;
}

/** Fecha a abertura: para heartbeat e libera a tela (best-effort). */
export function releasePlaybackLease(slot: PlaybackLeaseSlot): void {
  const session = sessions.get(slot);
  if (!session) {
    clearStoredSession(slot);
    return;
  }
  // Snapshot síncrono antes de soltar a sessão: corpo com leaseId
  // real + token em memória (signOut/troca de conta logo depois não
  // troca a assinatura nem espera getIdToken p/ disparar o fetch).
  const snapshot = snapshotSession(session);
  sessions.delete(slot);
  stopHeartbeat(session);
  clearStoredSession(slot);
  if (session.state !== "blocked" && session.state !== "revoked") {
    void postLease("release", session, { keepalive: true, timeoutMs: 3_000, snapshot });
  }
}

/** Logout/troca de conta: libera todas as telas deste aparelho. */
export function releaseAllPlaybackLeases(): void {
  for (const slot of [...sessions.keys()]) releasePlaybackLease(slot);
}
