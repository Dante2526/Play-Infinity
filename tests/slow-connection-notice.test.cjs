const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/utils/playerPrefs.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const m = new Module(__filename + '.fixture', module);
m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
const { createSlowConnectionState, observeSlowConnection, tickSlowConnection } = m.exports;
const obs = (st, nowMs, timeSec, extra = {}) =>
  observeSlowConnection(st, { nowMs, timeSec, playing: true, buffering: null, ...extra });

test('reproduzindo liso nunca avisa, mesmo sem sinal de buffering', () => {
  let st = createSlowConnectionState(0);
  for (let i = 0; i <= 30; i++) st = obs(st, i * 1000, 100 + i);
  assert.equal(st.slow, false);
});

test('seek p/ trás tocando liso não avisa (baseline antigo era o falso positivo)', () => {
  let st = createSlowConnectionState(0);
  st = obs(st, 0, 500);
  st = obs(st, 1000, 490); // -10s
  for (let i = 1; i <= 15; i++) st = obs(st, 1000 + i * 1000, 490 + i);
  assert.equal(st.slow, false);
});

test('buffering=false explícito nunca avisa mesmo com relógio parado no status', () => {
  let st = createSlowConnectionState(0);
  for (let i = 0; i <= 20; i++) st = obs(st, i * 1000, 100, { buffering: false });
  assert.equal(st.slow, false);
});

test('buffering sustentado avisa após 4s; burst curto não pisca', () => {
  let st = createSlowConnectionState(0);
  st = obs(st, 0, 100, { buffering: true });
  st = obs(st, 2000, 100, { buffering: true });
  assert.equal(st.slow, false);
  st = obs(st, 4000, 100, { buffering: true });
  assert.equal(st.slow, true);
  // flap: bursts de 2s separados por avanço nunca mostram
  let f = createSlowConnectionState(0);
  for (let i = 0; i < 5; i++) {
    f = obs(f, i * 4000, 100 + i * 2, { buffering: true });
    f = obs(f, i * 4000 + 2000, 100 + i * 2, { buffering: true });
    f = obs(f, i * 4000 + 3000, 101 + i * 2, { buffering: false });
  }
  assert.equal(f.slow, false);
});

test('sem sinal de buffering, relógio parado só avisa após 12s', () => {
  let st = createSlowConnectionState(0);
  st = obs(st, 0, 100);
  assert.equal(tickSlowConnection(st, 11999).slow, false);
  assert.equal(tickSlowConnection(st, 12000).slow, true);
});

test('recuperação some após 1s saudável sustentado, sem piscar', () => {
  let st = createSlowConnectionState(0);
  st = obs(st, 0, 100, { buffering: true });
  st = obs(st, 4000, 100, { buffering: true });
  assert.equal(st.slow, true);
  st = obs(st, 5000, 101, { buffering: false });
  assert.equal(st.slow, true); // ainda dentro da histerese
  st = obs(st, 6000, 102, { buffering: false });
  assert.equal(st.slow, false);
});

test('pausa limpa o aviso e não avisa pausado', () => {
  let st = createSlowConnectionState(0);
  st = obs(st, 0, 100, { buffering: true });
  st = obs(st, 4000, 100, { buffering: true });
  assert.equal(st.slow, true);
  st = observeSlowConnection(st, { nowMs: 5000, timeSec: 100, playing: false, buffering: true });
  assert.equal(st.slow, false);
  assert.equal(tickSlowConnection(st, 60000).slow, false);
});

test('modal usa o tracker e download offline fica fora', () => {
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(modal, /observeSlowConnection\(slowTrackerRef\.current/);
  assert.match(modal, /tickSlowConnection\(slowTrackerRef\.current/);
  assert.match(modal, /!isOfflineMediaRef\.current\) \{\s*\n\s*slowTrackerRef\.current = observeSlowConnection/);
  assert.doesNotMatch(modal, /isSlowConnectionStall\(Date\.now\(\) - adv\.at\)/);
});
