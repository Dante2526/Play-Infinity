// Status bar imersiva estilo HBO Max: capa continua sob a barra
// transparente (sem faixa escura), header desce pelo inset nativo.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let safeArea;

before(async () => {
  const entry = 'src/utils/safeArea';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    safeArea = mod.exports;
  } catch {
    try {
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      safeArea = require(tmp);
    } catch {
      safeArea = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('applyNativeInsets publica --pi-native-top e clampa absurdos', () => {
  const vars = {};
  const target = { style: { setProperty: (k, v) => { vars[k] = v; } } };
  assert.equal(safeArea.applyNativeInsets(target, { top: 28, left: 0, right: 12 }), 28);
  assert.equal(vars['--pi-native-top'], '28px');
  assert.equal(vars['--pi-native-right'], '12px');
  assert.equal(safeArea.applyNativeInsets(target, { top: 9999 }), 120);
  assert.equal(safeArea.applyNativeInsets(target, { top: -5 }), 0);
  assert.equal(safeArea.applyNativeInsets(null, { top: 24 }), 24);
});

test('Android: edge-to-edge sem padding-top, icones claros, insets p/ JS', () => {
  const main = read('android/app/src/main/java/com/playinfinity/app/MainActivity.java');
  assert.match(main, /SystemBarStyle\.dark\(Color\.TRANSPARENT\)/);
  assert.match(main, /getCustomPaddingTop\(\) != null \? StatusBarPlugin\.getCustomPaddingTop\(\) : 0/);
  assert.match(main, /piInsetsChanged/);
  assert.doesNotMatch(main, /: insets\.top;/);
  const plugin = read('android/app/src/main/java/com/playinfinity/app/StatusBarPlugin.java');
  assert.match(plugin, /public void getInsets/);
  assert.match(plugin, /setAppearanceLightStatusBars\(!lightIcons\)/);
  const styles = read('android/app/src/main/res/values/styles.xml');
  assert.match(styles, /android:statusBarColor">@android:color\/transparent/);
  assert.match(styles, /android:windowLightStatusBar">false/);
});

test('web: safe-area vars, header com gradiente e hero sob a barra', () => {
  const css = read('src/index.css');
  assert.match(css, /--pi-safe-top: max\(env\(safe-area-inset-top/);
  const app = read('src/App.tsx');
  assert.match(app, /applyNativeInsets\(document\.documentElement/);
  assert.match(app, /pt-\[calc\(var\(--pi-safe-top\)\+0\.75rem\)\][^"]*bg-gradient-to-b from-black\/60/);
  const home = read('src/pages/HomePage.tsx');
  assert.match(home, /inset-x-0 top-0 h-44 bg-gradient-to-b from-black\/60/);
  const index = read('index.html');
  assert.match(index, /viewport-fit=cover/);
  assert.match(index, /apple-mobile-web-app-status-bar-style" content="black-translucent"/);
});
