// Bug #8: watchdog de freeze do native-player morto em primeiro plano
// (600ms < 0.7s), rebuffering tratado como freeze fatal, PLAY
// atropelando resumeSeekPending e auto-healer da skin com igualdade
// exata contra float. Irmao MixDrop: fatal sem trava repetia a cada tick.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('native: watchdog em 1000ms exige buffer e readyState (rebuffering nao e freeze)', () => {
  const src = read('server/routes/nativePlayerRoutes.ts');
  assert.match(src, /wallDelta >= 0\.7 && timeDelta < 0\.05 && getBufferAhead\(\) >= 0\.8 && video\.readyState >= 3/);
  assert.match(src, /\}, 1000\);/);
  assert.doesNotMatch(src, /\}, 600\);/);
});

test('native: fatal de freeze tem trava e reseta na recuperacao', () => {
  const src = read('server/routes/nativePlayerRoutes.ts');
  assert.match(src, /frozenTicks >= 10 && !freezeFatalSent/);
  assert.ok((src.match(/freezeFatalSent = false/g) || []).length >= 2);
});

test('native: PLAY/TOGGLE durante resumeSeekPending guardam intencao pro seeked', () => {
  const src = read('server/routes/nativePlayerRoutes.ts');
  assert.match(src, /if \(resumeSeekPending\) \{ resumePlayIntent = true; sendStatus\(\); return; \}/);
  assert.match(src, /if \(resumeSeekPending\) \{ resumePlayIntent = !resumePlayIntent; \}/);
  assert.match(src, /resumePlayIntent = false;\s*\n\s*video\.pause\(\);/);
  assert.equal((src.match(/if \(resumePlayIntent\) playOrMutedFallback\(\)/g) || []).length, 2);
});

test('skin: auto-healer por faixa+flag de estagio, sem igualdade exata', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.doesNotMatch(skin, /dur === 3 \|\| dur === 6/);
  assert.match(skin, /dur >= 3 && dur < 6 && !stages\.nudge1/);
  assert.match(skin, /dur >= 6 && dur < 8 && !stages\.nudge2/);
  assert.match(skin, /dur >= 8 && !stages\.fatal/);
  assert.match(skin, /freezeHealStagesRef\.current = \{ nudge1: false, nudge2: false, fatal: false \}/);
});

test('mixdrop (irmao): fatal de freeze tambem com trava', () => {
  const src = read('server/routes/mixdrop.ts');
  assert.match(src, /frozenTicks >= 10 && !freezeFatalSent/);
  assert.ok((src.match(/freezeFatalSent = false/g) || []).length >= 2);
});
