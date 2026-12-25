// Item 7 + segurança média (2026-12-22):
// 7a Telemetria de stall da skin (sync_stale/buffering_stall) conta no
//    modal antes do fallback; offline/oculto não comuta nem conta — a
//    skin rearma sozinha e reemite na volta se seguir morto.
// 7b Startup watchdog VOD (principal/graça/sem-metadados), graça
//    pós-gesto e watchdog de retomada: offline/oculto segura sem
//    comutar servidor, sonda a volta e concede graça de retorno.
// S  Wrappers próprios /api/* (saimo/streamberry/anidigital/byse/md/st)
//    com CSP restritiva same-origin + nosniff, sem quebrar reprodução
//    (mídia/conexão self+blob, worker blob, inline) nem storage.
//    Sandbox sem allow-same-origin NÃO ligado: quebraria renovação
//    BYSE (fetch sem ACAO), legenda MD (origin check) e Artplayer —
//    residual nomeado em httpSecurity.ts.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function loadModule(exportsFrom, file) {
  const esbuild = require('esbuild');
  const output = await esbuild.build({
    stdin: { contents: `export ${exportsFrom} from '${file}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-item7-${path.basename(file, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

let rec, httpSec, server, base;

before(async () => {
  rec = await loadModule(
    '{shouldHoldStartupWatchdog, isSkinStallReason, nextSyncStaleAction, STARTUP_WATCHDOG_REARM_MS, STARTUP_WATCHDOG_RETURN_GRACE_MS}',
    './src/services/playbackRecovery',
  );
  httpSec = await loadModule('{ownWrapperCsp, setOwnWrapperHtmlHeaders}', './server/utils/httpSecurity');

  const express = require('express');
  const app = express();
  const saimo = await loadModule('{saimoRouter}', './server/routes/saimoRoutes');
  const streamberry = await loadModule('{streamberryRouter}', './server/routes/streamberryRoutes');
  const anidigital = await loadModule('{anidigitalRouter}', './server/routes/anidigitalRoutes');
  const mixdrop = await loadModule('{default}', './server/routes/mixdrop');
  const streamtape = await loadModule('{default}', './server/routes/streamtapeRoutes');
  const byse = await loadModule('{createByseRouter}', './server/routes/byseRoutes');
  app.use(saimo.saimoRouter);
  app.use(streamberry.streamberryRouter);
  app.use(anidigital.anidigitalRouter);
  app.use(mixdrop.default);
  app.use(streamtape.default);
  // BYSE com deps mockadas: resolução sempre falha (sem rede) e a
  // página de erro silenciosa é quem prova os headers do wrapper.
  app.use(byse.createByseRouter({
    resolve: async () => { throw new Error('mock sem fonte'); },
    sources: async () => [],
    tickets: () => ({ seal: () => 't', openMedia: () => { throw new Error('x'); } }),
    fetch: async () => { throw new Error('sem rede no teste'); },
  }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => { if (server) await new Promise((r) => server.close(r)); });

test('7b startup watchdog segura offline/oculto sem punir, libera confirmado', () => {
  const baseIn = { awaitingGesture: false, playbackConfirmed: false };
  assert.equal(rec.shouldHoldStartupWatchdog({ ...baseIn, offline: true }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ ...baseIn, documentHidden: true }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ ...baseIn, offline: true, documentHidden: true }), true);
  // Confirmado tocando: watchdog não segura (fire é no-op) — sem polling eterno.
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: true, offline: true }), false);
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: false, playbackConfirmed: true, documentHidden: true }), false);
  // Online+visível sem gesto/pausa/renovação: fallback normal preservado.
  assert.equal(rec.shouldHoldStartupWatchdog(baseIn), false);
  assert.equal(rec.shouldHoldStartupWatchdog({ ...baseIn, offline: false, documentHidden: false }), false);
  // Critérios anteriores intactos.
  assert.equal(rec.shouldHoldStartupWatchdog({ awaitingGesture: true, playbackConfirmed: false }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ ...baseIn, renewing: true }), true);
  assert.equal(rec.shouldHoldStartupWatchdog({ ...baseIn, intentionalPausedReady: true }), true);
  assert.ok(rec.STARTUP_WATCHDOG_REARM_MS > 0 && rec.STARTUP_WATCHDOG_REARM_MS <= 2000);
  assert.ok(rec.STARTUP_WATCHDOG_RETURN_GRACE_MS >= 4000 && rec.STARTUP_WATCHDOG_RETURN_GRACE_MS <= 10000);
});

test('7a razões de stall da skin classificadas; outras não viram stall', () => {
  assert.equal(rec.isSkinStallReason('sync_stale_unrecoverable'), true);
  assert.equal(rec.isSkinStallReason('buffering_stall_unrecoverable'), true);
  assert.equal(rec.isSkinStallReason('byse_no_source'), false);
  assert.equal(rec.isSkinStallReason(''), false);
  assert.equal(rec.isSkinStallReason(undefined), false);
  assert.equal(rec.isSkinStallReason(null), false);
  // Skin nunca pune offline/oculto (rearma em vez de comutar).
  const stale = { elapsedMs: 999999, actionsTaken: 2, paused: false, documentHidden: false, externalPlayer: false };
  assert.equal(rec.nextSyncStaleAction({ ...stale, offline: true }), null);
  assert.equal(rec.nextSyncStaleAction({ ...stale, documentHidden: true }), null);
  assert.equal(rec.nextSyncStaleAction(stale), 'fallback');
});

test('7 wiring modal: stall conta telemetria, offline/oculto não comuta, rearmes', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  // Stall da skin: guarda offline/oculto ANTES de frameFatal/fallback e
  // noteStall só quando vai agir (online+visível).
  const stallIdx = modal.indexOf('isSkinStallReason(event.data.reason)');
  assert.ok(stallIdx > 0);
  const stallBlock = modal.slice(stallIdx, stallIdx + 700);
  assert.match(stallBlock, /if \(stallOffline \|\| stallHidden\) return;/);
  assert.match(stallBlock, /playTelemetryRef\.current\.noteStall\(selectedServerKey\);/);
  assert.ok(stallBlock.indexOf('stallOffline') < stallBlock.indexOf('noteStall'));
  // Startup watchdog: os 3 timers passam pelo holdWatchdog com
  // offline/documentHidden, sonda de volta + graça de retorno.
  assert.match(modal, /shouldHoldStartupWatchdog\(\{[^}]*renewing, offline, documentHidden \}\)/);
  assert.match(modal, /scheduleRearm\(pollReturn, STARTUP_WATCHDOG_REARM_MS\)/);
  assert.match(modal, /scheduleRearm\(rearm, STARTUP_WATCHDOG_RETURN_GRACE_MS\)/);
  for (const timer of ['fireMainWatchdog', 'fireGrace', 'fireFastMeta']) {
    assert.match(modal, new RegExp(`if \\(holdWatchdog\\(${timer}\\)\\) \\{`), timer);
  }
  // Graça pós-gesto rearma offline/oculto em vez de fallback.
  assert.match(modal, /const fireGestureGrace = \(\) => \{/);
  assert.match(modal, /if \(graceOffline \|\| graceHidden\)/);
  // Retomada congela o relógio offline/oculto pelo delta real.
  assert.match(modal, /if \(resumeOffline \|\| resumeHidden\) \{\s*\n\s*r\.intentAt = \(r\.intentAt \|\| tickNow\) \+ tickDeltaMs;/);
  // Skin rearma: reancora offline, reseta ao voltar visível, congela buffering.
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /navigator\.onLine === false\) \{\s*\n\s*\/\/ Offline não é stall punível/);
  assert.match(skin, /syncStaleRecoveryRef\.current = \{ startedAt: 0, actionsTaken: 0 \};/);
  assert.match(skin, /stall\.startedAt \+= tickDeltaMs;/);
});

test('S CSP própria restritiva sem quebrar reprodução/storage', () => {
  const csp = httpSec.ownWrapperCsp();
  for (const directive of [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:", // MSE md/st + <video> proxy same-origin
    "connect-src 'self'", // manifestos/segmentos/renovação same-origin
    "worker-src 'self' blob:", // worker do hls.js
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ]) assert.ok(csp.includes(directive), directive);
  // Sem sandbox (residual nomeado): storage/origem same-origin intactos.
  assert.doesNotMatch(csp, /sandbox/);
  assert.doesNotMatch(csp, /unsafe-eval|https:/);
  // Mecanismo de origem extra (sem uso hoje) e filtro anti-injeção.
  const md = httpSec.ownWrapperCsp({ extraScriptSrc: ['https://cdn.jsdelivr.net'], imgHttps: true });
  assert.ok(md.includes("script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net"));
  assert.ok(md.includes("img-src 'self' data: blob: https:"));
  const evil = httpSec.ownWrapperCsp({ extraScriptSrc: ["https://x.com; script-src *", 'javascript:alert(1)'] });
  assert.doesNotMatch(evil, /x\.com|javascript:/);
  // Helper põe CSP + nosniff juntos.
  const headers = {};
  httpSec.setOwnWrapperHtmlHeaders({ setHeader: (k, v) => { headers[k] = v; } });
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['Content-Security-Policy'], csp);
});

test('S HTTP real: seis wrappers respondem CSP restritiva + nosniff', async () => {
  const cases = [
    ['saimo', '/api/saimo-proxy-iframe?id=abc'],
    ['streamberry', '/api/streamberry-proxy-iframe'],
    ['anidigital', '/api/anidigital-proxy-iframe'],
    ['byse', '/api/byse-proxy-iframe?fileId=abc123'],
    ['md', '/api/md-stream'],
    ['st', '/api/streamtape-proxy-iframe'],
  ];
  for (const [name, urlPath] of cases) {
    const res = await fetch(base + urlPath);
    await res.text();
    const csp = res.headers.get('content-security-policy') || '';
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', name);
    assert.ok(csp.includes("default-src 'self'"), `${name}: ${csp}`);
    assert.ok(csp.includes("connect-src 'self'"), name);
    assert.ok(csp.includes("media-src 'self' blob:"), name);
    assert.ok(csp.includes("frame-ancestors 'self'"), name);
    assert.doesNotMatch(csp, /sandbox/, name);
    // Artplayer same-origin (playerAssets): nenhum wrapper libera CDN.
    assert.doesNotMatch(csp, /jsdelivr/, name);
    if (name === 'md') {
      assert.ok(csp.includes('img-src \'self\' data: blob: https:'), 'md poster');
    }
  }
  // byse-hls.js: script same-origin com nosniff + CSP inerte (fonte;
  // dist do hls.js pode não existir no clone de teste).
  const byseSrc = read('server/routes/byseRoutes.ts');
  assert.match(byseSrc, /registerPlayerAssetRoutes\(router\)/);
  const assetsSrc = read('server/utils/playerAssets.ts');
  assert.match(assetsSrc, /\/api\/byse-hls\.js/);
  assert.match(assetsSrc, /X-Content-Type-Options", "nosniff"/);
  assert.match(assetsSrc, /default-src 'none'; sandbox/);
  // Resolve JSON do BYSE não ganha CSP de wrapper (só o iframe).
  assert.match(byseSrc, /if \(req\.path === '\/api\/byse-proxy-iframe'\) setOwnWrapperHtmlHeaders\(res\);/);
});
