// Reprodução + pausa longa 1h (2026-12-17): achados verificados item a
// item. Sem rede/stream: lógica pura via import .ts + asserções de fonte
// dos wrappers/modal/Live (mesmo padrão das baterias anteriores).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let party, intro, integration, recovery, resume;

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
        const os = require('node:os');
        const { execFileSync } = require('node:child_process');
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bun-')), 'bundle.cjs');
        execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
        return require(tmp);
      } catch {
        return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
      }
    }
  };
  party = await load('src/services/watchPartyLogic');
  intro = await load('src/services/introSkip');
  integration = await load('src/utils/playerIntegration');
  recovery = await load('src/services/playbackRecovery');
  resume = await load('src/services/resumeAfterPause');
});

const room = (over = {}) => ({
  code: 'ABCD-EFGH-JKMN', hostUid: 'h', hostName: 'H',
  media: { mediaType: 'series', tmdbId: 1, title: 'X' },
  state: { rev: 5, paused: false, positionSec: 100, durationSec: 3600, season: 1, episode: 2, serverKey: 'srv_byse', playbackRate: 1, updatedAtMs: 0, ...over },
  participants: [], updatedAtMs: 0, expiresAtMs: 9e12,
});

test('2 watch party: snapshot de presença não reseta receivedAt', () => {
  const a = room();
  const presenceOnly = { ...room(), participants: [{ uid: 'g', name: 'G', role: 'guest', joinedAtMs: 1, lastSeenMs: 999 }] };
  assert.equal(party.nextRoomReceivedAtMs(a, presenceOnly, 10_000, 55_000), 10_000, 'presença não puxa guest p/ trás');
  assert.equal(party.nextRoomReceivedAtMs(a, room({ rev: 6, positionSec: 130 }), 10_000, 55_000), 55_000, 'rev novo reancora');
  assert.equal(party.nextRoomReceivedAtMs(a, room({ paused: true }), 10_000, 55_000), 55_000);
  assert.equal(party.nextRoomReceivedAtMs(null, a, 0, 55_000), 55_000);
});

test('5 watch party buffering: publica, congela extrapolação e suspende drift', () => {
  const local = { season: 1, episode: 2, serverKey: 'srv_byse', positionSec: 100, paused: false, hasPlayed: true, durationSec: 3600, buffering: true };
  const prev = party.hostStateFromLocal({ ...local, buffering: false }, 5, 0);
  assert.equal(party.shouldPublishHostState({ previous: prev, previousMediaKey: 'series:tmdb:1', local, localMediaKey: 'series:tmdb:1', nowMs: 1000 }).reason, 'buffering');
  const state = party.hostStateFromLocal(local, 6, 0);
  assert.equal(state.buffering, true);
  assert.equal(party.extrapolatedPosition(state, 0, 60_000), 100, 'buffering congela alvo');
  const decision = party.decideGuestSync({
    room: room({ buffering: true }), receivedAtMs: 0, nowMs: 60_000,
    localMedia: room().media,
    local: { season: 1, episode: 2, serverKey: 'srv_byse', positionSec: 80, paused: false, hasPlayed: true, durationSec: 3600 },
    forceSync: false, serverFollowAllowed: false, lastSeekAtMs: 0,
    attemptedTitleKey: '', attemptedEpisodeKey: '', attemptedServerKey: '',
  });
  assert.ok(!decision.actions.some((a) => a.type === 'seek'), 'sem seek de drift com host buffering');
  const guestBuffering = party.decideGuestSync({
    room: room(), receivedAtMs: 0, nowMs: 1000, localMedia: room().media,
    local: { season: 1, episode: 2, serverKey: 'srv_byse', positionSec: 80, paused: false, hasPlayed: true, durationSec: 3600, buffering: true },
    forceSync: false, serverFollowAllowed: false, lastSeekAtMs: 0,
    attemptedTitleKey: '', attemptedEpisodeKey: '', attemptedServerKey: '',
  });
  assert.ok(!guestBuffering.actions.some((a) => a.type === 'seek'), 'guest buffering suspende drift');
});

test('8 seletor×cascata unknown-only: StreamTape inconclusivo fora do seletor, último recurso interno', () => {
  const servers = [
    { key: 'srv_byse', label: 'BYSE' },
    { key: 'srv_streamtape', label: 'StreamTape', internalOnly: true },
    { key: 'srv_vip', label: 'VIP' },
  ];
  const health = { srv_streamtape: { state: 'unknown' } };
  const visible = integration.filterServersWithContent(servers, 'srv_byse', {}, health).map((s) => s.key);
  const cascade = integration.fallbackEligibleServerKeys(servers.map((s) => s.key), {}, health);
  assert.ok(!visible.includes('srv_streamtape'), 'seletor não mostra inconclusivo');
  // Unknown sozinho não é evidência: cascata segue tentativa cega
  // interna (nunca item de seletor) pra não travar título só com ele.
  assert.ok(cascade.includes('srv_streamtape'), 'tentativa interna cega preservada');
  const noEvidence = integration.filterServersWithContent(servers, 'srv_byse', {}, {}).map((s) => s.key);
  assert.ok(!noEvidence.includes('srv_streamtape'), 'sem evidência dele segue oculto');
});

test('7 sync-stale offline nunca pune', () => {
  assert.equal(recovery.nextSyncStaleAction({
    elapsedMs: 60_000, actionsTaken: 2, paused: false, documentHidden: false,
    externalPlayer: false, offline: true,
  }), null);
  assert.equal(recovery.nextSyncStaleAction({
    elapsedMs: 60_000, actionsTaken: 2, paused: false, documentHidden: false,
    externalPlayer: false, offline: false,
  }), 'fallback');
});

test('12 auto-skip pausado barrado', () => {
  const tracker = intro.createIntroSkipTracker ? intro.createIntroSkipTracker() : { key: '', settled: {}, offered: {}, maxTimeSec: 0 };
  const segments = [{ kind: 'intro', startSec: 10, endSec: 90 }];
  const pausedObs = intro.observeIntroSkip(tracker, { key: 'e1', segments, currentTime: 20, autoSkipEnabled: true, paused: true });
  assert.equal(pausedObs.shouldAutoSkip, false);
  const playingObs = intro.observeIntroSkip(tracker, { key: 'e1', segments, currentTime: 21, autoSkipEnabled: true, paused: false });
  assert.equal(playingObs.shouldAutoSkip, true);
});

test('A/E/F renovação: áudio real, sessão+áudio Saimo, fileId somente-leitura', () => {
  const tv = { id: 9, type: 'tv', season: 1, episode: 2, name: 'Anime X' };
  assert.match(resume.buildRenewalUrl('srv_anidigital', { ...tv, audio: 'leg' }), /audio=leg/);
  assert.match(resume.buildRenewalUrl('srv_anidigital', { ...tv, audio: 'dub' }), /audio=dub/);
  const saimo = resume.buildRenewalUrl('srv_saimo_mp4', { ...tv, audio: 'leg', session: 'sess-1' });
  assert.match(saimo, /session=sess-1/);
  assert.match(saimo, /audio=leg/);
  assert.match(saimo, /prefer=mp4/);
  assert.match(resume.buildRenewalUrl('srv_mixdrop', { ...tv, fileId: 'abc123' }), /fileId=abc123.*readonly=1|readonly=1.*fileId=abc123/);
  assert.match(resume.buildRenewalUrl('srv_streamtape', { ...tv, fileId: 'xyz789' }), /readonly=1/);
});

test('A heartbeat só prova com evidência real', () => {
  assert.equal(resume.renewalResponseProvesSource({ strategy: 'resolve', status: 200, json: { available: true } }), true);
  assert.equal(resume.renewalResponseProvesSource({ strategy: 'resolve', status: 200, json: { available: false } }), false);
  assert.equal(resume.renewalResponseProvesSource({ strategy: 'resolve', status: 200, json: {} }), false);
  assert.equal(resume.renewalResponseProvesSource({ strategy: 'resolve', status: 200, json: { success: true, fileId: 'a' } }), true);
  assert.equal(resume.renewalResponseProvesSource({ strategy: 'manifest', status: 206, contentType: 'application/vnd.apple.mpegurl' }), true);
  assert.equal(resume.renewalResponseProvesSource({ strategy: 'manifest', status: 200, contentType: 'text/html' }), false);
  assert.equal(resume.renewalResponseProvesSource({ strategy: 'manifest', status: 403, contentType: 'application/vnd.apple.mpegurl' }), false);
});

test('1 wrappers perto do fim nunca zeram', () => {
  for (const f of ['server/routes/saimoRoutes.ts', 'server/services/streamberryResolver.ts', 'server/services/anidigitalResolver.ts', 'server/services/byse/core.ts']) {
    const src = read(f);
    assert.ok(!/pos >= dur - 5\) pos = 0/.test(src), f);
    assert.ok(!/initialSeek >= dur - 5\) \? 0/.test(src), f);
    assert.match(src, /Math\.min\((pos|initialSeek), dur - 1\)/, f);
  }
  for (const f of ['server/routes/animeStreamRoutes.ts', 'server/routes/myembedRoutes.ts']) {
    assert.ok(!/initialSeek >= dur - 2\) return/.test(read(f)), f);
  }
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /target >= incomingDuration - 5/, 'modal não suprime seek corretivo perto do fim');
});

test('6/7 skin congela stall offline e reancora sync-stale', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /stall\.startedAt \+= tickDeltaMs/);
  assert.match(skin, /offline: typeof navigator/);
});

test('9/10/I Live: troca adiada, PiP real, MinhaTela re-busca', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /pendingServerSwitchRef\.current = reason/);
  assert.match(live, /fetchLiveCatalogue\(\)/);
  assert.match(live, /suspendedMs > 5 \* 60_000/);
  const mini = read('src/hooks/useLiveMiniPlayer.ts');
  assert.match(mini, /wasFullscreenBeforePiPRef/);
  assert.match(mini, /restoreMode === 'card'/);
});

test('11/B Byse: seek pausado preserva pausedAt, renewing, reset sustentado', () => {
  const core = read('server/services/byse/core.ts');
  assert.match(core, /if \(!desiredPaused\) pausedAt = null; pausedPosition = d\.targetTime/);
  assert.match(core, /renewing: true/);
  const routes = read('server/routes/byseRoutes.ts');
  assert.match(core, /sustainedPlaySince/);
  assert.match(routes, /renewalCount = 0/);
  assert.match(routes, /renewalCount < 8/, 'teto 8 mantido');
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /renewingUntil/);
});

test('13 blob retenção por geração; 14 scaleMode temporada; 15 slider flush', () => {
  const dl = read('src/services/downloadService.ts');
  assert.match(dl, /OFFLINE_BLOB_URL_RETENTION = 3/);
  assert.match(dl, /retainOfflineBlobUrl/);
  assert.ok(!/activeResolvedOfflineBlobUrl/.test(dl));
  const cues = read('src/hooks/useSubtitleCues.ts');
  assert.match(cues, /subtitleSeasonOffsetKey\}_scalemode/);
  const slider = read('src/hooks/useVerticalSlider.ts');
  assert.match(slider, /Flush final/);
  assert.match(slider, /changedTouches/);
});

test('3/4 cast: desconexão externa web + autoplay pausado', () => {
  const cast = read('src/components/CastModal.tsx');
  assert.match(cast, /SESSION_STATE_CHANGED/);
  assert.match(cast, /SESSION_ENDED\|NO_SESSION/);
  assert.match(cast, /autoplay: !\(videoElement && videoElement\.paused\)/);
  assert.match(read('src/services/webCastSdk.ts'), /request\.autoplay = opts\.autoplay !== false/);
});

test('A proxy manifesto morto re-resolve identidade (Vidara/Lulu/AniDigital)', () => {
  assert.match(read('server/services/streamberryResolver.ts'), /invalidateStreamberryIdentitiesByMediaUrl/);
  assert.match(read('server/routes/streamberryRoutes.ts'), /reResolveStreamberryManifest/);
  assert.match(read('server/services/anidigitalResolver.ts'), /invalidateAnidigitalIdentitiesByMediaUrl/);
  assert.match(read('server/routes/anidigitalRoutes.ts'), /resolveAnidigitalStream\(\{ \.\.\.identity, force: true \}\)/);
});

test('C Blogger PAUSE desmonta; G VIP re-extrai; H lease timeout/pagehide', () => {
  const anime = read('server/routes/animeStreamRoutes.ts');
  assert.match(anime, /unmountBlogger\(\)/);
  assert.match(anime, /removeAttribute\("src"\)/);
  const vip = read('server/routes/myembedRoutes.ts');
  assert.match(vip, /vipReextractAfterLongPause/);
  const lease = read('src/services/playbackLease.ts');
  assert.match(lease, /getIdToken timeout/);
  assert.match(lease, /stopHeartbeat\(session\);\n      session\.generation \+= 1;\n      if \(session\.state === "blocked"/);
});

test('D/J/K modal: lastRenewAt só sucesso, pré-play, PLAY força fria', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /r\.renewedOk = false;\n    const controller/);
  assert.match(modal, /r\.lastRenewAt = Date\.now\(\);\n      \}/);
  assert.match(modal, /!hasPlayedRef\.current && !hasIntentionalPause\(\)/);
  assert.match(modal, /renewWhilePausedRef\.current\(true\)/);
});

test('F servidor readonly sem ticket; bateria status pausado', () => {
  assert.match(read('server/routes/streamtapeRoutes.ts'), /readonly === '1'/);
  assert.match(read('server/routes/mixdrop.ts'), /readonly === '1'/);
  for (const f of ['server/services/byse/core.ts', 'server/routes/saimoRoutes.ts', 'server/routes/myembedRoutes.ts']) {
    assert.match(read(f), /__piStatusTick/, f);
  }
});
