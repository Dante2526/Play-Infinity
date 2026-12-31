/**
 * Foco TV cortado (LG, Continue Assistindo, Near 2026-12-31):
 * laranja tem que ficar em volta certinho, no formato/cantos do
 * componente. Causas: anel duplo box-shadow + outline com offset
 * (cantos quadrados sobre card rounded-xl) e fileira do Continue
 * com pt-2 cortando anel/scale/brilho no overflow-y-hidden.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('foco TV: anel unico box-shadow (segue border-radius), sem outline', () => {
  const css = read('src/index.css');
  // Regra separada de :focus-visible: webOS antigo invalida a lista
  // inteira se o pseudo nao existe (ver perf-tv-laranja-selecao).
  assert.match(css, /\[data-tv-focused="true"\],\s*\n\.tv-focused \{\s*\n\s*outline: none !important;\s*\n\s*box-shadow: 0 0 0 3px #f97316/);
  // Outline ambar so teclado desktop, nunca sobre foco TV.
  assert.match(css, /body\.using-keyboard:not\(\.is-smart-tv\) \*:focus-visible \{\s*\n\s*outline: 3px solid #fbbf24/);
  assert.doesNotMatch(css, /\[data-tv-focused="true"\],\s*\n\.tv-focused,\s*\nbody\.is-smart-tv \*:focus-visible,\s*\nbody\.using-keyboard/);
});

test('Continue Assistindo: respiro vertical p/ anel nao cortar', () => {
  const row = read('src/components/ContinueWatchingRow.tsx');
  assert.match(row, /overflow-x-auto overflow-y-hidden scrollbar-hide select-none pt-4 pb-5 pl-5/);
  assert.doesNotMatch(row, /overflow-y-hidden scrollbar-hide select-none pt-2 pb-4/);
  // Irmao ContentRow ja tinha respiro maior e segue intacto.
  assert.match(read('src/components/ContentRow.tsx'), /pt-5 pb-8/);
});

test('menu Continue: respiro interno e item arredondado p/ anel caber', () => {
  const row = read('src/components/ContinueWatchingRow.tsx');
  assert.match(row, /overflow-y-auto rounded-xl[^"]*shadow-2xl p-1\.5 text-sm/);
  assert.equal((row.match(/rounded-lg text-left/g) || []).length, 4);
});
