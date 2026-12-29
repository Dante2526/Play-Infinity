/**
 * Detecção de deploy novo para sessões longas (SPA aberta / WebView do
 * Capacitor retomado do segundo plano nunca recarrega o index.html, então
 * sem isto o aparelho fica no bundle antigo indefinidamente — foi o caso
 * do painel do Byte exibindo a UI anterior após o deploy).
 *
 * O sinal é o campo `release` de GET /api/health (APP_RELEASE_ID da
 * release em produção). A primeira leitura vira a linha de base; uma
 * release diferente só é CONFIRMADA após duas leituras seguidas iguais,
 * porque durante o deploy em cluster as instâncias podem alternar entre
 * release velha e nova por alguns segundos.
 */

export interface ReleaseWatchState {
  /** Release do bundle em execução (primeira leitura válida). */
  baseline: string | null;
  /** Release diferente vista uma vez, aguardando confirmação. */
  candidate: string | null;
  /** Release nova confirmada (duas leituras seguidas). */
  confirmed: string | null;
}

export const INITIAL_RELEASE_WATCH: ReleaseWatchState = {
  baseline: null,
  candidate: null,
  confirmed: null,
};

/** Releases que não representam deploy de produção. */
function isIgnorableRelease(release: unknown): boolean {
  return (
    typeof release !== "string" ||
    release.trim() === "" ||
    release === "development" ||
    release === "legacy"
  );
}

export function advanceReleaseWatch(
  state: ReleaseWatchState,
  release: unknown
): ReleaseWatchState {
  if (isIgnorableRelease(release)) return state;
  const current = release as string;
  if (!state.baseline) {
    return { baseline: current, candidate: null, confirmed: null };
  }
  if (current === state.baseline) {
    // Voltou à release em execução (alternância do cluster): descarta a
    // candidatura, mas mantém uma confirmação já feita.
    return state.candidate ? { ...state, candidate: null } : state;
  }
  if (state.confirmed === current) return state;
  if (state.candidate === current) {
    return { ...state, candidate: null, confirmed: current };
  }
  return { ...state, candidate: current };
}

export interface SilentReloadSignals {
  /** Release nova confirmada (duas leituras seguidas). */
  confirmed: string | null;
  /** Release dispensada pelo usuário nesta sessão. */
  dismissed: string | null;
  /**
   * Player VOD/Live aberto nesta aba — tocando, pausado, carregando ou
   * em tela de erro. Pausado NÃO é ocioso: o dono troca p/ a aba do
   * admin (mesma conta, mesmo Chrome) p/ recarregar o painel e o
   * filme pausado na outra aba não pode recarregar junto (2026-12-26).
   */
  playerOpen: boolean;
  /** Algum <video> tocando fora do player (ex.: prévia do hero). */
  videoPlaying: boolean;
  /** Iframe de player presente (skin VOD toca dentro de iframe). */
  playerIframePresent: boolean;
  /**
   * Download em andamento nesta sessão (fila/retry/transferindo).
   * O parcial vive em RAM: reload silencioso matava a transferência
   * sem aviso — e o bundle antigo seguia preso no retry do download
   * até o banner aparecer (Harry Potter E2 no app Android,
   * 2026-12-26: deploy da v1.5.151 às 23:51, print às 23:54 ainda
   * no código anterior). Quem atualiza com download vivo é o dono,
   * pelo botão, sabendo que interrompe.
   */
  downloadInFlight?: boolean;
}

/**
 * Ritmo da detecção: poll de 1min + confirmação 15s após a primeira
 * leitura diferente. Antes era poll de 5min e a confirmação esperava
 * o poll seguinte — até ~10min de bundle velho após o deploy, com o
 * download preso no comportamento antigo esse tempo todo.
 */
export const UPDATE_POLL_MS = 60_000;
export const UPDATE_CONFIRM_RECHECK_MS = 15_000;

/**
 * Reload silencioso ao ir p/ segundo plano só sem sessão de
 * reprodução aberta nesta aba. Antes a trava era só "vídeo tocando
 * ou iframe presente": filme pausado em <video> nativo (offline/
 * download), modal ainda carregando (sem iframe/skin) ou em erro
 * recarregavam junto quando o dono mexia na outra aba.
 */
export function shouldSilentReloadForUpdate(signals: SilentReloadSignals): boolean {
  if (!signals.confirmed) return false;
  if (signals.confirmed === signals.dismissed) return false;
  if (signals.playerOpen) return false;
  if (signals.videoPlaying) return false;
  if (signals.playerIframePresent) return false;
  if (signals.downloadInFlight) return false;
  return true;
}

export interface UpdateBannerSignals {
  confirmed: string | null;
  dismissed: string | null;
  /** Player VOD/Live aberto (tocando, pausado, mini, watch party). */
  playerOpen: boolean;
  /** Leitor de HQ/mangá aberto. */
  hqReaderOpen?: boolean;
}

/**
 * O card de nova versão não aparece durante a reprodução (pedido do
 * dono, 2026-12-29): com player aberto — mesmo pausado — ou lendo
 * HQ/mangá, o aviso espera; ao fechar e voltar pra home ele volta,
 * sem perder a release confirmada. Download vivo NÃO esconde: o
 * card avisa que atualizar interrompe, e é a saída do download
 * preso no bundle antigo.
 */
export function shouldShowUpdateBanner(signals: UpdateBannerSignals): boolean {
  if (!signals.confirmed) return false;
  if (signals.confirmed === signals.dismissed) return false;
  if (signals.playerOpen) return false;
  if (signals.hqReaderOpen) return false;
  return true;
}

/** Lê a release em produção; null em qualquer falha (rede fora etc.). */
export async function fetchServerRelease(): Promise<string | null> {
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return typeof data?.release === "string" ? data.release : null;
  } catch {
    return null;
  }
}
