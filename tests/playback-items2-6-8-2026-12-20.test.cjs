const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const express = require('express');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const tick = () => new Promise(resolve => setImmediate(resolve));

function loadTs(relPath, contents) {
  const build = esbuild.buildSync(contents
    ? { stdin: { contents, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false }
    : { entryPoints: [path.join(root, relPath)], bundle: true, platform: 'node', format: 'cjs', write: false });
  const filename = path.join(root, 'tests/virtual-items268.cjs');
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = module.paths;
  mod._compile(build.outputFiles[0].text, filename);
  return mod.exports;
}

// ---------- Item 2: AudioContext suspenso após bloqueio/ligação ----------
test('item2: play/focus/visibility/pageshow resumem o contexto já anexado, sem desmutar e sem close no pagehide', async () => {
  const { buildPlayerAudioNormalizerScript } = loadTs('server/utils/playerAudioBoost.ts');
  const script = buildPlayerAudioNormalizerScript('videoEl');
  const videoListeners = {}, windowListeners = {}, docListeners = {};
  let ctx = null;
  const videoEl = {
    currentSrc: '/api/md-proxy?fileId=x', src: '/api/md-proxy?fileId=x',
    paused: false, ended: false, muted: true,
    addEventListener(type, fn) { (videoListeners[type] ||= []).push(fn); },
  };
  class MockAudioContext {
    constructor() { this.state = 'running'; this.destination = {}; this.resumeCalls = 0; ctx = this; }
    resume() { this.resumeCalls++; this.state = 'running'; return Promise.resolve(); }
    close() { this.state = 'closed'; }
    createMediaElementSource() { return { connect() {} }; }
    createDynamicsCompressor() { return { threshold: {}, knee: {}, ratio: {}, attack: {}, release: {}, connect() {} }; }
    createGain() { return { gain: {}, connect() {} }; }
  }
  const documentStub = { hidden: false, addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); } };
  const sandbox = {
    videoEl, URL, document: documentStub, setTimeout: () => 0,
    window: {
      location: { origin: 'https://play-infinity.stream', href: 'https://play-infinity.stream/x' },
      AudioContext: MockAudioContext,
      addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); },
    },
  };
  vm.runInNewContext(script, sandbox);
  for (const fn of videoListeners.play || []) fn();
  assert.equal(videoEl.__piAudioBoosted, true);
  assert.equal(ctx.state, 'running');

  // Bloqueio/ligação suspende; voltar e dar PLAY resume (antes: return seco).
  ctx.state = 'suspended';
  for (const fn of videoListeners.play || []) fn();
  assert.equal(ctx.state, 'running', 'play resume contexto anexado suspenso');
  assert.equal(videoEl.muted, true, 'resume não desmuta autoplay mudo');

  ctx.state = 'interrupted';
  for (const fn of windowListeners.focus || []) fn();
  assert.equal(ctx.state, 'running', 'focus resume');

  ctx.state = 'suspended';
  documentStub.hidden = true;
  for (const fn of docListeners.visibilitychange || []) fn();
  assert.equal(ctx.state, 'suspended', 'oculto não resume');
  documentStub.hidden = false;
  for (const fn of docListeners.visibilitychange || []) fn();
  assert.equal(ctx.state, 'running', 'visibilitychange visível resume');

  ctx.state = 'suspended';
  for (const fn of windowListeners.pageshow || []) fn();
  assert.equal(ctx.state, 'running', 'pageshow resume');

  // pagehide (bfcache) não fecha: fechado nunca reabre no mesmo <video>.
  for (const fn of windowListeners.pagehide || []) fn();
  assert.notEqual(ctx.state, 'closed', 'pagehide não fecha o contexto');

  // onstatechange com vídeo tocando resume; pausado não.
  ctx.state = 'suspended';
  ctx.onstatechange();
  assert.equal(ctx.state, 'running', 'statechange tocando resume');
  videoEl.paused = true;
  ctx.state = 'suspended';
  ctx.onstatechange();
  assert.equal(ctx.state, 'suspended', 'statechange pausado não resume');
});

// ---------- Item 6: StreamTape pausa/autoplay/offline ----------
function streamtapeFixture() {
  const { createStreamtapeRecovery } = loadTs(null,
    `export { createStreamtapeRecovery } from './server/services/streamtapeRecovery';`);
  const listeners = {}, windowListeners = {};
  const fatal = [], requests = [], timers = new Map();
  const navigatorStub = { onLine: true };
  let settleFetch = null;
  const video = {
    currentTime: 100, readyState: 0, duration: 3600, paused: true, muted: false,
    volume: 1, playbackRate: 1, error: { code: 4 }, plays: 0, loads: 0,
    playImpl: () => Promise.resolve(),
    addEventListener(name, fn, options) { (listeners[name] ||= []).push({ fn, once: options?.once }); },
    emit(name) { for (const e of [...(listeners[name] || [])]) { if (e.once) listeners[name].splice(listeners[name].indexOf(e), 1); e.fn(); } },
    play() { this.plays++; this.paused = false; return this.playImpl(); },
    load() { this.loads++; },
  };
  const ctx = {
    AbortController, encodeURIComponent, navigator: navigatorStub,
    window: { addEventListener(name, fn) { (windowListeners[name] ||= []).push(fn); }, parent: { postMessage() {} } },
    fetch: (url, options) => {
      requests.push(url);
      return new Promise((resolve, reject) => {
        settleFetch = { resolve, reject };
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    },
    setTimeout(fn) { const id = {}; timers.set(id, fn); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const factory = vm.runInNewContext('(' + createStreamtapeRecovery.toString() + ')', ctx);
  const recovery = factory(video, {
    fileId: 'fixture', context: { id: 42 },
    getTime: () => video.currentTime, onFatal: reason => fatal.push(reason),
  });
  return {
    video, recovery, fatal, requests, timers, navigatorStub,
    fireTimers() { const fns = [...timers.values()]; timers.clear(); for (const fn of fns) fn(); },
    emitWindow(name) { for (const fn of windowListeners[name] || []) fn(); },
    async resolveFetch() { settleFetch.resolve({ ok: true, json: async () => ({ proxyUrl: '/fresh' }) }); await tick(); },
    async rejectFetch() { settleFetch.reject(new Error('offline')); await tick(); },
  };
}

test('item6: pausar após loadedmetadata segura o prazo fatal; retomar rearma; playing limpa', async () => {
  const f = streamtapeFixture();
  f.video.emit('error');
  await f.resolveFetch();
  f.video.readyState = 1;
  f.video.emit('loadedmetadata');
  assert.equal(f.timers.size, 1, 'prazo armado esperando playing');
  f.recovery.setPaused(true);
  assert.equal(f.timers.size, 0, 'pausa intencional limpa o prazo fatal');
  f.fireTimers();
  assert.equal(f.fatal.length, 0, 'player pausado não morre aos 18s');
  f.recovery.setPaused(false);
  assert.equal(f.timers.size, 1, 'retomada rearma o prazo');
  f.video.emit('playing');
  assert.equal(f.timers.size, 0);
  assert.equal(f.fatal.length, 0);
});

test('item6: autoplay bloqueado até mudo segura o prazo; PLAY rearma', async () => {
  const f = streamtapeFixture();
  const blocked = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  f.video.playImpl = blocked;
  f.video.emit('error');
  await f.resolveFetch();
  f.video.readyState = 1;
  f.video.emit('loadedmetadata');
  await tick(); await tick();
  assert.equal(f.timers.size, 0, 'autoplay bloqueado não fica sob prazo fatal');
  assert.equal(f.fatal.length, 0);
  f.video.playImpl = () => Promise.resolve();
  f.recovery.setPaused(false);
  assert.equal(f.timers.size, 1, 'PLAY rearma');
  f.video.emit('playing');
  assert.equal(f.timers.size, 0);
});

test('item6: erro offline não busca nem esgota; online retoma a recuperação', async () => {
  const f = streamtapeFixture();
  f.navigatorStub.onLine = false;
  f.video.emit('error');
  assert.equal(f.requests.length, 0);
  assert.equal(f.fatal.length, 0);
  assert.equal(f.timers.size, 0);
  f.navigatorStub.onLine = true;
  f.emitWindow('online');
  assert.equal(f.requests.length, 1, 'online dispara o resolve pendente');
  await f.resolveFetch();
  f.video.readyState = 1;
  f.video.emit('loadedmetadata');
  f.video.emit('playing');
  assert.equal(f.fatal.length, 0);
  assert.equal(f.timers.size, 0);
});

test('item6: resolve falhando offline não emite exhausted nem consome a renovação', async () => {
  const f = streamtapeFixture();
  f.video.emit('error');
  assert.match(f.requests[0], /refresh=1/);
  f.navigatorStub.onLine = false;
  await f.rejectFetch();
  assert.equal(f.fatal.length, 0, 'offline não esgota cópias');
  f.navigatorStub.onLine = true;
  f.emitWindow('online');
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[1], /refresh=1/, 'renovação da mesma cópia é refeita, não pula pra alternativa');
  await f.resolveFetch();
  f.video.readyState = 1;
  f.video.emit('loadedmetadata');
  f.video.emit('playing');
  assert.equal(f.fatal.length, 0);
});

test('item6: prazo vencendo offline segura; online rearma sem exhausted', async () => {
  const f = streamtapeFixture();
  f.video.emit('error');
  await f.resolveFetch();
  f.video.readyState = 1;
  f.video.emit('loadedmetadata'); // play ok, playing nunca vem
  assert.equal(f.timers.size, 1);
  f.navigatorStub.onLine = false;
  f.fireTimers();
  assert.equal(f.fatal.length, 0, 'prazo offline não vira exhausted');
  f.navigatorStub.onLine = true;
  f.emitWindow('online');
  assert.equal(f.timers.size, 1, 'online rearma o prazo segurado');
  f.video.emit('playing');
  assert.equal(f.timers.size, 0);
  assert.equal(f.fatal.length, 0);
});

// ---------- Item 6 irmão: MixDrop recovery offline ----------
test('item6 irmão: MixDrop recovery offline segura relógio e não consome reload/fatal', () => {
  const { createMixdropRecovery } = loadTs(null,
    `export { createMixdropRecovery } from './server/services/mixdropRecovery';`);
  const listeners = {};
  const fatal = [];
  let intervalFn = null, loads = 0, clock = 100000;
  const navigatorStub = { onLine: true };
  const video = {
    currentTime: 619, duration: 3119, paused: false, ended: false, seeking: false,
    readyState: 2, networkState: 2, volume: 1, playbackRate: 1, muted: false,
    buffered: { length: 0, start: () => 0, end: () => 0 },
    addEventListener(name, fn, opts) { (listeners[name] ||= []).push({ fn, once: opts?.once }); },
    removeEventListener(name, fn) { listeners[name] = (listeners[name] || []).filter(e => e.fn !== fn); },
    emit(name) { for (const e of [...(listeners[name] || [])]) { if (e.once) video.removeEventListener(name, e.fn); e.fn(); } },
    pause() { video.paused = true; video.emit('pause'); },
    play() { video.paused = false; video.emit('play'); video.emit('playing'); return Promise.resolve(); },
    load() { loads++; },
  };
  const ctx = {
    navigator: navigatorStub,
    window: { parent: { postMessage() {} } },
    Date: class extends Date { static now() { return clock; } },
    setInterval(fn) { intervalFn = fn; return 1; }, clearInterval() {},
    setTimeout: () => 1, clearTimeout() {},
  };
  const factory = vm.runInNewContext('(' + createMixdropRecovery.toString() + ')', ctx);
  const recovery = factory(video, {
    sourceUrl: '/api/md-proxy?fileId=x', reloadAfterMs: 4000, stallTimeoutMs: 10000, retryWindowMs: 6000,
    onFatal: reason => fatal.push(reason),
  });
  const tickSec = n => { for (let i = 0; i < n; i++) { clock += 1000; intervalFn(); } };

  video.emit('waiting');
  assert.equal(recovery.holding, true);
  navigatorStub.onLine = false;
  tickSec(30);
  assert.equal(loads, 0, 'offline não reload');
  assert.equal(fatal.length, 0, 'offline não vira fatal');
  video.emit('error');
  assert.equal(loads, 0, 'erro offline não consome o reload único');
  assert.equal(fatal.length, 0);
  navigatorStub.onLine = true;
  tickSec(4);
  assert.equal(loads, 1, 'online retoma: reload após reloadAfterMs');
  assert.equal(fatal.length, 0);
  recovery.destroy();
});

// ---------- Item 8: MixDrop seek antes do loadedmetadata ----------
test('item8: SEEK/SKIP_INTRO/SEEK_RELATIVE antes do metadata diferem e pousam no loadedmetadata', async () => {
  const mediaUrl = 'https://video.mxcontent.net/v2/object-name.mp4?fixture=1';
  const build = await esbuild.build({
    absWorkingDir: root,
    stdin: { contents: `export { default as router } from './server/routes/mixdrop';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external',
    plugins: [{ name: 'fixture', setup(b) {
      b.onResolve({ filter: /catalogueSources$/ }, a => ({ path: a.path, namespace: 'cat' }));
      b.onLoad({ filter: /.*/, namespace: 'cat' }, () => ({ contents: 'export const getMixdropSources=async()=>[];' }));
      b.onResolve({ filter: /utils\/helpers/ }, a => ({ path: a.path, namespace: 'help' }));
      b.onLoad({ filter: /.*/, namespace: 'help' }, () => ({ loader: 'js', contents: `
        import crypto from 'node:crypto';
        export const validateSafeUrl = v => ({ valid: true, parsedUrl: new URL(v) });
        export const isPrivateOrLocalIp = () => false;
        export const isPrivateOrLocalHost = () => false;
        export const signProxyUrl = v => crypto.createHmac('sha256', 't').update(String(v)).digest('hex');
        export const verifyProxySignature = () => false;
      ` }));
    } }],
  });
  const filename = path.join(root, 'tests/virtual-items268-mixdrop.cjs');
  const mod = new Module(filename, module);
  mod.filename = filename; mod.paths = module.paths;
  mod._compile(build.outputFiles[0].text, filename);
  const app = express();
  app.use(mod.exports.router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const nativeFetch = global.fetch;
  try {
    const dict = '|'.repeat(34) + 'wurl|MDCore';
    const packed = `<title>MixDrop - Watch fixture</title><script>eval(function(p,a,c,k,e,d){return p}('z.y=${JSON.stringify(mediaUrl)};',36,36,'${dict}'.split('|'),0,{}))</script>`;
    global.fetch = async () => new Response(packed);
    const html = await (await nativeFetch(`http://127.0.0.1:${server.address().port}/api/md-stream?url=${encodeURIComponent('https://mxdrop.top/e/seekFixture')}&t=300`)).text();
    const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(t => t.includes('new Artplayer'));
    assert.ok(script, 'script do wrapper presente');

    const events = new Map(), windowEvents = new Map(), messages = [];
    let plays = 0;
    const video = {
      currentTime: 0, duration: 0, paused: true, ended: false, seeking: false,
      readyState: 0, networkState: 2, volume: 1, playbackRate: 1, muted: false,
      buffered: { length: 0, start: () => 0, end: () => 0 },
      addEventListener(name, fn, opts) { const l = events.get(name) || []; l.push({ fn, once: opts?.once }); events.set(name, l); },
      removeEventListener(name, fn) { events.set(name, (events.get(name) || []).filter(e => e.fn !== fn)); },
      emit(name) { for (const e of [...(events.get(name) || [])]) { if (e.once) video.removeEventListener(name, e.fn); e.fn(); } },
      pause() { video.paused = true; video.emit('pause'); },
      play() { plays++; video.paused = false; video.emit('play'); video.emit('playing'); return Promise.resolve(); },
      load() {}, setAttribute() {}, getVideoPlaybackQuality: () => ({ totalVideoFrames: 1, droppedVideoFrames: 0 }),
    };
    const windowStub = {
      location: { href: 'http://fixture/api/md-stream' },
      parent: { postMessage: v => messages.push(v) },
      addEventListener(name, fn) { const l = windowEvents.get(name) || []; l.push(fn); windowEvents.set(name, l); },
    };
    const context = vm.createContext({
      window: windowStub,
      document: { querySelector: () => video, addEventListener() {}, getElementById: () => null, visibilityState: 'visible', hidden: false },
      console: new Proxy({}, { get: () => () => {} }),
      setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
      Artplayer: class {
        constructor() { this.video = video; }
        get currentTime() { return video.currentTime; } set currentTime(v) { video.currentTime = v; }
        get duration() { return video.duration; }
        get playing() { return !video.paused; } on() {} play() { return video.play(); } pause() { video.pause(); }
      },
    });
    vm.runInContext(script, context);
    const command = (type, extra = {}) => {
      for (const fn of windowEvents.get('message') || []) fn({ source: windowStub.parent, data: { type, ...extra } });
    };

    // SEEK absoluto com duration=0/readyState=0: antes zerava (clamp p/ 0).
    command('SEEK_ABSOLUTE', { time: 900 });
    assert.equal(video.currentTime, 0, 'seek diferido, não aplicado em readyState 0');
    // Relativo encadeado usa o pendente como base (900+10), não o 0 atual.
    command('SEEK_RELATIVE', { seconds: 10 });
    video.duration = 3600; video.readyState = 1;
    video.emit('loadedmetadata');
    assert.equal(video.currentTime, 910, 'seek pendente pousa no loadedmetadata');

    // SKIP_INTRO antes do metadata de novo (duration volta a 0 num reload).
    video.readyState = 0; video.duration = 0; video.currentTime = 0;
    command('SKIP_INTRO', { seconds: 40 });
    video.duration = 3600; video.readyState = 1;
    video.emit('loadedmetadata');
    assert.equal(video.currentTime, 950, 'skip intro usa pendente/resume como base e difere');

    // Clamp com duration conhecida e margem do skip intro.
    command('SEEK_ABSOLUTE', { time: 99999 });
    assert.equal(video.currentTime, 3600, 'clamp no duration');
    command('SKIP_INTRO', { seconds: 40 });
    assert.equal(video.currentTime, 3595, 'skip intro respeita duration-5');
    assert.ok(plays >= 0);
  } finally {
    global.fetch = nativeFetch;
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
});
