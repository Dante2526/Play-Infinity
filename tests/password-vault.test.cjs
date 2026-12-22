const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const esbuild = require('esbuild');

// Cofre de senhas: cripto real (AES-256-GCM), Firestore e auth mockados.
// Nenhuma senha real: só valores sintéticos de teste.
const DELETE = Symbol('delete');
let server, base, documents, vault;

function applySet(documentPath, data, options) {
  const previous = options?.merge ? { ...(documents.get(documentPath) || {}) } : {};
  for (const [k, v] of Object.entries(data)) {
    if (v === DELETE) delete previous[k];
    else previous[k] = structuredClone(v);
  }
  documents.set(documentPath, previous);
}
function ref(documentPath) {
  return {
    path: documentPath,
    get: async () => {
      const data = documents.get(documentPath);
      return { exists: data !== undefined, id: documentPath.split('/').at(-1), data: () => data && structuredClone(data), ref: ref(documentPath) };
    },
    set: async (data, options) => applySet(documentPath, data, options),
  };
}
const db = {
  collection: (name) => ({
    doc: (id) => ref(`${name}/${id}`),
    get: async () => ({
      docs: [...documents.entries()]
        .filter(([p]) => p.startsWith(`${name}/`) && p.split('/').length === 2)
        .map(([p, data]) => ({ id: p.split('/').at(-1), data: () => structuredClone(data), ref: ref(p) })),
    }),
  }),
};

before(async () => {
  const root = path.resolve(__dirname, '..');
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ['server/routes/passwordVaultRoutes.ts', 'server/services/passwordVault.ts'],
    bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external',
    outdir: 'virtual-vault',
    plugins: [{ name: 'vault-fixtures', setup(build) {
      build.onResolve({ filter: /firebaseAdmin|requireAdminAuth/ }, args => ({ path: args.path, namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({
        loader: 'js',
        contents: args.path.includes('firebaseAdmin')
          ? 'export const getAdminDb = () => globalThis.__vaultTestDb; export const getAdminFieldValue = () => ({ delete: () => globalThis.__vaultDelete });'
          : 'export const verifyFirebaseUserToken = async token => token === "user-token" ? {uid:"cliente-1",email:"c@example.invalid"} : null;',
      }));
    } }],
  });
  globalThis.__vaultTestDb = db;
  globalThis.__vaultDelete = DELETE;
  const load = (suffix) => {
    const file = result.outputFiles.find(f => f.path.endsWith(suffix));
    const filename = path.join(root, 'tests', `virtual-${suffix}`);
    const compiled = new Module(filename, module);
    compiled.filename = filename;
    compiled.paths = module.paths;
    compiled._compile(file.text, filename);
    return compiled.exports;
  };
  vault = load('passwordVault.js');
  const routes = load('passwordVaultRoutes.js');
  const app = express();
  app.use(express.json());
  app.use(routes.passwordVaultRouter);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  documents = new Map();
  process.env.PASSWORD_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
});

after(async () => {
  delete process.env.PASSWORD_ENCRYPTION_KEY;
  await new Promise(resolve => server.close(resolve));
});

test('round-trip AES-256-GCM com IV diferente a cada registro', () => {
  const a = vault.encryptPassword('senha-sintetica-1');
  const b = vault.encryptPassword('senha-sintetica-1');
  assert.match(a, /^enc:v1:/);
  assert.notEqual(a, b);
  assert.equal(vault.decryptPassword(a), 'senha-sintetica-1');
  assert.equal(vault.decryptPassword(b), 'senha-sintetica-1');
  assert.ok(!a.includes('senha-sintetica'));
});

test('adulteração e chave errada falham, nunca devolvem lixo', () => {
  const enc = vault.encryptPassword('senha-sintetica-2');
  // Adultera de verdade: troca o penúltimo caractere por um diferente
  // dele mesmo. (A versão anterior escolhia pelo último caractere e
  // em ~1/64 das vezes gerava a string idêntica — flake no gate.)
  const tampered = enc.slice(0, -2) + (enc.at(-2) === 'A' ? 'B' : 'A') + enc.slice(-1);
  assert.notEqual(tampered, enc);
  assert.throws(() => vault.decryptPassword(tampered));
  process.env.PASSWORD_ENCRYPTION_KEY = crypto.randomBytes(32).toString('base64');
  assert.throws(() => vault.decryptPassword(enc));
});

test('sem chave: não grava nada, nem texto puro', async () => {
  delete process.env.PASSWORD_ENCRYPTION_KEY;
  assert.throws(() => vault.encryptPassword('x123456'), /PASSWORD_ENCRYPTION_KEY/);
  const res = await fetch(`${base}/api/credencial/senha`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-token' },
    body: JSON.stringify({ senha: 'senha-sintetica-3' }),
  });
  assert.equal(res.status, 503);
  assert.equal(documents.size, 0);
});

test('cliente registra só a própria senha; sem token é recusado', async () => {
  const noToken = await fetch(`${base}/api/credencial/senha`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ senha: 'senha-sintetica-4' }),
  });
  assert.equal(noToken.status, 401);

  documents.set('usuarios/cliente-1', { nome: 'Teste', senha: 'legado-puro' });
  const res = await fetch(`${base}/api/credencial/senha`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-token' },
    body: JSON.stringify({ senha: 'senha-sintetica-4', uid: 'outro-cliente' }),
  });
  assert.equal(res.status, 200);
  const stored = documents.get('credenciais/cliente-1');
  assert.match(stored.senha, /^enc:v1:/);
  assert.equal(documents.has('credenciais/outro-cliente'), false);
  // resíduo legado apagado do documento que o cliente lê
  assert.equal('senha' in documents.get('usuarios/cliente-1'), false);
});

test('migração do legado é idempotente e limpa os campos puros', async () => {
  documents.set('usuarios/a', { nome: 'A', senha: 'legado-a1' });
  documents.set('users/b', { nome: 'B', senhaInicial: 'legado-b1' });
  documents.set('usuarios/c', { nome: 'C' });

  const first = await vault.migrateLegacyPasswords(db);
  assert.equal(first.migrated, 2);
  assert.equal(vault.decryptPassword(documents.get('credenciais/a').senha), 'legado-a1');
  assert.equal(vault.decryptPassword(documents.get('credenciais/b').senha), 'legado-b1');
  assert.equal('senha' in documents.get('usuarios/a'), false);
  assert.equal('senhaInicial' in documents.get('users/b'), false);

  const second = await vault.migrateLegacyPasswords(db);
  assert.equal(second.migrated, 0);
  assert.equal(second.cleaned, 0);
});

test('migração sem chave não toca no legado', async () => {
  documents.set('usuarios/a', { senha: 'legado-a1' });
  delete process.env.PASSWORD_ENCRYPTION_KEY;
  const result = await vault.migrateLegacyPasswords(db);
  assert.equal(result.skippedNoKey, true);
  assert.equal(documents.get('usuarios/a').senha, 'legado-a1');
  assert.equal(documents.has('credenciais/a'), false);
});

test('admin lê descriptografado; registro adulterado vira erro só dele', async () => {
  documents.set('credenciais/ok', { senha: vault.encryptPassword('senha-sintetica-5') });
  const enc = vault.encryptPassword('senha-sintetica-6');
  documents.set('credenciais/ruim', { senha: (enc.slice(0, 10) + (enc[10] === 'A' ? 'B' : 'A') + enc.slice(11)) });

  const res = await fetch(`${base}/api/admin/credenciais`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.passwords.ok, 'senha-sintetica-5');
  assert.equal(data.passwords.ruim, undefined);
  assert.match(data.errors.ruim, /descriptografar/);
});

test('guardas: cliente não grava senha no documento nem lê o cofre', async () => {
  const fs = require('node:fs');
  const root = path.resolve(__dirname, '..');
  for (const file of [
    'src/components/AuthModal.tsx',
    'src/pages/UserProfilePage.tsx',
    'src/components/admin/AdminCreateUserForm.tsx',
    'src/components/admin/AdminEditUserModal.tsx',
  ]) {
    const source = fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(!/senha:\s*(password|newPassword|trimmedPass)/.test(source), `${file} ainda grava senha no documento`);
    assert.ok(!/updates\.senha\s*=/.test(source), `${file} ainda grava updates.senha`);
  }
  const rules = fs.readFileSync(path.join(root, 'firestore.rules'), 'utf8');
  assert.match(rules, /match \/credenciais\/\{userId\} \{\s*allow read, write: if false;/);
});
