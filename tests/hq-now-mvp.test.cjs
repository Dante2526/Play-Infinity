/**
 * Testes do backend HQ MVP (/api/hq/*) com fetch fake — nenhuma rede real,
 * nenhuma biblioteca/página real baixada.
 * Cobertura: parser/normalização, gate Plus (decisão do download via
 * stub), ticket amarrado ao capítulo, proxy de página/capa, cache em
 * disco + prune LRU, SSRF (host/credencial/IP/redirect), indisponível,
 * stale-on-error, dedupe e probe do monitor.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const nativeFetch = global.fetch;
let api, server, base, cacheDir;

// Estado mutável do upstream fake.
const state = {
  failGraphql: false,
  chapterOrder: 'desc', // 'desc' | 'asc'
  chapterPictures: null, // null = padrão (3 páginas)
  imageMode: 'ok', // 'ok' | 'redirect-evil' | 'html' | 'big'
  graphqlCalls: [],
  imageCalls: [],
};

const jpeg = (fill, size = 100) => {
  const buf = Buffer.alloc(size, fill);
  buf[0] = 0xff; buf[1] = 0xd8; buf[2] = 0xff;
  return buf;
};

function item(id, name, editoraId, extra = {}) {
  return {
    id, name, editoraId,
    status: 'Em andamento',
    publisherName: editoraId === 1 ? 'DC Comics' : 'Marvel Comics',
    hqCover: `https://static.hq-now.com/covers/${id}.jpg`,
    synopsis: `<p>Sinopse de ${name}</p>`,
    impressionsCount: 1234,
    updatedAt: '2026-12-24T00:00:00Z',
    ...extra,
  };
}

async function fakeFetch(url, options = {}) {
  const href = String(url);
  if (href.startsWith('https://admin.hq-now.com/graphql')) {
    const query = JSON.parse(options.body).query;
    state.graphqlCalls.push(query);
    if (state.failGraphql) throw new Error('socket hang up');
    await new Promise(r => setTimeout(r, 5));
    let data;
    if (query.includes('getRecentlyUpdatedHqs') && query.includes('updatedChapters')) {
      data = { getRecentlyUpdatedHqs: [
        item(10, 'Batman Ano Um', 1, { updatedChapters: [{ id: 100, name: 'Cap 3', number: 3, pictureUrl: 'https://static.hq-now.com/segredo.jpg' }] }),
        item(11, 'HQ Removida', 3, { status: 'Indisponível' }),
      ] };
    } else if (query.includes('getRecentlyUpdatedHqs')) {
      data = { getRecentlyUpdatedHqs: [{ id: 10 }] }; // probe
    } else if (query.includes('getHqsByFilters') && query.includes('publisherId: 1')) {
      data = { getHqsByFilters: [item(10, 'Batman Ano Um', 1), item(12, 'Superman', 1), item(13, 'Flash', 1)] };
    } else if (query.includes('getHqsByFilters')) {
      data = { getHqsByFilters: [item(20, 'Homem-Aranha', 3), item(10, 'Batman Ano Um', 1)] };
    } else if (query.includes('getHqsByName')) {
      data = { getHqsByName: query.includes('Batman') ? [item(10, 'Batman Ano Um', 1)] : [] };
    } else if (query.includes('getHqsById(id: 11)')) {
      data = { getHqsById: [{ ...item(11, 'HQ Removida', 3, { status: 'Indisponível' }),
        capitulos: [{ id: 110, name: 'Cap 1', number: 1 }] }] };
    } else if (query.includes('getHqsById(id: 10)')) {
      const caps = [
        { id: 98, name: 'Cap 1', number: 1 },
        { id: 99, name: 'Cap 2', number: 2 },
        { id: 100, name: 'Cap 3', number: 3 },
      ];
      data = { getHqsById: [{ ...item(10, 'Batman Ano Um', 1),
        capitulos: state.chapterOrder === 'desc' ? [...caps].reverse() : caps }] };
    } else if (query.includes('getHqsById')) {
      data = { getHqsById: [] };
    } else if (query.includes('getChapterById(chapterId: 100)')) {
      const caps = [
        { id: 98, name: 'Cap 1', number: 1 },
        { id: 99, name: 'Cap 2', number: 2 },
        { id: 100, name: 'Cap 3', number: 3 },
        { id: 101, name: 'Cap 4', number: 4 },
      ];
      const pictures = state.chapterPictures ?? [1, 2, 3].map(n => ({
        pictureUrl: `https://static.hq-now.com/pages/100/${n}.jpg`,
      }));
      data = { getChapterById: {
        id: 100, name: 'Cap 3', number: 3, oneshot: false, pictures,
        hq: { id: 10, name: 'Batman Ano Um', status: 'Em andamento',
          capitulos: state.chapterOrder === 'desc' ? [...caps].reverse() : caps },
      } };
    } else if (query.includes('getChapterById(chapterId: 200)')) {
      data = { getChapterById: { id: 200, name: 'Vazio', number: 1, oneshot: false,
        pictures: [], hq: { id: 10, name: 'Batman Ano Um', status: 'Em andamento', capitulos: [] } } };
    } else if (query.includes('getChapterById(chapterId: 201)')) {
      // Só pictureUrl de host estranho: SSRF filtrado => sem páginas.
      data = { getChapterById: { id: 201, name: 'Evil', number: 1, oneshot: false,
        pictures: [{ pictureUrl: 'https://evil.example.com/p.jpg' }, { pictureUrl: 'http://127.0.0.1/p.jpg' }],
        hq: { id: 10, name: 'Batman Ano Um', status: 'Em andamento', capitulos: [] } } };
    } else if (query.includes('getChapterById')) {
      data = { getChapterById: null };
    } else {
      throw new Error('query não mockada: ' + query);
    }
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (href.startsWith('https://static.hq-now.com/')) {
    state.imageCalls.push(href);
    if (state.imageMode === 'redirect-evil') {
      return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x.jpg' } });
    }
    if (state.imageMode === 'html') {
      return new Response('<html><body>oi</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (state.imageMode === 'big') {
      return new Response(jpeg(0x61, 5000), { status: 200, headers: { 'content-type': 'image/jpeg' } });
    }
    const pageMatch = /pages\/100\/(\d)\.jpg/.exec(href);
    const fill = pageMatch ? 0x30 + Number(pageMatch[1]) : 0x63;
    return new Response(jpeg(fill), { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }
  throw new Error('URL não mockada no teste HQ: ' + href);
}

// Gate: simula authorizeDownloadTicketIssue pelo header x-test-auth.
global.__hqAuthorize = async (req) => {
  const mode = req.header('x-test-auth');
  if (mode === 'plus') return { ok: true, uid: 'user-plus' };
  if (mode === 'base') return { ok: false, status: 403, code: 'PLUS_REQUIRED', error: 'Download é exclusivo do Plano Plus ou vitalício.' };
  if (mode === 'down') return { ok: false, status: 503, code: 'DOWNLOAD_AUTH_UNAVAILABLE', error: 'Não foi possível confirmar seu plano agora.' };
  return { ok: false, status: 401, code: 'AUTH_REQUIRED', error: 'Faça login para baixar.' };
};

function makeService(overrides = {}) {
  return api.createHqNowService({
    fetchFn: fakeFetch,
    cacheDir,
    metadataTtlMs: 60 * 1000,
    pageCacheMaxBytes: 10 * 1024 * 1024,
    ...overrides,
  });
}

before(async () => {
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-cache-test-'));
  const out = await esbuild.build({
    stdin: {
      contents: [
        "export { createHqRouter } from './server/routes/hqRoutes';",
        "export { createHqNowService, normalizeHqItem, validateHqImageUrl, computePrevNext, pruneHqImageCache, isHqAvailableStatus } from './server/services/hqNow';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /downloadAccess$/ }, a => ({ path: a.path, namespace: 'stub-download' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-download' }, () => ({
          contents: 'export const authorizeDownloadTicketIssue = async (req) => global.__hqAuthorize(req);',
          loader: 'js',
        }));
      },
    }],
  });
  const m = new Module(path.join(root, 'tests/virtual-hq.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-hq.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;

  const app = express();
  app.use(api.createHqRouter({ service: makeService() }));
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  fs.rmSync(cacheDir, { recursive: true, force: true });
});

const getJson = async (p, init) => {
  const res = await nativeFetch(base + p, init);
  return { res, body: await res.json() };
};
const ticketFor = async (chapterId = 100, auth = 'plus') =>
  getJson(`/api/hq/chapter/${chapterId}/ticket`, { method: 'POST', headers: { 'x-test-auth': auth } });

test('home/publisher/search/series normalizam pro contrato sem vazar URL upstream', async () => {
  const { body: home } = await getJson('/api/hq/home');
  assert.equal(home.success, true);
  assert.deepEqual(home.publishers, [{ id: 1, name: 'DC Comics' }, { id: 3, name: 'Marvel Comics' }]);
  assert.equal(home.recent[0].coverUrl, '/api/hq/cover/10');
  assert.equal(home.recent[0].publisherId, 1);
  assert.equal(home.recent[0].synopsis, 'Sinopse de Batman Ano Um');
  assert.equal(home.recent[1].available, false, 'status Indisponível => available false');
  assert.equal(home.mostViewed[0].name, 'Homem-Aranha');
  assert.ok(!JSON.stringify(home).includes('static.hq-now.com'), 'home não pode vazar host upstream');
  assert.ok(!JSON.stringify(home).includes('pictureUrl'));

  const { body: pub } = await getJson('/api/hq/publisher/1?offset=1&limit=1');
  assert.deepEqual(pub.publisher, { id: 1, name: 'DC Comics' });
  assert.equal(pub.total, 3);
  assert.equal(pub.offset, 1);
  assert.equal(pub.limit, 1);
  assert.equal(pub.items.length, 1);
  assert.equal(pub.items[0].name, 'Superman');

  const { res: badRes, body: bad } = await getJson('/api/hq/publisher/2');
  assert.equal(badRes.status, 400);
  assert.equal(bad.success, false);

  const { body: search } = await getJson('/api/hq/search?q=Batman');
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].impressionsCount, 1234);
  const { body: emptySearch } = await getJson('/api/hq/search?q=');
  assert.deepEqual(emptySearch.items, []);

  const { body: seriesBody } = await getJson('/api/hq/series/10');
  assert.equal(seriesBody.series.name, 'Batman Ano Um');
  assert.equal(seriesBody.series.chapters.length, 3);
  assert.ok(seriesBody.series.chapters.every(c => c.readable === true));

  const { body: removed } = await getJson('/api/hq/series/11');
  assert.equal(removed.series.available, false);
  assert.ok(removed.series.chapters.every(c => c.readable === false), 'indisponível => readable false');

  const { res: notFoundRes, body: notFound } = await getJson('/api/hq/series/999');
  assert.equal(notFoundRes.status, 404);
  assert.equal(notFound.success, false);
});

test('gate: sem auth 401, base 403 PLUS_REQUIRED, falha de plano 503, Plus recebe ticket+páginas locais', async () => {
  const noAuth = await ticketFor(100, 'none');
  assert.equal(noAuth.res.status, 401);
  const baseUser = await ticketFor(100, 'base');
  assert.equal(baseUser.res.status, 403);
  assert.equal(baseUser.body.code, 'PLUS_REQUIRED');
  const down = await ticketFor(100, 'down');
  assert.equal(down.res.status, 503);

  const { res, body } = await ticketFor(100, 'plus');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.ok(body.ticket);
  assert.ok(body.expiresAt > Date.now());
  assert.equal(body.chapter.pageCount, 3);
  assert.equal(body.chapter.seriesId, 10);
  assert.ok(body.chapter.pages.every(p => p.startsWith('/api/hq/page/100/') && p.includes('ticket=')));
  assert.ok(!JSON.stringify(body).includes('static.hq-now.com'), 'ticket não pode vazar pictureUrl');
  // Lista descendente [4,3,2,1]: anterior do 3 é o 2, próximo é o 4.
  assert.equal(body.previousChapterId, 99);
  assert.equal(body.nextChapterId, 101);
});

test('prev/next em lista ascendente usa vizinhos diretos', async () => {
  state.chapterOrder = 'asc';
  try {
    // Serviço novo: cache de metadados limpo pra reler a ordem.
    const service = makeService();
    const chapter = await service.getChapter(100);
    assert.equal(chapter.previousChapterId, 99);
    assert.equal(chapter.nextChapterId, 101);
    assert.deepEqual(
      api.computePrevNext([{ id: 1, number: 1 }, { id: 2, number: 2 }], 1),
      { previousChapterId: null, nextChapterId: 2 }
    );
    assert.deepEqual(
      api.computePrevNext([{ id: 2, number: 2 }, { id: 1, number: 1 }], 1),
      { previousChapterId: null, nextChapterId: 2 }
    );
  } finally {
    state.chapterOrder = 'desc';
  }
});

test('capítulo sem páginas ou só com pictureUrl estranha é 404 HQ_UNAVAILABLE no-store', async () => {
  for (const chapterId of [200, 201, 999]) {
    const { res, body } = await ticketFor(chapterId, 'plus');
    assert.equal(res.status, 404, `capítulo ${chapterId}`);
    assert.equal(body.code, 'HQ_UNAVAILABLE');
    assert.match(res.headers.get('cache-control'), /no-store/);
  }
});

test('página: ticket amarrado ao capítulo, proxy com nosniff/private e cache em disco', async () => {
  const { body } = await ticketFor(100, 'plus');
  const pageUrl = body.chapter.pages[0];

  const wrongChapter = await nativeFetch(base + pageUrl.replace('/page/100/', '/page/99/'));
  assert.equal(wrongChapter.status, 401, 'ticket de outro capítulo não abre a página');
  const noTicket = await nativeFetch(base + '/api/hq/page/100/1');
  assert.equal(noTicket.status, 401);

  const imagesBefore = state.imageCalls.length;
  const first = await nativeFetch(base + pageUrl);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/jpeg');
  assert.equal(first.headers.get('x-content-type-options'), 'nosniff');
  assert.match(first.headers.get('cache-control'), /private/);
  const firstBytes = Buffer.from(await first.arrayBuffer());
  assert.equal(firstBytes.length, 100);
  assert.equal(state.imageCalls.length, imagesBefore + 1);

  const second = await nativeFetch(base + pageUrl);
  assert.equal(second.status, 200);
  await second.arrayBuffer();
  assert.equal(state.imageCalls.length, imagesBefore + 1, 'segunda leitura vem do cache em disco');

  const outOfRange = await nativeFetch(base + `/api/hq/page/100/99?ticket=${encodeURIComponent(body.ticket)}`);
  assert.equal(outOfRange.status, 404);
});

test('capa pública via proxy com cache público', async () => {
  await getJson('/api/hq/home'); // popula metadados/capas conhecidas
  const res = await nativeFetch(base + '/api/hq/cover/10');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.match(res.headers.get('cache-control'), /public/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  await res.arrayBuffer();
});

test('SSRF: validateHqImageUrl rejeita credencial, IP, host estranho e sufixo disfarçado', () => {
  const v = api.validateHqImageUrl;
  assert.ok(v('https://static.hq-now.com/a.jpg'));
  assert.ok(v('http://hq-now.com/a.jpg'));
  assert.ok(v('/covers/a.jpg'), 'relativa resolve no site');
  assert.equal(v('https://user:pass@static.hq-now.com/a.jpg'), null);
  assert.equal(v('http://127.0.0.1/a.jpg'), null);
  assert.equal(v('https://evil.example.com/a.jpg'), null);
  assert.equal(v('https://hq-now.com.evil.example.com/a.jpg'), null);
  assert.equal(v('https://static.hq-now.com:8080/a.jpg'), null);
  assert.equal(v('file:///etc/passwd'), null);
  assert.equal(api.isHqAvailableStatus('Indisponível'), false);
  assert.equal(api.isHqAvailableStatus('Em andamento'), true);
  assert.equal(api.normalizeHqItem({ id: 'x', name: 'Sem id' }), null);
});

test('proxy rejeita redirect pra host estranho, não-imagem e imagem acima do teto', async () => {
  const service = makeService({ pageMaxBytes: 1000, cacheDir: fs.mkdtempSync(path.join(os.tmpdir(), 'hq-cache-ssrf-')) });
  try {
    state.imageMode = 'redirect-evil';
    await assert.rejects(() => service.getCoverImage(10), /host inválido/);
    state.imageMode = 'html';
    await assert.rejects(() => service.getCoverImage(10), /imagem válida/);
    state.imageMode = 'big';
    await assert.rejects(() => service.getCoverImage(10), /tamanho máximo/);
  } finally {
    state.imageMode = 'ok';
  }
});

test('prune LRU mantém o cache em disco dentro do teto e apaga o mais antigo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-cache-prune-'));
  const service = makeService({ cacheDir: dir, pageCacheMaxBytes: 450 });
  const chapter = await service.getChapter(100);
  assert.equal(chapter.pictures.length, 3);
  for (const page of [1, 2, 3]) {
    const image = await service.getPageImage(100, page);
    assert.equal(image.buffer.length, 100);
    await new Promise(r => setTimeout(r, 10)); // mtimes distintos
  }
  const files = fs.readdirSync(dir);
  const total = files.reduce((sum, f) => sum + fs.statSync(path.join(dir, f)).size, 0);
  assert.ok(total <= 450, `cache deveria caber no teto, tem ${total} bytes`);
  assert.equal(files.filter(f => f.endsWith('.bin')).length, 2, 'página mais antiga foi podada');
  // Página podada volta a buscar upstream; a mais nova segue em disco.
  const before = state.imageCalls.length;
  await service.getPageImage(100, 3);
  assert.equal(state.imageCalls.length, before, 'página nova continua em cache');
  await service.getPageImage(100, 1);
  assert.equal(state.imageCalls.length, before + 1, 'página podada é buscada de novo');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('stale-on-error honesto e 502 HQ_UPSTREAM_UNAVAILABLE sem cache', async () => {
  const service = makeService({ metadataTtlMs: 10 });
  const app = express();
  app.use(api.createHqRouter({ service }));
  const srv = app.listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const localBase = 'http://127.0.0.1:' + srv.address().port;
  try {
    const ok = await (await nativeFetch(localBase + '/api/hq/home')).json();
    assert.equal(ok.success, true);
    assert.ok(!ok.stale);
    await new Promise(r => setTimeout(r, 30)); // TTL vence
    state.failGraphql = true;
    const staleRes = await nativeFetch(localBase + '/api/hq/home');
    const stale = await staleRes.json();
    assert.equal(staleRes.status, 200);
    assert.equal(stale.stale, true, 'cache vencido + upstream fora = stale honesto');
    assert.ok(stale.recent.length > 0);

    const missRes = await nativeFetch(localBase + '/api/hq/search?q=Superman');
    const miss = await missRes.json();
    assert.equal(missRes.status, 502);
    assert.equal(miss.code, 'HQ_UPSTREAM_UNAVAILABLE');
    assert.match(missRes.headers.get('cache-control'), /no-store/);
  } finally {
    state.failGraphql = false;
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  }
});

test('dedupe: homes concorrentes compartilham as chamadas GraphQL em voo', async () => {
  const service = makeService();
  const before = state.graphqlCalls.length;
  const [a, b] = await Promise.all([service.getHome(), service.getHome()]);
  assert.equal(a.recent.length, b.recent.length);
  assert.equal(state.graphqlCalls.length - before, 2, 'recent+mostViewed uma vez só');
});

test('probe do monitor: ONLINE só com resposta válida, timeout NAO_CONFIRMADO, erro OFFLINE', async () => {
  const service = makeService();
  const online = await service.probeHealth(true);
  assert.equal(online.name, 'Catálogo HQ Now');
  assert.equal(online.category, 'catalog');
  assert.equal(online.status, 'ONLINE');

  const timeoutService = api.createHqNowService({
    fetchFn: async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; },
    cacheDir,
  });
  const timeout = await timeoutService.probeHealth(true);
  assert.equal(timeout.status, 'NAO_CONFIRMADO');
  assert.ok(!timeout.error);

  const errorService = api.createHqNowService({
    fetchFn: async () => new Response('{}', { status: 503 }),
    cacheDir,
  });
  const offline = await errorService.probeHealth(true);
  assert.equal(offline.status, 'OFFLINE');
  assert.equal(offline.statusCode, 503);
  assert.match(offline.error, /HTTP 503/);
});
