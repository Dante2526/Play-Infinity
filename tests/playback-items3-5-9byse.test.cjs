// Itens 3, 5 e 9-BYSE (bateria 2026-12-16):
// 3. Saimo MP4(Turbo)->HLS perdia posição/rate/volume/muted no
//    removeAttribute+load (HLS->MP4 já salvava). Irmãos de família/
//    recovery que recarregam a fonte idem (streamtape/mixdrop recovery).
// 5. Saimo/Vidara/AniDigital: PLAY após pausa longa recriava o HLS e
//    dava play síncrono no vídeo desanexado; Saimo sem userPaused
//    tocava sozinho após recovery pausado.
// 9-BYSE. Renovação pós-pausa longa com play().catch cego (gesto
//    expirado engolia NotAllowedError); SEEK_RELATIVE/SKIP_INTRO
//    deferidos sem appliedInitial=false. Irmãos: play de recovery/
//    renovação com catch cego e seek deferido sem rearmar.
// Sem rede/bun/node_modules: wrappers reais via _prod-extract + vm,
// guardas de fonte onde o wrapper exige catálogo/rota completa.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadProduction } = require('./_prod-extract.cjs');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// ABR_ESTIMATE_EXPRESSION é dependência livre dos builders (import de
// playerAbr): injeta a expressão REAL de produção, não um stub — o vm
// abaixo avalia a mesma expressão que vai pro navegador.
const { ABR_ESTIMATE_EXPRESSION } = loadProduction(
  'server/utils/playerAbr.ts', ['ABR_ESTIMATE_EXPRESSION']);
const stubs = {
  buildPlayerAudioNormalizerScript: () => '',
  SCRUB_CAPTURE_SCRIPT: '',
  ABR_ESTIMATE_EXPRESSION,
  HLS_PLAYER_ASSET_URL: '/api/player-assets/hls-test.js',
};
const streamberry = loadProduction(
  'server/services/streamberryResolver.ts', ['buildStreamberryWrapperHtml'], stubs);
const anidigital = loadProduction(
  'server/services/anidigitalResolver.ts', ['buildAnidigitalWrapperHtml'], stubs);
const byse = loadProduction(
  'server/services/byse/core.ts', ['buildByseWrapperHtml'], stubs);

function runWrapper(html, { readyState = 1 } = {}) {
  const listeners = {}; const winListeners = {}; const messages = [];
  const parent = { postMessage: (x) => messages.push(x) };
  const clock = { now: 1_000_000 };
  const v = {
    currentTime: 0, readyState, duration: 3600, paused: true, muted: false,
    volume: 1, playbackRate: 1, buffered: { length: 0 }, playCalls: 0,
    addEventListener: (k, f) => ((listeners[k] ||= []).push(f)),
    removeEventListener: () => {},
    canPlayType: () => false,
    play() { this.playCalls++; this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {},
  };
  const instances = [];
  class FakeHls {
    constructor(opts) { this.opts = opts; this.handlers = {}; this.destroyed = false; instances.push(this); }
    loadSource() {} attachMedia() {}
    on(ev, fn) { this.handlers[ev] = fn; }
    destroy() { this.destroyed = true; }
  }
  FakeHls.isSupported = () => true;
  FakeHls.Events = {
    MANIFEST_PARSED: 'mp', ERROR: 'err', FRAG_LOADED: 'fl',
    FRAG_BUFFERED: 'fb', AUDIO_TRACKS_UPDATED: 'atu',
  };
  FakeHls.ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
  FakeHls.ErrorDetails = { MANIFEST_LOAD_ERROR: 'manifestLoadError', MANIFEST_LOAD_TIMEOUT: 'manifestLoadTimeout' };
  const window = {
    parent, location: { href: 'https://example.invalid/wrapper' },
    addEventListener: (k, f) => (winListeners[k] = f), Hls: FakeHls,
  };
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  vm.runInNewContext(script, {
    window, document: { getElementById: () => v },
    setInterval: () => 1, clearInterval: () => {},
    setTimeout: () => 1, clearTimeout: () => {},
    Date: { now: () => clock.now },
  });
  return {
    v, listeners, messages, instances, clock,
    cmd: (data) => winListeners.message({ source: parent, data }),
    fire: (name) => (listeners[name] || []).forEach((f) => f()),
  };
}

for (const [name, build] of [
  ['vidara/streamberry', (t) => streamberry.buildStreamberryWrapperHtml('/api/x?u=1', t, 'dub', 'Vidara HD')],
  ['anidigital', (t) => anidigital.buildAnidigitalWrapperHtml('/api/x?u=1', t, 'leg')],
]) {
  test(`5 ${name}: pausa longa recria HLS sem play síncrono; MANIFEST_PARSED toca e restaura rate/volume`, async () => {
    const w = runWrapper(build(0));
    // vm sem navigator: a expressão ABR real cai no default de 4 Mbps.
    assert.equal(w.instances[0].opts.abrEwmaDefaultEstimate, 4_000_000,
      'ABR inline avaliado no wrapper (sem sinal: 4 Mbps)');
    w.instances[0].handlers.mp();
    assert.equal(w.v.playCalls, 1, 'autoplay inicial');
    await Promise.resolve(); // limpa autoPlayInFlight do play inicial
    w.v.currentTime = 900;
    w.v.playbackRate = 1.5;
    w.v.volume = 0.4;
    w.cmd({ type: 'PAUSE' });
    w.clock.now += 121_000;
    const before = w.v.playCalls;
    w.cmd({ type: 'PLAY' });
    assert.equal(w.instances.length, 2, 'recriou a instância');
    assert.equal(w.instances[0].destroyed, true);
    assert.equal(w.instances[1].opts.startPosition, 900, 'retoma na posição');
    assert.equal(w.v.playCalls, before, 'sem play síncrono no vídeo desanexado');
    // destroy+attach/load resetam rate/volume no elemento real:
    w.v.playbackRate = 1; w.v.volume = 1;
    w.instances[1].handlers.mp();
    assert.equal(w.v.playCalls, before + 1, 'MANIFEST_PARSED dá o play');
    assert.equal(w.v.playbackRate, 1.5, 'rate restaurado');
    assert.equal(w.v.volume, 0.4, 'volume restaurado');
  });

  test(`5 ${name}: recovery de rede pausado não toca sozinho (userPaused)`, () => {
    const w = runWrapper(build(0));
    w.instances[0].handlers.mp();
    w.v.currentTime = 900;
    w.cmd({ type: 'PAUSE' });
    const before = w.v.playCalls;
    w.instances[0].handlers.err(null, { fatal: true, type: 'networkError', details: 'fragLoadError' });
    assert.equal(w.instances.length, 2, 'recovery recriou');
    w.instances[1].handlers.mp();
    assert.equal(w.v.playCalls, before, 'pausado pelo usuário não autoplaya');
    assert.equal(w.v.paused, true);
  });

  test(`9-irmão ${name}: SKIP_INTRO antes do metadata defere sobre initialSeek`, () => {
    const w = runWrapper(build(100), { readyState: 0 });
    w.cmd({ type: 'SKIP_INTRO', seconds: 40 });
    w.v.readyState = 1;
    w.fire('loadedmetadata');
    assert.equal(w.v.currentTime, 140, 'applySeek aplica o alvo do skip, não o initialSeek velho');
  });
}

test('9-BYSE: SEEK_RELATIVE e SKIP_INTRO deferidos rearmam appliedInitial', () => {
  for (const [cmd, expected] of [
    [{ type: 'SEEK_RELATIVE', seconds: 30 }, 130],
    [{ type: 'SKIP_INTRO', seconds: 75 }, 175],
  ]) {
    const w = runWrapper(byse.buildByseWrapperHtml('/api/x?u=1', 'fid', 100), { readyState: 0 });
    assert.equal(w.instances[0].opts.abrEwmaDefaultEstimate, 4_000_000,
      'ABR inline avaliado no wrapper Byse (sem sinal: 4 Mbps)');
    w.cmd(cmd);
    w.v.readyState = 1;
    w.v.duration = 900;
    w.fire('loadedmetadata');
    assert.equal(w.v.currentTime, expected, `${cmd.type} deferido aplicado no metadata`);
  }
});

test('3 Saimo: MP4->HLS captura antes do removeAttribute; HLS->MP4 idem', () => {
  const saimo = read('server/routes/saimoRoutes.ts');
  const errBlock = saimo.slice(saimo.indexOf('v.addEventListener("error"'));
  const captureAt = errBlock.indexOf('capturePlaybackState()');
  const removeAt = errBlock.indexOf('removeAttribute("src")');
  assert.ok(captureAt >= 0 && removeAt > captureAt, 'captura antes de resetar o elemento');
  assert.match(errBlock, /initialSeek = savedPos;\s*\n\s*appliedInitial = false;/);
  // Caminho inverso e recriação usam a mesma captura/restauração.
  assert.match(saimo, /var savedPos = capturePlaybackState\(\);\s*\n\s*initialSeek = savedPos; appliedInitial = false;/);
  assert.match(saimo, /function recreateHlsAtPosition\(\) \{\s*\n\s*capturePlaybackState\(\);/);
  assert.match(saimo, /MANIFEST_PARSED, function\(\) \{\s*\n\s*pickTracks\(\);\s*\n\s*restorePlaybackPrefs\(\);\s*\n\s*autoPlay\(\);/);
  assert.match(saimo, /pendingRate = v\.playbackRate \|\| 1;/);
  assert.match(saimo, /pendingVolume = typeof v\.volume === "number" \? v\.volume : 1;/);
  assert.match(saimo, /pendingMuted = !!v\.muted;/);
});

test('5 Saimo: userPaused segura autoPlay e resumeAfterLongPause pula play síncrono', () => {
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /function autoPlay\(\) \{[\s\S]{0,400}?if \(userPaused\) return;/);
  assert.match(saimo, /if \(d\.type === "PAUSE" && v\) \{ userPaused = true;/);
  assert.match(saimo, /recreateHlsAtPosition\(\);\s*\n\s*return true;/);
  assert.equal((saimo.match(/if \(resumeAfterLongPause\(\)\) \{ sendStatus\(\); return; \}/g) || []).length, 2,
    'PLAY e TOGGLE_PLAY pulam o play síncrono');
});

test('9-BYSE: renovação usa playOrMutedFallback, sem catch cego', () => {
  const routes = read('server/routes/byseRoutes.ts');
  assert.ok(!routes.includes('v.play().catch(function(){})'), 'nenhum play cego na renovação');
  assert.ok((routes.match(/playOrMutedFallback\(\)/g) || []).length >= 2,
    'onMeta + catch da renovação');
  const core = read('server/services/byse/core.ts');
  assert.match(core, /else \{ initialSeek = relTarget; appliedInitial = false; \} pausedPosition = relTarget;/);
});

test('9-irmãos: play de recovery/renovação sem catch cego; reload restaura prefs', () => {
  const tape = read('server/services/streamtapeRecovery.ts');
  assert.match(tape, /savedRate = video\.playbackRate/);
  assert.match(tape, /err\.name !== 'NotAllowedError'/);
  assert.match(tape, /WATCHPLAY_AUTOPLAY_MUTED/);
  const mix = read('server/services/mixdropRecovery.ts');
  assert.match(mix, /function playWithMutedFallback/);
  assert.match(mix, /savedRate = video\.playbackRate/);
  assert.ok(!mix.includes('video.play().catch(() => {});'));
  const native = read('server/routes/nativePlayerRoutes.ts');
  assert.match(native, /function playOrMutedFallback\(\)/);
  assert.equal((native.match(/playOrMutedFallback\(\)/g) || []).length >= 4, true,
    'seeked + timeout + toggle (+ definição)');
  const myembed = read('server/routes/myembedRoutes.ts');
  assert.match(myembed, /_vipWasPlayingBeforeOffline[\s\S]{0,400}?NotAllowedError/);
  assert.match(myembed, /_vipFallbackWasPlaying[\s\S]{0,400}?NotAllowedError/);
  const watch = read('server/routes/watchplayerRoutes.ts');
  assert.match(watch, /piUserPaused[\s\S]{0,300}?NotAllowedError/);
});
