const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const vm = require('node:vm');

// Bug Near 2026-12-23: voltou de ~51min p/ ~30min com legenda ligada e
// a fala dos 51min ficou presa na tela; e a prévia do scrub tem que
// ficar POR CIMA da legenda.
// Causas: (1) motor de cues nascia com lastText=null a cada efeito —
// seek p/ trecho sem fala nunca limpava o cue antigo (pausado/
// bufferizando não há loop rAF p/ corrigir depois); (2) card de prévia
// (z-50) mora dentro do container inferior z-20, então a legenda
// irmã z-30 pintava por cima dele.

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

async function loadVttParser() {
  const build = await esbuild.build({
    entryPoints: [path.join(__dirname, '..', 'src/utils/vttParser.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const mod = { exports: {} };
  vm.runInNewContext(build.outputFiles[0].text, { module: mod, exports: mod.exports, console });
  return mod.exports;
}

test('simulação 51min→30min: cue do destino (ou gap) substitui o da origem', async () => {
  const { parseVtt, findActiveSubtitleText } = await loadVttParser();
  const cues = parseVtt([
    'WEBVTT', '',
    '00:29:58.000 --> 00:30:02.000', 'fala dos trinta', '',
    '00:50:58.000 --> 00:51:02.000', 'fala dos cinquenta e um', '',
  ].join('\n'));
  assert.equal(findActiveSubtitleText(cues, 51 * 60), 'fala dos cinquenta e um');
  assert.equal(findActiveSubtitleText(cues, 30 * 60), 'fala dos trinta');
  // Gap no destino: null — é esse null que o motor precisa publicar.
  assert.equal(findActiveSubtitleText(cues, 30 * 60 + 30), null);
});

test('motor de cues: 1º tick sempre publica (sentinela undefined, não null)', () => {
  const hook = read('src/hooks/useSubtitleCues.ts');
  assert.match(hook, /let lastText: string \| null \| undefined = undefined;/);
  assert.doesNotMatch(hook, /let lastText: string \| null = null;/);
});

test('legenda acompanha o ponto do arraste do scrub', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /currentTime: isScrubbing \? scrubTime : playerStatus\.currentTime,/);
  assert.match(skin, /paused: playerStatus\.paused \|\| isScrubbing,/);
});

test('prévia do scrub acima da legenda (container sobe com prévia visível)', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // Legenda segue z-30; container inferior z-20 normal, z-40 com prévia.
  assert.match(skin, /zIndex: 30,\s*\n\s*pointerEvents: "none",\s*\n\s*textAlign: "center",\s*\n\s*maxWidth: "80%"/);
  assert.match(skin, /\(hoverTime !== null \|\| isScrubbing\) && hasValidDuration && !isEffectiveExternal \? "z-40" : "z-20"/);
  // Card continua z-50 dentro do container.
  assert.match(skin, /-top-28 sm:-top-36 -translate-x-1\/2 z-50/);
});
