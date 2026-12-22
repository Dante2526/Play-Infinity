/**
 * Frente Live: (1) cast — zap com castActive + encerrar sem tela
 * preta e sem download local paralelo (HLS.js/DASH/HLS nativo/embed);
 * (8) watchdogs HLS/DASH não queimam servidores offline/escondido.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { loadProduction } = require('./_prod-extract.cjs');

const dash = loadProduction('src/services/liveDashEngine.ts', [
  'shouldHoldLiveWatchdog',
  'shouldActOnDashInitialTimeout',
  'DASH_INITIAL_FRAME_TIMEOUT_MS',
]);

test('item8: shouldHoldLiveWatchdog — offline sempre segura; hidden só fora do PiP', () => {
  const hold = dash.shouldHoldLiveWatchdog;
  assert.equal(hold({ online: true, hidden: false }), false);
  assert.equal(hold({ online: false, hidden: false }), true);
  assert.equal(hold({ online: false, hidden: true, inPip: true }), true);
  assert.equal(hold({ online: true, hidden: true }), true);
  assert.equal(hold({ online: true, hidden: true, inPip: true }), false);
  assert.equal(hold({ online: true, hidden: false, inPip: true }), false);
});

test('item8: timeout inicial DASH não age offline/escondido e age ao voltar', () => {
  const base = {
    elapsedMs: dash.DASH_INITIAL_FRAME_TIMEOUT_MS + 1,
    currentTime: 0, readyState: 0, userPaused: false, alreadyActed: false,
  };
  assert.equal(dash.shouldActOnDashInitialTimeout(base), true);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, online: false }), false);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, hidden: true }), false);
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, hidden: true, inPip: true }), true);
  // Sem marcar alreadyActed durante a trava: ao voltar online age.
  assert.equal(dash.shouldActOnDashInitialTimeout({ ...base, online: true, hidden: false }), true);
});

test('item8 simulação: ticks freeze offline/escondido não acumulam nem queimam servidor', () => {
  // Réplica do contrato dos intervalos HLS/DASH usando o helper real:
  // tick segurado zera/reancora; só 5 ticks visíveis congelados agem.
  let frozenTicks = 0;
  let lastTime = -1;
  let burns = 0;
  const tick = ({ online, hidden, inPip, currentTime }) => {
    if (dash.shouldHoldLiveWatchdog({ online, hidden, inPip })) {
      frozenTicks = 0; lastTime = currentTime; return;
    }
    if (currentTime > 0 && Math.abs(currentTime - lastTime) < 0.05) {
      frozenTicks += 1;
      if (frozenTicks >= 5) { burns += 1; frozenTicks = 0; }
    } else { frozenTicks = 0; lastTime = currentTime; }
  };
  // 10 min offline congelado + 10 min escondido: zero queima.
  for (let i = 0; i < 200; i++) tick({ online: false, hidden: false, currentTime: 42 });
  for (let i = 0; i < 200; i++) tick({ online: true, hidden: true, currentTime: 42 });
  assert.equal(burns, 0);
  // Voltou visível mas segue congelado de verdade: age após 5 ticks.
  for (let i = 0; i < 4; i++) tick({ online: true, hidden: false, currentTime: 42 });
  assert.equal(burns, 0);
  tick({ online: true, hidden: false, currentTime: 42 });
  assert.equal(burns, 1);
  // PiP (hidden mas visível) congelado também age.
  for (let i = 0; i < 5; i++) tick({ online: true, hidden: true, inPip: true, currentTime: 42 });
  assert.equal(burns, 2);
});

test('item8 wiring HLS: timeout inicial, buffer stall e freeze consultam watchdogHeld', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /const watchdogHeld = \(\) => shouldHoldLiveWatchdog\(\{/);
  assert.match(live, /inPip: isNativePiPRef\.current/);
  // Timers reavaliam (recheck 5s), não dropam a decisão.
  assert.match(live, /if \(userPausedRef\.current \|\| castActiveRef\.current \|\| watchdogHeld\(\)\) \{\s*\n\s*initialTimeoutServerSwitchTimer = setTimeout\(checkInitialTimeout, 5000\);/);
  assert.match(live, /if \(userPausedRef\.current \|\| castActiveRef\.current \|\| watchdogHeld\(\)\) \{\s*\n\s*bufferStallTimer = setTimeout\(checkBufferStall, 5000\);/);
  assert.match(live, /if \(watchdogHeld\(\)\) \{\s*\n\s*frozenFrameTicks = 0;/);
  // Irmãos de erro de rede offline não queimam servidor.
  assert.match(live, /data\.type === Hls\.ErrorTypes\.NETWORK_ERROR\s*\n\s*&& typeof navigator !== 'undefined' && navigator\.onLine === false/);
  assert.match(live, /handleNativeError[\s\S]{0,400}navigator\.onLine === false\) return;/);
  assert.match(live, /fireSingleServerReload[\s\S]{0,600}shouldHoldLiveWatchdog/);
});

test('item8 wiring DASH: watchdog segura sem contar tick; erro de rede offline não troca', () => {
  const engine = read('src/services/liveDashEngine.ts');
  assert.match(engine, /const watchdogHeld = shouldHoldLiveWatchdog\(\{/);
  assert.match(engine, /if \(watchdogHeld\) \{\s*\n\s*dashFrozenTicks = 0;/);
  assert.match(engine, /isInPipRef\?: \{ current: boolean \}/);
  assert.match(engine, /const deviceVerdict = \/drm\|codec\/i\.test\(reason\);/);
  assert.match(engine, /if \(!deviceVerdict && typeof navigator !== 'undefined' && navigator\.onLine === false\) return;/);
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /isInPipRef: isNativePiPRef,/);
});

test('item1: castActive nas deps do efeito do player + reloadNonce ao encerrar', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /\}, \[streamUrl, channel\.id, selectedServerIndex, reloadNonce, isDashStream, castActive\]\);/);
  // Encerrar: limpa pausa do cast antes do nonce (retomada local).
  assert.match(live, /if \(wasCastActive\) \{[\s\S]{0,400}userPausedRef\.current = false;\s*\n\s*setReloadNonce\(\(n\) => n \+ 1\);/);
  // Cleanup na entrada do cast para o load sem destruir o frame.
  assert.match(live, /if \(castActiveRef\.current\) \{\s*\n[\s\S]{0,600}hlsRef\.current\.stopLoad\(\);/);
});

test('item1: iniciar cast para HLS.js, DASH e HLS nativo; embed não monta durante cast', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  const castEffect = live.slice(live.indexOf('const prevCastActiveRef'), live.indexOf('// URL absoluta'));
  assert.match(castEffect, /hlsRef\.current\?\.stopLoad\(\)/);
  // Bateria v1.5.111 item 1: destroy Shaka pendente (dispose já
  // apagou _dashPlayer) também conta como DASH — sem cair no ramo
  // nativo por cima do teardown.
  assert.match(castEffect, /if \(\(video as any\)\._dashPlayer \|\| pendingLiveDashDestroy\(video\)\) void resetLiveDashPlayer\(video\);/);
  assert.match(castEffect, /else if \(!hlsRef\.current && video\.src\)/);
  assert.match(castEffect, /video\.removeAttribute\('src'\); video\.load\(\);/);
  // Zap p/ embed/DASH encerra cast com flip direto (sessão morta não publica).
  assert.match(live, /if \(isEmbedStream \|\| isDashStream \|\| !streamUrl\) \{\s*\n\s*void endCastSession\(\);[\s\S]{0,400}setCastActive\(false\);/);
  // Iframe embed bloqueado enquanto castActive (sem áudio/download paralelo).
  assert.match(live, /currentServer\?\.isEmbed && castActive \? \(/);
  assert.match(live, /setIsPlaying\(!embedSuspendedRef\.current && !castActiveRef\.current\);/);
});
