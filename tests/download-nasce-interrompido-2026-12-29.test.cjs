// Frisco King S01E01 (relato do dono 2026-12-29 06:28): download já
// nasce "Conexão interrompida — aguardando para retomar" em 0%.
// Rótulo exato = DownloadNetworkError (reset antes dos headers) na
// última/única cópia. Causa: server.setTimeout(30000) global destrói
// o socket ocioso aos 30s, mas o pré-headers do /api/download
// (pool+token+peek+renovação na VPS saturada) passa de 30s e o
// cliente espera headers por 60s — o servidor resetava antes.
// Rotas de download elevam o socket p/ 120s e restauram no fim.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('três rotas /api/download elevam socket sem restore manual', () => {
  for (const file of [
    'server/routes/mixdrop.ts',
    'server/routes/streamtapeRoutes.ts',
    'server/routes/saimoRoutes.ts',
  ]) {
    const src = read(file);
    // Rota GET de bytes (prepare/ticket citam o caminho antes dela).
    const idx = Math.max(src.indexOf('router.get("/api/download"'), src.indexOf('Router.get("/api/download"'));
    assert.ok(idx >= 0, file);
    const head = src.slice(idx, idx + 900);
    assert.match(head, /req\.socket\?\.setTimeout\(120_000\)/, file);
    // Restore manual sobrescreveria keepAliveTimeout e o close
    // atrasado rebaixaria requisição nova no socket reusado
    // (revisão dupla 2026-12-29): Node restaura sozinho.
    assert.doesNotMatch(head, /setTimeout\(30_000\)/, file);
  }
  // O global de 30s segue existindo (proteção geral); a exceção é
  // só da rota longa de download.
  assert.match(read('server.ts'), /server\.setTimeout\(30000\)/);
});

test('socket global curto mata pré-headers; override da rota sobrevive', async () => {
  const run = (override) => new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (override) req.socket.setTimeout(5000);
      setTimeout(() => { if (!res.destroyed) { res.writeHead(206); res.end('x'); } }, 700);
    });
    server.setTimeout(300);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const req = http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
        res.resume();
        res.on('end', () => { server.close(); resolve(res.statusCode); });
      });
      req.on('error', () => { server.close(); resolve('reset'); });
    });
  });
  assert.equal(await run(false), 'reset');
  assert.equal(await run(true), 206);
});

test('log de retomada carrega bytes e causa original', () => {
  const src = read('src/services/downloadService.ts');
  assert.match(src, /bytes=\$\{bytesNow\}/);
  assert.match(src, /causa=\$\{String\(\(err as any\)\?\.cause\?\.message/);
});
