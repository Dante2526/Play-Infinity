// Regressão BYSE 2026-12-18 (log A Queda 2): byse-stream 502 x3 ->
// byse-resolve?refresh=1 502 -> fallback sem metadados 10,5s repetido.
// Causas: (1) renewal exclui a cópia atual e, sendo ela a única, o
// refresh era 502 garantido mesmo com token só expirado; (2) stream
// punia a cópia no pool por falha transitória (429/5xx/timeout nosso);
// (3) watchdog sem-metadados matava o frame no meio da renewal interna.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'), Module = require('node:module'), crypto = require('node:crypto');
const esbuild = require('esbuild'), express = require('express');
const nativeFetch = global.fetch;
let api, recovery;

before(async () => {
  const root = path.resolve(__dirname, '..');
  const out = await esbuild.build({
    stdin: { contents: "export * from './server/routes/byseRoutes';export * from './server/services/byse/tickets';export * from './src/services/playbackRecovery';", loader: 'ts', resolveDir: root },
    bundle: true, platform: 'node', packages: 'external', format: 'cjs', write: false,
    plugins: [{ name: 'fixture', setup(b) { b.onResolve({ filter: /catalogueSources$/ }, a => ({ path: a.path, namespace: 'fixture' })); b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const getByseSources=async()=>[];' })); } }],
  });
  const m = new Module(path.join(root, 'tests/virtual-byse-renewal.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-byse-renewal.cjs'); m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports; recovery = m.exports;
});

async function startRouter({ sources, resolve, fetch }) {
  const tickets = api.createByseTickets(crypto.randomBytes(32));
  const app = express();
  app.use(api.createByseRouter({ tickets: () => tickets, sources, resolve, fetch }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  return { base: 'http://127.0.0.1:' + server.address().port, close: async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); } };
}
const manifest = () => new Response('#EXTM3U\n' + '#EXTINF:6,\nsegment.ts\n'.repeat(500) + '#EXT-X-ENDLIST', { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });

test('renewal com cópia única: exclude não garante 502 — re-resolve a mesma fresca como último recurso', async () => {
  const resolveCalls = [];
  const { base, close } = await startRouter({
    sources: async () => [{ fileId: 'only', source: 'encontrei', audio: 'Dublado' }],
    resolve: async (fileId, refresh) => { resolveCalls.push({ fileId, refresh: !!refresh }); return { fileId, m3u8: `https://r66nv9ed.com/${refresh ? 'fresh' : 'stale'}.m3u8`, resolvedAt: Date.now(), expiresAt: Date.now() + 600000 }; },
    fetch: async () => manifest(),
  });
  try {
    const first = await (await nativeFetch(base + '/api/byse-resolve?id=111')).json();
    assert.equal(first.fileId, 'only');
    // Fatal do wrapper: refresh + exclude da cópia atual (token morto).
    const renewal = await nativeFetch(base + '/api/byse-resolve?id=111&refresh=1&fileId=only&exclude=only');
    assert.equal(renewal.status, 200, 'cópia única renovada fresca, não 502 garantido');
    const data = await renewal.json();
    assert.equal(data.fileId, 'only');
    assert.ok(resolveCalls.some(c => c.fileId === 'only' && c.refresh), 're-resolução foi forçada fresca (token novo)');
  } finally { await close(); }
});

test('renewal com outra cópia: outra vence antes do último recurso, sem re-resolver a excluída', async () => {
  const resolveCalls = [];
  const { base, close } = await startRouter({
    sources: async () => [{ fileId: 'only', source: 'encontrei', audio: 'Dublado' }, { fileId: 'other', source: 'vizer', audio: 'Dublado' }],
    resolve: async (fileId, refresh) => { resolveCalls.push({ fileId, refresh: !!refresh }); return { fileId, m3u8: `https://r66nv9ed.com/${fileId}.m3u8`, resolvedAt: Date.now(), expiresAt: Date.now() + 600000 }; },
    fetch: async () => manifest(),
  });
  try {
    await (await nativeFetch(base + '/api/byse-resolve?id=222')).json();
    resolveCalls.length = 0;
    const data = await (await nativeFetch(base + '/api/byse-resolve?id=222&refresh=1&fileId=only&exclude=only')).json();
    assert.equal(data.fileId, 'other');
    assert.ok(!resolveCalls.some(c => c.fileId === 'only'), 'excluída não é re-resolvida quando há outra cópia');
  } finally { await close(); }
});

test('renewal só por fileId (sem id): refresh também re-resolve fresca', async () => {
  const resolveCalls = [];
  const { base, close } = await startRouter({
    sources: async () => { throw Error('sem id não consulta catálogo'); },
    resolve: async (fileId, refresh) => { resolveCalls.push({ fileId, refresh: !!refresh }); return { fileId, m3u8: 'https://r66nv9ed.com/direct.m3u8', resolvedAt: Date.now(), expiresAt: Date.now() + 600000 }; },
    fetch: async () => manifest(),
  });
  try {
    const iframe = await nativeFetch(base + '/api/byse-proxy-iframe?fileId=only');
    assert.equal(iframe.status, 200); await iframe.text();
    resolveCalls.length = 0;
    const renewal = await nativeFetch(base + '/api/byse-resolve?refresh=1&fileId=only&exclude=only');
    assert.equal(renewal.status, 200);
    assert.ok(resolveCalls.some(c => c.fileId === 'only' && c.refresh), 'refresh sem id força token novo');
  } finally { await close(); }
});

test('stream transitório (503) não pune a cópia; morte provada (403) pune e força re-medição', async () => {
  let mode = 'ok'; let resolveCalls = 0;
  const { base, close } = await startRouter({
    sources: async () => [{ fileId: 'only', source: 'encontrei', audio: 'Dublado' }],
    resolve: async (fileId) => { resolveCalls++; return { fileId, m3u8: 'https://r66nv9ed.com/only.m3u8', resolvedAt: Date.now(), expiresAt: Date.now() + 600000 }; },
    fetch: async () => mode === 'ok' ? manifest() : new Response('busy', { status: mode === 'busy' ? 503 : 403 }),
  });
  try {
    const first = await (await nativeFetch(base + '/api/byse-resolve?id=333')).json();
    const afterSelect = resolveCalls;
    mode = 'busy';
    assert.equal((await nativeFetch(base + first.proxyUrl)).status, 502, 'transitório segue 502 pro hls.js retentar');
    mode = 'ok';
    const again = await (await nativeFetch(base + '/api/byse-resolve?id=333')).json();
    assert.equal(again.fileId, 'only');
    assert.equal(resolveCalls, afterSelect, '503 não apagou a medição nem puniu: seleção reusa a cópia quente');

    mode = 'dead';
    assert.equal((await nativeFetch(base + again.proxyUrl)).status, 502);
    mode = 'ok';
    const third = await (await nativeFetch(base + '/api/byse-resolve?id=333')).json();
    assert.equal(third.fileId, 'only');
    assert.ok(resolveCalls > afterSelect, '403 provado apaga a medição e re-resolve na próxima seleção');
  } finally { await close(); }
});

test('watchdog de startup segura durante renewal interna limitada', () => {
  assert.equal(recovery.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false, renewing: true }), true);
  assert.equal(recovery.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: false, renewing: false }), false);
  assert.equal(recovery.shouldHoldStartupWatchdog({ awaitingGesture: true, playbackConfirmed: false }), true, 'gesto segue segurando');
});
