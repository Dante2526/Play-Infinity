/**
 * Refatoração Fase 4 (admin): loadStats extraído para
 * src/services/adminUsersService.ts sem mudança de comportamento.
 * O serviço NÃO é só leitura: migrações/escritas no Firestore durante a
 * carga precisam manter ordem, condições e guardas por sessão.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const adminPage = read('src/pages/AdminPage.tsx');
const service = read('src/services/adminUsersService.ts');

test('loadAdminUsers: usuarios + legado users mesclados (principal autoritativo)', () => {
  assert.match(service, /export async function loadAdminUsers\(/);
  // Leitura de usuarios em paralelo com o cofre de senhas (fetchAdminPasswords).
  assert.match(service, /getDocs\(collection\(db, "usuarios"\)\)/);
  assert.match(service, /fetchAdminPasswords\(\)/);
  assert.match(service, /getDocs\(collection\(db, "users"\)\)/);
  assert.match(service, /legacySnap\.docs\.filter\(\(d\) => !primaryIds\.has\(d\.id\)\)/);
  assert.doesNotMatch(adminPage, /getDocs\(collection\(db, "usuarios"\)\)[\s\S]*?legacySnap/);
});

test('migração de expirado: ordem e condições idênticas (histórico antes da escrita)', () => {
  const expiredBlock = service.slice(service.indexOf('if (isExplicitlyActive && isExpired)'));
  assert.match(expiredBlock, /hasNotRenewedForMonth/);
  assert.match(expiredBlock, /!isShortTrialPlan\(data\.tipoAcesso \|\| data\.accessType\)/);
  assert.match(expiredBlock, /type: "not_renewed"/);
  // Guarda por sessão: só escreve se ainda não migrou; erro libera pra retry.
  assert.match(expiredBlock, /if \(!migratedExpiredIds\.has\(docSnap\.id\)\) \{[\s\S]*?migratedExpiredIds\.add\(docSnap\.id\);[\s\S]*?updateDoc\(docSnap\.ref, \{[\s\S]*?assinatura: "EXPIRADA",[\s\S]*?subscription: "INACTIVE",[\s\S]*?subscriptionHistory: currentRawHistory,/);
  assert.match(expiredBlock, /\.catch\(\(err\) => \{\s*migratedExpiredIds\.delete\(docSnap\.id\);/);
});

test('migração de mensalidade legada: valores, corte e guarda preservados', () => {
  assert.match(service, /new Date\("2026-09-19T00:00:00-03:00"\)/);
  assert.match(service, /const assignedNum = data\.plano === "plus" \? 17\.00 : isLegacy \? 9\.90 : 12\.99;/);
  assert.match(service, /if \(!migratedFeeIds\.has\(docSnap\.id\)\) \{[\s\S]*?updateDoc\(docSnap\.ref, \{\s*valorMensalidade: assignedNum,\s*valor: assignedTxt/);
  assert.match(service, /feeFormatted = rawFee === 17 \? "17,00" : rawFee === 12\.99 \? "12,99" : rawFee === 13 \? "13,00" : "9,90";/);
});

test('ordem das escritas dentro do loop: expirado antes de mensalidade, lista depois', () => {
  const iExpired = service.indexOf('assinatura: "EXPIRADA"');
  const iFee = service.indexOf('valorMensalidade: assignedNum');
  const iPush = service.indexOf('list.push({');
  const iSort = service.indexOf('list.sort(');
  const iReturn = service.indexOf('return { list, stats:');
  assert.ok(iExpired > -1 && iFee > iExpired && iPush > iFee && iSort > iPush && iReturn > iSort);
});

test('pai mantém timing: setUsersList, setStats, catch e finally do loading', () => {
  assert.match(adminPage, /const \{ list, stats: nextStats \} = await loadAdminUsers\(\s*migratedExpiredIdsRef\.current,\s*migratedFeeIdsRef\.current,\s*\);\s*setUsersList\(list\);\s*setStats\(nextStats\);/);
  assert.match(adminPage, /catch \(err: any\) \{\s*console\.error\("Erro ao carregar estatísticas", err\);[\s\S]*?setUsersLoadError\([\s\S]*?\);\s*\} finally \{\s*setLoadingUsers\(false\);/);
  // Sets de migração continuam refs do pai (sessão), não estado do serviço.
  assert.match(adminPage, /const migratedExpiredIdsRef = useRef<Set<string>>\(new Set\(\)\);/);
  assert.match(adminPage, /const migratedFeeIdsRef = useRef<Set<string>>\(new Set\(\)\);/);
  assert.doesNotMatch(service, /new Set<string>\(\)/);
  // Intervalo de 5 minutos só com aba visível (quota Firestore
  // 2026-12-26: recarga a cada 1min lia a coleção inteira) e fiação intacta.
  assert.match(adminPage, /5 \* 60000/);
  assert.doesNotMatch(adminPage, /setInterval\(loadStats, 60000\)/);
  assert.match(adminPage, /onUsersChanged: loadStats,/);
});
