/**
 * Rodada 6, frente C — cast/TV/a11y/plataformas.
 * Bugs confirmados e corrigidos (ver relatório da rodada):
 *  1. Desktop grande sem touch era classificado Smart TV (setas sem
 *     rolar, overscan, gate de push desligado no PC).
 *  2. Live expandido não contava como player aberto p/ o useSmartTV:
 *     setas/Enter viravam navegação espacial (e podiam pousar na home
 *     atrás do modal); mini sequestrava o teclado da página.
 *  3. CastModal sem diálogo/trap, duplo clique abria dois seletores,
 *     página embed era enviada à TV como vídeo, NotFound silencioso,
 *     copiar link morto fora de contexto seguro, timer fechando modal
 *     reaberto, contraste 3.8:1 no texto pequeno.
 *  4. Android edge-to-edge consumia insets sem o IME: teclado virtual
 *     cobria o campo focado.
 *  5. VirtualRemote vazava body.is-smart-tv e sequestrava Backspace/
 *     setas de campo editável; observer no documento inteiro.
 *  6. Focus-trap empilhado fechava os dois modais; foco inicial/
 *     restauração em elemento oculto; Backspace fechava modal no desktop.
 *  7. Toggle segurado (espaço/K/M/F) alternava em loop; Enter/Escape
 *     segurado vazava p/ skin/Live.
 *  8. iPhone: botão fullscreen do Live morto (sem fallback <video>);
 *     viewport bloqueava zoom de acessibilidade.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

// --- 1. Detecção de Smart TV -------------------------------------------------

test('tv: desktop grande com mouse NÃO é Smart TV', () => {
  const { isSmartTvDevice } = loadProduction('src/utils/smartTvKeys.ts', ['SMART_TV_UA', 'FIRE_TV_UA', 'isFireTvUserAgent', 'isSmartTvUserAgent', 'isSmartTvDevice']);
  assert.equal(isSmartTvDevice({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140',
    platform: 'Win32', screenWidth: 1920, screenHeight: 1080,
    hasTouch: false, pointerFine: true, hoverHover: true,
  }), false);
  // Laptop touch idem.
  assert.equal(isSmartTvDevice({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/140', platform: 'Win32',
    screenWidth: 1920, screenHeight: 1080, hasTouch: true,
    pointerFine: true, hoverHover: true,
  }), false);
});

test('tv: UA de TV e tela grande sem mouse/touch continuam TV', () => {
  const { isSmartTvDevice } = loadProduction('src/utils/smartTvKeys.ts', ['SMART_TV_UA', 'FIRE_TV_UA', 'isFireTvUserAgent', 'isSmartTvUserAgent', 'isSmartTvDevice']);
  for (const ua of [
    'Mozilla/5.0 (SMART-TV; Linux; Tizen 7.0)',
    'Mozilla/5.0 (Web0S; Linux/SmartTV)',
    'Mozilla/5.0 (Linux; Android TV 12; BRAVIA)',
    'Mozilla/5.0 (Linux; Android 9; AFTMM Build/PS7233)',
    'Roku/DVP-14.0',
  ]) {
    assert.equal(isSmartTvDevice({ userAgent: ua, screenWidth: 1920, screenHeight: 1080 }), true, ua);
  }
  // TV box com UA genérico: tela grande, sem touch, sem mouse.
  assert.equal(isSmartTvDevice({
    userAgent: 'Mozilla/5.0 (Linux; Android 11) Chrome/120', platform: 'Linux armv8l',
    screenWidth: 1920, screenHeight: 1080, hasTouch: false,
    pointerFine: false, hoverHover: false,
  }), true);
  // Celular não é TV.
  assert.equal(isSmartTvDevice({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', platform: 'iPhone',
    screenWidth: 390, screenHeight: 844, hasTouch: true,
    pointerFine: false, hoverHover: false,
  }), false);
});

test('tv: useSmartTV usa a detecção pura com pointer/hover', () => {
  const hook = read('src/hooks/useSmartTV.ts');
  assert.match(hook, /isSmartTvDevice\(\{/);
  assert.match(hook, /pointerFine: mm\('\(pointer: fine\)'\)/);
  assert.doesNotMatch(hook, /screen\.width >= 1280 && screen\.height >= 720 && !\('ontouchstart' in window\)/);
});

// --- 2. Player expandido x mini x escopo --------------------------------------

test('tv: playerOpen inclui Live expandido e exclui mini; escopo restrito ao player', () => {
  const hook = read('src/hooks/useSmartTV.ts');
  assert.match(hook, /findExpandedPlayerScope/);
  assert.match(hook, /\[data-live-player="true"\]/);
  assert.match(hook, /shell\.liveMini/);
  assert.match(hook, /shell\.playerMini/);
  assert.match(hook, /playerOpen: spatialNavSuspendedRef\.current \|\| !!findExpandedPlayerScope\(\)/);
  assert.match(hook, /findActiveTrapContainer\(\) \?\? findExpandedPlayerScope\(\) \?\? document/);
  // Tab circula no player expandido; seta pra cima não rola atrás dele.
  assert.match(hook, /findExpandedPlayerScope\(\)\s*\n\s*: null/);
  assert.match(hook, /!findActiveTrapContainer\(\) && !findExpandedPlayerScope\(\)/);
});

test('tv: Enter/setas partem do foco real, não da ref TV velha', () => {
  const hook = read('src/hooks/useSmartTV.ts');
  assert.match(hook, /const focused = document\.activeElement/);
  assert.match(hook, /activeEl && focusable\.includes\(activeEl\) \? activeEl : currentFocusedRef\.current/);
  // Mouse limpa o foco TV (sem controle virtual aberto).
  assert.match(hook, /virtual-remote-container/);
  assert.match(hook, /currentFocusedRef\.current = null/);
});

test('player: mini não sequestra teclado da página (skin + live)', () => {
  assert.match(read('src/components/NetflixPlayerSkin.tsx'), /if \(isMiniPlayer\) return; \/\/ mini: teclado é da página/);
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /if \(isMiniPlayer\) return; \/\/ mini: teclado é da página/);
  assert.match(live, /e\.repeat && !e\.key\.startsWith\('Arrow'\)/);
});

test('atalhos: toggle segurado não repete; seek/volume repetem', () => {
  const { resolveVolumeKey, resolveMediaKey } = loadProduction('src/utils/smartTvKeys.ts', ['resolveVolumeKey', 'resolveMediaKey']);
  const { resolvePlayerShortcut } = loadProduction('src/utils/playerKeyboardShortcuts.ts', ['SEEK_STEP_SECONDS', 'SEEK_STEP_SHIFT_SECONDS', 'VOLUME_STEP', 'resolvePlayerShortcut'], { resolveVolumeKey, resolveMediaKey });
  assert.equal(resolvePlayerShortcut({ key: ' ', repeat: true }), null);
  assert.equal(resolvePlayerShortcut({ key: 'k', repeat: true }), null);
  assert.equal(resolvePlayerShortcut({ key: 'm', repeat: true }), null);
  assert.equal(resolvePlayerShortcut({ key: 'f', repeat: true }), null);
  assert.equal(resolvePlayerShortcut({ key: '5', repeat: true }), null);
  assert.deepEqual(resolvePlayerShortcut({ key: 'ArrowRight', repeat: true }),
    { type: 'seek-relative', seconds: 10 });
  assert.deepEqual(resolvePlayerShortcut({ key: 'ArrowUp', repeat: true }),
    { type: 'volume-delta', delta: 0.1 });
});

test('tv: Enter/Escape segurado é consumido sem agir', () => {
  const hook = read('src/hooks/useSmartTV.ts');
  assert.match(hook, /e\.repeat &&\s*\n\s*\(e\.key === 'Enter' \|\| e\.key === 'Escape'/);
});

// --- 3. Cast -------------------------------------------------------------------

test('cast: URL direta x página embed; contentType pelo formato', () => {
  const { isDirectCastUrl, castContentType } = loadProduction('src/services/webCastSdk.ts', ['isDirectCastUrl', 'classifyCastContentType', 'castContentType']);
  assert.equal(isDirectCastUrl('https://v1.watchplay.shop/movie/tt123'), false);
  assert.equal(isDirectCastUrl('https://play-infinity.stream/'), false);
  assert.equal(isDirectCastUrl('https://cdn.exemplo.com/v/filme.mp4?token=abc'), true);
  assert.equal(isDirectCastUrl('https://cdn.exemplo.com/live/canal.m3u8'), true);
  // md-stream é wrapper HTML (o direto é o md-proxy do format=json).
  assert.equal(isDirectCastUrl('/api/md-stream?url=https%3A%2F%2Fmxdrop.top%2Fe%2Fx'), false);
  assert.equal(isDirectCastUrl('/api/byse-stream?id=1'), true);
  assert.equal(isDirectCastUrl('/api/byse-proxy-iframe?id=1'), false);
  assert.equal(isDirectCastUrl(''), false);
  assert.equal(castContentType('https://x/v.webm', false), 'video/webm');
  assert.equal(castContentType('https://x/v.mp4', false), 'video/mp4');
  assert.equal(castContentType('https://x/live', true), 'application/x-mpegURL');
  assert.equal(castContentType('https://x/c.m3u8?t=1', false), 'application/x-mpegURL');
});

test('cast: modal é diálogo com trap, busy, status ao vivo e validação prévia', () => {
  const modal = read('src/components/CastModal.tsx');
  assert.match(modal, /useFocusTrap\(dialogRef, \{ active: true, onEscape: onClose \}\)/);
  assert.match(modal, /role="dialog"/);
  assert.match(modal, /aria-modal="true"/);
  assert.match(modal, /role="status" aria-live="polite"/);
  assert.match(modal, /runExclusive\(handleNativeCastInner\)/);
  assert.match(modal, /runExclusive\(handleExternalPlayerInner\)/);
  assert.match(modal, /disabled=\{busy\}/);
  // Valida link direto antes de seletor/loadMedia nos três fluxos.
  assert.ok((modal.match(/isDirectCastUrl\(/g) || []).length >= 3);
  // scheme real do intent (http não vira https) — builder no SDK.
  assert.match(modal, /buildWebVideoCasterIntent\(absoluteUrl\)/);
  const sdk = read('src/services/webCastSdk.ts');
  assert.match(sdk, /scheme=\$\{scheme\}/);
  assert.doesNotMatch(sdk, /scheme=https;action/);
  // NotFound não é mais silêncio; Abort continua cancelamento.
  assert.doesNotMatch(modal, /NotFoundError' \|\| err\?\.name === 'AbortError'\) return/);
  // Copiar com fallback e QR com fallback.
  assert.match(modal, /execCommand\('copy'\)/);
  assert.match(modal, /onError=\{\(\) => setQrFailed\(true\)\}/);
  // Timers limpos no unmount; fetch com teto.
  assert.match(modal, /timersRef\.current\.forEach/);
  assert.match(modal, /fetchWithTimeout/);
  // Contraste do texto pequeno.
  assert.doesNotMatch(modal, /text-\[10px\] text-neutral-500/);
  assert.doesNotMatch(modal, /text-\[10px\] leading-tight text-neutral-500/);
});

// --- 4/5. Android IME + VirtualRemote -------------------------------------------

test('android: insets somam o IME (teclado não cobre o campo)', () => {
  const main = read('android/app/src/main/java/com/playinfinity/app/MainActivity.java');
  assert.match(main, /WindowInsetsCompat\.Type\.ime\(\)/);
  assert.match(main, /Math\.max\(insets\.bottom, imeBottom\)/);
  assert.match(main, /view\.setPadding\(0, 0, 0, imeBottom\)/);
});

test('remote: sem observer global, sem vazar classe, sem sequestrar campo', () => {
  const remote = read('src/components/VirtualRemote.tsx');
  assert.doesNotMatch(remote, /childList: true, subtree: true/);
  assert.match(remote, /attributeFilter: \['class'\]/);
  assert.match(remote, /addedSmartTvClassRef/);
  assert.match(remote, /classList\.remove\('is-smart-tv'\)/);
  assert.match(remote, /isEditableTarget\(e\.target\)/);
  // Focáveis pela regra única (ancestral oculto conta) + escopo do modal.
  assert.match(remote, /queryFocusableElements\(scope, \{ minSize: 24 \}\)/);
  assert.match(remote, /aria-label="OK"/);
  assert.match(remote, /aria-label="Abrir controle remoto virtual da TV"/);
});

// --- 6. Focus trap ----------------------------------------------------------------

test('trap: pilha, foco visível, Backspace só em TV, alertdialog no escopo', () => {
  const trap = read('src/utils/focusTrap.ts');
  assert.match(trap, /activeTrapStack/);
  assert.match(trap, /activeTrapStack\[activeTrapStack\.length - 1\] !== trap/);
  assert.match(trap, /preferred && isFocusableVisible\(preferred\)/);
  assert.match(trap, /isFocusableVisible\(previouslyFocused\)/);
  assert.match(trap, /backspaceIsBack/);
  assert.match(trap, /role="alertdialog"/);
  assert.match(trap, /stopImmediatePropagation/);
});

test('confirm: trap com foco no Cancelar (Escape não navega atrás)', () => {
  const confirm = read('src/components/ConfirmModal.tsx');
  assert.match(confirm, /useFocusTrap\(dialogRef/);
  assert.match(confirm, /data-confirm-cancel="true"/);
  assert.match(confirm, /role="alertdialog"/);
});

// --- 7/8. iOS + viewport + drawer --------------------------------------------------

test('ios: fullscreen do Live cai p/ <video> e sincroniza eventos do Safari', () => {
  const hook = read('src/hooks/useLiveFullscreen.ts');
  assert.match(hook, /webkitEnterFullscreen/);
  assert.match(hook, /webkitDisplayingFullscreen/);
  assert.match(hook, /webkitbeginfullscreen/);
  assert.match(hook, /webkitendfullscreen/);
});

test('a11y: viewport permite zoom; root usa dvh com fallback', () => {
  const index = read('index.html');
  assert.doesNotMatch(index, /user-scalable=no/);
  assert.doesNotMatch(index, /maximum-scale/);
  assert.match(index, /viewport-fit=cover/);
  assert.match(read('src/index.css'), /min-height: 100dvh/);
});

test('live drawer: fechar rotulado/alvo 44, canal atual anunciado, contraste', () => {
  const drawer = read('src/components/live/LiveChannelDrawer.tsx');
  assert.match(drawer, /aria-label="Fechar lista de canais"/);
  assert.match(drawer, /aria-current=\{isCurrent/);
  assert.doesNotMatch(drawer, /text-\[10px\] text-neutral-500/);
});
