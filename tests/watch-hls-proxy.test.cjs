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
const health = load('src/services/playbackHealth.ts', { 'import.meta.env.VITE_PROXY_URL': '""' });

const PAGE = 'https://v2.watchplay.shop/tvshow/1/1/1';
const PLAYLIST = 'https://vid1.hclod.qzz.io/st/_s3_/t01/1/s1e1/playlist.m3u8?md5=segredo&expires=9999999999';

test('allowlist: só CDN do Watch entra como entrada do proxy', () => {
  assert.equal(proxy.isWatchProxyEntryUrl(PLAYLIST), true);
  assert.equal(proxy.isWatchProxyEntryUrl('https://v2.watchplay.shop/movie/1'), true);
  assert.equal(proxy.isWatchProxyEntryUrl('https://evil.example.com/playlist.m3u8'), false);
  assert.equal(proxy.isWatchProxyEntryUrl('http://vid1.hclod.qzz.io/playlist.m3u8'), false);
  assert.equal(proxy.isWatchProxyEntryUrl('https://hclod.qzz.io.evil.com/playlist.m3u8'), false);
  assert.equal(proxy.isWatchCdnHost('vid7102402.hclod.qzz.io'), true);
  assert.equal(proxy.isWatchCdnHost('nothclod.qzz.io'), false);
});

test('token opaco: URL assinada não vaza e adulteração/expiração recusam', () => {
  const tok = proxy.mintWatchHlsToken({ u: PLAYLIST, p: PAGE });
  assert.ok(!tok.includes('md5') && !tok.includes('hclod') && !tok.includes('segredo'));
  const parsed = proxy.parseWatchHlsToken(tok);
  assert.equal(parsed.u, PLAYLIST);
  assert.equal(parsed.p, PAGE);
  assert.equal(proxy.parseWatchHlsToken((tok.slice(0, 10) + (tok[10] === 'A' ? 'B' : 'A') + tok.slice(11))), null);
  // TTL 8h (filme longo + pausa): +7h ainda vale, +9h expira.
  assert.ok(proxy.parseWatchHlsToken(tok, Date.now() + 7 * 60 * 60 * 1000));
  assert.equal(proxy.parseWatchHlsToken(tok, Date.now() + 9 * 60 * 60 * 1000), null);
  assert.equal(proxy.parseWatchHlsToken('lixo'), null);
});

test('rewrite de playlist: variantes, segmentos, chave e init viram token com pai', () => {
  const text = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=2000000',
    '720p/index.m3u8?md5=abc&expires=999',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin?md5=abc"',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:6.0,',
    'seg-001.ts?md5=abc&expires=999',
    '#EXTINF:6.0,',
    'https://vid1.hclod.qzz.io/st/_s3_/t01/1/s1e1/seg-002.ts?md5=abc',
  ].join('\n');
  const out = proxy.rewriteWatchPlaylist(text, PLAYLIST, { page: PAGE });
  assert.ok(!out.includes('md5='), 'nenhuma assinatura sobra na playlist servida');
  assert.ok(!out.includes('hclod.qzz.io'));
  const toks = [...out.matchAll(/\/api\/watch-hls\?tok=([A-Za-z0-9_-]+)/g)].map(m => proxy.parseWatchHlsToken(m[1]));
  assert.equal(toks.length, 5);
  assert.ok(toks.every(t => t && t.parent === PLAYLIST && t.p === PAGE));
  assert.ok(toks.some(t => t.u.endsWith('/720p/index.m3u8?md5=abc&expires=999')));
  assert.ok(toks.some(t => t.u.includes('key.bin')));
});

test('rewrite em HTML/JSON: URL assinada some, resto intacto', () => {
  const html = `<script>createMyPlayer({url:"https:\\/\\/vid1.hclod.qzz.io\\/st\\/playlist.m3u8?md5=segredo&expires=999"});</script>`;
  const out = proxy.rewriteWatchStreamUrlsInText(html, { page: PAGE });
  assert.ok(!out.includes('segredo') && !out.includes('hclod'));
  assert.match(out, /\/api\/watch-hls\?tok=/);
  const json = proxy.deepRewriteWatchStreamUrls({ data: { signed_url: PLAYLIST, title: 'X' } }, { page: PAGE });
  assert.match(json.data.signed_url, /^\/api\/watch-hls\?tok=/);
  assert.equal(json.data.title, 'X');
  // Host fora da allowlist não é reescrito.
  assert.equal(
    proxy.rewriteWatchStreamUrlsInText('https://evil.example.com/a/playlist.m3u8?md5=x'),
    'https://evil.example.com/a/playlist.m3u8?md5=x',
  );
});

test('re-assinatura: strip da assinatura, signed_url nova, reuso curto, falha = null', async () => {
  proxy.clearWatchResignCacheForTest();
  assert.equal(
    proxy.stripWatchSignatureParams(PLAYLIST),
    'https://vid1.hclod.qzz.io/st/_s3_/t01/1/s1e1/playlist.m3u8',
  );
  assert.equal(proxy.shouldResignWatchStatus(403), true);
  assert.equal(proxy.shouldResignWatchStatus(401), true);
  assert.equal(proxy.shouldResignWatchStatus(404), false);

  let calls = 0;
  const fetchOk = async (url) => {
    calls++;
    const u = new URL(url);
    assert.equal(u.searchParams.get('action_secure_sign'), '1');
    assert.ok(!u.searchParams.get('raw_url').includes('md5'));
    return { status: 200, headers: new Headers(), text: async () => JSON.stringify({ signed_url: PLAYLIST.replace('segredo', 'novo') }) };
  };
  const signed = await proxy.resignWatchUrl(PAGE, proxy.stripWatchSignatureParams(PLAYLIST), fetchOk);
  assert.ok(signed.includes('md5=novo'));
  const again = await proxy.resignWatchUrl(PAGE, proxy.stripWatchSignatureParams(PLAYLIST), fetchOk);
  assert.equal(again, signed);
  assert.equal(calls, 1, 'rajada reusa a assinatura por 60s, sem martelar o Watch');

  proxy.clearWatchResignCacheForTest();
  assert.equal(await proxy.resignWatchUrl(PAGE, 'https://vid1.hclod.qzz.io/x.m3u8', async () => ({ status: 500, headers: new Headers(), text: async () => '' })), null);
  assert.equal(await proxy.resignWatchUrl('https://evil.example.com/', 'https://vid1.hclod.qzz.io/x.m3u8', fetchOk), null);
});

test('re-derivação de segmento na playlist fresca pelo pathname', () => {
  const fresh = '#EXTM3U\n#EXTINF:6,\nseg-001.ts?md5=novo&expires=111\n#EXTINF:6,\nseg-002.ts?md5=novo\n';
  const found = proxy.findWatchPlaylistReplacement(
    fresh,
    'https://vid1.hclod.qzz.io/st/playlist.m3u8?md5=novo',
    'https://vid1.hclod.qzz.io/st/seg-002.ts?md5=velho&expires=1',
  );
  assert.equal(found, 'https://vid1.hclod.qzz.io/st/seg-002.ts?md5=novo');
  assert.equal(proxy.findWatchPlaylistReplacement(fresh, PLAYLIST, 'https://vid1.hclod.qzz.io/st/seg-999.ts'), null);
});

test('health honesto: 401/403 = unknown, 404/410 = dead, 200 HLS = live', async () => {
  const html = `<!doctype html><html><body>${'x'.repeat(400)}<script>createMyPlayer({url:"${PLAYLIST}"})</script></body></html>`;
  const origFetch = global.fetch;
  try {
    for (const [status, expected] of [[403, 'unknown'], [401, 'unknown'], [404, 'dead'], [410, 'dead'], [429, 'unknown'], [500, 'unknown']]) {
      global.fetch = async () => ({ status, ok: false, headers: new Headers(), text: async () => 'erro' });
      assert.equal(await checks.verifyWatchPlayerHtmlStreamVerdict(html, 1000), expected, `status ${status}`);
    }
    global.fetch = async () => ({ status: 200, ok: true, headers: new Headers({ 'content-type': 'application/vnd.apple.mpegurl' }), text: async () => '#EXTM3U\n#EXT-X-VERSION:3\n' });
    assert.equal(await checks.verifyWatchPlayerHtmlStreamVerdict(html, 1000), 'live');
  } finally {
    global.fetch = origFetch;
  }
});

test('cascata: Watch atrás dos provados no mesmo áudio, sem descer dublado→legendado', () => {
  const keys = ['srv_byse', 'srv_saimo_hls', 'srv_mixdrop', 'srv_streamtape', 'srv_vidara', 'srv_lulu', 'srv_vip', 'srv_watchplay'];
  const hints = Object.fromEntries(keys.map(k => [k, { listed: true, warm: true, audioPriority: 0 }]));
  const ordered = startup.startupOrder(keys, hints);
  assert.equal(ordered.at(-1), 'srv_watchplay');
  assert.ok(ordered.indexOf('srv_mixdrop') < ordered.indexOf('srv_watchplay'));
  assert.ok(ordered.indexOf('srv_vidara') < ordered.indexOf('srv_watchplay'));

  // Watch dublado confirmado continua na frente de legendado provado.
  const mixed = startup.orderStartupCandidates(
    ['srv_mixdrop', 'srv_watchplay'],
    { srv_mixdrop: { state: 'available', audio: 'leg' }, srv_watchplay: { state: 'available', audio: 'dub' } },
    {},
  );
  assert.deepEqual(mixed, ['srv_watchplay', 'srv_mixdrop']);

  // Mesmo áudio e mesma saúde: provado primeiro, Watch por último.
  const sameTier = startup.orderStartupCandidates(
    ['srv_watchplay', 'srv_mixdrop', 'srv_vidara'],
    {
      srv_watchplay: { state: 'available', audio: 'dub' },
      srv_mixdrop: { state: 'available', audio: 'dub' },
      srv_vidara: { state: 'available', audio: 'dub' },
    },
    {},
  );
  assert.equal(sameTier.at(-1), 'srv_watchplay');

  // Watch provado não perde pra desconhecido (só ele tem = abre nele).
  const onlyWatch = startup.orderStartupCandidates(
    ['srv_mixdrop', 'srv_watchplay'],
    { srv_mixdrop: { state: 'unknown', audio: 'dub' }, srv_watchplay: { state: 'available', audio: 'dub' } },
    {},
  );
  assert.equal(onlyWatch[0], 'srv_watchplay');

  // rankPlaybackServers (fallback do modal) idem.
  const ranked = health.rankPlaybackServers(
    [{ key: 'srv_watchplay' }, { key: 'srv_mixdrop' }],
    {
      srv_watchplay: { state: 'available', checkedAt: Date.now(), reason: 'x' },
      srv_mixdrop: { state: 'available', checkedAt: Date.now(), reason: 'x' },
    },
  );
  assert.equal(ranked.at(-1).key, 'srv_watchplay');
});

test('troca manual pro Watch é respeitada na abertura', async () => {
  const keys = ['srv_mixdrop', 'srv_watchplay'];
  const hints = {
    srv_mixdrop: { listed: true, warm: true, audioPriority: 0 },
    srv_watchplay: { listed: true, warm: true, audioPriority: 0 },
  };
  const fetcher = async (raw) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) {
      return Response.json({ identity: 'tv:1:1:1', servers: hints });
    }
    const key = url.searchParams.get('servers');
    return Response.json({ identity: 'tv:1:1:1', servers: { [key]: { state: 'available', checkedAt: Date.now(), reason: 'fixture' } } });
  };
  const plan = await startup.preparePlaybackStartup(
    { id: '1', type: 'tv', season: 1, episode: 1, keys, preferred: 'srv_watchplay', userPreferred: true },
    new AbortController().signal, () => {}, fetcher,
  );
  assert.equal(plan.selected, 'srv_watchplay');
  assert.ok(plan.candidates.includes('srv_mixdrop'), 'cascata continua com os demais');
});

test('seletor: Watch é o último da lista (série e filme)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'playerServers.ts'), 'utf8');
  const watchPush = src.indexOf('list.push({\n    key: "srv_watchplay"');
  const streamberryPush = src.indexOf("key: 'srv_vidara'");
  assert.ok(watchPush > streamberryPush && streamberryPush > 0, 'Watch entra depois de Vidara/Lulu');
  assert.equal((src.match(/key: "srv_watchplay"/g) || []).length, 1, 'uma entrada só, fora das listas base');
});

test('rota do proxy: guardas presentes (allowlist, privado, resign 1x, sem log de URL)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'watchplayerRoutes.ts'), 'utf8');
  assert.match(src, /router\.get\("\/api\/watch-hls"/);
  assert.match(src, /isPrivateOrLocalHost\(upstreamHost\)/);
  assert.match(src, /shouldResignWatchStatus\(upstream\.status\)/);
  assert.match(src, /pipeUpstreamToResponse\(nodeStream, res/);
  assert.ok(!src.includes('${testUrl}'), 'log nunca interpola a URL assinada (só host/status)');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.ts'), 'utf8');
  assert.match(server, /req\.path\.startsWith\("\/watch-hls"\)/, 'limite de streaming, não o de scraping');
});
