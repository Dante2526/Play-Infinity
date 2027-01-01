import { useCallback, useEffect, useRef, useState } from "react";
import {
  WatchPartyError,
  createWatchRoom,
  currentPartyUser,
  joinWatchRoom,
  leaveWatchRoom,
  publishWatchRoom,
  sendWatchChatMessage,
  subscribeWatchChat,
  touchWatchPartyPresence,
  subscribeWatchRoom,
} from "../services/watchParty";
import {
  WATCH_PARTY_GUEST_HEARTBEAT_MS,
  WATCH_PARTY_PENDING_KEY,
  buildPartyLink,
  canSendChatMessage,
  decideGuestSync,
  hostStateFromLocal,
  isRoomStale,
  mediaIdentityKey,
  nextRev,
  nextRoomReceivedAtMs,
  normalizePartyCode,
  reconcileAttemptedSyncKeys,
  shouldPublishHostState,
  type LocalPlaybackSnapshot,
  type WatchPartyMedia,
  type WatchPartyPlaybackState,
  type WatchPartyChatMessage,
  type WatchPartyRole,
  type WatchRoom,
} from "../services/watchPartyLogic";

// Orquestração da watch party dentro do VideoPlayerModal.
//
// - Anfitrião: poll de 1s do estado local (refs do modal); publica só
//   em ação (play/pause/seek/episódio/servidor/título) ou heartbeat.
//   Nenhum handler do player é tocado — solo e sala usam o mesmo fluxo.
// - Convidado: onSnapshot + reavaliação a cada 2s com a decisão pura
//   (decideGuestSync); aplica seek/play/pause pelo mesmo postMessage
//   da skin e episódio/servidor/título pelos handlers existentes.
// - Qualquer falha (regras não publicadas, rede, sala expirada) vira
//   aviso no painel e o player segue solo: nada aqui bloqueia, mostra
//   spinner ou tela preta.

export interface UseWatchPartyDeps {
  isOpen: boolean;
  /** Código vindo do link ?party= (App) — entra automaticamente. */
  initialPartyCode?: string;
  media: WatchPartyMedia;
  getLocalState: () => LocalPlaybackSnapshot;
  applySeek: (positionSec: number) => void;
  applyPlay: () => void;
  applyPause: () => void;
  applyPlaybackRate: (rate: number) => void;
  switchEpisode: (season: number, episode: number) => void;
  switchServer: (serverKey: string) => void;
  /** Troca de título (ou temporada+episódio) seguindo a sala. */
  switchTitle: (room: WatchRoom, receivedAtMs: number) => void;
  /** Servidor do anfitrião é utilizável aqui? ("quando possível") */
  canFollowHostServer: (hostServerKey: string) => boolean;
}

export type WatchPartyStatus = "idle" | "busy" | "host" | "guest";

export interface WatchPartyUi {
  status: WatchPartyStatus;
  code: string | null;
  link: string | null;
  room: WatchRoom | null;
  role: WatchPartyRole | null;
  error: string | null;
  notice: string | null;
  /** Chat da sala (vazio fora da sala). */
  messages: WatchPartyChatMessage[];
  /** true após o primeiro snapshot do chat nesta sala (histórico). */
  chatLoaded: boolean;
  chatError: string | null;
  /** uid próprio p/ alinhar as próprias mensagens; null fora da sala. */
  selfUid: string | null;
  sendChat: (text: string) => Promise<boolean>;
  create: () => Promise<void>;
  join: (codeInput: string) => Promise<void>;
  leave: () => Promise<void>;
}

/**
 * Leave adiado do desmonte (1,5s, anti-StrictMode) em nível de módulo:
 * fechar e reabrir o player na MESMA sala dentro da janela cancela o
 * leave pendente — antes o timer da montagem antiga encerrava a sala
 * recém-reaberta (anfitrião deletava a própria sala viva).
 */
const pendingLeaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
// Instâncias vivas por sala: fechar UMA instância não encerra a sala
// se outra instância continua nela (leave só quando o último dono sai).
const roomOwners = new Map<string, Set<symbol>>();
function cancelPendingLeave(code: string | null) {
  if (!code) return;
  const timer = pendingLeaveTimers.get(code);
  if (timer) {
    clearTimeout(timer);
    pendingLeaveTimers.delete(code);
  }
}
function claimRoomOwnership(code: string, owner: symbol) {
  cancelPendingLeave(code);
  let owners = roomOwners.get(code);
  if (!owners) { owners = new Set(); roomOwners.set(code, owners); }
  owners.add(owner);
}
function releaseRoomOwnership(code: string, owner: symbol): boolean {
  const owners = roomOwners.get(code);
  if (!owners) return true;
  owners.delete(owner);
  if (owners.size > 0) return false;
  roomOwners.delete(code);
  return true;
}

const readPendingCode = (): string | null => {
  try {
    return normalizePartyCode(sessionStorage.getItem(WATCH_PARTY_PENDING_KEY));
  } catch {
    return null;
  }
};
const writePendingCode = (code: string | null) => {
  try {
    if (code) sessionStorage.setItem(WATCH_PARTY_PENDING_KEY, code);
    else sessionStorage.removeItem(WATCH_PARTY_PENDING_KEY);
  } catch {
    // sessionStorage indisponível: a sala continua nesta montagem.
  }
};

export function useWatchParty(deps: UseWatchPartyDeps): WatchPartyUi {
  const depsRef = useRef(deps);
  depsRef.current = deps;

  const [status, setStatus] = useState<WatchPartyStatus>("idle");
  const [code, setCode] = useState<string | null>(null);
  const [room, setRoom] = useState<WatchRoom | null>(null);
  const [role, setRole] = useState<WatchPartyRole | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [messages, setMessages] = useState<WatchPartyChatMessage[]>([]);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatLoaded, setChatLoaded] = useState(false);
  const [selfUid, setSelfUid] = useState<string | null>(null);
  const lastChatSentAtRef = useRef(0);
  const chatSendInFlightRef = useRef(false);

  const ownerRef = useRef<symbol>(Symbol("watch-party"));
  const codeRef = useRef<string | null>(null);
  const roleRef = useRef<WatchPartyRole | null>(null);
  const roomRef = useRef<WatchRoom | null>(null);
  const roomReceivedAtRef = useRef(0);
  const revRef = useRef(0);
  const lastPublishedRef = useRef<WatchPartyPlaybackState | null>(null);
  const lastPublishedMediaKeyRef = useRef("");
  const publishBackoffUntilRef = useRef(0);
  const publishInFlightRef = useRef(false);
  const forceSyncRef = useRef(false);
  const lastSeekAtRef = useRef(0);
  const attemptedTitleKeyRef = useRef("");
  const attemptedEpisodeKeyRef = useRef("");
  const attemptedServerKeyRef = useRef("");
  const autoJoinAttemptedRef = useRef("");
  const leavingRef = useRef(false);
  // Fechar o player desmonta o modal: create/join ainda em voo não pode
  // entrar numa instância morta (sala órfã + dono vazado em roomOwners).
  const mountedRef = useRef(false);
  const enterGenRef = useRef(0);
  const enterInFlightRef = useRef(false);
  // Join reivindica a sala antes do await: se o player fechar e reabrir
  // na mesma sala, a instância nova já é dona quando a antiga resolve —
  // e o abandono da antiga não apaga a presença/sala da nova.
  const pendingClaimRef = useRef<string | null>(null);

  const resetLocal = useCallback((message?: string) => {
    if (codeRef.current) releaseRoomOwnership(codeRef.current, ownerRef.current);
    codeRef.current = null;
    roleRef.current = null;
    roomRef.current = null;
    lastPublishedRef.current = null;
    lastPublishedMediaKeyRef.current = "";
    forceSyncRef.current = false;
    attemptedTitleKeyRef.current = "";
    attemptedEpisodeKeyRef.current = "";
    attemptedServerKeyRef.current = "";
    setCode(null);
    setRoom(null);
    setRole(null);
    setMessages([]);
    setChatError(null);
    setChatLoaded(false);
    setSelfUid(null);
    lastChatSentAtRef.current = 0;
    chatSendInFlightRef.current = false;
    setStatus("idle");
    if (message) setNotice(message);
  }, []);

  const abandonResolvedRoom = useCallback((resolvedCode: string, resolvedRole: WatchPartyRole) => {
    // Outra instância (reabertura na mesma sala) já reivindicou/entrou:
    // a presença no Firestore é dela agora; sair aqui a derrubaria.
    if ((roomOwners.get(resolvedCode)?.size ?? 0) > 0) return;
    void leaveWatchRoom(resolvedCode, resolvedRole);
  }, []);

  const enterRoom = useCallback((nextCode: string, nextRole: WatchPartyRole, nextRoom: WatchRoom) => {
    claimRoomOwnership(nextCode, ownerRef.current);
    if (pendingClaimRef.current === nextCode) pendingClaimRef.current = null;
    leavingRef.current = false;
    const previousCode = codeRef.current;
    if (previousCode && previousCode !== nextCode) {
      releaseRoomOwnership(previousCode, ownerRef.current);
    }
    codeRef.current = nextCode;
    roleRef.current = nextRole;
    roomRef.current = nextRoom;
    roomReceivedAtRef.current = Date.now();
    revRef.current = nextRoom.state.rev;
    if (nextRole === "host") {
      // Retomando a própria sala: o próximo publish sai do estado atual.
      lastPublishedRef.current = null;
      lastPublishedMediaKeyRef.current = "";
    } else {
      forceSyncRef.current = true;
      attemptedTitleKeyRef.current = "";
      attemptedEpisodeKeyRef.current = "";
      attemptedServerKeyRef.current = "";
      lastSeekAtRef.current = 0;
    }
    // Trocar de sala não herda chat da anterior: mensagens/erro/loaded
    // e o relógio anti-spam resetam por código já na entrada.
    if (previousCode !== nextCode) {
      setMessages([]);
      setChatError(null);
      setChatLoaded(false);
      lastChatSentAtRef.current = 0;
    }
    void currentPartyUser()
      .then((u) => { if (mountedRef.current) setSelfUid(u.uid); })
      .catch(() => { if (mountedRef.current) setSelfUid(null); });
    setCode(nextCode);
    setRoom(nextRoom);
    setRole(nextRole);
    setStatus(nextRole);
    setError(null);
    setNotice(null);
  }, []);

  const create = useCallback(async () => {
    if (codeRef.current || enterInFlightRef.current) return;
    enterInFlightRef.current = true;
    const gen = ++enterGenRef.current;
    setStatus("busy");
    setError(null);
    setNotice(null);
    try {
      const d = depsRef.current;
      const { code: createdCode, room: createdRoom } = await createWatchRoom({
        media: d.media,
        local: d.getLocalState(),
      });
      if (!mountedRef.current || gen !== enterGenRef.current) {
        // Fechou (ou saiu) durante a criação: encerra a sala recém-criada
        // sem entrar — nada de sala órfã nem dono vazado em roomOwners.
        abandonResolvedRoom(createdCode, "host");
        return;
      }
      enterRoom(createdCode, "host", createdRoom);
      lastPublishedRef.current = createdRoom.state;
      lastPublishedMediaKeyRef.current = mediaIdentityKey(createdRoom.media);
    } catch (err) {
      if (!mountedRef.current || gen !== enterGenRef.current) return;
      setStatus("idle");
      setError(err instanceof WatchPartyError ? err.message : "Não foi possível criar a sala agora.");
    } finally {
      enterInFlightRef.current = false;
    }
  }, [abandonResolvedRoom, enterRoom]);

  const join = useCallback(async (codeInput: string) => {
    const normalized = normalizePartyCode(codeInput);
    if (!normalized) {
      setError("Código inválido. Confira e tente de novo.");
      return;
    }
    if (codeRef.current === normalized || enterInFlightRef.current) return;
    enterInFlightRef.current = true;
    const gen = ++enterGenRef.current;
    // Reivindica antes do await (auto-join incluso): reabertura na mesma
    // sala segura a presença enquanto esta tentativa ainda resolve.
    claimRoomOwnership(normalized, ownerRef.current);
    pendingClaimRef.current = normalized;
    setStatus("busy");
    setError(null);
    setNotice(null);
    try {
      const { room: joinedRoom, role: joinedRole } = await joinWatchRoom(normalized);
      if (!mountedRef.current || gen !== enterGenRef.current) {
        if (pendingClaimRef.current === normalized) pendingClaimRef.current = null;
        releaseRoomOwnership(normalized, ownerRef.current);
        abandonResolvedRoom(normalized, joinedRole);
        return;
      }
      enterRoom(normalized, joinedRole, joinedRoom);
    } catch (err) {
      if (pendingClaimRef.current === normalized) pendingClaimRef.current = null;
      if (codeRef.current !== normalized) releaseRoomOwnership(normalized, ownerRef.current);
      if (!mountedRef.current || gen !== enterGenRef.current) return;
      setStatus(codeRef.current ? (roleRef.current ?? "idle") : "idle");
      setError(err instanceof WatchPartyError ? err.message : "Não foi possível entrar na sala agora.");
    } finally {
      enterInFlightRef.current = false;
    }
  }, [abandonResolvedRoom, enterRoom]);

  const leave = useCallback(async () => {
    // Sair também cancela create/join em voo: quando resolver, abandona
    // a sala em vez de entrar depois do clique em sair.
    enterGenRef.current++;
    if (pendingClaimRef.current && pendingClaimRef.current !== codeRef.current) {
      releaseRoomOwnership(pendingClaimRef.current, ownerRef.current);
      pendingClaimRef.current = null;
    }
    const currentCode = codeRef.current;
    if (currentCode) releaseRoomOwnership(currentCode, ownerRef.current);
    cancelPendingLeave(currentCode);
    const currentRole = roleRef.current;
    writePendingCode(null);
    resetLocal();
    setError(null);
    setNotice(null);
    if (currentCode && currentRole) await leaveWatchRoom(currentCode, currentRole);
  }, [resetLocal]);

  // Entrada automática: link ?party= (prop) ou sala pendente de uma
  // troca de título que remontou o modal. Uma tentativa por código.
  useEffect(() => {
    if (!deps.isOpen || codeRef.current) return;
    const target = normalizePartyCode(deps.initialPartyCode) ?? readPendingCode();
    if (!target || autoJoinAttemptedRef.current === target) return;
    autoJoinAttemptedRef.current = target;
    void join(target);
  }, [deps.isOpen, deps.initialPartyCode, join]);

  // Assinatura da sala: participantes/estado em tempo real.
  useEffect(() => {
    if (!code) return;
    const unsubscribe = subscribeWatchRoom(
      code,
      (nextRoom) => {
        if (!nextRoom) {
          if (codeRef.current === code && !leavingRef.current) {
            writePendingCode(null);
            resetLocal(roleRef.current === "host" ? undefined : "A sala foi encerrada pelo anfitrião.");
          }
          return;
        }
        roomReceivedAtRef.current = nextRoomReceivedAtMs(
          roomRef.current, nextRoom, roomReceivedAtRef.current, Date.now(),
        );
        roomRef.current = nextRoom;
        revRef.current = Math.max(revRef.current, nextRoom.state.rev);
        setRoom(nextRoom);
      },
      (err) => {
        // Degrada gracioso: aviso no painel, reprodução intacta.
        setError(err.message);
      },
    );
    return unsubscribe;
  }, [code, resetLocal]);

  // Chat: assina só dentro da sala; sair/trocar de sala desinscreve.
  useEffect(() => {
    if (!code) { setMessages([]); setChatError(null); setChatLoaded(false); return; }
    setMessages([]);
    setChatError(null);
    setChatLoaded(false);
    let cancelled = false;
    const unsubscribe = subscribeWatchChat(
      code,
      (next) => {
        if (cancelled || codeRef.current !== code) return;
        setMessages(next); setChatError(null); setChatLoaded(true);
      },
      (err) => { if (!cancelled && codeRef.current === code) setChatError(err.message); },
    );
    return () => { cancelled = true; unsubscribe(); };
  }, [code]);

  const sendChat = useCallback(async (rawText: string): Promise<boolean> => {
    const currentCode = codeRef.current;
    if (!currentCode || chatSendInFlightRef.current) return false;
    const decision = canSendChatMessage({
      text: rawText,
      nowMs: Date.now(),
      lastSentAtMs: lastChatSentAtRef.current,
    });
    if (!decision.ok) {
      if (decision.reason === "too-fast") setChatError("Calma aí — espera um instante pra mandar outra.");
      return false;
    }
    lastChatSentAtRef.current = Date.now();
    chatSendInFlightRef.current = true;
    try {
      await sendWatchChatMessage(currentCode, decision.text);
      if (codeRef.current === currentCode) setChatError(null);
      return true;
    } catch (err) {
      if (codeRef.current === currentCode) {
        setChatError(err instanceof WatchPartyError ? err.message : "Não foi possível enviar a mensagem agora.");
      }
      return false;
    } finally {
      chatSendInFlightRef.current = false;
    }
  }, []);

  // Convidado: heartbeat leve de presença (lastSeenMs) — sem ele a
  // entrada virava stale e lotava a sala p/ sempre. Voltar do
  // background renova na hora.
  useEffect(() => {
    if (status !== "guest" || !code) return;
    const touch = () => { void touchWatchPartyPresence(code); };
    const timer = setInterval(touch, WATCH_PARTY_GUEST_HEARTBEAT_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") touch();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [status, code]);

  // Anfitrião: publica ações + heartbeat (poll leve, sem tocar nos
  // handlers do player).
  useEffect(() => {
    if (status !== "host" || !code) return;
    const publish = async () => {
      if (publishInFlightRef.current || Date.now() < publishBackoffUntilRef.current) return;
      const d = depsRef.current;
      if (!d.isOpen) return;
      const local = d.getLocalState();
      const localMediaKey = mediaIdentityKey(d.media);
      const decision = shouldPublishHostState({
        previous: lastPublishedRef.current,
        previousMediaKey: lastPublishedMediaKeyRef.current,
        local,
        localMediaKey,
        nowMs: Date.now(),
      });
      if (!decision.publish) return;
      const state = hostStateFromLocal(local, nextRev(roomRef.current?.state.rev ?? 0, revRef.current), Date.now());
      publishInFlightRef.current = true;
      try {
        await publishWatchRoom({ code, media: d.media, state });
        revRef.current = state.rev;
        lastPublishedRef.current = state;
        lastPublishedMediaKeyRef.current = localMediaKey;
        setError(null);
      } catch (err) {
        // Backoff: regras/rede fora do ar não viram martelada de escrita.
        publishBackoffUntilRef.current = Date.now() + 30_000;
        setError(err instanceof WatchPartyError ? err.message : "Sala sem sincronizar agora; o player segue normal.");
      } finally {
        publishInFlightRef.current = false;
      }
    };
    const timer = setInterval(() => void publish(), 1000);
    void publish();
    return () => clearInterval(timer);
  }, [status, code]);

  // Convidado: aplica a decisão pura a cada snapshot e reavalia a cada
  // 2s (drift/cooldown sem leituras extras do Firestore).
  useEffect(() => {
    if (status !== "guest" || !code) return;
    const evaluate = () => {
      const currentRoom = roomRef.current;
      const d = depsRef.current;
      if (!currentRoom || !d.isOpen) return;
      const nowMs = Date.now();
      const localState = d.getLocalState();
      // Tentativa antiga só suprime o alvo atual ainda não alcançado:
      // alvo alcançado ou abandonado pelo anfitrião rearma a tentativa
      // (senão voltar ao mesmo título/episódio/servidor nunca seguia).
      const attempted = reconcileAttemptedSyncKeys({
        room: currentRoom,
        localMedia: d.media,
        local: localState,
        attemptedTitleKey: attemptedTitleKeyRef.current,
        attemptedEpisodeKey: attemptedEpisodeKeyRef.current,
        attemptedServerKey: attemptedServerKeyRef.current,
      });
      attemptedTitleKeyRef.current = attempted.attemptedTitleKey;
      attemptedEpisodeKeyRef.current = attempted.attemptedEpisodeKey;
      attemptedServerKeyRef.current = attempted.attemptedServerKey;
      const decision = decideGuestSync({
        room: currentRoom,
        receivedAtMs: roomReceivedAtRef.current,
        nowMs,
        localMedia: d.media,
        local: localState,
        forceSync: forceSyncRef.current,
        serverFollowAllowed: d.canFollowHostServer(currentRoom.state.serverKey),
        lastSeekAtMs: lastSeekAtRef.current,
        ...attempted,
      });
      if (decision.status === "expired") {
        writePendingCode(null);
        resetLocal("Esta sala expirou. Peça um código novo ao anfitrião.");
        return;
      }
      setNotice(
        decision.status === "host-away" || isRoomStale(currentRoom, nowMs)
          ? "Anfitrião ausente — você segue assistindo normalmente."
          : decision.status === "switching"
            ? "Entrando no título/episódio do anfitrião…"
            : null,
      );
      for (const action of decision.actions) {
        switch (action.type) {
          case "switch-title":
            attemptedTitleKeyRef.current = mediaIdentityKey(currentRoom.media);
            // Se a troca remontar o modal, a sala pendente reentra só.
            writePendingCode(currentRoom.code);
            d.switchTitle(currentRoom, roomReceivedAtRef.current);
            break;
          case "switch-episode": {
            attemptedEpisodeKeyRef.current =
              `${mediaIdentityKey(currentRoom.media)}:s${action.season}e${action.episode}`;
            const local = d.getLocalState();
            if (local.season === action.season || action.episode === 1) {
              d.switchEpisode(action.season, action.episode);
            } else {
              // Temporada+episódio de uma vez: reabre no alvo (handlers
              // existentes só trocam temporada p/ o episódio 1).
              writePendingCode(currentRoom.code);
              d.switchTitle(currentRoom, roomReceivedAtRef.current);
            }
            break;
          }
          case "switch-server":
            attemptedServerKeyRef.current =
              `${mediaIdentityKey(currentRoom.media)}:s${currentRoom.state.season}e${currentRoom.state.episode}:${action.serverKey}`;
            d.switchServer(action.serverKey);
            break;
          case "seek":
            lastSeekAtRef.current = nowMs;
            d.applySeek(action.positionSec);
            break;
          case "play":
            d.applyPlay();
            break;
          case "pause":
            d.applyPause();
            break;
          case "rate":
            d.applyPlaybackRate(action.playbackRate);
            break;
        }
      }
      // Primeira sincronização só é consumida quando o player local já
      // confirmou reprodução/duração e está em dia: seek de entrada
      // pode se perder antes do metadata e precisa poder repetir.
      if (forceSyncRef.current && decision.status === "synced") {
        const local = d.getLocalState();
        if (local.hasPlayed || local.durationSec > 0) {
          forceSyncRef.current = false;
          writePendingCode(null);
        }
      }
    };
    evaluate();
    const timer = setInterval(evaluate, 2000);
    return () => clearInterval(timer);
  }, [status, code, room, resetLocal]);

  // Fechar o player sai da sala (anfitrião encerra). Best-effort: a
  // expiração cobre fechamento abrupto do app/aba. A saída é adiada e
  // cancelada se o efeito remontar (StrictMode em dev simula
  // desmontagem sem fechar o player de verdade).
  useEffect(() => {
    mountedRef.current = true;
    // Remontagem da mesma instância (StrictMode): cancela o leave que a
    // desmontagem simulada agendou p/ a sala ainda aberta aqui.
    if (codeRef.current) claimRoomOwnership(codeRef.current, ownerRef.current);
    if (pendingClaimRef.current) claimRoomOwnership(pendingClaimRef.current, ownerRef.current);
    leavingRef.current = false;
    return () => {
      mountedRef.current = false;
      // Join em voo: solta a reivindicação pendente; quando a promessa
      // resolver, o abandono sai da sala (se ninguém reabriu nela).
      if (pendingClaimRef.current && pendingClaimRef.current !== codeRef.current) {
        releaseRoomOwnership(pendingClaimRef.current, ownerRef.current);
      }
      const currentCode = codeRef.current;
      const currentRole = roleRef.current;
      if (!currentCode || !currentRole) return;
      if (!releaseRoomOwnership(currentCode, ownerRef.current)) return;
      leavingRef.current = true;
      cancelPendingLeave(currentCode);
      pendingLeaveTimers.set(currentCode, setTimeout(() => {
        pendingLeaveTimers.delete(currentCode);
        void leaveWatchRoom(currentCode, currentRole);
      }, 1500));
    };
  }, []);

  const link = code && typeof window !== "undefined"
    ? buildPartyLink(window.location.origin, code)
    : null;

  return { status, code, link, room, role, error, notice, messages, chatLoaded, chatError, selfUid, sendChat, create, join, leave };
}
