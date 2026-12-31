// Tela cheia NATIVA do navegador (Fullscreen API) — fonte única.
//
// Por que existe: no navegador da TV (Samsung Internet/Tizen, LG
// webOS) o player expandido via CSS (fixed inset-0) NÃO some com a
// barra de endereço — só o fullscreen nativo some. O VOD pulava o
// pedido em Smart TV (pressupondo app já em tela cheia) e ainda
// retornava "ativo" sem pedir: a barra ficava e nem o aviso de
// tocar pra entrar aparecia. Live já pedia; agora todos pedem igual.
//
// Contrato:
// - Pedir também em Smart TV; quem decide é o navegador. Sem API
//   (ou fullscreenEnabled=false) não há o que pedir: o chamador
//   trata como "expandido CSS é o máximo" e não fica cobrando.
// - Só afirma sucesso com elemento em fullscreen DE VERDADE
//   (fullscreenElement ou prefixo). Promise resolvida sem elemento
//   (navegador de TV que ignora em silêncio) = não entrou; o
//   chamador mostra o aviso pra tentar com gesto fresco.
// - { navigationUI: "hide" } só no método padrão; prefixo antigo
//   (webkit/moz/ms) é chamado sem argumento — objeto de opções
//   nele é lixo/erro em engine velha, e o retorno pode ser
//   undefined (nada de .catch em cima).
// - Entrada pode assentar async (webkit antigo): espera curta
//   pelo fullscreenchange antes de declarar falha.

type FullscreenDoc = Document & Record<string, any>;
type FullscreenElem = Element & Record<string, any>;

const REQUEST_METHODS = [
  "requestFullscreen",
  "webkitRequestFullscreen",
  "webkitRequestFullScreen",
  "mozRequestFullScreen",
  "msRequestFullscreen",
] as const;

const EXIT_METHODS = [
  "exitFullscreen",
  "webkitExitFullscreen",
  "webkitCancelFullScreen",
  "mozCancelFullScreen",
  "msExitFullscreen",
] as const;

const ERROR_EVENTS = [
  "fullscreenerror",
  "webkitfullscreenerror",
  "mozfullscreenerror",
  "MSFullscreenError",
] as const;

const CHANGE_EVENTS = [
  "fullscreenchange",
  "webkitfullscreenchange",
  "mozfullscreenchange",
  "MSFullscreenChange",
] as const;

/** Elemento em fullscreen nativo (padrão ou prefixo), ou null. */
export function getNativeFullscreenElement(
  doc: FullscreenDoc | null = typeof document !== "undefined" ? (document as FullscreenDoc) : null,
): Element | null {
  if (!doc) return null;
  return (
    doc.fullscreenElement ||
    doc.webkitFullscreenElement ||
    doc.webkitCurrentFullScreenElement ||
    doc.mozFullScreenElement ||
    doc.msFullscreenElement ||
    null
  );
}

export function isNativeFullscreenActive(
  doc: FullscreenDoc | null = typeof document !== "undefined" ? (document as FullscreenDoc) : null,
): boolean {
  return Boolean(getNativeFullscreenElement(doc));
}

function pickRequestMethod(elem: FullscreenElem | null): string | null {
  if (!elem) return null;
  for (const name of REQUEST_METHODS) {
    if (typeof elem[name] === "function") return name;
  }
  return null;
}

/**
 * O navegador oferece fullscreen nativo pra este elemento?
 * Método presente E não explicitamente desabilitado
 * (fullscreenEnabled/webkitFullscreenEnabled === false, ex.:
 * iframe sem allowfullscreen). Sem suporte, pedir é inútil.
 */
export function hasNativeFullscreenSupport(
  elem: FullscreenElem | null = typeof document !== "undefined"
    ? (document.documentElement as FullscreenElem)
    : null,
  doc: FullscreenDoc | null = typeof document !== "undefined" ? (document as FullscreenDoc) : null,
): boolean {
  const method = pickRequestMethod(elem);
  if (!method || !doc) return false;
  if (method === "requestFullscreen" && doc.fullscreenEnabled === false) return false;
  if (method.startsWith("webkit") && (doc.webkitFullscreenEnabled === false || doc.webkitFullScreenEnabled === false)) return false;
  return true;
}

const inFlightRequest: { current: { doc: FullscreenDoc; promise: Promise<boolean> } | null } = { current: null };

function waitForNativeFullscreen(
  doc: FullscreenDoc,
  waitMs: number,
): Promise<boolean> {
  if (isNativeFullscreenActive(doc)) return Promise.resolve(true);
  if (waitMs <= 0 || typeof doc.addEventListener !== "function") {
    return Promise.resolve(isNativeFullscreenActive(doc));
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const ev of CHANGE_EVENTS) doc.removeEventListener(ev, onChange);
      for (const ev of ERROR_EVENTS) doc.removeEventListener(ev, finish);
      resolve(isNativeFullscreenActive(doc));
    };
    const onChange = () => {
      if (isNativeFullscreenActive(doc)) finish();
    };
    const timer = setTimeout(finish, waitMs);
    for (const ev of CHANGE_EVENTS) doc.addEventListener(ev, onChange);
    for (const ev of ERROR_EVENTS) doc.addEventListener(ev, finish);
  });
}

/**
 * Pede fullscreen nativo (padrão: documentElement, pra barra de
 * endereço sumir sem prender a UI num container). Retorna true
 * só se entrou de verdade. Nunca lança.
 */
export async function requestNativeFullscreen(
  elem: FullscreenElem | null = typeof document !== "undefined"
    ? (document.documentElement as FullscreenElem)
    : null,
  doc: FullscreenDoc | null = typeof document !== "undefined" ? (document as FullscreenDoc) : null,
  waitMs = 700,
): Promise<boolean> {
  if (!elem || !doc) return false;
  if (isNativeFullscreenActive(doc)) return true;
  // Dedup: clique (App/LiveTvPage, gesto fresco) + mount do modal
  // pediam ao mesmo tempo; o 2o sem gesto podia rejeitar/concorrer
  // e acender aviso falso. Quem chega depois espera o mesmo pedido.
  if (inFlightRequest.current && inFlightRequest.current.doc === doc) return inFlightRequest.current.promise;
  const promise = (async (): Promise<boolean> => {
    const method = pickRequestMethod(elem);
    if (!method || !hasNativeFullscreenSupport(elem, doc)) return false;
    try {
      if (method === "requestFullscreen") {
        try {
          await elem[method]({ navigationUI: "hide" });
        } catch (err) {
          // Só tenta a forma simples se o erro for de opções não
          // suportadas (TypeError). Negado por gesto/permissão
          // (NotAllowedError) não se resolve pedindo de novo sem
          // ativação — e consome o gesto à toa.
          if (!(err instanceof TypeError)) throw err;
          await elem[method]();
        }
      } else {
        const res = elem[method]();
        if (res && typeof res.catch === "function") await res;
      }
    } catch {
      return isNativeFullscreenActive(doc);
    }
    return waitForNativeFullscreen(doc, waitMs);
  })();
  inFlightRequest.current = { doc, promise };
  try {
    return await promise;
  } finally {
    if (inFlightRequest.current?.promise === promise) inFlightRequest.current = null;
  }
}

/** Sai do fullscreen nativo (padrão ou prefixo). Nunca lança. */
export async function exitNativeFullscreen(
  doc: FullscreenDoc | null = typeof document !== "undefined" ? (document as FullscreenDoc) : null,
): Promise<void> {
  if (!doc || !isNativeFullscreenActive(doc)) return;
  for (const name of EXIT_METHODS) {
    if (typeof doc[name] === "function") {
      try {
        const res = doc[name]();
        if (res && typeof res.catch === "function") await res;
      } catch {
        // Método presente mas falhou (sessão aberta via outro
        // prefixo): tenta o próximo em vez de desistir.
        continue;
      }
      if (!isNativeFullscreenActive(doc)) return;
    }
  }
}
