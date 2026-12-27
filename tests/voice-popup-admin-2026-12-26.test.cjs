/**
 * Card de novidade do modo de voz (2026-12-26): pop-up próprio no sistema
 * de pop-ups do admin (liga/desliga e edita em Pop-ups & Indicações),
 * ligado por padrão, config antiga sem ele entra pelo padrão e o admin
 * desligando some. Revisão Play Store/TV: manifesto não exige microfone,
 * touchscreen nem leanback (TV sem entrada de som instala e usa normal),
 * banner/LEANBACK_LAUNCHER presentes e política de privacidade declara
 * o microfone opcional + envio do áudio pra transcrição.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
async function loadTs(rel, virtualName) {
  const out = await esbuild.build({
    entryPoints: [path.join(__dirname, '..', rel)],
    bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false,
  });
  const filename = path.join(__dirname, virtualName);
  const m = new Module(filename, module);
  m.filename = filename; m.paths = module.paths;
  m._compile(out.outputFiles[0].text, filename);
  return m.exports;
}

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let POP;
before(async () => { POP = await loadTs('src/utils/appPopups.ts', 'virtual-app-popups-voz.cjs'); });

test('voz: card ligado por padrão, explica comandos e que é opcional sem microfone', () => {
  const defaults = POP.mergeAppPopupsConfig(null);
  const voz = defaults.find((p) => p.id === 'voz');
  assert.ok(voz, 'card de voz existe');
  assert.equal(voz.template, 'voice');
  assert.equal(voz.enabled, true);
  assert.match(voz.title, /voz/i);
  assert.match(voz.body, /pausar/);
  assert.match(voz.body, /próximo episódio/);
  assert.match(voz.body, /Infinity/);
  assert.match(voz.body, /opcional/i);
  assert.match(voz.body, /sem microfone/i);
  assert.ok(voz.body.length <= 600, 'corpo cabe no teto do merge');
  // Fila: indicação → quadrinhos → voz.
  assert.deepEqual(defaults.filter((p) => p.enabled).map((p) => p.id), ['indicacao', 'quadrinhos', 'voz']);
});

test('voz: config antiga sem o card entra ligado; admin desligando some; texto editado vale', () => {
  const oldSaved = POP.mergeAppPopupsConfig({ popups: [{ id: 'indicacao', enabled: true }] });
  assert.equal(oldSaved.find((p) => p.id === 'voz').enabled, true, 'config antiga ganha o card ligado');

  const off = POP.mergeAppPopupsConfig({ popups: [{ id: 'voz', enabled: false }] });
  assert.equal(off.find((p) => p.id === 'voz').enabled, false, 'admin desliga');
  assert.equal(POP.visibleAppPopups(off, 'u1', () => false).some((p) => p.id === 'voz'), false);

  const edited = POP.mergeAppPopupsConfig({ popups: [
    { id: 'voz', enabled: true, template: 'voice', title: 'Fale com o app', body: 'Texto do admin', ctaLabel: 'Beleza' },
  ] });
  const voz = edited.find((p) => p.id === 'voz');
  assert.equal(voz.title, 'Fale com o app');
  assert.equal(voz.body, 'Texto do admin');
  assert.equal(voz.ctaLabel, 'Beleza');
});

test('voz: fiação admin + app (label no painel, ícone Mic no card)', () => {
  assert.match(read('src/components/admin/AdminPopupsReferrals.tsx'),
    /popup\.template === "voice" \? "Modo de voz/, 'label do modo de voz no admin');
  const popup = read('src/components/AppPopup.tsx');
  assert.match(popup, /current\.template === "voice" \? Mic/, 'ícone Mic no card de voz');
});

test('play store/tv: microfone, touchscreen e leanback opcionais; banner e launcher de TV presentes', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  for (const feature of ['android.hardware.microphone', 'android.hardware.touchscreen', 'android.software.leanback', 'android.hardware.wifi']) {
    assert.match(manifest, new RegExp(`<uses-feature android:name="${feature.replace(/\./g, '\\.')}" android:required="false" />`),
      `${feature} opcional (TV sem o hardware instala)`);
  }
  assert.match(manifest, /android\.permission\.RECORD_AUDIO/, 'permissão declarada pro modo de voz');
  assert.match(manifest, /android\.intent\.category\.LEANBACK_LAUNCHER/, 'launcher de TV');
  assert.match(manifest, /android:banner="@drawable\/tv_banner"/, 'banner de TV');
  // Banner gerado no build (PNG não versionado).
  assert.match(read('android/app/build.gradle'), /generateTvBanner/, 'banner nasce no preBuild');
  // TV nunca pede microfone na abertura (só no botão de voz).
  const main = read('android/app/src/main/java/com/playinfinity/app/MainActivity.java');
  assert.match(main, /!isTelevisionDevice\(\)[\s\S]{0,200}RECORD_AUDIO/, 'abertura em TV não pede microfone');
});

test('play store: política de privacidade declara microfone opcional e transcrição', () => {
  const privacy = read('src/pages/PrivacyPolicyPage.tsx');
  assert.match(privacy, /Comandos de Voz \(opcional\)/);
  assert.match(privacy, /áudio captado enquanto o assistente estiver ligado/);
  assert.match(privacy, /não grava nem armazena esse áudio/);
  assert.match(privacy, /Negar o microfone não bloqueia/);
  assert.match(privacy, /TVs sem entrada de som/);
});
