const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

// Item 3: Detalhes candidates-first (substitui o Byse cego).
// Fetch é sempre mockado — nenhum stream é acessado/reproduzido.

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/services/detailsPrewarm.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  define: { 'import.meta.env.VITE_PROXY_URL': '""' },
});
const compiledNext = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/services/nextEpisodePrewarm.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  define: { 'import.meta.env.VITE_PROXY_URL': '""' },
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const nativeFetch = global.fetch;
const nativeNow = Date.now;
let api;
let calls;
let hintsByIdentity;
let holdCandidates;

function freshModule(compiledBundle) {
  const m = new Module(__filename + '.fixture', module);
  m._compile(compiledBundle.outputFiles[0].text, __filename + '.fixture');
  return m.exports;
}

function mockFetch() {
  calls = [];
  hintsByIdentity = new Map();
  holdCandidates = false;
  global.fetch = (rawUrl, options = {}) => new Promise((resolve, reject) => {
    const url = new URL(String(rawUrl), 'https://test');
    const call = { url, signal: options.signal, resolve, reject };
    options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    calls.push(call);
    const respond = (data, ok = true, status = 200) =>
      resolve({ ok, status, json: async () => data });
    call.respond = respond;
    if (url.pathname.endsWith('/api/playback-candidates')) {
      if (holdCandidates) return; // teste resolve/aborta manualmente
      const type = url.searchParams.get('type');
      const identity = type === 'tv'
        ? `tv:${url.searchParams.get('id')}:${url.searchParams.get('s')}:${url.searchParams.get('e')}`
        : `movie:${url.searchParams.get('id')}:`;
      const hints = hintsByIdentity.get(identity);
      if (hints === 'fail') return respond(null, false, 502);
      return respond({ identity, servers: hints || {} });
    }
    if (url.pathname.endsWith('/api/byse-resolve')) {
      return respond({ success: true, fileId: 'byse-file' });
    }
    // md-stream/streamtape-resolve: {success,fileId}; lookups: {available}.
    return respond({ success: true, fileId: 'file-1', available: true });
  });
}

const dubCold = { listed: true, warm: false, audioPriority: 0 };
const dubWarm = { listed: true, warm: true, audioPriority: 0 };
const legCold = { listed: true, warm: false, audioPriority: 2 };

beforeEach(() => { api = freshModule(compiled); mockFetch(); });
afterEach(() => { global.fetch = nativeFetch; Date.now = nativeNow; });

test('gates: offline/saveData/2G/oculto/kids sem liberação pulam o prewarm', () => {
  const open = { online: true, saveData: false, effectiveType: '4g', hidden: false, kidsAllowed: true };
  assert.equal(api.shouldSkipDetailsPrewarm(open), false);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, online: false }), true);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, saveData: true }), true);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, effectiveType: '2g' }), true);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, effectiveType: 'slow-2g' }), true);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, effectiveType: '3g' }), false);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, hidden: true }), true);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, kidsAllowed: false }), true);
  assert.equal(api.shouldSkipDetailsPrewarm({ ...open, kidsAllowed: undefined }), true, 'kids pendente não aquece');
});

test('escolha: um prewarm, o primário listado frio (ou Byse atrás de Saimo/Watch/VIP)', () => {
  const choose = api.chooseDetailsPrewarmAction;
  assert.deepEqual(choose({ srv_byse: dubCold }), { kind: 'byse', serverKey: 'srv_byse', primaryKey: 'srv_byse' });
  assert.equal(choose({ srv_byse: dubWarm }), null, 'Byse warm: nada');
  for (const [key, provider] of [
    ['srv_mixdrop', 'mixdrop'], ['srv_streamtape', 'streamtape'],
    ['srv_vidara', 'vidara'], ['srv_lulu', 'lulu'],
  ]) {
    assert.deepEqual(choose({ [key]: dubCold, srv_byse: dubCold }),
      { kind: 'provider', provider, serverKey: key, primaryKey: key },
      `${key} primário frio aquece ele mesmo, não o Byse`);
    assert.equal(choose({ [key]: dubWarm, srv_byse: dubCold }), null,
      `${key} warm: nada, nem fallback`);
  }
  for (const key of ['srv_saimo_mp4', 'srv_saimo', 'srv_vip', 'srv_watchplay']) {
    const action = choose({ [key]: dubCold, srv_byse: dubCold });
    assert.equal(action.kind, 'byse', `${key} + Byse frio dublado aquece o Byse`);
    assert.equal(action.serverKey, 'srv_byse');
    // Watch é reserva: com Byse dublado listado, o primário é o Byse.
    assert.equal(action.primaryKey, key === 'srv_watchplay' ? 'srv_byse' : key);
    assert.equal(choose({ [key]: dubWarm, srv_byse: dubWarm }), null);
    assert.equal(choose({ [key]: dubCold, srv_byse: legCold }), null,
      `${key} primário sem Byse dublado frio: nada`);
    assert.equal(choose({ [key]: dubCold }), null, `${key} sozinho: sem rota, nada`);
  }
  // Anime: AniDigital primário listado frio aquece; fora de anime, ignorado.
  assert.deepEqual(choose({ srv_anidigital: dubCold }, { isAnime: true }),
    { kind: 'provider', provider: 'anidigital', serverKey: 'srv_anidigital', primaryKey: 'srv_anidigital' });
  assert.equal(choose({ srv_anidigital: dubWarm }, { isAnime: true }), null);
  assert.equal(choose({ srv_anidigital: dubCold }), null, 'não-anime não aquece AniDigital');
  // Sem primário listado não aquece no escuro (era o Byse cego).
  assert.equal(choose({}), null);
  assert.equal(choose({ srv_byse: { warm: false } }), null, 'hint inconclusivo não é prova');
  assert.equal(choose({ srv_byse: { listed: false, warm: false, audioPriority: 2 } }), null);
  // Dublado manda: primário legendado com Byse dublado frio aquece o Byse.
  assert.deepEqual(choose({ srv_lulu: legCold, srv_byse: dubCold }),
    { kind: 'byse', serverKey: 'srv_byse', primaryKey: 'srv_byse' });
});

test('filme: candidates do alvo e um prewarm do primário (nextEpisode estendido)', async () => {
  hintsByIdentity.set('movie:42:', { srv_vidara: dubCold, srv_byse: dubCold });
  const result = await api.triggerDetailsPrewarm({
    id: 42, type: 'movie', name: 'Filme', debounceMs: 0, canRun: () => true,
  });
  assert.equal(result, 'warmed');
  assert.equal(calls.length, 2, 'candidates + um único prewarm');
  assert.match(calls[0].url.pathname, /playback-candidates$/);
  assert.equal(calls[0].url.searchParams.get('type'), 'movie');
  assert.match(calls[1].url.pathname, /streamberry-lookup$/);
  assert.equal(calls[1].url.searchParams.get('provider'), 'vidara');
  assert.equal(calls[1].url.searchParams.get('type'), 'movie');
  assert.equal(calls[1].url.searchParams.has('s'), false, 'filme sem S/E');
  assert.equal(calls[1].url.searchParams.has('e'), false);
});

test('série/anime: alvo exato S/E e AniDigital quando primário', async () => {
  hintsByIdentity.set('tv:7:2:5', { srv_anidigital: dubCold });
  const result = await api.triggerDetailsPrewarm({
    id: 7, type: 'tv', season: 2, episode: 5, name: 'Anime',
    isAnime: true, debounceMs: 0, canRun: () => true,
  });
  assert.equal(result, 'warmed');
  assert.equal(calls[0].url.searchParams.get('s'), '2');
  assert.equal(calls[0].url.searchParams.get('e'), '5');
  assert.match(calls[1].url.pathname, /anidigital-lookup$/);
  assert.equal(calls[1].url.searchParams.get('type'), 'tv');
  assert.equal(calls[1].url.searchParams.get('s'), '2');
  assert.equal(calls[1].url.searchParams.get('e'), '5');
});

test('primário warm ou sem listado: nenhum prewarm despachado', async () => {
  hintsByIdentity.set('movie:43:', { srv_mixdrop: dubWarm, srv_byse: dubCold });
  assert.equal(await api.triggerDetailsPrewarm({
    id: 43, type: 'movie', name: 'Quente', debounceMs: 0, canRun: () => true,
  }), 'none');
  assert.equal(calls.length, 1, 'só candidates');
  hintsByIdentity.set('movie:44:', {});
  assert.equal(await api.triggerDetailsPrewarm({
    id: 44, type: 'movie', name: 'Sem fonte', debounceMs: 0, canRun: () => true,
  }), 'none');
  assert.equal(calls.length, 2, 'sem Byse cego');
});

test('sem cache de hints: repetir o alvo consulta candidates de novo', async () => {
  hintsByIdentity.set('movie:45:', { srv_mixdrop: dubWarm });
  const target = { id: 45, type: 'movie', name: 'Repete', debounceMs: 0, canRun: () => true };
  assert.equal(await api.triggerDetailsPrewarm(target), 'none');
  assert.equal(await api.triggerDetailsPrewarm(target), 'none');
  assert.equal(calls.filter((c) => c.url.pathname.endsWith('playback-candidates')).length, 2);
});

test('gate fechado não dispara; gate que fecha após candidates não aquece', async () => {
  hintsByIdentity.set('movie:46:', { srv_byse: dubCold });
  assert.equal(await api.triggerDetailsPrewarm({
    id: 46, type: 'movie', debounceMs: 0, canRun: () => false,
  }), 'discarded');
  assert.equal(calls.length, 0);
  let checks = 0;
  assert.equal(await api.triggerDetailsPrewarm({
    id: 46, type: 'movie', debounceMs: 0,
    canRun: () => { checks += 1; return checks <= 2; },
  }), 'discarded');
  assert.equal(calls.length, 1, 'candidates consultado, prewarm não despachado');
});

test('dedupe do mesmo alvo, abort do anterior e debounce', async () => {
  holdCandidates = true;
  const first = api.triggerDetailsPrewarm({
    id: 50, type: 'movie', name: 'A', debounceMs: 0, canRun: () => true,
  });
  const joined = api.triggerDetailsPrewarm({
    id: 50, type: 'movie', name: 'A', debounceMs: 0, canRun: () => true,
  });
  await tick();
  assert.equal(calls.length, 1, 'mesmo alvo junta-se ao disparo em andamento');
  const second = api.triggerDetailsPrewarm({
    id: 51, type: 'movie', name: 'B', debounceMs: 0, canRun: () => true,
  });
  assert.equal(await first, 'aborted');
  assert.equal(await joined, 'aborted');
  assert.equal(calls[0].signal.aborted, true, 'candidates do alvo anterior abortado');
  await tick();
  assert.equal(calls.length, 2);
  calls[1].respond({ identity: 'movie:51:', servers: { srv_byse: dubWarm } });
  assert.equal(await second, 'none');

  // Debounce: alvo novo dentro da janela cancela o anterior sem fetch.
  const debounced = api.triggerDetailsPrewarm({
    id: 52, type: 'movie', debounceMs: 40, canRun: () => true,
  });
  const replacement = api.triggerDetailsPrewarm({
    id: 53, type: 'movie', debounceMs: 0, canRun: () => true,
  });
  assert.equal(await debounced, 'aborted');
  await tick();
  assert.equal(calls.length, 3, 'só o alvo substituto consultou candidates');
  calls[2].respond({ identity: 'movie:53:', servers: {} });
  assert.equal(await replacement, 'none');
});

test('falha de candidates entra em backoff por alvo', async () => {
  const t0 = nativeNow();
  Date.now = () => t0;
  hintsByIdentity.set('movie:60:', 'fail');
  const target = { id: 60, type: 'movie', debounceMs: 0, canRun: () => true };
  assert.equal(await api.triggerDetailsPrewarm(target), 'failed');
  assert.equal(calls.length, 1);
  assert.equal(await api.triggerDetailsPrewarm(target), 'failed');
  assert.equal(calls.length, 1, 'dentro do backoff não re-dispara');
  Date.now = () => t0 + 31 * 1000;
  hintsByIdentity.set('movie:60:', { srv_byse: dubWarm });
  assert.equal(await api.triggerDetailsPrewarm(target), 'none');
  assert.equal(calls.length, 2, 'após o backoff tenta de novo');
});

test('nextEpisodePrewarm filme: URLs sem S/E por provedor', () => {
  const next = freshModule(compiledNext);
  const movie = { id: 9, type: 'movie', name: 'Filme' };
  assert.match(next.buildNextEpisodePrewarmUrl({ ...movie, provider: 'mixdrop' }),
    /\/api\/md-stream\?id=9&name=Filme&format=json$/);
  assert.match(next.buildNextEpisodePrewarmUrl({ ...movie, provider: 'streamtape' }),
    /\/api\/streamtape-resolve\?id=9&name=Filme$/);
  assert.match(next.buildNextEpisodePrewarmUrl({ ...movie, provider: 'lulu' }),
    /provider=lulu&type=movie/);
  assert.match(next.buildNextEpisodePrewarmUrl({ ...movie, provider: 'anidigital' }),
    /type=movie&tmdb_id=9&audio=dub$/);
  // TV histórico intacto.
  assert.match(next.buildNextEpisodePrewarmUrl({ provider: 'vidara', id: 9, season: 1, episode: 2, name: 'Série' }),
    /s=1&e=2/);
});

test('DetailsPage: CTA e hover candidates-first, sem Byse cego', () => {
  const page = fs.readFileSync(path.join(__dirname, '../src/pages/DetailsPage.tsx'), 'utf8');
  assert.ok(!page.includes('triggerBysePrewarm'), 'Byse cego removido dos Detalhes');
  assert.match(page, /ctaPrewarmSeason/);
  assert.match(page, /triggerDetailsPrewarm\(\{[\s\S]{0,300}?season: ctaPrewarmSeason,[\s\S]{0,120}?episode: ctaPrewarmEpisode,/);
  assert.match(page, /mainCtaBlocked \|\| kidsGate !== "allowed"/);
  assert.match(page, /const handleEpisodePrewarm[\s\S]{0,900}?triggerDetailsPrewarm\(/);
  assert.match(page, /shouldSkipDetailsPrewarm\(/);
});
