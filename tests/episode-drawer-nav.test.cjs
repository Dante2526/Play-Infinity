const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let nav;
test.before(async () => {
  nav = await import('../src/utils/episodeDrawerNav.ts');
});

test('abrir a gaveta navega na temporada tocando', () => {
  assert.equal(nav.initialBrowseSeason(2), 2);
  assert.equal(nav.initialBrowseSeason(0), 1);
});

test('tocar em outra temporada só navega, sem commit', () => {
  // T1 tocando, toca T2: navegação muda, reprodução não é tocada
  // (nenhum commit é produzido pela navegação).
  assert.equal(nav.browseToSeason(1, 2), 2);
  assert.equal(nav.browseToSeason(2, 2), 2);
  assert.equal(nav.browseToSeason(2, 0), 2);
  assert.equal(nav.browseToSeason(2, NaN), 2);
});

test('commit: episódio da temporada tocando troca só o episódio', () => {
  assert.deepEqual(
    nav.resolveEpisodeCommit({ playingSeason: 1, browseSeason: 1, episode: 7 }),
    { kind: 'episode', episode: 7 },
  );
});

test('commit: episódio de temporada navegada troca temporada+episódio (T2:E7, não T2:E1)', () => {
  assert.deepEqual(
    nav.resolveEpisodeCommit({ playingSeason: 1, browseSeason: 2, episode: 7 }),
    { kind: 'season-episode', season: 2, episode: 7 },
  );
  assert.equal(nav.resolveEpisodeCommit({ playingSeason: 1, browseSeason: 2, episode: 0 }), null);
});

test('busca só da temporada navegada, sem cache e com tmdbId', () => {
  const base = { playingSeason: 1, browseSeason: 2, cachedSeasons: [], tmdbId: 123 };
  assert.equal(nav.shouldFetchBrowseSeason(base), true);
  assert.equal(nav.shouldFetchBrowseSeason({ ...base, browseSeason: 1 }), false);
  assert.equal(nav.shouldFetchBrowseSeason({ ...base, cachedSeasons: [2] }), false);
  assert.equal(nav.shouldFetchBrowseSeason({ ...base, cachedSeasons: new Set([2]) }), false);
  assert.equal(nav.shouldFetchBrowseSeason({ ...base, tmdbId: undefined }), false);
});

test('"reproduzindo agora" nunca aparece na temporada navegada', () => {
  assert.equal(nav.isCurrentDrawerEpisode({ playingSeason: 1, browseSeason: 1, playingEpisode: 3, episode: 3 }), true);
  assert.equal(nav.isCurrentDrawerEpisode({ playingSeason: 1, browseSeason: 2, playingEpisode: 3, episode: 3 }), false);
});

test('wiring: temporada no drawer navega; commit vai por onSeasonEpisodeChange', () => {
  const drawer = fs.readFileSync(path.join(__dirname, '..', 'src/components/player/EpisodeDrawer.tsx'), 'utf8');
  const skin = fs.readFileSync(path.join(__dirname, '..', 'src/components/NetflixPlayerSkin.tsx'), 'utf8');
  assert.match(drawer, /onClick=\{\(\) => setBrowseSeason\(\(cur\) => browseToSeason\(cur, s\)\)\}/);
  assert.doesNotMatch(drawer, /onSeasonChange\(s\)/);
  assert.match(drawer, /getSeasonDetails\(tmdbId!, browseSeason\)/);
  assert.match(skin, /onSeasonEpisodeChange=\{onSeasonChange \? \(s, e\) => \{ if \(!canControlTransport\) return; setShowEpisodeDrawer\(false\); flushProgressRef\.current\(\); onSeasonChange\(s, e\); \}/);
  assert.doesNotMatch(skin, /onSeasonChange=\{onSeasonChange \? \(s\) => \{ setShowEpisodeDrawer\(false\)/);
});
