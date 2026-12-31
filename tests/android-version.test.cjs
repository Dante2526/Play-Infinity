// Versão Android consistente, sem rede — com a trava inteligente
// do Build Android (scripts/android-build-needed.cjs), nem todo
// envio gera APK/AAB: o app Capacitor carrega o site remoto, então
// versão web (package.json) avança sem mexer no app instalado.
// Regras que continuam valendo:
//   - versionName (gradle) é semver e nunca fica À FRENTE da versão
//     web; quando um build Android disparar, ele sobe para a versão
//     web vigente.
//   - versionCode só sobe quando Android builda, sempre maior que o
//     último já gerado (Play Console rejeita código repetido; APK na
//     VPS com código velho não atualiza por cima). Piso abaixo =
//     último código gerado; ao bumpar, suba o piso junto.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const gradle = fs.readFileSync(path.join(root, 'android/app/build.gradle'), 'utf8');

// Último versionCode gerado (v1.5.206). Nunca reutilizar nem descer.
const VERSION_CODE_FLOOR = 232;

function gradleValue(re, label) {
  const m = re.exec(gradle);
  assert.ok(m, `${label} não encontrado em android/app/build.gradle`);
  return m[1];
}

function semver(v, label) {
  assert.match(v, /^\d+\.\d+\.\d+$/, `${label} deve ser semver x.y.z (veio ${v})`);
  return v.split('.').map(Number);
}

test('versionName (gradle) é semver e não passa da versão web', () => {
  const versionName = gradleValue(/versionName\s+"([^"]+)"/, 'versionName');
  const native = semver(versionName, 'versionName');
  const web = semver(pkg.version, 'package.json version');
  const cmp = native[0] - web[0] || native[1] - web[1] || native[2] - web[2];
  assert.ok(
    cmp <= 0,
    `versionName ${versionName} à frente da versão web ${pkg.version} — bump nativo tem que acompanhar a web vigente, nunca passar dela`,
  );
});

test('versionCode inteiro, nunca abaixo do último gerado', () => {
  const versionCode = Number(gradleValue(/versionCode\s+(\d+)/, 'versionCode'));
  assert.ok(Number.isInteger(versionCode) && versionCode > 0, 'versionCode inteiro > 0');
  assert.ok(
    versionCode >= VERSION_CODE_FLOOR,
    `versionCode ${versionCode} abaixo do piso ${VERSION_CODE_FLOOR} (último gerado) — Play Console rejeita e APK não atualiza por cima`,
  );
});
