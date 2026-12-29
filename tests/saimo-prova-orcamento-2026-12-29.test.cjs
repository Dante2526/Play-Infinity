const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const health = fs.readFileSync(path.join(root, 'server/services/playbackHealth.ts'), 'utf8');
const admin = fs.readFileSync(path.join(root, 'server/routes/adminOps.ts'), 'utf8');
const saimo = fs.readFileSync(path.join(root, 'server/routes/saimoRoutes.ts'), 'utf8');

test('orçamento da sonda Saimo cobre o deadline de seleção de 12s', () => {
  assert.match(saimo, /SAIMO_SELECTION_DEADLINE_MS = 12000/);
  const m = health.match(/case 'srv_saimo_hls':[\s\S]*?return (\d+);/);
  assert.ok(m && Number(m[1]) > 12000, 'sonda não pode cortar antes da seleção terminar');
});

test('título de prova do Saimo é Duna verificada, 278 de reserva', () => {
  assert.match(admin, /proofLabel: "Duna: Parte Dois"/);
  assert.match(admin, /fallbacks: \[[\s\S]*?Um Sonho de Liberdade/);
});
