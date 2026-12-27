// Near 2026-12-16: modal de temporadas/episódios não arrastava no
// toque (T7/E26 cortados) e a tela de erro cortava título/botões na
// base. Guardas de wiring das três correções.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('fileiras horizontais declaram pan-x (html/body só têm pan-y)', () => {
  const css = read('src/index.css');
  assert.match(css, /\.season-scrollbar,[\s\S]*?touch-action: pan-x pan-y/);
  assert.match(css, /\[class\*="overflow-x-auto"\] \* \{\s*touch-action: pan-x/);
  assert.match(css, /overscroll-behavior-x: contain/);
});

test('picker: fileiras encolhem (min-w-0) e foco D-pad rola o botão pra vista', () => {
  const src = read('src/components/player/ModalSeasonEpisodePicker.tsx');
  assert.equal((src.match(/min-w-0 max-w-full/g) || []).length, 2);
  assert.equal((src.match(/scrollWithinContainer\(e\.currentTarget, \{ inline: "nearest" \}\)/g) || []).length, 2);
  assert.match(src, /overflow-x-auto season-scrollbar/);
});

test('erro/indisponível compacto no mobile, sem overflow-hidden cortando', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  const err = src.slice(src.indexOf('Conteúdo Indisponível') - 1200, src.indexOf('Voltar ao Catálogo') + 200);
  assert.match(err, /overflow-y-auto/);
  assert.doesNotMatch(err, /overflow-hidden flex flex-col items-center justify-center p-6/);
  assert.match(err, /w-9 h-9 sm:w-14 sm:h-14/);
  assert.match(err, /gap-1\.5 sm:gap-4/);
  // retry vai na fonte provada/listada antes da preferência salva
  assert.match(src, /retryHints\[key\]\?\.listed/);
  // mensagem honesta conta listado como prova
  assert.match(src, /hadProven=plan\.candidates\.some\(key=>provenHealth\[key\]\?\.state==='available'\|\|plan\.hints\?\.\[key\]\?\.listed\)/);
});
