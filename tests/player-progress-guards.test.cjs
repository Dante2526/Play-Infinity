// Frente C: seek pendente, retomada fria, corte diferente e guards.
// Lógica pura em src/hooks/playerProgressGuards.ts (executada de
// verdade) + wiring skin/modal/hooks por leitura de fonte.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let g;

before(async () => {
  const entry = 'src/hooks/playerProgressGuards';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    g = mod.exports;
  } catch {
    try {
      // Sem node_modules: bun empacota.
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      g = require(tmp);
    } catch {
      // CI sem bun: Node importa o .ts direto (type stripping).
      g = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const T0 = 1_000_000;

// ── 6. Seek pendente: origem, encadeados, timeout ─────────────────────

test('pending: grava origem, nunca destino otimista; encadeado mantém origem confirmada', () => {
  const p1 = g.nextPendingSeek(null, { originSec: 100, targetSec: 500, atMs: T0, identity: 'm:1:1' });
  assert.deepEqual(
    g.resolveSavePosition({ displayedTimeSec: 500, pending: p1, confirmedTimeSec: 100, nowMs: T0 + 100 }),
    { timeSec: 100, pendingActive: true, usedOrigin: true },
  );
  // Encadeado: exibido 500 (otimista) -> novo alvo 200; origem segue 100.
  const p2 = g.nextPendingSeek(p1, { originSec: 500, targetSec: 200, atMs: T0 + 500, identity: 'm:1:1' });
  assert.equal(p2.originSec, 100, 'destino intermediário não vira origem');
  assert.equal(p2.targetSec, 200);
  // Outra identidade: origem é a do novo conteúdo.
  const p3 = g.nextPendingSeek(p2, { originSec: 30, targetSec: 90, atMs: T0, identity: 'm:1:2' });
  assert.equal(p3.originSec, 30);
  // Alvo inválido não cria pending novo.
  assert.equal(g.nextPendingSeek(p1, { originSec: 100, targetSec: NaN, atMs: T0, identity: 'm:1:1' }), p1);
});

test('pending timeout ~9s destrava save gravando confirmado, não exibido', () => {
  assert.equal(g.PENDING_SEEK_TIMEOUT_MS, 9_000);
  const p = g.nextPendingSeek(null, { originSec: 100, targetSec: 500, atMs: T0, identity: 'm:1:1' });
  assert.equal(g.isPendingSeekExpired(p, T0 + 8_999), false);
  assert.equal(g.isPendingSeekExpired(p, T0 + 9_000), true);
  // Exibido segue no destino otimista; confirmado pelos ticks é 108.
  assert.deepEqual(
    g.resolveSavePosition({ displayedTimeSec: 500, pending: p, confirmedTimeSec: 108, nowMs: T0 + 9_000 }),
    { timeSec: 108, pendingActive: false, usedOrigin: false },
  );
  // Sem tick confirmado, expirado volta p/ origem (nunca destino).
  assert.equal(
    g.resolveSavePosition({ displayedTimeSec: 500, pending: p, confirmedTimeSec: null, nowMs: T0 + 20_000 }).timeSec,
    100,
  );
});

test('classificação do tick: pouso no destino, falha na origem, intermediário não confirma', () => {
  const fwd = { originSec: 100, targetSec: 500, atMs: T0, identity: 'm' };
  assert.equal(g.classifyPendingSeekTick(fwd, 499, T0 + 300), 'confirmed');
  assert.equal(g.classifyPendingSeekTick(fwd, 514, T0 + 300), 'confirmed', 'status esparso');
  assert.equal(g.classifyPendingSeekTick(fwd, 300, T0 + 300), 'pending');
  assert.equal(g.classifyPendingSeekTick(fwd, 101, T0 + 3_001), 'failed-origin');
  assert.equal(g.classifyPendingSeekTick(fwd, 101, T0 + 1_000), 'pending', 'lock inicial');
  const back = { originSec: 500, targetSec: 200, atMs: T0, identity: 'm' };
  assert.equal(g.classifyPendingSeekTick(back, 201, T0 + 300), 'confirmed');
  assert.equal(g.classifyPendingSeekTick(back, 50, T0 + 300), 'pending', 'tick velho abaixo do alvo');
  // Encadeado 100->500->200: pouso intermediário em 500 não confirma o 200.
  const chained = { originSec: 100, targetSec: 200, atMs: T0, identity: 'm' };
  assert.equal(g.classifyPendingSeekTick(chained, 500, T0 + 300), 'pending');
  assert.equal(g.classifyPendingSeekTick(fwd, NaN, T0 + 300), 'pending');
});

// ── 5 parcial. Recuo frio + concluído unificado ───────────────────────

test('retomada fria recua 5s só acima de 10s', () => {
  assert.equal(g.coldResumePosition(1000), 995);
  assert.equal(g.coldResumePosition(11), 6);
  assert.equal(g.coldResumePosition(10), 10, 'limiar: >10 recua');
  assert.equal(g.coldResumePosition(8), 8);
  assert.equal(g.coldResumePosition(0), 0);
  assert.equal(g.coldResumePosition(NaN), 0);
});

test('concluído unificado: >=95% ou restam <60s', () => {
  assert.equal(g.isCompletedPosition(950, 1000), true, '95%');
  assert.equal(g.isCompletedPosition(949, 1000), true, 'restam 51s <60 conclui mesmo abaixo de 95%');
  assert.equal(g.isCompletedPosition(900, 1000), false, '90%, restam 100s');
  assert.equal(g.isCompletedPosition(541, 600), true, '90.2% de 10min, restam 59s');
  assert.equal(g.isCompletedPosition(540, 600), false, 'restam exatamente 60s');
  assert.equal(g.isCompletedPosition(2, 50), false, 'conteúdo curto não conclui no início');
  assert.equal(g.isCompletedPosition(NaN, 1000), false);
  assert.equal(g.completedSaveTime(541, 600), 600, 'grava duração cheia');
  assert.equal(g.completedSaveTime(300, 600), 300);
});

test('marcador de créditos vazado de episódio não conclui filme no meio', () => {
  // Regressão: créditos de episódio (~25min) armados ao abrir filme de
  // 100min marcavam concluído aos 30min e o título sumia do Continue.
  assert.equal(
    g.isCompletedPosition(1800, 6000, { creditsStartSeconds: 1500 }),
    false, 'marcador fora da reta final é ignorado');
  assert.equal(
    g.completedSaveTime(1800, 6000, { creditsStartSeconds: 1500 }),
    1800, 'save grava a posição real, não a duração cheia');
  // Créditos reais na reta final seguem concluindo (longos inclusive).
  assert.equal(
    g.isCompletedPosition(5450, 6000, { creditsStartSeconds: 5400 }),
    true, 'créditos a 10min do fim concluem');
  assert.equal(
    g.isCompletedPosition(2650, 2700, { creditsStartSeconds: 2600 }),
    true, 'créditos de episódio concluem');
  // Wiring: modal reseta marcadores na abertura e só passa p/ série.
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /creditsStartSec=\{isSeries \? creditsStartSec : null\}/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /creditsStartSec: isSeries \? creditsStartSec : null/);
});

// ── 8 parcial. Corte diferente proporcional + clamp ───────────────────

test('corte diferente: proporcional se duração diverge >4%, clamp nunca zera', () => {
  // Salvo 1000/2000 (50%); fonte nova 1800 (-10%): proporcional 900, fria recua 5.
  assert.deepEqual(
    g.resolveResumeTarget({ savedTimeSec: 1000, savedDurationSec: 2000, actualDurationSec: 1800, cold: true }),
    { targetSec: 895, proportional: true, completed: false },
  );
  // Quente (troca de servidor): proporcional sem recuo.
  assert.equal(
    g.resolveResumeTarget({ savedTimeSec: 1000, savedDurationSec: 2000, actualDurationSec: 1800, cold: false }).targetSec,
    900,
  );
  // Divergência <=4%: posição absoluta (fria recua).
  assert.deepEqual(
    g.resolveResumeTarget({ savedTimeSec: 1000, savedDurationSec: 2000, actualDurationSec: 1950, cold: true }),
    { targetSec: 995, proportional: false, completed: false },
  );
  // Fonte curta sem duração salva: clamp perto do fim, nunca 0.
  const clamped = g.resolveResumeTarget({ savedTimeSec: 3500, savedDurationSec: null, actualDurationSec: 3400, cold: false });
  assert.equal(clamped.targetSec, 3398);
  // Fria concluída reinicia; quente perto do fim fica perto do fim.
  assert.deepEqual(
    g.resolveResumeTarget({ savedTimeSec: 1900, savedDurationSec: 2000, actualDurationSec: 2000, cold: true }),
    { targetSec: 0, proportional: false, completed: true },
  );
  assert.equal(
    g.resolveResumeTarget({ savedTimeSec: 1900, savedDurationSec: 2000, actualDurationSec: 2000, cold: false }).targetSec,
    1900,
  );
  assert.equal(g.resolveResumeTarget({ savedTimeSec: NaN, cold: true }).targetSec, 0);
});

// ── Guards: anti-regressão, NaN/>duration, tick identidade antiga ─────

test('anti-regressão: fonte tocando do zero não sobrescreve nos primeiros segundos', () => {
  const base = { expectedSec: 1000, guardFirstTickAtMs: T0, nowMs: T0 + 4_000 };
  assert.equal(g.shouldBlockRegressiveSave({ ...base, candidateSec: 4 }), true);
  assert.equal(g.shouldBlockRegressiveSave({ ...base, candidateSec: 995 }), false, 'pousou');
  assert.equal(g.shouldBlockRegressiveSave({ ...base, candidateSec: 900 }), false, 'proporcional');
  assert.equal(g.shouldBlockRegressiveSave({ ...base, candidateSec: 4, landed: true }), false, 'seek confirmado libera');
  assert.equal(
    g.shouldBlockRegressiveSave({ candidateSec: 20, expectedSec: 1000, guardFirstTickAtMs: T0, nowMs: T0 + 15_000 }),
    false, 'janela vencida destrava',
  );
  assert.equal(g.shouldBlockRegressiveSave({ ...base, candidateSec: 4, expectedSec: 20 }), false, 'esperado pequeno');
  assert.equal(g.hasLandedNearExpected(900, 1000), true);
  assert.equal(g.hasLandedNearExpected(100, 1000), false);
});

test('válido p/ gravar: NaN/Infinity/negativo/time>duration rejeitados', () => {
  assert.equal(g.isValidSavePosition(100, 1000), true);
  assert.equal(g.isValidSavePosition(1000, 1000), true, 'ended');
  assert.equal(g.isValidSavePosition(1001, 1000), false, 'time > duration');
  assert.equal(g.isValidSavePosition(NaN, 1000), false);
  assert.equal(g.isValidSavePosition(100, NaN), false);
  assert.equal(g.isValidSavePosition(Infinity, Infinity), false);
  assert.equal(g.isValidSavePosition(-1, 1000), false);
  assert.equal(g.isValidSavePosition(100, 0), false);
});

test('tick de identidade antiga após troca rápida não grava no novo', () => {
  assert.equal(g.isStaleIdentityTick({ incomingSec: 1800, expectedSec: 0, msSinceChange: 500 }), true);
  assert.equal(g.isStaleIdentityTick({ incomingSec: 1800, expectedSec: 1795, msSinceChange: 500 }), false, 'retomada legítima');
  assert.equal(g.isStaleIdentityTick({ incomingSec: 1800, expectedSec: 0, msSinceChange: 3_000 }), false, 'janela vencida');
  assert.equal(
    g.isStaleIdentityTick({ incomingSec: 1800, expectedSec: 0, msSinceChange: 500, pendingTargetSec: 1790 }),
    false, 'seek do usuário p/ lá',
  );
  assert.equal(g.isStaleIdentityTick({ incomingSec: 30, expectedSec: 0, msSinceChange: 500 }), false);
});

// ── Wiring skin/modal/hooks ───────────────────────────────────────────

test('skin: pending encadeado, flush troca episódio/servidor, ended completed, save 4s', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /nextPendingSeek\(pendingSeekProgressRef\.current/);
  assert.match(skin, /resolveSavePosition\(/);
  assert.match(skin, /if \(resolved\.pendingActive\) return;/, 'periódico não grava destino otimista');
  assert.match(skin, /Math\.abs\(resolved\.timeSec - lastSavedTimeRef\.current\) >= 4/, 'save 4s intacto');
  assert.match(skin, /if \(playerStatus\.paused\) flushProgressRef\.current\(\);/, 'flush pause intacto');
  assert.match(skin, /pagehide/, 'flush ocultar/fechar intacto');
  assert.match(skin, /visibilitychange/);
  assert.match(skin, /flushSnapshot\(prev\)/, 'flush do anterior antes da troca');
  assert.match(skin, /WATCHPLAY_VIDEO_ENDED/, 'ended grava completed na skin');
  assert.match(skin, /endedIdentityRef\.current = snap\.identity/);
  assert.match(skin, /isStaleIdentityTick\(/);
  assert.match(skin, /shouldBlockRegressiveSave\(/);
  assert.match(skin, /resumeGuard\?: \{ key: string; expectedPositionSec: number \}/, 'contrato só prop opcional');
  assert.doesNotMatch(skin, /pendingSeekProgressRef\.current = null;\n    pausedSinceRef/, 'reset não apaga pending antes do flush');
});

test('modal: origem no fallback, recuo só frio, proporcional, ended completed', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /confirmedResumePosition\(\)/, 'troca servidor/fallback retoma da origem');
  assert.match(modal, /coldResumePosition\(planSavedTime\)/, 'recuo na abertura fria, uma vez só');
  assert.match(modal, /cold: false,\n      label: `server:/, 'servidor/fallback sem recuo');
  assert.match(modal, /resolveResumeTarget\(/, 'proporcional/clamp no metadata');
  assert.match(modal, /savePlaybackProgress\(\{[\s\S]{0,600}currentTime: endedSaveDuration/, 'ended grava completed');
  assert.match(modal, /resumeGuard=\{resumeGuard \?\? undefined\}/);
  assert.match(modal, /isStaleIdentityTick\(/);
  assert.doesNotMatch(modal, /resumeTargetBeforeUpdate >= data\.duration - 5 \? 0/, 'fonte curta não reinicia do zero');
  assert.doesNotMatch(modal, /lastKnownTimeRef\.current = mixdropRoutingRef\.current\.seekTarget/, 'seekTarget otimista não vira lastKnown');
});

test('hooks: concluído unificado no avanço, scrubber rejeita NaN', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.match(nav, /isCompletedPosition\(/);
  assert.doesNotMatch(nav, /shouldMarkWatchedOnAdvance/);
  const scrub = read('src/hooks/useProgressScrubber.ts');
  assert.match(scrub, /Number\.isFinite\(duration\)/);
  assert.match(scrub, /Number\.isFinite\(scrubTimeRef\.current\)/);
});
