/**
 * Refatoração Fase 4 (motor DASH live): startDash + handlers + watchdog
 * extraídos do LivePlayerModal para src/services/liveDashEngine.ts, sem
 * mudança de comportamento. O modal continua dono de videoRef/hlsRef/
 * failedServersRef e da política de freeze/troca de servidor; o motor
 * recebe refs e callbacks e devolve o dispose como cleanup do efeito.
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
const engine = read('src/services/liveDashEngine.ts');

async function loadEngine() {
  const output = await esbuild.build({
    stdin: {
      contents: "export { startLiveDashEngine, resetLiveDashPlayer } from './src/services/liveDashEngine.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-refactor-liveDashEngine.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function fakeVideo() {
  const listeners = new Map();
  return {
    paused: false,
    muted: false,
    volume: 1,
    currentTime: 0,
    readyState: 4,
    listeners,
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
    play() { return Promise.resolve(); },
  };
}

function makeOptions(video, overrides = {}) {
  const calls = [];
  const record = (name) => (...args) => calls.push([name, ...args]);
  const options = {
    video,
    videoRef: { current: video },
    streamUrl: '/api/bolodechocolate?canal=premiere1',
    proxyBase: 'https://play-infinity.stream',
    reloadNonce: 0,
    hasAlternative: true,
    freezeReloadsRef: { current: 1 },
    switchToNextServer: record('switchToNextServer'),
    handleFreezeRecovery: record('handleFreezeRecovery'),
    noteStableLivePlayback: record('noteStableLivePlayback'),
    applyUserVolume: record('applyUserVolume'),
    setIsBuffering: record('setIsBuffering'),
    setIsLoading: record('setIsLoading'),
    setStreamHealth: record('setStreamHealth'),
    setHasError: record('setHasError'),
    setErrorMessage: record('setErrorMessage'),
    setIsMuted: record('setIsMuted'),
    ...overrides,
  };
  return { options, calls };
}

/** Instala fetch/window/setInterval falsos e devolve restaurador + capturas. */
function installGlobals({ fetchImpl, playerFactory }) {
  const saved = {
    fetch: global.fetch,
    window: global.window,
    setInterval: global.setInterval,
    clearInterval: global.clearInterval,
  };
  const intervals = [];
  const cleared = [];
  global.fetch = fetchImpl;
  global.window = {
    shaka: {
      polyfill: { installAll() {} },
      Player: class {
        static isBrowserSupported() { return true; }
        // Retornar o objeto do factory faz `new Player()` ser ele mesmo,
        // preservando a igualdade por referência com o mock capturado.
        constructor() { return playerFactory(); }
      },
    },
  };
  global.setInterval = (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; };
  global.clearInterval = (id) => cleared.push(id);
  return {
    intervals,
    cleared,
    restore() {
      global.fetch = saved.fetch;
      global.window = saved.window;
      global.setInterval = saved.setInterval;
      global.clearInterval = saved.clearInterval;
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
async function flush() { for (let i = 0; i < 10; i++) await tick(); }

test('fronteira: motor no service, política e <video> continuam no modal', () => {
  assert.ok(modal.includes("from '../services/liveDashEngine'"));
  assert.ok(modal.includes('const disposeDash = startLiveDashEngine({'));
  assert.ok(modal.includes('resetLiveDashPlayer(video);'));
  for (const gone of ['const startDash', 'classifyDashError', 'dashWatchdog', 'handleDashWaiting']) {
    assert.ok(!modal.includes(gone), `modal não contém mais ${gone}`);
  }
  // Núcleo intocado: HLS/watchdogs, freeze e troca de servidor no modal.
  assert.ok(modal.includes('const startHls'));
  assert.ok(modal.includes('decideLiveFreezeRecovery({'));
  assert.ok(modal.includes('const handleFreezeRecovery'));
  assert.ok(modal.includes('const switchToNextServer'));
  // Menção a <video> em comentário não é elemento: conta só código.
  const modalCode = modal.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.equal((modalCode.match(/<video[\s>]/g) || []).length, 1);
  assert.ok(!engine.includes('<video'));
  // Menção em comentário é ok; o que não pode é importar/chamar a política.
  assert.ok(!/decideLiveFreezeRecovery\s*\(/.test(engine), 'engine não chama decideLiveFreezeRecovery');
  assert.ok(!/import[^;]*decideLiveFreezeRecovery/.test(engine), 'engine não importa decideLiveFreezeRecovery');
  assert.ok(!engine.includes('failedServersRef.current'));
  assert.ok(!/\bhlsRef\s*[.,)]/.test(engine), 'engine não usa hlsRef (só menção em comentário)');
});

test('invariantes do motor: refetch único, watchdog e dispose', () => {
  assert.ok(engine.includes("import { classifyDashError } from '../data/liveChannels';"));
  assert.equal((engine.match(/startDash\(1\)/g) || []).length, 2, 'refetch manifesto/token uma vez (erro stream + init)');
  assert.ok(engine.includes('cls.manifestOrToken && attempt === 0'));
  assert.ok(engine.includes('if (!cls.critical) return;'));
  // Deadline inicial nomeado + helper puro (pausa explícita segura,
  // autoplay bloqueado paused não congela a sintonia p/ sempre).
  assert.ok(engine.includes('DASH_INITIAL_FRAME_TIMEOUT_MS = 18000'));
  assert.ok(engine.includes('shouldActOnDashInitialTimeout({'));
  assert.ok(engine.includes('userPaused: userPausedRef?.current === true'));
  assert.ok(engine.includes('dashFrozenTicks >= 5'));
  assert.ok(engine.includes('}, 3000);'));
  assert.ok(engine.includes("switchToNextServer('timeout de sintonia dash')"));
  assert.ok(engine.includes("handleFreezeRecovery('freeze dash')"));
  assert.ok(engine.includes('clearInterval(dashWatchdog);'));
  for (const ev of ['waiting', 'playing', 'timeupdate', 'canplay']) {
    assert.ok(engine.includes(`video.addEventListener('${ev}'`));
    assert.ok(engine.includes(`video.removeEventListener('${ev}'`));
  }
});

test('init ok: busca MPD com proxyBase, ClearKey limpo, handlers e dispose', async () => {
  const { startLiveDashEngine } = await loadEngine();
  const video = fakeVideo();
  const fetched = [];
  const players = [];
  const g = installGlobals({
    fetchImpl: async (url) => {
      fetched.push(url);
      return { ok: true, json: async () => ({ mpd_url: 'https://cdn.exemplo/x.mpd', ck_id: '00112233-4455-6677-8899-aabbccddeeff', ck_key: 'ffeeddcc:bbaa:9988:7766:554433221100' }) };
    },
    playerFactory: () => {
      const p = {
        configured: null, loaded: null, destroyed: false, errorHandler: null,
        async attach() {},
        addEventListener(name, fn) { if (name === 'error') p.errorHandler = fn; },
        configure(cfg) { p.configured = cfg; },
        async load(url) { p.loaded = url; },
        destroy() { p.destroyed = true; },
      };
      players.push(p);
      return p;
    },
  });
  try {
    const { options, calls } = makeOptions(video);
    const dispose = startLiveDashEngine(options);
    await flush();

    assert.deepEqual(fetched, ['https://play-infinity.stream/api/bolodechocolate?canal=premiere1']);
    assert.equal(players.length, 1);
    assert.deepEqual(players[0].configured.drm, { clearKeys: { '00112233445566778899aabbccddeeff': 'ffeeddccbbaa99887766554433221100' } });
    assert.equal(players[0].loaded, 'https://cdn.exemplo/x.mpd');
    assert.equal(video._dashPlayer, players[0]);
    assert.ok(calls.some(([n, v]) => n === 'setStreamHealth' && v === 'online'));
    assert.ok(calls.some(([n]) => n === 'applyUserVolume'));
    assert.equal(g.intervals.length, 1);
    assert.equal(g.intervals[0].ms, 3000);

    // Handlers de vídeo preservados
    video.listeners.get('waiting')();
    video.listeners.get('playing')();
    assert.ok(calls.some(([n, v]) => n === 'setIsBuffering' && v === true));
    assert.ok(calls.some(([n, v]) => n === 'noteStableLivePlayback' && v === true));

    dispose();
    assert.deepEqual(g.cleared, [1]);
    assert.equal(video.listeners.size, 0);
    assert.equal(players[0].destroyed, true);
    assert.equal(video._dashPlayer, undefined);
    // Depois do dispose, handler tardio não chama mais nada
    const before = calls.length;
    players[0].errorHandler({ detail: { severity: 2, category: 1, code: 1001 } });
    assert.equal(calls.length, before);
  } finally {
    g.restore();
  }
});

test('erro crítico manifesto/token: refetch uma vez, depois troca de servidor', async () => {
  const { startLiveDashEngine } = await loadEngine();
  const video = fakeVideo();
  const fetched = [];
  const players = [];
  const g = installGlobals({
    fetchImpl: async (url) => {
      fetched.push(url);
      return { ok: true, json: async () => ({ mpd_url: 'https://cdn.exemplo/x.mpd' }) };
    },
    playerFactory: () => {
      const p = {
        destroyed: false, errorHandler: null,
        async attach() {},
        addEventListener(name, fn) { if (name === 'error') p.errorHandler = fn; },
        configure() {},
        async load() {},
        destroy() { p.destroyed = true; },
      };
      players.push(p);
      return p;
    },
  });
  try {
    const { options, calls } = makeOptions(video, { reloadNonce: 2 });
    const dispose = startLiveDashEngine(options);
    await flush();
    assert.equal(fetched.length, 1);
    assert.match(fetched[0], /&_cb=2-0-\d+$/);

    // Recuperável: ignorado
    players[0].errorHandler({ detail: { severity: 1, category: 1, code: 1001, data: ['', 503] } });
    await flush();
    assert.equal(fetched.length, 1);

    // Crítico manifesto/token no attempt 0: destrói e refetch uma vez
    players[0].errorHandler({ detail: { severity: 2, category: 4, code: 4002 } });
    await flush();
    assert.equal(players[0].destroyed, true);
    assert.equal(fetched.length, 2);
    assert.match(fetched[1], /&_cb=2-1-\d+$/);
    assert.equal(players.length, 2);

    // Crítico de novo no attempt 1: troca de servidor (hasAlternative)
    players[1].errorHandler({ detail: { severity: 2, category: 4, code: 4002 } });
    await flush();
    assert.equal(fetched.length, 2, 'sem segundo refetch');
    assert.deepEqual(calls.filter(([n]) => n === 'switchToNextServer'), [['switchToNextServer', 'erro dash stream']]);
    dispose();
  } finally {
    g.restore();
  }
});

test('init falhando sem alternativa: retry uma vez e erro final no modal', async () => {
  const { startLiveDashEngine } = await loadEngine();
  const video = fakeVideo();
  let fetches = 0;
  const g = installGlobals({
    fetchImpl: async () => { fetches += 1; return { ok: false, status: 503, json: async () => ({}) }; },
    playerFactory: () => ({ async attach() {}, addEventListener() {}, configure() {}, async load() {}, destroy() {} }),
  });
  try {
    const { options, calls } = makeOptions(video, { hasAlternative: false });
    const dispose = startLiveDashEngine(options);
    await flush();
    assert.equal(fetches, 2, 'attempt 0 + refetch único');
    assert.ok(calls.some(([n, v]) => n === 'setHasError' && v === true));
    assert.ok(calls.some(([n, v]) => n === 'setStreamHealth' && v === 'error'));
    assert.ok(calls.some(([n, v]) => n === 'setErrorMessage' && v === 'Não foi possível carregar o stream DASH.'));
    assert.ok(!calls.some(([n]) => n === 'switchToNextServer'));
    dispose();
  } finally {
    g.restore();
  }
});

test('watchdog: timeout inicial e freeze chamam a política do modal', async () => {
  const { startLiveDashEngine } = await loadEngine();
  const video = fakeVideo();
  video.currentTime = 0;
  video.readyState = 1;
  const g = installGlobals({
    fetchImpl: async () => ({ ok: true, json: async () => ({ mpd_url: 'https://cdn.exemplo/x.mpd' }) }),
    playerFactory: () => ({ async attach() {}, addEventListener() {}, configure() {}, async load() {}, destroy() {} }),
  });
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    const { options, calls } = makeOptions(video, { hasAlternative: false });
    const dispose = startLiveDashEngine(options);
    await flush();
    const watchdog = g.intervals[0].fn;

    // Sem frame inicial após 18s e sem alternativa -> handleFreezeRecovery
    now += 19000;
    watchdog();
    assert.deepEqual(calls.filter(([n]) => n === 'handleFreezeRecovery'),
      [['handleFreezeRecovery', 'timeout de sintonia dash']]);
    watchdog(); // dashInitialActed: não repete
    assert.equal(calls.filter(([n]) => n === 'handleFreezeRecovery').length, 1);

    // Reproduzindo e avançando: um tick NÃO zera o orçamento (resetava
    // cedo demais e eternizava reload); só ~60s estáveis (20 ticks).
    video.readyState = 4;
    video.currentTime = 10;
    watchdog();
    assert.equal(options.freezeReloadsRef.current, 1);
    for (let i = 0; i < 19; i++) { video.currentTime += 3; watchdog(); }
    assert.equal(options.freezeReloadsRef.current, 0);

    // Congelado por 5 ticks -> freeze dash
    for (let i = 0; i < 5; i++) watchdog();
    assert.deepEqual(calls.filter(([n]) => n === 'handleFreezeRecovery').at(-1),
      ['handleFreezeRecovery', 'freeze dash']);
    dispose();
  } finally {
    Date.now = realNow;
    g.restore();
  }
});

test('resetLiveDashPlayer: destroy Shaka (reset só legado) + delete, sem player é no-op', async () => {
  // Atualizado na bateria v1.5.111 item 1: a expectativa antiga
  // (reset() como teardown) era o bug — Shaka não tem reset(), o
  // teardown é destroy() assíncrono retornado como promise.
  const { resetLiveDashPlayer } = await loadEngine();
  const video = fakeVideo();
  await resetLiveDashPlayer(video);
  let destroys = 0;
  video._dashPlayer = { destroy() { destroys += 1; return Promise.resolve(); } };
  await resetLiveDashPlayer(video);
  assert.equal(destroys, 1);
  assert.equal(video._dashPlayer, undefined);
  let resets = 0;
  video._dashPlayer = { reset() { resets += 1; } };
  await resetLiveDashPlayer(video);
  assert.equal(resets, 1, 'fallback legado dash.js preservado');
  assert.equal(video._dashPlayer, undefined);
});

test('ciclo de vida Shaka: retry aguarda destroy, listeners uma vez, dispose destrói em criação', () => {
  const src = read('src/services/liveDashEngine.ts');
  // Listeners do <video> registrados uma vez fora do startDash.
  assert.equal((src.match(/video\.addEventListener\('waiting'/g) || []).length, 1);
  assert.equal((src.match(/video\.addEventListener\('timeupdate'/g) || []).length, 1);
  // Retry (listener de erro e catch) aguarda o destroy antes do novo attach.
  assert.match(src, /await destroyPlayer\(player\);\s*if \(isActive\) void startDash\(1\);/);
  assert.match(src, /await destroyPlayer\(attemptPlayer \?\? \(video as any\)\._dashPlayer\);/);
  assert.doesNotMatch(src, /void player\.destroy\(\)/);
  // Fechar durante attach/load destrói a instância criada.
  assert.match(src, /await player\.attach\(video\);\s*if \(!isActive\) \{ await destroyPlayer\(player\); return; \}/);
  assert.match(src, /await player\.load\(data\.mpd_url\);\s*if \(!isActive\) \{ await destroyPlayer\(player\); return; \}/);
  assert.match(src, /void destroyPlayer\(currentPlayer \?\? \(video as any\)\._dashPlayer\);/);
  // destroy limpa _dashPlayer só se apontar pro destruído.
  assert.match(src, /if \(\(video as any\)\._dashPlayer === player\) delete \(video as any\)\._dashPlayer;/);
});
