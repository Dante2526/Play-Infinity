const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const skin = read('src/components/NetflixPlayerSkin.tsx');
const components = {
  SkinLockOverlay: read('src/components/player/SkinLockOverlay.tsx'),
  SkinTopBar: read('src/components/player/SkinTopBar.tsx'),
  SkinVoiceOverlays: read('src/components/player/SkinVoiceOverlays.tsx'),
  SkinVerticalSliders: read('src/components/player/SkinVerticalSliders.tsx'),
  SkinCenterControls: read('src/components/player/SkinCenterControls.tsx'),
  SpeedMenu: read('src/components/player/SpeedMenu.tsx'),
  EpisodeDrawer: read('src/components/player/EpisodeDrawer.tsx'),
  AudioSubtitleModal: read('src/components/player/AudioSubtitleModal.tsx'),
  NextEpisodePrompt: read('src/components/player/NextEpisodePrompt.tsx'),
};

// --- Fase 3 (skin JSX): componentes presentacionais ligados, sem duplicação --

test('componentes da Fase 3 estão ligados na skin, na ordem original do DOM', () => {
  const order = [
    'SkinLockOverlay',
    'SkinTopBar',
    'SkinVoiceOverlays',
    'SkinVerticalSliders',
    'SkinCenterControls',
    'SpeedMenu',
    'EpisodeDrawer',
    'AudioSubtitleModal',
    'NextEpisodePrompt',
  ];
  let last = -1;
  for (const name of order) {
    assert.match(skin, new RegExp(`import \\{ ${name} \\} from "\\./player/${name}";`));
    const idx = skin.indexOf(`<${name}`);
    assert.ok(idx > last, `${name} deve aparecer depois do bloco anterior`);
    last = idx;
  }
  // Barra inferior (timeline + ações, ~30 props) ficou na skin de propósito
  assert.match(skin, /LINHA DA TIMELINE \(SCRUBBER\)/);
  assert.match(skin, /LINHA DE AÇÕES INFERIORES/);
});

test('JSX movido não ficou duplicado na skin', () => {
  assert.doesNotMatch(skin, /Tela Bloqueada\. Toque para Desbloquear/);
  assert.doesNotMatch(skin, /data-tv-primary="true"/);
  assert.doesNotMatch(skin, /Clique aqui ou aperte F para Tela Cheia real/);
  assert.doesNotMatch(skin, /nextMovieInfo\?\.title/);
  assert.match(components.SkinLockOverlay, /Tela Bloqueada\. Toque para Desbloquear/);
  assert.match(components.SkinCenterControls, /data-tv-primary="true"/);
  assert.match(components.SkinVoiceOverlays, /Clique aqui ou aperte F para Tela Cheia real/);
  assert.match(components.NextEpisodePrompt, /nextMovieInfo\?\.title/);
});

test('componentes novos são presentacionais (sem estado/efeitos/postMessage próprios)', () => {
  for (const [name, src] of Object.entries(components)) {
    // Overlays (Áudio/drawer/velocidade) podem ter ref + focus-trap
    // (Escape/Voltar fecha só o overlay); estado/efeitos do núcleo, não.
    // EpisodeDrawer: exceção deliberada — estado de NAVEGAÇÃO de
    // temporada (browseSeason + busca da temporada navegada) mora nele;
    // reprodução/commit continua na skin/modal.
    if (name !== 'EpisodeDrawer') {
      assert.doesNotMatch(src, /useState|useEffect|useCallback|useMemo/, `${name} sem hooks de estado/efeito`);
    }
    if (!['SpeedMenu', 'EpisodeDrawer', 'AudioSubtitleModal'].includes(name)) {
      assert.doesNotMatch(src, /useRef/, `${name} sem hooks`);
    } else {
      assert.match(src, /useFocusTrap\(dialogRef/, `${name} com focus-trap do overlay`);
    }
    assert.doesNotMatch(src, /\.postMessage\(/, `${name} não fala postMessage`);
    assert.doesNotMatch(src, /const \[playerStatus|const sendCommand|const handleMessage/, `${name} sem núcleo`);
  }
  // Núcleo continua na skin
  assert.match(skin, /const \[playerStatus, setPlayerStatus\] = useState<NetflixPlayerStatus>/);
  assert.match(skin, /const sendCommand = useCallback\(/);
  assert.match(skin, /const handleMessage = \(e: MessageEvent\) => \{/);
  assert.match(skin, /savePlaybackProgress\(\{/);
});

test('condicionais e handlers dos blocos preservados nos componentes', () => {
  assert.match(components.SkinLockOverlay, /\{isLocked && \(/);
  assert.match(components.SkinTopBar, /\{!isMiniPlayer && \(/);
  assert.match(components.SkinTopBar, /min-h-\[44px\] min-w-\[44px\]/);
  assert.match(components.SkinVerticalSliders, /\{isFullscreen && !isEffectiveExternal && isTouchDevice && \(/);
  assert.match(components.SkinCenterControls, /handleSeekRelative\(-10\)/);
  assert.match(components.SkinCenterControls, /handleSeekRelative\(10\)/);
  assert.match(components.SpeedMenu, /\{showSpeedMenu && \(/);
  assert.match(components.EpisodeDrawer, /if \(!showEpisodeDrawer\) return null;/);
  assert.match(components.EpisodeDrawer, /activeDrawerEpisodeRef/);
  assert.match(components.AudioSubtitleModal, /\{showAudioSubtitleModal && \(/);
  assert.match(components.AudioSubtitleModal, /handleSnapSubtitleToSpeech/);
  assert.match(
    components.NextEpisodePrompt,
    /\{showNextEpisodePrompt && \(\(isSeries && nextEpisode\) \|\| \(isMovieContinuation && nextMovieInfo\)\) && \(/,
  );
});
