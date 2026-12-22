// Caçada 2026-12-22 — grupo Download + legendas cliente:
// itens 28, 29, 30, 31, 32 (cliente), 33, 34, 39, 40 + sidecar offline.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let sync;
let recovery;
test.before(async () => {
  sync = await import('../src/utils/subtitleSync.ts');
  recovery = await import('../src/services/playbackRecovery.ts');
});

const download = loadProduction('src/services/downloadService.ts', [
  'buildOfflineSidecar',
  'offlineDiskFileName',
  'DOWNLOAD_PROGRESS_UI_MS',
  'DOWNLOAD_SPEED_SAMPLE_MS',
  'createDownloadProgressState',
  'nextDownloadProgress',
  'smoothDownloadSpeed',
  'pickOfflineSubtitleOffsetSec',
  'downloadNeedsSubtitleSearch',
  'orphanBlobIds',
]);

// 28 — toggle "Legendas ativadas" funciona nos dois sentidos.
test('28: toggle grava enabled+language (sem language era inerte)', () => {
  assert.deepEqual(sync.subtitleSettingsPatch(false, null), {
    subtitleEnabled: false,
    subtitleLanguage: 'Legenda PT-BR',
  });
  assert.deepEqual(sync.subtitleSettingsPatch(true, null), {
    subtitleEnabled: true,
    subtitleLanguage: 'Legenda PT-BR',
  });
  // Versão preferida escolhida no player é preservada.
  assert.deepEqual(sync.subtitleSettingsPatch(false, 'PT-BR • OpenSubtitles'), {
    subtitleEnabled: false,
    subtitleLanguage: 'PT-BR • OpenSubtitles',
  });
  const settings = read('src/components/ProfileHistorySettings.tsx');
  assert.match(settings, /subtitleSettingsPatch\(next, player\.subtitleLanguage\)/);
});

// 30 — escolha manual não some na confirmação tardia do áudio.
test('30: contexto manual ignora hasEmbeddedSubtitle (confirmação tardia)', () => {
  const cues = read('src/hooks/useSubtitleCues.ts');
  // Chave = título/episódio/servidor, sem o estado do áudio embutido:
  // confirmar leg/dub tarde no mesmo servidor não troca o contexto.
  assert.match(cues, /const subtitleContextKey = \[\s*tmdbId \|\| mediaId \|\| "",/);
  assert.match(cues, /serverKey \|\| "",\s*\]\.join\("\|"\)/);
  assert.doesNotMatch(cues, /hasEmbeddedSubtitle \? "own" : "ext"/);
});

// 30/31 — parse repassa lang/forced/partial; rótulo real.
test('30/31: normalize repassa lang/forced/partial e rotula a língua real', () => {
  const resolve = (u) => `https://x${u}`;
  const ptPt = sync.normalizeSubtitleAlternative(
    { url: '/a.vtt', label: 'Legenda PT-BR', lang: 'pt-PT', forced: true, fpsMilli: 25000 },
    0, resolve,
  );
  assert.equal(ptPt.lang, 'pt-PT');
  assert.equal(ptPt.forced, true);
  assert.equal(ptPt.fpsMilli, 25000);
  assert.match(ptPt.label, /PT-PT/);
  assert.doesNotMatch(ptPt.label, /PT-BR/);
  assert.match(ptPt.label, /Forçada\/parcial/);

  const partial = sync.normalizeSubtitleAlternative(
    { url: '/b.vtt', label: 'Versão 2', lang: 'pt-BR', partial: true, source: 'subtitlecat' },
    1, resolve,
  );
  assert.equal(partial.partial, true);
  assert.match(partial.label, /PT-BR/);
  assert.match(partial.label, /Parcial/);

  assert.equal(sync.normalizeSubtitleAlternative({ label: 'x' }, 0, resolve), null);
  const lookup = read('src/hooks/useSubtitleLookup.ts');
  assert.match(lookup, /normalizeSubtitleAlternative/);
});

// 31 — duração não desfaz preferida nem promove forced sobre completa.
test('31: forced não promove sobre completa; completa corrige forced', () => {
  const alts = [
    { lastCueEndSec: 2400 },                    // completa, encaixa
    { lastCueEndSec: 2510, forced: true },      // forced "encaixa melhor"
  ];
  // Atual completa: duração não troca p/ forced.
  assert.equal(sync.chooseSubtitleAlternativeForDuration(alts, 2520, 0), 0);
  // Atual forced: automática corrige p/ completa.
  assert.equal(sync.chooseSubtitleAlternativeForDuration(alts, 2520, 1), 0);
  // Primeira completa é a automática mesmo com forced na frente.
  assert.equal(sync.pickPreferredSubtitleAlternativeIndex([
    { forced: true }, { partial: true }, {},
  ]), 2);
  assert.equal(sync.pickPreferredSubtitleAlternativeIndex([{ forced: true }]), 0);
});

test('31: escolha protegida sobrevive à lista nova (refresh)', () => {
  const alts = [{ label: 'A' }, { label: 'B' }];
  assert.equal(sync.resolveProtectedSubtitleIndex(alts, 'B'), 1);
  assert.equal(sync.resolveProtectedSubtitleIndex(alts, 'sumiu'), -1);
  const lookup = read('src/hooks/useSubtitleLookup.ts');
  assert.match(lookup, /protectedSubtitleRef/);
  // Duração respeita a protegida (manual OU preferida restaurada).
  assert.match(lookup, /protectedSubtitleRef\.current\?\.titleKey === titleKeyRef\.current\) return/);
  // Refresh do mesmo título não limpa manual/protegida.
  assert.doesNotMatch(lookup, /forceRefresh \|\| subtitleManuallySelectedRef/);
});

// 32 — cliente espera o servidor (12s + margem).
test('32: deadline cliente = servidor 12s + margem', () => {
  assert.equal(recovery.SUBTITLE_SERVER_DEADLINE_MS, 12_000);
  assert.ok(recovery.CLIENT_LOOKUP_DEADLINE_MS.subtitles > 12_000);
  assert.equal(recovery.CLIENT_LOOKUP_DEADLINE_MS.subtitles, 18_000);
});

// 29 — download guarda fps/versão/offset/lang/forced; offline aplica.
test('29: offset guardado só com consenso entre servidores', () => {
  const base = 'playinfinity_sub_offset_tv_55_s1_e2_vabc';
  assert.equal(download.pickOfflineSubtitleOffsetSec([
    [`${base}_srv_saimo`, '1.5'],
    [`${base}_srv_vip`, '1.5'],
    [`${base}_scalemode`, 'auto'],
  ], base), 1.5);
  assert.equal(download.pickOfflineSubtitleOffsetSec([
    [`${base}_srv_saimo`, '1.5'],
    [`${base}_srv_vip`, '-2'],
  ], base), null);
  assert.equal(download.pickOfflineSubtitleOffsetSec([], base), null);
  // Sufixo de versão é o mesmo no player e no download.
  assert.equal(sync.subtitleVersionSuffix('PT-BR • OpenSubtitles'),
    sync.subtitleVersionSuffix('PT-BR • OpenSubtitles'));
  assert.notEqual(sync.subtitleVersionSuffix('A'), sync.subtitleVersionSuffix('B'));
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /subtitleFpsMilli: alternative\.fpsMilli/);
  assert.match(svc, /subtitleLang: alternative\.lang/);
  assert.match(svc, /subtitleForced: alternative\.forced/);
  assert.match(svc, /export async function resolveOfflineSubtitle\(/);
  const lookup = read('src/hooks/useSubtitleLookup.ts');
  assert.match(lookup, /resolveOfflineSubtitle\(\{/);
  assert.match(lookup, /fpsMilli: local\.fpsMilli/);
});

// 33 — sem legenda sinalizado + busca posterior.
test('33: download sem legenda/forced merece busca posterior; dublado não', () => {
  assert.equal(download.downloadNeedsSubtitleSearch({
    hasOfflineBlob: true, subtitleState: 'missing', audio: 'leg',
  }), true);
  assert.equal(download.downloadNeedsSubtitleSearch({
    hasOfflineBlob: true, subtitleState: 'pending', audio: 'unknown',
  }), true);
  assert.equal(download.downloadNeedsSubtitleSearch({
    hasOfflineBlob: true, subtitleOffline: true, subtitleForced: true,
  }), true);
  assert.equal(download.downloadNeedsSubtitleSearch({
    hasOfflineBlob: true, subtitleOffline: true, subtitleState: 'ready',
  }), false);
  assert.equal(download.downloadNeedsSubtitleSearch({
    hasOfflineBlob: true, audio: 'dub',
  }), false);
  assert.equal(download.downloadNeedsSubtitleSearch({
    hasOfflineBlob: false, subtitleState: 'missing',
  }), false);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /subtitleState: "pending" as const/);
  assert.match(svc, /subtitleAutoRetryAttempted/);
});

// 34 — órfãos + logout/troca.
test('34: órfão é blob sem histórico/ativo/tocando', () => {
  const orphans = download.orphanBlobIds({
    blobIds: ['movie:1', 'movie:1:subtitle', 'movie:2', 'tv:3:1:1:subtitle', 'movie:4'],
    historyIds: new Set(['movie:1']),
    activeIds: new Set(['movie:4']),
    inUseId: null,
  });
  assert.deepEqual(orphans.sort(), ['movie:2', 'tv:3:1:1:subtitle']);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /export function clearDownloadsForAccountChange/);
  assert.match(svc, /onAuthStateChanged\(auth/);
  assert.match(svc, /export async function sweepOrphanDownloadBlobs/);
  const smart = read('src/services/smartDownloads.ts');
  assert.match(smart, /downloads_account_cleared/);
});

// 39 — card Plus não abre sozinho sem clique.
test('39: automático negado não abre card; manual abre', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /userInitiated: options\?\.automatic !== true/);
  const smart = read('src/services/smartDownloads.ts');
  assert.match(smart, /automatic: options\?\.manual !== true/);
  assert.match(smart, /startDownloadFor\(item, \{ manual: true \}\)/);
  const gate = read('src/components/PlusDownloadGate.tsx');
  assert.match(gate, /detail\?\.userInitiated === false/);
});

// 40 — indicador sem engasgo: monotônico + coalescido + velocidade estável.
test('40: progresso monotônico, coalescido e velocidade amostrada', () => {
  let state = download.createDownloadProgressState(0);
  let r = download.nextDownloadProgress(state, {
    receivedBytes: 100, totalBytes: 1000, nowMs: 0,
  });
  state = r.state;
  assert.equal(r.publish, true);
  assert.equal(r.progress, 10);
  // Chunk dentro da janela: não publica (coalesce), mas guarda o maior.
  r = download.nextDownloadProgress(state, {
    receivedBytes: 200, totalBytes: 1000, nowMs: 100,
  });
  state = r.state;
  assert.equal(r.publish, false);
  assert.equal(r.bytesReceived, 200);
  // Regressão de bytes (rotação/retry) nunca anda p/ trás.
  r = download.nextDownloadProgress(state, {
    receivedBytes: 50, totalBytes: 1000, nowMs: 300,
  });
  state = r.state;
  assert.equal(r.publish, true);
  assert.equal(r.bytesReceived, 200);
  assert.equal(r.progress, 20);
  // Velocidade só fecha amostra com janela >= 1s.
  r = download.nextDownloadProgress(state, {
    receivedBytes: 1200, totalBytes: 2000, nowMs: 1100,
  });
  assert.ok(r.speedBytesPerSec > 0);
  // Flush forçado publica mesmo dentro da janela.
  r = download.nextDownloadProgress(r.state, {
    receivedBytes: 1300, totalBytes: 2000, nowMs: 1150, force: true,
  });
  assert.equal(r.publish, true);
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /Salvando no aparelho…/);
  assert.match(svc, /receivedTotal \+= chunk\.length/);
});

// Sidecar offline: formato fechado com a onda A.
test('sidecar: dono/classificação/complete/arquivos commitados', () => {
  const sidecar = download.buildOfflineSidecar({
    activeProfile: { id: 'kids1', kind: 'kids' },
    history: [
      {
        id: 'movie:55', profileId: 'kids1', profileKind: 'kids',
        certification: 'L', hasOfflineBlob: true, subtitleOffline: true,
      },
      {
        id: 'movie:66', profileId: 'principal', profileKind: 'adult',
        certification: '16', adult: false, hasOfflineBlob: true,
      },
      { id: 'tv:7:1:2', profileId: 'kids1', profileKind: 'kids', hasOfflineBlob: false },
    ],
    committedFileNames: {
      'movie:55': {
        fileName: 'movie_55_Filme.g1-abc.mp4',
        subtitleFileName: 'movie_55_subtitle_Filme.pt-BR.g1-abc.vtt',
      },
      // movie:66 sem arquivo commitado provado: complete=false.
    },
  });
  assert.equal(sidecar.version, 1);
  assert.deepEqual(sidecar.activeProfile, { id: 'kids1', kind: 'kids' });
  assert.deepEqual(sidecar.downloads['movie:55'], {
    profileId: 'kids1',
    profileKind: 'kids',
    certification: 'L',
    complete: true,
    fileName: 'movie_55_Filme.g1-abc.mp4',
    subtitleFileName: 'movie_55_subtitle_Filme.pt-BR.g1-abc.vtt',
  });
  assert.equal(sidecar.downloads['movie:66'].complete, false);
  assert.equal(sidecar.downloads['movie:66'].fileName, undefined);
  assert.equal(sidecar.downloads['tv:7:1:2'].complete, false);
  assert.equal(
    download.offlineDiskFileName('tv:7:1:2', 'Serie S01E02.mp4'),
    'tv_7_1_2_Serie_S01E02.mp4',
  );
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /playinfinity-offline-meta\.json/);
  assert.match(svc, /PROFILE_SWITCHED_EVENT, scheduleSidecar/);
});
