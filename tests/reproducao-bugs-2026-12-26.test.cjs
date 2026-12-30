/** Simulação dos 5 bugs de reprodução 2026-12-26 (v1.5.148 sobre download v1.5.147). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');
const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
function loadTs(rel) {
  const build = esbuild.buildSync({ entryPoints: [path.join(root, rel)], bundle: true, platform: 'node', format: 'cjs', write: false, define: { 'import.meta.env.VITE_PROXY_URL': '""' } });
  const m = new Module(__filename, module); m._compile(build.outputFiles[0].text, __filename); return m.exports;
}
const engineSrc = read('public/mp4-mse-engine.js');
const fakeModule = { exports: {} };
new Function('module', 'window', engineSrc)(fakeModule, undefined);
const engine = fakeModule.exports;

test('bug1: bump na abertura gera frameClockKey novo (relógio cheio, não 100ms)', () => {
  const api = loadTs('src/services/playbackStartup.ts');
  const clock = api.createStartupMediaClock();
  assert.equal(clock.remaining('url:0', 12000, 0), 12000);
  assert.equal(clock.remaining('url:0', 12000, 60000), 100, 'mesma chave = bug');
  assert.equal(clock.remaining('url:999', 12000, 60000), 12000, 'epoch novo = limite cheio');
  const modal = read('src/components/VideoPlayerModal.tsx');
  const openAt = modal.indexOf('Ao abrir o modal ou mudar mídia');
  const bumpAt = modal.indexOf('bumpTransitionEpoch();', openAt);
  const nullAt = modal.indexOf('setActiveIframeUrl(null);', openAt);
  assert.ok(bumpAt > openAt && bumpAt < nullAt, 'bump antes de zerar URL na abertura');
});

test('bug2: MP4 não-intercalado vira ranges por track, fragmento monta das partes', () => {
  const mk = (handler, baseOff) => ({
    handler, trackId: handler === 'vide' ? 1 : 2, timescale: 1000, duration: 6000,
    hasCtts: false, elstMediaTime: 0, sampleEntryType: handler === 'vide' ? 'avc1' : 'mp4a',
    samples: Array.from({ length: 6 }, (_, i) => ({
      dts: i * 1000, cts: i * 1000, duration: 1000, size: 100,
      offset: baseOff + i * 100, isSync: i === 0,
    })),
  });
  // vídeo no início do arquivo, áudio 800MB depois (não-intercalado)
  const parsed = { mvhd: { timescale: 1000, duration: 6000 }, tracks: [mk('vide', 0), mk('soun', 800_000_000)] };
  const ranges = engine._computeWindowRanges(parsed, 0, 6);
  assert.equal(ranges.length, 2, 'dois ranges, não um span de 800MB');
  const total = ranges.reduce((a, r) => a + (r.end - r.start), 0);
  assert.ok(total <= 1200, `bytes úteis ${total}`);
  const parts = ranges.map(r => ({ start: r.start, bytes: new Uint8Array(r.end - r.start).fill(7) }));
  const frag = engine.buildFragment(parsed, parts, 0, 0, 6, 1);
  assert.ok(frag && frag.samplesVideo > 0 && frag.samplesAudio > 0);
  // ctts/elst/single-flight: guardas presentes
  assert.match(engineSrc, /offset > 2147483647/);
  assert.match(engineSrc, /sm\.cts -= elst/);
  assert.match(engineSrc, /\(resetPending \|\| activeReset\) && pendingRestore === null\) return;/);
  assert.match(engineSrc, /nextWindowStart >= frag\.windowEndSec - 0\.25/);
  assert.match(read('server/routes/streamtapeRoutes.ts'), /mp4-mse-engine\.js\?v=9/);
  assert.match(read('server/routes/mixdrop.ts'), /mp4-mse-engine\.js\?v=9/);
});

test('bug3: sessão Saimo carimbada no cliente + re-key prefer×chave', () => {
  const ps = loadTs('src/services/playerServers.ts');
  const healthUrl = '/api/saimo-proxy-iframe?id=123&type=tv&s=1&e=2&prefer=mp4&audio=leg';
  const stamped = ps.withSaimoSessionParam(healthUrl, 'sess-1');
  assert.match(stamped, /session=sess-1/);
  assert.match(stamped, /prefer=mp4/); assert.match(stamped, /audio=leg/);
  assert.equal(ps.withSaimoSessionParam('/api/byse-proxy-iframe?x=1', 's'), '/api/byse-proxy-iframe?x=1');
  const api = loadTs('src/services/playbackStartup.ts');
  const out = api.rekeySaimoSelection('srv_saimo_hls', ['srv_saimo_hls', 'srv_byse'],
    { srv_saimo_hls: healthUrl }, { srv_saimo_hls: { state: 'available', mediaKind: 'mp4' } });
  assert.equal(out.selected, 'srv_saimo_mp4');
  assert.deepEqual(out.candidates, ['srv_saimo_mp4', 'srv_byse']);
  assert.equal(out.urls.srv_saimo_mp4, healthUrl);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /stampSaimoUrls\(result\.urls\)/);
});

test('bug4: resumePlay limpa flag e retoma em todos os wrappers', () => {
  const files = {
    'server/routes/saimoRoutes.ts': /d\.resumePlay\) \{ userPaused = false; pausedAtMs = null; \}/,
    'server/routes/streamtapeRoutes.ts': /d\.resumePlay\) \{ userPaused = false; recovery\.setPaused\(false\); \}/,
    'server/services/byse/core.ts': /d\.resumePlay\) \{ desiredPaused = false; pausedAt = null; \}/,
    'server/services/anidigitalResolver.ts': /d\.resumePlay\) \{ userPaused = false; pausedAtMs = null; \}/,
    'server/services/streamberryResolver.ts': /d\.resumePlay\) \{ userPaused = false; pausedAtMs = null; \}/,
    'server/routes/animeStreamRoutes.ts': /e\.data\.resumePlay && v && v\.paused/,
    'server/routes/nativePlayerRoutes.ts': /cmd\.resumePlay\) resumePlayIntent = true/,
    'server/routes/myembedRoutes.ts': /e\.data\.resumePlay\) _userPauseIntent = false/,
  };
  for (const [f, re] of Object.entries(files)) assert.match(read(f), re, f);
  // resumePlay:false não toca: nenhum play incondicional novo nos seeks
  assert.ok(!/if \(!d\.resumePlay\)[^\n]*play/.test(read('server/routes/saimoRoutes.ts')));
});

test('bug5: graça MSE→nativo 9s na retomada + status imediato', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /lastKnownTimeRef\.current > 2 \|\| \/sourcebuffer\|append_failed\/\.test\(String\(event\.data\.reason \|\| ''\)\) \? 9000 : 4500/);
  assert.match(read('server/routes/streamtapeRoutes.ts'), /readySent = false;/);
  assert.match(read('server/routes/mixdrop.ts'), /loadedmetadata", function\(\) \{ sendStatus\(\); \}/);
});
