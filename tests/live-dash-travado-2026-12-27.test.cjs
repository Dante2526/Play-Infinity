/**
 * Live DASH (SporTV 3/Premiere, bolodechocolate/aiv-cdn) "só vive
 * travado" (relato 2026-12-27): o motor Shaka rodava com buffer de
 * 15s (HLS do mesmo canal usa 60s), retry de segmento de 2
 * tentativas e os defaults de gap do Shaka — jumpLargeGaps=false e
 * smallGapLimit=0.5, ou seja, buraco de timestamp na virada de
 * período/inserção da CDN parava o playhead com buffer cheio à
 * frente até o watchdog recarregar aos 15s de freeze.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const engine = fs.readFileSync(path.join(root, 'src/services/liveDashEngine.ts'), 'utf-8');

async function loadEngine() {
  const output = await esbuild.build({
    stdin: {
      contents: "export { buildLiveDashShakaConfig, dashGapJumpTarget, dashRebufferRecoveryDue } from './src/services/liveDashEngine.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-live-dash-travado.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('config DASH: buffer, gap, retry e piso de presentationDelay', async () => {
  const { buildLiveDashShakaConfig } = await loadEngine();
  const cfg = buildLiveDashShakaConfig(null);
  // Buffer à frente dobra sem custo de startup (rebufferingGoal manda).
  assert.equal(cfg.streaming.bufferingGoal, 30);
  assert.equal(cfg.streaming.bufferBehind, 10);
  assert.equal(cfg.streaming.rebufferingGoal, 4);
  // Gap nunca mais segura o playhead (defaults do Shaka não pulavam).
  assert.equal(cfg.streaming.jumpLargeGaps, true);
  assert.ok(cfg.streaming.smallGapLimit >= 1);
  assert.ok(cfg.streaming.gapDetectionThreshold >= 0.5);
  // Segmento/MPD na borda ao vivo: retry cobre jitter de publicação.
  assert.ok(cfg.streaming.retryParameters.maxAttempts >= 6);
  assert.ok(cfg.manifest.retryParameters.maxAttempts >= 6);
  // v1.5.162 aninhou em manifest.dash (chave desconhecida, ignorada
  // pelo Shaka — provado no bundle de produção) e o DASH seguiu
  // travado colado na borda. A chave real é manifest.* e o SPD do
  // MPD é ignorado p/ forçar o atraso atrás da borda.
  assert.equal(cfg.manifest.defaultPresentationDelay, 24);
  assert.equal(cfg.manifest.dash.defaultPresentationDelay, undefined);
  assert.equal(cfg.manifest.dash.ignoreSuggestedPresentationDelay, true);
  // ABR reage mais rápido e estimativa inicial segue o downlink.
  assert.equal(cfg.abr.enabled, true);
  assert.equal(cfg.abr.switchInterval, 4);
  assert.equal(cfg.abr.defaultBandwidthEstimate, 2_500_000);
  // Teto de 5 Mbps: downlink declarado não escolhe a maior
  // rendition de cara; alvos conservadores sobem só com folga.
  assert.equal(buildLiveDashShakaConfig(20).abr.defaultBandwidthEstimate, 5_000_000);
  assert.equal(cfg.abr.bandwidthUpgradeTarget, 0.7);
  assert.equal(cfg.abr.bandwidthDowngradeTarget, 0.8);
  // Sem teto oculto de qualidade (menu DASH não existe p/ desfazer).
  assert.equal(cfg.abr.restrictions, undefined);
});

test('dashGapJumpTarget: só gap curto com mídia à frente', async () => {
  const { dashGapJumpTarget } = await loadEngine();
  // Buraco de 2s com buffer à frente: pula p/ o início do range.
  assert.equal(dashGapJumpTarget(100, [{ start: 0, end: 100 }, { start: 102, end: 130 }]), 102.05);
  // Buffer seco (rede): sem alvo, política de freeze decide.
  assert.equal(dashGapJumpTarget(100, [{ start: 0, end: 100 }]), null);
  assert.equal(dashGapJumpTarget(100, []), null);
  assert.equal(dashGapJumpTarget(100, null), null);
  // Range contínuo contendo o playhead não é gap.
  assert.equal(dashGapJumpTarget(100, [{ start: 90, end: 130 }]), null);
  // Gap gigante não vira seek p/ longe.
  assert.equal(dashGapJumpTarget(100, [{ start: 0, end: 100 }, { start: 200, end: 230 }]), null);
  // Início (currentTime 0) é sintonia, não gap.
  assert.equal(dashGapJumpTarget(0, [{ start: 2, end: 30 }]), null);
});

test('simulação: freeze por gap destrava no tick 2, sem reload', async () => {
  const { dashGapJumpTarget } = await loadEngine();
  // Playhead parado em 100 com mídia bufferizada a partir de 102.
  let currentTime = 100;
  let frozenTicks = 0;
  let lastTime = 100;
  let reloads = 0;
  const buffered = [{ start: 0, end: 100 }, { start: 102, end: 140 }];
  for (let tick = 0; tick < 8; tick += 1) {
    if (Math.abs(currentTime - lastTime) < 0.05) {
      frozenTicks += 1;
      if (frozenTicks === 2) {
        const target = dashGapJumpTarget(currentTime, buffered);
        if (target !== null) currentTime = target;
      }
      if (frozenTicks >= 5) { reloads += 1; frozenTicks = 0; }
    } else {
      frozenTicks = 0;
      lastTime = currentTime;
      currentTime += 3; // tocando: avança 3s por tick do watchdog
    }
  }
  assert.equal(reloads, 0, 'gap pulado não pode virar reload do servidor');
  assert.ok(currentTime > 102, 'playhead passou do buraco');
});

test('fiação: motor usa a config nova e o watchdog pula o gap', () => {
  assert.match(engine, /buildLiveDashShakaConfig\(\s*typeof navigator/);
  assert.match(engine, /dashFrozenTicks === 2/);
  assert.match(engine, /dashGapJumpTarget\(v\.currentTime, ranges\)/);
  // Config antiga que travava não volta.
  assert.doesNotMatch(engine, /bufferingGoal: 15/);
  assert.doesNotMatch(engine, /maxAttempts: 2/);
});

test('rebuffer picado: freeze curto repetido dispara recuperação, isolado não', async () => {
  const { dashRebufferRecoveryDue } = await loadEngine();
  const t0 = 1_000_000;
  // Toca 6s / trava 6s repetido: amostras a cada ~12s de relógio.
  const picado = [0, 12, 24, 36, 48, 60].map((s) => t0 + s * 1000);
  assert.equal(dashRebufferRecoveryDue(picado, t0 + 60_000), true);
  // Freeze isolado de rede (2 amostras) não queima o servidor.
  assert.equal(dashRebufferRecoveryDue([t0, t0 + 3000], t0 + 3000), false);
  // Amostras velhas fora da janela de 90s não contam.
  const velhas = [0, 12, 24, 36, 48].map((s) => t0 + s * 1000);
  assert.equal(dashRebufferRecoveryDue(velhas, t0 + 200_000), false);
  // Fiação: watchdog amostra o freeze e waiting frequente também age.
  assert.match(engine, /dashRebufferRecoveryDue\(dashFrozenSampleAt, frozenNow\)/);
  assert.match(engine, /dashWaitingAt\.length >= DASH_REBUFFER_WAITING_EVENTS/);
  assert.match(engine, /handleFreezeRecovery\('rebuffer repetido dash'\)/);
});
