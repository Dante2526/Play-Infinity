// Decisões puras da "casca" do player: botão voltar (Android/TV),
// restauração pós-PiP, pausa em background e agregação do estado
// "tocando" que alimenta o auto-PiP nativo. Sem DOM/React — testável.
//
// Contexto dos bugs que isto fecha (rodada 3, frente A):
// - Voltar Android não tinha dono: caía no history do WebView (mexia na
//   view embaixo do player) ou saía do app com o player aberto.
// - VOD e Live escreviam o mesmo isVideoPlaying nativo: fechar um
//   desligava o auto-PiP do outro que seguia tocando no mini.
// - Sair do PiP sempre forçava paisagem widescreen, mesmo se antes era
//   card retrato ou mini player.

export type BackAction =
  | "close-modal"
  | "close-player"
  | "close-live"
  | "navigate-back"
  | "minimize-app";

export interface BackContext {
  /** Modal do App aberto (auth/paywall/notificações/webhook). */
  appModalOpen: boolean;
  playerOpen: boolean;
  /** Player VOD minimizado (mini flutuante): voltar navega a view antes. */
  playerMini: boolean;
  liveOpen: boolean;
  liveMini: boolean;
  viewType: string;
}

/**
 * Ordem do voltar DEPOIS dos interceptores (drawer/trap aberto e
 * fullscreen expandido são tratados antes, via registerBackInterceptor):
 * modal do App → player/live em card (não-mini) → voltar UM passo
 * na pilha de navegação (mini segue tocando) → fechar mini na home
 * → minimizar o app.
 * Nunca "sair matando": na raiz minimiza (estado e posição preservados;
 * se há mini tocando, o onUserLeaveHint/minimize tenta PiP e, se não
 * entrar, o app_stopped pausa sem áudio descontrolado).
 */
export function decideBackAction(ctx: BackContext): BackAction {
  if (ctx.appModalOpen) return "close-modal";
  if (ctx.playerOpen && !ctx.playerMini) return "close-player";
  if (ctx.liveOpen && !ctx.liveMini) return "close-live";
  if (ctx.viewType !== "home") return "navigate-back";
  if (ctx.playerOpen) return "close-player";
  if (ctx.liveOpen) return "close-live";
  return "minimize-app";
}

// --- Interceptores de voltar (prioridade fixa, LIFO dentro dela) ---
// Overlay aberto (drawer/modal/trap) > expandido > player: registrar
// o expandido DEPOIS do overlay (expandir com drawer aberto) não pode
// fazer o voltar colapsar a tela antes de fechar o overlay.
export type BackInterceptorPriority = "overlay" | "expanded" | "player";
const BACK_PRIORITY_RANK: Record<BackInterceptorPriority, number> = {
  overlay: 3,
  expanded: 2,
  player: 1,
};
type BackInterceptor = () => boolean;
const backInterceptors: Array<{ fn: BackInterceptor; priority: BackInterceptorPriority }> = [];

/** Registra um dono temporário do voltar; retorna o unregister.
 * Default "overlay" (focus-trap/drawer/modais históricos). */
export function registerBackInterceptor(
  fn: BackInterceptor,
  priority: BackInterceptorPriority = "overlay",
): () => void {
  const entry = { fn, priority };
  backInterceptors.push(entry);
  return () => {
    const i = backInterceptors.lastIndexOf(entry);
    if (i >= 0) backInterceptors.splice(i, 1);
  };
}

/** true se algum interceptor consumiu o voltar (maior prioridade;
 * empate = mais recente). */
export function runBackInterceptors(): boolean {
  const ordered = backInterceptors
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => BACK_PRIORITY_RANK[b.priority] - BACK_PRIORITY_RANK[a.priority] || b.index - a.index);
  for (const entry of ordered) {
    try {
      if (entry.fn()) return true;
    } catch {
      // Interceptor quebrado não pode travar o voltar do app inteiro.
    }
  }
  return false;
}

// --- Buffering prolongado com ticks de status (posição congelada) ---
// Tick de status renova o "sinal real" e o watchdog de ausência nunca
// dispara: aviso âmbar eterno. Sem avanço de posição tocando/online:
// nudge aos 45s e fallback (caminho sync-stale) aos 60s, com
// orçamento de 2 ações por episódio de stall.
export const BUFFERING_STALL_NUDGE_MS = 45_000;
export const BUFFERING_STALL_FALLBACK_MS = 60_000;

export function decideBufferingStallAction(input: {
  bufferingMs: number;
  actionsTaken: number;
  paused?: boolean;
  online?: boolean;
  guest?: boolean;
  externalPlayer?: boolean;
  /** Aba/app oculto: timers e status estrangulados, posição congelada
   * não prova stall — mesmo guarda do sync-stale. */
  documentHidden?: boolean;
}): "nudge" | "fallback" | null {
  if (input.paused || input.online === false || input.guest || input.externalPlayer || input.documentHidden) return null;
  if (!Number.isFinite(input.bufferingMs)) return null;
  if (input.actionsTaken <= 0 && input.bufferingMs >= BUFFERING_STALL_NUDGE_MS) return "nudge";
  if (input.actionsTaken === 1 && input.bufferingMs >= BUFFERING_STALL_FALLBACK_MS) return "fallback";
  return null;
}

// --- Estado da casca publicado pelos players p/ o App decidir o voltar ---
export interface PlayerShellState {
  playerMini: boolean;
  liveMini: boolean;
}
const shellState: PlayerShellState = { playerMini: false, liveMini: false };

export function setPlayerShellState(patch: Partial<PlayerShellState>): void {
  Object.assign(shellState, patch);
}
export function getPlayerShellState(): PlayerShellState {
  return { ...shellState };
}

// --- Agregação "tocando" por fonte (VOD/Live) p/ o auto-PiP nativo ---
export interface PlayingAggregator {
  /** Atualiza a fonte; retorna o agregado (OR de todas as fontes). */
  set(source: string, playing: boolean): boolean;
  clear(source: string): boolean;
  aggregate(): boolean;
}

export function createPlayingAggregator(): PlayingAggregator {
  const bySource = new Map<string, boolean>();
  const aggregate = () => [...bySource.values()].some(Boolean);
  return {
    set(source, playing) {
      bySource.set(source, Boolean(playing));
      return aggregate();
    },
    clear(source) {
      bySource.delete(source);
      return aggregate();
    },
    aggregate,
  };
}

// --- Restauração ao sair do PiP nativo ---
export type PipRestoreMode = "pause-dismissed" | "expanded" | "mini" | "card";

export function decidePipRestore(input: {
  dismissed: boolean;
  documentHidden: boolean;
  wasExpanded: boolean;
  wasMini: boolean;
}): PipRestoreMode {
  // Fechou no X do PiP (ou app foi p/ background): pausa, sem forçar
  // rotação/fullscreen em background.
  if (input.dismissed || input.documentHidden) return "pause-dismissed";
  if (input.wasMini) return "mini";
  if (input.wasExpanded) return "expanded";
  return "card";
}

// --- Pausa em background / fone desconectado ---
/**
 * App parou (onStop: tela bloqueada, Home sem PiP, chamada em tela
 * cheia) ou áudio ficou "noisy" (fone desconectado): pausa se estava
 * tocando e NÃO está em PiP. Em PiP o activity segue started (onStop
 * nem dispara), mas a guarda protege transições em que o evento chega
 * com o PiP já ativo — pausar ali mataria o recurso principal.
 */
export function shouldPauseOnBackground(input: {
  playing: boolean;
  inPip: boolean;
}): boolean {
  return Boolean(input.playing) && !input.inPip;
}

// --- Pausa pedida durante loading/transição (voz) ---
export interface PendingPause {
  identity: string;
  serverKey: string;
  requestedAtMs: number;
  lastSentAtMs: number;
}

export const PENDING_PAUSE_TTL_MS = 30_000;
export const PENDING_PAUSE_RESEND_MS = 400;

/**
 * "Pausa" por voz no meio da troca de servidor/episódio caía no
 * iframe antigo/desmontado e a fonte nova autoplayava por cima.
 * A pausa fica pendente p/ aquela identidade+servidor e é reaplicada
 * a cada tick "tocando" da fonte nova (throttle) até um tick pausado
 * confirmar ou o TTL vencer. Trocar de identidade/servidor depois do
 * pedido descarta (o pedido era p/ aquela fonte); PLAY explícito
 * limpa no chamador.
 */
export function decidePendingPause(input: {
  pending: PendingPause | null;
  identity: string;
  serverKey: string;
  paused: boolean | undefined;
  nowMs: number;
}): "none" | "send" | "wait" | "done" | "expired" {
  const { pending } = input;
  if (!pending) return "none";
  if (pending.identity !== input.identity || pending.serverKey !== input.serverKey) {
    return "expired";
  }
  if (input.nowMs - pending.requestedAtMs > PENDING_PAUSE_TTL_MS) return "expired";
  if (input.paused === true) return "done";
  if (input.paused !== false) return "wait";
  return input.nowMs - pending.lastSentAtMs >= PENDING_PAUSE_RESEND_MS
    ? "send"
    : "wait";
}

// --- MediaSession positionState saneado ---
export function sanitizeMediaPosition(input: {
  durationSec: number;
  positionSec: number;
  playbackRate?: number;
}): { duration: number; position: number; playbackRate: number } | null {
  const { durationSec, positionSec } = input;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return null;
  if (!Number.isFinite(positionSec) || positionSec < 0) return null;
  const rate = input.playbackRate;
  return {
    duration: durationSec,
    position: Math.min(positionSec, durationSec),
    playbackRate: Number.isFinite(rate) && (rate as number) > 0 ? (rate as number) : 1,
  };
}

// --- Dono do PiP nativo (VOD x Live coexistem: um no mini, outro aberto) ---
// pipModeChanged/pipControlAction são broadcast na window: sem dono, o
// PiP do VOD pausava/expandia o Live (e vice-versa) e o toggle do mini
// VOD alternava os dois. Quem pediu PiP (botão) é o dono; no auto-PiP
// (Home) o dono é inferido: quem está tocando expandido (foreground);
// só um tocando => ele; ambíguo (os dois tocando no mini / nenhum
// tocando) => null e o broadcast legado vale (pausar os dois é seguro).
export type PlayerSource = "vod" | "live";

export function decidePipOwner(input: {
  claimed: PlayerSource | null;
  vodPlaying: boolean;
  livePlaying: boolean;
  vodMini: boolean;
  liveMini: boolean;
}): PlayerSource | null {
  if (input.claimed) return input.claimed;
  const vodForeground = input.vodPlaying && !input.vodMini;
  const liveForeground = input.livePlaying && !input.liveMini;
  if (vodForeground !== liveForeground) return vodForeground ? "vod" : "live";
  if (input.vodPlaying !== input.livePlaying) return input.vodPlaying ? "vod" : "live";
  return null;
}

/**
 * Este player deve reagir ao evento de PiP? Evento interno etiquetado
 * (`detail.source`, ex.: toggle do mini VOD, pausa ao dispensar o PiP
 * do VOD) só vale p/ a fonte etiquetada. Evento nativo sem etiqueta
 * vale p/ o dono; sem dono definido (ambíguo), vale p/ os dois.
 */
export function shouldHandlePipEvent(input: {
  self: PlayerSource;
  owner: PlayerSource | null;
  eventSource?: string | null;
}): boolean {
  if (input.eventSource === "vod" || input.eventSource === "live") {
    return input.eventSource === input.self;
  }
  if (!input.owner) return true;
  return input.owner === input.self;
}

// --- Embed do Live em background ---
// Iframe cross-origin (sandbox) não aceita comando de pausa: a única
// forma de calar o áudio escondido é desmontar o iframe. Em PiP nativo
// ele está VISÍVEL (não suspende); mini in-app idem. Background sem
// PiP (tela bloqueada/Home/tab oculta), PiP dispensado e fone
// desconectado suspendem — igual ao <video> do HLS e ao VOD.
export function shouldSuspendLiveEmbed(input: {
  isEmbed: boolean;
  inPip: boolean;
  dismissed?: boolean;
}): boolean {
  if (!input.isEmbed) return false;
  if (input.dismissed) return true;
  return !input.inPip;
}
