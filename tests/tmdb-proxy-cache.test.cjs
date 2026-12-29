/**
 * Testes de integração da rota /api/tmdb via server/routes/tmdbProxy.ts
 *
 * Contexto (relatório de revisão #5): o router com cache LRU de 15 min
 * (tmdbCache em server/utils/caches) + deduplicação de requests inflight
 * existia em tmdbProxy.ts mas NUNCA foi montado no server.ts — a rota antiga
 * inline (linha ~516) fazia fetch direto no TMDB a cada requisição, sem
 * cache e sem timeout. Fix: router montado via app.use(tmdbProxyRouter) e
 * bloco antigo removido.
 *
 * Estratégia: empacota o router com esbuild, sobe em Express real (porta
 * efêmera) e mocka global.fetch SOMENTE para api.themoviedb.org — chamadas
 * ao servidor local de teste passam pelo fetch nativo.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), Module = require('node:module');
const esbuild = require('esbuild'), express = require('express');

let server, base, router, tmdbCache;
const nativeFetch = global.fetch;

// Estado do mock de upstream
let upstreamCalls = [];
let upstreamStatus = 200;
let upstreamBody = { page: 1, results: [{ id: 1, title: 'Filme Teste' }] };
let upstreamDelayMs = 0;
let upstreamRawBody = null;

before(async () => {
  const root = path.resolve(__dirname, '..');
  const out = await esbuild.build({
    stdin: {
      // Named re-exports: com format=cjs o default viraria .default
      contents: "import tmdbProxyRouter from './server/routes/tmdbProxy'; import { tmdbCache } from './server/utils/caches'; export { tmdbProxyRouter, tmdbCache };",
      loader: 'ts',
      resolveDir: root
    },
    bundle: true,
    platform: 'node',
    packages: 'external',
    format: 'cjs',
    write: false
  });

  const virtualPath = path.join(root, 'tests/virtual-tmdb-proxy.cjs');
  const m = new Module(virtualPath, module);
  m.filename = virtualPath;
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, virtualPath);
  router = m.exports.tmdbProxyRouter;
  tmdbCache = m.exports.tmdbCache;

  const app = express();
  app.use(router);
  await new Promise(resolve => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;

  // Mock de upstream: só intercepta TMDB; resto (servidor local) passa direto
  global.fetch = (async (url, opts) => {
    const u = String(url);
    if (u.includes('api.themoviedb.org')) {
      upstreamCalls.push(u);
      if (upstreamDelayMs > 0) await new Promise(r => setTimeout(r, upstreamDelayMs));
      return new Response(upstreamRawBody !== null ? upstreamRawBody : JSON.stringify(upstreamBody), {
        status: upstreamStatus,
        headers: { 'content-type': 'application/json' }
      });
    }
    return nativeFetch(url, opts);
  });
});

beforeEach(() => {
  upstreamCalls = [];
  upstreamStatus = 200;
  upstreamBody = { page: 1, results: [{ id: 1, title: 'Filme Teste' }] };
  upstreamDelayMs = 0;
  upstreamRawBody = null;
  tmdbCache.clear();
});

after(async () => {
  global.fetch = nativeFetch;
  if (server) await new Promise(r => server.close(r));
});

test('requisição repetida ao mesmo path é servida do cache LRU (1 único fetch upstream)', async () => {
  const url = `${base}/api/tmdb/trending/movie/week?language=pt-BR`;

  const r1 = await fetch(url);
  assert.equal(r1.status, 200);
  assert.equal(upstreamCalls.length, 1, 'primeira requisição deve ir ao upstream');
  // 200 fresco → header de cache curto
  assert.match(r1.headers.get('cache-control') || '', /max-age=120/);

  const d1 = await r1.json();
  const r2 = await fetch(url);
  const d2 = await r2.json();

  assert.equal(upstreamCalls.length, 1, 'segunda requisição NÃO deve ir ao upstream (cache LRU)');
  // hit de cache → header de cache longo
  assert.match(r2.headers.get('cache-control') || '', /max-age=(899|900)/, 'max-age é o restante da janela fresca');
  assert.deepEqual(d1, d2, 'dados do cache devem ser idênticos');
});

test('requests concorrentes idênticos são deduplicados (inflight)', async () => {
  upstreamDelayMs = 80; // segura o upstream para ambas chegarem "inflight"
  const url = `${base}/api/tmdb/movie/550?language=pt-BR`;

  const [r1, r2] = await Promise.all([fetch(url), fetch(url)]);

  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(upstreamCalls.length, 1, '2 requests simultâneios devem gerar 1 único fetch upstream');
});

test('query params diferentes têm chaves de cache distintas', async () => {
  await fetch(`${base}/api/tmdb/search/movie?query=batman`);
  await fetch(`${base}/api/tmdb/search/movie?query=matrix`);

  assert.equal(upstreamCalls.length, 2, 'queries distintas devem gerar 2 upstream calls');
  assert.ok(upstreamCalls[0].includes('query=batman'));
  assert.ok(upstreamCalls[1].includes('query=matrix'));
});

test('erro upstream (401) repassa status e NÃO é cacheado', async () => {
  upstreamStatus = 401;
  upstreamBody = { success: false, status_message: 'Invalid API key' };

  const r1 = await fetch(`${base}/api/tmdb/movie/999`);
  assert.equal(r1.status, 401);
  assert.equal(upstreamCalls.length, 1);
  assert.equal(r1.headers.get('cache-control'), null, 'resposta de erro não deve ter header de cache');

  const r2 = await fetch(`${base}/api/tmdb/movie/999`);
  assert.equal(r2.status, 401);
  assert.equal(upstreamCalls.length, 2, 'erro não deve ser cacheado — 2ª chamada volta ao upstream');
});

test('forma ?path= é suportada e api_key do servidor é anexada ao upstream (chave oculta do cliente)', async () => {
  process.env.TMDB_API_KEY = 'chave-teste-123';
  try {
    const r = await fetch(`${base}/api/tmdb?path=/movie/550`);
    assert.equal(r.status, 200);

    assert.equal(upstreamCalls.length, 1);
    assert.ok(upstreamCalls[0].startsWith('https://api.themoviedb.org/3/movie/550?'),
      `upstream URL inesperada: ${upstreamCalls[0]}`);
    assert.ok(upstreamCalls[0].includes('api_key=chave-teste-123'),
      'api_key do .env deve ser injetada pelo servidor');
    // path é removido da query repassada
    assert.ok(!upstreamCalls[0].includes('path='), 'param path não deve vazar ao upstream');
  } finally {
    delete process.env.TMDB_API_KEY;
  }
});

test('stale (>15min) responde na hora e revalida em background (SWR)', async () => {
  const key = 'discover/tv?language=pt-BR&page=1';
  tmdbCache.set(key, {
    status: 200,
    data: { page: 1, results: [{ id: 1, title: 'Velho' }] },
    fetchedAt: Date.now() - 16 * 60 * 1000,
  });
  upstreamBody = { page: 1, results: [{ id: 2, title: 'Novo' }] };
  upstreamDelayMs = 120; // upstream lento: resposta stale não pode esperar

  const started = Date.now();
  const r1 = await fetch(`${base}/api/tmdb/${key}`);
  const elapsed = Date.now() - started;
  assert.equal(r1.status, 200);
  assert.ok(elapsed < 100, `stale deve responder sem esperar o upstream (levou ${elapsed}ms)`);
  assert.equal((await r1.json()).results[0].title, 'Velho');
  assert.match(r1.headers.get('cache-control') || '', /stale-while-revalidate/);

  // Refresh em background assenta e atualiza o cache
  await new Promise(r => setTimeout(r, 250));
  assert.equal(upstreamCalls.length, 1, 'refresh em background chama o upstream 1x');
  const r2 = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal((await r2.json()).results[0].title, 'Novo', 'após revalidar, serve o dado novo');
  assert.equal(upstreamCalls.length, 1, 'dado revalidado é fresco: sem novo upstream');
});

test('stale com upstream fora do ar continua servindo o stale (sem 500)', async () => {
  const key = 'trending/all/week?language=pt-BR';
  tmdbCache.set(key, {
    status: 200,
    data: { page: 1, results: [{ id: 3, title: 'Sobrevivente' }] },
    fetchedAt: Date.now() - 60 * 60 * 1000,
  });
  upstreamStatus = 503;
  upstreamBody = { success: false };

  const r = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).results[0].title, 'Sobrevivente');
  await new Promise(r2 => setTimeout(r2, 50)); // refresh falha em background sem derrubar
  const again = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).results[0].title, 'Sobrevivente');
});


test('Google TMDB: api_key/cb/ordem não fragmentam nem envenenam o cache', async () => {
  const r1 = await fetch(`${base}/api/tmdb/trending/movie/day?language=pt-BR&api_key=do-cliente&cb=1`);
  const r2 = await fetch(`${base}/api/tmdb/trending/movie/day?cb=2&api_key=outra&language=pt-BR`);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(upstreamCalls.length, 1, 'mesma consulta normalizada = 1 upstream');
  assert.ok(!upstreamCalls[0].includes('do-cliente'), 'api_key do cliente não vaza');
  assert.ok(!upstreamCalls[0].includes('cb='), 'cache-buster não vaza');
});

test('Google TMDB: payload de erro com HTTP 200 não é cacheado', async () => {
  upstreamBody = { success: false, status_code: 7, status_message: 'Invalid API key' };
  const r1 = await fetch(`${base}/api/tmdb/movie/901?language=pt-BR`);
  assert.equal(r1.status, 502);
  const r2 = await fetch(`${base}/api/tmdb/movie/901?language=pt-BR`);
  assert.equal(r2.status, 502);
  assert.equal(upstreamCalls.length, 2, 'erro disfarçado não vira cache');
});

test('Google TMDB: lista vazia fria não é cacheada e vazia não apaga stale bom', async () => {
  upstreamBody = { page: 991, results: [], total_pages: 0, total_results: 0 };
  await fetch(`${base}/api/tmdb/discover/movie?language=pt-BR&page=991`);
  await fetch(`${base}/api/tmdb/discover/movie?language=pt-BR&page=991`);
  assert.equal(upstreamCalls.length, 2, 'vazio frio não é gravado');

  const key = 'discover/tv?language=pt-BR&page=992';
  tmdbCache.set(key, {
    status: 200,
    data: { page: 992, results: [{ id: 1, title: 'Velho' }] },
    fetchedAt: Date.now() - 16 * 60 * 1000,
  });
  upstreamCalls = [];
  const r = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal((await r.json()).results[0].title, 'Velho');
  await new Promise(resolve => setTimeout(resolve, 50));
  const again = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal((await again.json()).results[0].title, 'Velho', 'refresh vazio não apaga a última boa');
});

test('Google TMDB: não-lista stale busca fresco; stale só em erro transitório', async () => {
  const seed = (id) => tmdbCache.set(`movie/${id}?language=pt-BR`, {
    status: 200,
    data: { id, title: 'Velho' },
    fetchedAt: Date.now() - 60 * 60 * 1000,
  });
  seed(902);
  upstreamBody = { id: 902, title: 'Novo' };
  const fresh = await fetch(`${base}/api/tmdb/movie/902?language=pt-BR`);
  assert.equal((await fresh.json()).title, 'Novo', 'detalhes stale não serve de cara');

  seed(903);
  upstreamStatus = 503;
  upstreamBody = { success: false };
  const stale = await fetch(`${base}/api/tmdb/movie/903?language=pt-BR`);
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).title, 'Velho', '503 usa stale-if-error');

  seed(904);
  upstreamStatus = 404;
  upstreamBody = { success: false, status_code: 34 };
  const definitive = await fetch(`${base}/api/tmdb/movie/904?language=pt-BR`);
  assert.equal(definitive.status, 404, '404 definitivo não é mascarado por stale');
});

test('Google TMDB: stale além do teto e fetchedAt futuro não são servidos', async () => {
  tmdbCache.set('trending/tv/week?language=pt-BR', {
    status: 200,
    data: { page: 1, results: [{ id: 1, title: 'Velho' }] },
    fetchedAt: Date.now() - 13 * 60 * 60 * 1000,
  });
  upstreamBody = { page: 1, results: [{ id: 2, title: 'Novo' }] };
  const r1 = await fetch(`${base}/api/tmdb/trending/tv/week?language=pt-BR`);
  assert.equal((await r1.json()).results[0].title, 'Novo', 'lista >12h busca em foreground');

  tmdbCache.set('discover/movie?language=pt-BR&page=993', {
    status: 200,
    data: { page: 993, results: [{ id: 1, title: 'Futuro' }] },
    fetchedAt: Date.now() + 60 * 60 * 1000,
  });
  upstreamBody = { page: 993, results: [{ id: 2, title: 'Novo' }] };
  const r2 = await fetch(`${base}/api/tmdb/discover/movie?language=pt-BR&page=993`);
  assert.equal((await r2.json()).results[0].title, 'Novo', 'timestamp futuro é envenenamento');
});

test('Google TMDB: refresh em background tem teto de concorrência sem consumir throttle dos demais', async () => {
  const keys = [];
  for (let page = 1001; page <= 1008; page++) {
    const key = `discover/movie?language=pt-BR&page=${page}`;
    keys.push(key);
    tmdbCache.set(key, {
      status: 200,
      data: { page, results: [{ id: page, title: 'Velho' }] },
      fetchedAt: Date.now() - 16 * 60 * 1000,
    });
  }
  // Delay generoso: o teto é de concorrência, não de total na janela —
  // com upstream rápido e a suíte cheia, as 8 requisições se espalham,
  // um slot libera e um 4º refresh entra legitimamente (flake v186).
  upstreamDelayMs = 600;
  upstreamBody = { page: 1, results: [{ id: 2, title: 'Novo' }] };
  await Promise.all(keys.map(key => fetch(`${base}/api/tmdb/${key}`).then(r => r.json())));
  assert.ok(upstreamCalls.length <= 3, `no máximo 3 refresh simultâneos (foram ${upstreamCalls.length})`);
  await new Promise(resolve => setTimeout(resolve, 800));
  const firstBatch = upstreamCalls.length;
  await Promise.all(keys.map(key => fetch(`${base}/api/tmdb/${key}`).then(r => r.json())));
  assert.ok(upstreamCalls.length - firstBatch <= 3, 'segunda leva também respeita o teto');
  assert.ok(upstreamCalls.length > firstBatch, 'quem ficou de fora não consumiu throttle e tenta depois');
  await new Promise(resolve => setTimeout(resolve, 800));
});


test('rodada 2 servidor: busca vazia legítima não ressuscita stale', async () => {
  const key = 'search/movie?language=pt-BR&query=zzz-inexistente';
  tmdbCache.set(key, {
    status: 200,
    data: { page: 1, results: [{ id: 1, title: 'Velho' }] },
    fetchedAt: Date.now() - 60 * 60 * 1000,
  });
  upstreamBody = { page: 1, results: [], total_pages: 0, total_results: 0 };
  const r = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).results.length, 0, 'vazio legítimo vence o stale');
  // E o stale apagado não volta num erro transitório seguinte.
  upstreamStatus = 503;
  upstreamBody = { success: false };
  const r2 = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal(r2.status, 503, 'sem stale ressuscitado no stale-if-error');
});

test('rodada 2 servidor: upstream não-JSON vira 502/stale, nunca 500', async () => {
  upstreamRawBody = '<html>Bad Gateway</html>';
  upstreamStatus = 502;
  const r = await fetch(`${base}/api/tmdb/movie/904?language=pt-BR`);
  assert.equal(r.status, 502);
  await r.text();

  const key = 'movie/905?language=pt-BR';
  tmdbCache.set(key, {
    status: 200,
    data: { id: 905, title: 'Velho' },
    fetchedAt: Date.now() - 60 * 60 * 1000,
  });
  const r2 = await fetch(`${base}/api/tmdb/${key}`);
  assert.equal(r2.status, 200, 'stale-if-error com corpo não-JSON');
  assert.equal((await r2.json()).title, 'Velho');
});
