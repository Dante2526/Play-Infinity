// Download só Plus/vitalício; perfis base 1+Kids, Plus 2+Kids (2026-12-17)
// + push manual do admin honesto.
// Lógica pura do gate (downloadPlanGate) + guardas de fonte.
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

test('download: só Plus ativo ou vitalício baixa (perfil não é mais Plus-only)', () => {
  assert.equal(gate.decideDownloadGate(status({ isPremium: true, isPlus: true })), 'allowed');
  assert.equal(gate.decideDownloadGate(status({ isVitalicio: true })), 'allowed');
  // Base/legado/trial (premium sem Plus) e Plus expirado: card do Plus.
  assert.equal(gate.decideDownloadGate(status({ isPremium: true })), 'blocked-plan');
  assert.equal(gate.decideDownloadGate(status({ isPlus: true })), 'blocked-plan');
  assert.equal(gate.decideDownloadGate(status()), 'blocked-plan');
  assert.equal(gate.decideDownloadGate(status({ loading: true, isPremium: true, isPlus: true })), 'pending');
});

test('perfis: botão pra todos, teto por plano com mensagem honesta, sem card Plus', () => {
  const settings = read('src/components/ProfileSettings.tsx');
  assert.match(settings, /Novo perfil/);
  assert.match(settings, /onClick=\{onNewProfile\}/);
  assert.match(settings, /profileLimitLabel\(planStatus\)/);
  assert.match(settings, /No Plus \(R\$ 17\) são 2 perfis \+ 1 Kids/);
  assert.match(settings, /quantos perfis quiser/);
  assert.doesNotMatch(settings, /PROFILES_COPY|usePlusFeatureGate/);
  // Existentes não confiscados: trocar/editar/apagar sem gate.
  assert.match(settings, /switchViewerProfile\(profile\.id\)/);
  assert.match(settings, /deleteViewerProfile\(profile\.id\)/);
  const gateUi = read('src/components/PlusDownloadGate.tsx');
  assert.doesNotMatch(gateUi, /PROFILES_COPY|Perfis extras/);
  assert.match(gateUi, /Quero o Plus por R\$/);
});

test('perfis: service aplica teto por tipo e plano pago, sem corte na lista', () => {
  const profiles = read('src/services/profiles.ts');
  assert.match(profiles, /PROFILE_LIMIT_ADULT_BASE = 1/);
  assert.match(profiles, /PROFILE_LIMIT_ADULT_PLUS = 2/);
  assert.match(profiles, /PROFILE_LIMIT_KIDS = 1/);
  assert.match(profiles, /1 perfil \+ 1 Kids \(2 no total\)/);
  assert.match(profiles, /canCreateProfileKind\(store\.profiles, kind, status\)/);
  assert.match(profiles, /canChangeProfileKind/);
  assert.doesNotMatch(profiles, /MAX_VIEWER_PROFILES|slice\(0, MAX/);
});

test('push manual: lote parcial não vira erro total nem duplica no reenvio', () => {
  const adminOps = read('server/routes/adminOps.ts');
  assert.match(adminOps, /failedBatches\+\+/);
  assert.match(adminOps, /failedDevices/);
  assert.match(adminOps, /title\.length > 120 \|\| body\.length > 1000/);
  assert.match(adminOps, /notFoundUsers/);
  assert.match(adminOps, /toLowerCase\(\)/);
  // Manual não passa pelo silêncio de marketing 22h-08h.
  assert.doesNotMatch(adminOps, /isMarketingQuietHours/);
  // Quem negou/dispensou continua pulado; poda só token morto provado.
  assert.match(adminOps, /skippedNoPermission/);
  assert.match(adminOps, /isDeadFcmTokenError/);
});

test('push manual: painel honesto e sem duplo disparo', () => {
  const panel = read('src/components/AdminPushNotifications.tsx');
  assert.match(panel, /if \(loading\) return/);
  assert.match(panel, /Push entregue para \$\{data\.sent\} de \$\{data\.count\}/);
  assert.match(panel, /failedBatches/);
  assert.match(panel, /notFound/);
});

test('push web em primeiro plano exibe (onMessage), clique com destino', () => {
  const push = read('src/services/pushNotifications.ts');
  assert.match(push, /onMessage\(getMessaging\(app\)/);
  assert.match(push, /registration\.showNotification/);
  assert.match(push, /pushTmdbId/);
});
