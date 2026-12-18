const { test } = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('esbuild');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/utils/episodeSourceGate.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
});
const m = new Module(__filename + '.fixture', module);
m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
const {
  isNotificationEligible,
  isCalendarVisible,
  applySourceVerdicts,
  notificationAudioLabel,
  resolveSeasonsDisplay,
} = m.exports;

const TODAY = '2026-12-17';
// Caso Sweetpea: T2E4 lançado hoje no TMDB, nenhum servidor tem a T2.
const sweetpea = {
  id: 'tmdb-1-2-4', airDate: TODAY, status: 'today',
  seasonNumber: 2, episodeNumber: 4,
};

test('episódio novo sem fonte confirmada não notifica', () => {
  assert.equal(isNotificationEligible({ ...sweetpea, sourceConfirmed: false }, TODAY), false);
  // Inconclusivo/cache antigo sem o campo também não notifica.
  assert.equal(isNotificationEligible({ ...sweetpea }, TODAY), false);
  assert.equal(isNotificationEligible({ ...sweetpea, sourceConfirmed: undefined }, TODAY), false);
});

test('episódio novo com fonte confirmada notifica; futuro e encerrado não', () => {
  assert.equal(isNotificationEligible({ ...sweetpea, sourceConfirmed: true }, TODAY), true);
  assert.equal(
    isNotificationEligible({ ...sweetpea, airDate: '2026-12-24', sourceConfirmed: true }, TODAY),
    false,
  );
  assert.equal(
    isNotificationEligible({ ...sweetpea, status: 'season_ended', sourceConfirmed: true }, TODAY),
    false,
  );
});

test('calendário: futuro fica como agenda, lançado sem fonte some', () => {
  assert.equal(isCalendarVisible({ ...sweetpea, airDate: '2026-12-24' }, TODAY), true);
  assert.equal(isCalendarVisible({ ...sweetpea, sourceConfirmed: false }, TODAY), false);
  assert.equal(isCalendarVisible({ ...sweetpea }, TODAY), false);
  assert.equal(isCalendarVisible({ ...sweetpea, sourceConfirmed: true }, TODAY), true);
});

test('vereditos: dublado só com fonte dublada, inconclusivo não confirma nem apaga', () => {
  const eps = [
    { ...sweetpea, id: 'a' },
    { ...sweetpea, id: 'b' },
    { ...sweetpea, id: 'c' },
    { ...sweetpea, id: 'd', airDate: '2026-12-24', status: 'upcoming' },
  ];
  const out = applySourceVerdicts(eps, new Map([
    ['a', { playable: true, audio: 'dub' }],
    ['b', { playable: true, audio: 'sub' }],
    ['c', null],
  ]), TODAY);
  assert.equal(out[0].sourceConfirmed, true);
  assert.equal(notificationAudioLabel(out[0].audio), 'Novo episódio disponível com dublagem PT-BR');
  assert.equal(notificationAudioLabel(out[1].audio), 'Novo episódio disponível legendado');
  assert.equal(out[2].sourceConfirmed, undefined);
  assert.equal(isNotificationEligible(out[2], TODAY), false);
  // Futuro não é verificado nem marcado.
  assert.equal(out[3].sourceConfirmed, undefined);
  assert.equal(notificationAudioLabel(null), 'Novo episódio disponível');
  assert.equal(notificationAudioLabel(undefined), 'Novo episódio disponível');
});

test('detalhes: skeleton até resolver, inconclusivo honesto, pronto só verificado', () => {
  assert.deepEqual(resolveSeasonsDisplay({ catalogSeasons: null, verified: null }), { kind: 'skeleton' });
  assert.deepEqual(resolveSeasonsDisplay({ catalogSeasons: [1], verified: false }), { kind: 'inconclusive' });
  assert.deepEqual(resolveSeasonsDisplay({ catalogSeasons: [], verified: true }), { kind: 'inconclusive' });
  assert.deepEqual(
    resolveSeasonsDisplay({ catalogSeasons: [1], verified: true }),
    { kind: 'ready', seasons: [1] },
  );
});

test('fiação: sino gated, agenda verifica fonte, detalhes sem fallback TMDB', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const notifications = read('src/services/notifications.ts');
  assert.match(notifications, /isNotificationEligible\(ep, todayStr\)/);
  const favorites = read('src/services/favorites.ts');
  assert.match(favorites, /verifyReleasedEpisodeSources\(withPreserved, todayStr\)/);
  assert.match(favorites, /season: ep\.seasonNumber/);
  const modal = read('src/components/NotificationModal.tsx');
  assert.match(modal, /notificationAudioLabel\(notif\.audio\)/);
  assert.doesNotMatch(modal, /Novo episódio disponível com dublagem PT-BR/);
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /seasonsDisplay\.kind === 'skeleton'/);
  assert.doesNotMatch(details, /Fallback: se catálogo não respondeu ainda, usa TMDB/);
  const hook = read('src/hooks/useSeasonEpisodes.ts');
  assert.doesNotMatch(hook, /\[\.\.\.tmdbList, \.\.\.requestedSeasons/);
});
