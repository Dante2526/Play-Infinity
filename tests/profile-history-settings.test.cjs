const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('Histórico e Configurações do perfil abrem painel de verdade (sem beco sem saída)', () => {
  const page = read('src/pages/UserProfilePage.tsx');
  assert.match(page, /panel: 'history' as const/);
  assert.match(page, /panel: 'settings' as const/);
  assert.match(page, /<ViewingHistoryPanel kidsProfile=\{kidsProfile\}/);
  assert.match(page, /<AppSettingsPanel \/>/);
});

test('histórico usa a fonte real, abre título e remove com tombstone', () => {
  const panel = read('src/components/ProfileHistorySettings.tsx');
  assert.match(panel, /getPlaybackHistory\(\)/);
  assert.match(panel, /removePlaybackItem\(item\.id/);
  assert.match(panel, /playinfinity:history_updated/);
  // Perfil criança não toca direto: passa pelos detalhes (gate).
  assert.match(panel, /if \(kidsProfile\) \{ onItemClick\?\.\(catalog\.id, catalog\); return; \}/);
});

test('configurações gravam nas preferências reais que o player/motor lê', () => {
  const panel = read('src/components/ProfileHistorySettings.tsx');
  // Voz: mesma chave do assistente do player.
  assert.match(panel, /setContinuousVoiceEnabled\(next\)/);
  assert.match(panel, /isContinuousVoiceEnabledByDefault\(\)/);
  // Player: autoplay, pular abertura, legenda, velocidade.
  for (const key of ['autoplayNext', 'autoSkipIntro', 'playbackRate']) {
    assert.match(panel, new RegExp(`patchPlayer\\(\\{ ${key}:`));
  }
  // Legenda: subtitleEnabled sozinho era inerte (item 28); o patch
  // grava tambem o idioma que o motor le.
  assert.match(panel, /patchPlayer\(subtitleSettingsPatch\(next, player\.subtitleLanguage\)\)/);
  assert.match(panel, /updatePlayerPrefs\(patch\)/);
  // Qualidade ao vivo e downloads inteligentes: serviços existentes.
  assert.match(panel, /saveLiveQualityPreference/);
  assert.match(panel, /patchOffline\(\{ smartNextEpisode:/);
  assert.match(panel, /patchOffline\(\{ deleteWatchedDownloads:/);
  assert.match(panel, /setOfflinePrefs\(patch\)/);
});

test('comando de voz é ativado por padrão, desligável e sem abrir mic sem permissão', () => {
  const svc = read('src/services/voicePermissionService.ts');
  const fn = svc.slice(svc.indexOf('export function isContinuousVoiceEnabledByDefault'));
  assert.match(fn, /stored === 'true'/);
  assert.match(fn, /return true;/);
  // Quem escuta continua exigindo permissão concedida.
  const hook = read('src/hooks/usePlayerVoiceAssistant.ts');
  assert.match(hook, /isContinuousVoiceEnabledByDefault\(\) && isMicrophonePermissionGranted\(\)/);
});
