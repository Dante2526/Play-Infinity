// Regression: BYSE renewal used to be single-shot per session and, if the
// renewed manifest never produced loadedmetadata, the fatal swallowed while
// `renewing` left an endless spinner with no fallback to the modal.
// This extracts the renewal JS injected by byseRoutes.ts and runs it in a vm
// with fake timers/fetch/video, so no node_modules or network are needed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'byseRoutes.ts'), 'utf8');

function extractRenewalScript() {
  const state = source.match(/var fatalReported = false; var renewalAttempted[^`]*;/);
  assert.ok(state, 'renewal state declaration not found in byseRoutes.ts');
  const stateJs = state[0].replace('${JSON.stringify(resolved.fileId)}', '"file-a"');

  const start = source.indexOf('`function reportFatal(reason, resume) {') + 1;
  assert.ok(start >= 0, 'injected reportFatal not found in byseRoutes.ts');
  const endMarker = '\n        }`);';
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, 'end of injected reportFatal not found');
  const injected = source
    .slice(start, end + '\n        }'.length)
    .replace('${JSON.stringify(renewal)}', '"/api/byse-resolve?id=1"');
  assert.doesNotMatch(injected, /\$\{/, 'unreplaced template interpolation in extracted JS');

  // The injected block is the head of reportFatal; the generated player then
  // falls through to the original body in core.ts, stubbed here as posting
  // the fatal error to the modal exactly once.
  return stateJs + '\n' + injected + `
      if (fatalReported) return;
      fatalReported = true;
      posted.push(reason);
    }
    ({ reportFatal: reportFatal, state: function () {
      return { renewing: renewing, renewalCount: renewalCount, fatalReported: fatalReported, currentFileId: currentFileId };
    } });`;
}

function makePlayer() {
  let now = 1000000;
  let timerSeq = 0;
  const timers = new Map();
  const listeners = {};
  const posted = [];
  let fetchCalls = 0;
  const v = {
    currentTime: 100, paused: false, duration: 7200, readyState: 4,
    addEventListener(k, fn, o) { (listeners[k] ||= []).push({ fn, once: !!(o && o.once) }); },
    removeEventListener(k, fn) { listeners[k] = (listeners[k] || []).filter(e => e.fn !== fn); },
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  const sandbox = {
    v, posted,
    // Browser global the wrapper script runs with; renewal now also
    // publishes the fresh source for scrub capture on window.
    window: {},
    renewing: false, pausedAt: null, pausedPosition: 100, initialSeek: 0,
    desiredPaused: false, appliedInitial: true, streamUrl: '',
    Date: { now: () => now },
    AbortController,
    setTimeout(fn, ms) { const id = ++timerSeq; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    startHls() {},
    // Definido no wrapper real (core.ts); a renovação injetada chama
    // ele em vez de v.play().catch cego (item 9-BYSE).
    playOrMutedFallback() { v.play(); },
    fetch() {
      fetchCalls++;
      const n = fetchCalls;
      return Promise.resolve({
        ok: true,
        json: async () => ({ proxyUrl: '/api/byse-stream?ticket=' + n, fileId: 'file-' + n }),
      });
    },
  };
  const api = vm.runInNewContext(extractRenewalScript(), sandbox);
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); await new Promise(r => setImmediate(r)); };
  const advance = ms => {
    now += ms;
    for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); }
  };
  const emit = k => {
    const events = listeners[k] || [];
    listeners[k] = events.filter(e => !e.once);
    for (const e of events) e.fn();
  };
  return { api, v, posted, flush, advance, emit, fetches: () => fetchCalls, window: sandbox.window };
}

test('source no longer gates renewal on a single per-session attempt', () => {
  assert.doesNotMatch(source, /if \(resume\) renewalAttempted = false/);
  assert.doesNotMatch(source, /if \(!renewalAttempted\)/);
  assert.match(source, /renewalCount < 8/);
  assert.match(source, /Date\.now\(\) - lastRenewalAt >= 30000/);
  assert.match(source, /renewalGuardTimer = setTimeout|renewalGuardTimer=setTimeout/);
});

test('renewed manifest without loadedmetadata reaches the modal instead of spinning forever', async () => {
  const p = makePlayer();
  p.api.reportFatal('manifest expired');
  await p.flush();
  assert.equal(p.fetches(), 1);
  assert.equal(p.api.state().renewing, true);
  // Fatal from the renewed manifest while renewing is swallowed...
  p.api.reportFatal('renewed manifest failed');
  assert.deepEqual(p.posted, []);
  // ...but the guard timer must surface it once metadata never arrives.
  p.advance(15000);
  await p.flush();
  assert.equal(p.api.state().renewing, false);
  assert.deepEqual(p.posted, ['manifest expired']);
  // Late metadata from the dead source must not resurrect playback state.
  p.v.currentTime = 0;
  p.emit('loadedmetadata');
  assert.equal(p.v.currentTime, 0);
});

test('metadata arriving before the guard completes renewal with no fatal', async () => {
  const p = makePlayer();
  p.api.reportFatal('manifest expired');
  await p.flush();
  // Field-wise: the object is created inside the vm realm.
  assert.equal(p.window.__PI_SCRUB_SOURCE__?.url, '/api/byse-stream?ticket=1',
    'renewal publishes the fresh source for scrub capture');
  assert.equal(p.window.__PI_SCRUB_SOURCE__?.kind, 'hls');
  p.v.currentTime = 0;
  p.emit('loadedmetadata');
  assert.equal(p.api.state().renewing, false);
  assert.equal(p.v.currentTime, 100, 'position restored after renewal');
  p.advance(120000);
  await p.flush();
  assert.deepEqual(p.posted, []);
});

test('a second expiry later in the film renews again (not once per session)', async () => {
  const p = makePlayer();
  p.api.reportFatal('first expiry');
  await p.flush();
  p.emit('loadedmetadata');
  p.advance(31000);
  p.api.reportFatal('second expiry');
  await p.flush();
  assert.equal(p.fetches(), 2);
  p.emit('loadedmetadata');
  assert.deepEqual(p.posted, []);
  assert.equal(p.api.state().renewalCount, 2);
});

test('immediate re-failure inside the cooldown goes to the modal, no renewal loop', async () => {
  const p = makePlayer();
  p.api.reportFatal('first expiry');
  await p.flush();
  p.emit('loadedmetadata');
  p.advance(5000);
  p.api.reportFatal('dead again right away');
  await p.flush();
  assert.equal(p.fetches(), 1, 'cooldown blocks a second renewal');
  assert.deepEqual(p.posted, ['dead again right away']);
});

test('renewal budget caps a persistently dying source', async () => {
  const p = makePlayer();
  for (let i = 0; i < 8; i++) {
    p.api.reportFatal('expiry ' + i);
    await p.flush();
    p.emit('loadedmetadata');
    p.advance(31000);
  }
  assert.equal(p.fetches(), 8);
  p.api.reportFatal('ninth expiry');
  await p.flush();
  assert.equal(p.fetches(), 8, 'budget exhausted: no ninth renewal');
  assert.deepEqual(p.posted, ['ninth expiry']);
});
