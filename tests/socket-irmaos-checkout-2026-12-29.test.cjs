// Irmãos do desencontro de socket (v1.5.180, download): socket
// global de 30s (server.setTimeout) contra espera desenhada maior.
// Checkout: chamadas Asaas sequenciais de até 15s + captura cartão
// até 60s — reset no meio do pagamento. Byse tinha restore manual
// (revisores mandaram tirar). check-season: deadline 25s colado
// nos 30s. Admin health-check: ramo Byse sequencial 30s+10s.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function routeHead(src, route, span = 900) {
  const idx = src.indexOf(`"${route}"`);
  assert.ok(idx >= 0, route);
  return src.slice(idx, idx + span);
}

test('checkout e rotas Asaas elevam socket acima da espera desenhada', () => {
  const src = read('server/routes/payments.ts');
  // Captura cartão espera até 60s sozinha; soma sequencial passa de
  // 120s no pior caso desenhado — socket 180s.
  assert.match(routeHead(src, '/api/create-subscription', 1200), /req\.socket\?\.setTimeout\(180_000\)/);
  for (const route of [
    '/api/referral/resolve',
    '/api/referral/sync',
    '/api/webhook/asaas',
    '/api/reconcile-subscription',
    '/api/cancel-subscription',
  ]) {
    assert.match(routeHead(src, route), /req\.socket\?\.setTimeout\(90_000\)/, route);
  }
  // Sem restore manual em nenhuma rota de pagamento.
  assert.doesNotMatch(src, /socket\?\.setTimeout\(30_?000\)/);
});

test('Byse sem restore manual de socket', () => {
  const src = read('server/routes/byseRoutes.ts');
  assert.doesNotMatch(src, /once\('finish'[^)]*setTimeout\(30000\)/);
  assert.doesNotMatch(src, /socket\?\.setTimeout\(30000\)/);
});

test('check-season e admin health-check com folga sobre o deadline', () => {
  assert.match(routeHead(read('server/routes/checkSeasonRoutes.ts'), '/api/check-season', 700),
    /req\.socket\?\.setTimeout\(60_000\)/);
  assert.match(routeHead(read('server/routes/adminOps.ts'), '/health-check', 700),
    /req\.socket\?\.setTimeout\(90_000\)/);
});

test('global de 30s segue; rotas curtas não elevam', () => {
  assert.match(read('server.ts'), /server\.setTimeout\(30000\)/);
  // voice-stt upstream 8s e HQ provider 12s cabem no global.
  assert.doesNotMatch(read('server/routes/subtitlesRoutes.ts'), /socket\?\.setTimeout/);
  assert.doesNotMatch(read('server/routes/hqRoutes.ts'), /socket\?\.setTimeout/);
});
