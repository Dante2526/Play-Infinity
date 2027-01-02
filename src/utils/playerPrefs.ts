// Preferências persistentes do player VOD (Frente C): velocidade, volume,
// brilho, legenda e autoplay do próximo episódio. Puro/testável: storage
// entra por parâmetro (default localStorage) e todo valor é normalizado —
// dado corrompido/antigo nunca quebra a abertura do modal.

export const PLAYER_PREFS_STORAGE_KEY = "playinfinity_player_prefs_v1";

/** Velocidades oferecidas; inclui 1.75x/2x (antes o menu parava em 1.5x). */
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;
export const MAX_PLAYBACK_RATE = 2;
export const AUTOPLAY_COUNTDOWN_SECONDS = 10;
/** Stall contínuo acima disto vira aviso neutro de carregamento. */
export const SLOW_CONNECTION_STALL_MS = 8000;
/** Buffering explícito precisa persistir isto p/ avisar (anti-flap). */
export const SLOW_CONNECTION_BUFFERING_MS = 4000;
/** Sem sinal de buffering, só relógio parado por isto avisa. */
export const SLOW_CONNECTION_UNKNOWN_MS = 12000;
/** Recuperação precisa se sustentar isto p/ o aviso sair sem piscar. */
export const SLOW_CONNECTION_RECOVERY_MS = 1000;

export interface PlayerPrefs {
  playbackRate: number;
  volume: number; // 0..1
  brightness: number; // 0.2..1.2 (faixa do slider da skin)
  subtitleEnabled: boolean;
  subtitleLanguage: string | null;
  autoplayNext: boolean;
  /** Pular abertura/recap automaticamente ao entrar no segmento
   *  (marcador TheIntroDB). DESLIGADO por padrão: padrão Netflix é
   *  mostrar o botão, não pular sozinho. */
  autoSkipIntro: boolean;
}

export const DEFAULT_PLAYER_PREFS: PlayerPrefs = {
  playbackRate: 1,
  volume: 1,
  brightness: 1,
  subtitleEnabled: true,
  subtitleLanguage: null,
  autoplayNext: true,
  autoSkipIntro: false,
};

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Snap pra velocidade oferecida mais próxima, teto 2x. Inválido => 1. */
export function normalizePlaybackRate(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  const clamped = clamp(n, PLAYBACK_RATES[0], MAX_PLAYBACK_RATE);
  return PLAYBACK_RATES.reduce((best, rate) =>
    Math.abs(rate - clamped) < Math.abs(best - clamped) ? rate : best, 1 as number);
}

/**
 * Fonte resetou a velocidade sozinha (fallback MSE->nativo, reload
 * interno: load() volta playbackRate p/ 1)? Reaplica a desejada, com
 * throttle e graça pós-troca manual (status atrasado não dispara
 * reenvio em loop). Quem chama é a skin, dona da intenção do usuário.
 */
export function shouldReapplyPlaybackRate(input: {
  desiredRate: number;
  reportedRate: number;
  nowMs: number;
  lastUserChangeAtMs: number;
  lastReapplyAtMs: number;
}): boolean {
  const desired = normalizePlaybackRate(input.desiredRate);
  if (!Number.isFinite(input.reportedRate) || input.reportedRate <= 0) return false;
  if (Math.abs(normalizePlaybackRate(input.reportedRate) - desired) <= 0.01) return false;
  if (input.nowMs - input.lastUserChangeAtMs < 1500) return false;
  if (input.nowMs - input.lastReapplyAtMs < 4000) return false;
  return true;
}

export function normalizePlayerPrefs(raw: unknown): PlayerPrefs {
  const p = (raw && typeof raw === "object" ? raw : {}) as Partial<PlayerPrefs>;
  // null/false/"" corrompidos NÃO são 0: Number(null)===0 mutava o
  // player e jogava o brilho no mínimo a cada abertura.
  const numeric = (value: unknown) =>
    typeof value === "number" || (typeof value === "string" && value.trim() !== "")
      ? Number(value)
      : NaN;
  const volume = numeric(p.volume);
  const brightness = numeric(p.brightness);
  return {
    playbackRate: normalizePlaybackRate(p.playbackRate),
    volume: Number.isFinite(volume) ? clamp(volume, 0, 1) : DEFAULT_PLAYER_PREFS.volume,
    brightness: Number.isFinite(brightness) ? clamp(brightness, 0.2, 1.2) : DEFAULT_PLAYER_PREFS.brightness,
    subtitleEnabled: typeof p.subtitleEnabled === "boolean" ? p.subtitleEnabled : DEFAULT_PLAYER_PREFS.subtitleEnabled,
    subtitleLanguage: typeof p.subtitleLanguage === "string" && p.subtitleLanguage ? p.subtitleLanguage : null,
    autoplayNext: typeof p.autoplayNext === "boolean" ? p.autoplayNext : DEFAULT_PLAYER_PREFS.autoplayNext,
    autoSkipIntro: typeof p.autoSkipIntro === "boolean" ? p.autoSkipIntro : DEFAULT_PLAYER_PREFS.autoSkipIntro,
  };
}

export function loadPlayerPrefs(storage: StorageLike | null = defaultStorage()): PlayerPrefs {
  try {
    const raw = storage?.getItem(PLAYER_PREFS_STORAGE_KEY);
    return normalizePlayerPrefs(raw ? JSON.parse(raw) : null);
  } catch {
    return { ...DEFAULT_PLAYER_PREFS };
  }
}

export function savePlayerPrefs(prefs: PlayerPrefs, storage: StorageLike | null = defaultStorage()): PlayerPrefs {
  const normalized = normalizePlayerPrefs(prefs);
  try {
    storage?.setItem(PLAYER_PREFS_STORAGE_KEY, JSON.stringify(normalized));
  } catch { /* quota/TV sem storage: preferência só não persiste */ }
  return normalized;
}

export function updatePlayerPrefs(
  patch: Partial<PlayerPrefs>,
  storage: StorageLike | null = defaultStorage(),
): PlayerPrefs {
  return savePlayerPrefs({ ...loadPlayerPrefs(storage), ...patch }, storage);
}

/**
 * Reconexão (volta do online / retry): servidor ATUAL primeiro, depois o
 * preferido salvo, só então o primeiro da lista. Nunca pula direto pro
 * servers[0] descartando onde o usuário estava.
 */
export function resolveReconnectServerKey(input: {
  serverKeys: string[];
  currentKey?: string | null;
  preferredKey?: string | null;
}): string | null {
  const { serverKeys, currentKey, preferredKey } = input;
  if (currentKey && serverKeys.includes(currentKey)) return currentKey;
  if (preferredKey && serverKeys.includes(preferredKey)) return preferredKey;
  return serverKeys[0] ?? null;
}

/** Estágio textual do loading conforme o tempo de espera. */
export function loadingStageLabel(elapsedMs: number, opts: { verifyingServers?: boolean } = {}): string {
  if (opts.verifyingServers && elapsedMs < 4000) return "Verificando servidores com o conteúdo…";
  if (elapsedMs < 2500) return "Conectando ao servidor…";
  if (elapsedMs < 6000) return "Carregando o vídeo…";
  if (elapsedMs < 12000) return "Quase lá — preparando a reprodução…";
  return "Só mais um instante, já vai começar…";
}

export function isSlowConnectionStall(stallMs: number): boolean {
  return stallMs >= SLOW_CONNECTION_STALL_MS;
}

export interface SlowConnectionState {
  lastTime: number | null;
  lastAdvanceAt: number;
  bufferingSince: number | null;
  healthySince: number | null;
  playing: boolean;
  buffering: boolean | null;
  /** Reprodução já confirmada NESTA fonte: abertura/troca de servidor
   *  nunca avisa — buffering de startup é carregamento normal, e o
   *  relógio parado antes do 1º frame não prova stall nenhum. */
  confirmed: boolean;
  slow: boolean;
}

export function createSlowConnectionState(nowMs = 0): SlowConnectionState {
  return { lastTime: null, lastAdvanceAt: nowMs, bufferingSince: null, healthySince: null, playing: false, buffering: null, confirmed: false, slow: false };
}

function slowVerdict(st: SlowConnectionState, nowMs: number): boolean {
  if (!st.playing || !st.confirmed) return false;
  if (st.buffering === true && st.bufferingSince !== null) {
    // Relógio parado é requisito, não só o sinal de buffering: vídeo
    // avançando com readyState baixo (buffer curto) está tocando, e
    // culpar a conexão aí era o falso positivo.
    return nowMs - st.bufferingSince >= SLOW_CONNECTION_BUFFERING_MS
      && nowMs - st.lastAdvanceAt >= SLOW_CONNECTION_BUFFERING_MS;
  }
  if (st.buffering === false) return false;
  return nowMs - st.lastAdvanceAt >= SLOW_CONNECTION_UNKNOWN_MS;
}

/**
 * Aviso neutro de carregamento só com evidência sustentada DEPOIS da
 * reprodução confirmada e com o relógio realmente parado. Abertura,
 * troca de servidor/episódio (playbackConfirmed=false), avanço do
 * relógio e buffering=false nunca avisam — inclusive após seek p/
 * trás. O texto não culpa a conexão: servidor morto/lento gera o
 * mesmo quadro com a internet perfeita.
 */
export function observeSlowConnection(
  prev: SlowConnectionState,
  input: { nowMs: number; timeSec: number; playing: boolean; buffering?: boolean | null; playbackConfirmed?: boolean },
): SlowConnectionState {
  const confirmed = input.playbackConfirmed ?? prev.confirmed;
  const st = { ...prev, playing: input.playing, buffering: input.buffering ?? prev.buffering, confirmed };
  if (!input.playing || !confirmed) {
    return { ...st, lastTime: input.timeSec, lastAdvanceAt: input.nowMs, bufferingSince: null, healthySince: null, slow: false };
  }
  if (!prev.confirmed) {
    // Confirmação acabou de chegar: a contagem de stall nasce agora,
    // nunca herda o buffering da abertura.
    st.lastAdvanceAt = input.nowMs;
    st.bufferingSince = input.buffering === true ? input.nowMs : null;
    st.healthySince = input.buffering === true ? null : input.nowMs;
    st.lastTime = input.timeSec;
    st.slow = false;
    return st;
  }
  const discontinuity = st.lastTime !== null && Math.abs(input.timeSec - st.lastTime) > 2;
  const advanced = st.lastTime !== null && input.timeSec > st.lastTime + 0.25 && !discontinuity;
  if (discontinuity) {
    st.lastAdvanceAt = input.nowMs;
    st.bufferingSince = input.buffering === true ? input.nowMs : null;
    st.healthySince = input.nowMs;
    st.slow = false;
  } else if (advanced) {
    // Avanço cancela: relógio andando é vídeo tocando, mesmo com o
    // wrapper dizendo buffering=true. Se parar depois, a contagem
    // recomeça do último avanço.
    st.lastAdvanceAt = input.nowMs;
    st.bufferingSince = input.buffering === true ? input.nowMs : null;
    if (st.healthySince === null) st.healthySince = input.nowMs;
  } else if (input.buffering === true) {
    if (st.bufferingSince === null) st.bufferingSince = input.nowMs;
    st.healthySince = null;
  } else if (input.buffering === false) {
    st.bufferingSince = null;
    if (st.healthySince === null) st.healthySince = input.nowMs;
  }
  st.lastTime = input.timeSec;
  const verdict = slowVerdict(st, input.nowMs);
  if (verdict) st.slow = true;
  else if (st.slow && st.healthySince !== null && input.nowMs - st.healthySince >= SLOW_CONNECTION_RECOVERY_MS) st.slow = false;
  else if (!st.slow) st.slow = false;
  return st;
}

/** Tick sem status novo: só confirma stall já evidenciado, nunca inventa. */
export function tickSlowConnection(prev: SlowConnectionState, nowMs: number): SlowConnectionState {
  if (!prev.playing || !prev.confirmed) return prev.slow ? { ...prev, slow: false } : prev;
  const verdict = slowVerdict(prev, nowMs);
  if (verdict === prev.slow) return prev;
  if (verdict) return { ...prev, slow: true };
  if (prev.healthySince !== null && nowMs - prev.healthySince >= SLOW_CONNECTION_RECOVERY_MS) {
    return { ...prev, slow: false };
  }
  return prev;
}

export interface IntroMarker { start: number; end: number }

/**
 * Pular abertura contextual: com marcador válido e posição dentro dele,
 * salta até o fim do marcador. Sem marcador (caso atual dos provedores),
 * mantém o salto fixo configurado — comportamento seguro existente.
 */
export function introSkipSeconds(input: {
  marker?: IntroMarker | null;
  currentTime: number;
  fallbackSeconds: number;
}): { seconds: number; contextual: boolean } {
  const { marker, currentTime, fallbackSeconds } = input;
  if (
    marker && Number.isFinite(marker.start) && Number.isFinite(marker.end) &&
    marker.end > marker.start && currentTime >= marker.start && currentTime < marker.end
  ) {
    return { seconds: Math.max(1, Math.round(marker.end - currentTime)), contextual: true };
  }
  return { seconds: fallbackSeconds, contextual: false };
}

/** Alvo do autoplay: próximo episódio disponível ou 1º da próxima temporada.
 *  Com `offlineIndex` (maratona sem rede / tocando download): o alvo é o
 *  próximo episódio BAIXADO — na mesma temporada ou o primeiro baixado da
 *  próxima temporada com download (buraco S2 sem E1/E2, só E3 baixado,
 *  avança p/ S2E3, nunca p/ um E1 que não existe no aparelho). Sem
 *  próximo baixado, null: countdown p/ episódio não-baixado no modo
 *  avião só terminaria em erro de rede. */
export function nextEpisodeTarget(input: {
  season: number;
  episode: number;
  episodeNumbers: number[];
  availableSeasons: number[];
  offlineIndex?: Record<number, number[]> | null;
}): { season: number; episode: number; isNextSeason: boolean } | null {
  // offlineIndex PRESENTE (mesmo vazio) = intenção offline: nada
  // baixado => sem alvo. Antes {} caía no alvo online e o countdown
  // em modo avião avançava p/ episódio que só terminaria em erro.
  if (input.offlineIndex) {
    const seasons = Object.keys(input.offlineIndex)
      .map(Number)
      .filter((s) => Number.isInteger(s) && s >= input.season)
      .sort((a, b) => a - b);
    for (const season of seasons) {
      const episodes = [...(input.offlineIndex[season] || [])]
        .filter((n) => Number.isInteger(n) && n > 0 && (season > input.season || n > input.episode))
        .sort((a, b) => a - b);
      if (episodes.length > 0) {
        return { season, episode: episodes[0], isNextSeason: season > input.season };
      }
    }
    return null;
  }
  const nextEp = input.episodeNumbers.filter((n) => n > input.episode).sort((a, b) => a - b)[0];
  if (nextEp) return { season: input.season, episode: nextEp, isNextSeason: false };
  const nextSeason = input.availableSeasons.filter((s) => s > input.season).sort((a, b) => a - b)[0];
  if (nextSeason) return { season: nextSeason, episode: 1, isNextSeason: true };
  return null;
}
