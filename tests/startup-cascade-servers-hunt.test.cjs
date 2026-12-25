/**
 * Frente STARTUP/CASCATA/SERVIDORES (caçada 2026-12-15): A1/A2/M1/M2/M5/
 * M6/M7/B1-B4. Fixtures determinísticas, sem rede.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
let esbuild = null;
try { esbuild = require('esbuild'); } catch { /* sem node_modules: loader de tipos do Node abaixo */ }
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let client, server;
before(async () => {
  if (!esbuild) {
    // Fallback sem dependências: strip de tipos do Node 24 + resolução
    // de imports relativos sem extensão (.ts/.tsx).
    const { pathToFileURL, fileURLToPath } = require('node:url');
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier.startsWith('.') || specifier.startsWith('/')) {
          const base = specifier.startsWith('/')
            ? specifier
            : path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
          for (const candidate of [base, base + '.ts', base + '.tsx', path.join(base, 'index.ts')]) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
              return { url: pathToFileURL(candidate).href, shortCircuit: true };
            }
          }
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url.endsWith('.ts') || url.endsWith('.tsx')) {
          const source = fs.readFileSync(fileURLToPath(url), 'utf8')
            .replace(/import\.meta\.env/g, '({})');
          return { format: 'module', source: Module.stripTypeScriptTypes(source), shortCircuit: true };
        }
        return nextLoad(url, context);
      },
    });
    const imp = (rel) => import(pathToFileURL(path.join(root, rel)).href);
    client = {
      startup: await imp('src/services/playbackStartup.ts'),
      health: await imp('src/services/playbackHealth.ts'),
      integration: await imp('src/utils/playerIntegration.ts'),
      encontrei: await imp('src/services/encontreiCatalog.ts'),
      servers: await imp('src/services/playerServers.ts'),
    };
    server = Object.assign({},
      await imp('server/services/playbackHealth.ts'),
      await imp('server/services/catalogueSources.ts'),
      await imp('server/services/playbackChecks.ts'),
    );
    return;
  }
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
    import * as health from './src/services/playbackHealth';
    import * as integration from './src/utils/playerIntegration';
    import * as encontrei from './src/services/encontreiCatalog';
    import * as servers from './src/services/playerServers';
    export { startup, health, integration, encontrei, servers };
  `, 'virtual-startup-cascade-client.cjs');
  server = await compile(`
    export * from './server/services/playbackHealth';
    export * from './server/services/catalogueSources';
    export * from './server/services/playbackChecks';
  `, 'virtual-startup-cascade-server.cjs');
});

// ---------- A1: áudio provado, nunca dub fixo ----------
test('A1: classifyVipLang/watch/vip html só afirmam dub com prova', () => {
  assert.equal(server.classifyVipLang('PT-BR'), 'dub');
  assert.equal(server.classifyVipLang('Dublado'), 'dub');
  assert.equal(server.classifyVipLang('LEG'), 'leg');
  assert.equal(server.classifyVipLang('EN'), 'leg');
  assert.equal(server.classifyVipLang(''), 'unknown');
  assert.equal(server.classifyVipLang(undefined), 'unknown');
  assert.equal(server.watchAudioFromHtml('MyPlayerAudio="Legendado"'), 'leg');
  assert.equal(server.watchAudioFromHtml("MyPlayerAudio='Dublado'"), 'dub');
  assert.equal(server.watchAudioFromHtml('<html>sem marcador</html>'), 'unknown');
  assert.equal(server.vipAudioFromHtml('var vipAudio = "leg";'), 'leg');
  assert.equal(server.vipAudioFromHtml('var hlsUrl = "x";'), 'unknown');
});

test('A1: escolha Watch sem dublado explícito não desce pra legendado', () => {
  const opts = [
    { href: '/leg', text: 'Legendado HD' },
    { href: '/dub', text: 'Dublado HD' },
  ];
  assert.equal(server.selectWatchPlayerChoice(opts), '/dub');
  assert.equal(server.selectWatchPlayerChoice([{ href: '/leg', text: 'Legendado' }]), null);
  assert.equal(server.selectWatchPlayerChoice([{ href: '/a', text: 'Opção 1 HD' }]), '/a');
  const route = read('server/routes/watchplayerRoutes.ts');
  // Filtro repetido pós-escolha (2 chamadas ao sender de legendado).
  assert.ok((route.match(/sendLegendadoUnavailable\(\)/g) || []).length >= 3);
  assert.match(route, /A1: repete o filtro de idioma na página pós-escolha/);
  const healthRoute = read('server/routes/playbackHealth.ts');
  assert.doesNotMatch(healthRoute, /audio: 'dub' as const/, 'health Watch/VIP sem dub fixo');
  assert.match(read('server/routes/myembedRoutes.ts'), /var vipAudio = "\$\{classifyVipLang\(vipOption\.lang\)\}"/);
});

test('A1: badge derivado da evidência, sem prova não afirma dublado', () => {
  const { serverBadgeForAudio } = client.servers;
  assert.equal(serverBadgeForAudio('VIP Player HD • Sem Anúncios', 'leg'),
    'VIP Player HD • Sem Anúncios • Áudio Legendado');
  assert.equal(serverBadgeForAudio('VIP Player HD • Sem Anúncios', 'unknown'),
    'VIP Player HD • Sem Anúncios');
  assert.equal(serverBadgeForAudio('WatchPlayer Oficial • Dublado em Português (Brasil)', 'unknown'),
    'WatchPlayer Oficial');
  assert.match(serverBadgeForAudio('Vidara 1080p • Sem Anúncios', 'dub'), /Dublado PT-BR/);
  assert.doesNotMatch(read('src/services/playerServers.ts'), /badge:.*Dublado PT-BR/);
  assert.doesNotMatch(read('src/components/player/AudioSubtitleModal.tsx'), /serverBadgeForAudio/, 'seletor só nome + áudio curto, sem badge descritivo');
});

// ---------- A2: miss de índice != ausência confirmada ----------
test('A2: discovery vazia nunca emite listed=false (estreia Harry Potter)', () => {
  const route = read('server/routes/playbackHealth.ts');
  assert.doesNotMatch(route, /discoveryNegativeSettled/, 'vazio de discovery não é ausência definitiva');
  assert.match(route, /trioMissing/);
  assert.match(route, /if\(name&&\(forceRefresh\|\|trioMissing\|\|preferredByse\)\)/,
    'discovery dispara mesmo com outro servidor listado');
  assert.match(route, /if\(!hasAnyListed&&entry\)/, 'espera só sem nenhum listado (T7E25)');
  assert.match(route, /return\[key,\{warm:false\}\]/, 'miss de índice = hint inconclusivo sem listed');
  // Cliente: hint sem listed é unprobed (expansão sonda), listed=false é absent.
  const ev = client.integration.serverContentEvidence;
  assert.equal(ev('srv_byse', { srv_byse: { warm: false } }, {}), 'unprobed');
  assert.equal(ev('srv_byse', { srv_byse: { listed: false } }, {}), 'absent');
  assert.equal(ev('srv_mixdrop', { srv_mixdrop: { warm: false } }, { srv_mixdrop: { state: 'unknown', checkedAt: Date.now() } }), 'inconclusive');
});

// ---------- M1: rodadas de probe ----------
test('M1: nextStartupProbeRound respeita rodada, teto, absent e família', () => {
  const { nextStartupProbeRound, MAX_STARTUP_PROBES } = client.startup;
  const keys = ['srv_byse', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_mixdrop', 'srv_streamtape', 'srv_vip', 'srv_watchplay'];
  const hints = { srv_byse: { listed: false, warm: false } };
  const round = nextStartupProbeRound(keys, new Set(['srv_mixdrop']), hints, {});
  assert.deepEqual(round, ['srv_saimo_hls', 'srv_streamtape', 'srv_vip', 'srv_watchplay']);
  assert.deepEqual(nextStartupProbeRound(keys, new Set(), {}, {}, 2), ['srv_saimo_hls', 'srv_mixdrop']);
  assert.deepEqual(nextStartupProbeRound(keys, new Set(keys), {}, {}), []);
  assert.equal(MAX_STARTUP_PROBES, 12);
});

test('M1: prepare sonda rodadas até selecionar a reserva atrás de 4 indisponíveis', async () => {
  // Cenário da expansão do modal: restantes sem hint listado; os 4
  // primeiros probes voltam indisponíveis e a reserva (Watch) só entra
  // na rodada seguinte.
  const identity = 'tv:1:1:1';
  const probedKeys = [];
  const fetcher = async (raw) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) return Response.json({ identity, servers: {} });
    const key = url.searchParams.get('servers');
    probedKeys.push(key);
    const state = key === 'srv_watchplay' ? 'available' : 'unavailable';
    return Response.json({ identity, servers: { [key]: { state, checkedAt: Date.now(), reason: 'fixture', audio: 'dub' } } });
  };
  const plan = await client.startup.preparePlaybackStartup(
    { id: '1', type: 'tv', season: 1, episode: 1, keys: ['srv_mixdrop', 'srv_streamtape', 'srv_vip', 'srv_vidara', 'srv_lulu', 'srv_watchplay'] },
    new AbortController().signal, () => {}, fetcher,
  );
  assert.equal(plan.selected, 'srv_watchplay', 'reserva sondada em rodada seguinte seleciona');
  assert.ok(probedKeys.includes('srv_watchplay'));
  assert.ok(probedKeys.length > 4 && probedKeys.length <= client.startup.MAX_STARTUP_PROBES);
});

// ---------- M2: health expirado ----------
test('M2: health expirado vira inconclusivo re-sondável no seletor/cascata', () => {
  const now = Date.now();
  const old = now - 10 * 60 * 1000;
  const ev = client.integration.serverContentEvidence;
  assert.equal(ev('srv_vip', {}, { srv_vip: { state: 'available', checkedAt: old } }, now), 'inconclusive');
  assert.equal(ev('srv_vip', {}, { srv_vip: { state: 'unavailable', checkedAt: old } }, now), 'inconclusive');
  assert.equal(ev('srv_vip', { srv_vip: { listed: true } }, { srv_vip: { state: 'available', checkedAt: old } }, now), 'confirmed');
  assert.equal(ev('srv_vip', {}, { srv_vip: { state: 'available', checkedAt: now } }, now), 'confirmed');
  const normalized = client.health.normalizePlaybackHealth({
    srv_vip: { state: 'available', checkedAt: old, reason: 'media_verified', audio: 'dub' },
  }, now);
  assert.deepEqual(normalized.srv_vip, { state: 'unknown', checkedAt: old, reason: 'expired' });
  // nextStartupKey não trata unavailable expirado como absent eterno.
  const next = client.startup.nextStartupKey(
    ['srv_vip'], new Set(), { srv_vip: { state: 'unavailable', checkedAt: old } },
    { srv_vip: { listed: true, warm: true } },
  );
  assert.equal(next, 'srv_vip');
  // orderStartupCandidates: available expirado não conta como provado
  // (dublado fresco available vence o expirado no mesmo grupo).
  const ordered = client.startup.orderStartupCandidates(
    ['srv_vip', 'srv_mixdrop'],
    { srv_vip: { state: 'available', checkedAt: old, audio: 'dub' }, srv_mixdrop: { state: 'available', checkedAt: now, audio: 'dub' } },
    {},
  );
  assert.equal(ordered[0], 'srv_mixdrop');
});

// ---------- M5: continuidade fraca ----------
test('M5: continuidade legendada perde pra dublado; manual legendado é respeitado', async () => {
  const identity = 'tv:2:1:2';
  const hints = {
    srv_saimo_mp4: { listed: true, warm: true, audioPriority: 2 },
    srv_mixdrop: { listed: true, warm: true, audioPriority: 0 },
  };
  const fetcher = async (raw) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) return Response.json({ identity, servers: hints });
    const key = url.searchParams.get('servers');
    return Response.json({ identity, servers: { [key]: { state: 'available', checkedAt: Date.now(), reason: 'fixture' } } });
  };
  const base = { id: '2', type: 'tv', season: 1, episode: 2, keys: ['srv_saimo_mp4', 'srv_mixdrop'], preferred: 'srv_saimo_mp4' };
  const continuity = await client.startup.preparePlaybackStartup(
    { ...base, userPreferred: true, preferenceStrength: 'continuity' },
    new AbortController().signal, () => {}, fetcher,
  );
  assert.equal(continuity.selected, 'srv_mixdrop', 'dublado confirmado vence leg de continuidade');
  const weak = await client.startup.preparePlaybackStartup(
    { ...base, userPreferred: false },
    new AbortController().signal, () => {}, fetcher,
  );
  assert.equal(weak.selected, 'srv_mixdrop');
  const manual = await client.startup.preparePlaybackStartup(
    { ...base, userPreferred: true, preferenceStrength: 'explicit' },
    new AbortController().signal, () => {}, fetcher,
  );
  assert.equal(manual.selected, 'srv_saimo_mp4', 'manual legendado respeitado');
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.doesNotMatch(nav, /prepareStartup\((season|newSeason),[^)]*false,true\)/,
    'navegação de episódio não marca continuidade como escolha explícita');
});

// ---------- M6: monitor só verde com mídia provada ----------
test('M6: cards lookup provam via playback-health; sem prova NAO_CONFIRMADO', () => {
  const admin = read('server/routes/adminOps.ts');
  assert.match(admin, /lookupCandidate && proofState === "available"/);
  // Contrato 2026-12-16: transitório/429 no lookup também é unproven
  // (NAO_CONFIRMADO), nunca SEM_FONTE — título que o provedor tem não
  // pode pintar ausência por falha de extração.
  assert.match(admin, /const unproven = \(httpOk && lookup\?\.available === true && !online\) \|\| transientLookup/);
  assert.match(admin, /const semFonte = httpOk && lookup\?\.available === false && !transientLookup/);
  assert.match(admin, /health: \{ id: 278, type: "movie"/);
  assert.match(admin, /health: \{ id: 37854, type: "tv", name: "One Piece", s: 1, e: 324 \}/);
  assert.match(admin, /health: \{ id: 336108, type: "tv", name: "Rauls", s: 1, e: 1 \}/);
});

// ---------- M7: cache encontrei ----------
test('M7: TTL negativo/positivo e chave com presença de nome', async () => {
  const enc = client.encontrei;
  assert.equal(enc.ENCONTREI_NEGATIVE_TTL_MS, 60000);
  assert.ok(enc.ENCONTREI_POSITIVE_TTL_MS > enc.ENCONTREI_NEGATIVE_TTL_MS);
  assert.notEqual(enc.encontreiCacheKey('tv:1:1:1', 'Nome'), enc.encontreiCacheKey('tv:1:1:1'));
  assert.equal(enc.encontreiCacheTtlMs({ mixdrop: null, streamtape: null }), 60000);
  assert.equal(enc.encontreiCacheTtlMs({ mixdrop: 'abc' }), enc.ENCONTREI_POSITIVE_TTL_MS);

  const nativeFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return Response.json({ mixdrop: null, streamtape: null, audio: 'Dublado' });
  };
  try {
    await enc.findEpisode(424242, 1, 1, false);
    await enc.findEpisode(424242, 1, 1, false);
    assert.equal(calls, 1, 'negativo cacheado dentro do TTL');
    await enc.findEpisode(424242, 1, 1, false, 'Nome do Título');
    assert.equal(calls, 2, 'lookup com nome não usa negativo sem nome');
    await enc.findEpisode(424242, 1, 1, true, 'Nome do Título');
    assert.equal(calls, 3, 'refresh fura o cache');
  } finally { global.fetch = nativeFetch; }
});

// ---------- B1: VIP E1 e presença Streamberry ----------
test('B1: hint VIP de temporada só lista E1; presença sem stream não dura 6h', async () => {
  const nativeFetch = global.fetch;
  global.fetch = async (url) => {
    if (String(url).includes('/api/myembed-stream')) {
      return new Response('var hlsUrl = "https://cdn.example/master.m3u8"; var vipAudio = "dub";');
    }
    return new Response('Not Found', { status: 404 });
  };
  try {
    assert.equal(await server.checkVipSeason(990777, 1), true);
  } finally { global.fetch = nativeFetch; }
  const e1 = server.getPlaybackCataloguePresence(990777, 1, 1);
  assert.equal(e1.srv_vip?.listed, true, 'E1 provado lista');
  const e2 = server.getPlaybackCataloguePresence(990777, 1, 2);
  assert.equal(e2.srv_vip, undefined, 'E2 não herda hint de temporada');
  assert.doesNotMatch(read('server/services/catalogueSources.ts'), /ttlMs: 6 \* 60 \* 60 \* 1000/);
});

// ---------- B2/B3 ----------
test('B2: Streamberry unknown não vira leg no health', () => {
  const route = read('server/routes/playbackHealth.ts');
  assert.match(route, /lookup\.audio === 'leg' && !lookup\.audioUnknown \? 'leg' : 'unknown'/);
  const resolver = read('server/services/streamberryResolver.ts');
  assert.match(resolver, /audio: "dub" \| "leg" \| "unknown"/);
  assert.match(resolver, /audio: winner\.cand\.audio,/);
});

test('B3: timeout não cacheia e budget é por provedor', async () => {
  assert.equal(server.playbackHealthBudgetMs('srv_vidara'), 14000);
  assert.equal(server.playbackHealthBudgetMs('srv_lulu'), 14000);
  assert.ok(server.playbackHealthBudgetMs('srv_mixdrop') > 7000);
  assert.equal(server.shouldCachePlaybackHealth({ state: 'unknown', reason: 'timeout' }), false);
  assert.equal(server.shouldCachePlaybackHealth({ state: 'available', reason: 'media_verified' }), true);
  const check = server.createPlaybackHealthCache({ timeoutMs: 20 });
  let probes = 0;
  const slow = () => new Promise((resolve) => { probes++; setTimeout(() => resolve({ state: 'available', reason: 'media_verified' }), 60); });
  const first = await check('k', slow);
  assert.equal(first.reason, 'timeout');
  const second = await check('k', async () => { probes++; return { state: 'available', reason: 'media_verified' }; });
  assert.equal(second.state, 'available', 'timeout não ficou cacheado');
  assert.equal(probes, 2);
  const third = await check('k', async () => { probes++; return { state: 'unknown', reason: 'network' }; });
  assert.equal(third.state, 'available', 'available segue cacheado');
  assert.equal(probes, 2);
});

// ---------- B4 ----------
test('B4: hook distingue snapshot confirmado de nunca-chegou', () => {
  const hook = read('src/hooks/useSubscription.ts');
  assert.match(hook, /export type SubscriptionAccessState = 'pending' \| 'confirmed' \| 'unverified'/);
  assert.match(hook, /if \(!snapshotReceivedRef\) setAccessState\('unverified'\)/);
  assert.match(hook, /return \{ isPremium, trial, isPlus, isVitalicio, loading, accessState, snapshotReceived \}/);
});

test('guest watch party: troca de servidor desabilitada com explicação, lista intacta', () => {
  const modal = read('src/components/player/AudioSubtitleModal.tsx');
  assert.match(modal, /const serverChangeDisabled = watchPartyGuest \|\| !onServerChange/);
  assert.match(modal, /Você está como convidado — o anfitrião controla o servidor\./);
  assert.match(modal, /disabled=\{serverChangeDisabled\}/);
  assert.match(modal, /if \(!serverChangeDisabled\) onServerChange\?\.\(srv\.key\)/);
  assert.match(modal, /srv\.audio === 'dub' \? 'Dublado'/, 'áudio curto continua');
});
