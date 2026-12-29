// Superfícies de retomada (frente B): regra única de concluído, resolução
// sem posição explícita (hero/busca/favoritos/downloads/detalhes via
// openPlayer), recuo de ~5s, fileira só após ~30s e wiring das superfícies.
// Os helpers puros são extraídos do fonte REAL de ContinueWatchingRow.tsx
// (bloco anterior ao JSX) e executados — nada de reimplementação local.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadResumeHelpers() {
  const src = read('src/components/ContinueWatchingRow.tsx');
  const start = src.indexOf('export const RESUME_REWIND_SECONDS');
  const end = src.indexOf('\ninterface ContinueWatchingItem');
  assert.ok(start > 0 && end > start, 'bloco de helpers de retomada não encontrado');
  const code = stripTypeScriptTypes(src.slice(start, end)).replace(/^export\s+/gm, '');
  const factory = new Function(
    `${code}\nreturn { RESUME_REWIND_SECONDS, CONTINUE_WATCHING_MIN_SECONDS,
      CONTINUE_WATCHING_DISPLAY_LIMIT, isResumeCompleted, resumeRemainingSeconds,
      formatRemainingTime, applyResumeRewind, shouldShowInContinueWatching,
      findHistoryEntry, resolveResumeTarget };`,
  );
  return factory();
}

const {
  CONTINUE_WATCHING_MIN_SECONDS,
  CONTINUE_WATCHING_DISPLAY_LIMIT,
  isResumeCompleted,
  formatRemainingTime,
  applyResumeRewind,
  shouldShowInContinueWatching,
  findHistoryEntry,
  resolveResumeTarget,
} = loadResumeHelpers();

const series = (over = {}) => ({
  id: 100, tmdbId: 100, type: 'series', mediaType: 'series',
  season: 2, episode: 5, currentTime: 600, duration: 2400,
  progressPercent: 25, serverKey: 'srv_x', updatedAt: 1, ...over,
});

test('concluído: regra única ≥95% ou restam <60s ou marcador completed', () => {
  assert.equal(isResumeCompleted(series({ currentTime: 2280, progressPercent: 95 })), true);
  assert.equal(isResumeCompleted(series({ currentTime: 2350, progressPercent: 90 })), true); // restam 50s
  assert.equal(isResumeCompleted(series({ currentTime: 100, progressPercent: 4, completed: true })), true);
  assert.equal(isResumeCompleted(series({ currentTime: 2200, progressPercent: 91 })), false); // restam 200s
  assert.equal(isResumeCompleted(series({ currentTime: 10, duration: 50, progressPercent: 20 })), false); // clipe curto
  assert.equal(isResumeCompleted(null), false);
});

test('genérico (T1E1 forçado ou sem S/E) retoma episódio salvo, não T1E1', () => {
  for (const requested of [
    { mediaType: 'series', season: 1, episode: 1 },
    { mediaType: 'series' },
    { mediaType: 'series', season: 2, episode: 5 },
  ]) {
    const target = resolveResumeTarget(series(), requested);
    assert.equal(target.kind, 'resume');
    assert.equal(target.season, 2);
    assert.equal(target.episode, 5);
    assert.equal(target.initialTime, 595); // recuo de ~5s
    assert.equal(target.serverKey, 'srv_x');
  }
});

test('concluído aponta próximo episódio do início, nunca créditos', () => {
  const target = resolveResumeTarget(
    series({ currentTime: 2380, progressPercent: 99, completed: true }),
    { mediaType: 'series', season: 1, episode: 1 },
  );
  assert.deepEqual(
    { kind: target.kind, season: target.season, episode: target.episode, initialTime: target.initialTime },
    { kind: 'next-episode', season: 2, episode: 6, initialTime: 0 },
  );
});

test('episódio específico diferente do salvo é escolha do usuário', () => {
  const target = resolveResumeTarget(series(), { mediaType: 'series', season: 1, episode: 3 });
  assert.equal(target.kind, 'fresh');
  assert.equal(target.season, 1);
  assert.equal(target.episode, 3);
  assert.equal(target.initialTime, undefined);
});

test('posição explícita é respeitada: 0 reassiste, >0 retoma com recuo', () => {
  assert.deepEqual(
    resolveResumeTarget(series(), { mediaType: 'series', season: 1, episode: 1, initialTime: 0 }),
    { season: 1, episode: 1, initialTime: 0, kind: 'explicit' },
  );
  assert.equal(
    resolveResumeTarget(series(), { mediaType: 'series', season: 2, episode: 5, initialTime: 600 }).initialTime,
    595,
  );
  assert.equal(applyResumeRewind(3), 0);
  assert.equal(applyResumeRewind(0), 0);
});

test('filme retoma sem S/E; concluído ou <5s abre fresco', () => {
  const movie = { id: 7, tmdbId: 7, type: 'movie', currentTime: 1800, duration: 5400, progressPercent: 33 };
  const target = resolveResumeTarget(movie, { mediaType: 'movie' });
  assert.equal(target.kind, 'resume');
  assert.equal(target.initialTime, 1795);
  assert.equal(resolveResumeTarget({ ...movie, currentTime: 3 }, { mediaType: 'movie' }).kind, 'fresh');
  assert.equal(resolveResumeTarget({ ...movie, completed: true }, { mediaType: 'movie' }).kind, 'fresh');
  assert.equal(resolveResumeTarget(null, { mediaType: 'series', season: 1, episode: 1 }).kind, 'fresh');
});

test('fileira só após ~30s; concluído entra como próximo episódio', () => {
  assert.equal(CONTINUE_WATCHING_MIN_SECONDS, 30);
  assert.ok(CONTINUE_WATCHING_DISPLAY_LIMIT > 25);
  assert.equal(shouldShowInContinueWatching(series({ currentTime: 29 })), false);
  assert.equal(shouldShowInContinueWatching(series({ currentTime: 30 })), true);
  assert.equal(shouldShowInContinueWatching(series({ currentTime: 2380, completed: true })), true);
});

test('próximo episódio nos primeiros segundos não some se a série já estava na fileira', () => {
  // Fluxo do dono (2026-12-28): E2 terminou, autoplay abriu o E3,
  // tocou 5-10s, pausou e fechou. O pointer vira E3 a ~7s (não
  // concluído) e o filtro de 30s escondia a série inteira.
  assert.equal(shouldShowInContinueWatching(series({
    episode: 3, currentTime: 7, progressPercent: 0, continueWatchingEstablished: true,
  })), true);
  assert.equal(shouldShowInContinueWatching(series({
    episode: 3, currentTime: 2, progressPercent: 0, continueWatchingEstablished: true,
  })), true);
  // Título novo amostrado por poucos segundos continua fora (regra
  // anti-abertura-acidental dos 30s segue valendo sem histórico).
  assert.equal(shouldShowInContinueWatching(series({
    episode: 1, currentTime: 7, progressPercent: 0, continueWatchingEstablished: false,
  })), false);
  assert.equal(shouldShowInContinueWatching(series({
    episode: 3, currentTime: 1, progressPercent: 0, continueWatchingEstablished: true,
  })), false);
});

test('tempo restante formatado sem inventar duração', () => {
  assert.equal(formatRemainingTime(32 * 60), '32 min');
  assert.equal(formatRemainingTime(65 * 60), '1h 05min');
  assert.equal(formatRemainingTime(45), 'menos de 1 min');
  assert.equal(formatRemainingTime(0), null);
  assert.equal(formatRemainingTime(null), null);
});

test('findHistoryEntry casa tmdb/imdb e respeita tipo', () => {
  const history = [series(), { id: 100, tmdbId: 100, type: 'movie', currentTime: 10, duration: 100 }];
  assert.equal(findHistoryEntry(history, { tmdbId: 100 }, 'series').season, 2);
  assert.equal(findHistoryEntry(history, { tmdbId: '100' }, 'movie').type, 'movie');
  assert.equal(findHistoryEntry(history, { tmdbId: 999 }, 'series'), null);
  assert.equal(findHistoryEntry(history, {}, 'series'), null);
});

test('wiring: openPlayer consulta histórico e reescreve URL do episódio', () => {
  const app = read('src/App.tsx');
  assert.match(app, /findHistoryEntry\(getPlaybackHistory\(\), \{ tmdbId, imdbId \}, mediaType\)/);
  assert.match(app, /resolveResumeTarget\(historyEntry/);
  assert.match(app, /\\\/tvshow\\\/\[\^\/\]\+\\\//);
});

test('wiring: onSnapshot aplica histórico sem loop de escrita', () => {
  const app = read('src/App.tsx');
  assert.match(app, /hasPendingWrites/);
  assert.match(app, /appliedRemoteHistoryRef/);
  assert.match(app, /applyRemoteHistory\(remoteHistory, data\.historicoRemovido \|\| \{\}, currentUser\.uid, DEFAULT_PROFILE_ID/, 'merge direto do snapshot, sem getDoc extra');
});

test('wiring: hero/detalhes não forçam T1E1 e CTA mostra Continuar T:E', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.doesNotMatch(home, /heroItem\?\.imdbId,\s*\n\s*1,\s*\n\s*1,/);
  assert.match(home, /heroCtaLabel/);
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /mainCtaLabel/);
  assert.match(details, /Reassistir do início/);
  assert.match(details, /savedResume\?\.currentTime \?\? 0/);
  assert.match(details, /progressPercent=\{epProgress\}/);
});

test('wiring: card sem mock T4E1/45min, com menu e tempo restante', () => {
  const row = read('src/components/ContinueWatchingRow.tsx');
  assert.doesNotMatch(row, /STRANGER/);
  assert.doesNotMatch(row, /45 \* 60/);
  assert.match(row, /Marcar como assistido/);
  assert.match(row, /Remover do Continue Assistindo/);
  assert.match(row, /remainingLabel/);
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /filter\(shouldShowInContinueWatching\)/);
  assert.match(home, /slice\(0, CONTINUE_WATCHING_DISPLAY_LIMIT\)/);
  assert.match(home, /Próximo episódio/);
});

test('wiring: drawer deriva progresso do histórico sem episodeMeta', () => {
  const drawer = read('src/components/player/EpisodeDrawer.tsx');
  assert.match(drawer, /findHistoryEntry\(getPlaybackHistory\(\), \{ tmdbId: watchedSeriesId \}, "series"\)/);
});
