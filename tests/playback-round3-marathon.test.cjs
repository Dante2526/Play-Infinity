// Rodada 3 de bugs — Frente C: memória em maratona + restos.
// Embed pausado readyState<2 sem declarar autoplay-block, troca de
// perfil durante o play e caches sem teto em sessão longa.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let rec; let encontrei; let credits; let availability;
before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({ stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  };
  rec = await load('src/services/playbackRecovery');
  encontrei = await load('src/services/encontreiCatalog');
  credits = await load('src/services/creditsMarker');
  availability = await load('src/services/episodeAvailability');
});
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('autoplay bloqueado readyState 1 (só metadados) não pune servidor', () => {
  const base = { paused: true, durationSec: 3600, readyState: 1, buffering: false, playbackConfirmed: false };
  // preload=metadata + play() rejeitado: readyState nunca chega a 2.
  assert.equal(rec.isAutoplayBlockedStatus(base), true);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, readyState: 2 }), true);
  // Sem metadados / buffering / tocando / já confirmado: não é bloqueio.
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, readyState: 0 }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, buffering: true }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, durationSec: 0 }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, paused: false }), false);
  assert.equal(rec.isAutoplayBlockedStatus({ ...base, playbackConfirmed: true }), false);
  // Metadados confirma mais devagar (embed lento ainda pode dar play),
  // mas bem antes do watchdog de startup.
  assert.equal(rec.autoplayGestureConfirmMs(1), rec.AUTOPLAY_METADATA_GESTURE_CONFIRM_MS);
  assert.equal(rec.autoplayGestureConfirmMs(2), rec.AUTOPLAY_GESTURE_CONFIRM_MS);
  assert.ok(rec.AUTOPLAY_METADATA_GESTURE_CONFIRM_MS > rec.AUTOPLAY_GESTURE_CONFIRM_MS);
  assert.ok(rec.AUTOPLAY_METADATA_GESTURE_CONFIRM_MS < 10500);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: true, playbackConfirmed: false }), true);
});

test('wiring modal: candidato readyState<2 com prazo próprio e sinal fresco', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /autoplayGestureConfirmMs\(isFiniteSec\(data\.readyState\)/);
  assert.match(modal, /autoplayCandidateLastMatchRef/);
  assert.match(modal, /confirmMs \+ 2500/);
});

test('encontreiCatalog: cache LRU com teto na maratona', async () => {
  let fetches = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    fetches += 1;
    return { ok: true, json: async () => ({ mixdrop: 'file-x', audio: 'Dublado' }) };
  };
  try {
    for (let ep = 1; ep <= 120; ep += 1) await encontrei.findEpisode(999, 1, ep);
    assert.equal(fetches, 120);
    await encontrei.findEpisode(999, 1, 1); // hit LRU renova o ep.1
    assert.equal(fetches, 120);
    await encontrei.findEpisode(999, 1, 121); // estoura: despeja o mais velho (ep.2)
    assert.equal(fetches, 121);
    await encontrei.findEpisode(999, 1, 1); // ep.1 sobreviveu pelo toque
    assert.equal(fetches, 121);
    await encontrei.findEpisode(999, 1, 2); // ep.2 foi despejado: re-busca
    assert.equal(fetches, 122);
  } finally {
    global.fetch = originalFetch;
  }
});

test('creditsMarker: cache em memória com o mesmo teto do storage', () => {
  credits.clearCreditsMarkerMemoryCache();
  const now = Date.now();
  for (let ep = 1; ep <= 350; ep += 1) {
    credits.writeEpisodeSegmentsCache(
      { tmdbId: 888, season: 1, episode: ep, durationSec: 3600 },
      null, null, now + ep, null,
    );
  }
  // Sem storage: ep.1 despejado da memória (miss), ep.350 retido (hit).
  assert.equal(
    credits.readEpisodeSegmentsCache({ tmdbId: 888, season: 1, episode: 1, durationSec: 3600 }, now + 400, null),
    undefined,
  );
  assert.notEqual(
    credits.readEpisodeSegmentsCache({ tmdbId: 888, season: 1, episode: 350, durationSec: 3600 }, now + 400, null),
    undefined,
  );
  credits.clearCreditsMarkerMemoryCache();
});

test('episodeAvailability: playable com teto FIFO', async () => {
  let fetches = 0;
  const originalFetch = global.fetch;
  global.fetch = async (_url, opts) => {
    fetches += 1;
    const ids = JSON.parse(opts.body).ids;
    return { ok: true, json: async () => ({ playableIds: ids, playableMovieIds: ids, playableSeriesIds: ids }) };
  };
  try {
    for (let start = 1; start <= 2100; start += 100) {
      const ids = Array.from({ length: 100 }, (_, i) => start + i);
      await availability.checkPlayableBatch(ids);
    }
    const afterFill = fetches;
    await availability.checkPlayableBatch([2100]); // recente: cache
    assert.equal(fetches, afterFill);
    await availability.checkPlayableBatch([1]); // despejado: re-busca
    assert.equal(fetches, afterFill + 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('tetos nos demais caches de sessão longa (wiring)', () => {
  assert.match(read('src/hooks/useScrubThumbnails.ts'), /SCRUB_THUMBNAIL_CACHE_MAX = 36/);
  assert.match(read('src/hooks/useScrubThumbnails.ts'), /evicted/);
  assert.match(read('src/hooks/useProviderFileIds.ts'), /FILE_ID_MAP_MAX = 48/);
  assert.match(read('src/hooks/useProviderFileIds.ts'), /pruneFileIdRecord/);
  assert.match(read('src/services/tmdb.ts'), /IDENTITY_CACHE_MAX = 150/);
  assert.match(read('src/services/tmdb.ts'), /SEASON_REMAP_CACHE_MAX = 300/);
  assert.match(read('src/services/serverBlocksClient.ts'), /SERVER_BLOCKS_CACHE_MAX = 100/);
  assert.match(read('src/services/playbackHistory.ts'), /SERIES_LAST_SEASON_CACHE_MAX = 100/);
});

test('troca de perfil durante o play: sessão presa ao perfil e player fecha', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const history = read('src/services/playbackHistory.ts');
  const watched = read('src/services/watchedEpisodes.ts');
  // Modal captura o perfil na abertura e fecha na troca (evento +
  // outra aba via storage), em vez de seguir tocando no novo perfil.
  assert.match(modal, /sessionProfileIdRef = useRef<string>\(readActiveProfileId\(\)\)/);
  assert.match(modal, /PROFILE_SWITCHED_EVENT, onProfileChanged/);
  assert.match(modal, /PROFILES_UPDATED_EVENT, onProfileChanged/, 'virar criança no mesmo id também fecha');
  assert.match(modal, /e\.key === PROFILES_STORAGE_KEY/);
  assert.match(modal, /markEpisodeWatched\(resolvedId, season, episode, true, sessionProfileIdRef\.current\)/);
  assert.match(modal, /profileId: sessionProfileIdRef\.current/);
  // Skin grava (inclusive flush de unmount/ended) no perfil da sessão.
  assert.match(skin, /sessionProfileIdRef = useRef<string>\(readActiveProfileId\(\)\)/);
  assert.equal((skin.match(/profileId: snap\.profileId/g) || []).length, 2);
  // Serviços aceitam o perfil da sessão; sem ele, comportamento antigo.
  assert.match(history, /sanitizeProfileId\(item\.profileId \?\? readActiveProfileId\(\)\)/);
  assert.match(watched, /sanitizeProfileId\(sessionProfileId \?\? readActiveProfileId\(\)\)/);
  // Favoritos não têm toggle dentro do player: nada vaza por essa via.
  assert.doesNotMatch(modal + skin, /toggleFavorite|addFavorite/);
});

test('blob offline: unmount da página não revoga URL em reprodução', () => {
  const downloads = read('src/pages/DownloadsPage.tsx');
  // Página nunca revoga: retenção por geração no downloadService
  // (revoga só além das últimas OFFLINE_BLOB_URL_RETENTION), senão o
  // unmount matava o blob tocando no modal/mini-player (irmão no App).
  assert.equal((downloads.match(/revokeObjectURL/g) || []).length, 0);
  assert.match(downloads, /retainOfflineBlobUrl\(playUrl\)/);
  assert.match(downloads, /Sem revoke no unmount/);
  const service = read('src/services/downloadService.ts');
  assert.match(service, /OFFLINE_BLOB_URL_RETENTION = 3/);
  assert.match(service, /while \(queue\.length > OFFLINE_BLOB_URL_RETENTION\)/);
});
