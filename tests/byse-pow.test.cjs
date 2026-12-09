const test = require('node:test');
const assert = require('node:assert/strict');

// Implementação de referência (algoritmo ORIGINAL do BYSE, com alocações por tentativa)
const POW_BE = 512, POW_LT = POW_BE - 1, POW_DR = 2, POW_LR = 2654435761, POW_HR = 2246822519;
const rotl = (t, e) => ((t << e) | (t >>> (32 - e))) >>> 0;
const mul = (t, e) => Math.imul(t, e) >>> 0;
function mix(t) {
  t[0] = (t[0] + t[1]) >>> 0; t[3] = rotl(t[3] ^ t[0], 16);
  t[2] = (t[2] + t[3]) >>> 0; t[1] = rotl(t[1] ^ t[2], 12);
  t[0] = (t[0] + t[1]) >>> 0; t[3] = rotl(t[3] ^ t[0], 8);
  t[2] = (t[2] + t[3]) >>> 0; t[1] = rotl(t[1] ^ t[2], 7);
}
function refHash(bytes) {
  const e = new Uint32Array([1779033703, 3144134277, 1013904242, 2773480762]);
  for (let i = 0; i < bytes.length; i++) { e[0] = (e[0] + bytes[i]) >>> 0; e[0] = rotl(e[0], 7); mix(e); }
  for (let i = 0; i < 8; i++) mix(e);
  const r = new Uint32Array(POW_BE);
  for (let i = 0; i < POW_BE; i++) { mix(e); r[i] = (e[0] ^ e[2]) >>> 0; }
  for (let i = 0; i < POW_DR; i++) {
    for (let s = 0; s < POW_BE; s++) {
      const a = r[s] & POW_LT;
      let c = (r[s] + r[a]) >>> 0;
      c = rotl(c, 13);
      c = (c ^ mul(r[(s + 1) & POW_LT], POW_LR)) >>> 0;
      r[s] = c; e[0] = (e[0] ^ c) >>> 0; mix(e);
    }
  }
  const n = new Uint32Array(8), o = POW_BE / 8;
  for (let i = 0; i < 8; i++) {
    mix(e);
    let s = e[0];
    const a = i * o;
    for (let c = 0; c < o; c++) {
      const d = r[a + c];
      s = (s + d) >>> 0; s = rotl(s, 5); s = (s ^ mul(d, POW_HR)) >>> 0;
    }
    n[i] = (s ^ e[2]) >>> 0;
  }
  return n;
}
function leadingZeros(t) {
  let z = 0;
  for (const n of t) { if (n === 0) { z += 32; continue; } return z + Math.clz32(n); }
  return z;
}
const refLz = (nonce, solution) => {
  const str = `${nonce}:${solution}`;
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 255;
  return leadingZeros(refHash(bytes));
};

test('PoW otimizado multi-thread devolve soluções aceitas pelo algoritmo original (dificuldades 8, 11, 13)', async () => {
  const { solveBysePowAsync } = await import('../server/services/byse/pow.ts');
  for (const [nonce, difficulty] of [['nonce_teste_A', 8], ['Zk3-9xQ_nonce', 11], ['byse:viewer:123', 13]]) {
    const solution = await solveBysePowAsync(nonce, difficulty, 15000);
    assert.equal(typeof solution, 'string', `sem solução para dificuldade ${difficulty}`);
    assert.ok(refLz(nonce, solution) >= difficulty, `solução ${solution} inválida para dificuldade ${difficulty}`);
  }
});

test('PoW: jobs concorrentes dividem threads e todos resolvem; entradas inválidas retornam null', async () => {
  const { solveBysePowAsync } = await import('../server/services/byse/pow.ts');
  const jobs = await Promise.all([
    solveBysePowAsync('concorrente_1', 10, 15000),
    solveBysePowAsync('concorrente_2', 10, 15000),
    solveBysePowAsync('concorrente_3', 10, 15000),
  ]);
  jobs.forEach((solution, i) => {
    assert.equal(typeof solution, 'string');
    assert.ok(refLz(`concorrente_${i + 1}`, solution) >= 10);
  });
  assert.equal(await solveBysePowAsync('x', 99), null);
  assert.equal(await solveBysePowAsync('x'.repeat(300), 8), null);
  assert.equal(await solveBysePowAsync('x', 0), '0');
});
