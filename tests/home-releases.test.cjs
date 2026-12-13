const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const nativeFetch = global.fetch;
let api, fixture, storage;
const item = (id, title = 'Release ' + id) => ({ id, title, poster_path: '/poster.jpg', release_date: '2026-10-22', vote_average: 7 });
const tick = () => new Promise(resolve => setImmediate(resolve));
// Confirmação unificada: POST /api/check-playable-batch { items: [...] }.
// Extrai os itens pedidos e monta a resposta no contrato do batch.
const batchItems = (raw, options) => {
  const url = new URL(raw, 'http://fixture');
  assert.equal(url.pathname, '/api/check-playable-batch');
  assert.equal(options?.method, 'POST');
  return JSON.parse(options.body).items;
};
const batchResponse = (items, playableIds, servers = ['streamtape']) => Response.json({
  items: items.map(entry => ({
    id: entry.id,
    type: entry.type,
    playable: playableIds.includes(entry.id),
    servers: playableIds.includes(entry.id) ? servers : [],
    audio: playableIds.includes(entry.id) ? 'dub' : null,
  })),
});
beforeEach(async () => {
  fixture = global.__releaseFixture = { pages: () => ({ results: [] }), known: new Set([100]), pageCalls: [] };
  storage = new Map();
  global.localStorage = { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) };
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    entryPoints: [path.join(root, 'src/services/homeReleaseFeed.ts')], bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
    plugins: [{ name: 'release-fixture', setup(build) {
      build.onResolve({ filter: /(?:\/tmdb|\/mediaUtils)$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path.endsWith('/tmdb') ? `
        const page=(type,p,source)=>{globalThis.__releaseFixture.pageCalls.push({type,page:p,source});
          return source==='pop' ? globalThis.__releaseFixture.pages(type,p) : {results:[]}};
        export const getMovieReleases=async p=>page('movie',p,'pop');
        export const getSeriesReleases=async p=>page('tv',p,'pop');
        export const getMovieReleasesByDate=async p=>page('movie',p,'date');
        export const getSeriesReleasesByDate=async p=>page('tv',p,'date');
        export const getSeriesRecentEpisodes=async p=>page('tv',p,'recent');
        export const getDetails=async()=>({seasons:[],last_episode_to_air:null});
      ` : `
        export const UNAVAILABLE_TITLES_OR_IDS=[999];
        export const isMediaAvailable=item=>globalThis.__releaseFixture.known.has(item.id);
        export const isMediaConfirmedDead=()=>false;
        export const getAudioHint=()=>null;
        export const rememberAudioHint=()=>{};
      ` }));
    } }],
  });
  const filename = path.join(root, 'tests/virtual-home-releases.cjs');
  const compiled = new Module(filename, module); compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename); api = compiled.exports;
});
afterEach(() => { global.fetch = nativeFetch; delete global.localStorage; delete global.__releaseFixture; });

test('a new title outside the build snapshot appears after live StreamTape confirmation', async () => {
  fixture.pages = (_, page) => ({ results: page === 1 ? [item(200)] : [] });
  global.fetch = async (raw, options) => {
    const items = batchItems(raw, options);
    assert.deepEqual(items, [{ id: 200, type: 'movie', name: 'Release 200' }]);
    return batchResponse(items, [200]);
  };
  const updates = [];
  await api.loadHomeReleases('movie', new AbortController().signal, items => updates.push(items));
  assert.deepEqual(updates.at(-1).map(i => i.id), [200]);
  assert.equal(updates.at(-1)[0].audioHint, 'dub');
  assert.deepEqual(api.readHomeReleases('movie').map(i => i.id), [200]);
});
test('known results publish before slower live confirmations finish', async () => {
  fixture.pages = (_, page) => ({ results: page === 1 ? [item(200), item(100)] : [] });
  let finish, requested;
  global.fetch = (raw, options) => { requested = batchItems(raw, options); return new Promise(resolve => { finish = resolve; }); };
  const updates = [];
  const pending = api.loadHomeReleases('movie', new AbortController().signal, items => updates.push(items));
  await tick(); assert.deepEqual(updates[0].map(i => i.id), [100]);
  finish(batchResponse(requested, [200], ['mixdrop'])); await pending;
  assert.deepEqual(updates.at(-1).map(i => i.id), [200, 100]);
});
test('metadata pages are independent, deduplicated and preserve release order and exclusions', async () => {
  fixture.known = new Set([100, 101, 102, 999]);
  fixture.pages = (_, page) => {
    if (page === 2) throw new Error('One page failed');
    return { results: page === 1 ? [item(100), item(999), item(102, 'Doraemon')] : [item(100), item(101)] };
  };
  global.fetch = async () => assert.fail('Known titles must not need live confirmation');
  const updates = [];
  await api.loadHomeReleases('movie', new AbortController().signal, items => updates.push(items));
  assert.deepEqual(updates.at(-1).map(i => i.id), [100, 101]);
  assert.equal(fixture.pageCalls.filter(call => call.source === 'pop').length, 3);
});
test('network or empty metadata retains the last successful persisted row', async () => {
  api.saveHomeReleases('tv', [item(200)]);
  fixture.pages = () => { throw new Error('TMDB timeout'); };
  await assert.rejects(api.loadHomeReleases('tv', new AbortController().signal, () => assert.fail('Do not publish empty data')), /No release metadata/);
  assert.deepEqual(api.readHomeReleases('tv').map(i => i.id), [200]);
});
test('missing sources never become visible simply because TMDB lists the title', async () => {
  fixture.pages = (_, page) => ({ results: page === 1 ? [item(200)] : [] });
  let calls = 0;
  global.fetch = async (raw, options) => { calls++; return batchResponse(batchItems(raw, options), []); };
  await api.loadHomeReleases('movie', new AbortController().signal, () => assert.fail('Unconfirmed title published'));
  assert.equal(api.readHomeReleases('movie').length, 0);
  // Negativo confirmado vale 10min: refresh imediato não re-sonda o mesmo título.
  await api.loadHomeReleases('movie', new AbortController().signal, () => assert.fail('Unconfirmed title published'));
  assert.equal(calls, 1);
});
test('confirmations are capped at 20 per cycle and later refreshes examine remaining candidates', async () => {
  fixture.pages = (_, page) => ({ results: page === 1 ? Array.from({ length: 25 }, (_, i) => item(200 + i)) : [] });
  const chunks = [];
  global.fetch = async (raw, options) => {
    const items = batchItems(raw, options);
    chunks.push(items.map(entry => entry.id));
    return batchResponse(items, []);
  };
  await api.loadHomeReleases('movie', new AbortController().signal, () => {});
  assert.deepEqual(chunks.map(chunk => chunk.length), [10, 10]);
  assert.equal(chunks.flat().length, 20);
  await api.loadHomeReleases('movie', new AbortController().signal, () => {});
  // Os 20 negativos seguem em cache (10min); o ciclo seguinte examina o resto.
  assert.deepEqual(chunks.at(-1), [220, 221, 222, 223, 224]);
});
test('unmount prevents late confirmation results from publishing or persisting', async () => {
  fixture.pages = (_, page) => ({ results: page === 1 ? [item(200)] : [] });
  let finish, requested;
  global.fetch = (raw, options) => { requested = batchItems(raw, options); return new Promise(resolve => { finish = resolve; }); };
  const controller = new AbortController();
  const pending = api.loadHomeReleases('movie', controller.signal, () => assert.fail('Late state update'));
  await tick(); controller.abort(); finish(batchResponse(requested, [200], ['mixdrop'])); await pending;
  assert.equal(storage.size, 0);
});
test('movie and series IDs use separate caches and the series confirmation specifies S1E1', async () => {
  fixture.pages = (_, page) => ({ results: page === 1 ? [item(200)] : [] });
  const calls = [];
  global.fetch = async (raw, options) => {
    const items = batchItems(raw, options); calls.push(items);
    const tv = items.find(entry => entry.type === 'tv');
    if (tv) { assert.equal(tv.season, 1); assert.equal(tv.episode, 1); }
    return batchResponse(items, [200], ['mixdrop']);
  };
  await Promise.all(['movie', 'tv'].map(type => api.loadHomeReleases(type, new AbortController().signal, () => {})));
  assert.equal(calls.length, 2); assert.equal(storage.size, 2);
  assert.deepEqual(api.readHomeReleases('movie').map(i => i.id), [200]);
  assert.deepEqual(api.readHomeReleases('tv').map(i => i.id), [200]);
});
test('transient confirmation errors are retried instead of becoming permanent negatives', async () => {
  fixture.pages = (_, page) => ({ results: page === 1 ? [item(200)] : [] });
  let calls = 0;
  global.fetch = async (raw, options) => {
    calls++;
    const url = new URL(raw, 'http://fixture');
    if (calls === 1) { // batch fora do ar
      assert.equal(url.pathname, '/api/check-playable-batch');
      return new Response('', { status: 503 });
    }
    if (calls === 2) { // fallback unitário também transitório: sem veredito, sem negativo
      assert.equal(url.pathname, '/api/encontrei-lookup');
      assert.equal(url.searchParams.get('tmdb_id'), '200');
      return new Response('', { status: 503 });
    }
    return batchResponse(batchItems(raw, options), [200]);
  };
  await api.loadHomeReleases('movie', new AbortController().signal, () => assert.fail('Failed title published'));
  const updates = []; await api.loadHomeReleases('movie', new AbortController().signal, items => updates.push(items));
  assert.equal(calls, 3); assert.equal(updates.at(-1)[0].id, 200);
});
test('expired or corrupt persistent cache is ignored safely', () => {
  storage.set('playinfinity:home-releases:v1:movie', JSON.stringify({ savedAt: Date.now() - 25 * 3600000, items: [item(200)] }));
  assert.equal(api.readHomeReleases('movie').length, 0);
  storage.set('playinfinity:home-releases:v1:tv', '{bad-json');
  assert.equal(api.readHomeReleases('tv').length, 0);
});
