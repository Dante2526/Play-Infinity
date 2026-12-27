const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

/**
 * Caso real 2026-12-27 (Black Clover, tmdb 73223):
 * - Usuário via só até a T4; a T5 (pós-hiato) existe na fonte
 *   (Encontrei live, E1-E9 dublados), mas a rota de temporadas só
 *   sondava candidatas do TMDB ([1,2]) + índice do catálogo (até T4).
 * - A notificação anunciava "T2E13": agenda nasce do TMDB
 *   (last_episode_to_air T2E13) e a confirmação de fonte checava
 *   T2E13 no catálogo — episódio ANTIGO da parte 2, com fonte.
 * Numeração da fonte: original em T1..T4 (51+51+52+16), pós-hiato T5.
 */

async function compile(relPath) {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: { contents: `export * from './${relPath}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-${path.basename(relPath, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('mapeamento TMDB->fonte: Black Clover T2E13 vira T5E13, original divide nas partes', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 2, 13), { season: 5, episode: 13 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 2, 1), { season: 5, episode: 1 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 1, 51), { season: 1, episode: 51 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 1, 52), { season: 2, episode: 1 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 1, 102), { season: 2, episode: 51 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 1, 103), { season: 3, episode: 1 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 1, 154), { season: 3, episode: 52 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(73223, 1, 170), { season: 4, episode: 16 });
  // Lupin (mesmo desenho): TMDB T3 = fonte S4; T1E6 = fonte S2E1.
  assert.deepEqual(map.mapTmdbEpisodeToSource(96677, 3, 8), { season: 4, episode: 8 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(96677, 1, 6), { season: 2, episode: 1 });
  // Série comum: identidade.
  assert.deepEqual(map.mapTmdbEpisodeToSource(1399, 2, 13), { season: 2, episode: 13 });
  assert.deepEqual(map.mapTmdbEpisodeToSource(null, 2, 13), { season: 2, episode: 13 });
});

test('mapeamento fonte->TMDB (grade/data): T4 mora na T1 offset 154, T5 na T2', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  assert.deepEqual(map.mapSourceSeasonToTmdb(73223, 1), { tmdbSeason: 1, episodeOffset: 0, episodeCount: 51 });
  assert.deepEqual(map.mapSourceSeasonToTmdb(73223, 2), { tmdbSeason: 1, episodeOffset: 51, episodeCount: 51 });
  assert.deepEqual(map.mapSourceSeasonToTmdb(73223, 3), { tmdbSeason: 1, episodeOffset: 102, episodeCount: 52 });
  assert.deepEqual(map.mapSourceSeasonToTmdb(73223, 4), { tmdbSeason: 1, episodeOffset: 154, episodeCount: 16 });
  assert.deepEqual(map.mapSourceSeasonToTmdb(73223, 5), { tmdbSeason: 2, episodeOffset: 0 });
  assert.deepEqual(map.mapSourceSeasonToTmdb(96677, 2), { tmdbSeason: 1, episodeOffset: 5, episodeCount: 5 });
  assert.deepEqual(map.mapSourceSeasonToTmdb(96677, 4), { tmdbSeason: 3, episodeOffset: 0 });
  assert.equal(map.mapSourceSeasonToTmdb(1399, 2), null);
});

test('temporadas TMDB reescritas na fonte: [170, 26] vira [51,51,52,16,26]', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  const seasons = map.mapTmdbSeasonsToSource(73223, [
    { season_number: 1, episode_count: 170 },
    { season_number: 2, episode_count: 26 },
  ]);
  assert.deepEqual(
    seasons.map(s => [s.season_number, s.episode_count]),
    [[1, 51], [2, 51], [3, 52], [4, 16], [5, 26]],
  );
  // Série comum intacta.
  const normal = [{ season_number: 1, episode_count: 8 }, { season_number: 2, episode_count: 8 }];
  assert.deepEqual(map.mapTmdbSeasonsToSource(1399, normal), normal);
});

test('alvo recente (lançamentos/busca) sonda T5, não o T2 antigo', async () => {
  const hints = await compile('src/services/availabilityHints');
  const now = Date.parse('2026-12-27T12:00:00Z');
  const target = hints.recentSeasonTarget({
    id: 73223,
    seasons: [
      { season_number: 1, episode_count: 170, air_date: '2017-10-03' },
      { season_number: 2, episode_count: 26, air_date: '2026-10-03' },
    ],
    last_episode_to_air: { season_number: 2, episode_number: 13, air_date: '2026-12-26' },
  }, now);
  assert.deepEqual(target, { season: 5, episode: 13 });
});

test('próximo episódio do Continuar: concluiu T4E16, próximo é T5E1 exibido', async () => {
  const personal = await compile('src/services/personalRows');
  const next = personal.resolveConfirmedNextEpisode({
    tmdbId: 73223,
    season: 4,
    episode: 16,
    seasons: [
      { season_number: 1, episode_count: 170 },
      { season_number: 2, episode_count: 26 },
    ],
    lastEpisodeToAir: { season_number: 2, episode_number: 13, air_date: '2026-12-26' },
    seriesStatus: 'Returning Series',
  });
  assert.deepEqual(next, { season: 5, episode: 1 });
  // Concluiu o último exibido da T5: próximo ainda não saiu.
  const none = personal.resolveConfirmedNextEpisode({
    tmdbId: 73223,
    season: 5,
    episode: 13,
    seasons: [
      { season_number: 1, episode_count: 170 },
      { season_number: 2, episode_count: 26 },
    ],
    lastEpisodeToAir: { season_number: 2, episode_number: 13, air_date: '2026-12-26' },
    seriesStatus: 'Returning Series',
  });
  assert.equal(none, null);
});

test('fiação: agenda remapeia antes de verificar e rota descobre a próxima temporada', () => {
  const root = path.resolve(__dirname, '..');
  const favorites = fs.readFileSync(path.join(root, 'src/services/favorites.ts'), 'utf8');
  // Agenda nova e cache antigo passam pelo remapeamento; confirmação
  // gravada na numeração errada é descartada.
  assert.match(favorites, /results\.map\(remapScheduleEpisodeToSource\)/);
  assert.match(favorites, /readCachedScheduleEpisodes\(favoriteIds\)\.map\(remapScheduleEpisodeToSource\)/);
  assert.match(favorites, /const ep = remapScheduleEpisodeToSource\(rawEp\)/);
  assert.match(favorites, /sourceConfirmed: undefined/);

  const lookup = fs.readFileSync(path.join(root, 'server/routes/encontreiLookup.ts'), 'utf8');
  // Descoberta da próxima temporada da fonte além das candidatas TMDB.
  assert.match(lookup, /const nextSourceSeason = maxCatalogSeason \+ 1/);
  assert.match(lookup, /maxCatalogSeason >= maxCandidateSeason/);
  assert.match(lookup, /seasonsToProbe\.push\(nextSourceSeason\)/);
});

test('marcador pular abertura: fonte T5E2 consulta TMDB T2E2 (intro existe lá)', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  // Provado no TheIntroDB em 2026-12-27: tmdb 73223 S2E2 tem intro
  // 174285-261925ms; S5E2 não retorna marcador (temporada inexistente
  // na numeração TMDB) — era o botão que nunca aparecia na T5.
  assert.deepEqual(map.mapSourceEpisodeToTmdb(73223, 5, 2), { season: 2, episode: 2 });
  assert.deepEqual(map.mapSourceEpisodeToTmdb(73223, 5, 1), { season: 2, episode: 1 });
  // Partes do original: fonte T2E1 = TMDB T1E52, T4E16 = T1E170.
  assert.deepEqual(map.mapSourceEpisodeToTmdb(73223, 2, 1), { season: 1, episode: 52 });
  assert.deepEqual(map.mapSourceEpisodeToTmdb(73223, 4, 16), { season: 1, episode: 170 });
  assert.deepEqual(map.mapSourceEpisodeToTmdb(73223, 1, 51), { season: 1, episode: 51 });
  // Lupin e série comum.
  assert.deepEqual(map.mapSourceEpisodeToTmdb(96677, 4, 8), { season: 3, episode: 8 });
  assert.deepEqual(map.mapSourceEpisodeToTmdb(1399, 2, 13), { season: 2, episode: 13 });
  assert.deepEqual(map.mapSourceEpisodeToTmdb(null, 5, 2), { season: 5, episode: 2 });

  // Fiação: o modal mapeia antes de cache/fetch de marcadores.
  const root = path.resolve(__dirname, '..');
  const modal = fs.readFileSync(path.join(root, 'src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(modal, /mapSourceEpisodeToTmdb\(effectiveMovieId \|\| tmdbId \|\| null, season, episode\)/);
  assert.match(modal, /season: markerEpisode\.season/);
  assert.match(modal, /fetchEpisodeSegments\(markerQuery\)/);
});
