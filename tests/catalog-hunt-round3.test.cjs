// Caçada de catálogo rodada 3 (2026-12-15): filtro kids cego por mapper
// sem metadados, busca cortando antes do filtro, temporada anterior
// rotulada como a nova, chip de lançamentos sem ano, gênero de filme em
// séries, identidade TMDB memoizando falha transitória.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let mostWatched, profileScope;

before(async () => {
  const esbuild = require('esbuild');
  const load = async (entry) => {
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
      external: ['firebase', 'firebase/*', 'react', 'react-dom'],
    });
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
    return mod.exports;
  };
  mostWatched = await load('src/services/mostWatchedLogic');
  profileScope = await load('src/services/profileScope');
});

test('kids: genre_ids crus bloqueiam terror/crime mesmo sem nome traduzido', () => {
  assert.equal(profileScope.isAllowedForKids({ genre_ids: [27] }), false);
  assert.equal(profileScope.isAllowedForKids({ genre_ids: [80, 18] }), false);
  // Sem classificação conhecida não entra (decisão do dono 2026-12-16),
  // mesmo gênero infantil; com classificação até 12 entra.
  assert.equal(profileScope.isAllowedForKids({ genre_ids: [16, 10751] }), false);
  assert.equal(profileScope.isAllowedForKids({ genre_ids: [16, 10751], certification: 'L' }), true);
  assert.equal(profileScope.isAllowedForKids({ adult: true, genre_ids: [16] }), false);
});

test('mais assistidos: metadados kids sobrevivem à normalização do ranking', () => {
  const ranked = mostWatched.rankMostWatched([
    { id: 10, tmdbId: 10, title: 'Terror Real', type: 'movie', imageUrl: 'https://img.example/a.jpg', views: 5, genre_ids: [27], adult: false },
    { id: 11, tmdbId: 11, title: 'Desenho', type: 'movie', imageUrl: 'https://img.example/b.jpg', views: 3, genres: ['Animação'], genre_ids: [16] },
  ]);
  assert.equal(ranked.length, 2);
  assert.deepEqual(ranked[0].genre_ids, [27]);
  assert.deepEqual(ranked[1].genres, ['Animação']);
  // Home: no kids, card sem metadado não entra.
  assert.match(read('src/pages/HomePage.tsx'), /displayedMostWatched/);
  assert.match(read('src/pages/HomePage.tsx'), /item\.certification \|\| item\.adult === true/);
});

test('home: mappers carregam gênero/adulto/idioma p/ o filtro kids', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /playinfinity_hero_trending_v2/);
  // releaseCards, because, hero, anime, dorama, kids filmes/séries
  assert.ok((home.match(/genre_ids: (item|a|d|m|s)\.genre_ids/g) || []).length >= 7);
  assert.ok((home.match(/adult: (item|a|d|m|s)\.adult === true/g) || []).length >= 7);
  assert.match(read('src/utils/lgbtUtils.ts'), /genre_ids: item\.genre_ids/);
  // Similares: mapper renomeou r -> cand e carrega o trio completo.
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /genre_ids: cand\.genre_ids \|\| \[\]/);
  assert.match(details, /adult: cand\.adult === true/);
  assert.match(details, /original_language: cand\.original_language/);
});

test('busca: predicado tipo/anime/kids antes do teto de candidatos', () => {
  const search = read('src/services/catalogSearch.ts');
  assert.match(search, /predicate\?: \(item: CatalogItem\) => boolean/);
  assert.match(search, /if \(predicate && !predicate\(item\)\) continue;/);
  const page = read('src/pages/GlobalSearchPage.tsx');
  assert.match(page, /activeFilter === 'anime' && !item\.isAnime/);
  assert.match(page, />\s*Animes\s*</);
});

test('detalhes: episódios etiquetados por título+temporada e trailer no gate kids', () => {
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /seasonDataState\.season === selectedSeason/);
  assert.match(details, /seasonDataState\.id === Number\(effectiveTmdbId\)/);
  assert.match(details, /catalogSeasonsState\.id === Number\(effectiveTmdbId\)/);
  assert.match(details, /kidsGate === "allowed" && \(trailerVideosList\.length > 0/);
  assert.doesNotMatch(details, /year: new Date\(\)\.getFullYear\(\),\n\s+rating: '★'/);
  assert.match(details, /SERIES_EPISODE_SCHEDULE\[Number\(effectiveTmdbId\)\]/);
});

test('provider/global: lançamentos com piso de ano e gênero válido por tipo', () => {
  const tmdb = read('src/services/tmdb.ts');
  assert.match(tmdb, /first_air_date\.gte=\$\{releaseDateGte\}/);
  assert.match(tmdb, /primary_release_date\.gte=\$\{releaseDateGte\}/);
  assert.match(tmdb, /'49\|3186'/);
  const provider = read('src/pages/ProviderPage.tsx');
  assert.match(provider, /releaseDateGte = isReleases \? `\$\{new Date\(\)\.getFullYear\(\)\}-01-01`/);
  assert.match(provider, /catalogGenreChips\(filterType\)/);
  assert.doesNotMatch(provider, /Catálogo completo de séries/);
  const global = read('src/pages/GlobalCatalogPage.tsx');
  assert.match(global, /CURRENT_YEAR - 1/);
  assert.match(global, /catalogGenreChips\(type === 'series' \? 'series' : 'movie'\)/);
});

test('TMDB: identidade só memoiza 404 e fallback kids mantém without_genres', () => {
  const tmdb = read('src/services/tmdb.ts');
  assert.match(tmdb, /if \(original\.status === 404\) setIdentityCache/);
  assert.doesNotMatch(tmdb, /with_genres=16,10751&include_adult=false&vote_count\.gte=5/);
  assert.doesNotMatch(tmdb, /with_genres=10762&include_adult=false&vote_count\.gte=1/);
});

test('favoritos: metadado dinâmico preserva adulto/idioma/anime', () => {
  const fav = read('src/services/favorites.ts');
  assert.match(fav, /adult: item\.adult \?\? meta\[id\]\?\.adult/);
  assert.match(fav, /isAnime: item\.isAnime \?\? meta\[id\]\?\.isAnime/);
  assert.match(fav, /genre_ids: \(details\.genres \|\| \[\]\)\.map\(g => g\.id\)/);
  assert.doesNotMatch(fav, /próxima temporada está em produção/);
  assert.doesNotMatch(fav, /networks\?\.\[0\]\?\.name \|\| "Streaming"/);
});
