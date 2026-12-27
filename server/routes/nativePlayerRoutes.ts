/**
 * Bridge genérica de MP4 cru (/api/native-player): toca o arquivo num
 * <video> same-origin e emite eventos para a skin Netflix via postMessage.
 * Fica porque é genérica (MP4 direto de qualquer provedor) e URLs salvas
 * de Continuar Assistindo ainda podem apontar para ela.
 */
import { Router } from "express";
import { SCRUB_CAPTURE_SCRIPT } from "../services/scrubCaptureScript";
import { validateSafeUrl } from "../utils/helpers";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { ALLOWED_STREAMING_DOMAINS } from "../../src/data/streamingAllowlist";

const router = Router();

// Origens de mídia permitidas na CSP: a MESMA allowlist VOD da
// validação (+ CDNs conhecidas que validateSafeUrl aceita),
// p/ redirect de CDN homologado não morrer na CSP. Domínio banido
// que consta na allowlist por legado (superflixapi.top, videasy.to)
// fica FORA da CSP e é barrado antes, na validação.
const NATIVE_PLAYER_MEDIA_SRC = [
  "'self'",
  "blob:",
  ...ALLOWED_STREAMING_DOMAINS
    .filter((d) => !isServerBlacklisted(d))
    .flatMap((d) => [`https://${d}`, `https://*.${d}`]),
  "https://*.qzz.io",
  "https://*.akamaihd.net",
  "https://*.cloudfront.net",
  "https://*.fastly.net",
].join(" ");

// Página bridge genérica para tocar arquivos .mp4 cru e emitir eventos para a skin
router.get("/api/native-player", async (req, res) => {
  const videoUrl = req.query.url as string;
  if (!videoUrl || typeof videoUrl !== "string" || videoUrl.length > 4096) {
    return res.status(400).send("Missing url parameter");
  }
  let parsedVideoUrl: URL;
  try { parsedVideoUrl = new URL(videoUrl); } catch { return res.status(400).send("Invalid url parameter"); }
  // https em produção (http é mixed-content na página https e só
  // servia p/ downgrade); http só fora de produção (dev local).
  const protocolOk = parsedVideoUrl.protocol === "https:"
    || (parsedVideoUrl.protocol === "http:" && process.env.NODE_ENV !== "production");
  if (!protocolOk || parsedVideoUrl.username || parsedVideoUrl.password) {
    return res.status(400).send("Invalid url parameter");
  }
  // Allowlist + host privado/local (textual) + blacklist: antes
  // qualquer http(s) tocava aqui — inclusive provedor banido e host
  // de intranet a partir do navegador do cliente. URL salva de CDN
  // fora da allowlist passa a recusar (403) em vez de tocar. Sem
  // resolução DNS: quem busca a mídia é o navegador (não é SSRF do
  // servidor) e DNS de CDN homologado pode resolver p/ faixa
  // benchmark/CGNAT em alguns resolvedores, bloqueando fonte boa.
  if (isServerBlacklisted(parsedVideoUrl.hostname)) {
    return res.status(403).send("Blocked url parameter");
  }
  const validation = validateSafeUrl(videoUrl);
  if (!validation.valid) {
    return res.status(403).send("Blocked url parameter");
  }
  // JSON.stringify + escape de <: encodeURIComponent NÃO escapa apóstrofo
  // e a URL era injetada entre aspas simples (XSS same-origin).
  const encodedUrl = JSON.stringify(videoUrl).replace(/</g, "\\u003c");
  // t=<segundos> de retomada (mesmo contrato dos demais wrappers):
  // seek inicial sob o loader, antes de revelar/tocar audível.
  const initialTime = Math.max(0, Math.floor(Number(req.query.t) || 0));

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    * { margin:0; padding:0; box-sizing:border-box; } 
    html,body { width:100%; height:100%; background:#000; overflow:hidden; } 
    video { width:100%; height:100%; object-fit:contain; background:#000; outline:none; }
    #loader { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; background:#000; }
    .spinner { width: 50px; height: 50px; border: 4px solid rgba(255,255,255,0.1); border-left-color: #E50914; border-radius: 50%; animation: spin 1s linear infinite; }
    @keyframes spin { 100% { transform: rotate(360deg); } }
  </style>
</head>
<body>
  <div id="loader"><div class="spinner"></div></div>
  <video id="native-video" playsinline${initialTime > 2 ? "" : " autoplay"}></video>
  <script>
    var video = document.getElementById('native-video');
    var loader = document.getElementById('loader');

    function sendStatus() {
      if (!video) return;
      window.parent.postMessage({
        type: 'WATCHPLAY_STATUS',
        data: {
          currentTime: video.currentTime || 0,
          duration: video.duration || 0,
          paused: video.paused,
          muted: video.muted,
          volume: video.volume,
          buffered: video.buffered && video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1) : 0,
          buffering: (video.readyState < 2 && !(video.duration > 0) && !(video.currentTime > 0)) || (video.readyState < 3 && !video.paused),
          playbackRate: video.playbackRate || 1,
          readyState: video.readyState,
          videoWidth: video.videoWidth || 0,
          videoHeight: video.videoHeight || 0,
        }
      }, '*');
    }

    var initialTime = ${initialTime};
    var resumeSeekPending = initialTime > 2;
    /* Play de retomada (seeked/timeout, sem gesto fresco): catch cego
       engolia NotAllowedError e ficava pausado sem fallback/aviso. */
    function playOrMutedFallback() {
      video.play().then(sendStatus).catch(function(err){
        if (!err || err.name !== "NotAllowedError") { sendStatus(); return; }
        video.muted = true;
        video.play().then(function(){
          try { window.parent.postMessage({ type: 'WATCHPLAY_AUTOPLAY_MUTED' }, '*'); } catch(e){}
          sendStatus();
        }).catch(function(){ sendStatus(); });
      });
    }
    var resumePlayIntent = true; // PLAY durante o seek de retomada fica guardado pro seeked
    var _nativeInitDone = false;
    var _nativeStatusInterval = null;
    function initVideo(src) {
      // Re-init duplicaria todos os listeners (ended/status em dobro).
      if (_nativeInitDone) { video.src = src; return; }
      _nativeInitDone = true;
      video.src = src;
      video.addEventListener('play', sendStatus);
      video.addEventListener('pause', sendStatus);
      video.addEventListener('timeupdate', sendStatus);
      video.addEventListener('durationchange', sendStatus);
      video.addEventListener('volumechange', sendStatus);
      video.addEventListener('progress', sendStatus);
      video.addEventListener('seeking', sendStatus);
      video.addEventListener('seeked', function() {
        if (resumeSeekPending) {
          resumeSeekPending = false;
          loader.style.display = 'none';
          if (resumePlayIntent) playOrMutedFallback();
        }
        sendStatus();
      });
      video.addEventListener('waiting', sendStatus);
      video.addEventListener('canplay', sendStatus);
      video.addEventListener('playing', sendStatus);
      video.addEventListener('ratechange', sendStatus);
      video.addEventListener('ended', function() {
        sendStatus();
        window.parent.postMessage({ type: 'WATCHPLAY_VIDEO_ENDED' }, '*');
      });
      video.addEventListener('loadedmetadata', function() {
        if (resumeSeekPending) {
          try { video.pause(); } catch(e) {}
          try { video.currentTime = Math.min(initialTime, video.duration || initialTime); } catch(e) {}
          // Segurança: seeked que nunca vem não prende no loader.
          setTimeout(function() {
            if (!resumeSeekPending) return;
            resumeSeekPending = false;
            loader.style.display = 'none';
            if (resumePlayIntent) playOrMutedFallback();
          }, 3000);
        } else {
          loader.style.display = 'none';
        }
        sendStatus();
      });
      video.addEventListener('error', function() {
        // Offline não é fonte morta: buffer pode seguir e o flap de rede
        // não pode derrubar pro fallback. Se o erro persistir ao voltar
        // a rede, o handler online re-dispara e aí sim reporta.
        if (navigator.onLine === false) { window.__piNativeErrorWhileOffline = true; return; }
        window.parent.postMessage({ type: 'WATCHPLAY_ERROR', reason: 'native_src_error', playerFrameUrl: window.location.href }, '*');
      });
      window.addEventListener('online', function() {
        if (window.__piNativeErrorWhileOffline && video && video.error) {
          window.__piNativeErrorWhileOffline = false;
          try { video.dispatchEvent(new Event('error')); } catch(e) {}
        }
      });
      _nativeStatusInterval = setInterval(sendStatus, 1000);
      sendStatus();
    }

    var rawUrl = ${encodedUrl};
    window.__PI_SCRUB_SOURCE__ = { url: rawUrl, kind: /\\.m3u8(\\?|$)/i.test(rawUrl) ? 'hls' : 'mp4' };
    ${SCRUB_CAPTURE_SCRIPT}
    initVideo(rawUrl);
    window.addEventListener('message', function(e) {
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

      if (!video) return;
      var cmd = e.data;
      if (!cmd || !cmd.type) return;
      try {
        if (cmd.type === 'PLAY' || cmd.type === 'play') {
          if (resumeSeekPending) { resumePlayIntent = true; sendStatus(); return; }
          video.play().then(sendStatus).catch(function(err){
            if (!err || err.name !== "NotAllowedError") { sendStatus(); return; }
            video.muted = true;
            video.play().then(function(){
              try { window.parent.postMessage({ type: 'WATCHPLAY_AUTOPLAY_MUTED' }, '*'); } catch(e){}
              sendStatus();
            }).catch(function(){ sendStatus(); });
          });
        }
        else if (cmd.type === 'PAUSE' || cmd.type === 'pause') {
          resumePlayIntent = false;
          video.pause();
        }
        else if (cmd.type === 'TOGGLE_PLAY' || cmd.type === 'togglePlay') {
          if (resumeSeekPending) { resumePlayIntent = !resumePlayIntent; }
          else if (video.paused) { playOrMutedFallback(); } else { video.pause(); }
        }
        else if (cmd.type === 'SEEK' || cmd.type === 'seek' || cmd.type === 'SEEK_ABSOLUTE' || cmd.type === 'SEEK_RELATIVE') {
          var target = typeof cmd.time === 'number' ? cmd.time : cmd.targetTime;
          if (typeof target !== 'number' && typeof cmd.seconds === 'number') {
            var seekBase = video.readyState >= 1 ? (video.currentTime || 0) : (resumeSeekPending ? initialTime : (video.currentTime || 0));
            target = seekBase + cmd.seconds;
          }
          if (typeof target === 'number' && !isNaN(target)) {
            target = Math.max(0, Math.min(target, (video.duration || 99999)));
            /* Deferido: o loadedmetadata aplica initialTime — sem
               atualizar, o seek do usuário era sobrescrito. */
            if (cmd.resumePlay) resumePlayIntent = true;
            if (resumeSeekPending && video.readyState < 1) initialTime = target;
            else { video.currentTime = target; if (cmd.resumePlay && video.paused) playOrMutedFallback(); }
          }
        }
        else if (cmd.type === 'SKIP_INTRO') {
          var sec = Number(cmd.seconds) || 85;
          var introBase = video.readyState >= 1 ? (video.currentTime || 0) : (resumeSeekPending ? initialTime : (video.currentTime || 0));
          var introTarget = Math.max(0, Math.min(introBase + sec, (video.duration || 99999) - 5));
          if (resumeSeekPending && video.readyState < 1) initialTime = introTarget;
          else video.currentTime = introTarget;
        }
        else if (cmd.type === 'SET_PLAYBACK_RATE' || cmd.type === 'setPlaybackRate') {
          video.playbackRate = Number(cmd.rate) || 1;
        }
        else if (cmd.type === 'SET_VOLUME' && typeof cmd.volume === 'number') {
          video.volume = Math.max(0, Math.min(1, cmd.volume));
          if (!cmd.preserveMuted) video.muted = (cmd.volume === 0);
        }
        else if (cmd.type === 'setMuted' || cmd.type === 'SET_MUTED') {
          video.muted = !!cmd.muted;
        }
        else if (cmd.type === 'REQUEST_STATUS') {
          sendStatus();
        }
        else if (cmd.type === 'REQUEST_PLAYER_STATS') {
          if (typeof window.playerStats === 'function') window.playerStats();
        }
        sendStatus();
      } catch(err) {}
    });

    // ========================================================
    // TELEMETRIA DO PLAYER: DETECTOR DE ENGASGOS, BUFFER E FRAMES
    // ========================================================
    var stallStart = 0;
    var totalStalls = 0;
    var totalStallDuration = 0;

    function getBufferAhead() {
      if (!video || !video.buffered || video.buffered.length === 0) return 0;
      var cur = video.currentTime || 0;
      for (var i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= cur && cur <= video.buffered.end(i)) {
          return +(video.buffered.end(i) - cur).toFixed(2);
        }
      }
      return 0;
    }

    function getQualityStats() {
      if (video && typeof video.getVideoPlaybackQuality === 'function') {
        try {
          var q = video.getVideoPlaybackQuality();
          return {
            totalFrames: q.totalVideoFrames || 0,
            droppedFrames: q.droppedVideoFrames || 0,
            corruptedFrames: q.corruptedVideoFrames || 0
          };
        } catch(e) {}
      }
      return null;
    }

    function reportStall(reason) {
      if (!video || video.paused || video.ended) return;
      var now = Date.now();
      if (stallStart === 0) {
        stallStart = now;
        totalStalls++;
      }
      var duration = +((now - stallStart) / 1000).toFixed(2);
      var bufferSec = getBufferAhead();
      var q = getQualityStats();

      window.parent.postMessage({
        type: 'PLAYER_TELEMETRY_EVENT',
        event: 'stall',
        reason: reason,
        duration: duration,
        bufferAhead: bufferSec,
        currentTime: +(video.currentTime || 0).toFixed(1),
        src: video.currentSrc || video.src || '',
        videoWidth: video.videoWidth || 0,
        videoHeight: video.videoHeight || 0,
        networkState: video.networkState,
        readyState: video.readyState,
        quality: q,
        totalStalls: totalStalls
      }, '*');
    }

    function clearStall() {
      if (stallStart > 0) {
        var duration = +((Date.now() - stallStart) / 1000).toFixed(2);
        totalStallDuration += duration;
        window.parent.postMessage({
          type: 'PLAYER_TELEMETRY_EVENT',
          event: 'recovered',
          stallDuration: duration,
          bufferAhead: getBufferAhead(),
          currentTime: +(video.currentTime || 0).toFixed(1)
        }, '*');
        stallStart = 0;
      }
    }

    video.addEventListener('waiting', function() { reportStall('waiting (buffer esgotado)'); });
    video.addEventListener('stalled', function() { reportStall('stalled (CDN parou de responder dados)'); });
    video.addEventListener('playing', clearStall);
    video.addEventListener('canplay', clearStall);

    // Watchdog de congelamento de tela (detecta quando o vídeo trava sem evento waiting nativo)
    var lastCheckedTime = 0;
    var lastCheckWallTime = Date.now();
    var frozenTicks = 0;
    var freezeFatalSent = false;
    var _nativeFreezeInterval = setInterval(function() {
      // Aba oculta: currentTime pode congelar sem ser freeze — reancora
      // as baselines e não conta tick (mesmo contrato dos healers A/V).
      if (typeof document !== 'undefined' && document.hidden) {
        lastCheckedTime = video ? video.currentTime : 0;
        lastCheckWallTime = Date.now();
        frozenTicks = 0;
        return;
      }
      if (!video || video.paused || video.ended || video.seeking) {
        lastCheckedTime = video ? video.currentTime : 0;
        lastCheckWallTime = Date.now();
        frozenTicks = 0;
        freezeFatalSent = false;
        return;
      }
      var now = Date.now();
      var wallDelta = (now - lastCheckWallTime) / 1000;
      var timeDelta = (video.currentTime || 0) - lastCheckedTime;
      lastCheckedTime = video.currentTime || 0;
      lastCheckWallTime = now;

      // Freeze de verdade: relógio andou, vídeo não, MAS há buffer e
      // dados futuros — sem buffer é rebuffering (waiting), não freeze:
      // seek aqui abortaria os Range em andamento e mataria a fonte.
      if (wallDelta >= 0.7 && timeDelta < 0.05 && getBufferAhead() >= 0.8 && video.readyState >= 3) {
        frozenTicks++;
        if (frozenTicks >= 2) {
          reportStall('frame_freeze (áudio/vídeo congelado)');
        }
        if (frozenTicks === 3) {
          try {
            video.currentTime = Math.max(0, (video.currentTime || 0) + 0.01);
            video.play().catch(function(){});
          } catch(e){}
        } else if (frozenTicks === 6) {
          try {
            video.currentTime = Math.max(0, (video.currentTime || 0) - 0.2);
            video.play().catch(function(){});
          } catch(e){}
        } else if (frozenTicks >= 10 && !freezeFatalSent && navigator.onLine !== false) {
          freezeFatalSent = true;
          try {
            window.parent.postMessage({ type: 'WATCHPLAY_ERROR', reason: 'frame_freeze_unrecoverable', playerFrameUrl: window.location.href }, '*');
          } catch(e){}
        }
      } else {
        if (frozenTicks >= 2) clearStall();
        frozenTicks = 0;
        freezeFatalSent = false;
      }
    }, 1000);

    window.addEventListener('pagehide', function() {
      clearInterval(_nativeStatusInterval);
      clearInterval(_nativeFreezeInterval);
    });

    // Comando sob demanda no console: window.playerStats()
    window.playerStats = function() {
      var q = getQualityStats();
      var stats = {
        'Tempo Atual': +(video.currentTime || 0).toFixed(2) + 's',
        'Duração': +(video.duration || 0).toFixed(2) + 's',
        'Pausado': video.paused,
        'Buffer à Frente': getBufferAhead() + 's',
        'Resolução': (video.videoWidth || 0) + 'x' + (video.videoHeight || 0),
        'Estado de Rede': ['EMPTY (0)', 'IDLE (1)', 'LOADING (2)', 'NO_SOURCE (3)'][video.networkState] || video.networkState,
        'Ready State': ['HAVE_NOTHING (0)', 'HAVE_METADATA (1)', 'HAVE_CURRENT_DATA (2)', 'HAVE_FUTURE_DATA (3)', 'HAVE_ENOUGH_DATA (4)'][video.readyState] || video.readyState,
        'Engasgos Detectados': totalStalls,
        'Tempo Total Travado': +(totalStallDuration).toFixed(2) + 's',
        'Perda de Quadros': q ? (q.droppedFrames + ' drops / ' + q.totalFrames + ' frames total (' + (q.totalFrames ? ((q.droppedFrames / q.totalFrames) * 100).toFixed(2) : 0) + '%)') : 'N/A',
        'URL da Fonte CDN': video.currentSrc || video.src
      };
      console.log('%c[Player Telemetria] 📊 RELATÓRIO DO STREAMING', 'background:#1e293b;color:#38bdf8;font-weight:bold;padding:4px 8px;border-radius:4px;');
      console.table(stats);
      return stats;
    };
  </script>
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // CSP própria (o helmet de /api/* desliga CSP p/ players de
  // terceiro): aqui o HTML é nosso — inline mínimo, mídia/conexão
  // só self + origem validada + allowlist, nada de frame/form/base.
  res.setHeader("Content-Security-Policy",
    "default-src 'self'; "
    + "script-src 'unsafe-inline'; "
    + "style-src 'unsafe-inline'; "
    + `media-src ${NATIVE_PLAYER_MEDIA_SRC} ${parsedVideoUrl.origin}; `
    + `connect-src 'self' ${parsedVideoUrl.origin}; `
    + "img-src 'self' data: blob:; "
    + "object-src 'none'; frame-src 'none'; frame-ancestors 'self'; "
    + "base-uri 'none'; form-action 'none'");
  return res.send(html);
});


export default router;
