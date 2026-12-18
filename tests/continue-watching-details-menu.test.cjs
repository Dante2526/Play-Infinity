// Menu ⋮ do Continue Assistindo: "Ver detalhes" leva à página do
// conteúdo com item normalizado (type/genres/classificação p/ gate kids).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadDetailsHelper() {
  const src = read('src/components/ContinueWatchingRow.tsx');
  const start = src.indexOf('export function continueWatchingDetailsItem');
  const end = src.indexOf('\ninterface ContinueWatchingRowProps');
  assert.ok(start > 0 && end > start, 'helper de detalhes não encontrado');
  const code = stripTypeScriptTypes(src.slice(start, end)).replace(/^export\s+/gm, '');
  return new Function(`${code}\nreturn continueWatchingDetailsItem;`)();
}

test('item de detalhes normaliza mediaType->type e preserva gate kids', () => {
  const toDetails = loadDetailsHelper();
  const movie = toDetails({
    id: '42', tmdbId: 42, title: 'Filme', mediaType: 'movie',
    imageUrl: 'backdrop.jpg', posterUrl: 'poster.jpg',
    certification: '18', adult: false,
  });
  assert.equal(movie.id, 42);
  assert.equal(movie.type, 'movie');
  assert.deepEqual(movie.genres, []);
  assert.equal(movie.certification, '18');
  assert.equal(movie.imageUrl, 'poster.jpg');

  const series = toDetails({
    id: 7, title: 'Série', mediaType: 'series', genres: ['Drama'],
  });
  assert.equal(series.type, 'series');
  assert.deepEqual(series.genres, ['Drama']);
});

test('menu ⋮ tem Ver detalhes abrindo onItemClick (detalhes) e fecha o menu', () => {
  const src = read('src/components/ContinueWatchingRow.tsx');
  assert.match(src, /<Info className="w-4 h-4 shrink-0" \/> Ver detalhes/);
  assert.match(src, /const details = continueWatchingDetailsItem\(item\);\s*\n\s*onItemClick\(details\.id, details as any\);/);
  // Kids (sem onPlay): card também abre detalhes normalizado, não cru.
  assert.match(src, /onItemClick\?\.\(details\.id, details as any\);/);
  assert.doesNotMatch(src, /onItemClick\?\.\(item\.id, item\);/);
});

test('irmãos já abrem detalhes no clique (sem menu duplicado)', () => {
  // Favoritos, histórico e fileiras (novos episódios) clicam -> detalhes.
  assert.match(read('src/pages/FavoritesPage.tsx'), /onClick=\{\(\) => \{ if \(!isExiting\) onItemClick\(item\.id, item\); \}\}/);
  assert.match(read('src/components/ProfileHistorySettings.tsx'), /onClick=\{\(\) => onItemClick\?\.\(catalog\.id, catalog\)\}/);
  assert.match(read('src/components/ContentRow.tsx'), /onItemClick && onItemClick\(item\.id, item\);/);
});
