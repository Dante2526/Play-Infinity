const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('balão: probes cobrem as 4 diagonais sem duplicar', () => {
  const s = read('src/services/hqBalloonMode.ts');
  assert.match(s, /\[px - d, py - d\], \[px \+ d, py - d\], \[px - d, py \+ d\], \[px \+ d, py \+ d\]/);
  assert.doesNotMatch(s, /\[px - d, py \+ d\], \[px - d, py \+ d\]/);
});

test('voz one-shot: cancelar durante createVoiceWorkletNode encerra worklet/porta', () => {
  const s = read('src/utils/voiceCapture.ts');
  const i = s.indexOf('processor = await createVoiceWorkletNode');
  const bloco = s.slice(i, i + 900);
  assert.match(bloco, /if \(settled\) \{/);
  assert.match(bloco, /postMessage\(\{ type: 'stop' \}\)/);
  assert.match(bloco, /port\.onmessage = null/);
  assert.match(bloco, /port\?\.close\?\.\(\)/);
});

test('legendas/STT: corpo upstream cancelado em todo !ok', () => {
  const s = read('server/routes/subtitlesRoutes.ts');
  for (const nome of ['listRes', 'subRes', 'detailRes', 'srtRes', 'tmdbRes', 'searchRes', 'upstream']) {
    assert.match(s, new RegExp(`await ${nome}\\??\\.body\\?\\.cancel\\(\\)`), nome);
  }
  const diag = read('server/routes/diagnostics.ts');
  for (const nome of ['response', 'searchRes', 'animePageRes', 'epPageRes', 'apiRes', 'embedPageRes']) {
    assert.match(diag, new RegExp(`await ${nome}\\.body\\?\\.cancel\\(\\)`), nome);
  }
  assert.match(read('server/routes/bolodechocolate.ts'), /await upstream\.body\?\.cancel\(\)/);
});
