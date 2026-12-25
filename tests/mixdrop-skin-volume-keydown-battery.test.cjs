/**
 * Itens 5 (cliente), 7 e 13 da bateria Play Infinity.
 *
 * 5  Gesto de volume da skin: volume>0 desmuta de verdade (SET_MUTED
 *    false) e limpa o banner de autoplay mudo, como slider/teclado/voz.
 *    Irmãos slider/teclado também limpam o banner (antes só o status
 *    do iframe limpava — e ele nunca chega se ninguém desmutar).
 * 7  MixDrop: (a) sem MSE, mseNative já atribui src+load — atribuir
 *    video.src de novo aborta a carga; só atribui se mseNative não
 *    achou o elemento. (b) mseNative respeita a pausa do usuário
 *    (intenção/el.paused após playback iniciado), sem pausar o
 *    autoplay inicial em que el.paused ainda é true por não ter
 *    começado. (c) frame_freeze do MixDrop tem o mesmo guard do
 *    waiting na skin: healer interno é dono, sem seek disputado.
 *    (d) frame_freeze_unrecoverable carrega mixdropFileId +
 *    playerFrameUrl, mesmo contrato do onFatal da recovery.
 * 13 Listener keydown registrado 1x (deps [] + ref sempre fresco),
 *    não removido/readicionado a cada render/tick de status.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const skin = read('src/components/NetflixPlayerSkin.tsx');
const mixdrop = read('server/routes/mixdrop.ts');

/** Recorte entre dois marcadores (falha alto se o marcador sumir). */
function slice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `marcador inicial ausente: ${startMarker}`);
  const end = src.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(end, -1, `marcador final ausente: ${endMarker}`);
  return src.slice(start, end);
}

// ---------- Item 5: gesto de volume + irmãos ----------

test('5: gesto de volume >0 envia SET_MUTED false e limpa o banner', () => {
  const gesture = slice(skin, 'onVolumeChange: (newV) => {', 'onSeekRelative:');
  assert.match(gesture, /SET_VOLUME/);
  assert.match(gesture, /newV > 0/);
  assert.match(gesture, /SET_MUTED", muted: false/);
  assert.match(gesture, /setAutoplayMutedBanner\(false\)/);
});

test('5 irmão: slider de volume desmuta com banner ativo e limpa o banner', () => {
  const slider = slice(skin, 'const applyVolumeRatio = useCallback(', 'const {\n    updateFromPoint: updateVolumeFromPoint,');
  assert.match(slider, /SET_MUTED", muted: false/);
  assert.match(slider, /autoplayMutedBannerRef\.current/);
  assert.match(slider, /setAutoplayMutedBanner\(false\)/);
});

test('5 irmão: teclado volume-delta >0 desmuta e limpa o banner; toggle-mute trata banner como mudo', () => {
  const delta = slice(skin, 'case "volume-delta": {', 'case "toggle-mute":');
  assert.match(delta, /v > 0/);
  assert.match(delta, /SET_MUTED", muted: false/);
  assert.match(delta, /setAutoplayMutedBanner\(false\)/);
  const toggle = slice(skin, 'case "toggle-mute":', 'case "toggle-fullscreen":');
  assert.match(toggle, /playerStatus\.muted \|\| autoplayMutedBanner/);
  assert.match(toggle, /setAutoplayMutedBanner\(false\)/);
});

// ---------- Item 7a/7b: mseNative ----------

test('7a: sem MSE não atribui video.src de novo quando mseNative assumiu a carga', () => {
  const noMse = slice(mixdrop, "if (!mseNative('no_mse'))", 'poster: posterUrl');
  // A atribuição direta só pode existir como fallback de elemento ausente.
  assert.match(noMse, /if \(!mseNative\('no_mse'\)\) video\.src = url;/);
  assert.doesNotMatch(noMse, /^\s*mseNative\('no_mse'\);\s*\n\s*video\.src = url;/m);
  const native = slice(mixdrop, 'var mseNative = function (reason) {', 'var art = new Artplayer({');
  assert.match(native, /el\.src = mseAttachUrl \|\| videoUrl;/);
  assert.match(native, /el\.load\(\)/);
  // Retorna se assumiu (true) ou não achou o elemento (false).
  assert.match(native, /return true;/);
  assert.match(native, /return false;/);
});

test('7b: mseNative respeita pausa do usuário sem matar o autoplay inicial', () => {
  const native = slice(mixdrop, 'var mseNative = function (reason) {', 'var art = new Artplayer({');
  // Captura a pausa ANTES de src/load (load reseta o elemento).
  const captureAt = native.indexOf('wasPaused');
  const loadAt = native.indexOf('el.src = mseAttachUrl');
  assert.ok(captureAt !== -1 && captureAt < loadAt, 'wasPaused capturado antes de el.src');
  assert.match(native, /userPauseIntent/);
  // el.paused só conta como pausa do usuário depois que tocou alguma vez
  // (no início el.paused=true é só "ainda não começou").
  assert.match(native, /el\.paused && playbackEverStarted/);
  assert.match(native, /if \(wasPaused \|\| userPauseIntent\)/);
  // Intenção atualizada pelos comandos da skin.
  assert.match(mixdrop, /case "PAUSE":\s*\n\s*userPauseIntent = true;/);
  assert.match(mixdrop, /case "PLAY":\s*\n\s*if \(!v \|\| v\.isConnected === false\) break;\s*\n\s*userPauseIntent = false;/);
});

// ---------- Item 7c: guard MixDrop no frame_freeze da skin ----------

test('7c: frame_freeze do MixDrop não disputa seek com o healer interno', () => {
  const freeze = slice(skin, 'if (reasonStr.includes("frame_freeze")) {', '} else if (reasonStr.includes("waiting")');
  assert.match(freeze, /if \(reasonStr\.startsWith\("MixDrop:"\)\) return;/);
  // Guard vem antes de qualquer nudge/fatal da skin.
  assert.ok(
    freeze.indexOf('startsWith("MixDrop:")') < freeze.indexOf('const nudge'),
    'guard MixDrop antes do nudge da skin',
  );
  // Irmão waiting mantém o guard que já tinha.
  const waiting = slice(skin, '} else if (reasonStr.includes("waiting")', '} else if (e.data.event === "recovered")');
  assert.match(waiting, /if \(reasonStr\.startsWith\("MixDrop:"\)\) return;/);
});

// ---------- Item 7d: contrato do erro fatal ----------

test('7d: frame_freeze_unrecoverable do MixDrop carrega mixdropFileId e playerFrameUrl', () => {
  const fatal = slice(mixdrop, 'frozenTicks >= 10', 'window.parent.postMessage');
  assert.ok(fatal.length > 0);
  const line = mixdrop.split('\n').find((l) => l.includes('reason: "frame_freeze_unrecoverable"') && l.includes('postMessage'));
  assert.ok(line, 'postMessage frame_freeze_unrecoverable existe');
  assert.match(line, /mixdropFileId:/);
  assert.match(line, /playerFrameUrl: window\.location\.href/);
});

// ---------- Item 13: keydown registrado uma vez ----------

test('13: keydown usa ref fresco + efeito com deps vazias (sem churn por render)', () => {
  assert.match(skin, /handleKeyDownRef\.current = \(e: KeyboardEvent\) => \{/);
  const effect = slice(skin, 'const listener = (e: KeyboardEvent) => handleKeyDownRef.current(e);', '// Cálculos da timeline');
  assert.match(effect, /window\.addEventListener\("keydown", listener\);/);
  assert.match(effect, /window\.removeEventListener\("keydown", listener\);/);
  assert.match(effect, /\}, \[\]\);/);
  // Nenhum outro addEventListener keydown solto na skin.
  assert.equal((skin.match(/addEventListener\("keydown"/g) || []).length, 1);
});
