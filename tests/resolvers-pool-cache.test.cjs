const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

// Itens 6-10 (resolvers/pool/cache): pool hedged + ticket preparado,
// deadline total + Promise.any, invalidação cirúrgica, cache compartilhado
// entre workers, prewarm do próximo episódio e circuit-breaker.
// Fetch sempre mockado — nenhum stream é acessado.
let api;
const nativeFetch = global.fetch;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const source = (fileId, audio = 'Dublado') => ({ fileId, source: 'encontrei', audio });

before(async () => {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: {
      contents: [
        "export * from './server/services/mediaSourcePool';",
        "export * from './server/services/sharedFileCache';",
        "export * from './server/services/providerCircuitBreaker';",
        "export * from './server/services/streamtapeResolver';",
        "export * from './server/services/filmeflixResolver';",
        "export * from './server/services/streamberryResolver';",
        "export * from './server/services/anidigitalResolver';",
        "export * from './server/services/playbackChecks';",
        "export { mixdropNegativeCacheTtlMs, MIXDROP_DELETED_NEGATIVE_TTL_MS } from './server/routes/mixdrop';",
        "export { orderSaimoCandidates, SAIMO_MAX_CANDIDATES, SAIMO_SELECTION_DEADLINE_MS } from './server/routes/saimoRoutes';",
        "export * from './src/services/nextEpisodePrewarm';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
    plugins: [{ name: 'helpers-stub', setup(build) {
      // Sem DNS real nos testes (mesmo stub dos testes FilmeFlix/Streamberry).
      build.onResolve({ filter: /utils\/helpers$/ }, (args) => ({ path: args.path, namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export const isPrivateOrLocalHost = async (h) => h === '127.0.0.1' || h === 'localhost';
        export const isPrivateOrLocalIp = () => false;
        export const validateSafeUrl = () => ({ valid: false });
        export const signProxyUrl = () => 'sig';
        export const verifyProxySignature = () => false;
      ` }));
    } }],
  });
  const filename = path.join(root, 'tests/virtual-resolvers-pool-cache.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  api = compiled.exports;
});
after(() => { global.fetch = nativeFetch; });

test('pool hedged: primeira cópia válida + graça curta, sem esperar a mais lenta', async () => {
  const pool = api.createMediaSourcePool({
    resolve: async (id) => 'https://cdn.example/' + id,
    probe: async (url) => { await wait(url.endsWith('/slow') ? 250 : 10); return true; },
    graceMs: 40,
  });
  const started = Date.now();
  const selected = await pool.select([source('slow'), source('fast')]);
  assert.equal(selected.fileId, 'fast');
  assert.ok(Date.now() - started < 180, 'não esperou a cópia lenta (250ms)');
});

test('pool hedged: dentro da graça, cópia melhor vence a primeira válida', async () => {
  const pool = api.createMediaSourcePool({
    resolve: async (id) => 'https://cdn.example/' + id,
    probe: async (url) => { await wait(url.endsWith('/bad') ? 5 : 30); return true; },
    graceMs: 120,
  });
  pool.report('bad', false);
  pool.report('bad', false);
  const selected = await pool.select([source('bad'), source('good')]);
  assert.equal(selected.fileId, 'good');
});

test('pool: cap de candidatos por camada e ticket preparado de uso único', async () => {
  let resolves = 0;
  const pool = api.createMediaSourcePool({
    resolve: async (id) => { resolves++; return 'https://cdn.example/' + id; },
    probe: async () => true,
    graceMs: 5,
  });
  const many = Array.from({ length: 10 }, (_, i) => source('f' + i));
  const prepared = await pool.prepare('42:1:3', many);
  assert.ok(prepared);
  assert.ok(resolves <= 6, `cap de candidatos (resolveu ${resolves})`);
  const ticket = pool.takePrepared('42:1:3');
  assert.equal(ticket.fileId, prepared.fileId);
  assert.equal(pool.takePrepared('42:1:3'), null, 'ticket é de uso único');

  await pool.prepare('42:1:4', [source('only')]);
  assert.equal(pool.takePrepared('42:1:4', ['only']), null, 'exclude invalida o ticket');
  await pool.prepare('42:1:5', [source('only')]);
  pool.report('only', false);
  assert.equal(pool.takePrepared('42:1:5'), null, 'falha reportada invalida o ticket');
});

test('pool Byse (expensiveColdResolution) continua serial no frio', async () => {
  let active = 0;
  let maxActive = 0;
  const pool = api.createMediaSourcePool({
    resolve: async (id) => {
      active++; maxActive = Math.max(maxActive, active);
      await wait(15);
      active--;
      return 'https://cdn.example/' + id;
    },
    probe: async () => true,
    expensiveColdResolution: true,
  });
  const selected = await pool.select([source('a'), source('b'), source('c')]);
  assert.ok(selected);
  assert.equal(maxActive, 1, 'nunca resolve cold em paralelo');
});

test('cache compartilhado: dois workers, tombstone de invalidação e expiração', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-shared-'));
  const file = path.join(dir, 'cache.json');
  const opts = { name: 'cache.json', filePath: file, enabled: true };
  const workerA = api.createSharedFileCache(opts);
  const workerB = api.createSharedFileCache(opts);
  workerA.set('k1', { url: 'https://cdn.example/1' }, Date.now() + 60000);
  assert.deepEqual(workerB.get('k1'), { url: 'https://cdn.example/1' });
  workerB.delete('k1');
  assert.equal(workerA.get('k1'), undefined, 'tombstone propaga');
  workerA.set('k2', 'v2', Date.now() + 60000);
  assert.equal(workerB.get('k2'), 'v2', 'persist não apaga o que o outro gravou');
  workerA.set('k3', 'v3', Date.now() - 1);
  assert.equal(workerB.get('k3'), undefined, 'expirado não é servido');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('circuit-breaker: abre em falha transitória, half-open único, definitivo fecha', async () => {
  let now = 1000000;
  const breaker = api.createProviderCircuitBreaker({
    failureThreshold: 3, cooldownMs: 60000, now: () => now,
  });
  assert.equal(breaker.allow('p'), true);
  breaker.recordDefinitive('p');
  assert.equal(breaker.isOpen('p'), false, 'definitivo não abre');
  breaker.recordTransientFailure('p');
  breaker.recordTransientFailure('p');
  assert.equal(breaker.allow('p'), true);
  breaker.recordTransientFailure('p');
  assert.equal(breaker.allow('p'), false, 'aberto falha rápido');
  assert.equal(breaker.allow('p', { force: true }), true, 'force fura');
  now += 60001;
  assert.equal(breaker.allow('p'), true, 'sonda half-open');
  assert.equal(breaker.allow('p'), false, 'só uma sonda por vez');
  breaker.recordSuccess('p');
  assert.equal(breaker.allow('p'), true);
  assert.equal(breaker.isOpen('p'), false);
});

test('StreamTape: margem de expiração renova e stale-if-error segura o play', async () => {
  let phase = 0;
  global.fetch = async (raw) => {
    const url = new URL(raw);
    if (phase === 1) return new Response('erro', { status: 500 });
    if (url.pathname.startsWith('/e/')) {
      return new Response("document.getElementById('robotlink').innerHTML='//streamtape.com/get_video?id=file1';");
    }
    if (url.pathname === '/get_video') {
      return new Response(null, { status: 302, headers: { location: 'https://video.tapecontent.net/file1' } });
    }
    return new Response('?', { status: 404 });
  };
  try {
    // TTL curto + margem maior que o TTL: toda leitura tenta renovar.
    const resolver = api.createStreamtapeResolver({ ttlMs: 60000, expiryMarginMs: 120000 });
    const first = await resolver.resolve('file1');
    assert.equal(first.directUrl, 'https://video.tapecontent.net/file1');
    phase = 1;
    const stale = await resolver.resolve('file1');
    assert.equal(stale.directUrl, first.directUrl, 'renovação falhou, token anterior ainda válido é entregue');
    const refreshed = await resolver.resolve('file1', true);
    assert.equal(refreshed.directUrl, null, 'refresh explícito não usa stale');
  } finally { global.fetch = nativeFetch; }
});

test('MixDrop: negativo de arquivo deletado é longo, transitório é curto', () => {
  assert.equal(api.mixdropNegativeCacheTtlMs(404), api.MIXDROP_DELETED_NEGATIVE_TTL_MS);
  assert.equal(api.mixdropNegativeCacheTtlMs(410), api.MIXDROP_DELETED_NEGATIVE_TTL_MS);
  assert.ok(api.mixdropNegativeCacheTtlMs(503) <= 60000);
  assert.ok(api.mixdropNegativeCacheTtlMs(null) <= 60000);
  assert.equal(api.mixdropNegativeCacheTtlMs(403), 0);
});

test('FilmeFlix: Promise.any na camada, invalidação por m3u8 e deadline total', async () => {
  api.clearFilmeFlixCache();
  const epHtml = `
    <li id='player-option-1' class='dooplay_player_option' data-type='tv' data-post='1' data-nume='1'><span class='title'>Opção 1 - Dublado</span></li>
    <li id='player-option-2' class='dooplay_player_option' data-type='tv' data-post='1' data-nume='2'><span class='title'>Opção 2 - Dublado</span></li>`;
  let pageCalls = 0;
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/episodios/serie-teste-1x1/')) { pageCalls++; return new Response(epHtml, { status: 200 }); }
    if (u.includes('admin-ajax.php')) {
      const body = String(init?.body || '');
      if (body.includes('nume=1')) {
        await wait(250);
        return new Response(JSON.stringify({ embed_url: 'https://vidmoly.org/embed-slow.html' }), { status: 200 });
      }
      return new Response(JSON.stringify({ embed_url: 'https://vidmoly.org/embed-fast.html' }), { status: 200 });
    }
    if (u.includes('embed-fast')) {
      return new Response('<script>sources: [{file:"https://prx-1.vmpx.online/hls/abc/master.m3u8?t=1"}]</script>', { status: 200 });
    }
    if (u.includes('embed-slow')) {
      return new Response('<script>sources: [{file:"https://prx-2.vmpx.online/hls/def/master.m3u8?t=2"}]</script>', { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };
  try {
    const started = Date.now();
    const res = await api.resolveFilmeFlixStream({ id: 1, type: 'tv', season: 1, episode: 1, name: 'Serie Teste' });
    assert.equal(res.available, true);
    assert.match(res.m3u8, /prx-1/);
    assert.ok(Date.now() - started < 220, 'Promise.any não esperou a opção lenta');

    // Peek somente-leitura: hit fresco sem fetch novo; episódio diverso = null.
    const peeked = api.peekFilmeFlixResolution({ id: 1, type: 'tv', season: 1, episode: 1, name: 'Serie Teste' });
    assert.equal(peeked?.m3u8, res.m3u8, 'peek enxerga a resolução cacheada');
    assert.equal(api.peekFilmeFlixResolution({ id: 1, type: 'tv', season: 1, episode: 2, name: 'Serie Teste' }), null);
    assert.equal(api.invalidateFilmeFlixByM3u8(res.m3u8), 1, 'token morto derruba a resolução');
    assert.equal(api.peekFilmeFlixResolution({ id: 1, type: 'tv', season: 1, episode: 1, name: 'Serie Teste' }), null, 'peek não ressuscita token invalidado');
    const again = await api.resolveFilmeFlixStream({ id: 1, type: 'tv', season: 1, episode: 1, name: 'Serie Teste' });
    assert.equal(again.available, true);
    assert.equal(pageCalls, 2, 'após invalidar, re-resolve de verdade');

    // Deadline total: upstream pendurado não segura a resolução.
    api.clearFilmeFlixCache();
    global.fetch = (url, init) => new Promise((resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    const t0 = Date.now();
    const timed = await api.resolveFilmeFlixStream({
      id: 2, type: 'tv', season: 1, episode: 1, name: 'Serie Pendurada', deadlineMs: 120,
    });
    assert.equal(timed.available, false);
    assert.equal(timed.failureKind, 'transient');
    assert.ok(Date.now() - t0 < 1500, 'deadline total respeitado');
  } finally { global.fetch = nativeFetch; api.clearFilmeFlixCache(); }
});

test('Streamberry: catálogo por série (1 consulta p/ vários episódios) e invalidação cirúrgica', async () => {
  api.clearStreamberryCache();
  let catalogCalls = 0;
  const series = {
    title: 'Serie Berry', tmdbId: 77, type: 'tv',
    seasons: [{ seasonNumber: 1, episodes: [
      { episodeNumber: 1, players: [{ serverName: 'VIDARA DUB', embedUrl: 'https://czzbgnw.com/e/EP1', audioType: 'DUBLADO', isActive: true }] },
      { episodeNumber: 2, players: [{ serverName: 'VIDARA DUB', embedUrl: 'https://czzbgnw.com/e/EP2', audioType: 'DUBLADO', isActive: true }] },
    ] }],
  };
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/api/v1/series/')) {
      catalogCalls++;
      return new Response(JSON.stringify(series), { status: 200 });
    }
    if (u === 'https://czzbgnw.com/api/stream') {
      const body = JSON.parse(String(init?.body || '{}'));
      return new Response(JSON.stringify({
        streaming_url: `https://s1.s1q2105.com/hls/${body.filecode.toLowerCase()}/master.m3u8?token=x`,
      }), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };
  try {
    const ep1 = await api.fetchStreamberryPlayers({ id: 77, type: 'tv', season: 1, episode: 1, name: 'Serie Berry' });
    const ep2 = await api.fetchStreamberryPlayers({ id: 77, type: 'tv', season: 1, episode: 2, name: 'Serie Berry' });
    assert.equal(ep1.players[0].embedUrl, 'https://czzbgnw.com/e/EP1');
    assert.equal(ep2.players[0].embedUrl, 'https://czzbgnw.com/e/EP2');
    assert.ok(catalogCalls <= 2, 'catálogo não é reconsultado por episódio');

    const r1 = await api.resolveStreamberryProviderStream({ id: 77, type: 'tv', season: 1, episode: 1, name: 'Serie Berry', provider: 'vidara' });
    const r2 = await api.resolveStreamberryProviderStream({ id: 77, type: 'tv', season: 1, episode: 2, name: 'Serie Berry', provider: 'vidara' });
    assert.equal(r1.available, true);
    assert.equal(r2.available, true);
    // Segmento do EP1 morto: derruba só o EP1, EP2 segue cacheado.
    const removed = api.invalidateStreamberryByMediaUrl('https://s1.s1q2105.com/hls/ep1/seg-1.ts');
    assert.equal(removed, 1);
    const callsBefore = catalogCalls;
    const r2Again = await api.resolveStreamberryProviderStream({ id: 77, type: 'tv', season: 1, episode: 2, name: 'Serie Berry', provider: 'vidara' });
    assert.equal(r2Again.m3u8, r2.m3u8);
    // Peeks somente-leitura: catálogo e stream do EP2; stream do EP1 caiu.
    assert.equal(api.peekStreamberryPlayers({ id: 77, type: 'tv', season: 1, episode: 2, name: 'Serie Berry' })?.players[0]?.embedUrl, 'https://czzbgnw.com/e/EP2');
    assert.equal(api.peekStreamberryPlayers({ id: 77, type: 'tv', season: 1, episode: 9, name: 'Serie Berry' }), null, 'episódio ausente não lista');
    assert.equal(api.peekStreamberryStream({ id: 77, type: 'tv', season: 1, episode: 2, name: 'Serie Berry', provider: 'vidara' })?.m3u8, r2.m3u8);
    assert.equal(api.peekStreamberryStream({ id: 77, type: 'tv', season: 1, episode: 1, name: 'Serie Berry', provider: 'vidara' }), null, 'stream invalidado não volta no peek');
    assert.equal(catalogCalls, callsBefore, 'EP2 não foi derrubado junto');
  } finally { global.fetch = nativeFetch; api.clearStreamberryCache(); }
});

test('AnimesDigital: URL morta invalida resolução e fica marcada', async () => {
  api.clearAnidigitalCache();
  const seriesHtml = `<html><head><title>Anime Teste</title></head><body>
    <div class="itens_ep"><a href="https://animesdigital.org/video/a/abc123">
    <span class="title_anime">Anime Teste Episódio 1 Dublado</span></a></div></body></html>`;
  const episodeHtml = `<html><body><iframe src="https://api.anivideo.net/videohls.php?d=https://cdn-s01.mywallpaper-4k-image.net/stream/anime-teste/01.mp4/index.m3u8"></iframe></body></html>`;
  global.fetch = async (raw) => {
    const u = new URL(String(raw));
    if (u.pathname === '/anime/a/anime-teste-dublado') return new Response(seriesHtml, { status: 200 });
    if (u.pathname.startsWith('/video/a/abc123')) return new Response(episodeHtml, { status: 200 });
    return new Response('Not Found', { status: 404 });
  };
  try {
    const res = await api.resolveAnidigitalStream({ name: 'Anime Teste', type: 'tv', season: 1, episode: 1, audio: 'dub' });
    assert.ok(res.m3u8, 'resolveu via slug probe');
    assert.equal(api.invalidateAnidigitalByMediaUrl(res.m3u8, 403), 1);
    assert.equal(api.isAnidigitalUrlDead(res.m3u8), true, 'catálogo não ressuscita URL morta');
    assert.equal(api.invalidateAnidigitalByMediaUrl(res.m3u8, 500), 0, 'status transitório não invalida');
  } finally { global.fetch = nativeFetch; api.clearAnidigitalCache(); }
});

test('Saimo: cap/deadline exportados e ordenação aceita negativo compartilhado', () => {
  assert.ok(api.SAIMO_MAX_CANDIDATES >= 1 && api.SAIMO_MAX_CANDIDATES <= 12);
  assert.ok(api.SAIMO_SELECTION_DEADLINE_MS > 0);
  const failed = { get: (url) => (url.includes('dead') ? Date.now() + 30000 : undefined) };
  const ordered = api.orderSaimoCandidates(
    ['https://cdn.example/dead.mp4', 'https://cdn.example/ok.mp4'],
    { prefer: 'mp4', failedUntil: failed }
  );
  assert.equal(ordered[0], 'https://cdn.example/ok.mp4');
});

test('prewarm próximo episódio: URLs por provedor, 1 inflight e memória', async () => {
  assert.match(
    api.buildNextEpisodePrewarmUrl({ provider: 'mixdrop', id: 10, season: 1, episode: 2, name: 'Serie' }),
    /^\/api\/md-stream\?.*format=json/
  );
  assert.match(
    api.buildNextEpisodePrewarmUrl({ provider: 'streamtape', id: 10, season: 1, episode: 2, name: 'Serie' }),
    /^\/api\/streamtape-resolve\?/
  );
  assert.match(
    api.buildNextEpisodePrewarmUrl({ provider: 'lulu', id: 10, season: 1, episode: 2, name: 'Serie' }),
    /^\/api\/streamberry-lookup\?.*provider=lulu/
  );
  assert.equal(api.prewarmProviderForServerKey('srv_vidmoly'), 'vidmoly');
  assert.equal(api.prewarmProviderForServerKey('srv_byse'), null);
  assert.equal(api.prewarmProviderForServerKey('srv_watchplay'), null);

  const calls = [];
  global.fetch = (url, options) => new Promise((resolve) => {
    calls.push({ url: String(url), signal: options.signal, resolve });
  });
  try {
    const first = api.triggerNextEpisodePrewarm({
      provider: 'mixdrop', id: 10, season: 1, episode: 2, name: 'Serie', debounceMs: 0, priority: 'high',
    });
    await wait(10);
    assert.equal(calls.length, 1);
    // Prioridade menor não perturba o high em andamento.
    const discarded = await api.triggerNextEpisodePrewarm({
      provider: 'streamtape', id: 10, season: 1, episode: 2, name: 'Serie', debounceMs: 0, priority: 'low',
    });
    assert.equal(discarded, 'discarded');
    assert.equal(calls.length, 1, 'limite de 1 inflight');
    calls[0].resolve({ ok: true, json: async () => ({ success: true, fileId: 'abc123' }) });
    assert.equal(await first, 'warmed');
    // Memória de aquecido: repetir não refaz a requisição.
    const again = await api.triggerNextEpisodePrewarm({
      provider: 'mixdrop', id: 10, season: 1, episode: 2, name: 'Serie', debounceMs: 0, priority: 'high',
    });
    assert.equal(again, 'warmed');
    assert.equal(calls.length, 1);
  } finally { global.fetch = nativeFetch; }
});

test('peek VIP/Watch: só check fresco em cache, sem fetch no peek', async () => {
  assert.equal(api.peekVipMovieCheck(424242), null, 'sem evidência = null, não false');
  assert.equal(api.peekWatchPlayerMovieCheck(424242), null);
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/myembed-stream')) return new Response('var hlsUrl = "https://cdn.example/master.m3u8";');
    if (u.includes('watchplay.shop/movie/')) {
      return new Response('<html>' + 'x'.repeat(400) + 'url: "https://cdn.example/master.m3u8"</html>');
    }
    if (u.includes('cdn.example/master.m3u8')) return new Response('#EXTM3U\n#EXTINF:10,\nseg.ts');
    return new Response('Not Found', { status: 404 });
  };
  try {
    assert.equal(await api.checkVipMovie(424242), true);
    assert.equal(await api.checkWatchPlayerMovie(424242), true);
  } finally {
    // Peek não pode tocar a rede.
    global.fetch = () => { throw new Error('peek fez fetch'); };
  }
  try {
    assert.equal(api.peekVipMovieCheck(424242), true);
    assert.equal(api.peekWatchPlayerMovieCheck(424242), true);
    assert.equal(api.peekVipSeasonCheck(424242, 1), null, 'temporada não verificada segue desconhecida');
  } finally { global.fetch = nativeFetch; }
});
