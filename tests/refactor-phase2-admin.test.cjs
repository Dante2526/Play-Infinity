/**
 * Refatoração Fase 2 (admin): card do último cliente e formulário de
 * cadastro manual extraídos do AdminPage sem mudança de comportamento.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const adminPage = read('src/pages/AdminPage.tsx');
const card = read('src/components/admin/AdminLastClientCard.tsx');
const form = read('src/components/admin/AdminCreateUserForm.tsx');

test('AdminLastClientCard: presentacional, callbacks de copiar/compartilhar', () => {
  assert.match(card, /export function AdminLastClientCard/);
  assert.match(card, /Credenciais do Último Cliente Cadastrado/);
  assert.match(card, /Enviar no WhatsApp/);
  assert.match(card, /Copiar Mensagem Pronta/);
  assert.match(card, /onCopyCredentialText\(user\.email, "email"\)/);
  assert.match(card, /onDismiss/);
  // Sem estado próprio nem acesso a Firebase: só props.
  assert.doesNotMatch(card, /useState|firebase|navigator\.clipboard|window\.open/);
  // JSX do card não ficou duplicado no pai.
  assert.doesNotMatch(adminPage, /Credenciais do Último Cliente Cadastrado/);
  assert.match(adminPage, /<AdminLastClientCard/);
  assert.match(adminPage, /onShareWhatsApp=\{handleShareWhatsAppCredential\}/);
  assert.match(adminPage, /onCopyFullCredential=\{handleCopyFullCredentialAccess\}/);
});

test('AdminCreateUserForm: estado, validação e criação idênticos', () => {
  assert.match(form, /export function AdminCreateUserForm\(\{ onCreated \}/);
  assert.match(form, /Cadastrar Cliente Manualmente/);
  assert.match(form, /const handleCreateUser = async/);
  // Validações e mensagens originais preservadas.
  assert.match(form, /O campo Nome do Cliente é obrigatório\./);
  assert.match(form, /Formato de e-mail inválido\./);
  assert.match(form, /A senha é obrigatória e deve ter pelo menos 6 caracteres\./);
  // Criação Firebase/Firestore no app secundário isolado, como antes.
  assert.match(form, /createAuth_\$\{Date\.now\(\)\}/);
  assert.match(form, /createUserWithEmailAndPassword\(tempAuth, cleanEmail, newPassword\)/);
  assert.match(form, /auth\/email-already-in-use/);
  assert.match(form, /setDoc\(doc\(db, "usuarios", userUid\)/);
  assert.match(form, /Cadastro Manual \(Admin\)/);
  assert.match(form, /criado com sucesso!/);
  assert.match(form, /await deleteApp\(tempApp\)/);
  // Formulário não duplica no pai; pai só recebe onCreated.
  assert.doesNotMatch(adminPage, /const handleCreateUser/);
  assert.doesNotMatch(adminPage, /Cadastrar Cliente Manualmente/);
  assert.match(adminPage, /<AdminCreateUserForm/);
});

test('onCreated: pai guarda credenciais e recarrega a lista', () => {
  assert.match(form, /await onCreated\(createdUser\)/);
  assert.match(
    adminPage,
    /onCreated=\{async \(createdUser\) => \{\s*setLastCreatedUser\(createdUser\);\s*await loadStats\(\);\s*\}\}/,
  );
});
