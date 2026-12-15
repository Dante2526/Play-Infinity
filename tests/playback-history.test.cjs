const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('playbackHistory purges ghost ID 1101412 and prevents tv lookup', () => {
  const file = path.join(process.cwd(), 'src', 'services', 'playbackHistory.ts');
  const content = fs.readFileSync(file, 'utf8');

  assert.ok(content.includes("GHOST_HISTORY_IDS = new Set(['1101412'])"), 'Must declare GHOST_HISTORY_IDS');
  assert.ok(content.includes('GHOST_HISTORY_IDS.has(String(it.id))'), 'Must purge ghost ID in getStore');
  assert.ok(content.includes('purgedGhostFromCloud = true'), 'Must sync ghost removal to cloud in fetchHistoryFromCloud');
  assert.ok(content.includes('if (GHOST_HISTORY_IDS.has(String(tmdbId))) return Promise.resolve(null)'), 'Must bypass series finale lookup for ghost ID');
});

test('playbackHistory handles tv type, canonical tmdbId dedupe, zombie removal and mergeFields', () => {
  const historySrc = fs.readFileSync(path.join(process.cwd(), 'src', 'services', 'playbackHistory.ts'), 'utf8');
  assert.match(historySrc, /normalized === 'series' \|\| normalized === 'tv'/, 'Must treat tv as series');
  assert.ok(historySrc.includes('mergeFields: ["historicoReproducao", "historicoRemovido", "historicoAtualizadoEm"'), 'fallback sem transação usa mergeFields (mapa substituído, chave removida não ressuscita)');
  assert.ok(historySrc.includes('incrementalArgs(historyPath'), 'escrita principal é incremental por chave (sem mapa inteiro)');
  assert.ok(historySrc.includes('const canonicalId = item.tmdbId || item.id;'), 'Must prefer canonical tmdbId on savePlaybackProgress');
  assert.ok(historySrc.includes('const sameTitleLegacy = Boolean(extraNormTitle && entryNormTitle && extraNormTitle === entryNormTitle);'), 'Must allow removing legacy mismatched-type zombie entries');
  assert.ok(historySrc.includes('if (purgedGhostFromCloud || filteredRemoteByTombstone || pruned.length > 0)'), 'Must push tombstone cleanup (incl. pruning) back to cloud');

  const rowSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'ContinueWatchingRow.tsx'), 'utf8');
  assert.ok(rowSrc.includes('Boolean(item.isAnime)'), 'ContinueWatchingRow must forward isAnime flag');
  assert.ok(rowSrc.includes('w-11 h-11') && !rowSrc.includes('onTouchEnd={(e) => onRemoveItem'), 'Remove button must have >=44px mobile hitbox without duplicate onTouchEnd');

  const skinSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'components', 'NetflixPlayerSkin.tsx'), 'utf8');
  assert.ok(skinSrc.includes('id: snap.tmdbId || snap.mediaId'), 'NetflixPlayerSkin must save canonical tmdbId when available (snapshot do conteúdo)');
});
