/**
 * Tela azul anti-cópia de embed (cliente em TV, 2026-12-29):
 * "This website copies videos without permission / To watch this video,
 * open it on the original website in a regular browser."
 * Host do embed recusa exibir fora do site dele. Fonte morta pra nós:
 * detectar e cair pra outro servidor, nunca deixar o aviso pro cliente.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

async function loadPlayerErrorPage() {
  const output = await esbuild.build({
    entryPoints: [path.join(root, 'server/services/playerErrorPage.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const filename = path.join(root, 'tests/virtual-playerErrorPage-anticopy.cjs');
  const m = new Module(filename, module);
  m.filename = filename; m.paths = module.paths;
  m._compile(output.outputFiles[0].text, filename);
  return m.exports;
}

test('detector reconhece a tela azul e não marca player normal', async () => {
  const { isAntiCopyBlockPage } = await loadPlayerErrorPage();
  assert.equal(isAntiCopyBlockPage('This website copies videos without permission'), true);
  assert.equal(isAntiCopyBlockPage('To watch this video, open it on the original website in a regular browser.'), true);
  assert.equal(isAntiCopyBlockPage('<video src="x.m3u8"></video> jwplayer'), false);
  assert.equal(isAntiCopyBlockPage(''), false);
  assert.equal(isAntiCopyBlockPage(null), false);
});

test('probe do embed marca anti-cópia como alvo quebrado (alive=false)', () => {
  const src = read('server/services/embedPlayerProxy.ts');
  assert.match(src, /isAntiCopyBlockPage\(targetSnippet\)/);
});

test('sanitizador do embed escaneia texto renderizado e avisa o pai', () => {
  const src = read('server/services/embedPlayerProxy.ts');
  assert.match(src, /EMBED_ANTI_COPY_BLOCK/);
  assert.match(src, /copies videos without permission/);
  assert.match(src, /window\.top\.postMessage/);
});

test('Live troca de servidor ao receber EMBED_ANTI_COPY_BLOCK', () => {
  const src = read('src/components/LivePlayerModal.tsx');
  assert.match(src, /EMBED_ANTI_COPY_BLOCK/);
  assert.match(src, /switchToNextServerRef\.current\('tela anti-cópia do embed'\)/);
  assert.match(src, /\[selectedServerIndex\]: 'dead'/);
});

test('VIP: looksBlocked e watchdog tratam anti-cópia como indisponível', () => {
  const src = read('server/routes/myembedRoutes.ts');
  assert.match(src, /isAntiCopyBlockPage\(lower\)/);
  assert.match(src, /reason: "anti_copy_block"/);
});
