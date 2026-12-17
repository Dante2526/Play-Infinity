// Limite de perfis (decisão do dono 2026-12-17): base/legado/teste
// (R$ 13) = 1 perfil normal + 1 Kids (2 no total, contando o
// Principal); Plus (R$ 17) = 2 perfis normais + 1 Kids (3 no
// total); vitalício/admin = quantos quiser. Conta acima do teto
// mantém tudo, só não cria novo até ficar abaixo. Download segue
// Plus/vitalício (gate próprio, testado em profiles-plus-gate).
// Lógica real extraída da produção (_prod-extract, sem bun/deps).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const scope = loadProduction('src/services/profileScope.ts', [
  'DEFAULT_PROFILE_ID', 'sanitizeProfileId',
], { localStorage: { getItem: () => null } });

const profiles = loadProduction('src/services/profiles.ts', [
  'PROFILE_LIMIT_ADULT_BASE',
  'PROFILE_LIMIT_ADULT_PLUS',
  'PROFILE_LIMIT_KIDS',
  'profileLimitsForPlan',
  'profileLimitLabel',
  'countProfilesByKind',
  'canCreateProfileKind',
  'canChangeProfileKind',
  'PROFILE_AVATARS',
  'defaultViewerProfile',
  'sanitizeProfile',
  'sanitizeProfilesStore',
  'mergeProfilesStores',
], {
  DEFAULT_PROFILE_ID: scope.DEFAULT_PROFILE_ID,
  sanitizeProfileId: scope.sanitizeProfileId,
});

const base = { isPremium: true, isPlus: false, isVitalicio: false };
const plus = { isPremium: true, isPlus: true, isVitalicio: false };
const vitalicio = { isPremium: true, isPlus: false, isVitalicio: true };
const admin = { isAdmin: true };

const prof = (id, kind, createdAt = 1) => ({
  id, name: id, kind, avatar: 'azul', createdAt, updatedAt: createdAt,
});
const principal = prof('principal', 'adult', 0);

test('tetos: base 1+Kids, Plus 2+Kids, vitalício/admin sem limite', () => {
  assert.equal(profiles.PROFILE_LIMIT_ADULT_BASE, 1);
  assert.equal(profiles.PROFILE_LIMIT_ADULT_PLUS, 2);
  assert.equal(profiles.PROFILE_LIMIT_KIDS, 1);
  // Base/legado/teste, sem prova de plano e Plus vencido: 1+Kids.
  for (const status of [base, null, undefined, {},
    { isPremium: false, isPlus: true, isVitalicio: false }]) {
    assert.deepEqual(profiles.profileLimitsForPlan(status),
      { adult: 1, kids: 1, unlimited: false });
    assert.equal(profiles.profileLimitLabel(status),
      '1 perfil + 1 Kids (2 no total)');
  }
  assert.deepEqual(profiles.profileLimitsForPlan(plus),
    { adult: 2, kids: 1, unlimited: false });
  assert.equal(profiles.profileLimitLabel(plus),
    '2 perfis + 1 Kids (3 no total)');
  for (const status of [vitalicio, admin]) {
    assert.deepEqual(profiles.profileLimitsForPlan(status),
      { adult: null, kids: null, unlimited: true });
    assert.equal(profiles.profileLimitLabel(status), 'quantos perfis quiser');
  }
});

test('base: 2º normal bloqueia, Kids libera; 2º Kids bloqueia', () => {
  // Só Principal: 2º normal NÃO pode no base; o Kids pode.
  assert.equal(profiles.canCreateProfileKind([principal], 'adult', base), false);
  assert.equal(profiles.canCreateProfileKind([principal], 'kids', base), true);
  const full = [principal, prof('pk', 'kids', 2)];
  assert.equal(profiles.canCreateProfileKind(full, 'adult', base), false);
  assert.equal(profiles.canCreateProfileKind(full, 'kids', base), false);
  // Base que já tinha 2º perfil (acima do teto): mantém, não cria
  // outro normal; Kids ainda libera se não tiver.
  const legacyTwo = [principal, prof('p2', 'adult', 2)];
  assert.equal(profiles.canCreateProfileKind(legacyTwo, 'adult', base), false);
  assert.equal(profiles.canCreateProfileKind(legacyTwo, 'kids', base), true);
});

test('Plus: libera 2º normal e Kids; 3º normal e 2º Kids bloqueiam', () => {
  const full = [principal, prof('p2', 'adult', 2), prof('pk', 'kids', 3)];
  assert.equal(profiles.canCreateProfileKind([principal], 'adult', plus), true);
  assert.equal(profiles.canCreateProfileKind([principal], 'kids', plus), true);
  assert.equal(profiles.canCreateProfileKind(full, 'adult', plus), false);
  assert.equal(profiles.canCreateProfileKind(full, 'kids', plus), false);
});

test('vitalício/admin: cria além do teto, quantos quiser', () => {
  const many = [principal,
    prof('p2', 'adult', 2), prof('p3', 'adult', 3), prof('p4', 'adult', 4),
    prof('pk1', 'kids', 5), prof('pk2', 'kids', 6)];
  for (const status of [vitalicio, admin]) {
    assert.equal(profiles.canCreateProfileKind(many, 'adult', status), true);
    assert.equal(profiles.canCreateProfileKind(many, 'kids', status), true);
  }
});

test('acima do teto: lista não é cortada, mantém perfis, só não cria novo', () => {
  const raw = {
    profiles: [principal,
      prof('p2', 'adult', 2), prof('p3', 'adult', 3), prof('p4', 'adult', 4),
      prof('pk1', 'kids', 5), prof('pk2', 'kids', 6)],
    activeId: 'p3',
    deleted: {},
    updatedAt: 6,
  };
  const store = profiles.sanitizeProfilesStore(raw);
  assert.equal(store.profiles.length, 6); // nada confiscado
  assert.equal(store.activeId, 'p3');
  assert.equal(profiles.canCreateProfileKind(store.profiles, 'adult', base), false);
  assert.equal(profiles.canCreateProfileKind(store.profiles, 'kids', plus), false);
  // Merge local x nuvem também não corta quem já tinha mais.
  const merged = profiles.mergeProfilesStores(raw, raw);
  assert.equal(merged.profiles.length, 6);
  // Apagou até abaixo do teto daquele tipo: volta a poder criar.
  // No base, Principal já ocupa o único normal; sem Kids, cria Kids.
  assert.equal(profiles.canCreateProfileKind([principal], 'kids', base), true);
  const below = [principal, prof('pk1', 'kids', 5)];
  assert.equal(profiles.canCreateProfileKind(below, 'adult', base), false);
  assert.equal(profiles.canCreateProfileKind(below, 'adult', plus), true);
  assert.equal(profiles.canCreateProfileKind(below, 'kids', base), false);
});

test('troca de tipo na edição respeita o teto; mesmo tipo sempre pode', () => {
  const full = [principal, prof('p2', 'adult', 2), prof('pk', 'kids', 3)];
  // Adulto -> kids com Kids já ocupado: bloqueia. Kids -> adulto idem.
  assert.equal(profiles.canChangeProfileKind(full, 'p2', 'kids', plus), false);
  assert.equal(profiles.canChangeProfileKind(full, 'pk', 'adult', plus), false);
  // No base, Kids -> adulto também bloqueia (Principal já é o normal).
  assert.equal(
    profiles.canChangeProfileKind([principal, prof('pk', 'kids', 2)], 'pk', 'adult', base),
    false);
  // Mesmo tipo (editar nome/avatar): sempre.
  assert.equal(profiles.canChangeProfileKind(full, 'p2', 'adult', base), true);
  // Acima do teto trocando p/ caber: no Plus, 3 adultos -> 2+1;
  // no base, 2 adultos -> 1+1.
  const over = [principal, prof('p2', 'adult', 2), prof('p3', 'adult', 3)];
  assert.equal(profiles.canChangeProfileKind(over, 'p3', 'kids', plus), true);
  assert.equal(
    profiles.canChangeProfileKind([principal, prof('p2', 'adult', 2)], 'p2', 'kids', base),
    true);
  // Vitalício troca livre mesmo cheio.
  assert.equal(profiles.canChangeProfileKind(full, 'p2', 'kids', vitalicio), true);
});

test('contagem por tipo: Principal conta como normal', () => {
  assert.deepEqual(
    profiles.countProfilesByKind([principal, prof('pk', 'kids', 2)]),
    { adult: 1, kids: 1 },
  );
  assert.deepEqual(profiles.countProfilesByKind([]), { adult: 0, kids: 0 });
});

test('download segue Plus/vitalício e copy do Plus vende 2º perfil', () => {
  const gate = read('src/services/downloadPlanGate.ts');
  assert.match(gate, /canDownloadWithPlan/);
  assert.doesNotMatch(gate, /decidePlusGate|canUsePlusFeature/);
  const upgrade = read('src/pages/UserProfilePage.tsx');
  assert.doesNotMatch(upgrade, /perfis extras/);
  assert.match(upgrade, /um 2º perfil/);
  assert.match(upgrade, /2 telas ao mesmo tempo em perfis diferentes/);
  const settings = read('src/components/ProfileSettings.tsx');
  assert.match(settings, /profileLimitLabel\(planStatus\)/);
  assert.match(settings, /No Plus \(R\$ 17\) são 2 perfis \+ 1 Kids/);
});
