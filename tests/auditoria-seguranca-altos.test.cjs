/**
 * Auditoria de segurança — ALTOS 4, 5 e 6 (contratos no fonte, padrão
 * da suíte p/ propriedades de ordem/guarda que só o fonte garante).
 *
 * 4. payments.ts: escrita parcial em usuarios/{uid} sombreava conta
 *    legada users/{uid}; create-subscription sem limiter;
 *    paidApplied gravado sem crédito bloqueava reprocesso.
 * 5. adminOps.ts: push segmentado lowercasava o alvo antes do where
 *    (Firestore case-sensitive); dedup PM2 por nome escondia o 2º
 *    worker do cluster; host da VPS embutido como fallback.
 * 6. server.ts: subtitlesRouter antes de helmet/globalLimiter;
 *    Ajax externo fora do scraperLimiter; uncaughtException só
 *    logava e mantinha worker em estado desconhecido servindo.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const payments = fs.readFileSync(path.join(root, 'server/routes/payments.ts'), 'utf8');
const adminOps = fs.readFileSync(path.join(root, 'server/routes/adminOps.ts'), 'utf8');
const server = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `marcador inicial ausente: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start) : src.length;
  assert.notEqual(end, -1, `marcador final ausente: ${endMarker}`);
  return src.slice(start, end);
}

// ---------------------------------------------------------------- 4
test('4a. payments: usuarios/users só dentro de resolveUserRef (nenhuma escrita direta sombreando legado)', () => {
  const occurrences = payments.match(/collection\(["'](?:usuarios|users)["']\)/g) || [];
  assert.equal(occurrences.length, 4, 'resolveUserRef (2) + count() de leitura da rede de indicação (2)');
  assert.equal((payments.match(/\.where\("rootReferrer"[^)]*\)\.count\(\)\.get\(\)/g) || []).length, 2,
    'refs extras são só count() de leitura, sem escrita');
  const resolver = sliceBetween(payments, 'export async function resolveUserRef', 'export const PAID_ASAAS_STATUSES');
  assert.match(resolver, /collection\("usuarios"\)/);
  assert.match(resolver, /collection\("users"\)/);
  assert.doesNotMatch(payments, /collection\("usuarios"\)\.doc\(userId\)\.set/);
  // create-subscription lê e escreve pela ref resolvida única
  const createSub = sliceBetween(payments, '"/api/create-subscription"', '"/api/webhook/asaas"');
  assert.match(createSub, /resolvedUserRef = await resolveUserRef\(db, userId\)/);
  assert.equal((createSub.match(/await userRef\?\.set\(/g) || []).length, 2,
    'as 2 escritas (subscriptionId e limpeza de cancelamento) usam a ref resolvida');
});

test('4b. payments: create-subscription com paymentActionLimiter, como reconcile/cancel', () => {
  for (const route of ['create-subscription', 'reconcile-subscription', 'cancel-subscription']) {
    assert.match(payments, new RegExp(`router\\.post\\("/api/${route}", paymentActionLimiter,`),
      `${route} deve ter paymentActionLimiter`);
  }
});

test('4c. applyConfirmedAsaasPayment: paidApplied só quando creditou (reprocesso de cobrança antiga não bloqueia)', () => {
  const fn = sliceBetween(payments, 'export async function applyConfirmedAsaasPayment', 'Upgrade Plus no meio do ciclo');
  assert.match(fn, /if \(credited\) \{\s*\n\s*transaction\.set\(paymentRef, \{ paidApplied: true/);
  assert.equal((fn.match(/paidApplied: true/g) || []).length, 1,
    'um único paidApplied, dentro do if (credited)');
});

test('4d. irmão Plus: valor divergente não grava paidApplied (reprocesso permitido)', () => {
  const fn = sliceBetween(payments, 'export async function applyConfirmedPlusUpgradePayment', 'export async function syncPlusUpgradeBillingState');
  const mismatch = sliceBetween(fn, 'amountMismatch: true', 'const expiryMs');
  assert.doesNotMatch(mismatch, /paidApplied/);
});

// ---------------------------------------------------------------- 5
test('5a. adminOps: push segmentado casa e-mail sem caixa dos dois lados (sem where case-sensitive)', () => {
  const push = sliceBetween(adminOps, 'adminOpsRouter.post("/push"', 'adminOpsRouter.use("/sentinel"');
  assert.doesNotMatch(push, /where\("email",\s*"in"/,
    'where in com alvo lowercasado perde quem gravou com maiúscula');
  assert.match(push, /\.select\("email", "fcmToken", "fcmTokens", "notifPermission"\)/);
  assert.match(push, /const em = String\(d\.data\(\)\?\.email \|\| ""\)\.trim\(\)\.toLowerCase\(\);/);
  assert.match(push, /targetSet\.has\(em\)/);
});

test('5b. adminOps: telemetria PM2 dedupa por processo, não por nome (2º worker do cluster aparece)', () => {
  assert.doesNotMatch(adminOps, /seen\.has\(app\.name\)/);
  assert.match(adminOps, /`\$\{app\.name\}:pid:\$\{app\.pid\}`/);
  assert.match(adminOps, /pmId: typeof app\.pm_id === "number" \? app\.pm_id : null/);
  assert.match(adminOps, /pid: typeof app\.pid === "number" \? app\.pid : null/);
});

test('5c. adminOps: host da VPS só via env, sem fallback embutido, com erro claro sem env', () => {
  assert.doesNotMatch(adminOps, /ORACLE_VPS_HOST = process\.env\.ORACLE_VPS_HOST \|\| "\d+\.\d+\.\d+\.\d+"/,
    'nenhum endereço embutido como fallback');
  assert.match(adminOps, /const ORACLE_VPS_HOST = process\.env\.ORACLE_VPS_HOST \|\| "";/);
  assert.match(adminOps, /if \(!ORACLE_VPS_HOST\) \{\s*\n\s*return reject\(new Error\("ORACLE_VPS_HOST não configurado/);
});

// ---------------------------------------------------------------- 6
test('6a. server: subtitlesRouter depois de trust proxy/helmet/globalLimiter e antes do dispatch /api', () => {
  const idx = (re) => {
    const m = server.match(re);
    assert.ok(m, `padrão ausente: ${re}`);
    return m.index;
  };
  const trustProxy = idx(/app\.set\('trust proxy', 1\)/);
  const helmet = idx(/req\.path\.startsWith\("\/api\/"\) \? playerHelmet/);
  const globalLimiter = idx(/app\.use\(globalLimiter\)/);
  const subtitles = idx(/app\.use\(subtitlesRouter\)/);
  const apiDispatch = idx(/app\.use\("\/api", \(req, res, next\)/);
  assert.equal((server.match(/app\.use\(subtitlesRouter\)/g) || []).length, 1, 'montagem única');
  assert.ok(trustProxy < subtitles, 'limiters do router chaveiam pelo IP real do cliente');
  assert.ok(helmet < subtitles, 'headers de segurança valem p/ subtitles/subtitle-file/voice-stt');
  assert.ok(globalLimiter < subtitles, 'teto global vale p/ as 3 rotas');
  assert.ok(subtitles < apiDispatch,
    'antes do apiLimiter de 150/min (subtitle-file/STT têm limiters próprios calibrados)');
});

test('6b. server: Ajax externo com scraperLimiter na rota, sem contar 2x via scrapingPrefixes', () => {
  assert.match(server, /app\.get\(\["\/inc\/Ajax\.php", "\/api\/playerflix-ajax"\], scraperLimiter,/);
  const prefixes = sliceBetween(server, 'const scrapingPrefixes = [', '];');
  assert.doesNotMatch(prefixes, /playerflix-ajax/, 'prefixo + rota contaria 2x no mesmo balde');
});

test('6c. server: uncaughtException encerra gracioso p/ PM2 recriar; unhandledRejection segue só log', () => {
  const fatal = sliceBetween(server, 'process.on("uncaughtException"', 'app.get("/api/health"');
  assert.doesNotMatch(fatal, /Suppressed/);
  assert.match(fatal, /httpServerRef\.close\(\(\) => process\.exit\(1\)\)/);
  assert.match(fatal, /closeIdleConnections/);
  assert.match(fatal, /setTimeout\(\(\) => process\.exit\(1\), 15000\)/, 'teto de drenagem');
  assert.match(server, /httpServerRef = server;/, 'ref do servidor é registrada no listen');
  const rejection = sliceBetween(server, 'process.on("unhandledRejection"', 'process.on("uncaughtException"');
  assert.doesNotMatch(rejection, /process\.exit/, 'rejeição de background recuperável não derruba o worker');
});
