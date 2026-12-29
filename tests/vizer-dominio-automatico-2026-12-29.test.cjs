const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const nativeFetch = global.fetch;
let api;

const listing = '<html><title>Series Online Grátis - Vizer</title>'
  + '<a href="/series/online/alpha-dublado-101/">A</a>'
  + '<a href="/series/online/beta-dublado-102/">B</a>'
  + '<a href="/filmes/online/gama-dublado-103/">G</a></html>';
const searchPayload = { html: '<a href="/series/online/harry-potter-dublado-201/">HP</a>' };

async function compile() {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: { contents: "export * from './server/services/vizerDomains';", resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-vizer-auto.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}
beforeEach(async () => { api = await compile(); });
afterEach(() => { global.fetch = nativeFetch; });

test('migração pra domínio novo válido é validada, adotada e vira primeira da ordem', async () => {
  const calls = [];
  global.fetch = async (raw) => {
    calls.push(raw);
    const url = new URL(raw);
    if (url.hostname === 'www.vizer.loan') {
      if (url.pathname === '/series/online/') return new Response(listing);
      if (url.searchParams.get('do') === 'buscarContent') return Response.json(searchPayload);
      return new Response('', { status: 404 });
    }
    return new Response(null, { status: 301, headers: { location: 'https://www.vizer.loan/series/online/' } });
  };
  const result = await api.checkVizerHealth();
  assert.equal(result.status, 'ONLINE');
  assert.equal(result.url, 'https://www.vizer.loan');
  assert.equal(api.getAdoptedVizerDomains()[0], 'https://www.vizer.loan');
  assert.equal(api.getVizerDomainOrder()[0], 'https://www.vizer.loan');
  // Segunda bateria já nasce no domínio adotado, sem passar pelos velhos.
  calls.length = 0;
  const again = await api.checkVizerHealth();
  assert.equal(again.status, 'ONLINE');
  assert.equal(calls[0], 'https://www.vizer.loan/series/online/');
});

test('15 trocas no mesmo dia: cada migração é acompanhada e a última vale', async () => {
  let current = 'https://www.vizer.futbol';
  global.fetch = async (raw) => {
    const url = new URL(raw);
    if (url.origin === current) {
      if (url.pathname === '/series/online/') return new Response(listing);
      if (url.searchParams.get('do') === 'buscarContent') return Response.json(searchPayload);
      return new Response('', { status: 404 });
    }
    return new Response(null, { status: 301, headers: { location: `${current}/series/online/` } });
  };
  for (let i = 1; i <= 15; i++) {
    current = `https://www.vizer.troca${'abcdefghijklmno'[i - 1]}`;
    const result = await api.checkVizerHealth();
    assert.equal(result.status, 'ONLINE', `troca ${i}`);
    assert.equal(result.url, current, `troca ${i}`);
    assert.equal(api.getVizerDomainOrder()[0], current, `troca ${i}`);
  }
  assert.equal(api.getAdoptedVizerDomains()[0], current);
});

test('candidato parked/sequestrado não prova e nunca é adotado', async () => {
  global.fetch = async (raw) => {
    const url = new URL(raw);
    if (url.hostname === 'www.vizer.loan') {
      return new Response('<html><title>Domain for sale</title>parked</html>');
    }
    return new Response(null, { status: 301, headers: { location: 'https://www.vizer.loan/series/online/' } });
  };
  const result = await api.checkVizerHealth();
  assert.equal(result.status, 'OFFLINE');
  assert.equal(result.detectedNewDomain, 'https://www.vizer.loan');
  assert.deepEqual(api.getAdoptedVizerDomains(), []);
});

test('listagem boa sem API de busca no formato esperado não adota', async () => {
  global.fetch = async (raw) => {
    const url = new URL(raw);
    if (url.hostname === 'www.vizer.loan') {
      if (url.pathname === '/series/online/') return new Response(listing);
      return Response.json({ html: '<p>nada aqui</p>' });
    }
    return new Response(null, { status: 301, headers: { location: 'https://www.vizer.loan/series/online/' } });
  };
  const result = await api.checkVizerHealth();
  assert.equal(result.status, 'OFFLINE');
  assert.deepEqual(api.getAdoptedVizerDomains(), []);
});

test('host fora do padrão vizer.<tld> nunca é contactado nem adotado', async () => {
  const calls = [];
  global.fetch = async (raw) => {
    calls.push(raw);
    return new Response(null, { status: 302, headers: { location: 'https://evil.example/series/online/' } });
  };
  const result = await api.checkVizerHealth();
  assert.equal(result.status, 'OFFLINE');
  assert.ok(calls.every(u => !u.includes('evil.example')));
  assert.equal(api.isVizerCandidateOrigin('https://evil.example'), false);
  assert.equal(api.isVizerCandidateOrigin('http://www.vizer.loan'), false);
  assert.equal(api.isVizerCandidateOrigin('https://user:pass@www.vizer.loan'), false);
  assert.equal(api.isVizerCandidateOrigin('https://www.vizer.loan:8443'), false);
  assert.equal(api.isVizerCandidateOrigin('https://sub.vizer.loan'), false);
  assert.equal(api.isVizerCandidateOrigin('https://www.vizer.loan'), true);
});

test('redirect de aplicação pra domínio novo válido também adota', async () => {
  global.fetch = async (raw) => {
    const url = new URL(raw);
    if (url.hostname === 'www.vizer.loan') {
      if (url.pathname === '/series/online/') return new Response(listing);
      if (url.searchParams.get('do') === 'buscarContent') return Response.json(searchPayload);
    }
    return Response.json({ redirect: 'https://www.vizer.loan/series/online/' });
  };
  const result = await api.checkVizerHealth();
  assert.equal(result.status, 'ONLINE');
  assert.equal(result.url, 'https://www.vizer.loan');
  assert.equal(api.getAdoptedVizerDomains()[0], 'https://www.vizer.loan');
});
