// Interações entre sistemas: watch party + próximo episódio/título,
// mini-player + troca de perfil/título, offline + resume/limpeza.
// Determinístico, sem bun/esbuild: import direto dos .ts puros (strip
// de tipos do Node) + extração dos helpers reais via _prod-extract.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { pathToFileURL } = require('node:url');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let party;
let profileScope;

before(async () => {
  party = await import(pathToFileURL(path.join(ROOT, 'src/services/watchPartyLogic.ts')).href);
  profileScope = await import(pathToFileURL(path.join(ROOT, 'src/services/profileScope.ts')).href);
});

// Helpers de retomada reais (bloco puro antes do JSX da fileira).
function loadResumeHelpers() {
  const src = read('src/components/ContinueWatchingRow.tsx');
  const start = src.indexOf('export const RESUME_REWIND_SECONDS');
  const end = src.indexOf('\ninterface ContinueWatchingItem');
  assert.ok(start > 0 && end > start);
  const code = stripTypeScriptTypes(src.slice(start, end)).replace(/^export\s+/gm, '');
  return new Function(
    `${code}\nreturn { resolveResumeTarget, resolveOfflineResumeTarget, isOfflinePlaybackUrl };`,
  )();
}
const resume = loadResumeHelpers();

const T0 = 1_700_000_000_000;
const mediaA = { mediaType: 'series', tmdbId: 42, title: 'Série A' };
const mediaB = { mediaType: 'series', tmdbId: 99, title: 'Série B' };
const roomOf = (media, stateExtra = {}) => ({
  code: 'ABCD-EFGH-JKLM', hostUid: 'host', hostName: 'Anfitrião', media,
  state: {
    rev: 3, paused: false, positionSec: 600, durationSec: 2700,
    season: 2, episode: 5, serverKey: 'srv_byse', updatedAtMs: T0, ...stateExtra,
  },
  participants: [], updatedAtMs: T0, expiresAtMs: T0 + party.WATCH_PARTY_TTL_MS,
});
const localOf = (extra = {}) => ({
  season: 2, episode: 5, serverKey: 'srv_byse', positionSec: 601,
  paused: false, hasPlayed: true, durationSec: 2700, ...extra,
});
const decideWith = (room, localMedia, local, attempted) => party.decideGuestSync({
  room, receivedAtMs: T0, nowMs: T0 + 1000, localMedia, local,
  forceSync: false, serverFollowAllowed: true, lastSeekAtMs: 0,
  ...party.reconcileAttemptedSyncKeys({ room, localMedia, local, ...attempted }),
});
const noAttempt = { attemptedTitleKey: '', attemptedEpisodeKey: '', attemptedServerKey: '' };

// ── Watch party: tentativa falha não envenena o alvo p/ sempre ───────

test('party: título tentado e falho rearma quando anfitrião volta e retorna', () => {
  const attempted = { ...noAttempt, attemptedTitleKey: party.mediaIdentityKey(mediaB) };
  // Mesmo alvo ainda não alcançado: anti-loop continua (sem nova ação).
  assert.deepEqual(decideWith(roomOf(mediaB), mediaA, localOf(), attempted).actions, []);
  // Anfitrião volta ao título do convidado: chave limpa na reconciliação.
  const back = party.reconcileAttemptedSyncKeys({
    room: roomOf(mediaA), localMedia: mediaA, local: localOf(), ...attempted,
  });
  assert.equal(back.attemptedTitleKey, '');
  // E retorna ao alvo: convidado tenta de novo (antes ficava preso).
  assert.deepEqual(
    decideWith(roomOf(mediaB), mediaA, localOf(), back).actions,
    [{ type: 'switch-title' }],
  );
});

test('party: episódio tentado e falho rearma após anfitrião voltar ao episódio local', () => {
  const key = `${party.mediaIdentityKey(mediaA)}:s2e6`;
  const attempted = { ...noAttempt, attemptedEpisodeKey: key };
  const roomE6 = roomOf(mediaA, { episode: 6 });
  assert.deepEqual(decideWith(roomE6, mediaA, localOf(), attempted).actions, []);
  const back = party.reconcileAttemptedSyncKeys({
    room: roomOf(mediaA), localMedia: mediaA, local: localOf(), ...attempted,
  });
  assert.equal(back.attemptedEpisodeKey, '');
  assert.deepEqual(
    decideWith(roomE6, mediaA, localOf(), back).actions,
    [{ type: 'switch-episode', season: 2, episode: 6 }],
  );
});

test('party: servidor com fallback rearma quando anfitrião volta ao servidor local', () => {
  const key = `${party.mediaIdentityKey(mediaA)}:s2e5:srv_vidara`;
  const attempted = { ...noAttempt, attemptedServerKey: key };
  const roomVidara = roomOf(mediaA, { serverKey: 'srv_vidara' });
  // Fallback deixou o guest no srv_byse: não tenta em loop.
  assert.equal(
    decideWith(roomVidara, mediaA, localOf(), attempted).actions
      .some((a) => a.type === 'switch-server'),
    false,
  );
  const back = party.reconcileAttemptedSyncKeys({
    room: roomOf(mediaA), localMedia: mediaA, local: localOf(), ...attempted,
  });
  assert.equal(back.attemptedServerKey, '');
  assert.deepEqual(
    decideWith(roomVidara, mediaA, localOf(), back).actions,
    [{ type: 'switch-server', serverKey: 'srv_vidara' }],
  );
});

test('party: wiring — hook reconcilia antes de decidir; guest sem countdown/tela de fim', () => {
  const hook = read('src/hooks/useWatchParty.ts');
  assert.ok(hook.includes('reconcileAttemptedSyncKeys({'));
  const modal = read('src/components/VideoPlayerModal.tsx');
  // Virar guest limpa countdown (inclusive congelado) e tela de fim.
  assert.ok(modal.includes('if (watchParty.role !== "guest") return;'));
  assert.ok(modal.includes('watchParty.role !== "guest" && autoplayCountdown.identity'));
  assert.ok(modal.includes('showEndScreen && watchParty.role !== "guest"'));
  // Descarte do countdown vem antes do guard de congelado.
  const discardAt = modal.indexOf('autoplayCountdown.identity !== nextEpisodeIdentityKey');
  const frozenAt = modal.indexOf('if (countdownFrozen) return;');
  assert.ok(discardAt > 0 && frozenAt > discardAt);
});

// ── Mini-player + troca de título/perfil ─────────────────────────────

test('mini/título: limpeza de countdown/tela de fim reage à troca de título', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.ok(modal.includes('const playerTitleKey ='));
  assert.ok(modal.includes('[season, episode, isOpen, playerTitleKey,'));
  assert.ok(modal.includes('prevPlayerTitleKeyRef'));
});

test('perfil: readActiveProfileKind espelha fallback e detecta kids', () => {
  const storageOf = (store) => ({ getItem: () => JSON.stringify(store) });
  assert.equal(profileScope.readActiveProfileKind(storageOf(null)), 'adult');
  assert.equal(profileScope.readActiveProfileKind({ getItem: () => null }), 'adult');
  assert.equal(profileScope.readActiveProfileKind(storageOf({
    activeId: 'p1',
    profiles: [{ id: 'principal', kind: 'adult' }, { id: 'p1', kind: 'kids' }],
  })), 'kids');
  // Ativo apagado da lista: padrão adulto (como getActiveProfile).
  assert.equal(profileScope.readActiveProfileKind(storageOf({
    activeId: 'p1', profiles: [{ id: 'principal', kind: 'adult' }],
  })), 'adult');
  assert.equal(profileScope.readActiveProfileKind({ getItem: () => '{quebrado' }), 'adult');
});

test('perfil: modal fecha no aperto adulto->kids e ouve updates remotos', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.ok(modal.includes('sessionProfileKindRef'));
  assert.ok(modal.includes('PROFILES_UPDATED_EVENT, onProfileChanged'));
  assert.ok(modal.includes('sessionProfileKindRef.current === "adult" && kind === "kids"'));
});

// ── Offline + resume ─────────────────────────────────────────────────

const histSeries = (over = {}) => ({
  id: 100, tmdbId: 100, type: 'series', mediaType: 'series',
  season: 2, episode: 5, currentTime: 600, duration: 2400, ...over,
});

test('offline: episódio baixado concluído recomeça ele mesmo, não avança com o blob', () => {
  const target = resume.resolveOfflineResumeTarget(
    histSeries({ completed: true, currentTime: 2400 }),
    { mediaType: 'series', season: 2, episode: 5 },
  );
  assert.deepEqual(
    { season: target.season, episode: target.episode, initialTime: target.initialTime },
    { season: 2, episode: 5, initialTime: 0 },
  );
  // Contraste: a regra genérica (streaming) avança p/ o próximo.
  assert.equal(
    resume.resolveResumeTarget(histSeries({ completed: true }), { mediaType: 'series', season: 2, episode: 5 }).episode,
    6,
  );
});

test('offline: S1E1 baixado com ponteiro no E5 abre o E1 do início', () => {
  const target = resume.resolveOfflineResumeTarget(
    histSeries(),
    { mediaType: 'series', season: 1, episode: 1 },
  );
  assert.deepEqual(
    { season: target.season, episode: target.episode, initialTime: target.initialTime },
    { season: 1, episode: 1, initialTime: 0 },
  );
});

test('offline: mesmo episódio em andamento retoma com recuo; filme idem', () => {
  assert.equal(
    resume.resolveOfflineResumeTarget(histSeries(), { mediaType: 'series', season: 2, episode: 5 }).initialTime,
    595,
  );
  const movie = { id: 7, tmdbId: 7, type: 'movie', currentTime: 900, duration: 5400 };
  assert.equal(resume.resolveOfflineResumeTarget(movie, { mediaType: 'movie' }).initialTime, 895);
  assert.equal(
    resume.resolveOfflineResumeTarget({ ...movie, completed: true }, { mediaType: 'movie' }).initialTime,
    0,
  );
  // Posição explícita continua mandando.
  assert.equal(
    resume.resolveOfflineResumeTarget(histSeries(), { mediaType: 'series', season: 2, episode: 5, initialTime: 0 }).initialTime,
    0,
  );
});

test('offline: isOfflinePlaybackUrl cobre blob/nativo e rejeita streaming', () => {
  for (const url of [
    'blob:https://play-infinity.stream/abc',
    'capacitor://localhost/_capacitor_file_/data/movie.mp4',
    'file:///data/movie.mp4',
    'http://localhost/_capacitor_file_/data/movie.mp4',
  ]) assert.equal(resume.isOfflinePlaybackUrl(url), true, url);
  for (const url of [undefined, null, '', 'https://v2.watchplay.shop/movie/tt1', '/api/md-stream?url=x']) {
    assert.equal(resume.isOfflinePlaybackUrl(url), false, String(url));
  }
  const app = read('src/App.tsx');
  assert.ok(app.includes('isOfflinePlaybackUrl(url)\n        ? resolveOfflineResumeTarget'));
});

// ── Offline tocando não é apagado pela limpeza automática ────────────

test('download em uso: deleção física adia e libera uma vez; re-baixado não apaga', () => {
  const deleted = [];
  let history = [];
  const dl = loadProduction('src/services/downloadService.ts', [
    'downloadIdForPlayback',
    'setOfflinePlaybackInUse',
    'getOfflinePlaybackInUse',
    'isOfflinePlaybackInUse',
    'deleteBlobUnlessInUse',
    'subtitleBlobIdFor',
  ], {
    offlinePlaybackInUseId: null,
    deferredBlobDeletes: new Set(),
    getDownloadHistory: () => history,
    trackPendingBlobDelete: (_id, promise) => { void promise; },
    deleteBlob: async (id) => { deleted.push(id); },
  });
  assert.equal(dl.downloadIdForPlayback({ tmdbId: 42, type: 'series', season: 2, episode: 5 }), 'tv:42:2:5');
  assert.equal(dl.downloadIdForPlayback({ tmdbId: 42, type: 'movie' }), 'movie:42');

  dl.setOfflinePlaybackInUse('tv:42:2:5');
  assert.equal(dl.isOfflinePlaybackInUse('tv:42:2:5'), true);
  dl.deleteBlobUnlessInUse('tv:42:2:5');
  assert.deepEqual(deleted, [], 'tocando: nada apagado');
  dl.setOfflinePlaybackInUse(null);
  // Vídeo + VTT da legenda morrem juntos (sem órfão no aparelho).
  assert.deepEqual(deleted, ['tv:42:2:5', 'tv:42:2:5:subtitle'], 'liberou: deleção adiada executa');
  dl.setOfflinePlaybackInUse(null);
  assert.deepEqual(deleted, ['tv:42:2:5', 'tv:42:2:5:subtitle'], 'sem repetição');

  // Removido manual e re-baixado durante o play: arquivo novo fica.
  dl.setOfflinePlaybackInUse('movie:7');
  dl.deleteBlobUnlessInUse('movie:7');
  history = [{ id: 'movie:7', hasOfflineBlob: true }];
  dl.setOfflinePlaybackInUse(null);
  assert.deepEqual(deleted, ['tv:42:2:5', 'tv:42:2:5:subtitle'], 're-baixado: nem vídeo nem legenda apagados');
});

test('download em uso: wiring automático/manual/App/smart', () => {
  const svc = read('src/services/downloadService.ts');
  assert.ok(svc.includes('options?.manual === false && isOfflinePlaybackInUse(id)) return false;'));
  assert.ok(svc.includes('deleteBlobUnlessInUse(id);'));
  assert.ok(svc.includes('for (const item of historyBeforeClear) deleteBlobUnlessInUse(item.id);'));
  const smart = read('src/services/smartDownloads.ts');
  assert.ok(smart.includes('const expiredRemoved = travelPlan.expireIds.filter'));
  const app = read('src/App.tsx');
  assert.ok(app.includes('setOfflinePlaybackInUse('));
  assert.ok(app.includes('if (!playerModal.isOpen) setOfflinePlaybackInUse(null);'));
});
