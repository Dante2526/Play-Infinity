// Download 502 (Fantasmas S02E01, 2026-12-19): repetir a mesma cópia
// MixDrop 20x prendia o card em "Aguardando na fila" por ~17min.
// Agora 502 rotaciona p/ outra cópia/servidor (MixDrop Vizer/Encontrei,
// StreamTape atrás do mesmo ticket Plus) e encerra honesto.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const dl = loadProduction(
  'src/services/downloadService.ts',
  ['planDownloadRetry', 'downloadAudioKind', 'buildDownloadCandidates', 'buildDownloadCandidateUrls', 'downloadAudioRank', 'DOWNLOAD_HTTP_MAX_RETRIES', 'isRetryableDownloadError', 'downloadRetryDelayMs', 'downloadRetryLabel', 'DOWNLOAD_STALL_MAX_RETRIES'],
  {},
);

const http502 = { name: 'DownloadHttpError', status: 502 };
const A = 'https://x/api/download?url=aaa111&filename=f.mp4';
const B = 'https://x/api/download?url=bbb222&filename=f.mp4';
const C = 'https://x/api/download?url=streamtape%3Accc333&filename=f.mp4';

test('502 rotaciona de cópia em ~1s em vez de repetir a mesma', () => {
  const plan = dl.planDownloadRetry({ err: http502, attempt: 0, currentUrl: A, candidateUrls: [A, B, C] });
  assert.equal(plan.url, B);
  assert.equal(plan.rotated, true);
  assert.equal(plan.delayMs, 1000);
  assert.match(plan.label, /outra fonte/);
  const next = dl.planDownloadRetry({ err: http502, attempt: 1, currentUrl: B, candidateUrls: [A, B, C] });
  assert.equal(next.url, C, 'terceira tentativa é o StreamTape');
});

test('502 encerra honesto: teto curto, nunca fila eterna de 20 retries', () => {
  // 3 cópias: A -> B -> C -> A (1 repetição) -> para.
  assert.ok(dl.planDownloadRetry({ err: http502, attempt: 2, currentUrl: C, candidateUrls: [A, B, C] }));
  assert.equal(dl.planDownloadRetry({ err: http502, attempt: 3, currentUrl: A, candidateUrls: [A, B, C] }), null);
  // Fonte única: 2 retries com backoff e para.
  assert.ok(dl.planDownloadRetry({ err: http502, attempt: 0, currentUrl: A, candidateUrls: [A] }));
  assert.ok(dl.planDownloadRetry({ err: http502, attempt: 1, currentUrl: A, candidateUrls: [A] }));
  assert.equal(dl.planDownloadRetry({ err: http502, attempt: 2, currentUrl: A, candidateUrls: [A] }), null);
  assert.ok(dl.DOWNLOAD_HTTP_MAX_RETRIES <= 4);
  // 429 idem; 404 continua definitivo.
  assert.equal(dl.planDownloadRetry({ err: { name: 'DownloadHttpError', status: 429 }, attempt: 9, currentUrl: A, candidateUrls: [A, B] }), null);
  assert.equal(dl.planDownloadRetry({ err: { name: 'DownloadHttpError', status: 404 }, attempt: 0, currentUrl: A, candidateUrls: [A, B] }), null);
});

test('stall/queda de rede mantém espera longa na mesma fonte (decisão do dono)', () => {
  const plan = dl.planDownloadRetry({ err: { name: 'DownloadStallError' }, attempt: 10, currentUrl: A, candidateUrls: [A, B] });
  assert.equal(plan.url, A);
  assert.equal(plan.rotated, false);
  assert.match(plan.label, /^Rede lenta/);
  assert.equal(dl.planDownloadRetry({ err: { name: 'TypeError' }, attempt: 20, currentUrl: A, candidateUrls: [A] }), null);
});

test('candidatos: cópias dos dois catálogos + StreamTape, dublado primeiro, sem duplicar', () => {
  const urls = dl.buildDownloadCandidateUrls({
    mixdrop: 'aaa111',
    download_sources: [
      { provider: 'mixdrop', fileId: 'aaa111', source: 'encontrei', audio: 'Legendado' },
      { provider: 'streamtape', fileId: 'ccc333', source: 'encontrei', audio: 'Dublado' },
      { provider: 'mixdrop', fileId: 'bbb222', source: 'vizer', audio: 'Dublado' },
      { provider: 'mixdrop', fileId: 'aaa111', source: 'vizer', audio: 'Legendado' },
      { provider: 'streamtape', fileId: 'ddd444', source: 'vizer', audio: '' },
    ],
  }, 'Fantasmas.S02E01.mp4', 'https://play-infinity.stream');
  assert.equal(urls.length, 4);
  assert.match(urls[0], /url=bbb222/, 'MixDrop dublado primeiro');
  assert.match(urls[1], /url=streamtape%3Accc333/, 'StreamTape dublado em seguida');
  assert.match(urls[2], /url=streamtape%3Addd444/, 'desconhecido antes de legendado');
  assert.match(urls[3], /url=aaa111/, 'legendado por último');
  // Sem download_sources (lookup live/legado): campos soltos, só StreamTape também baixa.
  const onlyTape = dl.buildDownloadCandidateUrls(
    { mixdrop: null, streamtape: 'ccc333', audio: 'Dublado', server_audio: { streamtape: 'Dublado' } },
    'f.mp4', 'https://x',
  );
  assert.deepEqual(onlyTape, ['https://x/api/download?url=streamtape%3Accc333&filename=f.mp4']);
  assert.equal(dl.downloadAudioRank('Português'), 1, 'genérico não prova dublagem');
});

test('fiação: chamadores passam candidatos; re-download busca cópias atuais', () => {
  assert.match(read('src/pages/DetailsPage.tsx'), /downloadUrls: info\.downloadUrls/);
  assert.match(read('src/pages/DetailsPage.tsx'), /downloadUrls: movieDownloadInfo\.downloadUrls/);
  assert.match(read('src/services/smartDownloads.ts'), /downloadUrls: info\.downloadUrls/);
  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /checkEpisodeDownloadAvailability\(historyItem\.tmdbId/);
  assert.match(page, /downloadUrls: info\.downloadUrls/);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /planDownloadRetry\(\{[\s\S]{0,200}candidateUrls: meta\.downloadUrls/);
  assert.match(svc, /triggerDirectDownload\(plan\.url/);
  // Esgotado vira interrompido visível (baixar de novo), não some nem fila eterna.
  assert.match(svc, /Servidor respondeu \$\{err\.status \|\| "erro"\} — tente baixar novamente`,\s*\n?\s*"interrupted"/);
});

test('servidor: StreamTape atrás do ticket e MixDrop renova em 429/5xx', () => {
  const tape = read('server/routes/streamtapeRoutes.ts');
  assert.match(tape, /streamtapeRouter\.get\("\/api\/download"/);
  assert.match(tape, /authorizeDownloadRequest\(req, rawUrl, identityKey\)/, 'ticket confere identidade assinada');
  assert.match(tape, /downloadFilename: safeFilename/); // anexo só após validar mídia no proxy
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /claimId: rawUrl/);
  assert.match(mix, /\[401, 403, 404, 410, 429, 500, 502, 503, 504\]/);
  assert.match(mix, /resolveMixdropToken\(fileId, true\)/);
  const lookup = read('server/routes/encontreiLookup.ts');
  assert.match(lookup, /download_sources: buildDownloadSources\(encontreiEp, vizerEp, saimoDownloadEntry/);
  assert.match(lookup, /download_sources: buildDownloadSources\(encontreiMovie, vizerMovie, saimoDownloadEntry/);
});

test('Saimo Turbo é terceira fonte de download (MP4 direto, ticket Plus)', () => {
  const urls = dl.buildDownloadCandidateUrls({
    mixdrop: null,
    download_sources: [
      { provider: 'saimo', fileId: 'saimo:123:tv:2:1:dub', source: 'saimo', audio: 'Dublado' },
      { provider: 'saimo', fileId: 'saimo:123:tv:2:1:leg', source: 'saimo', audio: 'Legendado' },
      { provider: 'saimo', fileId: 'saimo:lixo', source: 'saimo', audio: 'Dublado' },
    ],
  }, 'Fantasmas.S02E01.mp4', 'https://x');
  assert.deepEqual(urls, [
    'https://x/api/download?url=saimo%3A123%3Atv%3A2%3A1%3Adub&filename=Fantasmas.S02E01.mp4',
    'https://x/api/download?url=saimo%3A123%3Atv%3A2%3A1%3Aleg&filename=Fantasmas.S02E01.mp4',
  ], 'só Saimo também baixa, dublado primeiro, alvo inválido fora');
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /authorizeDownloadRequest\(req, rawUrl\)/, 'mesmo ticket Plus');
  assert.match(saimo, /mp4Only: true/, 'HLS nunca servido como arquivo');
  const lookup = read('server/routes/encontreiLookup.ts');
  assert.match(lookup, /provider: "saimo"/, 'lookup expõe cópia Saimo MP4');
  const mixdrop = read('server/routes/mixdrop.ts');
  assert.match(mixdrop, /provider: "saimo"/, 'ticket aceita alvo Saimo');
});
