// Grade de catálogo sem buracos + abertura nos lançamentos do ano.
// TMDB devolve 20/página e os filtros locais derrubavam parte
// (página com 8 numa grade de 5 colunas = 2 buracos). Cada página
// da UI consome 3 páginas do TMDB, filtra e corta em 20 visíveis.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let paging;

before(async () => {
  const entry = 'src/services/catalogPaging';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    paging = mod.exports;
  } catch {
    paging = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('página da UI consome bloco fixo de páginas TMDB sem sobrepor a seguinte', () => {
  assert.deepEqual(paging.tmdbPagesForCatalogPage(1), [1, 2, 3]);
  assert.deepEqual(paging.tmdbPagesForCatalogPage(2), [4, 5, 6]);
  assert.equal(paging.catalogTotalPages(61), 21);
  assert.equal(paging.catalogTotalPages(0), 1);
});

test('merge completa 20 visíveis mesmo com filtro derrubando 60% e deduplica', () => {
  const page = (start) => Array.from({ length: 8 }, (_, i) => ({ id: start + i }));
  const merged = paging.mergeCatalogPage([page(1), page(9), page(1)], (i) => `movie-${i.id}`);
  assert.equal(merged.length, 16);
  const full = paging.mergeCatalogPage([page(1), page(9), page(17)], (i) => `movie-${i.id}`);
  assert.equal(full.length, paging.CATALOG_PAGE_SIZE);
  assert.equal(full.length % 5, 0);
  assert.equal(full.length % 4, 0);
  assert.equal(full.length % 2, 0);
});

test('interleave não deixa séries engolirem filmes no corte', () => {
  const out = paging.interleaveCatalogBlocks(['s1', 's2'], ['m1', 'm2']);
  assert.deepEqual(out, ['s1', 'm1', 's2', 'm2']);
});

test('catálogo geral e provider abrem nos lançamentos e usam a paginação cheia', () => {
  const global = read('src/pages/GlobalCatalogPage.tsx');
  assert.match(global, /useState<string>\(LAUNCHES_YEAR_LABEL\)/);
  assert.match(global, /tmdbPagesForCatalogPage\(effectivePage\)/);
  assert.match(global, /catalogTotalPages\(res\.total_pages/);

  const provider = read('src/pages/ProviderPage.tsx');
  assert.match(provider, /useState<[^>]+>\('first_air_date\.desc'\)/);
  assert.match(provider, /Lançamentos ✨/);
  assert.match(provider, /tmdbPagesForCatalogPage\(effectivePage\)/);
  assert.match(provider, /interleaveCatalogBlocks/);

  const tmdb = read('src/services/tmdb.ts');
  assert.match(tmdb, /getProviderMovies = async \([^)]*genreId\?: number\)/);
  assert.match(tmdb, /getProviderSeries = async \([^)]*genreId\?: number\)/);
});
