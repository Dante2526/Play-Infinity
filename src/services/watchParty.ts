// Watch party: glue com Firestore (coleção watch_rooms/{codigo}).
//
// Escolha de backend: Firestore já é a base de auth/histórico em tempo
// real do app — onSnapshot entrega o estado do anfitrião sem polling,
// sem rota nova na VPS, sem serviço pago e funcionando igual web/app.
// As regras (firestore.rules) são a fronteira de segurança: leitura só
// por `get` de quem conhece o código (60 bits), escrita de estado só
// do anfitrião, convidado só mexe na própria entrada de participante.
// Enquanto as regras novas não forem publicadas no Firebase, toda
// operação falha com permission-denied e o player segue solo — a UI
// mostra o erro no painel, nunca quebra a reprodução.

import {
  addDoc,
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "firebase/firestore";
import { auth, db } from "./firebase";
import { fetchUserDocShared } from "./userDocCloudFetch";
import {
  WATCH_PARTY_CHAT_HISTORY_LIMIT,
  WATCH_PARTY_COLLECTION,
  WATCH_PARTY_TTL_MS,
  buildRoomDocument,
  canJoinWatchRoom,
  generatePartyCode,
  isRoomExpired,
  isValidPartyCode,
  normalizePartyCode,
  normalizePartyPlaybackRate,
  orderChatMessages,
  participantEntry,
  sanitizeChatMessage,
  sanitizeChatText,
  sanitizeDisplayName,
  sanitizeWatchPartyMedia,
  sanitizeWatchPartyState,
  sanitizeWatchRoom,
  type LocalPlaybackSnapshot,
  type WatchPartyMedia,
  type WatchPartyPlaybackState,
  type WatchPartyChatMessage,
  type WatchPartyRole,
  type WatchRoom,
} from "./watchPartyLogic";

export type WatchPartyErrorCode =
  | "not-logged"
  | "invalid-code"
  | "not-found"
  | "expired"
  | "full"
  | "permission"
  | "unknown";

export class WatchPartyError extends Error {
  code: WatchPartyErrorCode;
  constructor(code: WatchPartyErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const roomRef = (code: string) => doc(db, WATCH_PARTY_COLLECTION, code);

function mapFirestoreError(err: unknown): WatchPartyError {
  const code = (err as { code?: string } | null)?.code || "";
  if (code === "permission-denied") {
    return new WatchPartyError(
      "permission",
      "Sem permissão para a sala (regras do Firestore ainda não atualizadas ou sala expirada). O player segue normal.",
    );
  }
  if (code === "not-found") return new WatchPartyError("not-found", "Sala não encontrada.");
  return new WatchPartyError("unknown", "Não foi possível falar com a sala agora. Tente de novo.");
}

let cachedName: { uid: string; name: string } | null = null;

/**
 * Usuário logado + nome de exibição p/ sala. Nome vem do displayName
 * ou do campo `nome` do próprio documento (leitura permitida pelas
 * regras); e-mail NUNCA entra na sala.
 */
export async function currentPartyUser(): Promise<{ uid: string; name: string }> {
  const user = auth.currentUser;
  if (!user) throw new WatchPartyError("not-logged", "Entre na sua conta para assistir junto.");
  if (cachedName?.uid === user.uid) return { uid: user.uid, name: cachedName.name };
  let name = sanitizeDisplayName(user.displayName, "");
  if (!name) {
    try {
      const shared = await fetchUserDocShared(user.uid);
      const data = shared.exists ? (shared.data as Record<string, unknown>) : null;
      name = sanitizeDisplayName(data?.nome ?? data?.name, "");
    } catch {
      // Sem nome legível: genérico. Nunca bloqueia a sala por isso.
    }
  }
  if (!name) name = "Convidado";
  cachedName = { uid: user.uid, name };
  return { uid: user.uid, name };
}

/**
 * Regras antigas (sem playbackRate nas chaves fechadas) negam a escrita
 * inteira: degrada p/ estado sem rate em vez de quebrar a sala — a
 * sincronia de velocidade liga quando as regras novas forem publicadas.
 */
let partyRateUnsupported = false;
function stateWithoutRate(state: WatchPartyPlaybackState): WatchPartyPlaybackState {
  // Regras antigas também não conhecem buffering: degrada os dois.
  const { playbackRate: _rate, buffering: _buffering, ...rest } = state;
  return rest;
}

function cryptoRandomBytes(count: number): Uint8Array {
  const bytes = new Uint8Array(count);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

export async function createWatchRoom(input: {
  media: WatchPartyMedia;
  local: LocalPlaybackSnapshot;
  nowMs?: number;
}): Promise<{ code: string; room: WatchRoom }> {
  const { uid, name } = await currentPartyUser();
  const media = sanitizeWatchPartyMedia(input.media);
  if (!media) throw new WatchPartyError("unknown", "Não foi possível identificar o título para criar a sala.");
  const nowMs = input.nowMs ?? Date.now();
  const state: WatchPartyPlaybackState = {
    rev: 1,
    paused: input.local.paused,
    positionSec: Math.max(0, input.local.positionSec || 0),
    durationSec: Math.max(0, input.local.durationSec || 0),
    season: Math.max(1, input.local.season || 1),
    episode: Math.max(1, input.local.episode || 1),
    serverKey: input.local.serverKey || "",
    playbackRate: normalizePartyPlaybackRate(input.local.playbackRate),
    ...(input.local.buffering ? { buffering: true } : {}),
    updatedAtMs: nowMs,
  };
  // Colisão de código (praticamente impossível) cai em update negado
  // pelas regras: gera outro código uma vez.
  let effectiveState = partyRateUnsupported ? stateWithoutRate(state) : state;
  for (let attempt = 0; attempt < 2; attempt++) {
    const code = generatePartyCode(cryptoRandomBytes);
    const document = buildRoomDocument({ hostUid: uid, hostName: name, media, state: effectiveState, nowMs });
    try {
      await setDoc(roomRef(code), {
        ...document,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        expiresAt: new Date(nowMs + WATCH_PARTY_TTL_MS),
      });
    } catch (err) {
      const mapped = mapFirestoreError(err);
      if (mapped.code === "permission" && effectiveState.playbackRate !== undefined) {
        // Regras ainda sem playbackRate: mesma sala, estado sem rate.
        partyRateUnsupported = true;
        effectiveState = stateWithoutRate(effectiveState);
        attempt -= 1;
        continue;
      }
      if (mapped.code === "permission" && attempt === 0) continue;
      throw mapped;
    }
    const room = sanitizeWatchRoom(
      { ...document, updatedAt: nowMs, expiresAt: nowMs + WATCH_PARTY_TTL_MS },
      code,
      nowMs,
    );
    if (!room) throw new WatchPartyError("unknown", "Sala criada, mas o estado voltou inválido.");
    return { code, room };
  }
  throw new WatchPartyError("unknown", "Não foi possível criar a sala agora.");
}

export async function fetchWatchRoom(codeInput: string): Promise<WatchRoom> {
  const code = normalizePartyCode(codeInput);
  if (!code) throw new WatchPartyError("invalid-code", "Código inválido. Confira e tente de novo.");
  if (!auth.currentUser) throw new WatchPartyError("not-logged", "Entre na sua conta para assistir junto.");
  let snap;
  try {
    snap = await getDoc(roomRef(code));
  } catch (err) {
    throw mapFirestoreError(err);
  }
  if (!snap.exists()) throw new WatchPartyError("not-found", "Sala não encontrada. Confira o código.");
  const room = sanitizeWatchRoom(snap.data(), code, Date.now());
  if (!room) throw new WatchPartyError("not-found", "Sala não encontrada. Confira o código.");
  if (isRoomExpired(room, Date.now())) {
    throw new WatchPartyError("expired", "Esta sala expirou. Peça um código novo ao anfitrião.");
  }
  return room;
}

/**
 * Entra na sala (ou retoma como anfitrião se for o dono). O convidado
 * grava só a própria entrada em participants — as regras impõem isso.
 */
export async function joinWatchRoom(
  codeInput: string,
): Promise<{ room: WatchRoom; role: WatchPartyRole }> {
  const { uid, name } = await currentPartyUser();
  const room = await fetchWatchRoom(codeInput);
  const role: WatchPartyRole = room.hostUid === uid ? "host" : "guest";
  const existing = room.participants.find((p) => p.uid === uid);
  // Capacidade conta só presentes: stale não lota a sala e reentrada
  // do mesmo UID sempre cabe. (O teto físico de 20 nas regras ainda
  // pode barrar se houver 20 entradas stale gravadas — poda física
  // exige regra nova do anfitrião, publicação manual do dono.)
  if (role === "guest" && !canJoinWatchRoom(room.participants, room.hostUid, uid, Date.now())) {
    throw new WatchPartyError("full", "Esta sala já está cheia.");
  }
  try {
    if (role === "host" && existing) {
      // Anfitrião retomando a própria sala: nada a gravar (as regras só
      // aceitam update do anfitrião com rev novo — o publish cuida).
    } else if (role === "host") {
      await updateDoc(roomRef(room.code), {
        [`participants.${uid}`]: participantEntry(room.hostName, role, Date.now()),
        state: { ...room.state, rev: room.state.rev + 1, updatedAtMs: Date.now() },
        updatedAt: serverTimestamp(),
        expiresAt: new Date(Date.now() + WATCH_PARTY_TTL_MS),
      });
    } else {
      await updateDoc(roomRef(room.code), {
        [`participants.${uid}`]: participantEntry(name, role, Date.now(), existing?.joinedAtMs),
      });
    }
  } catch (err) {
    throw mapFirestoreError(err);
  }
  return { room, role };
}

export async function leaveWatchRoom(code: string, role: WatchPartyRole): Promise<void> {
  if (!isValidPartyCode(code)) return;
  const user = auth.currentUser;
  try {
    if (role === "host") {
      // Anfitrião saindo encerra a sala p/ todos.
      await deleteDoc(roomRef(code));
    } else if (user) {
      await updateDoc(roomRef(code), { [`participants.${user.uid}`]: deleteField() });
    }
  } catch {
    // Sair é best-effort: expiração limpa o resto e o player é solo.
  }
}

/**
 * Heartbeat de presença do convidado: atualiza só o lastSeenMs da
 * própria entrada (as regras já permitem). Best-effort e silencioso:
 * falhar não derruba a reprodução nem a sala.
 */
export async function touchWatchPartyPresence(code: string): Promise<void> {
  if (!isValidPartyCode(code)) return;
  const user = auth.currentUser;
  if (!user) return;
  try {
    await updateDoc(roomRef(code), {
      [`participants.${user.uid}.lastSeenMs`]: Date.now(),
    });
  } catch {
    // Sala encerrada/sem regra/rede: presença expira e reentrada cabe.
  }
}

/** Publish do anfitrião (ação ou heartbeat): estado + título + TTL. */
export async function publishWatchRoom(input: {
  code: string;
  media: WatchPartyMedia;
  state: WatchPartyPlaybackState;
}): Promise<void> {
  const media = sanitizeWatchPartyMedia(input.media);
  const state = sanitizeWatchPartyState(input.state);
  if (!media || !state || !isValidPartyCode(input.code)) return;
  const write = (nextState: WatchPartyPlaybackState) => updateDoc(roomRef(input.code), {
    media,
    state: nextState,
    updatedAt: serverTimestamp(),
    expiresAt: new Date(Date.now() + WATCH_PARTY_TTL_MS),
  });
  try {
    await write(partyRateUnsupported ? stateWithoutRate(state) : state);
  } catch (err) {
    const mapped = mapFirestoreError(err);
    if (mapped.code !== "permission" || state.playbackRate === undefined || partyRateUnsupported) throw mapped;
    try {
      await write(stateWithoutRate(state));
      partyRateUnsupported = true;
    } catch {
      throw mapped;
    }
  }
}

/**
 * Assina a sala. onRoom(null) = sala encerrada/apagada. Erros (ex.:
 * regras ainda não publicadas) vão p/ onError e o player segue solo.
 */
export function subscribeWatchRoom(
  code: string,
  onRoom: (room: WatchRoom | null) => void,
  onError: (error: WatchPartyError) => void,
): () => void {
  if (!isValidPartyCode(code)) {
    onError(new WatchPartyError("invalid-code", "Código inválido."));
    return () => {};
  }
  return onSnapshot(
    roomRef(code),
    (snap) => {
      if (!snap.exists()) {
        onRoom(null);
        return;
      }
      onRoom(sanitizeWatchRoom(snap.data(), code, Date.now()));
    },
    (err) => onError(mapFirestoreError(err)),
  );
}


// ── Chat da sala ──────────────────────────────────────────────────────
// Subcoleção messages: escrita não disputa com o heartbeat da sala e
// a leitura é só a janela das últimas mensagens. Regras exigem
// participante da sala viva; sem regra publicada, erro honesto no
// painel e o player segue normal.

const chatRef = (code: string) => collection(db, WATCH_PARTY_COLLECTION, code, "messages");

export async function sendWatchChatMessage(code: string, rawText: string): Promise<void> {
  const text = sanitizeChatText(rawText);
  if (!text || !isValidPartyCode(code)) return;
  const { uid, name } = await currentPartyUser();
  try {
    await addDoc(chatRef(code), {
      uid,
      name,
      text,
      createdAt: serverTimestamp(),
      expiresAt: new Date(Date.now() + WATCH_PARTY_TTL_MS),
    });
  } catch (err) {
    throw mapFirestoreError(err);
  }
}

export function subscribeWatchChat(
  code: string,
  onMessages: (messages: WatchPartyChatMessage[]) => void,
  onError: (error: WatchPartyError) => void,
): () => void {
  if (!isValidPartyCode(code)) return () => {};
  const q = query(
    chatRef(code),
    orderBy("createdAt", "desc"),
    limit(WATCH_PARTY_CHAT_HISTORY_LIMIT),
  );
  return onSnapshot(
    q,
    (snap) => {
      const messages: WatchPartyChatMessage[] = [];
      snap.forEach((docSnap) => {
        const message = sanitizeChatMessage(docSnap.id, docSnap.data());
        if (message) {
          messages.push({ ...message, pending: docSnap.metadata.hasPendingWrites });
        }
      });
      onMessages(orderChatMessages(messages));
    },
    (err) => onError(mapFirestoreError(err)),
  );
}
