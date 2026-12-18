// Watch party (assistir junto): lógica pura de sala/sincronização.
//
// Backend escolhido: Firestore (já usado p/ auth/histórico em tempo real,
// sem custo/serviço novo). A sala é um documento `watch_rooms/{codigo}`;
// conhecer o código é a capacidade de entrar, por isso o código tem
// 12 símbolos de um alfabeto de 32 (60 bits, gerado com CSPRNG) e as
// regras negam `list` — só `get` de quem já tem o código. A sala nunca
// guarda e-mail/senha: só uid, nome de exibição sanitizado, identidade
// do título e estado de reprodução do anfitrião.
//
// Este módulo é puro (sem React/DOM/Firebase) e só usa sintaxe TS
// apagável, para ser testável em tests/watch-party.test.cjs inclusive
// sem esbuild/bun (import direto do .ts). O glue com Firestore fica em
// watchParty.ts e a orquestração em hooks/useWatchParty.ts.

export const WATCH_PARTY_COLLECTION = "watch_rooms";
export const WATCH_PARTY_PENDING_KEY = "playinfinity_watch_party_pending";
/** Vida da sala sem heartbeat do anfitrião (renovada a cada publish). */
export const WATCH_PARTY_TTL_MS = 6 * 60 * 60 * 1000;
/** Heartbeat do anfitrião mesmo sem ação (posição/expiração frescas). */
export const WATCH_PARTY_HEARTBEAT_MS = 10_000;
/** Sem publish do anfitrião além disto: ele provavelmente saiu/fechou. */
export const WATCH_PARTY_STALE_MS = 90_000;
export const WATCH_PARTY_MAX_PARTICIPANTS = 20;
/** Heartbeat leve de presença do convidado (só a própria entrada). */
export const WATCH_PARTY_GUEST_HEARTBEAT_MS = 45_000;
/**
 * Sem heartbeat além disto, convidado é stale e sai da lista/contagem
 * (janela generosa: aba em background tem timer estrangulado e o
 * celular pode suspender o JS por minutos). Anfitrião nunca expira
 * por presença — quem manda nele é o stale da sala.
 */
export const WATCH_PARTY_PARTICIPANT_STALE_MS = 10 * 60 * 1000;
/** Drift tolerado tocando (extrapolação cobre o resto). */
export const WATCH_PARTY_DRIFT_TOLERANCE_SEC = 3;
/** Drift tolerado pausado/na entrada: ponto de pausa é exato. */
export const WATCH_PARTY_EXACT_TOLERANCE_SEC = 1.5;
/** Correção de drift no convidado no máximo a cada isto (anti-briga
 *  com buffering: seek repetido em conexão lenta só piora). */
export const WATCH_PARTY_SEEK_COOLDOWN_MS = 8_000;

// Alfabeto sem I/O/0/1 (confusão visual ao ditar/digitar): 32 símbolos.
export const PARTY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const PARTY_CODE_LENGTH = 12;
const PARTY_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;
const SERVER_KEY_RE = /^srv_[a-z0-9_]{1,40}$/;

export type WatchPartyRole = "host" | "guest";

export interface WatchPartyMedia {
  mediaType: "movie" | "series";
  tmdbId?: number;
  imdbId?: string;
  title: string;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  isAnime?: boolean;
}

export interface WatchPartyPlaybackState {
  rev: number;
  paused: boolean;
  positionSec: number;
  durationSec: number;
  season: number;
  episode: number;
  serverKey: string;
  /** Velocidade do anfitrião (0.5–2). Ausente em salas de clientes
   * antigos = 1x. Campo opcional nas regras (publicar firestore.rules
   * junto; sem isso o cliente degrada p/ estado sem rate). */
  playbackRate?: number;
  /** Anfitrião em buffering (posição congelada): convidado suspende
   *  drift/extrapolação em vez de seek p/ trás. Opcional nas regras. */
  buffering?: boolean;
  /** Relógio do anfitrião (informativo; a extrapolação do convidado usa
   *  o instante local de recebimento do snapshot, imune a skew). */
  updatedAtMs: number;
}

export interface WatchPartyParticipant {
  uid: string;
  name: string;
  role: WatchPartyRole;
  joinedAtMs: number;
  lastSeenMs: number;
}

export interface WatchRoom {
  code: string;
  hostUid: string;
  hostName: string;
  media: WatchPartyMedia;
  state: WatchPartyPlaybackState;
  participants: WatchPartyParticipant[];
  /** serverTimestamp do último publish (ms), quando disponível. */
  updatedAtMs: number;
  expiresAtMs: number;
}

export interface LocalPlaybackSnapshot {
  season: number;
  episode: number;
  serverKey: string;
  positionSec: number;
  paused: boolean;
  hasPlayed: boolean;
  durationSec: number;
  /** Velocidade atual reportada pelo player; ausente = 1x. */
  playbackRate?: number;
  /** Buffering local (host publica; guest suspende correção de drift). */
  buffering?: boolean;
}

/** Rate válido p/ sala (mesma faixa das prefs do player): 0.5–2, padrão 1. */
export function normalizePartyPlaybackRate(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(2, Math.max(0.5, n));
}

// ── Código da sala ────────────────────────────────────────────────────

/**
 * Gera o código com bytes de um CSPRNG injetado (crypto.getRandomValues
 * no cliente; bytes determinísticos nos testes). 32 símbolos dividem
 * 256, então byte % 32 é uniforme, sem viés.
 */
export function generatePartyCode(randomBytes: (count: number) => Uint8Array): string {
  const bytes = randomBytes(PARTY_CODE_LENGTH);
  let raw = "";
  for (let i = 0; i < PARTY_CODE_LENGTH; i++) {
    raw += PARTY_CODE_ALPHABET[(bytes[i] ?? 0) % PARTY_CODE_ALPHABET.length];
  }
  return formatPartyCode(raw) ?? raw;
}

export function formatPartyCode(raw: string): string | null {
  const clean = String(raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.length !== PARTY_CODE_LENGTH) return null;
  if (![...clean].every((ch) => PARTY_CODE_ALPHABET.includes(ch))) return null;
  return `${clean.slice(0, 4)}-${clean.slice(4, 8)}-${clean.slice(8, 12)}`;
}

/** Aceita digitação com/sem hífens, espaços e minúsculas. */
export function normalizePartyCode(input: string | null | undefined): string | null {
  if (!input) return null;
  return formatPartyCode(String(input).trim());
}

export function isValidPartyCode(code: string | null | undefined): boolean {
  return typeof code === "string" && PARTY_CODE_RE.test(code);
}

/** Link compartilhável; null fora de origem http(s) (ex.: Capacitor). */
export function buildPartyLink(origin: string | null | undefined, code: string): string | null {
  if (!origin || !isValidPartyCode(code)) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return `${url.origin}/?party=${encodeURIComponent(code)}`;
  } catch {
    return null;
  }
}

export function parsePartyCodeFromSearch(search: string | null | undefined): string | null {
  if (!search) return null;
  try {
    const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
    return normalizePartyCode(params.get("party"));
  } catch {
    return null;
  }
}

// ── Sanitização (documento da sala é entrada não confiável) ──────────

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const cleanString = (value: unknown, maxLen: number): string =>
  typeof value === "string" ? value.trim().slice(0, maxLen) : "";

const cleanHttpsUrl = (value: unknown): string | undefined => {
  const url = cleanString(value, 500);
  return url.startsWith("https://") ? url : undefined;
};

/**
 * Nome de exibição seguro p/ sala: nunca e-mail (privacidade), sem
 * controle/quebra, teto de tamanho. Sem nome válido => genérico.
 */
export function sanitizeDisplayName(name: unknown, fallback: string): string {
  const clean = cleanString(name, 40).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!clean || clean.includes("@")) return fallback;
  return clean;
}

export function sanitizeWatchPartyMedia(raw: unknown): WatchPartyMedia | null {
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const title = cleanString(m.title, 200);
  if (!title) return null;
  const mediaType = m.mediaType === "series" ? "series" : "movie";
  const tmdbIdRaw = typeof m.tmdbId === "number" ? m.tmdbId : Number(m.tmdbId);
  const tmdbId = Number.isInteger(tmdbIdRaw) && tmdbIdRaw > 0 ? tmdbIdRaw : undefined;
  const imdbIdRaw = cleanString(m.imdbId, 32);
  const imdbId = /^tt\d{5,}$/.test(imdbIdRaw) ? imdbIdRaw : undefined;
  if (!tmdbId && !imdbId) return null;
  const media: WatchPartyMedia = { mediaType, title };
  if (tmdbId) media.tmdbId = tmdbId;
  if (imdbId) media.imdbId = imdbId;
  const imageUrl = cleanHttpsUrl(m.imageUrl);
  const backdropUrl = cleanHttpsUrl(m.backdropUrl);
  const posterUrl = cleanHttpsUrl(m.posterUrl);
  if (imageUrl) media.imageUrl = imageUrl;
  if (backdropUrl) media.backdropUrl = backdropUrl;
  if (posterUrl) media.posterUrl = posterUrl;
  if (m.isAnime === true) media.isAnime = true;
  return media;
}

export function sanitizeWatchPartyState(raw: unknown): WatchPartyPlaybackState | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  const serverKey = cleanString(s.serverKey, 64);
  return {
    rev: Math.floor(clamp(s.rev, 1, Number.MAX_SAFE_INTEGER, 1)),
    paused: s.paused !== false,
    positionSec: clamp(s.positionSec, 0, 86_400, 0),
    durationSec: clamp(s.durationSec, 0, 86_400, 0),
    season: Math.floor(clamp(s.season, 1, 200, 1)),
    episode: Math.floor(clamp(s.episode, 1, 5_000, 1)),
    serverKey: SERVER_KEY_RE.test(serverKey) ? serverKey : "",
    playbackRate: normalizePartyPlaybackRate(s.playbackRate),
    ...(s.buffering === true ? { buffering: true } : {}),
    updatedAtMs: clamp(s.updatedAtMs, 0, 4_102_444_800_000, 0),
  };
}

/** Timestamp do Firestore (ou número) -> ms; 0 quando ausente. */
export function timestampToMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object") {
    const v = value as { toMillis?: unknown; seconds?: unknown };
    if (typeof v.toMillis === "function") {
      const ms = (v.toMillis as () => unknown).call(value);
      if (typeof ms === "number" && Number.isFinite(ms)) return ms;
    }
    if (typeof v.seconds === "number" && Number.isFinite(v.seconds)) return v.seconds * 1000;
  }
  return 0;
}

/** Participante presente agora? Host sempre; guest pelo lastSeenMs. */
export function isParticipantFresh(
  participant: WatchPartyParticipant,
  hostUid: string,
  nowMs: number,
): boolean {
  if (participant.uid === hostUid || participant.role === "host") return true;
  if (!participant.lastSeenMs || participant.lastSeenMs <= 0) return false;
  return nowMs - participant.lastSeenMs <= WATCH_PARTY_PARTICIPANT_STALE_MS;
}

/** Lista/contagem sem stale: sala não lota com quem já foi embora. */
export function freshParticipants(
  participants: WatchPartyParticipant[],
  hostUid: string,
  nowMs: number,
): WatchPartyParticipant[] {
  return participants.filter((participant) => isParticipantFresh(participant, hostUid, nowMs));
}

/** Cabe mais um? Reentrada do mesmo UID sempre cabe. */
export function canJoinWatchRoom(
  participants: WatchPartyParticipant[],
  hostUid: string,
  uid: string,
  nowMs: number,
): boolean {
  if (uid === hostUid) return true;
  const fresh = freshParticipants(participants, hostUid, nowMs);
  if (fresh.some((participant) => participant.uid === uid)) return true;
  return fresh.length < WATCH_PARTY_MAX_PARTICIPANTS;
}

export function sanitizeWatchRoom(raw: unknown, code: string, nowMs?: number): WatchRoom | null {
  if (!raw || typeof raw !== "object" || !isValidPartyCode(code)) return null;
  const doc = raw as Record<string, unknown>;
  const hostUid = cleanString(doc.hostUid, 128);
  const media = sanitizeWatchPartyMedia(doc.media);
  const state = sanitizeWatchPartyState(doc.state);
  if (!hostUid || !media || !state) return null;
  const participants: WatchPartyParticipant[] = [];
  const rawParticipants = doc.participants;
  if (rawParticipants && typeof rawParticipants === "object") {
    for (const [uid, entry] of Object.entries(rawParticipants as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || !uid || uid.length > 128) continue;
      const p = entry as Record<string, unknown>;
      const role: WatchPartyRole = uid === hostUid ? "host" : "guest";
      participants.push({
        uid,
        name: sanitizeDisplayName(p.name, role === "host" ? "Anfitrião" : "Convidado"),
        role,
        joinedAtMs: clamp(p.joinedAtMs, 0, 4_102_444_800_000, 0),
        lastSeenMs: clamp(p.lastSeenMs, 0, 4_102_444_800_000, 0),
      });
      // Teto de sanidade bem acima do da sala: cortar em 20 aqui
      // escondia participante fresco atrás de stale antigos no mapa.
      if (participants.length >= 200) break;
    }
  }
  const present = typeof nowMs === "number" && nowMs > 0
    ? freshParticipants(participants, hostUid, nowMs)
    : participants;
  // Teto da sala vale p/ presentes: host + mais recentes primeiro.
  const capped = [...present]
    .sort((a, b) =>
      a.role === b.role ? b.lastSeenMs - a.lastSeenMs : a.role === "host" ? -1 : 1,
    )
    .slice(0, WATCH_PARTY_MAX_PARTICIPANTS);
  capped.sort((a, b) =>
    a.role === b.role ? a.joinedAtMs - b.joinedAtMs : a.role === "host" ? -1 : 1,
  );
  return {
    code,
    hostUid,
    hostName: sanitizeDisplayName(doc.hostName, "Anfitrião"),
    media,
    state,
    participants: capped,
    updatedAtMs: timestampToMs(doc.updatedAt) || state.updatedAtMs,
    expiresAtMs: timestampToMs(doc.expiresAt),
  };
}

/**
 * Documento inicial da sala (sem timestamps de servidor — o glue
 * adiciona createdAt/updatedAt/expiresAt). Nunca inclui e-mail/senha.
 */
export function buildRoomDocument(input: {
  hostUid: string;
  hostName: string;
  media: WatchPartyMedia;
  state: WatchPartyPlaybackState;
  nowMs: number;
}): Record<string, unknown> {
  const media = sanitizeWatchPartyMedia(input.media);
  const state = sanitizeWatchPartyState(input.state);
  const hostName = sanitizeDisplayName(input.hostName, "Anfitrião");
  return {
    v: 1,
    hostUid: input.hostUid,
    hostName,
    media,
    state,
    participants: {
      [input.hostUid]: {
        name: hostName,
        role: "host",
        joinedAtMs: input.nowMs,
        lastSeenMs: input.nowMs,
      },
    },
  };
}

export function participantEntry(name: string, role: WatchPartyRole, nowMs: number, joinedAtMs?: number) {
  return {
    name: sanitizeDisplayName(name, role === "host" ? "Anfitrião" : "Convidado"),
    role,
    joinedAtMs: joinedAtMs && joinedAtMs > 0 ? joinedAtMs : nowMs,
    lastSeenMs: nowMs,
  };
}

// ── Identidade do título ──────────────────────────────────────────────

export function mediaIdentityKey(media: WatchPartyMedia | null | undefined): string {
  if (!media) return "";
  const id = media.tmdbId ? `tmdb:${media.tmdbId}` : media.imdbId ? `imdb:${media.imdbId}` : `title:${media.title.toLowerCase()}`;
  return `${media.mediaType}:${id}`;
}

export function sameMedia(a: WatchPartyMedia | null | undefined, b: WatchPartyMedia | null | undefined): boolean {
  if (!a || !b) return false;
  if (a.mediaType !== b.mediaType) return false;
  if (a.tmdbId && b.tmdbId) return a.tmdbId === b.tmdbId;
  if (a.imdbId && b.imdbId) return a.imdbId === b.imdbId;
  // Um lado só tem TMDB e o outro só IMDb: sem ponte confiável, o
  // título normalizado decide (evita trocar de título à toa quando o
  // convidado já está no mesmo conteúdo vindo de outra superfície).
  return a.title.trim().toLowerCase() === b.title.trim().toLowerCase();
}

// ── Anfitrião: o que publicar e quando ───────────────────────────────

export function hostStateFromLocal(
  local: LocalPlaybackSnapshot,
  rev: number,
  nowMs: number,
): WatchPartyPlaybackState {
  return {
    rev: Math.max(1, Math.floor(rev) || 1),
    paused: local.paused,
    positionSec: clamp(local.positionSec, 0, 86_400, 0),
    durationSec: clamp(local.durationSec, 0, 86_400, 0),
    season: Math.floor(clamp(local.season, 1, 200, 1)),
    episode: Math.floor(clamp(local.episode, 1, 5_000, 1)),
    serverKey: SERVER_KEY_RE.test(local.serverKey || "") ? local.serverKey : "",
    playbackRate: normalizePartyPlaybackRate(local.playbackRate),
    ...(local.buffering ? { buffering: true } : {}),
    updatedAtMs: nowMs,
  };
}

export type HostPublishReason =
  | "initial"
  | "play-pause"
  | "rate"
  | "buffering"
  | "seek"
  | "episode"
  | "server"
  | "media"
  | "heartbeat"
  | "none";

/**
 * Decide se o anfitrião publica agora. Poll de 1s no hook; publica em
 * ação (play/pause/seek/episódio/servidor/título) ou heartbeat. Posição
 * esperada é extrapolada do último publish: desvio > tolerância = seek.
 */
export function shouldPublishHostState(input: {
  previous: WatchPartyPlaybackState | null;
  previousMediaKey: string;
  local: LocalPlaybackSnapshot;
  localMediaKey: string;
  nowMs: number;
}): { publish: boolean; reason: HostPublishReason } {
  const { previous, local, nowMs } = input;
  if (!previous) return { publish: true, reason: "initial" };
  if (input.localMediaKey !== input.previousMediaKey) return { publish: true, reason: "media" };
  if (local.season !== previous.season || local.episode !== previous.episode) {
    return { publish: true, reason: "episode" };
  }
  if ((local.serverKey || "") !== previous.serverKey) return { publish: true, reason: "server" };
  if (local.paused !== previous.paused) return { publish: true, reason: "play-pause" };
  if (!!local.buffering !== !!previous.buffering) return { publish: true, reason: "buffering" };
  if (Math.abs(normalizePartyPlaybackRate(local.playbackRate) -
      normalizePartyPlaybackRate(previous.playbackRate)) > 0.01) {
    return { publish: true, reason: "rate" };
  }
  const expected = extrapolatedPosition(previous, previous.updatedAtMs, nowMs);
  if (Math.abs(local.positionSec - expected) > WATCH_PARTY_DRIFT_TOLERANCE_SEC) {
    return { publish: true, reason: "seek" };
  }
  if (nowMs - previous.updatedAtMs >= WATCH_PARTY_HEARTBEAT_MS) {
    return { publish: true, reason: "heartbeat" };
  }
  return { publish: false, reason: "none" };
}

export function nextRev(roomRev: number, localRev: number): number {
  return Math.max(roomRev || 0, localRev || 0) + 1;
}

// ── Convidado: seguir o anfitrião ────────────────────────────────────

/** Posição do anfitrião extrapolada até agora (recebimento local). */
export function extrapolatedPosition(
  state: WatchPartyPlaybackState,
  receivedAtMs: number,
  nowMs: number,
): number {
  let position = state.positionSec;
  if (!state.paused && !state.buffering && nowMs > receivedAtMs) {
    position += ((nowMs - receivedAtMs) / 1000) * normalizePartyPlaybackRate(state.playbackRate);
  }
  if (state.durationSec > 0) position = Math.min(position, state.durationSec);
  return Math.max(0, position);
}

export function isRoomExpired(room: WatchRoom, nowMs: number): boolean {
  return room.expiresAtMs > 0 && room.expiresAtMs <= nowMs;
}

export function isRoomStale(room: WatchRoom, nowMs: number): boolean {
  const last = Math.max(room.updatedAtMs, room.state.updatedAtMs);
  return last > 0 && nowMs - last > WATCH_PARTY_STALE_MS;
}

/**
 * O convidado só segue o servidor do anfitrião "quando possível":
 * servidor precisa existir p/ ele, não estar bloqueado e, havendo
 * evidência verificada de conteúdo, ter o episódio (listed/available).
 * Sem evidência, tenta — o fallback do player protege se falhar.
 */
export function canFollowServer(input: {
  hostServerKey: string;
  localServerKey: string;
  eligibleServerKeys: readonly string[];
  hintsVerified: boolean;
  hintListed?: boolean;
  healthState?: string;
}): boolean {
  const host = input.hostServerKey || "";
  if (!host || host === input.localServerKey) return false;
  if (!input.eligibleServerKeys.includes(host)) return false;
  if (input.healthState === "unavailable") return false;
  if (input.hintsVerified && input.hintListed !== true && input.healthState !== "available") {
    return false;
  }
  return true;
}

export type GuestSyncAction =
  | { type: "switch-title" }
  | { type: "switch-episode"; season: number; episode: number }
  | { type: "switch-server"; serverKey: string }
  | { type: "seek"; positionSec: number }
  | { type: "play" }
  | { type: "pause" }
  | { type: "rate"; playbackRate: number };

export interface GuestSyncDecision {
  actions: GuestSyncAction[];
  /** Posição-alvo extrapolada do anfitrião (p/ status/exibição). */
  targetPositionSec: number;
  status: "synced" | "catching-up" | "host-away" | "expired" | "switching";
}

export interface AttemptedSyncKeys {
  attemptedTitleKey: string;
  attemptedEpisodeKey: string;
  attemptedServerKey: string;
}

/**
 * Dedupe de tentativa só vale p/ o alvo ATUAL ainda não alcançado.
 * Sem reconciliar, uma tentativa que falhou (título bloqueado, episódio
 * sem fonte, fallback de servidor) envenenava o alvo p/ sempre: o
 * anfitrião voltava ao título/episódio/servidor do convidado e depois
 * retornava ao alvo, e o convidado nunca tentava de novo (ficava fora
 * de sincronia até sair e reentrar na sala). Alvo alcançado ou alvo
 * que deixou de ser o desejado limpa a chave; o anti-loop imediato
 * (mesmo alvo, ainda não alcançado) continua valendo.
 */
export function reconcileAttemptedSyncKeys(input: {
  room: WatchRoom;
  localMedia: WatchPartyMedia;
  local: LocalPlaybackSnapshot;
} & AttemptedSyncKeys): AttemptedSyncKeys {
  const { room, local } = input;
  const titleKey = mediaIdentityKey(room.media);
  const episodeKey = `${titleKey}:s${room.state.season}e${room.state.episode}`;
  const serverKey = `${episodeKey}:${room.state.serverKey}`;
  return {
    attemptedTitleKey:
      !sameMedia(input.localMedia, room.media) && input.attemptedTitleKey === titleKey
        ? input.attemptedTitleKey
        : "",
    attemptedEpisodeKey:
      room.media.mediaType === "series" &&
      (local.season !== room.state.season || local.episode !== room.state.episode) &&
      input.attemptedEpisodeKey === episodeKey
        ? input.attemptedEpisodeKey
        : "",
    attemptedServerKey:
      room.state.serverKey &&
      local.serverKey !== room.state.serverKey &&
      input.attemptedServerKey === serverKey
        ? input.attemptedServerKey
        : "",
  };
}

/**
 * Decisão pura do convidado a cada snapshot/reavaliação. Prioridade:
 * título > episódio > servidor > seek/play/pause (troca de fonte já
 * preserva posição pela retomada do player; seek vem na próxima
 * avaliação, quando a nova fonte confirma). Tentativas de
 * título/episódio/servidor são deduplicadas por chave p/ nunca entrar
 * em loop com fallback/erro do convidado.
 */
export function decideGuestSync(input: {
  room: WatchRoom;
  receivedAtMs: number;
  nowMs: number;
  localMedia: WatchPartyMedia;
  local: LocalPlaybackSnapshot;
  /** Primeira sincronização após entrar: tolerância exata, sem cooldown. */
  forceSync: boolean;
  serverFollowAllowed: boolean;
  lastSeekAtMs: number;
  attemptedTitleKey: string;
  attemptedEpisodeKey: string;
  attemptedServerKey: string;
}): GuestSyncDecision {
  const { room, local, nowMs } = input;
  const targetPositionSec = extrapolatedPosition(room.state, input.receivedAtMs, nowMs);

  if (isRoomExpired(room, nowMs)) {
    return { actions: [], targetPositionSec, status: "expired" };
  }
  // Anfitrião sumiu (fechou o player): não arrasta o convidado p/ um
  // estado velho — ele segue solo até o anfitrião voltar ou sair.
  if (!input.forceSync && isRoomStale(room, nowMs)) {
    return { actions: [], targetPositionSec, status: "host-away" };
  }

  if (!sameMedia(input.localMedia, room.media)) {
    const key = mediaIdentityKey(room.media);
    if (input.attemptedTitleKey === key) {
      return { actions: [], targetPositionSec, status: "switching" };
    }
    return { actions: [{ type: "switch-title" }], targetPositionSec, status: "switching" };
  }

  if (room.media.mediaType === "series" &&
      (local.season !== room.state.season || local.episode !== room.state.episode)) {
    const key = `${mediaIdentityKey(room.media)}:s${room.state.season}e${room.state.episode}`;
    if (input.attemptedEpisodeKey === key) {
      return { actions: [], targetPositionSec, status: "switching" };
    }
    return {
      actions: [{ type: "switch-episode", season: room.state.season, episode: room.state.episode }],
      targetPositionSec,
      status: "switching",
    };
  }

  if (input.serverFollowAllowed && room.state.serverKey && room.state.serverKey !== local.serverKey) {
    const key = `${mediaIdentityKey(room.media)}:s${room.state.season}e${room.state.episode}:${room.state.serverKey}`;
    if (input.attemptedServerKey !== key) {
      return {
        actions: [{ type: "switch-server", serverKey: room.state.serverKey }],
        targetPositionSec,
        status: "switching",
      };
    }
    // Já tentou este servidor neste episódio e o fallback levou p/
    // outro: fica onde está (posição continua sincronizando).
  }

  const actions: GuestSyncAction[] = [];
  const tolerance = input.forceSync || room.state.paused
    ? WATCH_PARTY_EXACT_TOLERANCE_SEC
    : WATCH_PARTY_DRIFT_TOLERANCE_SEC;
  const drift = Math.abs(local.positionSec - targetPositionSec);
  // Na entrada o cooldown é curto (seek pode se perder antes do
  // metadata e precisa repetir), mas nunca zero: sem isso a
  // reavaliação de 2s viraria metralhadora de seek no carregamento.
  const cooldownMs = input.forceSync ? 2_000 : WATCH_PARTY_SEEK_COOLDOWN_MS;
  const cooldownOk = input.lastSeekAtMs === 0 || nowMs - input.lastSeekAtMs >= cooldownMs;
  // Sem duração conhecida e sem ter tocado ainda, a posição local é a
  // de retomada: seek cedo demais pode se perder antes do metadata.
  // A reavaliação periódica corrige assim que o player confirma.
  const localKnown = local.hasPlayed || local.durationSec > 0 || input.forceSync;
  const bufferingSuspendsDrift = room.state.buffering === true || local.buffering === true;
  if (!bufferingSuspendsDrift && drift > tolerance && cooldownOk && localKnown) {
    actions.push({ type: "seek", positionSec: targetPositionSec });
  }
  if (room.state.paused && !local.paused) actions.push({ type: "pause" });
  if (!room.state.paused && !room.state.buffering && local.paused) actions.push({ type: "play" });
  // Velocidade segue o anfitrião: sem isto o convidado em 1x com host
  // em 1.5x vivia levando seek de drift (e vice-versa).
  const hostRate = normalizePartyPlaybackRate(room.state.playbackRate);
  if (Math.abs(normalizePartyPlaybackRate(local.playbackRate) - hostRate) > 0.01) {
    actions.push({ type: "rate", playbackRate: hostRate });
  }

  return {
    actions,
    targetPositionSec,
    status: actions.length ? "catching-up" : "synced",
  };
}

// ── Chat da sala ──────────────────────────────────────────────────────
// Subcoleção watch_rooms/{code}/messages/{id}: mensagem é documento
// próprio (não array na sala) p/ não disputar escrita com o heartbeat
// do anfitrião nem reler a sala inteira a cada mensagem. Leitura é
// limitada às últimas N (query desc + limit); documentos antigos
// expiram com a sala (expiresAt p/ política TTL do Firestore, se
// ativada) e nunca são listados além da janela.

export const WATCH_PARTY_CHAT_MAX_CHARS = 500;
export const WATCH_PARTY_CHAT_HISTORY_LIMIT = 50;
/** Anti-spam por cliente: intervalo mínimo entre envios. */
export const WATCH_PARTY_CHAT_MIN_INTERVAL_MS = 800;

export interface WatchPartyChatMessage {
  id: string;
  uid: string;
  name: string;
  text: string;
  /** serverTimestamp em ms; 0 enquanto o servidor não confirma. */
  createdAtMs: number;
  /** Escrita local ainda não confirmada pelo servidor. */
  pending?: boolean;
}

/** Texto seguro p/ enviar/exibir: sem controle, espaços colapsados nas
 *  bordas, teto de tamanho. Vazio => não envia. */
export function sanitizeChatText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, WATCH_PARTY_CHAT_MAX_CHARS);
}

export function sanitizeChatMessage(id: unknown, raw: unknown): WatchPartyChatMessage | null {
  if (typeof id !== "string" || !id || id.length > 128) return null;
  if (!raw || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;
  const uid = cleanString(m.uid, 128);
  const text = sanitizeChatText(m.text);
  if (!uid || !text) return null;
  return {
    id,
    uid,
    name: sanitizeDisplayName(m.name, "Convidado"),
    text,
    createdAtMs: clamp(timestampToMs(m.createdAt), 0, 4_102_444_800_000, 0),
  };
}

/** Ordena (antiga -> nova), deduplica por id e mantém só a janela. */
export function orderChatMessages(
  messages: readonly WatchPartyChatMessage[],
  limit: number = WATCH_PARTY_CHAT_HISTORY_LIMIT,
): WatchPartyChatMessage[] {
  const byId = new Map<string, WatchPartyChatMessage>();
  for (const message of messages) {
    if (!message?.id) continue;
    const existing = byId.get(message.id);
    // Confirmação do servidor (createdAtMs > 0) vence a cópia pendente.
    if (!existing || (existing.createdAtMs === 0 && message.createdAtMs > 0)) {
      byId.set(message.id, message);
    }
  }
  const sorted = [...byId.values()].sort((a, b) => {
    const at = a.createdAtMs || Number.MAX_SAFE_INTEGER;
    const bt = b.createdAtMs || Number.MAX_SAFE_INTEGER;
    return at === bt ? a.id.localeCompare(b.id) : at - bt;
  });
  const cap = Math.max(1, Math.floor(limit) || WATCH_PARTY_CHAT_HISTORY_LIMIT);
  return sorted.slice(-cap);
}

/** Anti-spam puro: texto válido + intervalo mínimo desde o último envio. */
export function canSendChatMessage(input: {
  text: string;
  nowMs: number;
  lastSentAtMs: number;
}): { ok: boolean; text: string; reason?: "empty" | "too-fast" } {
  const text = sanitizeChatText(input.text);
  if (!text) return { ok: false, text, reason: "empty" };
  if (input.lastSentAtMs > 0 && input.nowMs - input.lastSentAtMs < WATCH_PARTY_CHAT_MIN_INTERVAL_MS) {
    return { ok: false, text, reason: "too-fast" };
  }
  return { ok: true, text };
}

/**
 * Snapshot de presença (heartbeat de convidado, entrada/saída) não pode
 * resetar o relógio de extrapolação: receivedAt só avança quando o
 * estado de reprodução do anfitrião muda de verdade (rev ou campos).
 * Sem isto cada presença puxava o alvo do guest p/ trás (drift/seek).
 */
export function nextRoomReceivedAtMs(
  previous: WatchRoom | null | undefined,
  next: WatchRoom,
  previousReceivedAtMs: number,
  nowMs: number,
): number {
  if (!previous || previous.code !== next.code) return nowMs;
  const a = previous.state;
  const b = next.state;
  const stateChanged =
    a.rev !== b.rev || a.paused !== b.paused || a.buffering !== b.buffering ||
    a.positionSec !== b.positionSec || a.durationSec !== b.durationSec ||
    a.season !== b.season || a.episode !== b.episode ||
    a.serverKey !== b.serverKey ||
    normalizePartyPlaybackRate(a.playbackRate) !== normalizePartyPlaybackRate(b.playbackRate) ||
    mediaIdentityKey(previous.media) !== mediaIdentityKey(next.media);
  return stateChanged ? nowMs : previousReceivedAtMs;
}
