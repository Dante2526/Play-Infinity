const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');

async function loadModule(entry, stubs = {}) {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false,
    plugins: [{
      name: 'stubs',
      setup(build) {
        for (const [filter, contents] of Object.entries(stubs)) {
          build.onResolve({ filter: new RegExp(filter) }, (args) => ({ path: args.path, namespace: filter }));
          build.onLoad({ filter: /.*/, namespace: filter }, () => ({ contents }));
        }
      },
    }],
  });
  const virtualName = path.join(ROOT, 'tests', `virtual-${path.basename(entry)}.cjs`);
  const m = new Module(virtualName, module);
  m.filename = virtualName; m.paths = module.paths;
  m._compile(out.outputFiles[0].text, virtualName);
  return m.exports;
}

const loadUtil = () => loadModule('src/utils/trailerPlayback.ts');
const loadService = () => loadModule('server/services/youtubeTrailer.ts', {
  'utils/httpSecurity$': 'export async function readTextWithCap(res){ return { text: await res.text(), exceeded: false }; }',
});
const loadRoutes = () => loadModule('server/routes/trailerRoutes.ts', {
  '^express$': 'export function Router() { return { get() {} }; } export default { Router };',
  'utils/httpSecurity$': 'export async function readTextWithCap(res){ return { text: await res.text(), exceeded: false }; } export async function readJsonWithCap(){ return null; }',
});

const identity = {
  type: 'movie',
  localizedTitle: 'Em Nome de Outro',
  originalTitle: 'En nombre de otro',
  year: 2026,
  officialNames: ['Netflix'],
};

function searchHtml(candidates) {
  const data = {
    contents: candidates.map(([videoId, handle, channelName]) => ({
      videoRenderer: {
        videoId,
        title: { runs: [{ text: 'Em Nome de Outro | Trailer oficial | Netflix' }] },
        ownerText: {
          runs: [{
            text: channelName,
            navigationEndpoint: { browseEndpoint: { canonicalBaseUrl: `/@${handle}` } },
          }],
        },
        ownerBadges: [{ metadataBadgeRenderer: { style: 'BADGE_STYLE_TYPE_VERIFIED' } }],
        lengthText: { simpleText: '2:12' },
      },
    })),
  };
  return `<script>var ytInitialData = ${JSON.stringify(data)};</script>`;
}

// --- (a) mini-players -------------------------------------------------

test('trailer: pausa mini VOD e Live com os eventos do cast, sem retomar', async () => {
  const { buildPauseMiniPlayerEvents, pauseLocalMiniPlayers } = await loadUtil();
  assert.deepEqual(buildPauseMiniPlayerEvents(), [
    { type: 'playinfinity:screen-limit-pause' },
    { type: 'pipControlAction', detail: { action: 'pause', source: 'live' } },
  ]);
  const dispatched = [];
  pauseLocalMiniPlayers({ dispatchEvent: (e) => { dispatched.push([e.type, e.detail]); return true; } });
  assert.deepEqual(dispatched, [
    ['playinfinity:screen-limit-pause', null],
    ['pipControlAction', { action: 'pause', source: 'live' }],
  ]);

  const details = fs.readFileSync(path.join(ROOT, 'src/pages/DetailsPage.tsx'), 'utf8');
  // Botão abre pelo handler que pausa minis + trailer inline.
  assert.match(details, /onClick=\{openTrailerModal\}/);
  assert.match(details, /const openTrailerModal[\s\S]*?pauseLocalMiniPlayers\(\);[\s\S]*?pauseInlineTrailer\(\);[\s\S]*?setIsTrailerModalOpen\(true\)/);
  // Fechar não retoma sozinho (nem despausa quem o usuário pausou).
  assert.doesNotMatch(details, /screen-limit-resume/);
  assert.doesNotMatch(details, /action: "play", source: "live"/);
  // Cast reusa a mesma pausa (fonte única).
  assert.match(details, /TV vai tocar[\s\S]*?pauseLocalMiniPlayers\(\);/);
});

// --- (b) cliente: onError pula, playing cala os minis ------------------

test('trailer: mensagem do YouTube — playing e erro definitivo vs transitório', async () => {
  const { parseYoutubePlayerMessage, isYoutubePlayingMessage, isYoutubeEmbedBlockedError, nextTrailerIndexAfterError } = await loadUtil();
  assert.equal(isYoutubePlayingMessage(parseYoutubePlayerMessage('{"event":"onStateChange","info":1}')), true);
  assert.equal(isYoutubePlayingMessage(parseYoutubePlayerMessage({ event: 'onStateChange', info: 2 })), false);
  for (const code of [100, 101, 150]) {
    assert.equal(isYoutubeEmbedBlockedError(parseYoutubePlayerMessage({ event: 'onError', info: code })), true, `código ${code}`);
  }
  for (const code of [2, 5]) {
    assert.equal(isYoutubeEmbedBlockedError(parseYoutubePlayerMessage({ event: 'onError', info: code })), false, `código ${code} transitório não descarta`);
  }
  assert.equal(parseYoutubePlayerMessage('não é json'), null);
  assert.equal(parseYoutubePlayerMessage({ info: 1 }), null);

  const keys = ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC'];
  assert.equal(nextTrailerIndexAfterError({ keys, currentIndex: 0, failedKeys: ['AAAAAAAAAAA'] }), 1);
  assert.equal(nextTrailerIndexAfterError({ keys, currentIndex: 0, failedKeys: ['AAAAAAAAAAA', 'BBBBBBBBBBB'] }), 2);
  assert.equal(nextTrailerIndexAfterError({ keys, currentIndex: 2, failedKeys: ['CCCCCCCCCCC'] }), 0, 'volta p/ candidato nunca tentado');
  assert.equal(nextTrailerIndexAfterError({ keys, currentIndex: 0, failedKeys: keys }), null, 'todos falharam');
  assert.equal(nextTrailerIndexAfterError({ keys: [], currentIndex: 0, failedKeys: [] }), null);

  const details = fs.readFileSync(path.join(ROOT, 'src/pages/DetailsPage.tsx'), 'utf8');
  // Listener valida origem e iframe dono; handshake nos dois iframes.
  assert.match(details, /event\.origin !== "https:\/\/www\.youtube\.com"/);
  assert.match(details, /frame\.contentWindow === event\.source/);
  assert.match(details, /event: "listening"/);
  assert.match(details, /ref=\{inlineTrailerIframeRef\}[\s\S]*?onLoad=\{\(e\) => registerTrailerIframe/);
  assert.match(details, /ref=\{modalTrailerIframeRef\}[\s\S]*?onLoad=\{\(e\) => registerTrailerIframe/);
  assert.equal((details.match(/enablejsapi=1&origin=/g) || []).length, 2);
  // Erro marca a chave e seleciona o próximo; seleção ignora falhados.
  assert.match(details, /isYoutubeEmbedBlockedError\(message\)[\s\S]*?setFailedTrailerKeys\(\[\.\.\.failed\]\)[\s\S]*?nextTrailerIndexAfterError/);
  assert.match(details, /!failedTrailerKeySet\.has\(trailerCandidates\[selectedTrailerIndex\]\.key\)/);
});

// --- (b) servidor: oEmbed ----------------------------------------------

test('trailer servidor: oEmbed 401 tira o bloqueado e o próximo assume', async () => {
  const { fetchOfficialPortugueseTrailers } = await loadService();
  const html = searchHtml([
    ['AAAAAAAAAAA', 'netflixbrasil', 'Netflix Brasil'],
    ['BBBBBBBBBBB', 'netflixbrasil', 'Netflix Brasil'],
  ]);
  const { results, transientFailure } = await fetchOfficialPortugueseTrailers(identity, async (url) => {
    const u = String(url);
    if (u.includes('/oembed')) {
      return new Response('{}', { status: u.includes('AAAAAAAAAAA') ? 401 : 200 });
    }
    return new Response(html, { status: 200 });
  });
  assert.deepEqual(results.map((r) => r.key), ['BBBBBBBBBBB']);
  assert.equal(transientFailure, false);
});

test('trailer servidor: PT-BR bloqueado não encerra a busca; próxima consulta acha outro', async () => {
  const { fetchOfficialPortugueseTrailers } = await loadService();
  let searchCalls = 0;
  const { results } = await fetchOfficialPortugueseTrailers(identity, async (url) => {
    const u = String(url);
    if (u.includes('/oembed')) {
      return new Response('{}', { status: u.includes('AAAAAAAAAAA') ? 401 : 200 });
    }
    searchCalls += 1;
    const html = searchCalls === 1
      ? searchHtml([['AAAAAAAAAAA', 'netflixbrasil', 'Netflix Brasil']])
      : searchHtml([['BBBBBBBBBBB', 'netflixbrasil', 'Netflix Brasil']]);
    return new Response(html, { status: 200 });
  });
  assert.equal(searchCalls, 2);
  assert.deepEqual(results.map((r) => r.key), ['BBBBBBBBBBB']);
});

test('trailer servidor: falha de validação é transitório, candidato fica', async () => {
  const { fetchOfficialPortugueseTrailers, checkYoutubeEmbeddable } = await loadService();
  const html = searchHtml([['CCCCCCCCCCC', 'netflixbrasil', 'Netflix Brasil']]);
  for (const oembed of [
    async () => new Response('{}', { status: 500 }),
    async () => new Response('{}', { status: 403 }),
    async () => { throw new Error('rede'); },
  ]) {
    const { results } = await fetchOfficialPortugueseTrailers(identity, async (url) =>
      String(url).includes('/oembed') ? oembed() : new Response(html, { status: 200 }));
    assert.deepEqual(results.map((r) => r.key), ['CCCCCCCCCCC'], 'unknown não vira ausência');
  }
  assert.equal(await checkYoutubeEmbeddable('CCCCCCCCCCC', async () => { throw new Error('rede'); }), 'unknown');
});

test('trailer servidor: veredito de embed tem cache (sem repetir oEmbed)', async () => {
  const { checkYoutubeEmbeddable } = await loadService();
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return new Response('{}', { status: 401 }); };
  assert.equal(await checkYoutubeEmbeddable('DDDDDDDDDDD', fetchImpl), 'blocked');
  assert.equal(await checkYoutubeEmbeddable('DDDDDDDDDDD', fetchImpl), 'blocked');
  assert.equal(calls, 1);
  assert.equal(await checkYoutubeEmbeddable('chave-invalida', fetchImpl), 'blocked');
  assert.equal(calls, 1, 'chave inválida nem chama a rede');
});

// --- (c) Cache-Control ---------------------------------------------------

test('trailer rota: Cache-Control por tipo — transitório não prende vazio', async () => {
  const { trailerCacheControl } = await loadRoutes();
  const now = 1_000_000_000;
  assert.equal(
    trailerCacheControl({ results: [], kind: 'transient', expiresAt: now + 60_000 }, now),
    'no-store',
  );
  assert.equal(
    trailerCacheControl({ results: [{}], kind: 'positive', expiresAt: now + 7 * 24 * 3600_000 }, now),
    'public, max-age=3600',
    'positivo mantém 1h no navegador',
  );
  assert.equal(
    trailerCacheControl({ results: [], kind: 'negative', expiresAt: now + 3600_000 }, now),
    'public, max-age=3600',
    'ausência confirmada: TTL próprio de 1h',
  );
  assert.equal(
    trailerCacheControl({ results: [], kind: 'negative', expiresAt: now + 1800_000 }, now),
    'public, max-age=1800',
    'não passa do tempo restante no servidor',
  );
  assert.equal(
    trailerCacheControl({ results: [{}], kind: 'positive', expiresAt: now + 10_000 }, now),
    'public, max-age=10',
  );

  const route = fs.readFileSync(path.join(ROOT, 'server/routes/trailerRoutes.ts'), 'utf8');
  assert.doesNotMatch(route, /"Cache-Control", "public, max-age=3600"/, 'sem header fixo p/ tudo');
  assert.equal((route.match(/trailerCacheControl\(/g) || []).length, 3, 'definição + cache hit + resposta nova');
});
