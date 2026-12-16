const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Fase 1: content-visibility, RAF scroll sem layout thrashing e decoding async', () => {
  const css = read('src/index.css');
  assert.match(css, /\.cv-auto-row\s*\{[\s\S]*content-visibility:\s*auto/);
  assert.match(css, /body\.player-overlay-active\s+\.app-bg-scene/);

  const row = read('src/components/ContentRow.tsx');
  assert.match(row, /requestAnimationFrame/);
  assert.match(row, /window\.innerWidth\s*<\s*640/);
  assert.match(row, /cv-auto-row/);
  assert.match(row, /decoding="async"/);
  assert.equal(row.includes('backdrop-blur-md text-neutral-200'), false);

  const liveTv = read('src/components/LiveTvPage.tsx');
  assert.match(liveTv, /if \(visibleCount >= filteredChannels\.length\) return;/);
  assert.match(liveTv, /requestAnimationFrame/);
});

test('Fase 2: HomePage pausa timer Hero sob player/aba oculta e App pausa animações de fundo', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /const PROVIDER_LOGOS/);
  assert.match(home, /isOverlayActive\s*=\s*false/);
  // Timer sobre os itens visíveis (kids filtrado); pausa sob overlay/aba oculta.
  assert.match(home, /if \(visibleHeroItems\.length <= 1 \|\| isOverlayActive\) return;/);
  assert.match(home, /\}, \[visibleHeroItems\.length, isOverlayActive, heroIndex\]\);/);
  assert.match(home, /document\.hidden/);

  const app = read('src/App.tsx');
  assert.match(app, /player-overlay-active/);
  assert.match(app, /app-bg-scene/);
  assert.match(app, /isOverlayActive=\{isPlayerOverlayActive\}/);
  assert.match(app, /handleNavigateToCalendar/);
});

test('Fase 3: DetailsPage usa windowing progressivo (30 eps) + IntersectionObserver + EpisodeListItem memoizado', () => {
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /const EPISODE_PAGE_SIZE = 30;/);
  assert.match(details, /const EpisodeListItem = React\.memo/);
  assert.match(details, /currentEpisodes\.slice\(0,\s*visibleEpisodeCount\)/);
  assert.match(details, /IntersectionObserver/);
  assert.match(details, /min-h-\[44px\]/);
});

test('Fase 4: GlobalSearchPage usa useDeferredValue + memo; GlobalCatalogPage e ProviderPage sem original 4K', () => {
  const search = read('src/pages/GlobalSearchPage.tsx');
  assert.match(search, /React\.useDeferredValue\(searchQuery\)/);
  assert.match(search, /React\.useDeferredValue\(activeFilter\)/);
  assert.match(search, /const SearchResultCard = React\.memo/);
  assert.match(search, /decoding="async"/);

  const catalog = read('src/pages/GlobalCatalogPage.tsx');
  assert.equal(catalog.includes("'original'"), false);
  assert.match(catalog, /formatResponsiveBackdropUrl/);
  assert.match(catalog, /decoding="async"/);

  const provider = read('src/pages/ProviderPage.tsx');
  assert.equal(provider.includes("'original'"), false);
  assert.match(provider, /formatResponsiveBackdropUrl/);
  assert.match(provider, /decoding="async"/);
});

test('Fase 5: NetflixPlayerSkin coalescência RAF + quantização 1% + isMutedRef no drag de brilho/volume', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // Fase 1 da refatoração: os sliders de brilho/volume (com coalescência
  // RAF) saíram da skin para o hook único src/hooks/useVerticalSlider.ts.
  const slider = read('src/hooks/useVerticalSlider.ts');
  assert.match(skin, /const isMutedRef = useRef\(playerStatus\.muted\)/);
  assert.match(slider, /const scheduleUpdate = useCallback/);
  assert.match(slider, /requestAnimationFrame/);
  assert.match(slider, /cancelAnimationFrame\(rafRef\.current\)/);
});
