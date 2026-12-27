/**
 * Regressões Live/App (caçada 2026-12-15): logout/troca/revogação,
 * kids Live/VOD/party, zap rejeitado, deadlines DASH/embed, mic TV,
 * media keys compartilhadas, qualidade DASH, vazamento Live entre
 * contas e cast. Determinístico, sem rede/bun: funções puras reais
 * via _prod-extract + asserções de fiação no fonte.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const scope = loadProduction('src/services/profileScope.ts', [
  'isLiveChannelAllowedForKids', 'resolveKidsLiveChannel',
  'filterLiveChannelsForKids', 'resolveKidsPlaybackGate',
]);
const tv = loadProduction('src/utils/smartTvKeys.ts', [
  'SMART_TV_UA', 'FIRE_TV_UA', 'isFireTvUserAgent', 'isSmartTvUserAgent',
  'isSmartTvRuntime', 'resolveMediaKey', 'resolveLiveMediaKey',
]);

// --- 1. Logout/troca/revogação derrubam Live+VOD ---------------------------

test('auth: onAuth null e troca de uid derrubam playback e limpam concessão', () => {
  const app = read('src/App.tsx');
  // Teardown também libera as telas do limite simultâneo antes de
  // derrubar os players (contrato novo intencional).
  assert.match(app, /const teardownPlaybackForAccountChange = useCallback\(\(\) => \{[\s\S]*?releaseAllPlaybackLeases\(\);[\s\S]*?setActiveLiveChannel\(null\);/);
  assert.match(app, /setPlayerModal\(\(prev\) => \(\{ \.\.\.prev, isOpen: false, partyCode: undefined \}\)\);\s*\n\s*setIsPaywallOpen\(false\);/);
  assert.match(app, /const accountChanged = previousUid !== null && previousUid !== \(user\?\.uid \?\? null\);/);
  assert.match(app, /if \(!user \|\| accountChanged\) \{\s*\n\s*teardownPlaybackForAccountChange\(\);/);
  // Troca direta (ou conta entrante diferente da quarentena do boot)
  // limpa local da conta anterior antes de baixar a nova.
  assert.match(app, /if \(\(accountChanged && user\) \|\| quarantinedOtherAccount\) \{[\s\S]*?clearLocalUserData\(\);/);
});

test('auth: revogada fecha Live antes do signOut (mesmo se ele falhar)', () => {
  const app = read('src/App.tsx');
  const revoked = app.slice(app.indexOf('Conta revogada ou removida'));
  const teardownAt = revoked.indexOf('teardownPlaybackForAccountChange()');
  const signOutAt = revoked.indexOf('await signOut(auth)');
  assert.ok(teardownAt >= 0 && signOutAt > teardownAt, 'teardown antes do signOut');
  assert.match(revoked, /teardownPlaybackForAccountChange\(\);\s*\n\s*setCurrentUser\(null\);/);
});

test('auth: sem graça pós-vencimento; paywall só mesmo uid e nunca deslogado', () => {
  const app = read('src/App.tsx');
  assert.doesNotMatch(app, /graceUid|liveSessionGranted/);
  assert.equal((app.match(/auth\.currentUser\?\.uid === (?:currentUser|waitUid)\.uid|auth\.currentUser\?\.uid === waitUid/g) || []).length >= 2, true);
  assert.match(app, /openPaywallRef\.current = \(\) => \{\s*\n\s*if \(auth\.currentUser \|\| isDevEnvironment\) setIsPaywallOpen\(true\);/);
  assert.match(app, /if \(!auth\.currentUser && !access\.isDevEnvironment\) return false;/);
});

// --- 2. Kids: servidor custom não continua após troca p/ criança ----------

test('kids Live: ativo vira versão filtrada ou fecha sem prova oficial', () => {
  const official = [{ url: '/api/external-channel?name=Kids' }];
  const edited = {
    id: 'kids-1', category: 'Infantil', isCustom: true, isOfficial: true,
    servers: [{ url: 'https://custom.example/x' }, ...official],
    officialServers: official,
  };
  const resolved = scope.resolveKidsLiveChannel(edited);
  assert.deepEqual(resolved.servers, official);
  // Já filtrado: mesma referência (sem loop no efeito de troca).
  assert.equal(scope.resolveKidsLiveChannel(resolved), resolved);
  // Custom sem snapshot oficial: não há como provar -> fecha.
  assert.equal(scope.resolveKidsLiveChannel({
    id: 'kids-2', category: 'Infantil', isCustom: true, isOfficial: true,
    servers: [{ url: 'https://custom.example/x' }],
  }), null);
  // Fora do Infantil / custom rotulado: fecha.
  assert.equal(scope.resolveKidsLiveChannel({
    id: 'sports', category: 'Esportes', isOfficial: true, servers: official,
  }), null);
  assert.equal(scope.resolveKidsLiveChannel({
    id: 'custom', category: 'Infantil', isCustom: true, isOfficial: false, servers: official,
  }), null);
  // Oficial sem edição continua como está.
  const clean = { id: 'kids-3', category: 'Infantil', isOfficial: true, servers: official };
  assert.equal(scope.resolveKidsLiveChannel(clean), clean);
  assert.equal(scope.filterLiveChannelsForKids([edited, clean]).length, 2);
});

test('kids Live: App substitui ativo na troca e no zap/abertura', () => {
  const app = read('src/App.tsx');
  assert.match(app, /const resolved = resolveKidsLiveChannel\(activeLiveChannel\);/);
  assert.match(app, /if \(resolved !== activeLiveChannel\) \{\s*\n\s*setActiveLiveChannel\(resolved\);/);
  assert.match(app, /const effectiveChannel = kidsLiveRef\.current \? resolveKidsLiveChannel\(channel\) : channel;/);
});

// --- 3. Zap rejeitado sem efeitos colaterais ------------------------------

test('zap: onSelectChannel boolean e efeitos só após aceite', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  assert.match(modal, /onSelectChannel: \(channel: LiveChannel\) => boolean;/);
  const goAdjacent = modal.slice(modal.indexOf('const goAdjacentChannel'), modal.indexOf('const handlePrevChannel'));
  assert.ok(
    goAdjacent.indexOf('if (!onSelectChannel(allChannels[nextIdx])) return false;')
      < goAdjacent.indexOf('userPausedRef.current = false;'),
    'aceite antes de despausar/resetar',
  );
  const voice = modal.slice(modal.indexOf("case 'CHANNEL_BY_NAME'"), modal.indexOf("case 'MUTE_ON'"));
  assert.match(voice, /if \(!onSelectChannel\(target\)\) \{\s*\n\s*showVoiceFeedback\(`Não foi possível trocar/);
  assert.ok(voice.indexOf('onSelectChannel(target)') < voice.indexOf('userPausedRef.current = false;'));
  const drawer = modal.slice(modal.indexOf('<LiveChannelDrawer'));
  assert.match(drawer, /if \(!onSelectChannel\(c\)\) return;/);
  const app = read('src/App.tsx');
  assert.match(app, /if \(kidsLiveRef\.current && !isLiveChannelAllowedForKids\(newChan\)\) return false;/);
  assert.match(app, /setActiveLiveChannel\(effectiveChannel\);\s*\n\s*return true;/);
});

// --- 4. DASH: deadlines e timeout inicial ---------------------------------

test('dash: timeout inicial independe de paused, respeita pausa explícita', () => {
  const dash = loadProduction('src/services/liveDashEngine.ts', [
    'DASH_MANIFEST_FETCH_TIMEOUT_MS', 'DASH_SHAKA_SCRIPT_TIMEOUT_MS',
    'DASH_INITIAL_FRAME_TIMEOUT_MS', 'shouldActOnDashInitialTimeout',
  ]);
  assert.ok(dash.DASH_MANIFEST_FETCH_TIMEOUT_MS > 0 && dash.DASH_MANIFEST_FETCH_TIMEOUT_MS <= 10000);
  assert.ok(dash.DASH_SHAKA_SCRIPT_TIMEOUT_MS > 0 && dash.DASH_SHAKA_SCRIPT_TIMEOUT_MS <= 10000);
  const base = { elapsedMs: dash.DASH_INITIAL_FRAME_TIMEOUT_MS + 1, currentTime: 0, readyState: 0, userPaused: false, alreadyActed: false };
  assert.equal(dash.shouldActOnDashInitialTimeout(base), true);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, userPaused: true }), false);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, readyState: 2 }), false);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, currentTime: 3 }), false);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, alreadyActed: true }), false);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, elapsedMs: 1000 }), false);

  const engine = read('src/services/liveDashEngine.ts');
  assert.match(engine, /fetchController\?\.abort\(\)/);
  assert.match(engine, /Tempo esgotado ao buscar o manifesto DASH/);
  assert.match(engine, /Tempo esgotado ao carregar o motor DASH/);
  // Watchdog inicial roda antes do guard de paused.
  const watchdog = engine.slice(engine.indexOf('const dashWatchdog'));
  assert.ok(watchdog.indexOf('shouldActOnDashInitialTimeout') < watchdog.indexOf('if (v.paused) return;'));
});

// --- 5. Embed probe com deadline ------------------------------------------

test('embed probe: deadline ~8s vira unknown, abort no cleanup', () => {
  const { EMBED_PROBE_TIMEOUT_MS } = loadProduction('src/hooks/useEmbedProbe.ts', ['EMBED_PROBE_TIMEOUT_MS']);
  assert.equal(EMBED_PROBE_TIMEOUT_MS, 8000);
  const probe = read('src/hooks/useEmbedProbe.ts');
  assert.match(probe, /setTimeout\(\(\) => \{\s*\n\s*try \{ controller\?\.abort\(\); \} catch \{[^}]*\}\s*\n\s*settle\('unknown'\);/);
  assert.match(probe, /signal: controller\.signal/);
  assert.match(probe, /controllers\.forEach\(\(c\) => \{ try \{ c\.abort\(\);/);
  assert.match(probe, /timers\.forEach\(\(t\) => clearTimeout\(t\)\);/);
});

// --- 6. Mic proativo nunca em TV ------------------------------------------

test('mic: gate smart TV e só site real; admin/login/checkout não pedem', () => {
  assert.equal(tv.isSmartTvRuntime({ userAgent: 'Mozilla/5.0 (Linux; Android 11; AFTMM) ', bodyClassName: '' }), true);
  assert.equal(tv.isSmartTvRuntime({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120', bodyClassName: 'is-smart-tv' }), true);
  assert.equal(tv.isSmartTvRuntime({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120', bodyClassName: '' }), false);
  assert.match(read('src/App.tsx'), /if \(isSmartTV \|\| isSmartTvRuntime\(\)\) return;/);
  assert.match(read('src/App.tsx'), /viewState\.type === 'admin'[\s\S]*?isAuthModalOpen \|\| isPaywallOpen/);
  assert.doesNotMatch(read('src/components/AuthModal.tsx'), /requestMicrophonePermission/);
  assert.doesNotMatch(read('src/components/PaywallModal.tsx'), /requestMicrophonePermission/);
});

// --- 7. Media keys compartilhadas Live/VOD --------------------------------

test('media keys: resolvedor único key+keyCode+repeat p/ Live e VOD', () => {
  assert.equal(tv.resolveMediaKey({ key: 'MediaTrackNext' }), 'track-next');
  assert.equal(tv.resolveMediaKey({ key: 'Unidentified', keyCode: 87 }), 'track-next');
  assert.equal(tv.resolveMediaKey({ key: 'Unidentified', keyCode: 88 }), 'track-previous');
  assert.equal(tv.resolveMediaKey({ key: 'Unidentified', keyCode: 85 }), 'toggle-play');
  assert.equal(tv.resolveMediaKey({ key: 'MediaPlayPause', repeat: true }), null);
  assert.equal(tv.resolveMediaKey({ key: 'MediaFastForward', repeat: true }), 'fast-forward');
  assert.equal(tv.resolveLiveMediaKey({ key: 'MediaTrackNext' }), 'next-channel');
  assert.equal(tv.resolveLiveMediaKey({ key: 'Unidentified', keyCode: 89 }), 'previous-channel');

  const { resolvePlayerShortcut } = loadProduction(
    'src/utils/playerKeyboardShortcuts.ts',
    ['SEEK_STEP_SECONDS', 'SEEK_STEP_SHIFT_SECONDS', 'VOLUME_STEP', 'resolvePlayerShortcut'],
    { resolveMediaKey: tv.resolveMediaKey },
  );
  assert.deepEqual(resolvePlayerShortcut({ key: 'Unidentified', keyCode: 85 }), { type: 'toggle-play' });
  assert.deepEqual(resolvePlayerShortcut({ key: 'Unidentified', keyCode: 126 }), { type: 'play' });
  assert.deepEqual(resolvePlayerShortcut({ key: 'Unidentified', keyCode: 127 }), { type: 'pause' });
  assert.deepEqual(resolvePlayerShortcut({ key: 'MediaFastForward', repeat: true }), { type: 'seek-relative', seconds: 10 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'MediaRewind' }), { type: 'seek-relative', seconds: -10 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'MediaTrackNext' }, { isSeries: true }), { type: 'next-episode' });
  assert.deepEqual(resolvePlayerShortcut({ key: 'Unidentified', keyCode: 88 }, { isSeries: true }), { type: 'previous-episode' });
  // Track segurado não pula vários episódios; filme não tem episódio.
  assert.equal(resolvePlayerShortcut({ key: 'MediaTrackNext', repeat: true }, { isSeries: true }), null);
  assert.equal(resolvePlayerShortcut({ key: 'MediaTrackNext' }), null);
  assert.equal(resolvePlayerShortcut({ key: 'MediaPlayPause', repeat: true }), null);
});

// --- 8. Qualidade salva HLS não prende DASH --------------------------------

test('dash: preferência HLS não vira teto sem menu no DASH', () => {
  const engine = read('src/services/liveDashEngine.ts');
  assert.doesNotMatch(engine, /loadLiveQualityPreference/);
  assert.doesNotMatch(engine, /restrictions:\s*preferredHeight/);
  const modal = read('src/components/LivePlayerModal.tsx');
  assert.match(modal, /qualityMenuProps=\{isEmbedStream \|\| isDashStream \? undefined : \{/);
});

// --- 9. Favoritos/custom/último Live não vazam entre contas ----------------

test('storage: clearLocalUserData apaga chaves Live da conta', () => {
  const store = new Map([
    ['play_infinity_live_favorites', '["premiere-1"]'],
    ['play_infinity_custom_channels', '[{"id":"custom-1"}]'],
    ['play_infinity_last_channel_id', 'premiere-1'],
    ['playinfinity_favorites', '[1]'],
    ['playinfinity_playback_history__p_kid1', '{}'],
    ['playinfinity_comments_42', '[]'],
    ['playinfinity_accessibility', '{"keep":true}'],
  ]);
  const fakeWindow = {
    localStorage: {
      get length() { return store.size; },
      key: (i) => Array.from(store.keys())[i] ?? null,
      removeItem: (k) => store.delete(k),
    },
  };
  const { clearLocalUserData } = loadProduction(
    'src/utils/safeStorage.ts',
    ['clearLocalUserData'],
    { window: fakeWindow, memoryStorage: new Map() },
  );
  clearLocalUserData();
  assert.equal(store.has('play_infinity_live_favorites'), false);
  assert.equal(store.has('play_infinity_custom_channels'), false);
  assert.equal(store.has('play_infinity_last_channel_id'), false);
  assert.equal(store.has('playinfinity_playback_history__p_kid1'), false);
  assert.equal(store.has('playinfinity_accessibility'), true);
  // Fonte única declarada no liveTvStorage em sincronia.
  const liveStorage = read('src/services/liveTvStorage.ts');
  assert.match(liveStorage, /export const LIVE_USER_STORAGE_KEYS = \[FAVORITES_KEY, CUSTOM_CHANNELS_KEY, LAST_CHANNEL_KEY\]/);
});

// --- 10. Cast encerra ao fechar/logout/revogação ----------------------------

test('cast: endCastSession web/nativo e chamadas ao fechar/deslogar', () => {
  const cast = read('src/components/CastModal.tsx');
  assert.match(cast, /export async function endCastSession\(\): Promise<boolean>/);
  assert.match(cast, /session\.endSession\(true\);/);
  // Nativo: metodos REAIS do plugin (item 2) — endSession/stop nao
  // existem nele e nunca encerravam a TV.
  assert.match(cast, /for \(const method of \['sessionStop', 'sessionLeave'\]\)/);
  const app = read('src/App.tsx');
  // teardown (logout/troca/revogação), fechar Live e fechar VOD.
  assert.ok((app.match(/endCastSessionBestEffort\(\);/g) || []).length >= 4);
  assert.match(app, /const closePlayerModal = useCallback\(\(\) => \{[\s\S]*?endCastSessionBestEffort\(\);/);
  assert.match(app, /onClose=\{closePlayerModal\}/);
});

// --- EXTRA. Kids watch party / gate central --------------------------------

test('kids party: gate central em openPlayer cobre link e switchTitle', () => {
  // Critério pending/blocked igual ao dos Detalhes.
  assert.equal(scope.resolveKidsPlaybackGate({
    kidsProfile: true, allowedByMetadata: true, certificationKnown: false, detailsPending: true,
  }), 'pending');
  // Incógnito com TMDB a caminho = pending; assentado sem
  // classificação = blocked (decisão do dono 2026-12-16).
  assert.equal(scope.resolveKidsPlaybackGate({
    kidsProfile: true, allowedByMetadata: false, certificationKnown: false, detailsPending: true,
  }), 'pending');
  assert.equal(scope.resolveKidsPlaybackGate({
    kidsProfile: true, allowedByMetadata: false, certificationKnown: false, detailsPending: false,
  }), 'blocked');

  const app = read('src/App.tsx');
  assert.match(app, /const ensureKidsCanPlay = useCallback\(async/);
  // Gate recebe episodio + download offline (item 19: kids toca o
  // proprio download em modo aviao com prova de classificacao).
  assert.match(app, /if \(!\(await ensureKidsCanPlay\(\{\s*\n\s*title, mediaType, tmdbId, isAnime, season, episode,\s*\n\s*isOfflineDownload: isOfflinePlaybackUrl\(url\) \|\| serverKey === "srv_download",\s*\n\s*\}\)\)\) \{\s*\n\s*return false;/);
  assert.match(app, /detailsPending: true,/);
  assert.match(app, /const details = await getDetails\(input\.tmdbId, detailsType\);|details = await getDetails\(input\.tmdbId, detailsType\);/);
  assert.match(app, /showKidsBlockedNotice\(input\.title\);/);
  // Link ?party=: só entra na sala se a abertura foi aceita.
  assert.match(app, /const opened = await openPlayer\(/);
  assert.match(app, /if \(opened\) \{\s*\n\s*setPlayerModal\(\(prev\) => \(prev\.isOpen \? \{ \.\.\.prev, partyCode: code \} : prev\)\);/);
  // switchTitle do modal chama onPlayMovie, que o App liga no openPlayer
  // com gate — prova da cobertura sem editar o VideoPlayerModal.
  assert.match(app, /onPlayMovie=\{openPlayer\}/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  const switchTitle = modal.slice(modal.indexOf('switchTitle:'));
  // Gate kids do convidado entrou ANTES do onPlayMovie (janela maior):
  // sem prova de título permitido, recusa e mantém o atual.
  const switchBlock = switchTitle.slice(0, 2600);
  assert.match(switchBlock, /isAllowedForKids\(/);
  assert.match(switchBlock, /refuseKidsSwitch\(\); return;/);
  assert.match(switchBlock, /onPlayMovie\?\.\(/);
  assert.ok(switchBlock.indexOf('refuseKidsSwitch') < switchBlock.indexOf('onPlayMovie?.('),
    'recusa kids precede a troca de título');
});
