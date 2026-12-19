// Trava do download por plano: botão p/ todos, só Plus (R$ 17) ativo
// ou vitalício baixa; base/legado/trial veem o card do Plus; loading
// não decide. Lógica pura em src/services/downloadPlanGate.ts
// (loader esbuild -> bun -> import direto, sem bun também roda).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let gate;

before(async () => {
  const entry = 'src/services/downloadPlanGate';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    gate = mod.exports;
  } catch {
    try {
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      gate = require(tmp);
    } catch {
      gate = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const status = (extra = {}) => ({
  loading: false, isPremium: false, isPlus: false, isVitalicio: false, ...extra,
});

test('Plus ativo e vitalício liberam o download', () => {
  assert.equal(gate.decideDownloadGate(status({ isPremium: true, isPlus: true })), 'allowed');
  assert.equal(gate.decideDownloadGate(status({ isVitalicio: true })), 'allowed');
  assert.equal(gate.decideDownloadGate(status({ isPremium: true, isVitalicio: true })), 'allowed');
});

test('base, legado, trial e sem assinatura bloqueiam com card', () => {
  // Base R$ 13 / legado R$ 9,90: premium sem Plus.
  assert.equal(gate.decideDownloadGate(status({ isPremium: true })), 'blocked-plan');
  // Trial: assistindo sem premium e sem Plus.
  assert.equal(gate.decideDownloadGate(status({})), 'blocked-plan');
  // Plus expirado: plano continua "plus" no doc, mas sem premium não baixa.
  assert.equal(gate.decideDownloadGate(status({ isPlus: true })), 'blocked-plan');
});

test('loading não decide: nem baixa nem mostra card errado', () => {
  assert.equal(gate.decideDownloadGate(status({ loading: true })), 'pending');
  assert.equal(gate.decideDownloadGate(status({ loading: true, isPremium: true, isPlus: true })), 'pending');
  assert.equal(gate.decideDownloadGate(status({ loading: true, isVitalicio: true })), 'pending');
});

test('automático (smart/travel) só com Plus/vitalício no cache; sem cache fica dormente', () => {
  assert.equal(gate.canAutoDownloadWithCachedPlan(null), false);
  assert.equal(gate.canAutoDownloadWithCachedPlan({ isPremium: true, isPlus: false, isVitalicio: false }), false);
  assert.equal(gate.canAutoDownloadWithCachedPlan({ isPremium: false, isPlus: true, isVitalicio: false }), false);
  assert.equal(gate.canAutoDownloadWithCachedPlan({ isPremium: true, isPlus: true, isVitalicio: false }), true);
  assert.equal(gate.canAutoDownloadWithCachedPlan({ isPremium: false, isPlus: false, isVitalicio: true }), true);
});

test('preço do Plus é R$ 17', () => {
  assert.equal(gate.PLUS_MONTHLY_FEE, 17);
  assert.equal(gate.PLUS_MONTHLY_FEE_TEXT, '17,00');
});

test('guarda de fonte: todos os gatilhos passam pela trava', () => {
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /useDownloadPlanGate/);
  assert.match(details, /guardDownload\(async \(\) => \{/); // episódio
  assert.match(details, /onClick=\{\(\) => guardDownload/); // filme
  assert.match(details, /\{downloadGateModal\}/);

  const downloads = read('src/pages/DownloadsPage.tsx');
  assert.match(downloads, /guardDownload\(async \(\) => \{[\s\S]{0,600}triggerDirectDownload/); // re-download
  assert.match(downloads, /guardDownload\(\(\) => \{ void downloadTravelItemNow/);
  assert.match(downloads, /status === "expired"\) guardDownload\(renew\)/);
  // Reproduzir o já baixado NÃO é travado.
  assert.doesNotMatch(downloads, /guardDownload\(\(\) => handlePlay/);

  const banner = read('src/components/TravelExpiryBanner.tsx');
  assert.match(banner, /warnings\[0\]\.status === "expired"\) guardDownload\(renew\)/);

  const smart = read('src/services/smartDownloads.ts');
  // Cache lido uma vez e amarrado ao dono logado antes de decidir:
  // cache de outra conta/sem sessão não libera o automático.
  assert.match(smart, /const cached = readCachedSubscription\(\);/);
  assert.match(smart, /if \(cached\.uid && cached\.uid !== uid\) return false;/);
  assert.match(smart, /canAutoDownloadWithCachedPlan\(cached\)/);
  assert.match(smart, /if \(!planAllowsDownload\(\)\) return false;/); // startDownloadFor
  assert.match(smart, /if \(!planAllowsDownload\(\)\) return;/); // varredura automática
});

test('guarda de fonte: card oferece o Plus e CTA abre o paywall em modo upgrade', () => {
  const card = read('src/components/PlusDownloadGate.tsx');
  assert.match(card, /Plano Plus/);
  assert.match(card, /offline, sem internet/);
  assert.match(card, /PLUS_MONTHLY_FEE_TEXT/);
  assert.match(card, /<PaywallModal isOpen=\{showPaywall\} plan="plus"/);
  // Loading: ação guardada resolve quando o plano confirmar.
  assert.match(card, /pendingActionRef/);
});

test('guarda de fonte: PaywallModal modo Plus cobra 17 e não fecha p/ Premium base', () => {
  const paywall = read('src/components/PaywallModal.tsx');
  assert.match(paywall, /plan\?: 'standard' \| 'plus'/);
  assert.match(paywall, /const baseFee = isPlusPlan \? 17\.00/);
  assert.match(paywall, /plan: isPlusPlan \? 'plus' : 'standard'/);
  assert.match(paywall, /const confirmed = !allowResubscribe && \(isPlusPlan \? \(\(isPlus && isPremium\) \|\| isVitalicio\) : isPremium\);/);
  assert.match(paywall, /isPlusPlan \? \(\(status\.isPlus && status\.isPremium\) \|\| status\.isVitalicio\) : status\.isPremium/);
});
