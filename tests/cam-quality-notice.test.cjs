// CAM verdadeiro: evidência de fonte ou cinema-sem-digital; digital/
// streaming lançado apaga tag/popup; desconhecido sem tag. Aviso uma
// vez por título/sessão, sem bloquear.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

let cam, media;
before(async () => {
  const esbuild = require('esbuild');
  const load = async (entry) => {
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
      define: { 'import.meta.env.VITE_PROXY_URL': '""' },
      external: ['firebase', 'firebase/*', 'react', 'react-dom'],
    });
    const mod = { exports: {} };
    new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
    return mod.exports;
  };
  cam = await load('src/utils/camQuality');
  media = await load('src/utils/mediaUtils');
});

const TODAY = '2026-12-18';

test('Doutor Destino: cinema lançado sem digital = CAM', () => {
  const evidence = cam.classifyTmdbReleaseEvidence({
    release_dates: { results: [
      { iso_3166_1: 'BR', release_dates: [{ release_date: '2026-12-17', type: 3 }] },
      { iso_3166_1: 'US', release_dates: [
        { release_date: '2026-12-18', type: 3 },
        { release_date: '2027-02-01', type: 4 }, // digital futuro não conta
      ] },
    ] },
    'watch/providers': { results: {} },
  }, TODAY);
  assert.equal(evidence, 'cam');
  assert.equal(cam.resolveCamEvidence({ tmdb: evidence }), 'cam');
});

test('Homem-Aranha: digital/streaming lançado vence CAM velho', () => {
  const byProviders = cam.classifyTmdbReleaseEvidence({
    release_dates: { results: [
      { iso_3166_1: 'BR', release_dates: [{ release_date: '2026-07-30', type: 3 }] },
    ] },
    'watch/providers': { results: { BR: { flatrate: [{ provider_name: 'Max' }] } } },
  }, TODAY);
  assert.equal(byProviders, 'normal');

  const byDigital = cam.classifyTmdbReleaseEvidence({
    release_dates: { results: [
      { iso_3166_1: 'US', release_dates: [
        { release_date: '2026-07-31', type: 3 },
        { release_date: '2026-09-15', type: 4 },
      ] },
    ] },
  }, TODAY);
  assert.equal(byDigital, 'normal');
  // Rótulo CAM velho no card/cache perde p/ evidência normal.
  assert.equal(cam.resolveCamEvidence({ source: 'cam', tmdb: byDigital }), 'normal');
  assert.equal(media.checkIsCam('HOMEM-ARANHA: UM NOVO DIA', 'CAM',
    { id: 969681, type: 'movie', camEvidence: 'normal' }), false);
  assert.equal(media.effectiveQualityForItem(
    { id: 969681, type: 'movie', title: 'HOMEM-ARANHA: UM NOVO DIA', quality: 'CAM', camEvidence: 'normal' }), 'HD');
});

test('desconhecido sem tag: sem hardcode por título, sem evidência', () => {
  assert.equal(media.checkIsCam('HOMEM-ARANHA: UM NOVO DIA'), false);
  assert.equal(media.checkIsCam('HOMEM-ARANHA 4'), false);
  assert.equal(media.checkIsCam('VINGADORES: DOUTOR DESTINO'), false, 'título sozinho não prova');
  assert.equal(cam.classifyTmdbReleaseEvidence(null, TODAY), 'unknown');
  assert.equal(cam.classifyTmdbReleaseEvidence({ release_date: '2026-12-18' }, TODAY), 'unknown');
  assert.equal(cam.classifyTmdbReleaseEvidence({
    release_dates: { results: [{ iso_3166_1: 'BR', release_dates: [{ release_date: '2027-01-01', type: 3 }] }] },
  }, TODAY), 'unknown', 'só futuro não marca');
  assert.equal(cam.resolveCamEvidence({}), 'unknown');
});

test('fonte explícita CAM conta; HD padrão inventado não prova normal', () => {
  assert.equal(cam.classifySourceQuality('CAM'), 'cam');
  assert.equal(cam.classifySourceQuality('HDTS'), 'cam');
  assert.equal(cam.classifySourceQuality(undefined, 'Filme [CAM]'), 'cam');
  assert.equal(cam.classifySourceQuality('HD'), 'unknown');
  assert.equal(cam.classifySourceQuality('1080p', null, true), 'normal');
  assert.equal(cam.classifySourceQuality('WEB-DL', null, true), 'normal');
});

test('candidato: marcado CAM ou filme recente; série só fonte explícita', () => {
  assert.equal(cam.isCamCandidate({ type: 'movie', quality: 'CAM', year: 2020 }, TODAY), true);
  assert.equal(cam.isCamCandidate({ type: 'movie', releaseDate: '2026-12-17' }, TODAY), true);
  assert.equal(cam.isCamCandidate({ type: 'movie', releaseDate: '2024-01-01' }, TODAY), false);
  assert.equal(cam.isCamCandidate({ type: 'series', releaseDate: '2026-12-17' }, TODAY), false);
  assert.equal(cam.isCamCandidate({ type: 'series', quality: 'CAM' }, TODAY), true);
});

test('aviso uma vez por título/sessão', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
  };
  const key = cam.camNoticeSessionKey('movie', 123, 'Filme');
  assert.equal(cam.hasSeenCamNotice(key, storage), false);
  cam.markCamNoticeSeen(key, storage);
  assert.equal(cam.hasSeenCamNotice(key, storage), true);
  assert.notEqual(cam.camNoticeSessionKey('movie', 124, 'Filme'), key);
  assert.notEqual(cam.camNoticeSessionKey('series', 123, 'Filme'), key);
});

test('fiação: mesma evidência em capa/detalhes/modal e aviso não bloqueia', () => {
  const notice = read('src/components/CamQualityNotice.tsx');
  assert.match(notice, /ainda está no cinema/);
  assert.match(notice, /nenhuma plataforma de streaming/);
  assert.match(notice, /Entendi, assistir mesmo assim/);
  assert.match(read('src/pages/DetailsPage.tsx'), /<CamQualityNotice/);
  assert.match(read('src/pages/DetailsPage.tsx'), /classifyTmdbReleaseEvidence\(details/);
  assert.match(read('src/components/VideoPlayerModal.tsx'), /<CamQualityNotice/);
  assert.match(read('src/components/VideoPlayerModal.tsx'), /camEvidence === 'normal'/);
  assert.match(read('src/services/tmdb.ts'), /watch\/providers/);
  for (const file of [
    'src/components/ContentRow.tsx', 'src/pages/HomePage.tsx',
    'src/pages/GlobalSearchPage.tsx', 'src/pages/GlobalCatalogPage.tsx',
    'src/pages/ProviderPage.tsx', 'src/components/SagasPage.tsx',
  ]) {
    assert.match(read(file), /isCamForItem\(/, file);
  }
  assert.doesNotMatch(read('src/utils/mediaUtils.ts'), /HOMEM-ARANHA: UM NOVO DIA/);
  assert.doesNotMatch(read('src/data.ts'), /quality: "CAM"/);
});
