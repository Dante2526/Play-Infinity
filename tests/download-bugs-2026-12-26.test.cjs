// 5 bugs de download (2026-12-26): live só-Saimo, áudio/isAnime/
// certification perdidos, parcial descartado + ticket, web sem
// fallback + .mp4 de erro, Modo Viagem abortando o 2º ativo.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const dl = loadProduction('src/services/downloadService.ts',
  ['DOWNLOAD_STALL_MAX_RETRIES', 'DOWNLOAD_HTTP_MAX_RETRIES', 'downloadRetryDelayMs', 'isRetryableDownloadError', 'downloadRetryLabel', 'planDownloadRetry', 'downloadAudioRank', 'downloadAudioKind', 'buildDownloadCandidates', 'isWebDownloadProbeOk'], { readDownloadProviderSpeeds: () => ({}) });
const logic = loadProduction('src/services/smartDownloadLogic.ts', ['travelItemStatus', 'planTravelQueue'], {});
const catalog = loadProduction('src/services/encontreiCatalog.ts', ['encontreiResultHasSource'], {});

const A = 'https://x/api/download?url=aaa111&filename=f.mp4';
const B = 'https://x/api/download?url=bbb222&filename=f.mp4';

test('bug1: download_sources só-Saimo não esconde MixDrop/StreamTape soltos', () => {
  const candidates = dl.buildDownloadCandidates({
    mixdrop: 'mix123', streamtape: 'tape456', audio: 'Dublado',
    server_audio: { mixdrop: 'Dublado', streamtape: 'Legendado' },
    download_sources: [{ provider: 'saimo', fileId: 'saimo:123:movie:dub', source: 'saimo', audio: 'Dublado' }],
  }, 'f.mp4', 'https://x');
  const urls = candidates.map((c) => c.url).join(' ');
  assert.match(urls, /mix123/);
  assert.match(urls, /streamtape%3Atape456/);
  assert.match(urls, /saimo/);
  assert.equal(candidates[0].audio, 'dub');
  // só-Saimo continua sendo fonte (cache positivo, download existe)
  assert.equal(catalog.encontreiResultHasSource({
    mixdrop: null, audio: 'Dublado', server_name: 'Saimo',
    download_sources: [{ provider: 'saimo', fileId: 'saimo:1:movie:dub', source: 'saimo', audio: 'Dublado' }],
  }), true);
  // servidor funde campos soltos e cliente manda name ao lookup
  assert.match(read('server/routes/encontreiLookup.ts'), /pushSource\("mixdrop", result\.mixdrop/);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /findMovieByTmdbId\(tmdbId, opts\?\.refresh === true, title\)/);
  assert.match(svc, /findEpisode\(tmdbId, season, episode, opts\?\.refresh === true, seriesTitle\)/);
});

test('bug2: DetailsPage/Downloads/smart passam áudio, anime e classificação', () => {
  const details = read('src/pages/DetailsPage.tsx');
  assert.equal((details.match(/audio: (info|movieDownloadInfo)\.audio/g) || []).length, 2);
  assert.equal((details.match(/isAnime: isAnimeItem/g) || []).length >= 2, true);
  assert.match(details, /certification,\n\s+adult: item\.adult/);
  assert.match(read('src/pages/DownloadsPage.tsx'), /certification: historyItem\.certification/);
  const svc = read('src/services/downloadService.ts');
  // Saimo dub->leg declarado pelo servidor atualiza registro/meta
  assert.match(svc, /X-PlayInfinity-Saimo-Audio/);
  assert.match(svc, /meta\.audio = info\.servedAudio/);
  // rotação adota áudio do destino
  assert.match(svc, /downloadCandidateAudios\?\.\[plan\.url\]/);
});

test('bug3: HTTP com parcial fica na cópia; 401 renova com teto próprio', () => {
  const http502 = { name: 'DownloadHttpError', status: 502 };
  const stay = dl.planDownloadRetry({ err: http502, attempt: 1, currentUrl: A, candidateUrls: [A, B], bytesReceived: 900_000_000, partialHttpRetries: 0 });
  assert.equal(stay.url, A);
  assert.equal(stay.rotated, false);
  assert.equal(stay.partialHttpRetry, true);
  const rotate = dl.planDownloadRetry({ err: http502, attempt: 1, currentUrl: A, candidateUrls: [A, B], bytesReceived: 900_000_000, partialHttpRetries: 2 });
  assert.equal(rotate.url, B);
  // sem parcial, rotaciona na hora (comportamento anterior)
  assert.equal(dl.planDownloadRetry({ err: http502, attempt: 0, currentUrl: A, candidateUrls: [A, B], bytesReceived: 0 }).url, B);
  // 401 depois de stall (attempt>=1) renova; teto de 2 renovações
  const renew = dl.planDownloadRetry({ err: { name: 'DownloadHttpError', status: 401 }, attempt: 5, currentUrl: A, candidateUrls: [A, B], ticketRenewals: 0 });
  assert.equal(renew.url, A);
  assert.equal(renew.ticketRenewal, true);
  assert.equal(dl.planDownloadRetry({ err: { name: 'DownloadHttpError', status: 401 }, attempt: 5, currentUrl: A, candidateUrls: [A, B], ticketRenewals: 2 }), null);
  // ticket só depois do slot da fila
  const svc = read('src/services/downloadService.ts');
  assert.ok(svc.indexOf('downloadLimiter.acquire') < svc.indexOf('const authorized = await authorizeDownloadUrl(url'));
});

test('bug4: sonda web só clica em mídia; anexo só após validar upstream', () => {
  assert.equal(dl.isWebDownloadProbeOk(206, 'video/mp4'), true);
  assert.equal(dl.isWebDownloadProbeOk(502, 'video/mp4'), false);
  assert.equal(dl.isWebDownloadProbeOk(200, 'text/html'), false);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /await probeCandidates\(candidates\)/);
  for (const rel of ['server/routes/mixdrop.ts', 'server/routes/streamtapeRoutes.ts', 'server/routes/saimoRoutes.ts']) {
    const src = read(rel);
    // nenhum preset de anexo antes da validação nas rotas de download
    assert.doesNotMatch(src, /res\.setHeader\("Content-Disposition"[^)]*\);\n\s+(?:\/\/[^\n]*\n\s+)*await proxyStreamtapeMedia/);
  }
  assert.match(read('server/services/streamtapeMediaProxy.ts'), /framing\?\.ok && options\.downloadFilename/);
  assert.match(read('server/routes/saimoRoutes.ts'), /opts\?\.downloadFilename/);
});

test('bug5: Modo Viagem protege os dois downloads ativos', () => {
  const now = Date.now();
  const items = [
    { id: 'movie:1', expiresAt: now - 1000 },
    { id: 'movie:2', expiresAt: now - 1000 },
    { id: 'movie:3', expiresAt: now - 1000 },
  ];
  const plan = logic.planTravelQueue({
    items,
    offlineReady: { 'movie:1': true, 'movie:2': true, 'movie:3': true },
    downloadingIds: new Set(['movie:1', 'movie:2']),
    now,
  });
  assert.deepEqual(plan.expireIds, ['movie:3']);
  const smart = read('src/services/smartDownloads.ts');
  assert.doesNotMatch(smart, /getActiveDownload\(\)/);
  assert.match(smart, /downloadingIds: activeDownloadIds\(\)/);
});
test("irmãos: parcial não-reusável rotaciona; 503 de autorização não; Cast passa nome", () => {
  const plan = dl.planDownloadRetry;
  const noPartial = plan({ err:{name:"DownloadHttpError",status:502}, attempt:0, currentUrl:"u1", candidateUrls:["u1","u2"], bytesReceived: 900_000_000, reusableBytes: 0 });
  assert.equal(noPartial.rotated, true);
  const auth = plan({ err:{name:"DownloadHttpError",status:503,authorizationUnavailable:true}, attempt:0, currentUrl:"u1", candidateUrls:["u1","u2"], bytesReceived: 0, reusableBytes: 0 });
  assert.equal(auth.rotated, false);
  const cast = read("src/components/CastModal.tsx");
  assert.match(cast, /findEpisode\([^)]*false, title/);
  assert.match(cast, /findMovieByTmdbId\([^)]*false, title/);
  const logic = read("src/services/smartDownloadLogic.ts");
  assert.match(logic, /certification: typeof item\.certification/);
});
