// Rodada 3, frente A: PiP/background Android + fullscreen/orientação/voltar.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let shell;
before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({ stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  };
  shell = await load('src/utils/playerShellState');
});
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('voltar: ordem modal -> player card -> um passo na pilha (mini tocando) -> minimizar', () => {
  const base = { appModalOpen: false, playerOpen: false, playerMini: false, liveOpen: false, liveMini: false, viewType: 'home' };
  assert.equal(shell.decideBackAction(base), 'minimize-app');
  assert.equal(shell.decideBackAction({ ...base, viewType: 'details' }), 'navigate-back');
  assert.equal(shell.decideBackAction({ ...base, playerOpen: true, viewType: 'details' }), 'close-player');
  assert.equal(shell.decideBackAction({ ...base, liveOpen: true, viewType: 'details' }), 'close-live');
  // Mini tocando: voltar navega a view, não mata o mini.
  assert.equal(shell.decideBackAction({ ...base, playerOpen: true, playerMini: true, viewType: 'details' }), 'navigate-back');
  assert.equal(shell.decideBackAction({ ...base, liveOpen: true, liveMini: true, viewType: 'live-tv' }), 'navigate-back');
  // Na home, mini fecha antes de minimizar.
  assert.equal(shell.decideBackAction({ ...base, playerOpen: true, playerMini: true }), 'close-player');
  // Modal do App vence tudo (player atrás não fecha junto).
  assert.equal(shell.decideBackAction({ ...base, appModalOpen: true, playerOpen: true }), 'close-modal');
});

test('interceptores de voltar: LIFO, um dono só, unregister e erro isolado', () => {
  const calls = [];
  const off1 = shell.registerBackInterceptor(() => { calls.push('fullscreen'); return true; });
  const off2 = shell.registerBackInterceptor(() => { calls.push('drawer'); return true; });
  assert.equal(shell.runBackInterceptors(), true);
  assert.deepEqual(calls, ['drawer']); // overlay mais recente primeiro
  off2();
  assert.equal(shell.runBackInterceptors(), true);
  assert.deepEqual(calls, ['drawer', 'fullscreen']);
  off1();
  assert.equal(shell.runBackInterceptors(), false);
  const offBad = shell.registerBackInterceptor(() => { throw new Error('x'); });
  const offGood = shell.registerBackInterceptor(() => false);
  assert.equal(shell.runBackInterceptors(), false); // não trava o voltar
  offBad(); offGood();
});

test('agregado tocando: fechar VOD não desliga auto-PiP do Live no mini', () => {
  const agg = shell.createPlayingAggregator();
  assert.equal(agg.set('live', true), true);
  assert.equal(agg.set('vod', true), true);
  assert.equal(agg.set('vod', false), true); // live segue tocando
  assert.equal(agg.clear('vod'), true);
  assert.equal(agg.set('live', false), false);
  assert.equal(agg.clear('live'), false);
});

test('restauração PiP: volta ao estado anterior, dismiss pausa', () => {
  const base = { dismissed: false, documentHidden: false, wasExpanded: false, wasMini: false };
  assert.equal(shell.decidePipRestore({ ...base, wasExpanded: true }), 'expanded');
  assert.equal(shell.decidePipRestore({ ...base, wasMini: true }), 'mini');
  assert.equal(shell.decidePipRestore(base), 'card');
  assert.equal(shell.decidePipRestore({ ...base, dismissed: true, wasExpanded: true }), 'pause-dismissed');
  assert.equal(shell.decidePipRestore({ ...base, documentHidden: true, wasMini: true }), 'pause-dismissed');
});

test('background/fone: pausa tocando fora do PiP, nunca dentro do PiP', () => {
  assert.equal(shell.shouldPauseOnBackground({ playing: true, inPip: false }), true);
  assert.equal(shell.shouldPauseOnBackground({ playing: true, inPip: true }), false);
  assert.equal(shell.shouldPauseOnBackground({ playing: false, inPip: false }), false);
});

test('MediaSession positionState saneado', () => {
  assert.deepEqual(
    shell.sanitizeMediaPosition({ durationSec: 3600, positionSec: 120, playbackRate: 1.5 }),
    { duration: 3600, position: 120, playbackRate: 1.5 });
  assert.equal(shell.sanitizeMediaPosition({ durationSec: 100, positionSec: 999 }).position, 100);
  assert.equal(shell.sanitizeMediaPosition({ durationSec: 0, positionSec: 0 }), null);
  assert.equal(shell.sanitizeMediaPosition({ durationSec: NaN, positionSec: 0 }), null);
  assert.equal(shell.sanitizeMediaPosition({ durationSec: 100, positionSec: -1 }), null);
  assert.equal(shell.sanitizeMediaPosition({ durationSec: 100, positionSec: 10, playbackRate: 0 }).playbackRate, 1);
});

test('nativo: voltar, onStop e fone desconectado chegam ao JS', () => {
  const main = read('android/app/src/main/java/com/playinfinity/app/MainActivity.java');
  assert.match(main, /onBackPressed/);
  assert.match(main, /playinfinity:android_back/);
  assert.match(main, /registerOnBackInvokedCallback/);
  assert.match(main, /jsBackHandlerReady/); // sem JS pronto, padrão do sistema
  assert.match(main, /public void onStop\(\)/); // BridgeActivity.onStop é public; protected quebra o javac
  assert.match(main, /playinfinity:app_stopped/);
  assert.match(main, /ACTION_AUDIO_BECOMING_NOISY/);
  assert.match(main, /playinfinity:audio_noisy/);
  const plugin = read('android/app/src/main/java/com/playinfinity/app/PiPPlugin.java');
  assert.match(plugin, /setBackHandlerReady/);
  assert.match(plugin, /moveTaskToBack\(true\)/); // minimizar, nunca finish
  assert.doesNotMatch(plugin, /\.finish\(/);
});

test('App é dono do voltar e marca handled (sem history.back duplicado)', () => {
  const app = read('src/App.tsx');
  assert.match(app, /playinfinity:android_back/);
  assert.match(app, /runBackInterceptors\(\)/);
  assert.match(app, /detail\.handled = true/);
  assert.match(app, /decideBackAction/);
  assert.match(app, /setBackHandlerReady/);
  // ProfileSwitcher é modal do App: voltar fecha ele, não o que está atrás.
  assert.match(app, /webhookModalOpen \|\| profileSwitcherOpen/);
  assert.match(app, /else if \(profileSwitcherOpen\) setProfileSwitcherOpen\(false\)/);
  // navigate-back: um passo na pilha via handleBack, sem descartar p/ home.
  assert.match(app, /case 'navigate-back':[\s\S]{0,400}backStepRef\.current\(\)/);
  assert.doesNotMatch(app, /case 'navigate-home'/);
});

test('sub-modais são donos do voltar (fecham só eles, não o player)', () => {
  for (const f of [
    'src/components/CastModal.tsx',
    'src/components/ReportBugModal.tsx',
    'src/components/live/LiveQualityMenu.tsx',
    'src/components/live/LiveChannelDrawer.tsx',
    'src/components/player/WatchPartyPanel.tsx',
  ]) {
    // CastModal (rodada 6) usa useFocusTrap, que registra o mesmo
    // interceptor de voltar internamente (hooks/useFocusTrap).
    assert.match(read(f), /useBackInterceptor\(|useFocusTrap\(/, f);
  }
  const hook = read('src/hooks/useBackInterceptor.ts');
  assert.match(hook, /registerBackInterceptor/);
  assert.match(hook, /return true/);
});

test('players: background pausa, MediaSession completa, sem escrita direta no PiP', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /playinfinity:app_stopped/);
  assert.match(skin, /playinfinity:audio_noisy/);
  assert.match(skin, /new MediaMetadata/);
  for (const h of ['seekbackward', 'seekforward', 'seekto', 'nexttrack', 'previoustrack']) {
    assert.match(skin, new RegExp(`setActionHandler\\("${h}"`));
  }
  assert.match(skin, /setPositionState/);
  assert.doesNotMatch(skin, /PiP\.setPlayingStatus/);
  const live = read('src/hooks/useLiveMiniPlayer.ts');
  assert.match(live, /playinfinity:app_stopped/);
  assert.match(live, /new MediaMetadata/);
  assert.doesNotMatch(live, /PiP\.setPlayingStatus/);
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.doesNotMatch(modal, /PiP\.setPlayingStatus/);
  assert.match(modal, /decidePipRestore/);
  assert.match(modal, /registerBackInterceptor/);
});

test('safe-area nativa + overscan TV nos controles', () => {
  const css = read('src/index.css');
  assert.match(css, /--pi-overscan: 0px/);
  assert.match(css, /body\.is-smart-tv \{\s*--pi-overscan:/);
  const top = read('src/components/player/SkinTopBar.tsx');
  assert.match(top, /var\(--pi-safe-left\)/);
  assert.match(top, /var\(--pi-overscan/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /var\(--pi-safe-left\)/);
});
