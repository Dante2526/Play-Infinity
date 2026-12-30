/**
 * Testes do /api/admin/health-check (aba de Saúde do painel admin):
 * - Cobertura completa de provedores: catálogos (Encontrei, Vizer, Saimo,
 *   AnimesDigital) + servidores de vídeo individuais (MixDrop, Streamtape,
 *   Byse, VIP Player, Watchplayer) + API (TMDB).
 * - Campo category em cada resultado (o painel agrupa por ele).
 * - speedKbps medido a partir do corpo da resposta (throughput de download).
 * - Card do AnimesDigital informa por que o catálogo SQLite local não está
 *   ativo (node:sqlite indisponível OU .db ausente) sem derrubar o status.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const nativeFetch = global.fetch;
let api, server, base;

// Corpo com chunks espaçados no tempo pra a medição de velocidade ter duração
// mensurável (>= 20ms) mesmo vindo de um mock local.
function delayedBody(totalBytes, chunkCount, delayMs, prefix = '') {
  const { ReadableStream } = require('node:stream/web');
  const prefixBytes = Buffer.from(prefix, 'utf8');
  const rest = totalBytes - prefixBytes.length;
  const chunkSize = Math.max(1, Math.ceil(rest / chunkCount));
  let sent = 0;
  let prefixSent = false;
  return new ReadableStream({
    async pull(controller) {
      if (!prefixSent) {
        prefixSent = true;
        controller.enqueue(prefixBytes);
        if (rest <= 0) { controller.close(); return; }
        await new Promise(r => setTimeout(r, delayMs));
        return;
      }
      if (sent >= rest) { controller.close(); return; }
      const n = Math.min(chunkSize, rest - sent);
      controller.enqueue(new Uint8Array(n).fill(0x61)); // 'a'
      sent += n;
      await new Promise(r => setTimeout(r, delayMs));
    }
  });
}

function pageResponse(url, totalBytes = 120 * 1024) {
  const response = new Response(delayedBody(totalBytes, 24, 4), { status: 200, headers: { 'content-type': 'text/html' } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

const fetchLog = [];
let lookupAvailable = true;
let streamberryLookupBroken = false;
// 'ok' | 'primary_no_source' (E1 sem fonte, E2 reserva prova) |
// 'transient' | 'rate_limited' — available=false com reason, como os
// lookups reais passaram a responder (2026-12-16).
let streamberryLookupMode = 'ok';
let anidigitalPrimaryAvailable = true;
let anidigitalPrimaryBroken = false;
let hqMode = 'ok'; // 'ok' | 'timeout' | 'error'
// Prova dos servidores individuais: 'ok' | 'mixdrop_unknown_then_unavailable'
// (E1 inconclusivo upstream_502, E2 sem fonte) | 'mixdrop_flaky_once'
// (1ª tentativa inconclusiva, 2ª passada prova) | 'mixdrop_unknown'
// (tudo inconclusivo) | 'byse_e1_fail' (resolve E1 falha, E2 prova).
let serverProofMode = 'ok';
let mixdropProofAttempts = 0;
async function mockFetch(url, options = {}) {
  const href = String(url);
  fetchLog.push(href);
  if (href.startsWith('https://encontrei.me')) {
    const response = new Response(
      delayedBody(120 * 1024, 24, 4, '<html><head><title>Encontrei</title></head><body><a href="/series/online/foo-1/">s</a>'),
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
    Object.defineProperty(response, 'url', { value: 'https://encontrei.me/' });
    return response;
  }
  if (/^https:\/\/(www\.)?vizer\./.test(href)) {
    // O checkVizerHealth valida a listagem real: precisa de um link
    // /series/online/<slug>-<id>/ no HTML da página. Mocka TODOS os
    // domínios configurados (futbol é o primário; só guru mockado fazia
    // os demais caírem em "URL não mockada"). Delay de 12ms/chunk: a
    // sonda para ao provar com >=16KB (~4 chunks) e o speedKbps exige
    // >=25ms de corpo — com 4ms/chunk o total ficava ~16-20ms e a
    // métrica sumia em runner rápido (flake do gate, v1.5.157/158/160).
    return new Response(
      delayedBody(120 * 1024, 24, 12, '<html><body><a href="/series/online/serie-teste-123/">s</a>'),
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
  }
  if (href.startsWith('https://saimo-tv.pages.dev')) {
    return new Response(delayedBody(200 * 1024, 20, 5), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (href.startsWith('https://animesdigital.org')) {
    return pageResponse(href);
  }
  if (href.startsWith('https://admin.hq-now.com/graphql')) {
    if (hqMode === 'timeout') {
      const err = new Error('The operation timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    if (hqMode === 'error') {
      return new Response(JSON.stringify({ errors: [{ message: 'boom' }] }), { status: 503, headers: { 'content-type': 'application/json' } });
    }
    return new Response(
      JSON.stringify({ data: { getRecentlyUpdatedHqs: [{ id: 1 }] } }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  if (href.startsWith('https://api.themoviedb.org')) {
    return new Response(JSON.stringify({ images: { base_url: 'http://image.tmdb.org' } }), { status: 200 });
  }
  // Servidores de vídeo individuais + players embed. O Byse fica atrás de
  // anti-bot: responde 403 ao probe simples (comportamento real observado).
  if (href.startsWith('https://bysebuho.com')) {
    return new Response('<html><body>Forbidden</body></html>', { status: 403, headers: { 'content-type': 'text/html' } });
  }
  if (/^https:\/\/(mxdrop\.top|streamtape\.com|myembed\.biz|v[12]\.watchplay\.shop|streamberry\.com\.br)/.test(href)) {
    return pageResponse(href);
  }
  // Mock dos endpoints de playback lookup (localhost): available + mídia,
  // como os lookups reais respondem pro título de teste.
  if (href.includes('/api/streamberry-lookup') && streamberryLookupBroken) {
    return new Response(JSON.stringify({ available: false, error: 'Erro ao consultar Streamberry' }), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  if (href.includes('/api/streamberry-lookup') && streamberryLookupMode !== 'ok') {
    const episode = new URL(href).searchParams.get('e');
    if (streamberryLookupMode === 'primary_no_source' && episode === '2') {
      return new Response(JSON.stringify({ available: true, audio: 'dub', streamUrl: '/api/fixture-stream.m3u8' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const reason = streamberryLookupMode === 'primary_no_source' ? 'no_source' : streamberryLookupMode;
    return new Response(JSON.stringify({ available: false, audio: 'unknown', reason }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  // AnimesDigital: primário (One Piece Ep. 324) sem fonte ou quebrado,
  // reserva (Dragon Ball Z S1E1) segue o lookupAvailable geral.
  if (href.includes('/api/anidigital-lookup') && href.includes('tmdb_id=37854') && anidigitalPrimaryBroken) {
    return new Response(JSON.stringify({ available: false, error: 'Erro ao consultar AnimesDigital' }), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  if (href.includes('/api/anidigital-lookup') && href.includes('tmdb_id=37854') && !anidigitalPrimaryAvailable) {
    return new Response(JSON.stringify({ available: false, dub: true, leg: false }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (href.startsWith('https://serv01.meusdoramas.club/dashboard.php')) {
    return new Response(JSON.stringify({ totalPosts: '4755', totalEpisodes: '92076', last5Posts: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (href.includes('/api/saimo-lookup') || href.includes('/api/anidigital-lookup') || href.includes('/api/meusanimes-lookup') || href.includes('/api/streamberry-lookup')) {
    return new Response(
      JSON.stringify(lookupAvailable
        ? { available: true, dub: true, leg: false, streamUrl: '/api/fixture-stream.m3u8' }
        : { available: false }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }
  // Prova de reprodução dos servidores individuais: playback-health com
  // mídia verificada pro título de teste (como produção responde Rauls).
  if (href.includes('/api/playback-health')) {
    const server = new URL(href).searchParams.get('servers');
    if (server === 'srv_mixdrop' && serverProofMode !== 'ok') {
      const episode = new URL(href).searchParams.get('e');
      mixdropProofAttempts++;
      const verdict = serverProofMode === 'mixdrop_unknown'
        ? { state: 'unknown', reason: 'upstream_502' }
        : serverProofMode === 'mixdrop_flaky_once' && mixdropProofAttempts <= 2
          ? { state: 'unknown', reason: 'upstream_502' }
          : serverProofMode === 'mixdrop_unknown_then_unavailable'
            ? (episode === '1' ? { state: 'unknown', reason: 'upstream_502' } : { state: 'unavailable', reason: 'resolver_no_media' })
            : { state: 'available', reason: 'media_verified', audio: 'dub' };
      return new Response(JSON.stringify({ servers: { [server]: verdict } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (streamberryLookupBroken && server === 'srv_vidara') {
      return new Response(JSON.stringify({ servers: { [server]: { state: 'unknown', reason: 'upstream_502' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ servers: { [server]: { state: 'available', reason: 'media_verified', audio: 'dub' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (href.includes('/api/byse-resolve')) {
    if (serverProofMode === 'byse_e1_fail' && new URL(href).searchParams.get('e') === '1') {
      return new Response(JSON.stringify({ success: false, reason: 'byse_resolution_failed' }), { status: 502, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ success: true, proxyUrl: '/api/byse-stream?ticket=fixture' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (href.includes('/api/byse-stream')) {
    return new Response('#EXTM3U\n' + '#EXTINF:10,\nsegment.ts\n'.repeat(300) + '#EXT-X-ENDLIST', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }
  throw new Error('URL não mockada no teste: ' + href);
}

before(async () => {
  const out = await esbuild.build({
    stdin: {
      contents: "export { adminOpsRouter } from './server/routes/adminOps';",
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
        // Um namespace distinto por stub: cada onLoad devolve exatamente o
        // seu contents (evita colisão quando vários filtros compartilham
        // o mesmo namespace).
        let seq = 0;
        const stubs = [
          [/firebaseAdmin$/, 'export const getAdminMessaging=()=>null;export const getAdminDb=()=>null;export const getAdminFieldValue=()=>null;'],
          [/^ssh2$/, 'export class Client{constructor(){}}'],
          // Exports novos do Byte (estado compartilhado, dismiss, poda):
          // stub acompanha a superfície que adminOps importa.
          [/adminSentinel$/, 'export const getSentinelStatus=()=>({});export const runSentinelCheck=async()=>({});export const getSentinelStatusShared=async()=>({});export const requestSentinelCheck=async()=>({status:{},checkNow:{}});export const dismissSentinelAlerts=async()=>({dismissed:0});export const setSentinelPruneConfig=async()=>({});export const restorePrunedChannel=async()=>({restored:false});export const pruneConfirmedChannelsNow=async()=>({pruned:0});export const registerAdminPushToken=()=>{};export const sendPushToAdmins=async()=>({});'],
          [/dunningWatcher$/, 'export const isDelinquentUser=async()=>false;'],
          [/encontreiResolver$/, 'export const getEncontreiResolverStatus=()=>({ok:true});'],
          [/catalogueSources$/, 'export const getVizerCatalogStatus=()=>({movies:11,episodes:22,series:33});export const getEncontreiCatalogStatus=()=>({movies:44,episodes:55,series:66});'],
        ];
        for (const [filter, contents] of stubs) {
          const namespace = 'stub' + (seq++);
          b.onResolve({ filter }, a => ({ path: a.path, namespace }));
          b.onLoad({ filter: /.*/, namespace }, () => ({ contents, loader: 'js' }));
        }
      },
    }],
  });
  const m = new Module(path.join(root, 'tests/virtual-admin-health.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-admin-health.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;

  delete process.env.ENCONTREI_COOKIE;
  global.fetch = mockFetch;
  const app = express();
  app.use('/api/admin', api.adminOpsRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  global.fetch = nativeFetch;
  server.closeAllConnections();
  await new Promise(r => server.close(r));
});

const getResults = async (fresh = false) => {
  const data = await (await nativeFetch(base + '/api/admin/health-check' + (fresh ? '?fresh=1' : ''))).json();
  assert.equal(data.success, true);
  return data.results;
};

test('health-check cobre catálogos, servidores de vídeo individuais e APIs com category em cada card', async () => {
  const results = await getResults();
  const byName = Object.fromEntries(results.map(r => [r.name, r]));

  const expected = {
    'Catálogo Encontrei.me': 'catalog',
    'Catálogo Vizer': 'catalog',
    'Catálogo Saimo TV': 'catalog',
    'Catálogo AnimesDigital': 'catalog',
    'Catálogo MeusAnimes': 'catalog',
    'Catálogo HQ Now': 'catalog',
    'Fonte Jon': 'catalog',
    'Fonte Kami Sama': 'catalog',
    'Fonte MangaLivre': 'catalog',
    'Fonte OrangeManga': 'catalog',
    'Fonte OxeAnimes': 'catalog',
    'Fonte KitSuneYako': 'catalog',
    'Fonte MangaFlix': 'catalog',
    'MixDrop': 'server',
    'Streamtape': 'server',
    'Byse': 'server',
    'VIP Player': 'server',
    'Watchplayer': 'server',
    'Streamberry (Vidara)': 'server',
    'TMDB API': 'api',
    // Novos servidores de playback (endpoints de lookup homologados)
    'Saimo (lookup)': 'playback',
    'AnimesDigital (lookup)': 'playback',
    'MeusAnimes (lookup)': 'playback',
    'Vidara HD (lookup)': 'playback',
  };
  assert.deepEqual(results.map(r => r.name).sort(), Object.keys(expected).sort());
  // Verde por categoria: card de catálogo/site fica ONLINE quando o site
  // responde ok (Encontrei/Vizer/Saimo/AnimesDigital), API+chave (TMDB)
  // idem; servidor de vídeo só com prova de reprodução de título real.
  // MeusAnimes fora do verde neste cenário: sem catálogo SQLite no
  // ambiente de teste, a trava da sonda (2026-12-30) mantém os dois
  // cards NAO_CONFIRMADO sem sondar site/lookup — verde só com o .db.
  const provenOnline = new Set([
    'Catálogo Encontrei.me', 'Catálogo Vizer', 'Catálogo Saimo TV', 'Catálogo AnimesDigital', 'Catálogo HQ Now', 'TMDB API',
    'Saimo (lookup)', 'AnimesDigital (lookup)', 'Vidara HD (lookup)',
    // Servidores individuais provam com título real (Rauls/Duna), não homepage.
    'MixDrop', 'Streamtape', 'Byse', 'VIP Player', 'Watchplayer', 'Streamberry (Vidara)',
  ]);
  for (const [name, category] of Object.entries(expected)) {
    assert.equal(byName[name].category, category, `${name} deveria ser category=${category}`);
    // Jon/MangaLivre sem mock neste cenário: OFFLINE honesto com causa.
    const want = provenOnline.has(name) ? 'ONLINE' : (name.startsWith('Fonte ') ? 'OFFLINE' : 'NAO_CONFIRMADO');
    assert.equal(byName[name].status, want, `${name} deveria estar ${want}`);
    if (want === 'NAO_CONFIRMADO') {
      assert.ok(byName[name].note, `${name} NAO_CONFIRMADO deveria explicar a falta de prova`);
      assert.ok(!byName[name].error, `${name} NAO_CONFIRMADO não deveria ter error`);
    }
  }
  assert.match(byName['MixDrop'].note, /Prova de reprodução: Rauls S1E1 com mídia verificada/);
  assert.match(byName['AnimesDigital (lookup)'].note, /Prova de reprodução: One Piece Ep\. 324 dublado/);
  assert.match(byName['Saimo (lookup)'].note, /Prova de reprodução: Duna: Parte Dois dublado/);
  assert.match(byName['Catálogo Saimo TV'].note, /Site no ar\. Prova de reprodução confirmada pelo lookup Saimo/);
  assert.match(byName['Catálogo AnimesDigital'].note, /Site no ar\. Prova de reprodução confirmada pelo lookup AnimesDigital/);
  // Byse responde 403 ao probe de homepage (anti-bot), mas prova reprodução
  // resolvendo Rauls e verificando a mídia — ONLINE com as duas notas.
  assert.equal(byName['Byse'].statusCode, 403);
  assert.match(byName['Byse'].note, /Prova de reprodução: Rauls S1E1/);
  assert.match(byName['Byse'].note, /Anti-bot/);
  assert.ok(!byName['Byse'].speedKbps, 'Byse (corpo 403 minúsculo) não deveria reportar speedKbps');
  for (const name of ['Catálogo Encontrei.me', 'Catálogo Vizer', 'Catálogo Saimo TV', 'Catálogo AnimesDigital', 'MixDrop']) {
    assert.equal(byName[name].statusCode, 200, `${name} deveria responder HTTP 200`);
  }
  // A aba do painel promete velocidade pros servidores individuais e catálogos
  for (const name of ['MixDrop', 'Streamtape', 'Catálogo Encontrei.me', 'Catálogo Vizer', 'Catálogo Saimo TV', 'Catálogo AnimesDigital']) {
    assert.ok(typeof byName[name].speedKbps === 'number' && byName[name].speedKbps > 0, `${name} deveria ter speedKbps > 0`);
  }
  // Corpo pequeno (JSON de configuração) não gera métrica de velocidade
  assert.ok(!byName['TMDB API'].speedKbps, 'TMDB (corpo pequeno) não deveria reportar speedKbps');
  assert.equal(byName['Catálogo HQ Now'].statusCode, 200);
  assert.match(byName['Catálogo HQ Now'].note, /GraphQL respondeu/);
  assert.ok(fetchLog.some(u => u.startsWith('https://admin.hq-now.com/graphql')), 'deveria ter probado o GraphQL do HQ Now');
  assert.equal(byName['Streamtape'].url, 'https://streamtape.com');
  assert.equal(byName['Byse'].url, 'https://bysebuho.com');
});

test('card do AnimesDigital explica por que o catálogo SQLite local está inativo (sem .db ou sem node:sqlite)', async () => {
  const results = await getResults();
  const card = results.find(r => r.name === 'Catálogo AnimesDigital');
  const hasDb = card.catalog && card.catalog.episodes > 0;
  assert.equal(card.status, 'ONLINE', 'site respondendo ok = verde no card de catálogo');
  if (hasDb) {
    assert.ok(!/live search/i.test(card.note || ''), 'com .db ativo não deveria haver aviso de live search');
  } else {
    assert.ok(card.note && /live search/i.test(card.note), 'deveria explicar o motivo e o fallback: ' + card.note);
  }
});

test('catálogos carregam stats locais e o Vizer valida a listagem real antes de ficar ONLINE', async () => {
  const results = await getResults();
  const byName = Object.fromEntries(results.map(r => [r.name, r]));
  // Stubs do encontreiLookup refletem os contadores dos catálogos em memória
  assert.deepEqual(byName['Catálogo Encontrei.me'].catalog, { movies: 44, episodes: 55, series: 66 });
  assert.deepEqual(byName['Catálogo Vizer'].catalog, { movies: 11, episodes: 22, series: 33 });
  // O mock do vizer.date/host devolve HTML de listagem com link /series/online/<slug>-<id>/
  assert.ok(fetchLog.some(u => /^https:\/\/(www\.)?vizer\.[a-z]+\/series\/online\//.test(u)), 'deveria ter probado a listagem do Vizer');
});

test('provedor de vídeo individual fora do ar aparece OFFLINE sem quebrar os demais', async () => {
  const broken = async (url) => {
    const href = String(url);
    if (/^https:\/\/(www\.)?streamtape\.com/.test(href)) throw new Error('socket hang up');
    if (href.includes('/api/playback-health') && href.includes('srv_streamtape')) throw new Error('socket hang up');
    return mockFetch(url);
  };
  const previous = global.fetch;
  global.fetch = broken;
  try {
    const data = await (await nativeFetch(base + '/api/admin/health-check?fresh=1')).json();
    assert.equal(data.success, true);
    const byName = Object.fromEntries(data.results.map(r => [r.name, r]));
    assert.equal(byName['Streamtape'].status, 'OFFLINE');
    assert.equal(byName['Streamtape'].latencyMs, null);
    assert.match(byName['Streamtape'].error, /socket hang up/);
    assert.equal(byName['MixDrop'].status, 'ONLINE');
    assert.equal(byName['Byse'].status, 'ONLINE');
  } finally {
    global.fetch = previous;
  }
});

test('lookup HTTP 200 com available=false é SEM_FONTE no monitor (não OFFLINE nem ONLINE)', async () => {
  lookupAvailable = false;
  try {
    const results = await getResults(true);
    const byName = Object.fromEntries(results.map(r => [r.name, r]));
    for (const name of ['Saimo (lookup)', 'AnimesDigital (lookup)', 'Vidara HD (lookup)']) {
      assert.equal(byName[name].status, 'SEM_FONTE', `${name} sem fonte pro título de teste deveria estar SEM_FONTE`);
      assert.equal(byName[name].statusCode, 200);
      assert.ok(!byName[name].error, `${name} SEM_FONTE não deveria ter error`);
      assert.match(byName[name].note, /sem fonte pro título de teste/);
    }
    // Card de catálogo/site: site respondendo ok fica ONLINE (verde) mesmo
    // sem prova do lookup — a promessa dele é o site no ar; quem fica
    // amarelo sem prova é o card de vídeo/lookup (SEM_FONTE acima).
    assert.equal(byName['Catálogo Saimo TV'].status, 'ONLINE');
    assert.match(byName['Catálogo Saimo TV'].note, /Site do catálogo no ar/);
    assert.equal(byName['Catálogo AnimesDigital'].status, 'ONLINE');
    assert.match(byName['Catálogo AnimesDigital'].note, /Site no ar/);
    // Demais cards não são afetados; servidores individuais seguem provando.
    assert.equal(byName['MixDrop'].status, 'ONLINE');
    assert.equal(byName['Byse'].status, 'ONLINE');
    assert.equal(byName['Byse'].statusCode, 403);
    assert.match(byName['Byse'].note, /Anti-bot/);
    // Título de teste do AnimesDigital é One Piece Ep. 324 (37854) — o
    // provedor NÃO tem o S1E1 dublado (amarelo permanente sem sentido) —
    // com Dragon Ball Z S1E1 (12971) de reserva, os dois comprovados.
    assert.ok(fetchLog.some(u => u.includes('/api/anidigital-lookup') && u.includes('tmdb_id=37854') && u.includes('e=324')), 'Ani deveria testar One Piece Ep. 324');
    assert.ok(!fetchLog.some(u => u.includes('/api/anidigital-lookup') && u.includes('tmdb_id=37854') && u.includes('e=1&')), 'Ani não deveria testar One Piece S1E1 (sem fonte no provedor)');
    assert.ok(fetchLog.some(u => u.includes('/api/anidigital-lookup') && u.includes('tmdb_id=12971')), 'Ani deveria sondar o reserva Dragon Ball Z quando o primário não tem fonte');
    assert.match(byName['AnimesDigital (lookup)'].note, /One Piece Ep\. 324 \/ Dragon Ball Z S1E1/);
    // Vidara testa Rauls S1E1 (fonte real), não o filme 278.
    // Lulu foi removido (origem 521): nenhum lookup provider=lulu.
    assert.ok(!fetchLog.some(u => u.includes('provider=lulu')), 'Lulu removido não é sondado');
    for (const provider of ['vidara']) {
      assert.ok(
        fetchLog.some(u => u.includes('/api/streamberry-lookup') && u.includes(`provider=${provider}`) && u.includes('id=336108') && u.includes('name=Rauls')),
        `${provider} deveria testar Rauls 336108 S1E1`
      );
    }
  } finally {
    lookupAvailable = true;
  }
});

test('lookup Streamberry em erro de verdade (502) é OFFLINE, sem derrubar os demais', async () => {
  streamberryLookupBroken = true;
  try {
    const results = await getResults(true);
    const byName = Object.fromEntries(results.map(r => [r.name, r]));
    for (const name of ['Vidara HD (lookup)']) {
      assert.equal(byName[name].status, 'OFFLINE');
      assert.equal(byName[name].statusCode, 502);
    }
    assert.equal(byName['Streamberry (Vidara)'].status, 'NAO_CONFIRMADO');
    assert.match(byName['Streamberry (Vidara)'].note, /Prova inconclusiva/);
    assert.equal(byName['MixDrop'].status, 'ONLINE');
  } finally {
    streamberryLookupBroken = false;
  }
});

test('probe Vidara usa cache do monitor (verde confirmado, sem martelar upstream)', async () => {
  // Primeira chamada fresh confirma e cacheia; a segunda, sem fresh,
  // responde do cache com a idade na nota e sem novo lookup Streamberry.
  const first = Object.fromEntries((await getResults(true)).map(r => [r.name, r]));
  assert.equal(first['Vidara HD (lookup)'].status, 'ONLINE');
  const lookupsBefore = fetchLog.filter(u => u.includes('/api/streamberry-lookup')).length;
  const second = Object.fromEntries((await getResults()).map(r => [r.name, r]));
  const lookupsAfter = fetchLog.filter(u => u.includes('/api/streamberry-lookup')).length;
  assert.equal(lookupsAfter, lookupsBefore, 'segunda abertura não deveria re-sondar Vidara');
  for (const name of ['Vidara HD (lookup)']) {
    assert.equal(second[name].status, 'ONLINE');
    assert.match(second[name].note, /cache do monitor/);
  }
});

test('catálogo/site fora é OFFLINE, timeout é NAO_CONFIRMADO transitório e vídeo sem prova continua amarelo', async () => {
  const previous = global.fetch;
  global.fetch = async (url, options) => {
    const href = String(url);
    if (href.startsWith('https://animesdigital.org')) {
      return new Response('<html><body>Service Unavailable</body></html>', { status: 503, headers: { 'content-type': 'text/html' } });
    }
    if (href.startsWith('https://saimo-tv.pages.dev') || href.startsWith('https://encontrei.me') || href.startsWith('https://api.themoviedb.org')) {
      const err = new Error('The operation timed out');
      err.name = 'TimeoutError';
      throw err;
    }
    return mockFetch(url, options);
  };
  try {
    const data = await (await nativeFetch(base + '/api/admin/health-check?fresh=1')).json();
    assert.equal(data.success, true);
    const byName = Object.fromEntries(data.results.map(r => [r.name, r]));
    // Site fora de verdade: vermelho com causa.
    assert.equal(byName['Catálogo AnimesDigital'].status, 'OFFLINE');
    assert.equal(byName['Catálogo AnimesDigital'].statusCode, 503);
    assert.match(byName['Catálogo AnimesDigital'].error, /HTTP 503/);
    // Timeout sem resposta definitiva: amarelo inconclusivo, sem error.
    for (const name of ['Catálogo Saimo TV', 'Catálogo Encontrei.me', 'TMDB API']) {
      assert.equal(byName[name].status, 'NAO_CONFIRMADO', `${name} em timeout deveria ser NAO_CONFIRMADO`);
      assert.match(byName[name].note, /inconclusivo/);
      assert.ok(!byName[name].error, `${name} inconclusivo não deveria ter error`);
    }
    // Servidor de vídeo com prova segue verde; contadores derivam do status.
    assert.equal(byName['MixDrop'].status, 'ONLINE');
    assert.equal(data.results.filter(r => r.status === 'OFFLINE').length >= 1, true);
  } finally {
    global.fetch = previous;
  }
});

test('AnimesDigital: primário sem fonte cai pro título reserva comprovado e fica ONLINE', async () => {
  anidigitalPrimaryAvailable = false;
  try {
    const results = await getResults(true);
    const byName = Object.fromEntries(results.map(r => [r.name, r]));
    assert.equal(byName['AnimesDigital (lookup)'].status, 'ONLINE');
    assert.match(byName['AnimesDigital (lookup)'].note, /Dragon Ball Z S1E1 dublado com mídia verificada \(Byte trocou o título de prova/);
    assert.equal(byName['Catálogo AnimesDigital'].status, 'ONLINE');
    assert.match(byName['Catálogo AnimesDigital'].note, /Prova de reprodução confirmada pelo lookup AnimesDigital/);
  } finally {
    anidigitalPrimaryAvailable = true;
  }
});

test('AnimesDigital: erro no primário NÃO é mascarado pelo título reserva', async () => {
  anidigitalPrimaryBroken = true;
  const lookupsBefore = fetchLog.filter(u => u.includes('tmdb_id=12971')).length;
  try {
    const results = await getResults(true);
    const byName = Object.fromEntries(results.map(r => [r.name, r]));
    assert.equal(byName['AnimesDigital (lookup)'].status, 'OFFLINE');
    assert.equal(byName['AnimesDigital (lookup)'].statusCode, 502);
    assert.equal(
      fetchLog.filter(u => u.includes('tmdb_id=12971')).length,
      lookupsBefore,
      'reserva só entra em available=false, nunca em erro'
    );
  } finally {
    anidigitalPrimaryBroken = false;
  }
});

test('Vidara: primário sem fonte cai pro reserva Rauls S1E2 comprovado e fica ONLINE', async () => {
  streamberryLookupMode = 'primary_no_source';
  try {
    const results = await getResults(true);
    const byName = Object.fromEntries(results.map(r => [r.name, r]));
    for (const name of ['Vidara HD (lookup)']) {
      assert.equal(byName[name].status, 'ONLINE', `${name} deveria provar pelo reserva`);
      assert.match(byName[name].note, /Rauls S1E2 dublado com mídia verificada \(Byte trocou o título de prova — Rauls S1E1 não provou mídia neste probe\)/);
    }
  } finally {
    streamberryLookupMode = 'ok';
  }
});

test('Vidara: falha transitória de extração é NAO_CONFIRMADO, nunca SEM_FONTE', async () => {
  streamberryLookupMode = 'transient';
  try {
    const results = await getResults(true);
    const byName = Object.fromEntries(results.map(r => [r.name, r]));
    for (const name of ['Vidara HD (lookup)']) {
      assert.equal(byName[name].status, 'NAO_CONFIRMADO', `${name} transitório não é título sem fonte`);
      assert.match(byName[name].note, /falha transitória/);
      assert.match(byName[name].note, /Rauls S1E1 \/ Rauls S1E2/);
      assert.ok(!byName[name].error);
    }
  } finally {
    streamberryLookupMode = 'ok';
  }
});

test('Vidara: 429 é NAO_CONFIRMADO e não sonda o reserva no mesmo provedor', async () => {
  streamberryLookupMode = 'rate_limited';
  const reserveBefore = fetchLog.filter(u => u.includes('/api/streamberry-lookup') && u.includes('e=2')).length;
  try {
    const results = await getResults(true);
    const byName = Object.fromEntries(results.map(r => [r.name, r]));
    for (const name of ['Vidara HD (lookup)']) {
      assert.equal(byName[name].status, 'NAO_CONFIRMADO');
      assert.match(byName[name].note, /429/);
    }
    assert.equal(
      fetchLog.filter(u => u.includes('/api/streamberry-lookup') && u.includes('e=2')).length,
      reserveBefore,
      '429 não pode martelar o upstream com o título reserva'
    );
  } finally {
    streamberryLookupMode = 'ok';
  }
});

test('HQ Now: timeout é NAO_CONFIRMADO e erro GraphQL/HTTP é OFFLINE com causa', async () => {
  try {
    hqMode = 'timeout';
    let byName = Object.fromEntries((await getResults(true)).map(r => [r.name, r]));
    assert.equal(byName['Catálogo HQ Now'].status, 'NAO_CONFIRMADO');
    assert.match(byName['Catálogo HQ Now'].note, /inconclusivo/);
    assert.ok(!byName['Catálogo HQ Now'].error);
    assert.equal(byName['MixDrop'].status, 'ONLINE');

    hqMode = 'error';
    byName = Object.fromEntries((await getResults(true)).map(r => [r.name, r]));
    assert.equal(byName['Catálogo HQ Now'].status, 'OFFLINE');
    assert.equal(byName['Catálogo HQ Now'].statusCode, 503);
    assert.match(byName['Catálogo HQ Now'].error, /HTTP 503/);
  } finally {
    hqMode = 'ok';
  }
});

test('MixDrop: E1 inconclusivo + E2 sem fonte é NAO_CONFIRMADO, nunca SEM_FONTE (inconclusivo vence ausência)', async () => {
  serverProofMode = 'mixdrop_unknown_then_unavailable';
  try {
    const byName = Object.fromEntries((await getResults(true)).map(r => [r.name, r]));
    assert.equal(byName['MixDrop'].status, 'NAO_CONFIRMADO');
    assert.match(byName['MixDrop'].note, /Prova inconclusiva em Rauls S1E1 \/ Rauls S1E2/);
    assert.match(byName['MixDrop'].note, /resolver interno respondeu 502/);
    assert.ok(!byName['MixDrop'].error);
  } finally {
    serverProofMode = 'ok';
  }
});

test('MixDrop: soluço transitório único não pinta amarelo — segunda passada prova e fica ONLINE', async () => {
  serverProofMode = 'mixdrop_flaky_once';
  mixdropProofAttempts = 0;
  try {
    const byName = Object.fromEntries((await getResults(true)).map(r => [r.name, r]));
    assert.equal(byName['MixDrop'].status, 'ONLINE');
    assert.match(byName['MixDrop'].note, /Prova de reprodução: Rauls S1E1/);
    assert.ok(mixdropProofAttempts >= 2, 'deveria ter re-sondado o título inconclusivo');
  } finally {
    serverProofMode = 'ok';
  }
});

test('Byse: resolve do E1 falhando cai pro reserva Rauls S1E2 e fica ONLINE (403 anti-bot não é amarelo)', async () => {
  serverProofMode = 'byse_e1_fail';
  try {
    const byName = Object.fromEntries((await getResults(true)).map(r => [r.name, r]));
    assert.equal(byName['Byse'].status, 'ONLINE');
    assert.equal(byName['Byse'].statusCode, 403);
    assert.match(byName['Byse'].note, /Prova de reprodução: Rauls S1E2/);
    assert.match(byName['Byse'].note, /Anti-bot/);
  } finally {
    serverProofMode = 'ok';
  }
});
