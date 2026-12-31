const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

// Extrai a função pura do TS e executa de verdade.
function loadClassHides() {
  const src = read('src/utils/focusTrap.ts');
  const m = src.match(/export function classHidesForFocus[\s\S]*?\n}\n/);
  assert.ok(m, 'classHidesForFocus existe');
  const js = m[0].replace('export function', 'function').replace(/: Iterable<string>/, '').replace(/: boolean/, '');
  return new Function(`${js}; return classHidesForFocus;`)();
}

test('foco TV antiga: hidden lg:flex visível não bloqueia header', () => {
  const f = loadClassHides();
  assert.equal(f(['hidden', 'lg:flex']), false);
  assert.equal(f(['hidden', 'sm:flex']), false);
  assert.equal(f(['hidden']), false); // display:none real cai no rect 0
  assert.equal(f(['opacity-0']), true);
  assert.equal(f(['opacity-0', 'lg:opacity-100']), false);
  assert.equal(f(['opacity-0', 'group-hover:opacity-100', 'focus-visible:opacity-100']), false);
  assert.equal(f(['invisible']), true);
  assert.equal(f(['invisible', 'lg:visible']), false);
  const src = read('src/utils/focusTrap.ts');
  assert.doesNotMatch(src, /cls\.contains\("hidden"\)/);
  assert.match(src, /classHidesForFocus\(cls\)/);
});

test('StatusBarPlugin openExternalUrl só https/http/market + BROWSABLE', () => {
  const src = read('android/app/src/main/java/com/playinfinity/app/StatusBarPlugin.java');
  const body = src.slice(src.indexOf('public void openExternalUrl'));
  assert.match(body, /"market"\.equalsIgnoreCase\(scheme\)/);
  assert.match(body, /uri\.getUserInfo\(\) != null/);
  assert.match(body, /CATEGORY_BROWSABLE/);
  assert.match(body, /Esquema de URL não permitido/);
});

test('Roku openIntent só Web Video Caster VIEW http/https, fallback Play Store', () => {
  const src = read('android/app/src/main/java/com/playinfinity/app/RokuDiscoveryPlugin.java');
  assert.match(src, /com\.instantbits\.cast\.webvideo/);
  assert.match(src, /Intent não permitido/);
  assert.match(src, /"play\.google\.com"\.equals\(fallbackUri\.getHost\(\)\)/);
});

test('Pular mobile compensa isLocked igual à barra/centro', () => {
  const src = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(src, /const barVisible = controlsVisible && !isLocked;/);
  assert.match(src, /progressTopPx = barRect\.top - rootRect\.top - \(barVisible \? 0 : 16\)/);
  assert.match(src, /forwardBottomPx = barVisible/);
  assert.match(src, /bottomInsetPx:.*barVisible \? 0 : 16/);
  assert.match(src, /\}, \[controlsVisible, isLocked, isEffectiveExternal/);
});
