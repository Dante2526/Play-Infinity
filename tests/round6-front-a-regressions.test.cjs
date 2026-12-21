/**
 * Rodada 6, frente A — regressões das correções da rodada 5:
 * pointer envenenado por relógio futuro, embed Live suspenso,
 * negação de voz "sem/deixa de", cache de assinatura de outra conta,
 * MediaSession com dono, offline com entrada exata e countdown
 * congelado na pausa pendente. Determinístico, sem bun/esbuild.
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
  const factory = new Function(...globalNames, `${src}\nreturn { ${names.join(', ')} };`);
  return factory(...globalNames.map((n) => globals[n]));
}

const voice = loadPureModule('src/utils/voiceCommandParser.ts', [
  'parseVoiceCommand', 'hasVoiceNegation', 'normalizeVoiceText',
  'extractCommandAfterWakeWord',
]);
const liveVoice = loadPureModule('src/utils/liveVoiceCommands.ts', [
  'parseLiveVoiceCommand',
], {
  normalizeVoiceText: voice.normalizeVoiceText,
  extractCommandAfterWakeWord: voice.extractCommandAfterWakeWord,
  hasVoiceNegation: voice.hasVoiceNegation,
});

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
const ep = (episode, currentTime, updatedAt) => ({
  id: 42, tmdbId: 42, title: 'Série', type: 'series',
  season: 1, episode, currentTime, duration: 3600,
  progressPercent: 10, updatedAt,
});

test('relógio futuro: episódio envenenado não vira pointer sobre episódio real', () => {
  // E1 salvo com relógio +1 dia @100s; E5 real 1h atrás @900s.
  // Antes: merge clampava o E1 p/ "agora" e ele vencia o pointer.
  const remote = {
    'series:42': ep(1, 100, NOW + DAY),
    'series:42:s1e1': ep(1, 100, NOW + DAY),
  };
  const local = {
    'series:42': ep(5, 900, NOW - 3600_000),
    'series:42:s1e5': ep(5, 900, NOW - 3600_000),
  };
  const merged = history.mergePlaybackHistoryStores(local, remote, {}, { now: NOW });
  assert.equal(merged.store['series:42'].episode, 5);
  assert.equal(merged.store['series:42'].currentTime, 900);
  // Entrada do episódio envenenado sobrevive saneada (não é descartada).
  assert.equal(merged.store['series:42:s1e1'].currentTime, 100);
  assert.equal(merged.store['series:42:s1e1'].updatedAt, NOW);
  // Poda pós-save (pointer novo real + entrada futura) também não
  // recoloca o episódio velho como pointer.
  const pruned = history.pruneHistoryStore({ ...local, ...remote, 'series:42': local['series:42'] }, 50, NOW);
  assert.equal(pruned.store['series:42'].episode, 5);
  // Suspeito sozinho continua pointer, com carimbo saneado.
  const alone = history.mergePlaybackHistoryStores({}, remote, {}, { now: NOW });
  assert.equal(alone.store['series:42'].episode, 1);
  assert.equal(alone.store['series:42'].updatedAt, NOW);
  // Tombstone real continua removendo item suspeito.
  const removed = history.mergePlaybackHistoryStores({}, remote, { 'series:42': NOW }, { now: NOW });
  assert.equal(removed.store['series:42'], undefined);
});

test('voz: "sem/deixa de + infinitivo" é negação, não comando', () => {
  for (const phrase of [
    'sem pausar', 'continua sem pausar', 'deixa de pausar',
    'sem fechar', 'sem trocar de servidor', 'sem tirar a legenda',
    'para de fechar',
  ]) {
    assert.equal(voice.parseVoiceCommand(phrase), null, phrase);
  }
  // Substantivo continua comando.
  assert.equal(voice.parseVoiceCommand('sem legenda')?.action, 'SUBTITLES_OFF');
  assert.equal(voice.parseVoiceCommand('sem som')?.action, 'MUTE');
  // Live herda a guarda.
  const channels = [{ id: 'globo', name: 'Globo HD' }];
  assert.equal(liveVoice.parseLiveVoiceCommand('sem fechar', channels), null);
  assert.equal(liveVoice.parseLiveVoiceCommand('sem trocar de canal', channels), null);
  assert.equal(liveVoice.parseLiveVoiceCommand('fecha', channels)?.action, 'CLOSE');
});

test('voz: seek composto soma o segundo termo', () => {
  const seek = (p) => {
    const c = voice.parseVoiceCommand(p);
    return c && [c.action, c.seekSeconds];
  };
  assert.deepEqual(seek('volta um minuto e trinta segundos'), ['SEEK_REWIND', 90]);
  assert.deepEqual(seek('volta dois minutos e dez segundos'), ['SEEK_REWIND', 130]);
  // "e meio" continua sem dobrar.
  assert.deepEqual(seek('volta um e meio minuto'), ['SEEK_REWIND', 90]);
  assert.deepEqual(seek('volta um minuto e meio'), ['SEEK_REWIND', 90]);
});

test('embed Live suspenso: pausa intencional, resume pelos controles, sem isPlaying mentiroso', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  // Suspender marca pausa intencional (online/auto-troca não dão play).
  assert.match(modal, /setEmbedSuspended\(true\);\s*setIsPlaying\(false\);[\s\S]{0,400}userPausedRef\.current = true;/);
  // Efeito do player não marca tocando com iframe desmontado.
  assert.match(modal, /setIsPlaying\(!embedSuspendedRef\.current && !castActiveRef\.current\)/);
  // togglePlay (botão/teclado) e voz PLAY saem da suspensão.
  assert.match(modal, /if \(isEmbedStream && embedSuspended\) \{/);
  assert.match(modal, /!\(embedSuspended && \(cmd\.action === 'PLAY' \|\| cmd\.action === 'PAUSE'\)\)/);
  // Reload manual e escolha manual de servidor saem da suspensão.
  assert.ok((modal.match(/embedSuspendedRef\.current = false;/g) || []).length >= 4);
  // MediaSession (fone) alcança o embed via pipControlAction etiquetado.
  const hook = read('src/hooks/useLiveMiniPlayer.ts');
  assert.match(hook, /action: 'play', source: 'live'/);
  assert.match(hook, /action: 'pause', source: 'live'/);
});

test('assinatura: cache de outra conta não confirma no boot nem no timeout', () => {
  const hook = read('src/hooks/useSubscription.ts');
  assert.match(hook, /const previousUid = uidRef\.current \?\? initialCache\?\.uid \?\? null;/);
  assert.match(hook, /else if \(cachedRaw\?\.uid && cachedRaw\.uid !== uidRef\.current\) \{/);
});

test('MediaSession: skin não sobrescreve/apaga a sessão do Live dono', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /!isMediaSessionOwner\("live"\)/);
  assert.match(skin, /if \(isMediaSessionOwner\("live"\)\) return;/);
  // Desmontar só marca "none" se for a dona.
  assert.match(skin, /if \(isMediaSessionOwner\("vod"\) && typeof navigator !== "undefined" && "mediaSession" in navigator && navigator\.mediaSession\) \{\s*navigator\.mediaSession\.playbackState = "none";/);
});

test('offline: posição vem da entrada exata do episódio baixado', () => {
  const app = read('src/App.tsx');
  assert.match(app, /getItemPlayback\(tmdbId, mediaType, season, episode\) \|\| pointerEntry/);
});

test('countdown: pausa pendente (buffering) congela a conta', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // 3 emissores: voz, botão e limite de telas (screenLimit) — todos
  // pausa pendente durante buffering congelam o countdown igual.
  assert.equal((skin.match(/playinfinity:voice_pause_pending/g) || []).length, 3);
  assert.match(skin, /screenLimit: true,\s*\};\s*window\.dispatchEvent\(new CustomEvent\("playinfinity:voice_pause_pending"\)\);/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /addEventListener\("playinfinity:voice_pause_pending", onPausePending\)/);
  assert.match(modal, /const onPausePending = \(\) => setCountdownFrozenStable\(true\);/);
});
