/**
 * Item 4 da bateria (estado em memória / serverless).
 *
 * Produção NÃO é Vercel: é VPS Oracle com PM2 cluster de 2 workers —
 * mas o defeito era o mesmo com outra causa: customStreams vivia só
 * num array em memória (webhook num worker, leitura no outro =
 * episódio aparece e some; restart apaga tudo), sem limite/dedup e
 * com id Date.now() colidível. mostWatched persistia em disco, mas
 * cada worker sobrescrevia o arquivo com a própria cópia (incremento
 * do outro worker perdido). server-blocks carregava 1x e nunca relia.
 *
 * Contrato corrigido:
 * - customStreams: store em data/custom-streams.json compartilhado,
 *   dedup por episódio, teto, id UUID;
 * - mostWatched: mescla por delta local (disco + não-persistido);
 * - server-blocks: sync por mtime + reload antes de mutar;
 * - legado Vercel removido do código (sem vercel.json/api no repo).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { loadProduction } = require('./_prod-extract.cjs');

const cs = loadProduction('server/services/customStreams.ts', [
  'MAX_CUSTOM_STREAMS', 'normalizeTitle', 'normalizePlayerUrl',
  'customStreamDedupeKey', 'byNewestFirst', 'upsertCustomStream',
  'mergeCustomStreams', 'createCustomStreamStore',
], { fs, path });

const ep = (extra = {}) => ({
  id: 'custom-x', title: 'Hora de Aventura', type: 'series', season: 7, episode: 25,
  playerUrl: 'https://example.com/player/1', createdAt: '2026-12-16T10:00:00.000Z', ...extra,
});

test('customStreams: reenvio do mesmo episódio deduplica e preserva id', () => {
  const first = cs.upsertCustomStream([], ep());
  assert.equal(first.inserted, true);
  const again = cs.upsertCustomStream(first.list, ep({
    id: 'custom-y', playerUrl: 'https://example.com/player/2',
    createdAt: '2026-12-16T11:00:00.000Z',
  }));
  assert.equal(again.inserted, false);
  assert.equal(again.list.length, 1);
  assert.equal(again.item.id, 'custom-x');
  assert.equal(again.item.playerUrl, 'https://example.com/player/2');
  // Acento/caixa no título não duplica.
  const accent = cs.upsertCustomStream(again.list, ep({ title: 'Hóra de Aventura' }));
  assert.equal(accent.list.length, 1);
  // Episódio diferente entra.
  const other = cs.upsertCustomStream(again.list, ep({ episode: 26, id: 'custom-z' }));
  assert.equal(other.list.length, 2);
});

test('customStreams: teto mantém só os mais recentes', () => {
  let list = [];
  for (let i = 1; i <= 10; i++) {
    list = cs.upsertCustomStream(list, ep({
      id: `custom-${i}`, episode: i,
      createdAt: `2026-12-16T10:${String(i).padStart(2, '0')}:00.000Z`,
    }), 5).list;
  }
  assert.equal(list.length, 5);
  assert.deepEqual(list.map((i) => i.episode), [10, 9, 8, 7, 6]);
  assert.equal(cs.MAX_CUSTOM_STREAMS, 200);
});

test('customStreams: dois workers no mesmo arquivo se enxergam', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-streams-'));
  const filePath = path.join(dir, 'custom-streams.json');
  const workerA = cs.createCustomStreamStore({ filePath, enabled: true });
  const workerB = cs.createCustomStreamStore({ filePath, enabled: true });

  workerA.add(ep());
  // Leitura no outro worker vê o episódio do webhook (antes: sumia).
  assert.equal(workerB.list().length, 1);
  assert.equal(workerB.list()[0].episode, 25);

  // Reenvio pelo outro worker não duplica nem apaga o do primeiro.
  const resend = workerB.add(ep({ id: 'custom-outro' }));
  assert.equal(resend.inserted, false);
  assert.equal(workerA.list().length, 1);

  workerB.add(ep({ id: 'custom-26', episode: 26, createdAt: '2026-12-16T12:00:00.000Z' }));
  assert.deepEqual(workerA.list().map((i) => i.episode), [26, 25]);

  // Restart (store novo) relê do disco.
  const restarted = cs.createCustomStreamStore({ filePath, enabled: true });
  assert.equal(restarted.list().length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

// mostWatchedKey fiel ao de produção (tipo:tmdbId) só pra extração.
const mostWatchedKey = (raw) => {
  const tmdbId = Number(raw?.tmdbId) || Number(raw?.id);
  return tmdbId ? `${raw?.type === 'series' ? 'series' : 'movie'}:${tmdbId}` : '';
};
const { trimMostWatchedItems } = loadProduction('src/services/mostWatchedLogic.ts', [
  'trimMostWatchedItems',
], { mostWatchedKey });
const mw = loadProduction('server/services/mostWatched.ts', [
  'MAX_MOST_WATCHED_ITEMS', 'mergeMostWatchedItems',
], { mostWatchedKey, trimMostWatchedItems });

const watched = (extra = {}) => ({
  id: 42, tmdbId: 42, title: 'FANTASMAS', type: 'series', views: 100,
  lastWatched: '2026-12-16T10:00:00.000Z', ...extra,
});

test('mostWatched: mescla soma delta local sem perder incremento do outro worker', () => {
  // Baseline 100 nos dois. Worker A incrementou e salvou (disco=101).
  // Worker B incrementou na cópia dele (memória=101, baseline=100).
  const merged = mw.mergeMostWatchedItems(
    [watched({ views: 101 })],
    [watched({ views: 101 })],
    new Map([['series:42', 100]]),
  );
  assert.equal(merged.items[0].views, 102);
  // Baseline devolvida é o disco: delta de B segue pendente até salvar.
  assert.equal(merged.baselineViews.get('series:42'), 101);

  // Sem delta local, adota o disco (não volta no tempo).
  const adopt = mw.mergeMostWatchedItems(
    [watched({ views: 105 })], [watched({ views: 100 })],
    new Map([['series:42', 100]]),
  );
  assert.equal(adopt.items[0].views, 105);

  // Item só local (novo neste worker) e item só no disco coexistem.
  const both = mw.mergeMostWatchedItems(
    [watched({ id: 7, tmdbId: 7, views: 3 })],
    [watched({ views: 1 })],
    new Map(),
  );
  assert.equal(both.items.length, 2);
  assert.equal(both.items.find((i) => i.tmdbId === 42).views, 1);
});

test('wiring: webhook usa store compartilhado e id UUID; sem legado Vercel', () => {
  const catalog = read('server/routes/catalog.ts');
  assert.match(catalog, /customStreamStore\.add\(newItem\)/);
  assert.match(catalog, /customStreamStore\.list\(\)/);
  assert.match(catalog, /"custom-" \+ crypto\.randomUUID\(\)/);
  assert.doesNotMatch(catalog, /const customStreams/);

  const blocks = read('server/routes/serverBlocks.ts');
  assert.equal((blocks.match(/ensureLoaded\(true\)/g) || []).length, 3);
  assert.match(blocks, /_blocksDiskMtimeMs/);
  assert.match(blocks, /renameSync\(tmpFile, BLOCKS_FILE\)/);

  const watchedSrc = read('server/services/mostWatched.ts');
  assert.match(watchedSrc, /syncMostWatchedFromDisk\(\)/);
  assert.match(watchedSrc, /mergeMostWatchedItems\(disk, mostWatchedMemoryCache/);

  // Legado Vercel: nenhum branch morto e nenhum arquivo serverless.
  for (const f of ['server.ts', 'server/services/mostWatched.ts', 'server/routes/catalog.ts']) {
    assert.doesNotMatch(read(f), /process\.env\.VERCEL/, f);
  }
  assert.equal(fs.existsSync(path.join(root, 'vercel.json')), false);
  assert.equal(fs.existsSync(path.join(root, 'api')), false);
});
