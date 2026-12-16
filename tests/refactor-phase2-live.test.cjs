/**
 * Refatoração Fase 2 (live): JSX presentacional e hooks extraídos do
 * LivePlayerModal sem mudança de comportamento. Guardas de fiação:
 * o <video> e o efeito gigante HLS/DASH/watchdogs ficam no modal.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');

const modal = read('src/components/LivePlayerModal.tsx');
const drawer = read('src/components/live/LiveChannelDrawer.tsx');
const menu = read('src/components/live/LiveServerMenu.tsx');
const controls = read('src/components/live/LivePlayerControls.tsx');
const probe = read('src/hooks/useEmbedProbe.ts');
const volume = read('src/hooks/useLiveVolume.ts');
const mini = read('src/hooks/useLiveMiniPlayer.ts');
const fullscreen = read('src/hooks/useLiveFullscreen.ts');

test('video e efeito gigante de reprodução continuam no modal, sem duplicação', () => {
  // Menção a <video> em comentário não é elemento: conta só código.
  const modalCode = modal.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.equal((modalCode.match(/<video[\s>]/g) || []).length, 1);
  for (const src of [drawer, menu, controls]) {
    assert.ok(!/<video[\s>]/.test(src), 'componente presentacional não renderiza video');
  }
  assert.ok(!controls.includes('useState') && !controls.includes('useEffect'), 'controles presentacionais sem estado/efeitos próprios');
  // Drawer ganhou busca/janela/foco no canal atual (estado de UI);
  // continua sem motor de reprodução.
  assert.ok(!drawer.includes('startHls') && !drawer.includes('startLiveDashEngine'), 'drawer sem motor de reprodução');
  // Menu de servidor ganhou back/clique-fora/fechar-sem-opções (efeitos de
  // UI), mas continua sem motor de reprodução.
  assert.ok(!menu.includes('startHls') && !menu.includes('startLiveDashEngine'), 'menu sem motor de reprodução');
  // Motor DASH saiu pro liveDashEngine na Fase 4; HLS/watchdogs ficam.
  assert.ok(modal.includes('startLiveDashEngine({'));
  assert.ok(!modal.includes('const startDash'));
  assert.ok(modal.includes('const startHls'));
  assert.ok(modal.includes('decideLiveFreezeRecovery({'));
  assert.ok(modal.includes('const switchToNextServer'));
});

test('modal usa os componentes e hooks extraídos', () => {
  for (const name of ['LiveChannelDrawer', 'LivePlayerControls', 'useEmbedProbe', 'useLiveVolume', 'useLiveMiniPlayer', 'useLiveFullscreen']) {
    assert.ok(modal.includes(name), `modal referencia ${name}`);
  }
  // Gaveta entra como children entre top e bottom bar (ordem de DOM original)
  assert.ok(controls.includes('{children}'));
  assert.ok(controls.includes('<LiveServerMenu {...serverMenuProps} />'));
});

test('probe embed: unknown no catch, auto-troca só em dead confirmado', () => {
  assert.ok(probe.includes("/api/embed-probe?url="));
  // Catch/timeout centralizados em settle('unknown') — nunca dead.
  assert.ok(/\.catch\(\(\) => \{\s*settle\('unknown'\);/.test(probe));
  assert.ok(!probe.includes("settle('dead')"));
  assert.ok(probe.includes("if (status !== 'dead') return;"));
  assert.ok(menu.includes("const isDead = status === 'dead'"));
});

test('volume: refs espelhadas e applyUserVolume preservados', () => {
  assert.ok(volume.includes('useEffect(() => { volumeRef.current = volume; }, [volume]);'));
  assert.ok(volume.includes('useEffect(() => { isMutedRef.current = isMuted; }, [isMuted]);'));
  assert.ok(volume.includes('video.volume = volumeRef.current;'));
  assert.ok(volume.includes('video.muted = isMutedRef.current;'));
  assert.ok(volume.includes('lastVolumeRef'));
});

test('mini player/PiP e fullscreen: listeners e plugins preservados', () => {
  assert.ok(mini.includes("window.addEventListener('pipModeChanged', handlePiPChange)"));
  assert.ok(mini.includes("window.addEventListener('pipControlAction', handlePiPControlAction)"));
  // Entrada via enterPiP('live', ...): reivindica a posse do PiP p/ o
  // Live e chama o plugin nativo (pipPlugin) com o mesmo isPlaying.
  assert.ok(mini.includes("enterPiP('live', Boolean(isPlaying && !hasError))"));
  const pipPlugin = read('src/utils/pipPlugin.ts');
  assert.ok(pipPlugin.includes('PiP.enter({ isPlaying })'), 'plugin nativo continua sendo chamado');
  assert.ok(mini.includes('handleMiniHeaderPointerDown'));
  assert.ok(fullscreen.includes('document.addEventListener("fullscreenchange", handleFullscreenStateChange)'));
  assert.ok(fullscreen.includes('ScreenOrientation.lock({ orientation: "landscape" })'));
  assert.ok(fullscreen.includes('const toggleFullscreen = async () => {'));
});
