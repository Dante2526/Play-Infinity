/**
 * Item 2 — caches compartilhados entre workers (sem segredo):
 * sharedFileCache endurecido (0600, tombstoneTtlMs parametrizável,
 * throttle de sync, validação de leitura, dedup de delete), liveDiscovered
 * achatado título:provider consultado por MixDrop/StreamTape,
 * recordedPresence achatado título:servidor com tombstone no clear,
 * discovery só positiva assentada compartilhada e checks VIP/Watch
 * booleanos com TTL (inconclusivo nunca vira negativo).
 * Fetch sempre mockado — nenhum stream é acessado.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

let api;
const nativeFetch = global.fetch;
const root = path.resolve(__dirname, '..');

before(async () => {
  const output = await esbuild.build({
    stdin: {
      contents: [
        "export * from './server/services/sharedFileCache';",
        "export * from './server/services/catalogueSources';",
        "export * from './server/services/playbackChecks';",
        "export { clearStreamberryCache } from './server/services/streamberryResolver';",
      ].join('\n'),
      loader: 'ts', resolveDir: root,
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
  });
  const filename = path.join(root, 'tests/virtual-shared-caches-item2.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  api = compiled.exports;
});
after(() => { global.fetch = nativeFetch; });

test('sharedFileCache: arquivo 0600, formato v/at/exp e validação de leitura', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-shared-item2-'));
  try {
    const file = path.join(dir, 'cache.json');
    const now = Date.now();
    // Arquivo pré-existente largo (0644) com entradas boas e corrompidas.
    fs.writeFileSync(file, JSON.stringify({
      good: { v: { fileId: 'abc123' }, at: now, exp: now + 60000 },
      badShape: { v: { cookie: 'segredo' }, at: now, exp: now + 60000 },
      badAt: { v: { fileId: 'abc123' }, at: 'ontem', exp: now + 60000 },
      badExp: { v: { fileId: 'abc123' }, at: now, exp: 'nunca' },
      expired: { v: { fileId: 'abc123' }, at: now - 1000, exp: now - 1 },
      gone: { at: now, exp: now, del: now },
    }), { mode: 0o644 });
    const cache = api.createSharedFileCache({
      name: 'cache.json', filePath: file, enabled: true, syncThrottleMs: 0,
      validate: (v) => !!v && typeof v === 'object' && typeof v.fileId === 'string',
    });
    assert.deepEqual(cache.get('good'), { fileId: 'abc123' });
    assert.equal(cache.get('badShape'), undefined, 'forma inesperada não vira evidência');
    assert.equal(cache.get('badAt'), undefined);
    assert.equal(cache.get('badExp'), undefined);
    assert.equal(cache.get('expired'), undefined);
    assert.equal(cache.get('gone'), undefined, 'tombstone lido do disco apaga');
    cache.set('novo', { fileId: 'xyz789' }, now + 60000);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'arquivo compartilhado sempre 0600');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(raw.novo).sort(), ['at', 'exp', 'v'], 'formato novo preservado');
    assert.equal(raw.badShape, undefined, 'entrada inválida não é re-publicada');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sharedFileCache: throttle de sync, tombstoneTtlMs parametrizável e dedup de delete', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-shared-item2-'));
  try {
    const file = path.join(dir, 'cache.json');
    let now = 1000000;
    const opts = {
      name: 'cache.json', filePath: file, enabled: true,
      syncThrottleMs: 1000, tombstoneTtlMs: 60000, now: () => now,
    };
    const workerA = api.createSharedFileCache(opts);
    const workerB = api.createSharedFileCache(opts);
    const workerC = api.createSharedFileCache(opts);
    workerA.set('k', 'v', now + 3600000);
    assert.equal(workerB.get('k'), 'v');
    assert.equal(workerC.get('k'), 'v');
    workerA.delete('k');
    // Dentro do throttle, B ainda serve a cópia local (atraso máximo = throttle).
    assert.equal(workerB.get('k'), 'v', 'sync throttled não faz stat por get');
    now += 1001;
    assert.equal(workerB.get('k'), undefined, 'tombstone propaga após o throttle');
    // Dedup: delete repetido com tombstone fresco não regrava o arquivo.
    const beforeContent = fs.readFileSync(file, 'utf8');
    workerA.delete('k');
    assert.equal(fs.readFileSync(file, 'utf8'), beforeContent, 'delete repetido não escreve');
    // Tombstone longo (parametrizável): worker atrasado que nunca sincronizou
    // o delete não ressuscita a entrada ao persistir outra chave.
    now += 10000;
    workerC.set('outra', 'x', now + 3600000);
    now += 1001;
    assert.equal(workerA.get('k'), undefined, 'tombstone de 60s segura worker atrasado');
    assert.equal(workerA.get('outra'), 'x');
    // sync(true) fura o throttle.
    workerA.set('k2', 'v2', now + 3600000);
    workerB.sync(true);
    assert.equal(workerB.get('k2'), 'v2');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('checks VIP/Watch: booleano com TTL, inconclusivo não cacheia negativo', async () => {
  let vipStatus = 403;
  let playlistStatus = 500;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/myembed-stream')) {
      if (vipStatus !== 200) return new Response('recusa', { status: vipStatus });
      return new Response('var hlsUrl = "https://cdn.example/master.m3u8";');
    }
    if (u.includes('watchplay.shop/movie/991003')) {
      return new Response('<html>' + 'x'.repeat(400) + 'url: "https://cdn.example/watch.m3u8"</html>');
    }
    if (u.includes('cdn.example/watch.m3u8')) {
      return playlistStatus === 200
        ? new Response('#EXTM3U\n#EXTINF:10,\nseg.ts')
        : new Response('erro', { status: playlistStatus });
    }
    if (u.includes('watchplay.shop/movie/991004')) {
      return new Response('<html>' + 'x'.repeat(400) + 'url: "https://cdn.example/dead.m3u8"</html>');
    }
    if (u.includes('cdn.example/dead.m3u8')) return new Response('sumiu', { status: 404 });
    return new Response('Not Found', { status: 404 });
  };
  try {
    // 403 = recusa/inconclusivo: null e nada cacheado (peek segue null).
    assert.equal(await api.checkVipMovieState(991001), null);
    assert.equal(api.peekVipMovieCheck(991001), null, 'inconclusivo não vira negativo');
    vipStatus = 200;
    assert.equal(await api.checkVipMovieState(991001), true);
    assert.equal(api.peekVipMovieCheck(991001), true);
    // 404 definitivo cacheia o booleano false.
    vipStatus = 404;
    assert.equal(await api.checkVipSeasonState(991001, 1), false);
    assert.equal(api.peekVipSeasonCheck(991001, 1), false);
    // Watch: playlist 500 é unknown (não cacheia), depois live prova true.
    assert.equal(await api.checkWatchPlayerMovieState(991003), null);
    assert.equal(api.peekWatchPlayerMovieCheck(991003), null, 'unknown não vira negativo');
    playlistStatus = 200;
    assert.equal(await api.checkWatchPlayerMovieState(991003), true);
    assert.equal(api.peekWatchPlayerMovieCheck(991003), true);
    // Watch dead provado (playlist 404) cacheia false.
    assert.equal(await api.checkWatchPlayerMovieState(991004), false);
    assert.equal(api.peekWatchPlayerMovieCheck(991004), false);
  } finally { global.fetch = nativeFetch; }
});

test('liveDiscovered: discovery alimenta MixDrop/StreamTape sem rede nova; refresh fura', async () => {
  const series = {
    title: 'Serie Item2', tmdbId: 991010, type: 'tv',
    seasons: [{ seasonNumber: 1, episodes: [
      { episodeNumber: 1, players: [
        { serverName: 'BYSE DUB', embedUrl: 'https://bysebuho.com/e/bysefile1', audioType: 'DUBLADO', isActive: true },
        { serverName: 'MIXDROP DUB', embedUrl: 'https://mixdrop.co/e/mixfile1', audioType: 'DUBLADO', isActive: true },
        { serverName: 'STREAMTAPE DUB', embedUrl: 'https://streamtape.com/e/tapefile1', audioType: 'DUBLADO', isActive: true },
      ] },
    ] }],
  };
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/v1/series/')) return new Response(JSON.stringify(series), { status: 200 });
    return new Response('Not Found', { status: 404 });
  };
  try {
    const byse = await api.getByseSources(991010, 1, 1, 'Serie Item2');
    assert.equal(byse[0]?.fileId, 'bysefile1');
  } finally {
    // Daqui em diante nenhuma rede: Mix/Stream têm que sair do liveDiscovered.
    global.fetch = () => { throw new Error('lookup fez fetch'); };
  }
  try {
    const mix = await api.getMixdropSources(991010, 1, 1, 'Serie Item2');
    assert.equal(mix[0]?.fileId, 'mixfile1', 'MixDrop consulta o liveDiscovered achatado');
    assert.equal(mix[0]?.audio, 'Dublado');
    const tape = await api.getStreamtapeSources(991010, 1, 1, 'Serie Item2');
    assert.equal(tape[0]?.fileId, 'tapefile1', 'StreamTape consulta o liveDiscovered achatado');
    const hints = api.getPlaybackCataloguePresence(991010, 1, 1, 'Serie Item2');
    assert.equal(hints.srv_mixdrop.listed, true);
    assert.ok(hints.srv_mixdrop.fileIds.includes('mixfile1'));
    assert.equal(hints.srv_streamtape.listed, true);
    // Force preservado: refresh fura o liveDiscovered e tenta de novo
    // (sem rede, volta vazio em vez de servir o assentado).
    const forced = await api.getMixdropSources(991010, 1, 1, 'Serie Item2', true);
    assert.equal(forced.length, 0, 'refresh não serve o liveDiscovered');
  } finally { global.fetch = nativeFetch; api.clearStreamberryCache(); }
});

test('recordedPresence: clear com tombstone, re-registro posterior vence', () => {
  api.recordPlaybackPresence(991020, undefined, undefined, 'srv_vip', { audioPriority: 0, warm: true });
  // Registro repetido idêntico (dedup de escrita) mantém a evidência.
  api.recordPlaybackPresence(991020, undefined, undefined, 'srv_vip', { audioPriority: 0, warm: true });
  let hints = api.getPlaybackCataloguePresence(991020);
  assert.equal(hints.srv_vip.listed, true);
  assert.equal(hints.srv_vip.warm, true);
  api.clearPlaybackPresence(991020, undefined, undefined, 'srv_vip');
  api.clearPlaybackPresence(991020, undefined, undefined, 'srv_vip');
  hints = api.getPlaybackCataloguePresence(991020);
  assert.equal(hints.srv_vip, undefined, 'clear apaga a presença');
  // Evidência nova definitiva (legendado) depois do clear lista de novo.
  api.recordPlaybackPresence(991020, undefined, undefined, 'srv_vip', { audioPriority: 2 });
  hints = api.getPlaybackCataloguePresence(991020);
  assert.equal(hints.srv_vip.listed, true);
  assert.equal(hints.srv_vip.audioPriority, 2);
  api.clearPlaybackPresence(991020, undefined, undefined, 'srv_vip');
});

test('guardas de fonte: gitignore identity/novos, discovery só positiva, sem segredo', () => {
  const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  for (const entry of [
    'data/streamberry-identity-by-url.json',
    'data/anidigital-identity-by-url.json',
    'data/live-discovered-cache.json',
    'data/recorded-presence-cache.json',
    'data/playback-discovery-cache.json',
    'data/playback-checks-cache.json',
    'data/*.json.*.tmp',
  ]) assert.ok(gitignore.includes(entry), `.gitignore cobre ${entry}`);

  const health = fs.readFileSync(path.join(root, 'server/routes/playbackHealth.ts'), 'utf8');
  assert.match(health, /if\(created\.sources\?\.length\)recordDiscoveryPositive/,
    'só discovery positiva assentada é compartilhada');
  assert.doesNotMatch(health, /discoveryPositiveShared\.delete/,
    'negativa/inconclusiva nunca apaga positiva compartilhada');
  assert.match(health, /if\(!entry&&!forceRefresh\)\{[^}]*discoveryPositiveShared\.get/,
    'force fura a discovery compartilhada');

  const catalogue = fs.readFileSync(path.join(root, 'server/services/catalogueSources.ts'), 'utf8');
  assert.match(catalogue, /liveDiscoveredShared\.set\(`\$\{key\}:\$\{provider\}`/,
    'liveDiscovered achatado título:provider');
  assert.match(catalogue, /recordedPresenceShared\.delete\(presenceSharedKey\(/,
    'clear de presença grava tombstone compartilhado');
  assert.match(catalogue, /tombstoneTtlMs: 2 \* 60 \* 60 \* 1000/,
    'tombstone de presença maior que o TTL da evidência');

  const checks = fs.readFileSync(path.join(root, 'server/services/playbackChecks.ts'), 'utf8');
  assert.match(checks, /createSharedFileCache<boolean>/, 'checks compartilham só o booleano');
  assert.match(checks, /validate: \(value\): value is boolean/);

  const shared = fs.readFileSync(path.join(root, 'server/services/sharedFileCache.ts'), 'utf8');
  assert.match(shared, /mode: 0o600/);
  assert.match(shared, /chmodSync\(tmpFile, 0o600\)/);
});
