/**
 * "Canal de Aquisição" fora da UI admin (pedido do dono): some a seção do
 * modal Editar Acesso, o badge na lista de clientes e o state do cadastro
 * manual. O dado existente NÃO é apagado: o save da edição omite o campo
 * (updateDoc preserva o valor já gravado, sem gravar null) e o cadastro
 * manual não grava o campo em usuário novo. A captura automática no
 * cadastro público e o tipo/leitura em adminUsersService/types ficam.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const editModal = read('src/components/admin/AdminEditUserModal.tsx');
const usersList = read('src/components/admin/AdminUsersList.tsx');
const createForm = read('src/components/admin/AdminCreateUserForm.tsx');
const adminPage = read('src/pages/AdminPage.tsx');

test('UI admin não exibe nem edita canal de aquisição', () => {
  for (const [name, src] of [
    ['AdminEditUserModal', editModal],
    ['AdminUsersList', usersList],
    ['AdminCreateUserForm', createForm],
    ['AdminPage', adminPage],
  ]) {
    assert.doesNotMatch(src, /acquisitionSource|AcquisitionSource/, name);
    assert.doesNotMatch(src, /Canal de Aquisição/, name);
  }
  // Resto do modal/lista/cadastro intacto.
  assert.match(editModal, /Editar Acesso/);
  assert.match(editModal, /Tempo de Uso \/ Duração/);
  assert.match(editModal, /Salvar Alterações/);
  assert.match(usersList, /Clientes Cadastrados/);
  assert.match(createForm, /Cadastrar Cliente Manualmente/);
});

test('save da edição omite o campo: valor existente no Firestore é preservado', () => {
  // Sem a chave no objeto de updates, o updateDoc não toca no campo
  // (nem sobrescreve com null). O restante do save segue igual.
  const saveStart = editModal.indexOf('const handleSaveEdit');
  const saveEnd = editModal.indexOf('await updateDoc(doc(db, "usuarios", editingUser.id), updates);');
  assert.ok(saveStart >= 0 && saveEnd > saveStart);
  const saveBody = editModal.slice(saveStart, saveEnd);
  assert.doesNotMatch(saveBody, /acquisitionSource/);
  assert.match(saveBody, /const updates: any = \{/);
  assert.match(saveBody, /notes: editNotes,/);
  assert.match(saveBody, /fixedDiscount: editFixedDiscount,/);
});

test('cadastro manual não grava canal de aquisição em usuário novo', () => {
  assert.doesNotMatch(createForm, /newAcquisitionSource/);
  const setDocStart = createForm.indexOf('await setDoc(doc(db, "usuarios", userUid), {');
  assert.ok(setDocStart >= 0);
  const setDocBody = createForm.slice(setDocStart, createForm.indexOf('});', setDocStart));
  assert.doesNotMatch(setDocBody, /acquisitionSource/);
  assert.match(setDocBody, /criadoPorAdmin: true,/);
});

test('captura automática pública e leitura do dado existente preservadas', () => {
  const authModal = read('src/components/AuthModal.tsx');
  assert.match(authModal, /captureAcquisitionSourceFromUrl\(\)/);
  assert.match(authModal, /acquisitionSource: acquisitionSource \|\| null/);
  const referralService = read('src/services/referralService.ts');
  assert.match(referralService, /captureAcquisitionSourceFromUrl/);
  const adminUsersService = read('src/services/adminUsersService.ts');
  assert.match(adminUsersService, /data\.acquisitionSource === "saimon"/);
  const adminTypes = read('src/types/admin.ts');
  assert.match(adminTypes, /acquisitionSource\?: AcquisitionSource \| null;/);
});
