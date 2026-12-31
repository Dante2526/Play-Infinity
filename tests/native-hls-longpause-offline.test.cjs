// Item 6 (2026-12-22): HLS nativo iOS/Safari (sem MSE/hls.js) nos
// wrappers Saimo, Streamberry Vidara/Lulu, AniDigital e Byse.
// Premissas validadas no código: renovação pós-pausa-longa só existia
// com instância hls.js (longPause && hls); erro nativo ia direto pro
// fatal/troca de família; applySeek do Streamberry/AniDigital não
// restaurava prefs no loadedmetadata; offline só tinha guarda no
// erro do <video> (PLAY offline após pausa longa destruía/recriava a
// fonte e o Byse consumia renovação + latchava fatal sem rede).
// Simulação vm dos wrappers reais (Streamberry/AniDigital/Byse via
// rota) + guardas de fonte do Saimo (wrapper inline na rota).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadProduction } = require('./_prod-extract.cjs');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// ABR_ESTIMATE_EXPRESSION é dependência livre dos builders (import de
// playerAbr): injeta a expressão REAL de produção, não um stub.
const { ABR_ESTIMATE_EXPRESSION } = loadProduction(
  'server/utils/playerAbr.ts', ['ABR_ESTIMATE_EXPRESSION']);
const stubs = {
  buildPlayerAudioNormalizerScript: () => '', SCRUB_CAPTURE_SCRIPT: '',
  ABR_ESTIMATE_EXPRESSION,
  HLS_PLAYER_ASSET_URL: '/api/player-assets/hls-test.js',
};
const streamberry = loadProduction(
  'server/services/streamberryResolver.ts', ['buildStreamberryWrapperHtml'], stubs);
const anidigital = loadProduction(
  'server/services/anidigitalResolver.ts', ['buildAnidigitalWrapperHtml'], stubs);

function runNativeWrapper(html) {
  const listeners = {}; const winListeners = {}; const messages = [];
  const parent = { postMessage: (x) => messages.push(x) };
  const clock = { now: 1_000_000 };
  const navigator = { onLine: true };
  const v = {
    currentTime: 0, readyState: 1, duration: 3600, paused: true, muted: false,
    volume: 1, playbackRate: 1, buffered: { length: 0 }, playCalls: 0, loadCalls: 0,
    error: null,
    addEventListener: (k, f) => ((listeners[k] ||= []).push(f)),
    removeEventListener: () => {},
    dispatchEvent: (ev) => { (listeners[ev.type] || []).forEach((f) => f()); return true; },
    canPlayType: () => 'maybe',
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() { this.loadCalls++; },
  };
  const window = {
    parent, location: { href: 'https://example.invalid/wrapper' },
    addEventListener: (k, f) => (winListeners[k] = f), Hls: undefined,
  };
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  vm.runInNewContext(script, {
    window, navigator, Event: class { constructor(type) { this.type = type; } },
    document: { getElementById: () => v, querySelector: () => v, hidden: false },
    setInterval: () => 1, clearInterval: () => {},
    setTimeout: () => 1, clearTimeout: () => {},
    Date: { now: () => clock.now },
  });
  return {
    v, messages, clock, navigator,
    cmd: (data) => winListeners.message({ source: parent, data }),
    fire: (name) => (listeners[name] || []).forEach((f) => f()),
    online: () => winListeners.online && winListeners.online(),
    fatals: () => messages.filter((m) => m.type === 'WATCHPLAY_ERROR'),
  };
}

for (const [name, build] of [
  ['vidara/streamberry', (t) => streamberry.buildStreamberryWrapperHtml('/api/x?u=1', t, 'dub', 'Vidara HD')],
  ['anidigital', (t) => anidigital.buildAnidigitalWrapperHtml('/api/x?u=1', t, 'leg')],
]) {
  test(`6 ${name} nativo: pausa longa renova (reload) e loadedmetadata restaura posição+prefs`, async () => {
    const html = build(0);
    assert.ok(html.includes(`abrEwmaDefaultEstimate: ${ABR_ESTIMATE_EXPRESSION}`),
      'wrapper interpola a expressão ABR real de produção');
    const w = runNativeWrapper(html);
    w.fire('loadedmetadata');
    w.v.currentTime = 900; w.v.playbackRate = 1.5; w.v.volume = 0.4; w.v.muted = true;
    w.cmd({ type: 'PAUSE' });
    w.clock.now += 121_000;
    const loads = w.v.loadCalls;
    w.cmd({ type: 'PLAY' });
    assert.equal(w.v.loadCalls, loads + 1, 'reload nativo na retomada');
    // Elemento real reseta posição/rate no load:
    w.v.currentTime = 0; w.v.playbackRate = 1; w.v.volume = 1; w.v.muted = false;
    w.fire('loadedmetadata');
    assert.equal(w.v.currentTime, 900, 'posição restaurada');
    assert.equal(w.v.playbackRate, 1.5, 'rate restaurado no loadedmetadata');
    assert.equal(w.v.volume, 0.4, 'volume restaurado');
    assert.equal(w.v.muted, true, 'muted restaurado');
    assert.equal(w.fatals().length, 0);
  });

  test(`6 ${name} nativo: erro renova 1x; 2º erro seguido é fatal; progresso devolve orçamento`, () => {
    const w = runNativeWrapper(build(0));
    w.fire('loadedmetadata');
    w.v.currentTime = 900;
    const loads = w.v.loadCalls;
    w.fire('error');
    assert.equal(w.v.loadCalls, loads + 1, '1º erro: reload na posição');
    assert.equal(w.fatals().length, 0);
    w.fire('error');
    assert.equal(w.fatals().length, 1, '2º erro sem progresso: fatal');

    const w2 = runNativeWrapper(build(0));
    w2.fire('loadedmetadata');
    w2.v.currentTime = 900;
    w2.fire('error'); // reload, orçamento gasto
    w2.v.currentTime = 905; // tocou >2s além do ponto do reload
    w2.fire('timeupdate');
    const loads2 = w2.v.loadCalls;
    w2.fire('error');
    assert.equal(w2.v.loadCalls, loads2 + 1, 'orçamento devolvido após progresso');
    assert.equal(w2.fatals().length, 0);
  });

  test(`6 ${name} nativo offline: erro não mata nem renova; online renova 1x`, () => {
    const w = runNativeWrapper(build(0));
    w.fire('loadedmetadata');
    w.v.currentTime = 900;
    w.navigator.onLine = false;
    w.v.error = { code: 2 };
    const loads = w.v.loadCalls;
    w.fire('error');
    assert.equal(w.v.loadCalls, loads, 'offline não recarrega');
    assert.equal(w.fatals().length, 0, 'offline não reporta fatal');
    w.navigator.onLine = true;
    w.online();
    assert.equal(w.v.loadCalls, loads + 1, 'online renova na posição');
    assert.equal(w.fatals().length, 0);
  });

  test(`6 ${name} nativo: PLAY offline após pausa longa não destrói a fonte; online renova`, () => {
    const w = runNativeWrapper(build(0));
    w.fire('loadedmetadata');
    w.v.currentTime = 900;
    w.cmd({ type: 'PAUSE' });
    w.clock.now += 121_000;
    w.navigator.onLine = false;
    const loads = w.v.loadCalls;
    w.cmd({ type: 'PLAY' });
    assert.equal(w.v.loadCalls, loads, 'offline não renova (buffer pode tocar)');
    assert.equal(w.fatals().length, 0);
    w.v.paused = true; // buffer acabou, segue querendo tocar
    w.navigator.onLine = true;
    w.online();
    assert.equal(w.v.loadCalls, loads + 1, 'online renova a pausa longa retida');
  });
}

test('6 saimo: renovação nativa + guarda offline presentes no wrapper da rota', () => {
  const src = read('server/routes/saimoRoutes.ts');
  assert.match(src, /function reloadNativeAtPosition\(\)/);
  assert.match(src, /longPause && nativeActive/);
  assert.match(src, /longPause && isOffline\(\)\) return false/);
  assert.match(src, /pendingNetRenewal = true/);
  assert.match(src, /nativeActive && !nativeRenewedOnce/);
  // prefs já restauravam no loadedmetadata/applySeek do Saimo:
  assert.match(src, /if \(v && v\.readyState >= 1\) restorePlaybackPrefs\(\)/);
});

test('6 anime/vip (ArtPlayer): retry nativo 1x com prefs no loadedmetadata', () => {
  const anime = read('server/routes/animeStreamRoutes.ts');
  assert.equal((anime.match(/_piNativeRenewedOnce/g) || []).length >= 6, true,
    'dois templates de anime com retry nativo');
  const vip = read('server/routes/myembedRoutes.ts');
  assert.match(vip, /_piNativeRenewedOnce/);
  assert.match(vip, /v\.dispatchEvent\(new Event\("error"\)\)/);
});

// --- Byse via rota real (gate de renovação injetado) ---
let api, server, base;
const nativeFetch = global.fetch;
before(async () => {
  const Module = require('node:module');
  const crypto = require('node:crypto');
  const esbuild = require('esbuild');
  const express = require('express');
  const out = await esbuild.build({
    stdin: {
      contents: "export * from './server/routes/byseRoutes';export * from './server/services/byse/tickets';",
      loader: 'ts', resolveDir: root,
    },
    bundle: true, platform: 'node', packages: 'external', format: 'cjs', write: false,
    plugins: [{
      name: 'fixture',
      setup(b) {
        b.onResolve({ filter: /catalogueSources$/ }, (a) => ({ path: a.path, namespace: 'fixture' }));
        b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const getByseSources=async()=>[];' }));
      },
    }],
  });
  const m = new Module(path.join(root, 'tests/virtual-byse-native.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-byse-native.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;
  const tickets = api.createByseTickets(crypto.randomBytes(32));
  const app = express();
  app.use(api.createByseRouter({
    tickets: () => tickets,
    sources: async () => [{ fileId: 'working', source: 'vizer', audio: 'Dublado' }],
    resolve: async (fileId) => ({
      fileId, m3u8: 'https://r66nv9ed.com/master.m3u8?token=x',
      resolvedAt: Date.now(), expiresAt: Date.now() + 1200000,
    }),
    fetch: async () => new Response('#EXTM3U\n#EXT-X-ENDLIST', {
      headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    }),
  }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});
after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });

test('6 byse nativo: pausa longa offline não consome renovação nem fatal; online renova e restaura prefs', async () => {
  const html = await (await nativeFetch(base + '/api/byse-proxy-iframe?fileId=working&t=100')).text();
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  let now = 1000, release, requests = 0;
  const listeners = {}, winListeners = {}, messages = [];
  const parent = { postMessage: (x) => messages.push(x) };
  const navigator = { onLine: true };
  const emit = (k) => {
    const events = listeners[k] || [];
    listeners[k] = events.filter((e) => !e.once);
    for (const e of events) e.fn();
  };
  const v = {
    currentTime: 100, readyState: 1, duration: 900, paused: true,
    volume: 1, playbackRate: 1, muted: false, buffered: { length: 0 },
    addEventListener(k, fn, o) { (listeners[k] ||= []).push({ fn, once: o?.once }); },
    removeEventListener() {},
    canPlayType: () => 'maybe',
    play() { this.paused = false; emit('play'); return Promise.resolve(); },
    pause() { this.paused = true; emit('pause'); },
    load() {},
  };
  const window = { parent, addEventListener: (k, f) => (winListeners[k] = f) };
  vm.runInNewContext(script, {
    window, navigator,
    document: { getElementById: () => v },
    Date: { now: () => now }, setInterval: () => 1, setTimeout: () => 1, clearTimeout() {},
    AbortController,
    fetch: () => { requests++; return new Promise((r) => { release = r; }); },
  });
  emit('loadedmetadata');
  v.currentTime = 612; v.playbackRate = 1.5; v.volume = 0.4;
  const command = (type, extra = {}) => winListeners.message({ source: parent, data: { type, ...extra } });
  command('PAUSE');
  now += 3600000;
  navigator.onLine = false;
  command('PLAY');
  assert.equal(requests, 0, 'offline não gasta renovação');
  assert.equal(messages.filter((x) => x.type === 'WATCHPLAY_ERROR').length, 0,
    'offline não reporta fatal pro modal');
  navigator.onLine = true;
  winListeners.online();
  assert.equal(requests, 1, 'online reentra na renovação pendente');
  // Elemento perde posição/rate/volume no reload nativo:
  v.currentTime = 0; v.playbackRate = 1; v.volume = 1;
  release({ ok: true, json: async () => ({ proxyUrl: '/api/byse-stream?ticket=new' }) });
  await new Promise((r) => setImmediate(r));
  emit('loadedmetadata');
  assert.equal(v.currentTime, 612, 'posição restaurada');
  assert.equal(v.playbackRate, 1.5, 'rate restaurado no loadedmetadata');
  assert.equal(v.volume, 0.4, 'volume restaurado no loadedmetadata');
  assert.equal(v.paused, false, 'retoma tocando');
});
