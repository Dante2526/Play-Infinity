import { Router } from "express";
import fs from "fs";
import path from "path";
import { ARTPLAYER_VOLUME_FIX_SNIPPET, buildPlayerAudioNormalizerScript } from "../utils/playerAudioBoost";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { signProxyUrl } from "../utils/helpers";
import { loadNixplayCatalog, resolveNixplaySeriesId } from "../services/nixplayCatalog";

// Extraído de videoScrapers.ts (Fase 3 da refatoração, sem mudança de
// comportamento): handler movido verbatim, incluindo arquivo de blocks
// em disco e acessos ao Firestore.
const router = Router();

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
export default router;
