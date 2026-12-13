// Versão Android consistente, sem rede: versionName do Gradle tem que
// ser a versão do package.json e o versionCode tem que acompanhar o bump
// (Play Console rejeita versionCode repetido; APK publicado na VPS com
// código velho não atualiza por cima). Antes nada verificava isso —
// esquecer o versionCode só aparecia na hora de subir pra loja.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const gradle = fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8');

function gradleValue(re, label) {
  const m = re.exec(gradle);
  assert.ok(m, `${label} não encontrado em android/app/build.gradle`);
  return m[1];
}

test('versionName (gradle) == version (package.json), semver válido', () => {
  const versionName = gradleValue(/versionName\s+"([^"]+)"/, 'versionName');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json version deve ser semver x.y.z');
  assert.equal(versionName, pkg.version,
    'bump de versão tem que mexer nos dois: package.json e android/app/build.gradle');
});

test('versionCode é inteiro positivo e acompanha a convenção da série 1.5.x', () => {
  const versionCode = Number(gradleValue(/versionCode\s+(\d+)/, 'versionCode'));
  assert.ok(Number.isInteger(versionCode) && versionCode > 0, 'versionCode inteiro > 0');
  const [major, minor, patch] = pkg.version.split('.').map(Number);
  // Convenção vigente (histórico: 1.5.47→179 ... 1.5.57→189): cada patch
  // sobe o código em 1, com base 132 no 1.5.0. Se a série mudar
  // (ex.: 1.6.0), este teste falha de propósito: defina a nova base aqui
  // garantindo código MAIOR que o último publicado, nunca igual/menor.
  assert.equal(`${major}.${minor}`, '1.5',
    'série nova: atualize a base do versionCode neste teste (código sempre crescente)');
  assert.equal(versionCode, 132 + patch,
    `versionCode esperado ${132 + patch} para ${pkg.version} (veio ${versionCode}) — esqueceu de bumpar o gradle?`);
});
