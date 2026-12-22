import { isPrivateOrLocalHost as defaultIsPrivateOrLocalHost } from "./helpers";

export class RedirectBlockedError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 403) {
    super(message);
    this.name = "RedirectBlockedError";
    this.statusCode = statusCode;
  }
}

/** Erro de deadline (headers ou corpo) com `name === "TimeoutError"`. */
export function createTimeoutError(message = "Tempo limite excedido ao ler a resposta."): Error {
  const err = new Error(message);
  err.name = "TimeoutError";
  return err;
}

export function isTimeoutError(err: unknown): boolean {
  return Boolean(err) && typeof err === "object" && (err as { name?: unknown }).name === "TimeoutError";
}

/**
 * Classificação de falha HTTP para cache negativo:
 * - "transient": pode se recuperar sozinho (rede, 401/403 token morto,
 *   408/425/429, 5xx) — cache negativo curto (≤60s).
 * - "definitive": o destino não existe/não serve (404/410 e demais 4xx) —
 *   cache negativo pode ser mais longo.
 */
export type HttpFailureKind = "transient" | "definitive";

export function classifyHttpFailureStatus(status: number): HttpFailureKind {
  if (!Number.isFinite(status) || status <= 0) return "transient";
  if (status === 401 || status === 403 || status === 408 || status === 425 || status === 429) {
    return "transient";
  }
  if (status >= 500) return "transient";
  return "definitive";
}

/** TTL de cache negativo: transitório nunca passa de 60s. */
export function negativeCacheTtlMs(
  kind: HttpFailureKind | undefined,
  definitiveTtlMs: number,
  transientTtlMs = 60 * 1000
): number {
  return kind === "definitive" ? definitiveTtlMs : Math.min(transientTtlMs, 60 * 1000);
}

export interface BodyTimeoutOptions {
  /** Deadline total para consumir o corpo inteiro (texto/HTML/JSON). */
  totalTimeoutMs?: number;
  /**
   * Deadline de inatividade entre chunks. Use para streaming de corpo
   * grande (segmentos HLS/MP4): não mata download longo que está
   * progredindo, só corpo travado.
   */
  idleTimeoutMs?: number;
  /** Chamado ao estourar total/idle (ex.: abortar o fetch subjacente). */
  onTimeout?: () => void;
  /** Chamado uma única vez quando o corpo termina/é cancelado/estoura. */
  onSettled?: () => void;
}

/**
 * Envolve o corpo da resposta para que o timeout cubra também a LEITURA,
 * não só os headers: o timer só é limpo quando o stream termina, é
 * cancelado ou erra. Sem `totalTimeoutMs`/`idleTimeoutMs` positivos (ou
 * sem corpo legível) devolve a resposta original e chama `onSettled` já.
 *
 * Preserva status/headers e, quando possível, `url`/`redirected`/`type`.
 */
export function wrapResponseBodyWithTimeout(res: Response, opts: BodyTimeoutOptions = {}): Response {
  const totalTimeoutMs = opts.totalTimeoutMs && opts.totalTimeoutMs > 0 ? opts.totalTimeoutMs : 0;
  const idleTimeoutMs = opts.idleTimeoutMs && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : 0;
  const bodyAny = res.body as any;
  if (
    (!totalTimeoutMs && !idleTimeoutMs) ||
    !bodyAny ||
    typeof bodyAny.getReader !== "function" ||
    res.status === 204 ||
    res.status === 205 ||
    res.status === 304
  ) {
    opts.onSettled?.();
    return res;
  }

  const reader = bodyAny.getReader();
  let settled = false;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (settled) return;
    settled = true;
    if (totalTimer) clearTimeout(totalTimer);
    if (idleTimer) clearTimeout(idleTimer);
    totalTimer = null;
    idleTimer = null;
    try {
      reader.releaseLock();
    } catch {}
    opts.onSettled?.();
  };

  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const fail = () => {
    if (settled) return;
    try {
      opts.onTimeout?.();
    } catch {}
    try {
      streamController?.error(createTimeoutError());
    } catch {}
    // Cancela o corpo subjacente para liberar o socket.
    Promise.resolve(reader.cancel()).catch(() => {});
    cleanup();
  };
  const armIdle = () => {
    if (!idleTimeoutMs || settled) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(fail, idleTimeoutMs);
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (totalTimeoutMs) totalTimer = setTimeout(fail, totalTimeoutMs);
      armIdle();
    },
    async pull(controller) {
      // Relógio de idle só enquanto esperamos byte do upstream: arma
      // no pull e desarma assim que o read resolve. Deixar armado
      // entre pulls punia consumidor lento/pausado (backpressure a
      // jusante) como se o upstream tivesse travado.
      armIdle();
      try {
        const { done, value } = await reader.read();
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = null;
        if (settled) return;
        if (done) {
          cleanup();
          try {
            controller.close();
          } catch {}
          return;
        }
        if (value) controller.enqueue(value);
      } catch (err) {
        if (settled) return;
        cleanup();
        try {
          controller.error(err);
        } catch {}
      }
    },
    async cancel(reason) {
      cleanup();
      try {
        await reader.cancel(reason);
      } catch {}
    },
  });

  const wrapped = new Response(stream, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
  for (const prop of ["url", "redirected", "type"] as const) {
    try {
      Object.defineProperty(wrapped, prop, { value: (res as any)[prop], configurable: true });
    } catch {}
  }
  return wrapped;
}

export interface ValidatedRedirectOptions extends RequestInit {
  maxRedirects?: number;
  validateUrl?: (url: URL) => Promise<boolean> | boolean;
  checkPrivateHost?: (hostname: string) => Promise<boolean>;
  /**
   * Deadline total da operação. Por padrão (`timeoutScope: "total"`)
   * cobre headers + redirects + leitura do corpo — o timer NÃO é limpo
   * ao receber os headers. Para streaming de corpo grande, use
   * `timeoutScope: "headers"` + `bodyIdleTimeoutMs`.
   */
  timeoutMs?: number;
  timeoutScope?: "total" | "headers";
  /** Deadline total só do corpo, contado da resposta final. */
  bodyTimeoutMs?: number;
  /** Deadline de inatividade do corpo (streaming longo que progride). */
  bodyIdleTimeoutMs?: number;
}

/**
 * Executa fetch com redirecionamento manual validando cada salto contra SSRF
 * e contra a allowlist específica do endpoint (máximo de `maxRedirects` saltos).
 */
export async function fetchWithValidatedRedirects(
  initialUrl: string,
  options: ValidatedRedirectOptions = {}
): Promise<Response> {
  const {
    maxRedirects = 4,
    validateUrl,
    checkPrivateHost = defaultIsPrivateOrLocalHost,
    timeoutMs,
    timeoutScope = "total",
    bodyTimeoutMs,
    bodyIdleTimeoutMs,
    signal: outerSignal,
    ...restInit
  } = options;
  let currentUrl = initialUrl;

  const hasDeadline = Boolean(timeoutMs && timeoutMs > 0);
  const startedAt = Date.now();
  const controller = hasDeadline || bodyTimeoutMs || bodyIdleTimeoutMs ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onOuterAbort = () => controller?.abort();
  if (controller) {
    if (outerSignal?.aborted) controller.abort();
    else outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
    if (hasDeadline) timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  const releaseDeadline = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    outerSignal?.removeEventListener("abort", onOuterAbort);
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (hasDeadline && Date.now() - startedAt >= (timeoutMs as number)) {
        throw createTimeoutError("Tempo limite excedido antes do redirecionamento.");
      }
      const upstreamRes = await fetch(currentUrl, {
        ...restInit,
        redirect: "manual",
        signal: controller ? controller.signal : outerSignal,
      });

      if (![301, 302, 303, 307, 308].includes(upstreamRes.status)) {
        // Resposta final: o deadline total continua valendo durante a
        // leitura do corpo (wrap só limpa o timer no fim do stream).
        const remainingTotal =
          hasDeadline && timeoutScope === "total"
            ? Math.max(0, (timeoutMs as number) - (Date.now() - startedAt))
            : 0;
        const bodyTotal = Math.min(
          remainingTotal || Number.POSITIVE_INFINITY,
          bodyTimeoutMs && bodyTimeoutMs > 0 ? bodyTimeoutMs : Number.POSITIVE_INFINITY
        );
        if (controller && (Number.isFinite(bodyTotal) || bodyIdleTimeoutMs)) {
          if (bodyTotal <= 0) {
            try {
              await upstreamRes.body?.cancel?.();
            } catch {}
            controller.abort();
            throw createTimeoutError();
          }
          return wrapResponseBodyWithTimeout(upstreamRes, {
            totalTimeoutMs: Number.isFinite(bodyTotal) ? bodyTotal : undefined,
            idleTimeoutMs: bodyIdleTimeoutMs,
            onTimeout: () => controller.abort(),
            onSettled: releaseDeadline,
          });
        }
        releaseDeadline();
        return upstreamRes;
      }

      const location = upstreamRes.headers.get("location");
      try {
        await upstreamRes.body?.cancel?.();
      } catch {}

      if (!location) {
        releaseDeadline();
        return upstreamRes;
      }

      if (hop === maxRedirects) {
        throw new RedirectBlockedError("Limite de redirecionamentos excedido.", 502);
      }

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new RedirectBlockedError("Cabeçalho Location de redirecionamento inválido.", 502);
      }

      if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
        throw new RedirectBlockedError("Protocolo inválido no redirecionamento.", 403);
      }

      if (await checkPrivateHost(nextUrl.hostname)) {
        throw new RedirectBlockedError("Redirecionamento para IP privado bloqueado (Anti-SSRF).", 403);
      }

      if (validateUrl && !(await validateUrl(nextUrl))) {
        throw new RedirectBlockedError(`Redirecionamento para domínio '${nextUrl.hostname}' não autorizado.`, 403);
      }

      currentUrl = nextUrl.toString();
    }

    throw new RedirectBlockedError("Limite de redirecionamentos excedido.", 502);
  } catch (err) {
    releaseDeadline();
    throw err;
  }
}

export interface ReadTextWithCapOptions {
  /** Deadline total da leitura (texto/HTML/manifesto). */
  timeoutMs?: number;
  /** Deadline de inatividade entre chunks. */
  idleTimeoutMs?: number;
}

/**
 * Lê um corpo de resposta de texto até `maxBytes` via stream (com fallback seguro para mocks)
 * para evitar OOM em manifestos ou respostas gigantes. Com `timeoutMs`/
 * `idleTimeoutMs`, corpo travado retorna `{ exceeded: true, timedOut: true }`
 * e é cancelado, em vez de pendurar o chamador.
 */
export async function readTextWithCap(
  res: Response,
  maxBytes = 2 * 1024 * 1024,
  opts: ReadTextWithCapOptions = {}
): Promise<{ text: string; exceeded: boolean; timedOut?: boolean }> {
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 0;
  const idleTimeoutMs = opts.idleTimeoutMs && opts.idleTimeoutMs > 0 ? opts.idleTimeoutMs : 0;
  const startedAt = Date.now();

  const contentLength = Number(res.headers?.get?.("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {}
    return { text: "", exceeded: true };
  }

  const withDeadline = async <T>(promise: Promise<T>): Promise<T> => {
    const budgets: number[] = [];
    if (timeoutMs) budgets.push(timeoutMs - (Date.now() - startedAt));
    if (idleTimeoutMs) budgets.push(idleTimeoutMs);
    if (!budgets.length) return promise;
    const budget = Math.min(...budgets);
    if (budget <= 0) throw createTimeoutError();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(createTimeoutError()), budget);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const bodyAny = res.body as any;
  if (!bodyAny || typeof bodyAny.getReader !== "function") {
    try {
      const t = typeof res.text === "function"
        ? await withDeadline(res.text())
        : Buffer.from(await withDeadline(res.arrayBuffer())).toString("utf-8");
      if (Buffer.byteLength(t, "utf8") > maxBytes) {
        return { text: "", exceeded: true };
      }
      return { text: t, exceeded: false };
    } catch (err) {
      if (isTimeoutError(err)) return { text: "", exceeded: true, timedOut: true };
      throw err;
    }
  }

  const reader = bodyAny.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await withDeadline(reader.read());
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {}
          return { text: "", exceeded: true };
        }
        chunks.push(Buffer.from(value));
      }
    }
  } catch (err) {
    if (isTimeoutError(err)) {
      try {
        await reader.cancel();
      } catch {}
      return { text: "", exceeded: true, timedOut: true };
    }
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return { text: Buffer.concat(chunks).toString("utf-8"), exceeded: false };
}

/**
 * Variante binária do readTextWithCap: lê até `maxBytes` e devolve os
 * bytes crus (legenda em windows-1252/UTF-16 precisa do decode próprio
 * do chamador; decodificar como UTF-8 aqui quebraria os acentos).
 */
export async function readBytesWithCap(
  res: Response,
  maxBytes = 2 * 1024 * 1024
): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  const contentLength = Number(res.headers?.get?.("content-length") || "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    try { await res.body?.cancel?.(); } catch {}
    return { bytes: new Uint8Array(), exceeded: true };
  }
  const bodyAny = res.body as any;
  if (!bodyAny || typeof bodyAny.getReader !== "function") {
    const buf = new Uint8Array(await res.arrayBuffer());
    return buf.byteLength > maxBytes
      ? { bytes: new Uint8Array(), exceeded: true }
      : { bytes: buf, exceeded: false };
  }
  const reader = bodyAny.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          return { bytes: new Uint8Array(), exceeded: true };
        }
        chunks.push(value);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, exceeded: false };
}

/** JSON com teto de bytes; null em corpo gigante/inválido (nunca OOM). */
export async function readJsonWithCap(res: Response, maxBytes = 2 * 1024 * 1024): Promise<any> {
  const { text, exceeded } = await readTextWithCap(res, maxBytes);
  if (exceeded || !text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * HTML de player de terceiros servido same-origin (watchplayer/myembed/
 * embed-player): CSP `sandbox` SEM allow-same-origin força origem opaca
 * mesmo em navegação top-level (o atributo sandbox do iframe do cliente
 * não cobre abrir a URL direto na aba). Script deles não lê DOM/cookies/
 * storage do Play Infinity, não abre popup e não sequestra a aba.
 * allow-presentation preserva Cast/presentation; fullscreen/PiP/autoplay
 * são permissions-policy do iframe pai, não tokens de sandbox.
 */
export const PROXY_HTML_SANDBOX_CSP = "sandbox allow-scripts allow-presentation";
export const EMBED_HTML_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-presentation";

/**
 * Shim p/ origem opaca, injetado ANTES de qualquer script do player:
 * - localStorage/sessionStorage/document.cookie lançam SecurityError em
 *   origem opaca; player que lê sem try/catch morria na abertura. Shim em
 *   memória (mesma técnica do sanitizador do embed-player). Persistência
 *   entre aberturas se perde (skip-duration/A-V sync viram sessão) — o
 *   modal/skin guardam posição/volume do lado de cá via postMessage.
 * - window.location.origin === "null" em origem opaca: código nosso usa
 *   window.__PI_OWN_ORIGIN__ (derivado do href, que continua sendo a URL
 *   real) em vez de location.origin.
 */
export const OPAQUE_ORIGIN_SHIM_JS = `(function(){try{window.__PI_OWN_ORIGIN__=new URL(window.location.href).origin;}catch(e){window.__PI_OWN_ORIGIN__="";}
function shim(name){try{window[name].getItem("");}catch(e){var mem={};try{Object.defineProperty(window,name,{configurable:true,get:function(){return{getItem:function(k){return Object.prototype.hasOwnProperty.call(mem,k)?mem[k]:null;},setItem:function(k,v){mem[k]=String(v);},removeItem:function(k){delete mem[k];},clear:function(){mem={};},key:function(i){return Object.keys(mem)[i]||null;},get length(){return Object.keys(mem).length;}};}});}catch(e2){}}}
shim("localStorage");shim("sessionStorage");
try{document.cookie;}catch(e){try{Object.defineProperty(document,"cookie",{configurable:true,get:function(){return "";},set:function(){}});}catch(e2){}}})();`;
export const OPAQUE_ORIGIN_SHIM_TAG = `<script>${OPAQUE_ORIGIN_SHIM_JS}</script>`;

/**
 * CSP restritiva dos wrappers PRÓPRIOS de player servidos em /api/*
 * (saimo/streamberry/anidigital/byse/md/st): o helmet de /api/* desliga
 * CSP p/ HTML de terceiro, mas aqui o HTML/script é nosso e toda a
 * mídia/conexão já passa pelos proxies same-origin (manifestos
 * reescritos, legenda com origin check, renovação BYSE same-origin).
 * Logo: script/style inline + self, mídia/conexão só self (+blob: p/
 * MSE do md/st e worker do hls.js), nada de frame/form/base/objeto e
 * frame-ancestors 'self' (abrir a URL direto na aba não vira página
 * embutível por terceiros nem sequestra navegação).
 *
 * RESIDUAL nomeado (sem sandbox): o script do wrapper roda same-origin
 * — 'unsafe-inline' é exigido pelo script embutido e sandbox sem
 * allow-same-origin NÃO foi ligado porque quebraria reprodução sem
 * prova em aparelho: renovação BYSE faz fetch JSON same-origin sem
 * ACAO (origem opaca = CORS morto), legenda do MixDrop exige
 * _subUrl.origin === location.origin ("null" reprova), Artplayer
 * (CDN) pode tocar storage e hls.js/MSE em origem opaca não foram
 * provados. Sandbox COM allow-same-origin+allow-scripts é escapável
 * (script same-origin remove o atributo) — não finge isolamento.
 * A CSP limita o estrago de uma injeção no wrapper: sem connect/img/
 * form p/ fora (exceção md: poster https + script do jsdelivr), sem
 * frame/base/object. Ligar sandbox de verdade exige shim de
 * storage/origem + ACAO nas rotas de renovação + teste em aparelho,
 * como foi feito p/ watchplayer/myembed (PROXY_HTML_SANDBOX_CSP).
 */
export interface OwnWrapperCspOptions {
  /** Origens de script extras provadas (md: Artplayer no jsdelivr). */
  extraScriptSrc?: readonly string[];
  /** Poster de provedor https (md): img-src https: (beacon residual). */
  imgHttps?: boolean;
}

export function ownWrapperCsp(opts: OwnWrapperCspOptions = {}): string {
  const extraScript = (opts.extraScriptSrc || []).filter((src) => /^https:\/\/[a-z0-9.-]+$/i.test(src));
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${extraScript.length ? " " + extraScript.join(" ") : ""}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${opts.imgHttps ? " https:" : ""}`,
    "media-src 'self' blob:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "font-src 'self' data:",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/** CSP restritiva + nosniff explícito num wrapper próprio (HTML e
 * páginas de erro silenciosas do mesmo handler). */
export function setOwnWrapperHtmlHeaders(
  res: { setHeader(name: string, value: string): unknown },
  opts: OwnWrapperCspOptions = {}
): void {
  res.setHeader("Content-Security-Policy", ownWrapperCsp(opts));
  res.setHeader("X-Content-Type-Options", "nosniff");
}
