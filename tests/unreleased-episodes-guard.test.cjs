const { test } = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const Module = require('node:module');
const path = require('node:path');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/utils/playerIntegration.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const m = new Module(__filename + '.fixture', module);
m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
const { isEpisodeUpcoming, isSeasonEpisodeReleased, formatEpisodeAirDate, getLocalTodayDateString, computeNextEpisode } = m.exports;

test('funções existem em playerIntegration', () => {
  assert.equal(typeof isEpisodeUpcoming, 'function');
  assert.equal(typeof formatEpisodeAirDate, 'function');
  assert.equal(typeof getLocalTodayDateString, 'function');
});

test('getLocalTodayDateString formata corretamente em YYYY-MM-DD', () => {
  const d = new Date(2026, 10, 5); // 05 de novembro de 2026
  assert.equal(getLocalTodayDateString(d), '2026-11-05');
});

test('isEpisodeUpcoming: identifica episódio no futuro (ex: VisionQuest Ep 8 em 10/11/2026)', () => {
  const ref = new Date(2026, 10, 5); // Hoje: 05/11/2026
  assert.equal(isEpisodeUpcoming('2026-11-10', ref), true);
  assert.equal(isEpisodeUpcoming('2026-11-06', ref), true);
});

test('isEpisodeUpcoming: episódio de hoje ou do passado NÃO é upcoming', () => {
  const ref = new Date(2026, 10, 5); // Hoje: 05/11/2026
  assert.equal(isEpisodeUpcoming('2026-11-05', ref), false); // Hoje
  assert.equal(isEpisodeUpcoming('2026-11-04', ref), false); // Ontem
  assert.equal(isEpisodeUpcoming('2026-10-20', ref), false); // Mês passado
  assert.equal(isEpisodeUpcoming(null, ref), false);
  assert.equal(isEpisodeUpcoming(undefined, ref), false);
  assert.equal(isEpisodeUpcoming('', ref), false);
  assert.equal(isEpisodeUpcoming('data-invalida', ref), false);
});

test('formatEpisodeAirDate: formata para DD/MM/AAAA (ano importa na grade)', () => {
  assert.equal(formatEpisodeAirDate('2026-11-10'), '10/11/2026');
  assert.equal(formatEpisodeAirDate('2026-12-25'), '25/12/2026');
  assert.equal(formatEpisodeAirDate('2026-01-01'), '01/01/2026');
  assert.equal(formatEpisodeAirDate(null), null);
  assert.equal(formatEpisodeAirDate(''), null);
  assert.equal(formatEpisodeAirDate('invalido'), null);
});

test('computeNextEpisode: não avança para episódio inédito cujo air_date é futuro', () => {
  // Simulando Vision Quest: Episódios 1-7 já lançados, Episódio 8 lança em 2026-11-10 (futuro)
  const futureDate = new Date(Date.now() + 5 * 86400000).toISOString().split('T')[0];
  const episodesList = [
    { episode_number: 6, air_date: '2026-10-27' },
    { episode_number: 7, air_date: '2026-11-03' },
    { episode_number: 8, air_date: futureDate },
  ];

  // No episódio 7, o episódio 8 ainda não foi ao ar -> não deve ter próximo episódio
  const result = computeNextEpisode({
    isSeries: true,
    season: 1,
    episode: 7,
    availableSeasons: [1],
    episodesList,
  });

  assert.equal(result, null, 'Episódio futuro ainda não transmitido não deve ser sugerido no player');
});

test('isSeasonEpisodeReleased: mantém episódio confirmado no catálogo ou ativo mesmo com air_date futuro', () => {
  const ref = new Date(2026, 10, 14, 22, 33, 0);
  // Dexter T2:E3 — air_date futuro no TMDB, mas já presente em /api/catalog-season
  assert.equal(isSeasonEpisodeReleased('2026-11-15', 3, [1, 2, 3], undefined, ref), true);
  // Episódio atualmente reproduzido nunca pode sumir da barra (garante highlight laranja)
  assert.equal(isSeasonEpisodeReleased('2026-11-15', 3, undefined, 3, ref), true);
  // Episódio futuro fora do catálogo e fora do foco continua bloqueado
  assert.equal(isSeasonEpisodeReleased('2026-11-22', 4, [1, 2, 3], 3, ref), false);
  assert.equal(isSeasonEpisodeReleased('2026-11-15', 3, [], 2, ref), false);
});

test('computeNextEpisode: avança para episódio futuro SE já confirmado em catalogVerifiedEpisodes', () => {
  const episodesList = [
    { episode_number: 1, name: 'Ep 1', air_date: '2026-11-01' },
    { episode_number: 2, name: 'Ep 2', air_date: '2026-11-08' },
    { episode_number: 3, name: 'Viva Livre e Morra', air_date: '2099-11-15' },
  ];
  assert.equal(
    computeNextEpisode({ isSeries: true, season: 2, episode: 2, episodesList, availableSeasons: [1, 2] }),
    null
  );
  const next = computeNextEpisode({
    isSeries: true,
    season: 2,
    episode: 2,
    episodesList,
    availableSeasons: [1, 2],
    catalogVerifiedEpisodes: [1, 2, 3],
  });
  assert.equal(next?.episode_number, 3);
  assert.equal(next?.name, 'Viva Livre e Morra');
});
