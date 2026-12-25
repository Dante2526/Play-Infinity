// Recuperação de reprodução no cliente (rodada 2 de bugs — Frente A).
//
// Quatro mecanismos puros e testáveis, sem DOM/React:
//
// 1. Autoplay bloqueado (TV/Safari): o embed carrega metadados
//    (duration > 0, readyState >= 1) mas fica PAUSADO aguardando gesto.
//    Com preload=metadata o readyState pode nunca passar de 1 sem gesto
//    (play() rejeitado não busca dados) — exigir >= 2 deixava esse
//    embed sem declarar bloqueio e o watchdog punia servidor saudável.
//    Isso não é servidor morto: o watchdog de startup não pode punir a
//    fonte saudável com fallback, e a capa ganha botão de play. O gesto
//    retoma a MESMA fonte (PLAY no frame atual), sem recarregar.
// 2. Stall no meio sem status: a skin já calculava `isSyncStale` (parou
//    de reportar tocando) mas ninguém consumia. Aqui vira orçamento em
//    etapas — probe de status, nudge leve, só então fallback.
// 3. Loop de reload do mesmo servidor que toca ~1s e morre: cada
//    confirmação curta zerava o retry e o mesmo servidor recarregava
//    para sempre. Orçamento por janela de tempo; estourado, troca de
//    servidor. Reprodução sustentada limpa o orçamento.
// 4. Lookups do cliente sem deadline (extract/legenda/catálogo de
//    fileId) prendiam a capa na troca: sinal com prazo p/ AbortController
//    (sem depender de AbortSignal.timeout, ausente em TV/Safari velho).

/** Persistência mínima do estado pausado+pronto antes de declarar
 * "aguardando gesto" — o primeiro tick pausado pode ser só o embed
 * ainda chamando play() (autoplay permitido confirma logo em seguida). */
export const AUTOPLAY_GESTURE_CONFIRM_MS = 1200;

/** Só metadados (readyState 1): confirmação mais longa — embed lento
 * que ainda vai chamar play() sozinho não vira botão de gesto à toa;
 * 4s segue bem antes do watchdog de startup (10,5s+). */
export const AUTOPLAY_METADATA_GESTURE_CONFIRM_MS = 4000;

/** Prazo de confirmação do candidato conforme o readyState reportado. */
export function autoplayGestureConfirmMs(readyState: number | null | undefined): number {
  const rs = Number(readyState);
  return Number.isFinite(rs) && rs >= 2
    ? AUTOPLAY_GESTURE_CONFIRM_MS
    : AUTOPLAY_METADATA_GESTURE_CONFIRM_MS;
}

/** Após o gesto, se mesmo assim não confirmar reprodução neste prazo,
 * aí sim é falha real da fonte e o fallback pode agir. */
export const GESTURE_PLAY_GRACE_MS = 8000;

export interface AutoplayBlockedInput {
  /** Pausa explícita reportada pelo player (undefined = desconhecido). */
  paused: boolean | undefined;
  durationSec: number | null | undefined;
  readyState: number | null | undefined;
  buffering?: boolean | null | undefined;
  playbackConfirmed: boolean;
  /** Pausa pedida (troca manual pausada, host pausado, PAUSE da skin):
   * nunca é autoplay bloqueado — sem capa de gesto sobre ela. */
  intentionalPause?: boolean;
}

/**
 * Pausa intencional confirmada com metadados válidos: a fonte está
 * pronta e parada porque foi pedido, não porque falhou. Libera a
 * visibilidade (skin/iframe) sem fingir playbackConfirmed — saúde,
 * telemetria e "último servidor bom" continuam exigindo reprodução.
 */
export function isIntentionalPausedReady(input: {
  paused: boolean | undefined;
  durationSec: number | null | undefined;
  intentionalPause: boolean;
}): boolean {
  if (!input.intentionalPause || input.paused !== true) return false;
  const duration = Number(input.durationSec);
  return Number.isFinite(duration) && duration > 0;
}

/**
 * Fonte com metadados mas pausada antes de qualquer confirmação de
 * reprodução: assinatura de autoplay bloqueado aguardando gesto.
 * Buffering ativo ou readyState 0 (nem metadados) é carregamento
 * normal, não bloqueio. readyState 1 entra com confirmação mais longa
 * (autoplayGestureConfirmMs): play() permitido despausa mesmo sem
 * dados, então pausado persistente com duração conhecida é bloqueio.
 */
export function isAutoplayBlockedStatus(input: AutoplayBlockedInput): boolean {
  if (input.playbackConfirmed || input.intentionalPause) return false;
  if (input.paused !== true) return false;
  if (input.buffering === true) return false;
  const duration = Number(input.durationSec);
  if (!Number.isFinite(duration) || duration <= 0) return false;
  const readyState = Number(input.readyState);
  // HAVE_METADATA (1): duração conhecida e pausado persistente. Sem
  // gesto o preload=metadata nunca chega a HAVE_CURRENT_DATA (2).
  return Number.isFinite(readyState) && readyState >= 1;
}

/** Mensagens explícitas de bloqueio de autoplay que um embed pode emitir. */
export function isAutoplayBlockedMessage(msgType: unknown): boolean {
  return msgType === "WATCHPLAY_AUTOPLAY_BLOCKED" || msgType === "AUTOPLAY_BLOCKED";
}

/**
 * O watchdog de startup deve segurar (não punir o servidor) enquanto o
 * estado é "aguardando gesto": trocar de servidor não resolve política
 * de autoplay — o próximo embed cai no mesmo bloqueio.
 */
export function shouldHoldStartupWatchdog(input: {
  awaitingGesture: boolean;
  playbackConfirmed: boolean;
  /** Pausa intencional vigente, com ou sem metadados: fallback
   * trocaria o servidor por cima da pausa pedida (inclusive pausa
   * antes do loadedmetadata ou pausedReady invalidado pelo load
   * nativo pós-MSE). Quem chama rearma a checagem — play/expiração
   * do registro volta a julgar a fonte, sem prender pra sempre. */
  intentionalPause?: boolean;
  /** Alias legado de intentionalPause. */
  intentionalPausedReady?: boolean;
  /** Wrapper renovando a fonte por dentro (BYSE: resolve fresco com
   * deadline próprio de 45s + guarda de 15s e erro fatal ao fim):
   * metadados são impossíveis até a renovação fechar, então o prazo
   * sem-metadados (10,5s) matava o frame no meio da renovação e a
   * cascata voltava pro mesmo servidor repetindo o ciclo. Quem chama
   * limita a janela (status renewing fresco + teto total) e rearma a
   * checagem — frame que morre renovando não segura pra sempre. */
  renewing?: boolean;
  /** Sem rede: o frame não tem como carregar e trocar de servidor
   * offline só queima a cascata (fallbackAttempts/telemetria de falha
   * de servidor saudável) até o erro terminal. Segura e REARMA: quem
   * chama sonda a volta (online+visível) e concede a graça de retorno
   * antes de comutar — a fonte atual prova-se com rede de volta. */
  offline?: boolean;
  /** Graça do gesto de play (fireGestureGrace) ainda vigente: o
   * watchdog não pode julgar a fonte antes dela — a graça pós-pausa
   * de 4,5s vencia antes dos 8s do gesto e matava fonte saudável
   * que o gesto ainda estava provando. */
  gestureGrace?: boolean;
  /** Aba/app oculto: timers e carregamento estrangulados pelo SO não
   * provam fonte morta (mesma regra do stall da skin). Segura e
   * rearma igual ao offline; PiP tocando já confirmou reprodução. */
  documentHidden?: boolean;
}): boolean {
  // Startup já provado: nenhum hold segura mais nada. Sem isto,
  // pausa intencional DEPOIS de tocar mantinha main/fast rearmando
  // poll de 5s pelo filme inteiro (loop de rearm + timers vazando).
  if (input.playbackConfirmed) return false;
  if (input.intentionalPause || input.intentionalPausedReady) return true;
  if (input.gestureGrace) return true;
  if (input.renewing) return true;
  if ((input.offline || input.documentHidden) && !input.playbackConfirmed) return true;
  return input.awaitingGesture && !input.playbackConfirmed;
}

/** Sonda da volta (online+visível) enquanto o watchdog segura. */
export const STARTUP_WATCHDOG_REARM_MS = 1000;
/** Graça após voltar online/visível antes de comutar: o frame ganha
 * chance real de carregar com rede/visibilidade de volta (mesma ordem
 * da graça de metadados); fonte morta de verdade cai no fallback logo
 * depois, sem esperar um timeout de startup inteiro de novo. */
export const STARTUP_WATCHDOG_RETURN_GRACE_MS = 6000;

/**
 * Stall sustentado detectado pela SKIN (sem status / buffering sem
 * avanço, já depois de probe+nudge): é telemetria de stall do servidor
 * atual e só então fallback. Offline/oculto na recepção não comuta —
 * a skin rearma sozinha (reancora offline, reseta ao voltar visível,
 * congela o relógio de buffering) e reemite se seguir morto.
 */
export function isSkinStallReason(reason: unknown): boolean {
  return reason === "sync_stale_unrecoverable" || reason === "buffering_stall_unrecoverable";
}

// ---------------------------------------------------------------------
// 2. Stall sem status (isSyncStale) com orçamento em etapas
// ---------------------------------------------------------------------

export type SyncStaleAction = "probe" | "nudge" | "fallback";

/** Prazos (ms desde que o stale foi observado) de cada etapa. O stale em
 * si já significa ~10s sem status tocando (watchdog da skin), então o
 * fallback só sai ~28s depois do último sinal — nunca no primeiro soluço. */
export const SYNC_STALE_STAGE_MS: readonly number[] = [0, 8000, 18000];
const SYNC_STALE_ACTIONS: readonly SyncStaleAction[] = ["probe", "nudge", "fallback"];

export function nextSyncStaleAction(input: {
  /** Ms desde que o estado stale foi observado pela primeira vez. */
  elapsedMs: number;
  /** Etapas já executadas neste episódio de stale. */
  actionsTaken: number;
  paused: boolean;
  documentHidden: boolean;
  externalPlayer: boolean;
  /** Convidado da watch party: transporte/servidor são do anfitrião. */
  guest?: boolean;
  /** Sem rede: status não chega e fallback não resolve — nunca punir. */
  offline?: boolean;
}): SyncStaleAction | null {
  // Pausa do usuário, aba oculta (timers/status estrangulados), player
  // externo (sem protocolo de status) e convidado (nudge/fallback
  // trocaria o servidor fora de sincronia com a sala) nunca são stall
  // punível.
  if (input.paused || input.documentHidden || input.externalPlayer || input.guest || input.offline) return null;
  const stage = Math.floor(input.actionsTaken);
  if (!Number.isFinite(stage) || stage < 0 || stage >= SYNC_STALE_ACTIONS.length) return null;
  if (!Number.isFinite(input.elapsedMs) || input.elapsedMs < SYNC_STALE_STAGE_MS[stage]) return null;
  return SYNC_STALE_ACTIONS[stage];
}

// ---------------------------------------------------------------------
// 3. Orçamento de reload do mesmo servidor por janela de tempo
// ---------------------------------------------------------------------

export const SAME_SERVER_RELOAD_MAX = 2;
export const SAME_SERVER_RELOAD_WINDOW_MS = 300_000;
/** Reprodução contínua a partir disto prova fonte saudável e limpa o
 * orçamento (um soluço isolado depois de assistir bem volta a ter retry). */
export const SUSTAINED_PLAYBACK_MS = 45_000;

export interface ReloadBudgetState {
  /** Identidade+servidor a que os reloads pertencem. */
  key: string;
  /** Timestamps dos reloads concedidos dentro da janela. */
  attemptsMs: number[];
}

export function createReloadBudget(): ReloadBudgetState {
  return { key: "", attemptsMs: [] };
}

export function decideSameServerReload(
  state: ReloadBudgetState,
  input: { key: string; nowMs: number; maxReloads?: number; windowMs?: number },
): { allowed: boolean; state: ReloadBudgetState } {
  const maxReloads = input.maxReloads ?? SAME_SERVER_RELOAD_MAX;
  const windowMs = input.windowMs ?? SAME_SERVER_RELOAD_WINDOW_MS;
  const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : 0;
  // Troca de conteúdo/servidor recomeça o orçamento da nova chave.
  const prior = state.key === input.key ? state.attemptsMs : [];
  const attemptsMs = prior.filter((at) => nowMs - at < windowMs && at <= nowMs);
  if (attemptsMs.length >= maxReloads) {
    return { allowed: false, state: { key: input.key, attemptsMs } };
  }
  return { allowed: true, state: { key: input.key, attemptsMs: [...attemptsMs, nowMs] } };
}

/** Limpa o orçamento quando a reprodução se sustenta (fonte saudável). */
export function noteSustainedPlayback(
  state: ReloadBudgetState,
  input: { key: string; continuousPlayMs: number },
): ReloadBudgetState {
  if (state.key !== input.key || state.attemptsMs.length === 0) return state;
  if (!Number.isFinite(input.continuousPlayMs) || input.continuousPlayMs < SUSTAINED_PLAYBACK_MS) return state;
  return { key: input.key, attemptsMs: [] };
}

// ---------------------------------------------------------------------
// 4. Deadlines dos lookups do cliente
// ---------------------------------------------------------------------

/** Deadline TOTAL do lookup de legenda no SERVIDOR (subtitlesRoutes:
 *  SUBTITLE_LOOKUP_DEADLINE_MS). O cliente espera ele fechar. */
export const SUBTITLE_SERVER_DEADLINE_MS = 12_000;

export const CLIENT_LOOKUP_DEADLINE_MS = {
  /** /api/extract-player: segura a capa até montar o iframe. */
  extract: 10_000,
  /** /api/subtitles: deadline do servidor (12s) + margem de rede/JSON.
   *  Antes eram 15s contra 30s do servidor (item 32): o cliente
   *  abortava no meio e perdia a legenda que o servidor ainda ia
   *  entregar. 18s = 12s provados + 6s de margem; status "loading"
   *  continua tendo teto e retry manual ao fim. */
  subtitles: SUBTITLE_SERVER_DEADLINE_MS + 6_000,
  /** /api/encontrei-lookup: fileId aguardado na troca p/ MixDrop. */
  catalogue: 8_000,
  /** Refresh do seletor: candidates (mesmo teto da abertura). */
  selectorCandidates: 5_000,
  /** Refresh do seletor: probe de health (orçamento do servidor até
   *  14s p/ Vidara/Lulu + margem) — sem deadline o fetch pendurado
   *  bloqueava os probes e o throttle de 30s impedia nova tentativa. */
  selectorHealth: 16_000,
} as const;

/**
 * AbortSignal que dispara no prazo, combinável com um sinal pai (cleanup
 * de efeito). Manual em vez de AbortSignal.timeout/any p/ TV/Safari
 * antigos. `clear()` desarma o timer e o listener do pai.
 */
export function createDeadlineSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal | null,
): { signal: AbortSignal; clear: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let didTimeout = false;
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, Math.max(0, timeoutMs));
  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    clear: () => {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    },
  };
}
