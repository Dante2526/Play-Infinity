// Transição de próximo episódio padrão Netflix (sem spinner nu/tela preta).
//
// Estratégia "perto do fim sem marcador de créditos":
// NÃO há marcador confiável de créditos hoje (só introMarker de abertura,
// quando o provedor manda). Nenhuma decisão abaixo assume tamanho de
// créditos: tudo deriva do tempo restante REAL (duration - currentTime do
// playerStatus). Duration desconhecida/inválida (0/NaN/Infinity/live) =>
// nenhuma pré-carga por tempo; o evento `ended` continua sendo o sinal de
// fallback (countdown a partir dele, como antes).
//
// Limiares adaptativos (o que vier antes: segundos restantes OU fração
// final, com teto p/ não pré-carregar cedo demais em episódio longo):
// - warm (resolver fonte no provedor atual, cache quente): faltando
//   min(180s, max(15% da duração, piso)) — anime/sitcom ~23min => 180s
//   (~13% final, tempo de sobra p/ resolução fria de ~10s + retry);
//   episódio de 60min+ => teto de 180s (5% final, não desperdiça
//   resolução/ticket meia hora antes); episódio curto de 10min => 90s;
//   de 5min => 60s (piso, senão a resolução fria não caberia).
// - prepare (startup probe completo + ticket health→iframe quente):
//   faltando min(60s, max(5% da duração, piso de 30s)) — o ticket tem TTL
//   de 90s single-use, então preparar antes de ~60s do fim expiraria antes
//   do swap; 60s cobre probe de até ~7,5s + margem e mantém o plano
//   fresco (TTL de consumo de 75s abaixo). Episódio de 10min => 30s.
// - countdown: só nos últimos 10s REAIS (zero ≈ ended), nunca sobre
//   créditos presumidos — não interrompe cena final longa nem chega tarde
//   em créditos curtos. Se um marcador de créditos confiável existir um
//   dia, `creditsStartSec` antecipa warm/prepare/countdown como bônus;
//   sem marcador, vale só o tempo restante.
//
// Este módulo é puro (sem React/DOM/rede) p/ ser testável em
// tests/next-episode-transition.test.cjs. O wiring (fetch, estado, timers)
// vive no VideoPlayerModal; a cobertura visual, no ModalLoadingOverlay.

import type { CatalogueHint } from "./playbackStartup";
import type { ServerHealthMap } from "./playbackHealth";

/** Spinner da cobertura só após este limiar (mesmo da retomada). */
export const TRANSITION_SPINNER_DELAY_MS = 600;
/** Failsafe: a cobertura nunca fica presa escondendo vídeo/erro/controles. */
export const TRANSITION_COVER_MAX_MS = 25_000;
/** Plano preparado só é consumido fresco: ticket health→iframe dura 90s. */
export const PREPARED_NEXT_TTL_MS = 75_000;
/** Countdown começa faltando isto (segundos reais) e zera ≈ no ended. */
export const COUNTDOWN_LEAD_SECONDS = 10;
/** Seek p/ trás além disto rearma countdown cancelado e descarta o plano. */
export const REARM_REMAINING_SECONDS = 30;

export const TRANSITION_TELEMETRY_EVENT = "playinfinity:next-episode-transition";

/** Plano de startup do próximo episódio resolvido ANTES do swap. */
export interface PreparedNextStartup {
  identity: string;
  season: number;
  episode: number;
  /** Servidor escolhido pelo probe (mesma ordem/PT-BR do startup normal). */
  selected: string;
  candidates: string[];
  urls: Record<string, string>;
  hints: Record<string, CatalogueHint>;
  health?: ServerHealthMap;
  /** Servidor que estava tocando quando o plano foi preparado. */
  preferredServerKey: string;
  preparedAt: number;
}

export function isValidDuration(duration: unknown): duration is number {
  return typeof duration === "number" && Number.isFinite(duration) && duration > 0;
}

/** Segundos restantes reais, ou null sem duração conhecida. */
export function remainingSeconds(currentTime: unknown, duration: unknown): number | null {
  if (!isValidDuration(duration)) return null;
  if (typeof currentTime !== "number" || !Number.isFinite(currentTime) || currentTime < 0) return null;
  return Math.max(0, duration - currentTime);
}

/** Janela de warm (resolução da fonte) em segundos restantes. */
export function warmWindowSeconds(duration: number): number {
  if (!isValidDuration(duration)) return 0;
  const floor = Math.min(60, duration * 0.4);
  return Math.min(180, Math.max(floor, duration * 0.15));
}

/** Janela de prepare (probe + ticket quente) em segundos restantes. */
export function prepareWindowSeconds(duration: number): number {
  if (!isValidDuration(duration)) return 0;
  const floor = Math.min(30, duration * 0.25);
  return Math.min(60, Math.max(floor, duration * 0.05));
}

export type NextEpisodePreloadDecision = "none" | "warm" | "prepare";

export interface NextEpisodePreloadInput {
  currentTime: number;
  duration: number;
  paused?: boolean;
  visible?: boolean;
  /** navigator.connection.saveData — respeita economia de dados. */
  saveData?: boolean;
  /** navigator.connection.effectiveType ("2g"/"slow-2g" seguram o warm). */
  effectiveType?: string;
  hasTarget: boolean;
  /** Autoplay ligado: marcador de créditos pode antecipar o prepare. */
  autoplayNext?: boolean;
  /** Bônus: início dos créditos (TheIntroDB), já validado por sanidade. */
  creditsStartSec?: number | null;
}

/**
 * O que pré-carregar neste tick. Quem chama deduplica por episódio-alvo
 * (uma vez por alvo/janela; rearma após seek p/ longe do fim — ver
 * shouldDiscardPrepared). Pausado não prepara (ticket expiraria pausado);
 * prepara no tick em que retomar dentro da janela. SaveData/2G: sem warm
 * especulativo, mas o prepare nos últimos segundos continua (o probe
 * aconteceria no swap de qualquer forma; antecipar não gasta a mais).
 */
export function decideNextEpisodePreload(input: NextEpisodePreloadInput): NextEpisodePreloadDecision {
  if (!input.hasTarget || input.visible === false) return "none";
  const remaining = remainingSeconds(input.currentTime, input.duration);
  if (remaining === null) return "none";
  const inCredits =
    typeof input.creditsStartSec === "number" &&
    Number.isFinite(input.creditsStartSec) &&
    input.creditsStartSec > 0 &&
    input.currentTime >= input.creditsStartSec;
  const slowConnection = input.saveData === true || input.effectiveType === "2g" || input.effectiveType === "slow-2g";
  // Marcador de créditos antecipa o prepare só com autoplay (swap ~10s
  // depois do início dos créditos; sem autoplay o ticket expiraria
  // esperando clique manual — aí o marcador só aquece a fonte).
  const inPrepareWindow =
    remaining <= prepareWindowSeconds(input.duration) ||
    (inCredits && input.autoplayNext === true);
  if (inPrepareWindow && !input.paused && (!slowConnection || remaining <= COUNTDOWN_LEAD_SECONDS)) {
    return "prepare";
  }
  if (inCredits || remaining <= warmWindowSeconds(input.duration)) {
    return slowConnection ? "none" : "warm";
  }
  return "none";
}

/**
 * Seek p/ longe do fim: o plano preparado (ticket de 90s) não sobrevive
 * até o novo fim — descartar e rearmar as janelas p/ preparar de novo,
 * fresco, quando voltar a ficar perto do fim.
 */
export function shouldDiscardPrepared(input: {
  currentTime: number;
  duration: number;
  hasPrepared: boolean;
}): boolean {
  if (!input.hasPrepared) return false;
  const remaining = remainingSeconds(input.currentTime, input.duration);
  if (remaining === null) return false;
  return remaining > prepareWindowSeconds(input.duration) + 120;
}

export interface CountdownStartInput {
  currentTime: number;
  duration: number;
  autoplayNext: boolean;
  alreadyCounting: boolean;
  /** Usuário cancelou neste episódio (rearma só com seek p/ trás). */
  dismissed: boolean;
  paused?: boolean;
  hasTarget: boolean;
  creditsStartSec?: number | null;
}

/**
 * Countdown só nos últimos segundos REAIS: começa faltando
 * COUNTDOWN_LEAD_SECONDS e zera ≈ no ended, sem presumir créditos.
 * Pausado não conta (não troca de episódio com o usuário pausado).
 * Marcador de créditos validado (TheIntroDB) antecipa p/ o início real
 * dos créditos; sem marcador, só os últimos segundos reais.
 */
export function shouldStartCountdown(input: CountdownStartInput): boolean {
  if (!input.autoplayNext || !input.hasTarget || input.alreadyCounting || input.dismissed || input.paused) {
    return false;
  }
  const remaining = remainingSeconds(input.currentTime, input.duration);
  if (remaining === null) return false;
  if (remaining <= COUNTDOWN_LEAD_SECONDS) return true;
  return (
    typeof input.creditsStartSec === "number" &&
    Number.isFinite(input.creditsStartSec) &&
    input.creditsStartSec > 0 &&
    input.currentTime >= input.creditsStartSec
  );
}

export function isPreparedFresh(preparedAt: number, now: number): boolean {
  return Number.isFinite(preparedAt) && now - preparedAt >= 0 && now - preparedAt <= PREPARED_NEXT_TTL_MS;
}

/**
 * Plano consumível no swap: mesmo alvo, fresco e com seleção válida.
 * Plano vencido/ausente => startup completo normal (caches de resolução
 * do warm continuam quentes; só o probe/ticket é refeito).
 */
export function canConsumePrepared(
  plan: PreparedNextStartup | null | undefined,
  target: { season: number; episode: number },
  now: number,
): plan is PreparedNextStartup {
  return Boolean(
    plan &&
    plan.season === target.season &&
    plan.episode === target.episode &&
    plan.selected &&
    plan.candidates.includes(plan.selected) &&
    isPreparedFresh(plan.preparedAt, now),
  );
}

/** Spinner só após o limiar, nunca no primeiro tick da transição. */
export function shouldShowTransitionSpinner(elapsedMs: number, stillLoading: boolean): boolean {
  return stillLoading && elapsedMs >= TRANSITION_SPINNER_DELAY_MS;
}

export function transitionCoverExpired(elapsedMs: number): boolean {
  return elapsedMs >= TRANSITION_COVER_MAX_MS;
}

export function transitionStageLabel(elapsedMs: number): string {
  if (elapsedMs < 2_500) return "Preparando o próximo episódio…";
  if (elapsedMs < 6_000) return "Conectando ao servidor…";
  if (elapsedMs < 12_000) return "Quase lá — carregando o vídeo…";
  return "A conexão está demorando mais que o normal…";
}

export function episodeCode(season: number, episode: number): string {
  return `S${season}E${episode}`;
}

/** Rótulo da cobertura: "A seguir: S1E2" (+ título do episódio, se houver). */
export function transitionCoverLabel(season: number, episode: number, episodeTitle?: string | null): string {
  const base = `A seguir: ${episodeCode(season, episode)}`;
  const name = (episodeTitle || "").trim();
  return name ? `${base} — ${name}` : base;
}

/**
 * Posição de retomada do episódio-alvo: só se já assistido parcialmente
 * (>5s e não concluído). Nunca herda a posição do episódio anterior.
 */
export function resolveTransitionResumeSeconds(
  savedTime: number | null | undefined,
  savedDuration?: number | null,
): number {
  const t = typeof savedTime === "number" && Number.isFinite(savedTime) ? Math.floor(savedTime) : 0;
  if (t <= 5) return 0;
  if (isValidDuration(savedDuration) && t >= savedDuration * 0.95) return 0;
  return t;
}

export type TransitionOutcome = "playing" | "timeout" | "error" | "cancelled";
export type TransitionTrigger = "autoplay" | "manual" | "drawer" | "unknown";

/** Buckets grosseiros — sem título/id/posição exata (padrão da retomada). */
export function transitionMsBucket(transitionMs: number): string {
  if (!Number.isFinite(transitionMs) || transitionMs < 1_000) return "<1s";
  if (transitionMs < 3_000) return "1-3s";
  if (transitionMs < 6_000) return "3-6s";
  if (transitionMs < 10_000) return "6-10s";
  if (transitionMs < 20_000) return "10-20s";
  return ">20s";
}

export interface TransitionTelemetry {
  server: string;
  transitionBucket: string;
  outcome: TransitionOutcome;
  /** Fonte já estava preparada (probe/ticket) antes do swap. */
  prepared: boolean;
  trigger: TransitionTrigger;
  /** Marcador de créditos validado estava disponível p/ este episódio. */
  markerUsed: boolean;
}

export function buildTransitionTelemetry(input: {
  serverKey: string;
  transitionMs: number;
  outcome: TransitionOutcome;
  prepared: boolean;
  trigger: TransitionTrigger;
  markerUsed?: boolean;
}): TransitionTelemetry {
  return {
    server: input.serverKey,
    transitionBucket: transitionMsBucket(input.transitionMs),
    outcome: input.outcome,
    prepared: input.prepared,
    trigger: input.trigger,
    markerUsed: input.markerUsed === true,
  };
}
