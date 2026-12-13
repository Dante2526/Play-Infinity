const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const vm = require('node:vm');

// Prévia scrub com frame REAL via captura client-side nos wrappers
// same-origin: script compartilhado (DOM/Hls fake), protocolo,
// cache/fila/timeout, validação no pai e cobertura por servidor.
// WatchPlay e fallback VIP terceiro ficam fora (canvas tainted).

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

async function bundle(entry) {
  const build = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  return build.outputFiles[0].text;
}

function loadModule(code) {
  const exportsObj = {};
  const mod = { exports: exportsObj };
  vm.runInNewContext(code, { module: mod, exports: exportsObj, console });
  return mod.exports;
}

const CAPTURE = bundle('server/services/scrubCaptureScript.ts').then(loadModule);
const PARENT = bundle('src/components/player/scrubThumbnails.ts').then(loadModule);

const SMALL_JPEG = 'data:image/jpeg;base64,' + 'A'.repeat(400);

// Harness do iframe: window/document/Hls fake + timers manuais.
async function makeIframe({ source, canvasBehavior = 'ok', withHls = true } = {}) {
  const { SCRUB_CAPTURE_SCRIPT } = await CAPTURE;
  const replies = [];
  const videos = [];
  const hlsInstances = [];
  const timers = new Map();
  let timerSeq = 0;
  let messageHandler = null;

  const body = {
    children: [],
    appendChild(el) { el.parentNode = body; body.children.push(el); },
    removeChild(el) {
      el.parentNode = null;
      body.children = body.children.filter((c) => c !== el);
    },
  };

  function makeVideo() {
    const video = {
      style: {},
      muted: false,
      volume: 1,
      playsInline: false,
      preload: '',
      duration: NaN,
      currentTime: 0,
      readyState: 0,
      videoWidth: 0,
      videoHeight: 0,
      parentNode: null,
      src: '',
      attrs: {},
      removedSrc: false,
      paused: true,
      setAttribute(k, v) { video.attrs[k] = v; },
      removeAttribute(k) { if (k === 'src') { video.removedSrc = true; video.src = ''; } },
      load() {},
      pause() { video.paused = true; },
      play() { video.paused = false; return Promise.resolve(); },
      canPlayType() { return ''; },
    };
    videos.push(video);
    return video;
  }

  function makeCanvas() {
    return {
      width: 0,
      height: 0,
      getContext() { return { drawImage() {} }; },
      toDataURL() {
        if (canvasBehavior === 'tainted') throw new Error('SecurityError: tainted');
        if (canvasBehavior === 'huge') return 'data:image/jpeg;base64,' + 'A'.repeat(300000);
        return SMALL_JPEG;
      },
    };
  }

  class FakeHls {
    constructor(config) {
      this.config = config;
      this.handlers = {};
      this.destroyed = false;
      hlsInstances.push(this);
    }
    static isSupported() { return true; }
    on(event, cb) { this.handlers[event] = cb; }
    loadSource(url) { this.loadedUrl = url; }
    attachMedia(video) { this.attachedVideo = video; }
    destroy() { this.destroyed = true; }
  }
  FakeHls.Events = { ERROR: 'hlsError' };

  const parent = {
    postMessage(msg) { replies.push(msg); },
  };
  const window = {
    parent,
    location: { href: 'https://play-infinity.stream/api/wrapper', origin: 'https://play-infinity.stream' },
    addEventListener(type, cb) { if (type === 'message') messageHandler = cb; },
    __PI_SCRUB_SOURCE__: source,
  };
  if (withHls) window.Hls = FakeHls;

  const ctx = {
    window,
    document: {
      body,
      createElement(tag) { return tag === 'canvas' ? makeCanvas() : makeVideo(); },
    },
    URL,
    console,
    requestAnimationFrame(cb) { cb(); },
    setTimeout(cb, ms) {
      timerSeq += 1;
      timers.set(timerSeq, { cb, ms });
      return timerSeq;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.runInNewContext(SCRUB_CAPTURE_SCRIPT, ctx);

  return {
    replies,
    videos,
    hlsInstances,
    body,
    window,
    request(bucket, requestId, fromParent = true) {
      messageHandler({
        source: fromParent ? parent : {},
        data: { type: 'REQUEST_SCRUB_THUMBNAIL', bucket, time: bucket * 10 + 5, requestId },
      });
    },
    fireTimer(ms) {
      for (const [id, t] of [...timers]) {
        if (t.ms === ms) { timers.delete(id); t.cb(); return true; }
      }
      return false;
    },
    // Simula metadata + seek concluído no vídeo oculto mais recente.
    completeCapture(duration = 600) {
      const video = videos[videos.length - 1];
      video.duration = duration;
      video.videoWidth = 640;
      video.videoHeight = 360;
      video.readyState = 2;
      video.onloadedmetadata();
      video.onseeked();
      return video;
    },
  };
}

test('script de captura: protocolo presente, sem </script> embutido', async () => {
  const { SCRUB_CAPTURE_SCRIPT, SCRUB_BUCKET_SECONDS } = await CAPTURE;
  assert.equal(SCRUB_BUCKET_SECONDS, 10);
  assert.ok(SCRUB_CAPTURE_SCRIPT.includes('REQUEST_SCRUB_THUMBNAIL'));
  assert.ok(SCRUB_CAPTURE_SCRIPT.includes('SCRUB_THUMBNAIL'));
  assert.ok(SCRUB_CAPTURE_SCRIPT.includes('__PI_SCRUB_SOURCE__'));
  assert.ok(!SCRUB_CAPTURE_SCRIPT.includes('</script'));
  assert.ok(!SCRUB_CAPTURE_SCRIPT.includes('${'));
});

test('MP4 same-origin: captura no centro do bucket, reply ok e cleanup total', async () => {
  const env = await makeIframe({ source: { url: '/api/md-proxy?url=x', kind: 'mp4' } });
  env.request(6, 'r1');
  assert.equal(env.videos.length, 1);
  const video = env.videos[0];
  // Marcador __pi_scrub=1: proxy não penaliza/pina a cópia principal
  // por stall/abort desta captura descartável.
  assert.equal(video.src, 'https://play-infinity.stream/api/md-proxy?url=x&__pi_scrub=1');
  assert.equal(video.muted, true);
  assert.equal(video.volume, 0);
  env.completeCapture();
  assert.equal(video.currentTime, 65); // centro do bucket 6 (60-70s)
  assert.equal(env.replies.length, 1);
  assert.deepEqual(
    { ...env.replies[0] },
    { type: 'SCRUB_THUMBNAIL', bucket: 6, requestId: 'r1', ok: true, dataUrl: SMALL_JPEG },
  );
  // Cleanup: fora do DOM, src removido, pausado.
  assert.equal(video.parentNode, null);
  assert.equal(env.body.children.length, 0);
  assert.equal(video.removedSrc, true);
  assert.equal(video.paused, true);
});

test('cache por bucket no iframe: segundo pedido não captura de novo', async () => {
  const env = await makeIframe({ source: { url: '/api/streamtape-stream?x=1', kind: 'mp4' } });
  env.request(3, 'a');
  env.completeCapture();
  env.request(3, 'b');
  assert.equal(env.videos.length, 1);
  assert.equal(env.replies.length, 2);
  assert.equal(env.replies[1].requestId, 'b');
  assert.equal(env.replies[1].ok, true);
});

test('cache é por fonte: frame não vaza pra outra cópia/episódio', async () => {
  const env = await makeIframe({ source: { url: '/api/md-proxy?url=a', kind: 'mp4' } });
  env.request(3, 'a1');
  // Fonte troca DURANTE a captura: o frame é da fonte A e só pode
  // entrar no cache sob a chave de A, nunca sob a de B.
  env.window.__PI_SCRUB_SOURCE__ = { url: '/api/md-proxy?url=b', kind: 'mp4' };
  env.completeCapture();
  assert.equal(env.replies[0].ok, true);
  // Mesmo bucket na fonte B: sem hit (captura de novo).
  env.request(3, 'b1');
  assert.equal(env.videos.length, 2);
  env.completeCapture();
  // De volta à fonte A: hit do frame original, sem capturar.
  env.window.__PI_SCRUB_SOURCE__ = { url: '/api/md-proxy?url=a', kind: 'mp4' };
  env.request(3, 'a2');
  assert.equal(env.videos.length, 2);
  assert.equal(env.replies[2].requestId, 'a2');
  assert.equal(env.replies[2].ok, true);
});

test('fila só do último: pedido substituído é descartado em silêncio', async () => {
  const env = await makeIframe({ source: { url: '/api/saimo-stream?prefer=mp4', kind: 'mp4' } });
  env.request(1, 'r1'); // captura
  env.request(2, 'r2'); // fila
  env.request(3, 'r3'); // substitui r2
  env.completeCapture(); // termina r1 -> começa r3
  assert.equal(env.videos.length, 2);
  env.completeCapture();
  assert.deepEqual(env.replies.map((r) => r.requestId), ['r1', 'r3']);
  assert.ok(env.replies.every((r) => r.ok));
});

test('fonte cross-origin/blob/ausente: ok=false sem criar vídeo', async () => {
  for (const source of [
    { url: 'https://cdn.exemplo.com/video.mp4', kind: 'mp4' },
    { url: 'blob:https://play-infinity.stream/abc', kind: 'mp4' },
    undefined,
  ]) {
    const env = await makeIframe({ source });
    env.request(0, 'x');
    assert.equal(env.videos.length, 0);
    assert.equal(env.replies.length, 1);
    assert.equal(env.replies[0].ok, false);
    assert.equal(env.replies[0].dataUrl, undefined);
  }
});

test('mensagem que não vem do pai é ignorada', async () => {
  const env = await makeIframe({ source: { url: '/api/md-proxy?url=x', kind: 'mp4' } });
  env.request(1, 'evil', false);
  assert.equal(env.videos.length, 0);
  assert.equal(env.replies.length, 0);
});

test('canvas tainted ou dataURL acima do teto: ok=false silencioso', async () => {
  for (const canvasBehavior of ['tainted', 'huge']) {
    const env = await makeIframe({
      source: { url: '/api/anidigital-stream?u=x', kind: 'hls' },
      canvasBehavior,
    });
    env.request(2, 't');
    env.completeCapture();
    assert.equal(env.replies.length, 1);
    assert.equal(env.replies[0].ok, false);
  }
});

test('HLS: segundo Hls leve (startLevel 0, buffer curto, startPosition no bucket)', async () => {
  const env = await makeIframe({ source: { url: '/api/byse-stream?ticket=x', kind: 'hls' } });
  env.request(12, 'h1');
  assert.equal(env.hlsInstances.length, 1);
  const hls = env.hlsInstances[0];
  assert.equal(hls.config.startLevel, 0);
  assert.ok(hls.config.maxBufferLength <= 8);
  assert.equal(hls.config.startPosition, 125);
  assert.equal(hls.loadedUrl, 'https://play-infinity.stream/api/byse-stream?ticket=x&__pi_scrub=1');
  env.completeCapture();
  assert.equal(env.replies[0].ok, true);
  assert.equal(hls.destroyed, true); // cleanup do Hls oculto
});

test('HLS fatal e timeout: ok=false com cleanup', async () => {
  const env = await makeIframe({ source: { url: '/api/streamberry-hls?u=x', kind: 'hls' } });
  env.request(1, 'f1');
  const hls = env.hlsInstances[0];
  hls.handlers.hlsError(null, { fatal: true, details: 'manifestLoadError' });
  assert.equal(env.replies[0].ok, false);
  assert.equal(hls.destroyed, true);
  assert.equal(env.body.children.length, 0);

  const env2 = await makeIframe({ source: { url: '/api/md-proxy?url=x', kind: 'mp4' } });
  env2.request(1, 't1');
  assert.equal(env2.fireTimer(4000), true);
  assert.equal(env2.replies[0].ok, false);
  assert.equal(env2.body.children.length, 0);
});

test('clamp pela duração: último bucket não passa do fim', async () => {
  const env = await makeIframe({ source: { url: '/api/md-proxy?url=x', kind: 'mp4' } });
  env.request(60, 'end'); // centro 605s, duração 602s
  const video = env.completeCapture(602);
  assert.equal(video.currentTime, 601.5);
  assert.equal(env.replies[0].ok, true);
});

test('pai: bucket, validação de resposta e economia de rede', async () => {
  const p = await PARENT;
  assert.equal(p.scrubBucketForTime(0), 0);
  assert.equal(p.scrubBucketForTime(65), 6);
  assert.equal(p.scrubBucketForTime(-1), null);
  assert.equal(p.scrubBucketForTime(NaN), null);
  assert.equal(p.scrubBucketCenterTime(6), 65);

  const issued = new Map([['r1', 6]]);
  const ok = p.validateScrubThumbnailResponse(
    { type: 'SCRUB_THUMBNAIL', bucket: 6, requestId: 'r1', ok: true, dataUrl: SMALL_JPEG },
    issued,
  );
  assert.equal(ok.ok, true);
  // requestId desconhecido / bucket divergente / dataUrl inválido
  assert.equal(p.validateScrubThumbnailResponse(
    { type: 'SCRUB_THUMBNAIL', bucket: 6, requestId: 'zz', ok: true, dataUrl: SMALL_JPEG }, issued), null);
  assert.equal(p.validateScrubThumbnailResponse(
    { type: 'SCRUB_THUMBNAIL', bucket: 7, requestId: 'r1', ok: true, dataUrl: SMALL_JPEG }, issued), null);
  assert.equal(p.validateScrubThumbnailResponse(
    { type: 'SCRUB_THUMBNAIL', bucket: 6, requestId: 'r1', ok: true, dataUrl: 'https://x/y.jpg' }, issued), null);
  assert.equal(p.validateScrubThumbnailResponse(
    { type: 'SCRUB_THUMBNAIL', bucket: 6, requestId: 'r1', ok: true, dataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(300000) }, issued), null);
  assert.equal(p.validateScrubThumbnailResponse(
    { type: 'SCRUB_THUMBNAIL', bucket: 6, requestId: 'r1', ok: true, dataUrl: 'data:image/png;base64,' + 'A'.repeat(400) }, issued), null);
  const failed = p.validateScrubThumbnailResponse(
    { type: 'SCRUB_THUMBNAIL', bucket: 6, requestId: 'r1', ok: false }, issued);
  assert.deepEqual({ ...failed }, { bucket: 6, requestId: 'r1', ok: false });

  assert.equal(p.shouldRequestScrubThumbnail(null), true);
  assert.equal(p.shouldRequestScrubThumbnail({ saveData: true, effectiveType: '4g' }), false);
  assert.equal(p.shouldRequestScrubThumbnail({ effectiveType: '2g' }), false);
  assert.equal(p.shouldRequestScrubThumbnail({ effectiveType: 'slow-2g' }), false);
  assert.equal(p.shouldRequestScrubThumbnail({ effectiveType: '4g' }), true);

  // Prioridade: real vence; sem real, ilustrativo rotulado.
  assert.deepEqual({ ...p.resolveScrubPreview(SMALL_JPEG, 'https://tmdb/still.jpg') },
    { url: SMALL_JPEG, isIllustrative: false });
  assert.deepEqual({ ...p.resolveScrubPreview(null, 'https://tmdb/still.jpg') },
    { url: 'https://tmdb/still.jpg', isIllustrative: true });
  assert.deepEqual({ ...p.resolveScrubPreview(null, null) },
    { url: null, isIllustrative: true });
});

test('cobertura: wrappers same-origin injetam; WatchPlay/fallback fora', () => {
  const withCapture = [
    'server/routes/saimoRoutes.ts',
    'server/services/streamberryResolver.ts', // Vidara/Lulu
    'server/services/anidigitalResolver.ts',
    'server/routes/streamtapeRoutes.ts',
    'server/routes/mixdrop.ts',
    'server/services/byse/core.ts',
    'server/routes/myembedRoutes.ts', // VIP direto
    'server/routes/animeStreamRoutes.ts',
    'server/routes/nativePlayerRoutes.ts',
  ];
  for (const file of withCapture) {
    const src = read(file);
    assert.ok(src.includes('SCRUB_CAPTURE_SCRIPT'), file);
    assert.ok(src.includes('__PI_SCRUB_SOURCE__'), file);
  }
  // Anime: dois wrappers HLS same-origin (vixsrc + direct); blogger fora.
  assert.equal(read('server/routes/animeStreamRoutes.ts').split('${SCRUB_CAPTURE_SCRIPT}').length - 1, 2);
  // VIP: só o wrapper direto; o fallback em iframe terceiro não injeta.
  assert.equal(read('server/routes/myembedRoutes.ts').split('${SCRUB_CAPTURE_SCRIPT}').length - 1, 1);
  // Saimo: fonte atualiza nos swaps de prefer; Byse: na renovação.
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.ok(saimo.includes('swapPrefer(streamUrl, "mp4"); window.__PI_SCRUB_SOURCE__'));
  assert.ok(saimo.includes('swapPrefer(streamUrl, "hls"); window.__PI_SCRUB_SOURCE__'));
  assert.ok(read('server/routes/byseRoutes.ts').includes("window.__PI_SCRUB_SOURCE__={url:streamUrl,kind:'hls'}"));
  // Fora de propósito: WatchPlay (CDN cross-origin) e embed sanitizado.
  for (const file of ['server/routes/watchplayerRoutes.ts', 'server/services/embedPlayerProxy.ts']) {
    assert.ok(!read(file).includes('SCRUB_CAPTURE_SCRIPT'), file);
  }
});

test('pai/skin: dwell, origem validada, prioridade do frame real', () => {
  const hook = read('src/hooks/useScrubThumbnails.ts');
  assert.ok(hook.includes('event.source !== frameWindow'));
  assert.ok(hook.includes('SCRUB_DWELL_MS'));
  assert.ok(hook.includes('validateScrubThumbnailResponse'));
  assert.ok(hook.includes('identityKey')); // reset troca título/servidor
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.ok(skin.includes('useScrubThumbnails'));
  assert.ok(skin.includes('resolveScrubPreview(realThumbnail, previewThumbnail)'));
  assert.ok(skin.includes('"Frame real"'));
  assert.ok(skin.includes('activeServerKey !== "srv_watchplay"'));
  assert.ok(skin.includes('isIllustrative={scrubPreview.isIllustrative}'));
});
