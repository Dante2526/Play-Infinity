/**
 * Caçada de reprodução v1.5.110 (2026-12-22) — grupo seleção de fonte:
 * itens 1 (VIP série na skin), 9 (reserva com possível dublado sondada
 * antes do legendado), 10 (listado vence reserva com warm=false),
 * 14 (BYSE único ausente erra rápido) e tag sem prova do item 40.
 * Fixtures determinísticas, sem rede.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let client, server;
before(async () => {
  const compile = async (contents, name) => {
    const out = await esbuild.build({
      stdin: { contents, loader: 'ts', resolveDir: root },
      bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
      define: { 'import.meta.env.VITE_PROXY_URL': '""' },
    });
    const filename = path.join(root, 'tests', name);
    const m = new Module(filename, module);
    m.filename = filename; m.paths = module.paths;
    m._compile(out.outputFiles[0].text, filename);
    return m.exports;
  };
  client = await compile(`
    import * as startup from './src/services/playbackStartup';
    import * as integration from './src/utils/playerIntegration';
    import * as servers from './src/services/playerServers';
    export { startup, integration, servers };
  `, 'virtual-cacada-fonte-client.cjs');
  server = await compile(`
    export * from './server/services/playbackHealth';
  `, 'virtual-cacada-fonte-server.cjs');
});

const hint = (listed, warm, audioPriority) => ({ listed, warm, audioPriority });

async function prepare(input, hints, responses) {
  const identity = `${input.type}:${input.id}:${input.type === 'tv' ? `${input.season}:${input.episode}` : ''}`;
  const calls = [];
  let publishedHealth = {};
  const fetcher = async (raw, { signal } = {}) => {
    const url = new URL(raw, 'https://test');
    calls.push(url);
    if (url.pathname.endsWith('candidates')) {
      return Response.json({ identity, servers: hints });
    }
    const key = url.searchParams.get('servers');
    const item = responses[key] || {};
    if (item.wait) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, item.wait);
        signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Error('aborted')); }, { once: true });
      });
    }
    return Response.json({
      identity,
      servers: {
        [key]: {
          state: item.state || 'available',
          checkedAt: Date.now(),
          reason: 'fixture',
          ...(item.audio ? { audio: item.audio } : {}),
        },
      },
    });
  };
  const plan = await client.startup.preparePlaybackStartup(
    input, new AbortController().signal,
    (health) => { publishedHealth = { ...publishedHealth, ...health }; },
    fetcher,
  );
  const probed = calls.slice(1).map((url) => url.searchParams.get('servers'));
  return { plan, calls, probed, health: publishedHealth };
}

const tvInput = (keys, extra = {}) => ({
  id: '12345', type: 'tv', season: 1, episode: 2, keys, ...extra,
});

function serverListOptions(overrides = {}) {
  return {
    isSeries: true,
    isAnimeMedia: false,
    season: 1,
    episode: 2,
    title: 'Serie Teste',
    tmdbId: 12345,
    imdbId: 'tt1234567',
    effectiveMovieId: null,
    mixdropFileId: null,
    streamtapeFileId: null,
    blockedServerKeys: new Set(),
    mixdropFileIdsRef: { current: {} },
    streamtapeFileIdsRef: { current: {} },
    lastKnownTimeRef: { current: 0 },
    buildBalancedMixdropUrl: () => '/api/md-stream?id=12345',
    buildMixdropFallbackUrl: () => '/api/md-stream?id=12345',
    ...overrides,
  };
}

// ---------- Item 1: série VIP dentro da skin ----------
test('item 1: VIP série (vip-proxy-iframe) e filme (myembed-stream) são integrados', () => {
  const { isExternalIframePlayer } = client.integration;
  const series = client.servers.buildPlayerServers(serverListOptions());
  const vipSeries = series.find((s) => s.key === 'srv_vip').buildUrl('12345', 1, 2);
  assert.match(vipSeries, /^\/api\/vip-proxy-iframe\?/);
  assert.equal(isExternalIframePlayer(vipSeries), false, 'série VIP dentro da skin Netflix');

  const movie = client.servers.buildPlayerServers(serverListOptions({ isSeries: false }));
  const vipMovie = movie.find((s) => s.key === 'srv_vip').buildUrl('12345');
  assert.match(vipMovie, /^\/api\/myembed-stream\?/);
  assert.equal(isExternalIframePlayer(vipMovie), false, 'filme VIP continua integrado');

  const anime = client.servers.buildPlayerServers(serverListOptions({ isAnimeMedia: true }));
  assert.equal(isExternalIframePlayer(anime.find((s) => s.key === 'srv_vip').buildUrl('12345', 1, 2)), false);
  assert.equal(isExternalIframePlayer(anime.find((s) => s.key === 'srv_anidigital').buildUrl('12345', 1, 2)), false);

  // Externo de verdade continua externo (pass-through intacto).
  assert.equal(isExternalIframePlayer('https://example.org/embed/1'), true);
  assert.equal(isExternalIframePlayer(vipSeries, 'https://upns.xyz/embed/1'), true);
});

test('item 1: integrado some o pulo dobrado (SEEK_RELATIVE só p/ externo, wrapper trata os dois)', () => {
  const navigation = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(navigation, /postMessage\(\{ type: "SKIP_INTRO", seconds: sec \}/);
  assert.match(navigation, /if \(isExternalPlayer\) \{\s*iframeRef\.current\.contentWindow\.postMessage\(\{ type: "SEEK_RELATIVE", seconds: sec \}/,
    'SEEK_RELATIVE duplicado só é enviado quando externo; VIP série integrado recebe só SKIP_INTRO');
  const wrapper = read('server/routes/myembedRoutes.ts');
  assert.match(wrapper, /case "SEEK_RELATIVE":/);
  assert.match(wrapper, /case "SKIP_INTRO":/, 'wrapper trata os dois: externo pulava em dobro');
});

// ---------- Item 9: reserva com possível dublado ----------
test('item 9: extras de probe priorizam reserva desconhecida sobre recente legendado', () => {
  const hints = {
    srv_saimo_hls: hint(true, true, 2),
    srv_mixdrop: hint(true, false, 2),
    srv_vidara: hint(true, false, 2),
    srv_lulu: hint(true, false, 2),
  };
  const probed = client.startup.startupProbeKeys(
    ['srv_saimo_hls', 'srv_mixdrop', 'srv_vidara', 'srv_lulu'],
    ['srv_vip', 'srv_watchplay'],
    hints,
  );
  assert.deepEqual(probed, ['srv_saimo_hls', 'srv_mixdrop', 'srv_vip', 'srv_watchplay']);
});

test('item 9: helper só bloqueia legendado por reserva sondável sem health/ausência', () => {
  const { unprobedPossibleDubbedReserveKeys } = client.startup;
  const hints = {
    srv_lulu: hint(true, false, 2),
    srv_watchplay: hint(false, false, 1),
    srv_vidara: hint(false, false, 2),
  };
  assert.deepEqual(
    unprobedPossibleDubbedReserveKeys(
      'srv_lulu',
      ['srv_vip', 'srv_watchplay', 'srv_vidara', 'srv_anidigital'],
      hints,
      { srv_anidigital: { state: 'unknown', checkedAt: Date.now(), reason: 'x' } },
    ),
    ['srv_vip'],
    'ausente confirmado, legendado conhecido e já sondado não bloqueiam',
  );
  assert.deepEqual(
    unprobedPossibleDubbedReserveKeys('srv_vip', ['srv_watchplay'], hints, {}),
    [],
    'selecionado não-legendado não bloqueia',
  );
});

test('item 9: legendado listado sonda reserva fora do orçamento e dublado da reserva vence', async () => {
  const keys = ['srv_saimo_hls', 'srv_mixdrop', 'srv_vidara', 'srv_lulu', 'srv_vip', 'srv_anidigital', 'srv_watchplay'];
  const hints = {
    srv_saimo_hls: hint(true, true, 2),
    srv_mixdrop: hint(true, false, 2),
    srv_vidara: hint(true, false, 2),
    srv_lulu: hint(true, false, 2),
  };
  const { plan, probed } = await prepare(tvInput(keys), hints, {
    srv_saimo_hls: { state: 'available', audio: 'leg' },
    srv_mixdrop: { state: 'unavailable' },
    srv_vip: { state: 'unavailable' },
    srv_anidigital: { state: 'unavailable' },
    srv_watchplay: { state: 'available', audio: 'dub' },
  });
  assert.ok(probed.includes('srv_watchplay'), 'reserva fora da 1ª rodada foi sondada antes do legendado abrir');
  assert.equal(plan.selected, 'srv_watchplay', 'dublado da reserva vence legendado listado');
  assert.ok(plan.candidates.includes('srv_saimo_hls'), 'legendado segue na cascata como último recurso');
});

test('item 9: reserva ausente/legendada libera o legendado e não vira fantasma no seletor', async () => {
  const keys = ['srv_saimo_hls', 'srv_vip', 'srv_watchplay'];
  const hints = { srv_saimo_hls: hint(true, true, 2) };
  const { plan, probed, health } = await prepare(tvInput(keys), hints, {
    srv_saimo_hls: { state: 'available', audio: 'leg' },
    srv_vip: { state: 'unavailable' },
    srv_watchplay: { state: 'available', audio: 'leg' },
  });
  assert.deepEqual(new Set(probed), new Set(keys), 'toda reserva possível foi sondada');
  assert.equal(plan.selected, 'srv_saimo_hls', 'listado legendado vence reserva legendada');
  assert.ok(plan.candidates.includes('srv_watchplay'), 'reserva legendada provada entra na cascata');
  assert.ok(!plan.candidates.includes('srv_vip'), 'ausência confirmada fora da cascata');

  const servers = keys.map((key) => ({ key, label: key }));
  const visible = client.integration.filterServersWithContent(servers, plan.selected, hints, health)
    .map((s) => s.key);
  assert.deepEqual(new Set(visible), new Set(['srv_saimo_hls', 'srv_watchplay']),
    'seletor mostra fonte real provada e esconde ausência confirmada');
});

test('item 9: reserva inconclusiva aparece marcada e tenta antes do legendado', async () => {
  const keys = ['srv_saimo_hls', 'srv_vip'];
  const hints = { srv_saimo_hls: hint(true, true, 2) };
  const { plan, health } = await prepare(tvInput(keys), hints, {
    srv_saimo_hls: { state: 'available', audio: 'leg' },
    srv_vip: { state: 'unknown' },
  });
  assert.equal(plan.selected, 'srv_vip', 'possível dublado inconclusivo não desce pro legendado');
  assert.deepEqual(plan.candidates, ['srv_vip', 'srv_saimo_hls']);
  // Como não-ativo no seletor, inconclusivo aparece marcado; como ativo
  // em reprodução, a evidência vira confirmed (regra existente do seletor).
  const visible = client.integration.filterServersWithContent(
    keys.map((key) => ({ key, label: key })), 'srv_saimo_hls', hints, health,
  );
  assert.match(visible.find((s) => s.key === 'srv_vip').badge || '', /Não confirmado/);
  assert.equal(visible.find((s) => s.key === 'srv_vip').contentEvidence, 'inconclusive');
});

test('item 9: Saimo/MixDrop dublado morto só cai pra legendado após sondar a reserva', async () => {
  const keys = ['srv_mixdrop', 'srv_lulu', 'srv_vip'];
  const hints = {
    srv_mixdrop: hint(true, false, 0),
    srv_lulu: hint(true, false, 2),
  };
  const dead = await prepare(tvInput(keys), hints, {
    srv_mixdrop: { state: 'unavailable' },
    srv_vip: { state: 'unavailable' },
    srv_lulu: { state: 'available', audio: 'leg' },
  });
  assert.ok(dead.probed.includes('srv_vip'));
  assert.equal(dead.plan.selected, 'srv_lulu', 'dublado morto + reserva ausente = legendado sinalizado');

  const reserveUnknown = await prepare(tvInput(keys), hints, {
    srv_mixdrop: { state: 'unavailable' },
    srv_vip: { state: 'unknown' },
  });
  assert.equal(reserveUnknown.plan.selected, 'srv_vip', 'reserva inconclusiva antes do legendado');
  assert.ok(reserveUnknown.plan.candidates.includes('srv_lulu'));
});

test('item 9: manual legendado abre direto; continuidade legendada sonda a reserva', async () => {
  const keys = ['srv_saimo_hls', 'srv_vip'];
  const hints = { srv_saimo_hls: hint(true, true, 2) };
  const responses = {
    srv_saimo_hls: { state: 'available', audio: 'leg' },
    srv_vip: { wait: 30, state: 'available', audio: 'dub' },
  };
  const manual = await prepare(
    tvInput(keys, { preferred: 'srv_saimo_hls', userPreferred: true }), hints, responses,
  );
  assert.equal(manual.plan.selected, 'srv_saimo_hls', 'troca manual legendada respeitada (M5)');
  assert.equal(manual.probed.filter((k) => k === 'srv_vip').length, 1, 'sem rodada extra atrás do manual');

  const continuity = await prepare(
    tvInput(keys, { preferred: 'srv_saimo_hls', userPreferred: true, preferenceStrength: 'continuity' }),
    hints, responses,
  );
  assert.equal(continuity.plan.selected, 'srv_vip', 'continuidade fraca perde pro dublado da reserva sondada');
});

test('item 9: BYSE quente legendado não abre pelo fast-path sem sondar a reserva', async () => {
  const keys = ['srv_byse', 'srv_vip'];
  const hints = { srv_byse: hint(true, true, 2) };
  const responses = {
    srv_byse: { state: 'available', audio: 'leg' },
    srv_vip: { wait: 10, state: 'available', audio: 'dub' },
  };
  const { plan, probed } = await prepare(tvInput(keys), hints, responses);
  assert.deepEqual(new Set(probed), new Set(keys), 'fast-path bloqueado: BYSE e reserva sondados');
  assert.equal(plan.selected, 'srv_vip');

  const manual = await prepare(
    tvInput(keys, { preferred: 'srv_byse', userPreferred: true }), hints, responses,
  );
  assert.equal(manual.plan.selected, 'srv_byse', 'manual explícito pro BYSE continua direto');
  assert.equal(manual.calls.length, 1, 'manual usa fast-path sem probe');
});

test('item 9 irmãos: filme e anime legendados também sondam a reserva', async () => {
  const movie = await prepare(
    { id: '12345', type: 'movie', season: 1, episode: 1, keys: ['srv_lulu', 'srv_vip'] },
    { srv_lulu: hint(true, false, 2) },
    {
      srv_lulu: { state: 'available', audio: 'leg' },
      srv_vip: { wait: 10, state: 'available', audio: 'dub' },
    },
  );
  assert.equal(movie.plan.selected, 'srv_vip');

  const anime = await prepare(
    tvInput(['srv_anidigital', 'srv_vip']),
    { srv_anidigital: hint(true, true, 2) },
    {
      srv_anidigital: { state: 'available', audio: 'leg' },
      srv_vip: { wait: 10, state: 'available', audio: 'dub' },
    },
  );
  assert.equal(anime.plan.selected, 'srv_vip');
});

// ---------- Item 10: listado vence reserva com warm=false ----------
test('item 10: listado warm=false inconclusivo vence reserva available no mesmo áudio', () => {
  const { orderStartupCandidates, fallbackEligibleServerKeys } = client.startup;
  const now = Date.now();
  const hints = { srv_mixdrop: hint(true, false, 0) };
  const health = {
    srv_mixdrop: { state: 'unknown', checkedAt: now, reason: 'x' },
    srv_vidara: { state: 'available', checkedAt: now, reason: 'x', audio: 'dub' },
  };
  assert.deepEqual(
    orderStartupCandidates(['srv_vidara', 'srv_mixdrop'], health, hints),
    ['srv_mixdrop', 'srv_vidara'],
    'warm=false de produção não anula listado vence reserva',
  );
  // Irmãos warm=false de produção: StreamTape/VIP/Watch listados idem.
  for (const key of ['srv_streamtape', 'srv_vip', 'srv_watchplay', 'srv_lulu']) {
    assert.deepEqual(
      orderStartupCandidates(['srv_vidara', key], {
        [key]: { state: 'unknown', checkedAt: now, reason: 'x' },
        srv_vidara: health.srv_vidara,
      }, { [key]: hint(true, false, 0) }),
      [key, 'srv_vidara'],
      `${key} listado warm=false vence reserva`,
    );
  }
  // BYSE frio explícito continua rebaixado; BYSE quente listado vence.
  assert.deepEqual(
    orderStartupCandidates(['srv_byse', 'srv_vidara'], {
      srv_byse: { state: 'unknown', checkedAt: now, reason: 'x' },
      srv_vidara: health.srv_vidara,
    }, { srv_byse: hint(true, false, 0) }),
    ['srv_vidara', 'srv_byse'],
    'BYSE frio segue atrás de reserva available',
  );
  assert.deepEqual(
    orderStartupCandidates(['srv_vidara', 'srv_byse'], {
      srv_byse: { state: 'unknown', checkedAt: now, reason: 'x' },
      srv_vidara: health.srv_vidara,
    }, { srv_byse: hint(true, true, 0) }),
    ['srv_byse', 'srv_vidara'],
  );
  // Fantasma não ressuscita: listed=false fora dos elegíveis.
  const ghostHints = { srv_mixdrop: hint(false, false, 0) };
  assert.deepEqual(
    fallbackEligibleServerKeys(['srv_mixdrop', 'srv_vidara'], ghostHints, health),
    ['srv_vidara'],
  );
  assert.deepEqual(
    orderStartupCandidates(['srv_mixdrop', 'srv_vidara'], health, ghostHints),
    ['srv_vidara', 'srv_mixdrop'],
  );
});

test('item 10: abertura seleciona listado warm=false, reserva available fica na cascata', async () => {
  const { plan } = await prepare(
    tvInput(['srv_mixdrop', 'srv_vidara']),
    { srv_mixdrop: hint(true, false, 0) },
    {
      srv_mixdrop: { wait: 10, state: 'unknown' },
      srv_vidara: { state: 'available', audio: 'dub' },
    },
  );
  assert.equal(plan.selected, 'srv_mixdrop');
  assert.deepEqual(plan.candidates, ['srv_mixdrop', 'srv_vidara']);
});

// ---------- Item 14: BYSE único ausente ----------
test('item 14: BYSE único com ausência confirmada erra rápido, sem abrir nem sondar', async () => {
  const { plan, calls } = await prepare(
    tvInput(['srv_byse']),
    { srv_byse: hint(false, false, 2) },
    {},
  );
  assert.equal(plan.selected, undefined, 'ausente confirmado não abre (sem capa de 45s)');
  assert.deepEqual(plan.candidates, []);
  assert.equal(calls.length, 1, 'só candidates: nenhum probe/iframe atrás de ausência');
});

test('item 14: BYSE único listado/inconclusivo mantém fast-path e teto solo', async () => {
  const listed = await prepare(
    tvInput(['srv_byse']),
    { srv_byse: hint(true, false, 0) },
    {},
  );
  assert.equal(listed.plan.selected, 'srv_byse');
  assert.equal(listed.calls.length, 1);
  assert.equal(client.startup.startupMediaLimit('srv_byse', false, false), 45000,
    'solo legítimo mantém orçamento frio');

  const inconclusive = await prepare(tvInput(['srv_byse']), {}, {});
  assert.equal(inconclusive.plan.selected, 'srv_byse', 'sem prova de ausência não vira ausência');
});

test('item 14: BYSE quente com listed=false resolve no probe, não no fast-path', async () => {
  const proven = await prepare(
    tvInput(['srv_byse']),
    { srv_byse: hint(false, true, 0) },
    { srv_byse: { state: 'available', audio: 'dub' } },
  );
  assert.equal(proven.plan.selected, 'srv_byse', 'probe available vence listed=false com prova');
  assert.deepEqual(proven.probed, ['srv_byse']);

  const absent = await prepare(
    tvInput(['srv_byse']),
    { srv_byse: hint(false, true, 0) },
    { srv_byse: { state: 'unavailable' } },
  );
  assert.equal(absent.plan.selected, undefined);
  assert.deepEqual(absent.plan.candidates, []);
});

test('item 14 irmão: BYSE ausente com alternativa não entra na cascata', async () => {
  const { plan, probed } = await prepare(
    tvInput(['srv_byse', 'srv_saimo_hls']),
    {
      srv_byse: hint(false, false, 2),
      srv_saimo_hls: hint(true, true, 0),
    },
    { srv_saimo_hls: { state: 'available', audio: 'dub' } },
  );
  assert.equal(plan.selected, 'srv_saimo_hls');
  assert.ok(!plan.candidates.includes('srv_byse'));
  assert.ok(!probed.includes('srv_byse'));
});

// ---------- Item 40: tag de áudio sem prova ----------
test('item 40: português genérico/pt/pt-PT não vira tag dublado PT-BR', () => {
  const { classifyVipLang, watchAudioFromHtml } = server;
  for (const label of ['Português', 'pt', 'pt-PT', 'Português (Portugal)', 'Dublado pt-PT', 'Portuguese']) {
    assert.equal(classifyVipLang(label), 'unknown', `${label} sem prova de PT-BR`);
  }
  assert.equal(classifyVipLang('Português brasileiro'), 'dub');
  assert.equal(classifyVipLang('PT-BR'), 'dub');
  assert.equal(classifyVipLang('Dublado'), 'dub');
  assert.equal(classifyVipLang('PT-BR legendado'), 'leg', 'legenda PT-BR não é dublagem');
  assert.equal(classifyVipLang('Dublado/Legendado'), 'dub', 'dual tem dublado disponível');
  assert.equal(classifyVipLang('LEG'), 'leg');
  assert.equal(classifyVipLang('EN'), 'leg');
  assert.equal(classifyVipLang(''), 'unknown');

  assert.equal(watchAudioFromHtml('MyPlayerAudio="Português"'), 'unknown');
  assert.equal(watchAudioFromHtml('MyPlayerAudio="pt-PT"'), 'unknown');
  assert.equal(watchAudioFromHtml('MyPlayerAudio="Dublado"'), 'dub');
  assert.equal(watchAudioFromHtml('MyPlayerAudio="Legendado"'), 'leg');
  assert.equal(watchAudioFromHtml('<html>sem marcador</html>'), 'unknown');
});

test('item 40: escolha Watch/VIP prefere dublado provado, português genérico sem tag', () => {
  const { selectWatchPlayerChoice, selectPlayerflixOptions } = server;
  assert.equal(
    selectWatchPlayerChoice([
      { href: '/pt-pt', text: 'Português (Portugal)' },
      { href: '/dub', text: 'Dublado' },
    ]),
    '/dub',
    'português genérico antes na lista não vence dublado provado',
  );
  assert.equal(selectWatchPlayerChoice([{ href: '/pt', text: 'Português' }]), '/pt');
  assert.equal(selectWatchPlayerChoice([{ href: '/leg', text: 'Legendado português' }]), null);

  const ordered = selectPlayerflixOptions([
    { embed: 'https://example.org/pt', lang: 'pt' },
    { embed: 'https://example.org/dub', lang: 'PT-BR' },
    { embed: 'https://example.org/leg', lang: 'LEG' },
  ]);
  assert.deepEqual(
    ordered.map((o) => o.embed),
    ['https://example.org/dub', 'https://example.org/pt', 'https://example.org/leg'],
    'dublado provado > português desconhecido > legendado',
  );
});

test('item 40: badge AnimesDigital não afirma áudio sem prova do episódio', () => {
  const anime = client.servers.buildPlayerServers(serverListOptions({ isAnimeMedia: true }));
  const anidigital = anime.find((s) => s.key === 'srv_anidigital');
  assert.doesNotMatch(anidigital.badge || '', /dublado|legendado/i);
  assert.equal(client.servers.serverBadgeForAudio(anidigital.badge, 'unknown'), 'Anime FHD');
  assert.match(client.servers.serverBadgeForAudio(anidigital.badge, 'dub'), /Dublado PT-BR/);
  assert.match(client.servers.serverBadgeForAudio(anidigital.badge, 'leg'), /Legendado/);
});
