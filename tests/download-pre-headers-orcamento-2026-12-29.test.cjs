// Frisco King S23 2026-12-29: sonda nascia "conexão interrompida"
// em 0% mesmo com cópias vivas (curl quente 15/15 em ~1,2s).
// Pré-headers sem orçamento total: pool 8s + headers MixDrop 60s /
// StreamTape 30s + peek StreamTape 45s (idle de corpo) + renovação
// passava dos 60s do nginx (proxy_read_timeout padrão) e do cliente
// em título frio/VPS saturada -> reset sem status antes do 1º byte.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('orçamento pré-headers do download soma < 60s nas rotas', () => {
  const mix = read('server/routes/mixdrop.ts');
  const tape = read('server/routes/streamtapeRoutes.ts');
  const proxy = read('server/services/streamtapeMediaProxy.ts');
  // MixDrop: headers 15s (não 60s), peek 8s, pool com corrida de 8s.
  assert.match(mix, /headersTimer = setTimeout\(\(\) => controller\.abort\(\), 15000\)/);
  assert.doesNotMatch(mix, /controller\.abort\(\), 60000/);
  assert.match(mix, /reject\(new Error\("peek timeout"\)\);\n\s+\}, 8000\)/);
  assert.match(mix, /setTimeout\(\(\) => resolve\(null\), 8000\)/);
  // StreamTape: headers 15s, peek separado do idle (8s ≠ 45s), pool 8s.
  assert.match(tape, /headerTimeoutMs: 15000/);
  assert.match(tape, /peekTimeoutMs: 8000/);
  assert.match(tape, /setTimeout\(\(\) => resolve\(null\), 8000\)/);
  assert.match(proxy, /options\.peekTimeoutMs \?\? timeoutMs/);
  // Idle de corpo segue 45s (não confundir com peek).
  assert.match(tape, /timeoutMs: 45000/);
});

test('Detalhe do card cabe sem truncar a causa', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /DownloadNetworkError" \? "rede"/);
  assert.match(svc, /tent\. \$\{attempt \+ 1\}/);
  assert.doesNotMatch(svc, /· tentativa \$\{attempt \+ 1\}/);
});
