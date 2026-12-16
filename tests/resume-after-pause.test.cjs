// Retomada após pausa longa (Frente A): perfis por servidor, renovação em
// background enquanto pausado, watchdog que distingue pausa intencional de
// stall, URLs leves de renovação e telemetria sem dado sensível.
// Sem rede: serviço puro via esbuild + asserções de fonte do modal/wrappers.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let api;

before(async () => {
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: {
        contents: "export * from './src/services/resumeAfterPause';",
        resolveDir: root,
        loader: 'ts',
      },
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    api = mod.exports;
  } catch {
    // Sem node_modules (ex.: checkout limpo): type-stripping nativo do Node.
    api = await import(pathToFileURL(path.join(root, 'src/services/resumeAfterPause.ts')).href);
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('perfis: cada servidor tem limiar/estratégia próprios', () => {
  assert.equal(api.resumeProfileFor('srv_byse').strategy, 'resolve');
  assert.ok(api.resumeProfileFor('srv_byse').longPauseMs < 180_000, 'aquece antes do limiar de 180s do wrapper');
  assert.equal(api.resumeProfileFor('srv_saimo_hls').strategy, 'manifest');
  assert.equal(api.resumeProfileFor('srv_watchplay').strategy, 'none');
  assert.equal(api.resumeProfileFor('srv_vip').strategy, 'none');
  assert.equal(api.resumeProfileFor('srv_desconhecido').strategy, 'none');
  assert.equal(api.isLongPause('srv_byse', 119_999), false);
  assert.equal(api.isLongPause('srv_byse', 120_000), true);
});

test('renovação só com pausa longa, visível e fora do cooldown', () => {
  const base = { serverKey: 'srv_mixdrop', pausedMs: 300_000, lastRenewAt: null, now: 1_000_000, visible: true };
  assert.equal(api.shouldRenewWhilePaused(base), true);
  assert.equal(api.shouldRenewWhilePaused({ ...base, pausedMs: 60_000 }), false, 'pausa curta não renova');
  assert.equal(api.shouldRenewWhilePaused({ ...base, visible: false }), false, 'aba oculta não renova (renova ao voltar)');
  assert.equal(api.shouldRenewWhilePaused({ ...base, lastRenewAt: base.now - 60_000 }), false, 'cooldown respeitado');
  assert.equal(api.shouldRenewWhilePaused({ ...base, serverKey: 'srv_watchplay' }), false, 'embed sem endpoint leve');
});

test('URLs de renovação são leves (resolve/lookup/manifesto), nunca mídia', () => {
  const tv = { id: 123, type: 'tv', season: 2, episode: 3, name: 'Serie X' };
  assert.match(api.buildRenewalUrl('srv_byse', tv), /^\/api\/byse-resolve\?/);
  assert.match(api.buildRenewalUrl('srv_mixdrop', tv), /^\/api\/md-stream\?.*format=json/);
  assert.match(api.buildRenewalUrl('srv_streamtape', tv), /^\/api\/streamtape-resolve\?/);
  assert.match(api.buildRenewalUrl('srv_vidara', tv), /^\/api\/streamberry-lookup\?.*provider=vidara/);
  assert.match(api.buildRenewalUrl('srv_lulu', tv), /provider=lulu/);
  assert.match(api.buildRenewalUrl('srv_anidigital', tv), /^\/api\/anidigital-lookup\?.*tmdb_id=123/);
  assert.match(api.buildRenewalUrl('srv_saimo_hls', tv), /^\/api\/saimo-stream\?.*prefer=hls/);
  assert.match(api.buildRenewalUrl('srv_saimo_mp4', tv), /prefer=mp4/);
  assert.equal(api.buildRenewalUrl('srv_watchplay', tv), null);
  assert.equal(api.buildRenewalUrl('srv_vip', tv), null);
  assert.equal(api.buildRenewalUrl('srv_byse', { ...tv, id: 0 }), null);
});

test('watchdog: pausa intencional cancela, avanço retoma, prazo cai p/ fallback', () => {
  const base = { elapsedMs: 1_000, deadlineMs: 7_000, advancedSec: 0, userPausedAgain: false };
  assert.equal(api.decideResumeWatchdog(base), 'wait');
  assert.equal(api.decideResumeWatchdog({ ...base, advancedSec: 1.2 }), 'resumed');
  assert.equal(api.decideResumeWatchdog({ ...base, elapsedMs: 7_000 }), 'fallback');
  assert.equal(api.decideResumeWatchdog({ ...base, elapsedMs: 60_000, userPausedAgain: true }), 'cancelled');
  assert.ok(api.resumeDeadlineMs('srv_byse', true) < api.resumeDeadlineMs('srv_byse', false));
});

test('telemetria só com buckets (sem posição/título/id)', () => {
  const t = api.buildResumeTelemetry({
    serverKey: 'srv_byse', pausedMs: 900_000, resumeMs: 2_500,
    outcome: 'resumed', renewedWhilePaused: true,
  });
  assert.deepEqual(t, {
    server: 'srv_byse', pauseBucket: '10-30m', resumeBucket: '1-3s',
    outcome: 'resumed', renewedWhilePaused: true,
  });
  assert.equal(api.pauseBucket(30_000), '<1m');
  assert.equal(api.resumeMsBucket(12_000), '>10s');
});

test('modal: renovação em background, watchdog, visibilidade e evento p/ skin', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /shouldRenewWhilePaused/);
  assert.match(modal, /visibilitychange/);
  assert.match(modal, /playinfinity:resume-state/);
  assert.match(modal, /playinfinity:resume-intent/);
  assert.match(modal, /renewWhilePaused\(true\)/);
  assert.match(modal, /data-resuming/);
  assert.match(modal, /armResumeWatchdogRef\.current\(Date\.now\(\) - pausedAtRef\.current\)/);
  // Renovação não troca de servidor: o bloco de renew não chama switch/fallback.
  const renewBlock = modal.slice(modal.indexOf('const renewWhilePaused'), modal.indexOf('const armResumeWatchdog'));
  assert.doesNotMatch(renewBlock, /handleServerSwitch|silentFallback/);
  assert.match(renewBlock, /Range: "bytes=0-0"/, 'manifesto Saimo sem baixar mídia');
});

test('wrappers HLS recarregam manifesto na retomada longa', () => {
  // Bateria Drive item 12: Saimo recria a instância HLS (manifesto VOD
  // ENDLIST não rebusca com startLoad; URLs expiradas renovam de verdade).
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /function resumeAfterLongPause\(\)/);
  assert.match(saimo, /function recreateHlsAtPosition\(\)/);
  assert.match(saimo, /pausedAtMs = Date\.now\(\)/);
  for (const rel of [
    'server/services/streamberryResolver.ts',
    'server/services/anidigitalResolver.ts',
  ]) {
    const src = read(rel);
    assert.match(src, /function resumeAfterLongPause\(\)/, rel);
    assert.match(src, /function recreateHlsAtPosition\(\)/, rel); // item9: recria, não startLoad
    assert.match(src, /netRenewedOnce = false/, rel);
    assert.match(src, /pausedAtMs = Date\.now\(\)/, rel);
  }
});

test('BYSE: falha de renovação na retomada não vira spinner eterno', () => {
  const src = read('server/routes/byseRoutes.ts');
  assert.match(src, /resumePos/);
  // Bateria Drive item 4a: falha de renovação trava renewalFailedFatal e cai pro fallback sem loop.
  assert.match(src, /renewalFailedFatal=true; reportFatal\(reason\); \} \},6000\)/);
});
