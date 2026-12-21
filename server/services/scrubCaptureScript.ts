/**
 * Captura client-side de frame REAL p/ prévia do scrub (timeline).
 *
 * Injetado (JS puro, sem tags) dentro do <script> dos wrappers
 * same-origin de VOD. O wrapper expõe a fonte atual de forma explícita:
 *
 *   window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "hls" | "mp4" };
 *
 * atualizado sempre que streamUrl troca (prefer/fallback/renovação).
 * A URL nunca vai ao pai: a captura roda aqui dentro, num <video>
 * oculto e descartável, e só um dataURL JPEG pequeno volta por
 * postMessage. Protocolo:
 *
 *   pai    -> { type: "REQUEST_SCRUB_THUMBNAIL", bucket, time, requestId }
 *   iframe -> { type: "SCRUB_THUMBNAIL", bucket, requestId, ok, dataUrl? }
 *
 * Bucket de 10s; extrai no centro do bucket (clamp pela duração).
 * Regras de contenção (nunca afetar o playback principal):
 * - 1 captura por vez; fila guarda só o último pedido (o substituído
 *   é descartado em silêncio — o pai expira o requestId dele).
 * - Timeout ~4s por captura; cleanup total do vídeo/Hls oculto.
 * - Fonte precisa ser same-origin (http/https): cross-origin/blob/
 *   ausente => ok=false silencioso. MSE do principal nunca é lido
 *   (currentSrc blob não serve); usa a fonte exposta.
 * - Canvas 320px JPEG ~0.7 com teto de tamanho; canvas tainted
 *   (ex.: HLS nativo Safari com segmentos cross-origin) => ok=false.
 * - Nunca seek/play no vídeo principal; o oculto é muted/playsInline.
 *
 * Fora de propósito: WatchPlay (mídia CDN cross-origin, canvas
 * tainted) e fallback VIP em iframe de terceiro — sem este script,
 * o pai mantém o fallback TMDB rotulado como ilustrativo.
 */

export const SCRUB_BUCKET_SECONDS = 10;
export const SCRUB_CAPTURE_TIMEOUT_MS = 4000;
export const SCRUB_MAX_DATA_URL_LENGTH = 180000;

export const SCRUB_CAPTURE_SCRIPT = `
(function initPlayInfinityScrubCapture() {
  try {
    if (typeof window === "undefined" || window.__PI_SCRUB_CAPTURE__) return;
    window.__PI_SCRUB_CAPTURE__ = true;

    var BUCKET_SECONDS = ${SCRUB_BUCKET_SECONDS};
    var TIMEOUT_MS = ${SCRUB_CAPTURE_TIMEOUT_MS};
    var MAX_DATA_URL_LENGTH = ${SCRUB_MAX_DATA_URL_LENGTH};
    var MAX_CACHE_ENTRIES = 60;

    var cache = {};
    var cacheOrder = [];
    var busy = false;
    var pending = null;

    function reply(req, ok, dataUrl) {
      try {
        var msg = {
          type: "SCRUB_THUMBNAIL",
          bucket: req.bucket,
          requestId: req.requestId,
          ok: !!ok
        };
        if (ok && dataUrl) msg.dataUrl = dataUrl;
        window.parent.postMessage(msg, "*");
      } catch (e) {}
    }

    // Chave inclui a identidade da fonte: trocar de cópia/encode/
    // episódio no mesmo iframe não pode servir frame da fonte anterior.
    function cacheKey(bucket) {
      var src = currentSource();
      return (src ? src.kind + "|" + src.url : "none") + "|" + bucket;
    }
    // A chave é a da fonte do INÍCIO da captura (calculada no pump,
    // síncrono com a leitura da fonte em capture): se a fonte trocar
    // durante a captura, o frame antigo não entra sob a chave nova.
    function cachePut(key, dataUrl) {
      if (!cache[key]) cacheOrder.push(key);
      cache[key] = dataUrl;
      while (cacheOrder.length > MAX_CACHE_ENTRIES) {
        delete cache[cacheOrder.shift()];
      }
    }

    // Só fonte same-origin explícita do wrapper. Qualquer outra coisa
    // (cross-origin, blob: do MSE principal, data:) recusa em silêncio.
    function currentSource() {
      var s = window.__PI_SCRUB_SOURCE__;
      if (!s || typeof s.url !== "string" || !s.url) return null;
      try {
        var u = new URL(s.url, window.location.href);
        if (u.origin !== (window.__PI_OWN_ORIGIN__ || window.location.origin)) return null;
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        // Marcador de scrub: proxies não penalizam/pinam a cópia
        // principal por stall/abort desta captura descartável.
        u.searchParams.set("__pi_scrub", "1");
        return { url: u.href, kind: s.kind === "hls" ? "hls" : "mp4" };
      } catch (e) {
        return null;
      }
    }

    function capture(req, done) {
      var src = currentSource();
      if (!src || !document.body) { done(false); return; }

      // Centro do bucket; clamp final quando a duração for conhecida.
      var target = req.bucket * BUCKET_SECONDS + BUCKET_SECONDS / 2;
      var finished = false;
      var hls = null;
      var video = document.createElement("video");
      video.muted = true;
      video.volume = 0;
      video.playsInline = true;
      video.setAttribute("playsinline", "");
      video.setAttribute("webkit-playsinline", "");
      video.preload = "auto";
      video.style.cssText =
        "position:fixed;left:-9999px;top:0;width:320px;height:180px;" +
        "opacity:0;pointer-events:none;";
      document.body.appendChild(video);

      var timer = setTimeout(function () { finish(false); }, TIMEOUT_MS);
      var drawTimer = null;
      var kickTimer = setTimeout(function () {
        if (!seekIssued) tryMutedPlay();
      }, 800);

      function cleanup() {
        clearTimeout(timer);
        clearTimeout(kickTimer);
        if (drawTimer) clearTimeout(drawTimer);
        video.onloadedmetadata = null;
        video.onseeked = null;
        video.oncanplay = null;
        video.onerror = null;
        if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
        try { video.pause(); } catch (e) {}
        try { video.removeAttribute("src"); video.load(); } catch (e) {}
        try { if (video.parentNode) video.parentNode.removeChild(video); } catch (e) {}
      }

      function finish(ok, dataUrl) {
        if (finished) return;
        finished = true;
        cleanup();
        done(ok, dataUrl);
      }

      function draw() {
        if (finished) return;
        try {
          var vw = video.videoWidth || 0;
          var vh = video.videoHeight || 0;
          if (!vw || !vh || video.readyState < 2) { finish(false); return; }
          try { video.pause(); } catch (e) {}
          var canvas = document.createElement("canvas");
          var widths = [320, 240];
          var qualities = [0.7, 0.55];
          for (var i = 0; i < widths.length; i++) {
            canvas.width = widths[i];
            canvas.height = Math.max(1, Math.min(320, Math.round(widths[i] * vh / vw)));
            var ctx = canvas.getContext("2d");
            if (!ctx) { finish(false); return; }
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            // toDataURL lança se o canvas estiver tainted (cross-origin).
            var dataUrl = canvas.toDataURL("image/jpeg", qualities[i]);
            if (
              typeof dataUrl === "string" &&
              dataUrl.indexOf("data:image/jpeg;base64,") === 0 &&
              dataUrl.length <= MAX_DATA_URL_LENGTH
            ) {
              finish(true, dataUrl);
              return;
            }
          }
          finish(false);
        } catch (e) {
          finish(false);
        }
      }

      var drawScheduled = false;
      function scheduleDraw() {
        if (finished || drawScheduled) return;
        drawScheduled = true;
        // Um frame p/ o decoder apresentar o seek; fallback por timer
        // (rAF pode não disparar com a página oculta).
        var fired = false;
        var go = function () { if (!fired) { fired = true; draw(); } };
        drawTimer = setTimeout(go, 250);
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(go);
      }

      var seekIssued = false;
      function seekToTarget() {
        if (finished || seekIssued) return;
        seekIssued = true;
        var dur = Number(video.duration);
        var t = target;
        if (isFinite(dur) && dur > 0) t = Math.min(t, Math.max(0, dur - 0.5));
        t = Math.max(0, t);
        try {
          if (Math.abs((video.currentTime || 0) - t) < 0.25 && video.readyState >= 2) {
            scheduleDraw();
            return;
          }
          video.currentTime = t;
          // Play mudo pós-seek ajuda o decoder a apresentar o frame;
          // antes do seek só baixaria o início do arquivo à toa.
          tryMutedPlay();
        } catch (e) {
          finish(false);
        }
      }

      video.onloadedmetadata = seekToTarget;
      video.onseeked = function () {
        if (video.readyState >= 2) scheduleDraw();
        // readyState < 2: espera o canplay abaixo.
      };
      video.oncanplay = function () {
        if (seekIssued && video.readyState >= 2) scheduleDraw();
      };
      video.onerror = function () {
        // Com hls.js acoplado, erros de mídia são do Hls (fatal abaixo);
        // o elemento pode emitir error transitório do MSE.
        if (!hls) finish(false);
      };

      // Play mudo ajuda o decoder (iOS) a apresentar o frame do seek;
      // pausado no draw/cleanup. Nunca desmuta.
      function tryMutedPlay() {
        try {
          var p = video.play();
          if (p && typeof p.catch === "function") p.catch(function () {});
        } catch (e) {}
      }

      try {
        if (src.kind === "hls") {
          if (window.Hls && typeof window.Hls.isSupported === "function" && window.Hls.isSupported()) {
            hls = new window.Hls({
              enableWorker: true,
              // Leve: menor rendition primeiro, buffer curto, sem
              // pré-busca além do frame pedido.
              startLevel: 0,
              capLevelToPlayerSize: true,
              testBandwidth: false,
              abrEwmaDefaultEstimate: 800000,
              startPosition: target,
              maxBufferLength: 8,
              maxMaxBufferLength: 12,
              backBufferLength: 0,
              maxBufferSize: 8 * 1000 * 1000,
              manifestLoadingTimeOut: 3500,
              levelLoadingTimeOut: 3500,
              fragLoadingTimeOut: 3500,
              manifestLoadingMaxRetry: 0,
              levelLoadingMaxRetry: 0,
              fragLoadingMaxRetry: 0
            });
            hls.on(window.Hls.Events.ERROR, function (event, data) {
              if (data && data.fatal) finish(false);
            });
            hls.loadSource(src.url);
            hls.attachMedia(video);
          } else if (video.canPlayType && video.canPlayType("application/vnd.apple.mpegurl")) {
            // Safari HLS nativo. Segmentos cross-origin => canvas
            // tainted => ok=false no draw, sem afetar o principal.
            video.src = src.url;
            video.load();
          } else {
            finish(false);
          }
        } else {
          // MP4 via proxy same-origin (Range): seek baixa só a janela
          // do bucket, não o arquivo inteiro.
          video.src = src.url;
          video.load();
        }
      } catch (e) {
        finish(false);
      }
    }

    function pump() {
      if (busy || !pending) return;
      var req = pending;
      pending = null;
      var key = cacheKey(req.bucket);
      var hit = cache[key];
      if (hit) { reply(req, true, hit); pump(); return; }
      busy = true;
      capture(req, function (ok, dataUrl) {
        busy = false;
        if (ok && dataUrl) cachePut(key, dataUrl);
        reply(req, ok, dataUrl);
        pump();
      });
    }

    window.addEventListener("message", function (event) {
      try {
        if (event.source !== window.parent || !event.data) return;
        var d = event.data;
        if (d.type !== "REQUEST_SCRUB_THUMBNAIL") return;
        var bucket = Number(d.bucket);
        if (!isFinite(bucket) || bucket < 0 || Math.floor(bucket) !== bucket) return;
        if (typeof d.requestId !== "string" || !d.requestId || d.requestId.length > 64) return;
        var req = { bucket: bucket, requestId: d.requestId };
        var hit = cache[cacheKey(bucket)];
        if (hit) { reply(req, true, hit); return; }
        // Fila só do último pedido: substitui o pendente (descartado
        // em silêncio) sem interromper a captura em andamento.
        pending = req;
        pump();
      } catch (e) {}
    });
  } catch (e) {}
})();
`.trim();
