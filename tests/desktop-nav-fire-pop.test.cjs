const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('header desktop usa o mesmo pop de fogo da barra inferior, sem duplicar', () => {
  const nav = read('src/components/NavItem.tsx');
  const app = read('src/App.tsx');
  // Lógica única compartilhada: hook + burst definidos uma vez só.
  assert.strictEqual((nav.match(/export function useNavFirePop/g) || []).length, 1);
  assert.strictEqual((nav.match(/export function NavFireBurst/g) || []).length, 1);
  assert.match(nav, /export function DesktopNavButton/);
  // Mobile e desktop consomem o mesmo hook/burst.
  assert.strictEqual((nav.match(/useNavFirePop\(isActive\)/g) || []).length, 2);
  assert.strictEqual((nav.match(/<NavFireBurst burstId=\{burstId\} \/>/g) || []).length, 2);
  // Só dispara ao se tornar ativo; burst decorativo e limpo em 800ms
  // (última faísca: delay 110 + 650 = 760ms; 750 cortava o fim).
  assert.match(nav, /if \(isActive && !wasActiveRef\.current\)/);
  assert.match(nav, /setTimeout\(\(\) => setBurstId\(0\), 800\)/);
  assert.match(nav, /aria-hidden="true"/);
  assert.match(nav, /pointer-events-none/);
  // Os 7 itens do header desktop passam pelo DesktopNavButton.
  for (const type of ['home', 'movies', 'series', 'live-tv', 'comics', 'calendar', 'downloads']) {
    assert.match(app, new RegExp(`<DesktopNavButton[\\s\\S]{0,200}navigateTo\\(\\{ type: '${type}' \\}\\)`));
  }
  assert.strictEqual((app.match(/<DesktopNavButton/g) || []).length, 7);
});

test('pop de fogo respeita prefers-reduced-motion', () => {
  const css = read('src/index.css');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\n\s*\.pi-nav-icon-pop,/);
  assert.match(css, /\.pi-nav-flame-ring-delayed/);
});
