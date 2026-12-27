import { Router } from "express";
import { ARTPLAYER_VOLUME_FIX_SNIPPET, buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { ARTPLAYER_ASSET_URL, HLS_PLAYER_ASSET_URL } from "../utils/playerAssets";
import { ABR_ESTIMATE_EXPRESSION } from "../utils/playerAbr";
import { validateSafeUrlAsync, isPrivateOrLocalHost } from "../utils/helpers";
import { SCRUB_CAPTURE_SCRIPT } from "../services/scrubCaptureScript";
import { readTextWithCap, fetchWithValidatedRedirects, RedirectBlockedError } from "../utils/httpSecurity";
import { resolveVixsrcStream, resolveDirectAnimeStream } from "./diagnostics";
import { Readable } from "stream";
import { pipeUpstreamToResponse, proxyMediaCacheHeaders, proxyMediaFraming } from "../utils/proxyStream";
import { classifyLiveHlsUriTag, resolveLiveSegmentContentType } from "../utils/liveHlsPlaylist";

// Rotas de anime extraídas de videoScrapers.ts (refatoração Fase 2, sem
// mudança de comportamento): /api/anime/hls-proxy, /api/vixsrc-stream e
// /api/anime-stream. O redirect de erro para /api/watchplayer-stream é
// contrato HTTP e foi preservado.
const router = Router();

// ?t=<segundos> de retomada: os wrappers posicionam no inicio; antes
// era ignorado e so o SEEK do modal salvava a posicao (deep link/
// redirect perdia). <=2s e comeco, nao seek. Mesmo padrao do VIP.
const parseResumeTimeParam = (raw: unknown): number => {
  const t = Math.floor(Number(raw) || 0);
  return t > 2 ? Math.min(t, 86400) : 0;
};
const resumeTimeQuery = (raw: unknown): string => {
  const t = parseResumeTimeParam(raw);
  return t > 0 ? `&t=${t}` : "";
};

/**
 * Range do cliente só vai pra segmento/init/chave: fMP4 com
 * EXT-X-BYTERANGE pede fatia do arquivo (hls.js manda Range na URL
 * reescrita com is_segment=true) e ignorar devolvia o arquivo inteiro
 * como se fosse a fatia. Em manifesto (.m3u8 ou variante extensionless
 * sem is_segment) Range truncaria a playlist (probe bytes=0-0 -> "#").
 */
export function animeUpstreamRangeHeader(
  url: string,
  range: string | undefined,
  isSegmentFlag: boolean,
): string | undefined {
  if (!range) return undefined;
  let pathname = "";
  try { pathname = new URL(url).pathname.toLowerCase(); }
  catch { pathname = String(url || "").toLowerCase().split(/[?#]/)[0]; }
  if (/\.m3u8?$/.test(pathname)) return undefined;
  if (isSegmentFlag) return range;
  return /\.(ts|m2ts|m4s|mp4|m4v|aac|mp3|vtt|bin|key)$/.test(pathname) ? range : undefined;
}

  router.get("/api/anime/hls-proxy", async (req, res) => {
    try {
      const rawUrl = req.query.url as string;
      if (!rawUrl) return res.status(400).send("URL ausente");

      // Validação com DNS ativo (validateSafeUrlAsync): a síncrona não
      // via host allowlistado/curinga CDN resolvendo pra IP privado
      // (DNS rebinding, ex. subdomínio *.qzz.io). Mesma política vale
      // pra cada salto de redirect abaixo.
      const isAnimeExceptionHost = (host: string) =>
        host === "hclod.qzz.io" || host.endsWith(".hclod.qzz.io") ||
        host === "watchplay.shop" || host.endsWith(".watchplay.shop") ||
        host === "vixsrc.to" || host.endsWith(".vixsrc.to") ||
        host === "vixsrc.net" || host.endsWith(".vixsrc.net") ||
        host === "vix-content.net" || host.endsWith(".vix-content.net");
      const isAnimeProxyUrlAllowed = async (candidate: string): Promise<boolean> => {
        if ((await validateSafeUrlAsync(candidate)).valid) return true;
        try {
          const u = new URL(candidate);
          return (u.protocol === "http:" || u.protocol === "https:") &&
            !u.username && !u.password &&
            isAnimeExceptionHost(u.hostname.toLowerCase()) &&
            !(await isPrivateOrLocalHost(u.hostname));
        } catch { return false; }
      };
      if (!(await isAnimeProxyUrlAllowed(rawUrl))) {
        return res.status(403).send("URL não permitida");
      }

      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }

      const refererRaw = typeof req.query.referer === "string" ? req.query.referer : "";
      const referer = (() => {
        try { const u = new URL(refererRaw); if (u.protocol === "http:" || u.protocol === "https:") return refererRaw; } catch {}
        return rawUrl.includes("vixsrc") || rawUrl.includes("vix-content") ? "https://vixsrc.to/" : "https://v2.watchplay.shop/";
      })();
      let originHeader = "https://v2.watchplay.shop";
      try {
        if (referer.startsWith("http")) originHeader = new URL(referer).origin;
      } catch {}

      const isSegment = req.query.is_segment === "true" || rawUrl.includes(".ts") || rawUrl.includes(".m4s");
      // Timeout seguro: 8s para manifests m3u8, 15s para chunks/segmentos de vídeo
      const timeoutMs = isSegment ? 15000 : 8000;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const clientRange = typeof req.headers.range === "string" && req.headers.range
        ? req.headers.range
        : undefined;
      const upstreamRange = animeUpstreamRangeHeader(
        rawUrl,
        clientRange,
        req.query.is_segment === "true",
      );
      // Stream do corpo upstream (preenchido no peek): fechar o cliente
      // destrói ELE, não só aborta o signal — o pipe destrói o gerador
      // embrulho, mas o iterator.next() pendente no corpo real nunca
      // era cancelado e a CDN seguia mandando segmento pra ninguém.
      let upstreamNodeStream: Readable | null = null;
      const abortUpstream = () => {
        controller.abort();
        try { upstreamNodeStream?.destroy(); } catch {}
      };

      // Se o cliente (navegador/player) cancelar ou fechar a conexão, aborta o upstream imediatamente
      res.once("close", () => {
        if (!res.writableEnded) {
          clearTimeout(timeoutId);
          abortUpstream();
        }
      });

      let upstreamRes: Response;
      try {
        // Redirect manual validado: follow cego levava host allowlistado
        // pra IP privado/metadata via 302 (SSRF).
        upstreamRes = await fetchWithValidatedRedirects(rawUrl, {
          validateUrl: (u) => isAnimeProxyUrlAllowed(u.href),
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Referer": referer,
            "Origin": originHeader,
            // Sem identity o fetch descomprime gzip/br mantendo CL/CE
            // codificados: repassar o CL = ERR_CONTENT_LENGTH_MISMATCH.
            "Accept-Encoding": "identity",
            ...(upstreamRange ? { Range: upstreamRange } : {}),
          },
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (upstreamRes.status === 416) {
        // BYTERANGE além do EOF: 416 + Content-Range bytes */total é a
        // resposta que o hls.js entende; texto genérico quebrava o retry.
        const cr = upstreamRes.headers.get("content-range") || "";
        try { await upstreamRes.body?.cancel(); } catch {}
        if (/^bytes \*\/\d+$/.test(cr.trim())) res.setHeader("Content-Range", cr.trim());
        res.setHeader("Accept-Ranges", "bytes");
        return res.status(416).end();
      }
      if (!upstreamRes.ok) {
        try { await upstreamRes.body?.cancel(); } catch {}
        return res.status(upstreamRes.status).send(`Upstream status: ${upstreamRes.status}`);
      }

      const contentType = upstreamRes.headers.get("content-type") || "";
      const isM3U8 = rawUrl.includes(".m3u8") || contentType.includes("mpegurl") || contentType.includes("application/x-mpegURL");

      // Rewrite classificado: variante (linha após #EXT-X-STREAM-INF) e
      // URI de tag de manifesto (EXT-X-MEDIA/I-FRAME/RENDITION-REPORT)
      // são outra playlist/legenda — NÃO levam is_segment=true, senão a
      // sub-playlist sem .m3u8 e a legenda .vtt voltavam como video/MP2T.
      // Segmento (após #EXTINF), init fMP4 (EXT-X-MAP) e chave (EXT-X-KEY)
      // continuam is_segment=true, com Content-Type resolvido abaixo.
      const rewritePlaylist = (text: string): string => {
        // Base é a URL EFETIVA (pós-redirect) inteira: lastIndexOf("/")
        // sobre rawUrl caía dentro da query com "/" e resolvia segmento
        // relativo contra lixo/host errado. new URL(uri, effectiveUrl)
        // cobre absoluto, protocol-relative e query-only.
        const effectiveUrl = upstreamRes.url || rawUrl;
        let prevTag = "";
        return text.split("\n").map(line => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.includes('URI="')) {
            const uriMatch = trimmed.match(/URI="([^"]+)"/);
            const isManifestUri = classifyLiveHlsUriTag(trimmed, uriMatch ? uriMatch[1] : "") === "manifest";
            prevTag = trimmed.split(":")[0].toUpperCase();
            return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
              const fullUri = new URL(uri, effectiveUrl).toString();
              return `URI="/api/anime/hls-proxy?url=${encodeURIComponent(fullUri)}&referer=${encodeURIComponent(referer)}${isManifestUri ? "" : "&is_segment=true"}"`;
            });
          }
          if (trimmed.startsWith("#")) {
            prevTag = trimmed.split(":")[0].toUpperCase();
            return trimmed;
          }
          const isVariant = prevTag === "#EXT-X-STREAM-INF";
          prevTag = "";
          const fullSegUrl = new URL(trimmed, effectiveUrl).toString();
          return `/api/anime/hls-proxy?url=${encodeURIComponent(fullSegUrl)}&referer=${encodeURIComponent(referer)}${isVariant ? "" : "&is_segment=true"}`;
        }).join("\n");
      };

      if (isM3U8) {
        const { text, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024, { timeoutMs: 8000, idleTimeoutMs: 5000 });
        if (exceeded) return res.status(502).send("Manifesto HLS excedeu limite");
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        return res.send(rewritePlaylist(text));
      }

      if (!upstreamRes.body) {
        return res.status(502).send("Upstream sem corpo");
      }

      // Peek do 1º chunk: sub-playlist extensionless servida com
      // Content-Type genérico (text/plain/octet-stream) não casa com
      // isM3U8 acima; se o conteúdo é #EXTM3U é manifesto, não segmento
      // MP2T. Peek mínimo: "#EXTM3U" pode vir partido entre chunks.
      const nodeStream = Readable.fromWeb(upstreamRes.body as any);
      upstreamNodeStream = nodeStream;
      const iterator = nodeStream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
      const nextWithIdle = async (idleMs: number): Promise<IteratorResult<Buffer> | null> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            iterator.next(),
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), idleMs); }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const peekChunks: Buffer[] = [];
      let peekBytes = 0;
      let peekDone = false;
      while (peekBytes < 16 && !peekDone) {
        const part = await nextWithIdle(15000);
        if (part === null) {
          controller.abort();
          nodeStream.destroy();
          if (!res.headersSent && !res.destroyed) return res.status(504).send("Gateway Timeout: CDN upstream demorou para responder");
          return;
        }
        if (part.done) peekDone = true;
        else {
          const buf = Buffer.from(part.value as any);
          peekChunks.push(buf);
          peekBytes += buf.byteLength;
        }
      }
      const firstChunk: Buffer | null = peekBytes > 0 ? Buffer.concat(peekChunks) : null;

      // 206 é fatia pedida por Range (BYTERANGE): nunca é manifesto
      // inteiro pra reescrever, mesmo se a fatia começa com #EXTM3U.
      if (upstreamRes.status !== 206 && firstChunk && firstChunk.toString("utf-8").replace(/^\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
        const chunks: Buffer[] = [firstChunk];
        let total = firstChunk.byteLength;
        const deadline = Date.now() + 8000;
        while (!peekDone) {
          const part = await nextWithIdle(Math.max(1, deadline - Date.now()));
          if (part === null) {
            controller.abort();
            nodeStream.destroy();
            if (!res.headersSent && !res.destroyed) return res.status(504).send("Gateway Timeout: CDN upstream demorou para responder");
            return;
          }
          if (part.done) break;
          const buf = Buffer.from(part.value as any);
          total += buf.byteLength;
          if (total > 2 * 1024 * 1024) {
            controller.abort();
            nodeStream.destroy();
            return res.status(502).send("Manifesto HLS excedeu limite");
          }
          chunks.push(buf);
        }
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        return res.send(rewritePlaylist(Buffer.concat(chunks).toString("utf-8")));
      }

      // Framing validado ANTES dos headers (mesmo contrato Saimo/Byse):
      // 206 BYTERANGE com CL total/sem CR/offset errado ou gzip/br
      // descomprimido com CL codificado são o CONTENT_LENGTH_MISMATCH
      // (e fatia errada no MSE). 200 codificado segue chunked sem CL.
      const framing = proxyMediaFraming({
        status: upstreamRes.status,
        contentLength: upstreamRes.headers.get("content-length"),
        contentRange: upstreamRes.headers.get("content-range"),
        contentEncoding: upstreamRes.headers.get("content-encoding"),
        requestedRange: upstreamRange ?? null,
      });
      if (!framing.ok) {
        abortUpstream();
        return res.status(502).send("Segmento com enquadramento inválido");
      }
      res.status(framing.status);
      // Content-Type pela extensão/upstream plausível: forçar video/MP2T
      // em init fMP4 (.mp4/.m4s), AAC ou legenda .vtt quebra player
      // nativo/Safari; segmento TS disfarçado continua caindo em MP2T.
      res.setHeader("Content-Type", resolveLiveSegmentContentType(rawUrl, contentType));
      const mediaCache = proxyMediaCacheHeaders({ status: framing.status, requestedRange: upstreamRange, publicMaxAge: 3600 });
      res.setHeader("Cache-Control", mediaCache.cacheControl);
      if (mediaCache.vary) res.setHeader("Vary", mediaCache.vary);
      res.setHeader("Accept-Ranges", "bytes");
      if (framing.contentLength !== null) {
        res.setHeader("Content-Length", String(framing.contentLength));
      }
      if (framing.contentRange) res.setHeader("Content-Range", framing.contentRange);

      async function* restOfBody(): AsyncGenerator<Buffer> {
        try {
          if (firstChunk && firstChunk.byteLength > 0) yield firstChunk;
          for (;;) {
            const part = await iterator.next();
            if (part.done) break;
            yield Buffer.from(part.value as any);
          }
        } finally {
          // Cliente fechou/timeout/excedente: o corpo upstream morre
          // junto (destroy do gerador sozinho não alcançava o iterator).
          try { nodeStream.destroy(); } catch {}
        }
      }
      // Stream direto com idle-timeout/erro/cliente-fechou: pipe()
      // puro pendurava em stall e erro da origem virava uncaught.
      // expectedBytes corta excedente e destrói EOF curto prometido.
      pipeUpstreamToResponse(Readable.from(restOfBody()), res, {
        idleMs: 15000,
        expectedBytes: framing.expectedBytes,
        onTimeout: abortUpstream,
      });
      return;
    } catch (err: any) {
      // Cliente fechou no meio do peek: abort/destroy do upstream cai
      // aqui — resposta já morta não recebe 504/500 nem log de erro.
      if (res.destroyed || res.writableEnded) return;
      if (err instanceof RedirectBlockedError) {
        if (!res.headersSent) return res.status(403).send("Redirecionamento não permitido");
        return;
      }
      if (err.name === "AbortError") {
        if (!res.headersSent) {
          return res.status(504).send("Gateway Timeout: CDN upstream demorou para responder");
        }
        return;
      }
      if (!res.headersSent) {
        console.error("[HLS Proxy Error]:", err.message);
        return res.status(500).send("Proxy error");
      }
    }
  });

  // API 4.8: Servidor Nativo Vixsrc com Stream Direto HLS em Artplayer com Skin Netflix
  router.get("/api/vixsrc-stream", async (req, res) => {
    const { id, type = "movie", s = "1", e = "1" } = req.query;
    const initialSeekSec = parseResumeTimeParam(req.query.t);
    const tmdbId = String(id || "");
    const mediaType = type === "tv" ? "tv" : "movie";
    const seasonNum = parseInt(String(s || "1"), 10) || 1;
    const episodeNum = parseInt(String(e || "1"), 10) || 1;

    const wpTarget = mediaType === "tv"
      ? `https://v2.watchplay.shop/tvshow/${tmdbId}/${seasonNum}/${episodeNum}`
      : `https://v2.watchplay.shop/movie/${tmdbId}`;

    try {
      const vixData = await resolveVixsrcStream(tmdbId, mediaType, seasonNum, episodeNum);
      if (vixData?.masterUrl) {
        const proxiedStreamUrl = `/api/anime/hls-proxy?url=${encodeURIComponent(vixData.masterUrl)}&referer=${encodeURIComponent(vixData.embedUrl)}`;

        return res.send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
            <style>
              html, body {
                margin: 0;
                padding: 0;
                width: 100%;
                height: 100%;
                background: #000;
                overflow: hidden;
              }
              #artplayer-container {
                position: absolute;
                top: 0;
                left: 0;
                width: 100%;
                height: 100%;
                background: #000;
              }
              video {
                object-fit: contain !important;
                width: 100% !important;
                height: 100% !important;
              }
              .art-mask,
              .art-top,
              .art-bottom,
              .art-controls,
              .art-controls-left,
              .art-controls-center,
              .art-controls-right,
              .art-state,
              .art-loading,
              .art-notice,
              .art-settings,
              .art-contextmenu,
              .art-progress,
              .btn, .button, a[href*="player"], a[href*="server"], div[class*="player_select"],
              div[class*="server_select"], div[class*="choose"], .escolher-player,
              .button-escolher-player, [class*="escolh"], [class*="server_"],
              .servers-list, .server-buttons, .player-selector,
              [id*="server"], [id*="player_select"], .btn-player, .player-options,
              #player > div:first-child, button[onclick*="backOptions"],
              .alert, .notice, .warning, .message, [class*="msg"], [class*="aviso"],
              h1, h2, h3, h4, #options h2, #options p {
                display: none !important;
                opacity: 0 !important;
                visibility: hidden !important;
                pointer-events: none !important;
              }
            </style>
            <script src="${HLS_PLAYER_ASSET_URL}"></script>
            <script src="${ARTPLAYER_ASSET_URL}"></script>
          </head>
          <body>
            <div id="artplayer-container"></div>
            <script>
              (function() {
                var hlsUrl = "${proxiedStreamUrl}";
                window.__PI_SCRUB_SOURCE__ = { url: hlsUrl, kind: "hls" };
                ${SCRUB_CAPTURE_SCRIPT}

                ${ARTPLAYER_VOLUME_FIX_SNIPPET}
                var art = new Artplayer({
                  container: "#artplayer-container",
                  url: hlsUrl,
                  type: "m3u8",
                  customType: {
                    m3u8: function(video, url, artInstance) {
                      if (Hls.isSupported()) {
                        if (artInstance.hls) artInstance.hls.destroy();
                        var hls = new Hls({
                          enableWorker: true,
                          capLevelToPlayerSize: false,
                          abrEwmaDefaultEstimate: ${ABR_ESTIMATE_EXPRESSION},
                          maxBufferLength: 60,
                          maxMaxBufferLength: 120,
                          backBufferLength: 90
                        });
                        hls.loadSource(url);
                        hls.attachMedia(video);
                        artInstance.hls = hls;
                        window.__lastHlsInstance = hls;
                        hls.on(Hls.Events.FRAG_LOADED, function() { hls._netFails = 0; hls._mediaFails = 0; });
                        hls.on(Hls.Events.ERROR, function(event, data) {
                          if (!data || !data.fatal || hls._fatalReported) return;
                          // Offline: erro de rede não conta nem mata a fonte
                          // (buffer segue; online o hls retoma/re-erra de verdade).
                          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && navigator.onLine === false) return;
                          var reportFatal = function(reason) { hls._fatalReported = true; try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: reason, playerFrameUrl: window.location.href }, "*"); } catch(e) {} };
                          switch (data.type) {
                            case Hls.ErrorTypes.NETWORK_ERROR:
                              if (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR || data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT) { reportFatal("Vixsrc: manifesto HLS indisponível (" + (data.details || "rede") + ")"); break; }
                              hls._netFails = (hls._netFails || 0) + 1;
                              if (hls._netFails > 3) { reportFatal("Vixsrc: CDN sem resposta ou link expirado (" + (data.details || "rede") + ")"); }
                              else { setTimeout(function() { try { hls.startLoad(Math.floor(video.currentTime || 0)); } catch(e) {} }, Math.min(4000, 700 * hls._netFails)); }
                              break;
                            case Hls.ErrorTypes.MEDIA_ERROR:
                              hls._mediaFails = (hls._mediaFails || 0) + 1;
                              if (hls._mediaFails > 3) { reportFatal("Vixsrc: erro de mídia irrecuperável (" + (data.details || "mídia") + ")"); }
                              else { try { if (hls._mediaFails === 2) hls.swapAudioCodec(); hls.recoverMediaError(); } catch(e) { reportFatal("Vixsrc: erro de mídia irrecuperável (" + (data.details || "mídia") + ")"); } }
                              break;
                            default:
                              reportFatal("Vixsrc: erro fatal no player HLS (" + (data.details || "?") + ")");
                          }
                        });
                      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
                        video.src = url;
                        if (!video._piNativeErrorBound) {
                          video._piNativeErrorBound = true;
                            window.addEventListener("online", function() {
                              if (video._piErrorWhileOffline && video.error) {
                                video._piErrorWhileOffline = false;
                                try { video.dispatchEvent(new Event("error")); } catch(e) {}
                              }
                            });
                          video.addEventListener("timeupdate", function() {
                              if (video._piNativeRenewedOnce && video.currentTime > (video._piNativeReloadPos || 0) + 2) video._piNativeRenewedOnce = false;
                            });
                            video.addEventListener("error", function() {
                              if (navigator.onLine === false) { video._piErrorWhileOffline = true; return; }
                              /* 1 retry nativo na posição (segmento expirado
                                 após pausa longa/offline); prefs restauradas
                                 no loadedmetadata, posição via initialSeek
                                 rearmado. 2º erro seguido é fatal. */
                              if (!video._piNativeRenewedOnce && video.currentTime > 0) {
                                video._piNativeRenewedOnce = true;
                                video._piNativeReloadPos = video.currentTime;
                                var _rate = video.playbackRate || 1, _vol = typeof video.volume === "number" ? video.volume : 1, _muted = !!video.muted;
                                try { initialSeek = video.currentTime; _initialSeekPending = true; _initialSeekArmedAt = Date.now(); } catch(e) {}
                                var _restorePrefs = function() {
                                  video.removeEventListener("loadedmetadata", _restorePrefs);
                                  try { video.playbackRate = _rate; video.volume = _vol; if (_muted) video.muted = true; } catch(e) {}
                                };
                                video.addEventListener("loadedmetadata", _restorePrefs);
                                try { video.src = url; video.load(); var _p = video.play(); if (_p && _p.catch) _p.catch(function() {}); } catch(e) {}
                                return;
                              }
                              try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: "Vixsrc: erro de mídia no HLS nativo", playerFrameUrl: window.location.href }, "*"); } catch(e) {}
                            });
                        }
                      } else {
                        try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: "Vixsrc: navegador sem suporte a HLS", playerFrameUrl: window.location.href }, "*"); } catch(e) {}
                      }
                    }
                  },
                  autoplay: true,
                  muted: false,
                  volume: 1,
                  playsInline: true,
                  controls: [],
                  theme: "#e50914"
                });
                try { art.volume = 1; if (art.video) art.video.volume = 1; } catch(e) {}
                ${buildPlayerAudioNormalizerScript('art.video || document.querySelector("video")')}

                window.artInstance = art;

                // Posicao inicial do ?t=: aplica no metadata/canplay. SEEK do
                // modal cancela — quem manda e o modal, o ?t= so garante a
                // posicao sem ele (deep link/redirect).
                var initialSeek = ${initialSeekSec};
                var _initialSeekPending = initialSeek > 0;
                var _initialSeekArmedAt = Date.now();
                function applyInitialSeek() {
                  if (!_initialSeekPending) return;
                  var v = art.video || document.querySelector("video");
                  if (!v || v.readyState < 1) return;
                  var dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
                  if (!dur && Date.now() - _initialSeekArmedAt < 8000) return;
                  _initialSeekPending = false;
                  if (dur > 0 && initialSeek >= dur - 2) initialSeek = Math.max(0, dur - 1);
                  try { art.currentTime = initialSeek; } catch(e) {}
                  try { v.currentTime = initialSeek; } catch(e) {}
                  if (art.hls && typeof art.hls.startLoad === "function") {
                    try { art.hls.startLoad(initialSeek); } catch(e) {}
                  }
                  sendStatus();
                }
                art.on("video:loadedmetadata", applyInitialSeek);
                art.on("video:canplay", applyInitialSeek);
                window.addEventListener("pagehide", function() {
                  try { if (art && art.hls) art.hls.destroy(); } catch(e) {}
                });


                function sendStatus() {
                  var v = art.video || document.querySelector("video");
                  if (!v) return;
                  var dur = v.duration || art.duration || 0;
                  var cur = v.currentTime || 0;
                  var bufferedEnd = 0;
                  if (v.buffered && v.buffered.length > 0) {
                    bufferedEnd = v.buffered.end(v.buffered.length - 1);
                  }

                  try {
                    window.parent.postMessage({
                      type: "WATCHPLAY_STATUS",
                      currentTime: cur,
                      duration: dur,
                      paused: !!v.paused, buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
                      muted: !!v.muted,
                      volume: typeof v.volume === "number" ? v.volume : 1,
                      buffered: bufferedEnd,
                      playbackRate: v.playbackRate || 1,
                      readyState: v.readyState || 0,
                      videoWidth: v.videoWidth || 0,
                      videoHeight: v.videoHeight || 0,
                    }, "*");
                  } catch(e) {}
                }

                function notifyEnded() {
                  try {
                    window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
                  } catch(e) {}
                }

                window.addEventListener("pagehide", function() { clearInterval(_animeStatusInterval); });
                var _animeStatusInterval = setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 7 !== 0) return; sendStatus(); }, 300);

                // Auto-Healer A/V Sync para Artplayer HLS
                (function initAVSyncArtHls() {
                  var lastFrameCallbackTime = Date.now();
                  var lastCheckedCurrentTime = 0;
                  var lastTotalFrames = 0;
                  var stallTicks = 0;
                  var isHealing = false;
                  var lastHealAt = 0;

                  function trackFrameRender(v) {
                    if (!v) return;
                    if (typeof v.requestVideoFrameCallback === 'function' && !v._rvfcActive) {
                      v._rvfcActive = true;
                      function onFrame() {
                        lastFrameCallbackTime = Date.now();
                        if (v && !v.paused) {
                          v.requestVideoFrameCallback(onFrame);
                        } else if (v) {
                          v._rvfcActive = false;
                        }
                      }
                      try { v.requestVideoFrameCallback(onFrame); } catch(e) { v._rvfcActive = false; }
                    }
                  }

                  window.addEventListener("pagehide", function() { clearInterval(_animeAvInterval); });
                  var _animeAvInterval = setInterval(function() {
                    var v = art.video || document.querySelector("video");
                    // Aba oculta/minimizada: rVFC para de disparar e totalVideoFrames
                    // congela mesmo com o audio andando. Sem esta guarda o healer via
                    // "imagem congelada" falsa e curava/derrubava ao minimizar.
                    // Reancora as baselines pra volta nao curar no 1o tick visivel.
                    if (document.hidden) {
                      stallTicks = 0;
                      lastFrameCallbackTime = Date.now();
                      if (v) {
                        lastCheckedCurrentTime = v.currentTime || 0;
                        if (typeof v.getVideoPlaybackQuality === 'function') {
                          try { var qh = v.getVideoPlaybackQuality(); if (qh && typeof qh.totalVideoFrames === 'number') lastTotalFrames = qh.totalVideoFrames; } catch(e) {}
                        }
                      }
                      return;
                    }
                    if (!v) return;
                    trackFrameRender(v);

                    if (v.paused || v.ended || v.seeking || v.readyState < 2) {
                      stallTicks = 0;
                      lastCheckedCurrentTime = v.currentTime || 0;
                      return;
                    }

                    var now = Date.now();
                    var cur = v.currentTime || 0;
                    var audioMoving = cur > (lastCheckedCurrentTime + 0.35);
                    lastCheckedCurrentTime = cur;

                    if (audioMoving) {
                      var frameFresh = false;
                      if (typeof v.requestVideoFrameCallback === 'function') {
                        if ((now - lastFrameCallbackTime) < 1800) frameFresh = true;
                      }
                      if (typeof v.getVideoPlaybackQuality === 'function') {
                        try {
                          var q = v.getVideoPlaybackQuality();
                          if (q && typeof q.totalVideoFrames === 'number') {
                            if (q.totalVideoFrames > lastTotalFrames) {
                              frameFresh = true;
                              lastTotalFrames = q.totalVideoFrames;
                            }
                          }
                        } catch(e) {}
                      }

                      if (!frameFresh && (typeof v.requestVideoFrameCallback === 'function' || typeof v.getVideoPlaybackQuality === 'function')) {
                        stallTicks++;
                        if (stallTicks >= 2 && (now - lastHealAt > 3500) && !isHealing) {
                          isHealing = true;
                          lastHealAt = now;
                          stallTicks = 0;
                          try {
                            if (art && art.hls && typeof art.hls.recoverMediaError === 'function') {
                              art.hls.recoverMediaError();
                            }
                            var nowP = v.currentTime;
                            v.currentTime = nowP + 0.005;
                            v._rvfcActive = false;
                            trackFrameRender(v);
                          } catch(err) {}
                          finally { setTimeout(function() { isHealing = false; }, 800); }
                        }
                      } else {
                        stallTicks = 0;
                      }
                    }
                  }, 800);
                })();

                window.addEventListener("message", function(e) {
                  if (e.source !== window.parent) return;
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                      if (!vid) vid = document.querySelector('video');
                      if (vid) {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (e.data.url) {
                              var track = document.createElement('track');
                              track.id = 'playinfinity-subtitle';
                              track.kind = 'captions';
                              track.label = e.data.label || 'Português (Brasil)';
                              track.srclang = 'pt-BR';
                              var _subUrl = null;
                              try { _subUrl = new URL(e.data.url, window.location.origin); } catch(_subErr) {}
                              if (!_subUrl || (_subUrl.protocol !== 'https:' && _subUrl.protocol !== 'http:') || _subUrl.origin !== window.location.origin) return;
                              track.src = _subUrl.href;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { if (this.track) this.track.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          if (tr.track) tr.track.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

                  if (!e.data) return;
                  var v = art.video || document.querySelector("video");

                  switch (e.data.type) {
                    case "PLAY":
                      if (v) {
                        var playTarget = (art && typeof art.play === "function") ? art.play() : v.play();
                        if (playTarget && typeof playTarget.then === "function") {
                          playTarget.then(sendStatus).catch(function(err) {
                            if (!err || err.name !== "NotAllowedError") { sendStatus(); return; }
                            v.muted = true;
                            v.play().then(function() {
                              try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {}
                              sendStatus();
                            }).catch(function() { sendStatus(); });
                          });
                        } else {
                          sendStatus();
                        }
                      }
                      break;
                    case "PAUSE":
                      if (art) art.pause();
                      else if (v) v.pause();
                      sendStatus();
                      break;
                    case "TOGGLE_PLAY":
                      if (art) art.toggle();
                      else if (v) { v.paused ? v.play().catch(function() {}) : v.pause(); }
                      sendStatus();
                      break;
                    case "SEEK":
                    case "SEEK_ABSOLUTE":
                      _initialSeekPending = false;
                      var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                      if (typeof t === "number" && isFinite(t)) {
                        var maxT = (v && v.duration > 0 && isFinite(v.duration)) ? v.duration : Infinity;
                        t = Math.max(0, Math.min(t, maxT));
                        if (art) art.currentTime = t;
                        else if (v) v.currentTime = t;
                        if (e.data.resumePlay && v && v.paused) v.play().catch(function() {});
                        sendStatus();
                      }
                      break;
                    case "SEEK_RELATIVE":
                      _initialSeekPending = false;
                      var deltaRel = Number(e.data.seconds);
                      var curRel = (art ? art.currentTime : (v ? v.currentTime : 0)) || 0;
                      var maxRel = (v && v.duration > 0 ? v.duration : (art && art.duration > 0 ? art.duration : 99999));
                      var tRel = typeof e.data.time === "number" && !isNaN(e.data.time)
                        ? Math.max(0, Math.min(e.data.time, maxRel))
                        : (Number.isFinite(deltaRel) ? Math.max(0, Math.min(curRel + deltaRel, maxRel)) : NaN);
                      if (!isNaN(tRel)) {
                        if (art) art.currentTime = tRel;
                        else if (v) v.currentTime = tRel;
                        if (e.data.resumePlay && v && v.paused) v.play().catch(function() {});
                        sendStatus();
                      }
                      break;
                    case "SKIP_INTRO":
                      _initialSeekPending = false;
                      var rawSec = Number(e.data.seconds);
                      var sec = Number.isFinite(rawSec) ? rawSec : 85;
                      var cur = (v ? v.currentTime : 0) || 0;
                      var maxD = (v && v.duration > 0 ? v.duration : 99999);
                      var target = Math.max(0, Math.min(cur + sec, maxD - 5));
                      if (art) art.currentTime = target;
                      else if (v) v.currentTime = target;
                      sendStatus();
                      break;
                    case "SET_VOLUME":
                      if (typeof e.data.volume === "number") {
                        var volNext = Math.max(0, Math.min(1, e.data.volume));
                        if (art) { art.volume = volNext; if (!e.data.preserveMuted) art.muted = (volNext === 0); }
                        else if (v) { v.volume = volNext; if (!e.data.preserveMuted) v.muted = (volNext === 0); }
                        sendStatus();
                      }
                      break;
                    case "SET_MUTED":
                    case "setMuted":
                      if (art) art.muted = !!e.data.muted;
                      else if (v) v.muted = !!e.data.muted;
                      sendStatus();
                      break;
                    case "SET_PLAYBACK_RATE":
                      if (typeof e.data.rate === "number" && e.data.rate > 0) {
                        if (art) art.playbackRate = e.data.rate;
                        else if (v) v.playbackRate = e.data.rate;
                        sendStatus();
                      }
                      break;
                    case "REQUEST_STATUS":
                      sendStatus();
                      break;
                  }
                });

                art.on("video:ended", notifyEnded);
              })();
            </script>
          </body>
          </html>
        `);
      }

      // Se Vixsrc não tiver o stream, comuta para o WatchPlayer
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}${resumeTimeQuery(req.query.t)}`);
    } catch (err: any) {
      console.error("[Vixsrc Stream Route Error]:", err.message);
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}${resumeTimeQuery(req.query.t)}`);
    }
  });

  // API 5: Servidor Nativo de Anime e Alternativas
  router.get("/api/anime-stream", async (req, res) => {
    const { provider = "consumet", id, s = "1", e = "1", title = "", type = "tv" } = req.query;
    const initialSeekSec = parseResumeTimeParam(req.query.t);
    const isMovie = type === "movie";
    const tmdbId = String(id || "");
    let animeTitle = String(title || "");
    if (!animeTitle) {
      if (tmdbId === "46260") animeTitle = "Naruto";
      else if (tmdbId === "31910") animeTitle = "Naruto Shippuden";
      else if (tmdbId === "12971") animeTitle = "Dragon Ball";
      else if (tmdbId === "12609") animeTitle = "Dragon Ball Z";
      else if (tmdbId === "60625") animeTitle = "Dragon Ball Super";
    }

    const wpTarget = isMovie
      ? `https://v2.watchplay.shop/movie/${tmdbId}`
      : `https://v2.watchplay.shop/tvshow/${tmdbId}/${s}/${e}`;

    try {
      // 1. Provedor Principal Nativo: Stream HLS .m3u8 em Artplayer Próprio ou Blogger
      if (provider === "consumet" || provider === "native") {
        const directStream = await resolveDirectAnimeStream(tmdbId, s as string, e as string, isMovie, animeTitle);

        if (directStream?.isBlogger) {
          return res.send(`
            <!DOCTYPE html>
            <html lang="pt-BR">
            <head>
              <meta charset="UTF-8">
              <meta name="viewport" content="width=device-width, initial-scale=1.0">
              <style>
                * { box-sizing: border-box; }
                html, body {
                  margin: 0;
                  padding: 0;
                  background: #000;
                  overflow: hidden;
                  width: 100vw;
                  height: 100vh;
                  position: relative;
                }
                #blogger-container {
                  position: absolute;
                  inset: 0;
                  width: 100%;
                  height: 100%;
                  overflow: hidden;
                  background: #000;
                }
                iframe {
                  position: absolute;
                  top: -2px;
                  left: 0;
                  width: 100%;
                  height: calc(100% + 50px);
                  border: none;
                  display: block;
                }
              </style>
            </head>
            <body>
              <div id="blogger-container">
                <iframe id="blogger-frame" src="${directStream.streamUrl}" allow="autoplay; encrypted-media; fullscreen; picture-in-picture" allowfullscreen></iframe>
              </div>
              <script>
                (function() {
                  // ?t= de retomada vira a posicao inicial estimada
                  // (o iframe do Blogger nao aceita seek; mesmo contrato
                  // do SEEK do modal neste wrapper).
                  var curTime = ${initialSeekSec};
                  // Iframe montado toca de verdade: estado honesto.
                  // PAUSE desmonta o iframe (único jeito de calar o
                  // cross-origin) — nunca só flag com áudio tocando.
                  var isPaused = false;
                  var bloggerSrc = null;
                  var playbackRate = 1;
                  var volume = 1;
                  var muted = false;
                  // Duracao DESCONHECIDA (0): o iframe cross-origin nao
                  // expoe duration/ended. Inventar 1440s fazia o modal
                  // aceitar o ended sintetico (remaining=0), marcar
                  // assistido e avancar episodio longo/pausado no meio.
                  // Sem duracao real nao ha ended sintetico — fim so
                  // pelo usuario/modal, nunca por relogio inventado.
                  var dur = 0;
                  var frame = document.getElementById("blogger-frame");

                  function sendStatus() {
                    try {
                      window.parent.postMessage({
                        type: "WATCHPLAY_STATUS",
                        currentTime: curTime,
                        duration: dur,
                        paused: isPaused,
                        muted: muted,
                        volume: volume,
                        buffered: curTime,
                        playbackRate: playbackRate,
                        readyState: 4
                      }, "*");
                    } catch(e) {}
                  }

                  function mountBlogger() {
                    if (frame && bloggerSrc && !frame.getAttribute("src")) {
                      frame.setAttribute("src", bloggerSrc);
                    }
                  }
                  function unmountBlogger() {
                    if (frame && frame.getAttribute("src")) {
                      bloggerSrc = frame.getAttribute("src");
                      frame.removeAttribute("src");
                    }
                  }

                  // Incrementa o tempo segundo a segundo quando não
                  // pausado — sem teto e sem ended sintetico (acima).
                  window.addEventListener("pagehide", function() { clearInterval(_bloggerStatusInterval); });
                  var _bloggerStatusInterval = setInterval(function() {
                    if (!isPaused) curTime += playbackRate;
                    sendStatus();
                  }, 1000);

                  setTimeout(sendStatus, 100);
                  setTimeout(sendStatus, 400);

                  // Escuta comandos vindos da Skin Netflix
                  window.addEventListener("message", function(e) {
                    if (e.source !== window.parent) return;
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                      if (!vid) vid = document.querySelector('video');
                      if (vid) {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (e.data.url) {
                              var track = document.createElement('track');
                              track.id = 'playinfinity-subtitle';
                              track.kind = 'captions';
                              track.label = e.data.label || 'Português (Brasil)';
                              track.srclang = 'pt-BR';
                              var _subUrl = null;
                              try { _subUrl = new URL(e.data.url, window.location.origin); } catch(_subErr) {}
                              if (!_subUrl || (_subUrl.protocol !== 'https:' && _subUrl.protocol !== 'http:') || _subUrl.origin !== window.location.origin) return;
                              track.src = _subUrl.href;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { if (this.track) this.track.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          if (tr.track) tr.track.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

                    if (!e.data) return;
                    switch(e.data.type) {
                      case "PLAY":
                        mountBlogger();
                        isPaused = false;
                        sendStatus();
                        break;
                      case "PAUSE":
                        unmountBlogger();
                        isPaused = true;
                        sendStatus();
                        break;
                      case "TOGGLE_PLAY":
                        isPaused = !isPaused;
                        if (isPaused) unmountBlogger(); else mountBlogger();
                        sendStatus();
                        break;
                      case "SEEK":
                      case "SEEK_ABSOLUTE":
                        var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                        if (typeof t === "number" && isFinite(t)) {
                          curTime = Math.max(0, t);
                          if (e.data.resumePlay && isPaused) { isPaused = false; mountBlogger(); }
                          sendStatus();
                        }
                        break;
                      case "SEEK_RELATIVE":
                        var deltaRel = Number(e.data.seconds);
                        var tRel = typeof e.data.time === "number" && !isNaN(e.data.time)
                          ? e.data.time
                          : (Number.isFinite(deltaRel) ? curTime + deltaRel : NaN);
                        if (typeof tRel === "number" && isFinite(tRel)) {
                          curTime = Math.max(0, tRel);
                          if (e.data.resumePlay && isPaused) { isPaused = false; mountBlogger(); }
                          sendStatus();
                        }
                        break;
                      case "SKIP_INTRO":
                        var rawSec = Number(e.data.seconds);
                        var skipSec = Number.isFinite(rawSec) ? rawSec : 85;
                        curTime = Math.max(0, curTime + skipSec);
                        sendStatus();
                        break;
                      case "SET_PLAYBACK_RATE":
                        if (typeof e.data.rate === "number" && e.data.rate > 0) playbackRate = e.data.rate;
                        sendStatus();
                        break;
                      case "SET_VOLUME":
                        if (typeof e.data.volume === "number") {
                          volume = Math.max(0, Math.min(1, e.data.volume));
                          if (!e.data.preserveMuted) muted = (volume === 0);
                        }
                        sendStatus();
                        break;
                      case "SET_MUTED":
                      case "setMuted":
                        muted = !!e.data.muted;
                        sendStatus();
                        break;
                      case "REQUEST_STATUS":
                        sendStatus();
                        break;
                    }
                  });
                })();
              </script>
            </body>
            </html>
          `);
        }

        if (directStream?.streamUrl) {
          const proxiedStreamUrl = `/api/anime/hls-proxy?url=${encodeURIComponent(directStream.streamUrl)}`;
          const proxiedSubUrl = directStream.subtitleUrl
            ? `/api/anime/hls-proxy?url=${encodeURIComponent(directStream.subtitleUrl)}`
            : "";

          return res.send(`
            <!DOCTYPE html>
            <html lang="pt-BR">
            <head>
              <meta charset="UTF-8">
              <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
              <style>
                html, body {
                  margin: 0;
                  padding: 0;
                  width: 100%;
                  height: 100%;
                  background: #000;
                  overflow: hidden;
                }
                #artplayer-container {
                  position: absolute;
                  top: 0;
                  left: 0;
                  width: 100%;
                  height: 100%;
                  background: #000;
                }
                video {
                  object-fit: contain !important;
                  width: 100% !important;
                  height: 100% !important;
                }
                .art-mask,
                .art-top,
                .art-bottom,
                .art-controls,
                .art-controls-left,
                .art-controls-center,
                .art-controls-right,
                .art-state,
                .art-loading,
                .art-notice,
                .art-settings,
                .art-contextmenu,
                .art-progress,
                .btn, .button, a[href*="player"], a[href*="server"], div[class*="player_select"],
                div[class*="server_select"], div[class*="choose"], .escolher-player,
                .button-escolher-player, [class*="escolh"], [class*="server_"],
                .servers-list, .server-buttons, .player-selector,
                [id*="server"], [id*="player_select"], .btn-player, .player-options,
                #player > div:first-child, button[onclick*="backOptions"],
                .alert, .notice, .warning, .message, [class*="msg"], [class*="aviso"],
                h1, h2, h3, h4, #options h2, #options p {
                  display: none !important;
                  opacity: 0 !important;
                  visibility: hidden !important;
                  pointer-events: none !important;
                }
              </style>
              <script src="${HLS_PLAYER_ASSET_URL}"></script>
              <script src="${ARTPLAYER_ASSET_URL}"></script>
            </head>
            <body>
              <div id="artplayer-container"></div>
              <script>
                (function() {
                  var hlsUrl = "${proxiedStreamUrl}";
                  window.__PI_SCRUB_SOURCE__ = { url: hlsUrl, kind: "hls" };
                  ${SCRUB_CAPTURE_SCRIPT}
                  var subUrl = "${proxiedSubUrl}";
                  
                  var subtitles = [];
                  if (subUrl) {
                    subtitles.push({
                      url: subUrl,
                      name: "Português",
                      default: true,
                      type: "vtt"
                    });
                  }

                  ${ARTPLAYER_VOLUME_FIX_SNIPPET}
                  var art = new Artplayer({
                    container: "#artplayer-container",
                    url: hlsUrl,
                    type: "m3u8",
                    customType: {
                      m3u8: function(video, url, artInstance) {
                        if (Hls.isSupported()) {
                          if (artInstance.hls) artInstance.hls.destroy();
                          var hls = new Hls({
                            enableWorker: true,
                            capLevelToPlayerSize: false,
                            abrEwmaDefaultEstimate: ${ABR_ESTIMATE_EXPRESSION},
                            maxBufferLength: 60,
                            maxMaxBufferLength: 120,
                            backBufferLength: 90
                          });
                          hls.loadSource(url);
                          hls.attachMedia(video);
                          artInstance.hls = hls;
                        window.__lastHlsInstance = hls;
                          hls.on(Hls.Events.FRAG_LOADED, function() { hls._netFails = 0; hls._mediaFails = 0; });
                          hls.on(Hls.Events.ERROR, function(event, data) {
                            if (!data || !data.fatal || hls._fatalReported) return;
                          // Offline: erro de rede não conta nem mata a fonte
                          // (buffer segue; online o hls retoma/re-erra de verdade).
                          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && navigator.onLine === false) return;
                            var reportFatal = function(reason) { hls._fatalReported = true; try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: reason, playerFrameUrl: window.location.href }, "*"); } catch(e) {} };
                            switch (data.type) {
                              case Hls.ErrorTypes.NETWORK_ERROR:
                                if (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR || data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT) { reportFatal("Anime: manifesto HLS indisponível (" + (data.details || "rede") + ")"); break; }
                                hls._netFails = (hls._netFails || 0) + 1;
                                if (hls._netFails > 3) { reportFatal("Anime: CDN sem resposta ou link expirado (" + (data.details || "rede") + ")"); }
                                else { setTimeout(function() { try { hls.startLoad(Math.floor(video.currentTime || 0)); } catch(e) {} }, Math.min(4000, 700 * hls._netFails)); }
                                break;
                              case Hls.ErrorTypes.MEDIA_ERROR:
                                hls._mediaFails = (hls._mediaFails || 0) + 1;
                                if (hls._mediaFails > 3) { reportFatal("Anime: erro de mídia irrecuperável (" + (data.details || "mídia") + ")"); }
                                else { try { if (hls._mediaFails === 2) hls.swapAudioCodec(); hls.recoverMediaError(); } catch(e) { reportFatal("Anime: erro de mídia irrecuperável (" + (data.details || "mídia") + ")"); } }
                                break;
                              default:
                                reportFatal("Anime: erro fatal no player HLS (" + (data.details || "?") + ")");
                            }
                          });
                        } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
                          video.src = url;
                          if (!video._piNativeErrorBound) {
                            video._piNativeErrorBound = true;
                            window.addEventListener("online", function() {
                              if (video._piErrorWhileOffline && video.error) {
                                video._piErrorWhileOffline = false;
                                try { video.dispatchEvent(new Event("error")); } catch(e) {}
                              }
                            });
                            video.addEventListener("timeupdate", function() {
                              if (video._piNativeRenewedOnce && video.currentTime > (video._piNativeReloadPos || 0) + 2) video._piNativeRenewedOnce = false;
                            });
                            video.addEventListener("error", function() {
                              if (navigator.onLine === false) { video._piErrorWhileOffline = true; return; }
                              /* 1 retry nativo na posição (segmento expirado
                                 após pausa longa/offline); prefs restauradas
                                 no loadedmetadata, posição via initialSeek
                                 rearmado. 2º erro seguido é fatal. */
                              if (!video._piNativeRenewedOnce && video.currentTime > 0) {
                                video._piNativeRenewedOnce = true;
                                video._piNativeReloadPos = video.currentTime;
                                var _rate = video.playbackRate || 1, _vol = typeof video.volume === "number" ? video.volume : 1, _muted = !!video.muted;
                                try { initialSeek = video.currentTime; _initialSeekPending = true; _initialSeekArmedAt = Date.now(); } catch(e) {}
                                var _restorePrefs = function() {
                                  video.removeEventListener("loadedmetadata", _restorePrefs);
                                  try { video.playbackRate = _rate; video.volume = _vol; if (_muted) video.muted = true; } catch(e) {}
                                };
                                video.addEventListener("loadedmetadata", _restorePrefs);
                                try { video.src = url; video.load(); var _p = video.play(); if (_p && _p.catch) _p.catch(function() {}); } catch(e) {}
                                return;
                              }
                              try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: "Anime: erro de mídia no HLS nativo", playerFrameUrl: window.location.href }, "*"); } catch(e) {}
                            });
                          }
                        } else {
                          try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: "Anime: navegador sem suporte a HLS", playerFrameUrl: window.location.href }, "*"); } catch(e) {}
                        }
                      }
                    },
                    autoplay: true,
                    muted: false,
                    volume: 1,
                    playsInline: true,
                    controls: [],
                    subtitle: subtitles.length > 0 ? subtitles[0] : undefined,
                    theme: "#e50914"
                  });
                  try { art.volume = 1; if (art.video) art.video.volume = 1; } catch(e) {}
                  ${buildPlayerAudioNormalizerScript('art.video || document.querySelector("video")')}

                  window.artInstance = art;

                  // Posicao inicial do ?t=: aplica no metadata/canplay. SEEK do
                  // modal cancela — quem manda e o modal, o ?t= so garante a
                  // posicao sem ele (deep link/redirect).
                  var initialSeek = ${initialSeekSec};
                  var _initialSeekPending = initialSeek > 0;
                  var _initialSeekArmedAt = Date.now();
                  function applyInitialSeek() {
                    if (!_initialSeekPending) return;
                    var v = art.video || document.querySelector("video");
                    if (!v || v.readyState < 1) return;
                    var dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
                    if (!dur && Date.now() - _initialSeekArmedAt < 8000) return;
                    _initialSeekPending = false;
                    if (dur > 0 && initialSeek >= dur - 2) initialSeek = Math.max(0, dur - 1);
                    try { art.currentTime = initialSeek; } catch(e) {}
                    try { v.currentTime = initialSeek; } catch(e) {}
                    if (art.hls && typeof art.hls.startLoad === "function") {
                      try { art.hls.startLoad(initialSeek); } catch(e) {}
                    }
                    sendStatus();
                  }
                  art.on("video:loadedmetadata", applyInitialSeek);
                  art.on("video:canplay", applyInitialSeek);
                  window.addEventListener("pagehide", function() {
                    try { if (art && art.hls) art.hls.destroy(); } catch(e) {}
                  });


                  function sendStatus() {
                    var v = art.video || document.querySelector("video");
                    if (!v) return;
                    var dur = v.duration || art.duration || 0;
                    var cur = v.currentTime || 0;
                    var bufferedEnd = 0;
                    if (v.buffered && v.buffered.length > 0) {
                      bufferedEnd = v.buffered.end(v.buffered.length - 1);
                    }

                    try {
                      window.parent.postMessage({
                        type: "WATCHPLAY_STATUS",
                        currentTime: cur,
                        duration: dur,
                        paused: !!v.paused, buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
                        muted: !!v.muted,
                        volume: typeof v.volume === "number" ? v.volume : 1,
                        buffered: bufferedEnd,
                        playbackRate: v.playbackRate || 1,
                        readyState: v.readyState || 0,
                        videoWidth: v.videoWidth || 0,
                        videoHeight: v.videoHeight || 0,
                      }, "*");
                    } catch(e) {}
                  }

                  function notifyEnded() {
                    try {
                      window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
                    } catch(e) {}
                  }

                  window.addEventListener("pagehide", function() { clearInterval(_animeStatusInterval2); });
                  var _animeStatusInterval2 = setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 7 !== 0) return; sendStatus(); }, 300);

                  // Auto-Healer A/V Sync
                  (function initAVSyncArt2() {
                    var lastFrameCallbackTime = Date.now();
                    var lastCheckedCurrentTime = 0;
                    var lastTotalFrames = 0;
                    var stallTicks = 0;
                    var isHealing = false;
                    var lastHealAt = 0;

                    function trackFrameRender(v) {
                      if (!v) return;
                      if (typeof v.requestVideoFrameCallback === 'function' && !v._rvfcActive) {
                        v._rvfcActive = true;
                        function onFrame() {
                          lastFrameCallbackTime = Date.now();
                          if (v && !v.paused) {
                            v.requestVideoFrameCallback(onFrame);
                          } else if (v) {
                            v._rvfcActive = false;
                          }
                        }
                        try { v.requestVideoFrameCallback(onFrame); } catch(e) { v._rvfcActive = false; }
                      }
                    }

                    window.addEventListener("pagehide", function() { clearInterval(_animeAvInterval2); });
                    var _animeAvInterval2 = setInterval(function() {
                      var v = art.video || document.querySelector("video");
                      // Aba oculta/minimizada: rVFC para de disparar e totalVideoFrames
                      // congela mesmo com o audio andando. Sem esta guarda o healer via
                      // "imagem congelada" falsa e curava/derrubava ao minimizar.
                      // Reancora as baselines pra volta nao curar no 1o tick visivel.
                      if (document.hidden) {
                        stallTicks = 0;
                        lastFrameCallbackTime = Date.now();
                        if (v) {
                          lastCheckedCurrentTime = v.currentTime || 0;
                          if (typeof v.getVideoPlaybackQuality === 'function') {
                            try { var qh = v.getVideoPlaybackQuality(); if (qh && typeof qh.totalVideoFrames === 'number') lastTotalFrames = qh.totalVideoFrames; } catch(e) {}
                          }
                        }
                        return;
                      }
                      if (!v) return;
                      trackFrameRender(v);

                      if (v.paused || v.ended || v.seeking || v.readyState < 2) {
                        stallTicks = 0;
                        lastCheckedCurrentTime = v.currentTime || 0;
                        return;
                      }

                      var now = Date.now();
                      var cur = v.currentTime || 0;
                      var audioMoving = cur > (lastCheckedCurrentTime + 0.35);
                      lastCheckedCurrentTime = cur;

                      if (audioMoving) {
                        var frameFresh = false;
                        if (typeof v.requestVideoFrameCallback === 'function') {
                          if ((now - lastFrameCallbackTime) < 1800) frameFresh = true;
                        }
                        if (typeof v.getVideoPlaybackQuality === 'function') {
                          try {
                            var q = v.getVideoPlaybackQuality();
                            if (q && typeof q.totalVideoFrames === 'number') {
                              if (q.totalVideoFrames > lastTotalFrames) {
                                frameFresh = true;
                                lastTotalFrames = q.totalVideoFrames;
                              }
                            }
                          } catch(e) {}
                        }

                        if (!frameFresh && (typeof v.requestVideoFrameCallback === 'function' || typeof v.getVideoPlaybackQuality === 'function')) {
                          stallTicks++;
                          if (stallTicks >= 2 && (now - lastHealAt > 3500) && !isHealing) {
                            isHealing = true;
                            lastHealAt = now;
                            stallTicks = 0;
                            try {
                              if (art && art.hls && typeof art.hls.recoverMediaError === 'function') {
                                art.hls.recoverMediaError();
                              }
                              var nowP = v.currentTime;
                              v.currentTime = nowP + 0.005;
                              v._rvfcActive = false;
                              trackFrameRender(v);
                            } catch(err) {}
                            finally { setTimeout(function() { isHealing = false; }, 800); }
                          }
                        } else {
                          stallTicks = 0;
                        }
                      }
                    }, 800);
                  })();

                  window.addEventListener("message", function(e) {
                    if (e.source !== window.parent) return;
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                      if (!vid) vid = document.querySelector('video');
                      if (vid) {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (e.data.url) {
                              var track = document.createElement('track');
                              track.id = 'playinfinity-subtitle';
                              track.kind = 'captions';
                              track.label = e.data.label || 'Português (Brasil)';
                              track.srclang = 'pt-BR';
                              var _subUrl = null;
                              try { _subUrl = new URL(e.data.url, window.location.origin); } catch(_subErr) {}
                              if (!_subUrl || (_subUrl.protocol !== 'https:' && _subUrl.protocol !== 'http:') || _subUrl.origin !== window.location.origin) return;
                              track.src = _subUrl.href;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { if (this.track) this.track.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          if (tr.track) tr.track.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

                    if (!e.data) return;
                    var v = art.video || document.querySelector("video");

                    switch (e.data.type) {
                      case "PLAY":
                        if (v) {
                          var playTarget = (art && typeof art.play === "function") ? art.play() : v.play();
                          if (playTarget && typeof playTarget.then === "function") {
                            playTarget.then(sendStatus).catch(function(err) {
                              if (!err || err.name !== "NotAllowedError") { sendStatus(); return; }
                              v.muted = true;
                              v.play().then(function() {
                                try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {}
                                sendStatus();
                              }).catch(function() { sendStatus(); });
                            });
                          } else {
                            sendStatus();
                          }
                        }
                        break;
                      case "PAUSE":
                        if (art) art.pause();
                        else if (v) v.pause();
                        sendStatus();
                        break;
                      case "TOGGLE_PLAY":
                        if (art) art.toggle();
                        else if (v) { v.paused ? v.play().catch(function() {}) : v.pause(); }
                        sendStatus();
                        break;
                      case "SEEK":
                      case "SEEK_ABSOLUTE":
                        _initialSeekPending = false;
                        var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                        if (typeof t === "number" && isFinite(t)) {
                          var maxT = (v && v.duration > 0 && isFinite(v.duration)) ? v.duration : Infinity;
                          t = Math.max(0, Math.min(t, maxT));
                          if (art) art.currentTime = t;
                          else if (v) v.currentTime = t;
                          if (e.data.resumePlay && v && v.paused) v.play().catch(function() {});
                          sendStatus();
                        }
                        break;
                      case "SEEK_RELATIVE":
                        _initialSeekPending = false;
                        var deltaRel = Number(e.data.seconds);
                        var curRel = (art ? art.currentTime : (v ? v.currentTime : 0)) || 0;
                        var maxRel = (v && v.duration > 0 ? v.duration : 99999);
                        var tRel = typeof e.data.time === "number" && !isNaN(e.data.time)
                          ? Math.max(0, Math.min(e.data.time, maxRel))
                          : (Number.isFinite(deltaRel) ? Math.max(0, Math.min(curRel + deltaRel, maxRel)) : NaN);
                        if (!isNaN(tRel)) {
                          if (art) art.currentTime = tRel;
                          else if (v) v.currentTime = tRel;
                          if (e.data.resumePlay && v && v.paused) v.play().catch(function() {});
                          sendStatus();
                        }
                        break;
                      case "SKIP_INTRO":
                        _initialSeekPending = false;
                        var rawSec = Number(e.data.seconds);
                        var sec = Number.isFinite(rawSec) ? rawSec : 85;
                        var cur = (v ? v.currentTime : 0) || 0;
                        var maxD = (v && v.duration > 0 ? v.duration : 99999);
                        var target = Math.max(0, Math.min(cur + sec, maxD - 5));
                        if (art) art.currentTime = target;
                        else if (v) v.currentTime = target;
                        sendStatus();
                        break;
                      case "SET_VOLUME":
                        if (typeof e.data.volume === "number") {
                          var volNext = Math.max(0, Math.min(1, e.data.volume));
                          if (art) { art.volume = volNext; if (!e.data.preserveMuted) art.muted = (volNext === 0); }
                          else if (v) { v.volume = volNext; if (!e.data.preserveMuted) v.muted = (volNext === 0); }
                          sendStatus();
                        }
                        break;
                      case "SET_MUTED":
                      case "setMuted":
                        if (art) art.muted = !!e.data.muted;
                        else if (v) v.muted = !!e.data.muted;
                        sendStatus();
                        break;
                      case "SET_PLAYBACK_RATE":
                        if (typeof e.data.rate === "number" && e.data.rate > 0) {
                          if (art) art.playbackRate = e.data.rate;
                          else if (v) v.playbackRate = e.data.rate;
                          sendStatus();
                        }
                        break;
                      case "REQUEST_STATUS":
                        sendStatus();
                        break;
                    }
                  });

                  art.on("video:ended", notifyEnded);
                })();
              </script>
            </body>
            </html>
          `);
        }

        // Fallback silencioso automático para o WatchPlayer oficial caso a extração direta falhe
        return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}${resumeTimeQuery(req.query.t)}`);
      }

      // Fallback padrão
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}${resumeTimeQuery(req.query.t)}`);
    } catch (err: any) {
      console.error("[Anime Stream Error]:", err.message);
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}${resumeTimeQuery(req.query.t)}`);
    }
  });

export default router;
