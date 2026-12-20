/**
 * Rodada 7A — regressões da rodada 6 (kids Live/downloads, cast,
 * limites backend, boundedCache, IME, relógio futuro, embed Live,
 * voz, cache de assinatura). Determinístico, sem bun/esbuild:
 * módulos puros reais via strip de tipos + _prod-extract; fiação por
 * fonte onde o comportamento exige React/servidor inteiro.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadPureModule(rel, names, globals = {}) {
  const src = stripTypeScriptTypes(read(rel))
    .replace(/^import[\s\S]*?;\s*$/gm, '')
    .replace(/^export\s+/gm, '');
  const globalNames = Object.keys(globals);
  const factory = new Function(
    ...globalNames,
    `${src}\nreturn { ${names.join(', ')} };`,
  );
  return factory(...globalNames.map((n) => globals[n]));
}

const scope = loadPureModule('src/services/profileScope.ts', [
  'isLiveChannelAllowedForKids', 'filterLiveChannelsForKids',
  'isDownloadVisibleToProfile',
]);
const voice = loadPureModule('src/utils/voiceCommandParser.ts', [
  'parseVoiceCommand', 'parseBestVoiceAlternative', 'hasVoiceNegation',
  'normalizeVoiceText', 'extractCommandAfterWakeWord',
]);
const liveVoice = loadPureModule('src/utils/liveVoiceCommands.ts', [
  'parseLiveVoiceCommand', 'parseBestLiveVoiceAlternative',
], {
  normalizeVoiceText: voice.normalizeVoiceText,
  extractCommandAfterWakeWord: voice.extractCommandAfterWakeWord,
  hasVoiceNegation: voice.hasVoiceNegation,
});

// ---------------------------------------------------------------- kids Live
test('kids Live: oficial editado (isCustom) continua visível, só servidores oficiais', () => {
  const officialEdited = {
    id: 'kids-1', category: 'Infantil', isCustom: true, isOfficial: true,
    servers: [{ url: 'https://custom.example/qualquer' }, { url: '/api/external-channel?name=Kids' }],
    officialServers: [{ url: '/api/external-channel?name=Kids' }],
  };
  const customLabelled = {
    id: 'custom-1', category: 'Infantil', isCustom: true, isOfficial: false,
    servers: [{ url: 'https://custom.example/x' }],
  };
  const adult = { id: 'premiere-1', category: 'Esportes', isOfficial: true, servers: [] };
  assert.equal(scope.isLiveChannelAllowedForKids(officialEdited), true);
  assert.equal(scope.isLiveChannelAllowedForKids(customLabelled), false);
  assert.equal(scope.isLiveChannelAllowedForKids(adult), false);
  const visible = scope.filterLiveChannelsForKids([officialEdited, customLabelled, adult]);
  assert.equal(visible.length, 1);
  assert.deepEqual(visible[0].servers, officialEdited.officialServers);
});

test('kids Live: App filtra open/settings/refresh/troca de perfil (sem bypass 60s)', () => {
  const app = read('src/App.tsx');
  assert.match(app, /scopeLiveList\(\[\.\.\.customOnly, \.\.\.refreshed\]\)/);
  assert.match(app, /setLiveChannelsList\(scopeLiveList\(/);
  assert.match(app, /activeProfile\.kind !== "kids" \|\| !activeLiveChannel/);
  assert.match(app, /kidsLiveRef\.current && !isLiveChannelAllowedForKids\(newChan\)/);
  const storage = read('src/services/liveTvStorage.ts');
  assert.match(storage, /isOfficial: true,\s*\n\s*officialServers: base\.servers/);
  assert.match(storage, /isOfficial: false, officialServers: undefined/);
});

test('kids Detalhes: correção de identidade reseta settled/classificação anterior', () => {
  const src = read('src/pages/DetailsPage.tsx');
  assert.match(src, /setTmdbSettledItemId\(null\);[\s\S]*?\}, \[itemId, item\.tmdbId\]\);/);
});

test('kids downloads: ativo sem dono some p/ criança; dono resolvido no trigger', () => {
  assert.equal(scope.isDownloadVisibleToProfile(undefined, 'crianca1', true), false);
  assert.equal(scope.isDownloadVisibleToProfile('crianca1', 'crianca1', true), true);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /const ownerProfileId = meta/);
  assert.equal((svc.match(/profileId: ownerProfileId/g) || []).length, 4);
  assert.doesNotMatch(svc, /profileId: meta\.profileId/);
});

// ---------------------------------------------------------------- cast
test('cast: md-proxy/live-stream-proxy são stream direto mesmo sem extensão na query', () => {
  const { isDirectCastUrl } = loadProduction('src/services/webCastSdk.ts', ['isDirectCastUrl']);
  // URL real do format=json quando a CDN não tem .mp4 no caminho.
  assert.equal(isDirectCastUrl('https://play-infinity.stream/api/md-proxy?url=https%3A%2F%2Fcdn.example%2Fv%2Fabc123&fileId=x'), true);
  assert.equal(isDirectCastUrl('https://play-infinity.stream/api/live-stream-proxy?url=https%3A%2F%2Fcdn.example%2Fcanal'), true);
  assert.equal(isDirectCastUrl('https://play-infinity.stream/api/external-channel?name=Discovery%20Kids'), true);
  // Página embed continua barrada.
  assert.equal(isDirectCastUrl('https://v1.watchplay.shop/movie/tt123'), false);
  assert.equal(isDirectCastUrl('https://play-infinity.stream/api/byse-proxy-iframe?id=1'), false);
});

// ---------------------------------------------------------------- backend
test('backend: check-season clampa count>100 em vez de 400 (temporada longa)', () => {
  const src = read('server/routes/checkSeasonRoutes.ts');
  assert.match(src, /const count = Math\.min\(rawCount, 100\)/);
  assert.doesNotMatch(src, /count > 100\) \{/);
});

test('backend: lookups leves fora do bucket compartilhado de scraping', () => {
  const src = read('server.ts');
  assert.match(src, /const lookupLimiter = rateLimit\(\{[\s\S]*?max: 120/);
  assert.match(src, /req\.path\.startsWith\("\/encontrei-lookup"\)[\s\S]*?return lookupLimiter/);
  const prefixes = src.slice(src.indexOf('const scrapingPrefixes'), src.indexOf('app.use("/api"'));
  assert.doesNotMatch(prefixes, /encontrei-lookup|catalog-season|check-season/);
  assert.match(prefixes, /"\/md-stream"/);
  assert.doesNotMatch(prefixes, /"\/download"/, 'download segmentado tem bucket próprio de streaming');
  assert.match(src, /req\.path === "\/download" \|\|[\s\S]{0,400}return liveStreamLimiter/);
});

test('boundedCache: pageCache WatchPlayer tem orçamento em bytes', async () => {
  const cache = loadPureModule('server/services/watchPlayerPageCache.ts', [
    'fetchWatchPlayerPageCached', 'WATCH_PLAYER_PAGE_CACHE_MAX_BYTES',
  ]);
  let fetches = 0;
  const bigHtml = 'x'.repeat(2 * 1024 * 1024);
  const fetchImpl = async (url) => {
    fetches++;
    return { status: 200, finalUrl: url, html: bigHtml, blockedRedirect: false };
  };
  // 20 páginas de 2MB = 40MB > teto de 24MB: as antigas são expulsas.
  for (let i = 0; i < 20; i++) {
    await cache.fetchWatchPlayerPageCached(`https://v2.example/tvshow/1/1/${i}`, 1000, fetchImpl);
  }
  const before = fetches;
  await cache.fetchWatchPlayerPageCached('https://v2.example/tvshow/1/1/19', 1000, fetchImpl);
  assert.equal(fetches, before, 'mais recente continua em cache');
  await cache.fetchWatchPlayerPageCached('https://v2.example/tvshow/1/1/0', 1000, fetchImpl);
  assert.equal(fetches, before + 1, 'antiga expulsa pelo teto de bytes');
  assert.ok(cache.WATCH_PLAYER_PAGE_CACHE_MAX_BYTES <= 32 * 1024 * 1024);
});

// ---------------------------------------------------------------- voz
test('voz: negação na primária veta hipótese secundária sem o "não"', () => {
  assert.equal(voice.parseBestVoiceAlternative(['não pausa', 'pausa']).command, null);
  assert.equal(voice.parseBestVoiceAlternative(['infinity não aumenta o volume', 'aumenta o volume']).command, null);
  // Sem negação, secundária continua valendo.
  assert.equal(voice.parseBestVoiceAlternative(['xyz', 'pausa']).command?.action, 'PAUSE');
  const channels = [{ id: 'globo', name: 'Globo' }];
  assert.equal(liveVoice.parseBestLiveVoiceAlternative(['não troca de canal', 'troca de canal'], channels), null);
  assert.equal(liveVoice.parseBestLiveVoiceAlternative(['não coloca na globo', 'coloca na globo'], channels), null);
});

test('voz: seek composto com segundo termo composto soma certo', () => {
  assert.equal(voice.parseVoiceCommand('volta um minuto e vinte e cinco segundos')?.seekSeconds, 85);
  assert.equal(voice.parseVoiceCommand('avança dois minutos e trinta e cinco segundos')?.seekSeconds, 155);
  assert.equal(voice.parseVoiceCommand('volta um minuto e trinta segundos')?.seekSeconds, 90);
  assert.equal(voice.parseVoiceCommand('volta um minuto e meio')?.seekSeconds, 90);
});

// ---------------------------------------------------------------- demais fiações
test('embed Live: zap/drawer/voz por nome saem da suspensão', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  // goAdjacent + CHANNEL_BY_NAME + drawer limpam a suspensão.
  assert.ok((modal.match(/embedSuspendedRef\.current = false;/g) || []).length >= 6);
  assert.match(modal, /Zap explícito sai da suspensão embed/);
});

test('assinatura A→B: timer/dados da conta anterior limpos na troca', () => {
  const hook = read('src/hooks/useSubscription.ts');
  assert.match(hook, /previousUid && previousUid !== user\.uid\) \{\s*\n(?:.*\n)*?\s*clearExpiryTimer\(\);\s*\n\s*dataRef\.current = null;/);
});

test('IME Android: padding custom não anula o teclado; PiP continua zero', () => {
  const main = read('android/app/src/main/java/com/playinfinity/app/MainActivity.java');
  assert.match(main, /Math\.max\(StatusBarPlugin\.getCustomPaddingBottom\(\), imeBottom\)/);
  assert.match(main, /isInPictureInPictureMode\(\)\) \{\s*\n\s*view\.setPadding\(0, 0, 0, 0\)/);
});

test('relógio futuro: poda de assistidos clampa carimbo futuro', () => {
  const src = read('src/services/watchedEpisodes.ts');
  assert.match(src, /function capWatchedStore\(store: WatchedStore, now: number = Date\.now\(\)\)/);
  assert.match(src, /clampTs\(ma\?\.updatedAt \|\| 0\) - clampTs\(mb\?\.updatedAt \|\| 0\)/);
});
