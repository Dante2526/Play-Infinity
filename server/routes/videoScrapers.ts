import { Router } from "express";
import axios from "axios";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import * as cheerio from "cheerio";
import { ARTPLAYER_VOLUME_FIX_SNIPPET, buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { validateSafeUrl, sanitizeString, isSuperflixDetected, isPrivateOrLocalIp, isPrivateOrLocalHost, isAllowedLiveStreamingDomain, signProxyUrl, verifyProxySignature } from "../utils/helpers";
import { readTextWithCap } from "../utils/httpSecurity";
import { resolveVixsrcStream, resolveDirectAnimeStream } from "./diagnostics";
import { animeDirectStreamCache, vixsrcStreamCache, liveChunkCache, liveVariantRefreshCache, seasonAvailabilityCache, seasonAvailabilityCacheTtlMs } from "../utils/caches";
import { Readable } from "stream";
import { getFirestore, doc, setDoc } from "firebase/firestore";
import { checkVidsrcSeason } from "./vidsrcRoutes";
import { checkVipSeason, checkVizerSeason, getEncontreiSeasonEpisodes, verifyWatchPlayerHtmlHasLiveStream } from "./encontreiLookup";
import { loadNixplayCatalog, resolveNixplaySeriesId } from "../services/nixplayCatalog";
import { forceTokenRefresh } from "../services/saimoLiveTokenWatcher";

/**
 * Filtra as linhas de uma playlist live: remove lixo HTML/WARNING e variantes
 * #EXT-X-STREAM-INF abaixo de 480p (o ABR pode cair até 480p em rede instável).
 *
 * Se TODAS as variantes forem <480p (canal só SD), mantém ao menos a menor —
 * antes o master saía sem nenhuma variante e o canal nunca abria. Variante
 * sem RESOLUTION é mantida (não dá para afirmar que é baixa).
 *
 * A MESMA função é aplicada no rewrite do master e na renovação de variante
 * (vidx): o índice que o player vê é o da playlist filtrada, então a
 * renovação precisa contar sobre a lista filtrada, senão uma variante <480p
 * removida desalinhava o vidx e a renovação devolvia a variante errada.
 */
export function filterLivePlaylistLines(lines: string[]): string[] {
  const variantHeight = (trimmed: string): number | null => {
    const match = trimmed.match(/RESOLUTION=\d+x(\d+)/i);
    return match ? parseInt(match[1], 10) : null;
  };
  const isJunk = (trimmed: string): boolean =>
    trimmed.startsWith("<") || trimmed.includes("</") || trimmed.includes("WARNING");

  // 1ª passada: quais tags STREAM-INF ficam.
  const keptVariantTags = new Set<number>();
  let smallestLowTag = -1;
  let smallestLowHeight = Number.POSITIVE_INFINITY;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith("#EXT-X-STREAM-INF:")) continue;
    const height = variantHeight(trimmed);
    if (height === null || height >= 480) {
      keptVariantTags.add(i);
    } else if (height < smallestLowHeight) {
      smallestLowHeight = height;
      smallestLowTag = i;
    }
  }
  if (keptVariantTags.size === 0 && smallestLowTag >= 0) {
    keptVariantTags.add(smallestLowTag);
  }

  // 2ª passada: monta a saída pulando tag removida + sua URI associada.
  const filteredLines: string[] = [];
  let skipNextLine = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      filteredLines.push(line);
      continue;
    }
    if (isJunk(trimmed)) continue;

    if (skipNextLine && !trimmed.startsWith("#")) {
      skipNextLine = false;
      continue; // URI da variante removida
    }
    skipNextLine = false;

    if (trimmed.startsWith("#EXT-X-STREAM-INF:") && !keptVariantTags.has(i)) {
      skipNextLine = true;
      continue;
    }
    filteredLines.push(line);
  }
  return filteredLines;
}

/**
 * Extrai a URL absoluta da variante `vidx` de um master live recém-buscado,
 * contando na MESMA ordem filtrada que o rewrite entregou ao player
 * (filterLivePlaylistLines). Só contam URIs logo após #EXT-X-STREAM-INF;
 * master malformado sem essas tags cai no comportamento legado (toda linha
 * não-# é candidata). Retorna "" se o índice não existir.
 */
export function extractLiveMasterVariantUrl(masterText: string, vidx: string, baseUrl: string): string {
  const wanted = parseInt(vidx, 10);
  if (!Number.isInteger(wanted) || wanted < 0) return "";
  const lines = filterLivePlaylistLines(String(masterText || "").split("\n"));
  const variantUris: string[] = [];
  const looseUris: string[] = [];
  let lastTag = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("#")) {
      lastTag = trimmed.split(":")[0];
      continue;
    }
    looseUris.push(trimmed);
    if (lastTag === "#EXT-X-STREAM-INF") variantUris.push(trimmed);
  }
  const uri = (variantUris.length > 0 ? variantUris : looseUris)[wanted];
  if (!uri) return "";
  try {
    return uri.startsWith("http") ? uri : new URL(uri, baseUrl).toString();
  } catch {
    return "";
  }
}

/**
 * Content-Type de um segmento live explícito. A extensão manda quando o
 * upstream mascara o tipo (CDN devolvendo .m4s/.aac/.vtt como text/css ou
 * image/*): forçar video/MP2T em init segment fMP4, faixa AAC ou legenda
 * VTT quebra player nativo/Safari com nosniff. Sem extensão conhecida,
 * mantém o Content-Type plausível do upstream e só cai para MP2T no resto.
 */
export function resolveLiveSegmentContentType(url: string, upstreamContentType: string): string {
  let pathname = "";
  try {
    pathname = new URL(url).pathname.toLowerCase();
  } catch {
    pathname = String(url || "").toLowerCase().split(/[?#]/)[0];
  }
  if (/\.(m4s|mp4|m4v)$/.test(pathname)) return "video/mp4";
  if (/\.aac$/.test(pathname)) return "audio/aac";
  if (/\.mp3$/.test(pathname)) return "audio/mpeg";
  if (/\.vtt$/.test(pathname)) return "text/vtt; charset=utf-8";
  if (/\.(ts|m2ts)$/.test(pathname)) return "video/MP2T";
  const ct = String(upstreamContentType || "").toLowerCase();
  if (
    ct.includes("mp4") || ct.includes("aac") || ct.includes("octet-stream") ||
    ct.startsWith("video/") || ct.startsWith("audio/") || ct.includes("text/vtt")
  ) {
    return upstreamContentType;
  }
  return "video/MP2T";
}

const router = Router();

  router.get("/api/anime/hls-proxy", async (req, res) => {
    try {
      const rawUrl = req.query.url as string;
      if (!rawUrl) return res.status(400).send("URL ausente");

      const validation = validateSafeUrl(rawUrl);
      if (!validation.valid) {
        let isAllowedException = false;
        try {
          const parsedHost = new URL(rawUrl).hostname.toLowerCase();
          if (
            parsedHost === "hclod.qzz.io" || parsedHost.endsWith(".hclod.qzz.io") ||
            parsedHost === "watchplay.shop" || parsedHost.endsWith(".watchplay.shop") ||
            parsedHost === "vixsrc.to" || parsedHost.endsWith(".vixsrc.to") ||
            parsedHost === "vixsrc.net" || parsedHost.endsWith(".vixsrc.net") ||
            parsedHost === "vix-content.net" || parsedHost.endsWith(".vix-content.net")
          ) {
            isAllowedException = true;
          }
        } catch (e) {
          // hostname invalido
        }

        if (!isAllowedException) {
          return res.status(403).send("URL não permitida");
        }
      }

      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }

      const referer = (req.query.referer as string) || (rawUrl.includes("vixsrc") || rawUrl.includes("vix-content") ? "https://vixsrc.to/" : "https://v2.watchplay.shop/");
      let originHeader = "https://v2.watchplay.shop";
      try {
        if (referer.startsWith("http")) originHeader = new URL(referer).origin;
      } catch {}

      const isSegment = req.query.is_segment === "true" || rawUrl.includes(".ts") || rawUrl.includes(".m4s");
      // Timeout seguro: 8s para manifests m3u8, 15s para chunks/segmentos de vídeo
      const timeoutMs = isSegment ? 15000 : 8000;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

      // Se o cliente (navegador/player) cancelar ou fechar a conexão, aborta o upstream imediatamente
      req.on("close", () => {
        controller.abort();
      });

      let upstreamRes: Response;
      try {
        upstreamRes = await fetch(rawUrl, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            "Referer": referer,
            "Origin": originHeader
          },
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (!upstreamRes.ok) {
        return res.status(upstreamRes.status).send(`Upstream status: ${upstreamRes.status}`);
      }

      const contentType = upstreamRes.headers.get("content-type") || "";
      const isM3U8 = rawUrl.includes(".m3u8") || contentType.includes("mpegurl") || contentType.includes("application/x-mpegURL");

      if (isM3U8) {
        const { text, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024);
        if (exceeded) return res.status(502).send("Manifesto HLS excedeu limite");
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        const basePath = rawUrl.substring(0, rawUrl.lastIndexOf("/") + 1);

        const rewritten = text.split("\n").map(line => {
          const trimmed = line.trim();
          if (!trimmed) return line;
          if (trimmed.includes('URI="')) {
            return trimmed.replace(/URI="([^"]+)"/, (_, uri) => {
              const fullUri = uri.startsWith("http") ? uri : new URL(uri, basePath).toString();
              return `URI="/api/anime/hls-proxy?url=${encodeURIComponent(fullUri)}&referer=${encodeURIComponent(referer)}&is_segment=true"`;
            });
          }
          if (trimmed.startsWith("#")) return trimmed;
          const fullSegUrl = trimmed.startsWith("http") ? trimmed : new URL(trimmed, basePath).toString();
          return `/api/anime/hls-proxy?url=${encodeURIComponent(fullSegUrl)}&referer=${encodeURIComponent(referer)}&is_segment=true`;
        }).join("\n");

        return res.send(rewritten);
      }

      let finalContentType = contentType || "video/MP2T";
      if (req.query.is_segment === "true") {
        finalContentType = "video/MP2T";
      }
      res.setHeader("Content-Type", finalContentType);
      res.setHeader("Cache-Control", "public, max-age=3600");

      if (upstreamRes.body) {
        // Stream directly to HTTP response avoiding multi-megabyte RAM allocations
        return Readable.fromWeb(upstreamRes.body as any).pipe(res);
      } else {
        const buffer = Buffer.from(await upstreamRes.arrayBuffer());
        return res.send(buffer);
      }
    } catch (err: any) {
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
            <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js"></script>
            <script src="https://cdn.jsdelivr.net/npm/artplayer@5.1.7/dist/artplayer.js"></script>
          </head>
          <body>
            <div id="artplayer-container"></div>
            <script>
              (function() {
                var hlsUrl = "${proxiedStreamUrl}";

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
                          abrEwmaDefaultEstimate: 4000000,
                          maxBufferLength: 60,
                          maxMaxBufferLength: 120,
                          backBufferLength: 90
                        });
                        hls.loadSource(url);
                        hls.attachMedia(video);
                        artInstance.hls = hls;
                      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
                        video.src = url;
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
                      readyState: v.readyState || 0
                    }, "*");
                  } catch(e) {}
                }

                function notifyEnded() {
                  try {
                    window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
                  } catch(e) {}
                }

                setInterval(sendStatus, 300);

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

                  setInterval(function() {
                    var v = art.video || document.querySelector("video");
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
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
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
                          playTarget.then(sendStatus).catch(function() {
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
                      var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                      if (typeof t === "number" && !isNaN(t)) {
                        if (art) art.currentTime = t;
                        else if (v) v.currentTime = t;
                        sendStatus();
                      }
                      break;
                    case "SEEK_RELATIVE":
                      var deltaRel = Number(e.data.seconds);
                      var curRel = (art ? art.currentTime : (v ? v.currentTime : 0)) || 0;
                      var maxRel = (v && v.duration > 0 ? v.duration : (art && art.duration > 0 ? art.duration : 99999));
                      var tRel = typeof e.data.time === "number" && !isNaN(e.data.time)
                        ? Math.max(0, Math.min(e.data.time, maxRel))
                        : (Number.isFinite(deltaRel) ? Math.max(0, Math.min(curRel + deltaRel, maxRel)) : NaN);
                      if (!isNaN(tRel)) {
                        if (art) art.currentTime = tRel;
                        else if (v) v.currentTime = tRel;
                        sendStatus();
                      }
                      break;
                    case "SKIP_INTRO":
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
                        if (art) { art.volume = volNext; if (volNext > 0) art.muted = false; }
                        else if (v) { v.volume = volNext; if (volNext > 0) v.muted = false; }
                        sendStatus();
                      }
                      break;
                    case "SET_MUTED":
                    case "setMuted":
                      if (art) art.muted = !!e.data.muted;
                      else if (v) v.muted = !!e.data.muted;
                      sendStatus();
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
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}`);
    } catch (err: any) {
      console.error("[Vixsrc Stream Route Error]:", err.message);
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}`);
    }
  });

  // API 5: Servidor Nativo de Anime e Alternativas
  router.get("/api/anime-stream", async (req, res) => {
    const { provider = "consumet", id, s = "1", e = "1", title = "", type = "tv" } = req.query;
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
                  var curTime = 0;
                  var isPaused = true;
                  var dur = 1440; // 24 minutos (duração de episódio padrão)
                  var frame = document.getElementById("blogger-frame");

                  function sendStatus() {
                    try {
                      window.parent.postMessage({
                        type: "WATCHPLAY_STATUS",
                        currentTime: curTime,
                        duration: dur,
                        paused: isPaused,
                        muted: false,
                        volume: 1,
                        buffered: curTime + 60,
                        playbackRate: 1,
                        readyState: 4
                      }, "*");
                    } catch(e) {}
                  }

                  // Detecta quando o usuário clica diretamente no player do iframe
                  window.addEventListener("blur", function() {
                    if (isPaused) {
                      isPaused = false;
                      sendStatus();
                    }
                  });

                  // Incrementa o tempo segundo a segundo quando não pausado
                  setInterval(function() {
                    if (!isPaused && curTime < dur) {
                      curTime += 1;
                    }
                    sendStatus();
                  }, 1000);

                  setTimeout(sendStatus, 100);
                  setTimeout(sendStatus, 400);

                  // Escuta comandos vindos da Skin Netflix
                  window.addEventListener("message", function(e) {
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
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

                    if (!e.data) return;
                    switch(e.data.type) {
                      case "PLAY":
                        isPaused = false;
                        sendStatus();
                        break;
                      case "PAUSE":
                        isPaused = true;
                        sendStatus();
                        break;
                      case "TOGGLE_PLAY":
                        isPaused = !isPaused;
                        sendStatus();
                        break;
                      case "SEEK":
                      case "SEEK_ABSOLUTE":
                        var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                        if (typeof t === "number" && !isNaN(t)) {
                          curTime = Math.max(0, Math.min(t, dur));
                          sendStatus();
                        }
                        break;
                      case "SEEK_RELATIVE":
                        var deltaRel = Number(e.data.seconds);
                        var tRel = typeof e.data.time === "number" && !isNaN(e.data.time)
                          ? e.data.time
                          : (Number.isFinite(deltaRel) ? curTime + deltaRel : NaN);
                        if (typeof tRel === "number" && !isNaN(tRel)) {
                          curTime = Math.max(0, Math.min(tRel, dur));
                          sendStatus();
                        }
                        break;
                      case "SKIP_INTRO":
                        var rawSec = Number(e.data.seconds);
                        var skipSec = Number.isFinite(rawSec) ? rawSec : 85;
                        curTime = Math.max(0, Math.min(curTime + skipSec, dur - 5));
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
              <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js"></script>
              <script src="https://cdn.jsdelivr.net/npm/artplayer@5.1.7/dist/artplayer.js"></script>
            </head>
            <body>
              <div id="artplayer-container"></div>
              <script>
                (function() {
                  var hlsUrl = "${proxiedStreamUrl}";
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
                            abrEwmaDefaultEstimate: 4000000,
                            maxBufferLength: 60,
                            maxMaxBufferLength: 120,
                            backBufferLength: 90
                          });
                          hls.loadSource(url);
                          hls.attachMedia(video);
                          artInstance.hls = hls;
                        } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
                          video.src = url;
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
                        readyState: v.readyState || 0
                      }, "*");
                    } catch(e) {}
                  }

                  function notifyEnded() {
                    try {
                      window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
                    } catch(e) {}
                  }

                  setInterval(sendStatus, 300);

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

                    setInterval(function() {
                      var v = art.video || document.querySelector("video");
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
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

                    if (!e.data) return;
                    var v = art.video || document.querySelector("video");

                    switch (e.data.type) {
                      case "PLAY":
                        if (art) art.play().catch(function() {});
                        else if (v) v.play().catch(function() {});
                        sendStatus();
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
                        var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                        if (typeof t === "number" && !isNaN(t)) {
                          if (art) art.currentTime = t;
                          else if (v) v.currentTime = t;
                          sendStatus();
                        }
                        break;
                      case "SEEK_RELATIVE":
                        var deltaRel = Number(e.data.seconds);
                        var curRel = (art ? art.currentTime : (v ? v.currentTime : 0)) || 0;
                        var maxRel = (v && v.duration > 0 ? v.duration : 99999);
                        var tRel = typeof e.data.time === "number" && !isNaN(e.data.time)
                          ? Math.max(0, Math.min(e.data.time, maxRel))
                          : (Number.isFinite(deltaRel) ? Math.max(0, Math.min(curRel + deltaRel, maxRel)) : NaN);
                        if (!isNaN(tRel)) {
                          if (art) art.currentTime = tRel;
                          else if (v) v.currentTime = tRel;
                          sendStatus();
                        }
                        break;
                      case "SKIP_INTRO":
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
                          if (art) art.volume = e.data.volume;
                          else if (v) v.volume = e.data.volume;
                          sendStatus();
                        }
                        break;
                      case "SET_MUTED":
                        if (art) art.muted = !!e.data.muted;
                        else if (v) v.muted = !!e.data.muted;
                        sendStatus();
                        break;
                      case "SET_PLAYBACK_RATE":
                        if (typeof e.data.rate === "number") {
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
        return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}`);
      }

      // Fallback padrão
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}`);
    } catch (err: any) {
      console.error("[Anime Stream Error]:", err.message);
      return res.redirect(`/api/watchplayer-stream?url=${encodeURIComponent(wpTarget)}`);
    }
  });

  // Cache em memória para rota/prefixo funcional de séries do WatchPlayer (/tvshow/, /series/, /serie/) com TTL de 24h
  const watchPlayerWorkingPrefixCache = new Map<string, { prefix: string; timestamp: number }>();
  const PREFIX_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 horas em milissegundos

  // API 6: Stream do WatchPlayer com Autoplay Imediato (sem ter que clicar em Opção 1)
  router.get("/api/watchplayer-stream", async (req, res) => {
    try {
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      
      const targetUrl = req.query.url as string;
      const validation = validateSafeUrl(targetUrl);
      if (!validation.valid) {
        return res.status(403).send(`Acesso bloqueado por segurança: ${validation.error}`);
      }

      // Se for requisição de assinatura MD5 de stream feita pelo próprio player da página
      if (req.query.action_secure_sign) {
        const rawUrl = req.query.raw_url as string;
        const signTarget = new URL(targetUrl);
        signTarget.searchParams.set("action_secure_sign", "1");
        if (rawUrl) signTarget.searchParams.set("raw_url", rawUrl);

        const signRes = await fetch(signTarget.toString(), { signal: AbortSignal.timeout(15000),
          headers: {
            "Referer": targetUrl,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          },
        });
        const signData = await signRes.json();
        return res.json(signData);
      }

      const isWatchPlayerUnavailable = (content: string, url: string, status: number): boolean => {
        if (status >= 400) return true;
        const lowerUrl = (url || "").toLowerCase();
        if (lowerUrl.includes("/login") || lowerUrl.includes("/admin") || lowerUrl.includes("/painel")) return true;
        const lower = (content || "").toLowerCase();
        if (
          lower.includes("login-card") ||
          lower.includes("login-page") ||
          lower.includes("entrar • myplayer") ||
          lower.includes("painel administrativo") ||
          (lower.includes("myplayer") && (lower.includes("bem-vindo") || lower.includes("bem vindo"))) ||
          lower.includes("série não encontrada") ||
          lower.includes("serie não encontrada") ||
          lower.includes("filme não encontrado") ||
          lower.includes("acesso protegido por sessão segura")
        ) {
          return true;
        }
        return false;
      };

      const parsedTarget = new URL(targetUrl);
      let effectiveTargetUrl = targetUrl;

      // Otimização: Identifica ID da série e aplica prefixo funcional previamente cacheado
      const seriesKeyMatch = parsedTarget.pathname.match(/\/(tvshow|series|serie)\/([^/]+)/);
      const seriesId = seriesKeyMatch ? seriesKeyMatch[2] : null;
      const currentPrefix = seriesKeyMatch ? seriesKeyMatch[1] : null;

      const cached = seriesId ? watchPlayerWorkingPrefixCache.get(seriesId) : null;
      if (seriesId && currentPrefix && cached && (Date.now() - cached.timestamp < PREFIX_CACHE_TTL)) {
        const cachedPrefix = cached.prefix;
        if (cachedPrefix !== currentPrefix) {
          effectiveTargetUrl = effectiveTargetUrl.replace(`/${currentPrefix}/`, `/${cachedPrefix}/`);
        }
      }

      const initialController = new AbortController();
      const initialTimeout = setTimeout(() => initialController.abort(), 4500);
      req.on("close", () => initialController.abort());

      let html = "";
      let isUnavailable = false;
      let upstreamRes: Response | null = null;

      try {
        let resAttempt = await fetch(effectiveTargetUrl, {
          headers: {
            "Referer": parsedTarget.origin + "/",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
          redirect: "manual",
          signal: initialController.signal,
        });

        // Trata redirecionamentos manuais (evitando telas de login ou erro)
        if (resAttempt.status >= 300 && resAttempt.status < 400) {
          const loc = resAttempt.headers.get("location") || "";
          if (loc.includes("/login") || loc.includes("/admin") || loc.includes("/painel")) {
            isUnavailable = true;
          } else {
            try {
              const redirectedUrl = new URL(loc, effectiveTargetUrl).toString();
              effectiveTargetUrl = redirectedUrl;
              resAttempt = await fetch(effectiveTargetUrl, {
                headers: {
                  "Referer": parsedTarget.origin + "/",
                  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                },
                redirect: "manual",
                signal: initialController.signal,
              });
            } catch (e) {
              isUnavailable = true;
            }
          }
        }

        upstreamRes = resAttempt;

        if (upstreamRes.status === 200) {
          html = await upstreamRes.text();
          if (isWatchPlayerUnavailable(html, effectiveTargetUrl, upstreamRes.status)) {
            isUnavailable = true;
          }
        } else {
          isUnavailable = true;
        }
      } catch (err) {
        isUnavailable = true;
      } finally {
        clearTimeout(initialTimeout);
      }

      // Se a rota inicial falhou, testa todas as variantes concorrentemente em paralelo (sem esperar uma por uma)
      if (isUnavailable) {
        const alternateVariants: string[] = [];
        if (effectiveTargetUrl.includes("/tvshow/")) {
          alternateVariants.push(effectiveTargetUrl.replace("/tvshow/", "/series/"));
          alternateVariants.push(effectiveTargetUrl.replace("/tvshow/", "/serie/"));
        } else if (effectiveTargetUrl.includes("/series/")) {
          alternateVariants.push(effectiveTargetUrl.replace("/series/", "/tvshow/"));
          alternateVariants.push(effectiveTargetUrl.replace("/series/", "/serie/"));
        } else if (effectiveTargetUrl.includes("/serie/")) {
          alternateVariants.push(effectiveTargetUrl.replace("/serie/", "/series/"));
          alternateVariants.push(effectiveTargetUrl.replace("/serie/", "/tvshow/"));
        }

        if (alternateVariants.length > 0) {
          const probeVariant = async (altUrl: string): Promise<{ url: string; res: Response; html: string }> => {
            const probeCtrl = new AbortController();
            const probeTimer = setTimeout(() => probeCtrl.abort(), 4000);
            req.on("close", () => probeCtrl.abort());

            try {
              let currentUrl = altUrl;
              let altRes = await fetch(currentUrl, {
                headers: {
                  "Referer": new URL(altUrl).origin + "/",
                  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                },
                redirect: "manual",
                signal: probeCtrl.signal,
              });

              if (altRes.status >= 300 && altRes.status < 400) {
                const loc = altRes.headers.get("location") || "";
                if (!loc.includes("/login") && !loc.includes("/admin") && !loc.includes("/painel")) {
                  currentUrl = new URL(loc, currentUrl).toString();
                  altRes = await fetch(currentUrl, {
                    headers: {
                      "Referer": new URL(altUrl).origin + "/",
                      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    },
                    redirect: "manual",
                    signal: probeCtrl.signal,
                  });
                }
              }

              if (altRes.status === 200) {
                const altText = await altRes.text();
                if (!isWatchPlayerUnavailable(altText, currentUrl, altRes.status)) {
                  return { url: currentUrl, res: altRes, html: altText };
                }
              }
              throw new Error("Unavailable");
            } finally {
              clearTimeout(probeTimer);
            }
          };

          try {
            // Executa todas as variantes em paralelo: a primeira que responder com sucesso vence imediatamente!
            const winner = await Promise.any(alternateVariants.map(probeVariant));
            effectiveTargetUrl = winner.url;
            upstreamRes = winner.res;
            html = winner.html;
            isUnavailable = false;

            // Salva no cache o prefixo que funcionou para essa série
            if (seriesId) {
              const matchedWinner = winner.url.match(/\/(tvshow|series|serie)\//);
              if (matchedWinner) {
                watchPlayerWorkingPrefixCache.set(seriesId, { prefix: matchedWinner[1], timestamp: Date.now() });
              }
            }
          } catch (e) {
            // Nenhuma variante respondeu positivamente
          }
        }
      }

      if (isUnavailable) {
        console.warn(`[WatchPlayer Stream Status ${upstreamRes.status}]: Episódio não encontrado ou tela de login no WatchPlayer (${effectiveTargetUrl}). Acionando fallback.`);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(404).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <head>
            <meta charset="utf-8">
            <style>
              html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
            </style>
          </head>
          <body>
            <script>
              try {
                window.parent.postMessage({ 
                  type: "WATCHPLAY_UNAVAILABLE", 
                  reason: "content_not_found",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
      }

      // 0.05 Filtro de Idioma: Detecta se o WatchPlayer retornou a versão Legendada / Inglês
      // Se for Legendado, aciona o fallback silencioso do frontend para buscar a versão Dublada nos outros servidores (VIP/NixPlay/MixDrop).
      const isLegendado = html.includes('MyPlayerAudio="Legendado"') || 
                          html.includes("MyPlayerAudio='Legendado'") ||
                          html.includes('MyPlayerAudio="Inglês"') ||
                          html.includes("MyPlayerAudio='Inglês'");

      if (isLegendado) {
        console.warn(`[WatchPlayer Stream]: Versão Legendada/Inglês detectada (${effectiveTargetUrl}). Acionando fallback para buscar versão PT-BR.`);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(404).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <head>
            <meta charset="utf-8">
            <style>
              html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
            </style>
          </head>
          <body>
            <script>
              try {
                window.parent.postMessage({ 
                  type: "WATCHPLAY_UNAVAILABLE", 
                  reason: "english_language",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
      }

      // 0.0 Se o WatchPlayer retornou uma página de escolha de players intermediária (ex: "Escolha uma opção de player"),
      // auto-seleciona a opção prioritária (Dublado PT-BR / ?player=0) no próprio servidor de forma invisível
      if (
        html.includes("player-choice") ||
        html.includes("player-choice-option") ||
        html.includes("player-choice-title") ||
        /Escolha uma op[çc][ãa]o/i.test(html)
      ) {
        const optionMatches = [
          ...html.matchAll(/<a[^>]*class=["'][^"']*player-choice-option[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)
        ];
        let selectedHref = "";
        // Prioriza estritamente Dublado PT-BR
        for (const match of optionMatches) {
          const href = match[1];
          const text = match[2];
          if (/dublado|pt-br|nacional|portugu/i.test(text)) {
            selectedHref = href;
            break;
          }
        }
        if (!selectedHref && optionMatches.length > 0) {
          selectedHref = optionMatches[0][1];
        }
        if (!selectedHref && !effectiveTargetUrl.includes("player=")) {
          selectedHref = "?player=0";
        }

        if (selectedHref) {
          const choiceUrl = new URL(selectedHref, effectiveTargetUrl).toString();
          console.log(`[WatchPlayer Stream] Auto-resolvendo tela de opções para o player direto: ${choiceUrl}`);
          effectiveTargetUrl = choiceUrl;
          try {
            const choiceRes = await fetch(effectiveTargetUrl, { signal: AbortSignal.timeout(15000),
              headers: {
                "Referer": parsedTarget.origin + "/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
              },
              redirect: "manual",
            });
            if (choiceRes.status === 200) {
              const choiceHtml = await choiceRes.text();
              if (!isWatchPlayerUnavailable(choiceHtml, effectiveTargetUrl, choiceRes.status)) {
                html = choiceHtml;
              } else {
                isUnavailable = true;
              }
            } else {
              isUnavailable = true;
            }
          } catch (err: any) {
            console.warn("[WatchPlayer Choice Resolution Error]:", err.message);
            isUnavailable = true;
          }

          if (isUnavailable) {
            console.warn(`[WatchPlayer Stream]: Opção de player inválida ou inacessível (${effectiveTargetUrl}). Acionando fallback.`);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.status(404).send(`
              <!DOCTYPE html>
              <html lang="pt-BR">
              <head>
                <meta charset="utf-8">
                <style>
                  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
                </style>
              </head>
              <body>
                <script>
                  try {
                    window.parent.postMessage({ 
                      type: "WATCHPLAY_UNAVAILABLE", 
                      reason: "choice_unavailable",
                      playerFrameUrl: window.location.href
                    }, "*");
                  } catch(e) {}
                </script>
              </body>
              </html>
            `);
          }
        }
      }

      // 0. Bloqueio definitivo do Superflix via heurística robusta (regex multi-domínio, meta refresh, scripts e redirects)
      const isFallbackMode = isSuperflixDetected(html, effectiveTargetUrl) || (upstreamRes.url ? isSuperflixDetected("", upstreamRes.url) : false);

      if (isFallbackMode) {
        console.warn(`[Superflix Banido]: WatchPlayer tentou redirecionar para Superflix (${effectiveTargetUrl}). Bloqueando e acionando fallback.`);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(404).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <head>
            <meta charset="utf-8">
            <style>
              html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
            </style>
          </head>
          <body>
            <script>
              try {
                window.parent.postMessage({ 
                  type: "WATCHPLAY_UNAVAILABLE", 
                  reason: "superflix_banned",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
      }

      // 0.05 Fail-fast: se o WatchPlayer embutiu createMyPlayer({ url: "...m3u8" }) mas o manifesto
      // retorna 404 na CDN (ex.: temporada recém-lançada no TMDB ainda sem arquivo no WatchPlayer),
      // emite WATCHPLAY_UNAVAILABLE em ~300ms em vez de travar 10s tentando 5x o 404 no ArtPlayer.
      if (/createMyPlayer\s*\(/i.test(html) && /url\s*:\s*["']https?:\\?\/\\?\//i.test(html)) {
        const liveOk = await verifyWatchPlayerHtmlHasLiveStream(html, 2000);
        if (!liveOk) {
          console.warn(`[WatchPlayer Proxy] Stream embutido retornou 404/inválido para ${targetUrl}. Emitindo WATCHPLAY_UNAVAILABLE rápido.`);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          return res.status(200).send(`
          <!DOCTYPE html>
          <html lang="pt-BR">
          <body style="margin:0;padding:0;background:#000;overflow:hidden;">
            <script>
              try {
                window.parent.postMessage({
                  type: "WATCHPLAY_UNAVAILABLE",
                  reason: "m3u8_not_found",
                  playerFrameUrl: window.location.href
                }, "*");
              } catch(e) {}
            </script>
          </body>
          </html>
        `);
        }
      }

      // 0.1 Remoção do devtools detector e scripts que redirecionam para tela preta/404
      html = html.replace(/<script[^>]*devtools[^>]*><\/script>/gi, "");
      html = html.replace(/<script[^>]*analytics\.js[^>]*><\/script>/gi, "");
      html = html.replace(/<script[^>]*>[\s\S]*?devtoolsDetector[\s\S]*?<\/script>/gi, "");

      // 1. Ativar AUTO_PLAY_ENABLED no player oficial
      html = html.replace(/var AUTO_PLAY_ENABLED = false;/g, "var AUTO_PLAY_ENABLED = true;");
      html = html.replace(/AUTO_PLAY_ENABLED && options\.length == 1/g, "true");

      // 2. Redirecionar requisições da API interna para o proxy local e garantir carregamento dos assets (suporta v1 e v2)
      html = html.replace(/var HOME_URL = ['"]https:\/\/v[12]\.watchplay\.shop['"];/g, "var HOME_URL = '/api/watchplay-proxy';");
      html = html.replace(/\$\{HOME_URL\}\/api/g, "/api/watchplay-proxy-api");
      html = html.replace(/src=["']\/assets\//g, 'src="https://v2.watchplay.shop/assets/');
      html = html.replace(/href=["']\/assets\//g, 'href="https://v2.watchplay.shop/assets/');

      // 3. Remover rastreadores, banners conhecidos, loaders nativos e telas de escolha
      html = html.replace(/_wau\.push\([^)]*\);?/g, "");
      html = html.replace(/<main[^>]*class=["'][^"']*player-choice[^"']*["'][^>]*>[\s\S]*?<\/main>/gi, "");
      html = html.replace(/<a[^>]*class=["'][^"']*player-back-options[^"']*["'][^>]*>[\s\S]*?<\/a>/gi, "");
      html = html.replace(/<div[^>]*class=["'][^"']*changeOptions[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, "");
      html = html.replace(/Mostrar\s*Op[çc][õo]es/gi, "");
      html = html.replace(/\$\('body'\)\.append\(`<div class="player_loading">[\s\S]*?<\/div>`\);/g, "/* player_loading bloqueado */");
      html = html.replace(/\$\('body'\)\.append\(textoContexto\);/g, "/* notify bloqueado */");

      // 4. Inutilizar todos os controles e overlays nativos do Artplayer na própria inicialização
      html = html.replace(/setting:\s*true,/g, "setting: false,");
      html = html.replace(/pip:\s*true,/g, "pip: false,");
      html = html.replace(/playbackRate:\s*true,/g, "playbackRate: false,");
      html = html.replace(/aspectRatio:\s*true,/g, "aspectRatio: false,");
      html = html.replace(/lock:\s*true,/g, "lock: false,");
      html = html.replace(/fastForward:\s*true,/g, "fastForward: false,");
      html = html.replace(/autoOrientation:\s*true,/g, "autoOrientation: false,");
      html = html.replace(/fullscreen:\s*true,/g, "fullscreen: false,");
      html = html.replace(/fullscreenWeb:\s*true,/g, "fullscreenWeb: false,");

      // 4.0 Suporte robusto a filmes diretos com createMyPlayer e Artplayer
      html = html.replace(/createMyPlayer\(\s*\{/g, "window.artInstance = createMyPlayer({ autoplay: true, ");
      html = html.replace(/autoplay:\s*false/g, "autoplay: true");

      html = html.replace(
        /artInstance = new Artplayer\(\{/g,
        `${ARTPLAYER_VOLUME_FIX_SNIPPET}
          artInstance = new Artplayer({
            volume: 1,
            controls: [],
            hotkey: false,
            gesture: false,
            miniProgressBar: false,
            backdrop: false,
            playsInline: true,
            autoPlayback: false,
            icons: { state: '' },`
      );

      // 4.1 Otimização de Buffer e ABR estilo Netflix no Hls.js
      html = html.replace(
        /maxBufferLength:\s*10,\s*maxMaxBufferLength:\s*20/g,
        `enableWorker: true,
         lowLatencyMode: false,
         maxBufferLength: 60,
         maxMaxBufferLength: 120,
         maxBufferSize: 100 * 1000 * 1000,
         maxBufferHole: 0.5,
         backBufferLength: 90,
         abrEwmaDefaultEstimate: 4000000,
         abrBandWidthFactor: 0.85,
         abrBandWidthUpFactor: 0.7,
         fragLoadingMaxRetry: 6,
         manifestLoadingMaxRetry: 6,
         levelLoadingMaxRetry: 6,
         fragLoadingRetryDelay: 500`
      );

      // 5. Ocultar seletores nativos e carrossel de episódios no HTML inicial
      html = html.replace(
        /<div class="players_select_container">/g,
        '<div class="players_select_container" style="display:none !important; opacity:0 !important; visibility:hidden !important; pointer-events:none !important;">'
      );
      html = html.replace(
        /<div class="player_container">/g,
        '<div class="player_container visible" style="position:absolute !important; top:0 !important; left:0 !important; width:100% !important; height:100% !important; transition:none !important;">'
      );

      // 5.1 Garantir que todos os scripts, estilos e fontes carreguem da CDN oficial (v2.watchplay.shop) sem redirect 301 em cascata
      html = html.replace(/(src|href)=["']\/assets\/([^"']+)["']/gi, '$1="https://v2.watchplay.shop/assets/$2"');
      html = html.replace(/<head>/i, '<head><base href="https://v2.watchplay.shop/">');

      // 6. Injetar CSS de blackout absoluto e script de monitoramento no <head>
      const autoPlayInjection = `
        <style>
          * {
            -webkit-tap-highlight-color: transparent !important;
          }

          html, body {
            background: #000 !important;
            margin: 0 !important;
            padding: 0 !important;
            width: 100% !important;
            height: 100% !important;
            overflow: hidden !important;
          }

          /* Oculta tudo que não for o vídeo: seletores de opções, carrossel, banners, toasts e loaders nativos */
          .players_select_container,
          .player-choice,
          .player-choice-card,
          .player-choice-options,
          .player-choice-option,
          .player-back-options,
          #player-choice-title,
          [class*="player-choice"],
          [class*="player-back"],
          .seasonepisodeSelector,
          .seasonSelector,
          .episodeSelector,
          .player_select_item,
          .player_loading,
          .changeOptions,
          .changeEpisode,
          .btn-opcoes,
          .mostrar_opcoes,
          #mostrar_opcoes,
          .embedder_especial,
          .embedder_info,
          .shion_native_notify_system,
          #_wau_container,
          [class*="player_loading"],
          [class*="seasonepisode"],
          [class*="select_language"],
          [class*="languages_selector"],
          [class*="changeOptions"],
          [class*="players_select"],
          [class*="option"],
          [id*="option"],
          .art-poster {
            display: none !important;
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            width: 0 !important;
            height: 0 !important;
            z-index: -9999 !important;
          }

          /* Container do player e raiz do Artplayer: SEMPRE visíveis e em tela cheia */
          .player_container,
          .player_container.visible,
          .player_container .infra,
          #artplayer-container,
          #tv-player,
          .art-video-player {
            display: block !important;
            position: absolute !important;
            top: 0 !important;
            left: 0 !important;
            width: 100% !important;
            height: 100% !important;
            opacity: 1 !important;
            visibility: visible !important;
            transition: none !important;
            transform: none !important;
            background: #000 !important;
            pointer-events: auto !important;
          }

          /* O vídeo original é a única coisa exibida com foco total */
          video,
          .art-video,
          .art-video-player video {
            display: block !important;
            position: absolute !important;
            top: 0 !important;
            left: 0 !important;
            width: 100% !important;
            height: 100% !important;
            object-fit: contain !important;
            opacity: 1 !important;
            visibility: visible !important;
            background: #000 !important;
            z-index: 5 !important;
          }

          /* BLINDAGEM COMPLETA DOS CONTROLES NATIVOS DO ARTPLAYER:
             Oculta a barra de controles e menus nativos para a Skin Netflix assumir,
             mas NUNCA destrói a camada de vídeo nem impede o funcionamento do player. */
          body.hide-native-controls .art-top,
          body.hide-native-controls .art-bottom,
          body.hide-native-controls .art-controls,
          body.hide-native-controls .art-controls-left,
          body.hide-native-controls .art-controls-center,
          body.hide-native-controls .art-controls-right,
          body.hide-native-controls .art-settings,
          body.hide-native-controls .art-setting,
          body.hide-native-controls .art-subtitle-setting,
          body.hide-native-controls .art-contextmenu,
          body.hide-native-controls .art-danmuku,
          body.hide-native-controls .art-fast-forward,
          body.hide-native-controls .art-lock,
          body.hide-native-controls .art-poster,
          body.hide-native-controls .art-notice,
          body.hide-native-controls .art-notice-inner,
          body.hide-native-controls .art-info,
          body.hide-native-controls .art-info-panel,
          body.hide-native-controls .art-progress,
          body.hide-native-controls .art-progress-loaded,
          body.hide-native-controls .art-progress-played,
          body.hide-native-controls .art-progress-highlight,
          body.hide-native-controls .art-progress-tip,
          body.hide-native-controls .art-control,
          body.hide-native-controls .art-control-fullscreen,
          body.hide-native-controls .art-control-volume,
          body.hide-native-controls .art-control-play,
          body.hide-native-controls .art-control-time,
          body.hide-native-controls [class*="art-control"],
          body.hide-native-controls .art-volume-panel,
          body.hide-native-controls .art-icon-state,
          body.hide-native-controls .wp-seek-10,
          body.hide-native-controls .wp-seek-back,
          body.hide-native-controls .wp-seek-forward,
          body.hide-native-controls [class*="wp-seek"],
          body.hide-native-controls #pip-skip-intro-btn,
          body.hide-native-controls #pip-skip-toast,
          body.hide-native-controls #tv-player .art-bottom,
          body.hide-native-controls #tv-player .art-controls,
          body.hide-native-controls #tv-player [class*="art-control"],
          body.hide-native-controls #tv-player .art-progress {
            display: none !important;
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            animation: none !important;
          }

          /* Ocultar elementos de estado sem usar display: none para não quebrar o Artplayer */
          .art-state,
          .art-layer-state,
          .art-loading,
          .art-layer-loading,
          .art-mask {
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            animation: none !important;
          }
        </style>

        <script>
          (function() {
            // Recebe estado da skin do iframe pai para mostrar/ocultar controles nativos
            window.addEventListener("message", function(e) {
              if (e.data && e.data.type === "NETFLIX_SKIN_ACTIVE") {
                document.body.classList.add("hide-native-controls");
              } else if (e.data && e.data.type === "NETFLIX_SKIN_INACTIVE") {
                document.body.classList.remove("hide-native-controls");
              }
            });

            // 0. Otimização Agressiva de Buffer e Fast-Seek no Hls.js
            function applyHlsFastSeekConfig(cfg) {
              if (!cfg) return;
              try {
                cfg.enableWorker = true;
                cfg.lowLatencyMode = false;
                cfg.maxBufferLength = 60; // 60s de buffer à frente para busca ágil
                cfg.maxMaxBufferLength = 120; // 120s mantidos conforme requisitado
                cfg.backBufferLength = 90; // Libera imediatamente segmentos passados da memória
                cfg.maxBufferSize = 100 * 1000 * 1000;
                cfg.maxBufferHole = 0.5;
                cfg.nudgeOffset = 0.15; // Nudge automático para transpor gaps de keyframe
                cfg.nudgeMaxRetry = 6;
                cfg.maxFragLookUpTolerance = 0.25;
                cfg.highBufferWatchdogPeriod = 1.5;
                cfg.startFragPrefetch = true; // Pré-busca o próximo segmento ao avançar
                cfg.progressive = true; // Decodificação progressiva imediata
                cfg.fragLoadingTimeOut = 20000;
                cfg.fragLoadingMaxRetry = 6;
                cfg.fragLoadingRetryDelay = 500;
                cfg.levelLoadingTimeOut = 20000;
                cfg.levelLoadingMaxRetry = 6;
                cfg.manifestLoadingTimeOut = 20000;
                cfg.manifestLoadingMaxRetry = 6;
              } catch(err) {}
            }

            function patchHlsConstructor(HlsClass) {
              if (!HlsClass || HlsClass.__patchedFastSeek) return HlsClass;
              var OrigHls = HlsClass;
              function PatchedHls(config) {
                config = config || {};
                applyHlsFastSeekConfig(config);
                var inst = new OrigHls(config);
                window.__lastHlsInstance = inst;
                return inst;
              }
              PatchedHls.prototype = OrigHls.prototype;
              Object.keys(OrigHls).forEach(function(k) {
                try { PatchedHls[k] = OrigHls[k]; } catch(e) {}
              });
              if (OrigHls.DefaultConfig) {
                applyHlsFastSeekConfig(OrigHls.DefaultConfig);
                PatchedHls.DefaultConfig = OrigHls.DefaultConfig;
              }
              PatchedHls.__patchedFastSeek = true;
              return PatchedHls;
            }

            if (window.Hls) {
              window.Hls = patchHlsConstructor(window.Hls);
            }
            try {
              var _Hls = window.Hls;
              Object.defineProperty(window, 'Hls', {
                configurable: true,
                enumerable: true,
                get: function() { return _Hls; },
                set: function(val) {
                  _Hls = patchHlsConstructor(val);
                }
              });
            } catch(e) {}

            // 1. MutationObserver que oculta overlays nativos adicionados dinamicamente
            // CUIDADO: não ocultar 'art-video-player' (container raiz) nem elementos de vídeo
            var observer = new MutationObserver(function(mutations) {
              for (var i = 0; i < mutations.length; i++) {
                var added = mutations[i].addedNodes;
                for (var j = 0; j < added.length; j++) {
                  var node = added[j];
                  if (node.nodeType !== 1) continue;
                  var cls = typeof node.className === 'string' ? node.className : '';
                  var tag = (node.tagName || '').toUpperCase();
                  // Remove poster padrao para evitar imagem de fundo (fundo cinza piscando)
                  if (tag === 'VIDEO') {
                    node.setAttribute('poster', 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
                  }
                  // Nunca tocar no container raiz do Artplayer nem nos elementos de vídeo para outras propriedades
                  if (cls.indexOf('art-video-player') !== -1 || tag === 'VIDEO') continue;
                  // Ocultar apenas elementos de overlay nativos desnecessários
                  if (
                    cls.indexOf('player_loading') !== -1 ||
                    cls.indexOf('shion_native') !== -1 ||
                    cls === 'art-state' ||
                    cls === 'art-mask' ||
                    cls === 'art-loading' ||
                    cls === 'art-notice' ||
                    cls === 'art-notice-inner'
                  ) {
                    if (cls !== 'art-state' && cls !== 'art-mask' && cls !== 'art-loading') {
                      node.style.setProperty('display', 'none', 'important');
                    }
                    node.style.setProperty('opacity', '0', 'important');
                    node.style.setProperty('visibility', 'hidden', 'important');
                    node.style.setProperty('pointer-events', 'none', 'important');
                  }
                }
              }
            });
            observer.observe(document.documentElement, { childList: true, subtree: true });

            // 2. Auto-Start rápido e resiliente para filmes e séries
            var tries = 0;
            var optionClicked = false;
            var autoStartTimer = setInterval(function() {
              tries++;

              // D) Detecção proativa do vídeo (Filmes via #tv-player e Séries)
              var v = getVideoElement();
              if (v) {
                // NOVO v2.2: restaurar posição de playback após reload do AV Sync
                // Espera readyState >= 3 (HAVE_FUTURE_DATA) antes de tentar seek
                // porque em HLS, seek com readyState baixo (só metadata) falha
                // e o player fica em tela preta.
                if (!window._piSeekRestored && v.readyState >= 3) {
                  try {
                    var seekPos = sessionStorage.getItem('_pi_avsync_seek_pos');
                    if (seekPos) {
                      var pos = parseFloat(seekPos);
                      if (pos > 1 && !isNaN(pos)) {
                        // Retry até 5x (a cada 60ms pelo setInterval): espera artInstance ficar pronto
                        if (window._piSeekRetries === undefined) window._piSeekRetries = 0;
                        window._piSeekRetries++;
                        try {
                          var seeked = false;
                          if (window.artInstance && typeof window.artInstance.seek === 'number') {
                            window.artInstance.seek = pos;
                            seeked = true;
                          } else if (window.artInstance && typeof window.artInstance.currentTime !== 'undefined') {
                            window.artInstance.currentTime = pos;
                            seeked = true;
                          } else {
                            v.currentTime = pos;
                            seeked = true;
                          }
                          if (seeked) {
                            console.warn('[A/V Sync v2] Restaurando posição após reload:', pos, 's (readyState=' + v.readyState + ', retry #' + window._piSeekRetries + ')');
                            // Dispara play logo depois (HLS pode precisar do play pra requisitar segmentos da posição)
                            try { v.play().catch(function(){}); } catch(e) {}
                            // Marca como restaurado e limpa sessionStorage
                            sessionStorage.removeItem('_pi_avsync_seek_pos');
                            window._piSeekRestored = true;
                          }
                        } catch(e) {
                          console.warn('[A/V Sync v2] Erro no seek de restore:', e?.message || e);
                          // Se falhou 5x, desiste
                          if (window._piSeekRetries >= 5) {
                            sessionStorage.removeItem('_pi_avsync_seek_pos');
                            window._piSeekRestored = true;
                          }
                        }
                      } else {
                        // Posição inválida, remove
                        sessionStorage.removeItem('_pi_avsync_seek_pos');
                        window._piSeekRestored = true;
                      }
                    }
                  } catch(e) {}
                }

                // Se o vídeo estiver pausado mas já com metadados ou pronto, tenta dar play
                if (v.paused && (v.readyState >= 1 || v.currentTime > 0)) {
                  v.play().catch(function() {
                    v.muted = true;
                    v.play().then(function() {
                      try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
                    }).catch(function() {});
                  });
                }
                // Se já possui duração válida ou está reproduzindo, envia status e estabiliza
                if ((v.duration > 0 && !isNaN(v.duration)) || v.currentTime > 0 || !v.paused) {
                  sendPlayerStatus(v);
                  if (!v.paused) {
                    clearInterval(autoStartTimer);
                    return;
                  }
                }
              }

              // A) Séries: aciona getepi imediatamente no episódio selecionado sem esperar dezenas de miniaturas
              var ep = document.querySelector('.episodeOption.active') || document.querySelector('.episodeOption');
              if (ep && window.$ && typeof window.getepi === 'function' && !window._epAutoTriggered) {
                window._epAutoTriggered = true;
                window.$(ep).removeClass('active');
                window.getepi(window.$(ep));
              }

              // B) Seletor de áudio (Dublado preferencialmente)
              var dublado = document.querySelector('.select_language[data-target="1"]');
              if (dublado && !dublado.classList.contains('active')) {
                dublado.click();
              }

              // C) Clica na opção de player assim que surgir (preferindo sempre versões com qualidade normal HD/FHD)
              if (!optionClicked) {
                var choiceOptions = Array.prototype.slice.call(document.querySelectorAll('.player-choice-option, a[href*="player="]'));
                if (choiceOptions.length > 0) {
                  // Filtra priorizando opções que NÃO sejam CAM/Cinema
                  var bestChoice = null;
                  var bestScore = -999;
                  for (var c = 0; c < choiceOptions.length; c++) {
                    var txt = (choiceOptions[c].textContent || '').toLowerCase();
                    var href = choiceOptions[c].getAttribute('href') || '';
                    var score = 0;
                    if (txt.includes('cam') || txt.includes('cinema') || txt.includes('ts') || href.includes('cam')) score -= 100;
                    if (txt.includes('dublado') || txt.includes('pt-br')) score += 10;
                    if (txt.includes('hd') || txt.includes('fhd') || txt.includes('1080')) score += 50;
                    
                    score += (c * 0.1); // Desempate preferindo as últimas opções (frequentemente as em HD)
                    
                    if (score > bestScore) {
                      bestScore = score;
                      bestChoice = choiceOptions[c];
                    }
                  }

                  if (!bestChoice) {
                    bestChoice = choiceOptions[choiceOptions.length - 1];
                  }

                  if (bestChoice && bestChoice.getAttribute('href')) {
                    optionClicked = true;
                    var optHref = bestChoice.getAttribute('href');
                    if (optHref) window.location.href = optHref;
                    return;
                  }
                }

                var selectItems = Array.prototype.slice.call(document.querySelectorAll('.players_select_items.visible .player_select_item, .player_select_item'));
                if (selectItems.length > 0) {
                  var bestItem = null;
                  var bestItemScore = -999;
                  for (var s = 0; s < selectItems.length; s++) {
                    var sTxt = (selectItems[s].textContent || '').toLowerCase();
                    var score = 0;
                    if (sTxt.includes('cam') || sTxt.includes('cinema') || sTxt.includes('ts')) score -= 100;
                    if (sTxt.includes('dublado') || sTxt.includes('pt-br')) score += 10;
                    if (sTxt.includes('hd') || sTxt.includes('fhd') || sTxt.includes('1080')) score += 50;
                    
                    score += (s * 0.1);
                    
                    if (score > bestItemScore) {
                      bestItemScore = score;
                      bestItem = selectItems[s];
                    }
                  }
                  if (!bestItem) {
                    bestItem = selectItems[selectItems.length - 1];
                  }
                  optionClicked = true;
                  bestItem.click();
                } else if (!document.querySelector('#tv-player') && !document.querySelector('video') && !window.artInstance) {
                  // Só aciona indisponibilidade se NÃO for um player direto de filme (#tv-player) e não houver vídeo após tempo razoável
                  if (tries > 40 && document.querySelectorAll(".player_select_item").length === 0) {
                    clearInterval(autoStartTimer);
                    try { window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "no_sources" }, "*"); } catch(e){}
                    return;
                  }
                }
              }

              // Timeout após 100 ticks (6.0 segundos sem stream válido)
              if (tries > 100) {
                clearInterval(autoStartTimer);
                if (!v || (!v.duration && v.currentTime === 0 && v.paused)) {
                  try {
                    window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "timeout_no_stream" }, "*");
                  } catch(e) {}
                }
              }
            }, 60);

            // 3. Funções de controle de vídeo e telemetria para o NetflixPlayerSkin
            var introSkippedForCurrentVideo = false;
            var skipDurationSeconds = 40;
            try {
              var savedSkip = parseInt(localStorage.getItem("playinfinity_skip_duration") || "40", 10);
              skipDurationSeconds = !savedSkip || savedSkip === 35 ? 40 : savedSkip;
            } catch(e) {}

            function getVideoElement() {
              if (window.artInstance && window.artInstance.video) {
                return window.artInstance.video;
              }
              return document.querySelector("video");
            }

            function triggerPlay() {
              if (window.artInstance && typeof window.artInstance.play === "function") {
                try { window.artInstance.play(); } catch(e) {}
              }
              var v = getVideoElement();
              if (v) {
                v.play().catch(function() {
                  v.muted = true;
                  v.play().then(function() {
                    try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
                  }).catch(function() {});
                });
                sendPlayerStatus(v);
              }
            }

            function triggerPause() {
              if (window.artInstance && typeof window.artInstance.pause === "function") {
                try { window.artInstance.pause(); } catch(e) {}
              }
              var v = getVideoElement();
              if (v) {
                v.pause();
                sendPlayerStatus(v);
              }
            }

            function triggerTogglePlay() {
              if (window.artInstance && typeof window.artInstance.toggle === "function") {
                try {
                  window.artInstance.toggle();
                  var v = getVideoElement();
                  if (v) sendPlayerStatus(v);
                  return;
                } catch(e) {}
              }
              var v = getVideoElement();
              if (v) {
                if (v.paused) {
                  triggerPlay();
                } else {
                  triggerPause();
                }
              }
            }

            function doSkipIntro(seconds) {
              var sec = Number(seconds) !== undefined && !isNaN(Number(seconds)) ? Number(seconds) : (skipDurationSeconds || 40);
              var video = getVideoElement();
              if (video) {
                var current = video.currentTime || 0;
                var duration = video.duration || 3600;
                var targetTime = Math.max(0, Math.min(current + sec, duration - 10));
                
                try {
                  video.currentTime = targetTime;
                } catch(e) {}

                if (window.artInstance) {
                  try {
                    window.artInstance.currentTime = targetTime;
                  } catch(e) {}
                }

                if (sec > 0) {
                  introSkippedForCurrentVideo = true;
                }

                try {
                  window.parent.postMessage({ 
                    type: "WATCHPLAY_INTRO_SKIPPED", 
                    seconds: sec, 
                    newTime: targetTime 
                  }, "*");
                } catch(e) {}
              }
            }

            var seekStallWatchdog = null;
            function monitorSeekProgress(targetTime) {
              if (seekStallWatchdog) clearInterval(seekStallWatchdog);
              var checkCount = 0;
              var lastPos = targetTime;
              seekStallWatchdog = setInterval(function() {
                checkCount++;
                var v = getVideoElement();
                if (!v) {
                  if (checkCount > 10) clearInterval(seekStallWatchdog);
                  return;
                }
                // Se o vídeo já está avançando normalmente
                if (Math.abs(v.currentTime - lastPos) > 0.15) {
                  clearInterval(seekStallWatchdog);
                  return;
                }
                // Verifica se a posição já está em buffer na memória
                var isBuffered = false;
                if (v.buffered && v.buffered.length > 0) {
                  for (var b = 0; b < v.buffered.length; b++) {
                    if (v.currentTime >= v.buffered.start(b) - 0.2 && v.currentTime <= v.buffered.end(b) + 0.2) {
                      isBuffered = true;
                      break;
                    }
                  }
                }
                // Se já baixou no buffer mas travou em gap de keyframe
                if (isBuffered && checkCount >= 3) {
                  try {
                    v.currentTime = v.currentTime + 0.12;
                  } catch(err) {}
                  v.play().catch(function() {});
                  clearInterval(seekStallWatchdog);
                  return;
                }
                // Se ainda está baixando da rede, apenas garante que o HLS está carregando
                var activeHls = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
                if (activeHls && typeof activeHls.startLoad === "function") {
                  try { activeHls.startLoad(targetTime); } catch(err) {}
                }
                if (!v.paused) {
                  v.play().catch(function() {});
                }
                lastPos = v.currentTime;
                if (checkCount > 10) clearInterval(seekStallWatchdog);
              }, 400);
            }

            // Tecla S manual
            window.addEventListener("keydown", function(e) {
              if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
              if (e.key === "s" || e.key === "S") {
                e.preventDefault();
                doSkipIntro(skipDurationSeconds);
              }
            });

            // Mensagens enviadas pela Skin Netflix VIP
            window.addEventListener("message", function(e) {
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
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

              if (!e.data) return;
              var v = getVideoElement();

              switch (e.data.type) {
                case "SKIP_INTRO":
                  doSkipIntro(e.data.seconds || skipDurationSeconds);
                  break;

                case "PLAY":
                  triggerPlay();
                  break;

                case "PAUSE":
                  triggerPause();
                  break;

                case "TOGGLE_PLAY":
                  triggerTogglePlay();
                  break;

                case "SEEK":
                case "SEEK_ABSOLUTE":
                  var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
                  if (typeof t === "number" && !isNaN(t)) {
                    var maxDur = (v && v.duration > 0) ? v.duration : ((window.artInstance && window.artInstance.duration > 0) ? window.artInstance.duration : 99999);
                    var targetTime = Math.max(0, Math.min(t, maxDur - 0.5));
                    var activeHls = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
                    if (activeHls && typeof activeHls.startLoad === "function") {
                      try { activeHls.startLoad(targetTime); } catch(err) {}
                    }
                    if (window.artInstance) {
                      try { window.artInstance.seek = targetTime; } catch(err) {}
                      try { window.artInstance.currentTime = targetTime; } catch(err) {}
                    }
                    if (v) {
                      try { v.currentTime = targetTime; } catch(err) {}
                      sendPlayerStatus(v);
                      if (e.data.resumePlay || (e.data.wasPlaying !== false && !v.paused)) {
                        v.play().catch(function() {});
                      }
                    }
                    monitorSeekProgress(targetTime);
                  }
                  break;

                case "SEEK_RELATIVE":
                  if (typeof e.data.seconds === "number" && !isNaN(e.data.seconds)) {
                    var curT = (v && typeof v.currentTime === "number") ? v.currentTime : ((window.artInstance && window.artInstance.currentTime) || 0);
                    var maxD = (v && v.duration > 0) ? v.duration : ((window.artInstance && window.artInstance.duration > 0) ? window.artInstance.duration : 99999);
                    var newTime = typeof e.data.time === "number" && !isNaN(e.data.time)
                      ? Math.max(0, Math.min(e.data.time, maxD - 0.5))
                      : Math.max(0, Math.min(curT + e.data.seconds, maxD - 0.5));
                    var activeHlsRel = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
                    if (activeHlsRel && typeof activeHlsRel.startLoad === "function") {
                      try { activeHlsRel.startLoad(newTime); } catch(err) {}
                    }
                    if (window.artInstance) {
                      try { window.artInstance.seek = newTime; } catch(err) {}
                      try { window.artInstance.currentTime = newTime; } catch(err) {}
                    }
                    if (v) {
                      try { v.currentTime = newTime; } catch(err) {}
                      sendPlayerStatus(v);
                      if (e.data.resumePlay || (e.data.wasPlaying !== false && !v.paused)) {
                        v.play().catch(function() {});
                      }
                    }
                    monitorSeekProgress(newTime);
                  }
                  break;

                case "SET_VOLUME":
                  if (v && typeof e.data.volume === "number") {
                    var vol = Math.max(0, Math.min(1, e.data.volume));
                    v.volume = vol;
                    v.muted = (vol === 0);
                    sendPlayerStatus(v);
                  }
                  break;

                case "SET_MUTED":
                  if (v) {
                    v.muted = !!e.data.muted;
                    sendPlayerStatus(v);
                  }
                  break;

                case "SET_PLAYBACK_RATE":
                  if (v && typeof e.data.rate === "number") {
                    v.playbackRate = e.data.rate;
                    sendPlayerStatus(v);
                  }
                  break;

                case "SET_SKIP_DURATION":
                  if (e.data.seconds) {
                    skipDurationSeconds = Number(e.data.seconds);
                    try {
                      localStorage.setItem("playinfinity_skip_duration", String(skipDurationSeconds));
                    } catch(err) {}
                  }
                  break;

                case "TOGGLE_PIP":
                case "REQUEST_PIP":
                  if (v) {
                    try {
                      if (document.pictureInPictureElement) {
                        document.exitPictureInPicture().catch(function() {});
                      } else if (v.requestPictureInPicture) {
                        v.requestPictureInPicture().catch(function() {});
                      }
                    } catch(err) {}
                  }
                  break;

                case "REQUEST_STATUS":
                  sendPlayerStatus(v);
                  break;
              }
            });

            // Envia telemetria limpa para a Skin Netflix do aplicativo principal
            function sendPlayerStatus(v) {
              if (!v) v = getVideoElement();
              if (!v) return;
              try {
                var bufferedEnd = 0;
                if (v.buffered && v.buffered.length > 0) {
                  bufferedEnd = v.buffered.end(v.buffered.length - 1);
                }
                var dur = v.duration;
                if ((!dur || isNaN(dur) || dur === Infinity) && window.artInstance && window.artInstance.duration) {
                  dur = window.artInstance.duration;
                }
                if (!dur || isNaN(dur) || dur === Infinity) {
                  dur = 0;
                }
                window.parent.postMessage({
                  type: "WATCHPLAY_STATUS",
                  currentTime: v.currentTime || 0,
                  duration: dur,
                  paused: !!v.paused, buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
                  muted: !!v.muted,
                  volume: typeof v.volume === "number" ? v.volume : 1,
                  buffered: bufferedEnd,
                  playbackRate: v.playbackRate || 1,
                  readyState: v.readyState || 0
                }, "*");
              } catch(e) {}
            }

            var hasNotifiedEnded = false;
            function notifyEpisodeEnded() {
              if (hasNotifiedEnded) return;
              hasNotifiedEnded = true;
              try {
                window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
              } catch(e) {}
            }

            document.addEventListener('ended', function(e) {
              if (e.target && (e.target.tagName === 'VIDEO' || e.target.nodeName === 'VIDEO')) {
                notifyEpisodeEnded();
              }
            }, true);

            function handleVideoTimeUpdate(v) {
              if (!v) return;
              var cur = v.currentTime || 0;
              var dur = v.duration || 0;

              if (cur < 2 && introSkippedForCurrentVideo) {
                introSkippedForCurrentVideo = false;
              }

              if (cur >= 5 && cur <= 130 && !introSkippedForCurrentVideo) {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_INTRO_ACTIVE", active: true, currentTime: cur }, "*");
                } catch(e) {}
              } else {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_INTRO_ACTIVE", active: false, currentTime: cur }, "*");
                } catch(e) {}
              }

              if (dur > 30 && cur >= (dur - 1.5)) {
                notifyEpisodeEnded();
              }

              sendPlayerStatus(v);
            }

            setInterval(function() {
              var v = getVideoElement();
              if (v) {
                sendPlayerStatus(v);
                if (!v.paused) {
                  handleVideoTimeUpdate(v);
                }
              }
            }, 250);

            ['play', 'pause', 'playing', 'timeupdate', 'waiting', 'stalled', 'seeking', 'seeked', 'volumechange', 'ratechange', 'loadedmetadata', 'canplay'].forEach(function(evtName) {
              document.addEventListener(evtName, function(e) {
                if (e.target && (e.target.tagName === 'VIDEO' || e.target.nodeName === 'VIDEO')) {
                  sendPlayerStatus(e.target);
                }
              }, true);
            });

            // Detecção de erros no stream de vídeo ou perda de conexão para acionar fallback automático
            document.addEventListener('error', function(e) {
              if (e.target && (e.target.tagName === 'VIDEO' || e.target.nodeName === 'VIDEO')) {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "video_playback_error" }, "*");
                } catch(err) {}
              }
            }, true);

            window.addEventListener('offline', function() {
              try {
                window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "network_offline" }, "*");
              } catch(err) {}
            });

            // Monitor e Auto-Healer de Integridade Áudio/Vídeo (A/V Sync & Frame Freeze Recovery)
            // Corrige automaticamente quando a voz/áudio continua mas a imagem do vídeo congela no navegador/GPU
            // v2: threshold 4 (era 2 → menos disparos falsos), reload após 2 heals falhados, cleanup do interval
            (function initAVSyncAutoHealer() {
              var lastFrameCallbackTime = Date.now();
              var lastCheckedCurrentTime = 0;
              var lastTotalFrames = 0;
              var stallTicks = 0;
              var isHealing = false;
              var lastHealAt = 0;
              // NOVO v2: tracking de heals falhos consecutivos e frames frescos sustentados
              var consecutiveFailedHeals = 0;
              var consecutiveFreshTicks = 0;
              var checkIntervalId = null;
              // NOVO v2: estado persistido entre reloads pra evitar loop infinito
              var sessionState = { reloadCount: 0, firstReloadAt: 0 };
              try {
                var saved = sessionStorage.getItem('_pi_avsync_state');
                if (saved) {
                  var parsed = JSON.parse(saved);
                  // Só considera se foi nos últimos 60s
                  if (parsed.firstReloadAt && Date.now() - parsed.firstReloadAt < 60000) {
                    sessionState = parsed;
                    console.warn('[A/V Sync v2 DEBUG] IIFE init: sessionState recuperado do sessionStorage:', JSON.stringify(sessionState));
                  } else {
                    sessionStorage.removeItem('_pi_avsync_state');
                    console.warn('[A/V Sync v2 DEBUG] IIFE init: sessionStorage expirado (>60s), removido');
                  }
                } else {
                  console.warn('[A/V Sync v2 DEBUG] IIFE init: nenhum sessionStorage encontrado (primeira sessão ou sessionStorage não persiste)');
                }
              } catch(e) {
                console.warn('[A/V Sync v2 DEBUG] IIFE init: erro lendo sessionStorage:', e?.message || e);
              }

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
                  try {
                    v.requestVideoFrameCallback(onFrame);
                  } catch(e) {
                    v._rvfcActive = false;
                  }
                }
              }

              function checkAVHealth() {
                var v = getVideoElement();
                if (!v) return;

                trackFrameRender(v);

                if (v.paused || v.ended || v.seeking || v.readyState < 2) {
                  stallTicks = 0;
                  consecutiveFreshTicks = 0;
                  lastCheckedCurrentTime = v.currentTime || 0;
                  return;
                }

                var now = Date.now();
                var cur = v.currentTime || 0;
                var audioMovingForward = cur > (lastCheckedCurrentTime + 0.35);
                lastCheckedCurrentTime = cur;

                if (audioMovingForward) {
                  var frameIsFresh = false;

                  if (typeof v.requestVideoFrameCallback === 'function') {
                    if ((now - lastFrameCallbackTime) < 1800) {
                      frameIsFresh = true;
                    }
                  }

                  if (typeof v.getVideoPlaybackQuality === 'function') {
                    try {
                      var q = v.getVideoPlaybackQuality();
                      if (q && typeof q.totalVideoFrames === 'number') {
                        if (q.totalVideoFrames > lastTotalFrames) {
                          frameIsFresh = true;
                          lastTotalFrames = q.totalVideoFrames;
                        }
                      }
                    } catch(e) {}
                  }

                  if (frameIsFresh) {
                    // NOVO v2: só reseta o contador de heals falhos se o frame ficar fresco
                    // por ~2.4s (3 ticks) — recuperação sustentada, não momentânea
                    consecutiveFreshTicks++;
                    // CORREÇÃO v2.1: era 3 ticks (2.4s) — agressivo demais, resetava entre reloads
                    // porque o frame recuperava brevemente. Agora 30 ticks (24s) = recuperação REAL.
                    if (consecutiveFreshTicks >= 30) {
                      if (consecutiveFailedHeals > 0 || sessionState.reloadCount > 0) {
                        console.warn('[A/V Sync v2 DEBUG] Recuperação sustentada (24s estável). Resetando contadores.');
                      }
                      consecutiveFailedHeals = 0;
                      // Limpa estado de session se recovery foi sustentado
                      if (sessionState.reloadCount > 0) {
                        sessionState = { reloadCount: 0, firstReloadAt: 0 };
                        try { sessionStorage.removeItem('_pi_avsync_state'); } catch(e) {}
                      }
                    }
                    stallTicks = 0;
                  } else if (typeof v.requestVideoFrameCallback === 'function' || typeof v.getVideoPlaybackQuality === 'function') {
                    consecutiveFreshTicks = 0;
                    stallTicks++;
                    // NOVO v2: threshold 4 (era 2) — requer 3.2s de stall sustentado antes de heal
                    if (stallTicks >= 4 && (now - lastHealAt > 3500) && !isHealing) {
                      // NOVO v2: se 2 heals falharam consecutivamente nesta sessão, escalar
                      if (consecutiveFailedHeals >= 2) {
                        // Se ainda não fizemos 2 reloads em 60s, fazer reload do iframe
                        if (sessionState.reloadCount < 2) {
                          // NOVO v2.2: salvar posição de playback antes de reload pra restaurar depois
                          // (evita episódio voltar do começo após reload)
                          try {
                            var savedPos = v.currentTime || 0;
                            if (savedPos > 1) {
                              sessionStorage.setItem('_pi_avsync_seek_pos', String(savedPos));
                              console.warn('[A/V Sync v2 DEBUG] Posição salva pra restore:', savedPos, 's');
                            }
                          } catch(e) {}
                          sessionState.reloadCount = (sessionState.reloadCount || 0) + 1;
                          if (!sessionState.firstReloadAt) sessionState.firstReloadAt = now;
                          console.warn('[A/V Sync v2 DEBUG] Reload disparado. Novo reloadCount:', sessionState.reloadCount, 'firstReloadAt:', sessionState.firstReloadAt, 'agora:', now);
                          try { sessionStorage.setItem('_pi_avsync_state', JSON.stringify(sessionState)); } catch(e) {
                            console.warn('[A/V Sync v2 DEBUG] ERRO salvando sessionStorage:', e?.message || e);
                          }
                          // Verificar se salvou mesmo
                          try {
                            var verify = sessionStorage.getItem('_pi_avsync_state');
                            console.warn('[A/V Sync v2 DEBUG] Verificação pós-save:', verify);
                          } catch(e) {}
                          console.warn('[Play Infinity A/V Sync] 2 heals falharam consecutivos. Recarregando player para recriar pipeline HLS...');
                          // Para o interval antes de recarregar
                          if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
                          try { window.location.reload(); } catch(e) {
                            console.error('[Play Infinity A/V Recovery Error]: reload falhou', e);
                          }
                          return;
                        } else {
                          // 2 reloads em 60s não resolveram — desistir e notificar parent pra trocar de servidor
                          console.error('[Play Infinity A/V Sync] Player persiste congelado após 2 reloads em 60s. Acionando fallback de servidor.');
                          try {
                            window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "av_sync_persistent_freeze" }, "*");
                          } catch(e) {}
                          if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
                          try { sessionStorage.removeItem('_pi_avsync_state'); } catch(e) {}
                          return;
                        }
                      }

                      console.warn('[Play Infinity A/V Sync] Imagem congelada com áudio em reprodução detectada. Executando auto-healing instantâneo...');
                      isHealing = true;
                      lastHealAt = now;
                      stallTicks = 0;
                      consecutiveFailedHeals++; // NOVO v2: incrementa contador antes do heal

                      try {
                        var hls = (window.artInstance && window.artInstance.hls) || window.hls;
                        if (hls && typeof hls.recoverMediaError === 'function') {
                          try { hls.recoverMediaError(); } catch(he) {}
                        }

                        // Micro-nudge no decodificador de vídeo para desobstruir o pipeline da GPU sem perda de posição
                        var nowPos = v.currentTime;
                        v.currentTime = nowPos + 0.005;

                        v._rvfcActive = false;
                        trackFrameRender(v);
                      } catch(err) {
                        console.error('[Play Infinity A/V Recovery Error]:', err);
                      } finally {
                        setTimeout(function() { isHealing = false; }, 800);
                      }
                    }
                  } else {
                    stallTicks = 0;
                  }
                }
              }

              checkIntervalId = setInterval(checkAVHealth, 800);

              // NOVO v2: cleanup ao descarregar — evita leak de interval se iframe for removido
              window.addEventListener('beforeunload', function() {
                if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
              });
              // pagehide é mais confiável em mobile (iOS especialmente)
              window.addEventListener('pagehide', function() {
                if (checkIntervalId) { clearInterval(checkIntervalId); checkIntervalId = null; }
              });
            })();

            // Blindagem do Artplayer: oculta controles via style (NÃO remove do DOM para não quebrar o player)
            var cleanArtNodes = function() {
              if (window.artInstance) {
                try {
                  if (window.artInstance.controls) window.artInstance.controls.show = false;
                } catch(e) {}
                // Ocultar via style apenas barras nativas de controle e avisos, sem bloquear a camada de vídeo e estado
                if (window.artInstance.template) {
                  ['$bottom', '$top', '$notice', '$controls', '$state', '$mask', '$loading'].forEach(function(k) {
                    try {
                      var el = window.artInstance.template[k];
                      if (el && el.style) {
                        if (k !== '$state' && k !== '$mask' && k !== '$loading') {
                          el.style.setProperty('display', 'none', 'important');
                        }
                        el.style.setProperty('opacity', '0', 'important');
                        el.style.setProperty('visibility', 'hidden', 'important');
                        el.style.setProperty('pointer-events', 'none', 'important');
                      }
                    } catch(e) {}
                  });
                }
              }
            };

            var artCheckInterval = setInterval(function() {
              if (window.artInstance) {
                cleanArtNodes();
                if (!window.artInstance._endedHooked) {
                  window.artInstance._endedHooked = true;
                  cleanArtNodes();
                  window.artInstance.on('ready', cleanArtNodes);
                  window.artInstance.on('video:play', cleanArtNodes);
                  window.artInstance.on('video:pause', cleanArtNodes);
                  window.artInstance.on('video:ended', notifyEpisodeEnded);
                  window.artInstance.on('error', function() {
                    try { window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "art_error" }, "*"); } catch(e) {}
                  });
                  window.artInstance.on('video:timeupdate', function() {
                    var v = window.artInstance.video;
                    if (v) handleVideoTimeUpdate(v);
                  });
                }
              }
            }, 300);
          })();
        </script>
      `;

      html = html.replace("</head>", `${autoPlayInjection}</head>`);

      // Verificação proativa de integridade da mídia no CDN (se retornar 404, aciona fallback para VIP Player imediatamente)
      const m3u8Match = html.match(/url:\s*["']([^"']+\.m3u8[^"']*)["']/i);
      if (m3u8Match) {
        let testUrl = m3u8Match[1].replace(/\\/g, "");
        try {
          const cdnCheck = await fetch(testUrl, {
            method: "HEAD",
            headers: { "Referer": effectiveTargetUrl, "User-Agent": "Mozilla/5.0" },
            signal: AbortSignal.timeout(1800)
          });
          if (cdnCheck.status === 404) {
            console.warn(`[WatchPlayer Stream]: CDN retornou 404 para o manifesto m3u8 (${testUrl}). Acionando indisponibilidade para fallback imediato.`);
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            return res.send(`
              <!DOCTYPE html>
              <html lang="pt-BR">
              <head><meta charset="utf-8"></head>
              <body style="background:#000;">
                <script>
                  try {
                    window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "cdn_404" }, "*");
                  } catch(e) {}
                </script>
              </body>
              </html>
            `);
          }
        } catch (e) {
          // Em caso de timeout ou falha de rede na verificação rápida, segue o fluxo normal
        }
      }

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(html);
    } catch (err: any) {
      console.warn("[WatchPlayer Stream Error]:", err.message, "- Acionando fallback seguro.");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      return res.send(`
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <style>
            html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
          </style>
        </head>
        <body>
          <script>
            try {
              window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "stream_error" }, "*");
            } catch(e) {}
          </script>
        </body>
        </html>
      `);
    }
  });

  // API 6.5: Verificação Real de Disponibilidade de Episódios por Temporada
  // Usada pelo front-end (src/services/episodeAvailability.ts) para esconder da grade de
  // episódios qualquer episódio que ainda não tenha streaming disponível em nenhum servidor
  // homologado (ex: temporada anunciada com 50 episódios mas só 40 realmente no ar).
  router.get("/api/check-season", async (req, res) => {
    try {
      const tmdbId = String(req.query.tmdbId || "").trim();
      const season = parseInt(String(req.query.season || ""), 10);
      const count = Math.min(Math.max(parseInt(String(req.query.count || "24"), 10) || 24, 1), 100);

      if (!tmdbId || !season || Number.isNaN(season)) {
        return res.status(400).json({ success: false, error: "Parâmetros 'tmdbId' e 'season' são obrigatórios." });
      }

      const forceRefresh = req.query.force_refresh === "true" || req.query.force_refresh === "1" || Boolean(req.query._cb);
      const cacheKey = `${tmdbId}_${season}_${count}`;
      const cached = !forceRefresh ? seasonAvailabilityCache.get(cacheKey) : null;
      if (cached) {
        return res.json({
          success: true,
          id: tmdbId,
          season,
          availableEpisodes: cached.episodes,
          totalAvailable: cached.episodes.length,
          cached: true,
          // Preserva a origem do resultado: sondagem parcial em cache NÃO
          // vira "verificada" só porque veio do cache (o front ocultaria
          // episódios reais). Entrada legada sem a flag é tratada como não
          // verificada, o lado seguro.
          verifiedFromCatalog: cached.verifiedFromCatalog === true,
        });
      }

      // 1. Verifica se a temporada possui episódios no catálogo Encontrei (MixDrop)
      const numericId = parseInt(tmdbId, 10);
      const catalogEpisodeNumbers = new Set<number>();

      try {
        // Encontrei (MixDrop) — usa índice em memória (sem re-parsear 14 MB por request)
        for (const epNum of getEncontreiSeasonEpisodes(numericId, season)) {
          catalogEpisodeNumbers.add(epNum);
        }
      } catch (err) {
        console.warn("[check-season] Aviso ao checar catálogos locais:", err);
      }

      // Se o catálogo não tem NENHUM episódio para esta temporada, retorna vazio imediatamente
      // (evita false positives de live checks que ignoram o parâmetro 'season')
      if (catalogEpisodeNumbers.size === 0) {
        // Negativo do catálogo: TTL curto (a temporada pode entrar no
        // catálogo a qualquer momento), não os 20 min do resultado completo.
        seasonAvailabilityCache.set(
          cacheKey,
          { episodes: [], timestamp: Date.now(), verifiedFromCatalog: true },
          { ttl: seasonAvailabilityCacheTtlMs({ episodeCount: 0, requestedCount: count, verifiedFromCatalog: true }) }
        );
        return res.json({
          success: true,
          id: tmdbId,
          season,
          availableEpisodes: [],
          totalAvailable: 0,
          cached: false,
          verifiedFromCatalog: true,
        });
      }

      // Se temos todos os episódios solicitados já no catálogo local, podemos retornar direto
      if (catalogEpisodeNumbers.size >= count) {
        const sortedEps = Array.from(catalogEpisodeNumbers).sort((a, b) => a - b);
        seasonAvailabilityCache.set(
          cacheKey,
          { episodes: sortedEps, timestamp: Date.now(), verifiedFromCatalog: true },
          { ttl: seasonAvailabilityCacheTtlMs({ episodeCount: sortedEps.length, requestedCount: count, verifiedFromCatalog: true }) }
        );
        return res.json({
          success: true,
          id: tmdbId,
          season,
          availableEpisodes: sortedEps,
          totalAvailable: sortedEps.length,
          cached: false,
          // Resposta definitiva baseada no catálogo local (confiável): o front pode
          // ocultar episódios "fantasma" com segurança.
          verifiedFromCatalog: true,
        });
      }

      // Mesma heurística já usada em /api/watchplayer-stream para detectar quando o
      // WatchPlayer devolve uma página de "não encontrado" / login em vez do player real.
      const isCheckUnavailable = (content: string, url: string, status: number): boolean => {
        if (status >= 400) return true;
        const lowerUrl = (url || "").toLowerCase();
        if (lowerUrl.includes("/login") || lowerUrl.includes("/admin") || lowerUrl.includes("/painel")) return true;
        const lower = (content || "").toLowerCase();
        return (
          lower.includes("login-card") ||
          lower.includes("login-page") ||
          lower.includes("entrar • myplayer") ||
          lower.includes("painel administrativo") ||
          (lower.includes("myplayer") && (lower.includes("bem-vindo") || lower.includes("bem vindo"))) ||
          lower.includes("série não encontrada") ||
          lower.includes("serie não encontrada") ||
          lower.includes("filme não encontrado") ||
          lower.includes("acesso protegido por sessão segura")
        );
      };

      const cachedPrefixObj = watchPlayerWorkingPrefixCache.get(tmdbId);
      const prefix = (cachedPrefixObj && (Date.now() - cachedPrefixObj.timestamp < PREFIX_CACHE_TTL)) ? cachedPrefixObj.prefix : "tvshow";
      const checkEpisode = async (episode: number): Promise<boolean> => {
        const checkNixplay = async (): Promise<boolean> => {
          try {
            const ss = String(season).padStart(3, "0");
            const ee = String(episode).padStart(3, "0");
            const streamId = `${tmdbId}${ss}${ee}`;
            const nixUrl = `https://nixplay.lat/series/testelogado-vods/GwXanZ3Dj/${streamId}.mp4`;
            const nController = new AbortController();
            const nTimeout = setTimeout(() => nController.abort(), 3500);
            const nixRes = await fetch(nixUrl, {
              headers: { Range: "bytes=0-100" },
              signal: nController.signal
            });
            clearTimeout(nTimeout);
            return nixRes.status === 206 && nixRes.headers.get("content-type") === "video/mp4";
          } catch {
            return false;
          }
        };

        const fallbackCheck = async (): Promise<boolean> => {
          const nix = await checkNixplay();
          if (nix) return true;
          if (catalogEpisodeNumbers.size > 0 && !catalogEpisodeNumbers.has(episode)) {
            return false;
          }
          try {
            const vizerOk = await checkVizerSeason(numericId, season);
            if (vizerOk) return true;
          } catch {}
          try {
            const vipOk = await checkVipSeason(numericId, season);
            if (vipOk) return true;
          } catch {}
          try {
            const vsOk = await checkVidsrcSeason(numericId, season);
            if (vsOk) return true;
          } catch {}
          return false;
        };

        const url = `https://v2.watchplay.shop/${prefix}/${encodeURIComponent(tmdbId)}/${season}/${episode}`;
        const commonHeaders = {
          "Referer": "https://v2.watchplay.shop/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        };

        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 8000);

          let upstream = await fetch(url, {
            headers: commonHeaders,
            redirect: "manual",
            signal: controller.signal,
          });

          if (upstream.status >= 300 && upstream.status < 400) {
            const loc = upstream.headers.get("location") || "";
            if (loc.includes("/login") || loc.includes("/admin") || loc.includes("/painel")) {
              clearTimeout(timeoutId);
              return await fallbackCheck();
            }
            try {
              const redirectedUrl = new URL(loc, url).toString();
              upstream = await fetch(redirectedUrl, { headers: commonHeaders, signal: controller.signal });
            } catch {
              clearTimeout(timeoutId);
              return await fallbackCheck();
            }
          }

          if (upstream.status >= 400) {
            clearTimeout(timeoutId);
            return await fallbackCheck();
          }

          const html = await upstream.text();
          clearTimeout(timeoutId);
          const wpHtmlOk = !isCheckUnavailable(html, upstream.url || url, upstream.status);
          const wpAvailable = wpHtmlOk && (await verifyWatchPlayerHtmlHasLiveStream(html, 2200));
          if (wpAvailable) return true;
          return await fallbackCheck();
        } catch {
          return await fallbackCheck();
        }
      };

      // Verifica os episódios em paralelo com um limite de concorrência, para não
      // sobrecarregar o servidor de origem nem travar a requisição por muito tempo.
      const CONCURRENCY = 5;
      const isAvailable: boolean[] = new Array(count).fill(false);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(CONCURRENCY, count) }, async () => {
        while (cursor < count) {
          const idx = cursor++;
          isAvailable[idx] = await checkEpisode(idx + 1);
        }
      });
      await Promise.all(workers);

      const availableEpisodes = Array.from(
        new Set([
          ...Array.from(catalogEpisodeNumbers),
          ...isAvailable
            .map((ok, idx) => (ok ? idx + 1 : null))
            .filter((n): n is number => n !== null)
        ])
      ).sort((a, b) => a - b);

      // Sondagem vazia/parcial é transitória (falha de probe != episódio
      // inexistente): TTL negativo curto em vez de congelar a grade por
      // 20 min. Só sondagem completa ganha TTL maior — e mesmo assim
      // continua verifiedFromCatalog=false no hit.
      seasonAvailabilityCache.set(
        cacheKey,
        { episodes: availableEpisodes, timestamp: Date.now(), verifiedFromCatalog: false },
        { ttl: seasonAvailabilityCacheTtlMs({ episodeCount: availableEpisodes.length, requestedCount: count, verifiedFromCatalog: false }) }
      );

      res.json({
        success: true,
        id: tmdbId,
        season,
        availableEpisodes,
        totalAvailable: availableEpisodes.length,
        cached: false,
        // Resposta baseada em sondagem de rede (não definitiva): o front NÃO deve
        // ocultar episódios declarados pelo TMDB com base nisso — uma falha de
        // probe não significa que o episódio não existe.
        verifiedFromCatalog: false,
      });
    } catch (err) {
      console.error("[check-season] Erro ao verificar disponibilidade da temporada:", err);
      res.status(500).json({ success: false, error: "Falha ao verificar disponibilidade da temporada." });
    }
  });

  // ==========================================
  // API TV AO VIVO: PROXY HLS ANTI-CORS & CATÁLOGO DE CANAIS
  // ========================================================
  // Cache em memória de alta performance para chunks (.ts) de TV ao vivo (TTL de 15 segundos)
  
  

  router.get("/api/live-stream-proxy", async (req, res) => {
    try {
      // 1. Controle de CORS estrito (impede que sites de terceiros usem nosso proxy para economizar banda)
      const origin = req.headers.origin as string | undefined;
      const isAllowedOrigin = !origin ||
        /^(https?:\/\/)?(localhost(:\d+)?|127\.0\.0\.1(:\d+)?)$/i.test(origin) ||
        /^capacitor:\/\/localhost$/i.test(origin) ||
        /^ionic:\/\/localhost$/i.test(origin) ||
        /^(https?:\/\/)?([a-zA-Z0-9-]+\.)*play-infinity\.stream$/i.test(origin) ||

        /^(https?:\/\/)?play-infinity-[a-zA-Z0-9-]+\.run\.app$/i.test(origin);

      if (origin) {
        if (isAllowedOrigin) {
          res.setHeader("Access-Control-Allow-Origin", origin);
          res.setHeader("Access-Control-Allow-Credentials", "true");
        } else {
          return res.status(403).send("Acesso negado: Origem não autorizada.");
        }
      } else {
        res.setHeader("Access-Control-Allow-Origin", "*");
      }

      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "*");

      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }

      const rawUrl = req.query.url as string;
      if (!rawUrl) return res.status(400).send("URL ausente");

      let parsed: URL;
      try {
        parsed = new URL(rawUrl.trim());
      } catch {
        return res.status(400).send("Formato de URL inválido");
      }

      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return res.status(403).send("Protocolo inválido.");
      }

      // 2. Proteção Anti-SSRF (Resolução DNS ativa de IPv4/IPv6) e Allowlist de domínios homologados
      if (await isPrivateOrLocalHost(parsed.hostname)) {
        return res.status(403).send("Acesso a IP privado, local ou metadados de nuvem bloqueado (Anti-SSRF).");
      }

      const signature = req.query.sig as string;
      const isSignatureValid = signature && verifyProxySignature(rawUrl, signature);

      if (!isSignatureValid && !isAllowedLiveStreamingDomain(parsed.hostname)) {
        return res.status(403).send("Domínio não autorizado para proxy de streaming.");
      }

      // Verifica cache em memória apenas para manifestos/playlists (.m3u8), sem acumular vídeos pesados na RAM
      const isExplicitSegment = req.query.is_segment === "true";
      const agente = typeof req.query.agente === "string" ? req.query.agente : "";
      const agenteParam = agente ? `&agente=${encodeURIComponent(agente)}` : "";
      const cacheKey = JSON.stringify([rawUrl, agente, req.query.referer || "", isExplicitSegment]);
      const isM3U8Request = rawUrl.includes(".m3u8");
      
      const cached = isM3U8Request ? liveChunkCache.get(cacheKey) : null;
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
      const masterUrl = req.query.master as string;
      const vidx = req.query.vidx as string;
      const masterSig = req.query.msig as string;
      
      if (masterUrl && vidx && masterSig && verifyProxySignature(masterUrl, masterSig)) {
        const variantKey = `${masterUrl}|${vidx}`;
        const freshVariantUrl = liveVariantRefreshCache.get(variantKey);
        // Se a gente já refrescou recentemente e tem o link novo, repassa pra url atual
        if (freshVariantUrl && freshVariantUrl !== rawUrl) {
           req.query.url = freshVariantUrl; 
           // continua com o novo rawUrl... (apenas reescreve localmente)
        }
      }

      let currentUrl = (req.query.url as string) || rawUrl; // Definido logo após a possível reescrita do cache

      // 3. Headers seguros: sem forjar IP arbitrário de terceiros
      const headers: Record<string, string> = {
        "User-Agent": agente || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "*/*"
      };

      if (req.query.referer) {
        headers["Referer"] = req.query.referer as string;
      }

      let upstreamRes: Response | undefined;
      let redirects = 0;
      const MAX_REDIRECTS = 5;
      let upstreamText: string | null = null;

      while (redirects < MAX_REDIRECTS) {
        const fetchController = new AbortController();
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
              const { text, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024);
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

        // NOVO: Tratamento especial para erro 502/404 em variante associada a um mestre (up.kiwi expire token)
        if ((!upstreamRes.ok || isInvalidManifest) && masterUrl && vidx && masterSig && verifyProxySignature(masterUrl, masterSig)) {
           // Tenta buscar o mestre de novo e extrair a nova URL da variante respectiva
           try {
             const mRes = await fetch(masterUrl, { headers, redirect: "follow", signal: AbortSignal.timeout(8000) });
             if (mRes.ok) {
               const { text: mTxt, exceeded: mExceeded } = await readTextWithCap(mRes, 2 * 1024 * 1024);
               if (!mExceeded && mTxt.includes("#EXTM3U")) {
                 // vidx é o índice na playlist FILTRADA que o player recebeu
                 // (variantes <480p removidas); contar no master cru
                 // desalinhava e renovava para a variante errada.
                 const newVariant = extractLiveMasterVariantUrl(mTxt, vidx, mRes.url || masterUrl);
                 if (newVariant && newVariant !== currentUrl) {
                    console.log(`[Proxy] Token renovado para a variante ${vidx}: ${newVariant.substring(0, 100)}...`);
                    // Salva no cache para os próximos requests
                    liveVariantRefreshCache.set(`${masterUrl}|${vidx}`, newVariant);
                    currentUrl = newVariant;
                    upstreamText = null; // limpa para o novo fetch
                    continue; // Tenta o fetch novamente no while
                 }
               }
             }
           } catch (e) {} // Se falhar buscar o master, ignora e deixa o upstreamRes devolver erro
        }

        if ([301, 302, 303, 307, 308].includes(upstreamRes.status)) {
          const location = upstreamRes.headers.get("location");
          if (!location) break;

          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            return res.status(502).send("Location de redirecionamento inválido");
          }

          if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
            return res.status(403).send("Protocolo inválido no redirect.");
          }

          if (await isPrivateOrLocalHost(nextUrl.hostname)) {
            return res.status(403).send("Redirecionamento para IP privado bloqueado (Anti-SSRF).");
          }

          if (!isSignatureValid && !isAllowedLiveStreamingDomain(nextUrl.hostname)) {
            return res.status(403).send("Redirecionamento para domínio não autorizado.");
          }

          if (nextUrl.pathname.toLowerCase().endsWith("/error.txt")) {
            forceTokenRefresh().catch(() => {});
            return res.status(502).send("Canal temporariamente indisponível (error.txt)");
          }

          currentUrl = nextUrl.toString();
          redirects++;
        } else {
          break;
        }
      }

      if (redirects >= MAX_REDIRECTS || !upstreamRes) {
        return res.status(502).send("Muitos redirecionamentos ou falha de proxy");
      }

      if (currentUrl.toLowerCase().includes("/error.txt")) {
        forceTokenRefresh().catch(() => {});
        return res.status(502).send("Canal temporariamente indisponível (error.txt)");
      }

      if (!upstreamRes.ok) {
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
        return res.status(upstreamRes.status).send(`Upstream status: ${upstreamRes.status}`);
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
          const { text: cappedText, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024);
          if (exceeded) {
            return res.status(502).send("Manifesto excedeu limite máximo");
          }
          upstreamText = cappedText;
        } else if (upstreamRes.body && typeof (upstreamRes.body as any).getReader === "function") {
          try {
            const reader = (upstreamRes.body as any).getReader();
            const chunks: Buffer[] = [];
            let total = 0;
            let treatedAsBinary = false;
            while (true) {
              const { done, value } = await reader.read();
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
                return res.status(502).send("Resposta upstream excedeu limite máximo");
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
          } catch (_) {}
        } else {
          try {
            const { text: peekText, exceeded } = await readTextWithCap(upstreamRes, 2 * 1024 * 1024);
            if (exceeded) {
              return res.status(502).send("Resposta upstream excedeu limite máximo");
            }
            if (peekText.includes("#EXTM3U")) {
              isM3U8 = true;
            }
            upstreamText = peekText;
          } catch (_) {}
        }
      }

      if (isM3U8) {
        let text = upstreamText;
        if (text === null) {
          const capped = await readTextWithCap(upstreamRes, 2 * 1024 * 1024);
          if (capped.exceeded) {
            return res.status(502).send("Manifesto excedeu limite máximo");
          }
          text = capped.text;
        }
        if (!text.includes("#EXTM3U")) {
          return res.status(502).send("Manifesto inválido recebido da fonte original");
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

        let baseReferer = req.query.referer as string;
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
        const masterParam = isMasterManifest ? `&master=${encodeURIComponent(finalUrl)}&msig=${signProxyUrl(finalUrl)}` : "";

        /**
         * Classifica o URI="..." de uma tag HLS do live-stream-proxy.
         *
         * "manifest" = o destino é outra playlist e precisa de rewrite interno
         * (is_manifest=true): EXT-X-MEDIA (áudio/legenda), EXT-X-I-FRAME-STREAM-INF
         * (playlist de I-frames) e EXT-X-RENDITION-REPORT (LL-HLS: devolve a
         * playlist da outra rendition).
         * "segment" = recurso binário/dado, passthrough sem validação de manifesto
         * (is_segment=true): EXT-X-KEY / EXT-X-SESSION-KEY (chave AES),
         * EXT-X-MAP (init segment fMP4), EXT-X-PRELOAD-HINT (partial segment),
         * EXT-X-SESSION-DATA e EXT-X-CONTENT-STEERING (JSON).
         * Antes TODA tag ia como is_manifest=true: a chave AES/init binária era
         * lida como texto, não tinha #EXTM3U e o proxy respondia 502
         * "Manifesto inválido" — canal criptografado/fMP4 nunca abria.
         * Tag desconhecida: só é manifesto se o caminho terminar em .m3u8/.m3u.
         */
        // (sem anotações de tipo: tests/live-proxy-context executa este bloco como JS puro)
        function classifyLiveHlsUriTag(tagLine, uri) {
          const match = String(tagLine || "").trim().match(/^#([A-Za-z0-9-]+)/);
          const tag = match ? match[1].toUpperCase() : "";
          if (tag === "EXT-X-MEDIA" || tag === "EXT-X-I-FRAME-STREAM-INF" || tag === "EXT-X-RENDITION-REPORT") {
            return "manifest";
          }
          if (
            tag === "EXT-X-KEY" || tag === "EXT-X-SESSION-KEY" || tag === "EXT-X-MAP" ||
            tag === "EXT-X-PRELOAD-HINT" || tag === "EXT-X-SESSION-DATA" || tag === "EXT-X-CONTENT-STEERING"
          ) {
            return "segment";
          }
          try {
            const pathname = new URL(uri, "https://placeholder.invalid/").pathname.toLowerCase();
            return pathname.endsWith(".m3u8") || pathname.endsWith(".m3u") ? "manifest" : "segment";
          } catch {
            return "segment";
          }
        }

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
                return `URI="/api/live-stream-proxy?url=${encodeURIComponent(fullUri)}${refererParam}${agenteParam}&sig=${signProxyUrl(fullUri)}&${kindParam}"`;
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
            
            return `/api/live-stream-proxy?url=${encodeURIComponent(fullSegUrl)}${refererParam}${agenteParam}&sig=${signProxyUrl(fullSegUrl)}${segParam}`;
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
        } else if (upstreamText === null) {
          try {
            upstreamRes.body?.cancel().catch(() => {});
          } catch (_) {}
        }

        res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        const seq = Math.floor(Date.now() / 4000);
        const manifest = [
          "#EXTM3U",
          "#EXT-X-VERSION:3",
          "#EXT-X-TARGETDURATION:6",
          `#EXT-X-MEDIA-SEQUENCE:${seq}`,
          "#EXTINF:6.0,",
          `/api/live-stream-proxy?url=${encodeURIComponent(finalUrl)}${agenteParam}${typeof req.query.referer === "string" ? `&referer=${encodeURIComponent(req.query.referer)}` : ""}&sig=${signProxyUrl(finalUrl)}&is_segment=true&_ts=${Date.now()}`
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
      res.setHeader("Content-Type", finalContentType);
      res.setHeader("Cache-Control", "public, max-age=60, immutable");

      if (upstreamText !== null) {
        return res.send(Buffer.from(upstreamText, "utf-8"));
      } else if (sniffedPassthroughStream || upstreamRes.body) {
        // Transmite o segmento de vídeo de forma contínua e eficiente sem cortes artificiais
        const stream = sniffedPassthroughStream || Readable.fromWeb(upstreamRes.body as any);
        
        res.on("close", () => {
          try {
            stream.destroy();
          } catch (_) {}
        });

        return stream.pipe(res);
      } else {
        return res.end();
      }
    } catch (err: any) {
      console.warn("[Live Stream Proxy Warning]:", err?.message || err, "URL:", req.query?.url);
      return res.status(502).send("Upstream stream unavailable");
    }
  });

  // Healthcheck
  router.get("/api/myembed-stream", async (req, res) => {
    try {
      const rawId = (req.query.id as string) || (req.query.url as string) || "tt22084616";
      const idMatch = rawId.match(/(?:filme|movie|serie|series|tvshow|tv)\/([a-zA-Z0-9_-]+)/i) || rawId.match(/(tt\d+|\d+)/);
      const id = idMatch ? idMatch[1] : rawId;
      const type = (req.query.type as string) || (rawId.includes("serie") ? "tv" : "movie");
      let season = req.query.s ? String(req.query.s) : "1";
      let episode = req.query.e ? String(req.query.e) : "1";
      
      // Provedores geralmente jogam episódios de animes contínuos na Temporada 1
      if (parseInt(episode) > 50) {
        season = "1";
      }

      // Para séries e filmes, se o id for IMDb (tt...), converte para TMDB numérico para compatibilidade total com o Ajax
      let resolvedId = id;
      if (id.startsWith("tt")) {
        try {
          const tmdbApiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY;
          if (!tmdbApiKey) {
            console.warn("[VIP Player] TMDB_API_KEY is not configured.");
          } else {
            const findRes = await fetch(
              `https://api.themoviedb.org/3/find/${id}?api_key=${tmdbApiKey}&external_source=imdb_id`
            );
            if (findRes.ok) {
              const findData = await findRes.json();
              if ((type === "tv" || type === "series") && findData.tv_results?.[0]?.id) {
                resolvedId = String(findData.tv_results[0].id);
              } else if (type === "movie" && findData.movie_results?.[0]?.id) {
                resolvedId = String(findData.movie_results[0].id);
              }
            }
          }
        } catch (findErr) {
          console.warn("[VIP Player TMDB Find Warning]:", findErr);
        }
      }

      // Helper para emitir VIP_UNAVAILABLE (usado pelo circuit-breaker myembed e fallback)
      const sendVipUnavailablePage = (reason: string = "no_valid_sources") => {
        console.warn(`[MyEmbed Stream] Provedores VIP sem stream para ${resolvedId}. Emitindo VIP_UNAVAILABLE (${reason}).`);
        const safeReason = JSON.stringify(String(reason || "no_valid_sources")).replace(/</g, "\\u003c");
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        return res.status(404).send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; overflow: hidden; }
  </style>
</head>
<body>
  <script>
    (function(){
      var payload = { type: "VIP_UNAVAILABLE", reason: ${safeReason}, exhausted: true, vipExhausted: true, playerFrameUrl: window.location.href };
      function emit(){ try { window.parent && window.parent.postMessage(payload, "*"); } catch(e) {} }
      emit();
      setTimeout(emit, 250);
    })();
  </script>
</body>
</html>`);
      };

      // 1. TENTATIVA DIRETA DE EXTRAÇÃO (Sem telas de 'Carregando', sem popups e sem anúncios)
      // Respeita o circuit-breaker de playerflix.ink ANTES de bater em Ajax.php (com cache em memória de 30s p/ evitar readFileSync por request)
      const gEarly = globalThis as any;
      const nowEarly = Date.now();
      let skipPlayerflixAjax = typeof gEarly.__playerflixBlockedUntil === "number" && nowEarly < gEarly.__playerflixBlockedUntil;
      if (!skipPlayerflixAjax) {
        if (typeof gEarly.__playerflixPersistentCheckedAt === "number" && nowEarly - gEarly.__playerflixPersistentCheckedAt < 30000) {
          skipPlayerflixAjax = !!gEarly.__playerflixPersistentBlocked;
        } else {
          gEarly.__playerflixPersistentCheckedAt = nowEarly;
          gEarly.__playerflixPersistentBlocked = false;
          try {
            const fs = await import("fs");
            const path = await import("path");
            const blocksPath = path.resolve("data/server-blocks.json");
            if (fs.existsSync(blocksPath)) {
              const blocks = JSON.parse(fs.readFileSync(blocksPath, "utf-8"));
              if (Array.isArray(blocks) && blocks.some((b: any) => b.serverKey === "playerflix.ink" || b.id?.includes("playerflix"))) {
                gEarly.__playerflixPersistentBlocked = true;
                skipPlayerflixAjax = true;
                gEarly.__playerflixBlockedUntil = nowEarly + 30 * 60 * 1000;
              }
            }
          } catch {}
        }
      }

      // Circuit-breaker para myembed.biz (Investidor.blog) — verifica ANTES de qualquer request
      // Se myembed.biz estiver em cooldown (30 min após 2 falhas seguidas), retorna VIP_UNAVAILABLE em 0ms
      if (typeof gEarly.__myembedBlockedUntil === "number" && nowEarly < gEarly.__myembedBlockedUntil) {
        console.warn(`[MyEmbed Stream] myembed.biz em cooldown (${Math.ceil((gEarly.__myembedBlockedUntil - nowEarly) / 60000)} min) — retornando VIP_UNAVAILABLE imediato.`);
        return sendVipUnavailablePage("myembed_cooldown");
      }
      let ajaxHadValidSources = false;
      if (!skipPlayerflixAjax) try {
        const ajaxUrl = `https://playerflix.ink/inc/Ajax.php?type=${type}&id=${resolvedId}&season=${season}&episode=${episode}`;
        const ajaxRes = await fetch(ajaxUrl, { signal: AbortSignal.timeout(5000),
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Referer": "https://playerflix.ink/",
            "X-Requested-With": "XMLHttpRequest",
          },
        });

        if (ajaxRes.ok) {
          const ajaxData = await ajaxRes.json();
          if (ajaxData && ajaxData.status && Array.isArray(ajaxData.data?.options)) {
            // Regra Estrita: descarta servidores na lista negra (Superflix, sfapi, byse, streamberry, embedmovies)
            // e prioriza opções com dublagem brasileira (Dublado PT-BR)
            const validOptions = ajaxData.data.options
              .filter((opt: any) => {
                const u = (opt.embed || "").toLowerCase();
                return (
                  !!u &&
                  !isServerBlacklisted(u) &&
                  !u.includes("byse") &&
                  !u.includes("streamberry") &&
                  !u.includes("embedmovies")
                );
              })
              .sort((a: any, b: any) => {
                const aLang = (a.lang || "").toLowerCase();
                const bLang = (b.lang || "").toLowerCase();
                const aDub = aLang.includes("pt") || aLang.includes("br") || aLang.includes("dub");
                const bDub = bLang.includes("pt") || bLang.includes("br") || bLang.includes("dub");
                if (aDub && !bDub) return -1;
                if (!aDub && bDub) return 1;
                return 0;
              });

            if (validOptions.length > 0) {
              ajaxHadValidSources = true;
            } else if ((type === "tv" || type === "series") && !req.query.__nixretry) {
              // O Ajax com o tmdb_id só devolveu fontes da lista negra (ou lista vazia).
              // Tenta de novo com o series_id do Nixplay: para algumas séries ele é o
              // ID correto pro Ajax (ex: HxH onde series_id 46298 != tmdb 45952).
              // O frontend já nos envia `series_id` (resolvido no nixplay-check);
              // sem ele, o backend tenta resolver pelo nome (bounded ~1.2s p/ não travar o VIP).
              const providedSeriesId = req.query.series_id ? String(req.query.series_id) : null;
              let nixRetryId = providedSeriesId;
              if (!nixRetryId && req.query.name) {
                const loadPromise = loadNixplayCatalog().catch(() => {});
                await Promise.race([loadPromise, new Promise((r) => setTimeout(r, 1200))]);
                nixRetryId = resolveNixplaySeriesId(resolvedId, String(req.query.name));
              }
              if (nixRetryId && String(nixRetryId) !== resolvedId && String(nixRetryId) !== id) {
                console.warn(`[MyEmbed Stream] Ajax ${resolvedId} só retornou fontes blacklisted. Retentando com series_id do Nixplay: ${nixRetryId}`);
                const retryUrl =
                  `/api/myembed-stream?id=${encodeURIComponent(String(nixRetryId))}` +
                  `&type=${encodeURIComponent(type)}` +
                  `&s=${encodeURIComponent(season)}&e=${encodeURIComponent(episode)}&__nixretry=1`;
                return res.redirect(307, retryUrl);
              }
            }

            for (const vipOption of validOptions) {
              if (!vipOption || !vipOption.embed) continue;
              try {
                const embedUrl = new URL(vipOption.embed);
                const hash = embedUrl.pathname.split("/").filter(Boolean).pop();
                const host = embedUrl.host;

                if (!hash || !host) continue;

                const getVidRes = await fetch(`https://${host}/player/index.php?data=${hash}&do=getVideo`, { signal: AbortSignal.timeout(15000),
                  method: "POST",
                  headers: {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                    "Referer": vipOption.embed,
                    "Origin": `https://${host}`,
                    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                    "X-Requested-With": "XMLHttpRequest",
                  },
                  body: `hash=${hash}&r=${encodeURIComponent("https://playerflix.ink/")}`,
                });

                if (!getVidRes.ok) continue;
                const vidText = await getVidRes.text();
                if (!vidText.startsWith("{")) continue;

                const vidData = JSON.parse(vidText);
                const m3u8Source = vidData.securedLink || vidData.videoSource;
                if (!m3u8Source || typeof m3u8Source !== "string" || !m3u8Source.startsWith("http")) continue;

                const proxiedStreamUrl = `/api/live-stream-proxy?url=${encodeURIComponent(m3u8Source)}&referer=${encodeURIComponent(`https://${host}/`)}&sig=${signProxyUrl(m3u8Source)}`;

                res.setHeader("Content-Type", "text/html; charset=utf-8");
                res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
                return res.send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>VIP Player - ${ajaxData.data?.title || "Play Infinity"}</title>
  <style>
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      background-color: #000;
      overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    #artplayer-container {
      width: 100%;
      height: 100%;
    }
    /* Oculta interface nativa APENAS quando a classe hide-native-controls estiver ativa (Skin Netflix presente) */
    body.hide-native-controls .art-video-player .art-bottom,
    body.hide-native-controls .art-video-player .art-mask,
    body.hide-native-controls .art-video-player .art-state,
    body.hide-native-controls .art-video-player .art-contextmenus,
    body.hide-native-controls .art-video-player .art-loading,
    body.hide-native-controls .art-video-player .art-notice,
    body.hide-native-controls .art-video-player .art-controls,
    body.hide-native-controls .art-video-player .art-layer-state,
    body.hide-native-controls .art-video-player .art-progress,
    body.hide-native-controls .art-video-player .art-control,
    body.hide-native-controls .art-video-player .art-backdrop,
    body.hide-native-controls .art-video-player .art-layers {
      display: none !important;
      opacity: 0 !important;
      visibility: hidden !important;
      pointer-events: none !important;
    }
  </style>
  <script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/artplayer@5.1.7/dist/artplayer.js"></script>
</head>
<body>
  <div id="artplayer-container"></div>
  <script>
    (function() {
      // Recebe estado da skin do iframe pai para mostrar/ocultar controles nativos
      window.addEventListener("message", function(e) {
        if (e.data && e.data.type === "NETFLIX_SKIN_ACTIVE") {
          document.body.classList.add("hide-native-controls");
        } else if (e.data && e.data.type === "NETFLIX_SKIN_INACTIVE") {
          document.body.classList.remove("hide-native-controls");
        }
      });

      // Neutraliza popups e janelas secundárias
      window.open = function() { return null; };
      window.alert = function() {};
      window.confirm = function() { return false; };

      var hlsUrl = "${proxiedStreamUrl}";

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
                abrEwmaDefaultEstimate: 4000000,
                maxBufferLength: 20,
                maxMaxBufferLength: 40,
                backBufferLength: 30,
                maxBufferSize: 30 * 1000 * 1000,
                maxBufferHole: 0.5,
                startFragPrefetch: true,
                progressive: true,
                nudgeOffset: 0.15,
                nudgeMaxRetry: 8,
                fragLoadingTimeOut: 30000,
                manifestLoadingTimeOut: 20000,
                fragLoadingMaxRetry: 8
              });
              hls.loadSource(url);
              hls.attachMedia(video);
              hls.on(Hls.Events.MANIFEST_PARSED, function() {
                // Seleciona áudio Dublado / Português automaticamente se disponível
                if (hls.audioTracks && hls.audioTracks.length > 1) {
                  for (var i = 0; i < hls.audioTracks.length; i++) {
                    var track = hls.audioTracks[i];
                    var lang = (track.lang || track.name || "").toLowerCase();
                    if (lang.includes("pt") || lang.includes("por") || lang.includes("dub")) {
                      hls.audioTrack = i;
                      break;
                    }
                  }
                }
              });
              hls.on(Hls.Events.LEVEL_LOADED, function(event, data) {
                if (data && data.details && data.details.totalduration) {
                  window.__streamDuration = data.details.totalduration;
                  sendStatus();
                }
              });
              var _fatalNetworkRetries = 0;
              hls.on(Hls.Events.ERROR, function(event, data) {
                if (data && data.fatal) {
                  switch (data.type) {
                    case Hls.ErrorTypes.NETWORK_ERROR:
                      _fatalNetworkRetries++;
                      var v = art.video || document.querySelector("video");
                      var isPlaying = v && v.currentTime > 0 && !v.paused;
                      if (isPlaying) {
                        // Vídeo já está tocando — erros de rede são de tracks secundários (áudio/key)
                        // Tenta recuperar sem acionar fallback
                        try { hls.startLoad(); } catch(e) {}
                        _fatalNetworkRetries = 0;
                      } else if (_fatalNetworkRetries <= 2) {
                        // Ainda não iniciou — tenta recuperar até 2x
                        hls.startLoad();
                      } else {
                        // 3 falhas fatais sem o vídeo começar → stream indisponível de fato
                        hls.destroy();
                        try {
                          window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "vip_hls_cors_blocked", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
                        } catch(e) {}
                      }
                      break;
                    case Hls.ErrorTypes.MEDIA_ERROR:
                      _fatalNetworkRetries = 0;
                      hls.recoverMediaError();
                      break;
                    default:
                      hls.destroy();
                      try {
                        window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "vip_hls_fatal", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
                      } catch(e) {}
                      break;
                  }
                }
              });
              artInstance.hls = hls;
            } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
              video.src = url;
              video.addEventListener("error", function() {
                try {
                  window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "vip_video_error", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
                } catch(e) {}
              });
            }
          }
        },
        autoplay: true,
        muted: true,  // Inicia mudo para garantir autoplay (política do browser) — desmuta após canplay
        volume: 1,
        playsInline: true,
        hotkey: false,
        gesture: false,
        miniProgressBar: false,
        backdrop: false,
        icons: { state: '' },
        theme: "#e50914"
      });

      window.artInstance = art;
      try { art.volume = 1; if (art.video) art.video.volume = 1; } catch(e) {}
      ${buildPlayerAudioNormalizerScript('art.video || document.querySelector("video")')}

      function sendStatus() {
        var v = art.video || document.querySelector("video");
        if (!v) return;
        var dur = v.duration || art.duration || window.__streamDuration || 0;
        if ((!dur || isNaN(dur) || dur === Infinity) && window.__streamDuration) {
          dur = window.__streamDuration;
        }
        if (!dur || isNaN(dur) || dur === Infinity) {
          dur = 0;
        }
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
            readyState: v.readyState || 0
          }, "*");
        } catch(e) {}
      }

      function notifyEnded() {
        try {
          window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*");
        } catch(e) {}
      }

      art.on("video:timeupdate", sendStatus);
      art.on("video:loadedmetadata", sendStatus);
      art.on("video:play", sendStatus);
      art.on("video:pause", sendStatus);
      art.on("video:playing", sendStatus);
      art.on("video:progress", sendStatus);
      art.on("video:ended", notifyEnded);

      // ─── Auto-play com som: estratégia multi-evento robusta ───────────────
      // O browser bloqueia autoplay com som em iframes sem interação prévia.
      // Iniciamos muted=true para o autoplay funcionar, e desmutamos assim que
      // o vídeo começa a carregar — o clique do usuário no catálogo conta como
      // gesto e propaga para o iframe dentro de ~1s.

      var _autoUnmuted = false;

      function tryUnmute() {
        var v = art.video || document.querySelector("video");
        if (!v) return;
        try {
          v.muted = false;
          v.volume = 1;
          if (art) { art.muted = false; art.volume = 1; }
          _autoUnmuted = true;
        } catch(e) {}
        sendStatus();
      }

      function tryAutoPlay() {
        var v = art.video || document.querySelector("video");
        if (!v || !v.paused) return;
        try {
          var p = v.play();
          if (p && typeof p.catch === "function") {
            p.catch(function() {
              // Se play() falhou (bloqueio de autoplay), mantém muted e tenta com muted=true
              try { v.muted = true; v.play().catch(function() {}); } catch(e) {}
            });
          }
        } catch(e) {}
      }

      // Tenta desmutar em múltiplos momentos para garantir que o som não se perca
      art.on("video:loadeddata",    function() { tryUnmute(); tryAutoPlay(); });
      art.on("video:canplay",       function() { tryUnmute(); tryAutoPlay(); });
      art.on("video:canplaythrough",function() { tryUnmute(); });
      art.on("video:playing",       function() { tryUnmute(); });
      art.on("video:play",          function() { tryUnmute(); });

      // Timeouts escalonados — garante unmute mesmo se os eventos forem lentos
      setTimeout(function() { tryUnmute(); tryAutoPlay(); }, 100);
      setTimeout(function() { tryUnmute(); tryAutoPlay(); }, 500);
      setTimeout(function() { tryUnmute(); }, 1500);
      setTimeout(function() { tryUnmute(); }, 3000);

      // Watchdog: verifica a cada 3s se o volume caiu e restaura
      setInterval(function() {
        var v = art.video || document.querySelector("video");
        if (!v || v.paused) return;
        if (v.muted || v.volume < 0.1) {
          tryUnmute();
        }
      }, 3000);

      setInterval(sendStatus, 250);

      var myembedSeekStallWatchdog = null;
      function monitorMyembedSeekProgress(targetTime) {
        if (myembedSeekStallWatchdog) clearInterval(myembedSeekStallWatchdog);
        var checkCount = 0;
        var lastPos = targetTime;
        myembedSeekStallWatchdog = setInterval(function() {
          checkCount++;
          var v = art.video || document.querySelector("video");
          if (!v) {
            if (checkCount > 10) clearInterval(myembedSeekStallWatchdog);
            return;
          }
          if (Math.abs(v.currentTime - lastPos) > 0.15) {
            clearInterval(myembedSeekStallWatchdog);
            return;
          }
          // Verifica se a posição de seek já está no buffer de memória
          var isBuffered = false;
          if (v.buffered && v.buffered.length > 0) {
            for (var b = 0; b < v.buffered.length; b++) {
              if (v.currentTime >= v.buffered.start(b) - 0.2 && v.currentTime <= v.buffered.end(b) + 0.2) {
                isBuffered = true;
                break;
              }
            }
          }
          // Se já está no buffer mas travou em gap de keyframe
          if (isBuffered && checkCount >= 3) {
            try {
              v.currentTime = v.currentTime + 0.12;
            } catch(err) {}
            v.play().catch(function() {});
            clearInterval(myembedSeekStallWatchdog);
            return;
          }
          // Se ainda está baixando, apenas garante que o HLS está carregando o segmento
          if (art && art.hls && typeof art.hls.startLoad === "function") {
            try { art.hls.startLoad(targetTime); } catch(err) {}
          }
          if (!v.paused) {
            v.play().catch(function() {});
          }
          lastPos = v.currentTime;
          if (checkCount > 10) clearInterval(myembedSeekStallWatchdog);
        }, 400);
      }

      // Ponte de comandos completos para a Skin Netflix
      window.addEventListener("message", function(e) {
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
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

        if (!e.data) return;
        var v = art.video || document.querySelector("video");
        var msgType = e.data.type || e.data.action;

        switch (msgType) {
          case "PLAY":
          case "play":
            if (v) {
              var playRes = (art && typeof art.play === "function") ? art.play() : v.play();
              if (playRes && typeof playRes.then === "function") {
                playRes.then(sendStatus).catch(function() {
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
          case "pause":
            if (art) art.pause();
            else if (v) v.pause();
            sendStatus();
            break;
          case "TOGGLE_PLAY":
          case "togglePlay":
            if (art) art.toggle();
            else if (v) { v.paused ? v.play().catch(function() {}) : v.pause(); }
            sendStatus();
            break;
          case "SEEK":
          case "seek":
          case "SEEK_ABSOLUTE":
                    var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
            if (typeof t === "number" && !isNaN(t)) {
              if (art) {
                try { art.seek = t; } catch(err) {}
                try { art.currentTime = t; } catch(err) {}
                if (art.hls && typeof art.hls.startLoad === "function") {
                  try { art.hls.startLoad(t); } catch(err) {}
                }
              }
              if (v) {
                try { v.currentTime = t; } catch(err) {}
                if (e.data.resumePlay || (e.data.wasPlaying !== false && !v.paused)) {
                  v.play().catch(function() {});
                }
              }
              sendStatus();
              monitorMyembedSeekProgress(t);
            }
            break;
          case "SEEK_RELATIVE":
            var delta = Number(e.data.seconds) || 0;
            var curTime = (v ? v.currentTime : (art ? art.currentTime : 0)) || 0;
            var maxDur = (v && v.duration > 0 ? v.duration : (window.__streamDuration || 99999));
            var newTarget = typeof e.data.time === "number" && !isNaN(e.data.time)
              ? Math.max(0, Math.min(e.data.time, maxDur))
              : Math.max(0, Math.min(curTime + delta, maxDur));
            if (art) {
              if (art.hls && typeof art.hls.startLoad === "function") {
                try { art.hls.startLoad(newTarget); } catch(err) {}
              }
              try { art.seek = newTarget; } catch(err) {}
              try { art.currentTime = newTarget; } catch(err) {}
            }
            if (v) {
              try { v.currentTime = newTarget; } catch(err) {}
              if (e.data.resumePlay || (e.data.wasPlaying !== false && !v.paused)) {
                v.play().catch(function() {});
              }
            }
            sendStatus();
            monitorMyembedSeekProgress(newTarget);
            break;
          case "SET_PLAYBACK_RATE":
          case "setPlaybackRate":
            var rate = Number(e.data.rate) || 1;
            if (art) art.playbackRate = rate;
            if (v) v.playbackRate = rate;
            sendStatus();
            break;
          case "SKIP_INTRO":
            var sec = Number(e.data.seconds) || 85;
            var curIntro = (v ? v.currentTime : (art ? art.currentTime : 0)) || 0;
            var maxD = (v && v.duration > 0 ? v.duration : (window.__streamDuration || 99999));
            var targetIntro = Math.max(0, Math.min(curIntro + sec, maxD - 5));
            if (art) art.currentTime = targetIntro;
            else if (v) v.currentTime = targetIntro;
            sendStatus();
            break;
          case "SET_VOLUME":
          case "setVolume":
            if (typeof e.data.volume === "number") {
              if (art) art.volume = e.data.volume;
              if (v) v.volume = e.data.volume;
              sendStatus();
            }
            break;
          case "SET_MUTED":
          case "setMuted":
            var shouldMute = !!e.data.muted;
            if (art) art.muted = shouldMute;
            if (v) v.muted = shouldMute;
            sendStatus();
            break;
          case "REQUEST_STATUS":
          case "requestStatus":
            sendStatus();
            break;
        }
      });

      window.addEventListener('offline', function() {
        try {
          window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "vip_network_offline" }, "*");
        } catch(e) {}
      });

      art.on("video:ended", notifyEnded);
    })();
  </script>
</body>
</html>`);
              } catch (optErr) {
                console.warn("[VIP Option Error]:", optErr);
              }
            }
          }
        }
      } catch (directExtractErr) {
        console.warn("[VIP Direct Stream Extraction Error]:", directExtractErr);
      }

      // 2. FALLBACK SEGURO VIA PROXY DE HTML COM AUTO-DESTRUIÇÃO DE LOADER E ANTI-POPUP
      const targetUrl = (type === "tv" || type === "series")
        ? `https://playerflix.ink/serie/${resolvedId}/${season}/${episode}`
        : `https://playerflix.ink/filme/${resolvedId}`;

      const looksBlocked = (html: string, status: number): boolean => {
        if (status === 403 || status === 503 || status === 404) return true;
        const lower = (html || "").toLowerCase();
        if (
          lower.includes("cf-error-details") ||
          lower.includes("attention required") ||
          lower.includes("checking your browser") ||
          lower.includes("just a moment") ||
          lower.includes("cf-browser-verification") ||
          lower.includes("ray id") ||
          (lower.includes("error code") && lower.includes("cloudflare")) ||
          lower.includes("investidor.blog") ||
          lower.includes("myplayer") ||
          lower.includes("login-card") ||
          lower.includes("login-page") ||
          lower.includes("painel administrativo") ||
          lower.includes("bem-vindo") ||
          lower.includes("bem vindo") ||
          lower.includes("acesso protegido por sessão segura") ||
          lower.includes("embedmovies.org") ||
          lower.includes("embedmovies") ||
          lower.includes("superflixapi")
        ) {
          return true;
        }
        if (!lower.includes("base_config") && !lower.includes("<video") && !lower.includes("player")) {
          return true;
        }
        return false;
      };

      // Se o Ajax comprovadamente não retornou nenhuma opção válida/homologada (ex: apenas superflixapi ou lista vazia),
      // emite imediatamente VIP_UNAVAILABLE para disparar o fallback para MixDrop/outro player homologado.
      if (!ajaxHadValidSources) {
        return sendVipUnavailablePage("no_valid_sources");
      }

      // Circuit-breaker agressivo para playerflix.ink: 1 falha = pausa 30min + blocklist persistente.
      // playerflix.ink está 100% bloqueado (Cloudflare/anti-bot) em produção.
      const g = globalThis as any;
      const nowMs = Date.now();
      
      // Carregar blocklist persistente (reaproveita cache em memória de 30s p/ zero readFileSync por requisição)
      let persistentBlocked = false;
      if (typeof g.__playerflixPersistentCheckedAt === "number" && nowMs - g.__playerflixPersistentCheckedAt < 30000) {
        persistentBlocked = !!g.__playerflixPersistentBlocked;
      } else {
        g.__playerflixPersistentCheckedAt = nowMs;
        g.__playerflixPersistentBlocked = false;
        try {
          const fs = await import("fs");
          const path = await import("path");
          const blocksPath = path.resolve("data/server-blocks.json");
          if (fs.existsSync(blocksPath)) {
            const blocks = JSON.parse(fs.readFileSync(blocksPath, "utf-8"));
            persistentBlocked = Array.isArray(blocks) && blocks.some((b: any) => b.serverKey === "playerflix.ink" || b.id?.includes("playerflix"));
            g.__playerflixPersistentBlocked = persistentBlocked;
          }
        } catch {}
      }
      
      const skipPlayerflix = persistentBlocked || (typeof g.__playerflixBlockedUntil === "number" && nowMs < g.__playerflixBlockedUntil);
      const vipHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Referer": "https://myembed.biz/",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8"
      };

      let playerHtml = "";
      let primaryBlocked = skipPlayerflix;

      if (!skipPlayerflix) {
        try {
          const myembedRes = await fetch(targetUrl, { signal: AbortSignal.timeout(6000), headers: vipHeaders });
          playerHtml = await myembedRes.text();
          primaryBlocked = looksBlocked(playerHtml, myembedRes.status);
        } catch {
          primaryBlocked = true;
        }
        if (primaryBlocked) {
          g.__playerflixFailStreak = (g.__playerflixFailStreak || 0) + 1;
          // Threshold reduzido de 3 para 1 (já está 100% bloqueado)
          if (g.__playerflixFailStreak >= 1) {
            g.__playerflixBlockedUntil = Date.now() + 30 * 60 * 1000; // 30 min (era 10)
            // Adicionar à blocklist persistente
            try {
              const fs = await import("fs");
              const path = await import("path");
              const blocksPath = path.resolve("data/server-blocks.json");
              let blocks: any[] = [];
              if (fs.existsSync(blocksPath)) {
                blocks = JSON.parse(fs.readFileSync(blocksPath, "utf-8"));
              }
              if (!blocks.some((b: any) => b.serverKey === "playerflix.ink")) {
                blocks.push({
                  id: `playerflix_ink_${Date.now()}`,
                  serverKey: "playerflix.ink",
                  reason: "100% bloqueado por Cloudflare/anti-bot em produção",
                  blockedAt: new Date().toISOString(),
                  blockedBy: "auto-circuit-breaker"
                });
                fs.writeFileSync(blocksPath, JSON.stringify(blocks, null, 2));
              }
            } catch {}
            console.warn(`[MyEmbed Stream] playerflix.ink bloqueado (${g.__playerflixFailStreak}x) — pausando 30min e indo direto para myembed.biz. Blocklist persistente atualizada.`);
          } else {
            console.warn(`[MyEmbed Stream] playerflix.ink bloqueado ou sem stream. Tentando myembed.biz...`);
          }
        } else {
          g.__playerflixFailStreak = 0;
        }
      }

      if (primaryBlocked) {
        if (typeof g.__myembedBlockedUntil === "number" && nowMs < g.__myembedBlockedUntil) {
          return sendVipUnavailablePage("no_valid_sources");
        }
        const fallbackUrl = (type === "tv" || type === "series")
          ? `https://myembed.biz/serie/${resolvedId}/${season}/${episode}`
          : `https://myembed.biz/filme/${resolvedId}`;

        let fallbackHtml = "";
        let fallbackStatus = 0;
        try {
          const fallbackRes = await fetch(fallbackUrl, { signal: AbortSignal.timeout(5000), headers: vipHeaders });
          fallbackStatus = fallbackRes.status;
          fallbackHtml = await fallbackRes.text();
        } catch {
          fallbackStatus = 504;
        }

        const fallbackLower = fallbackHtml.toLowerCase();
        const isRepurposedBlog =
          fallbackLower.includes("investidor.blog") ||
          fallbackLower.includes("blog de investimentos") ||
          (!fallbackLower.includes("<iframe") && !fallbackLower.includes("player") && !fallbackLower.includes("m3u8"));

        if (looksBlocked(fallbackHtml, fallbackStatus) || isRepurposedBlog) {
          g.__myembedFailStreak = (g.__myembedFailStreak || 0) + 1;
          if (g.__myembedFailStreak >= 2) {
            g.__myembedBlockedUntil = Date.now() + 30 * 60 * 1000;
            console.warn(`[MyEmbed Stream] myembed.biz indisponível/redirecionado (${g.__myembedFailStreak}x) — pausando 30min para acelerar fallback.`);
          }
          return sendVipUnavailablePage("no_valid_sources");
        }

        g.__myembedFailStreak = 0;
        playerHtml = fallbackHtml;
      }

      // Remove disable-devtool e scripts que forçam tela preta
      playerHtml = playerHtml.replace(/<script[^>]*disable-devtool[^>]*><\/script>/gi, '');
      playerHtml = playerHtml.replace(/<script[^>]*src=[\"'][^\"']*(?:mypopads|developersonne|googlesyndication|inmobi|themoneytizer|waust|beacon)[^\"']*[\"'][^>]*><\/script>/gi, '');
      playerHtml = playerHtml.replace(/aHR0cHM6Ly9kZXZlbG9wZXJzb25lLmNvbS5ici9sb2FkLnBocD9yPXBvcA==/g, '');
      playerHtml = playerHtml.replace(/aHR0cHM6Ly9teXBvcGFkcy5jb20vcmVxdWVzdHMvZGlzcGxheS5waHA/g, '');

      // Redireciona Ajax para proxy local
      playerHtml = playerHtml.replace(/BASE_URL:\s*['"]https:\/\/(playerflix\.ink|myembed\.biz)['"]/gi, `BASE_URL: ''`);
      playerHtml = playerHtml.replace(/<iframe(.*?)>/i, '<iframe$1 sandbox="allow-scripts allow-same-origin allow-presentation">');

      // Escudo Anti-Popup e Destruidor de 'Carregando'
      const shieldScript = `
        <style>
          .vast-ad-container, .vast-blocker, [class*="vast"], [id*="vast"],
          [class*="popad"], [id*="popad"], .ad-overlay, .ad-banner, .advertisement,
          div[style*="z-index: 2147483647"], div[style*="z-index: 999999"],
          iframe[src*="pop"], iframe[src*="ad"],
          #options, .options, .seasonepisodeSelector, .btn-opcoes, .mostrar_opcoes,
          .player_select_item, .changeOptions, #header, header,
          .btn, .button, a[href*="player"], a[href*="server"], div[class*="player_select"],
          div[class*="server_select"], div[class*="choose"], .escolher-player,
          .button-escolher-player, [class*="escolh"], [class*="server_"],
          .servers-list, .server-buttons, .player-selector,
          [id*="server"], [id*="player_select"], .btn-player, .player-options,
          #player > div:first-child, button[onclick*="backOptions"],
          .alert, .notice, .warning, .message, [class*="msg"], [class*="aviso"],
          h1, h2, h3, h4, #options h2, #options p {
            display: none !important;
            visibility: hidden !important;
            opacity: 0 !important;
            pointer-events: none !important;
            width: 0px !important;
            height: 0px !important;
          }
        </style>
        <script>
          window.open = function() {
            console.warn('[Play Infinity Anti-Popup] Popup bloqueado.');
            return null;
          };
          window.alert = function() {};
          window.confirm = function() { return false; };
          window.onbeforeunload = null;

          // Detecção de marcas da lista negra e watchdog de início de reprodução
          var vipWatchdogStart = Date.now();
          var vipStreamWatchdog = setInterval(function() {
            var textContent = document.body ? (document.body.innerText || "") : "";
            var isFakeBrand = textContent.includes("embedmovies.org") || textContent.includes("embedmovies");
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            var isPlaying = v && !v.paused && (v.currentTime > 0 || (v.readyState && v.readyState >= 2));

            if (isFakeBrand) {
              clearInterval(vipStreamWatchdog);
              console.warn('[Play Infinity VIP] Marca fantasma embedmovies detectada. Emitindo VIP_UNAVAILABLE.');
              try {
                window.parent.postMessage({ type: "VIP_UNAVAILABLE", reason: "embedmovies_detected", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
              } catch(e) {}
              return;
            }

            // Se após 20 segundos reais ainda não houver vídeo tocando
            if (Date.now() - vipWatchdogStart >= 20000) {
              if (!isPlaying) {
                clearInterval(vipStreamWatchdog);
                console.warn('[Play Infinity VIP] Stream não iniciou reprodução real (lentidão severa). Emitindo VIP_UNAVAILABLE.');
                try {
                  window.parent.postMessage({ type: "VIP_UNAVAILABLE", reason: "no_stream_playing", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
                } catch(e) {}
              } else {
                clearInterval(vipStreamWatchdog);
              }
            }
          }, 500);

          // Fast-Fail: Detecta erros fatais instantaneamente para não prender o usuário
          var fastFailInterval = setInterval(function() {
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            if (!v) return;
            if (v.error || v.networkState === 3) {
              console.warn('[Play Infinity VIP] Erro fatal nativo detectado (networkState 3 ou v.error). Emitindo VIP_UNAVAILABLE.');
              clearInterval(fastFailInterval);
              try { window.parent.postMessage({ type: "VIP_UNAVAILABLE", reason: "video_playback_error", vipExhausted: true, playerFrameUrl: window.location.href }, "*"); } catch(e) {}
            }
          }, 1000);

          function sendStatus() {
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            if (!v) return;
            var dur = v.duration || 0;
            var cur = v.currentTime || 0;
            var buf = (v.buffered && v.buffered.length > 0) ? v.buffered.end(v.buffered.length - 1) : 0;
            try {
              window.parent.postMessage({
                type: 'WATCHPLAY_STATUS',
                currentTime: cur,
                duration: dur,
                paused: !!v.paused, buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),
                muted: !!v.muted,
                volume: typeof v.volume === 'number' ? v.volume : 1,
                buffered: buf,
                playbackRate: v.playbackRate || 1,
                readyState: v.readyState || 0
              }, '*');
            } catch(e) {}
          }

          // Auto-elimina overlay de "Carregando" e seleciona a opção automaticamente continuamente
          var optionClicked = false;
          setInterval(function() {
            try {
              var loader = document.getElementById('playerLoader') || document.querySelector('.pro-loader');
              if (loader) {
                loader.style.opacity = '0';
                loader.style.pointerEvents = 'none';
                setTimeout(function() { if (loader) loader.remove(); }, 300);
              }
              
              if (!optionClicked) {
                var opt = document.querySelector('.option') || document.querySelector('[onclick*="player("]') || document.querySelector('.btn-opcoes');
                if (opt && typeof opt.click === 'function') {
                  opt.click();
                  optionClicked = true;
                  console.log('[Play Infinity] Opção de player auto-clicada!');
                }
              }

              // Aniquilador agressivo de textos de "Escolher player"
              document.querySelectorAll('h1, h2, h3, h4, span, p, div, button, a').forEach(function(el) {
                if (el.children.length === 0 && el.textContent) {
                  var text = el.textContent.toLowerCase();
                  if (text.includes('escolha uma opção') || text.includes('opção de player') || text.includes('escolher outro') || text.includes('selecione um')) {
                     el.style.setProperty('display', 'none', 'important');
                     el.style.setProperty('opacity', '0', 'important');
                     el.innerHTML = '';
                  }
                }
              });
            } catch(e) {}
          }, 500);

          setInterval(function() {
            try {
              const skipButtons = document.querySelectorAll('.skip-button, .vast-skip-button, [class*="skip"], [id*="skip"], [class*="close-ad"]');
              skipButtons.forEach(function(btn) { if (typeof btn.click === 'function') btn.click(); });

              const adElements = document.querySelectorAll('.vast-ad-container, .vast-blocker, [class*="vast-ad"], [id*="vast-ad"]');
              adElements.forEach(function(el) { el.remove(); });
              
              const iframes = document.querySelectorAll('iframe:not([sandbox])');
              iframes.forEach(function(ifr) {
                ifr.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-presentation');
              });
            } catch(e) {}
            sendStatus();
          }, 250);

          // Monitor e Auto-Healer de Integridade Áudio/Vídeo para VIP Player (A/V Sync & Frame Freeze Recovery)
          (function initAVSyncAutoHealerVIP() {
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
                try {
                  v.requestVideoFrameCallback(onFrame);
                } catch(e) {
                  v._rvfcActive = false;
                }
              }
            }

            function checkAVHealth() {
              var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
              if (!v) return;

              trackFrameRender(v);

              if (v.paused || v.ended || v.seeking || v.readyState < 2) {
                stallTicks = 0;
                lastCheckedCurrentTime = v.currentTime || 0;
                return;
              }

              var now = Date.now();
              var cur = v.currentTime || 0;
              var audioMovingForward = cur > (lastCheckedCurrentTime + 0.35);
              lastCheckedCurrentTime = cur;

              if (audioMovingForward) {
                var frameIsFresh = false;

                if (typeof v.requestVideoFrameCallback === 'function') {
                  if ((now - lastFrameCallbackTime) < 1800) {
                    frameIsFresh = true;
                  }
                }

                if (typeof v.getVideoPlaybackQuality === 'function') {
                  try {
                    var q = v.getVideoPlaybackQuality();
                    if (q && typeof q.totalVideoFrames === 'number') {
                      if (q.totalVideoFrames > lastTotalFrames) {
                        frameIsFresh = true;
                        lastTotalFrames = q.totalVideoFrames;
                      }
                    }
                  } catch(e) {}
                }

                if (!frameIsFresh && (typeof v.requestVideoFrameCallback === 'function' || typeof v.getVideoPlaybackQuality === 'function')) {
                  stallTicks++;
                  if (stallTicks >= 2 && (now - lastHealAt > 3500) && !isHealing) {
                    console.warn('[Play Infinity VIP Player] Imagem congelada com áudio em reprodução detectada. Executando auto-healing instantâneo...');
                    isHealing = true;
                    lastHealAt = now;
                    stallTicks = 0;

                    try {
                      var hls = (window.artInstance && window.artInstance.hls) || window.hls;
                      if (hls && typeof hls.recoverMediaError === 'function') {
                        try { hls.recoverMediaError(); } catch(he) {}
                      }

                      var nowPos = v.currentTime;
                      v.currentTime = nowPos + 0.005;

                      v._rvfcActive = false;
                      trackFrameRender(v);
                    } catch(err) {
                      console.error('[Play Infinity VIP Player A/V Recovery Error]:', err);
                    } finally {
                      setTimeout(function() { isHealing = false; }, 800);
                    }
                  }
                } else {
                  stallTicks = 0;
                }
              }
            }

            setInterval(checkAVHealth, 800);
          })();

          window.addEventListener('message', function(e) {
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
                              track.src = e.data.url;
                              track.default = true;
                              vid.appendChild(track);
                              // Espera carregar para forçar o modo showing
                              if (e.data.show !== false) { track.addEventListener('load', function() { this.mode = 'showing'; }); }
                          }
                      }
                      return;
                  }
                  if (e.data && e.data.type === 'SHOW_SUBTITLE') {
                      var tr = document.getElementById('playinfinity-subtitle');
                      if (tr) {
                          tr.mode = e.data.show ? 'showing' : 'hidden';
                      }
                      return;
                  }

            if (!e.data) return;
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            if (!v) return;
            var msgType = e.data.type || e.data.action;
            switch(msgType) {
              case 'PLAY': case 'play':
                if (window.artInstance && typeof window.artInstance.play === "function") {
                  try { window.artInstance.play(); } catch(err) {}
                }
                v.play().then(sendStatus).catch(function(){
                  v.muted = true;
                  v.play().then(function(){
                    try { window.parent.postMessage({ type: 'WATCHPLAY_AUTOPLAY_MUTED' }, '*'); } catch(e){}
                    sendStatus();
                  }).catch(function(){ sendStatus(); });
                });
                break;
              case 'PAUSE': case 'pause': 
                if (window.artInstance && typeof window.artInstance.pause === "function") {
                  try { window.artInstance.pause(); } catch(err) {}
                }
                v.pause(); 
                sendStatus(); 
                break;
              case 'TOGGLE_PLAY': case 'togglePlay': 
                if (window.artInstance && typeof window.artInstance.toggle === "function") {
                  try { window.artInstance.toggle(); } catch(err) {}
                } else {
                  v.paused ? v.play().catch(function(){}) : v.pause(); 
                }
                sendStatus(); 
                break;
              case 'SEEK': case 'seek': case 'SEEK_ABSOLUTE':
                var t = typeof e.data.time === 'number' ? e.data.time : e.data.targetTime;
                if (typeof t === 'number' && !isNaN(t)) { v.currentTime = t; sendStatus(); }
                break;
              case 'SEEK_RELATIVE':
                var delta = Number(e.data.seconds) || 0;
                v.currentTime = Math.max(0, Math.min(v.currentTime + delta, (v.duration || 99999)));
                sendStatus();
                break;
              case 'SET_PLAYBACK_RATE': case 'setPlaybackRate':
                v.playbackRate = Number(e.data.rate) || 1;
                sendStatus();
                break;
              case 'SKIP_INTRO':
                var sec = Number(e.data.seconds) || 85;
                v.currentTime = Math.max(0, Math.min(v.currentTime + sec, (v.duration || 99999) - 5));
                sendStatus();
                break;
              case 'SET_VOLUME': case 'setVolume':
                if (typeof e.data.volume === 'number') { v.volume = e.data.volume; sendStatus(); }
                break;
              case 'SET_MUTED': case 'setMuted':
                v.muted = !!e.data.muted;
                sendStatus();
                break;
              case 'REQUEST_STATUS': case 'requestStatus':
                sendStatus();
                break;
            }
          });
        </script>
      `;

      if (playerHtml.includes("<head>")) {
        playerHtml = playerHtml.replace("<head>", "<head>" + shieldScript);
      } else {
        playerHtml = shieldScript + playerHtml;
      }

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      return res.send(playerHtml);
    } catch (err: any) {
      console.error("[MyEmbed Stream Proxy Error]:", err);
      return res.status(500).send("Erro ao processar stream do MyEmbed.");
    }
  });


  // ==========================================
  // MIXDROP NATIVE STREAM & ARTPLAYER INTEGRATION
  // ==========================================

  router.get("/api/embedplay-direct", (_req, res) => {
    return res.status(403).json({ 
      error: "Servidor EmbedPlay está bloqueado na blacklist permanente. Use exclusivamente o WatchPlayer." 
    });
  });

  // Endpoints para Teste de Velocidade Local (Resolve problemas de CORS/Bloqueio em WebViews)


// ==========================================
// PROXY DE REDIRECT PARA RESOLUCAO DE EPISODIOS ABSOLUTOS
// Converte eps > 50 (ex: HxH ep 140) para o indice relativo (ex: S3E4)
// ==========================================
router.get("/api/watchplay-proxy-iframe", async (req, res) => {
  let { id, s, e } = req.query;
  let season = parseInt(s as string) || 1;
  let episode = parseInt(e as string) || 1;
  
  // Se o episódio for absoluto (> 50), provedores sempre o jogam na Temporada 1
  if (episode > 50) {
    season = 1;
  }
  
  res.redirect(`https://v2.watchplay.shop/tvshow/${id}/${season}/${episode}?cb=${Date.now()}`);
});

router.get("/api/vip-proxy-iframe", async (req, res) => {
  let { id, s, e, nixId, name } = req.query;
  let season = parseInt(s as string) || 1;
  let episode = parseInt(e as string) || 1;
  
  // Se o episódio for absoluto (> 50), provedores sempre o jogam na Temporada 1
  if (episode > 50) {
    season = 1;
  }
  
  const seriesIdParam = nixId ? `&series_id=${encodeURIComponent(nixId as string)}` : "";
  const nameParam = name ? `&name=${encodeURIComponent(name as string)}` : "";
  res.redirect(`/api/myembed-stream?id=${id}&type=tv&s=${season}&e=${episode}${seriesIdParam}${nameParam}&cb=${Date.now()}`);
});

export default router;

