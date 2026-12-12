/**
 * GET /api/catalog-season — lista de episódios por temporada a partir do
 * catálogo (numeração da fonte é autoritativa quando o TMDB agrupa diferente,
 * ex.: Black Clover). Hermético: sem ENCONTREI_COOKIE, a rota responde do
 * snapshot local; nenhum acesso à rede externa.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
let server;
let baseUrl;
const savedCookie = process.env.ENCONTREI_COOKIE;

before(async () => {
  delete process.env.ENCONTREI_COOKIE;
  const output = await esbuild.build({
    stdin: {
      contents: `export { default } from './server/routes/encontreiLookup';`,
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-catalog-season.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);

  const app = express();
  app.use(compiled.exports.default);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (savedCookie === undefined) delete process.env.ENCONTREI_COOKIE;
  else process.env.ENCONTREI_COOKIE = savedCookie;
  if (server) await new Promise((resolve) => server.close(resolve));
});

test('catalog-season: parâmetros inválidos retornam 400', async () => {
  for (const qs of [
    '',
    '?tmdb_id=abc&season=1',
    '?tmdb_id=0&season=1',
    '?tmdb_id=-5&season=1',
    '?tmdb_id=123&season=0',
    '?tmdb_id=123&season=1000',
    '?tmdb_id=123&season=1.5',
    '?season=1',
    '?tmdb_id=123',
  ]) {
    const res = await fetch(`${baseUrl}/api/catalog-season${qs}`);
    assert.equal(res.status, 400, `qs=${qs || '(vazia)'} deve ser 400`);
    const body = await res.json();
    assert.ok(body.error, 'corpo deve trazer error');
  }
});

test('catalog-season: título desconhecido retorna lista vazia do snapshot, sem inventar episódios', async () => {
  const res = await fetch(`${baseUrl}/api/catalog-season?tmdb_id=999999999&season=1`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  const body = await res.json();
  assert.equal(body.season, 1);
  assert.deepEqual(body.episodes, []);
  assert.equal(body.source, 'snapshot');
});

test('catalog-season: episódios retornados são inteiros únicos e ordenados', async () => {
  // Black Clover (73223): caso real que motivou a rota. O snapshot local pode
  // ou não conter a série no ambiente de teste — o contrato é o formato.
  const res = await fetch(`${baseUrl}/api/catalog-season?tmdb_id=73223&season=2`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.season, 2);
  assert.ok(Array.isArray(body.episodes));
  for (const ep of body.episodes) {
    assert.ok(Number.isInteger(ep) && ep > 0, `episódio inválido: ${ep}`);
  }
  assert.deepEqual(body.episodes, [...new Set(body.episodes)].sort((a, b) => a - b));
  assert.ok(['snapshot', 'encontrei-live'].includes(body.source));
});
