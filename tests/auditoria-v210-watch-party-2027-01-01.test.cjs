// Auditoria v210: fechar o player durante create()/join() da Watch
// Party deixava sala órfã e vazava o dono em roomOwners — a promessa
// resolvia depois do desmonte e enterRoom reivindicava a sala numa
// instância morta, sem desmonte futuro p/ liberar/auto-sair.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const hook = fs.readFileSync(path.join(root, 'src/hooks/useWatchParty.ts'), 'utf8');

const slice = (start, end) => {
  const a = hook.indexOf(start);
  const b = hook.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `${start} .. ${end}`);
  return hook.slice(a, b);
};

test('mountedRef nasce no efeito de montagem e cai no cleanup', () => {
  assert.match(hook, /const mountedRef = useRef\(false\)/);
  const effect = slice('// Fechar o player sai da sala', 'const link =');
  assert.match(effect, /mountedRef\.current = true;/);
  assert.match(effect, /return \(\) => \{\s+mountedRef\.current = false;/);
});

test('create: fechar durante a criação abandona a sala sem entrar', () => {
  const create = slice('const create = useCallback', 'const join = useCallback');
  const awaitAt = create.indexOf('await createWatchRoom');
  const guardAt = create.indexOf('if (!mountedRef.current || gen !== enterGenRef.current)');
  const abandonAt = create.indexOf('abandonResolvedRoom(createdCode, "host")');
  const enterAt = create.indexOf('enterRoom(createdCode, "host", createdRoom)');
  assert.ok(awaitAt >= 0 && guardAt > awaitAt, 'guarda logo após o await');
  assert.ok(abandonAt > guardAt && enterAt > abandonAt, 'abandona antes de qualquer enterRoom');
  // Erro tardio também não mexe em estado de instância morta.
  assert.match(create, /catch \(err\) \{\s+if \(!mountedRef\.current \|\| gen !== enterGenRef\.current\) return;/);
});

test('join/auto-join: reivindica antes do await e abandona se fechou', () => {
  const join = slice('const join = useCallback', 'const leave = useCallback');
  const claimAt = join.indexOf('claimRoomOwnership(normalized, ownerRef.current)');
  const awaitAt = join.indexOf('await joinWatchRoom(normalized)');
  assert.ok(claimAt >= 0 && awaitAt > claimAt, 'claim pendente antes do await');
  assert.match(join, /pendingClaimRef\.current = normalized;/);
  const guardAt = join.indexOf('if (!mountedRef.current || gen !== enterGenRef.current)');
  const abandonAt = join.indexOf('abandonResolvedRoom(normalized, joinedRole)');
  const enterAt = join.indexOf('enterRoom(normalized, joinedRole, joinedRoom)');
  assert.ok(guardAt > awaitAt && abandonAt > guardAt && enterAt > abandonAt);
  // Falha solta a reivindicação pendente (sem vazar dono).
  assert.match(join, /catch \(err\) \{[\s\S]*releaseRoomOwnership\(normalized, ownerRef\.current\)/);
});

test('reabrir na mesma sala: abandono da instância antiga não derruba a nova', () => {
  const abandon = slice('const abandonResolvedRoom', 'const enterRoom');
  assert.match(abandon, /if \(\(roomOwners\.get\(resolvedCode\)\?\.size \?\? 0\) > 0\) return;/);
  assert.match(abandon, /void leaveWatchRoom\(resolvedCode, resolvedRole\);/);
  // Cleanup solta só a reivindicação pendente; remontagem (StrictMode)
  // reivindica de novo sala atual e pendente.
  const effect = slice('// Fechar o player sai da sala', 'const link =');
  assert.match(effect, /if \(pendingClaimRef\.current\) claimRoomOwnership\(pendingClaimRef\.current, ownerRef\.current\);/);
  assert.match(effect, /pendingClaimRef\.current !== codeRef\.current\) \{\s+releaseRoomOwnership\(pendingClaimRef\.current, ownerRef\.current\);/);
});

test('sair cancela create/join em voo e tentativas não se sobrepõem', () => {
  const leave = slice('const leave = useCallback', '// Entrada automática');
  assert.match(leave, /enterGenRef\.current\+\+;/);
  assert.match(hook, /if \(codeRef\.current \|\| enterInFlightRef\.current\) return;/);
  assert.match(hook, /codeRef\.current === normalized \|\| enterInFlightRef\.current/);
});
