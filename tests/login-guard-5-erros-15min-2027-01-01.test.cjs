// Limite de login (pedido do dono 2027-01-01): 5 erros -> 15 min.
// Executa a lógica pura de verdade + guardas de fiação cliente/servidor.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const coreSrc = read('server/services/loginGuardCore.ts')
  .replace(/export const/g, 'const')
  .replace(/export function/g, 'function');
const core = new Function(
  coreSrc + '; return { LOGIN_GUARD_MAX_FAILURES, LOGIN_GUARD_BLOCK_MS, guardDecision, guardRegisterFailure, guardMessage };',
)();

test('5o erro bloqueia por 15 minutos; 4 erros ainda deixam tentar', () => {
  const t0 = 1_000_000;
  let state = null;
  for (let i = 1; i <= 4; i++) {
    state = core.guardRegisterFailure(state, t0 + i * 1000);
    const d = core.guardDecision(state, t0 + i * 1000);
    assert.equal(d.blocked, false);
    assert.equal(d.remaining, 5 - i);
  }
  state = core.guardRegisterFailure(state, t0 + 5000);
  const blocked = core.guardDecision(state, t0 + 5000);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.retryAfterSec, 900);
  assert.match(core.guardMessage(blocked.retryAfterSec), /15 minutos/);
  // 14 min depois ainda bloqueado; 15 min depois libera.
  assert.equal(core.guardDecision(state, t0 + 5000 + 14 * 60 * 1000).blocked, true);
  assert.equal(core.guardDecision(state, t0 + 5000 + 15 * 60 * 1000).blocked, false);
});

test('erro durante o bloqueio nao estende a espera', () => {
  const t0 = 2_000_000;
  let state = null;
  for (let i = 0; i < 5; i++) state = core.guardRegisterFailure(state, t0);
  const again = core.guardRegisterFailure(state, t0 + 10 * 60 * 1000);
  assert.equal(again.blockedUntil, state.blockedUntil);
});

test('janela velha zera: erro isolado antigo nao soma pra sempre', () => {
  const t0 = 3_000_000;
  let state = core.guardRegisterFailure(null, t0);
  state = core.guardRegisterFailure(state, t0 + 16 * 60 * 1000);
  assert.equal(state.count, 1);
  assert.equal(core.guardDecision(state, t0 + 16 * 60 * 1000).remaining, 4);
});

test('servidor: contador conta+IP e IP, Firestore compartilhado, 429 com Retry-After', () => {
  const route = read('server/routes/authGuardRoutes.ts');
  assert.match(route, /pair:\$\{email\}\|\$\{ip\}/);
  assert.match(route, /LOGIN_GUARD_IP_MAX_FAILURES/);
  assert.match(route, /runTransaction/);
  assert.match(route, /collection\("loginGuard"\)/);
  assert.match(route, /status\(429\)/);
  assert.match(route, /Retry-After/);
  // Sucesso zera só o par conta+IP.
  assert.match(route, /outcome === "success"[\s\S]*mutate\(pair\.id, \(\) => null\)/);
  // Senha nunca passa pelo servidor.
  assert.doesNotMatch(route, /password/i);
  const server = read('server.ts');
  assert.match(server, /app\.use\(authGuardRouter\)/);
});

test('clientes: login, recuperacao e painel ADM passam pela guarda; fail-open', () => {
  const auth = read('src/components/AuthModal.tsx');
  assert.match(auth, /checkLoginGuard\(email, "login"\)/);
  assert.match(auth, /reportLoginGuard\(email, "failure", "login"\)/);
  assert.match(auth, /reportLoginGuard\(email, "success", "login"\)/);
  assert.match(auth, /checkLoginGuard\(email, "reset"\)/);
  assert.match(auth, /reportLoginGuard\(email, "attempt", "reset"\)/);
  const admin = read('src/components/admin/AdminLogin.tsx');
  assert.match(admin, /checkLoginGuard\(email, "login"\)/);
  assert.match(admin, /reportLoginGuard\(email, "failure", "login"\)/);
  const client = read('src/services/loginGuardClient.ts');
  // Só 429 explícito barra; erro de rede nosso não tranca o cliente.
  assert.match(client, /resp\.status === 429/);
  assert.match(client, /catch \{\s+return \{ blocked: false \};/);
});
