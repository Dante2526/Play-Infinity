// Trava inteligente do Build Android: só gera APK/AAB quando a
// mudança é nativa/empacotada. O app Capacitor carrega o site
// remoto (server.url), então web/servidor não precisa de app novo.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { decide, nativeDepsChanged } = require('../scripts/android-build-needed.cjs');

const push = (changedFiles, extra = {}) => decide({ event: 'push', changedFiles, ...extra });

test('só web/servidor/testes/docs não dispara Android', () => {
  const r = push([
    'src/components/Home.tsx',
    'server/routes/catalog.ts',
    'tests/catalog.test.cjs',
    'docs/adr/0001.md',
    'index.html',
    'public/manifest.json',
  ]);
  assert.equal(r.needed, false);
});

test('bump de versão web (package.json sem dep nativa) não dispara', () => {
  assert.equal(push(['package.json']).needed, false);
  assert.equal(
    nativeDepsChanged(
      { version: '1.5.95', dependencies: { '@capacitor/core': '^8.5.2', react: '^19.0.0' } },
      { version: '1.5.96', dependencies: { '@capacitor/core': '^8.5.2', react: '^19.1.0' } },
    ),
    null,
  );
});

test('android/** dispara (nativo, manifesto, bump versionCode)', () => {
  assert.equal(push(['android/app/build.gradle']).needed, true);
  assert.equal(push(['android/app/src/main/AndroidManifest.xml']).needed, true);
  assert.equal(push(['android/app/google-services.json']).needed, true);
});

test('capacitor.config, offline.html empacotado e assets disparam', () => {
  assert.equal(push(['capacitor.config.ts']).needed, true);
  assert.equal(push(['public/offline.html']).needed, true);
  assert.equal(push(['assets/icon.png']).needed, true);
  assert.equal(push(['assets/splash.png']).needed, true);
});

test('plugin/dependência Capacitor nova ou atualizada dispara', () => {
  const changed = nativeDepsChanged(
    { dependencies: { '@capacitor/core': '^8.5.2' } },
    { dependencies: { '@capacitor/core': '^8.6.0', '@capacitor/camera': '^8.0.0' } },
  );
  assert.ok(changed);
  assert.equal(push(['package.json', 'package-lock.json'], { depsChanged: changed }).needed, true);
  assert.equal(push(['package-lock.json'], { lockMentionsNative: true }).needed, true);
  assert.equal(push(['package-lock.json'], { lockMentionsNative: false }).needed, false);
});

test('misto web + nativo dispara', () => {
  assert.equal(push(['src/App.tsx', 'android/app/src/main/java/MainActivity.java']).needed, true);
});

test('caminho desconhecido dispara (fail-safe)', () => {
  assert.equal(push(['arquivo-novo-na-raiz.xyz']).needed, true);
  assert.equal(push([]).needed, true);
});

test('workflow_dispatch sempre builda (forçar manual)', () => {
  assert.equal(decide({ event: 'workflow_dispatch', changedFiles: ['src/App.tsx'] }).needed, true);
});

test('workflow usa a trava, retenção curta e não duplica artefato APK', () => {
  const yml = fs.readFileSync(
    path.resolve(__dirname, '..', '.github/workflows/build-android.yml'),
    'utf8',
  );
  assert.match(yml, /android-build-needed\.cjs/, 'decisão pela trava');
  assert.match(yml, /if: needs\.decide\.outputs\.needed == 'true'/, 'build só se needed');
  assert.match(yml, /retention-days: 7/, 'AAB com retenção curta (cota de artefatos)');
  assert.doesNotMatch(yml, /name: app-release-apk/, 'APK não vira artefato duplicado (vai pra VPS)');
  assert.match(yml, /workflow_dispatch/, 'gatilho manual mantido');
});
