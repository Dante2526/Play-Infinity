// Guards de progresso do player (skin + modal): seek pendente, retomada
// fria, corte diferente e anti-regressão. Módulo puro (sem React/DOM)
// para ser testável em tests/player-progress-guards.test.cjs; skin e
// modal só ligam estado/refs/postMessage.
//
// Regras (Frente C):
// - Seek não confirmado NUNCA grava o destino otimista: grava a origem
//   (última posição confirmada). Seeks encadeados mantêm a origem do
//   primeiro — destino intermediário otimista não vira origem.
// - Pending expira em ~9s: destrava o save, mas gravando a posição
//   CONFIRMADA pelos ticks (não o destino exibido), até confirmar.
// - Retomada fria (abertura/troca de episódio p/ posição salva >10s)
//   recua ~5s p/ recontextualizar. Troca de servidor/fallback e resume
//   de pausa NÃO recuam.
// - Concluído unificado (FONTE ÚNICA, reexportada por playbackHistory):
//   >=95% ou restam <60s com duração >=180s e pelo menos metade
//   assistida, ou já passou do início dos créditos (marcador).
// - Corte diferente: duração da fonte diverge >4% da salva => posição
//   proporcional; clamp nunca reinicia do zero por fonte curta.
// - Anti-regressão: servidor que ignora o seek de retomada e toca do
//   zero não sobrescreve a posição salva nos primeiros segundos.
// - NaN/Infinity/negativo e currentTime > duration são rejeitados.

/** Seek pendente expira neste prazo e destrava o save (confirmado). */
export const PENDING_SEEK_TIMEOUT_MS = 9_000;
/** Recuo da retomada fria e limiar mínimo p/ recuar. */
export const COLD_RESUME_REWIND_SEC = 5;
export const COLD_RESUME_REWIND_THRESHOLD_SEC = 10;
/** Limiares de concluído unificados (skin/modal/hooks/histórico). */
export const COMPLETED_RATIO = 0.95;
export const COMPLETED_REMAINING_SEC = 60;
/** Critério "restam <60s" só p/ conteúdo com duração adequada... */
export const COMPLETED_MIN_DURATION_SEC = 180;
/** ...e pelo menos metade assistida (clipe curto não nasce concluído). */
export const COMPLETED_MIN_PROGRESS = 0.5;

export interface CompletedPositionOptions {
  /** Início dos créditos em segundos, quando conhecido (marcador). */
  creditsStartSeconds?: number | null;
}
/** Divergência de duração (corte diferente) que pede proporcional. */
export const CUT_DIVERGENCE_RATIO = 0.04;
/** Janela anti-regressão após o primeiro tick da fonte nova. */
export const ANTI_REGRESSION_WINDOW_MS = 15_000;
/** Tick de identidade antiga logo após troca rápida é descartado. */
export const STALE_IDENTITY_TICK_WINDOW_MS = 3_000;

export function isFiniteSec(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Posição gravável: finita, >=0, duração finita >0 e time <= duration. */
export function isValidSavePosition(timeSec: unknown, durationSec: unknown): boolean {
  if (!isFiniteSec(timeSec) || !isFiniteSec(durationSec)) return false;
  if (durationSec <= 0 || timeSec < 0) return false;
  return timeSec <= durationSec + 0.001;
}

/**
 * REGRA ÚNICA de "concluído" (skin/modal/hooks/histórico/superfícies):
 * >=95%, OU restam <60s com duração >=180s e >=50% assistido, OU já
 * passou do início dos créditos quando o marcador é informado.
 * Entradas inválidas (NaN, duração <=0, posição <=0) => false.
 * Módulo puro de propósito: playbackHistory importa daqui (sem ciclo,
 * sem arrastar Firebase p/ skin/modal) e reexporta p/ compatibilidade.
 */
export function isCompletedPosition(
  timeSec: unknown,
  durationSec: unknown,
  options?: CompletedPositionOptions,
): boolean {
  if (!isFiniteSec(timeSec) || !isFiniteSec(durationSec)) return false;
  if (durationSec <= 0 || timeSec <= 0) return false;
  const credits = options?.creditsStartSeconds;
  if (credits !== undefined && credits !== null) {
    const marker = Number(credits);
    // Sanidade no CONSUMO (mesmos limites relaxados da validação do
    // marcador): marcador de outro conteúdo/corte vazado p/ este —
    // ex.: créditos de episódio (~25min) ainda armados ao abrir um
    // filme — marcava o filme como concluído ao cruzar aquele ponto
    // e o Continue Assistindo apagava o progresso com tombstone.
    // Créditos reais começam na reta final (>=50% da duração; sem
    // teto de restante — créditos longos reais passam de 600s).
    if (Number.isFinite(marker) && marker >= durationSec * 0.5 &&
        marker <= durationSec && timeSec >= marker) return true;
  }
  const progress = timeSec / durationSec;
  if (progress >= COMPLETED_RATIO) return true;
  return durationSec >= COMPLETED_MIN_DURATION_SEC &&
    progress >= COMPLETED_MIN_PROGRESS &&
    durationSec - timeSec < COMPLETED_REMAINING_SEC;
}

/**
 * Tempo a gravar: posição concluída grava a duração cheia (completed no
 * histórico, qualquer que seja o limiar interno dele); senão, o tempo.
 */
export function completedSaveTime(
  timeSec: number,
  durationSec: number,
  options?: CompletedPositionOptions,
): number {
  return isCompletedPosition(timeSec, durationSec, options) ? durationSec : timeSec;
}

/** Retomada fria: posição inicial >10s recua 5s; inválida vira 0. */
export function coldResumePosition(savedSec: unknown): number {
  if (!isFiniteSec(savedSec) || savedSec <= 0) return 0;
  return savedSec > COLD_RESUME_REWIND_THRESHOLD_SEC
    ? savedSec - COLD_RESUME_REWIND_SEC
    : savedSec;
}

export interface ResumeTarget {
  targetSec: number;
  /** Posição proporcional aplicada (corte diferente). */
  proportional: boolean;
  /** Retomada fria de conteúdo já concluído: recomeça do zero. */
  completed: boolean;
}

/**
 * Alvo de retomada quando a duração real da fonte é conhecida.
 * - Fria + concluído (limiar unificado) => 0 (reassistir).
 * - Duração diverge >4% da salva => proporcional à fração assistida.
 * - Clamp no fim da fonte curta: nunca 0 por fonte curta (só concluído
 *   frio reinicia); troca de servidor perto do fim fica perto do fim.
 * - Fria recua 5s (depois do proporcional); servidor/fallback não.
 */
export function resolveResumeTarget(input: {
  savedTimeSec: unknown;
  savedDurationSec?: unknown;
  actualDurationSec?: unknown;
  cold: boolean;
}): ResumeTarget {
  const saved = isFiniteSec(input.savedTimeSec) ? input.savedTimeSec : 0;
  if (saved <= 0) return { targetSec: 0, proportional: false, completed: false };
  const savedDuration = isFiniteSec(input.savedDurationSec) && input.savedDurationSec > 0
    ? input.savedDurationSec
    : null;
  const actualDuration = isFiniteSec(input.actualDurationSec) && input.actualDurationSec > 0
    ? input.actualDurationSec
    : null;

  if (input.cold && isCompletedPosition(saved, savedDuration ?? actualDuration)) {
    return { targetSec: 0, proportional: false, completed: true };
  }

  let target = saved;
  let proportional = false;
  if (savedDuration && actualDuration) {
    const divergence = Math.abs(actualDuration - savedDuration) / savedDuration;
    if (divergence > CUT_DIVERGENCE_RATIO) {
      target = (saved / savedDuration) * actualDuration;
      proportional = true;
    }
  }

  if (actualDuration) {
    // Fria que cai na zona de concluído do corte novo também reinicia.
    if (input.cold && isCompletedPosition(target, actualDuration)) {
      return { targetSec: 0, proportional, completed: true };
    }
    // Clamp: fonte curta nunca joga p/ 0; fica a 2s do fim no máximo.
    const maxTarget = actualDuration > 10 ? actualDuration - 2 : actualDuration * 0.9;
    if (target > maxTarget) target = Math.max(0, maxTarget);
  }

  if (input.cold) target = coldResumePosition(target);
  return { targetSec: Math.max(0, target), proportional, completed: false };
}

export interface PendingSeek {
  /** Última posição confirmada antes do seek (o que se grava). */
  originSec: number;
  targetSec: number;
  atMs: number;
  identity: string;
}

/**
 * Novo seek pendente. Encadeado (já há pending da mesma identidade):
 * a origem continua sendo a última confirmada, não o destino
 * otimista intermediário; só o alvo e o relógio atualizam.
 */
export function nextPendingSeek(
  prev: PendingSeek | null,
  input: { originSec: number; targetSec: number; atMs: number; identity: string },
): PendingSeek | null {
  if (!isFiniteSec(input.originSec) || !isFiniteSec(input.targetSec)) return prev;
  if (input.targetSec < 0) return prev;
  const originSec = prev && prev.identity === input.identity
    ? prev.originSec
    : Math.max(0, input.originSec);
  return { originSec, targetSec: input.targetSec, atMs: input.atMs, identity: input.identity };
}

export function isPendingSeekExpired(pending: PendingSeek | null, nowMs: number): boolean {
  return !!pending && nowMs - pending.atMs >= PENDING_SEEK_TIMEOUT_MS;
}

export type PendingSeekTickVerdict = "confirmed" | "failed-origin" | "pending";

/**
 * Tick real do player classifica o seek pendente: pousou no destino
 * (janela de +-15s p/ keyframe/status esparso, sem aceitar pouso
 * intermediário de seek encadeado), voltou/ficou na origem após o
 * lock (seek falhou) ou ainda pendente.
 */
export function classifyPendingSeekTick(
  pending: PendingSeek,
  incomingSec: unknown,
  nowMs: number,
): PendingSeekTickVerdict {
  if (!isFiniteSec(incomingSec) || incomingSec < 0) return "pending";
  const { originSec, targetSec } = pending;
  const landed = targetSec >= originSec
    ? incomingSec >= targetSec - 1.5 && incomingSec <= targetSec + 15
    : incomingSec <= targetSec + 1.5 && incomingSec >= targetSec - 15 && incomingSec < originSec - 0.5;
  if (landed) return "confirmed";
  if (nowMs - pending.atMs > 3_000 && Math.abs(incomingSec - originSec) <= 2) {
    return "failed-origin";
  }
  return "pending";
}

export interface SavePositionResolution {
  /** Posição a gravar, ou null quando nada é gravável. */
  timeSec: number | null;
  /** Seek pendente ainda ativo: save periódico espera, flush usa origem. */
  pendingActive: boolean;
  /** Gravando a origem por seek não confirmado. */
  usedOrigin: boolean;
}

/**
 * Posição honesta p/ gravar: pending ativo => origem; pending expirado
 * => última confirmada pelos ticks (destrava sem gravar o destino
 * otimista exibido); sem pending => posição exibida/confirmada.
 */
export function resolveSavePosition(input: {
  displayedTimeSec: unknown;
  pending: PendingSeek | null;
  confirmedTimeSec: unknown;
  nowMs: number;
}): SavePositionResolution {
  const { pending } = input;
  if (pending && !isPendingSeekExpired(pending, input.nowMs)) {
    return { timeSec: pending.originSec, pendingActive: true, usedOrigin: true };
  }
  if (pending) {
    const confirmed = isFiniteSec(input.confirmedTimeSec) && input.confirmedTimeSec >= 0
      ? input.confirmedTimeSec
      : pending.originSec;
    return { timeSec: confirmed, pendingActive: false, usedOrigin: confirmed === pending.originSec };
  }
  if (!isFiniteSec(input.displayedTimeSec) || input.displayedTimeSec < 0) {
    return { timeSec: null, pendingActive: false, usedOrigin: false };
  }
  return { timeSec: input.displayedTimeSec, pendingActive: false, usedOrigin: false };
}

/** Tick pousou perto do esperado (retomada/troca de servidor assentou). */
export function hasLandedNearExpected(incomingSec: unknown, expectedSec: unknown): boolean {
  if (!isFiniteSec(incomingSec) || !isFiniteSec(expectedSec) || expectedSec <= 0) return false;
  return incomingSec >= Math.min(expectedSec - 20, expectedSec * 0.85);
}

/**
 * Anti-regressão: nos primeiros segundos da fonte nova, candidato que
 * parece "tocando do zero" (bem abaixo do esperado) não sobrescreve a
 * posição salva. Pouso perto do esperado, seek confirmado do usuário
 * (landed) ou janela vencida liberam o save.
 */
export function shouldBlockRegressiveSave(input: {
  candidateSec: unknown;
  expectedSec: unknown;
  guardFirstTickAtMs: number | null;
  nowMs: number;
  landed?: boolean;
}): boolean {
  const { candidateSec, expectedSec } = input;
  if (!isFiniteSec(candidateSec) || !isFiniteSec(expectedSec)) return false;
  if (input.landed || expectedSec <= 30) return false;
  if (input.guardFirstTickAtMs !== null &&
      input.nowMs - input.guardFirstTickAtMs >= ANTI_REGRESSION_WINDOW_MS) {
    return false;
  }
  return candidateSec < expectedSec - 15 &&
    candidateSec < Math.max(60, expectedSec * 0.6);
}

/**
 * Tick residual da identidade anterior após troca rápida: posição muito
 * além do esperado do conteúdo novo, dentro da janela da troca e sem
 * seek pendente p/ lá, não grava nem vira posição do episódio novo.
 */
export function isStaleIdentityTick(input: {
  incomingSec: unknown;
  expectedSec: unknown;
  msSinceChange: number;
  pendingTargetSec?: number | null;
}): boolean {
  const { incomingSec, expectedSec } = input;
  if (!isFiniteSec(incomingSec) || !isFiniteSec(expectedSec)) return false;
  if (input.msSinceChange < 0 || input.msSinceChange >= STALE_IDENTITY_TICK_WINDOW_MS) return false;
  if (isFiniteSec(input.pendingTargetSec) &&
      Math.abs(incomingSec - input.pendingTargetSec) <= 15) {
    return false;
  }
  return incomingSec > 45 && incomingSec > expectedSec + 45;
}
