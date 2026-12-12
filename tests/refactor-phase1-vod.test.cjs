const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

function loadTs(rel) {
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', rel)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const m = new Module(__filename, module);
  m._compile(build.outputFiles[0].text, __filename);
  return m.exports;
}

const integration = loadTs('src/utils/playerIntegration.ts');
const serverKeys = loadTs('src/utils/playerServerKeys.ts');
const serverBlocks = loadTs('src/services/serverBlocksClient.ts');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// --- Item 1: helpers puros extraídos ---------------------------------------

test('formatTime compartilhado: mesmos resultados do modal/skin', () => {
  assert.equal(integration.formatTime(0), '00:00');
  assert.equal(integration.formatTime(65), '01:05');
  assert.equal(integration.formatTime(3661), '1:01:01');
  assert.equal(integration.formatTime(-5), '00:00');
  assert.equal(integration.formatTime(NaN), '00:00');
});

test('extractSrcFromInput: iframe completo e URL crua', () => {
  assert.equal(integration.extractSrcFromInput('<iframe src="https://x.test/v"></iframe>'), 'https://x.test/v');
  assert.equal(integration.extractSrcFromInput("  https://x.test/v  "), 'https://x.test/v');
});

test('parseMediaFromUrl: anime-stream, tv e movie', () => {
  assert.deepEqual(
    integration.parseMediaFromUrl('/api/anime-stream?type=tv&id=42&s=2&e=7'),
    { isSeries: true, id: '42', season: 2, episode: 7 },
  );
  assert.deepEqual(
    integration.parseMediaFromUrl('https://x.test/tv/123/3/4'),
    { isSeries: true, id: '123', season: 3, episode: 4 },
  );
  assert.deepEqual(
    integration.parseMediaFromUrl('https://x.test/movie/999'),
    { isSeries: false, id: '999', season: 1, episode: 1 },
  );
});

test('chaves de servidor: saimo legado/variantes, anidigital e skin', () => {
  assert.equal(serverKeys.isSaimoServerKey('srv_saimo'), true);
  assert.equal(serverKeys.isSaimoServerKey('srv_saimo_hls'), true);
  assert.equal(serverKeys.isSaimoServerKey('srv_saimo_mp4'), true);
  assert.equal(serverKeys.isSaimoServerKey('srv_byse'), false);
  assert.equal(serverKeys.isSaimoServerKey(null), false);
  assert.equal(serverKeys.isAnidigitalServerKey('srv_anidigital'), true);
  assert.equal(serverKeys.isSkinSupportedServerKey('srv_byse'), true);
  assert.equal(serverKeys.isSkinSupportedServerKey('srv_saimo_mp4'), true);
  assert.equal(serverKeys.isSkinSupportedServerKey('srv_desconhecido'), false);
});

test('isSuperflixUrl e isBlockedByAdmin preservados', () => {
  assert.equal(serverKeys.isSuperflixUrl('https://superflix.top/movie/1'), true);
  assert.equal(serverKeys.isSuperflixUrl('https://x.test/sfapi'), true);
  assert.equal(serverKeys.isSuperflixUrl('https://v1.watchplay.shop/movie/1'), false);
  assert.equal(serverKeys.isSuperflixUrl(''), false);
  assert.equal(serverKeys.isBlockedByAdmin('srv_byse', new Set(['srv_byse'])), true);
  // Bloqueio da chave legada cobre as variantes Saimo.
  assert.equal(serverKeys.isBlockedByAdmin('srv_saimo_hls', new Set(['srv_saimo'])), true);
  assert.equal(serverKeys.isBlockedByAdmin('srv_byse', new Set()), false);
  assert.equal(serverKeys.isBlockedByAdmin(null, new Set(['srv_byse'])), false);
});

// --- Item 2: serverBlocksClient ---------------------------------------------

test('fetchBlockedServers: cache, forceRefresh e fail-open', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  let fail = false;
  global.fetch = async () => {
    calls++;
    if (fail) throw new Error('rede');
    return { ok: true, json: async () => ({ blockedServerKeys: ['srv_byse'] }) };
  };
  try {
    const first = await serverBlocks.fetchBlockedServers(990001);
    assert.deepEqual([...first], ['srv_byse']);
    const cached = await serverBlocks.fetchBlockedServers(990001);
    assert.deepEqual([...cached], ['srv_byse']);
    assert.equal(calls, 1, 'segunda chamada usa cache');
    await serverBlocks.fetchBlockedServers(990001, true);
    assert.equal(calls, 2, 'forceRefresh refaz a busca');
    fail = true;
    const failOpen = await serverBlocks.fetchBlockedServers(990001, true);
    assert.deepEqual([...failOpen], ['srv_byse'], 'falha retorna cache (fail-open)');
    assert.deepEqual([...(await serverBlocks.fetchBlockedServers(undefined))], []);
    assert.deepEqual([...(await serverBlocks.fetchBlockedServers('abc'))], []);
  } finally {
    global.fetch = originalFetch;
  }
});

// --- Itens 3–5: wiring dos hooks (sem duplicar implementação) ---------------

test('hooks da Fase 1 estão ligados e sem duplicação nos componentes', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(modal, /useNextMovieInfo\(\{ isOpen, isSeries, tmdbId, resolvedId, onPlayMovie, quality, selectedServerKey \}\)/);
  assert.doesNotMatch(modal, /const resolveSequel/);
  assert.doesNotMatch(modal, /function formatTime/);
  assert.doesNotMatch(skin, /function formatTime/);
  assert.match(skin, /useControlsVisibility\(\{/);
  assert.doesNotMatch(skin, /const handleUserActivity = useCallback/);
  assert.equal((skin.match(/useVerticalSlider\(\{/g) || []).length, 2, 'um hook, dois usos (brilho e volume)');
  assert.doesNotMatch(skin, /scheduleBrightnessUpdate|scheduleVolumeUpdate/);
  // Re-export público preservado para quem importava do modal.
  assert.match(modal, /export \{ isSuperflixUrl \} from "\.\.\/utils\/playerServerKeys";/);
});
