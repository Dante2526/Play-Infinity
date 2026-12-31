const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

function allowedKeys(rules, fnName) {
  const start = rules.indexOf(`function ${fnName}()`);
  assert.ok(start >= 0, fnName);
  const block = rules.slice(start, rules.indexOf('let affectedKeys', start) > 0
    ? rules.indexOf('let affectedKeys', start)
    : rules.indexOf('let keysOk', start));
  return new Set([...block.matchAll(/"([A-Za-z]+)"/g)].map(m => m[1]));
}

test('round7b: every signup field is allowed by isSafeCreate', () => {
  const rules = read('firestore.rules');
  const auth = read('src/components/AuthModal.tsx');
  const allowed = allowedKeys(rules, 'isSafeCreate');
  const setDocBlock = auth.slice(auth.indexOf('await setDoc(doc(db, "usuarios"'));
  const keys = [...setDocBlock.slice(0, setDocBlock.indexOf('}, { merge: true })'))
    .matchAll(/^\s{14}(\w+):/gm)].map(m => m[1]);
  assert.ok(keys.includes('referralCode') && keys.includes('acquisitionSource'));
  for (const key of keys) assert.ok(allowed.has(key), `isSafeCreate missing ${key}`);
  // acquisitionSource null (sem canal) não pode negar o cadastro.
  assert.match(rules, /acquisitionSource == null/);
  assert.match(rules, /referralStatus == "registered"/);
});

test('round7b: real client writes are allowed by isSafeUpdate with caps', () => {
  const rules = read('firestore.rules');
  const allowed = allowedKeys(rules, 'isSafeUpdate');
  for (const key of ['devices', 'fcmTokens', 'fcmToken', 'fcmTokenUpdatedAt',
    'notifPermission', 'notifDecidedAt', 'notifPermissionUpdatedAt',
    'notifPromptCount', 'readNotifications', 'referralCode']) {
    assert.ok(allowed.has(key), `isSafeUpdate missing ${key}`);
  }
  // Código de indicação não pode ser trocado depois de gravado.
  assert.match(rules, /resource\.data\.referralCode == request\.resource\.data\.referralCode/);
  // Preço/plano continuam fora do alcance do cliente.
  for (const key of ['plano', 'valorMensalidade', 'valor', 'dataExpiracao', 'tipoAcesso', 'trialUsado']) {
    assert.ok(!allowed.has(key), `isSafeUpdate must not allow ${key}`);
  }
});

test('round7b: password recovery exists and does not enumerate accounts', () => {
  const auth = read('src/components/AuthModal.tsx');
  assert.match(auth, /sendPasswordResetEmail\(auth, email\.trim\(\)\)/);
  assert.match(auth, /Esqueci minha senha/);
  assert.match(auth, /auth\/user-not-found"\) \{\s*\n\s*\/\/ Mesma resposta de sucesso/);
});

test('round7b: failed signup doc rolls back the Auth account; login read error keeps session', () => {
  const auth = read('src/components/AuthModal.tsx');
  assert.match(auth, /await deleteUser\(userCred\.user\)/);
  // Conta removida de verdade (exists()=false nos três docs) desloga e barra.
  assert.match(auth, /if \(!userSnap\.exists\(\)\) \{\s*\n\s*await signOut\(auth\);[\s\S]{0,220}desativada ou removida/);
  // Erro de leitura (quota/offline/transitório) NÃO desloga: sessão mantida.
  const loginCatch = auth.slice(auth.indexOf('} catch (docErr: any) {'));
  assert.doesNotMatch(loginCatch.slice(0, 900), /signOut\(auth\)/);
  assert.match(loginCatch.slice(0, 900), /sessão mantida/);
});

test('round7b: trial is transactional, legacy-aware and blocked for premium', () => {
  const ops = read('server/routes/userOps.ts');
  assert.match(ops, /runTransaction/);
  for (const field of ['trialUsado', 'trialUntil', 'testeExpiracao', 'testarAte', 'trialActivatedAt']) {
    assert.ok(ops.includes(field), field);
  }
  assert.match(ops, /Assinatura já está ativa/);
  assert.match(ops, /Conta não encontrada/);
});

test('round7b: paywall handles reused/upgraded subscription without PIX QR', () => {
  const paywall = read('src/components/PaywallModal.tsx');
  assert.match(paywall, /data\.alreadyActive \|\| data\.upgraded/);
  const payments = read('server/routes/payments.ts');
  assert.match(payments, /status=PENDING/);
  assert.match(payments, /PAYMENT_CHARGEBACK_REQUESTED/);
  // E-mail da cobrança é SÓ o claim do token verificado: nem fallback
  // pro body editável (pendurava a assinatura no cliente de outra pessoa).
  assert.match(payments, /const email = userEmail;/);
  assert.doesNotMatch(payments, /req\.body\.email/);
});
