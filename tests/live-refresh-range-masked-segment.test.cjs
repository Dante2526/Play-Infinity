/**
 * Itens 3–5 (Live/proxy):
 *
 * 3. DASH /api/bolodechocolate ignorava o `&_cb=` do retry do
 *    liveDashEngine: devolvia o objeto/cache antigo (token expirado)
 *    sem forceTokenRefresh, com Cache-Control público. Irmãos:
 *    /api/saimo-source (só renovava com fonte ausente) e
 *    /api/external-channel (probe/catálogo cacheados na rotação).
 *    Refresh forçado tem cooldown de 30s/canal (anti-martelo).
 * 4. /api/live-stream-proxy: renovação de variante expirada somava
 *    redirects antigos+novo e estourava o MAX (502); Range não era
 *    repassado em is_segment=true (fMP4/BYTERANGE); pipe sem onTimeout
 *    não abortava o fetch upstream no stall.
 * 5. /api/watch-hls servia segmento .ts mascarado com Content-Type cru
 *    sob nosniff (quebra HLS nativo Safari/iOS/TV). Irmãos com CT cru:
 *    byse-stream, saimo-hls-segment; anidigital só normalizava webp.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { loadProduction } = require('./_prod-extract.cjs');

const live = loadProduction('server/utils/liveHlsPlaylist.ts', [
  'resolveLiveSegmentContentType',
  'isLiveRetryRefreshQuery',
  'claimLiveRefreshCooldown',
  'liveUpstreamRangeHeader',
]);

// ── Item 3: helpers de refresh/cooldown ─────────────────────────────────

test('item3: _cb/refresh do retry são reconhecidos; ausência não força', () => {
  assert.equal(live.isLiveRetryRefreshQuery({ canal: 'X', _cb: '1-1-123' }), true);
  assert.equal(live.isLiveRetryRefreshQuery({ _cb: '0' }), true);
  assert.equal(live.isLiveRetryRefreshQuery({ refresh: '1' }), true);
  assert.equal(live.isLiveRetryRefreshQuery({ refresh: 'true' }), true);
  assert.equal(live.isLiveRetryRefreshQuery({ canal: 'X' }), false);
  assert.equal(live.isLiveRetryRefreshQuery({ _cb: '' }), false);
  assert.equal(live.isLiveRetryRefreshQuery({ _cb: '  ' }), false);
  assert.equal(live.isLiveRetryRefreshQuery({ refresh: '0' }), false);
  assert.equal(live.isLiveRetryRefreshQuery({ _cb: ['a', 'b'] }), false);
  assert.equal(live.isLiveRetryRefreshQuery(null), false);
  assert.equal(live.isLiveRetryRefreshQuery(undefined), false);
});

test('item3: cooldown por canal limita refresh forçado a 1/30s', () => {
  const map = new Map();
  assert.equal(live.claimLiveRefreshCooldown(map, 'premiere clubes', 1000, 30000), true);
  // _cb arbitrário dentro da janela não reivindica de novo (anti-martelo).
  assert.equal(live.claimLiveRefreshCooldown(map, 'premiere clubes', 2000, 30000), false);
  assert.equal(live.claimLiveRefreshCooldown(map, 'premiere clubes', 30999, 30000), false);
  // Outro canal não é bloqueado pelo cooldown do primeiro.
  assert.equal(live.claimLiveRefreshCooldown(map, 'sportv 2', 2000, 30000), true);
  // Janela vencida: renova de novo.
  assert.equal(live.claimLiveRefreshCooldown(map, 'premiere clubes', 31000, 30000), true);
  // Teto de entradas: enumeração não cresce sem limite.
  const capped = new Map();
  for (let i = 0; i < 250; i++) live.claimLiveRefreshCooldown(capped, `canal ${i}`, i, 30000, 200);
  assert.ok(capped.size <= 200);
});

test('item3: bolodechocolate honra _cb com refresh, bypass e no-store', () => {
  const src = read('server/routes/bolodechocolate.ts');
  assert.ok(src.includes('isLiveRetryRefreshQuery(req.query'), 'lê _cb/refresh');
  assert.ok(src.includes('claimLiveRefreshCooldown('), 'cooldown anti-martelo');
  assert.ok(src.includes('boloForceRefreshInflight'), 'retry concorrente aguarda o refresh em voo');
  assert.ok(src.includes('BOLO_FORCE_REFRESH_COOLDOWN_MS = 30 * 1000'));
  assert.ok(src.includes('boloCacheMap.delete(cacheKey)'), 'invalida cache de 5 min');
  assert.ok(src.includes('clearExternalCatalogCache()'), 'invalida cache de arquivo que sombreava o watcher');
  assert.ok(
    src.includes('res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate")') &&
    src.includes('if (!refreshRequested) res.setHeader("Cache-Control", "public, max-age=60")'),
    'erro/retry sem cache público; public só no 200 normal',
  );
  // Refresh forçado roda ANTES da busca e o watcher fresco vem primeiro.
  const forceIdx = src.indexOf('await forceTokenRefresh(canal);');
  const lookupIdx = src.indexOf('getSaimoLiveDashSource(canal) || getSaimoDashSource(canal)');
  assert.ok(forceIdx > 0 && lookupIdx > forceIdx, 'forceTokenRefresh antes da busca pós-refresh');
  // Watcher (20 min) primeiro SEMPRE: o disco (sync de 6h) nunca
  // sombreia o watcher no caminho normal — é só fallback.
  assert.ok(!src.includes('getSaimoDashSource(canal) || getSaimoLiveDashSource(canal)'),
    'disco de 6h não vem antes do watcher de 20min em nenhum caminho');
});

test('item3 irmãos: saimo-source renova com fonte presente; external invalida caches no retry', () => {
  const saimo = read('server/routes/saimoLiveRoutes.ts');
  assert.ok(saimo.includes('isLiveRetryRefreshQuery(req.query'));
  const refreshIdx = saimo.indexOf('if (refreshRequested) {');
  const lookupIdx = saimo.indexOf('let source = getSaimoLiveHlsSource(channel, sourceIndex);');
  assert.ok(refreshIdx > 0 && lookupIdx > refreshIdx, 'renova antes de resolver, mesmo com fonte presente');
  assert.ok(saimo.includes('res.setHeader("Cache-Control", "no-store")'));

  const external = read('server/routes/externalRoutes.ts');
  assert.ok(external.includes('claimLiveRefreshCooldown('), 'cooldown no retry externo');
  assert.ok(external.includes('clearExternalCatalogCache();'), 'probe/catálogo cacheados invalidados');
});

// ── Item 4: live-stream-proxy ───────────────────────────────────────────

test('item4: Range só pra segmento explícito, único e bem-formado', () => {
  const seg = 'https://cdn.example.com/init.m4s?tok=x';
  assert.equal(live.liveUpstreamRangeHeader('bytes=0-1023', true, seg), 'bytes=0-1023');
  assert.equal(live.liveUpstreamRangeHeader('bytes=1024-', true, seg), 'bytes=1024-');
  assert.equal(live.liveUpstreamRangeHeader('bytes=-512', true, seg), 'bytes=-512');
  // Manifesto nunca leva Range (truncaria a playlist).
  assert.equal(live.liveUpstreamRangeHeader('bytes=0-0', false, 'https://cdn.example.com/master.m3u8'), undefined);
  assert.equal(live.liveUpstreamRangeHeader('bytes=0-0', true, 'https://cdn.example.com/master.m3u8'), undefined);
  // Multi-range/lixo não atravessa.
  assert.equal(live.liveUpstreamRangeHeader('bytes=0-1,4-5', true, seg), undefined);
  assert.equal(live.liveUpstreamRangeHeader('bytes=abc', true, seg), undefined);
  assert.equal(live.liveUpstreamRangeHeader(undefined, true, seg), undefined);
});

test('item4: renovação de variante reseta redirects; Range/framing/onTimeout ligados', () => {
  const src = read('server/routes/liveStreamProxy.ts');
  const renewIdx = src.indexOf('currentUrl = newVariant;');
  const resetIdx = src.indexOf('redirects = 0;', renewIdx);
  const continueIdx = src.indexOf('continue; // Tenta o fetch novamente', renewIdx);
  assert.ok(renewIdx > 0 && resetIdx > renewIdx && continueIdx > resetIdx,
    'redirects zerado antes do continue da variante renovada');
  assert.ok(src.includes('variantRefreshAttempted = true;'), 'guarda anti-loop mantida');

  assert.ok(src.includes('liveUpstreamRangeHeader('), 'Range calculado p/ segmento');
  assert.ok(src.includes('headers["Range"] = upstreamRange;'));
  assert.ok(src.includes('headers["Accept-Encoding"] = "identity";'));
  assert.ok(src.includes('req.query.continuous_ts === "1"'), 'TS contínuo sem Range');
  assert.ok(src.includes('upstreamRes.status === 416 && upstreamRange'), '416 BYTERANGE passthrough');

  assert.ok(src.includes('proxyMediaFraming({'), 'framing do segmento validado');
  assert.ok(src.includes('res.status(segmentFraming.status);'), '206 devolvido como 206');
  assert.ok(src.includes('segmentFraming.contentRange'), 'Content-Range repassado validado');
  assert.ok(src.includes('expectedBytes: segmentFraming?.ok ? segmentFraming.expectedBytes : null'));
  assert.ok(
    src.includes('onTimeout: () => { try { activeFetchController?.abort(); } catch {} }'),
    'stall aborta o fetch upstream, não só o stream local',
  );
  assert.ok(src.includes('activeFetchController = fetchController;'));
});

// ── Item 5: Content-Type de segmento mascarado ──────────────────────────

test('item5: .ts mascarado vira MP2T; .m4s/.aac/.vtt/.key preservados', () => {
  const ct = live.resolveLiveSegmentContentType;
  assert.equal(ct('https://cdn.example.com/seg-1.ts?md5=x', 'image/png'), 'video/MP2T');
  assert.equal(ct('https://cdn.example.com/seg-1.ts', 'text/css'), 'video/MP2T');
  assert.equal(ct('https://cdn.example.com/seg-1.m2ts', 'image/webp'), 'video/MP2T');
  assert.equal(ct('https://cdn.example.com/init.m4s', 'image/png'), 'video/mp4');
  assert.equal(ct('https://cdn.example.com/audio.aac', 'text/css'), 'audio/aac');
  assert.equal(ct('https://cdn.example.com/subs.vtt', 'image/png'), 'text/vtt; charset=utf-8');
  assert.equal(ct('https://cdn.example.com/key.bin', 'image/png'), 'application/octet-stream');
  assert.equal(ct('https://cdn.example.com/key.key', 'text/css'), 'application/octet-stream');
  // Extensionless: CT plausível preservado, mascarado cai em MP2T.
  assert.equal(ct('https://cdn.example.com/segmento', 'video/mp4'), 'video/mp4');
  assert.equal(ct('https://cdn.example.com/segmento', 'application/octet-stream'), 'application/octet-stream');
  assert.equal(ct('https://cdn.example.com/segmento', 'image/png'), 'video/MP2T');
  assert.equal(ct('https://cdn.example.com/segmento', ''), 'video/MP2T');
});

test('item5: watch-hls e irmãos normalizam; nenhum CT cru de segmento', () => {
  const watch = read('server/routes/watchplayerRoutes.ts');
  assert.ok(watch.includes('resolveLiveSegmentContentType(upstream.url || effectiveUrl, contentType)'));
  assert.ok(!watch.includes('res.setHeader("Content-Type", contentType || "video/MP2T")'),
    'watch-hls não repassa CT cru');

  const byse = read('server/routes/byseRoutes.ts');
  assert.ok(byse.includes("resolveLiveSegmentContentType(url,upstream.headers.get('content-type')||'')"));
  assert.ok(!byse.includes("['content-type','accept-ranges']"), 'byse não copia content-type cru');

  const saimo = read('server/routes/saimoRoutes.ts');
  assert.equal(
    (saimo.match(/resolveLiveSegmentContentType\(upstream\.url \|\| targetUrl, contentType\)/g) || []).length,
    2,
    'saimo-hls-segment normaliza no pipe e no buffer não-playlist',
  );

  // Anidigital/streamberry delegam ao helper canônico (sem cópia divergente).
  const anidigital = read('server/routes/anidigitalRoutes.ts');
  assert.ok(anidigital.includes('return resolveLiveSegmentContentType(url, upstreamContentType || "");'));
  assert.ok(!anidigital.includes('includes("image/webp") ? ct'), 'cópia que só tratava webp removida');
  const streamberry = read('server/routes/streamberryRoutes.ts');
  assert.ok(streamberry.includes('return resolveLiveSegmentContentType(url, upstreamContentType);'));
});
