/**
 * Relato 2026-12-30: verificando/deploy, caía na tela de login e
 * apertar Entrar voltava. Null de boot antes de authStateReady é
 * transitório (useSubscription já tratava; App/AdminPage não),
 * erro de leitura no login não prova conta removida, revogação
 * exige ausência nos três docs e AdminLogin não derruba a sessão
 * principal ao recusar conta sem privilégio.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function loadGate() {
  const output = await esbuild.build({
    stdin: {
      contents: "export * from './src/utils/authBootGate';",
      resolveDir: root, loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-auth-boot-gate.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('null de boot de quem estava logado espera authStateReady', async () => {
  const { shouldDeferBootNull, authBootTimeoutMs } = await loadGate();
  assert.equal(shouldDeferBootNull({ userUid: null, previousUid: null, wasLoggedIn: true, authReadySettled: false }), true);
  // Logout real nunca é adiado; boot sem login prévio idem.
  assert.equal(shouldDeferBootNull({ userUid: null, previousUid: 'uid-a', wasLoggedIn: true, authReadySettled: false }), false);
  assert.equal(shouldDeferBootNull({ userUid: null, previousUid: null, wasLoggedIn: false, authReadySettled: false }), false);
  assert.equal(shouldDeferBootNull({ userUid: null, previousUid: null, wasLoggedIn: true, authReadySettled: true }), false);
  assert.equal(shouldDeferBootNull({ userUid: 'uid-a', previousUid: null, wasLoggedIn: true, authReadySettled: false }), false);
  assert.ok(authBootTimeoutMs(true) > 8000, 'teto de boot logado maior que os 8s que mostravam login');
  assert.equal(authBootTimeoutMs(false), 3500);
});

test('revogação só com ausência nos três docs e fora de admin', async () => {
  const { shouldRevokeAccount } = await loadGate();
  const base = { primaryExists: false, legacyExists: false, adminDocExists: false, isAdmin: false };
  assert.equal(shouldRevokeAccount(base), true);
  assert.equal(shouldRevokeAccount({ ...base, primaryExists: true }), false);
  assert.equal(shouldRevokeAccount({ ...base, legacyExists: true }), false);
  assert.equal(shouldRevokeAccount({ ...base, adminDocExists: true }), false);
  assert.equal(shouldRevokeAccount({ ...base, isAdmin: true }), false);
});

test('guarda de fonte: App adia null de boot e revoga com três docs do servidor', () => {
  const app = read('src/App.tsx');
  assert.match(app, /shouldDeferBootNull\(/);
  assert.match(app, /authStateReady\(\)\.then\(settleAuthReady\)/);
  assert.match(app, /authBootTimeoutMs\(wasLoggedIn\)/);
  assert.match(app, /getDocFromServer\(doc\(db, "administradores", currentUser\.uid\)\)/);
  assert.match(app, /shouldRevokeAccount\(/);
});

test('guarda de fonte: erro de leitura no login não desloga; ausência provada sim', () => {
  const modal = read('src/components/AuthModal.tsx');
  assert.match(modal, /getDocFromServer\(doc\(db, "usuarios"/);
  assert.match(modal, /Verificação do documento inconclusiva, sessão mantida/);
  const catchBlock = modal.slice(modal.indexOf('Verificação do documento inconclusiva') - 600, modal.indexOf('Verificação do documento inconclusiva'));
  assert.doesNotMatch(catchBlock, /await signOut\(auth\)\.catch/);
});

test('guarda de fonte: AdminLogin verifica em app secundário e AdminPage espera authStateReady', () => {
  const login = read('src/components/admin/AdminLogin.tsx');
  assert.match(login, /inMemoryPersistence/);
  assert.doesNotMatch(login, /auth\.signOut\(\)/);
  const page = read('src/pages/AdminPage.tsx');
  assert.match(page, /authStateReady\(\)\.then\(settle\)/);
  assert.match(page, /if \(!user && !sawUser && !authReadySettled\) return;/);
  for (const f of ['src/components/admin/AdminCreateUserForm.tsx', 'src/components/admin/AdminEditUserModal.tsx']) {
    assert.match(read(f), /initializeAuth\(tempApp, \{ persistence: inMemoryPersistence \}\)/, f);
  }
});
