// Lote de bugs confirmados 2026-12-13 (player/pool/live/party/marcadores).
// Determinístico e sem bun: import direto dos .ts puros (type-stripping
// do Node) + wiring por leitura de fonte onde o comportamento é de UI.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let pool; let markers; let party; let transition;

before(async () => {
  pool = await import(pathToFileURL(path.join(root, 'server/services/mediaSourcePool.ts')).href);
  markers = await import(pathToFileURL(path.join(root, 'src/services/creditsMarker.ts')).href);
  party = await import(pathToFileURL(path.join(root, 'src/services/watchPartyLogic.ts')).href);
  transition = await import(pathToFileURL(path.join(root, 'src/services/nextEpisodeTransition.ts')).href);
});

// ── 4. Pool: ondas na mesma camada antes de descer de áudio ──────────
const dubbed = (n, validFrom = Infinity) => Array.from({ length: n }, (_, i) => ({
  fileId: `dub${i + 1}`, source: 'encontrei', audio: 'Dublado',
  _valid: i + 1 >= validFrom,
}));
function makePool(sources, extra = {}) {
  const valid = new Set(sources.filter((s) => s._valid).map((s) => s.fileId));
  return pool.createMediaSourcePool({
    resolve: async (id) => (valid.has(id) ? `https://cdn.example/${id}.mp4` : null),
    probe: async () => true,
    graceMs: 0,
    ...extra,
  });
}

test('pool mede além das 6 primeiras cópias dubladas antes de descer', async () => {
  const sources = [...dubbed(8, 8), { fileId: 'leg1', source: 'vizer', audio: 'Legendado', _valid: true }];
  const selected = await makePool(sources).select(sources);
  assert.equal(selected.fileId, 'dub8');
});

test('pool: orçamento estourado com cópia não medida não desce de camada', async () => {
  let clock = 1_000_000;
  const sources = [...dubbed(8, 8), { fileId: 'leg1', source: 'vizer', audio: 'Legendado', _valid: true }];
  const valid = new Set(['dub8', 'leg1']);
  const p = pool.createMediaSourcePool({
    now: () => clock,
    tierBudgetMs: 10_000,
    graceMs: 0,
    resolve: async (id) => { clock += 6_000; return valid.has(id) ? `https://cdn.example/${id}.mp4` : null; },
    probe: async () => true,
  });
  // 1ª onda (6 mortas) consome o orçamento: transitório, sem legendado.
  assert.equal(await p.select(sources), null);
});

test('pool: teto por chamada com cópia desconhecida é transitório; retry mede o resto e desce', async () => {
  // Contrato novo (selectDetailed): teto atingido com dublada ainda
  // desconhecida NÃO desce pra legendado — transitório, e o retry
  // (inválidas penalizadas na ordenação) mede as restantes. Só com
  // todas medidas/conhecidas inválidas desce — nunca transitório
  // eterno com todas já medidas entre chamadas.
  const sources = [...dubbed(8), { fileId: 'leg1', source: 'vizer', audio: 'Legendado', _valid: true }];
  const p = makePool(sources, { maxCandidatesTotal: 6 });
  assert.deepEqual(await p.selectDetailed(sources), { selected: null, transient: true });
  assert.equal((await p.select(sources)).fileId, 'leg1');
  // Dublada válida além do teto vence o legendado no retry.
  const withValid = [...dubbed(8, 8), { fileId: 'leg1', source: 'vizer', audio: 'Legendado', _valid: true }];
  const p2 = makePool(withValid, { maxCandidatesTotal: 6 });
  assert.deepEqual(await p2.selectDetailed(withValid), { selected: null, transient: true });
  assert.equal((await p2.select(withValid)).fileId, 'dub8');
  // Sem camada abaixo: definitivo só depois de medir todas.
  const deadOnly = dubbed(8);
  const p3 = makePool(deadOnly, { maxCandidatesTotal: 6 });
  assert.deepEqual(await p3.selectDetailed(deadOnly), { selected: null, transient: true });
  assert.deepEqual(await p3.selectDetailed(deadOnly), { selected: null, transient: false });
});

// ── 12. Marcadores: parcial não vira cache definitivo ────────────────
function fakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}
const markerQuery = { tmdbId: 42, imdbId: 'tt1234567', season: 1, episode: 2, durationSec: 2700 };
const T0 = 1_700_000_000_000;

test('marcadores: negativo parcial expira no TTL curto, não em 7 dias', async () => {
  markers.clearCreditsMarkerMemoryCache();
  const storage = fakeStorage();
  const fetcher = async (url) => {
    if (url.includes('skipdb')) throw new Error('fora do ar');
    return { ok: true, json: async () => ({ segments: [] }) };
  };
  const result = await markers.fetchEpisodeSegments(markerQuery, { fetcher, storage, now: T0 });
  assert.equal(result.intro, null);
  // Dentro do TTL parcial: hit negativo.
  assert.notEqual(markers.readEpisodeSegmentsCache(markerQuery, T0 + 60_000, storage), undefined);
  // Depois do TTL parcial (bem antes dos 7d): miss p/ reconsultar a fonte caída.
  assert.equal(
    markers.readEpisodeSegmentsCache(markerQuery, T0 + markers.CREDITS_MARKER_PARTIAL_TTL_MS + 1, storage),
    undefined,
  );
});

test('marcadores: positivo parcial (fonte caída) também expira cedo', async () => {
  markers.clearCreditsMarkerMemoryCache();
  const storage = fakeStorage();
  const fetcher = async (url) => {
    if (!url.includes('theintrodb')) throw new Error('timeout');
    return {
      ok: true,
      json: async () => ({ segments: [{ type: 'intro', start_ms: 60_000, end_ms: 150_000 }] }),
    };
  };
  const result = await markers.fetchEpisodeSegments(markerQuery, { fetcher, storage, now: T0 });
  assert.equal(result.intro.startSec, 60);
  assert.equal(
    markers.readEpisodeSegmentsCache(markerQuery, T0 + markers.CREDITS_MARKER_PARTIAL_TTL_MS + 1, storage),
    undefined,
  );
});

test('marcadores: consenso completo mantém TTL longo', async () => {
  markers.clearCreditsMarkerMemoryCache();
  const storage = fakeStorage();
  const fetcher = async () => ({ ok: true, json: async () => ({ segments: [] }) });
  await markers.fetchEpisodeSegments(markerQuery, { fetcher, storage, now: T0 });
  assert.notEqual(
    markers.readEpisodeSegmentsCache(markerQuery, T0 + markers.CREDITS_MARKER_PARTIAL_TTL_MS + 1, storage),
    undefined,
  );
});

// ── 11. Watch party: playbackRate sincroniza ─────────────────────────
const media = { mediaType: 'series', tmdbId: 42, title: 'Série' };
const partyState = (extra = {}) => ({
  rev: 3, paused: false, positionSec: 600, durationSec: 2700, season: 2, episode: 5,
  serverKey: 'srv_byse', playbackRate: 1, updatedAtMs: T0, ...extra,
});
const partyRoom = (extra = {}) => ({
  code: 'ABCD-EFGH-JKLM', hostUid: 'host', hostName: 'Anfitrião', media,
  state: partyState(), participants: [], updatedAtMs: T0, expiresAtMs: T0 + party.WATCH_PARTY_TTL_MS, ...extra,
});
const partyLocal = (extra = {}) => ({
  season: 2, episode: 5, serverKey: 'srv_byse', positionSec: 601, paused: false,
  hasPlayed: true, durationSec: 2700, playbackRate: 1, ...extra,
});

test('party: rate sanitiza/clampa e entra no estado do anfitrião', () => {
  assert.equal(party.normalizePartyPlaybackRate(1.5), 1.5);
  assert.equal(party.normalizePartyPlaybackRate(99), 2);
  assert.equal(party.normalizePartyPlaybackRate('x'), 1);
  assert.equal(party.sanitizeWatchPartyState(partyState({ playbackRate: 1.5 })).playbackRate, 1.5);
  assert.equal(party.sanitizeWatchPartyState(partyState({ playbackRate: undefined })).playbackRate, 1);
  assert.equal(party.hostStateFromLocal(partyLocal({ playbackRate: 0.75 }), 4, T0).playbackRate, 0.75);
});

test('party: mudar rate publica e extrapolação usa a rate', () => {
  const decision = party.shouldPublishHostState({
    previous: partyState(), previousMediaKey: 'k',
    local: partyLocal({ positionSec: 600, playbackRate: 1.5 }), localMediaKey: 'k', nowMs: T0 + 1000,
  });
  assert.deepEqual(decision, { publish: true, reason: 'rate' });
  assert.equal(party.extrapolatedPosition(partyState({ playbackRate: 1.5 }), T0, T0 + 10_000), 615);
});

test('party: convidado recebe ação de rate só quando difere', () => {
  const base = {
    receivedAtMs: T0, nowMs: T0 + 1000, localMedia: media, forceSync: false,
    serverFollowAllowed: true, lastSeekAtMs: 0,
    attemptedTitleKey: '', attemptedEpisodeKey: '', attemptedServerKey: '',
  };
  const differing = party.decideGuestSync({
    ...base, room: partyRoom({ state: partyState({ playbackRate: 1.5 }) }), local: partyLocal(),
  });
  assert.ok(differing.actions.some((a) => a.type === 'rate' && a.playbackRate === 1.5));
  const same = party.decideGuestSync({
    ...base, room: partyRoom({ state: partyState({ playbackRate: 1.5 }) }),
    local: partyLocal({ playbackRate: 1.5, positionSec: 602 }),
  });
  assert.ok(!same.actions.some((a) => a.type === 'rate'));
});

// ── 7. Card "A seguir" rearma após seek-back ─────────────────────────
test('rearm do card dispensado: longe do fim rearma, perto não', () => {
  const base = { duration: 2700 };
  assert.equal(transition.shouldRearmNextEpisodePrompt({ ...base, currentTime: 2650 }), false);
  assert.equal(transition.shouldRearmNextEpisodePrompt({ ...base, currentTime: 1000 }), true);
  // Marcador de créditos: dentro/na borda dos créditos não rearma.
  assert.equal(transition.shouldRearmNextEpisodePrompt({ ...base, currentTime: 2545, creditsStartSec: 2550 }), false);
  assert.equal(transition.shouldRearmNextEpisodePrompt({ ...base, currentTime: 2400, creditsStartSec: 2550 }), true);
  // Filme de franquia: janela própria.
  assert.equal(transition.shouldRearmNextEpisodePrompt({ duration: 7200, currentTime: 7050, isMovieContinuation: true }), false);
  assert.equal(transition.shouldRearmNextEpisodePrompt({ duration: 7200, currentTime: 6000, isMovieContinuation: true }), true);
});

// ── Wiring dos demais itens (comportamento de UI, leitura de fonte) ──
test('1: tick pausado não confirma playback', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.ok(modal.includes('(isPaused === false && hasValidIncoming && incomingTime > 1)'));
  assert.ok(!modal.includes('||\n            (hasValidIncoming && incomingTime > 1)'));
});

test('2: epoch checado antes de pintar erro na navegação', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  const occurrences = nav.split("if(!chosen){if(selectionEpoch!==serverSelectionEpochRef.current)return;setError(").length - 1;
  assert.equal(occurrences, 2);
});

test('3: exclude não trunca em 4 (loop de cópia morta)', () => {
  assert.ok(read('server/routes/mixdrop.ts').includes("split(',').filter(Boolean).slice(0, 32)"));
  assert.ok(read('server/routes/streamtapeRoutes.ts').includes("split(',').filter(Boolean).slice(0, 32)"));
});

test('5: ended rearma; sem restore AV Sync em storage (Varredura 2)', () => {
  const wp = read('server/routes/watchplayerRoutes.ts');
  assert.ok(wp.includes('hasNotifiedEnded = false'));
  // Restore escopado por identidade lia sessionStorage em origem
  // opaca (shim em memória): removido, posição é do modal.
  assert.ok(!wp.includes('piAvsyncIdentity'));
  assert.ok(!wp.includes('_pi_avsync_seek_pos'));
});

test('6: troca de servidor reseta relógio de pausa longa', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const switchBlock = modal.slice(modal.indexOf('const handleServerSwitch'), modal.indexOf('const handleSilentFallback'));
  // Troca manual pausada preserva a intenção de pausa (não retoma
  // tocando); nos demais casos o relógio de pausa longa reseta.
  assert.ok(switchBlock.includes('pausedAtRef.current = wasPausedManual ? (pausedAtRef.current ?? Date.now()) : null'));
  assert.ok(switchBlock.includes('hasPlayedRef.current = wasPausedManual ? hasPlayedRef.current : false'));
});

test('8: voz usa áudio conhecido, badge é fallback', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.ok(skin.includes("srv.audio === 'dub'"));
  assert.ok(skin.includes("srv.audio === 'leg'"));
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.ok(modal.includes('audio: knownServerAudio(server.key)'));
});

test('9: plano/countdown validados por identidade completa', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.ok(modal.includes('plan.identity !== `tv:${effectiveMovieId || tmdbId || resolvedId}:${targetSeason}:${targetEpisode}`'));
  assert.ok(modal.includes('autoplayCountdown.identity !== nextEpisodeIdentityKey'));
  assert.ok(modal.includes('countdownDismissedForRef.current === nextEpisodeIdentityKey'));
});

test('10: live respeita pausa/servidor manual e orçamento DASH', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.ok(live.includes('if (userPausedRef.current) return;'));
  assert.ok(live.includes('if (manualServerIndexRef.current === null) setSelectedServerIndex(0);'));
  assert.ok(live.includes('v.paused && !userPausedRef.current'));
  const dash = read('src/services/liveDashEngine.ts');
  assert.ok(dash.includes('dashStableTicks >= 20'));
  assert.ok(!dash.includes('if (v.currentTime > 0) freezeReloadsRef.current = 0;'));
});

test('11: guest sem countdown/ended próprios e leave adiado cancelável', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.ok(modal.includes('watchPartyRoleRef.current === "guest"'));
  assert.ok(modal.includes('partyPlaybackRate={watchParty.role === "guest"'));
  const hook = read('src/hooks/useWatchParty.ts');
  // Entrar/reabrir a sala reivindica a posse, o que cancela o leave
  // adiado da desmontagem anterior (claimRoomOwnership -> cancel).
  assert.ok(hook.includes('claimRoomOwnership(nextCode, ownerRef.current)'));
  assert.match(hook, /function claimRoomOwnership\(code: string, owner: symbol\) \{\s*cancelPendingLeave\(code\);/);
  assert.ok(hook.includes('pendingLeaveTimers.set(currentCode'));
  assert.ok(read('firestore.rules').includes('"playbackRate"'));
});
