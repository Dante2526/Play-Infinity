const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const compiled = esbuild.buildSync({
  entryPoints: [path.join(__dirname, '../src/utils/playerPrefs.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const m = new Module(__filename + '.fixture', module);
m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
const {
  PLAYBACK_RATES, normalizePlaybackRate, normalizePlayerPrefs,
  loadPlayerPrefs, updatePlayerPrefs, resolveReconnectServerKey,
  loadingStageLabel, isSlowConnectionStall, introSkipSeconds, nextEpisodeTarget,
} = m.exports;

const fakeStorage = () => {
  const map = new Map();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) };
};

test('velocidade até 2x com snap e teto', () => {
  assert.deepEqual([...PLAYBACK_RATES], [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]);
  assert.equal(normalizePlaybackRate(2), 2);
  assert.equal(normalizePlaybackRate(3), 2);
  assert.equal(normalizePlaybackRate(1.6), 1.5);
  assert.equal(normalizePlaybackRate(0), 1);
  assert.equal(normalizePlaybackRate('x'), 1);
});

test('prefs persistem rate/volume/brilho/legenda/autoplay normalizados', () => {
  const storage = fakeStorage();
  updatePlayerPrefs({ playbackRate: 1.75, volume: 0.4, brightness: 0.6, subtitleLanguage: 'Português', autoplayNext: false }, storage);
  assert.deepEqual(loadPlayerPrefs(storage), {
    playbackRate: 1.75, volume: 0.4, brightness: 0.6,
    subtitleEnabled: true, subtitleLanguage: 'Português', autoplayNext: false, autoSkipIntro: false,
  });
  assert.equal(normalizePlayerPrefs({ volume: 9, brightness: 9 }).volume, 1);
  assert.equal(normalizePlayerPrefs({ volume: 9, brightness: 9 }).brightness, 1.2);
  assert.equal(loadPlayerPrefs({ getItem: () => '{quebrado', setItem: () => {} }).playbackRate, 1);
});

test('reconexão prefere servidor atual, depois preferido, nunca servers[0] direto', () => {
  const keys = ['srv_byse', 'srv_mixdrop', 'srv_vip'];
  assert.equal(resolveReconnectServerKey({ serverKeys: keys, currentKey: 'srv_vip', preferredKey: 'srv_mixdrop' }), 'srv_vip');
  assert.equal(resolveReconnectServerKey({ serverKeys: keys, currentKey: 'sumiu', preferredKey: 'srv_mixdrop' }), 'srv_mixdrop');
  assert.equal(resolveReconnectServerKey({ serverKeys: keys }), 'srv_byse');
  assert.equal(resolveReconnectServerKey({ serverKeys: [] }), null);
});

test('estágios de loading e stall de conexão lenta', () => {
  assert.match(loadingStageLabel(100, { verifyingServers: true }), /Verificando servidores/);
  assert.match(loadingStageLabel(100), /Conectando/);
  assert.match(loadingStageLabel(4000), /Carregando/);
  assert.match(loadingStageLabel(20000), /Só mais um instante/);
  assert.equal(isSlowConnectionStall(7999), false);
  assert.equal(isSlowConnectionStall(8000), true);
});

test('pular abertura contextual só com marcador; sem marcador mantém salto fixo', () => {
  assert.deepEqual(introSkipSeconds({ marker: { start: 30, end: 95 }, currentTime: 40, fallbackSeconds: 40 }), { seconds: 55, contextual: true });
  assert.deepEqual(introSkipSeconds({ marker: null, currentTime: 40, fallbackSeconds: 40 }), { seconds: 40, contextual: false });
  assert.deepEqual(introSkipSeconds({ marker: { start: 30, end: 95 }, currentTime: 120, fallbackSeconds: 40 }), { seconds: 40, contextual: false });
});

test('alvo do autoplay: próximo disponível ou próxima temporada', () => {
  assert.deepEqual(nextEpisodeTarget({ season: 1, episode: 3, episodeNumbers: [1, 2, 3, 5], availableSeasons: [1, 2] }), { season: 1, episode: 5, isNextSeason: false });
  assert.deepEqual(nextEpisodeTarget({ season: 1, episode: 5, episodeNumbers: [1, 5], availableSeasons: [1, 2] }), { season: 2, episode: 1, isNextSeason: true });
  assert.equal(nextEpisodeTarget({ season: 2, episode: 5, episodeNumbers: [5], availableSeasons: [1, 2] }), null);
});

const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');

test('modal: listener offline/online com banner e reconexão preservando posição', () => {
  assert.match(modal, /addEventListener\("offline", handleOffline\)/);
  assert.match(modal, /addEventListener\("online", handleOnline\)/);
  assert.match(modal, /Sem conexão — o vídeo retoma/);
  assert.match(modal, /resolveReconnectServerKey\(\{ serverKeys: servers\.map/);
  assert.match(modal, /handleServerSwitch\(key, true\)/);
  assert.ok(!/const srv = servers\[0\];\s*\n\s*if \(srv\) \{\s*\n\s*handleServerSwitch\(srv\.key\);/.test(modal));
});

test('modal: countdown cancelável, tela de fim e prefs aplicadas sem quebrar contrato', () => {
  assert.match(modal, /Próximo episódio em \{autoplayCountdown\.secondsLeft\}s/);
  assert.match(modal, /Não reproduzir automaticamente/);
  assert.match(modal, /Fim do filme/);
  assert.match(modal, /SET_PLAYBACK_RATE", rate: prefs\.playbackRate/);
  assert.match(modal, /onBrightnessChange=\{\(brightness\) => updatePrefs/);
  assert.match(modal, /verifyingServers=\{startupVerifiedIdentity !== healthIdentity\}/, 'estágio no overlay sobre a imagem');
  assert.doesNotMatch(modal, /loadingStageLabel\(loadingElapsedMs/, 'sem estágio duplicado sobre preto');
  assert.match(modal, /Aguardando o vídeo carregar…/);
  assert.doesNotMatch(modal, /Conexão lenta/);
  // Skeleton só-com-conteúdo intacto (download offline isento)
  assert.match(modal, /serversLoading=\{!isOfflineMediaUrl && selectedServerKey !== "srv_download" && \(startupVerifiedIdentity !== healthIdentity \|\| selectorVerifyingIdentity !== ''\)\}/);
});
