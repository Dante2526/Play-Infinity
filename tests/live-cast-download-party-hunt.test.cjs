// Frente LIVE/CAST/DOWNLOAD/WATCH-PARTY: regressões dos achados
// confirmados (cast zap/pausa local, download interrompido/externo,
// memória/espaço/codec/legenda, fila, intenção por perfil, presença
// stale, categoria kids, busca Live, gaveta, favoritos por perfil,
// chat IME/scroll, trial, srv_download, voltar expandido).
// Determinístico: funções puras reais via _prod-extract + wiring.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let party;
before(async () => {
  party = await import(pathToFileURL(path.join(ROOT, 'src/services/watchPartyLogic.ts')).href);
});

const dl = loadProduction('src/services/downloadService.ts', [
  'reconcileDownloadItems',
  'decideStorageFit',
  'decideDownloadMemory',
  'downloadIntentStillValid',
  'shouldPreserveOfflineSubtitle',
  'decideDownloadPlayability',
  'createDownloadLimiter',
]);
const cast = loadProduction('src/services/webCastSdk.ts', ['resolveCastStartTime']);

test('2: sem blob e sem ativo vira interrompido (nativo) / externo (web), nunca preparando eterno', () => {
  const items = [
    { id: 'movie:1', hasOfflineBlob: false },
    { id: 'movie:2', hasOfflineBlob: true, downloadState: 'interrupted' },
    { id: 'movie:3', hasOfflineBlob: false },
    { id: 'movie:4', hasOfflineBlob: false, downloadState: 'incompatible' },
  ];
  const native = dl.reconcileDownloadItems(items, ['movie:3'], true);
  assert.equal(native[0].downloadState, 'interrupted');
  assert.equal(native[1].downloadState, undefined);
  assert.equal(native[2].downloadState, undefined, 'ativo segue preparando');
  assert.equal(native[3].downloadState, 'incompatible');
  const web = dl.reconcileDownloadItems(items, [], false);
  assert.equal(web[0].downloadState, 'external');
  assert.equal(web[3].downloadState, 'incompatible');
});

test('3/10: memória pesada sozinha, teto honesto, espaço conhecido barra antes', () => {
  assert.deepEqual(dl.decideDownloadMemory(0), { heavy: true, tooLarge: false });
  assert.equal(dl.decideDownloadMemory(100 * 1024 * 1024).heavy, false);
  assert.equal(dl.decideDownloadMemory(500 * 1024 * 1024).heavy, true);
  assert.equal(dl.decideDownloadMemory(3 * 1024 * 1024 * 1024).tooLarge, true);
  assert.equal(dl.decideStorageFit(900, 1000).ok, false);
  assert.equal(dl.decideStorageFit(900, null).ok, true, 'desconhecido não bloqueia');
  assert.equal(dl.decideStorageFit(0, 0).ok, true);
  const src = read('src/services/downloadService.ts');
  assert.match(src, /heavyDownloadLimiter = createDownloadLimiter\(1\)/);
  assert.match(src, /decideStorageFit\(contentLength, freeBytes\)/);
  assert.match(src, /"no-space"/);
});

test('7: intenção capturada não atravessa troca de perfil/kids', () => {
  const intent = { profileId: 'principal', profileKind: 'adult' };
  assert.equal(dl.downloadIntentStillValid(intent, { profileId: 'principal', profileKind: 'adult' }), true);
  assert.equal(dl.downloadIntentStillValid(intent, { profileId: 'filho', profileKind: 'kids' }), false);
  assert.equal(dl.downloadIntentStillValid(intent, { profileId: 'principal', profileKind: 'kids' }), false);
  assert.equal(dl.downloadIntentStillValid(null, { profileId: 'x', profileKind: 'kids' }), true);
  assert.match(read('src/pages/DetailsPage.tsx'), /intentProfileId: intent\.profileId/);
  assert.match(read('src/components/PlusDownloadGate.tsx'), /pending\.accountUid !== \(auth\.currentUser\?\.uid \?\? null\)/);
});

test('9/11: probe só marca incompatível em erro definitivo; legenda só mesmo áudio', () => {
  assert.equal(dl.decideDownloadPlayability('error').ok, false);
  assert.equal(dl.decideDownloadPlayability('timeout').ok, true);
  assert.equal(dl.decideDownloadPlayability('playable').ok, true);
  assert.equal(dl.shouldPreserveOfflineSubtitle('leg', 'leg', true), true);
  assert.equal(dl.shouldPreserveOfflineSubtitle('leg', 'dub', true), false);
  assert.equal(dl.shouldPreserveOfflineSubtitle('leg', 'unknown', true), true);
  assert.equal(dl.shouldPreserveOfflineSubtitle('leg', 'leg', false), false);
  const src = read('src/services/downloadService.ts');
  assert.match(src, /probeDownloadPlayable\(blob\)/);
  assert.match(src, /export async function retryOfflineSubtitle/);
  assert.match(src, /subtitleState: "missing"/);
  assert.match(read('src/pages/DownloadsPage.tsx'), /Sem legenda offline/);
});

test('12: cast VOD retoma posição, concluído/explícito/live recomeçam', () => {
  assert.equal(cast.resolveCastStartTime({ currentTimeSec: 600, durationSec: 3600 }), 600);
  assert.equal(cast.resolveCastStartTime({ currentTimeSec: 3590, durationSec: 3600 }), 0);
  assert.equal(cast.resolveCastStartTime({ explicitStartSec: 0, currentTimeSec: 600 }), 0);
  assert.equal(cast.resolveCastStartTime({ isLive: true, currentTimeSec: 600 }), 0);
  assert.equal(cast.resolveCastStartTime({ currentTimeSec: 3, durationSec: 3600 }), 0);
  const modal = read('src/components/CastModal.tsx');
  assert.match(modal, /currentTime: startAt/);
  assert.match(modal, /loadRequest.currentTime = startAt/);
  assert.match(modal, /getItemPlayback/);
});

test('1: cast Live observável, pausa local, zap recarrega, embed encerra', () => {
  const modal = read('src/components/CastModal.tsx');
  assert.match(modal, /export function subscribeCastSession/);
  assert.match(modal, /export async function reloadCastMedia/);
  assert.match(modal, /videoElement\?\.pause\(\)/);
  assert.match(modal, /onCastStarted\?\./);
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /reloadCastMedia\(\{ url: absoluteUrl, title: channel\.name, isLive: true, autoplay:/);
  assert.match(live, /castActive && !isMiniPlayer/);
  assert.match(live, /Transmitindo para a TV/);
  assert.match(live, /isEmbedStream \|\| isDashStream \|\| !streamUrl/);
});

test('voltar do expandido Live tem prioridade expanded; overlays seguem overlay', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /\}, "expanded"\);/);
  assert.match(read('src/components/live/LiveChannelDrawer.tsx'), /useBackInterceptor\(true, onClose\)/);
});

test('5: stale expira da contagem, host nunca, reentrada mesmo UID cabe', () => {
  const now = 1_700_000_000_000;
  const host = { uid: 'h', name: 'H', role: 'host', joinedAtMs: now - 99999999, lastSeenMs: now - 99999999 };
  const stale = { uid: 's', name: 'S', role: 'guest', joinedAtMs: now - 99999999, lastSeenMs: now - party.WATCH_PARTY_PARTICIPANT_STALE_MS - 1 };
  const fresh = { uid: 'f', name: 'F', role: 'guest', joinedAtMs: now, lastSeenMs: now };
  assert.deepEqual(party.freshParticipants([host, stale, fresh], 'h', now).map((p) => p.uid), ['h', 'f']);
  const full = [host, ...Array.from({ length: 19 }, (_, i) => ({ ...fresh, uid: `g${i}` }))];
  assert.equal(party.canJoinWatchRoom(full, 'h', 'novo', now), false);
  assert.equal(party.canJoinWatchRoom(full, 'h', 'g0', now), true, 'reentrada');
  assert.equal(party.canJoinWatchRoom([...full, stale], 'h', 's', now), false, 'stale voltando conta como novo se lotado');
  const room = party.sanitizeWatchRoom({
    hostUid: 'h', hostName: 'H',
    media: { mediaType: 'movie', tmdbId: 1, title: 'X' },
    state: { rev: 1, paused: true, positionSec: 0, durationSec: 0, season: 1, episode: 1, serverKey: '', updatedAtMs: now },
    participants: { h: host, s: stale, f: fresh },
    updatedAt: now, expiresAt: now + 3600000,
  }, 'ABCD-EFGH-JKLM', now);
  assert.deepEqual(room.participants.map((p) => p.uid), ['h', 'f']);
  assert.match(read('src/hooks/useWatchParty.ts'), /touchWatchPartyPresence\(code\)/);
  assert.match(read('src/services/watchParty.ts'), /participants\.\$\{user\.uid\}\.lastSeenMs/);
});

test('6/14/18: categoria kids reseta, busca varre todos, favoritos por perfil', () => {
  const page = read('src/components/LiveTvPage.tsx');
  assert.match(page, /kidsProfile && selectedCategory !== 'Todos'/);
  assert.match(page, /if \(isSearching\) return true;/);
  assert.match(page, /Buscando em todos os canais/);
  assert.match(page, /PROFILES_UPDATED_EVENT, syncFavorites/);
  const storage = read('src/services/liveTvStorage.ts');
  assert.match(storage, /scopedStorageKey\(FAVORITES_KEY, profileId\)/);
  assert.match(storage, /key === FAVORITES_KEY \? \['premiere-1'/);
});

test('13: gaveta foca/rola canal atual, busca em lista grande, janela limitada', () => {
  const drawer = read('src/components/live/LiveChannelDrawer.tsx');
  assert.match(drawer, /scrollWithinContainer\(button, \{ block: 'center' \}\)/);
  assert.match(drawer, /button\.focus\(\{ preventScroll: true \}\)/);
  assert.match(drawer, /allChannels\.length > 12/);
  assert.match(drawer, /DRAWER_WINDOW = 80/);
});

test('16: fila cancela explícito e reordena aguardando; sem pausar fingido', async () => {
  const limiter = dl.createDownloadLimiter(1);
  const release = await limiter.acquire(undefined, 'a');
  const order = [];
  const pb = limiter.acquire(undefined, 'b').then((r) => { order.push('b'); return r; });
  const pc = limiter.acquire(undefined, 'c').then((r) => { order.push('c'); return r; });
  assert.equal(limiter.reorder('c', -1), true);
  assert.deepEqual(limiter.waitingIds(), ['c', 'b']);
  release();
  const rc = await pc;
  assert.deepEqual(order, ['c']);
  rc();
  const rb = await pb;
  rb();
  const src = read('src/services/downloadService.ts');
  assert.match(src, /export function cancelActiveDownload/);
  assert.match(src, /export function reorderQueuedDownload/);
  assert.match(read('src/pages/DownloadsPage.tsx'), /Cancelar/);
});

test('17: chat só rola perto do fim/própria, indicador, Enter IME', () => {
  const panel = read('src/components/player/WatchPartyPanel.tsx');
  assert.match(panel, /chatNearBottomRef/);
  assert.match(panel, /chatNewBelow/);
  assert.match(panel, /novas mensagens/);
  assert.equal((panel.match(/isComposing/g) || []).length, 2);
});

test('8/15: aviso trial 5/1 sem assinante; offline é srv_download', () => {
  const app = read('src/App.tsx');
  assert.match(app, /Seu teste grátis termina em 5 minutos/);
  assert.match(app, /Seu teste grátis termina em 1 minuto/);
  assert.match(app, /!playerModal\.isOpen \|\| isPremium \|\| !isTrialActive/);
  assert.match(app, /resolvedServerKey = "srv_download"/);
  assert.doesNotMatch(app, /resolvedServerKey = "srv_mixdrop"/);
});

test('2 wiring: página reconcilia e badge honesto por estado', () => {
  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /reconcileInterruptedDownloads\(\)/);
  assert.match(page, /Download interrompido/);
  assert.match(page, /Baixado pelo navegador \(sem offline no site\)/);
  assert.match(page, /Baixar novamente/);
});
