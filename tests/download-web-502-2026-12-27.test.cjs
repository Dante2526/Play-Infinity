// Download web 502 em todas as cópias (2026-12-27): StreamTape e
// MixDrop responderam 502 na sonda e não havia terceira fonte.
// Três furos: (1) merge do lookup descartava a fonte Saimo
// (cleanCatalogFileId rejeita ':' do alvo namespaced) sempre que
// MixDrop/StreamTape existiam; (2) CDN 206 com CL=total na sonda de
// 1 byte virava 502 de framing mesmo com mídia viva; (3) cliente web
// desistia sem buscar candidatos frescos (fileId do snapshot morto).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const { proxyMediaFraming } = loadProduction('server/utils/proxyStream.ts', ['proxyMediaFraming'], {});

test('framing download: 206 CL=total tolerado só com a flag, CL sintetizado do span', () => {
  const base = {
    status: 206,
    contentLength: '1000000',
    contentRange: 'bytes 0-0/1000000',
    requestedRange: 'bytes=0-0',
  };
  assert.equal(proxyMediaFraming(base).ok, false, 'streaming segue estrito');
  const ok = proxyMediaFraming({ ...base, tolerateFullContentLength: true });
  assert.equal(ok.ok, true);
  assert.equal(ok.contentLength, 1, 'CL servido é o span, nunca o total');
  assert.equal(ok.expectedBytes, 1, 'pipe corta o excedente');
  // CL mentiroso diferente do total continua inválido.
  assert.equal(proxyMediaFraming({ ...base, contentLength: '999', tolerateFullContentLength: true }).ok, false);
});

test('fiação: tolerância só no download MixDrop/StreamTape', () => {
  const mix = read('server/routes/mixdrop.ts');
  assert.equal((mix.match(/tolerateFullContentLength: true/g) || []).length, 2, 'fetch + retry do download');
  const tape = read('server/services/streamtapeMediaProxy.ts');
  assert.match(tape, /tolerateFullContentLength: Boolean\(options\.downloadFilename\)/);
});

test('lookup: fonte Saimo sobrevive ao merge com MixDrop/StreamTape', () => {
  const lookup = read('server/routes/encontreiLookup.ts');
  assert.match(lookup, /provider === "saimo"[\s\S]{0,300}saimo:\\d\{1,10\}/, 'alvo namespaced validado sem cleanCatalogFileId');
  assert.match(lookup, /for \(const s of saimoSources\) pushSource\(s\.provider, s\.fileId, s\.source, s\.audio\)/);
});

test('cliente web: todas 502 busca candidatos frescos 1x e sonda só os novos', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /checkMovieDownloadAvailability\(meta\.tmdbId, meta\.title, \{ refresh: true \}\)/);
  assert.match(svc, /checkEpisodeDownloadAvailability\(meta\.tmdbId, meta\.season \|\| 1, meta\.episode \|\| 1, meta\.title, \{ refresh: true \}\)/);
  assert.match(svc, /const freshUrls = \(fresh\.downloadUrls \|\| \[\]\)\.filter\(\(u\) => !tried\.has\(u\)\)/);
  assert.match(svc, /await probeCandidates\(freshUrls\)/);
  assert.match(svc, /findEpisode\(tmdbId, season, episode, opts\?\.refresh === true, seriesTitle\)/);
});
