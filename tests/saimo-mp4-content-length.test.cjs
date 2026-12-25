/**
 * [Saimo MP4 Content-Length] Regressão do ERR_CONTENT_LENGTH_MISMATCH em
 * /api/saimo-stream?prefer=mp4 (2x no log) + fallback "sem metadados
 * após 10,5s" repetindo srv_saimo_mp4.
 *
 * Causas cobertas:
 *  - CL/CR crus do upstream: 206 com Content-Length = tamanho total,
 *    206 gzip (fetch descomprime mas mantém CL da representação
 *    codificada), 206 sem Content-Range ou em offset errado;
 *  - markSourceOk/pin nos headers, antes de qualquer byte: corpo que
 *    truncava/erroava virava pin e o fallback repetia a mesma cópia;
 *  - corpo truncado/excedente depois do commit sem contagem contra o
 *    CL prometido ao navegador.
 * Correção: Accept-Encoding identity, framing validado pré-commit,
 * peek (512 KiB na abertura) com troca de candidato sem headers
 * enviados, contagem de bytes e fonte marcada falha ao truncar.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const SHARED = (globalThis.__SAIMO_CL_SHARED__ = globalThis.__SAIMO_CL_SHARED__ || {});

let storeMovie = null;
SHARED['../services/saimoSqliteStore'] = {
  getSaimoStore: () => ({
    findMovie: (id) => (Number(id) === 299536 ? storeMovie : null),
    findEpisode: () => null,
  }),
};
SHARED['../utils/helpers'] = {
  isPrivateOrLocalHost: async () => false,
  signProxyUrl: (u) => 'sig',
  verifyProxySignature: () => true,
};

async function loadModules() {
  const sharedKeys = Object.keys(SHARED);
  const plugin = {
    name: 'saimo-cl-shared',
    setup(build) {
      const filter = new RegExp('^(' + sharedKeys.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')$');
      build.onResolve({ filter }, args => ({ path: args.path, namespace: 'saimo-cl-shared' }));
      build.onLoad({ filter: /.*/, namespace: 'saimo-cl-shared' }, args => ({
        contents: `module.exports = globalThis.__SAIMO_CL_SHARED__[${JSON.stringify(args.path)}];`,
        loader: 'js',
      }));
    },
  };
  const output = await esbuild.build({
    stdin: {
      contents: [
        `export { handleSaimoStream } from './server/routes/saimoRoutes';`,
        `export { proxyMediaFraming, pipeUpstreamToResponse } from './server/utils/proxyStream';`,
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    plugins: [plugin],
  });
  const filename = path.join(root, 'tests/virtual-saimoCl.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let api;
let originalFetch;
let fetchCalls;
test.before(async () => {
  api = await loadModules();
  originalFetch = globalThis.fetch;
});
test.after(() => { globalThis.fetch = originalFetch; });

function installFetch(impl) {
  fetchCalls = [];
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url: String(url), headers: (opts && opts.headers) || {} });
    return impl(String(url), opts);
  };
}

/** Filme com 2 MP4 únicos por teste (negativo/pin/breaker não vazam). */
function movie(tag) {
  const a = `https://a-${tag}.example.com/movie.mp4`;
  const b = `https://b-${tag}.example.com/movie.mp4`;
  storeMovie = {
    title: 'Filme Teste', year: '2024',
    servers: { saimo_dub: [a, b], saimo_leg: [] },
  };
  return { a, b };
}

function mockReq(query = {}, headers = {}) {
  return { query, headers, destroyed: false, once() {}, on() {} };
}
function mockRes() {
  const res = new EventEmitter();
  res._status = 200;
  res._headers = {};
  res._chunks = [];
  res._sent = undefined;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.status = (c) => { res._status = c; return res; };
  res.setHeader = (k, v) => { res._headers[k.toLowerCase()] = v; return res; };
  res.write = (chunk) => {
    res.headersSent = true;
    res._chunks.push(Buffer.from(chunk));
    return true;
  };
  res.end = (x) => {
    if (x !== undefined) res._chunks.push(Buffer.from(x));
    res.headersSent = true;
    res.writableEnded = true;
    res.emit('finish');
    return res;
  };
  res.send = (x) => { res._sent = x; res.headersSent = true; res.writableEnded = true; return res; };
  res.destroy = () => { res.destroyed = true; res.emit('close'); return res; };
  res.bytes = () => Buffer.concat(res._chunks).length;
  return res;
}

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}
function mp4Response({ status = 200, headers = {}, chunks = [new Uint8Array(1000)] } = {}) {
  return new Response(streamOf(chunks), {
    status,
    headers: { 'content-type': 'video/mp4', ...headers },
  });
}
const query = (tag) => ({
  id: '299536', type: 'movie', audio: 'dub', prefer: 'mp4', session: `sess-${tag}-12345678`,
});

// ---------------------------------------------------------------------------
// proxyMediaFraming (unidade)
// ---------------------------------------------------------------------------

test('framing: 206 com CL total (não o span) é rejeitado', () => {
  const f = api.proxyMediaFraming({
    status: 206, contentLength: '100000',
    contentRange: 'bytes 0-999/100000', requestedRange: 'bytes=0-999',
  });
  assert.equal(f.ok, false);
});

test('framing: 206 gzip rejeitado; 200 gzip segue chunked sem CL/CR', () => {
  assert.equal(api.proxyMediaFraming({
    status: 206, contentLength: '133', contentEncoding: 'gzip',
    contentRange: 'bytes 0-99999/100000', requestedRange: 'bytes=0-',
  }).ok, false);
  const f = api.proxyMediaFraming({
    status: 200, contentLength: '133', contentEncoding: 'gzip',
    contentRange: 'bytes 0-99999/100000',
  });
  assert.deepEqual(
    { ok: f.ok, cl: f.contentLength, cr: f.contentRange, exp: f.expectedBytes },
    { ok: true, cl: null, cr: null, exp: null },
  );
});

test('framing: 206 sem CR, offset errado e suffix errado rejeitados; suffix certo ok', () => {
  assert.equal(api.proxyMediaFraming({
    status: 206, contentLength: '1000', requestedRange: 'bytes=0-999',
  }).ok, false);
  assert.equal(api.proxyMediaFraming({
    status: 206, contentLength: '1000', contentRange: 'bytes 500-1499/5000',
    requestedRange: 'bytes=0-999',
  }).ok, false);
  assert.equal(api.proxyMediaFraming({
    status: 206, contentLength: '1000', contentRange: 'bytes 0-999/5000',
    requestedRange: 'bytes=-1000',
  }).ok, false);
  const f = api.proxyMediaFraming({
    status: 206, contentRange: 'bytes 4000-4999/5000', requestedRange: 'bytes=-1000',
  });
  assert.equal(f.ok, true);
  assert.equal(f.contentLength, 1000, 'CL sintetizado do span');
});

test('framing: 200 descarta CR, mantém CL; CL inválido vira chunked; 200 vazio rejeitado', () => {
  const f = api.proxyMediaFraming({
    status: 200, contentLength: '5000', contentRange: 'bytes 0-4999/5000',
  });
  assert.deepEqual([f.ok, f.contentLength, f.contentRange], [true, 5000, null]);
  assert.equal(api.proxyMediaFraming({ status: 200, contentLength: 'abc' }).contentLength, null);
  assert.equal(api.proxyMediaFraming({ status: 200, contentLength: '0' }).ok, false);
});

// ---------------------------------------------------------------------------
// handleSaimoStream prefer=mp4 (integração com fetch mockado)
// ---------------------------------------------------------------------------

test('206 com CL total cai pro próximo candidato sem mismatch; pede identity', async () => {
  const { a, b } = movie('cltotal');
  installFetch((url) => (url === a
    ? mp4Response({
        status: 206,
        headers: { 'content-length': '100000', 'content-range': 'bytes 0-999/100000' },
      })
    : mp4Response({
        status: 206,
        headers: { 'content-length': '1000', 'content-range': 'bytes 0-999/100000' },
      })));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('cltotal'), { range: 'bytes=0-999' }), res);
  assert.deepEqual(fetchCalls.map(c => c.url), [a, b]);
  assert.equal(fetchCalls[0].headers['Accept-Encoding'], 'identity');
  assert.equal(res._status, 206);
  assert.equal(res._headers['content-length'], '1000');
  assert.equal(res._headers['content-range'], 'bytes 0-999/100000');
  assert.equal(res.bytes(), 1000);
  assert.equal(res.writableEnded, true);
  assert.equal(res.destroyed, false);
});

test('corpo truncado no peek (antes dos metadados) troca de candidato', async () => {
  const { a, b } = movie('peektrunc');
  installFetch((url) => (url === a
    ? mp4Response({ headers: { 'content-length': '600000' } })
    : mp4Response({
        headers: { 'content-length': '2000' },
        chunks: [new Uint8Array(2000)],
      })));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('peektrunc')), res);
  assert.deepEqual(fetchCalls.map(c => c.url), [a, b]);
  assert.equal(res._headers['content-length'], '2000');
  assert.equal(res.bytes(), 2000);
  assert.equal(res.destroyed, false);
});

test('erro do corpo antes do 1º byte troca de candidato (sem pin da cópia morta)', async () => {
  const { a, b } = movie('peekerr');
  installFetch((url) => (url === a
    ? new Response(
        new ReadableStream({ start(c) { c.error(new Error('reset')); } }),
        { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': '600000' } },
      )
    : mp4Response({ headers: { 'content-length': '1000' } })));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('peekerr')), res);
  assert.deepEqual(fetchCalls.map(c => c.url), [a, b]);
  assert.equal(res.bytes(), 1000);
  assert.equal(res.destroyed, false);
});

test('206 gzip (identity ignorado pelo CDN) cai pro próximo candidato', async () => {
  const { a, b } = movie('gzip206');
  installFetch((url) => (url === a
    ? mp4Response({
        status: 206,
        headers: {
          'content-length': '133', 'content-encoding': 'gzip',
          'content-range': 'bytes 0-999/100000',
        },
      })
    : mp4Response({
        status: 206,
        headers: { 'content-length': '1000', 'content-range': 'bytes 0-999/100000' },
      })));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('gzip206'), { range: 'bytes=0-999' }), res);
  assert.deepEqual(fetchCalls.map(c => c.url), [a, b]);
  assert.equal(res.bytes(), 1000);
  assert.equal(res.destroyed, false);
});

test('206 sem CL ganha CL do span do Content-Range', async () => {
  const { a } = movie('nocl');
  installFetch(() => mp4Response({
    status: 206,
    headers: { 'content-range': 'bytes 0-999/5000' },
  }));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('nocl'), { range: 'bytes=0-999' }), res);
  assert.equal(fetchCalls[0].url, a);
  assert.equal(res._headers['content-length'], '1000');
  assert.equal(res.bytes(), 1000);
  assert.equal(res.writableEnded, true);
});

test('excedente além do CL é cortado e a resposta encerra limpa', async () => {
  movie('excess');
  installFetch(() => mp4Response({
    headers: { 'content-length': '1000' },
    chunks: [new Uint8Array(3000)],
  }));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('excess')), res);
  assert.equal(res.bytes(), 1000);
  assert.equal(res.writableEnded, true);
  assert.equal(res.destroyed, false);
});

test('truncado depois do commit destrói e a próxima abertura NÃO repete a cópia', async () => {
  const { a, b } = movie('posttrunc');
  installFetch((url) => (url === a
    ? mp4Response({
        headers: { 'content-length': '900000' },
        chunks: [new Uint8Array(600 * 1024)],
      })
    : mp4Response({ headers: { 'content-length': '1000' } })));
  const res1 = mockRes();
  await api.handleSaimoStream(mockReq(query('posttrunc')), res1);
  assert.equal(res1.destroyed, true, 'CL prometido não entregue: destroy, não end');
  assert.equal(res1.writableEnded, false);

  const res2 = mockRes();
  await api.handleSaimoStream(mockReq(query('posttrunc')), res2);
  assert.equal(fetchCalls[fetchCalls.length - 1].url, b,
    'cópia truncada perdeu pin/negativo: fallback não repete a mesma fonte');
  assert.equal(res2.bytes(), 1000);
  assert.equal(res2.destroyed, false);
});

// ---------------------------------------------------------------------------
// pipeUpstreamToResponse com expectedBytes (caminho legado/mocks)
// ---------------------------------------------------------------------------

test('pipe: excedente cortado no CL; truncado destrói e avisa onIncomplete', async () => {
  const resOk = mockRes();
  await api.pipeUpstreamToResponse(
    Readable.from([Buffer.alloc(3000)]), resOk, { expectedBytes: 1000 },
  );
  assert.equal(resOk.bytes(), 1000);
  assert.equal(resOk.writableEnded, true);

  const resBad = mockRes();
  let incomplete = null;
  await api.pipeUpstreamToResponse(
    Readable.from([Buffer.alloc(500)]), resBad,
    { expectedBytes: 1000, onIncomplete: (sent, exp) => { incomplete = [sent, exp]; } },
  );
  assert.equal(resBad.destroyed, true);
  assert.deepEqual(incomplete, [500, 1000]);
});

// ---------------------------------------------------------------------------
// Fallback dub->leg: falha transitória de cópia LEG não bloqueia a
// próxima cópia leg (markSourceFailed sem guard envenenava
// sawTransientFailure, que é o flag do gate dub->leg).
// ---------------------------------------------------------------------------

function movieDubLeg(tag) {
  const dub = `https://dub-${tag}.example.com/movie.mp4`;
  const leg1 = `https://leg1-${tag}.example.com/movie.mp4`;
  const leg2 = `https://leg2-${tag}.example.com/movie.mp4`;
  storeMovie = {
    title: 'Filme Teste', year: '2024',
    servers: { saimo_dub: [dub], saimo_leg: [leg1, leg2] },
  };
  return { dub, leg1, leg2 };
}

test('leg: 1ª cópia leg transitória (500) não bloqueia a 2ª cópia leg', async () => {
  const { dub, leg1, leg2 } = movieDubLeg('legtransient');
  installFetch((url) => {
    if (url === dub) return new Response('gone', { status: 404 });
    if (url === leg1) return new Response('erro', { status: 500 });
    return mp4Response({ headers: { 'content-length': '1000' } });
  });
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('legtransient')), res);
  assert.deepEqual(fetchCalls.map(c => c.url), [dub, leg1, leg2],
    'dub morto provado desce; leg transitória tenta a próxima leg');
  assert.equal(res._status, 200);
  assert.equal(res._headers['x-playinfinity-saimo-audio'], 'leg');
  assert.equal(res.bytes(), 1000);
});

test('leg: todas as cópias leg transitórias = 502, não 404', async () => {
  const { dub, leg1, leg2 } = movieDubLeg('legalltransient');
  installFetch((url) => (url === dub
    ? new Response('gone', { status: 404 })
    : new Response('erro', { status: url === leg1 ? 500 : 503 })));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('legalltransient')), res);
  assert.deepEqual(fetchCalls.map(c => c.url), [dub, leg1, leg2]);
  assert.equal(res._status, 502, 'leg temporariamente fora não é "não existe"');
});

test('leg: dub transitório segue sem descer pra legendado', async () => {
  const { dub } = movieDubLeg('dubtransient');
  installFetch(() => new Response('erro', { status: 500 }));
  const res = mockRes();
  await api.handleSaimoStream(mockReq(query('dubtransient')), res);
  assert.deepEqual(fetchCalls.map(c => c.url), [dub],
    'transitório do dub nunca desce pra leg (decisão do dono)');
  assert.equal(res._status, 502);
});
