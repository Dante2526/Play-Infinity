/**
 * Frente B (2026-12-21): rules 12,99, admin verificado, webhook Asaas,
 * native-player, hardening sim/github-runs/redirect.
 * Comportamental onde dá (routers/middleware reais, fixtures só de
 * Firebase/Asaas); estrutural nas rules (sem emulador na suíte).
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const express = require('express');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const nativeFetch = global.fetch;
const savedEnv = { ...process.env };
process.env.NODE_ENV = 'test';
process.env.PROXY_SECRET = process.env.PROXY_SECRET || 'test-only-proxy-secret';

async function loadBundled(entry, plugins = []) {
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    packages: 'external', plugins,
  });
  const filename = path.join(root, 'tests', `virtual-frente-b-${Math.random().toString(36).slice(2)}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(root);
  compiled._compile(result.outputFiles[0].text, filename);
  return compiled.exports;
}

const fixturePlugin = (contentsByFilter) => ({
  name: 'frente-b-fixtures',
  setup(build) {
    for (const [filter] of contentsByFilter) {
      build.onResolve({ filter }, (args) => ({ path: args.path, namespace: 'frente-b-fixture' }));
    }
    build.onLoad({ filter: /.*/, namespace: 'frente-b-fixture' }, (args) => {
      const hit = contentsByFilter.find(([filter]) => filter.test(args.path));
      return { loader: 'js', contents: hit ? hit[1] : 'export {};' };
    });
  },
});

let server, base, payments, requireAdminAuth, restoreModuleLoad;

before(async () => {
  // requireAdminAuth real; só firebase-admin (verifyIdToken) e
  // firebaseAdmin são fixtures. O payload do token fake carrega
  // email/email_verified/admin p/ a verdade da tabela abaixo.
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'firebase-admin') {
      return { app: () => ({}), initializeApp: () => ({}) };
    }
    if (request === 'firebase-admin/auth') {
      return {
        getAuth: () => ({
          verifyIdToken: async (token) => {
            const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
            return { uid: 'uid-test', ...payload };
          },
        }),
      };
    }
    return originalLoad.call(this, request, ...rest);
  };
  // Patch fica até o after(): getFirebaseAuth() é lazy (1ª chamada).
  restoreModuleLoad = () => { Module._load = originalLoad; };
  const authModule = await loadBundled('server/middlewares/requireAdminAuth.ts', [
    fixturePlugin([[/firebaseAdmin$/, 'export const getAdminDb = () => null;']]),
  ]);
  requireAdminAuth = authModule.requireAdminAuth;

  payments = await loadBundled('server/routes/payments.ts', [
    fixturePlugin([
      [/firebaseAdmin$/, 'export const getAdminDb = () => null;'],
      [/requireAdminAuth$/, 'export const verifyFirebaseUserToken = async () => null;'],
    ]),
  ]);
  const nativePlayer = (await loadBundled('server/routes/nativePlayerRoutes.ts')).default;
  const anidigital = (await loadBundled('server/routes/anidigitalRoutes.ts')).anidigitalRouter;

  const app = express();
  app.use(express.json());
  app.use(payments.default);
  app.use(nativePlayer);
  app.use(anidigital);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (restoreModuleLoad) restoreModuleLoad();
  global.fetch = nativeFetch;
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  await new Promise((resolve) => server.close(resolve));
});

const fakeToken = (payload) =>
  `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;

async function adminGate(payload) {
  let status = 200;
  const req = {
    header: (name) => (name.toLowerCase() === 'authorization' ? `Bearer ${fakeToken(payload)}` : undefined),
  };
  const res = {
    status(code) { status = code; return this; },
    json() { return this; },
  };
  let nextCalled = false;
  await requireAdminAuth(req, res, () => { nextCalled = true; });
  return { status, nextCalled };
}

// --- (9) firestore.rules: tarifa do cadastro -------------------------------

test('rules: isSafeCreate aceita 12.99/12,99 (AuthModal) e 13/13,00, sem misturar', () => {
  const rules = read('firestore.rules');
  const auth = read('src/components/AuthModal.tsx');
  assert.match(auth, /valorMensalidade: 12\.99/);
  assert.match(auth, /valor: "12,99"/);
  const priceBlock = rules.slice(rules.indexOf('let priceOk'), rules.indexOf('let sourceOk'));
  assert.match(priceBlock, /get\("valorMensalidade", 12\.99\) == 12\.99/);
  assert.match(priceBlock, /get\("valor", "12,99"\) == "12,99"/);
  assert.match(priceBlock, /get\("valorMensalidade", 13\) == 13/);
  assert.match(priceBlock, /get\("valor", "13,00"\) == "13,00"/);
  // system_settings e cofre preservados.
  assert.match(rules, /match \/system_settings\/\{docId\} \{\s*allow read: if request\.auth != null;\s*allow write: if isAdmin\(\);/);
  assert.match(rules, /match \/credenciais\/\{userId\} \{\s*allow read, write: if false;/);
});

// --- (S5) admin verificado --------------------------------------------------

test('rules: isAdmin exige email_verified inclusive p/ master', () => {
  const rules = read('firestore.rules');
  const block = rules.slice(rules.indexOf('function isAdmin()'), rules.indexOf('match /administradores'));
  assert.match(block, /request\.auth\.token\.email_verified == true\s*&& \(/);
  assert.ok(block.indexOf('email_verified') < block.indexOf('naylanmoreira350'),
    'verificado vem antes da lista master');
});

test('requireAdminAuth: master/claim sem e-mail verificado = 403; verificado passa', async () => {
  const master = 'naylanmoreira350@gmail.com';
  assert.deepEqual(await adminGate({ email: master, email_verified: false }),
    { status: 403, nextCalled: false });
  assert.deepEqual(await adminGate({ email: master }),
    { status: 403, nextCalled: false }, 'sem claim de verificação também fecha');
  assert.deepEqual(await adminGate({ email: master, email_verified: true }),
    { status: 200, nextCalled: true });
  assert.deepEqual(await adminGate({ email: 'outro@example.com', email_verified: false, admin: true }),
    { status: 403, nextCalled: false });
  assert.deepEqual(await adminGate({ email: 'outro@example.com', email_verified: true, admin: true }),
    { status: 200, nextCalled: true });
  assert.deepEqual(await adminGate({ email: 'cliente@example.com', email_verified: true }),
    { status: 403, nextCalled: false });
});

test('serverBlocks: já exigia verificado antes da allowlist (precedente mantido)', () => {
  const src = read('server/routes/serverBlocks.ts');
  const gate = src.indexOf('!verifiedUser?.uid || !verifiedUser.emailVerified');
  assert.ok(gate > 0 && gate < src.indexOf('adminEmails.includes(userEmail)'));
  // Precedente downloadAccess/lease: admin só verificado.
  assert.match(read('server/services/downloadAccess.ts'),
    /emailVerified === true && isAdminEmail\(email\)/);
});

// --- (S6) webhook + reconcile ----------------------------------------------

test('webhook Asaas: produção sem token = 503; fora de produção segue p/ validação', async () => {
  const post = () => nativeFetch(`${base}/api/webhook/asaas`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  });
  delete process.env.ASAAS_WEBHOOK_TOKEN;
  process.env.NODE_ENV = 'production';
  try {
    assert.equal((await post()).status, 503);
    process.env.ASAAS_WEBHOOK_TOKEN = '   ';
    assert.equal((await post()).status, 503, 'token só de espaços = sem token');
  } finally {
    process.env.NODE_ENV = 'test';
    delete process.env.ASAAS_WEBHOOK_TOKEN;
  }
  // Sem token fora de produção: payload inválido = 400 (não 503).
  assert.equal((await post()).status, 400);
});

test('reconcile: force respeita piso de 5s; automático mantém 20s', () => {
  const { reconcileThrottled, RECONCILE_FORCE_MIN_COOLDOWN_MS } = payments;
  assert.equal(RECONCILE_FORCE_MIN_COOLDOWN_MS, 5000);
  assert.equal(reconcileThrottled(10_000, 5_001, true), true);
  assert.equal(reconcileThrottled(10_000, 5_000, true), false);
  assert.equal(reconcileThrottled(10_000, 0, true), false, 'primeira chamada nunca throttla');
  assert.equal(reconcileThrottled(30_000, 10_001, false), true);
  assert.equal(reconcileThrottled(30_000, 10_000, false), false);
});

// --- (S7) native-player ------------------------------------------------------

test('native-player: allowlist toca com CSP; blacklist/fora/privado/http-prod recusam', async () => {
  const get = (url) => nativeFetch(`${base}/api/native-player?url=${encodeURIComponent(url)}`);

  const ok = await get('https://tapecontent.net/stream/v.mp4');
  assert.equal(ok.status, 200);
  const csp = ok.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /media-src[^;]*https:\/\/tapecontent\.net/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.doesNotMatch(csp, /media-src[^;]*\bhttps:(\s|;|$)/, 'media-src não é https: aberto');
  assert.doesNotMatch(csp, /superflix|videasy|vidlink|autoembed/, 'banido fora da CSP');
  await ok.text();

  // Blacklist vence allowlist legada.
  assert.equal((await get('https://superflixapi.top/v.mp4')).status, 403);
  assert.equal((await get('https://videasy.to/v.mp4')).status, 403);
  // Fora da allowlist / privado / credencial / esquema.
  assert.equal((await get('https://cdn-desconhecido.example.com/v.mp4')).status, 403);
  assert.equal((await get('https://127.0.0.1/v.mp4')).status, 403);
  assert.equal((await get('https://user:pass@tapecontent.net/v.mp4')).status, 400);
  assert.equal((await get('javascript:alert(1)')).status, 400);

  process.env.NODE_ENV = 'production';
  try {
    assert.equal((await get('http://tapecontent.net/v.mp4')).status, 400);
  } finally {
    process.env.NODE_ENV = 'test';
  }
});

// --- (S8) hardening ----------------------------------------------------------

test('/sim/anidigital: fora de dev = 404 mesmo p/ arquivo do harness', async () => {
  process.env.NODE_ENV = 'production';
  try {
    const page = await nativeFetch(`${base}/sim/anidigital`);
    assert.equal(page.status, 404);
    assert.equal(await page.text(), 'Not found');
    const file = await nativeFetch(`${base}/sim/anidigital/index.js`);
    assert.equal(file.status, 404);
    assert.equal(await file.text(), 'Not found');
  } finally {
    process.env.NODE_ENV = 'development';
  }
  // Em dev a rota existe (404 só por harness não construído, outra msg).
  const dev = await nativeFetch(`${base}/sim/anidigital`);
  assert.notEqual(await dev.text(), 'Not found');
  process.env.NODE_ENV = 'test';
});

test('github-runs: token só do ambiente, nunca da query', () => {
  const src = read('server/routes/adminOps.ts');
  const block = src.slice(src.indexOf('"/github-runs"'), src.indexOf('"/github-runs"') + 600);
  assert.doesNotMatch(block, /req\.query\.token/);
  assert.match(block, /process\.env\.GITHUB_TOKEN/);
  // Cliente nunca mandou token na query (só repo).
  assert.doesNotMatch(read('src/components/AdminDeployMonitor.tsx'), /params\.set\("token"/);
});

test('server.ts: redirect canônico colapsa // inicial (sem open redirect)', () => {
  const src = read('server.ts');
  assert.match(src, /replace\(\/\^\[\/\\\\\]\{2,\}\/, '\/'\)/);
  const collapse = (u) => u.replace(/^[/\\]{2,}/, '/');
  assert.equal(`https://play-infinity.stream${collapse('//evil.example/x')}`,
    'https://play-infinity.stream/evil.example/x');
  assert.equal(collapse('/\\evil.example'), '/evil.example');
  assert.equal(collapse('/filme/1'), '/filme/1');
});
