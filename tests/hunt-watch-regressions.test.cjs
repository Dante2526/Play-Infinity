const { test } = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');

function load(entry, define = {}) {
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', entry)],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    packages: 'external', define,
  });
  const m = new Module(entry, module);
  m._compile(build.outputFiles[0].text, entry);
  return m.exports;
}

const proxy = load('server/services/watchHlsProxy.ts');
const checks = load('server/services/playbackChecks.ts');
const startup = load('src/services/playbackStartup.ts', { 'import.meta.env.VITE_PROXY_URL': '""' });

const PAGE = 'https://v2.watchplay.shop/tvshow/1/1/1';
const PAGE2 = 'https://v2.watchplay.shop/tvshow/2/1/1';
const SIGNED = 'https://vid1.hclod.qzz.io/st/playlist.m3u8?md5=segredo&expires=9999999999';
const RAW = 'https://vid1.hclod.qzz.io/st/playlist.m3u8';
const pad = 'x'.repeat(400);
const htmlWith = (url) => `<!doctype html><html><body>${pad}<script>createMyPlayer({url:"${url}"})</script></body></html>`;
const stubRes = (status, body = '') => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }),
  text: async () => body,
});

// 1 — health: HTML reescrito (token relativo) não é "dead"
test('1: verdict aceita HTML reescrito com token relativo e prova via proxy', async () => {
  const rewritten = proxy.rewriteWatchStreamUrlsInText(htmlWith(SIGNED), { page: PAGE });
  assert.match(rewritten, /\/api\/watch-hls\?tok=/);
  assert.ok(!rewritten.includes('segredo'));

  const seen = [];
  const fetchOk = async (url) => { seen.push(url); return stubRes(200, '#EXTM3U\n#EXT-X-VERSION:3\n'); };
  const verdict = await checks.verifyWatchPlayerHtmlStreamVerdict(rewritten, 1000, {
    proxyOrigin: 'http://127.0.0.1:3000',
    fetchImpl: fetchOk,
  });
  assert.equal(verdict, 'live');
  assert.equal(seen.length, 1);
  const proved = new URL(seen[0]);
  assert.equal(proved.origin, 'http://127.0.0.1:3000');
  assert.equal(proved.pathname, '/api/watch-hls');
  assert.ok(!seen[0].includes('segredo'), 'assinatura não aparece na prova');

  // Sem proxyOrigin: prova pelo upstream dentro do token autêntico.
  const seen2 = [];
  const verdict2 = await checks.verifyWatchPlayerHtmlStreamVerdict(rewritten, 1000, {
    fetchImpl: async (url) => { seen2.push(url); return stubRes(403, 'recusado'); },
  });
  assert.equal(verdict2, 'unknown', '403 continua inconclusivo, não dead');
  assert.equal(seen2[0], SIGNED);

  // Token inválido no HTML reescrito é inconclusivo, nunca dead.
  const bogus = htmlWith('/api/watch-hls?tok=lixo-invalido');
  assert.equal(
    await checks.verifyWatchPlayerHtmlStreamVerdict(bogus, 1000, { fetchImpl: fetchOk }),
    'unknown',
  );
});

// 2 — getPlayer: URL crua não tokeniza; assinada (filme) tokeniza com página
test('2: onlySigned preserva URL crua do getPlayer e tokeniza a assinada', () => {
  const getPlayer = proxy.deepRewriteWatchStreamUrls(
    { data: { video_url: RAW } },
    { page: PAGE, onlySigned: true },
  );
  assert.equal(getPlayer.data.video_url, RAW, 'crua intacta pro player assinar');

  const signed = proxy.deepRewriteWatchStreamUrls(
    { data: { video_url: SIGNED } },
    { page: PAGE, onlySigned: true },
  );
  assert.match(signed.data.video_url, /^\/api\/watch-hls\?tok=/);
  const tok = signed.data.video_url.split('tok=')[1];
  assert.equal(proxy.parseWatchHlsToken(tok).p, PAGE);

  // Sem onlySigned (HTML do filme/action_secure_sign): comportamento antigo.
  const movie = proxy.deepRewriteWatchStreamUrls({ data: { video_url: RAW } }, { page: PAGE });
  assert.match(movie.data.video_url, /^\/api\/watch-hls\?tok=/);

  assert.equal(proxy.hasWatchSignatureParams(SIGNED), true);
  assert.equal(proxy.hasWatchSignatureParams(RAW), false);

  // Página derivada do referer do iframe (?url=<página do Watch>).
  const referer = 'https://play-infinity.stream/api/watchplayer-stream?url=' + encodeURIComponent(PAGE);
  assert.equal(proxy.deriveWatchPageFromReferer(referer), PAGE);
  assert.equal(proxy.deriveWatchPageFromReferer(PAGE), PAGE);
  assert.equal(proxy.deriveWatchPageFromReferer('https://evil.example.com/movie/1'), undefined);
  assert.equal(proxy.deriveWatchPageFromReferer(undefined), undefined);
});

// 3 — reserva não aborta primário listado
function startupFixture(hints, responses) {
  const identity = 'tv:1:1:1';
  return async (raw, { signal }) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) return Response.json({ identity, servers: hints });
    const key = url.searchParams.get('servers');
    const item = responses[key] || {};
    if (item.wait) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, item.wait);
        signal.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
      });
    }
    return Response.json({
      identity,
      servers: { [key]: { state: item.state || 'available', audio: item.audio || 'dub', checkedAt: Date.now(), reason: 'fixture' } },
    });
  };
}

test('3: primário listado lento + Watch reserva rápido = primário selecionado', async () => {
  // warm:false de propósito: listado+warm+dublado abre pelo fast-path
  // quente sem probe (reserva sem prova fica pra expansão sondada do
  // modal) e a corrida primário lento vs reserva rápida nem aconteceria.
  const hints = { srv_mixdrop: { listed: true, warm: false, audioPriority: 0 } };
  const fetcher = startupFixture(hints, {
    srv_mixdrop: { wait: 60, state: 'available', audio: 'dub' },
    srv_watchplay: { wait: 1, state: 'available', audio: 'dub' },
  });
  const plan = await startup.preparePlaybackStartup(
    { id: '1', type: 'tv', season: 1, episode: 1, keys: ['srv_mixdrop', 'srv_watchplay'] },
    new AbortController().signal, () => {}, fetcher,
  );
  assert.equal(plan.selected, 'srv_mixdrop', 'reserva rápida não fura o primário listado');
  assert.deepEqual(plan.candidates, ['srv_mixdrop', 'srv_watchplay']);
});

test('3: primário listado unknown lento fica acima de Watch available', async () => {
  // warm:false idem acima: o alvo é a corrida de probe, não o fast-path.
  const hints = { srv_mixdrop: { listed: true, warm: false, audioPriority: 0 } };
  const fetcher = startupFixture(hints, {
    srv_mixdrop: { wait: 40, state: 'unknown', audio: 'dub' },
    srv_watchplay: { wait: 1, state: 'available', audio: 'dub' },
  });
  const plan = await startup.preparePlaybackStartup(
    { id: '1', type: 'tv', season: 1, episode: 1, keys: ['srv_mixdrop', 'srv_watchplay'] },
    new AbortController().signal, () => {}, fetcher,
  );
  assert.equal(plan.selected, 'srv_mixdrop');
  assert.deepEqual(plan.candidates, ['srv_mixdrop', 'srv_watchplay']);

  // Primário unavailable confirmado entrega pra reserva.
  const fetcherDead = startupFixture(hints, {
    srv_mixdrop: { wait: 20, state: 'unavailable', audio: 'dub' },
    srv_watchplay: { wait: 1, state: 'available', audio: 'dub' },
  });
  const planDead = await startup.preparePlaybackStartup(
    { id: '1', type: 'tv', season: 1, episode: 1, keys: ['srv_mixdrop', 'srv_watchplay'] },
    new AbortController().signal, () => {}, fetcherDead,
  );
  assert.equal(planDead.selected, 'srv_watchplay');

  // Ordenação pura: listado unknown > reserva available no mesmo áudio;
  // dublado reserva continua acima de legendado listado.
  assert.deepEqual(
    startup.orderStartupCandidates(
      ['srv_watchplay', 'srv_mixdrop'],
      { srv_watchplay: { state: 'available', audio: 'dub' }, srv_mixdrop: { state: 'unknown', audio: 'dub' } },
      hints,
    ),
    ['srv_mixdrop', 'srv_watchplay'],
  );
  assert.deepEqual(
    startup.orderStartupCandidates(
      ['srv_mixdrop', 'srv_watchplay'],
      { srv_watchplay: { state: 'available', audio: 'dub' }, srv_mixdrop: { state: 'available', audio: 'leg' } },
      { srv_mixdrop: { listed: true, warm: true, audioPriority: 2 } },
    ),
    ['srv_watchplay', 'srv_mixdrop'],
    'não desce dublado pra legendado',
  );
});

// 4 — TTL >= 6h e token expirado autêntico só pra re-assinar
test('4: TTL de 8h e parse expirado apenas com graça de re-assinatura', () => {
  assert.ok(proxy.WATCH_HLS_TOKEN_TTL_MS >= 6 * 60 * 60 * 1000);
  const now = Date.now();
  const tok = proxy.mintWatchHlsToken({ u: SIGNED, p: PAGE }, now);
  const after7h = now + 7 * 60 * 60 * 1000;
  const after9h = now + 9 * 60 * 60 * 1000;
  assert.ok(proxy.parseWatchHlsToken(tok, after7h), 'filme longo + pausa dentro do TTL');
  assert.equal(proxy.parseWatchHlsToken(tok, after9h), null, 'expirado sem rs recusa');
  const forResign = proxy.parseWatchHlsToken(tok, after9h, {
    allowExpiredMs: proxy.WATCH_HLS_TOKEN_RESIGN_GRACE_MS,
  });
  assert.equal(forResign.u, SIGNED);
  assert.equal(forResign.p, PAGE);
  // Adulterado não entra nem com graça; graça também tem teto.
  assert.equal(
    proxy.parseWatchHlsToken((tok.slice(0, 10) + (tok[10] === 'A' ? 'B' : 'A') + tok.slice(11)), after9h, { allowExpiredMs: proxy.WATCH_HLS_TOKEN_RESIGN_GRACE_MS }),
    null,
  );
  assert.equal(
    proxy.parseWatchHlsToken(tok, now + 30 * 60 * 60 * 1000, { allowExpiredMs: proxy.WATCH_HLS_TOKEN_RESIGN_GRACE_MS }),
    null,
  );
});

// 5 + 7 (script injetado) — guardas de fonte do player
test('5/7: script injetado reseta retry no loadSource, pending por evento, host endsWith', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'watchplayerRoutes.ts'), 'utf8');
  assert.ok(!src.includes('host.slice(-14)'), 'slice(-14) nunca casava .watchplay.shop (15 chars)');
  assert.match(src, /host\.endsWith\('\.watchplay\.shop'\)/);
  assert.match(src, /host\.endsWith\('\.hclod\.qzz\.io'\)/);
  assert.match(src, /inst\.loadSource = function\(url\) \{\s*\n\s*inst\.__piWatchResignRetryUsed = false;/);
  assert.ok(!src.includes('window.__piWatchResignRetryUsed'), 'flag global aposentada');
  assert.match(src, /'MANIFEST_PARSED', 'LEVEL_LOADED', 'FRAG_BUFFERED'/);
  assert.ok(!src.includes('__piWatchResignRetryPending = false; }, 8000)'), 'pending fixo de 8s aposentado');
  assert.match(src, /\}, 30000\);/, 'teto do pending >= orçamento do manifesto');
});

// 6 — resign: dedup inflight, chave com página, invalidação, forceFresh
test('6: resign deduplica inflight, separa por página e invalida envenenado', async () => {
  proxy.clearWatchResignCacheForTest();
  let calls = 0;
  const fetchSign = async (url) => {
    calls++;
    const page = new URL(url);
    await new Promise((r) => setTimeout(r, 10));
    const marker = page.pathname.includes('/2/') ? 'pagina2' : `assinatura${calls}`;
    return stubRes(200, JSON.stringify({ signed_url: `${RAW}?md5=${marker}&expires=999` }));
  };

  const [a, b, c] = await Promise.all([
    proxy.resignWatchUrl(PAGE, RAW, fetchSign),
    proxy.resignWatchUrl(PAGE, RAW, fetchSign),
    proxy.resignWatchUrl(PAGE, RAW, fetchSign),
  ]);
  assert.equal(calls, 1, 'rajada simultânea = uma assinatura');
  assert.equal(a, b);
  assert.equal(b, c);

  // Mesma URL crua, outra página: não reusa a assinatura da página 1.
  const otherPage = await proxy.resignWatchUrl(PAGE2, RAW, fetchSign);
  assert.equal(calls, 2);
  assert.ok(otherPage.includes('md5=pagina2'));

  // Reuso de 60s dentro da mesma página.
  assert.equal(await proxy.resignWatchUrl(PAGE, RAW, fetchSign), a);
  assert.equal(calls, 2);

  // Invalidação (signed recusado 401/403): próxima assina do zero.
  proxy.invalidateWatchResignCache(PAGE, RAW);
  const fresh = await proxy.resignWatchUrl(PAGE, RAW, fetchSign);
  assert.equal(calls, 3);
  assert.notEqual(fresh, a);

  // forceFresh ignora o reuso mesmo sem invalidar.
  const forced = await proxy.resignWatchUrl(PAGE, RAW, fetchSign, Date.now(), { forceFresh: true });
  assert.equal(calls, 4);
  assert.notEqual(forced, fresh);
  proxy.clearWatchResignCacheForTest();
});

// 7 — host pelado tokeniza, lookalike não
test('7: regex tokeniza host pelado e subdomínio, recusa lookalike', () => {
  for (const url of [
    'https://hclod.qzz.io/st/playlist.m3u8?md5=x&expires=999',
    'https://watchplay.shop/st/playlist.m3u8?md5=x&expires=999',
    'https://vid1.hclod.qzz.io/st/playlist.m3u8?md5=x&expires=999',
    'https://a.b.watchplay.shop/st/playlist.m3u8?md5=x&expires=999',
  ]) {
    const out = proxy.rewriteWatchStreamUrlsInText(`url:"${url}"`, { page: PAGE });
    assert.match(out, /\/api\/watch-hls\?tok=/, url);
    assert.ok(!out.includes('md5=x'), url);
  }
  for (const url of [
    'https://evilwatchplay.shop/st/playlist.m3u8?md5=x',
    'https://watchplay.shop.evil.example.com/st/playlist.m3u8?md5=x',
    'https://nothclod.qzz.io/st/playlist.m3u8?md5=x',
  ]) {
    assert.equal(proxy.rewriteWatchStreamUrlsInText(url, { page: PAGE }), url, url);
  }
});

// 8 + 9 — timeout/peek/range/cache da rota (helpers puros + guardas)
test('8/9: peek de playlist, Range fora de playlist, cache só 200, deadlines na rota', () => {
  assert.equal(proxy.looksLikeWatchPlaylist('#EXTM3U\n#EXTINF:6,\nseg.ts'), true);
  assert.equal(proxy.looksLikeWatchPlaylist('\uFEFF  #EXTM3U'), true);
  assert.equal(proxy.looksLikeWatchPlaylist('G@\x47\x40\x11'), false);
  assert.equal(proxy.looksLikeWatchPlaylist(''), false);

  assert.equal(proxy.watchProxyRangeHeader(SIGNED, 'bytes=0-100'), undefined, 'playlist sem Range');
  assert.equal(
    proxy.watchProxyRangeHeader('https://vid1.hclod.qzz.io/st/seg-001.ts?md5=x', 'bytes=0-100'),
    'bytes=0-100',
    'segmento mantém Range',
  );
  assert.equal(proxy.shouldCacheWatchPlaylist(200), true);
  assert.equal(proxy.shouldCacheWatchPlaylist(206), false, '206 nunca cacheia');

  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'watchplayerRoutes.ts'), 'utf8');
  assert.match(src, /const headersTimer = setTimeout\(\(\) => headersController\.abort\(\), 15000\);/);
  assert.match(src, /clearTimeout\(headersTimer\)/, 'deadline de headers não mata pipe que progride');
  assert.match(src, /bodyIdleTimeoutMs: 15000,/);
  assert.match(src, /peekWatchPlaylistBody\(upstream\)/, 'peek extensionless presente');
  assert.match(src, /shouldCacheWatchPlaylist\(upstream\.status\)/);
  assert.match(src, /watchProxyRangeHeader\(url,/);
  assert.match(src, /invalidateWatchResignCache\(lastResign\.page, lastResign\.raw\)/);
  assert.match(src, /allowExpiredMs: WATCH_HLS_TOKEN_RESIGN_GRACE_MS/);
});

test('8: peek extensionless detecta playlist e preserva bytes do segmento', async () => {
  const playlistBody = '#EXTM3U\n#EXTINF:6,\nseg-001.ts\n';
  const peekedPlaylist = await proxy.peekWatchPlaylistBody(
    new Response(playlistBody, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
  );
  assert.equal(peekedPlaylist.isPlaylist, true);
  assert.equal(await peekedPlaylist.response.text(), playlistBody);

  const segment = new Uint8Array([0x47, 0x40, 0x11, 0x10, ...Array.from({ length: 100 }, (_, i) => i % 251)]);
  const peekedSegment = await proxy.peekWatchPlaylistBody(
    new Response(segment, { status: 206, headers: { 'content-type': 'application/octet-stream' } }),
  );
  assert.equal(peekedSegment.isPlaylist, false);
  assert.equal(peekedSegment.response.status, 206);
  assert.deepEqual(new Uint8Array(await peekedSegment.response.arrayBuffer()), segment);

  // Chave AES de 16 bytes: peek não consome nem classifica errado.
  const key = new Uint8Array(16).fill(7);
  const peekedKey = await proxy.peekWatchPlaylistBody(new Response(key, { status: 200 }));
  assert.equal(peekedKey.isPlaylist, false);
  assert.deepEqual(new Uint8Array(await peekedKey.response.arrayBuffer()), key);
});

// 10 — re-derivação por host+path+query sem assinatura
test('10: replacement casa host+path+query não-assinatura, não só pathname', () => {
  const fresh = [
    '#EXTM3U',
    '#EXTINF:6,',
    'https://outro.hclod.qzz.io/st/seg-001.ts?md5=novo&expires=111',
    '#EXTINF:6,',
    'https://vid1.hclod.qzz.io/st/seg-001.ts?v=720&md5=novo&expires=111',
    '#EXTINF:6,',
    'https://vid1.hclod.qzz.io/st/seg-001.ts?v=1080&md5=novo&expires=111',
  ].join('\n');
  const playlist = 'https://vid1.hclod.qzz.io/st/playlist.m3u8?md5=novo';
  assert.equal(
    proxy.findWatchPlaylistReplacement(fresh, playlist, 'https://vid1.hclod.qzz.io/st/seg-001.ts?v=1080&md5=velho&expires=1'),
    'https://vid1.hclod.qzz.io/st/seg-001.ts?v=1080&md5=novo&expires=111',
  );
  assert.equal(
    proxy.findWatchPlaylistReplacement(fresh, playlist, 'https://vid1.hclod.qzz.io/st/seg-001.ts?md5=velho'),
    null,
    'sem query não-assinatura não casa com variante ?v= nem com outro host',
  );
  // Só a assinatura muda: casa.
  const plain = '#EXTM3U\nseg-002.ts?md5=novo&expires=111\n';
  assert.equal(
    proxy.findWatchPlaylistReplacement(plain, playlist, 'https://vid1.hclod.qzz.io/st/seg-002.ts?md5=velho&expires=1'),
    'https://vid1.hclod.qzz.io/st/seg-002.ts?md5=novo&expires=111',
  );
});

// 11 — 403 inconclusivo: VIP não cacheia negativo; Watch tri-state
test('11: VIP 403 não cacheia ok:false e state devolve null; 404 cacheia', async () => {
  const origFetch = global.fetch;
  try {
    let calls = 0;
    global.fetch = async () => { calls++; return stubRes(403, 'recusado'); };
    assert.equal(await checks.checkVipMovieState(910001), null);
    assert.equal(await checks.checkVipMovieState(910001), null);
    assert.equal(calls, 2, '403 não vira negativo cacheado de 5min');
    assert.equal(await checks.checkVipMovie(910001), false, 'wrapper booleano preservado');
    assert.equal(calls, 3);

    calls = 0;
    global.fetch = async () => { calls++; return stubRes(404, 'não existe'); };
    assert.equal(await checks.checkVipMovieState(910002), false);
    assert.equal(await checks.checkVipMovieState(910002), false);
    assert.equal(calls, 1, 'ausência definitiva continua cacheada');

    // Temporada idem (irmão).
    calls = 0;
    global.fetch = async () => { calls++; return stubRes(401, 'recusado'); };
    assert.equal(await checks.checkVipSeasonState(910003, 1), null);
    assert.equal(await checks.checkVipSeasonState(910003, 1), null);
    assert.equal(calls, 2);
  } finally {
    global.fetch = origFetch;
  }
});

test('11: checkWatchPlayerMovieState devolve null inconclusivo, false só com prova', async () => {
  const origFetch = global.fetch;
  try {
    let calls = 0;
    global.fetch = async () => { calls++; return stubRes(403, 'recusado'); };
    assert.equal(await checks.checkWatchPlayerMovieState(920001), null);
    assert.equal(await checks.checkWatchPlayerMovieState(920001), null);
    assert.equal(calls, 2, 'inconclusivo não cacheia ausência');
    assert.equal(await checks.checkWatchPlayerMovie(920001), false, 'wrapper booleano preservado');

    calls = 0;
    global.fetch = async () => { calls++; return stubRes(404, 'não existe'); };
    assert.equal(await checks.checkWatchPlayerMovieState(920002), false);
    assert.equal(await checks.checkWatchPlayerMovieState(920002), false);
    assert.equal(calls, 1);
  } finally {
    global.fetch = origFetch;
  }
});
