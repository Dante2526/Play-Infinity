const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');

function loadResolver() {
  const root = path.resolve(__dirname, '..');
  const entry = path.join(__dirname, '..', 'server/services/streamberryResolver.ts');
  const out = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['../utils/helpers'],
  });
  const mod = { exports: {} };
  const stubRequire = (id) => {
    if (id.includes('utils/helpers')) {
      return { isPrivateOrLocalHost: async (h) => h === '127.0.0.1' || h === 'localhost' };
    }
    return require(id);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', out.outputFiles[0].text)(
    stubRequire,
    mod,
    mod.exports,
    entry,
    path.dirname(entry)
  );
  return mod.exports;
}

const api = loadResolver();
const origFetch = global.fetch;

beforeEach(() => {
  api.clearStreamberryCache();
});

afterEach(() => {
  global.fetch = origFetch;
});

test('slugifyStreamberryTitle normaliza acentos e caracteres especiais', () => {
  assert.equal(api.slugifyStreamberryTitle('Cara-de-Barro'), 'cara-de-barro');
  assert.equal(api.slugifyStreamberryTitle('Dexter: Ressurreição - T1'), 'dexter-ressurreicao');
});

test('extractStreamberryCatalogIds prioriza estritamente Dublado PT-BR e ignora domínios da blacklist', async () => {
  global.fetch = async (url) => {
    assert.equal(String(url), 'https://streamberry.com.br/api/v1/movies/cara-de-barro-1400940');
    return new Response(JSON.stringify({
      title: 'Cara-de-Barro',
      tmdbId: 1400940,
      players: [
        { serverName: 'BYSE LEG', embedUrl: 'https://byseqekaho.com/e/leg999', audioType: 'LEGENDADO', isActive: true },
        { serverName: 'DOOD DUB', embedUrl: 'https://doodstream.com/e/banido', audioType: 'DUBLADO', isActive: true },
        { serverName: 'BYSE DUB', embedUrl: 'https://byseqekaho.com/e/q3xh29saa927/CLAYFACE_DUB', audioType: 'DUBLADO', isActive: true },
        { serverName: 'MIXDROP DUB', embedUrl: 'https://mixdrop.co/e/md123abc', audioType: 'DUBLADO', isActive: true },
      ],
    }), { status: 200 });
  };

  const cat = await api.fetchStreamberryPlayers({ id: 1400940, type: 'movie', name: 'Cara-de-Barro' });
  assert.ok(!cat.players.some((p) => p.embedUrl.includes('doodstream')), 'DoodStream deve ser descartado');
  const ids = api.extractStreamberryCatalogIds(cat.players);
  assert.equal(ids.audio, 'Dublado');
  assert.equal(ids.byse, 'q3xh29saa927');
  assert.equal(ids.mixdrop, 'md123abc');
});

test('resolveStreamberryProviderStream resolve Vidara via POST /api/stream priorizando Dublado', async () => {
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/api/v1/movies/cara-de-barro-1400940')) {
      return new Response(JSON.stringify({
        title: 'Cara-de-Barro',
        tmdbId: 1400940,
        players: [
          { serverName: 'VIDARA LEG', embedUrl: 'https://czzbgnw.com/e/LEG111', audioType: 'LEGENDADO', isActive: true },
          { serverName: 'VIDARA DUB', embedUrl: 'https://czzbgnw.com/e/WNSL2q0fvzJf', audioType: 'DUBLADO', isActive: true },
        ],
      }), { status: 200 });
    }
    if (u === 'https://czzbgnw.com/api/stream' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body || '{}'));
      assert.equal(body.filecode, 'WNSL2q0fvzJf');
      // Payload igual ao embed no navegador: detectCodecs() só devolve
      // subconjunto de ['av1','h265'] — geralmente [].
      assert.equal(body.device, 'web');
      assert.deepEqual(body.codecs, []);
      return new Response(JSON.stringify({
        streaming_url: 'https://s10-s251300.s1q2105.com/hls/abc/master.m3u8?token=xyz',
      }), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  const res = await api.resolveStreamberryProviderStream({ id: 1400940, type: 'movie', name: 'Cara-de-Barro', provider: 'vidara' });
  assert.equal(res.available, true);
  assert.equal(res.audio, 'dub');
  assert.equal(res.m3u8, 'https://s10-s251300.s1q2105.com/hls/abc/master.m3u8?token=xyz');
});

test('resolveStreamberryProviderStream resolve Lulu via unpack Dean Edwards e bloqueia redirect SSRF', async () => {
  const packed = `eval(function(p,a,c,k,e,d){return p}('0:"1://2.3-4.5/6/7.8"',9,9,'file|https|cdn1|cdn|tnmr|org|hls|master|m3u8'.split('|'),0,{}))`;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/v1/movies/cara-de-barro-1400940')) {
      return new Response(JSON.stringify({
        title: 'Cara-de-Barro',
        tmdbId: 1400940,
        players: [
          { serverName: 'LULU DUB', embedUrl: 'https://lplaygo.com/e/ikrqsi76sua5', audioType: 'DUBLADO', isActive: true },
        ],
      }), { status: 200 });
    }
    // lplaygo.com redireciona p/ luplaylu.com (host atual do embed Lulu).
    if (u === 'https://lplaygo.com/e/ikrqsi76sua5') {
      return new Response(null, { status: 302, headers: { location: 'https://luplaylu.com/e/ikrqsi76sua5' } });
    }
    if (u === 'https://luplaylu.com/e/ikrqsi76sua5') {
      return new Response(`<script>${packed}</script>`, { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  const res = await api.resolveStreamberryProviderStream({ id: 1400940, type: 'movie', name: 'Cara-de-Barro', provider: 'lulu' });
  assert.equal(res.available, true);
  assert.equal(res.audio, 'dub');
  assert.equal(res.m3u8, 'https://cdn1.cdn-tnmr.org/hls/master.m3u8');

  // Redirect SSRF deve ser bloqueado
  global.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } });
  const ssrf = await api.extractLuluM3u8('https://lplaygo.com/e/ssrf99');
  assert.equal(ssrf, null);
});

test('wrapper HTML respeita PAUSE (canplay não despausa) e usa 40s no SKIP_INTRO', () => {
  const html = api.buildStreamberryWrapperHtml('/api/streamberry-hls?u=x&sig=y', 60, 'dub', 'Vidara HD');
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /src="\/api\/player-assets\/hls-[^"]+\.js"/);

  const listeners = {}, messages = [], winListeners = {};
  const parent = { postMessage: (x) => messages.push(x) };
  const v = {
    currentTime: 0, readyState: 1, duration: 3600, paused: true, muted: false, volume: 1,
    buffered: { length: 0 },
    addEventListener: (k, f) => ((listeners[k] ||= []).push(f)),
    canPlayType: () => true,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {},
  };
  const window = { parent, location: { href: 'https://play-infinity.stream/api/streamberry-proxy-iframe' }, addEventListener: (k, f) => (winListeners[k] = f), Hls: undefined };
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  vm.runInNewContext(script, {
    window,
    document: { getElementById: () => v },
    setInterval: () => 1,
    clearInterval: () => {},
  });

  listeners.loadedmetadata.forEach((fn) => fn());
  assert.equal(v.currentTime, 60);
  const cmd = (data) => winListeners.message({ source: parent, data });
  cmd({ type: 'PLAY' });
  assert.equal(v.paused, false);
  cmd({ type: 'PAUSE' });
  assert.equal(v.paused, true);
  listeners.canplay.forEach((fn) => fn());
  assert.equal(v.paused, true, 'canplay após PAUSE nunca deve despausar');
  cmd({ type: 'SKIP_INTRO' });
  assert.equal(v.currentTime, 100);
});

test('Vidara extrai candidatos em série e para no 429 (rate-limit por IP)', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'server/services/streamberryResolver.ts'), 'utf8');
  // Branch serial do Vidara existe e o Promise.any ficou só pro Lulu.
  assert.match(src, /opts\.provider === "vidara"[\s\S]{0,900}for \(const cand of batch\)/);
  assert.match(src, /extracted\?\.rateLimited\) \{ sawRateLimited = true; break; \}/);
  assert.match(src, /rateLimited: true/);
  const vidaraBranch = src.slice(src.indexOf('if (opts.provider === "vidara")'), src.indexOf('} else {', src.indexOf('if (opts.provider === "vidara")')));
  assert.ok(!vidaraBranch.includes('Promise.any'), 'Vidara não pode extrair em paralelo (429 em todos)');
});

test('Vidara segue o host espelho anunciado no embed (host antigo = 429 sempre)', async () => {
  const calls = [];
  global.fetch = async (url, init) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('/api/v1/series/rauls-336108')) {
      return new Response(JSON.stringify({
        title: 'Rauls', tmdbId: 336108,
        seasons: [{ seasonNumber: 1, episodes: [{ episodeNumber: 1, players: [
          { serverName: 'VIDARA DUB', embedUrl: 'https://czzbgnw.com/e/ABC123xyz', audioType: 'DUBLADO', isActive: true },
        ] }] }],
      }), { status: 200 });
    }
    if (u === 'https://czzbgnw.com/e/ABC123xyz') {
      return new Response(
        "<script>var MIRROR = 'https://espelho-exemplo.com/e/ABC123xyz';</script>",
        { status: 200, headers: { 'set-cookie': 'sess=1; Path=/' } }
      );
    }
    if (u === 'https://espelho-exemplo.com/e/ABC123xyz') {
      return new Response('<html>player</html>', { status: 200, headers: { 'set-cookie': 'sess=2; Path=/' } });
    }
    if (u === 'https://espelho-exemplo.com/api/stream' && init?.method === 'POST') {
      assert.match(String(init.headers.Cookie || ''), /sess=2/);
      return new Response(JSON.stringify({
        streaming_url: 'https://cdn1.s1q2105.com/hls/abc/master.m3u8',
      }), { status: 200 });
    }
    if (u === 'https://czzbgnw.com/api/stream') {
      return new Response('Too many requests', { status: 429 });
    }
    return new Response('Not Found', { status: 404 });
  };

  const res = await api.resolveStreamberryProviderStream({ id: 336108, type: 'tv', season: 1, episode: 1, name: 'Rauls', provider: 'vidara' });
  assert.equal(res.available, true);
  assert.equal(res.audio, 'dub');
  assert.equal(res.referer, 'https://espelho-exemplo.com/');
  assert.ok(!calls.includes('https://czzbgnw.com/api/stream'), 'não POSTa no host antigo');
  // Espelho de outro filecode é descartado.
  assert.equal(api.parseVidaraMirrorUrl("var MIRROR = 'https://x.com/e/OUTRO';", 'ABC123xyz'), null);
  assert.equal(api.parseVidaraMirrorUrl("var MIRROR = 'https://x.com/e/ABC123xyz';", 'ABC123xyz'), 'https://x.com/e/ABC123xyz');
  // Referer do espelho rotativo é aceito no proxy assinado.
  assert.equal(api.isStreamberryRefererUrl('https://espelho-exemplo.com/'), true);
});

test('Vidara: fila serial global + backoff de 429 compartilhado entre workers', () => {
  const src = require('node:fs').readFileSync(path.join(__dirname, '..', 'server/services/streamberryResolver.ts'), 'utf8');
  assert.match(src, /enqueueVidaraExtraction/);
  assert.match(src, /VIDARA_RATE_LIMIT_KEY/);
  assert.match(src, /recordVidaraRateLimited\(\)/);
  assert.match(src, /vidaraRateLimitedUntil\(\) > Date\.now\(\)/);
  assert.match(src, /vidaraSessions/);
});
