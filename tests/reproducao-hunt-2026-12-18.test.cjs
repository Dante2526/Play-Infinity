/**
 * Caçada de reprodução 2026-12-18: irmãos do mesmo contrato.
 * - VIP/WatchPlay buildUrl sem s/e usa o episódio atual (não S1E1).
 * - Lookup Encontrei/Vizer: fonte só-StreamTape/BYSE não é descartada,
 *   dublado provado vence e áudio desconhecido não vira "Dublado".
 * - AniDigital live sem áudio pede dublado (igual SQLite/rotas).
 * - Prefs corrompidas (null) não mutam nem escurecem o player.
 * - Download: admin só com e-mail verificado (igual lease de telas).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// Sem esbuild/node_modules: extrai as funções reais de produção.
function loadPlayerServers() {
  return loadProduction('src/services/playerServers.ts', ['buildPlayerServers'], {
    isBlockedByAdmin: () => false,
    isServerBlacklisted: () => false,
  });
}
function loadParsing() {
  return loadProduction(
    'server/utils/encontreiParsing.ts',
    ['cleanCatalogFileId', 'catalogEntryHasSource', 'catalogEntryAudioRank', 'chooseCatalogLookupEntry'],
    { CATALOG_LOOKUP_PROVIDERS: ['mixdrop', 'streamtape', 'byse', 'doodstream'] },
  );
}
function loadPrefs() {
  return loadProduction('src/utils/playerPrefs.ts', [
    'PLAYBACK_RATES', 'MAX_PLAYBACK_RATE', 'DEFAULT_PLAYER_PREFS',
    'clamp', 'normalizePlaybackRate', 'normalizePlayerPrefs',
  ]);
}

test('VIP/WatchPlay buildUrl sem s/e: episódio atual, nunca S1E1', () => {
  const { buildPlayerServers } = loadPlayerServers();
  const list = buildPlayerServers({
    isSeries: true,
    isAnimeMedia: false,
    season: 3,
    episode: 7,
    title: 'Serie Teste',
    tmdbId: 12345,
    effectiveMovieId: null,
    mixdropFileId: null,
    streamtapeFileId: null,
    blockedServerKeys: new Set(),
    mixdropFileIdsRef: { current: {} },
    streamtapeFileIdsRef: { current: {} },
    lastKnownTimeRef: { current: 0 },
    connection: null,
    buildBalancedMixdropUrl: () => 'balanced',
    buildMixdropFallbackUrl: () => 'fallback',
  });
  const byKey = (key) => list.find((s) => s.key === key);
  assert.match(byKey('srv_vip').buildUrl('12345'), /s=3&e=7/);
  assert.match(
    byKey('srv_watchplay').buildUrl('12345'),
    new RegExp(encodeURIComponent('https://v2.watchplay.shop/tvshow/12345/3/7').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );
  // Explícito continua mandando (troca de episódio).
  assert.match(byKey('srv_vip').buildUrl('12345', 1, 2), /s=1&e=2/);
});

test('lookup Encontrei/Vizer: StreamTape/BYSE sozinhos entram; dublado vence', () => {
  const parsing = loadParsing();
  const tapeOnly = { audio: 'Legendado', servers: { streamtape: 'tapeABC' } };
  const byseOnly = { servers: { byse: 'byseABC' } };
  assert.equal(parsing.catalogEntryHasSource(tapeOnly), true);
  assert.equal(parsing.catalogEntryHasSource(byseOnly), true);
  assert.equal(parsing.catalogEntryHasSource({ servers: { mixdrop: 'hide' } }), false);
  assert.deepEqual(
    parsing.chooseCatalogLookupEntry(tapeOnly, null),
    { entry: tapeOnly, source: 'encontrei' },
  );
  // Dublado provado do Vizer vence legendado do Encontrei.
  const vizDub = { audio: 'Dublado', servers: { mixdrop: 'mixDub' } };
  assert.equal(parsing.chooseCatalogLookupEntry(tapeOnly, vizDub).source, 'vizer');
  // Desconhecido não passa na frente de dublado provado.
  const encUnknown = { servers: { mixdrop: 'mixX' } };
  assert.equal(parsing.catalogEntryAudioRank(encUnknown), 1);
  assert.equal(parsing.chooseCatalogLookupEntry(encUnknown, vizDub).source, 'vizer');
  // Empate de áudio: Encontrei (HD) continua preferido.
  const encDub = { audio: 'Dublado', servers: { mixdrop: 'mixEnc' } };
  assert.equal(parsing.chooseCatalogLookupEntry(encDub, vizDub).source, 'encontrei');
  // server_audio da fonte principal manda no rank.
  const mixed = {
    audio: 'Dublado',
    server_audio: { mixdrop: 'Legendado', streamtape: 'Dublado' },
    servers: { mixdrop: 'mixLeg', streamtape: 'tapeDub' },
  };
  assert.equal(parsing.catalogEntryAudioRank(mixed), 2);
});

test('lookup/cliente não inventam "Dublado" nem descartam byse/server_audio', () => {
  const route = read('server/routes/encontreiLookup.ts');
  assert.match(route, /chooseCatalogLookupEntry\(encontreiEp, vizerEp\)/);
  assert.match(route, /chooseCatalogLookupEntry\(encontreiMovie, vizerMovie\)/);
  assert.doesNotMatch(route, /audio: bestEp\.audio \|\| "Dublado"/);
  assert.doesNotMatch(route, /audio: bestMovie\.audio \|\| "Dublado"/);
  assert.match(route, /server_audio: \{ \.\.\.\(vizerEp\?\.server_audio/);
  const client = read('src/services/encontreiCatalog.ts');
  assert.doesNotMatch(client, /audio: data\.audio \|\| 'Dublado'/);
  assert.match(client, /byse: data\.byse \|\| null/);
  assert.match(client, /server_audio: data\.server_audio/);
});

test('AniDigital live sem áudio pede dublado, igual SQLite/rotas', () => {
  const resolver = read('server/services/anidigitalResolver.ts');
  assert.match(resolver, /const wantAudio: "dub" \| "leg" = opts\.audio === "leg" \? "leg" : "dub";/);
  assert.doesNotMatch(resolver, /opts\.audio === "dub" \? "dub" : "leg"/);
});

test('prefs corrompidas: null não vira volume 0 nem brilho mínimo', () => {
  const { normalizePlayerPrefs } = loadPrefs();
  const prefs = normalizePlayerPrefs({ volume: null, brightness: null, playbackRate: null });
  assert.equal(prefs.volume, 1);
  assert.equal(prefs.brightness, 1);
  assert.equal(prefs.playbackRate, 1);
  // Valores reais continuam valendo, inclusive volume 0 escolhido.
  assert.equal(normalizePlayerPrefs({ volume: 0 }).volume, 0);
  assert.equal(normalizePlayerPrefs({ volume: '0.5' }).volume, 0.5);
});

test('download: admin só com e-mail verificado (igual lease de telas)', () => {
  const sub = loadProduction('src/utils/subscriptionStatus.ts', [
    'ADMIN_EMAILS', 'isAdminEmail', 'parseTrialTimestamp', 'deriveStatus',
  ]);
  const access = loadProduction(
    'server/services/downloadAccess.ts',
    ['decideDownloadAccess'],
    { deriveStatus: sub.deriveStatus, isAdminEmail: sub.isAdminEmail },
  );
  const adminEmail = sub.ADMIN_EMAILS[0];
  assert.equal(access.decideDownloadAccess(null, adminEmail, true).allowed, true);
  assert.equal(access.decideDownloadAccess(null, adminEmail, false).allowed, false);
  assert.equal(access.decideDownloadAccess(null, adminEmail).allowed, false);
  const base = { plano: 'standard', assinatura: 'ATIVA', dataExpiracao: new Date(Date.now() + 86400000).toISOString() };
  assert.equal(access.decideDownloadAccess(base, adminEmail, false).allowed, false);
  assert.equal(access.decideDownloadAccess(base, adminEmail, true).allowed, true);
});
