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
// Pedido do dono (créditos longos sem marcador): quando o episódio acaba
// e começa a tela preta dos créditos, ele manda passar pro próximo por
// comando de voz — nesse momento a fonte JÁ tem que estar pronta. Por
// isso a preparação é bem mais cedo que o fim, com renovação periódica:
// - warm (resolver fonte no provedor atual, cache quente): faltando
//   min(480s, max(25% da duração, piso)) — 23min => 345s; 32min+ => teto
//   de 480s (8min); 10min => 150s; 5min => 120s (piso).
// - prepare (startup probe completo + ticket health→iframe quente):
//   faltando min(300s, max(15% da duração, piso de 60s)) — 23min => 207s;
//   33min+ => teto de 300s (5min); 10min => 90s; 5min => 60s. O ticket
//   tem TTL de 90s single-use, então o plano é RENOVADO a cada 60s
//   enquanto estiver na janela final (dedupe/cooldown; pausado ou aba
//   oculta não renova; saveData/2G só prepara nos últimos 60s, sem
//   renovações especulativas). Assim, a qualquer momento da janela —
//   voz, tecla N ou card — há plano fresco (≤75s) p/ consumir no swap.
// - card "A seguir" discreto (sem countdown): faltando
//   min(120s, max(10% da duração, piso de 45s)) ou no marcador de
//   créditos. Só convida; nunca pula cena sozinho sem marcador.
// - countdown automático: só nos últimos 10s REAIS (zero ≈ ended) ou no
//   início real dos créditos com marcador validado (TheIntroDB) — em
//   créditos longos ele aparece nesse tempo padrão e avança ~10s
//   depois, sem esperar o crédito inteiro acabar (decisão do dono
//   2026-12-16). Sem marcador, o card de ~2min convida e a voz/N
//   avança na hora; o countdown automático não presume créditos p/
//   não cortar cena final não assistida.
//
// Este módulo é puro (sem React/DOM/rede) p/ ser testável em
// tests/next-episode-transition.test.cjs. O wiring (fetch, estado, timers)
// vive no VideoPlayerModal; a cobertura visual, no ModalLoadingOverlay.

import type { CatalogueHint } from "./playbackStartup";
import type { ServerHealthMap } from "./playbackHealth";

/** Spinner da cobertura só após este limiar (mesmo da retomada). */
export const TRANSITION_SPINNER_DELAY_MS = 600;
// Sem teto de tempo p/ a cobertura: em conexão lenta a imagem segura
// até playing confirmado/erro/fechar (pedido do dono — o failsafe de
// 25s derrubava p/ tela preta "Conectando ao servidor...").
/** Plano preparado só é consumido fresco: ticket health→iframe dura 90s. */
export const PREPARED_NEXT_TTL_MS = 75_000;
/** Renovação do plano preparado na janela final (ticket dura 90s). */
export const PREPARE_RENEW_MS = 60_000;
/** SaveData/2G: prepare só neste trecho final, sem renovar especulativo. */
export const SLOW_CONNECTION_PREPARE_SECONDS = 60;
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
  const floor = Math.min(120, duration * 0.4);
  return Math.min(480, Math.max(floor, duration * 0.25));
}

/** Janela de prepare (probe + ticket quente, renovado) em segundos restantes. */
export function prepareWindowSeconds(duration: number): number {
  if (!isValidDuration(duration)) return 0;
  const floor = Math.min(60, duration * 0.25);
  return Math.min(300, Math.max(floor, duration * 0.15));
}

/** Janela do card discreto "A seguir" (sem countdown) em segundos restantes. */
export function nextEpisodePromptWindowSeconds(duration: number): number {
  if (!isValidDuration(duration)) return 0;
  const floor = Math.min(45, duration * 0.25);
  return Math.min(120, Math.max(floor, duration * 0.1));
}

/** Card aparece na janela final ou no início real dos créditos (marcador). */
export function shouldShowNextEpisodePrompt(input: {
  currentTime: number;
  duration: number;
  creditsStartSec?: number | null;
}): boolean {
  const remaining = remainingSeconds(input.currentTime, input.duration);
  if (remaining === null) return false;
  if (remaining <= nextEpisodePromptWindowSeconds(input.duration)) return true;
  return (
    typeof input.creditsStartSec === "number" &&
    Number.isFinite(input.creditsStartSec) &&
    input.creditsStartSec > 0 &&
    input.currentTime >= input.creditsStartSec
  );
}

/**
 * Card "A seguir" dispensado rearma após seek p/ trás p/ longe da
 * janela final (histerese de 15s além da janela/marcador): dispensar
 * vale p/ aquela chegada ao fim, não p/ o episódio inteiro. Filme de
 * franquia usa a janela própria de 120s (+30s de histerese).
 */
export function shouldRearmNextEpisodePrompt(input: {
  currentTime: number;
  duration: number;
  creditsStartSec?: number | null;
  isMovieContinuation?: boolean;
}): boolean {
  const remaining = remainingSeconds(input.currentTime, input.duration);
  if (remaining === null) return false;
  if (input.isMovieContinuation) return remaining > 150;
  if (remaining <= nextEpisodePromptWindowSeconds(input.duration) + 15) return false;
  return !(
    typeof input.creditsStartSec === "number" &&
    Number.isFinite(input.creditsStartSec) &&
    input.creditsStartSec > 0 &&
    input.currentTime >= input.creditsStartSec - 15
  );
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
  /** Autoplay ligado (countdown); prepare/renovação não dependem dele. */
  autoplayNext?: boolean;
  /** Idade do plano preparado atual (ms); null/ausente = sem plano. */
  preparedAgeMs?: number | null;
  /** Prepare já em voo p/ o alvo (não duplicar nem martelar). */
  prepareInFlight?: boolean;
  /** Bônus: início dos créditos (TheIntroDB), já validado por sanidade. */
  creditsStartSec?: number | null;
}

/**
 * O que pré-carregar neste tick. Warm é deduplicado por alvo no wiring;
 * prepare renova a cada PREPARE_RENEW_MS na janela final (ver acima).
 * Pausado/aba oculta não prepara nem renova (ticket expiraria parado);
 * prepara/renova no tick em que retomar dentro da janela.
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
  // Prepare bem mais cedo + renovação: na janela final (ou já nos
  // créditos, com/sem autoplay — voz/N/card usam o plano), prepara se
  // não há plano ou se ele envelheceu PREPARE_RENEW_MS. Plano fresco
  // (<60s) não re-prepara: é o cooldown anti-martelada. SaveData/2G:
  // só nos últimos 60s e sem renovação especulativa (renova só se o
  // plano já venceu o consumo e o fim está iminente).
  const inPrepareWindow = remaining <= prepareWindowSeconds(input.duration) || inCredits;
  const planAge = typeof input.preparedAgeMs === "number" && Number.isFinite(input.preparedAgeMs)
    ? input.preparedAgeMs
    : null;
  const needsPrepare = planAge === null || planAge >= PREPARE_RENEW_MS;
  if (inPrepareWindow && needsPrepare && !input.paused && !input.prepareInFlight) {
    if (!slowConnection) return "prepare";
    if (remaining <= SLOW_CONNECTION_PREPARE_SECONDS &&
        (planAge === null || remaining <= COUNTDOWN_LEAD_SECONDS)) {
      return "prepare";
    }
  }
  if (inCredits || remaining <= warmWindowSeconds(input.duration)) {
    return slowConnection ? "none" : "warm";
  }
  return "none";
}

/**
 * Cooldown de tentativas de prepare no wiring: sucesso renova a cada
 * PREPARE_RENEW_MS; falha não martela a cada tick (60s), mas perto do
 * fim o retry encurta p/ ainda caber antes do swap.
 */
export function shouldAttemptPrepare(input: {
  nowMs: number;
  lastAttemptAtMs: number;
  lastAttemptKey: string;
  targetKey: string;
  remainingSeconds: number;
}): boolean {
  if (input.lastAttemptKey !== input.targetKey || !input.lastAttemptAtMs) return true;
  const cooldownMs = input.remainingSeconds <= 20 ? 15_000 : PREPARE_RENEW_MS;
  return input.nowMs - input.lastAttemptAtMs >= cooldownMs;
}

/**
 * Seek p/ longe do fim (fora da janela de warm): o plano preparado não
 * sobrevive até o novo fim — descartar e rearmar as janelas p/ preparar
 * de novo, fresco, quando voltar à janela final. Dentro da janela de
 * warm o plano fica e a renovação periódica mantém o ticket fresco.
 */
export function shouldDiscardPrepared(input: {
  currentTime: number;
  duration: number;
  hasPrepared: boolean;
}): boolean {
  if (!input.hasPrepared) return false;
  const remaining = remainingSeconds(input.currentTime, input.duration);
  if (remaining === null) return false;
  return remaining > warmWindowSeconds(input.duration) + 60;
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
export function shouldStartCountdown(input: CountdownStartInput & { buffering?: boolean }): boolean {
  if (!input.autoplayNext || !input.hasTarget || input.alreadyCounting || input.dismissed || input.paused || input.buffering) {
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

/**
 * Card único de próximo episódio (anti-piscada): o countdown do modal e
 * o card discreto da skin NÃO podem alternar a cada tick de status.
 * Tick de pausa/buffering derrubava o countdown, o card da skin aparecia
 * no vão e o tick seguinte reiniciava a conta em 10s — alternando os
 * dois cards. Regras estáveis:
 * - countdown congela na pausa (não some nem reinicia);
 * - uma vez que o countdown assumiu neste episódio (latch), o card da
 *   skin fica suprimido até trocar de episódio ou seek p/ trás
 *   confirmado — inclusive após Cancelar (cancelar não reabre o outro);
 * - seek p/ trás só cancela/rearma com ticks consecutivos longe do fim
 *   (um tick espúrio de tempo/duração não derruba o card).
 */
export const COUNTDOWN_SEEK_BACK_CONFIRM_TICKS = 3;
/** Salto de remaining (s) que prova seek p/ trás (jitter/rate não saltam). */
export const SEEK_BACK_JUMP_SECONDS = 3;

/** Dentro dos créditos pelo marcador validado (start real conhecido). */
export function isInCredits(currentTime: number, creditsStartSec?: number | null): boolean {
  return (
    typeof creditsStartSec === "number" &&
    Number.isFinite(creditsStartSec) &&
    creditsStartSec > 0 &&
    currentTime >= creditsStartSec
  );
}

/**
 * Streak de seek p/ trás CONFIRMADO: só nasce de um salto real de
 * remaining (posição voltou) e confirma com ticks sustentados longe
 * do fim. Remaining grande sozinho NÃO é seek: em créditos longos com
 * marcador o countdown legítimo roda com remaining de minutos, e a
 * regra antiga ("remaining > lead+2 conta streak") confirmava um
 * "seek" fantasma a cada ~3 ticks — congelava/cancelava/reiniciava o
 * countdown até faltarem ~12s (esperava o crédito inteiro), desfazia
 * o Cancelar/dispensar card sem rewind nenhum e fazia os dois cards
 * alternarem. Dentro dos créditos nunca há streak: seek que continua
 * nos créditos não cancela nem rearma; seek p/ ANTES do marcador
 * (inCredits=false + salto) confirma e cancela/rearma normalmente.
 * Playback normal p/ frente (remaining caindo) nunca inicia streak.
 */
export function nextSeekBackStreak(
  previousStreak: number,
  remaining: number | null,
  opts?: { previousRemaining?: number | null; inCredits?: boolean },
): number {
  if (remaining === null || !Number.isFinite(remaining) || remaining <= COUNTDOWN_LEAD_SECONDS + 2) return 0;
  if (opts?.inCredits) return 0;
  const prev = Number.isFinite(previousStreak) && previousStreak > 0 ? Math.floor(previousStreak) : 0;
  if (prev > 0) return Math.min(prev + 1, COUNTDOWN_SEEK_BACK_CONFIRM_TICKS);
  const previousRemaining = opts?.previousRemaining;
  const jumpedBack =
    typeof previousRemaining === "number" &&
    Number.isFinite(previousRemaining) &&
    remaining > previousRemaining + SEEK_BACK_JUMP_SECONDS;
  return jumpedBack ? 1 : 0;
}

export function isSeekBackConfirmed(streak: number): boolean {
  return streak >= COUNTDOWN_SEEK_BACK_CONFIRM_TICKS;
}

/** Countdown ativo congela (pausa, buffering ou seek p/ trás não confirmado).
 * Buffering com a posição parada não pode consumir o fim não assistido. */
export function shouldFreezeCountdown(input: { paused?: boolean; buffering?: boolean; seekBackStreak?: number }): boolean {
  return input.paused === true || input.buffering === true || (input.seekBackStreak ?? 0) > 0;
}

/**
 * Segundos de parede do countdown a partir do tempo restante REAL:
 * a 0,5x faltando 10s de vídeo são 20s de parede (contar 10 cortava
 * metade do fim); a 2x são 5s. Nos créditos (marcador), a conta é o
 * lead fixo em tempo de parede, mas também escalado pela rate p/ não
 * trocar antes do trecho de créditos que o lead representa.
 * Recalcular a cada tick/troca de rate (nunca decrementar cego).
 */
export function countdownSecondsForRemaining(input: {
  remainingSec: number;
  playbackRate?: number | null;
  inCredits?: boolean;
}): number {
  const rate = typeof input.playbackRate === "number" && Number.isFinite(input.playbackRate) && input.playbackRate > 0
    ? input.playbackRate
    : 1;
  const videoSec = input.inCredits
    ? COUNTDOWN_LEAD_SECONDS
    : Math.max(0, Number.isFinite(input.remainingSec) ? input.remainingSec : 0);
  return Math.max(1, Math.ceil(videoSec / rate));
}

/**
 * Cancelar o countdown vale até sair de verdade da janela final:
 * rewind curto (faltando 13-30s) cancela a conta ativa, mas NÃO
 * rearma o dismissed — senão o countdown renascia segundos depois
 * contra o "Cancelar" do usuário. Rearme só faltando >30s E fora dos
 * créditos: em créditos longos remaining é >30s o tempo todo, e
 * rearmar ali ressuscitava o countdown contra o Cancelar sem o
 * usuário sair dos créditos (mesma regra do card da skin). O wiring
 * só consulta isto num seek p/ trás confirmado (salto real).
 */
export function shouldRearmDismissedCountdown(remainingSec: number | null, inCredits = false): boolean {
  return !inCredits && remainingSec !== null && Number.isFinite(remainingSec) && remainingSec > REARM_REMAINING_SECONDS;
}

/**
 * Card da skin suprimido de forma estável: countdown ativo, latch deste
 * episódio (countdown já assumiu/cancelado/dispensado), tela de fim ou
 * transição em andamento. Não depende do tick atual.
 *
 * Dois cards, um por situação (pedido do Near 2026-12-30): toggle
 * "Auto Próx." LIGADO = só o card com barra de progresso/countdown do
 * modal, o card estático da skin nunca aparece (nem cedo, na janela de
 * créditos, antes da conta começar); DESLIGADO = só o card estático
 * anunciando o próximo, sem countdown (shouldStartCountdown/ended já
 * exigem a pref). Cancelar a conta com o toggle ligado não reabre o
 * estático (latch); desligar o toggle limpa latch/dispensar no wiring
 * e o estático assume.
 */
export function shouldSuppressSkinNextPrompt(input: {
  countdownActive: boolean;
  latchKey?: string;
  currentKey: string;
  endScreen?: boolean;
  transitioning?: boolean;
}): boolean {
  if (input.countdownActive || input.endScreen || input.transitioning) return true;
  return Boolean(input.latchKey) && input.latchKey === input.currentKey;
}

/**
 * Suprimir o CARD não é bloquear a navegação explícita: countdown
 * ativo, latch de countdown cancelado e tela de fim escondem o card
 * da skin, mas voz/tecla "próximo episódio" (e ir p/ episódio
 * específico/anterior) continuam valendo na hora — era o comando do
 * dono nos créditos e ele caía no vazio após cancelar o countdown.
 * Só bloqueia avanço quem já está avançando (transição) e o
 * convidado da watch party (quem avança é o anfitrião).
 */
export function decideNextEpisodeInteraction(input: {
  countdownActive: boolean;
  latchKey?: string;
  currentKey: string;
  endScreen?: boolean;
  transitioning?: boolean;
  guest?: boolean;
  /** Toggle "Auto Próx." ligado (só série): suprime o card estático. */
  autoplayNext?: boolean;
}): {
  promptSuppressed: boolean;
  advanceBlocked: boolean;
  explicitNavBlocked: boolean;
} {
  return {
    promptSuppressed: Boolean(input.guest || input.autoplayNext) || shouldSuppressSkinNextPrompt(input),
    advanceBlocked: Boolean(input.guest || input.transitioning),
    explicitNavBlocked: Boolean(input.guest),
  };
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

export function transitionStageLabel(elapsedMs: number): string {
  if (elapsedMs < 2_500) return "Preparando o próximo episódio…";
  if (elapsedMs < 6_000) return "Conectando ao servidor…";
  if (elapsedMs < 12_000) return "Quase lá — carregando o vídeo…";
  return "Só mais um instante, já vai começar…";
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

/** Janela em que um `ended` após troca de episódio/servidor é residual do
 * frame anterior (o novo ainda nem confirmou playing). */
export const ENDED_TRANSITION_GUARD_MS = 2_500;
/** Seek p/ trás recente: `ended` tardio do ponto antigo não avança/marca. */
export const ENDED_SEEK_BACK_GUARD_MS = 15_000;
/** Clique/voz/N repetidos neste intervalo = mesmo avanço, não dois. */
export const NEXT_ADVANCE_LATCH_MS = 2_500;

export interface EndedAcceptanceInput {
  /** Mesmo episódio+epoch já processou um ended (duplicado pula countdown). */
  alreadyHandled: boolean;
  msSinceTransition: number;
  playbackConfirmed: boolean;
  /** Restante no destino do último seek p/ trás (null = sem seek recente). */
  seekBackRemainingSec: number | null;
  msSinceSeekBack: number | null;
  /** Restante conhecido pela última posição (null = duração desconhecida). */
  remainingSec: number | null;
}

/**
 * Aceita um `ended`? Não quando: duplicado do mesmo episódio/epoch;
 * residual logo após a troca sem playing confirmado do frame novo; ou
 * tardio após seek p/ trás p/ longe do fim (posição atual longe do fim
 * também prova que o ended é do ponto antigo). Sem duração conhecida e
 * sem seek, o ended continua sendo o sinal de fallback histórico.
 */
export function shouldAcceptEnded(input: EndedAcceptanceInput): boolean {
  if (input.alreadyHandled) return false;
  if (!input.playbackConfirmed && input.msSinceTransition < ENDED_TRANSITION_GUARD_MS) return false;
  if (
    input.seekBackRemainingSec !== null && input.seekBackRemainingSec > COUNTDOWN_LEAD_SECONDS + 5 &&
    input.msSinceSeekBack !== null && input.msSinceSeekBack < ENDED_SEEK_BACK_GUARD_MS
  ) return false;
  // Restante isolado só prova stale quando é enorme (status esparso
  // legítimo pode estar dezenas de segundos atrás do fim real).
  if (input.remainingSec !== null && input.remainingSec > 180) return false;
  return true;
}

/**
 * Bloqueia avanço p/ próximo episódio quando o modal diz que já há
 * avanço em curso (transição) ou é convidado da sala — countdown
 * ativo/cancelado NÃO bloqueia (decideNextEpisodeInteraction) — e
 * repetições do mesmo alvo dentro da janela do latch (clique duplo,
 * voz+N, etc.).
 */
export function shouldBlockNextAdvance(input: {
  suppressed?: boolean;
  targetKey: string;
  lastTargetKey: string;
  lastAdvanceAtMs: number;
  nowMs: number;
}): boolean {
  if (input.suppressed) return true;
  return input.targetKey !== "" && input.targetKey === input.lastTargetKey &&
    input.nowMs - input.lastAdvanceAtMs < NEXT_ADVANCE_LATCH_MS;
}

/** Reenvios do PLAY de garantia após avanço de episódio (ver abaixo). */
export const ADVANCE_AUTOPLAY_RESEND_MAX = 6;
export const ADVANCE_AUTOPLAY_RESEND_THROTTLE_MS = 1_200;

export interface AdvanceAutoplayResendInput {
  /** Avanço armado p/ este episódio (countdown/ended/comando explícito
   *  de próximo, ou troca com o anterior tocando). */
  armed: boolean;
  /** Tick atual é do episódio-alvo do avanço. */
  targetMatches: boolean;
  playbackConfirmed: boolean;
  /** Pausa pedida (skin/voz/host/troca pausada): nunca brigar com ela. */
  intentionalPause: boolean;
  pausedReady: boolean;
  /** Capa de gesto já declarada: quem decide é o toque do usuário. */
  awaitingGesture: boolean;
  guest: boolean;
  offline: boolean;
  documentHidden: boolean;
  paused: boolean | undefined;
  durationSec: number | null;
  readyState: number | null;
  /** O PLAY único do tick de metadados já teve a chance dele. */
  metadataPlaySent: boolean;
  attempts: number;
  msSinceLastSend: number;
}

/**
 * Garantia de autoplay do episódio seguinte (relato StreamTape,
 * 2026-12-27: "passou pro próximo e não deu play sozinho", recorrente).
 * O PLAY do modal saía UMA vez, no primeiro tick com duração; se esse
 * tick já vinha "tocando" (autoplay do wrapper em voo) e o play morria
 * depois (abort de seek/MSE, teto de retry do wrapper, pausa espúria
 * pré-confirmação), ninguém mandava PLAY de novo e o episódio novo
 * ficava pronto e pausado esperando o dedo. Aqui: avanço armado +
 * tick pausado-pronto pré-confirmação, sem pausa intencional, reenvia
 * PLAY com throttle e teto — o wrapper trata como gesto manual
 * (fallback mudo se o navegador negar com som).
 */
export function shouldResendAdvanceAutoplayPlay(input: AdvanceAutoplayResendInput): boolean {
  if (!input.armed || !input.targetMatches) return false;
  if (input.playbackConfirmed || input.intentionalPause || input.pausedReady) return false;
  if (input.awaitingGesture || input.guest || input.offline || input.documentHidden) return false;
  if (input.paused !== true) return false;
  if (input.durationSec === null || !(input.durationSec > 0)) return false;
  if (input.readyState === null || input.readyState < 2) return false;
  if (!input.metadataPlaySent) return false;
  if (input.attempts >= ADVANCE_AUTOPLAY_RESEND_MAX) return false;
  return input.msSinceLastSend >= ADVANCE_AUTOPLAY_RESEND_THROTTLE_MS;
}
