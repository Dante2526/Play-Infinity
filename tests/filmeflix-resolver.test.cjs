const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const esbuild = require('esbuild');

function loadResolver() {
  const root = path.resolve(__dirname, '..');
  const entry = path.join(root, 'server/services/filmeflixResolver.ts');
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
  api.clearFilmeFlixCache();
});

afterEach(() => {
  global.fetch = origFetch;
});

test('slugifyFilmeFlixTitle normaliza acentos, pontuação e & para slug FilmeFlix', () => {
  assert.equal(api.slugifyFilmeFlixTitle('Dexter: Ressurreição'), 'dexter-ressurreicao');
  assert.equal(api.slugifyFilmeFlixTitle('Deadpool & Wolverine'), 'deadpool-e-wolverine');
});

test('parseDooplayOptions prioriza estritamente Dublado PT-BR sobre Legendado (inclusive em .server/flags) e VidMoly dentro do mesmo áudio', () => {
  const html = `
    <li id='player-option-trailer' class='dooplay_player_option' data-type='tv' data-post='3405' data-nume='trailer'><span class='title'>Trailer</span></li>
    <li id='player-option-1' class='dooplay_player_option' data-type='tv' data-post='3405' data-nume='1'><span class='title'>Vidmoly</span><span class='server'>Legendado</span></li>
    <li id='player-option-2' class='dooplay_player_option' data-type='tv' data-post='3405' data-nume='2'><span class='title'>Player 2</span><span class='server'>Dublado</span></li>
    <li id='player-option-3' class='dooplay_player_option' data-type='tv' data-post='3405' data-nume='3'><span class='title'>Player 3 - Dublado</span><span class='server'>vidmoly.org</span></li>
  `;
  const opts = api.parseDooplayOptions(html);
  assert.equal(opts.length, 3);
  assert.equal(opts[0].nume, '3', 'Dublado com dica explícita VidMoly vem primeiro');
  assert.equal(opts[0].audio, 'dub');
  assert.equal(opts[1].nume, '2', 'Demais opções Dublado vêm antes de Legendado');
  assert.equal(opts[1].audio, 'dub');
  assert.equal(opts[2].nume, '1', 'Opção com Legendado em .server nunca deve virar dub');
  assert.equal(opts[2].audio, 'leg');
});

test('resolveFilmeFlixStream descarta embed blacklisted, extrai VidMoly m3u8 e deduplica em voo', async () => {
  let pageCalls = 0;
  const epHtml = `
    <li id='player-option-1' class='dooplay_player_option' data-type='tv' data-post='3405' data-nume='1'><span class='title'>Opção 1 - Dublado</span></li>
    <li id='player-option-2' class='dooplay_player_option' data-type='tv' data-post='3405' data-nume='2'><span class='title'>Opção 2 - Dublado</span></li>
  `;
  const m3u8Url = 'https://prx-1562-ant-o.vmpx.online/hls2/04/03038/abc_n/master.m3u8?t=tok123&e=43200';
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u === 'https://filmeflix.boats/episodios/dexter-ressurreicao-1x10/') {
      pageCalls++;
      return new Response(epHtml, { status: 200 });
    }
    if (u === 'https://filmeflix.boats/wp-admin/admin-ajax.php') {
      const body = String(init?.body || '');
      if (body.includes('nume=1')) {
        // Opção 1 aponta para domínio banido na blacklist — deve ser descartada!
        return new Response(JSON.stringify({ embed_url: 'https://superflixapi.top/e/abc', type: 'iframe' }), { status: 200 });
      }
      return new Response(JSON.stringify({ embed_url: 'https://vidmoly.org/embed-abc123.html', type: 'iframe' }), { status: 200 });
    }
    if (u === 'https://vidmoly.org/embed-abc123.html') {
      return new Response(`<script>sources: [{file:"${m3u8Url}"}]</script>`, { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  const [r1, r2] = await Promise.all([
    api.resolveFilmeFlixStream({ id: 259909, type: 'tv', season: 1, episode: 10, name: 'Dexter: Ressurreição' }),
    api.resolveFilmeFlixStream({ id: 259909, type: 'tv', season: 1, episode: 10, name: 'Dexter: Ressurreição' }),
  ]);

  assert.equal(pageCalls, 1, 'chamadas concorrentes devem compartilhar a mesma promessa em voo');
  assert.equal(r1.available, true);
  assert.equal(r1.audio, 'dub');
  assert.equal(r1.m3u8, m3u8Url);
  assert.deepEqual(r1, r2);
});

test('extractVidmolyM3u8 rejeita hosts fora da allowlist VidMoly/vmpx.online e aceita barras JSON escapadas', () => {
  assert.equal(api.extractVidmolyM3u8('file:"https://evil.example.com/a/master.m3u8"'), null);
  assert.equal(api.extractVidmolyM3u8('file:"http://prx-1.vmpx.online/a/master.m3u8"'), null);
  assert.equal(
    api.extractVidmolyM3u8('file:"https://prx-1.vmpx.online/hls2/01/abc/master.m3u8?t=1"'),
    'https://prx-1.vmpx.online/hls2/01/abc/master.m3u8?t=1'
  );
  assert.equal(
    api.extractVidmolyM3u8('file:"https:\\/\\/prx-2.vmpx.online\\/hls2\\/01\\/xyz\\/master.m3u8?t=2"'),
    'https://prx-2.vmpx.online/hls2/01/xyz/master.m3u8?t=2'
  );
});

test('resolveFilmeFlixStream bloqueia open-redirect SSRF no embed VidMoly', async () => {
  const epHtml = `<li class='dooplay_player_option' data-type='tv' data-post='99' data-nume='1'><span class='title'>Dublado</span></li>`;
  global.fetch = async (url) => {
    const u = String(url);
    if (u === 'https://filmeflix.boats/episodios/teste-ssrf-1x1/') return new Response(epHtml, { status: 200 });
    if (u === 'https://filmeflix.boats/wp-admin/admin-ajax.php') {
      return new Response(JSON.stringify({ embed_url: 'https://vidmoly.org/embed-ssrf.html' }), { status: 200 });
    }
    if (u === 'https://vidmoly.org/embed-ssrf.html') {
      return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/internal.m3u8' } });
    }
    throw new Error('SSRF redirect followed to unexpected URL: ' + u);
  };
  const res = await api.resolveFilmeFlixStream({ id: 999999, type: 'tv', season: 1, episode: 1, name: 'Teste SSRF' });
  assert.equal(res.available, false);
});

test('wrapper HTML usa no-referrer, responde aos comandos da skin e emite WATCHPLAY_STATUS sem scripts externos', () => {
  const html = api.buildFilmeFlixWrapperHtml('https://prx-1.vmpx.online/hls2/01/abc/master.m3u8?t=1', 90, 'dub');
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /src="\/api\/byse-hls\.js"/);
  assert.doesNotMatch(html, /window\.open|<iframe|https:\/\/.*<script/);

  const listeners = {}, messages = [], winListeners = {};
  const parent = { postMessage: (x) => messages.push(x) };
  const v = {
    currentTime: 0, readyState: 1, duration: 2400, paused: true, muted: false, volume: 1,
    buffered: { length: 0 },
    addEventListener: (k, f) => ((listeners[k] ||= []).push(f)),
    canPlayType: () => true,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
    load() {},
  };
  const window = { parent, location: { href: 'https://play-infinity.stream/api/filmeflix-proxy-iframe' }, addEventListener: (k, f) => (winListeners[k] = f), Hls: undefined };
  let status;
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  vm.runInNewContext(script, {
    window,
    document: { getElementById: () => v },
    setInterval: (f) => { status = f; return 1; },
    clearInterval: () => {},
  });

  listeners.loadedmetadata.forEach((fn) => fn());
  assert.equal(v.currentTime, 90);

  const cmd = (data) => winListeners.message({ source: parent, data });
  cmd({ type: 'PLAY' });
  assert.equal(v.paused, false);
  cmd({ type: 'PAUSE' });
  assert.equal(v.paused, true);
  // Regressão crítica: evento canplay disparado após PAUSE jamais pode despausar sozinho
  listeners.canplay.forEach((fn) => fn());
  assert.equal(v.paused, true, 'canplay após PAUSE do usuário não deve reiniciar reprodução');
  cmd({ type: 'SEEK_ABSOLUTE', time: 400 });
  assert.equal(v.currentTime, 400);
  cmd({ type: 'SKIP_INTRO', seconds: 75 });
  assert.equal(v.currentTime, 475);

  status();
  const last = messages.at(-1);
  assert.equal(last.type, 'WATCHPLAY_STATUS');
  assert.equal(last.currentTime, 475);
  assert.equal(last.audioMode, 'dub');

  listeners.play.forEach((fn) => fn());
  assert.ok(messages.some((m) => m.type === 'WATCHPLAY_VIDEO_PLAYING'));
  listeners.pause.forEach((fn) => fn());
  assert.ok(messages.some((m) => m.type === 'WATCHPLAY_VIDEO_PAUSED'));
  listeners.ended.forEach((fn) => fn());
  assert.ok(messages.some((m) => m.type === 'WATCHPLAY_VIDEO_ENDED'));
});
