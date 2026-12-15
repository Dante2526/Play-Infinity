/**
 * Rodada 4 — menores: (a) PiP broadcast VOD+Live, (b) relógio adiantado
 * no resume, (c) embed Live em background, (d) parser de voz
 * (negação/números). Determinístico, sem bun/esbuild: módulos puros
 * reais via strip de tipos do Node + _prod-extract; fiação por fonte.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** Carrega um módulo TS puro inteiro (sem imports) removendo `export`. */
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

const shell = loadPureModule('src/utils/playerShellState.ts', [
  'decidePipOwner', 'shouldHandlePipEvent', 'shouldSuspendLiveEmbed',
  'shouldPauseOnBackground',
]);
const voice = loadPureModule('src/utils/voiceCommandParser.ts', [
  'parseVoiceCommand', 'hasVoiceNegation', 'normalizeVoiceText',
  'extractCommandAfterWakeWord',
]);
const liveVoice = loadPureModule('src/utils/liveVoiceCommands.ts', [
  'parseLiveVoiceCommand', 'matchLiveChannelByName',
], {
  normalizeVoiceText: voice.normalizeVoiceText,
  extractCommandAfterWakeWord: voice.extractCommandAfterWakeWord,
  hasVoiceNegation: voice.hasVoiceNegation,
});

// ---------------------------------------------------------------- (a)
test('PiP: dono reivindicado manda; auto-PiP infere foreground/tocando', () => {
  const base = { claimed: null, vodPlaying: false, livePlaying: false, vodMini: false, liveMini: false };
  assert.equal(shell.decidePipOwner({ ...base, claimed: 'live', vodPlaying: true }), 'live');
  // VOD expandido tocando + Live no mini tocando: PiP é do VOD.
  assert.equal(shell.decidePipOwner({ ...base, vodPlaying: true, livePlaying: true, liveMini: true }), 'vod');
  assert.equal(shell.decidePipOwner({ ...base, vodPlaying: true, vodMini: true, livePlaying: true }), 'live');
  // Só um tocando (mesmo no mini): ele.
  assert.equal(shell.decidePipOwner({ ...base, livePlaying: true, liveMini: true }), 'live');
  // Ambíguo: os dois no mini tocando / nenhum tocando => broadcast.
  assert.equal(shell.decidePipOwner({ ...base, vodPlaying: true, livePlaying: true, vodMini: true, liveMini: true }), null);
  assert.equal(shell.decidePipOwner(base), null);
});

test('PiP: evento etiquetado só vale p/ a fonte; nativo só p/ o dono', () => {
  // Toggle do mini VOD não alterna o Live.
  assert.equal(shell.shouldHandlePipEvent({ self: 'live', owner: null, eventSource: 'vod' }), false);
  assert.equal(shell.shouldHandlePipEvent({ self: 'vod', owner: null, eventSource: 'vod' }), true);
  // Pause nativo do PiP do Live não pausa o VOD no mini.
  assert.equal(shell.shouldHandlePipEvent({ self: 'vod', owner: 'live' }), false);
  assert.equal(shell.shouldHandlePipEvent({ self: 'live', owner: 'live' }), true);
  // Sem dono (ambíguo): broadcast legado (pausar os dois é seguro).
  assert.equal(shell.shouldHandlePipEvent({ self: 'vod', owner: null }), true);
  assert.equal(shell.shouldHandlePipEvent({ self: 'live', owner: null }), true);
});

test('PiP: fiação — enter reivindica, handlers guardados, dispatches etiquetados', () => {
  const pip = read('src/utils/pipPlugin.ts');
  assert.match(pip, /export function enterPiP/);
  assert.match(pip, /claimedPipOwner = source/);
  // Limpeza do claim só depois do dispatch de saída.
  assert.match(pip, /setTimeout\(\(\) => \{\s*if \(claimedPipOwner === ownerAtExit\) claimedPipOwner = null;/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /enterPiP\('vod', currentlyPlaying\)/);
  assert.match(skin, /shouldHandlePipEvent\(\{ self: "vod", owner: getPipOwner\(\)/);
  assert.doesNotMatch(skin, /PiP\.enter/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /shouldHandlePipEvent\(\{ self: "vod", owner: getPipOwner\(\)/);
  assert.equal((modal.match(/action: "pause", source: "vod"/g) || []).length, 2);
  const header = read('src/components/player/ModalMiniHeader.tsx');
  assert.match(header, /action: "toggle", source: "vod"/);
  const live = read('src/hooks/useLiveMiniPlayer.ts');
  assert.match(live, /enterPiP\('live',/);
  assert.equal((live.match(/shouldHandlePipEvent\(\{ self: 'live', owner: getPipOwner\(\)/g) || []).length, 2);
  assert.doesNotMatch(live, /PiP\.enter/);
  // MediaSession global: só o dono limpa.
  assert.match(skin, /isMediaSessionOwner\("vod"\)/);
  assert.match(live, /isMediaSessionOwner\('live'\)/);
  // Background/fone: broadcast continua (os dois pausam) — não é bug.
  assert.equal(shell.shouldPauseOnBackground({ playing: true, inPip: false }), true);
  assert.equal(shell.shouldPauseOnBackground({ playing: true, inPip: true }), false);
});

// ---------------------------------------------------------------- (b)
const history = loadProduction('src/services/playbackHistory.ts', [
  'MAX_CLOCK_SKEW_MS', 'clampFutureTimestamp', 'nextUpdatedAt',
  'normalizeHistoryMediaType', 'isValidSeasonEpisode',
  'playbackTitleKey', 'playbackEpisodeKey', 'isNewerItem',
  'capHistoryString', 'sanitizeHistoryItem', 'migratePlaybackHistoryStore',
  'pruneHistoryStore', 'deletedAtForItem', 'capDeletedStore',
  'mergePlaybackHistoryStores',
  'MAX_CONTINUE_WATCHING_ITEMS', 'MAX_PLAYBACK_EPISODE_ENTRIES',
  'MAX_DELETED_ENTRIES', 'GHOST_HISTORY_IDS', 'MAX_HISTORY_ITEMS',
  'MAX_HISTORY_CLOUD_BYTES', 'estimateHistoryEntryBytes', 'estimateHistoryStoreBytes',
], {
  isCompletedPosition: () => false,
  sanitizeProfileId: (v) => v || 'principal',
  DEFAULT_PROFILE_ID: 'principal',
});

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const item = (over) => ({
  id: 42, tmdbId: 42, title: 'Filme', type: 'movie',
  currentTime: 100, duration: 3600, progressPercent: 3,
  updatedAt: NOW, ...over,
});

test('resume: clamp de carimbo futuro e próximo updatedAt sem perpetuar veneno', () => {
  assert.equal(history.clampFutureTimestamp(NOW + DAY, NOW), NOW);
  assert.equal(history.clampFutureTimestamp(NOW + 60_000, NOW), NOW + 60_000); // skew tolerado
  assert.equal(history.clampFutureTimestamp(0, NOW), 0);
  // Save novo sobre item envenenado: não empurra o futuro +1.
  const next = history.nextUpdatedAt(NOW + DAY, NOW);
  assert.ok(next > NOW && next < NOW + DAY, `next=${next}`);
  assert.equal(history.nextUpdatedAt(NOW, NOW), NOW + 1);
  assert.equal(history.nextUpdatedAt(NOW - 5000, NOW), NOW);
});

test('resume: progresso real posterior vence posição velha com relógio adiantado', () => {
  // Aparelho A (relógio +1 dia) salvou 100s "amanhã"; aparelho B, 1h
  // depois no tempo real, salvou 900s. Antes: 100s vencia por ~1 dia.
  const remote = { 'movie:42': item({ currentTime: 100, updatedAt: NOW + DAY }) };
  const local = { 'movie:42': item({ currentTime: 900, updatedAt: NOW + 60 * 60 * 1000 }) };
  const merged = history.mergePlaybackHistoryStores(local, remote, {}, { now: NOW + 60 * 60 * 1000 });
  assert.equal(merged.store['movie:42'].currentTime, 900);
});

test('resume: rewatch real (posição menor) vence suspeito; suspeito sozinho sobrevive saneado', () => {
  const remote = { 'movie:42': item({ currentTime: 900, updatedAt: NOW + DAY }) };
  const local = { 'movie:42': item({ currentTime: 50, updatedAt: NOW - 1000 }) };
  const merged = history.mergePlaybackHistoryStores(local, remote, {}, { now: NOW });
  assert.equal(merged.store['movie:42'].currentTime, 50);
  const alone = history.mergePlaybackHistoryStores({}, remote, {}, { now: NOW });
  assert.equal(alone.store['movie:42'].currentTime, 900);
  assert.equal(alone.store['movie:42'].updatedAt, NOW);
});

test('resume: tombstone futuro não apaga rewatch real posterior', () => {
  const local = { 'movie:42': item({ currentTime: 300, updatedAt: NOW + 60 * 60 * 1000 }) };
  const merged = history.mergePlaybackHistoryStores(
    local, {}, { 'movie:42': NOW + DAY }, { now: NOW + 60 * 60 * 1000 },
  );
  assert.equal(merged.store['movie:42']?.currentTime, 300);
  // Tombstone real (passado) continua removendo.
  const removed = history.mergePlaybackHistoryStores(
    { 'movie:42': item({ updatedAt: NOW - 1000 }) }, {},
    { 'movie:42': NOW }, { now: NOW },
  );
  assert.equal(removed.store['movie:42'], undefined);
});

test('resume: item futuro não expulsa títulos reais da poda', () => {
  const store = {};
  store['movie:1'] = item({ id: 1, tmdbId: 1, updatedAt: NOW + DAY });
  for (let i = 2; i <= 55; i++) {
    store[`movie:${i}`] = item({ id: i, tmdbId: i, updatedAt: NOW - i * 1000 });
  }
  const { store: pruned } = history.pruneHistoryStore(store, 50, NOW);
  assert.equal(Object.keys(pruned).length, 50);
  // O mais recente real (movie:2) sobrevive; quem sai são os mais velhos.
  assert.ok(pruned['movie:2']);
  assert.equal(pruned['movie:55'], undefined);
});

test('resume: watched — desmarcação futura não apaga marcação real posterior', () => {
  const watched = loadProduction('src/services/watchedEpisodes.ts', [
    'capWatchedStore', 'mergeWatchedStores', 'MAX_WATCHED_EPISODE_ENTRIES',
    'MAX_WATCHED_CLOUD_BYTES', 'estimateWatchedEntryBytes', 'estimateWatchedStoreBytes',
  ]);
  const local = { values: { '42_s1_e1': true }, meta: { '42_s1_e1': { watched: true, updatedAt: NOW + 3600_000 } } };
  const remote = { values: { '42_s1_e1': false }, meta: { '42_s1_e1': { watched: false, updatedAt: NOW + DAY } } };
  const merged = watched.mergeWatchedStores(local, remote, null, NOW + 3600_000);
  assert.equal(merged.values['42_s1_e1'], true);
});

// ---------------------------------------------------------------- (c)
test('embed Live: suspende em background sem PiP, não em PiP visível', () => {
  assert.equal(shell.shouldSuspendLiveEmbed({ isEmbed: true, inPip: false }), true);
  assert.equal(shell.shouldSuspendLiveEmbed({ isEmbed: true, inPip: true }), false);
  assert.equal(shell.shouldSuspendLiveEmbed({ isEmbed: true, inPip: true, dismissed: true }), true);
  assert.equal(shell.shouldSuspendLiveEmbed({ isEmbed: false, inPip: false }), false);
});

test('embed Live: fiação — desmonta iframe, ouve background/noisy/dismiss/pause do PiP', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  assert.match(modal, /currentServer\?\.isEmbed && embedSuspended \? \(/);
  assert.match(modal, /Transmissão pausada — toque para retomar/);
  for (const ev of ['playinfinity:app_stopped', 'playinfinity:audio_noisy', 'pipModeChanged', 'pipControlAction', 'visibilitychange']) {
    assert.ok(modal.includes(`'${ev}'`), ev);
  }
  // PiP do VOD não suspende o embed do Live (guarda de dono).
  assert.match(modal, /shouldHandlePipEvent\(\{ self: 'live', owner: getPipOwner\(\)/);
  // Suspender marca não-tocando (auto-PiP/MediaSession honestos).
  assert.match(modal, /setEmbedSuspended\(true\);\s*setIsPlaying\(false\);/);
});

// ---------------------------------------------------------------- (d)
test('voz: negação nunca executa (nem o oposto)', () => {
  for (const phrase of [
    'não pausa', 'não aumenta o volume', 'não diminui o volume',
    'não silencia', 'não continua', 'não reproduz', 'não dá play',
    'não vai pro próximo episódio', 'não passa pro próximo episódio',
    'não entra em tela cheia', 'não quero legenda', 'não quero dublado',
    'não quero legendado', 'não vai pra metade', 'pausa não', 'volta não',
    'nunca fecha', 'nem pula a abertura', 'para de pausar',
    'infinity não aumenta o volume',
  ]) {
    assert.equal(voice.parseVoiceCommand(phrase), null, phrase);
  }
  // Comandos com "sem" continuam comandos.
  assert.equal(voice.parseVoiceCommand('sem legenda')?.action, 'SUBTITLES_OFF');
  assert.equal(voice.parseVoiceCommand('sem som')?.action, 'MUTE');
  assert.equal(voice.parseVoiceCommand('aumenta o volume')?.action, 'VOLUME_UP');
});

test('voz: números — meia hora, um e meio minuto, pouquinho, zero, temporada', () => {
  const seek = (p) => {
    const c = voice.parseVoiceCommand(p);
    return c && [c.action, c.seekSeconds];
  };
  assert.deepEqual(seek('volta meia hora'), ['SEEK_REWIND', 1800]);
  assert.deepEqual(seek('avança meia hora'), ['SEEK_FORWARD', 1800]);
  assert.deepEqual(seek('volta um e meio minuto'), ['SEEK_REWIND', 90]);
  assert.deepEqual(seek('avança dois e meio minutos'), ['SEEK_FORWARD', 150]);
  assert.deepEqual(seek('volta meio minuto'), ['SEEK_REWIND', 30]);
  assert.deepEqual(seek('volta um minuto e meio'), ['SEEK_REWIND', 90]);
  assert.deepEqual(seek('volta um pouquinho'), ['SEEK_REWIND', 10]);
  assert.deepEqual(seek('avança um pouco'), ['SEEK_FORWARD', 10]);
  assert.equal(voice.parseVoiceCommand('volta zero segundos'), null);
  assert.equal(voice.parseVoiceCommand('pula 0'), null);
  // Temporada+episódio: não vai ao episódio errado da temporada atual.
  assert.equal(voice.parseVoiceCommand('temporada dois episódio três'), null);
  assert.equal(voice.parseVoiceCommand('vai pro episódio três')?.episode, 3);
  // Velocidade continua funcionando sem unidade de tempo.
  assert.equal(voice.parseVoiceCommand('um e meio')?.playbackRate, 1.5);
  assert.equal(voice.parseVoiceCommand('velocidade um e meio')?.playbackRate, 1.5);
});

test('voz Live: negação não executa; número por extenso acha o canal', () => {
  const channels = [
    { id: 'globo', name: 'Globo HD' },
    { id: 'premiere', name: 'Premiere' },
    { id: 'premiere2', name: 'Premiere 2' },
    { id: 'sportv2', name: 'SporTV 2' },
  ];
  for (const phrase of ['não fecha', 'não troca de canal', 'não próximo canal', 'não coloca na globo', 'não muta', 'não aumenta o volume']) {
    assert.equal(liveVoice.parseLiveVoiceCommand(phrase, channels), null, phrase);
  }
  assert.equal(liveVoice.parseLiveVoiceCommand('fecha', channels)?.action, 'CLOSE');
  assert.equal(liveVoice.parseLiveVoiceCommand('premiere dois', channels)?.channelId, 'premiere2');
  assert.equal(liveVoice.parseLiveVoiceCommand('coloca no sportv dois', channels)?.channelId, 'sportv2');
  assert.equal(liveVoice.parseLiveVoiceCommand('premiere 2', channels)?.channelId, 'premiere2');
  // Número solto continua não trocando p/ canal arbitrário.
  assert.equal(liveVoice.parseLiveVoiceCommand('canal dois', channels), null);
});
