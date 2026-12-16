const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'src/components/admin/AdminUsersList.tsx'), 'utf8');

test('tempo desktop: xl quebra 4+3 e 2xl uma fileira, sem corte', () => {
  assert.match(src, /grid grid-cols-4 sm:flex sm:flex-wrap xl:grid xl:grid-cols-4 2xl:flex/);
  assert.match(src, /xl:flex-col 2xl:flex-row/);
  // coluna de perfil flexível cede espaço; nada de largura fixa que estoure o card
  assert.match(src, /xl:flex-1 xl:min-w-\[300px\]/);
  assert.doesNotMatch(src, /xl:w-\[410px\]/);
});

test('vence: title completo e coluna mais larga que senha', () => {
  assert.match(src, /title=\{`Vence: \$\{expireLabel\}`\}/);
  assert.match(src, /sm:grid-cols-\[minmax\(0,1fr\)_minmax\(0,1\.25fr\)\]/);
});

test('celular intacto: grade 4+3 do tempo', () => {
  assert.match(src, /grid-cols-4 sm:flex/);
});
