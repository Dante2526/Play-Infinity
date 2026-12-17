// Regressão 2026-12-16: hero gravava rating number (6.9), year string
// e description; DetailsPage tratava rating como string e caía no
// ErrorBoundary ao abrir "Mais Detalhes" de título com fonte provada.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { normalizeCatalogRating, normalizeCatalogItem } = loadProduction(
  'src/utils/mediaUtils.ts',
  ['getGenreName', 'normalizeGenres', 'normalizeCatalogRating', 'normalizeCatalogItem'],
);

test('rating numérico do hero/cache vira nota; classificação não vira nota', () => {
  assert.equal(normalizeCatalogRating(6.946), '6.9 ★');
  assert.equal(normalizeCatalogRating('6.9'), '6.9 ★');
  assert.equal(normalizeCatalogRating('6,9 ★'), '6.9 ★');
  assert.equal(normalizeCatalogRating('16'), '16');
  assert.equal(normalizeCatalogRating('L'), 'L');
  assert.equal(normalizeCatalogRating(16), '16');
  assert.equal(normalizeCatalogRating(undefined), undefined);
});

test('item antigo do hero normaliza p/ contrato de detalhes sem perder campos', () => {
  const item = normalizeCatalogItem({
    id: 1003596,
    tmdbId: 1003596,
    title: 'VINGADORES: DOUTOR DESTINO',
    type: 'movie',
    year: '2026',
    rating: 6.9,
    description: 'Sinopse do hero',
    imageUrl: 'backdrop.jpg',
    posterUrl: 'poster.jpg',
    genres: [{ name: 'Ação' }, 'Aventura'],
    playerUrl: 'player',
    serverKey: 'srv_mixdrop',
  });
  assert.equal(item.rating, '6.9 ★');
  assert.equal(item.year, 2026);
  assert.equal(item.synopsis, 'Sinopse do hero');
  assert.deepEqual(item.genres, ['Ação', 'Aventura']);
  assert.equal(item.playerUrl, 'player');
  assert.equal(item.serverKey, 'srv_mixdrop');
  // A operação que derrubava a página agora é segura.
  assert.equal(item.rating.includes('★'), true);
});

test('hero fresco, cache antigo e DetailsPage usam a normalização', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /parsed\.items\.map\(\(item: any\) => normalizeCatalogItem\(item\)\)/);
  assert.match(home, /rating: item\.vote_average \? `\$\{item\.vote_average\.toFixed\(1\)\} ★`/);
  assert.match(home, /synopsis: item\.overview/);
  assert.match(home, /backdropUrl: formatResponsiveBackdropUrl\(item\.backdrop_path\)/);

  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /normalizeCatalogItem\(initialItem\)/);
  assert.match(details, /normalizeCatalogItem\(found\)/);
  assert.match(details, /normalizeCatalogRating\(item\.rating\)/);
  assert.doesNotMatch(details, /item\.rating\.includes/);
});
