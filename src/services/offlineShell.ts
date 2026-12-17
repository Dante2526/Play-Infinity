/**
 * offlineShell.ts — boot offline de verdade (modo avião).
 *
 * O shell (index + assets com hash) é cacheado pelo service worker
 * em public/firebase-messaging-sw.js (mesmo registro do push). Aqui
 * fica: registrar o SW em toda abertura de produção (antes ele só
 * registrava quando o push era configurado — quem nunca ativou push
 * nunca tinha shell), aquecer os chunks lazy de Downloads/player
 * p/ quem tem download salvo, e as decisões puras de boot offline.
 *
 * Limites honestos:
 *  - Primeiro acesso sem cache + sem rede: nada abre (não há shell
 *    nem download; é impossível por definição).
 *  - Android Capacitor carrega o site remoto: se o WebView não
 *    suportar service worker p/ a origem remota, quem salva é a
 *    página local de fallback (capacitor server.errorPath ->
 *    offline.html, que lista/toca os arquivos do aparelho). Só
 *    aparelho prova qual caminho vale em cada WebView.
 *  - Web: download vai p/ o SO (external), sem blob no site; shell
 *    offline abre o app e a lista, mas tocar offline dentro do site
 *    é do app Android (e de blob legado no IndexedDB).
 */

export interface OfflineBootInput {
  online: boolean;
  /** Havia sessão neste aparelho (flag local, sem dado de conta). */
  wasLoggedIn: boolean;
  /** Existe download com arquivo local tocável neste aparelho. */
  hasOfflineDownloads: boolean;
  /** Auth já resolveu (não é o estado inicial de carregamento). */
  authInitialized: boolean;
  /** Sessão Firebase restaurada. */
  hasUser: boolean;
}

/**
 * Modo local offline: sem rede, sem sessão restaurada, mas com
 * downloads salvos de uma sessão anterior neste aparelho — abre o
 * app restrito aos arquivos locais em vez de travar na tela de
 * login (login sem rede é impossível). Quem tem o aparelho
 * desbloqueado vê/toca o que já está gravado nele; nenhuma API/dado
 * de conta é acessado, escopo de perfil continua valendo, e ao
 * voltar a rede sem sessão o login volta a mandar.
 */
export function canEnterOfflineLocalMode(input: OfflineBootInput): boolean {
  return (
    !input.online &&
    input.authInitialized &&
    !input.hasUser &&
    input.wasLoggedIn &&
    input.hasOfflineDownloads
  );
}

/**
 * Abertura sem rede com download salvo pousa direto em Downloads
 * (home/catálogo dependem de API e só mostrariam erro/loading).
 * Rota explícita de admin/privacidade continua mandando (quem
 * chamou decide antes); online nada muda.
 */
export function shouldLandOnDownloadsOffline(input: {
  online: boolean;
  hasOfflineDownloads: boolean;
}): boolean {
  return !input.online && input.hasOfflineDownloads;
}

/** Registra o SW do shell só em produção com suporte e contexto seguro. */
export function shouldRegisterOfflineShell(input: {
  isProd: boolean;
  hasServiceWorker: boolean;
  protocol: string;
}): boolean {
  return (
    input.isProd &&
    input.hasServiceWorker &&
    (input.protocol === "https:" || input.protocol === "http:")
  );
}

export function registerOfflineShell(): void {
  try {
    if (typeof window === "undefined" || typeof navigator === "undefined") return;
    const isProd = Boolean((import.meta as any)?.env?.PROD);
    if (
      !shouldRegisterOfflineShell({
        isProd,
        hasServiceWorker: "serviceWorker" in navigator,
        protocol: window.location.protocol,
      })
    ) {
      return;
    }
    // Mesmo arquivo/escopo do push: registro existente é reusado e
    // atualizado, push não é substituído.
    void navigator.serviceWorker
      .register("/firebase-messaging-sw.js")
      .catch(() => {
        /* WebView sem SW / contexto recusado: fallback é o errorPath */
      });
  } catch {
    /* shell é best-effort; online nunca quebra por ele */
  }
}

/**
 * Aquece (online, ocioso) os chunks lazy que o offline precisa:
 * página de Downloads e player. Sem isto, quem baixou mas nunca
 * abriu Downloads nesta release caía em chunk ausente no modo
 * avião. Só p/ quem tem download local — ninguém mais paga o custo.
 */
export function warmOfflineChunks(hasOfflineDownloads: boolean): void {
  try {
    if (!hasOfflineDownloads) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const warm = () => {
      void import("../pages/DownloadsPage").catch(() => {});
      void import("../components/VideoPlayerModal").catch(() => {});
    };
    const ric = (window as any)?.requestIdleCallback as
      | ((cb: () => void, opts?: { timeout: number }) => void)
      | undefined;
    if (typeof ric === "function") ric(warm, { timeout: 8000 });
    else window.setTimeout(warm, 4000);
  } catch {
    /* aquecimento é best-effort */
  }
}
