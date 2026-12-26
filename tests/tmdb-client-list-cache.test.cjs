/**
 * Cache persistente de listas TMDB no cliente (timeout 9s pós-deploy).
 * Deploy zera o cache do servidor e a home disparava ~10 discover frios
 * numa VPS de 1GB: todos passavam dos 9s e as fileiras sumiam no
 * fallback vazio. Lista salva serve stale na hora + revalida em
 * background; busca nunca serve stale; timeout ganha 1 retry que junta
 * no voo/cache do servidor.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), Module = require('node:module');
const esbuild = require('esbuild');

const store = new Map();
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

let tmdb;
let fetchCalls = [];
let fetchImpl = async () => { throw new Error('fetch não configurado'); };
global.fetch = async (url, opts) => { fetchCalls.push(String(url)); return fetchImpl(url, opts); };

const jsonResponse = (data, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});

before(async () => {
  const root = path.resolve(__dirname, '..');
  const out = await esbuild.build({
    stdin: {
      contents: "export * from './src/services/tmdb';",
      loader: 'ts',
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    packages: 'external',
    format: 'cjs',
    write: false,
    logLevel: 'silent',
  });
  const virtualPath = path.join(root, 'tests/virtual-tmdb-client.cjs');
  const m = new Module(virtualPath, module);
  m.filename = virtualPath;
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, virtualPath);
  tmdb = m.exports;
});

test('isTmdbListCacheUrl: só listas, nunca busca/detalhes/temporada', () => {
  assert.equal(tmdb.isTmdbListCacheUrl('/api/tmdb/discover/tv?language=pt-BR&page=1'), true);
  assert.equal(tmdb.isTmdbListCacheUrl('/api/tmdb/trending/all/week?language=pt-BR'), true);
  assert.equal(tmdb.isTmdbListCacheUrl('/api/tmdb/movie/131634/similar?language=pt-BR&page=1'), true);
  assert.equal(tmdb.isTmdbListCacheUrl('/api/tmdb/movie/popular?language=pt-BR&page=1'), true);
  assert.equal(tmdb.isTmdbListCacheUrl('/api/tmdb/search/multi?query=harry'), false);
  assert.equal(tmdb.isTmdbListCacheUrl('/api/tmdb/movie/550?language=pt-BR'), false);
  assert.equal(tmdb.isTmdbListCacheUrl('/api/tmdb/tv/1399/season/1?language=pt-BR'), false);
});

test('lista stale salva responde na hora e revalida em background', async () => {
  const url = '/api/tmdb/trending/all/week?language=pt-BR';
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify({
    [url]: { at: Date.now() - 60 * 60 * 1000, data: { page: 1, results: [{ id: 1, title: 'Velho' }], total_pages: 1, total_results: 1 } },
  }));
  fetchCalls = [];
  fetchImpl = async () => {
    await new Promise(r => setTimeout(r, 150));
    return jsonResponse({ page: 1, results: [{ id: 2, title: 'Novo' }], total_pages: 1, total_results: 1 });
  };

  const started = Date.now();
  const first = await tmdb.getTrending('all', 'week');
  assert.ok(Date.now() - started < 100, 'stale não espera a rede');
  assert.equal(first.results[0].title, 'Velho');

  await new Promise(r => setTimeout(r, 300));
  assert.equal(fetchCalls.length, 1, 'revalidação em background chama 1x');
  const persisted = JSON.parse(store.get('play-infinity:tmdb-list-cache-v1'));
  assert.equal(persisted[url].data.results[0].title, 'Novo', 'persistente atualizado');

  const second = await tmdb.getTrending('all', 'week');
  assert.equal(second.results[0].title, 'Novo');
  assert.equal(fetchCalls.length, 1, 'segunda leitura vem do cache, sem rede');
});

test('busca nunca serve stale salvo', async () => {
  const url = '/api/tmdb/search/multi?query=harry&language=pt-BR&page=1&include_adult=false';
  const cache = JSON.parse(store.get('play-infinity:tmdb-list-cache-v1') || '{}');
  cache[url] = { at: Date.now() - 1000, data: { page: 1, results: [{ id: 9, title: 'Stale' }], total_pages: 1, total_results: 1 } };
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify(cache));
  fetchImpl = async () => jsonResponse({ success: false }, 503);

  const outcome = await tmdb.searchMultiOutcome('harry', 1);
  assert.equal(outcome.ok, false, 'busca com erro é falha, não stale disfarçado');
  assert.equal(outcome.response.results.length, 0);
});

test('timeout (AbortError) ganha 1 retry e entrega o dado', async () => {
  fetchCalls = [];
  let attempt = 0;
  fetchImpl = async () => {
    attempt++;
    if (attempt === 1) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    return jsonResponse({ page: 1, results: [{ id: 5, title: 'Chegou' }], total_pages: 1, total_results: 1 });
  };

  const data = await tmdb.getPopularMovies();
  assert.equal(data.results[0].title, 'Chegou');
  assert.equal(fetchCalls.length, 2, 'retry único após timeout');
});


test('Google TMDB cliente: entrada futura/vazia envenenada não é servida', async () => {
  const popularSeriesUrl = '/api/tmdb/tv/popular?language=pt-BR&page=1';
  const topRatedTvUrl = '/api/tmdb/tv/top_rated?language=pt-BR&page=1';
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify({
    [popularSeriesUrl]: { at: Date.now() + 60 * 60 * 1000, data: { page: 1, results: [{ id: 1, title: 'Futuro' }] } },
    [topRatedTvUrl]: { at: Date.now(), data: { page: 1, results: [] } },
  }));
  fetchImpl = async () => jsonResponse({ page: 1, results: [{ id: 2, title: 'Novo' }], total_pages: 1, total_results: 1 });
  assert.equal((await tmdb.getPopularSeries()).results[0].title, 'Novo');
  assert.equal((await tmdb.getTopRated('tv')).results[0].title, 'Novo');
});

test('Google TMDB cliente: vazio do upstream não apaga stale e revalidação tem throttle', async () => {
  const url = '/api/tmdb/movie/top_rated?language=pt-BR&page=1';
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify({
    [url]: { at: Date.now() - 60 * 60 * 1000, data: { page: 1, results: [{ id: 1, title: 'Velho' }], total_pages: 1, total_results: 1 } },
  }));
  fetchCalls = [];
  fetchImpl = async () => jsonResponse({ page: 1, results: [], total_pages: 0, total_results: 0 });
  assert.equal((await tmdb.getTopRated('movie')).results[0].title, 'Velho');
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await tmdb.getTopRated('movie')).results[0].title, 'Velho');
  assert.equal(fetchCalls.length, 1, 'revalidação vazia não repete a cada leitura (throttle 60s)');
});

test('Google TMDB cliente: falha de revalidação também respeita throttle', async () => {
  const url = '/api/tmdb/discover/tv?language=pt-BR&sort_by=popularity.desc&page=77&include_adult=false';
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify({
    [url]: { at: Date.now() - 60 * 60 * 1000, data: { page: 77, results: [{ id: 1, title: 'Velho' }], total_pages: 1, total_results: 1 } },
  }));
  fetchCalls = [];
  fetchImpl = async () => jsonResponse({ success: false }, 503);
  assert.equal((await tmdb.discoverSeries(77)).results[0].title, 'Velho');
  await new Promise(r => setTimeout(r, 50));
  assert.equal((await tmdb.discoverSeries(77)).results[0].title, 'Velho');
  assert.equal(fetchCalls.length, 1);
});

test('Google TMDB cliente: busca em timeout não ganha retry (não dobra a espera)', async () => {
  fetchCalls = [];
  fetchImpl = async () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    throw err;
  };
  const outcome = await tmdb.searchMultiOutcome('timeout-sem-retry', 1);
  assert.equal(outcome.ok, false);
  assert.equal(fetchCalls.length, 1);
});

test('Google TMDB cliente: poda mantém teto total e a entrada nova', async () => {
  const seeded = {};
  for (let i = 0; i < 18; i++) {
    seeded[`/api/tmdb/discover/movie?language=pt-BR&page=${2000 + i}`] = {
      at: Date.now() - (18 - i) * 60 * 1000,
      data: { page: 2000 + i, results: [{ id: i + 1, title: 'x'.repeat(100000) }] },
    };
  }
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify(seeded));
  fetchImpl = async () => jsonResponse({ page: 88, results: [{ id: 88, title: 'Novo' }], total_pages: 1, total_results: 1 });
  assert.equal((await tmdb.discoverMovies(88)).results[0].title, 'Novo');
  const serialized = store.get('play-infinity:tmdb-list-cache-v1');
  assert.ok(serialized.length <= 1536 * 1024 + 1024, `cache podado ao teto (ficou ${serialized.length})`);
  const persisted = JSON.parse(serialized);
  assert.ok(Object.keys(persisted).some(key => key.includes('page=88')), 'entrada nova fica');
  assert.ok(!Object.keys(persisted).some(key => key.includes('page=2000')), 'mais antiga sai');
});

test('Google TMDB cliente: mutação do chamador não envenena o cache em memória', async () => {
  const first = await tmdb.getPopularMovies();
  first.results[0].title = 'Mutado';
  const second = await tmdb.getPopularMovies();
  assert.equal(second.results[0].title, 'Chegou');
});

test('rodada 2 cliente: 404 definitivo não é mascarado por stale salvo', async () => {
  const url = '/api/tmdb/discover/movie?language=pt-BR&sort_by=popularity.desc&page=991&include_adult=false';
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify({
    [url]: { at: Date.now() - 60 * 60 * 1000, data: { page: 991, results: [{ id: 1, title: 'Velho' }] } },
  }));
  // Foreground sem stale servível de cara só acontece via revalidação;
  // aqui o 404 chega na revalidação e não pode renovar o stale.
  fetchImpl = async () => jsonResponse({ success: false }, 404);
  const data = await tmdb.discoverMovies(991);
  assert.equal(data.results[0].title, 'Velho', 'stale ainda serve na leitura (SWR)');
  await new Promise(r => setTimeout(r, 50));
  const persisted = JSON.parse(store.get('play-infinity:tmdb-list-cache-v1'));
  const entry991 = Object.entries(persisted).find(([k]) => k.includes('page=991'))?.[1];
  assert.ok(entry991 && Date.now() - entry991.at > 30 * 60 * 1000, '404 não renova timestamp do stale');
});

test('rodada 2 cliente: chave persistente normalizada (ordem/cb não fragmentam)', async () => {
  const seededKey = '/api/tmdb/discover/tv?page=555&cb=123&include_adult=false&sort_by=popularity.desc&language=pt-BR';
  store.set('play-infinity:tmdb-list-cache-v1', JSON.stringify({
    [seededKey]: { at: Date.now() - 1000, data: { page: 555, results: [{ id: 7, title: 'Salvo' }] } },
  }));
  fetchCalls = [];
  fetchImpl = async () => { throw new Error('não devia ir à rede'); };
  const data = await tmdb.discoverSeries(555);
  assert.equal(data.results[0].title, 'Salvo');
  assert.equal(fetchCalls.length, 0);
});

test('rodada 2 cliente: voo compartilhado não compartilha objeto mutável', async () => {
  fetchImpl = async () => {
    await new Promise(r => setTimeout(r, 60));
    return jsonResponse({ page: 556, results: [{ id: 8, title: 'Original' }] });
  };
  const [a, b] = await Promise.all([tmdb.discoverSeries(556), tmdb.discoverSeries(556)]);
  a.results[0].title = 'Mutado';
  assert.equal(b.results[0].title, 'Original');
});
