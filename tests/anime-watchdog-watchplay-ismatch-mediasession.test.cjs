// Bugs #10 e #11:
// #10a watchdog de startup desligado pra srv_consumet/anime-stream ->
//      HLS pendurado = carregamento infinito sem fallback.
// #10b srv_watchplay.isMatch negava a propria URL gerada
//      (/api/watchplayer-stream?url=...v2.watchplay.shop...).
// #11  MediaSession nexttrack chamava onEpisodeChange(ep+1) direto:
//      nao avancava de temporada, ignorava bloqueio de convidado e
//      quebrava em temporada com buraco ([1,2,3,5] tentava E4).
//      previoustrack idem (E5 -> E4 inexistente).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function loadTs(rel) {
  const build = esbuild.buildSync({
    entryPoints: [path.join(root, rel)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const m = new Module(__filename, module);
  m._compile(build.outputFiles[0].text, __filename);
  return m.exports;
}

test('#10a: watchdog de startup cobre anime-stream/consumet', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.doesNotMatch(
    modal,
    /if \(selectedServerKey === 'srv_consumet' \|\| activeIframeUrl\.includes\('anime-stream'\)\) return;/,
  );
  // O watchdog continua existindo com fallback silencioso no prazo.
  assert.match(modal, /Watchdog inteligente de segurança/);
  assert.match(modal, /silentFallbackRef\.current\(\);/);
});

test('#10b: isMatch do WatchPlayer aceita a propria URL (serie e filme)', () => {
  const { buildPlayerServers } = loadTs('src/services/playerServers.ts');
  const base = {
    isAnimeMedia: false,
    season: 2,
    episode: 3,
    title: 'Serie Teste',
    tmdbId: 12345,
    imdbId: 'tt1234567',
    defaultUrl: '',
    effectiveMovieId: null,
    mixdropFileId: null,
    streamtapeFileId: null,
    blockedServerKeys: new Set(),
    mixdropFileIdsRef: { current: {} },
    streamtapeFileIdsRef: { current: {} },
    lastKnownTimeRef: { current: 0 },
    connection: null,
    buildBalancedMixdropUrl: () => '/api/md-stream?id=x',
    buildMixdropFallbackUrl: () => '/api/md-stream?fallback=1',
  };
  for (const isSeries of [true, false]) {
    const list = buildPlayerServers({ ...base, isSeries });
    const watch = list.find((s) => s.key === 'srv_watchplay');
    assert.ok(watch, 'srv_watchplay presente');
    const ownUrl = watch.buildUrl('12345', 2, 3);
    assert.match(ownUrl, /\/api\/watchplayer-stream/);
    assert.equal(watch.isMatch(ownUrl), true, `isMatch(ownUrl) isSeries=${isSeries}`);
    assert.equal(watch.isMatch('/api/watchplay-proxy-iframe?id=1'), true);
    assert.equal(watch.isMatch('https://v2.watchplay.shop/tvshow/1/1/1'), true);
    assert.equal(watch.isMatch('/api/vip-proxy-iframe?id=1'), false);
  }
});

test('#11: nexttrack delega ao handlePlayNext, sem ep+1 direto', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(
    skin,
    /ms\.setActionHandler\("nexttrack", \(\) => \{\s*if \(mediaEpisodeRef\.current\.isSeries\) handlePlayNextRef\.current\(\);\s*\}\);/,
  );
  assert.doesNotMatch(skin, /ep\.onEpisodeChange\(ep\.episode \+ 1\)/);
  assert.doesNotMatch(skin, /ep\.onEpisodeChange\(ep\.episode - 1\)/);
  // Sem alvo confirmado (lista nao carregada/finale) nao inventa
  // episodio+1 (item 16: voz no finale inventava episodio); so avanca
  // p/ o nextEpisode provado.
  assert.doesNotMatch(skin, /onEpisodeChange\(episode \+ 1\)/);
  assert.match(skin, /else if \(nextEpisode && onEpisodeChange\) \{\s*onEpisodeChange\(nextEpisode\.episode_number, \{ autoplayIntent: true \}\);/);
});

test('#11: previoustrack/tecla anterior pulam buraco do catalogo', () => {
  const { previousAvailableEpisodeNumber } = loadTs('src/utils/playerIntegration.ts');
  assert.equal(previousAvailableEpisodeNumber([1, 2, 3, 5], 5), 3);
  assert.equal(previousAvailableEpisodeNumber([1, 2, 3, 5], 3), 2);
  assert.equal(previousAvailableEpisodeNumber([1, 2, 3, 5], 1), null);
  assert.equal(previousAvailableEpisodeNumber([], 5), null);
  assert.equal(previousAvailableEpisodeNumber(null, 5), null);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /previousAvailableEpisodeNumber\(ep\.episodeNumbers, ep\.episode\)/);
  assert.match(skin, /ep\.explicitNavBlocked/);
});
