// Frisco King S23 pós-v184: fetch do WebView segue morrendo em rede
// na sonda. Reserva XHR (pilha distinta) + diagnóstico com estado do
// preparo + telemetria também no close (finish não dispara em reset).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('xhr: reserva só em erro de rede, com Range e headers', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /fetchDownloadRangeViaXhr/);
  assert.match(svc, /new XMLHttpRequest\(\)/);
  assert.match(svc, /setRequestHeader\("Range", input\.range\)/);
  assert.match(svc, /const viaXhr = await fetchDownloadRangeViaXhr\(input\)/);
  assert.match(svc, /if \(viaXhr\) return viaXhr;/);
});

test('diagnóstico: estado do preparo no card', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /const prepareState = await prepareDownloadCopy/);
  assert.match(svc, /prepareState: input\.prepareState/);
  assert.doesNotMatch(svc, /let lastPrepareState/);
  assert.match(svc, /prep:\$\{\(err as any\)\.prepareState\}/);
});

test('telemetria: close cobre reset do aparelho; prepare-auth logado', () => {
  const server = read('server.ts');
  assert.match(server, /res\.on\("close", \(\) => logOnce\(true\)\)/);
  assert.match(server, /-closed/);
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /prepare-auth-failed/);
});
