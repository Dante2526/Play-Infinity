const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const nativeFetch = global.fetch;
const root = path.resolve(__dirname, '..');
let api, media, fixture;
const tick = () => new Promise(resolve => setImmediate(resolve));

async function bundle(entry, plugins = []) {
  const output = await esbuild.build({
    entryPoints: [path.join(root, entry)], bundle: true, format: 'cjs',
    platform: 'node', packages: 'external', write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '"https://native.test"' },
    plugins,
  });
  const filename = path.join(root, 'tests/virtual-round4.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

beforeEach(async () => {
  fixture = global.__round4Fixture = { metadata: [], delayMetadata: false };
  api = await bundle('src/services/catalogSearch.ts', [{ name: 'tmdb-fixture', setup(build) {
    build.onResolve({ filter: /\/tmdb$/ }, args => ({ path: args.path, namespace: 'fixture' }));
    build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
      export const searchMultiOutcome = async (query, page = 1) => {
        if (globalThis.__round4Fixture.delayMetadata) {
          await new Promise(resolve => {
            (globalThis.__round4Fixture.metadataWaiters ||= []).push(resolve);
          });
        }
        return { ok: true, response: { results: page === 1 ? globalThis.__round4Fixture.metadata : [] } };
      };
      export const formatImageUrl = p => p ? 'https://image.tmdb.org/t/p/w500' + p : 'UNSPLASH';
      export const formatResponsiveBackdropUrl = p => p ? 'https://image.tmdb.org/t/p/w780' + p : 'UNSPLASH';
      export const getGenreNames = () => [];
    ` }));
  } }]);
  media = await bundle('src/utils/mediaUtils.ts');
});
afterEach(() => { global.fetch = nativeFetch; delete global.__round4Fixture; });

const local = (id, title, extra = {}) => ({ id, title, type: 'series', imageUrl: '/p.jpg', genres: [], ...extra });

test('busca publica o local antes do TMDB responder', async () => {
  fixture.delayMetadata = true;
  fixture.metadata = [];
  global.fetch = async () => Response.json({});
  const updates = [];
  const pending = api.searchCatalog('veronica', [local(1, 'Verônica com K')],
    new AbortController().signal, items => updates.push(items.map(i => i.title)));
  await tick(); await tick();
  assert.deepEqual(updates[0], ['Verônica com K']);
  (fixture.metadataWaiters || []).forEach(resolve => resolve());
  await pending;
});

test('pessoa: known_for entra pelo funil de confirmação de fonte', async () => {
  fixture.metadata = [{
    id: 50, name: 'Ator Famoso', media_type: 'person',
    known_for: [{ id: 77, title: 'Filme do Ator', media_type: 'movie', poster_path: '/f.jpg' }],
  }];
  global.fetch = async raw => raw.includes('check-playable-batch')
    ? Response.json({ playableMovieIds: [77], playableSeriesIds: [] })
    : Response.json({ error: 'not found' });
  const updates = [];
  await api.searchCatalog('ator famoso', [], new AbortController().signal, items => updates.push(items));
  assert.deepEqual(updates.at(-1).map(i => [i.id, i.title, i.type]), [[77, 'Filme do Ator', 'movie']]);
});

test('título original casa e ranqueia; substring no meio da palavra não casa local', async () => {
  fixture.metadata = [{
    id: 129, title: 'A Viagem de Chihiro', original_title: 'Spirited Away',
    media_type: 'movie', poster_path: '/c.jpg',
  }];
  global.fetch = async raw => raw.includes('check-playable-batch')
    ? Response.json({ playableMovieIds: [129], playableSeriesIds: [] })
    : Response.json({ error: 'not found' });
  const updates = [];
  await api.searchCatalog('spirited away', [], new AbortController().signal, items => updates.push(items));
  assert.equal(updates.at(-1)[0].id, 129);
  assert.equal(updates.at(-1)[0].originalTitle, 'Spirited Away');

  fixture.metadata = [];
  const updates2 = [];
  await api.searchCatalog('arte', [local(2, 'Quarteto Fantástico')],
    new AbortController().signal, items => updates2.push(items));
  assert.deepEqual(updates2.at(-1), []);
});

test('kids: confirmado sem classificação enriquece e só entra até 12', async () => {
  fixture.metadata = [
    { id: 201, title: 'Desenho Livre', media_type: 'movie', poster_path: '/a.jpg', genre_ids: [16], original_language: 'en' },
    { id: 202, title: 'Filme Adulto', media_type: 'movie', poster_path: '/b.jpg', genre_ids: [18], original_language: 'en' },
  ];
  global.fetch = async raw => {
    if (raw.includes('check-playable-batch')) {
      return Response.json({ playableMovieIds: [201, 202], playableSeriesIds: [] });
    }
    if (raw.includes('/api/tmdb/movie/201')) {
      return Response.json({ id: 201, release_dates: { results: [{ iso_3166_1: 'BR', release_dates: [{ certification: 'L' }] }] } });
    }
    if (raw.includes('/api/tmdb/movie/202')) {
      return Response.json({ id: 202, release_dates: { results: [{ iso_3166_1: 'BR', release_dates: [{ certification: '18' }] }] } });
    }
    return Response.json({ error: 'not found' });
  };
  const updates = [];
  await api.searchCatalog('filme desenho', [], new AbortController().signal,
    items => updates.push(items), undefined, { kidsProfile: true });
  const last = updates.at(-1);
  assert.deepEqual(last.map(i => i.id), [201]);
  assert.equal(last[0].certification, 'L');
});

test('sem capa não inventa foto; donghua é anime e série coreana é dorama', async () => {
  fixture.metadata = [
    { id: 301, name: 'Donghua Sem Capa', media_type: 'tv', genre_ids: [16], original_language: 'zh' },
    { id: 302, name: 'Dorama Novo', media_type: 'tv', poster_path: '/d.jpg', genre_ids: [18], original_language: 'ko' },
  ];
  global.fetch = async raw => raw.includes('check-playable-batch')
    ? Response.json({ playableMovieIds: [], playableSeriesIds: [301, 302] })
    : Response.json({ error: 'not found' });
  const updates = [];
  await api.searchCatalog('donghua dorama', [], new AbortController().signal, items => updates.push(items));
  const byId = new Map(updates.at(-1).map(i => [i.id, i]));
  assert.equal(byId.get(301).imageUrl, '');
  assert.equal(byId.get(301).posterUrl, '');
  assert.equal(byId.get(301).isAnime, true);
  assert.equal(byId.get(302).isDorama, true);
  assert.equal(byId.get(302).isAnime, false);
});

test('titleSimilarity: substring/franquia não vale 1 e número de sequência conta', () => {
  assert.equal(media.titleSimilarity('Harry Potter', 'Harry Potter'), 1);
  assert.ok(media.titleSimilarity('Harry Potter', 'Harry Potter e a Câmara Secreta') < 0.8);
  assert.ok(media.titleSimilarity('Avatar', 'Avatar: O Caminho da Água') < 0.8);
  assert.ok(media.titleSimilarity('Avatar 2', 'Avatar 3') < 0.8);
  assert.equal(media.titlesLookLikeSame('Harry Potter', 'Harry Potter e a Câmara Secreta'), false);
  assert.equal(media.titlesLookLikeSame('Homem-Aranha Sem Volta Para Casa', 'Homem-Aranha: Sem Volta pra Casa'), true);
});

test('classifyAnimeDorama: critério único', () => {
  assert.deepEqual(
    media.classifyAnimeDorama({ type: 'series', genre_ids: [16], original_language: 'zh' }),
    { isAnime: true, isDorama: false });
  assert.deepEqual(
    media.classifyAnimeDorama({ type: 'series', genre_ids: [16], original_language: 'ko' }),
    { isAnime: true, isDorama: false });
  assert.deepEqual(
    media.classifyAnimeDorama({ type: 'series', genre_ids: [18], original_language: 'ko' }),
    { isAnime: false, isDorama: true });
  assert.deepEqual(
    media.classifyAnimeDorama({ type: 'movie', genre_ids: [18], original_language: 'ko' }),
    { isAnime: false, isDorama: false });
});

test('wiring: modal só popula temporada verificada; gaveta sem união fantasma nem episódio sem data', () => {
  const modal = fs.readFileSync(path.join(root, 'src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(modal, /getAvailableSeasonsState\(numericId/);
  assert.match(modal, /state\.verified && state\.seasons\.length > 0/);
  assert.doesNotMatch(modal, /getAvailableSeasonsForSeries/);
  const hook = fs.readFileSync(path.join(root, 'src/hooks/useSeasonEpisodes.ts'), 'utf8');
  assert.match(hook, /\[\.\.\.catalogSeasons, \.\.\.offlineSeasons\]/);
  assert.doesNotMatch(hook, /\[\.\.\.verifiedOnly, \.\.\.requestedSeasons/);
  assert.match(hook, /Boolean\(e\?\.air_date\)/);
  assert.match(hook, /episodeAvailabilityInfo\.tmdbId === numericId/);
});

test('wiring Details: disponibilidade amarrada, identidade limpa, CTA e kids', () => {
  const details = fs.readFileSync(path.join(root, 'src/pages/DetailsPage.tsx'), 'utf8');
  assert.match(details, /episodeAvailabilityInfo\.season === selectedSeason/);
  assert.match(details, /episodeAvailabilityInfo\.tmdbId === Number\(effectiveTmdbId\)/);
  assert.match(details, /imdbId: undefined,\s*\n\s*certification: undefined/);
  assert.match(details, /movie\/\$\{identity\.id\}/);
  assert.doesNotMatch(details, /movie\/\$\{prev\.imdbId \|\| identity\.id\}/);
  assert.match(details, /genres: detailGenres\.length > 0 \? detailGenres : prev\.genres/);
  assert.match(details, /original_language: \(tmdbDetails as any\)\?\.original_language \?\? item\.original_language/);
  assert.match(details, /seasonsCtaBlocked/);
  assert.match(details, /isFutureRelease/);
  assert.match(details, /Sinopse em inglês \(sem tradução disponível\)/);
  assert.doesNotMatch(details, /Classificação indicativa: \{certification\}/);
  assert.doesNotMatch(details, /images\.unsplash\.com\/photo/);
});

test('wiring tmdb: cache legado persiste, memo 404 tem TTL, remapeamento mescla extras', () => {
  const tmdb = fs.readFileSync(path.join(root, 'src/services/tmdb.ts'), 'utf8');
  assert.match(tmdb, /migratedLegacy/);
  assert.match(tmdb, /FAIL_MEMO_TTL/);
  assert.match(tmdb, /ts: Date\.now\(\),\s*\n\s*\}\);/);
  assert.match(tmdb, /Extras verificados além da grade TMDB não somem no remapeamento/);
  assert.match(tmdb, /s >= 0\.8/);
  assert.doesNotMatch(tmdb, /titleSimilarity\(opts\.title, candidateTitle\) >= 0\.5/);
});
