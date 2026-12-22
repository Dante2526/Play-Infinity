/**
 * Bateria externa v1.5.111, itens 1 e 3 (Live):
 * 1) Teardown Shaka: resetLiveDashPlayer chamava .reset() (dash.js,
 *    inexistente no Shaka), engolia o TypeError e apagava _dashPlayer
 *    vazando MediaSource/ClearKey; dispose fire-and-forget não
 *    encadeava o próximo attach no mesmo <video>.
 * 3) Timers do waiting (debounce/recovery 4s/stall 35s) só eram
 *    desarmados no 'playing': retomada via timeupdate/canplay sem
 *    novo 'playing' sofria startLoad e reload forçado tocando normal.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');
const modal = read('src/components/LivePlayerModal.tsx');

async function loadEngine() {
  const output = await esbuild.build({
    stdin: {
      contents: "export { startLiveDashEngine, resetLiveDashPlayer, pendingLiveDashDestroy, DASH_DESTROY_TIMEOUT_MS } from './src/services/liveDashEngine.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-bateria-v15111-liveDashEngine.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function fakeVideo() {
  const listeners = new Map();
  return {
    paused: false, muted: false, volume: 1, currentTime: 0, readyState: 4, listeners,
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
    play() { return Promise.resolve(); },
  };
}

function makeOptions(video) {
  const record = () => () => {};
  return {
    video,
    videoRef: { current: video },
    streamUrl: '/api/bolodechocolate?canal=premiere1',
    proxyBase: 'https://play-infinity.stream',
    reloadNonce: 0,
    hasAlternative: true,
    freezeReloadsRef: { current: 0 },
    switchToNextServer: record(),
    handleFreezeRecovery: record(),
    noteStableLivePlayback: record(),
    applyUserVolume: record(),
    setIsBuffering: record(),
    setIsLoading: record(),
    setStreamHealth: record(),
    setHasError: record(),
    setErrorMessage: record(),
    setIsMuted: record(),
  };
}

function installGlobals(playerFactory) {
  const saved = {
    fetch: global.fetch, window: global.window,
    setInterval: global.setInterval, clearInterval: global.clearInterval,
  };
  global.fetch = async () => ({ ok: true, json: async () => ({ mpd_url: 'https://cdn.exemplo/x.mpd' }) });
  global.window = {
    shaka: {
      polyfill: { installAll() {} },
      Player: class {
        static isBrowserSupported() { return true; }
        constructor() { return playerFactory(); }
      },
    },
  };
  global.setInterval = () => 1;
  global.clearInterval = () => {};
  return {
    restore() {
      global.fetch = saved.fetch;
      global.window = saved.window;
      global.setInterval = saved.setInterval;
      global.clearInterval = saved.clearInterval;
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush() { for (let i = 0; i < 12; i++) await tick(); }
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test('item1: resetLiveDashPlayer destrói Shaka (sem reset), registra pendência e dedupe', async () => {
  const { resetLiveDashPlayer, pendingLiveDashDestroy } = await loadEngine();
  const video = fakeVideo();
  const gate = deferred();
  let destroys = 0;
  // Player Shaka real: tem destroy(), NÃO tem reset().
  video._dashPlayer = { destroy() { destroys += 1; return gate.promise; } };

  const pending = resetLiveDashPlayer(video);
  assert.equal(destroys, 1, 'destroy chamado já na chamada (para o download)');
  assert.equal(video._dashPlayer, undefined, '_dashPlayer sai de imediato');
  assert.equal(pendingLiveDashDestroy(video), pending, 'pendência registrada no elemento');

  // Segundo reset (ex.: cast após dispose) não destrói de novo.
  assert.equal(resetLiveDashPlayer(video), pending);
  assert.equal(destroys, 1);

  gate.resolve();
  await pending;
  assert.equal(pendingLiveDashDestroy(video), null, 'pendência limpa ao concluir');
});

test('item1: fallback legado reset() e sem player é no-op resolvido', async () => {
  const { resetLiveDashPlayer, pendingLiveDashDestroy } = await loadEngine();
  const video = fakeVideo();
  await resetLiveDashPlayer(video);
  assert.equal(pendingLiveDashDestroy(video), null);
  let resets = 0;
  video._dashPlayer = { reset() { resets += 1; } };
  await resetLiveDashPlayer(video);
  assert.equal(resets, 1);
  assert.equal(video._dashPlayer, undefined);
  assert.equal(pendingLiveDashDestroy(video), null);
});

test('item1: destroy pendurado não trava a troca (timeout de segurança)', async () => {
  const { resetLiveDashPlayer, pendingLiveDashDestroy, DASH_DESTROY_TIMEOUT_MS } = await loadEngine();
  const video = fakeVideo();
  video._dashPlayer = { destroy() { return new Promise(() => {}); } };
  const savedSetTimeout = global.setTimeout;
  const savedClearTimeout = global.clearTimeout;
  let timerCallback = null;
  let timerMs = null;
  global.setTimeout = (fn, ms) => { timerCallback = fn; timerMs = ms; return { unref() {} }; };
  global.clearTimeout = () => {};
  try {
    const pending = resetLiveDashPlayer(video);
    assert.equal(timerMs, DASH_DESTROY_TIMEOUT_MS);
    assert.ok(DASH_DESTROY_TIMEOUT_MS > 0 && DASH_DESTROY_TIMEOUT_MS <= 5000);
    timerCallback();
    await pending;
    assert.equal(pendingLiveDashDestroy(video), null, 'teto vencido libera o próximo attach');
  } finally {
    global.setTimeout = savedSetTimeout;
    global.clearTimeout = savedClearTimeout;
  }
});

test('item1: dispose encadeia o próximo attach DASH no mesmo <video>', async () => {
  const { startLiveDashEngine, pendingLiveDashDestroy } = await loadEngine();
  const video = fakeVideo();
  const gate = deferred();
  const players = [];
  const g = installGlobals(() => {
    const index = players.length;
    const p = {
      attached: false, destroyed: false,
      async attach() { p.attached = true; },
      addEventListener() {},
      configure() {},
      async load() {},
      destroy() { p.destroyed = true; return index === 0 ? gate.promise : Promise.resolve(); },
    };
    players.push(p);
    return p;
  });
  try {
    const dispose1 = startLiveDashEngine(makeOptions(video));
    await flush();
    assert.equal(players.length, 1);
    assert.equal(video._dashPlayer, players[0]);

    // Troca de servidor/canal: cleanup (dispose) e novo motor imediato.
    dispose1();
    assert.equal(players[0].destroyed, true, 'destroy disparado no dispose');
    assert.ok(pendingLiveDashDestroy(video), 'pendência registrada p/ o próximo attach');
    const dispose2 = startLiveDashEngine(makeOptions(video));
    await flush();
    assert.equal(players.length, 1, 'novo player NÃO é criado/anexado por cima do teardown');

    gate.resolve();
    await flush();
    assert.equal(players.length, 2, 'attach novo só depois do teardown');
    assert.equal(players[1].attached, true);
    assert.equal(video._dashPlayer, players[1], 'destroy tardio não apaga o player novo');
    dispose2();
    await flush();
    assert.equal(pendingLiveDashDestroy(video), null);
  } finally {
    g.restore();
  }
});

test('item1: fechar durante a espera do teardown não finaliza attach depois', async () => {
  const { startLiveDashEngine } = await loadEngine();
  const video = fakeVideo();
  const gate = deferred();
  const players = [];
  const g = installGlobals(() => {
    const p = {
      async attach() {},
      addEventListener() {},
      configure() {},
      async load() {},
      destroy() { return gate.promise; },
    };
    players.push(p);
    return p;
  });
  try {
    const dispose1 = startLiveDashEngine(makeOptions(video));
    await flush();
    dispose1();
    const dispose2 = startLiveDashEngine(makeOptions(video));
    await flush();
    dispose2(); // fecha/troca de novo enquanto aguarda o teardown
    gate.resolve();
    await flush();
    assert.equal(players.length, 1, 'instância inativa não cria/anexa player após o fechamento');
  } finally {
    g.restore();
  }
});

test('item1: modal aguarda a pendência no HLS e no Cast (irmãos do mesmo <video>)', () => {
  // HLS (attachMedia e src nativo vivem dentro de startHls): gate no
  // topo, antes de qualquer attach, e cleanup cancela o adiado.
  const startHls = modal.slice(modal.indexOf('const startHls = () => {'));
  const gateAt = startHls.indexOf('const pendingDestroy = pendingLiveDashDestroy(video);');
  assert.ok(gateAt >= 0);
  assert.ok(gateAt < startHls.indexOf('hls.attachMedia(video);'), 'gate antes do attachMedia');
  assert.ok(gateAt < startHls.indexOf('video.src = streamUrl;'), 'gate antes do src nativo');
  assert.match(startHls, /void pendingDestroy\.then\(\(\) => \{ if \(isMounted\) startHls\(\); \}\);/);

  // Cast: pendência conta como DASH — não cai no ramo nativo
  // (removeAttribute+load por cima do teardown Shaka).
  const castEffect = modal.slice(modal.indexOf('const prevCastActiveRef'), modal.indexOf('// URL absoluta'));
  assert.match(castEffect, /if \(\(video as any\)\._dashPlayer \|\| pendingLiveDashDestroy\(video\)\) void resetLiveDashPlayer\(video\);/);
  assert.match(castEffect, /else if \(!hlsRef\.current && video\.src\)/);

  // Início do efeito: reset do órfão sem bloquear (pendência coordena).
  assert.match(modal, /void resetLiveDashPlayer\(video\);/);
});

test('item3: clearBufferingTimers desarma os três timers do waiting', () => {
  const helper = modal.slice(
    modal.indexOf('const clearBufferingTimers = () => {'),
    modal.indexOf('const handleWaiting = () => {'),
  );
  for (const timer of ['bufferingDebounceTimer', 'recoveryAttemptTimer', 'bufferStallTimer']) {
    assert.match(helper, new RegExp(`clearTimeout\\(${timer}\\);\\s*\\n\\s*${timer} = null;`), timer);
  }
  // playing e cleanup usam o mesmo helper (sem cópia divergente).
  const playing = modal.slice(modal.indexOf('const handlePlaying = () => {'), modal.indexOf('const handleTimeUpdate = () => {'));
  assert.match(playing, /clearBufferingTimers\(\);/);
  const cleanup = modal.slice(modal.indexOf('clearTimeout(initialLoadingWatchdogTimer);'));
  assert.match(cleanup.slice(0, 400), /clearBufferingTimers\(\);/);
});

test('item3: timeupdate com avanço real e !paused desarma recovery+stall', () => {
  const timeUpdate = modal.slice(
    modal.indexOf('const handleTimeUpdate = () => {'),
    modal.indexOf('const handleCanPlay = () => {'),
  );
  // Avanço real contra âncora, não só o evento; pausado não desarma.
  assert.match(timeUpdate, /const advanced = !video\.paused\s*\n\s*&& lastTimeUpdateCurrentTime >= 0\s*\n\s*&& video\.currentTime > lastTimeUpdateCurrentTime \+ 0\.1;/);
  assert.match(timeUpdate, /if \(advanced\) \{\s*\n\s*clearBufferingTimers\(\);/);
  // Seek pausado/reload só reancora (não finge retomada).
  assert.match(timeUpdate, /if \(video\.paused \|\| lastTimeUpdateCurrentTime < 0 \|\| video\.currentTime < lastTimeUpdateCurrentTime\) \{\s*\n\s*lastTimeUpdateCurrentTime = video\.currentTime;/);
});

test('item3: canplay tocando desarma; loadeddata/pausado não provam retomada', () => {
  const canPlay = modal.slice(
    modal.indexOf('const handleCanPlay = () => {'),
    modal.indexOf("video.addEventListener('waiting', handleWaiting);"),
  );
  assert.match(canPlay, /if \(!video\.paused && video\.readyState >= 3\) clearBufferingTimers\(\);/);
});
