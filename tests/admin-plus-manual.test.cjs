// Transferência manual pro Plus R$ 17 no painel admin: cadastro manual
// tinha só 9,90/13 (sem botão 17 e sem gravar plano), edição gravava
// "plus" ao subir mas não limpava ao descer, cliente anual perdia o
// valor ao salvar e a migração de fee rebaixava Plus sem valor.
// isPlus (download/perfis) lê plano === "plus" em deriveStatus.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
let status;

before(async () => {
  const entry = 'src/utils/subscriptionStatus';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    status = mod.exports;
  } catch {
    try {
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      status = require(tmp);
    } catch {
      status = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  }
});

test('cadastro manual oferece Plus 17 e grava plano', () => {
  const src = read('src/components/admin/AdminCreateUserForm.tsx');
  assert.match(src, /useState<"9\.90" \| "12\.99" \| "17\.00">/);
  assert.match(src, /setMonthlyPrice\("17\.00"\)/);
  assert.match(src, /R\$ 17,00 \(Plus\)/);
  assert.match(src, /plano: monthlyPrice === "17\.00" \? "plus" : "standard"/);
});

test('edição transfere nos dois sentidos e cobre anual', () => {
  const src = read('src/components/admin/AdminEditUserModal.tsx');
  assert.match(src, /updates\.plano = editMonthlyPrice === "17\.00" \? "plus" : "standard"/);
  assert.match(src, /editAccessType === "mensal" \|\| editAccessType === "anual"/);
  // Salvar sem mexer preserva: abrir cliente Plus seleciona 17 pelo
  // campo plano mesmo se o valor gravado estiver ausente/divergente.
  assert.match(src, /user\.plano === "plus" \|\| user\.monthlyFee\?\.includes\("17"\) \? "17\.00"/);
});

test('lista mapeia plano e migração de fee não rebaixa Plus', () => {
  const src = read('src/services/adminUsersService.ts');
  assert.match(src, /plano: data\.plano,/);
  assert.match(src, /data\.plano === "plus" \? 17\.00/);
});

test('documento gravado pela transferência libera isPlus', () => {
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  const plus = status.deriveStatus({
    assinatura: 'ATIVA', tipoAcesso: 'mensal', plano: 'plus',
    valorMensalidade: 17, valor: '17,00', dataExpiracao: future,
  }, 'cliente@exemplo.com');
  assert.equal(plus.isPlus, true);
  assert.equal(plus.isPremium, true);

  const standard = status.deriveStatus({
    assinatura: 'ATIVA', tipoAcesso: 'mensal', plano: 'standard',
    valorMensalidade: 13, valor: '13,00', dataExpiracao: future,
  }, 'cliente@exemplo.com');
  assert.equal(standard.isPlus, false);
});
