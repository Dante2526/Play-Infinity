const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const playerDir = path.join(__dirname, '..', 'src/components/player');
const playerFiles = fs.readdirSync(playerDir).filter((f) => f.endsWith('.tsx'));
const src = Object.fromEntries(playerFiles.map((f) => [f, read(`src/components/player/${f}`)]));
const all = Object.values(src).join('\n');

test('nenhum backdrop-blur sobre o vídeo nos componentes do player', () => {
  for (const [name, code] of Object.entries(src)) {
    // comentários explicativos podem citar; classe utilitária não
    assert.doesNotMatch(code, /className=[^>]*backdrop-blur-/, name);
  }
});

test('componentes do player são memoizados', () => {
  for (const [name, code] of Object.entries(src)) {
    assert.match(code, /React\.memo\(|memo\(function/, `${name} com memo`);
  }
});

test('aria-labels, roles e aria-live presentes (não só 4 no player)', () => {
  const labels = (all.match(/aria-label/g) || []).length;
  assert.ok(labels >= 40, `aria-labels: ${labels}`);
  assert.match(all, /role="dialog"/);
  assert.match(all, /role="radiogroup"/);
  assert.match(all, /role="slider"/);
  assert.match(all, /role="progressbar"/);
  assert.match(all, /aria-live="polite"/);
  assert.match(src['SkinCenterControls.tsx'], /aria-label="Voltar 10 segundos"/);
  assert.match(src['SkinCenterControls.tsx'], /aria-label=\{playerStatus\.paused \? "Reproduzir" : "Pausar"\}/);
  assert.match(src['SkinTopBar.tsx'], /aria-label="Fechar reprodutor"/);
  assert.match(src['AudioSubtitleModal.tsx'], /role="radio"/);
});

test('foco visível e reduced-motion nos componentes', () => {
  assert.match(all, /focus-visible:ring-2/);
  assert.doesNotMatch(src['SkinCenterControls.tsx'], /focus:ring-0/);
  assert.match(all, /motion-reduce:animate-none/);
  assert.match(read('src/components/player/playerUi.ts'), /PLAYER_FOCUS_RING/);
});

test('alvos táteis >= 44px nos botões antes pequenos', () => {
  for (const name of [
    'ModalHeader.tsx', 'ModalMiniHeader.tsx', 'SkinTopBar.tsx',
    'EpisodeDrawer.tsx', 'NextEpisodePrompt.tsx', 'SpeedMenu.tsx',
    'AudioSubtitleModal.tsx', 'ModalSeasonEpisodePicker.tsx',
  ]) {
    assert.match(src[name], /min-h-\[44px\]/, name);
  }
  assert.match(src['NextEpisodePrompt.tsx'], /min-w-\[44px\] min-h-\[44px\] rounded-full/);
  assert.doesNotMatch(src['ModalSeasonEpisodePicker.tsx'], /relative w-8 h-8 rounded-xl/);
});

test('safe-area onde o componente encosta na borda', () => {
  for (const name of ['EpisodeDrawer.tsx', 'AudioSubtitleModal.tsx', 'NextEpisodePrompt.tsx']) {
    assert.match(src[name], /env\(safe-area-inset-/, name);
  }
  // Rodada 3: SkinTopBar usa insets nativos --pi-safe-* (env() é 0 no WebView) + overscan de TV.
  assert.match(src['SkinTopBar.tsx'], /--pi-safe-top/);
  assert.match(src['SkinTopBar.tsx'], /--pi-overscan/);
});

test('preview do scrub: lazy sob demanda, sem preload, honesto', () => {
  const hook = read('src/hooks/useProgressScrubber.ts');
  assert.doesNotMatch(hook, /new Image\(\)/);
  assert.doesNotMatch(hook, /slice\(0, 12\)/);
  assert.match(hook, /previewsRequested/);
  assert.match(hook, /requestTimelinePreviews\(\)/);
  assert.match(hook, /timelinePreviewsAreIllustrative: true/);
  assert.match(src['ScrubPreviewCard.tsx'], /Imagem ilustrativa/);
  assert.match(src['ScrubPreviewCard.tsx'], /isIllustrative = true/);
});

test('legenda configurável persistente (tamanho/fundo) + hook p/ skin', () => {
  const util = read('src/utils/subtitleAppearance.ts');
  assert.match(util, /playinfinity_subtitle_appearance/);
  assert.match(util, /sanitizeSubtitleAppearance/);
  assert.match(util, /subtitleAppearanceStyle/);
  assert.match(util, /SUBTITLE_APPEARANCE_EVENT/);
  assert.match(read('src/hooks/useSubtitleAppearance.ts'), /useSubtitleAppearance/);
  assert.match(src['SubtitleAppearanceControls.tsx'], /aria-pressed/);
  assert.match(src['AudioSubtitleModal.tsx'], /<SubtitleAppearanceControls/);
  assert.match(src['AudioSubtitleModal.tsx'], /subtitleAppearance\?: SubtitleAppearance/);
});

test('drawer: duração/progresso/assistido por props opcionais', () => {
  const drawer = src['EpisodeDrawer.tsx'];
  assert.match(drawer, /episodeMeta\?: Record<number, EpisodeDrawerMeta>/);
  assert.match(drawer, /watchedSeriesId\?:/);
  assert.match(drawer, /isEpisodeWatched\(watchedSeriesId, season, epNum\)/);
  assert.match(drawer, /role="progressbar"/);
  assert.match(drawer, /Assistido/);
  assert.match(drawer, /formatRuntime/);
});

test('badge de qualidade/CAM reutilizável e ligado na top bar (opcional)', () => {
  assert.match(src['QualityBadge.tsx'], /CAM/);
  assert.match(src['QualityBadge.tsx'], /aria-label=/);
  assert.match(src['SkinTopBar.tsx'], /<QualityBadge quality=\{quality\} isCam=\{isCam\}/);
  assert.match(src['SkinTopBar.tsx'], /quality\?: string \| null/);
});

test('countdown próximo episódio cancelável, integrado opcional', () => {
  const cd = src['NextEpisodeCountdown.tsx'];
  assert.match(cd, /onComplete/);
  assert.match(cd, /Cancelar reprodução automática/);
  assert.match(cd, /role="progressbar"/);
  assert.match(cd, /aria-live="polite"/);
  assert.match(cd, /clearInterval/);
  assert.match(src['NextEpisodePrompt.tsx'], /countdownSeconds\?: number/);
  assert.match(src['NextEpisodePrompt.tsx'], /<NextEpisodeCountdown/);
});
