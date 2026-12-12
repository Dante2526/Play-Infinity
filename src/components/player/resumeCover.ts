// Retomada otimista após pausa longa (Frente B — skin).
//
// Problema: pausa curta volta na hora (buffer ainda válido); pausa longa
// dependendo do servidor cai em tela preta + spinner imediato, porque o
// buffer/segmentos expiraram e o <video> do iframe fica sem frame até o
// primeiro dado novo chegar. A skin não tem acesso ao frame real (iframe
// cross-origin, sem canvas), então a cobertura é backdrop/poster do título.
//
// Este módulo é puro (sem React/DOM) para ser testável em tests/skin-resume*.

/** Pausa a partir da qual a retomada ganha cobertura (buffer provavelmente evictado). */
export const LONG_PAUSE_MS = 10_000;
/** Spinner só aparece se o buffering real passar deste limiar. */
export const RESUME_SPINNER_DELAY_MS = 600;
/** Pré-aquecimento (resume-intent) já vale um pouco antes da pausa "longa". */
export const RESUME_INTENT_MIN_PAUSE_MS = 3_000;
/** Intervalo mínimo entre dois resume-intent (hover/toque/visível). */
export const RESUME_INTENT_THROTTLE_MS = 5_000;
// Sem teto de tempo p/ a cobertura: ela só sai com playing confirmado,
// pausa nova ou troca de servidor/episódio (watchdog do modal faz o
// fallback por baixo). O failsafe de 15s revelava o iframe preto em
// conexão lenta.

export type ResumeIntentReason = "hover" | "touch" | "focus" | "visible";

export interface ResumeIntentDetail {
  reason: ResumeIntentReason;
  /** Duração da pausa até agora, em ms. */
  pauseMs: number;
  /** Posição exibida (s) onde a retomada deve acontecer. */
  position: number;
  /** Chave interna do servidor ativo (ex.: srv_byse), sem dado do usuário. */
  serverKey?: string;
}

export type ResumeOutcome = "playing" | "timeout" | "paused-again";

export interface ResumeTelemetryDetail {
  /** Faixa da pausa, nunca o valor exato associado a um título/usuário. */
  pauseBucket: string;
  /** Tempo play -> playing confirmado (ou até o desfecho), em ms. */
  resumeMs: number;
  outcome: ResumeOutcome;
  serverKey?: string;
}

/** Evento p/ a frente A/modal ligar o pré-aquecimento (renovar URL, prefetch…). */
export const RESUME_INTENT_EVENT = "playinfinity:resume-intent";
/** Evento de telemetria leve da retomada (sem título/id/posição exata). */
export const RESUME_TELEMETRY_EVENT = "playinfinity:resume-telemetry";

export function isLongPause(pauseMs: number): boolean {
  return Number.isFinite(pauseMs) && pauseMs >= LONG_PAUSE_MS;
}

export function shouldFireResumeIntent(pauseMs: number, msSinceLastIntent: number): boolean {
  return (
    Number.isFinite(pauseMs) &&
    pauseMs >= RESUME_INTENT_MIN_PAUSE_MS &&
    msSinceLastIntent >= RESUME_INTENT_THROTTLE_MS
  );
}

/** Spinner de retomada/buffering: só após o limiar, nunca no primeiro tick. */
export function shouldShowResumeSpinner(elapsedMs: number, stillBuffering: boolean): boolean {
  return stillBuffering && elapsedMs >= RESUME_SPINNER_DELAY_MS;
}

/** Texto de estágio exibido junto ao spinner (padrão curto, sem promessa). */
export function resumeStageLabel(elapsedMs: number): string {
  if (elapsedMs < 2_500) return "Retomando…";
  if (elapsedMs < 6_000) return "Reconectando ao servidor…";
  if (elapsedMs < 12_000) return "Ainda carregando…";
  return "A conexão está demorando mais que o normal…";
}

export function pauseBucket(pauseMs: number): string {
  if (!Number.isFinite(pauseMs) || pauseMs < LONG_PAUSE_MS) return "<10s";
  if (pauseMs < 60_000) return "10-60s";
  if (pauseMs < 300_000) return "1-5m";
  return "5m+";
}

/**
 * Durante a janela de retomada, status atrasado/reiniciado do iframe não pode
 * arrastar a posição exibida para trás (ex.: reportar 0 ao recarregar a fonte).
 * Seek explícito do usuário é tratado fora daqui (lock de seek existente).
 */
export function preserveResumePosition(
  displayedTime: number,
  incomingTime: number | null,
  resumeActive: boolean,
): number {
  if (incomingTime === null || !Number.isFinite(incomingTime)) return displayedTime;
  if (resumeActive && displayedTime > 2 && incomingTime < displayedTime - 2) {
    return displayedTime;
  }
  return incomingTime;
}

/**
 * Playing confirmado de verdade (não só eco do PLAY): sem buffering e com
 * frame/avanço. Providers que não reportam readyState/buffering confirmam
 * pelo avanço do tempo.
 */
export function isResumeConfirmedPlaying(args: {
  paused: boolean | undefined;
  buffering: boolean | undefined;
  readyState: number | undefined;
  incomingTime: number | null;
  frozenTime: number;
}): boolean {
  if (args.paused !== false) return false;
  if (args.buffering === true) return false;
  const advanced =
    args.incomingTime !== null && args.incomingTime > args.frozenTime + 0.3;
  if (advanced) return true;
  if (typeof args.readyState === "number" && args.readyState >= 3) return true;
  return args.buffering === false && typeof args.readyState === "number" && args.readyState >= 2;
}
