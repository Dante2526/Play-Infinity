// Seek otimista sem tela de carregamento (pular abertura/recap, ±10s,
// scrubber, seek absoluto por voz).
//
// Problema: seek pra fora do buffer faz o wrapper reportar buffering
// (readyState<3 tocando) e o <video> do iframe pode ficar preto até o
// dado do destino chegar — a skin não tem o frame real (cross-origin).
// A resposta NÃO é spinner grande imediato nem overlay de loading:
//  1. posição exibida salta direto ao destino e fica lá (lock);
//  2. nada aparece em seek rápido; buffering real além do limiar
//     (RESUME_SPINNER_DELAY_MS) mostra cobertura leve estilo resumeCover
//     (backdrop/poster + posição destino + spinner pequeno), nunca
//     spinner gigante central nem tela preta nua;
//  3. watchdog: sem confirmação de playing no destino no prazo, UMA
//     recuperação leve no mesmo servidor (re-SEEK ao destino + PLAY);
//     nunca troca de servidor nem marca indisponível por causa de um
//     seek. A cobertura NÃO expira por tempo enquanto houver buffering
//     (conexão lenta: imagem segura até confirmar); a máquina só
//     encerra sem confirmação quando o player já não está bufferizando
//     (revelar aí mostra vídeo, não preto).
//
// Este módulo é puro (sem React/DOM) para ser testável em
// tests/optimistic-seek*. A skin só liga estado/timers/postMessage.

import { RESUME_SPINNER_DELAY_MS } from "./resumeCover";

/** Buffering real além deste limiar ganha cobertura/indicador discreto. */
export const SEEK_BUFFERING_DELAY_MS = RESUME_SPINNER_DELAY_MS;
/** Sem playing confirmado no destino neste prazo: re-SEEK + PLAY (1x). */
export const SEEK_RECOVERY_MS = 7_000;

export type OptimisticSeekKind = "skip" | "relative" | "scrub" | "absolute";

export interface OptimisticSeekState {
  kind: OptimisticSeekKind;
  originSec: number;
  targetSec: number;
  startedAtMs: number;
  /** Seek com o vídeo tocando; pausado não ganha cobertura nem watchdog
   *  (recuperação daria PLAY contra a vontade do usuário). */
  wasPlaying: boolean;
  /** Início do buffering contínuo observado após o seek (null = sem). */
  bufferingSinceMs: number | null;
  /** Último buffering conhecido: o watchdog por relógio (sem status
   *  novo) usa isto p/ não expirar a cobertura no meio do buffering. */
  buffering: boolean;
  recoveryAttempted: boolean;
  recoveryAtMs: number | null;
  /** Confirmado/cancelado/expirado: máquina encerrada. */
  settled: boolean;
}

export type OptimisticSeekAction =
  | "none"
  | "confirmed"
  | "cancelled"
  | "recover"
  | "expired";

export interface OptimisticSeekObservation {
  nowMs: number;
  paused?: boolean;
  buffering?: boolean;
  readyState?: number;
  incomingTime: number | null;
}

/**
 * Cria o estado do seek otimista, ou null quando não há o que vigiar:
 * pausado (sem cobertura/watchdog), alvo inválido ou salto ínfimo
 * (frame-step), que pousa no buffer e não pisca UI nenhuma.
 */
export function createOptimisticSeek(input: {
  kind: OptimisticSeekKind;
  originSec: number;
  targetSec: number;
  startedAtMs: number;
  wasPlaying: boolean;
}): OptimisticSeekState | null {
  if (!input.wasPlaying) return null;
  if (!Number.isFinite(input.originSec) || !Number.isFinite(input.targetSec)) return null;
  if (Math.abs(input.targetSec - input.originSec) < 0.05) return null;
  return {
    kind: input.kind,
    originSec: input.originSec,
    targetSec: input.targetSec,
    startedAtMs: input.startedAtMs,
    wasPlaying: true,
    bufferingSinceMs: null,
    buffering: false,
    recoveryAttempted: false,
    recoveryAtMs: null,
    settled: false,
  };
}

/**
 * O player chegou ao destino (ou passou dele tocando)? Pacote obsoleto
 * de antes do seek (perto da origem) nunca conta como chegada.
 * Frente: qualquer posição a partir do destino (sem teto — status
 * esparso pode só reportar bem depois do pouso). Trás: pouso no alvo
 * ou em keyframe anterior, desde que bem antes da origem.
 */
export function reachedSeekTarget(
  originSec: number,
  targetSec: number,
  incomingTime: number | null,
): boolean {
  if (incomingTime === null || !Number.isFinite(incomingTime)) return false;
  if (targetSec >= originSec) return incomingTime >= targetSec - 1.5;
  return incomingTime <= targetSec + 1.5 && incomingTime < originSec - 0.5;
}

/**
 * Playing confirmado de verdade no destino: tocando, sem buffering,
 * posição no destino e frame pronto (readyState>=2) ou avanço além do
 * alvo. Eco do seek/PLAY sem frame não confirma — é o que derruba a
 * cobertura, então precisa ser honesto.
 */
export function isSeekConfirmedPlaying(
  state: Pick<OptimisticSeekState, "originSec" | "targetSec">,
  obs: OptimisticSeekObservation,
): boolean {
  if (obs.paused !== false) return false;
  if (obs.buffering === true) return false;
  if (!reachedSeekTarget(state.originSec, state.targetSec, obs.incomingTime)) return false;
  const advancedBeyondTarget =
    obs.incomingTime !== null && obs.incomingTime > state.targetSec + 0.3;
  if (advancedBeyondTarget) return true;
  if (typeof obs.readyState === "number") return obs.readyState >= 2;
  // Wrapper que não reporta readyState nem buffering: posição no
  // destino tocando é a confirmação disponível.
  return obs.buffering === false || obs.buffering === undefined;
}

/**
 * Alimenta a máquina com um status do iframe (ou só o relógio, via
 * checkOptimisticSeekWatchdog). Retorna o próximo estado e a ação que
 * a skin deve executar: nenhuma, encerrar (confirmado/cancelado/
 * expirado) ou a recuperação leve única (re-SEEK + PLAY).
 * Pausa reportada cancela: usuário pausou (ou o player parou) — nunca
 * dar PLAY por cima, nunca trocar de servidor por um seek.
 */
export function observeOptimisticSeek(
  state: OptimisticSeekState,
  obs: OptimisticSeekObservation,
): { state: OptimisticSeekState; action: OptimisticSeekAction } {
  if (state.settled) return { state, action: "none" };

  if (obs.paused === true) {
    return { state: { ...state, settled: true }, action: "cancelled" };
  }
  if (isSeekConfirmedPlaying(state, obs)) {
    return { state: { ...state, settled: true, bufferingSinceMs: null }, action: "confirmed" };
  }

  // Buffering efetivo: observação nova manda; sem observação (watchdog
  // por relógio), vale o último conhecido — expirar no escuro revelaria
  // o iframe preto em conexão lenta.
  const buffering =
    obs.buffering === true
      ? true
      : obs.buffering === false || (typeof obs.readyState === "number" && obs.readyState >= 3)
        ? false
        : state.buffering;
  let bufferingSinceMs = state.bufferingSinceMs;
  if (buffering) {
    if (bufferingSinceMs === null) bufferingSinceMs = obs.nowMs;
  } else {
    bufferingSinceMs = null;
  }

  const next: OptimisticSeekState = { ...state, bufferingSinceMs, buffering };

  if (!next.recoveryAttempted && obs.nowMs - next.startedAtMs >= SEEK_RECOVERY_MS) {
    return {
      state: { ...next, recoveryAttempted: true, recoveryAtMs: obs.nowMs },
      action: "recover",
    };
  }
  if (
    next.recoveryAttempted &&
    next.recoveryAtMs !== null &&
    obs.nowMs - next.recoveryAtMs >= SEEK_RECOVERY_MS &&
    !buffering
  ) {
    // Sem confirmação E sem buffering: o player está tocando outra
    // coisa (seek não pousou) — encerrar revela vídeo, não preto.
    // Bufferizando, a cobertura segura até confirmar/pausar/trocar.
    return { state: { ...next, settled: true }, action: "expired" };
  }
  return { state: next, action: "none" };
}

/** Watchdog por relógio (sem status novo): mesmos prazos da observação. */
export function checkOptimisticSeekWatchdog(
  state: OptimisticSeekState,
  nowMs: number,
): { state: OptimisticSeekState; action: OptimisticSeekAction } {
  return observeOptimisticSeek(state, { nowMs, incomingTime: null });
}

/**
 * Cobertura leve só com buffering real além do limiar, sem teto de
 * tempo: enquanto bufferizar, a imagem segura (nunca preto). Seek
 * rápido (< limiar, ou sem buffering) nunca cobre — flash de backdrop
 * é pior que o frame congelado por 200ms.
 */
export function shouldShowSeekCover(
  state: OptimisticSeekState | null,
  nowMs: number,
): boolean {
  if (!state || state.settled || !state.wasPlaying) return false;
  if (state.bufferingSinceMs === null) return false;
  if (nowMs - state.bufferingSinceMs < SEEK_BUFFERING_DELAY_MS) return false;
  return true;
}

/**
 * Posição exibida durante o seek: destino, até confirmar/cancelar/
 * expirar. Status obsoleto da origem (ou keyframe antes do alvo) não
 * arrasta a timeline de volta enquanto o destino não confirma.
 */
export function preserveSeekPosition(
  displayedTime: number,
  incomingTime: number | null,
  state: OptimisticSeekState | null,
): number {
  if (!state || state.settled) return displayedTime;
  if (reachedSeekTarget(state.originSec, state.targetSec, incomingTime)) {
    return incomingTime as number;
  }
  return state.targetSec;
}

/** Texto de estágio da cobertura de seek (curto, sem promessa). */
export function seekStageLabel(elapsedMs: number): string {
  if (elapsedMs < 2_500) return "Carregando…";
  if (elapsedMs < 6_000) return "Buscando o trecho…";
  if (elapsedMs < 12_000) return "Ainda carregando…";
  return "A conexão está demorando mais que o normal…";
}
