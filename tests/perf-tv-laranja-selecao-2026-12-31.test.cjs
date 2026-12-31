// Performance no navegador da TV + laranja de seleção em todos os
// componentes (Near, 2026-12-31, TV LG pelo navegador).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('anel laranja nao depende de :focus-visible (webOS antigo invalida a lista)', () => {
  const css = read('src/index.css');
  // A regra base do anel nao pode misturar :focus-visible na mesma lista.
  const base = css.match(/\[data-tv-focused="true"\],\s*\.tv-focused\s*\{[^}]+\}/);
  assert.ok(base, 'regra base data-tv-focused existe');
  assert.match(base[0], /box-shadow: 0 0 0 3px #f97316/);
  assert.doesNotMatch(base[0], /focus-visible/);
});

test('na TV todo focavel ganha anel no :focus comum, sem scale que corta', () => {
  const css = read('src/index.css');
  for (const sel of ['button:focus', 'a:focus', 'input:focus', 'select:focus', 'textarea:focus', '[role="button"]:focus', '[tabindex]:focus']) {
    assert.ok(css.includes(`body.is-smart-tv ${sel}`), sel);
  }
  const tvRule = css.match(/body\.is-smart-tv \[data-tv-focused="true"\][^{]+\{[^}]+\}/);
  assert.ok(tvRule);
  assert.match(tvRule[0], /transform: none !important/);
  // Supressao de contorno so fora da TV.
  assert.match(css, /body:not\(\.is-smart-tv\) \[tabindex="0"\]:focus:not\(:focus-visible\)/);
});

test('blur e animacao infinita desligados na TV desde o boot (html.is-smart-tv)', () => {
  const css = read('src/index.css');
  assert.match(css, /html\.is-smart-tv \*,[\s\S]*?backdrop-filter: none !important/);
  assert.match(css, /html\.is-smart-tv \.animate-pulse/);
  assert.doesNotMatch(css, /html\.is-smart-tv \.animate-spin/);
});

test('seta do controle nao varre computed style em cadeia (atalho checkVisibility)', () => {
  const src = read('src/utils/focusTrap.ts');
  assert.match(src, /checkVisibility\.call\(el/);
  assert.match(src, /el\.closest\(\s*'\[aria-hidden="true"\]/);
});

test('rolagem de foco instantanea na TV e hero sem rotacao automatica', () => {
  const hook = read('src/hooks/useSmartTV.ts');
  assert.match(hook, /is-smart-tv'\) \? 'auto' : 'smooth'/);
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /isSmartTvUserAgent\(navigator\.userAgent\)\) return;/);
});
