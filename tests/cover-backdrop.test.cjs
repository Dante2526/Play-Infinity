// Cobertura com imagem de fundo que segura até a reprodução confirmar:
// cadeia still→backdrop→poster→imagem, gradiente sem imagem, nenhum
// failsafe de tempo revelando tela preta (abertura/transição, retomada,
// seek) e erro final sobre a imagem com saída clicável.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let cover;

before(async () => {
  const entry = 'src/components/player/coverBackdropHelpers';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    cover = mod.exports;
  } catch {
    try {
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      cover = require(tmp);
    } catch {
      // CI sem bun: Node importa o .ts direto (type stripping).
      cover = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('cadeia de candidatas: ordem, sem vazias nem duplicatas', () => {
  assert.deepEqual(
    cover.normalizeCoverImageCandidates(['still.jpg', null, 'backdrop.jpg', 'still.jpg', '  ', undefined, 'poster.jpg']),
    ['still.jpg', 'backdrop.jpg', 'poster.jpg'],
  );
  assert.deepEqual(cover.normalizeCoverImageCandidates(null), []);
  assert.deepEqual(cover.normalizeCoverImageCandidates([]), []);
});

test('falha é por URL: próxima candidata entra; URL nova não herda falha', () => {
  const chain = ['still.jpg', 'backdrop.jpg', 'poster.jpg'];
  assert.equal(cover.pickCoverImage(chain, new Set()), 'still.jpg');
  assert.equal(cover.pickCoverImage(chain, new Set(['still.jpg'])), 'backdrop.jpg');
  assert.equal(cover.pickCoverImage(chain, ['still.jpg', 'backdrop.jpg']), 'poster.jpg');
  assert.equal(cover.pickCoverImage(chain, new Set(chain)), null, 'todas falharam: gradiente, não preto');
  // Troca de episódio: still novo não está no conjunto de falhas antigo.
  assert.equal(cover.pickCoverImage(['still-ep2.jpg', 'backdrop.jpg'], new Set(['still.jpg'])), 'still-ep2.jpg');
  assert.equal(cover.pickCoverImage([], new Set()), null);
});

test('wiring: nenhuma cobertura expira por tempo revelando preto', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const overlay = read('src/components/player/ModalLoadingOverlay.tsx');
  const resume = read('src/components/player/SkinResumeCover.tsx');
  const backdrop = read('src/components/player/CoverBackdrop.tsx');

  for (const [name, src] of [['modal', modal], ['skin', skin], ['overlay', overlay], ['resume', resume]]) {
    assert.doesNotMatch(src, /COVER_MAX_MS|transitionCoverExpired/, `${name}: sem failsafe de cobertura`);
  }
  assert.doesNotMatch(modal, /finishTransitionRef\.current\("timeout"\)/, 'transição não encerra por relógio');
  assert.doesNotMatch(skin, /endResumeRef\.current\("timeout"\)/, 'retomada não encerra por relógio');

  // Imagem com cadeia em todas as coberturas + erro final.
  assert.match(overlay, /<CoverBackdrop imageUrls=\{imageUrls\} \/>/);
  assert.match(resume, /<CoverBackdrop imageUrls=\{imageUrls\} \/>/);
  assert.match(modal, /imageUrls=\{transitionCover \? \[transitionImageUrl, backdropUrl, posterUrl, imageUrl\] : \[backdropUrl, posterUrl, imageUrl\]\}/);
  assert.equal((skin.match(/imageUrls=\{\[backdropUrl, posterUrl, imageUrl\]\}/g) || []).length, 2, 'retomada e seek com cadeia');
  assert.match(modal, /<CoverBackdrop imageUrls=\{\[transitionImageUrl, backdropUrl, posterUrl, imageUrl\]\} \/>/, 'erro final sobre a imagem');
  assert.match(modal, /Voltar ao Catálogo/, 'saída do erro final continua clicável');

  // Gradiente sempre presente por baixo da imagem (nunca preto nu) e
  // falha de uma URL só avança a cadeia.
  assert.match(backdrop, /radial-gradient/);
  assert.match(backdrop, /pickCoverImage\(candidates, failedUrls\)/);
  assert.match(backdrop, /onError=/);

  // Estágio sobre a imagem no overlay; sem rótulo duplicado embaixo.
  assert.match(overlay, /loadingStageLabel\(elapsedMs, \{ verifyingServers \}\)/);
  assert.match(overlay, /transitionStageLabel\(elapsedMs\)/);
  assert.doesNotMatch(modal, /absolute bottom-6[\s\S]{0,200}Conectando|loadingStageLabel\(loadingElapsedMs/);
  // Relógio da espera não reinicia na troca de episódio/servidor.
  assert.match(overlay, /\}, \[show\]\);/);
});
