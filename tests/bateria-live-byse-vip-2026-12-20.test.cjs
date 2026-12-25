// Bateria 2026-12-20 itens 7 (Live/DASH), 9 (renovação Byse) e 10
// (VIP/myembed + buffering-stall da skin). Validação item a item:
// - 7a REAL: catch de play() mutava em qualquer erro (AbortError de
//   pause/load virava mute permanente) — Live x3 + DASH x1.
// - 7b NÃO real como dito: liveDashEngine já recebia userPausedRef
//   (play inicial + timeout); faltava só no catch do play (7a).
// - 7c NÃO real como dito: troca embed->embed já limpava embedSuspended
//   (render-phase externo, zap interno, gaveta/voz); efeito de canal
//   agora também limpa ref/timestamp (nenhum caminho lê suspensão velha).
// - 7d REAL: handleWaiting startLoad aos 4s abortava segmento lento.
// - 9 REAL x4: posição congelada pré-PoW sobrescrevia seek durante a
//   renovação, sendStatus renewing paused:false, onMeta perdia
//   playbackRate e seek duplo sem guarda no loadedmetadata.
// - 10a REAL: VIP fragLoadingMaxRetry 8 x até 4 ciclos startLoad =
//   ~32 tentativas no segmento expirado antes do fallback.
// - 10b REAL: bufferingStall contava background oculto (offline já
//   congelava; hidden não) e disparava troca indevida na volta.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let shell;
before(async () => {
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: "export * from './src/utils/playerShellState';", resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    shell = mod.exports;
  } catch {
    const { pathToFileURL } = require('node:url');
    shell = await import(pathToFileURL(path.join(root, 'src/utils/playerShellState.ts')).href);
  }
});

test('7a: Live só muta em NotAllowedError (3 catches) e DASH idem + userPaused', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  const guards = live.match(/err\?\.name !== 'NotAllowedError'/g) || [];
  assert.equal(guards.length, 3, 'MANIFEST_PARSED + nativo Safari + watchdog inicial');
  // Nenhum catch cego mutando: todo video.muted=true/v.muted=true do
  // modal está num bloco com a guarda acima (contagem de mutes = 3).
  assert.equal((live.match(/\.muted = true;/g) || []).length, 3);
  const dash = read('src/services/liveDashEngine.ts');
  assert.match(dash, /userPausedRef\?\.current \|\| err\?\.name !== 'NotAllowedError'/);
  // 7b: userPausedRef já existia no motor e é passado pelo modal.
  assert.match(dash, /userPausedRef\?: \{ current: boolean \}/);
  assert.match(live, /startLiveDashEngine\(\{[\s\S]*?userPausedRef,/);
});

test('7c: canal novo limpa suspensão embed em todas as vias', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  // Via externa (mini aberto, troca pela página): ajuste render-phase.
  assert.match(live, /if \(serverChannelId !== channel\.id\) \{[\s\S]*?setEmbedSuspended\(false\);/);
  // Efeito de canal: ref + timestamp + state (embed->embed incluso).
  assert.match(live, /\}, \[channel\.id\]\);/);
  assert.match(live, /embedSuspendedRef\.current = false;\s*\n\s*embedSuspendedAtRef\.current = 0;\s*\n\s*setEmbedSuspended\(false\);/);
  // Zap interno/gaveta/voz já limpavam (regressão não pode voltar).
  assert.ok((live.match(/setEmbedSuspended\(false\)/g) || []).length >= 6);
});

test('7d: waiting não chama startLoad com segmento em voo', () => {
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /let fragInFlight = false;/);
  assert.match(live, /FRAG_LOADING, \(\) => \{\s*\n\s*fragInFlight = true;/);
  assert.match(live, /FRAG_LOADED, \(\) => \{\s*\n\s*fragInFlight = false;/);
  const waiting = live.slice(live.indexOf('const handleWaiting'), live.indexOf('const handlePlaying'));
  assert.match(waiting, /if \(fragInFlight\) \{\s*\n\s*recoveryAttemptTimer = setTimeout\(attemptWaitingRecovery, 4000\);/);
  assert.ok(waiting.indexOf('fragInFlight') < waiting.indexOf('hlsRef.current.startLoad()'),
    'guarda de voo antes do startLoad');
  // Teto de 35s segue existindo p/ stall de verdade.
  assert.match(waiting, /bufferStallTimer = setTimeout\(checkBufferStall, 35000\)/);
});

test('9: renovação Byse respeita seek/pausa/rate durante o PoW e não seeka 2x', () => {
  const core = read('server/services/byse/core.ts');
  const routes = read('server/routes/byseRoutes.ts');
  // Estado da renovação compartilhado wrapper <-> injeção da rota.
  assert.match(core, /var renewalPosition = null, renewalRate = null;/);
  assert.match(routes, /renewalPosition=position; renewalRate=v\.playbackRate\|\|1;/);
  // Seek durante a renovação atualiza o alvo (todas as vias).
  assert.match(core, /if \(renewing\) renewalPosition = d\.targetTime;/);
  assert.match(core, /if \(renewing\) renewalPosition = d\.time;/);
  assert.match(core, /if \(renewing\) renewalPosition = relTarget;/);
  assert.match(core, /if \(renewing\) renewalPosition = introTarget;/);
  assert.match(core, /if \(renewing\) renewalRate = d\.rate;/);
  // onMeta usa o alvo vivo, restaura rate e só seeka se longe (applySeek
  // do loadedmetadata já seekou p/ initialSeek=alvo: sem seek duplo).
  assert.match(routes, /initialSeek=\(renewalPosition!==null\?renewalPosition:position\)/);
  assert.match(routes, /var target=\(renewalPosition!==null\?renewalPosition:position\);/);
  assert.match(routes, /if\(Math\.abs\(\(v\.currentTime\|\|0\)-target\)>1\)/);
  assert.doesNotMatch(routes, /v\.currentTime=position;renewing=false/);
  assert.match(routes, /v\.playbackRate=renewalRate\|\|v\.playbackRate\|\|1;/);
  // Pausa durante: desiredPaused manda no onMeta e no status.
  assert.match(routes, /if\(!desiredPaused\)playOrMutedFallback\(\);else v\.pause\(\);/);
  assert.match(core, /renewing: true, paused: !!desiredPaused/);
  assert.doesNotMatch(core, /renewing: true, paused: false/);
  // Limpeza do estado em sucesso, guard e falha do fetch.
  assert.ok((routes.match(/renewalPosition=null; ?renewalRate=null;/g) || []).length >= 3);
});

test('10a: VIP não multiplica retry de segmento expirado', () => {
  const vip = read('server/routes/myembedRoutes.ts');
  assert.match(vip, /fragLoadingMaxRetry: 2,/);
  assert.doesNotMatch(vip, /fragLoadingMaxRetry: 8/);
  assert.match(vip, /fragLoadingMaxRetryTimeout: 8000,/);
  // Expirado/inexistente: fallback imediato, sem ciclo startLoad.
  assert.match(vip, /_httpCode === 401 \|\| _httpCode === 403 \|\| _httpCode === 404 \|\| _httpCode === 410/);
  assert.match(vip, /vip_hls_segment_expired/);
  // Transitório mantém os ciclos com teto (não virou fallback no 1º soluço).
  assert.match(vip, /_fatalNetworkRetries <= 3/);
});

test('10b: buffering-stall não conta background oculto', () => {
  const decide = shell.decideBufferingStallAction;
  assert.equal(decide({ bufferingMs: 120000, actionsTaken: 0, documentHidden: true }), null);
  assert.equal(decide({ bufferingMs: 120000, actionsTaken: 1, documentHidden: true }), null);
  assert.equal(decide({ bufferingMs: 45000, actionsTaken: 0 }), 'nudge');
  assert.equal(decide({ bufferingMs: 60000, actionsTaken: 1 }), 'fallback');
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // Relógio congela pelo delta real do tick (timer estrangulado 1x/min
  // em background não envelhece o episódio somando só 1000 fixos).
  assert.match(skin, /const tickDeltaMs = stall\.lastTickAt \? now - stall\.lastTickAt : 1000;/);
  assert.match(skin, /if \(documentHidden \|\| \(typeof navigator !== "undefined" && navigator\.onLine === false\) \|\|\s*\n\s*optimisticSeekRef\.current\) \{[\s\S]{0,300}stall\.startedAt \+= tickDeltaMs;/);
  assert.match(skin, /documentHidden,\s*\n\s*\}\);/);
  // Irmão sync-stale já tinha o guarda (não regredir).
  assert.match(skin, /documentHidden: typeof document !== "undefined" && document\.visibilityState === "hidden",/);
});
