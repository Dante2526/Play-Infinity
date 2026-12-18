// Catálogo rodada 2 (2026-12-17): pager transitório, snapshot/buffer,
// sino kids dinâmico, agenda preservada, tipos de favorito, monetização,
// selo de áudio fresco/expirado, busca incomplete, batch fatiado e
// superfícies (semana/sagas/favoritos/histórico/detalhes).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let paging;
let hints;
before(async () => {
  paging = await import(pathToFileURL(path.join(ROOT, 'src/services/catalogPaging.ts')).href);
  hints = await import(pathToFileURL(path.join(ROOT, 'src/services/availabilityHints.ts')).href);
});

const fav = loadProduction('src/services/favorites.ts', [
  'mergeFavoriteTypes', 'mergePreservedSchedule',
]);
const sync = loadProduction('server/services/catalogueSync.ts', [
  'audioHintFromLabel', 'audioHintFromEntry',
]);
const batch = loadProduction('server/services/playableBatch.ts', ['audioFromLabel']);

test('pager: falha transitória não avança cursor nem esgota sem total', async () => {
  let failPage2 = true;
  const pager = new paging.CatalogPager(
    async (pg) => {
      if (pg === 2 && failPage2) return { items: [], failed: true };
      return {
        items: Array.from({ length: 10 }, (_, i) => ({ id: (pg - 1) * 10 + i + 1 })),
        totalPages: 0, totalResults: 0,
      };
    },
    (i) => `movie-${i.id}`,
  );
  const first = await pager.getPage(1);
  assert.equal(first.exhausted, false);
  assert.equal(first.incomplete, true);
  assert.equal(pager.nextTmdbPage, 2, 'cursor para na página que falhou');
  failPage2 = false;
  const retry = await pager.getPage(1);
  assert.equal(retry.items.length, 20);
  assert.deepEqual(retry.items.map((i) => i.id), Array.from({ length: 20 }, (_, i) => i + 1));
});

test('pager: lote vazio sem total não marca exhausted', async () => {
  const pager = new paging.CatalogPager(
    async () => ({ items: [], totalPages: 0, totalResults: 0 }),
    (i) => `movie-${i.id}`,
  );
  const slice = await pager.getPage(1);
  assert.equal(slice.exhausted, false);
  assert.equal(slice.incomplete, true);
  assert.equal(slice.filledPages, 0);
});

test('pager: revalidate preserva buffer da página >1 e poda morto', async () => {
  const fetchPage = async (pg) => ({
    items: Array.from({ length: 20 }, (_, i) => ({ id: (pg - 1) * 20 + i + 1 })),
    totalPages: 5, totalResults: 100,
  });
  const pager = new paging.CatalogPager(fetchPage, (i) => `movie-${i.id}`);
  await pager.getPage(1);
  const p2 = await pager.getPage(2);
  assert.equal(p2.items[0].id, 21);
  pager.revalidate(fetchPage, (item) => item.id !== 25);
  const after = await pager.getPage(2);
  assert.equal(after.items.length, 20, 'página 2 não esvazia no snapshot novo');
  assert.ok(!after.items.some((i) => i.id === 25), 'morto podado');
});

test('pager: salto de janela varre proporcional e informa filledPages', async () => {
  const pager = new paging.CatalogPager(
    async (pg) => ({
      items: Array.from({ length: 5 }, (_, i) => ({ id: (pg - 1) * 5 + i + 1 })),
      totalPages: 100, totalResults: 2000,
    }),
    (i) => `movie-${i.id}`,
  );
  const slice = await pager.getPage(4);
  assert.ok(slice.filledPages >= 1);
  assert.equal(slice.incomplete, slice.items.length < 20 && !slice.exhausted);
});

test('selo: fresco vence embutido velho; embutido sem carimbo expira', () => {
  const now = 10_000_000_000;
  assert.equal(hints.resolveAudioHint('dub', 'sub', now - 1000, now), 'dub');
  assert.equal(hints.resolveAudioHint(null, 'sub', undefined, now), null);
  assert.equal(hints.resolveAudioHint(null, 'sub', now - 2 * 60 * 60 * 1000, now), null);
  assert.equal(hints.resolveAudioHint(null, 'sub', now - 1000, now), 'sub');
});

test('selo servidor: sub só explícito, rótulo qualquer não vira Legendado', () => {
  assert.equal(sync.audioHintFromLabel('Original'), null);
  assert.equal(sync.audioHintFromLabel('Inglês'), null);
  assert.equal(sync.audioHintFromLabel('Legendado'), 'sub');
  assert.equal(sync.audioHintFromLabel('Dublado'), 'dub');
  assert.equal(sync.audioHintFromEntry({ audio: 'Original', server_audio: { a: 'Legendado' } }), 'sub');
  assert.equal(batch.audioFromLabel('original'), null);
  assert.equal(batch.audioFromLabel('legendado'), 'sub');
});

test('favoritosTipos: importa da nuvem, local conhecido vence', () => {
  assert.deepEqual(
    fav.mergeFavoriteTypes({ 10: 'movie' }, { 10: 'series', 11: 'series', 12: 'x' }),
    { 10: 'movie', 11: 'series' },
  );
  const src = read('src/services/favorites.ts');
  assert.match(src, /data\.favoritosTipos/);
  assert.match(src, /favoritosTiposPorPerfil/);
  assert.match(src, /sameIdentity/, 'typeSwap não herda identidade');
});

test('agenda: série que falhou preserva entradas anteriores', () => {
  const fresh = [{ id: 'a', seriesId: 1, tmdbId: 1 }];
  const cached = [
    { id: 'b', seriesId: 2, tmdbId: 2 },
    { id: 'c', seriesId: 3, tmdbId: 3 },
  ];
  const merged = fav.mergePreservedSchedule(fresh, cached, new Set([2]));
  assert.deepEqual(merged.map((e) => e.id), ['a', 'b']);
  assert.match(read('src/services/favorites.ts'), /failedIds\.add\(id\)/);
});

test('plataformas: monetização flatrate|free|ads sem aluguel/compra', () => {
  const tmdb = read('src/services/tmdb.ts');
  const occurrences = tmdb.match(/with_watch_monetization_types=flatrate\|free\|ads/g) || [];
  assert.ok(occurrences.length >= 5, `esperava >=5, veio ${occurrences.length}`);
  assert.ok(!/with_watch_providers=[^`]*`/.test(tmdb.replace(/with_watch_monetization_types=flatrate\|free\|ads/g, ''))
    || occurrences.length >= 5);
});

test('snapshot servidor entrega audioHints e cliente lê', () => {
  assert.match(read('server/routes/encontreiLookup.ts'), /audioHints: snapshot\.audioHints/);
  assert.match(read('server/services/catalogueSync.ts'), /collectAvailableIds/);
  assert.match(read('src/services/availabilityHints.ts'), /data\.audioHints/);
});

test('getAllCatalogItems invalida com snapshotVersion', () => {
  const src = read('src/services/favorites.ts');
  assert.match(src, /cachedCatalogSnapshotVersion === snapshotVersion/);
  assert.match(src, /getAvailabilitySnapshotVersion\(\)/);
});

test('continue kids normalizado + coletor mediaType', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /getCatalogItemByTypeAndId\(Number\(item\.tmdbId\), historyType\)/);
  assert.match(home, /type: historyType/);
  assert.match(home, /original_language: \(catalogItem as any\)\?\.original_language/);
  assert.match(home, /item\.mediaType === 'series' \|\| item\.type === 'series'/);
  assert.match(home, /kidsCertAttemptedRef = useRef<Map<string, number>>/);
  assert.match(home, /10 \* 60 \* 1000/, 'retry kids após 10min');
  assert.match(home, /catalogFilter\(personalContinueItems\)/, 'morto sai da fileira pessoal');
  assert.match(home, /PROFILE_SWITCHED_EVENT, syncScope/);
});

test('sino kids usa catálogo + meta dinâmico + meta da agenda', () => {
  const src = read('src/services/notifications.ts');
  assert.match(src, /getStoredDynamicFavoritesMeta/);
  assert.match(src, /isKidsSafe\(candidate\)/);
  assert.ok(!src.includes("isKidsSafe({ title: n.seriesTitle"));
});

test('busca: falha TMDB incomplete, batch fatiado, série sem S1E1 fixo', () => {
  const src = read('src/services/catalogSearch.ts');
  assert.match(src, /searchMultiOutcome/);
  assert.match(src, /metadataFailed/);
  assert.match(src, /start \+= 25/);
  assert.match(src, /recentSeasonTarget\(details, Date\.now\(\)\)/);
  assert.ok(!src.includes("params.set('season', '1'); params.set('episode', '1')"));
  const media = read('src/utils/mediaUtils.ts');
  assert.match(media, /start \+= 25/, 'batch do mediaUtils fatiado em 25');
});

test('detalhes: similares em blocos, TTL negativo, total maior episódio', () => {
  const src = read('src/pages/DetailsPage.tsx');
  assert.match(src, /start \+= 25/);
  assert.match(src, /SIMILAR_CERT_NEGATIVE_TTL/);
  assert.match(src, /Math\.max\(max, ep\.ep \|\| 0\)/);
});

test('superfícies: semana 7 dias, sagas contador, favoritos morto, histórico kids', () => {
  assert.match(read('src/components/ReleaseCalendarPage.tsx'), /6 \* 86400000/);
  assert.match(read('src/components/SagasPage.tsx'), /de \$\{activeSaga\.movies\.length\} Filmes/);
  const favPage = read('src/pages/FavoritesPage.tsx');
  assert.match(favPage, /isMediaConfirmedDead\(item\)/);
  assert.match(favPage, /Indisponível/);
  assert.ok(!favPage.includes('No Calendário'), 'badge morto do schedule estático saiu');
  assert.match(read('src/components/ProfileHistorySettings.tsx'), /targetId > 0/);
  assert.match(read('src/services/tmdb.ts'), /inflightKey/, 'cache:false fora do voo cacheado');
});
