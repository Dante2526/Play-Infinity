// Card próximo episódio (Near 2026-12-27): PC acima da barra de
// progresso sem subir até o slider de volume e menor; mobile mais
// baixo (flutuava alto) e tela baixa/paisagem fora da coluna do volume.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(
  path.join(__dirname, '../src/components/player/NextEpisodePrompt.tsx'), 'utf8');

test('PC: bottom-28 (acima da timeline ~92px) e largura 360px', () => {
  assert.match(src, /sm:bottom-28/);
  assert.match(src, /sm:w-\[360px\]/);
  assert.doesNotMatch(src, /sm:bottom-20|sm:w-\[410px\]/);
});

test('mobile: desce — teto menor que o antigo safe+3.5rem', () => {
  assert.match(src, /bottom-\[max\(4\.25rem,calc\(var\(--pi-safe-bottom,0px\)\+3rem\)\)\]/);
  assert.doesNotMatch(src, /safe-area-inset-bottom\)\+3\.5rem/);
});

test('tela baixa/paisagem: encolhe e recua da coluna do volume', () => {
  assert.match(src, /\[@media\(max-height:500px\)\]:right-20/);
  assert.match(src, /\[@media\(max-height:500px\)\]:w-\[min\(340px,calc\(100vw-6\.5rem\)\)\]/);
  assert.match(src, /\[@media\(max-height:500px\)\]:bottom-\[max\(4\.25rem/);
});

test('card compacto: thumb menor, sinopse 1 linha, botão 40px', () => {
  assert.match(src, /w-20 sm:w-24/);
  assert.match(src, /line-clamp-1 leading-relaxed/);
  assert.doesNotMatch(src, /sm:line-clamp-2/);
  assert.match(src, /min-h-\[40px\] py-1\.5/);
});
