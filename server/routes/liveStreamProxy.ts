import { Router } from "express";
import { isPrivateOrLocalHost, isAllowedLiveStreamingDomain, createOpaqueProxyToken, readOpaqueProxyToken, verifyProxySignature } from "../utils/helpers";
import { readTextWithCap, fetchWithValidatedRedirects } from "../utils/httpSecurity";
import { pipeUpstreamToResponse, proxyMediaFraming } from "../utils/proxyStream";
import { liveChunkCache, liveVariantRefreshCache } from "../utils/caches";
import { Readable } from "stream";
import { forceTokenRefresh } from "../services/saimoLiveTokenWatcher";
import { filterLivePlaylistLines, extractLiveMasterVariantUrl, resolveLiveSegmentContentType, classifyLiveHlsUriTag, liveUpstreamRangeHeader } from "../utils/liveHlsPlaylist";
import { applyViewerCors } from "../utils/viewerCors";

// Proxy HLS de TV ao vivo extraído de videoScrapers.ts (refatoração Fase 2,
// sem mudança de comportamento): GET /api/live-stream-proxy. Estado somente
// via caches importados (singletons em ../utils/caches).
const router = Router();

/** Erro do proxy live nunca é cacheável: send() cru virava text/html
 *  sem Cache-Control e navegador/CDN guardavam o erro p/ a URL do
 *  manifesto/segmento. Todo erro sai no-store + text/plain. */
export function sendLiveProxyError(res: any, status: number, message: string) {
  if (res.headersSent) {
    // Passthrough já entregando mídia: status/send aqui lança
    // ERR_HTTP_HEADERS_SENT ou anexa o texto de erro ao segmento
    // (corrompe o TS). Headers enviados = só resta destruir a
    // resposta (mesmo contrato do MixDrop/subtitles).
    try { res.destroy?.(); } catch {}
    return res;
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.removeHeader?.("Content-Length");
  res.removeHeader?.("Content-Range");
  return res.status(status).send(message);
}

/** Erro decidido com o corpo upstream ainda não consumido (HTML de
 *  erro, status !ok, redirect inválido...): cancela o body E aborta o
 *  fetch do hop. Sem isso o socket ficava aberto baixando pra ninguém
 *  (o timeout do fetch só cobre os headers) até o upstream fechar.
 *  Cancel é fire-and-forget: body travado por reader rejeita na hora
 *  e quem garante a derrubada é o abort. */
export function discardLiveUpstreamBody(
  upstreamRes: { body?: { cancel?: () => Promise<unknown> } | null } | null | undefined,
  controller?: { abort: () => void } | null,
): void {
  try { void upstreamRes?.body?.cancel?.()?.catch(() => {}); } catch {}
  try { controller?.abort(); } catch {}
}

/** Página HTML de erro/login do upstream (200) não é mídia nem manifesto. */
export function isLiveHtmlErrorBody(contentType: string, text: string | null): boolean {
  if (/text\/html/i.test(contentType || "")) return true;
  if (!text) return false;
  const head = text.trimStart().slice(0, 512).toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html") || head.includes("<head");
}

/** Duração alvo do segmento sintético de TS contínuo (ver abaixo). */
export const CONTINUOUS_TS_SEGMENT_SECONDS = 6;
/** Teto de bytes do segmento sintético (~11 Mbps × 6s): burst de
 *  backlog do upstream não vira fragmento gigante na RAM do player. */
export const CONTINUOUS_TS_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Corta um stream MPEG-TS CONTÍNUO (sem EOF: canal .ts/up.kiwi que só
 * entrega bytes para sempre) num fragmento HLS finito.
 *
 * Sem o corte, a playlist sintética apontava o "segmento" para o
 * stream infinito e o hls.js nunca completava o fragmento
 * (fragLoadingTimeOut de 30s → retry → troca de servidor): o canal
 * nunca tocava. Aqui o fragmento encerra limpo (EOF) após
 * `maxMs` contados do PRIMEIRO byte (setup da conexão não conta;
 * stream ao vivo entrega ~tempo real, então ~maxMs de mídia) ou
 * `maxBytes`, o que vier primeiro — sempre em fronteira de pacote TS
 * de 188 bytes quando o stream é TS de verdade (sync 0x47), para o
 * demuxer não receber pacote partido. EOF natural do upstream antes
 * do corte entrega tudo, inclusive o resto < 188 bytes.
 *
 * Só é aplicado a pedidos marcados `continuous_ts=1` (gerados pela
 * própria playlist sintética): segmento real de playlist HLS, chave,
 * init fMP4 etc. seguem o pipe integral de sempre.
 */
export function continuousTsSegmentChunks(
  source: AsyncIterable<Buffer> & { destroy?: () => void },
  options: {
    maxMs?: number;
    maxBytes?: number;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (handle: unknown) => void;
  } = {},
): AsyncGenerator<Buffer> {
  return (async function* (): AsyncGenerator<Buffer> {
  const maxMs = options.maxMs && options.maxMs > 0 ? options.maxMs : CONTINUOUS_TS_SEGMENT_SECONDS * 1000;
  const maxBytes = options.maxBytes && options.maxBytes > 0 ? options.maxBytes : CONTINUOUS_TS_MAX_BYTES;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms);
    if (typeof (timer as any)?.unref === "function") (timer as any).unref();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as any));
  const iterator = source[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  let isTs: boolean | null = null;
  let sent = 0;
  let deadline: Promise<"timeout"> | null = null;
  let deadlineTimer: unknown;
  try {
    for (;;) {
      if (!deadline && isTs !== null) {
        // Relógio só arma com o primeiro byte na mão.
        deadline = new Promise<"timeout">((resolve) => {
          deadlineTimer = setTimer(() => resolve("timeout"), maxMs);
        });
      }
      const next = deadline
        ? await Promise.race([
            iterator.next().then((result) => ({ kind: "chunk" as const, result })),
            deadline.then(() => ({ kind: "timeout" as const, result: null })),
          ])
        : { kind: "chunk" as const, result: await iterator.next() };
      if (next.kind === "timeout") break; // fragmento fecha limpo; próximo abre upstream fresco
      const result = next.result as IteratorResult<Buffer>;
      if (result.done) {
        if (pending.length > 0) yield pending; // EOF natural: entrega o resto
        return;
      }
      const chunk = Buffer.isBuffer(result.value) ? result.value : Buffer.from(result.value as any);
      if (chunk.length === 0) continue;
      if (isTs === null) isTs = chunk[0] === 0x47;
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      // TS: só pacotes inteiros de 188. Não-TS: repassa como veio.
      let flushable = isTs ? pending.length - (pending.length % 188) : pending.length;
      const room = maxBytes - sent;
      if (flushable > room) {
        flushable = isTs ? room - (room % 188) : room;
        if (flushable > 0) yield pending.subarray(0, flushable);
        break;
      }
      if (flushable > 0) {
        yield pending.subarray(0, flushable);
        sent += flushable;
        pending = pending.subarray(flushable);
      }
      if (sent >= maxBytes) break;
    }
  } finally {
    if (deadlineTimer !== undefined) clearTimer(deadlineTimer);
    // Corte/timeout/erro/cliente fechou: não seguir baixando o canal.
    try { source.destroy?.(); } catch {}
    try { void iterator.return?.(); } catch {}
  }
  })();
}

  // ==========================================
  // API TV AO VIVO: PROXY HLS ANTI-CORS & CATÁLOGO DE CANAIS
  // ========================================================
  // Cache em memória de alta performance para chunks (.ts) de TV ao vivo (TTL de 15 segundos)
  
  

  router.options("/api/live-stream-proxy", (req, res) => {
    applyViewerCors(req, res);
    return res.status(204).end();
  });
  router.get("/api/live-stream-proxy", async (req, res) => {
    // Fora do try: o catch final precisa descartar (cancel+abort) o
    // corpo upstream se a falha acontecer com ele ainda aberto.
    let upstreamRes: Response | undefined;
    let activeFetchController: AbortController | null = null;
    try {
      // 1. Controle de CORS estrito (impede que sites de terceiros usem
      // nosso proxy para economizar banda). Inclui o receiver do
      // Chromecast (gstatic/cast.google.com): sem ele o cast do Live
      // tomava 403 aqui e a TV nunca tocava. Origem opaca ("null",
      // sandbox) e sem Origin seguem com "*"; token/allowlist autorizam.
      if (!applyViewerCors(req, res)) {
        return sendLiveProxyError(res, 403, "Acesso negado: Origem não autorizada.");
      }

      // tok= opaco cifrado (emitido por nós: Xtream/external/saimo/
      // playlist reescrita) decifra pra URL upstream sem expô-la.
      // url=+sig= legado continua aceito (URLs montadas no cliente).
      const tokUrl = readOpaqueProxyToken(req.query.tok);
      if (req.query.tok && !tokUrl) return sendLiveProxyError(res, 403, "Token inválido ou expirado.");
      const rawUrl = tokUrl || (req.query.url as string);
      if (!rawUrl) return sendLiveProxyError(res, 400, "URL ausente");

      let parsed: URL;
      try {
        parsed = new URL(rawUrl.trim());
      } catch {
        return sendLiveProxyError(res, 400, "Formato de URL inválido");
      }

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return sendLiveProxyError(res, 403, "Protocolo inválido.");
      }

      // 2. Proteção Anti-SSRF (Resolução DNS ativa de IPv4/IPv6) e Allowlist de domínios homologados
      if (await isPrivateOrLocalHost(parsed.hostname)) {
        return sendLiveProxyError(res, 403, "Acesso a IP privado, local ou metadados de nuvem bloqueado (Anti-SSRF).");
      }

      const signature = req.query.sig as string;
      const isSignatureValid = Boolean(tokUrl) || Boolean(signature && verifyProxySignature(rawUrl, signature));

      if (!isSignatureValid && !isAllowedLiveStreamingDomain(parsed.hostname)) {
        return sendLiveProxyError(res, 403, "Domínio não autorizado para proxy de streaming.");
      }

      // Verifica cache em memória apenas para manifestos/playlists (.m3u8), sem acumular vídeos pesados na RAM
      const isExplicitSegment = req.query.is_segment === "true";
      const agenteRaw = typeof req.query.agente === "string" ? req.query.agente : "";
      const agente = agenteRaw.length <= 200 && !/[\r\n]/.test(agenteRaw) ? agenteRaw : "";
      const safeReferer = (() => {
        const r = typeof req.query.referer === "string" ? req.query.referer : "";
        try { const u = new URL(r); return u.protocol === "http:" || u.protocol === "https:" ? r : ""; } catch { return ""; }
      })();
      const agenteParam = agente ? `&agente=${encodeURIComponent(agente)}` : "";
      const cacheKey = JSON.stringify([rawUrl, agente, req.query.referer || "", isExplicitSegment]);
      
      // Leitura coerente com a escrita: o cache é gravado p/ todo
      // manifesto provado (is_manifest=true ou farejado, mesmo sem
      // .m3u8 na URL — variantes reescritas); ler só com .m3u8 fazia
      // essas entradas nascerem mortas. Segmento explícito nunca lê
      // (chave separa e escrita de manifesto não acontece p/ ele).
      const cached = !isExplicitSegment ? liveChunkCache.get(cacheKey) : null;
      if (cached && cached.expires > Date.now()) {
        res.setHeader("Content-Type", cached.contentType);
        // Playlist live é mutável (novos segmentos a cada poucos segundos):
        // nada de immutable nem no cache hit, senão navegador/CDN servem
        // manifesto velho e o player trava no fim da janela.
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.setHeader("X-Cache-Status", "HIT-MEMORY");
        return res.send(cached.buffer);
      }

      // NOVO: Recuperação de Variante /auth/
      // Se estamos pedindo uma variante com ?master=... e ela não está no cache ou o request direto der 502,
      // nós podemos recarregar a URL mestre no backend para pegar a nova variante.
      const mtokUrl = readOpaqueProxyToken(req.query.mtok);
      const masterUrl = mtokUrl || (req.query.master as string);
      const vidxRaw = req.query.vidx as string;
      const vidx = /^\d{1,3}$/.test(vidxRaw || "") ? vidxRaw : "";
      const masterSig = req.query.msig as string;
      const masterAuthorized = Boolean(mtokUrl) || Boolean(masterUrl && masterSig && verifyProxySignature(masterUrl, masterSig));

      if (masterUrl && vidx && masterAuthorized) {
        const variantKey = `${masterUrl}|${vidx}`;
        const freshVariantUrl = liveVariantRefreshCache.get(variantKey);
        // Se a gente já refrescou recentemente e tem o link novo, repassa pra url atual
        if (freshVariantUrl && freshVariantUrl !== rawUrl) {
           // Variante cacheada só entra revalidada (host privado ou fora
           // da allowlist sem assinatura não vira fetch do servidor).
           try {
             const fv = new URL(freshVariantUrl);
             if ((fv.protocol === "http:" || fv.protocol === "https:") &&
                 !(await isPrivateOrLocalHost(fv.hostname)) &&
                 (isSignatureValid || isAllowedLiveStreamingDomain(fv.hostname))) {
               req.query.url = freshVariantUrl;
             }
           } catch {}
        }
      }

      let currentUrl = (req.query.url as string) || rawUrl; // Definido logo após a possível reescrita do cache

      // Troca de canal/cliente fechou: aborta upstream (headers, corpo
      // do manifesto e pipe de segmento) em vez de baixar à toa até o
      // timeout. res 'close' + !writableEnded (req 'close' de GET sem
      // body dispara ao ler o pedido). Combinado com o timeout de
      // 12s de cada fetch no loop abaixo, sem quebrar redirects:
      // cada hop tem controller próprio ligado a este sinal.
      const clientController = new AbortController();
      res.once("close", () => {
        if (!res.writableEnded) clientController.abort();
      });

      // 3. Headers seguros: sem forjar IP arbitrário de terceiros
      const headers: Record<string, string> = {
        "User-Agent": agente || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "*/*"
      };

      if (safeReferer) {
        headers["Referer"] = safeReferer;
      }

      // Range só pra segmento explícito (init fMP4/partial/BYTERANGE):
      // ignorar devolvia o arquivo inteiro como se fosse a fatia e o
      // player nativo/hls.js montava o fragmento errado. Manifesto e
      // TS contínuo sintético nunca levam Range (truncaria a playlist /
      // a fatia não tem offset estável). Identity junto: sem ela o
      // fetch descomprime gzip/br mantendo CL/CE codificados e o
      // framing do 206 vira mismatch.
      const upstreamRange = req.query.continuous_ts === "1"
        ? undefined
        : liveUpstreamRangeHeader(
            typeof req.headers.range === "string" ? req.headers.range : undefined,
            isExplicitSegment,
            currentUrl,
          );
      if (upstreamRange) {
        headers["Range"] = upstreamRange;
        headers["Accept-Encoding"] = "identity";
      }

      let redirects = 0;
      const MAX_REDIRECTS = 5;
      // Refresh de variante e tentativa UNICA por request: sem esta
      // guarda, variante que sempre falha (404/manifesto invalido) com
      // master devolvendo URL dinamica nova a cada fetch fazia o
      // continue abaixo repetir pra sempre, sem incrementar redirects.
      let variantRefreshAttempted = false;
      let upstreamText: string | null = null;
      // activeFetchController (declarado fora do try): controller do
      // hop que entregou o corpo final — o idle-timeout do pipe precisa
      // abortar o fetch subjacente no stall, não só destruir o stream
      // local (a CDN seguia mandando pra ninguém).

      while (redirects < MAX_REDIRECTS) {
        if (clientController.signal.aborted) {
          discardLiveUpstreamBody(upstreamRes, activeFetchController);
          return;
        }
        // currentUrl muda por redirect/refresh/cache: host privado
        // nunca é buscado, venha de onde vier.
        try {
          const cur = new URL(currentUrl);
          if ((cur.protocol !== "http:" && cur.protocol !== "https:") || await isPrivateOrLocalHost(cur.hostname)) {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 403, "Host não permitido.");
          }
        } catch {
          discardLiveUpstreamBody(upstreamRes, activeFetchController);
          return sendLiveProxyError(res, 400, "URL inválida");
        }
        const fetchController = new AbortController();
        activeFetchController = fetchController;
        if (clientController.signal.aborted) fetchController.abort();
        else clientController.signal.addEventListener("abort", () => fetchController.abort(), { once: true });
        const fetchTimeout = setTimeout(() => fetchController.abort(), 12000);
        
        upstreamRes = await fetch(currentUrl, {
          headers,
          redirect: "manual",
          signal: fetchController.signal
        });
        clearTimeout(fetchTimeout);

        // Verificação antecipada de manifesto expirado (mesmo com status 200 OK)
        let isInvalidManifest = false;
        if (upstreamRes.ok && masterUrl && vidx) {
           const cType = upstreamRes.headers.get("content-type") || "";
           const isReqM3U8 = req.query.is_manifest === "true" || currentUrl.includes(".m3u8") || cType.includes("mpegurl");
           if (isReqM3U8) {
              const { text, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024, { timeoutMs: 12000, idleTimeoutMs: 8000 });
              if (exceeded) {
                 isInvalidManifest = true;
                 console.log(`[Proxy] Upstream excedeu limite de tamanho para variante ${vidx}`);
              } else {
                 upstreamText = text;
                 if (!text.includes("#EXTM3U")) {
                    isInvalidManifest = true;
                    console.log(`[Proxy] Upstream 200 mas manifesto inválido. Tentando renovar mestre para variante ${vidx}`);
                 }
              }
           }
        }

        // Redirect NAO e erro de variante: com redirect:"manual", 301..308
        // tambem e !ok, e tratar refresh antes do redirect fazia variante
        // 302 + master com vidx dinamico entrar em loop infinito (continue
        // sem redirects++). Redirect segue o fluxo normal logo abaixo;
        // se o destino falhar, ai sim o refresh (unico) entra.
        const isRedirectStatus = [301, 302, 303, 307, 308].includes(upstreamRes.status);

        // NOVO: Tratamento especial para erro 502/404 em variante associada a um mestre (up.kiwi expire token)
        if (!isRedirectStatus && (!upstreamRes.ok || isInvalidManifest) && !variantRefreshAttempted && masterUrl && vidx && masterAuthorized) {
           variantRefreshAttempted = true;
           // Tenta buscar o mestre de novo e extrair a nova URL da variante respectiva
           try {
             // Redirect do master validado salto a salto (follow cego
             // era SSRF pra host privado via 302 do upstream).
             const mRes = await fetchWithValidatedRedirects(masterUrl, {
               headers,
               signal: AbortSignal.any([clientController.signal, AbortSignal.timeout(8000)]),
               validateUrl: (u) => isSignatureValid || isAllowedLiveStreamingDomain(u.hostname),
             });
             if (!mRes.ok) discardLiveUpstreamBody(mRes, null);
             if (mRes.ok) {
               const { text: mTxt, exceeded: mExceeded } = await readTextWithCap(mRes, 2 * 1024 * 1024, { timeoutMs: 8000, idleTimeoutMs: 5000 });
               if (mExceeded) discardLiveUpstreamBody(mRes, null);
               if (!mExceeded && mTxt.includes("#EXTM3U")) {
                 // vidx é o índice na playlist FILTRADA que o player recebeu
                 // (variantes <480p removidas); contar no master cru
                 // desalinhava e renovava para a variante errada.
                 const newVariant = extractLiveMasterVariantUrl(mTxt, vidx, mRes.url || masterUrl);
                 // Variante nova é URL do upstream: só vira fetch depois
                 // de validar protocolo/host privado/allowlist.
                 let newVariantOk = false;
                 if (newVariant) {
                   try {
                     const nv = new URL(newVariant);
                     newVariantOk = (nv.protocol === "http:" || nv.protocol === "https:") &&
                       !(await isPrivateOrLocalHost(nv.hostname)) &&
                       (isSignatureValid || isAllowedLiveStreamingDomain(nv.hostname));
                   } catch {}
                 }
                 if (newVariant && newVariantOk && newVariant !== currentUrl) {
                    console.log(`[Proxy] Token renovado para a variante ${vidx} (host ${new URL(newVariant).hostname}).`);
                    // Salva no cache para os próximos requests
                    liveVariantRefreshCache.set(`${masterUrl}|${vidx}`, newVariant);
                    discardLiveUpstreamBody(upstreamRes, activeFetchController);
                    currentUrl = newVariant;
                    upstreamText = null; // limpa para o novo fetch
                    // Variante nova = cadeia nova: sem resetar, os
                    // redirects da URL expirada somavam com os da
                    // renovada e estouravam o MAX (502 "muitos
                    // redirecionamentos") mesmo com a variante viva.
                    // A guarda variantRefreshAttempted impede loop.
                    redirects = 0;
                    continue; // Tenta o fetch novamente no while
                 }
               }
             }
           } catch (e) {} // Se falhar buscar o master, ignora e deixa o upstreamRes devolver erro
        }

        if (isRedirectStatus) {
          const location = upstreamRes.headers.get("location");
          if (!location) break;

          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 502, "Location de redirecionamento inválido");
          }

          if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 403, "Protocolo inválido no redirect.");
          }

          if (await isPrivateOrLocalHost(nextUrl.hostname)) {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 403, "Redirecionamento para IP privado bloqueado (Anti-SSRF).");
          }

          if (!isSignatureValid && !isAllowedLiveStreamingDomain(nextUrl.hostname)) {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 403, "Redirecionamento para domínio não autorizado.");
          }

          if (nextUrl.pathname.toLowerCase().endsWith("/error.txt")) {
            forceTokenRefresh().catch(() => {});
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 502, "Canal temporariamente indisponível (error.txt)");
          }

          discardLiveUpstreamBody(upstreamRes, activeFetchController);
          currentUrl = nextUrl.toString();
          redirects++;
        } else {
          break;
        }
      }

      if (redirects >= MAX_REDIRECTS || !upstreamRes) {
        discardLiveUpstreamBody(upstreamRes, activeFetchController);
        return sendLiveProxyError(res, 502, "Muitos redirecionamentos ou falha de proxy");
      }

      if (currentUrl.toLowerCase().includes("/error.txt")) {
        forceTokenRefresh().catch(() => {});
        discardLiveUpstreamBody(upstreamRes, activeFetchController);
        return sendLiveProxyError(res, 502, "Canal temporariamente indisponível (error.txt)");
      }

      if (!upstreamRes.ok) {
        if (upstreamRes.status === 416 && upstreamRange) {
          // BYTERANGE além do EOF: 416 + Content-Range bytes */total é
          // a resposta que o player entende; texto genérico quebrava
          // o retry (mesmo contrato do anime hls-proxy).
          const cr = upstreamRes.headers.get("content-range") || "";
          discardLiveUpstreamBody(upstreamRes, activeFetchController);
          if (/^bytes \*\/\d+$/.test(cr.trim())) res.setHeader("Content-Range", cr.trim());
          res.setHeader("Accept-Ranges", "bytes");
          return res.status(416).end();
        }
        if (upstreamRes.status === 404 && (currentUrl.includes("s25-cloudfront-net.lat") || currentUrl.includes("error.txt"))) {
          forceTokenRefresh().catch(() => {});
        }
        if ([401, 403, 404, 410].includes(upstreamRes.status)) {
          // URL/token morto: não deixar manifesto em cache nem variante
          // "renovada" apontando para o mesmo endereço expirado — o próximo
          // request precisa buscar/renovar do zero.
          liveChunkCache.delete(cacheKey);
          if (masterUrl && vidx) liveVariantRefreshCache.delete(`${masterUrl}|${vidx}`);
        }
        discardLiveUpstreamBody(upstreamRes, activeFetchController);
        return sendLiveProxyError(res, upstreamRes.status, `Upstream status: ${upstreamRes.status}`);
      }

      const finalUrl = upstreamRes.url || currentUrl;
      const contentType = upstreamRes.headers.get("content-type") || "";


      let isM3U8 = !isExplicitSegment && (
        req.query.is_manifest === "true" ||
        rawUrl.includes(".m3u8") || 
        finalUrl.includes(".m3u8") ||
        contentType.includes("mpegurl") || 
        contentType.includes("application/x-mpegURL") ||
        contentType.includes("vnd.apple.mpegurl")
      );

      let sniffedPassthroughStream: Readable | null = null;
      const upstreamContentLength = Number(upstreamRes.headers.get("content-length") || "0");
      const shouldInspectText =
        !isExplicitSegment &&
        upstreamText === null &&
        (!Number.isFinite(upstreamContentLength) || upstreamContentLength <= 2 * 1024 * 1024) &&
        (isM3U8 ||
          rawUrl.includes("up.kiwi") ||
          (!contentType.includes("mp2t") &&
            !contentType.startsWith("video/") &&
            !new URL(finalUrl).pathname.toLowerCase().endsWith(".ts")));

      if (shouldInspectText) {
        if (isM3U8) {
          const { text: cappedText, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024, { timeoutMs: 12000, idleTimeoutMs: 8000 });
          if (exceeded) {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 502, "Manifesto excedeu limite máximo");
          }
          upstreamText = cappedText;
        } else if (upstreamRes.body && typeof (upstreamRes.body as any).getReader === "function") {
          const reader = (upstreamRes.body as any).getReader();
          try {
            const chunks: Buffer[] = [];
            let total = 0;
            let treatedAsBinary = false;
            while (true) {
              // Idle no sniff: corpo pingando/pendurado segurava a
              // requisição sem teto (timeout só cobria os headers).
              let sniffTimer: ReturnType<typeof setTimeout> | undefined;
              const { done, value } = await Promise.race([
                reader.read(),
                new Promise<never>((_, reject) => {
                  sniffTimer = setTimeout(() => reject(new Error("upstream idle")), 8000);
                  if (typeof (sniffTimer as any)?.unref === "function") (sniffTimer as any).unref();
                }),
              ]).finally(() => clearTimeout(sniffTimer));
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              const buf = Buffer.from(value);
              if (chunks.length === 0 && (buf[0] === 0x47 || buf.includes(0x00))) {
                treatedAsBinary = true;
                let firstPending: Buffer | null = buf;
                sniffedPassthroughStream = new Readable({
                  async read() {
                    try {
                      if (firstPending) {
                        const out = firstPending;
                        firstPending = null;
                        this.push(out);
                        return;
                      }
                      const next = await reader.read();
                      if (next.done) this.push(null);
                      else this.push(Buffer.from(next.value));
                    } catch (err) {
                      this.destroy(err as Error);
                    }
                  },
                  destroy(err, cb) {
                    reader.cancel().catch(() => {}).finally(() => cb(err));
                  },
                });
                break;
              }
              total += buf.byteLength;
              if (total > 2 * 1024 * 1024) {
                try { await reader.cancel(); } catch {}
                try { activeFetchController?.abort(); } catch {}
                return sendLiveProxyError(res, 502, "Resposta upstream excedeu limite máximo");
              }
              chunks.push(buf);
            }
            if (!treatedAsBinary) {
              const peekText = Buffer.concat(chunks).toString("utf-8");
              if (peekText.includes("#EXTM3U")) {
                isM3U8 = true;
              }
              upstreamText = peekText;
            }
          } catch (_) {
            // Idle/erro no sniff: reader travado + catch mudo caía no
            // pipe com body locked -> 502 com Cache-Control immutable.
            // Cancela, aborta e responde 502 no-store honesto.
            try { await reader.cancel(); } catch {}
            try { activeFetchController?.abort(); } catch {}
            if (clientController.signal.aborted || res.destroyed) return;
            res.setHeader("Cache-Control", "no-store");
            return sendLiveProxyError(res, 502, "Upstream stream unavailable");
          }
        } else {
          try {
            const { text: peekText, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024, { timeoutMs: 12000, idleTimeoutMs: 8000 });
            if (exceeded) {
              discardLiveUpstreamBody(upstreamRes, activeFetchController);
              return sendLiveProxyError(res, 502, "Resposta upstream excedeu limite máximo");
            }
            if (peekText.includes("#EXTM3U")) {
              isM3U8 = true;
            }
            upstreamText = peekText;
          } catch (_) {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            if (clientController.signal.aborted || res.destroyed) return;
            res.setHeader("Cache-Control", "no-store");
            return sendLiveProxyError(res, 502, "Upstream stream unavailable");
          }
        }
      }

      // HTML de erro/login (200) não desce pro ramo de segmento com
      // Cache-Control immutable: é 502 no-store honesto.
      if (!isM3U8 && isLiveHtmlErrorBody(contentType, upstreamText)) {
        // Body pode nem ter sido farejado (segmento explícito ou
        // content-length > teto de sniff): cancela + aborta, senão o
        // socket da página de erro fica aberto baixando pra ninguém.
        try { sniffedPassthroughStream?.destroy(); } catch {}
        discardLiveUpstreamBody(upstreamRes, activeFetchController);
        return sendLiveProxyError(res, 502, "Upstream stream unavailable");
      }
      if (isM3U8) {
        let text = upstreamText;
        if (text === null) {
          const capped = await readTextWithCap(upstreamRes, 2 * 1024 * 1024, { timeoutMs: 12000, idleTimeoutMs: 8000 });
          if (capped.exceeded) {
            discardLiveUpstreamBody(upstreamRes, activeFetchController);
            return sendLiveProxyError(res, 502, "Manifesto excedeu limite máximo");
          }
          text = capped.text;
        }
        if (!text.includes("#EXTM3U")) {
          discardLiveUpstreamBody(upstreamRes, activeFetchController);
          return sendLiveProxyError(res, 502, "Manifesto inválido recebido da fonte original");
        }
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");

        let cleanText = text;
        const m3uIdx = cleanText.indexOf("#EXTM3U");
        if (m3uIdx !== -1) {
          cleanText = cleanText.slice(m3uIdx);
        }

        const lines = cleanText.split("\n");
        const filteredLines = filterLivePlaylistLines(lines);

        let baseReferer = safeReferer;
        if (!baseReferer) {
          try {
            baseReferer = new URL(finalUrl).origin + "/";
          } catch {
            baseReferer = "";
          }
        }
        const refererParam = baseReferer ? `&referer=${encodeURIComponent(baseReferer)}` : "";

        // Se este for um M3U8 Master (contém sub-manifestos #EXT-X-STREAM-INF)
        const isMasterManifest = filteredLines.some(l => l.startsWith("#EXT-X-STREAM-INF"));
        const masterParam = isMasterManifest ? `&mtok=${createOpaqueProxyToken(finalUrl)}` : "";

        let lastTag = "";
        let variantIndex = 0;
        const rewritten = filteredLines.map(line => {
          const trimmed = line.trim();
          if (!trimmed) return line;

          if (trimmed.startsWith("#")) {
            lastTag = trimmed.split(":")[0];
            return trimmed.replace(/URI="([^"]+)"/g, (match, uri) => {
              try {
                const fullUri = uri.startsWith("http") ? uri : new URL(uri, finalUrl).toString();
                if (fullUri.includes("plutotv.net")) return `URI="${fullUri}"`;
                // Por tipo de tag: sub-playlist (EXT-X-MEDIA/I-FRAME/
                // RENDITION-REPORT) vai is_manifest=true p/ rewrite interno
                // (senão o HLS.js recebe URL direta e bate CORS); chave AES,
                // init segment e partial vão is_segment=true (binário, sem
                // validação #EXTM3U — como manifesto davam 502 e o canal
                // criptografado/fMP4 nunca abria).
                const kindParam = classifyLiveHlsUriTag(trimmed, uri) === "manifest"
                  ? "is_manifest=true"
                  : "is_segment=true";
                return `URI="/api/live-stream-proxy?tok=${createOpaqueProxyToken(fullUri)}${refererParam}${agenteParam}&${kindParam}"`;
              } catch {
                return `URI="${uri}"`;
              }
            });
          }

          try {
            const fullSegUrl = trimmed.startsWith("http") ? trimmed : new URL(trimmed, finalUrl).toString();
            if (fullSegUrl.includes("plutotv.net")) return fullSegUrl;
            
            // É uma URI solta (variante num mestre ou segmento numa variante)
            const isStreamManifest = lastTag === "#EXT-X-STREAM-INF" || isMasterManifest;
            const segParam = isStreamManifest ? `&is_manifest=true${masterParam}&vidx=${variantIndex++}` : "&is_segment=true";
            
            return `/api/live-stream-proxy?tok=${createOpaqueProxyToken(fullSegUrl)}${refererParam}${agenteParam}${segParam}`;
          } catch {
            return trimmed;
          }
        }).join("\n");
        
        const rewrittenBuffer = Buffer.from(rewritten, "utf-8");
        // Em live streaming contínuo com fragmentos curtos (2s), o manifesto M3U8 deve ser sempre ultra-fresco
        liveChunkCache.set(cacheKey, {
          buffer: rewrittenBuffer,
          contentType: "application/vnd.apple.mpegurl; charset=utf-8",
          expires: Date.now() + 500
        });

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        return res.send(rewrittenBuffer);
      }

      // Se não for M3U8 e for uma requisição direta de canal MPEG-TS (sem ser requisição de segmento interno),
      // gera uma playlist HLS sob demanda para que reprodutores HLS/Hls.js no navegador possam reproduzir o stream MPEG-TS
      if (!isExplicitSegment && (rawUrl.includes("up.kiwi") || contentType.includes("mp2t") || new URL(finalUrl).pathname.toLowerCase().endsWith(".ts"))) {
        // Libera explicitamente o corpo upstream se ainda não foi lido
        if (sniffedPassthroughStream) {
          try {
            sniffedPassthroughStream.destroy();
          } catch (_) {}
          sniffedPassthroughStream = null;
          try { activeFetchController?.abort(); } catch {}
        } else if (upstreamText === null) {
          discardLiveUpstreamBody(upstreamRes, activeFetchController);
        }

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        // O upstream é TS contínuo sem EOF: cada "segmento" é um corte
        // finito dele (continuous_ts=1 → continuousTsSegmentChunks),
        // senão o fragmento nunca completa no player. Dois segmentos
        // na janela: o hls.js carrega o próximo assim que o anterior
        // fecha (~6s de download em tempo real), então a emenda fica
        // perto da borda ao vivo em vez de esperar o reload da
        // playlist. Sequência avança no mesmo passo do EXTINF
        // (antes: seq a cada 4s com EXTINF 6 — SN pulava/repetia).
        // 6000ms = CONTINUOUS_TS_SEGMENT_SECONDS (literal p/ o bloco
        // seguir autossuficiente, como era antes do corte).
        const seq = Math.floor(Date.now() / 6000);
        const manifest = [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:6",
          `#EXT-X-MEDIA-SEQUENCE:${seq}`,
          ...[seq, seq + 1].flatMap((segmentSeq) => [
            "#EXTINF:6.0,",
            `/api/live-stream-proxy?tok=${createOpaqueProxyToken(finalUrl)}${agenteParam}${safeReferer ? `&referer=${encodeURIComponent(safeReferer)}` : ""}&is_segment=true&continuous_ts=1&_ts=${segmentSeq}`,
          ]),
        ].join("\n");
        return res.send(manifest);
      }

      let finalContentType = contentType || "video/MP2T";
      if (isExplicitSegment && !contentType.includes("mpegurl")) {
        // Segmento TS vira MP2T, mas init segment fMP4 (EXT-X-MAP/.m4s),
        // faixa AAC, legenda VTT e chave AES (EXT-X-KEY) não podem ser
        // forçados a MP2T — quebra player nativo/Safari com nosniff. A
        // extensão decide quando o upstream mascara o Content-Type.
        finalContentType = resolveLiveSegmentContentType(finalUrl, contentType);
      }
      // Corte finito SÓ do segmento sintético de TS contínuo
      // (continuous_ts=1, gerado pela playlist acima). Arquivo finito
      // com Content-Length dentro do teto entrega inteiro como antes;
      // sem tamanho (chunked ao vivo) ou gigante, corta em ~6s/8MB
      // p/ o fragmento completar. Segmento real de playlist HLS não
      // traz a marca e segue integral — canal que funciona não muda.
      const isContinuousTsSegment =
        isExplicitSegment &&
        req.query.continuous_ts === "1" &&
        !(upstreamContentLength > 0 && upstreamContentLength <= CONTINUOUS_TS_MAX_BYTES);
      // Segmento explícito: framing (status/CL/CR/CE) validado ANTES
      // dos headers — com Range repassado, devolver 200 chunked com a
      // fatia (ou CL/CR crus de 206 com CL total/gzip) quebrava
      // BYTERANGE/fMP4 no player nativo e virava CONTENT_LENGTH_
      // MISMATCH. 206 inválido é 502 honesto; 200 codificado segue
      // chunked sem CL. TS contínuo sintético fica fora (corte finito,
      // sem CL prometido).
      let segmentFraming: ReturnType<typeof proxyMediaFraming> | null = null;
      if (isExplicitSegment && !isContinuousTsSegment && upstreamText === null) {
        segmentFraming = proxyMediaFraming({
          status: upstreamRes.status,
          contentLength: upstreamRes.headers.get("content-length"),
          contentRange: upstreamRes.headers.get("content-range"),
          contentEncoding: upstreamRes.headers.get("content-encoding"),
          requestedRange: upstreamRange ?? null,
        });
        if (!segmentFraming.ok) {
          discardLiveUpstreamBody(upstreamRes, activeFetchController);
          return sendLiveProxyError(res, 502, "Segmento com enquadramento inválido");
        }
        res.status(segmentFraming.status);
        res.setHeader("Accept-Ranges", "bytes");
        if (segmentFraming.contentLength !== null) {
          res.setHeader("Content-Length", String(segmentFraming.contentLength));
        }
        if (segmentFraming.contentRange) {
          res.setHeader("Content-Range", segmentFraming.contentRange);
        }
      }
      res.setHeader("Content-Type", finalContentType);
      res.setHeader(
        "Cache-Control",
        isContinuousTsSegment
          ? "no-cache, no-store, must-revalidate"
          : upstreamRange
            // Fatia BYTERANGE: cache compartilhado sem Vary serviria a
            // fatia errada pra outro Range da mesma URL.
            ? "private, max-age=60"
            : "public, max-age=60, immutable",
      );
      if (upstreamRange) res.setHeader("Vary", "Origin, Range");

      if (upstreamText !== null) {
        return res.send(Buffer.from(upstreamText, "utf-8"));
      } else if (sniffedPassthroughStream || upstreamRes.body) {
        const upstreamStream = sniffedPassthroughStream || Readable.fromWeb(upstreamRes.body as any);
        const stream = isContinuousTsSegment
          ? Readable.from(continuousTsSegmentChunks(upstreamStream as AsyncIterable<Buffer> & { destroy?: () => void }))
          : upstreamStream;
        // Idle-timeout + erro da origem + fechamento do cliente:
        // pipe() puro pendurava resposta/socket em stall/reset. No
        // stall, onTimeout aborta o fetch upstream além de destruir o
        // stream (sem isso a CDN seguia ocupando socket/banda).
        pipeUpstreamToResponse(stream, res, {
          idleMs: 15000,
          expectedBytes: segmentFraming?.ok ? segmentFraming.expectedBytes : null,
          onTimeout: () => { try { activeFetchController?.abort(); } catch {} },
        });
        return;
      } else {
        return res.end();
      }
    } catch (err: any) {
      // Falha com corpo upstream ainda aberto (fetch ok, erro depois):
      // cancela + aborta em vez de deixar o socket baixando pra ninguém.
      discardLiveUpstreamBody(upstreamRes, activeFetchController);
      // Abort por troca de canal/cliente fechou não é falha upstream:
      // sem 502 (resposta já fechada) e sem poluir o log.
      if (res.writableEnded || res.destroyed) return;
      console.warn("[Live Stream Proxy Warning]:", err?.message || err);
      if (!res.headersSent) {
        // Erro nunca herda cache de mídia (immutable/private) nem
        // framing residual gravado antes da falha.
        res.setHeader("Cache-Control", "no-store");
        res.removeHeader("Content-Length");
        res.removeHeader("Content-Range");
      }
      return sendLiveProxyError(res, 502, "Upstream stream unavailable");
    }
  });

export default router;
