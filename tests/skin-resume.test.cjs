const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

async function compileModule(entry) {
  const root = path.resolve(__dirname, '..');
  try {
    const esbuild = require('esbuild');
    const output = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      write: false,
    });
    const filename = path.join(root, 'tests/virtual-skin-resume.cjs');
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = module.paths;
    compiled._compile(output.outputFiles[0].text, filename);
    return compiled.exports;
  } catch {
    try {
      // Sem node_modules: bun empacota (mesmo fallback do intro-skip).
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, entry), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      return require(tmp);
    } catch {
      // CI sem bun: Node importa o .ts direto (type stripping).
      return import(pathToFileURL(path.join(root, entry)).href);
    }
  }
}

test('pausa longa, limiar de spinner e estágio da retomada', async () => {
  const m = await compileModule('src/components/player/resumeCover.ts');
  assert.equal(m.isLongPause(9_999), false);
  assert.equal(m.isLongPause(10_000), true);
  // Spinner nunca no primeiro tick; só buffering real além de 600ms.
  assert.equal(m.shouldShowResumeSpinner(0, true), false);
  assert.equal(m.shouldShowResumeSpinner(599, true), false);
  assert.equal(m.shouldShowResumeSpinner(600, true), true);
  assert.equal(m.shouldShowResumeSpinner(5_000, false), false);
  assert.match(m.resumeStageLabel(700), /Retomando/);
  assert.match(m.resumeStageLabel(3_000), /Reconectando/);
  assert.match(m.resumeStageLabel(9_000), /carregando/i);
  assert.match(m.resumeStageLabel(30_000), /Só mais um instante/);
  assert.equal(m.pauseBucket(5_000), '<10s');
  assert.equal(m.pauseBucket(30_000), '10-60s');
  assert.equal(m.pauseBucket(120_000), '1-5m');
  assert.equal(m.pauseBucket(600_000), '5m+');
});

test('resume-intent: pausa mínima e throttle', async () => {
  const m = await compileModule('src/components/player/resumeCover.ts');
  assert.equal(m.shouldFireResumeIntent(2_999, 99_000), false);
  assert.equal(m.shouldFireResumeIntent(3_000, 4_999), false);
  assert.equal(m.shouldFireResumeIntent(3_000, 5_000), true);
  assert.equal(m.RESUME_INTENT_EVENT, 'playinfinity:resume-intent');
  assert.equal(m.RESUME_TELEMETRY_EVENT, 'playinfinity:resume-telemetry');
});

test('posição exibida não regride na janela de retomada', async () => {
  const m = await compileModule('src/components/player/resumeCover.ts');
  // Fonte recarregada reportando 0 não arrasta a timeline.
  assert.equal(m.preserveResumePosition(2537, 0, true), 2537);
  assert.equal(m.preserveResumePosition(2537, 2000, true), 2537);
  // Avanço normal e fora da janela passam direto.
  assert.equal(m.preserveResumePosition(2537, 2538.2, true), 2538.2);
  assert.equal(m.preserveResumePosition(2537, 0, false), 0);
  assert.equal(m.preserveResumePosition(2537, null, true), 2537);
});

test('playing confirmado exige frame/avanço, não eco do PLAY', async () => {
  const m = await compileModule('src/components/player/resumeCover.ts');
  const base = { frozenTime: 100 };
  assert.equal(m.isResumeConfirmedPlaying({ ...base, paused: true, buffering: false, readyState: 4, incomingTime: 101 }), false);
  assert.equal(m.isResumeConfirmedPlaying({ ...base, paused: false, buffering: true, readyState: 4, incomingTime: 101 }), false);
  assert.equal(m.isResumeConfirmedPlaying({ ...base, paused: false, buffering: undefined, readyState: undefined, incomingTime: 100 }), false);
  assert.equal(m.isResumeConfirmedPlaying({ ...base, paused: false, buffering: undefined, readyState: undefined, incomingTime: 100.5 }), true);
  assert.equal(m.isResumeConfirmedPlaying({ ...base, paused: false, buffering: false, readyState: 3, incomingTime: 100 }), true);
  assert.equal(m.isResumeConfirmedPlaying({ ...base, paused: false, buffering: false, readyState: 2, incomingTime: 100 }), true);
  assert.equal(m.isResumeConfirmedPlaying({ ...base, paused: false, buffering: undefined, readyState: 1, incomingTime: 100 }), false);
});

test('skin liga cobertura, intent, telemetria e spinner com limiar', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /SkinResumeCover/);
  assert.match(skin, /imageUrls=\{\[backdropUrl, posterUrl, imageUrl\]\}/);
  assert.match(skin, /resumeCover\.frozenTime/);
  assert.match(skin, /bufferingSpinnerVisible/);
  assert.match(skin, /RESUME_SPINNER_DELAY_MS/);
  assert.doesNotMatch(skin, /RESUME_COVER_MAX_MS/, 'retomada sem failsafe que revele preto');
  assert.match(skin, /new CustomEvent\(RESUME_INTENT_EVENT/);
  assert.match(skin, /new CustomEvent\(RESUME_TELEMETRY_EVENT/);
  assert.match(skin, /visibilitychange/);
  assert.match(skin, /isResuming=\{!!resumeCover\}/);
  assert.match(skin, /onResumeIntent=\{fireResumeIntent\}/);
  // Telemetria sem título/id do conteúdo.
  assert.doesNotMatch(skin, /pauseBucket:[\s\S]{0,200}title/);
});

test('controles centrais: sem piscar spinner na retomada, intent no play', () => {
  const center = read('src/components/player/SkinCenterControls.tsx');
  // Buffering além do limiar vira só pílula discreta no canto (nunca
  // spinner grande central, nem na retomada nem em seek — ver
  // tests/optimistic-seek.test.cjs); botão central nunca vira spinner.
  const skin2 = read('src/components/NetflixPlayerSkin.tsx');
  // Pílula de buffering centrada no knob da timeline (pedido do Near),
  // fora da retomada; nunca spinner grande central.
  assert.match(skin2, /!resumeCover && showMediaLoading && !isLocked/);
  assert.match(skin2, /loadingPillPercent/);
  assert.doesNotMatch(center, /isSeekingTransition/);
  assert.match(center, /onResumeIntent\?\.\("hover"\)/);
  assert.match(center, /onResumeIntent\?\.\("touch"\)/);
  assert.match(center, /onResumeIntent\?\.\("focus"\)/);
  const cover = read('src/components/player/SkinResumeCover.tsx');
  assert.match(cover, /data-resume-cover=\{isSeek \? undefined : "true"\}/);
  assert.match(cover, /pointer-events-none/);
  assert.match(cover, /Retomando em \{positionLabel\}/);
  assert.match(cover, /showSpinner \?/);
});
