// StreamTape MSE: prazo de 8s pro primeiro frame, diagnóstico via
// postMessage e recovery não cego sob MSE (Rauls S1E5 frio, 2026-12-12).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const routes = fs.readFileSync(path.join(root, 'server/routes/streamtapeRoutes.ts'), 'utf8');
const modal = fs.readFileSync(path.join(root, 'src/components/VideoPlayerModal.tsx'), 'utf8');
const recoverySrc = fs.readFileSync(path.join(root, 'server/services/streamtapeRecovery.ts'), 'utf8');

test('iframe: prazo MSE de 8s força nativo uma vez e playing cancela', () => {
  assert.match(routes, /mseDeadlineTimer = setTimeout\(function \(\) \{[\s\S]*?mseNative\("mse_timeout"\)[\s\S]*?\}, 8000\)/);
  assert.match(routes, /addEventListener\("playing"[\s\S]*?clearTimeout\(mseDeadlineTimer\)/);
  // Guard anti-loop MSE<->nativo preservado.
  assert.match(routes, /if \(window\.__piMseNative\) return;/);
  // Posição inicial preservada no fallback.
  // initialSeek so vale antes de aplicar/tocar: seek pro inicio (0)
  // nao volta p/ a retomada no fallback MSE->nativo (item 38).
  assert.match(routes, /var pos = v\.currentTime \|\| \(!appliedInitial && !hasEverPlayed \? initialSeek : 0\) \|\| 0;/);
});

test('iframe: diagnóstico mse_timeout/mse_codec/mse_fatal/native_error via postMessage', () => {
  assert.match(routes, /type: "WATCHPLAY_DIAGNOSTIC", provider: "srv_streamtape"/);
  assert.match(routes, /codec_unsupported[\s\S]*?"mse_codec"/);
  assert.match(routes, /reportDiagnostic\("native_error"\)/);
  // Modal só registra: não aciona fallback nem esconde servidor.
  assert.match(modal, /WATCHPLAY_DIAGNOSTIC[\s\S]*?console\.info/);
});

test('console: logs MixDrop sem fileId e AbortError da skin só em debug', () => {
  const hook = fs.readFileSync(path.join(root, 'src/hooks/useProviderFileIds.ts'), 'utf8');
  const skin = fs.readFileSync(path.join(root, 'src/components/NetflixPlayerSkin.tsx'), 'utf8');
  assert.ok(!/fileId: \$\{result\}|fileId HD: \$\{/.test(hook + modal), 'fileId não vai pro console');
  assert.match(skin, /name === "AbortError"\) console\.debug/);
});

test('recovery sob MSE: erro/stall força nativo via onMseFailure, sem duplicar', () => {
  assert.match(recoverySrc, /onMseFailure\?: \(reason: string\) => void/);
  assert.match(routes, /onMseFailure: function\(reason\) \{ if \(mseNativeFn\) mseNativeFn\(reason\); \}/);

  // Simulação com mock: extrai a factory do TS removendo tipos de forma
  // grosseira não é viável; valida o comportamento pela fonte serializável
  // usando vm sobre uma versão JS mínima equivalente dos guards.
  const src = recoverySrc
    .replace(/export function createStreamtapeRecovery\(video: HTMLVideoElement, options: \{[\s\S]*?\}\) \{/, 'function createStreamtapeRecovery(video, options) {')
    .replace(/function reportMseFailure\(reason: string\)/, 'function reportMseFailure(reason)')
    .replace(/async function get\(url: string\)/, 'async function get(url)')
    .replace(/let timer: ReturnType<typeof setTimeout> \| undefined;/, 'let timer;')
    .replace(/let stallTimer: ReturnType<typeof setTimeout> \| undefined;/, 'let stallTimer;')
    .replace(/let controller: AbortController \| undefined;/, 'let controller;')
    .replace(/async function recover\(alternate = false\)/, 'async function recover(alternate)')
    .replace(/let data: any;/, 'let data;')
    .replace(/let pendingRecover: boolean \| null = null;/, 'let pendingRecover = null;')
    .replace(/setPaused\(paused: boolean\)/, 'setPaused(paused)')
    .replace(/seek\(time: number\)/, 'seek(time)')
    .replace(/new Set<string>\(\)/g, 'new Set()')
    .replace(/\(window as any\)/g, 'window')
    .replace(/controller!\.signal/g, 'controller.signal');
  const listeners = {};
  const video = {
    src: 'blob:fake', paused: false, error: { code: 4 },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    play: () => Promise.resolve(), load: () => {},
  };
  const calls = [];
  const context = {
    window: { __piMseEngine: {}, __piMseNative: false },
    setTimeout, clearTimeout, console,
    fetch: () => Promise.reject(new Error('offline')),
    AbortController,
  };
  vm.createContext(context);
  const factory = vm.runInContext(src + '\ncreateStreamtapeRecovery;', context);
  factory(video, {
    fileId: 'fixture',
    context: { id: 336108, season: 1, episode: 5 },
    getTime: () => 0,
    onFatal: () => calls.push('fatal'),
    onMseFailure: (reason) => calls.push(reason),
  });
  listeners.error();
  listeners.error();
  assert.deepEqual(calls, ['mse_error'], 'força nativo uma vez, sem fatal duplicado');
});
