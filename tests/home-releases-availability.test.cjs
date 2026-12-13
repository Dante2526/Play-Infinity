// Lançamentos/hero: confirmação unificada (qualquer servidor), fila 20,
// snapshot runtime com mortos, selo de áudio só confirmado, temporada nova.
// Lógica pura de src/services/availabilityHints.ts — sem rede.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let hints;

before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({
        stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false,
      });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      try {
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
        execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
        delete require.cache[tmp];
        return require(tmp);
      } catch {
        return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
      }
    }
  };
  hints = await load('src/services/availabilityHints');
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('batch: título só Saimo/Vidara/Lulu/VIP/Watch/Ani confirma (sem hoster)', () => {
  const requested = [
    { id: 1, type: 'movie' }, { id: 2, type: 'tv' }, { id: 3, type: 'movie' },
    { id: 4, type: 'tv' }, { id: 5, type: 'movie' }, { id: 6, type: 'tv' },
  ];
  const parsed = hints.parsePlayableBatch({
    playableIds: [],
    items: [
      { id: 1, type: 'movie', servers: ['saimo'], audio: 'dub' },
      { id: 2, type: 'tv', servers: ['vidara'], audio: 'sub' },
      { id: 3, type: 'movie', servers: ['lulu'] },
      { id: 4, type: 'tv', servers: ['vip'], audio: null },
      { id: 5, type: 'movie', servers: ['watchplay'] },
      { id: 6, type: 'tv', servers: ['anidigital'], audio: 'dub' },
    ],
  }, requested);
  for (const req of requested) {
    assert.equal(parsed.get(`${req.type}:${req.id}`).playable, true, `id ${req.id} confirmado`);
  }
  assert.equal(parsed.get('movie:1').audio, 'dub');
  assert.equal(parsed.get('tv:2').audio, 'sub');
  assert.equal(parsed.get('movie:3').audio, null, 'sem hint = sem selo');
  assert.equal(parsed.get('tv:4').audio, null);
});

test('batch: shapes legados playableIds/Movie/Series e audioHints mapa', () => {
  const parsed = hints.parsePlayableBatch(
    { playableMovieIds: [10], playableSeriesIds: [20], audioHints: { 'movie:10': 'dub', 20: 'legendado' } },
    [{ id: 10, type: 'movie' }, { id: 20, type: 'tv' }, { id: 30, type: 'movie' }],
  );
  assert.equal(parsed.get('movie:10').playable, true);
  assert.equal(parsed.get('movie:10').audio, 'dub');
  assert.equal(parsed.get('tv:20').playable, true);
  assert.equal(parsed.get('tv:20').audio, 'sub');
  assert.equal(parsed.get('movie:30').playable, false);
  assert.equal(parsed.get('movie:30').audio, null);
  // playable explícito false vence servers/audio
  const neg = hints.parsePlayableBatch(
    { items: [{ id: 1, type: 'movie', playable: false, servers: ['saimo'], audio: 'dub' }] },
    [{ id: 1, type: 'movie' }],
  );
  assert.equal(neg.get('movie:1').playable, false);
  assert.equal(neg.get('movie:1').audio, null, 'não confirmado nunca ganha selo');
  assert.equal(hints.parsePlayableBatch(null, [{ id: 1, type: 'movie' }]).size, 0);
});

test('lookup fallback: qualquer servidor confirma, vazio/erro não', () => {
  assert.equal(hints.lookupResponseHasSource({ saimo: 'https://x' }), true);
  assert.equal(hints.lookupResponseHasSource({ vidara: { url: 'https://x' } }), true);
  assert.equal(hints.lookupResponseHasSource({ vip: true }), true);
  assert.equal(hints.lookupResponseHasSource({ servers: ['lulu'] }), true);
  assert.equal(hints.lookupResponseHasSource({ byse: null, mixdrop: '', streamtape: false }), false);
  assert.equal(hints.lookupResponseHasSource({ error: 'not found', saimo: 'https://x' }), false);
  assert.equal(hints.lookupResponseHasSource({}), false);
  assert.equal(hints.lookupResponseHasSource(null), false);
});

test('snapshot runtime: parse, mortos excluem, união não esconde embutido', () => {
  const snap = hints.parseRuntimeSnapshot({
    movieIds: [1, 2], seriesIds: [3], deadMovieIds: [2, 9], deadSeriesIds: [],
    updatedAt: '2026-12-13T00:00:00Z', version: 'v7',
    audioHints: { 'movie:1': 'dub' },
  });
  assert.ok(snap);
  assert.equal(snap.version, 'v7');
  assert.equal(hints.runtimeAvailability(snap, 'movie', 1), true);
  assert.equal(hints.runtimeAvailability(snap, 'movie', 2), false, 'morto vence presença');
  assert.equal(hints.runtimeAvailability(snap, 'movie', 9), false);
  assert.equal(hints.runtimeAvailability(snap, 'tv', 3), true);
  assert.equal(hints.runtimeAvailability(snap, 'movie', 999), null, 'omissão = sem opinião (embutido decide)');
  assert.equal(hints.runtimeAvailability(snap, null, 1), true);
  assert.equal(hints.runtimeAvailability(snap, null, 9), null, 'morto só num tipo, tipo desconhecido: não exclui');
  assert.equal(snap.audio.get('movie:1'), 'dub');
  assert.equal(hints.parseRuntimeSnapshot({ movieIds: [], seriesIds: [] }), null, 'vazio = inutilizável');
  assert.equal(hints.parseRuntimeSnapshot(null), null);
  assert.equal(hints.parseRuntimeSnapshot('lixo'), null);
  const legacy = hints.parseRuntimeSnapshot({ ids: [5] });
  assert.equal(hints.runtimeAvailability(legacy, 'tv', 5), true);
});

test('candidatos: dedupe entre fontes preserva primeira ocorrência', () => {
  const merged = hints.mergeCandidates([
    [{ id: 1 }, { id: 2 }, { id: 3 }],
    [{ id: 3 }, { id: 4 }],
    [{ id: 2 }, { id: 5 }],
  ]);
  assert.deepEqual(merged.map((e) => e.item.id), [1, 2, 3, 4, 5]);
  assert.deepEqual(merged.map((e) => e.source), [0, 0, 0, 1, 2]);
});

test('fila: 20/ciclo, round-robin entre fontes, negativo válido fora', () => {
  const popular = Array.from({ length: 30 }, (_, i) => ({ id: i + 1 }));
  const byDate = Array.from({ length: 30 }, (_, i) => ({ id: 100 + i }));
  const entries = hints.mergeCandidates([popular, byDate]);
  const now = 1_000_000;
  const queue = hints.pickCheckQueue(entries, {
    confirmedIds: new Set([1, 2]),
    negativeUntil: new Map([[3, now + 60_000], [100, now - 1]]),
    lastAttempt: new Map([[4, now - 1000]]),
    now,
  });
  assert.equal(queue.length, 20);
  assert.equal(hints.RELEASE_CHECK_LIMIT, 20);
  assert.equal(hints.RELEASE_NEGATIVE_TTL_MS, 10 * 60 * 1000);
  const fromDate = queue.filter((e) => e.source === 1);
  assert.ok(fromDate.length >= 9, `fonte por data não faminta (${fromDate.length}/20)`);
  assert.ok(!queue.some((e) => e.item.id === 3), 'negativo válido fora da fila');
  assert.ok(queue.some((e) => e.item.id === 101), 'negativo expirado volta');
  assert.ok(!queue.some((e) => e.item.id === 1 || e.item.id === 2), 'confirmados fora');
});

test('temporada recente: temporada nova de série antiga; velha não vira lançamento', () => {
  const now = Date.parse('2026-12-13T00:00:00Z');
  const target = hints.recentSeasonTarget({
    seasons: [
      { season_number: 1, episode_count: 8, air_date: '2020-01-01' },
      { season_number: 4, episode_count: 8, air_date: '2026-11-20' },
    ],
    last_episode_to_air: { season_number: 4, episode_number: 3, air_date: '2026-12-04' },
  }, now);
  assert.deepEqual(target, { season: 4, episode: 3 });
  const bySeason = hints.recentSeasonTarget({
    seasons: [{ season_number: 2, episode_count: 6, air_date: '2026-12-01' }],
  }, now);
  assert.deepEqual(bySeason, { season: 2, episode: 1 });
  assert.equal(hints.recentSeasonTarget({
    seasons: [{ season_number: 1, episode_count: 8, air_date: '2019-05-01' }],
    last_episode_to_air: { season_number: 1, episode_number: 8, air_date: '2019-06-01' },
  }, now), null);
  assert.equal(hints.recentSeasonTarget(null, now), null);
  assert.equal(hints.recentSeasonTarget({ seasons: [{ season_number: 0, episode_count: 5, air_date: '2026-12-01' }] }, now), null, 'especiais fora');
});

test('selo: só hint confirmado vira rótulo', () => {
  assert.equal(hints.audioBadgeLabel('dub'), 'Dublado');
  assert.equal(hints.audioBadgeLabel('sub'), 'Legendado');
  assert.equal(hints.audioBadgeLabel(null), null);
  assert.equal(hints.audioBadgeLabel(undefined), null);
  assert.equal(hints.normalizeAudioHint('dublado'), 'dub');
  assert.equal(hints.normalizeAudioHint('leg'), 'sub');
  assert.equal(hints.normalizeAudioHint('unknown'), null);
  assert.equal(hints.normalizeAudioHint(42), null);
});

test('wiring: sem filtro só-hoster, snapshot runtime e selo no card', () => {
  const feed = read('src/services/homeReleaseFeed.ts');
  assert.ok(!feed.includes('data.mixdrop || data.mixdrop_encontrei'), 'filtro só-hoster removido');
  assert.ok(feed.includes('/api/check-playable-batch'));
  assert.ok(feed.includes('getMovieReleasesByDate') && feed.includes('getSeriesRecentEpisodes'));
  const media = read('src/utils/mediaUtils.ts');
  assert.ok(media.includes('/api/available-tmdb-ids'));
  assert.ok(media.includes('subscribeAvailabilitySnapshot'));
  assert.ok(!media.includes('hasMixdrop'), 'check live sem viés mixdrop');
  const card = read('src/components/ContentRow.tsx');
  assert.ok(card.includes('AudioBadge') && card.includes('CAM'), 'selo novo + CAM preservado');
  const home = read('src/pages/HomePage.tsx');
  assert.ok(home.includes('needsLiveCheck.slice(0, 20)'), 'hero confirma até 20');
  assert.ok(home.includes('subscribeAvailabilitySnapshot'));
});
