// Auditoria dual v1.5.125 — bugs de reprodução validados:
// prefetch candidates (chave preferred/name, abort órfão, refetch
// transitório), offline retry ponte, watchdog pausa/seek, countdown
// tick velho, selector refresh deadline, discovery busy != ausência,
// tombstone >=TTL + mtime após parse, live erro HTML no-store, saimo
// desce só dub morto provado, byse transitório não negativo, log sem
// URL assinada. Fetch sempre mockado.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const { loadProduction } = require('./_prod-extract.cjs');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function bundle(entry) {
  const build = esbuild.buildSync({
    entryPoints: [path.join(root, entry)], bundle: true, platform: 'node',
    format: 'cjs', write: false, packages: 'external',
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
  });
  const m = new Module(__filename, module);
  m.filename = __filename; m.paths = module.paths;
  m._compile(build.outputFiles[0].text, __filename);
  return m.exports;
}

test('prefetch: falha transitória refetch na abertura (não hints vazios)', async () => {
  const api = bundle('src/services/playbackStartup.ts');
  const identity = 'tv:111:1:1';
  let candidateCalls = 0;
  const fetcher = async (raw) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) {
      candidateCalls++;
      if (candidateCalls === 1) throw new Error('rede caiu');
      return Response.json({ identity, servers: { srv_mixdrop: { listed: true, warm: true, audioPriority: 0 } } });
    }
    const key = url.searchParams.get('servers');
    return Response.json({ identity, servers: { [key]: { state: 'available', checkedAt: Date.now(), reason: 'fixture' } } });
  };
  api.prefetchPlaybackCandidates({ id: '111', type: 'tv', season: 1, episode: 1, name: 'Serie' }, fetcher);
  await new Promise((r) => setTimeout(r, 10));
  // Prefetch falhou e foi limpo; re-prefetch também falha transitório
  // em voo e a abertura consome a falha -> refetch decide.
  candidateCalls = 0;
  const fetcher2 = async (raw) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) {
      candidateCalls++;
      if (candidateCalls === 1) return new Response('erro', { status: 502 });
      return Response.json({ identity, servers: { srv_mixdrop: { listed: true, warm: true, audioPriority: 0 } } });
    }
    const key = url.searchParams.get('servers');
    return Response.json({ identity, servers: { [key]: { state: 'available', checkedAt: Date.now(), reason: 'fixture' } } });
  };
  api.prefetchPlaybackCandidates({ id: '111', type: 'tv', season: 1, episode: 1, name: 'Serie' }, fetcher2);
  const plan = await api.preparePlaybackStartup(
    { id: '111', type: 'tv', season: 1, episode: 1, name: 'Serie', keys: ['srv_mixdrop', 'srv_byse'] },
    new AbortController().signal, () => {}, fetcher2);
  assert.equal(candidateCalls, 2, 'prefetch falho + refetch fresco');
  assert.equal(plan.hints.srv_mixdrop.listed, true);
});

test('prefetch: chave separa name/preferred=byse e aborta órfão substituído', async () => {
  const api = bundle('src/services/playbackStartup.ts');
  const signals = [];
  const fetcher = (raw, opts) => new Promise((resolve, reject) => {
    signals.push(opts.signal);
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  api.prefetchPlaybackCandidates({ id: '222', type: 'movie', season: 1, episode: 1, name: 'Filme A' }, fetcher);
  api.prefetchPlaybackCandidates({ id: '222', type: 'movie', season: 1, episode: 1, name: 'Filme A' }, fetcher);
  assert.equal(signals.length, 1, 'mesma chave dedupe');
  api.prefetchPlaybackCandidates({ id: '222', type: 'movie', season: 1, episode: 1, name: 'Filme B' }, fetcher);
  assert.equal(signals.length, 2, 'name diferente é outra discovery');
  assert.equal(signals[0].aborted, true, 'órfão substituído abortado');
  api.prefetchPlaybackCandidates({ id: '222', type: 'movie', season: 1, episode: 1, name: 'Filme B', preferred: 'srv_byse' }, fetcher);
  assert.equal(signals.length, 3, 'preferred=byse não reusa prefetch sem byse');
  assert.equal(signals[1].aborted, true);
  api.prefetchPlaybackCandidates({ id: '222', type: 'movie', season: 1, episode: 1, name: 'Filme B' }, fetcher);
  assert.equal(signals.length, 3, 'prefetch com byse é superconjunto');
  signals[2].dispatchEvent?.(new Event('abort'));
});

test('offline retry religa ponte no vídeo novo e rearma seek; countdown ignora tick velho; seletor tem deadline', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /if \(error\) return;/);
  assert.match(modal, /\}, \[isOfflineMediaUrl, activeIframeUrl, error\]\);/);
  assert.match(modal, /hasSeekedInitialTimeRef\.current = false;\s+playbackConfirmedRef\.current = false;/);
  assert.match(modal, /prev\.identity === tickIdentity && prev\.secondsLeft === tickSeconds/);
  assert.match(modal, /CLIENT_LOOKUP_DEADLINE_MS\.selectorCandidates/);
  assert.match(modal, /CLIENT_LOOKUP_DEADLINE_MS\.selectorHealth/);
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /if \(isPausedRef\.current \|\| pendingPauseRef\.current\) return;/);
  assert.match(skin, /optimisticSeekRef\.current\) \{\s+syncStaleRecoveryRef\.current = \{ startedAt: Date\.now\(\), actionsTaken: 0 \};/);
  assert.match(skin, /optimisticSeekRef\.current\) \{\s+\/\/ Seek em voo congela/);
});

test('discovery busy não é ausência e byse transitório não vira negativo', () => {
  const sources = read('server/services/catalogueSources.ts');
  assert.match(sources, /throw catalogueDiscoveryBusyError\(\)/);
  assert.doesNotMatch(sources, /acquireCatalogueLookupSlot\(\)\)\) return \[\]/);
  const health = read('server/routes/playbackHealth.ts');
  assert.match(health, /created\.expires=created\.busy\?0:/);
  const { byseNegativeCacheTtlMs } = loadProduction('server/services/byse/core.ts', ['byseNegativeCacheTtlMs']);
  assert.equal(byseNegativeCacheTtlMs(429), 0);
  assert.equal(byseNegativeCacheTtlMs(502), 0);
  assert.equal(byseNegativeCacheTtlMs(404), 0);
  const byseRoutes = read('server/routes/byseRoutes.ts');
  assert.match(byseRoutes, /if \(\(error as any\)\?\.code === 'BYSE_NO_SOURCE'\) \{\s+if \(selectNegative\.size >= 500\)/);
});

test('sharedFileCache: tombstone >=TTL sai, import respeita teto, mtime só após parse', () => {
  const api = bundle('server/services/sharedFileCache.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tomb-'));
  try {
    const file = path.join(dir, 'cache.json');
    let now = 1_000_000;
    const cache = api.createSharedFileCache({
      name: 'cache.json', filePath: file, enabled: true, syncThrottleMs: 0,
      tombstoneTtlMs: 1000, maxEntries: 2, now: () => now,
    });
    cache.set('a', { v: 1 }, now + 60000);
    cache.delete('a');
    now += 999;
    assert.equal(cache.delete('a'), false, 'tombstone fresco dedupe');
    now += 1; // idade == TTL
    cache.sync(true);
    assert.equal(cache.size, 0);
    // Delete de novo grava (tombstone velho não dedupe mais).
    const before = fs.readFileSync(file, 'utf8');
    cache.delete('a');
    assert.notEqual(fs.readFileSync(file, 'utf8'), before);
    // Arquivo parcial não assenta mtime: corrigir o arquivo (mesmo
    // tamanho/mtime forçado) e reler enxerga o conteúdo bom.
    const good = JSON.stringify({ b: { v: { v: 2 }, at: now, exp: now + 60000 } });
    fs.writeFileSync(file, good.slice(0, -2) + 'xx'); // JSON inválido, mesmo tamanho
    const stat = fs.statSync(file);
    cache.sync(true);
    assert.equal(cache.get('b'), undefined);
    fs.writeFileSync(file, good);
    fs.utimesSync(file, stat.atime, stat.mtime);
    assert.deepEqual(cache.get('b'), { v: 2 }, 'parse falho não marcou versão como vista');
    // Import acima do teto é podado na mescla.
    const many = {};
    for (let i = 0; i < 10; i++) many['k' + i] = { v: { v: i }, at: now + i, exp: now + 60000 };
    fs.writeFileSync(file, JSON.stringify(many));
    cache.sync(true);
    assert.ok(cache.size <= 2, `teto respeitado no import (size=${cache.size})`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('live: erro HTML no-store e página HTML upstream vira 502', () => {
  const { sendLiveProxyError, isLiveHtmlErrorBody } = loadProduction(
    'server/routes/liveStreamProxy.ts', ['sendLiveProxyError', 'isLiveHtmlErrorBody']);
  const headers = {};
  const res = {
    headersSent: false,
    setHeader(k, v) { headers[k] = v; },
    removeHeader() {},
    status(code) { this.code = code; return this; },
    send(body) { this.body = body; return this; },
  };
  sendLiveProxyError(res, 502, 'erro');
  assert.equal(headers['Cache-Control'], 'no-store');
  assert.match(headers['Content-Type'], /text\/plain/);
  assert.equal(isLiveHtmlErrorBody('text/html; charset=utf-8', null), true);
  assert.equal(isLiveHtmlErrorBody('video/MP2T', '<!DOCTYPE html><html>erro'), true);
  assert.equal(isLiveHtmlErrorBody('application/vnd.apple.mpegurl', '#EXTM3U\n#EXTINF:6,'), false);
  const live = read('server/routes/liveStreamProxy.ts');
  assert.doesNotMatch(live, /return res\.status\(\d+\)\.send\(/);
});

test('saimo desce pra leg só com todas as cópias dub mortas provadas', () => {
  const { saimoLegFallbackAllowed } = loadProduction('server/routes/saimoRoutes.ts', ['saimoLegFallbackAllowed']);
  assert.equal(saimoLegFallbackAllowed({ sawDefinitiveFailure: true, sawTransientFailure: false, dubCandidatesTotal: 2, dubDefinitiveFailures: 1 }), false, 'uma morta + outra pulada não desce');
  assert.equal(saimoLegFallbackAllowed({ sawDefinitiveFailure: true, sawTransientFailure: false, dubCandidatesTotal: 2, dubDefinitiveFailures: 2 }), true);
  assert.equal(saimoLegFallbackAllowed({ sawDefinitiveFailure: true, sawTransientFailure: true, dubCandidatesTotal: 1, dubDefinitiveFailures: 1 }), false);
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /dubDefinitiveFailures: dubDefinitiveDead\.size/);
});

test('log sem URL assinada: redação host+extensão, query/path fora', () => {
  const { redactUrlForLog, redactUrlsInText } = loadProduction(
    'server/utils/helpers.ts', ['redactUrlForLog', 'redactUrlsInText']);
  const signed = 'https://cdn.example.com/token-secreto/abc/index.m3u8?sig=xyz&exp=123';
  const out = redactUrlForLog(signed);
  assert.equal(out, 'cdn.example.com/….m3u8');
  assert.doesNotMatch(out, /token-secreto|sig|xyz/);
  assert.doesNotMatch(redactUrlsInText(`falha em ${signed} agora`), /token-secreto|sig=xyz/);
  for (const rel of ['server/routes/saimoRoutes.ts', 'server/routes/watchplayerRoutes.ts',
    'server/routes/diagnostics.ts', 'server/services/saimoLiveTokenWatcher.ts',
    'server/routes/subtitlesRoutes.ts']) {
    const src = read(rel);
    assert.doesNotMatch(src, /console\.(log|warn|error)\([^)]*\$\{(streamUrl|targetUrl|effectiveTargetUrl|choiceUrl|oldSrc\.url|newSrc\.url|item\.href)\}/, rel);
  }
});

// --- Revisão Google da v1.5.126: 4 achados ---

test('countdown: reset sem mutar ref no render (StrictMode) e identidade na key', () => {
  const cd = read('src/components/player/NextEpisodeCountdown.tsx');
  assert.doesNotMatch(cd, /totalRef/, 'reset não muta ref durante o render');
  assert.match(cd, /const \[prevTotal, setPrevTotal\] = useState\(total\);/);
  assert.match(cd, /if \(prevTotal !== total\) \{/);
  // doneRef zera em efeito, só com mudança real de total.
  assert.match(cd, /effectTotalRef\.current !== total/);
  const prompt = read('src/components/player/NextEpisodePrompt.tsx');
  // Mesmo total, alvo novo: key por identidade remonta a conta.
  assert.match(prompt, /key=\{isMovieContinuation/);
  assert.match(prompt, /`ep:\$\{nextEpisode\?\.seasonNumber/);
  assert.match(prompt, /`movie:\$\{nextMovieInfo\?\.id/);
});

test('live: erro HTML (e irmãos) cancela body e aborta o fetch do hop', () => {
  const { discardLiveUpstreamBody } = loadProduction(
    'server/routes/liveStreamProxy.ts', ['discardLiveUpstreamBody']);
  let cancelled = 0; let aborted = 0;
  discardLiveUpstreamBody(
    { body: { cancel: async () => { cancelled++; } } },
    { abort: () => { aborted++; } });
  assert.equal(cancelled, 1);
  assert.equal(aborted, 1);
  // Body travado por reader rejeita o cancel: abort ainda acontece.
  discardLiveUpstreamBody(
    { body: { cancel: async () => { throw new Error('locked'); } } },
    { abort: () => { aborted++; } });
  assert.equal(aborted, 2);
  discardLiveUpstreamBody(null, null); // não quebra sem body/controller
  const live = read('server/routes/liveStreamProxy.ts');
  assert.match(live, /isLiveHtmlErrorBody\(contentType, upstreamText\)\) \{\s+(?:\/\/[^\n]*\n\s+)*try \{ sniffedPassthroughStream\?\.destroy\(\); \} catch \{\}\s+discardLiveUpstreamBody\(upstreamRes, activeFetchController\);/);
  assert.match(live, /discardLiveUpstreamBody\(upstreamRes, activeFetchController\);\s+return sendLiveProxyError\(res, upstreamRes\.status/);
});

test('prefetch: timeout da espera não dobra com refetch em série', async () => {
  const api = bundle('src/services/playbackStartup.ts');
  let candidateCalls = 0;
  const fetcher = (raw, opts) => new Promise((resolve, reject) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) {
      candidateCalls++;
      // Pendura até abortar (prefetch e, se houver, o refetch).
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      return;
    }
    const key = url.searchParams.get('servers');
    resolve(Response.json({ identity: 'movie:333:', servers: { [key]: { state: 'available', checkedAt: Date.now(), reason: 'fixture' } } }));
  });
  api.prefetchPlaybackCandidates({ id: '333', type: 'movie', season: 1, episode: 1, name: 'Filme' }, fetcher);
  const startedAt = Date.now();
  const plan = await api.preparePlaybackStartup(
    { id: '333', type: 'movie', season: 1, episode: 1, name: 'Filme', keys: ['srv_mixdrop'] },
    new AbortController().signal, () => {}, fetcher);
  const elapsed = Date.now() - startedAt;
  assert.equal(candidateCalls, 1, 'orçamento consumido: sem segundo fetch de 5s');
  assert.ok(elapsed < 8000, `espera não dobrou (elapsed=${elapsed}ms)`);
  assert.ok(plan, 'abertura segue sem hints');
});

test('serverBlocks: stat antes da leitura, mtime assentado só após parse', () => {
  const src = read('server/routes/serverBlocks.ts');
  const statAt = src.indexOf('diskStat = { mtimeMs: stat.mtimeMs, size: stat.size };');
  const readAt = src.indexOf('fs.readFileSync(BLOCKS_FILE');
  assert.ok(statAt > -1 && readAt > -1 && statAt < readAt, 'stat pré-leitura');
  assert.match(src, /if \(!parsedOk \|\| !diskStat\) return;\s+_blocksDiskMtimeMs = diskStat\.mtimeMs;/);
  assert.doesNotMatch(src, /if \(!parsedOk\) return;\s+try \{\s+const stat = fs\.statSync/, 'sem stat pós-parse');
  assert.match(src, /stat\.mtimeMs !== _blocksDiskMtimeMs/);
});

// --- Revisão Google v1.5.126 (2ª rodada): 5 achados ---

test('discovery busy: work órfão da corrida tem catch (sem unhandled rejection)', () => {
  for (const rel of ['server/routes/mixdrop.ts', 'server/routes/streamtapeRoutes.ts']) {
    const src = read(rel);
    assert.match(src, /void work\.catch\(\(\) => \{\}\);/, rel);
    // Catch é ramo separado: a corrida continua vendo a rejeição a tempo.
    assert.match(src, /Promise\.race\(\[work,/, rel);
  }
});

test('live: irmãos do discard abortam (redirect/refresh/416/framing/TS/catch)', () => {
  const live = read('server/routes/liveStreamProxy.ts');
  // Nenhum cancel solto fora do helper: todo descarte é cancel+abort.
  const cancels = live.match(/body\?\.cancel/g) || [];
  assert.equal(cancels.length, 1, 'só o helper cancela body');
  assert.match(live, /discardLiveUpstreamBody\(upstreamRes, activeFetchController\);\s+currentUrl = nextUrl\.toString\(\);/, 'redirect seguido');
  assert.match(live, /liveVariantRefreshCache\.set\(`\$\{masterUrl\}\|\$\{vidx\}`, newVariant\);\s+discardLiveUpstreamBody\(upstreamRes, activeFetchController\);/, 'refresh de variante');
  assert.match(live, /discardLiveUpstreamBody\(upstreamRes, activeFetchController\);\s+if \(\/\^bytes/, '416');
  assert.match(live, /if \(!segmentFraming\.ok\) \{\s+discardLiveUpstreamBody\(upstreamRes, activeFetchController\);/, 'framing inválido');
  assert.match(live, /sniffedPassthroughStream = null;\s+try \{ activeFetchController\?\.abort\(\); \} catch \{\}/, 'TS sintético com sniff');
  assert.match(live, /\} catch \(err: any\) \{\s+(?:\/\/[^\n]*\n\s+)*discardLiveUpstreamBody\(upstreamRes, activeFetchController\);/, 'catch final');
  const discards = live.match(/discardLiveUpstreamBody\(upstreamRes, activeFetchController\)/g) || [];
  assert.ok(discards.length >= 14, `descartes com abort: ${discards.length}`);
});

test('sharedFileCache e irmãos: mtime menor mesmo tamanho é versão nova (!==)', () => {
  for (const rel of ['server/services/sharedFileCache.ts', 'server/services/byse/core.ts',
    'server/services/customStreams.ts', 'server/services/vizerResolver.ts']) {
    assert.doesNotMatch(read(rel), /mtimeMs <=/, rel);
    assert.match(read(rel), /mtimeMs ===/, rel);
  }
  const api = bundle('server/services/sharedFileCache.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-mtime-'));
  try {
    const file = path.join(dir, 'cache.json');
    let now = 2_000_000;
    const cache = api.createSharedFileCache({
      name: 'cache.json', filePath: file, enabled: true, syncThrottleMs: 0, now: () => now,
    });
    cache.set('a', { v: 1 }, now + 60000);
    const stat = fs.statSync(file);
    // Outro worker/restore: mesmo tamanho, mtime MENOR, conteúdo novo.
    const raw = fs.readFileSync(file, 'utf8')
      .replace('"v":1', '"v":2').replace('"at":2000000', '"at":2000009');
    assert.equal(raw.length, stat.size);
    fs.writeFileSync(file, raw);
    const older = new Date(stat.mtimeMs - 60000);
    fs.utimesSync(file, older, older);
    assert.deepEqual(cache.get('a'), { v: 2 }, 'mtime que volta no tempo relê');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prefetch incompatível na abertura é descartado com abort', async () => {
  const api = bundle('src/services/playbackStartup.ts');
  const signals = [];
  let candidateCalls = 0;
  const fetcher = (raw, opts) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) {
      candidateCalls++;
      signals.push(opts.signal);
      if (candidateCalls === 1) {
        // Prefetch pendura até abortar.
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return Promise.resolve(Response.json({ identity: 'movie:555:', servers: {} }));
    }
    const key = url.searchParams.get('servers');
    return Promise.resolve(Response.json({
      identity: 'movie:555:',
      servers: { [key]: { state: 'available', checkedAt: Date.now(), reason: 'fixture' } },
    }));
  };
  // Prefetch de outro título; abertura do 555 não consome -> aborta o órfão.
  api.prefetchPlaybackCandidates({ id: '444', type: 'movie', season: 1, episode: 1, name: 'Outro' }, fetcher);
  const plan = await api.preparePlaybackStartup(
    { id: '555', type: 'movie', season: 1, episode: 1, name: 'Filme', keys: ['srv_mixdrop'] },
    new AbortController().signal, () => {}, fetcher);
  assert.equal(signals[0].aborted, true, 'prefetch incompatível abortado');
  assert.ok(plan, 'abertura segue com fetch fresco');
  const src = read('src/services/playbackStartup.ts');
  assert.match(src, /if \(candidatesPrefetch && !prefetched\) discardCandidatesPrefetch\(\);/);
});

test('saimo: malformada/IP privado literal é morte definitiva, não bloqueia descida', () => {
  const { saimoCandidatePermanentlyUnusable } = loadProduction(
    'server/routes/saimoRoutes.ts', ['expandIpv6Groups', 'saimoCandidatePermanentlyUnusable']);
  for (const dead of ['não é url', 'ftp://cdn.example.com/x.mp4',
    'http://192.168.0.10/x.mp4', 'http://10.0.0.5/x.mp4', 'http://127.0.0.1/x.mp4',
    'http://[::1]/x.mp4', 'http://localhost/x.mp4', 'http://host.local/x.mp4',
    'http://169.254.169.254/latest', 'http://[::ffff:192.168.0.1]/x.mp4']) {
    assert.equal(saimoCandidatePermanentlyUnusable(dead), true, dead);
  }
  for (const alive of ['https://cdn.example.com/x.mp4', 'http://8.8.8.8/x.mp4',
    'https://embedplayer2.xyz/cdn/hls/xyz/master.txt']) {
    assert.equal(saimoCandidatePermanentlyUnusable(alive), false, alive);
  }
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /if \(saimoCandidatePermanentlyUnusable\(streamUrl\)\) \{\s+markSourceFailed\(streamUrl, true\);/);
  // DNS resolvendo privado segue transitório (bloqueia descida se dub;
  // se leg, só conta pro 502 final, sem bloquear a próxima cópia leg).
  assert.match(saimo, /await isPrivateOrLocalHost\(parsedHost\)\) \{\s+noteTransientFailure\(streamUrl\);/);
});

// --- Google round 3 (v1.5.126 local): IPv6 mapeado/público, breaker
// por protocolo, piso do remaining, live headersSent, vizer mtime+size.

test('saimo: IPv6 público/mapeado público não é morte definitiva', async () => {
  const { saimoCandidatePermanentlyUnusable, saimoBreakerKey } = loadProduction(
    'server/routes/saimoRoutes.ts', ['expandIpv6Groups', 'saimoCandidatePermanentlyUnusable', 'saimoBreakerKey']);
  for (const alive of ['http://[2606:4700:4700::1111]/x.mp4',
    'http://[::ffff:8.8.8.8]/x.mp4', 'https://[2800::1]/x.mp4']) {
    assert.equal(saimoCandidatePermanentlyUnusable(alive), false, alive);
  }
  for (const dead of ['http://[::]/x.mp4', 'http://[fd00::1]/x.mp4',
    'http://[fe80::1]/x.mp4', 'http://[ff02::1]/x.mp4',
    'http://[::ffff:127.0.0.1]/x.mp4', 'http://[::ffff:10.0.0.1]/x.mp4',
    'http://[2001:db8::1]/x.mp4', 'http://[64:ff9b::a9fe:a9fe]/x.mp4']) {
    assert.equal(saimoCandidatePermanentlyUnusable(dead), true, dead);
  }
  // Anti-SSRF aceita literal público (antes: sem ponto = intranet).
  const { isPrivateOrLocalHost, isPrivateOrLocalIp } = loadProduction(
    'server/utils/helpers.ts',
    ['isPrivateOrLocalIpAddress', 'isPrivateOrLocalHost', 'isPrivateOrLocalIp'],
    { net: require('node:net'), dns: require('node:dns'),
      dnsResolutionCache: new Map(), setDnsCache: () => {} });
  assert.equal(await isPrivateOrLocalHost('[2606:4700:4700::1111]'), false);
  assert.equal(await isPrivateOrLocalHost('[::ffff:808:808]'), false);
  assert.equal(await isPrivateOrLocalHost('[::ffff:7f00:1]'), true);
  assert.equal(await isPrivateOrLocalHost('[fd00::1]'), true);
  assert.equal(isPrivateOrLocalIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateOrLocalIp('intranet'), true);
  // Breaker separa protocolo/porta; definitiva não pune.
  assert.notEqual(saimoBreakerKey('https://cdn.example.com/x'),
    saimoBreakerKey('http://cdn.example.com/x'));
  assert.equal(saimoBreakerKey('https://cdn.example.com/x'), 'https://cdn.example.com:443');
  assert.equal(saimoBreakerKey('http://cdn.example.com:8080/x'), 'http://cdn.example.com:8080');
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /if \(definitive\) saimoHostBreaker\.recordDefinitive\(saimoBreakerKey\(url\)\);/);
  assert.match(saimo, /saimoHostBreaker\.isOpen\(saimoBreakerKey\(streamUrl\)\)/);
  assert.doesNotMatch(saimo, /saimoHostBreaker\.\w+\(new URL\(url\)\.hostname\)/);
});

test('prefetch: remaining abaixo do piso não lança refetch condenado', async () => {
  const api = bundle('src/services/playbackStartup.ts');
  let candidateCalls = 0;
  const fetcher = (raw, opts) => new Promise((resolve, reject) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) {
      candidateCalls++;
      // Falha a ~4,7s: remaining ~300ms < piso de 500ms.
      setTimeout(() => reject(new Error('rede caiu tarde')), 4700);
      return;
    }
    const key = url.searchParams.get('servers');
    resolve(Response.json({ identity: 'movie:555:', servers: { [key]: { state: 'available', checkedAt: Date.now(), reason: 'fixture' } } }));
  });
  api.prefetchPlaybackCandidates({ id: '555', type: 'movie', season: 1, episode: 1, name: 'Filme' }, fetcher);
  const plan = await api.preparePlaybackStartup(
    { id: '555', type: 'movie', season: 1, episode: 1, name: 'Filme', keys: ['srv_mixdrop'] },
    new AbortController().signal, () => {}, fetcher);
  assert.equal(candidateCalls, 1, 'sem refetch abaixo do piso');
  assert.ok(plan, 'abertura segue sem hints');
  assert.match(read('src/services/playbackStartup.ts'), /remainingMs >= 500/);
});

test('live: erro com headers enviados destrói, não anexa texto ao segmento', () => {
  const { sendLiveProxyError } = loadProduction(
    'server/routes/liveStreamProxy.ts', ['sendLiveProxyError']);
  let destroyed = false;
  const res = {
    headersSent: true,
    setHeader() { throw new Error('headers já enviados'); },
    status() { throw new Error('headers já enviados'); },
    send() { throw new Error('headers já enviados'); },
    destroy() { destroyed = true; },
  };
  sendLiveProxyError(res, 502, 'erro');
  assert.equal(destroyed, true);
});

test('vizer: sync fresh-map e movie-ids comparam mtime+size', () => {
  const src = read('server/services/vizerResolver.ts');
  assert.match(src, /stat\.mtimeMs === _vizerFreshMapMtimeMs && stat\.size === _vizerFreshMapSize/);
  assert.match(src, /_vizerFreshMapSize = stat\.size;/);
  assert.match(src, /_vizerFreshMapSize = persistedStat\.size;/);
  assert.match(src, /mtime === _vizerMovieIdsMtime && stat\.size === _vizerMovieIdsSize/);
  assert.doesNotMatch(src, /mtime <= _vizerMovieIdsMtime/);
});
