/**
 * Fullscreen no navegador da TV Samsung (Near, 2026-12-31):
 * "fui instalar em uma tv samsung e tem o navegador dela mesmo
 * samsung internet e o player nn entrava em tela cheia de forma
 * que sumisse ate a barra de endereco".
 *
 * Causa: o VOD pulava o pedido de fullscreen nativo em Smart TV
 * (App autoFullscreen com !isSmartTV; modal retornando true sem
 * pedir), pressupondo app já em tela cheia. No navegador da TV o
 * expandido CSS não some com a barra de endereço — só o nativo.
 * E o botão de tela cheia, com expandido CSS, recolhia pra card
 * em vez de pedir o nativo.
 *
 * Correção: util único utils/fullscreen (padrão + prefixos, só
 * afirma sucesso com elemento de verdade), VOD/Live pedem também
 * na TV, botão na TV pede nativo com gesto fresco, aviso de
 * tocar pra entrar rearma se falhar de novo.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const fsUtil = () => loadProduction('src/utils/fullscreen.ts', [
  'REQUEST_METHODS', 'EXIT_METHODS', 'CHANGE_EVENTS', 'ERROR_EVENTS', 'inFlightRequest',
  'getNativeFullscreenElement', 'isNativeFullscreenActive',
  'pickRequestMethod', 'hasNativeFullscreenSupport',
  'waitForNativeFullscreen', 'requestNativeFullscreen',
  'exitNativeFullscreen',
]);

function fakeDoc() {
  const doc = new EventTarget();
  doc.fullscreenElement = null;
  doc.webkitFullscreenElement = null;
  return doc;
}

test('padrao: pede com navigationUI hide e so afirma com elemento', async () => {
  const { requestNativeFullscreen, isNativeFullscreenActive } = fsUtil();
  const doc = fakeDoc();
  const calls = [];
  const elem = {
    requestFullscreen: async (opts) => { calls.push(opts); doc.fullscreenElement = elem; },
  };
  assert.equal(await requestNativeFullscreen(elem, doc, 50), true);
  assert.deepEqual(calls, [{ navigationUI: 'hide' }]);
  assert.equal(isNativeFullscreenActive(doc), true);
  // Já em fullscreen: não pede de novo.
  assert.equal(await requestNativeFullscreen(elem, doc, 50), true);
  assert.equal(calls.length, 1);
});

test('padrao sem suporte a opcoes: cai pra forma simples', async () => {
  const { requestNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  const calls = [];
  const elem = {
    requestFullscreen: async (opts) => {
      calls.push(opts);
      if (opts) throw new TypeError('options nao suportado');
      doc.fullscreenElement = elem;
    },
  };
  assert.equal(await requestNativeFullscreen(elem, doc, 50), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], undefined);
});

test('navegador ignora em silencio (resolve sem elemento): false, aviso pode aparecer', async () => {
  const { requestNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  const elem = { requestFullscreen: async () => {} };
  assert.equal(await requestNativeFullscreen(elem, doc, 30), false);
});

test('pedido negado (sem gesto): false sem lancar', async () => {
  const { requestNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  const elem = {
    requestFullscreen: async () => { throw new Error('not allowed'); },
  };
  assert.equal(await requestNativeFullscreen(elem, doc, 30), false);
});

test('webkit antigo: sem argumento, retorno undefined, entra async', async () => {
  const { requestNativeFullscreen, hasNativeFullscreenSupport } = fsUtil();
  const doc = fakeDoc();
  const calls = [];
  const elem = {
    webkitRequestFullscreen: (...args) => {
      calls.push(args);
      setTimeout(() => {
        doc.webkitFullscreenElement = elem;
        doc.dispatchEvent(new Event('webkitfullscreenchange'));
      }, 10);
      return undefined;
    },
  };
  assert.equal(hasNativeFullscreenSupport(elem, doc), true);
  assert.equal(await requestNativeFullscreen(elem, doc, 200), true);
  assert.deepEqual(calls, [[]]);
});

test('sem API ou desabilitado: sem suporte, nao pede', async () => {
  const { requestNativeFullscreen, hasNativeFullscreenSupport } = fsUtil();
  const doc = fakeDoc();
  assert.equal(hasNativeFullscreenSupport({}, doc), false);
  assert.equal(await requestNativeFullscreen({}, doc, 10), false);

  const docOff = fakeDoc();
  docOff.fullscreenEnabled = false;
  let called = false;
  const elem = { requestFullscreen: async () => { called = true; } };
  assert.equal(hasNativeFullscreenSupport(elem, docOff), false);
  assert.equal(await requestNativeFullscreen(elem, docOff, 10), false);
  assert.equal(called, false);
});

test('sair: prefixo webkit quando nao ha padrao', async () => {
  const { exitNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  const elem = {};
  doc.webkitFullscreenElement = elem;
  let exited = false;
  doc.webkitExitFullscreen = () => { exited = true; doc.webkitFullscreenElement = null; };
  await exitNativeFullscreen(doc);
  assert.equal(exited, true);
});

test('VOD nao pula mais a Smart TV (App + modal) e botao pede nativo', () => {
  const app = read('src/App.tsx');
  assert.ok(app.includes('void requestNativeFullscreen()'), 'App pede nativo no clique');
  assert.doesNotMatch(app, /!document\.fullscreenElement && !isSmartTV/,
    'exclusao de Smart TV do autoFullscreen nao volta');

  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.doesNotMatch(modal, /Capacitor\.isNativePlatform\(\) \|\| isSmartTvDevice\) return true/,
    'modal nao finge fullscreen ativo na TV sem pedir');
  assert.ok(modal.includes('return requestNativeFullscreen()'),
    'modal pede nativo de verdade');
  assert.ok(modal.includes('hasNativeFullscreenSupport()'),
    'sem API nao cobra com aviso impossivel');
  // Botão na TV expandido-CSS sem nativo: pede nativo, nao recolhe.
  assert.match(modal, /isSmartTvDevice &&\s*\n\s*isExpanded &&\s*\n\s*!isNativeFullscreenActive\(\)/,
    'handleFullScreen intercepta TV sem nativo');
  // Aviso rearma se o gesto fresco tambem falhar.
  assert.ok(modal.includes('nativeFsPromptGenRef.current === gen') && modal.includes('setNativeFsPending(!ok)'),
    'aviso de tocar pra entrar rearma');
});

test('irmaos Live usam o mesmo util (sem .catch em webkit undefined)', () => {
  const hook = read('src/hooks/useLiveFullscreen.ts');
  assert.ok(hook.includes('requestNativeFullscreen'), 'hook Live pede pelo util');
  assert.ok(hook.includes('exitNativeFullscreen'), 'hook Live sai pelo util');

  const page = read('src/components/LiveTvPage.tsx');
  assert.ok(page.includes('void requestNativeFullscreen()'), 'clique no canal pede pelo util');
  assert.doesNotMatch(page, /webkitRequestFullscreen\(\)\.catch/,
    'webkit antigo retorna undefined: .catch quebrava');
});


// Revisão Google Neon (2026-12-31): pontos validados no código.
test('neon: webkit legado capital S entra e sai', async () => {
  const { requestNativeFullscreen, exitNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  const elem = { webkitRequestFullScreen: () => { doc.webkitCurrentFullScreenElement = elem; } };
  assert.equal(await requestNativeFullscreen(elem, doc, 50), true);
  doc.webkitCancelFullScreen = () => { doc.webkitCurrentFullScreenElement = null; };
  await exitNativeFullscreen(doc);
  assert.equal(doc.webkitCurrentFullScreenElement, null);
});

test('neon: sair tenta proximo metodo se o primeiro falhar', async () => {
  const { exitNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  doc.fullscreenElement = {};
  doc.exitFullscreen = async () => { throw new Error('negado'); };
  doc.webkitExitFullscreen = () => { doc.fullscreenElement = null; };
  await exitNativeFullscreen(doc);
  assert.equal(doc.fullscreenElement, null);
});

test('neon: fullscreenerror encerra a espera sem travar 700ms', async () => {
  const { requestNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  const elem = { webkitRequestFullscreen: () => { setTimeout(() => doc.dispatchEvent(new Event('webkitfullscreenerror')), 10); } };
  const t0 = Date.now();
  assert.equal(await requestNativeFullscreen(elem, doc, 5000), false);
  assert.ok(Date.now() - t0 < 1000);
});

test('neon: pedidos concorrentes compartilham um so (dedup)', async () => {
  const { requestNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  let calls = 0;
  const elem = { requestFullscreen: async () => { calls++; await new Promise(r => setTimeout(r, 30)); doc.fullscreenElement = elem; } };
  const [a, b] = await Promise.all([requestNativeFullscreen(elem, doc, 50), requestNativeFullscreen(elem, doc, 50)]);
  assert.equal(a, true); assert.equal(b, true); assert.equal(calls, 1);
});

test('neon: NotAllowedError nao repete pedido sem gesto', async () => {
  const { requestNativeFullscreen } = fsUtil();
  const doc = fakeDoc();
  let calls = 0;
  const elem = { requestFullscreen: async () => { calls++; const e = new Error('negado'); e.name = 'NotAllowedError'; throw e; } };
  assert.equal(await requestNativeFullscreen(elem, doc, 50), false);
  assert.equal(calls, 1);
});

test('neon: botao TV nao fica preso e aviso tem guarda de geracao', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /hasNativeFullscreenSupport\(\) &&\s*\n\s*!nativeFsPending/);
  assert.match(modal, /nativeFsPromptGenRef\.current === gen/);
  assert.match(read('src/App.tsx'), /!Capacitor\.isNativePlatform\(\)\) void requestNativeFullscreen/);
  assert.match(read('src/components/LiveTvPage.tsx'), /!Capacitor\.isNativePlatform\(\)\) void requestNativeFullscreen/);
});
