// Guardas da caçada de animação HOME/NAVEGAÇÃO (v1.5.84+).
// Determinístico, sem bun: lê o fonte e trava os contratos corrigidos.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const nav = read('src/components/NavItem.tsx');
const row = read('src/components/ContentRow.tsx');
const cw = read('src/components/ContinueWatchingRow.tsx');
const home = read('src/pages/HomePage.tsx');
const catalog = read('src/pages/GlobalCatalogPage.tsx');
const search = read('src/pages/GlobalSearchPage.tsx');
const favorites = read('src/pages/FavoritesPage.tsx');
const sagas = read('src/components/SagasPage.tsx');
const calendar = read('src/components/ReleaseCalendarPage.tsx');
const app = read('src/App.tsx');

test('pop de fogo: não dispara no mount nem na aba já ativa, e não continua na aba que perdeu o foco', () => {
  // wasActive nasce com isActive: montar já ativo não estoura.
  assert.match(nav, /useRef\(isActive\)/);
  assert.match(nav, /isActive && !wasActiveRef\.current/);
  // Desativar limpa o burst (troca rápida não mostra dois pops).
  assert.match(nav, /if \(!isActive\) \{\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)?\s*setBurstId\(0\);/);
  // Timeout cobre a última faísca (delay 110ms + 650ms).
  assert.match(nav, /setTimeout\(\(\) => setBurstId\(0\), 800\)/);
});

test('fileiras: foco de clique/toque/TV não recentraliza o card; teclado rola o mínimo', () => {
  for (const src of [row, cw, catalog]) {
    assert.match(src, /dataset\.tvFocused !== "true" && el\.matches\(":focus-visible"\)/);
    assert.doesNotMatch(src, /scrollIntoView\(\{ block: "nearest", inline: "center"/);
  }
});

test('fileiras: sem scroll-behavior smooth permanente, snap proximity, suave respeita movimento reduzido', () => {
  for (const src of [row, cw]) {
    assert.doesNotMatch(src, /scrollBehavior:/);
    assert.match(src, /snap-proximity/);
    assert.doesNotMatch(src, /snap-mandatory/);
    assert.match(src, /matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches \? "auto" : "smooth"/);
  }
  assert.doesNotMatch(row, /transform-gpu/);
});

test('hover de card só onde há hover real; overlay de play aparece no foco teclado/TV', () => {
  for (const src of [row, cw, catalog, search, favorites, sagas, calendar]) {
    assert.doesNotMatch(src, /(?<!\]:)group-hover:scale-/);
    assert.doesNotMatch(src, /(?<!\]:)group-hover:opacity-100/);
  }
  for (const src of [cw, catalog, search, favorites, sagas]) {
    assert.match(src, /group-focus-within:opacity-100/);
    assert.match(src, /group-\[\.tv-focused\]:opacity-100/);
  }
});

test('ContinueWatching: indicador de scroll sem transition atrasada e scroll com rAF', () => {
  assert.doesNotMatch(cw, /rounded-full transition-all duration-150/);
  assert.match(cw, /scrollRafRef/);
  assert.match(cw, /requestAnimationFrame/);
  assert.match(cw, /cancelAnimationFrame\(scrollRafRef\.current\)/);
  // Container do carrossel não pode ter tabIndex={0}, senão o controle remoto
  // foca a fileira inteira em vez do card individual.
  const cwContainer = cw.slice(cw.indexOf('ref={rowRef}'), cw.indexOf('{items.map'));
  assert.doesNotMatch(cwContainer, /tabIndex=\{0\}/);
  assert.match(cw, /tabIndex=\{0\}\s+role="button"\s+data-tv-focusable="true"\s+data-cw-card="true"/);
});

test('hero: crossfade com capa anterior, preload dos vizinhos e sem tela preta entre destaques', () => {
  assert.match(home, /heroBackdrop\?\.prev/);
  assert.match(home, /motion-safe:transition-opacity/);
  assert.match(home, /heroBackdrop && !heroBackdrop\.loaded \? "opacity-0" : "opacity-100"/);
  // Cache completo antes do onLoad não prende a capa em opacity-0.
  assert.match(home, /img\?\.complete && img\.naturalWidth > 0/);
  assert.match(home, /const img = new Image\(\)/);
  assert.doesNotMatch(home, /transition-all duration-700/);
});

test('hero: rotação reseta após troca manual e pausa fora da tela, com foco dentro e em movimento reduzido', () => {
  assert.match(home, /\[visibleHeroItems\.length, isOverlayActive, heroIndex\]\)/);
  assert.match(home, /!heroInViewRef\.current/);
  assert.match(home, /section\.contains\(document\.activeElement\)/);
  assert.match(home, /prefers-reduced-motion: reduce/);
});

test('hero: skeleton não pulsa pra sempre quando o fetch assenta vazio', () => {
  assert.match(home, /const heroUnavailable = isHeroLoading && heroSettled/);
  assert.match(home, /setTimeout\(\(\) => setHeroSettled\(true\), 12000\)/);
  assert.match(home, /finally \{\s*if \(isMounted\) setHeroSettled\(true\);/);
  assert.match(home, /heroUnavailable\s*\?\s*"hidden"/);
});

test('catálogo: skeleton só sem grade; refetch mantém grade e foco; sem fade de página', () => {
  assert.match(catalog, /loading && visibleItems\.length === 0/);
  assert.match(catalog, /aria-busy=\{loading\}/);
  assert.doesNotMatch(catalog, /animate-in fade-in duration-500/);
  assert.doesNotMatch(sagas, /animate-in fade-in/);
});

test('sagas: resposta antiga não sobrescreve a saga nova', () => {
  assert.match(sagas, /let cancelled = false/);
  assert.match(sagas, /if \(!cancelled\) setSagaMovies/);
  assert.match(sagas, /return \(\) => \{ cancelled = true; \};/);
});

test('app: badge de notificações não pulsa pra sempre; header sem transition-all', () => {
  assert.doesNotMatch(app, /shadow-lg animate-pulse/);
  assert.doesNotMatch(app, /font-medium transition-all/);
});
