const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');

async function loadTmdb() {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src/services/tmdb.ts')],
    bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false,
    plugins: [{
      name: 'stub',
      setup(build) {
        build.onResolve({ filter: /(?:\.\.\/data|\.\.\/utils\/apiBaseUrl|\.\.\/utils\/mediaUtils)$/ }, (args) => ({ path: args.path, namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const UNAVAILABLE_SEASONS={}; export const getApiBaseUrl=()=>" "; export const titleSimilarity=()=>0;',
        }));
      },
    }],
  });
  const virtualName = path.join(ROOT, 'tests', 'virtual-tmdb-trailer.cjs');
  const m = new Module(virtualName, module);
  m.filename = virtualName; m.paths = module.paths;
  m._compile(out.outputFiles[0].text, virtualName);
  return m.exports;
}

const V = (key, name, iso, extra = {}) => ({ id: key, key, site: 'YouTube', type: 'Trailer', name, iso_639_1: iso, official: true, ...extra });

test('trailer: PT-BR vence inglês mesmo sem marcador dub/leg e contra EN Dub/Sub', async () => {
  const { rankAndFormatTrailerVideos, hasPortugueseTrailer } = await loadTmdb();
  // Caso que quebrava: PT sem marcador (1200+800+300) perdia p/ EN "Dub" (3000+800+300).
  let ranked = rankAndFormatTrailerVideos([
    V('endub01', 'Official Dub Trailer', 'en'),
    V('ptplain', 'Trailer Oficial', 'pt', { iso_3166_1: 'BR' }),
  ]);
  assert.equal(ranked[0].key, 'ptplain');
  assert.equal(ranked[1].isDubbed, false, 'dub em inglês não ganha selo Dublado PT-BR');
  assert.equal(hasPortugueseTrailer(ranked), true);

  ranked = rankAndFormatTrailerVideos([
    V('ensub01', 'Official Sub Trailer', 'en'),
    V('ptplain', 'Trailer Oficial', 'pt'),
  ]);
  assert.equal(ranked[0].key, 'ptplain');
  assert.equal(ranked[1].isSubtitled, false, 'sub em inglês não ganha selo Legendado PT-BR');
});

test('trailer: dentro do português dublado > legendado > sem marcador; PT-BR > PT-PT > EN', async () => {
  const { rankAndFormatTrailerVideos } = await loadTmdb();
  const ranked = rankAndFormatTrailerVideos([
    V('enoff01', 'Official Trailer', 'en'),
    V('ptpt001', 'Trailer Dobrado', 'pt', { iso_3166_1: 'PT' }),
    V('ptleg01', 'Trailer Legendado', 'pt', { iso_3166_1: 'BR' }),
    V('ptdub01', 'Trailer Dublado', 'pt', { iso_3166_1: 'BR' }),
    V('ptpln01', 'Trailer Oficial', 'pt', { iso_3166_1: 'BR' }),
  ]);
  assert.deepEqual(ranked.map(v => v.key), ['ptdub01', 'ptleg01', 'ptpln01', 'ptpt001', 'enoff01']);
  assert.equal(ranked[0].isDubbed, true);
  assert.equal(ranked[1].isSubtitled, true);
});

test('trailer: português registrado com iso en/null pelo nome conta como PT-BR', async () => {
  const { rankAndFormatTrailerVideos } = await loadTmdb();
  const ranked = rankAndFormatTrailerVideos([
    V('enoff01', 'Official Trailer', 'en'),
    V('misreg1', 'Trailer Oficial Dublado', 'en'),
    V('misreg2', 'Trailer Legendado', null),
  ]);
  assert.equal(ranked[0].key, 'misreg1');
  assert.equal(ranked[0].language, 'pt');
  assert.equal(ranked[2].key, 'enoff01');
});

test('trailer: teaser PT vence trailer EN; clip/short PT não rouba de trailer EN; sem PT cai inglês', async () => {
  const { rankAndFormatTrailerVideos, hasPortugueseTrailer } = await loadTmdb();
  let ranked = rankAndFormatTrailerVideos([
    V('enoff01', 'Official Trailer', 'en'),
    V('ptteas1', 'Teaser Dublado', 'pt', { type: 'Teaser' }),
  ]);
  assert.equal(ranked[0].key, 'ptteas1', 'teaser em português antes de trailer em inglês');

  ranked = rankAndFormatTrailerVideos([
    V('ptclip1', 'Clipe Dublado', 'pt', { type: 'Clip' }),
    V('enoff01', 'Official Trailer', 'en'),
  ]);
  assert.equal(ranked[0].key, 'enoff01', 'clip não é trailer');

  ranked = rankAndFormatTrailerVideos([
    V('jaoff01', 'Official Trailer', 'ja'),
    V('null001', 'Official Trailer', null),
    V('enoff01', 'Official Trailer', 'en'),
  ]);
  assert.equal(ranked[0].key, 'enoff01', 'sem português, inglês é o fallback');
  assert.equal(hasPortugueseTrailer(ranked), false);
});

test('trailer: título localizado + Trailer oficial vence inglês mesmo com iso errado no TMDB', async () => {
  const { rankAndFormatTrailerVideos, hasBrazilianTrailer, hasPortugueseTrailer } = await loadTmdb();
  // Caso Em Nome de Outro: o vídeo PT-BR não diz "dublado" no título.
  // Se o TMDB o registrar com iso es/en, o título localizado distinto
  // do original + "Trailer oficial" ainda é evidência de português.
  const ranked = rankAndFormatTrailerVideos([
    V('drVqSxPSa6w', 'PROXIES | Official Trailer | Netflix', 'en'),
    V('AUjuS7oBlh8', 'Em Nome de Outro | Trailer oficial | Netflix', 'es'),
  ], { localizedTitle: 'Em Nome de Outro', originalTitle: 'En nombre de otro' });
  assert.equal(ranked[0].key, 'AUjuS7oBlh8');
  assert.equal(ranked[0].locale, 'pt');
  assert.equal(ranked[0].isDubbed, false, 'sem marcador, não promete dublado');
  assert.equal(hasPortugueseTrailer(ranked), true);
  assert.equal(hasBrazilianTrailer(ranked), false, 'região não provada não encerra a busca PT-BR');

  // Clip/teaser PT-BR não encerra: trailer PT-BR oficial ainda é buscado.
  const teaserOnly = rankAndFormatTrailerVideos([
    V('ptteas1', 'Teaser Dublado', 'pt', { type: 'Teaser', iso_3166_1: 'BR' }),
    V('ptclip1', 'Clipe Dublado', 'pt', { type: 'Clip', iso_3166_1: 'BR' }),
  ]);
  assert.equal(hasBrazilianTrailer(teaserOnly), false);
  assert.equal(hasPortugueseTrailer(teaserOnly), true, 'teaser PT conta como português');
  const clipOnly = rankAndFormatTrailerVideos([
    V('ptclip1', 'Clipe Dublado', 'pt', { type: 'Clip', iso_3166_1: 'BR' }),
  ]);
  assert.equal(hasPortugueseTrailer(clipOnly), false, 'clip não é trailer');
});

test('trailer: PT-BR > português sem região > PT-PT > inglês, com locale na saída', async () => {
  const { rankAndFormatTrailerVideos } = await loadTmdb();
  const ranked = rankAndFormatTrailerVideos([
    V('enoff01', 'Official Trailer', 'en'),
    V('ptpt001', 'Trailer Oficial', 'pt', { iso_3166_1: 'PT' }),
    V('ptunk01', 'Trailer Legendado', null),
    V('ptbr001', 'Trailer Oficial', 'pt', { iso_3166_1: 'BR' }),
  ]);
  assert.deepEqual(ranked.map(v => v.key), ['ptbr001', 'ptunk01', 'ptpt001', 'enoff01']);
  assert.deepEqual(ranked.map(v => v.locale), ['pt-BR', 'pt', 'pt-PT', 'en']);
});

test('trailer: busca pede pt e en/null; sem PT-BR no TMDB chama reserva oficial do YouTube', () => {
  const tmdb = fs.readFileSync(path.join(ROOT, 'src/services/tmdb.ts'), 'utf8');
  assert.match(tmdb, /include_video_language=pt,en,null/);
  assert.match(tmdb, /\/videos\?language=pt-BR&include_video_language=pt/);
  assert.match(tmdb, /\/videos\?language=en-US&include_video_language=en,null/);
  assert.match(tmdb, /\/api\/trailer-youtube-pt\?id=/);
  assert.match(tmdb, /hasBrazilianTrailer\(ranked\)/);
  const details = fs.readFileSync(path.join(ROOT, 'src/pages/DetailsPage.tsx'), 'utf8');
  assert.match(details, /hasBrazilianTrailer\(appendedVideos\)/);
  assert.match(details, /getTrailerList\(identity\.id, identity\.type, \{ \.\.\.trailerContext, appendedRawVideos \}\)/);
});
