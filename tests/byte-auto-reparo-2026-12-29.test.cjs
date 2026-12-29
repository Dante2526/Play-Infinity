const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
let api;

async function compile() {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: { contents: "export * from './server/services/byteAutoRepair';", resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-byte-auto.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename; compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}
beforeEach(async () => { api = await compile(); api.resetByteAutoRepairState(); });

test('escada cura na primeira prova fresca e loga; sem prova nao inventa verde', async () => {
  const order = [];
  const cured = await api.runByteRepairLadder('hq:oxe', [
    { kind: 'host-alternado', run: async () => { order.push('www'); return false; } },
    { kind: 're-sonda', run: async () => { order.push('resonda'); return true; } },
    { kind: 'titulo-prova', run: async () => { order.push('nunca'); return true; } },
  ]);
  assert.equal(cured.cured, true);
  assert.equal(cured.curedBy, 're-sonda');
  assert.deepEqual(order, ['www', 'resonda']);
  assert.equal(api.getByteCureLog().length, 1);

  const dead = await api.runByteRepairLadder('lulu', [
    { kind: 're-sonda', run: async () => false },
    { kind: 'orcamento-sonda', run: async () => { throw new Error('521'); } },
  ]);
  assert.equal(dead.cured, false);
  assert.equal(dead.attempts.length, 2);
});

test('cooldown barra martelo em provedor morto e limite de passos vale', async () => {
  let calls = 0;
  const step = { kind: 're-sonda', run: async () => { calls++; return false; } };
  await api.runByteRepairLadder('morto', [step, step, step, step, step, step]);
  assert.equal(calls, 4);
  const again = await api.runByteRepairLadder('morto', [step]);
  assert.equal(again.cooledDown, true);
  assert.equal(calls, 4);
});

test('sucessor so da mesma familia; fora dela nunca e contactado', () => {
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://oxeanimes.net/'), true);
  assert.equal(api.isSameFamilySuccessor('https://mangalivre.to', 'https://www.mangalivre.lat/'), true);
  assert.equal(api.isSameFamilySuccessor('https://www.vizer.futbol', 'https://www.vizer.loan/'), true);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://evil.example/'), false);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'http://oxeanimes.net/'), false);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://oxeanimes.net:8443/'), false);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://127.0.0.1/'), false);
  assert.equal(api.isSameFamilySuccessor('https://oxeanimes.com.br', 'https://play-infinity.stream/'), false);
  assert.equal(api.alternateWwwUrl('https://oxeanimes.com.br/mangas'), 'https://www.oxeanimes.com.br/mangas');
  assert.equal(api.alternateWwwUrl('https://www.oxeanimes.com.br/mangas'), 'https://oxeanimes.com.br/mangas');
});

test('orcamento escala com teto e titulo que provou vai primeiro', () => {
  assert.equal(api.escalateProbeBudget(7000, 1, 14000), 14000);
  assert.equal(api.escalateProbeBudget(15000, 2, 30000), 30000);
  const titles = [{ label: 'Lento' }, { label: 'Duna' }];
  assert.deepEqual(api.orderProofTitles(titles, 'Duna').map((t) => t.label), ['Duna', 'Lento']);
  assert.deepEqual(api.orderProofTitles(titles, null).map((t) => t.label), ['Lento', 'Duna']);
});

test('integracao: painel e HQ usam a escada sem verde falso', () => {
  const root = path.resolve(__dirname, '..');
  const admin = fs.readFileSync(path.join(root, 'server/routes/adminOps.ts'), 'utf8');
  const hq = fs.readFileSync(path.join(root, 'server/services/hqProviders.ts'), 'utf8');
  // Prova de playback: orcamento escalado + titulo reserva em unknown.
  assert.match(admin, /runByteRepairLadder\(`playback:/);
  assert.match(admin, /titulo-prova: .*nao provou/);
  assert.match(admin, /orderProofTitles\(target\.proof\.titles, lastGoodProofTitle/);
  // Host: redirect manual + sucessor provado + www alternado.
  assert.match(admin, /isSameFamilySuccessor\(target\.url, dest\.toString\(\)\)/);
  assert.match(admin, /alternateWwwUrl\(target\.url\)/);
  // HQ: sucessor adotado com prova, re-sonda na escada, www logado.
  assert.match(hq, /proveHqSuccessor/);
  assert.match(hq, /adoptHqOrigin\(provider, candidate\.origin/);
  assert.match(hq, /runByteRepairLadder\(`hq:\$\{provider\}`/);
  assert.match(hq, /BYTE_BLOCKED_TITLE\.test\(text\)/);
});
