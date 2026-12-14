// Sliders brilho/volume na mesma altura e livres do tempo/X; sem HUD
// central duplicado (gesto revela os proprios sliders); botoes do hero
// cabem no mobile sem estourar as bordas.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('brilho e volume: mesma posicao vertical e mesma altura total', () => {
  const sliders = read('src/components/player/SkinVerticalSliders.tsx');
  assert.equal((sliders.match(/top-\[44%\] -translate-y-1\/2/g) || []).length, 2);
  // icone do brilho ocupa 44px, igual ao botao de mudo do volume
  assert.match(sliders, /h-11 w-11 flex items-center justify-center shrink-0/);
  assert.match(sliders, /h-11 w-11 shrink-0 flex items-center justify-center/);
  // trilhos identicos e curtos em landscape (livres do tempo embaixo)
  assert.equal((sliders.match(/landscape:h-20 landscape:sm:h-24/g) || []).length, 2);
});

test('sem HUD central duplicado: gesto revela os proprios sliders', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.doesNotMatch(skin, /HUD Flutuante de Gestos/);
  const sliders = read('src/components/player/SkinVerticalSliders.tsx');
  assert.match(sliders, /controlsVisible \|\| Boolean\(touchHud\)/);
});

test('hero: Continuar/Mais Detalhes cabem no mobile', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /flex-\[3\] md:flex-none min-w-0[^"]*px-3 sm:px-8/);
  assert.match(home, /flex-\[2\] md:flex-none min-w-0[^"]*px-3 sm:px-8/);
  assert.match(home, /<span className="truncate min-w-0">\{heroCtaLabel\}<\/span>/);
  assert.match(home, /<span className="truncate min-w-0">Mais Detalhes<\/span>/);
});
