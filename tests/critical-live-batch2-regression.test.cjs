/**
 * Regressão do lote TV ao vivo (batch 2): servidor duplicado, canal errado,
 * freeze/reconexão, probe/circuit-breaker, UX/estado, M3U/storage e DASH.
 * Hermético: fetch mockado, sem rede e sem streams reais.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');

async function loadModule(exportsFrom, file) {
  const stubPlugin = {
    name: 'stub-externals',
    setup(build) {
      build.onResolve({ filter: /firebase|@capacitor/ }, (args) => ({ path: args.path, namespace: 'stub' }));
      build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `
          export const doc = () => ({}); export const getDoc = async () => ({ exists: () => false });
          export const setDoc = async () => {}; export const onSnapshot = () => () => {};
          export const arrayUnion = (...v) => ({ __arrayUnion: v }); export const arrayRemove = (...v) => ({ __arrayRemove: v });
          export const deleteField = () => ({ __deleteField: true });
          export const db = {}; export const auth = {};
          export const Capacitor = { isNativePlatform: () => false };
        `,
        loader: 'js',
      }));
    },
  };
  const output = await esbuild.build({
    stdin: { contents: `export ${exportsFrom} from '${file}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    plugins: [stubPlugin],
  });
  const filename = path.join(root, `tests/virtual-batch2-${path.basename(file, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let data, storage, watcher, catalog, probe;
test.before(async () => {
  data = await loadModule(
    '{INITIAL_LIVE_CHANNELS, dedupeLiveServers, normalizeLiveSearchText, liveChannelMatchesSearch, mergeEditedLiveChannel, decideLiveFreezeRecovery, classifyDashError, embedProbeStatusFromResult}',
    './src/data/liveChannels'
  );
  storage = await loadModule(
    '{parseM3UPlaylist, stableImportedChannelId, sanitizeStoredLiveChannels}',
    './src/services/liveTvStorage'
  );
  watcher = await loadModule('{selectSaimoLiveHlsSource}', './server/services/saimoLiveTokenWatcher');
  catalog = await loadModule(
    '{findExternalChannel, isChannelNameContainmentMatch, validatePlaylistContent, isPlaylistStale, probeExternalFonteWithMeta, clearExternalCatalogCache}',
    './server/services/externalCatalog'
  );
  probe = await loadModule('{probeChannelServers}', './server/services/liveChannelProbe');
});

// 1. Servidor 2 nunca é o Servidor 1 disfarçado
test('selectSaimoLiveHlsSource: preserva índice original ou retorna null', () => {
  const sources = [
    { url: 'https://a.example.com/1.m3u8' },
    { url: 'https://b.example.com/2.m3u8' },
  ];
  assert.equal(watcher.selectSaimoLiveHlsSource(sources, 2).url, 'https://b.example.com/2.m3u8');
  assert.equal(watcher.selectSaimoLiveHlsSource([sources[0]], 2), null);
  assert.equal(watcher.selectSaimoLiveHlsSource([{ url: 'https://a.example.com/1.m3u8' }, { mpd_url: 'x' }], 2), null);
  assert.equal(watcher.selectSaimoLiveHlsSource(sources, 3), null);
});

test('dedupeLiveServers: remove idêntico, preserva proxy vs direto', () => {
  const out = data.dedupeLiveServers([
    { name: 'S1', url: 'https://a.example.com/x.m3u8', isProxy: true },
    { name: 'S2', url: 'https://a.example.com/x.m3u8', isProxy: true },
    { name: 'Direto', url: 'https://a.example.com/x.m3u8', isProxy: false },
    { name: 'Embed', url: 'https://a.example.com/x.m3u8', isProxy: false, isEmbed: true },
  ]);
  assert.equal(out.length, 3);
});

// 2. Canal errado
test('match externo: qualidade ignorada, número/região nunca divergem', () => {
  assert.equal(catalog.isChannelNameContainmentMatch('Premiere 2 HD', 'Premiere 2'), true);
  assert.equal(catalog.isChannelNameContainmentMatch('Premiere', 'Premiere 2'), false);
  assert.equal(catalog.isChannelNameContainmentMatch('SporTV', 'SporTV 2'), false);
  assert.equal(catalog.isChannelNameContainmentMatch('Globo', 'Globo SP'), false);
  assert.equal(catalog.isChannelNameContainmentMatch('Canal 1', 'Canal 10'), false);
  const channels = [
    { name: 'SporTV 2', fontes: [{ url: 'https://8.8.8.8/2.m3u8' }] },
    { name: 'SporTV', fontes: [{ url: 'https://8.8.8.8/1.m3u8' }] },
  ];
  assert.equal(catalog.findExternalChannel('sportv', channels).name, 'SporTV');
});

test('placeholders rotulados como substitutos', () => {
  const sub = data.INITIAL_LIVE_CHANNELS.filter((c) => c.substituteLabel);
  assert.ok(sub.length >= 5, 'canais substitutos rotulados');
  for (const c of sub) assert.match(c.currentProgram || '', /Substituto:/);
});

// 3/6. Freeze e DASH (decisões puras)
test('decideLiveFreezeRecovery: 1 reload, depois troca com backoff/teto', () => {
  const now = 100000;
  assert.equal(data.decideLiveFreezeRecovery({ reloadsUsed: 0, lastReloadAt: 0, now, hasAlternative: true }), 'reload');
  assert.equal(data.decideLiveFreezeRecovery({ reloadsUsed: 1, lastReloadAt: now - 5000, now, hasAlternative: true }), 'wait');
  assert.equal(data.decideLiveFreezeRecovery({ reloadsUsed: 1, lastReloadAt: now - 25000, now, hasAlternative: true }), 'switch');
  assert.equal(data.decideLiveFreezeRecovery({ reloadsUsed: 3, lastReloadAt: now - 999999, now, hasAlternative: false }), 'error');
});

test('classifyDashError: recuperável não troca; manifesto/token refetch', () => {
  assert.deepEqual(data.classifyDashError({ severity: 1, category: 1, code: 1001, data: ['', 503] }), { critical: false, manifestOrToken: false, drm: false, codecUnsupported: false });
  assert.deepEqual(data.classifyDashError({ severity: 2, category: 4, code: 4002 }), { critical: true, manifestOrToken: true, drm: false, codecUnsupported: false });
  assert.deepEqual(data.classifyDashError({ severity: 2, category: 1, code: 1001, data: ['', 403] }), { critical: true, manifestOrToken: true, drm: false, codecUnsupported: false });
});

test('embedProbeStatusFromResult: falha do probe é unknown, não dead', () => {
  assert.equal(data.embedProbeStatusFromResult(false, { alive: false }), 'unknown');
  assert.equal(data.embedProbeStatusFromResult(true, null), 'unknown');
  assert.equal(data.embedProbeStatusFromResult(true, { alive: false }), 'dead');
  assert.equal(data.embedProbeStatusFromResult(true, { alive: true }), 'alive');
});

// 4. Probe
function mockFetch(routes) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    const route = routes[u];
    if (!route) return new Response('not found', { status: 404 });
    return typeof route === 'function' ? route() : route.clone ? route.clone() : route;
  };
  return { calls, restore: () => { global.fetch = original; } };
}
const playlist = (body) => new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
const tsSegment = () => new Response(new Uint8Array([0x47, 0x40, 0x11, 0x10, 0, 0, 0, 0]), { status: 200 });

test('validatePlaylistContent: segmentos recentes, chave e MAP', () => {
  const r = catalog.validatePlaylistContent([
    '#EXTM3U', '#EXT-X-MEDIA-SEQUENCE:100',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:6,', 'seg100.ts', '#EXTINF:6,', 'seg101.ts', '#EXTINF:6,', 'seg102.ts', '#EXTINF:6,', 'seg103.ts',
  ].join('\n'), 'https://93.184.216.34/live/p.m3u8');
  assert.equal(r.ok, true);
  assert.equal(r.keyUrl, 'https://93.184.216.34/live/key.bin');
  assert.equal(r.mapUrl, 'https://93.184.216.34/live/init.mp4');
  assert.deepEqual(r.recentUrls.map((u) => u.split('/').pop()), ['seg101.ts', 'seg102.ts', 'seg103.ts']);
});

test('isPlaylistStale: live edge antigo via PDT é stale; sem PDT não afirma', () => {
  const old = catalog.validatePlaylistContent(
    '#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:2020-01-01T00:00:00Z\n#EXTINF:6,\nseg.ts\n',
    'https://93.184.216.34/p.m3u8'
  );
  assert.equal(catalog.isPlaylistStale(old, Date.parse('2020-01-01T01:00:00Z')), true);
  const noPdt = catalog.validatePlaylistContent('#EXTM3U\n#EXTINF:6,\nseg.ts\n', 'https://93.184.216.34/p.m3u8');
  assert.equal(catalog.isPlaylistStale(noPdt, Date.now()), false);
});

test('probe: variante alternativa e segmento recente salvam; chave morta condena; cache marcado', async () => {
  catalog.clearExternalCatalogCache();
  const m = mockFetch({
    'https://93.184.216.34/master.m3u8': playlist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\ndead.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2\nalive.m3u8\n'),
    'https://93.184.216.34/dead.m3u8': playlist('#EXTM3U\n#EXTINF:6,\nmissing.ts\n'),
    'https://93.184.216.34/alive.m3u8': playlist('#EXTM3U\n#EXTINF:6,\nold.ts\n#EXTINF:6,\nrecent.ts\n'),
    'https://93.184.216.34/recent.ts': tsSegment(),
  });
  try {
    const first = await catalog.probeExternalFonteWithMeta('https://93.184.216.34/master.m3u8');
    assert.deepEqual(first, { ok: true, cached: false });
    const callsAfterFirst = m.calls.length;
    const second = await catalog.probeExternalFonteWithMeta('https://93.184.216.34/master.m3u8');
    assert.deepEqual(second, { ok: true, cached: true }, 'falha/sucesso cacheado não conta de novo no breaker');
    assert.equal(m.calls.length, callsAfterFirst);
  } finally { m.restore(); catalog.clearExternalCatalogCache(); }

  const m2 = mockFetch({
    'https://93.184.216.34/aes.m3u8': playlist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg.ts\n'),
    'https://93.184.216.34/seg.ts': tsSegment(),
    // key.bin ausente = 404
  });
  try {
    const r = await catalog.probeExternalFonteWithMeta('https://93.184.216.34/aes.m3u8');
    assert.equal(r.ok, false, 'playlist viva com chave 403/404 é falso vivo');
  } finally { m2.restore(); catalog.clearExternalCatalogCache(); }
});

test('sentinela sem probe: unknown, nunca online', async () => {
  const res = await probe.probeChannelServers(
    [{ url: 'https://a.example.com/e', isEmbed: true }],
    async () => { throw new Error('não deveria sondar embed'); }
  );
  assert.equal(res.online, false);
  assert.equal(res.unknown, true);
});

// 5. UX/estado
test('busca sem acento', () => {
  const ch = { name: 'Notícias Brasil', category: 'Notícias', description: 'Jornalismo ao vivo' };
  assert.equal(data.liveChannelMatchesSearch(ch, 'noticias'), true);
  assert.equal(data.liveChannelMatchesSearch(ch, 'jornalismo vivo'), true);
  assert.equal(data.liveChannelMatchesSearch(ch, 'esporte'), false);
});

test('mergeEditedLiveChannel: preserva fallbacks/embed/DASH e aceita rota interna', () => {
  const existing = {
    id: 'oficial', name: 'Canal', category: 'Esportes', logo: 'l', quality: 'HD',
    servers: [
      { name: 'S1', url: 'https://a.example.com/1.m3u8', isProxy: true },
      { name: 'Embed', url: 'https://embed.example.com/x', isProxy: false, isEmbed: true },
      { name: 'DASH', url: '/api/bolodechocolate?canal=x', isProxy: false },
    ],
  };
  const renamed = data.mergeEditedLiveChannel(existing, {
    id: 'oficial', name: 'Canal Novo', category: 'Esportes', quality: 'HD', logo: 'l2',
    streamUrl: 'https://a.example.com/1.m3u8',
  });
  assert.equal(renamed.servers.length, 3, 'editar nome não destrói servidores');
  const internal = data.mergeEditedLiveChannel(existing, {
    id: 'oficial', name: 'Canal', category: 'Esportes', quality: 'HD', logo: 'l',
    streamUrl: '/api/external-channel?name=Canal',
  });
  assert.equal(internal.servers[0].url, '/api/external-channel?name=Canal');
  assert.equal(internal.servers[0].isProxy, false);
  assert.equal(internal.servers.length, 3, 'fallbacks preservados');
});

test('M3U: EXTVLCOPT, URL relativa com base e ID estável', () => {
  const m3u = [
    '#EXTM3U',
    '#EXTINF:-1 tvg-logo="https://logo.example.com/a.png" group-title="Notícias",Canal Ação',
    '#EXTVLCOPT:http-referrer=https://ref.example.com/',
    '#EXTVLCOPT:http-user-agent=Agent/1.0',
    'live/canal.m3u8',
  ].join('\n');
  const a = storage.parseM3UPlaylist(m3u, 'https://base.example.com/lista/');
  const b = storage.parseM3UPlaylist(m3u, 'https://base.example.com/lista/');
  assert.equal(a.length, 1);
  assert.equal(a[0].servers[0].url, 'https://base.example.com/lista/live/canal.m3u8');
  assert.equal(a[0].servers[0].referer, 'https://ref.example.com/');
  assert.equal(a[0].servers[0].userAgent, 'Agent/1.0');
  assert.equal(a[0].id, b[0].id, 'reimportar não duplica favoritos');
  assert.equal(a[0].id, storage.stableImportedChannelId('Canal Ação', a[0].servers[0].url));
});

test('storage corrompido não quebra: itens inválidos descartados', () => {
  const out = storage.sanitizeStoredLiveChannels([
    null, 'lixo', { id: 1, name: 'x', servers: [] },
    { id: 'ok', name: 'OK', category: 'Inválida', servers: [{ url: 'https://a.example.com/x.m3u8' }, { url: 42 }, null] },
    { id: 'ok', name: 'Duplicado', servers: [{ url: 'https://a.example.com/y.m3u8' }] },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].category, 'Variedades');
  assert.equal(out[0].servers.length, 1);
  assert.deepEqual(storage.sanitizeStoredLiveChannels('não-array'), []);
});
