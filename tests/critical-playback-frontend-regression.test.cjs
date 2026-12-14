const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const build = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/services/playbackStartup.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  define: { 'import.meta.env.VITE_PROXY_URL': '""' },
});
const m = new Module(__filename, module);
m._compile(build.outputFiles[0].text, __filename);
const api = m.exports;

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// --- Watchdog: status que prova reprodução --------------------------------

test('status esparso, 2x e resume longo contam como reprodução iniciada', () => {
  // Player que reporta a cada ~2s: diff >= 1.5 nunca satisfazia o critério antigo.
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 12, lastKnownTime: 10, isPaused: false, duration: 3600, readyState: 4,
  }), true);
  // Reprodução em 2x: diff = 2 por segundo de parede.
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 102, lastKnownTime: 100, isPaused: false, duration: 3600, readyState: 3,
  }), true);
  // Resume em 600s com readyState baixo, mas tocando e com duração conhecida.
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 600.4, lastKnownTime: 600, isPaused: false, duration: 3600, readyState: 1,
  }), true);
  // Sem sinal explícito de pausa, avanço do relógio é a prova disponível.
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 5, lastKnownTime: 3, isPaused: undefined, duration: 3600,
  }), true);
  // Posição já adiantada com sinal explícito de tocando, mesmo sem avanço
  // entre este status e a posição conhecida (primeiro status pós-resume).
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 600, lastKnownTime: 600, isPaused: false, duration: 3600, readyState: 2,
  }), true);
});

test('status pausado ou sem mídia não conta como reprodução iniciada', () => {
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 600, lastKnownTime: 600, isPaused: true, duration: 3600, readyState: 4,
  }), false);
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 0, lastKnownTime: 0, isPaused: false, duration: 3600, readyState: 4,
  }), false);
  // Tocando declarado, mas sem duração e sem avanço: ainda é só promessa.
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: 0.5, lastKnownTime: 0.5, isPaused: false, duration: 0, readyState: 1,
  }), false);
  assert.equal(api.isPlaybackStartedStatus({
    incomingTime: Number.NaN, lastKnownTime: 0, isPaused: false, duration: 3600,
  }), false);
});

// --- Limites de startup por contrato ---------------------------------------

test('startupMediaLimit: contrato documentado sem spinner eterno com alternativa', () => {
  assert.equal(api.startupMediaLimit('srv_byse', false, false), 45000);
  // StreamTape: 8s de prazo MSE + abertura nativa (20s solo, 14s com alternativa).
  assert.equal(api.startupMediaLimit('srv_streamtape', false, false), 20000);
  assert.equal(api.startupMediaLimit('srv_streamtape', true, false), 14000);
  assert.equal(api.startupMediaLimit('srv_streamtape', false, true), 14000);
  assert.equal(api.startupMediaLimit('srv_mixdrop', false, false), 18000);
  for (const key of ['srv_mixdrop', 'srv_saimo_hls', 'srv_vip']) {
    assert.equal(api.startupMediaLimit(key, true, false), 12000, `${key} com alternativa`);
    assert.equal(api.startupMediaLimit(key, false, true), 12000, `${key} preparado`);
  }
  // Byse frio com alternativa: 14,5s (resolução server-side não entrega
  // metadados antes de fechar; 12s matava a primeira tentativa).
  assert.equal(api.startupMediaLimit('srv_byse', true, false), 14500, 'srv_byse frio com alternativa');
  assert.equal(api.startupMediaLimit('srv_byse', false, true), 12000, 'srv_byse preparado');
});

// --- Live: quando esquecer servidores que falharam --------------------------

test('live só esquece falhas após reprodução estável comprovada', () => {
  const stable = {
    fragBuffered: true, stablePlaybackMs: 10000, currentTimeAdvancedSec: 9,
    paused: false, muted: false,
  };
  assert.equal(api.shouldClearLiveServerFailures(stable), true);
  // Manifesto/metadados sem fragmento bufferizado nunca limpa (loop eterno).
  assert.equal(api.shouldClearLiveServerFailures({ ...stable, fragBuffered: false }), false);
  // Fragmento bufferizado mas ainda sem janela estável (guarda de AC-3 decide ~1,5s).
  assert.equal(api.shouldClearLiveServerFailures({ ...stable, stablePlaybackMs: 2000, currentTimeAdvancedSec: 2 }), false);
  // Tempo de parede passou, mas o currentTime não avançou (stall).
  assert.equal(api.shouldClearLiveServerFailures({ ...stable, currentTimeAdvancedSec: 0.2 }), false);
  // Pausado ou mudo: guarda de AC-3 não rodou, histórico precisa sobreviver.
  assert.equal(api.shouldClearLiveServerFailures({ ...stable, paused: true }), false);
  assert.equal(api.shouldClearLiveServerFailures({ ...stable, muted: true }), false);
});

// --- Wiring (complemento comportamental acima) ------------------------------

test('watchdog do modal consulta health OU confirmed, nunca só um deles', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.ok(!modal.includes('plan?healthPlaybackStartedRef.current:playbackConfirmedRef.current'),
    'watchdog não pode ignorar playbackConfirmed quando há plano de startup');
  assert.match(modal, /healthPlaybackStartedRef\.current\|\|playbackConfirmedRef\.current/);
  assert.match(modal, /isPlaybackStartedStatus\(\{/);
});

test('S/N/F têm um único dono (skin) e ambos os handlers ignoram modificadores', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const shortcuts = read('src/utils/playerKeyboardShortcuts.ts');
  // Modal não trata atalho nenhum (nem S/N/F, nem P): dono único é a skin.
  assert.ok(!/e\.key === "[snfp]"/i.test(modal), 'modal não pode tratar S/N/F/P');
  assert.doesNotMatch(modal, /window\.addEventListener\("keydown"/, 'modal sem listener de teclado próprio');
  // Skin delega ao resolvedor puro, que ignora modificadores.
  assert.match(skin, /resolvePlayerShortcut\(e,/);
  assert.match(shortcuts, /if \(e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey\) return null;/);
  for (const key of ['f', 's', 'n']) {
    assert.match(shortcuts, new RegExp(`case "${key}":`), `resolvedor trata ${key.toUpperCase()}`);
  }
});

test('live não limpa falhas em MANIFEST_PARSED nem em loadedmetadata', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  const manifestBlock = live.slice(live.indexOf('Hls.Events.MANIFEST_PARSED'));
  assert.ok(!manifestBlock.slice(0, 400).includes('failedServersRef.current.clear()'),
    'MANIFEST_PARSED não prova reprodução');
  const nativeBlock = live.slice(live.indexOf('handleNativeLoadedMetadata'));
  assert.ok(!nativeBlock.slice(0, 400).includes('failedServersRef.current.clear()'),
    'loadedmetadata não prova reprodução');
  assert.match(live, /shouldClearLiveServerFailures\(\{/);
  assert.match(live, /noteStableLivePlayback\(true\)/);
});
