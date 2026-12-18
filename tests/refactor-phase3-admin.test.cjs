/**
 * Refatoração Fase 3 (admin): modal de edição + histórico manual e lista
 * de clientes com drawers extraídos do AdminPage sem mudança de
 * comportamento.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const adminPage = read('src/pages/AdminPage.tsx');
const editModal = read('src/components/admin/AdminEditUserModal.tsx');
const usersList = read('src/components/admin/AdminUsersList.tsx');

test('useAdminEditUser: estado e handlers de edição/histórico manual', () => {
  assert.match(editModal, /export function useAdminEditUser\(\{ onUsersChanged, onActionSuccessToast, onActionErrorToast \}/);
  assert.match(editModal, /const handleOpenEdit = \(user: ClientUser\) => \{/);
  assert.match(editModal, /const handleAddManualHistoryEntry = async \(client: ClientUser\) => \{/);
  assert.match(editModal, /const handleDeleteHistoryEntry = async \(client: ClientUser, entryId: string\) => \{/);
  assert.match(editModal, /const handleSaveEdit = async \(e: React\.FormEvent\) => \{/);
  // Validações e mensagens originais preservadas.
  assert.match(editModal, /O e-mail não pode ficar em branco\./);
  assert.match(editModal, /A senha deve conter no mínimo 6 caracteres\./);
  assert.match(editModal, /Dados e tempo de acesso atualizados com sucesso!/);
  assert.match(editModal, /Registro histórico adicionado para/);
  assert.match(editModal, /Registro removido do histórico\./);
  // Recarga da lista e toasts via callbacks do pai, mesmas durações.
  assert.match(editModal, /await onUsersChanged\(\);/);
  assert.match(editModal, /onActionSuccessToast\(`Registro histórico adicionado para "\$\{client\.name \|\| client\.email\}"!`, 4000\);/);
  assert.match(editModal, /onActionSuccessToast\("Registro removido do histórico\.", 3500\);/);
  assert.match(editModal, /onActionErrorToast\(getFriendlyErrorMessage\(err, "Erro ao salvar registro no histórico\."\), 5000\);/);
  // Sincronização Firebase Auth via app temporário preservada.
  assert.match(editModal, /signInWithEmailAndPassword\(tempAuth, editingUser\.email, oldPass\)/);
  assert.match(editModal, /updatePassword\(userCred\.user, trimmedPass\)/);
  assert.match(editModal, /updateEmail\(userCred\.user, trimmedEmail\)/);
  // Handlers não ficaram duplicados no pai.
  assert.doesNotMatch(adminPage, /const handleOpenEdit|const handleSaveEdit|const handleAddManualHistoryEntry|const handleDeleteHistoryEntry/);
  // Pai fia o controller com loadStats + toasts.
  assert.match(adminPage, /const editUserController = useAdminEditUser\(\{/);
  assert.match(adminPage, /onUsersChanged: loadStats,/);
  assert.match(adminPage, /onActionSuccessToast: showActionSuccessToast,/);
});

test('AdminEditUserModal: JSX do modal movido, controller compartilhado', () => {
  assert.match(editModal, /export function AdminEditUserModal\(\{ controller \}/);
  assert.match(editModal, /Editar Acesso/);
  assert.match(editModal, /Salvar Alterações/);
  assert.match(editModal, /<form onSubmit=\{handleSaveEdit\}/);
  assert.doesNotMatch(adminPage, /Editar Acesso|Salvar Alterações/);
  assert.match(adminPage, /<AdminEditUserModal controller=\{editUserController\} \/>/);
});

test('AdminUsersList: lista e drawers só com props/callbacks', () => {
  assert.match(usersList, /export function AdminUsersList\(\{/);
  assert.match(usersList, /Clientes Cadastrados/);
  assert.match(usersList, /Controle de Histórico —/);
  assert.match(usersList, /Aparelhos Conectados —/);
  assert.match(usersList, /onOpenEdit\(client\)/);
  assert.match(usersList, /onRevokeDirect\(client\)/);
  assert.match(usersList, /onAddManualHistoryEntry\(client\)/);
  assert.match(usersList, /onDeleteHistoryEntry\(client, /);
  // Sem Firebase ou contexto global: dados só via props. Estado local
  // permitido é só o de animação (fantasma de saída ao revogar e
  // exclusão de histórico), nunca dado de negócio.
  assert.doesNotMatch(usersList, /firebase|createContext|useContext/);
  assert.match(usersList, /useAdminExitGhosts\(filteredUsers\)/);
  // JSX da lista não ficou duplicado no pai.
  assert.doesNotMatch(adminPage, /Clientes Cadastrados|Controle de Histórico —|Aparelhos Conectados —/);
  assert.match(adminPage, /<AdminUsersList/);
  assert.match(adminPage, /onOpenEdit=\{editUserController\.handleOpenEdit\}/);
  assert.match(adminPage, /manualHistType=\{editUserController\.manualHistType\}/);
  assert.match(adminPage, /onQuickExtend=\{handleQuickExtend\}/);
  assert.match(adminPage, /onRevokeDirect=\{handleRevokeDirect\}/);
});

test('AdminPage: shell, loadStats e revogação continuam no pai', () => {
  assert.match(adminPage, /const loadStats = async \(\) => \{/);
  assert.match(adminPage, /const handleQuickExtend = async \(/);
  assert.match(adminPage, /const confirmRevokeAction = async \(\) => \{/);
  assert.match(adminPage, /adminSection === "users"/);
});
