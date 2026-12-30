import { Router } from "express";
import fs from "fs";
import path from "path";
import { ARTPLAYER_VOLUME_FIX_SNIPPET, buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { ARTPLAYER_ASSET_URL, HLS_PLAYER_ASSET_URL } from "../utils/playerAssets";
import { ABR_ESTIMATE_EXPRESSION } from "../utils/playerAbr";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { SCRUB_CAPTURE_SCRIPT } from "../services/scrubCaptureScript";
import { isPrivateOrLocalHost, createOpaqueProxyToken } from "../utils/helpers";
import { readJsonWithCap, readTextWithCap, PROXY_HTML_SANDBOX_CSP, OPAQUE_ORIGIN_SHIM_TAG } from "../utils/httpSecurity";
import {
  isManualPlayerflixBlock,
  resolveVipGetVideo,
  vipAjaxBreaker,
  vipMyembedHtmlBreaker,
  vipPlayerflixHtmlBreaker,
} from "../services/vipCircuitBreaker";
import { classifyVipLang } from "../services/playbackHealth";
import { isAntiCopyBlockPage } from "../services/playerErrorPage";

// Extraído de videoScrapers.ts (Fase 3 da refatoração, sem mudança de
// comportamento): handler movido verbatim, incluindo arquivo de blocks
// em disco e acessos ao Firestore.
const router = Router();

// Bloqueio MANUAL do admin para o playerflix (data/server-blocks.json),
// lido com cache de 30s. O circuit-breaker automático NÃO escreve mais
// nesse arquivo nem é lido dele: vive em memória com expiração/half-open
// (vipCircuitBreaker.ts), um por caminho (Ajax / HTML playerflix / HTML
// myembed) — falha do fallback HTML nunca bloqueia o Ajax.
let manualBlockCheckedAt = 0;
let manualBlockCached = false;
function isPlayerflixManuallyBlocked(): boolean {
  const now = Date.now();
  if (now - manualBlockCheckedAt < 30000) return manualBlockCached;
  manualBlockCheckedAt = now;
  manualBlockCached = false;
  try {
    const blocksPath = path.resolve("data/server-blocks.json");
    if (fs.existsSync(blocksPath)) {
      manualBlockCached = isManualPlayerflixBlock(JSON.parse(fs.readFileSync(blocksPath, "utf-8")));
    }
  } catch {}
  return manualBlockCached;
}

// Deadline total da extração direta (Ajax + getVideo das opções): antes
// eram 5s de Ajax + até 15s POR opção, em sequência e sem teto.
const VIP_EXTRACTION_DEADLINE_MS = 12000;
// Deadline total da rota inteira (extração + fallbacks HTML).
const VIP_ROUTE_DEADLINE_MS = 18000;

  // Healthcheck
  router.get("/api/myembed-stream", async (req, res) => {
    // HTML (nosso wrapper e o de terceiro do fallback) em origem opaca:
    // CSP sandbox sem allow-same-origin em toda resposta da rota; a
    // resposta final do fallback troca pelo CSP completo + sandbox.
    res.setHeader("Content-Security-Policy", PROXY_HTML_SANDBOX_CSP);
    try {
      const rawId = (req.query.id as string) || (req.query.url as string) || "";
      // Sem id nunca tocar um título padrão embutido.
      if (!rawId) return res.status(400).send("Parâmetro 'id' é obrigatório.");
      const idMatch = rawId.match(/(?:filme|movie|serie|series|tvshow|tv)\/([a-zA-Z0-9_-]+)/i) || rawId.match(/(tt\d+|\d+)/);
      const id = idMatch ? idMatch[1] : rawId;
      const type = (req.query.type as string) || (rawId.includes("serie") ? "tv" : "movie");
      let season = req.query.s ? String(req.query.s) : "1";
      let episode = req.query.e ? String(req.query.e) : "1";
      // id/type/season/episode iam crus para query/path upstream
      // (injeção de parâmetro no Ajax e no fallback HTML).
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
          !["movie", "tv", "series"].includes(type) ||
          !/^\d{1,3}$/.test(season) || Number(season) < 1 ||
          !/^\d{1,4}$/.test(episode) || Number(episode) < 1) {
        return res.status(400).send("Parâmetros inválidos.");
      }
      
      // ?t=<segundos> de retomada (deep link / redirect vip-proxy-iframe):
      // os dois wrappers abaixo posicionam no início; antes era ignorado
      // e só o SEEK do modal salvava a posição. <=2s é começo, não seek.
      const initialSeekSec = (() => {
        const t = Math.floor(Number(req.query.t) || 0);
        return t > 2 ? Math.min(t, 86400) : 0;
      })();

      // Episódio absoluto de anime contínuo mora na T1 só quando a
      // temporada pedida é a 1/ausente; temporada explícita é respeitada.
      if (parseInt(episode) > 50 && parseInt(season) <= 1) {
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
              `https://api.themoviedb.org/3/find/${id}?api_key=${tmdbApiKey}&external_source=imdb_id`,
              { signal: AbortSignal.timeout(3000) }
            );
            if (findRes.ok) {
              const findData = await readJsonWithCap(findRes, 256 * 1024);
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
      // Breakers independentes por caminho, em memória com expiração/half-open
      // (vipCircuitBreaker.ts): falha do fallback HTML nunca bloqueia o Ajax,
      // e nada é gravado em data/server-blocks.json — lá só vale o bloqueio
      // MANUAL do admin, que continua respeitado aqui.
      const routeDeadlineAt = Date.now() + VIP_ROUTE_DEADLINE_MS;
      const extractionDeadlineAt = Date.now() + VIP_EXTRACTION_DEADLINE_MS;
      const remainingMs = (deadlineAt: number) => Math.max(0, deadlineAt - Date.now());
      const playerflixManuallyBlocked = isPlayerflixManuallyBlocked();
      const ajaxGate = playerflixManuallyBlocked ? "open" : vipAjaxBreaker.tryAcquire();
      const skipPlayerflixAjax = ajaxGate === "open";
      // "no-valid-sources" é definitivo para ESTE conteúdo (Ajax respondeu e só
      // tinha fonte blacklisted/vazia): fail-fast sem HTML. Erro de rede/5xx ou
      // breaker aberto NÃO é definitivo: cai para o fallback HTML.
      let ajaxOutcome: "not-tried" | "no-valid-sources" | "valid-sources" | "error" = "not-tried";
      let ajaxHadValidSources = false;
      if (!skipPlayerflixAjax) try {
        const ajaxUrl = `https://playerflix.ink/inc/Ajax.php?type=${type}&id=${resolvedId}&season=${season}&episode=${episode}`;
        const ajaxRes = await fetch(ajaxUrl, { signal: AbortSignal.timeout(Math.max(500, Math.min(5000, remainingMs(extractionDeadlineAt)))),
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Referer": "https://playerflix.ink/",
            "X-Requested-With": "XMLHttpRequest",
          },
        });

        if (!ajaxRes.ok) {
          // 404/410 = título fora do catálogo, provedor de pé: não abre
          // o breaker geral (antes 3 títulos ausentes derrubavam o VIP).
          if (ajaxRes.status === 404 || ajaxRes.status === 410) vipAjaxBreaker.recordSuccess();
          else vipAjaxBreaker.recordFailure();
          ajaxOutcome = "error";
        } else {
          const ajaxData = await readJsonWithCap(ajaxRes, 2 * 1024 * 1024);
          // Ajax respondeu JSON: provedor de pé, mesmo sem fonte válida p/ este
          // título (isso é ausência de conteúdo, não falha do provedor).
          vipAjaxBreaker.recordSuccess();
          ajaxOutcome = "no-valid-sources";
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
                // Dublado provado > desconhecido > legendado (A1):
                // só-legendado continua válido, mas rotulado leg.
                const rank = (opt: any) => {
                  const audio = classifyVipLang(opt.lang);
                  return audio === "dub" ? 0 : audio === "unknown" ? 1 : 2;
                };
                return rank(a) - rank(b);
              });

            if (validOptions.length > 0) {
              ajaxHadValidSources = true;
              ajaxOutcome = "valid-sources";
            }
            for (const vipOption of validOptions) {
              if (!vipOption || !vipOption.embed) continue;
              // Deadline total da extração: opções seguintes só entram se
              // ainda houver orçamento (antes: até 15s por opção, sem teto).
              if (remainingMs(extractionDeadlineAt) <= 300) break;
              try {
                const embedUrl = new URL(vipOption.embed);
                const hash = embedUrl.pathname.split("/").filter(Boolean).pop();
                const host = embedUrl.host;

                if (!hash || !host) continue;
                // Host vem da resposta upstream: nunca POST para host
                // privado/local nem com credencial/porta fora do padrão.
                if (embedUrl.protocol !== "https:" || embedUrl.username || embedUrl.password ||
                    (embedUrl.port && embedUrl.port !== "443") ||
                    await isPrivateOrLocalHost(embedUrl.hostname)) continue;

                // Cache curto (5 min) + dedup de inflight por host+hash:
                // probe, abertura e retry da mesma opção compartilham uma
                // única resolução upstream.
                const m3u8Source = await resolveVipGetVideo(
                  host,
                  hash,
                  Math.max(300, Math.min(8000, remainingMs(extractionDeadlineAt))),
                  async (h, hh, timeoutMs) => {
                    // Hash vem do pathname (pode trazer & = # % escapados):
                    // sem encode, quebrava a query/body do getVideo e
                    // injetava parâmetro. Decode antes p/ não double-encodar.
                    let decodedHash = hh;
                    try { decodedHash = decodeURIComponent(hh); } catch {}
                    const encHash = encodeURIComponent(decodedHash);
                    const getVidRes = await fetch(`https://${h}/player/index.php?data=${encHash}&do=getVideo`, { signal: AbortSignal.timeout(timeoutMs),
                      method: "POST",
                      headers: {
                        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
                        "Referer": vipOption.embed,
                        "Origin": `https://${h}`,
                        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                        "X-Requested-With": "XMLHttpRequest",
                      },
                      body: `hash=${encHash}&r=${encodeURIComponent("https://playerflix.ink/")}`,
                    });
                    if (!getVidRes.ok) return null;
                    const { text: vidText, exceeded: vidExceeded } = await readTextWithCap(getVidRes, 256 * 1024);
                    if (vidExceeded || !vidText.startsWith("{")) return null;
                    const vidData = JSON.parse(vidText);
                    const source = vidData.securedLink || vidData.videoSource;
                    return typeof source === "string" && source.startsWith("http") ? source : null;
                  }
                );
                if (!m3u8Source) continue;

                const proxiedStreamUrl = `/api/live-stream-proxy?tok=${createOpaqueProxyToken(m3u8Source)}&referer=${encodeURIComponent(`https://${host}/`)}`;

                res.setHeader("Content-Type", "text/html; charset=utf-8");
                res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
                return res.send(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>VIP Player - ${String(ajaxData.data?.title || "Play Infinity").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</title>
  ${OPAQUE_ORIGIN_SHIM_TAG}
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
  <script src="${HLS_PLAYER_ASSET_URL}"></script>
  <script src="${ARTPLAYER_ASSET_URL}"></script>
</head>
<body>
  <div id="artplayer-container"></div>
  <script>
    (function() {
      // Recebe estado da skin do iframe pai para mostrar/ocultar controles nativos
      window.addEventListener("message", function(e) {
        if (e.source !== window.parent) return;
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

      var _vipNativeErrorWhileOffline = false;
      var _vipWasPlayingBeforeOffline = false;
      var hlsUrl = "${proxiedStreamUrl}";
      var vipAudio = "${classifyVipLang(vipOption.lang)}";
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
                /* Orçamento total de segmento: retry interno do hls.js
                   MULTIPLICA pelos ciclos startLoad do handler fatal
                   abaixo (até 3 tocando). 8 retries x 4 ciclos = ~32
                   tentativas no mesmo segmento expirado antes do
                   fallback. 2 retries (irmãos: Saimo 1, Byse 4) com
                   teto de espera mantém transitório coberto sem
                   prender o fallback por minutos. */
                fragLoadingMaxRetry: 2,
                fragLoadingRetryDelay: 500,
                fragLoadingMaxRetryTimeout: 8000,
                manifestLoadingMaxRetry: 2,
                levelLoadingMaxRetry: 2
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
                      // Offline não mata: com buffer o vídeo segue e o
                      // evento online retoma o load. Contar retry aqui
                      // destruía o HLS em segundos mesmo com minutos
                      // de buffer. Erro real (online) segue o teto abaixo.
                      if (navigator.onLine === false) break;
                      /* Segmento expirado/inexistente (401/403/404/410)
                         é determinístico p/ esta URL assinada: ciclo
                         startLoad repete a mesma URL morta. Fallback
                         já (modal preserva posição); transitório
                         (429/5xx/timeout) segue os ciclos abaixo. */
                      var _httpCode = data.response && data.response.code;
                      if (_httpCode === 401 || _httpCode === 403 || _httpCode === 404 || _httpCode === 410) {
                        hls.destroy();
                        try {
                          window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "vip_hls_segment_expired", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
                        } catch(e) {}
                        break;
                      }
                      _fatalNetworkRetries++;
                      var v = art.video || document.querySelector("video");
                      var isPlaying = v && v.currentTime > 0 && !v.paused;
                      if (isPlaying && _fatalNetworkRetries <= 3) {
                        var resumePos = Math.floor(v.currentTime || 0);
                        setTimeout(function() {
                          try { hls.startLoad(resumePos); } catch(e) {}
                        }, Math.min(4000, 700 * _fatalNetworkRetries));
                      } else if (!isPlaying && _fatalNetworkRetries <= 2) {
                        try { hls.startLoad(); } catch(e) {}
                      } else {
                        // Teto de falhas fatais atingido → encerra e aciona fallback automático
                        hls.destroy();
                        try {
                          window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: isPlaying ? "vip_hls_midplay_network_fatal" : "vip_hls_cors_blocked", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
                        } catch(e) {}
                      }
                      break;
                    case Hls.ErrorTypes.MEDIA_ERROR:
                      /* Mesmo teto dos irmãos: recoverMediaError sem
                         contador loopa p/ sempre sem fallback. */
                      hls._mediaFails = (hls._mediaFails || 0) + 1;
                      if (hls._mediaFails > 3) {
                        hls.destroy();
                        try {
                          window.parent.postMessage({ type: "WATCHPLAY_UNAVAILABLE", reason: "vip_hls_media_fatal", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
                        } catch(e) {}
                      } else {
                        try { if (hls._mediaFails === 2) hls.swapAudioCodec(); hls.recoverMediaError(); } catch(e) {}
                      }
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
              hls.on(Hls.Events.FRAG_LOADED, function() { _fatalNetworkRetries = 0; });
              hls.on(Hls.Events.FRAG_BUFFERED, function() { hls._mediaFails = 0; });
              artInstance.hls = hls;
              window.__lastHlsInstance = hls;
            } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
              video.src = url;
              video.addEventListener("timeupdate", function() {
                if (video._piNativeRenewedOnce && video.currentTime > (video._piNativeReloadPos || 0) + 2) video._piNativeRenewedOnce = false;
              });
              video.addEventListener("error", function() {
                // Offline: não derruba o que o buffer ainda toca; se o
                // erro persistir ao voltar a rede, o online re-dispara
                // e o retry abaixo renova 1x na posição.
                if (navigator.onLine === false) { _vipNativeErrorWhileOffline = true; return; }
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
      window.addEventListener("pagehide", function() {
        // Intervals nomeados param no pagehide (bfcache/iframe oculto
        // não segue varrendo/postando status do título anterior).
        try { clearInterval(_vipStatusInterval); } catch(e) {}
        try { clearInterval(myembedSeekStallWatchdog); } catch(e) {}
        try { if (art && art.hls) art.hls.destroy(); } catch(e) {}
      });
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

      // Controle do usuário sobre som: qualquer comando de volume/mute da
      // skin (ou gesto direto no iframe) desliga o unmute automático pra
      // sempre nesta fonte — mutar ou baixar pra <10% é escolha, não erro
      // a "restaurar". Sem watchdog de volume.
      var _userVolumeControl = false;
      var _autoplayMutedNotified = false;
      // Navegador puniu o unmute automático pausando (sem gesto válido
      // neste frame — userActivation ausente ou hasBeenActive não basta
      // p/ a política): nunca tentar de novo nesta fonte, senão vira
      // ping-pong unmute→pause→remuta+play→unmute. O banner da skin
      // (SET_MUTED false, gesto real) continua desmutando.
      var _unmuteBlocked = false;
      var _userPauseIntent = false;
      var _vipPausedAt = 0;
      // Pausa longa + erro de rede: re-extrai a fonte (reload do wrapper
      // com t=posição) em vez de declarar VIP morto — token/manifesto
      // envelhecido pausado não é fonte inexistente. Guarda anti-loop:
      // no máximo 1 re-extração a cada 5min por título. O timestamp vai
      // na query (vipRenewTs) e é validado aqui antes do replace:
      // sessionStorage em origem opaca (sandbox sem allow-same-origin)
      // é shim em memória e sumia no replace — a guarda nunca segurava
      // a segunda re-extração (Varredura 2, item 2). vipRenewTs não
      // entra na chave de cache de extração do backend (host+hash em
      // vipCircuitBreaker) nem é lido pela rota; só viaja na URL.
      function vipReextractAfterLongPause() {
        var v = art.video || document.querySelector("video");
        var pos = v ? (v.currentTime || 0) : 0;
        try {
          var now = Date.now();
          var url = new URL(location.href);
          var last = Number(url.searchParams.get("vipRenewTs") || 0);
          // Só timestamp válido e passado segura: lixo/futuro (URL
          // adulterada) não pode bloquear a renovação pra sempre.
          if (isFinite(last) && last > 0 && last <= now && now - last < 300000) return false;
          url.searchParams.set("t", String(Math.floor(pos)));
          url.searchParams.set("vipRenewTs", String(now));
          url.searchParams.delete("vipRenew");
          location.replace(url.toString());
          return true;
        } catch(e) { return false; }
      }
      function vipLongPause() { return _vipPausedAt > 0 && Date.now() - _vipPausedAt > 120000; }
      function markUserVolumeControl() { _userVolumeControl = true; }
      window.addEventListener("pointerdown", markUserVolumeControl, true);
      window.addEventListener("keydown", markUserVolumeControl, true);

      function notifyAutoplayMuted() {
        if (_autoplayMutedNotified) return;
        _autoplayMutedNotified = true;
        try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
      }

      function tryUnmute() {
        if (_userVolumeControl || _unmuteBlocked) return;
        var v = art.video || document.querySelector("video");
        if (!v || !v.muted) return;
        // Sem gesto do usuário, desmutar autoplay mudo faz Chrome/Safari/
        // WebView pausarem o vídeo em silêncio. Mantém mudo tocando e
        // avisa a skin (banner "toque para som" → SET_MUTED false).
        var ua = navigator.userActivation;
        if (ua && !ua.hasBeenActive) { notifyAutoplayMuted(); return; }
        var wasPlaying = !v.paused;
        try {
          // Só desmuta: nunca sobrescreve o volume (escolhido ou salvo).
          v.muted = false;
          if (art) { art.muted = false; }
        } catch(e) {}
        sendStatus();
        if (!wasPlaying) return;
        // Sem userActivation (Safari/WebView antigos) ou gesto que a
        // política não aceita: o navegador pausa logo após o unmute.
        // Detecta e encerra o ciclo — remuta, retoma mudo, avisa a skin
        // e marca _unmuteBlocked p/ nenhum evento/timeout repetir.
        setTimeout(function() {
          if (_userVolumeControl || _userPauseIntent || _unmuteBlocked) return;
          if (!v.paused || v.ended) return;
          _unmuteBlocked = true;
          try {
            v.muted = true;
            if (art) { art.muted = true; }
          } catch(e) {}
          notifyAutoplayMuted();
          try { v.play().catch(function() {}); } catch(e) {}
          sendStatus();
        }, 350);
      }

      function tryAutoPlay() {
        if (_userPauseIntent) return;
        var v = art.video || document.querySelector("video");
        if (!v || !v.paused) return;
        try {
          var p = v.play();
          if (p && typeof p.catch === "function") {
            p.catch(function(err) {
              if (!err || err.name !== "NotAllowedError") return;
              // Autoplay com som bloqueado: toca mudo e avisa a skin,
              // sem pausar nem forçar unmute depois.
              _unmuteBlocked = true;
              try {
                v.muted = true;
                if (art) { art.muted = true; }
                notifyAutoplayMuted();
                v.play().catch(function() {});
              } catch(e) {}
            });
          }
        } catch(e) {}
      }

      // Tentativas iniciais limitadas (eventos + timeouts curtos), todas
      // desligadas pelo primeiro comando/gesto de volume do usuário.
      art.on("video:loadeddata",    function() { tryUnmute(); tryAutoPlay(); });
      art.on("video:canplay",       function() { tryUnmute(); tryAutoPlay(); });
      art.on("video:canplaythrough",function() { tryUnmute(); });
      art.on("video:playing",       function() { tryUnmute(); });
      art.on("video:play",          function() { tryUnmute(); });

      setTimeout(function() { tryUnmute(); tryAutoPlay(); }, 100);
      setTimeout(function() { tryUnmute(); tryAutoPlay(); }, 500);
      setTimeout(function() { tryUnmute(); }, 1500);
      setTimeout(function() { tryUnmute(); }, 3000);

      var _vipStatusInterval = setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 8 !== 0) return; sendStatus(); }, 250);

      // Posição inicial do ?t=: aplica no metadata/canplay. SEEK do modal
      // (alvo proporcional pode diferir) cancela — quem manda é o modal,
      // o ?t= só garante a posição sem ele (deep link/redirect legado).
      var initialSeek = ${initialSeekSec};
      var _initialSeekPending = initialSeek > 0;
      var _initialSeekArmedAt = Date.now();
      function applyInitialSeek() {
        if (!_initialSeekPending) return;
        var v = art.video || document.querySelector("video");
        if (!v || v.readyState < 1) return;
        var dur = (v.duration && isFinite(v.duration)) ? v.duration : (window.__streamDuration || 0);
        // Sem duração conhecida, seek além do fim encerraria o título:
        // espera até 8s pela duração; depois aplica (modal já teria
        // cancelado via SEEK se fosse ele o dono da retomada).
        if (!dur && Date.now() - _initialSeekArmedAt < 8000) return;
        _initialSeekPending = false;
        if (dur > 0 && initialSeek >= dur - 2) initialSeek = Math.max(0, dur - 1);
        try { art.seek = initialSeek; } catch(e) {}
        try { v.currentTime = initialSeek; } catch(e) {}
        if (art.hls && typeof art.hls.startLoad === "function") startLoadOnceForSeek(art.hls, initialSeek);
        monitorMyembedSeekProgress(initialSeek);
        sendStatus();
      }
      art.on("video:loadedmetadata", applyInitialSeek);
      art.on("video:canplay", applyInitialSeek);

      // Watchdog de seek: só OBSERVA. startLoad() a cada 400ms abortava o
      // download do fragmento e recomeçava do zero, sabotando seek >4s em
      // rede comum. Recuperação tardia ÚNICA: >2,8s sem progresso nenhum
      // (buffered não avança, posição não anda) → um startLoad no alvo
      // (+ re-seek se nem pousou perto). Seek novo substitui o watchdog.
      var myembedSeekStallWatchdog = null;
      var _lastSeekStartLoad = { target: -1, at: 0 };
      function startLoadOnceForSeek(hls, target) {
        // Modal manda SEEK + SEEK_ABSOLUTE juntos: segundo startLoad no
        // mesmo alvo abortaria o fragmento que o primeiro pediu.
        var nowMs = Date.now();
        if (Math.abs(_lastSeekStartLoad.target - target) < 0.5 && nowMs - _lastSeekStartLoad.at < 1500) return;
        _lastSeekStartLoad = { target: target, at: nowMs };
        try { hls.startLoad(target); } catch(err) {}
      }
      function monitorMyembedSeekProgress(targetTime) {
        if (myembedSeekStallWatchdog) clearInterval(myembedSeekStallWatchdog);
        var startedAt = Date.now();
        var lastProgressAt = startedAt;
        var lastCur = null;
        var lastBufferedEnd = -1;
        var recovered = false;
        myembedSeekStallWatchdog = setInterval(function() {
          var v = art.video || document.querySelector("video");
          var nowMs = Date.now();
          if (!v) {
            if (nowMs - startedAt > 10000) clearInterval(myembedSeekStallWatchdog);
            return;
          }
          var cur = v.currentTime || 0;
          var bufferedEnd = -1;
          var curBuffered = false;
          if (v.buffered && v.buffered.length > 0) {
            for (var b = 0; b < v.buffered.length; b++) {
              bufferedEnd = Math.max(bufferedEnd, v.buffered.end(b));
              if (cur >= v.buffered.start(b) - 0.2 && cur <= v.buffered.end(b) + 0.2) curBuffered = true;
            }
          }
          var landed = Math.abs(cur - targetTime) <= 1.5;
          var progressing = (lastCur !== null && Math.abs(cur - lastCur) > 0.1) ||
            bufferedEnd > lastBufferedEnd + 0.1;
          if (progressing) lastProgressAt = nowMs;
          lastCur = cur;
          lastBufferedEnd = Math.max(lastBufferedEnd, bufferedEnd);

          // Pousou no alvo e está andando (ou pausado no alvo): fim.
          if (landed && (progressing || v.paused)) {
            clearInterval(myembedSeekStallWatchdog);
            return;
          }
          // No buffer mas travado em gap de keyframe: empurrão único.
          if (landed && curBuffered && !v.paused && nowMs - startedAt >= 1200 && nowMs - lastProgressAt >= 1200) {
            try { v.currentTime = cur + 0.12; } catch(err) {}
            v.play().catch(function() {});
            clearInterval(myembedSeekStallWatchdog);
            return;
          }
          // Recuperação tardia única, só sem progresso por >2,8s.
          if (!recovered && nowMs - lastProgressAt > 2800) {
            recovered = true;
            if (!landed && !v.seeking) {
              if (art) { try { art.seek = targetTime; } catch(err) {} }
              try { v.currentTime = targetTime; } catch(err) {}
            }
            if (art && art.hls && typeof art.hls.startLoad === "function") {
              _lastSeekStartLoad = { target: targetTime, at: nowMs };
              try { art.hls.startLoad(targetTime); } catch(err) {}
            }
            if (!v.paused) v.play().catch(function() {});
          }
          if (nowMs - startedAt > 10000) clearInterval(myembedSeekStallWatchdog);
        }, 400);
      }

      // Ponte de comandos completos para a Skin Netflix
      window.addEventListener("message", function(e) {
        if (e.source !== window.parent) return;
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      // Origem opaca (CSP sandbox): <track src> pra nossa
                      // origem cai no default-src 'self' (que não casa a
                      // origem real) e morre. fetch passa no connect-src
                      // https: + CORS (subtitle-file manda ACAO *) e o
                      // VTT entra como Blob URL da própria origem opaca.
                      var _subSeq = (window.__piSubtitleSeq = (window.__piSubtitleSeq || 0) + 1);
                      var _subClear = function() {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (window.__piSubtitleBlobUrl) {
                              try { URL.revokeObjectURL(window.__piSubtitleBlobUrl); } catch(_revErr) {}
                              window.__piSubtitleBlobUrl = null;
                          }
                      };
                      if (!e.data.url) { _subClear(); return; }
                      // Legenda só same-origin http(s): javascript:/data:/
                      // origem externa vindos de postMessage são recusados.
                      var _subUrl = null;
                      try { _subUrl = new URL(e.data.url, window.__PI_OWN_ORIGIN__ || window.location.origin); } catch(_subErr) {}
                      if (!_subUrl || (_subUrl.protocol !== 'https:' && _subUrl.protocol !== 'http:') || _subUrl.origin !== (window.__PI_OWN_ORIGIN__ || window.location.origin)) return;
                      var _subLabel = e.data.label || 'Português (Brasil)';
                      var _subShow = e.data.show !== false;
                      _subClear();
                      fetch(_subUrl.href, { credentials: 'omit' }).then(function(res) {
                          if (!res.ok) throw new Error('subtitle ' + res.status);
                          if (!res.body || !res.body.getReader) throw new Error('subtitle body');
                          // Leitura com teto (8 MB): VTT gigante/errado não
                          // bufferiza sem limite dentro do player.
                          var reader = res.body.getReader();
                          var chunks = [];
                          var total = 0;
                          var readNext = function() {
                              return reader.read().then(function(part) {
                                  if (part.done) {
                                      var bytes = new Uint8Array(total);
                                      var offset = 0;
                                      chunks.forEach(function(chunk) { bytes.set(chunk, offset); offset += chunk.byteLength; });
                                      return new TextDecoder('utf-8').decode(bytes);
                                  }
                                  total += part.value.byteLength;
                                  if (total > 8000000) {
                                      try { reader.cancel(); } catch(_cancelErr) {}
                                      throw new Error('subtitle too large');
                                  }
                                  chunks.push(part.value);
                                  return readNext();
                              });
                          };
                          return readNext();
                      }).then(function(vtt) {
                          // Pedido mais novo (ou limpeza) venceu a corrida:
                          // resposta velha não sobrescreve a legenda atual.
                          if (_subSeq !== window.__piSubtitleSeq) return;
                          if (!vtt || vtt.length > 8000000) return;
                          var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                          if (!vid) vid = document.querySelector('video');
                          if (!vid) return;
                          _subClear();
                          var blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
                          window.__piSubtitleBlobUrl = blobUrl;
                          var track = document.createElement('track');
                          track.id = 'playinfinity-subtitle';
                          track.kind = 'captions';
                          track.label = _subLabel;
                          track.srclang = 'pt-BR';
                          track.src = blobUrl;
                          track.default = true;
                          // Espera carregar para forçar o modo showing
                          if (_subShow) { track.addEventListener('load', function() { if (this.track) this.track.mode = 'showing'; }); }
                          vid.appendChild(track);
                          if (_subShow && track.track) { try { track.track.mode = 'showing'; } catch(_modeErr) {} }
                      }).catch(function() { /* sem legenda nova; playback segue */ });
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
        var msgType = e.data.type || e.data.action;

        switch (msgType) {
          case "PLAY":
          case "play":
            _userPauseIntent = false;
            if (vipLongPause() && v && (v.error || v.networkState === 3)) {
              if (vipReextractAfterLongPause()) break;
            }
            _vipPausedAt = 0;
            if (v) {
              var playRes = (art && typeof art.play === "function") ? art.play() : v.play();
              if (playRes && typeof playRes.then === "function") {
                playRes.then(sendStatus).catch(function(err) {
                  if (!err || err.name !== "NotAllowedError") { sendStatus(); return; }
                  // Play com som barrado: remuta e não deixa o tryUnmute
                  // desmutar de novo no playing (ping-pong).
                  _unmuteBlocked = true;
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
            _userPauseIntent = true;
            if (!_vipPausedAt) _vipPausedAt = Date.now();
            if (art) art.pause();
            else if (v) v.pause();
            sendStatus();
            break;
          case "TOGGLE_PLAY":
          case "togglePlay":
            _userPauseIntent = !(v && v.paused);
            if (art) art.toggle();
            else if (v) { v.paused ? v.play().catch(function() {}) : v.pause(); }
            sendStatus();
            break;
          case "SEEK":
          case "seek":
          case "SEEK_ABSOLUTE":
            _initialSeekPending = false;
                    var t = typeof e.data.time === "number" ? e.data.time : e.data.targetTime;
            if (typeof t === "number" && !isNaN(t)) {
              if (art) {
                try { art.seek = t; } catch(err) {}
                try { art.currentTime = t; } catch(err) {}
                if (art.hls && typeof art.hls.startLoad === "function") {
                  startLoadOnceForSeek(art.hls, t);
                }
              }
              if (v) {
                try { v.currentTime = t; } catch(err) {}
                if (e.data.resumePlay) _userPauseIntent = false;
                if (e.data.resumePlay || (e.data.wasPlaying !== false && !v.paused)) {
                  v.play().catch(function() {});
                }
              }
              sendStatus();
              monitorMyembedSeekProgress(t);
            }
            break;
          case "SEEK_RELATIVE":
            _initialSeekPending = false;
            var delta = Number(e.data.seconds) || 0;
            var curTime = (v ? v.currentTime : (art ? art.currentTime : 0)) || 0;
            var maxDur = (v && v.duration > 0 ? v.duration : (window.__streamDuration || 99999));
            var newTarget = typeof e.data.time === "number" && !isNaN(e.data.time)
              ? Math.max(0, Math.min(e.data.time, maxDur))
              : Math.max(0, Math.min(curTime + delta, maxDur));
            if (art) {
              if (art.hls && typeof art.hls.startLoad === "function") {
                startLoadOnceForSeek(art.hls, newTarget);
              }
              try { art.seek = newTarget; } catch(err) {}
              try { art.currentTime = newTarget; } catch(err) {}
            }
            if (v) {
              try { v.currentTime = newTarget; } catch(err) {}
              if (e.data.resumePlay) _userPauseIntent = false;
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
            _initialSeekPending = false;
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
            // preserveMuted = restauração automática do volume salvo:
            // não é gesto, não desliga o tryUnmute/banner nem desmuta.
            if (!e.data.preserveMuted) markUserVolumeControl();
            if (typeof e.data.volume === "number" && isFinite(e.data.volume)) {
              var vol = Math.max(0, Math.min(1, e.data.volume));
              if (art) art.volume = vol;
              if (v) v.volume = vol;
              // Volume >0 manual desmuta (autoplay mudo não fica mudo
              // com UI mostrando som); volume 0 manual muta;
              // preserveMuted (restore) não mexe no muted.
              if (!e.data.preserveMuted) {
                if (art) art.muted = (vol === 0);
                if (v) v.muted = (vol === 0);
              }
              sendStatus();
            }
            break;
          case "SET_MUTED":
          case "setMuted":
            markUserVolumeControl();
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

      // Offline NÃO derruba a fonte: o buffer segue tocando, o modal
      // mostra o banner offline e só erro real/stall decide fallback.
      // Antes o UNAVAILABLE imediato matava stream com buffer.
      window.addEventListener('offline', function() {
        var v = art.video || document.querySelector("video");
        _vipWasPlayingBeforeOffline = !!(v && !v.paused);
        sendStatus();
      });
      window.addEventListener('online', function() {
        var v = art.video || document.querySelector("video");
        if (_vipNativeErrorWhileOffline) {
          _vipNativeErrorWhileOffline = false;
          if (v && v.error) {
            /* Rede voltou: re-dispara o erro p/ o handler nativo
               renovar 1x na posição (ou UNAVAILABLE se já tentou). */
            try { v.dispatchEvent(new Event("error")); } catch(e) {}
            return;
          }
        }
        if (art && art.hls && typeof art.hls.startLoad === "function") {
          try { art.hls.startLoad(); } catch(e) {}
        }
        if (_vipWasPlayingBeforeOffline && v && v.paused && !v.ended) {
          v.play().catch(function(err) {
            if (!err || err.name !== "NotAllowedError") return;
            v.muted = true;
            if (art) { try { art.muted = true; } catch(e) {} }
            notifyAutoplayMuted();
            v.play().catch(function() {});
          });
        }
        _vipWasPlayingBeforeOffline = false;
        sendStatus();
      });

      // video:ended já registrado junto dos demais listeners acima —
      // duplicar aqui emitia WATCHPLAY_VIDEO_ENDED duas vezes.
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
        if (ajaxOutcome === "not-tried") {
          vipAjaxBreaker.recordFailure();
          ajaxOutcome = "error";
        }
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
          lower.includes("superflixapi") ||
          isAntiCopyBlockPage(lower)
        ) {
          return true;
        }
        if (!lower.includes("base_config") && !lower.includes("<video") && !lower.includes("player")) {
          return true;
        }
        return false;
      };

      // Ajax respondeu e só tinha fonte blacklisted/vazia: definitivo para
      // este conteúdo — VIP_UNAVAILABLE imediato p/ o fallback de servidor.
      // Erro de rede/5xx do Ajax ou breaker dele aberto NÃO entra aqui: o
      // fallback HTML abaixo ainda pode salvar a abertura.
      if (ajaxOutcome === "no-valid-sources" && !ajaxHadValidSources) {
        return sendVipUnavailablePage("no_valid_sources");
      }

      const vipHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Referer": "https://myembed.biz/",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8"
      };

      // Fallback HTML playerflix: breaker PRÓPRIO (expiração + half-open,
      // só memória). Falha aqui nunca bloqueia o Ajax nem grava em
      // data/server-blocks.json; bloqueio manual do admin continua valendo.
      let playerHtml = "";
      // Origem de onde o HTML veio: vira o <base> do documento servido
      // (assets/Ajax relativos do upstream resolvem lá, não 404 aqui).
      let htmlSourceOrigin = "https://playerflix.ink";
      const playerflixHtmlGate = playerflixManuallyBlocked ? "open" : vipPlayerflixHtmlBreaker.tryAcquire();
      let primaryBlocked = playerflixHtmlGate === "open";

      let primaryStatus = 0;
      if (!primaryBlocked) {
        try {
          const myembedRes = await fetch(targetUrl, { signal: AbortSignal.timeout(Math.max(500, Math.min(6000, remainingMs(routeDeadlineAt)))), headers: vipHeaders });
          primaryStatus = myembedRes.status;
          const cappedPrimary = await readTextWithCap(myembedRes, 2 * 1024 * 1024);
          playerHtml = cappedPrimary.exceeded ? "" : cappedPrimary.text;
          primaryBlocked = looksBlocked(playerHtml, myembedRes.status);
        } catch {
          primaryBlocked = true;
        }
        if (primaryBlocked && (primaryStatus === 404 || primaryStatus === 410)) {
          vipPlayerflixHtmlBreaker.recordSuccess(); // título ausente ≠ provedor caído
        } else if (primaryBlocked) {
          vipPlayerflixHtmlBreaker.recordFailure();
          console.warn("[MyEmbed Stream] HTML playerflix bloqueado/sem stream — breaker próprio registrado, Ajax intacto. Tentando myembed.biz...");
        } else {
          vipPlayerflixHtmlBreaker.recordSuccess();
        }
      }

      if (primaryBlocked) {
        // Fallback HTML myembed: breaker próprio também — aberto, falha
        // rápido SEM afetar Ajax/playerflix nas próximas aberturas.
        if (vipMyembedHtmlBreaker.tryAcquire() === "open") {
          return sendVipUnavailablePage("no_valid_sources");
        }
        const fallbackUrl = (type === "tv" || type === "series")
          ? `https://myembed.biz/serie/${resolvedId}/${season}/${episode}`
          : `https://myembed.biz/filme/${resolvedId}`;

        let fallbackHtml = "";
        let fallbackStatus = 0;
        try {
          const fallbackRes = await fetch(fallbackUrl, { signal: AbortSignal.timeout(Math.max(500, Math.min(5000, remainingMs(routeDeadlineAt)))), headers: vipHeaders });
          fallbackStatus = fallbackRes.status;
          const cappedFallback = await readTextWithCap(fallbackRes, 2 * 1024 * 1024);
          fallbackHtml = cappedFallback.exceeded ? "" : cappedFallback.text;
        } catch {
          fallbackStatus = 504;
        }

        const fallbackLower = fallbackHtml.toLowerCase();
        const isRepurposedBlog =
          fallbackLower.includes("investidor.blog") ||
          fallbackLower.includes("blog de investimentos") ||
          (!fallbackLower.includes("<iframe") && !fallbackLower.includes("player") && !fallbackLower.includes("m3u8"));

        if (looksBlocked(fallbackHtml, fallbackStatus) || isRepurposedBlog) {
          if (fallbackStatus === 404 || fallbackStatus === 410) vipMyembedHtmlBreaker.recordSuccess();
          else vipMyembedHtmlBreaker.recordFailure();
          return sendVipUnavailablePage("no_valid_sources");
        }

        vipMyembedHtmlBreaker.recordSuccess();
        playerHtml = fallbackHtml;
        htmlSourceOrigin = "https://myembed.biz";
      }

      // Remove disable-devtool e scripts que forçam tela preta
      playerHtml = playerHtml.replace(/<script[^>]*disable-devtool[^>]*><\/script>/gi, '');
      playerHtml = playerHtml.replace(/<script[^>]*src=[\"'][^\"']*(?:mypopads|developersonne|googlesyndication|inmobi|themoneytizer|waust|beacon)[^\"']*[\"'][^>]*><\/script>/gi, '');
      playerHtml = playerHtml.replace(/aHR0cHM6Ly9kZXZlbG9wZXJzb25lLmNvbS5ici9sb2FkLnBocD9yPXBvcA==/g, '');
      playerHtml = playerHtml.replace(/aHR0cHM6Ly9teXBvcGFkcy5jb20vcmVxdWVzdHMvZGlzcGxheS5waHA/g, '');

      // BASE_URL '' + <base> da origem (injetado abaixo): o Ajax do
      // upstream (BASE_URL + '/inc/...' ou relativo) resolve contra o
      // host de origem, não contra a nossa origem (404 — não existe
      // proxy local /inc). Assets relativos idem.
      playerHtml = playerHtml.replace(/BASE_URL:\s*['"]https:\/\/(playerflix\.ink|myembed\.biz)['"]/gi, `BASE_URL: ''`);
      // <base> nosso vence eventual <base> do upstream (primeiro vence).
      playerHtml = playerHtml.replace(/<base[^>]*>/gi, '');
      playerHtml = playerHtml.replace(/<iframe(.*?)>/i, '<iframe$1 sandbox="allow-scripts allow-same-origin allow-presentation">');

      // Escudo Anti-Popup e Destruidor de 'Carregando'
      const shieldScript = OPAQUE_ORIGIN_SHIM_TAG + `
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
          var vipAudio = "unknown";
          window.open = function() {
            console.warn('[Play Infinity Anti-Popup] Popup bloqueado.');
            return null;
          };
          window.alert = function() {};
          window.confirm = function() { return false; };
          window.onbeforeunload = null;

          // Detecção de marcas da lista negra e watchdog de início de reprodução
          var vipWatchdogStart = Date.now();
          var vipWatchdogLastTick = vipWatchdogStart;
          var vipStreamWatchdog = setInterval(function() {
            // Tempo com a aba oculta nao conta pro prazo de 20s: autoplay
            // pode nao partir minimizado e isso nao e stream morto.
            var vipNow = Date.now();
            if (document.hidden) {
              vipWatchdogStart += vipNow - vipWatchdogLastTick;
              vipWatchdogLastTick = vipNow;
              return;
            }
            vipWatchdogLastTick = vipNow;
            var textContent = document.body ? (document.body.innerText || "") : "";
            var isFakeBrand = textContent.includes("embedmovies.org") || textContent.includes("embedmovies");
            var isAntiCopyBlock = /copies videos without permission|open it on the original website|in a regular browser/i.test(textContent);
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            var isPlaying = v && !v.paused && (v.currentTime > 0 || (v.readyState && v.readyState >= 2));

            if (isAntiCopyBlock && !isPlaying) {
              clearInterval(vipStreamWatchdog);
              console.warn('[Play Infinity VIP] Tela azul anti-cópia do embed detectada. Emitindo VIP_UNAVAILABLE.');
              try { document.documentElement.style.setProperty('visibility', 'hidden', 'important'); } catch(e) {}
              try {
                window.parent.postMessage({ type: "VIP_UNAVAILABLE", reason: "anti_copy_block", vipExhausted: true, playerFrameUrl: window.location.href }, "*");
              } catch(e) {}
              return;
            }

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
            // Offline não mata o que o buffer toca; se o erro persistir
            // ao voltar a rede, o próximo tick emite.
            if (navigator.onLine === false) return;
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
                readyState: v.readyState || 0,
                videoWidth: v.videoWidth || 0,
                videoHeight: v.videoHeight || 0,
              }, '*');
            } catch(e) {}
          }

          window.addEventListener("pagehide", function() {
            // Nenhum interval do shield segue varrendo o DOM/postando
            // status depois do pagehide (bfcache restauraria zumbi).
            try { clearInterval(vipStreamWatchdog); } catch(e) {}
            try { clearInterval(fastFailInterval); } catch(e) {}
            try { clearInterval(_initialSeekPoll); } catch(e) {}
            try { clearInterval(vipDomScanInterval); } catch(e) {}
            try { clearInterval(vipAdScanInterval); } catch(e) {}
            try { if (window.artInstance && window.artInstance.hls) window.artInstance.hls.destroy(); } catch(e) {}
            try { if (window.__lastHlsInstance) window.__lastHlsInstance.destroy(); } catch(e) {}
          });
          // Posição inicial do ?t= (o <video> do upstream nasce depois do
          // clique na opção): poll até metadata; SEEK do modal cancela.
          var initialSeek = ${initialSeekSec};
          var _initialSeekPending = initialSeek > 0;
          var _initialSeekArmedAt = Date.now();
          if (_initialSeekPending) {
            var _initialSeekPoll = setInterval(function() {
              if (!_initialSeekPending || Date.now() - _initialSeekArmedAt > 60000) {
                clearInterval(_initialSeekPoll);
                return;
              }
              var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
              if (!v || v.readyState < 1) return;
              var dur = (v.duration && isFinite(v.duration)) ? v.duration : 0;
              if (!dur && Date.now() - _initialSeekArmedAt < 8000) return;
              _initialSeekPending = false;
              clearInterval(_initialSeekPoll);
              if (dur > 0 && initialSeek >= dur - 2) initialSeek = Math.max(0, dur - 1);
              try { v.currentTime = initialSeek; } catch(e) {}
              sendStatus();
            }, 400);
          }

          // Offline não derruba a fonte (buffer segue; modal mostra o
          // banner e erro real/stall decide). Online retoma se tocava.
          var _vipFallbackWasPlaying = false;
          window.addEventListener('offline', function() {
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            _vipFallbackWasPlaying = !!(v && !v.paused);
            sendStatus();
          });
          window.addEventListener('online', function() {
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            if (_vipFallbackWasPlaying && v && v.paused && !v.ended) {
              v.play().catch(function(err) {
                if (!err || err.name !== "NotAllowedError") return;
                v.muted = true;
                v.play().then(function() {
                  try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch(e) {}
                }).catch(function() {});
              });
            }
            _vipFallbackWasPlaying = false;
            sendStatus();
          });

          // Auto-elimina overlay de "Carregando" e seleciona a opção
          // automaticamente. A varredura completa do DOM (querySelectorAll
          // em tudo) só faz sentido ANTES de tocar: tocando, ela para —
          // antes rodava a cada 500ms o filme inteiro até o pagehide,
          // queimando CPU de TV/celular fraco. Teto de 60s também para
          // se nunca tocar (watchdog já decidiu indisponível aos 20s).
          var optionClicked = false;
          var vipDomScanStartedAt = Date.now();
          var vipDomScanInterval = setInterval(function() {
            try {
              var scanVideo = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
              var scanPlaying = scanVideo && !scanVideo.paused && scanVideo.currentTime > 0 && scanVideo.readyState >= 2;
              if (scanPlaying || Date.now() - vipDomScanStartedAt > 60000) {
                clearInterval(vipDomScanInterval);
                return;
              }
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

          // Anti-ad: antes de tocar varre a cada tick; tocando, espaça
          // p/ ~4s (skip/close de anúncio tardio ainda é pego, sem
          // querySelectorAll 4x/s o filme inteiro). sendStatus segue
          // em todo tick (heartbeat que o modal espera).
          var vipAdScanTicks = 0;
          var vipAdScanInterval = setInterval(function() {
            vipAdScanTicks++;
            var adVideo = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            var adPlaying = adVideo && !adVideo.paused && adVideo.currentTime > 0 && adVideo.readyState >= 2;
            if (adPlaying && vipAdScanTicks % 16 !== 0) { sendStatus(); return; }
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
                      var hls = (window.artInstance && window.artInstance.hls) || window.__lastHlsInstance;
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

            var vipAvHealerInterval = setInterval(checkAVHealth, 800);
            window.addEventListener('pagehide', function() { clearInterval(vipAvHealerInterval); });
          })();

          window.addEventListener('message', function(e) {
            if (e.source !== window.parent) return;
                  if (e.data && e.data.type === 'SET_SUBTITLE_URL') {
                      // Origem opaca (CSP sandbox): <track src> pra nossa
                      // origem cai no default-src 'self' (que não casa a
                      // origem real) e morre. fetch passa no connect-src
                      // https: + CORS (subtitle-file manda ACAO *) e o
                      // VTT entra como Blob URL da própria origem opaca.
                      var _subSeq = (window.__piSubtitleSeq = (window.__piSubtitleSeq || 0) + 1);
                      var _subClear = function() {
                          var oldTrack = document.getElementById('playinfinity-subtitle');
                          if (oldTrack) { oldTrack.remove(); }
                          if (window.__piSubtitleBlobUrl) {
                              try { URL.revokeObjectURL(window.__piSubtitleBlobUrl); } catch(_revErr) {}
                              window.__piSubtitleBlobUrl = null;
                          }
                      };
                      if (!e.data.url) { _subClear(); return; }
                      // Legenda só same-origin http(s): javascript:/data:/
                      // origem externa vindos de postMessage são recusados.
                      var _subUrl = null;
                      try { _subUrl = new URL(e.data.url, window.__PI_OWN_ORIGIN__ || window.location.origin); } catch(_subErr) {}
                      if (!_subUrl || (_subUrl.protocol !== 'https:' && _subUrl.protocol !== 'http:') || _subUrl.origin !== (window.__PI_OWN_ORIGIN__ || window.location.origin)) return;
                      var _subLabel = e.data.label || 'Português (Brasil)';
                      var _subShow = e.data.show !== false;
                      _subClear();
                      fetch(_subUrl.href, { credentials: 'omit' }).then(function(res) {
                          if (!res.ok) throw new Error('subtitle ' + res.status);
                          if (!res.body || !res.body.getReader) throw new Error('subtitle body');
                          // Leitura com teto (8 MB): VTT gigante/errado não
                          // bufferiza sem limite dentro do player.
                          var reader = res.body.getReader();
                          var chunks = [];
                          var total = 0;
                          var readNext = function() {
                              return reader.read().then(function(part) {
                                  if (part.done) {
                                      var bytes = new Uint8Array(total);
                                      var offset = 0;
                                      chunks.forEach(function(chunk) { bytes.set(chunk, offset); offset += chunk.byteLength; });
                                      return new TextDecoder('utf-8').decode(bytes);
                                  }
                                  total += part.value.byteLength;
                                  if (total > 8000000) {
                                      try { reader.cancel(); } catch(_cancelErr) {}
                                      throw new Error('subtitle too large');
                                  }
                                  chunks.push(part.value);
                                  return readNext();
                              });
                          };
                          return readNext();
                      }).then(function(vtt) {
                          // Pedido mais novo (ou limpeza) venceu a corrida:
                          // resposta velha não sobrescreve a legenda atual.
                          if (_subSeq !== window.__piSubtitleSeq) return;
                          if (!vtt || vtt.length > 8000000) return;
                          var vid = window.artInstance ? window.artInstance.video : (typeof art !== 'undefined' && art.video ? art.video : document.querySelector('video'));
                          if (!vid) vid = document.querySelector('video');
                          if (!vid) return;
                          _subClear();
                          var blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
                          window.__piSubtitleBlobUrl = blobUrl;
                          var track = document.createElement('track');
                          track.id = 'playinfinity-subtitle';
                          track.kind = 'captions';
                          track.label = _subLabel;
                          track.srclang = 'pt-BR';
                          track.src = blobUrl;
                          track.default = true;
                          // Espera carregar para forçar o modo showing
                          if (_subShow) { track.addEventListener('load', function() { if (this.track) this.track.mode = 'showing'; }); }
                          vid.appendChild(track);
                          if (_subShow && track.track) { try { track.track.mode = 'showing'; } catch(_modeErr) {} }
                      }).catch(function() { /* sem legenda nova; playback segue */ });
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
            var v = (window.artInstance && window.artInstance.video) ? window.artInstance.video : document.querySelector('video');
            if (!v) return;
            var msgType = e.data.type || e.data.action;
            switch(msgType) {
              case 'PLAY': case 'play':
                if (window.artInstance && typeof window.artInstance.play === "function") {
                  try { window.artInstance.play(); } catch(err) {}
                }
                v.play().then(sendStatus).catch(function(err){
                  if (!err || err.name !== "NotAllowedError") { sendStatus(); return; }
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
                _initialSeekPending = false;
                var t = typeof e.data.time === 'number' ? e.data.time : e.data.targetTime;
                if (typeof t === 'number' && !isNaN(t)) { v.currentTime = t; if (e.data.resumePlay && v.paused) v.play().catch(function(){}); sendStatus(); }
                break;
              case 'SEEK_RELATIVE':
                _initialSeekPending = false;
                var delta = Number(e.data.seconds) || 0;
                var relTarget = typeof e.data.time === 'number' && isFinite(e.data.time)
                  ? e.data.time : v.currentTime + delta;
                v.currentTime = Math.max(0, Math.min(relTarget, (v.duration || 99999)));
                if (e.data.resumePlay && v.paused) v.play().catch(function(){});
                sendStatus();
                break;
              case 'SET_PLAYBACK_RATE': case 'setPlaybackRate':
                v.playbackRate = Number(e.data.rate) || 1;
                sendStatus();
                break;
              case 'SKIP_INTRO':
                _initialSeekPending = false;
                var sec = Number(e.data.seconds) || 85;
                v.currentTime = Math.max(0, Math.min(v.currentTime + sec, (v.duration || 99999) - 5));
                sendStatus();
                break;
              case 'SET_VOLUME': case 'setVolume':
                if (typeof e.data.volume === 'number' && isFinite(e.data.volume)) {
                  var vol = Math.max(0, Math.min(1, e.data.volume));
                  v.volume = vol;
                  // Volume >0 é pedido de som (autoplay mudo não pode
                  // ficar mudo com a UI mostrando volume).
                  if (!e.data.preserveMuted) {
                    if (window.artInstance) { try { window.artInstance.muted = (vol === 0); } catch(err) {} }
                    v.muted = (vol === 0);
                  }
                  sendStatus();
                }
                break;
              case 'SET_MUTED': case 'setMuted':
                if (window.artInstance) { try { window.artInstance.muted = !!e.data.muted; } catch(err) {} }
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

      // <base> logo após <head> (antes de qualquer asset relativo do
      // upstream). URL NOSSA nunca relativa aqui dentro: a legenda é
      // absolutizada com __PI_OWN_ORIGIN__ e buscada via fetch->Blob
      // no handler SET_SUBTITLE_URL do shield (mesmo cuidado do
      // WatchPlayer) — /api/... relativo resolveria contra o host do
      // upstream e <track src> direto morre no default-src 'self'.
      const baseTag = `<base href="${htmlSourceOrigin}/">`;
      if (/<head[^>]*>/i.test(playerHtml)) {
        playerHtml = playerHtml.replace(/<head[^>]*>/i, (tag) => tag + baseTag + shieldScript);
      } else {
        playerHtml = baseTag + shieldScript + playerHtml;
      }

      playerHtml = playerHtml
        .replace(/<meta[^>]+http-equiv=["']?refresh["']?[^>]*>/gi, "")
        .replace(/<\/?(?:form|object|embed)[^>]*>/gi, "");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy",
        PROXY_HTML_SANDBOX_CSP + "; " +
        "default-src 'self' blob: https://playerflix.ink https://myembed.biz; " +
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://playerflix.ink https://myembed.biz; " +
        "style-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:; " +
        "media-src 'self' blob: https:; connect-src 'self' https:; font-src 'self' data: https:; " +
        "frame-src https:; object-src 'none'; form-action 'none'");
      return res.send(playerHtml);
    } catch (err: any) {
      console.error("[MyEmbed Stream Proxy Error]:", err);
      return res.status(500).send("Erro ao processar stream do MyEmbed.");
    }
  });
export default router;
