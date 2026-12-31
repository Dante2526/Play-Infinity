/**
 * Auditoria v205 (snapshot 385abfd) — 3 bugs, todos reais:
 * 1. [MÉDIO] Corrida em enterExpandedLandscape: await de até 700ms
 *    sem validar geração/isOpen ao retomar; recolher/fechar/mini/
 *    PiP na janela reacendia aviso, rotacionava e retravava
 *    paisagem por cima do estado recolhido/fechado.
 * 2. [MÉDIO] Saídas/Escape só com document.fullscreenElement/
 *    exitFullscreen sem prefixo: TV WebKit prefixada fechava o
 *    Live no Escape e ficava presa em tela cheia ao minimizar/
 *    fechar; App mostrava StatusBar ao entrar prefixado.
 * 3. [BAIXO] Roku openIntent não rejeitava component/selector
 *    embutidos, que têm precedência sobre package/action/data.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

test('1: enterExpandedLandscape captura geracao e valida apos await', () => {
  const vpm = read('src/components/VideoPlayerModal.tsx');
  const start = vpm.indexOf('const enterExpandedLandscape');
  const body = vpm.slice(start, vpm.indexOf('const [isMiniPlayer', start));
  assert.ok(body.includes('const gen = ++nativeFsPromptGenRef.current;'), 'captura gen no inicio');
  const awaitAt = body.indexOf('await tryRequestDocumentFullscreen()');
  const guardAt = body.indexOf('if (nativeFsPromptGenRef.current !== gen || !isOpenRef.current) return nativeActive;');
  assert.ok(awaitAt >= 0 && guardAt > awaitAt, 'guarda logo apos await');
  assert.ok(guardAt < body.indexOf('setNativeFsPending(!nativeActive)'), 'guarda antes de reacender aviso');
  assert.ok(guardAt < body.indexOf('setIsRotated(true)'), 'guarda antes de rotacionar');
  assert.ok(guardAt < body.indexOf("ScreenOrientation.lock"), 'guarda antes de travar paisagem');
  // .then do lock tambem nao rotaciona atrasado
  assert.ok(body.includes('if (nativeFsPromptGenRef.current === gen && isOpenRef.current) setIsRotated(false);'));
});

test('1: fechar/mini/PiP/!isOpen invalidam a geracao', () => {
  const vpm = read('src/components/VideoPlayerModal.tsx');
  // recolher + dismiss + enter + prompt + PiP + !isOpen + unmount + handleClose + mini
  const bumps = vpm.match(/nativeFsPromptGenRef\.current\+\+/g) || [];
  assert.ok(bumps.length >= 7, `esperava >=7 invalidacoes, achei ${bumps.length}`);
  const close = vpm.slice(vpm.indexOf('const handleCloseModal'));
  assert.ok(close.slice(0, 400).includes('nativeFsPromptGenRef.current++;'), 'handleClose invalida');
  const mini = vpm.slice(vpm.indexOf('const setMiniPlayerEnabled'));
  assert.ok(mini.slice(0, 600).includes('nativeFsPromptGenRef.current++;'), 'mini invalida');
});

test('2: nenhum ponto fora do util usa fullscreenElement/exitFullscreen direto', () => {
  const files = [
    'src/App.tsx',
    'src/components/VideoPlayerModal.tsx',
    'src/components/LivePlayerModal.tsx',
    'src/components/VirtualRemote.tsx',
    'src/hooks/useLiveMiniPlayer.ts',
    'src/hooks/useLiveFullscreen.ts',
  ];
  for (const f of files) {
    const src = read(f);
    assert.ok(!/document\.fullscreenElement/.test(src), `${f} sem document.fullscreenElement`);
    assert.ok(!/document\.exitFullscreen/.test(src), `${f} sem document.exitFullscreen`);
    assert.ok(src.includes('isNativeFullscreenActive'), `${f} usa o util`);
  }
  const live = read('src/components/LivePlayerModal.tsx');
  const esc = live.slice(live.lastIndexOf("if (e.key === 'Escape')"));
  assert.ok(esc.slice(0, 300).includes('isNativeFullscreenActive()'), 'Escape Live checa prefixo');
  assert.ok(esc.slice(0, 300).includes('exitNativeFullscreen()'), 'Escape Live sai pelo util');
});

test('2: exitNativeFullscreen sai em doc so-prefixado (webkitCurrent)', async () => {
  const { exitNativeFullscreen, isNativeFullscreenActive } = loadProduction('src/utils/fullscreen.ts', [
    'REQUEST_METHODS', 'EXIT_METHODS', 'CHANGE_EVENTS', 'ERROR_EVENTS', 'inFlightRequest',
    'getNativeFullscreenElement', 'isNativeFullscreenActive',
    'pickRequestMethod', 'hasNativeFullscreenSupport',
    'waitForNativeFullscreen', 'requestNativeFullscreen', 'exitNativeFullscreen',
  ]);
  const doc = new EventTarget();
  doc.webkitCurrentFullScreenElement = {};
  let cancelled = false;
  doc.webkitCancelFullScreen = () => { cancelled = true; doc.webkitCurrentFullScreenElement = null; };
  assert.equal(isNativeFullscreenActive(doc), true);
  await exitNativeFullscreen(doc);
  assert.equal(cancelled, true);
  assert.equal(isNativeFullscreenActive(doc), false);
});

test('3: Roku openIntent rejeita component/selector antes do filtro', () => {
  const java = read('android/app/src/main/java/com/playinfinity/app/RokuDiscoveryPlugin.java');
  const guard = java.indexOf('intent.getComponent() != null || intent.getSelector() != null');
  const filter = java.indexOf('"com.instantbits.cast.webvideo".equals(intent.getPackage())');
  const start = java.indexOf('getContext().startActivity(intent)');
  assert.ok(guard >= 0 && filter > guard && start > filter, 'guarda antes do filtro e do startActivity');
});
