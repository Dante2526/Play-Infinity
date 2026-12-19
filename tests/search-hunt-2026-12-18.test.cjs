// Caçada de busca 2026-12-18: ano no termo, falha transitória de
// confirmação/kids virando "nenhum título", duplicata local inicial,
// voltar/voz, selos assíncronos e sugestões futuras.
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const nativeFetch = global.fetch;
const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let api, fixture;
const movie = (id, title, year) => ({ id, title, media_type: 'movie', poster_path: '/p.jpg', release_date: `${year}-01-01` });
const localMovie = (id, title, year, extra = {}) => ({
  id, tmdbId: id, title, type: 'movie', imageUrl: '/p.jpg', genres: [], year, ...extra,
});

beforeEach(async () => {
  fixture = global.__searchFixture = { metadata: [], queries: [] };
  const output = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/services/catalogSearch.ts')], bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '"https://native.test"' },
    plugins: [{ name: 'metadata-fixture', setup(build) {
      build.onResolve({ filter: /\/tmdb$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export const searchMultiOutcome=async(query,page=1)=>{globalThis.__searchFixture.queries.push(query);return globalThis.__searchFixture.error?{ok:false,response:{results:[]}}:{ok:true,response:{results:page===1?globalThis.__searchFixture.metadata:[]}};};
        export const formatImageUrl=p=>p; export const formatResponsiveBackdropUrl=p=>p; export const getGenreNames=()=>[];
      ` }));
    } }],
  });
  const filename = path.join(ROOT, 'tests/virtual-catalog-search.cjs');
  const compiled = new Module(filename, module); compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename); api = compiled.exports;
});
afterEach(() => { global.fetch = nativeFetch; delete global.__searchFixture; });

test('ano no fim: match local homônimo ordena pelo ano e TMDB recebe só o título', async () => {
  global.fetch = () => assert.fail('local confirmado não sonda');
  const updates = [];
  const outcome = await api.searchCatalog(
    'Avatar (2009)',
    [localMovie(2, 'Avatar', '2022'), localMovie(1, 'Avatar', 2009)],
    new AbortController().signal, items => updates.push(items),
  );
  assert.equal(outcome.incomplete, false);
  assert.deepEqual(updates.at(-1).map(i => i.id), [1, 2], 'ano pedido primeiro, homônimo atrás');
  assert.ok(fixture.queries.length > 0 && fixture.queries.every(q => q === 'avatar'),
    `TMDB sem ano colado: ${fixture.queries}`);
});

test('ano que é parte do título não some: Blade Runner 2049 (2017)', async () => {
  global.fetch = () => assert.fail('local confirmado não sonda');
  const updates = [];
  await api.searchCatalog(
    'blade runner 2049',
    [localMovie(3, 'Blade Runner 2049', 2017), localMovie(4, 'Blade Runner', 1982)],
    new AbortController().signal, items => updates.push(items),
  );
  assert.deepEqual(updates.at(-1).map(i => i.id), [3, 4]);
});

test('batch e lookup fora do ar: incomplete, nunca "nenhum título" definitivo', async () => {
  fixture.metadata = [movie(10, 'Filme Novo', 2026)];
  global.fetch = async () => new Response('', { status: 503 });
  const updates = [];
  const outcome = await api.searchCatalog('filme novo', [], new AbortController().signal, items => updates.push(items));
  assert.deepEqual(updates.at(-1), []);
  assert.equal(outcome.incomplete, true);
});

test('negativo 200 do batch e do lookup segue definitivo (incomplete false)', async () => {
  fixture.metadata = [movie(11, 'Filme Sem Fonte', 2026)];
  global.fetch = async raw => raw.startsWith('/api/check')
    ? Response.json({ playableMovieIds: [], playableSeriesIds: [] })
    : Response.json({ error: 'Not found' });
  const updates = [];
  const outcome = await api.searchCatalog('filme sem fonte', [], new AbortController().signal, items => updates.push(items));
  assert.deepEqual(updates.at(-1), []);
  assert.equal(outcome.incomplete, false);
});

test('batch fora mas lookup confirma: resultado entra sem incomplete', async () => {
  fixture.metadata = [movie(12, 'Filme Lookup', 2026)];
  global.fetch = async raw => raw.startsWith('/api/check')
    ? new Response('', { status: 503 })
    : Response.json({ mixdrop: 'arquivo', audio: 'Dublado' });
  const updates = [];
  const outcome = await api.searchCatalog('filme lookup', [], new AbortController().signal, items => updates.push(items));
  assert.deepEqual(updates.at(-1).map(i => [i.id, i.audioHint]), [[12, 'dub']]);
  assert.equal(outcome.incomplete, false);
});

test('kids: detalhes fora escondem sem virar definitivo; sem classificação 200 é definitivo', async () => {
  const kidLocal = () => localMovie(20, 'Desenho Legal', 2024);
  global.fetch = async () => new Response('', { status: 503 });
  let updates = [];
  let outcome = await api.searchCatalog('desenho legal', [kidLocal()], new AbortController().signal,
    items => updates.push(items), undefined, { kidsProfile: true });
  assert.deepEqual(updates.at(-1), [], 'sem classificação conhecida não entra no kids');
  assert.equal(outcome.incomplete, true, 'falha transitória é inconclusiva');

  global.fetch = async () => Response.json({ id: 20, release_dates: { results: [] } });
  updates = [];
  outcome = await api.searchCatalog('desenho legal', [kidLocal()], new AbortController().signal,
    items => updates.push(items), undefined, { kidsProfile: true });
  assert.deepEqual(updates.at(-1), []);
  assert.equal(outcome.incomplete, false, 'TMDB respondeu sem classificação: fora, definitivo');
});

test('duplicata local tipada não aparece duas vezes nem na publicação inicial', async () => {
  global.fetch = () => assert.fail('local confirmado não sonda');
  const item = localMovie(30, 'Filme Repetido', 2020);
  const updates = [];
  await api.searchCatalog('filme repetido', [item, { ...item }], new AbortController().signal,
    items => updates.push(items));
  assert.ok(updates.length > 0 && updates.every(list => list.length === 1),
    `publicações: ${updates.map(list => list.length)}`);
});

test('página: voltar lembra busca, voz antiga não ressuscita, selos assinados', () => {
  const page = read('src/pages/GlobalSearchPage.tsx');
  assert.match(page, /rememberedSearch/);
  assert.match(page, /consumedVoiceNonce/);
  assert.match(page, /useSyncExternalStore\(subscribeAudioHints/);
  assert.match(page, /useSyncExternalStore\(subscribeCamEvidence/);
  assert.match(page, /useSyncExternalStore\(subscribeAvailabilitySnapshot/);
  assert.match(page, /ensureRuntimeSnapshot\(\)/);
  assert.match(page, /Alguns títulos não puderam ser confirmados agora/);
  // Sugestões (busca vazia) com o mesmo gate futuro do card de resultado.
  assert.ok((page.match(/item\.releaseDate > new Date\(\)\.toISOString\(\)\.slice\(0, 10\)\)\) \{ onItemClick/g) || []).length >= 2);
});

test('TMDB search/multi sem adulto explícito, como o discover', () => {
  assert.match(read('src/services/tmdb.ts'), /search\/multi\?query=[^`]*include_adult=false/);
});
