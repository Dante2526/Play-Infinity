// Regressão framing CL/CR/CE nos irmãos do Saimo MP4 (proxyMediaFraming
// + expectedBytes): segmento Byse e MP4 StreamTape repassavam
// content-length/content-range crus e não contavam bytes contra o CL
// prometido — 206 com CL total, gzip descomprimido pelo fetch com CL
// codificado, 206 sem CR/offset errado e corpo truncado viravam
// ERR_CONTENT_LENGTH_MISMATCH no cliente. Correção: validar antes dos
// headers, excedente cortado, truncado marca falha/invalida conforme o
// contrato de cada um (Byse: pool.report só em morte provada, stall/
// transitório sem punir; StreamTape: renova 1x pré-headers, observa
// falha e invalida), sem quebrar renewal/transient/exhausted.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), Module = require('node:module'), crypto = require('node:crypto');
const esbuild = require('esbuild'), express = require('express');
const nativeFetch = global.fetch;
let api;

before(async () => {
  const root = path.resolve(__dirname, '..');
  const out = await esbuild.build({
    stdin: {
      contents: "export * from './server/routes/byseRoutes';export * from './server/services/byse/tickets';export * from './server/services/streamtapeMediaProxy';",
      loader: 'ts', resolveDir: root,
    },
    bundle: true, platform: 'node', packages: 'external', format: 'cjs', write: false,
    plugins: [{ name: 'fixture', setup(b) {
      b.onResolve({ filter: /catalogueSources$/ }, a => ({ path: a.path, namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const getByseSources=async()=>[];' }));
    } }],
  });
  const m = new Module(path.join(root, 'tests/virtual-byse-streamtape-framing.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-byse-streamtape-framing.cjs'); m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;
});
after(() => { global.fetch = nativeFetch; });

const manifest = () => new Response('#EXTM3U\n' + '#EXTINF:6,\nsegment.ts\n'.repeat(500) + '#EXT-X-ENDLIST',
  { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });

/** Router Byse com 1 cópia; `segment` decide a resposta do segmento. */
async function startByse(segment) {
  const tickets = api.createByseTickets(crypto.randomBytes(32));
  let resolveCalls = 0;
  const app = express();
  app.use(api.createByseRouter({
    tickets: () => tickets,
    sources: async () => [{ fileId: 'only', source: 'encontrei', audio: 'Dublado' }],
    resolve: async (fileId) => {
      resolveCalls++;
      return { fileId, m3u8: 'https://r66nv9ed.com/only.m3u8', resolvedAt: Date.now(), expiresAt: Date.now() + 600000 };
    },
    fetch: async (url) => String(url).includes('.m3u8') ? manifest() : segment(),
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const ticket = tickets.seal('https://r66nv9ed.com/segment.ts', 'only');
  return {
    base,
    segmentUrl: base + '/api/byse-stream?ticket=' + encodeURIComponent(ticket),
    resolve: async () => (await nativeFetch(base + '/api/byse-resolve?id=444')).json(),
    resolveCalls: () => resolveCalls,
    close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); },
  };
}

test('Byse segmento 206 com CL total: 502 sem mismatch e cópia punida no pool', async () => {
  const ctx = await startByse(() => new Response(new Uint8Array(4), {
    status: 206,
    headers: { 'content-type': 'video/mp2t', 'content-length': '1000', 'content-range': 'bytes 0-3/1000' },
  }));
  try {
    await ctx.resolve();
    const afterSelect = ctx.resolveCalls();
    const r = await nativeFetch(ctx.segmentUrl, { headers: { Range: 'bytes=0-3' } });
    assert.equal(r.status, 502);
    assert.notEqual(r.headers.get('content-length'), '1000');
    await r.text();
    const again = await ctx.resolve();
    assert.equal(again.fileId, 'only');
    assert.ok(ctx.resolveCalls() > afterSelect,
      'framing inválido apaga a medição: próxima seleção re-resolve em vez de repetir a cópia');
  } finally { await ctx.close(); }
});

test('Byse segmento truncado contra o CL: destrói e marca a cópia falha', async () => {
  const ctx = await startByse(() => new Response(new Uint8Array(100), {
    headers: { 'content-type': 'video/mp2t', 'content-length': '1000' },
  }));
  try {
    await ctx.resolve();
    const afterSelect = ctx.resolveCalls();
    const r = await nativeFetch(ctx.segmentUrl);
    assert.equal(r.headers.get('content-length'), '1000');
    await assert.rejects(() => r.arrayBuffer(), 'CL prometido não entregue: conexão cai, não end limpo');
    const again = await ctx.resolve();
    assert.equal(again.fileId, 'only');
    assert.ok(ctx.resolveCalls() > afterSelect, 'truncado apaga a medição da cópia');
  } finally { await ctx.close(); }
});

test('Byse segmento: excedente cortado no CL, 206 sem CL sintetiza span, 200 gzip chunked', async () => {
  let mode = 'excess';
  const ctx = await startByse(() => {
    if (mode === 'excess') return new Response(new Uint8Array(10), {
      headers: { 'content-type': 'video/mp2t', 'content-length': '4' },
    });
    if (mode === 'nocl') return new Response(new Uint8Array(4), {
      status: 206, headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-3/1000' },
    });
    return new Response(new Uint8Array(4), {
      headers: {
        'content-type': 'video/mp2t', 'content-length': '133',
        'content-encoding': 'gzip', 'content-range': 'bytes 0-3/1000',
      },
    });
  });
  try {
    await ctx.resolve();
    const afterSelect = ctx.resolveCalls();
    let r = await nativeFetch(ctx.segmentUrl);
    assert.equal((await r.arrayBuffer()).byteLength, 4, 'excedente além do CL é cortado');
    mode = 'nocl';
    r = await nativeFetch(ctx.segmentUrl, { headers: { Range: 'bytes=0-3' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-length'), '4', 'CL sintetizado do span do Content-Range');
    assert.equal(r.headers.get('content-range'), 'bytes 0-3/1000');
    assert.equal((await r.arrayBuffer()).byteLength, 4);
    mode = 'gzip';
    r = await nativeFetch(ctx.segmentUrl);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), null, '200 codificado segue chunked sem CL codificado');
    assert.equal(r.headers.get('content-range'), null, 'CR em 200 é descartado');
    assert.equal((await r.arrayBuffer()).byteLength, 4);
    await ctx.resolve();
    assert.equal(ctx.resolveCalls(), afterSelect, 'segmento saudável não pune a cópia');
  } finally { await ctx.close(); }
});

test('Byse segmento transitório 503 segue 502 sem punir a cópia', async () => {
  const ctx = await startByse(() => new Response('busy', { status: 503 }));
  try {
    await ctx.resolve();
    const afterSelect = ctx.resolveCalls();
    assert.equal((await nativeFetch(ctx.segmentUrl)).status, 502);
    await ctx.resolve();
    assert.equal(ctx.resolveCalls(), afterSelect, '503 não apaga a medição nem pune');
  } finally { await ctx.close(); }
});

// ---------------------------------------------------------------------------
// StreamTape MP4
// ---------------------------------------------------------------------------

/** Proxy StreamTape com observe/invalidate/refresh capturados. */
async function startStreamtape() {
  const events = { observe: [], invalidate: [], refresh: 0 };
  const app = express();
  app.get('/proxy', (req, res) => api.proxyStreamtapeMedia(req, res, {
    url: 'https://video.tapecontent.net/old.mp4', fileId: 'episode4', timeoutMs: 5000,
    refresh: async () => { events.refresh++; return 'https://video.tapecontent.net/fresh.mp4'; },
    invalidate: (fileId, url, status) => events.invalidate.push({ fileId, url, status }),
    observe: (ok) => events.observe.push(ok),
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  return {
    events,
    url: 'http://127.0.0.1:' + server.address().port + '/proxy',
    close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); },
  };
}
const mp4 = (body, headers = {}, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'video/mp4', ...headers } });

test('StreamTape 206 com CL total renova 1x pré-headers e serve o fresco válido', async () => {
  const ctx = await startStreamtape();
  let calls = 0;
  global.fetch = async () => (++calls === 1
    ? mp4(new Uint8Array(4), { 'content-length': '1000', 'content-range': 'bytes 0-3/1000' }, 206)
    : mp4(new Uint8Array(4), { 'content-length': '4', 'content-range': 'bytes 0-3/1000' }, 206));
  try {
    const r = await nativeFetch(ctx.url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-length'), '4');
    assert.equal((await r.arrayBuffer()).byteLength, 4);
    assert.equal(ctx.events.refresh, 1, 'framing inválido renova o token antes de qualquer header');
    assert.deepEqual(ctx.events.observe, [false, true]);
    assert.equal(ctx.events.invalidate.length, 1);
    assert.match(ctx.events.invalidate[0].url, /old\.mp4$/);
  } finally { global.fetch = nativeFetch; await ctx.close(); }
});

test('StreamTape 206 gzip repetido após renovação: 502 sem header de mídia', async () => {
  const ctx = await startStreamtape();
  global.fetch = async () => mp4(new Uint8Array(4), {
    'content-length': '133', 'content-encoding': 'gzip', 'content-range': 'bytes 0-3/1000',
  }, 206);
  try {
    const r = await nativeFetch(ctx.url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(r.status, 502);
    assert.notEqual(r.headers.get('content-length'), '133');
    await r.text();
    assert.equal(ctx.events.refresh, 1, 'renova uma vez só, sem loop');
    assert.deepEqual(ctx.events.observe, [false, false]);
  } finally { global.fetch = nativeFetch; await ctx.close(); }
});

test('StreamTape truncado depois do commit destrói, observa falha e invalida sem renovar', async () => {
  const ctx = await startStreamtape();
  global.fetch = async () => mp4(new Uint8Array(100), { 'content-length': '1000' });
  try {
    const r = await nativeFetch(ctx.url);
    assert.equal(r.headers.get('content-length'), '1000');
    await assert.rejects(() => r.arrayBuffer(), 'CL prometido não entregue: conexão cai, não end limpo');
    assert.equal(ctx.events.refresh, 0, 'bytes já enviados: sem splice/renovação neste request');
    assert.deepEqual(ctx.events.observe, [true, false]);
    assert.equal(ctx.events.invalidate.length, 1);
  } finally { global.fetch = nativeFetch; await ctx.close(); }
});

test('StreamTape excedente cortado, 206 sem CL sintetiza span, 200 gzip chunked sem CR', async () => {
  const ctx = await startStreamtape();
  let mode = 'excess';
  global.fetch = async () => {
    if (mode === 'excess') return mp4(new Uint8Array(10), { 'content-length': '4' });
    if (mode === 'nocl') return mp4(new Uint8Array(4), { 'content-range': 'bytes 0-3/1000' }, 206);
    return mp4(new Uint8Array(4), {
      'content-length': '133', 'content-encoding': 'gzip', 'content-range': 'bytes 0-3/1000',
    });
  };
  try {
    let r = await nativeFetch(ctx.url);
    assert.equal((await r.arrayBuffer()).byteLength, 4, 'excedente além do CL é cortado e encerra limpo');
    mode = 'nocl';
    r = await nativeFetch(ctx.url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(r.headers.get('content-length'), '4');
    assert.equal((await r.arrayBuffer()).byteLength, 4);
    mode = 'gzip';
    r = await nativeFetch(ctx.url);
    assert.equal(r.headers.get('content-length'), null, '200 codificado segue chunked');
    assert.equal(r.headers.get('content-range'), null);
    assert.equal((await r.arrayBuffer()).byteLength, 4);
    assert.deepEqual(ctx.events.observe, [true, true, true]);
    assert.equal(ctx.events.invalidate.length, 0);
  } finally { global.fetch = nativeFetch; await ctx.close(); }
});

test('StreamTape 416 de Range além do EOF segue passthrough sem renovar', async () => {
  const ctx = await startStreamtape();
  global.fetch = async () => new Response('range', {
    status: 416, headers: { 'content-range': 'bytes */1000', 'content-length': '5' },
  });
  try {
    const r = await nativeFetch(ctx.url, { headers: { Range: 'bytes=2000-2003' } });
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), 'bytes */1000');
    assert.equal(await r.text(), 'range');
    assert.equal(ctx.events.refresh, 0);
    assert.deepEqual(ctx.events.observe, []);
  } finally { global.fetch = nativeFetch; await ctx.close(); }
});
