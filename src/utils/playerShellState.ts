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

// --- Interceptores de voltar (LIFO: o overlay mais recente é o dono) ---
type BackInterceptor = () => boolean;
const backInterceptors: BackInterceptor[] = [];

/** Registra um dono temporário do voltar; retorna o unregister. */
export function registerBackInterceptor(fn: BackInterceptor): () => void {
  backInterceptors.push(fn);
  return () => {
    const i = backInterceptors.lastIndexOf(fn);
    if (i >= 0) backInterceptors.splice(i, 1);
  };
}

/** true se algum interceptor consumiu o voltar (um só, o mais recente). */
export function runBackInterceptors(): boolean {
  for (let i = backInterceptors.length - 1; i >= 0; i--) {
    try {
      if (backInterceptors[i]()) return true;
    } catch {
      // Interceptor quebrado não pode travar o voltar do app inteiro.
    }
  }
  return false;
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
