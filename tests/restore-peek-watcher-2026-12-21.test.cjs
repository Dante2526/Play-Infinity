/**
 * Bateria 2026-12-21 itens 2/4/7 (+ guardas do 3):
 *  2. mp4-mse-engine: preFetch da retomada falha → pendingRestore NÃO se
 *     perde; o scheduler carrega a janela do alvo e o currentTime é
 *     restaurado quando o buffer cobre o alvo (antes: travava em 0:00).
 *  4. bolodechocolate: watcher (20 min) antes do disco (6h) sempre.
 *  7. Peek timeout aborta o fetch (MixDrop download + StreamTape) e o
 *     retryUpstream do MixDrop tem timeout de headers próprio.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// ── Item 2: simulação do attach com preFetch falhando ────────────────────

let hasFFmpeg = false;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'pipe' }); hasFFmpeg = true; } catch {}

test('item2: preFetch da retomada falha e o restore ainda acontece (não trava em 0:00)', async (t) => {
  if (!hasFFmpeg) { t.skip('ffmpeg ausente'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mse-restore-'));
  const file = path.join(tmp, 'faststart.mp4');
  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc2=duration=14:size=320x240:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=14',
    '-c:v', 'libx264', '-profile:v', 'high', '-bf', '3', '-g', '24', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k', '-shortest', '-movflags', '+faststart', file,
  ], { stdio: 'pipe' });
  const bytes = new Uint8Array(fs.readFileSync(file));

  const engineSrc = read('public/mp4-mse-engine.js');
  const fakeModule = { exports: {} };

  // SourceBuffer falso: init não gera range; fragmento cobre [8,14].
  class FakeSourceBuffer extends EventEmitter {
    addEventListener(e, f) { this.on(e, f); }
    removeEventListener(e, f) { this.off(e, f); }
    constructor() { super(); this.updating = false; this.mode = ''; this.ranges = []; }
    get buffered() {
      const ranges = this.ranges;
      return {
        length: ranges.length,
        start: (i) => ranges[i][0],
        end: (i) => ranges[i][1],
      };
    }
    appendBuffer(ab) {
      const head = Buffer.from(ab).subarray(0, 64).toString('latin1');
      this.updating = true;
      queueMicrotask(() => {
        if (head.includes('moof')) this.ranges = [[8, 14]];
        this.updating = false;
        this.emit('updateend', { target: this });
      });
    }
    remove() { queueMicrotask(() => this.emit('updateend', { target: this })); }
    abort() {}
  }
  let lastMs = null;
  class FakeMediaSource extends EventEmitter {
    addEventListener(e, f) { this.on(e, f); }
    removeEventListener(e, f) { this.off(e, f); }
    constructor() { super(); this.readyState = 'open'; this.sb = new FakeSourceBuffer(); lastMs = this; }
    addSourceBuffer() { return this.sb; }
    close() { this.readyState = 'closed'; }
    static isTypeSupported() { return true; }
  }
  const video = new EventEmitter();
  video.currentTime = 0; video.paused = false; video.ended = false; video.seeking = false;
  video.play = async () => {};
  video.addEventListener = (e, f) => video.on(e, f);
  video.removeEventListener = (e, f) => video.off(e, f);
  Object.defineProperty(video, 'src', {
    set() { queueMicrotask(() => lastMs && lastMs.emit('sourceopen')); },
    get() { return 'blob:fake'; },
  });

  let windowFetches = 0;
  const fakeFetch = async (url, opts) => {
    const m = /bytes=(\d+)-(\d+)/.exec(opts.headers.Range);
    const start = Number(m[1]); const end = Math.min(Number(m[2]), bytes.length - 1);
    if (start > 0) {
      windowFetches++;
      // 1ª busca da janela do alvo = preFetch: falha. O scheduler
      // precisa buscar de novo e restaurar a posição.
      if (windowFetches === 1) {
        return { ok: false, status: 500, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      }
    }
    const slice = bytes.subarray(start, end + 1);
    return {
      ok: true, status: 206,
      headers: { get: (h) => (h === 'content-range' ? `bytes ${start}-${end}/${bytes.length}`
        : h === 'content-length' ? String(slice.length) : null) },
      arrayBuffer: async () => slice.slice().buffer,
    };
  };
  const fakeWindow = { MediaSource: FakeMediaSource };
  const fakeUrl = { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} };
  new Function('module', 'window', 'fetch', 'URL', engineSrc)(fakeModule, fakeWindow, fakeFetch, fakeUrl);

  const engine = fakeModule.exports.attach(video, 'https://cdn.example/movie.mp4', {
    initialTime: 8, segmentSeconds: 6, initialSegmentSeconds: 6,
  });
  assert.ok(engine, 'attach retornou engine');
  try {
    const deadline = Date.now() + 4000;
    while (video.currentTime < 7.9 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(windowFetches >= 2, `scheduler rebuscou a janela após o preFetch falhar (fetches=${windowFetches})`);
    assert.ok(video.currentTime >= 7.9,
      `currentTime restaurado pro alvo após o buffer cobrir (atual=${video.currentTime})`);
  } finally {
    engine.destroy();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('item2 guardas: pendingRestore retido e consumido só com cobertura', () => {
  const src = read('public/mp4-mse-engine.js');
  assert.ok(src.includes('pendingRestore = rp.restoreTime;'),
    'falha do preFetch retém o alvo em pendingRestore');
  assert.ok(!src.includes('if (!result || !pendingRestore) restoring = false;'),
    'guard antigo que perdia o alvo (e tratava 0 como ausência) removido');
  assert.match(src, /function tryApplyPendingRestore\(\)/);
  assert.match(src, /target >= r\.start - 0\.25 && target <= r\.end - 0\.1/,
    'restore só com o buffer cobrindo o alvo');
});

// ── Item 7: StreamTape peek timeout aborta o fetch ───────────────────────

let tapeApi;
const nativeFetch = global.fetch;
before(async () => {
  const out = await esbuild.build({
    stdin: { contents: "export * from './server/services/streamtapeMediaProxy';", loader: 'ts', resolveDir: root },
    bundle: true, platform: 'node', packages: 'external', format: 'cjs', write: false,
  });
  const filename = path.join(root, 'tests/virtual-streamtape-peek.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(out.outputFiles[0].text, filename);
  tapeApi = compiled.exports;
});
after(() => { global.fetch = nativeFetch; });

test('item7: StreamTape peek travado aborta o fetch e o retry entrega', async () => {
  const signals = [];
  let calls = 0;
  global.fetch = async (url, opts) => {
    signals.push(opts.signal);
    calls++;
    if (calls === 1) {
      // Headers ok, corpo que nunca manda o 1º byte.
      return new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': '4' },
      });
    }
    return new Response(Buffer.from('abcd'), {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': '4' },
    });
  };
  const req = { headers: {} };
  const res = new EventEmitter();
  res.writableEnded = false; res.headersSent = false; res._status = 200; res._chunks = [];
  res.status = function (c) { this._status = c; return this; };
  res.setHeader = function () { return this; };
  res.removeHeader = function () {};
  res.flushHeaders = function () { this.headersSent = true; };
  res.write = function (chunk) { this._chunks.push(Buffer.from(chunk)); return true; };
  res.end = function (chunk) {
    if (chunk) this._chunks.push(Buffer.from(chunk));
    this.writableEnded = true; this.emit('finish'); return this;
  };
  res.destroy = function () { this.destroyed = true; };

  await tapeApi.proxyStreamtapeMedia(req, res, {
    url: 'https://video.tapecontent.net/old.mp4',
    fileId: 'peek-fixture',
    timeoutMs: 60,
    refresh: async () => 'https://video.tapecontent.net/fresh.mp4',
  });
  assert.equal(signals[0].aborted, true, 'peek timeout abortou o fetch travado');
  assert.equal(calls, 2, 'retry com token fresco aconteceu');
  assert.equal(Buffer.concat(res._chunks).toString(), 'abcd');
  assert.equal(res._status, 200);
});

test('item7 guardas MixDrop: peek aborta, retry tem timeout de headers, controller por fetch', () => {
  const src = read('server/routes/mixdrop.ts');
  const dl = src.slice(src.indexOf('let activeController'));
  assert.match(dl, /const fetchUpstream = async/);
  assert.match(dl, /setTimeout\(\(\) => controller\.abort\(\), 10000\)/,
    'timeout de headers armado em cada fetch');
  assert.match(dl, /const retry = await fetchUpstream\(\);/,
    'retryUpstream passa pelo fetch com timeout (não fetch cru)');
  assert.match(dl, /fetchController\.abort\(\);\s*\n\s*reject\(new Error\("peek timeout"\)\)/,
    'peek timeout aborta o fetch, não só rejeita a corrida');
  assert.ok(!dl.includes('signal: controller.signal, headers: upstreamHeaders });\n          } catch { /* cai no 502'),
    'sem fetch de retry herdando signal sem timer');
});

// ── Item 4: guarda (comportamento coberto em live-refresh-…) ─────────────

test('item4 guarda: bolo usa watcher antes do disco no caminho normal', () => {
  const src = read('server/routes/bolodechocolate.ts');
  assert.ok(src.includes('let saimoDash = getSaimoLiveDashSource(canal) || getSaimoDashSource(canal);'));
  assert.ok(!src.includes('forceRefresh\n      ? getSaimoLiveDashSource'),
    'ordem não depende mais de refresh forçado');
});
