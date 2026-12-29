/**
 * Refatoração Fase 4 (modal núcleo): navegação episódio/temporada + skip
 * intro em src/hooks/useEpisodeNavigation.ts e construção da lista de
 * servidores como função pura em src/services/playerServers.ts, sem
 * mudança de comportamento. O núcleo (troca de servidor/fallback/
 * watchdogs/postMessage/prepareStartup) permanece no VideoPlayerModal.
 */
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

const { buildPlayerServers } = loadTs('src/services/playerServers.ts');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

function baseOptions(overrides = {}) {
  const calls = [];
  const options = {
    isSeries: true,
    isAnimeMedia: false,
    season: 2,
    episode: 3,
    title: 'Serie Teste - Temporada 2',
    tmdbId: 12345,
    imdbId: 'tt1234567',
    defaultUrl: '',
    effectiveMovieId: null,
    mixdropFileId: null,
    streamtapeFileId: null,
    blockedServerKeys: new Set(),
    mixdropFileIdsRef: { current: { 'tv:12345:2:3': 'fidMix' } },
    streamtapeFileIdsRef: { current: { 'tv:12345:2:3': 'fidTape' } },
    lastKnownTimeRef: { current: 95.7 },
    connection: null,
    buildBalancedMixdropUrl: (fileId, s, e) => {
      calls.push([fileId, s, e]);
      return `balanced:${fileId}:${s}:${e}`;
    },
    buildMixdropFallbackUrl: () => 'fallback-url',
    ...overrides,
  };
  return { options, calls };
}

const keysOf = (list) => list.map((s) => s.key);
const byKey = (list, key) => list.find((s) => s.key === key);

test('buildPlayerServers série não-anime: ordem e prioridade originais', () => {
  const { options } = baseOptions();
  const list = buildPlayerServers(options);
  // Seriesflix/vidsrc (blacklist) fora da lista.
  assert.deepEqual(keysOf(list), [
    'srv_byse', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_streamtape',
    'srv_mixdrop', 'srv_vip', 'srv_vidara', 'srv_watchplay', // Lulu removido 2026-12-29 (origem 521)
  ]);
  assert.equal(byKey(list, 'srv_streamtape').internalOnly, true);
  assert.equal(byKey(list, 'srv_byse').internalOnly, undefined);
});

test('buildPlayerServers: rede forte põe Saimo MP4 antes do HLS; fraca/saveData mantém HLS primeiro', () => {
  const strong = buildPlayerServers(baseOptions({
    connection: { effectiveType: '4g', downlink: 10, saveData: false },
  }).options);
  assert.deepEqual(keysOf(strong).slice(0, 3), ['srv_byse', 'srv_saimo_mp4', 'srv_saimo_hls']);

  const saveData = buildPlayerServers(baseOptions({
    connection: { effectiveType: '4g', downlink: 10, saveData: true },
  }).options);
  assert.deepEqual(keysOf(saveData).slice(0, 3), ['srv_byse', 'srv_saimo_hls', 'srv_saimo_mp4']);

  const slow = buildPlayerServers(baseOptions({
    connection: { effectiveType: '4g', downlink: 2 },
  }).options);
  assert.deepEqual(keysOf(slow).slice(0, 3), ['srv_byse', 'srv_saimo_hls', 'srv_saimo_mp4']);
});

test('buildPlayerServers anime: AnimesDigital logo após BYSE, sem Streamberry', () => {
  const list = buildPlayerServers(baseOptions({ isAnimeMedia: true }).options);
  assert.deepEqual(keysOf(list).slice(0, 2), ['srv_byse', 'srv_anidigital']);
  assert.ok(!keysOf(list).includes('srv_vidara'));
  assert.ok(!keysOf(list).includes('srv_lulu'));
  const url = byKey(list, 'srv_anidigital').buildUrl('12345', 2, 3);
  assert.match(url, /^\/api\/anidigital-proxy-iframe\?/);
  assert.match(url, /audio=dub/); // prioridade PT-BR
  assert.match(url, /tmdb_id=12345/);
  assert.match(url, /s=2&e=3/);
});

test('buildPlayerServers filme: sem Seriesflix, ordem original', () => {
  const list = buildPlayerServers(baseOptions({ isSeries: false }).options);
  assert.deepEqual(keysOf(list), [
    'srv_byse', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_streamtape',
    'srv_mixdrop', 'srv_vip', 'srv_vidara', 'srv_watchplay', // Lulu removido 2026-12-29 (origem 521)
  ]);
  // Filme: v2 sanitizado (consistente com o probe), não mais v1 direto.
  const watchMovie = byKey(list, 'srv_watchplay').buildUrl('12345');
  assert.equal(watchMovie, `/api/watchplayer-stream?url=${encodeURIComponent('https://v2.watchplay.shop/movie/tt1234567')}`);
});

test('buildPlayerServers: vidsrc fora da lista; blocks do admin filtram (incl. srv_saimo legado)', () => {
  const list = buildPlayerServers(baseOptions().options);
  assert.ok(!keysOf(list).includes('srv_vidsrc'));

  const blocked = buildPlayerServers(baseOptions({
    blockedServerKeys: new Set(['srv_byse', 'srv_saimo']),
  }).options);
  assert.ok(!keysOf(blocked).includes('srv_byse'));
  assert.ok(!keysOf(blocked).includes('srv_saimo_hls'));
  assert.ok(!keysOf(blocked).includes('srv_saimo_mp4'));
  assert.equal(keysOf(blocked)[0], 'srv_streamtape');
});

test('buildPlayerServers: título curto não injeta Streamberry/AnimesDigital', () => {
  const list = buildPlayerServers(baseOptions({ title: 'A', isAnimeMedia: true }).options);
  assert.ok(!keysOf(list).includes('srv_anidigital'));
  const list2 = buildPlayerServers(baseOptions({ title: 'A' }).options);
  assert.ok(!keysOf(list2).includes('srv_vidara'));
  assert.ok(!keysOf(list2).includes('srv_lulu'));
});

test('buildUrl: byse/vip/watchplay sanitizado/saimo/mixdrop/streamtape', () => {
  const { options, calls } = baseOptions();
  const list = buildPlayerServers(options);

  const byse = byKey(list, 'srv_byse').buildUrl('12345', 2, 3);
  assert.match(byse, /^\/api\/byse-proxy-iframe\?id=12345&name=Serie\+Teste&s=2&e=3&t=95\.7$/);

  const vip = byKey(list, 'srv_vip').buildUrl('12345', 2, 3);
  assert.equal(vip, '/api/vip-proxy-iframe?id=12345&s=2&e=3&name=Serie%20Teste'); // VIP sem ID de provedor aposentado

  // WatchPlay série: rota sanitizada same-origin v2 (o que o probe sonda),
  // nunca iframe externo cru; episódio absoluto (>50) só volta p/ T1 sem
  // temporada >1 pedida — S2E140 é episódio real da T2.
  const watch = byKey(list, 'srv_watchplay').buildUrl('12345', 2, 3);
  assert.equal(watch, `/api/watchplayer-stream?url=${encodeURIComponent('https://v2.watchplay.shop/tvshow/12345/2/3')}`);
  const watchAbs = byKey(list, 'srv_watchplay').buildUrl('12345', 1, 140);
  assert.equal(watchAbs, `/api/watchplayer-stream?url=${encodeURIComponent('https://v2.watchplay.shop/tvshow/12345/1/140')}`);
  const watchS2 = byKey(list, 'srv_watchplay').buildUrl('12345', 2, 140);
  assert.equal(watchS2, `/api/watchplayer-stream?url=${encodeURIComponent('https://v2.watchplay.shop/tvshow/12345/2/140')}`);

  const saimo = byKey(list, 'srv_saimo_hls').buildUrl('12345', 2, 3);
  assert.match(saimo, /^\/api\/saimo-proxy-iframe\?id=12345&type=tv&prefer=hls&cb=\d+&s=2&e=3&t=95\.7$/);

  // MixDrop lê o fileId vivo do ref e delega ao builder balanceado do modal
  assert.equal(byKey(list, 'srv_mixdrop').buildUrl('12345', 2, 3), 'balanced:fidMix:2:3');
  assert.deepEqual(calls, [['fidMix', 2, 3]]);

  const tape = byKey(list, 'srv_streamtape').buildUrl('12345', 2, 3);
  assert.match(tape, /^\/api\/streamtape-proxy-iframe\?id=12345&s=2&e=3&fileId=fidTape&name=Serie%20Teste&t=95&cb=\d+$/);

  // isMatch continua distinguindo as variantes
  assert.equal(byKey(list, 'srv_saimo_hls').isMatch('/api/saimo-proxy-iframe?prefer=hls'), true);
  assert.equal(byKey(list, 'srv_saimo_hls').isMatch('/api/saimo-proxy-iframe?prefer=mp4'), false);
  assert.equal(byKey(list, 'srv_vidara').isMatch('/api/streamberry-proxy-iframe?provider=vidara'), true);
  assert.equal(byKey(list, 'srv_vidara').isMatch('/api/streamberry-proxy-iframe?provider=lulu'), false);
});

test('fiação: modal usa hook + função pura; núcleo permanece no modal', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  const servers = read('src/services/playerServers.ts');

  assert.match(modal, /import \{ useEpisodeNavigation \} from "\.\.\/hooks\/useEpisodeNavigation";/);
  assert.match(modal, /import \{ buildPlayerServers, withSaimoSessionParam, type PlayerServerItem \} from "\.\.\/services\/playerServers";/);
  assert.match(modal, /useMemo\(\(\): PlayerServerItem\[\] => buildPlayerServers\(\{/);
  // Wrapper fino no modal (auditoria 10): captura a pausa intencional
  // da troca de episódio/temporada e delega o núcleo ao hook
  // (handleEpisodeChangeRaw/handleSeasonChangeRaw) — a navegação em si
  // continua fora do modal.
  assert.match(modal, /handleEpisodeChange: handleEpisodeChangeRaw, handleSeasonChange: handleSeasonChangeRaw/);
  assert.match(modal, /const handleEpisodeChange = async \(newEpisode: number, opts\?: \{ autoplayIntent\?: boolean \}\) => \{\s*\n\s*const carry = captureEpisodeSwitchPause\(opts\?\.autoplayIntent === true\);[\s\S]*?await handleEpisodeChangeRaw\(newEpisode\);\s*\n\s*\};/);
  assert.match(modal, /const handleSeasonChange = async \(newSeason: number, targetEpisode = 1, opts\?: \{ autoplayIntent\?: boolean \}\) => \{\s*\n\s*const carry = captureEpisodeSwitchPause\(opts\?\.autoplayIntent === true\);[\s\S]*?await handleSeasonChangeRaw\(newSeason, targetEpisode\);\s*\n\s*\};/);
  // Núcleo da navegação segue no hook, não no wrapper.
  assert.match(nav, /const handleEpisodeChange = async \(newEpisode: number\) => \{/);
  assert.doesNotMatch(modal, /const handleSkipIntro =/);

  // Núcleo intocado no modal, ausente do hook
  for (const core of ['const handleServerSwitch', 'const handleSilentFallback', 'const prepareStartup', 'handlePlayerWindowMessages']) {
    assert.ok(modal.includes(core), `${core} deve ficar no modal`);
    assert.ok(!nav.includes(core), `${core} não pode ir pro hook de navegação`);
  }

  // Guards da navegação preservados no hook
  assert.match(nav, /newEpisode > totalSeasonEpisodes &&[\s\S]*?return handleSeasonChange\(nextSeason\)/);
  assert.match(nav, /newEpisode > episode && isCompletedPosition\(/);
  assert.match(nav, /const selectionEpoch = \+\+serverSelectionEpochRef\.current;/);
  assert.match(nav, /if \(selectionEpoch !== serverSelectionEpochRef\.current\) return;/);
  // Bump de epoch só pelo helper do modal (ref + frameEpoch state
  // sincronizados); atribuir o ref direto no hook dessincronizava.
  assert.equal((nav.match(/bumpTransitionEpoch\(\);/g) || []).length, 2, 'episódio e temporada bumpam pelo helper');
  assert.ok(!/transitionEpochRef/.test(nav), 'hook não toca o ref cru');

  // Blacklist + blocks continuam aplicados na construção pura
  assert.match(servers, /list = list\.filter\(s => !isServerBlacklisted\(s\.key\)\);/);
  assert.match(servers, /list = list\.filter\(s => !isBlockedByAdmin\(s\.key, blockedServerKeys\)\);/);
});
