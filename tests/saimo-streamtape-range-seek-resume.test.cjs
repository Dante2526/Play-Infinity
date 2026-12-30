/**
 * Itens 8, 10 e 12 da bateria (Saimo + StreamTape).
 *
 * 8. Saimo HLS: Range do cliente era encaminhado pra manifesto
 *    .m3u8/.txt — probe bytes=0-0 → 206 "#" → manifesto "inválido" →
 *    markSourceFailed envenenava cache negativo/breaker de fonte
 *    saudável. candidateIsHls já existia (orçamento), mas o Range era
 *    incondicional; o WatchPlayer já fazia certo (watchProxyRangeHeader,
 *    só .m3u8 + rebusca sem Range em 206). Correção: Range só pra
 *    não-HLS (cobrindo .txt/embedplayer2), manifesto 206 truncado é
 *    rebuscado sem Range e nunca marca fonte morta; 416 também não.
 * 10. SEEK_RELATIVE sem clamp superior a v.duration (saimo+streamtape)
 *    e streamtape SEEK_RELATIVE/SKIP_INTRO sem recovery.seek.
 *    Irmãos SEEK/SEEK_ABSOLUTE também sem clamp. Correção: clamp
 *    [0, duration] em todos + recovery.seek alinhado no streamtape.
 * 12. Retomada Saimo HLS após pausa >2min só fazia hls.startLoad(pos):
 *    manifesto VOD ENDLIST já parseado não é rebuscado, URLs de
 *    segmento expiradas seguiam. Correção: recriar a instância HLS na
 *    mesma posição (manifesto/sub-playlists/URLs frescos), também na
 *    recuperação de NETWORK_ERROR fatal (mesma causa), com flag fora
 *    da instância contra loop.
 *
 * Determinístico, sem bun/rede: helpers puros reais via _prod-extract
 * + guardas de fiação no fonte dos iframes/handlers.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { loadProduction } = require('./_prod-extract.cjs');

const { isHlsSourceUrl } = loadProduction('server/routes/saimoRoutes.ts', ['isHlsSourceUrl']);
const saimo = loadProduction(
  'server/routes/saimoRoutes.ts',
  ['saimoUpstreamRangeHeader', 'clampSaimoSeekTarget'],
  { isHlsSourceUrl },
);
const tape = loadProduction('server/routes/streamtapeRoutes.ts', ['clampStreamtapeSeekTarget']);

const saimoSrc = read('server/routes/saimoRoutes.ts');
const tapeSrc = read('server/routes/streamtapeRoutes.ts');

// Bloco de um handler de mensagem no iframe (do marcador até o próximo if).
function handlerBlock(src, marker) {
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `handler ${marker} não encontrado`);
  const rest = src.slice(start + marker.length);
  const next = rest.search(/\n        if \(d\.type === /);
  return next >= 0 ? rest.slice(0, next) : rest.slice(0, 1200);
}

test('item 8: Range nunca vai pra manifesto HLS (.m3u8/.txt/embedplayer2)', () => {
  const range = 'bytes=0-0';
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/v/playlist.m3u8', range), undefined);
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/v/playlist.m3u8?tok=x', range), undefined);
  assert.equal(saimo.saimoUpstreamRangeHeader('https://embedplayer2.xyz/cdn/hls/abc/master.txt', range), undefined);
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/v/master.txt?x=1', 'bytes=100-200'), undefined);
  // MP4 progressivo mantém o Range (seek/pin dependem dele).
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/v/movie.mp4', range), range);
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/v/movie.mp4?x=1', 'bytes=500-'), 'bytes=500-');
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/v/movie.mp4', undefined), undefined);
});

test('item 8: handler usa o helper, rebusca manifesto 206 sem Range e não envenena', () => {
  // Sem encaminhamento incondicional do Range do cliente.
  assert.ok(!saimoSrc.includes('headers["Range"] = req.headers.range'));
  assert.match(saimoSrc, /saimoUpstreamRangeHeader\(\s*streamUrl,/);
  // Manifesto extensionless truncado por Range: rebusca inteiro.
  assert.match(saimoSrc, /upstreamRes\.status === 206 && rangeForwarded/);
  assert.match(saimoSrc, /upstreamRes = await fetchCandidate\(false\)/);
  // Manifesto inválido/excedido em 206 (pedaço) não marca fonte morta.
  assert.match(saimoSrc, /if \(upstreamRes\.status !== 206\) markSourceFailed\(streamUrl\);\n          continue;\n        \}\n        const trimmed/);
  // 416 (Range fora do arquivo) não envenena cache/breaker nem solta pin.
  assert.match(saimoSrc, /if \(upstreamRes\.status !== 416\) \{\n          markSourceFailed/);
  // Irmão: proxy de segmento encaminha Range SÓ pra mídia (byterange/
  // init segment) via o mesmo helper — manifesto/sub-playlist nunca
  // leva Range, e range malformado/multi não atravessa.
  const segStart = saimoSrc.indexOf('export async function handleSaimoHlsSegment');
  const segEnd = saimoSrc.indexOf('saimoRouter.get("/api/saimo-hls-segment"');
  assert.ok(segStart >= 0 && segEnd > segStart);
  const segBlock = saimoSrc.slice(segStart, segEnd);
  assert.match(segBlock, /saimoUpstreamRangeHeader\(\s*targetUrl,/);
  assert.ok(!segBlock.includes('headers["Range"] = req.headers.range'),
    'Range do cliente nunca vai cru pro upstream');
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/seg.ts', 'bytes=0-1,4-5'), undefined);
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/seg.ts', 'bytes=abc'), undefined);
  assert.equal(saimo.saimoUpstreamRangeHeader('https://embedplayer2.xyz/m3/abc', 'bytes=0-99'), undefined);
  assert.equal(saimo.saimoUpstreamRangeHeader('https://cdn.example/seg.ts', 'bytes=100-199'), 'bytes=100-199');
});

test('item 10: clamp de seek [0, duration] nos dois players', () => {
  for (const clamp of [saimo.clampSaimoSeekTarget, tape.clampStreamtapeSeekTarget]) {
    assert.equal(clamp(50, 100), 50);
    assert.equal(clamp(150, 100), 100);
    assert.equal(clamp(-30, 100), 0);
    assert.equal(clamp(100, 100), 100);
    assert.equal(clamp(0, 100), 0);
    // Duration desconhecida/Infinity (live): só piso.
    assert.equal(clamp(150, NaN), 150);
    assert.equal(clamp(150, Infinity), 150);
    assert.equal(clamp(150, 0), 150);
    assert.equal(clamp(-5, NaN), 0);
    assert.equal(clamp(NaN, 100), 0);
  }
});

test('item 10: todos os seeks clampados; streamtape com recovery.seek em todos', () => {
  for (const src of [saimoSrc, tapeSrc]) {
    for (const marker of ['d.type === "SEEK"', 'd.type === "SEEK_ABSOLUTE"', 'd.type === "SEEK_RELATIVE"', 'd.type === "SKIP_INTRO"']) {
      assert.match(handlerBlock(src, marker), /clampSeekTarget\(/, `${marker} sem clamp`);
    }
    // Sem o padrão antigo sem teto.
    assert.ok(!src.includes('Math.max(0, v.currentTime + d.seconds)'));
    assert.ok(!src.includes('(v.duration || 99999) - 5'));
  }
  for (const marker of ['d.type === "SEEK"', 'd.type === "SEEK_ABSOLUTE"', 'd.type === "SEEK_RELATIVE"', 'd.type === "SKIP_INTRO"']) {
    assert.match(handlerBlock(tapeSrc, marker), /recovery\.seek\(/, `${marker} sem recovery.seek`);
  }
});

test('item 12: retomada longa recria HLS na posição, sem startLoad', () => {
  // Nenhum startLoad sobrou (nem retomada, nem recovery de rede).
  assert.ok(!/\.startLoad\(/.test(saimoSrc));
  const resumeStart = saimoSrc.indexOf('function resumeAfterLongPause()');
  assert.ok(resumeStart >= 0);
  const resume = saimoSrc.slice(resumeStart, resumeStart + 700);
  assert.match(resume, /120000/);
  assert.match(resume, /recreateHlsAtPosition\(\)/);
  // Recriação preserva posição via initialSeek e destrói a instância velha.
  const recStart = saimoSrc.indexOf('function recreateHlsAtPosition()');
  assert.ok(recStart >= 0);
  const recreate = saimoSrc.slice(recStart, recStart + 600);
  assert.match(recreate, /initialSeek = pos > 0 \? pos : 0/);
  assert.match(recreate, /hls\.destroy\(\)/);
  assert.match(recreate, /startHls\(\)/);
  // Recovery de NETWORK_ERROR fatal usa a mesma renovação, 1x, com
  // flag fora da instância (recriar não pode virar loop).
  assert.match(saimoSrc, /function canRenewNet\(\)/);
  assert.match(saimoSrc, /netRenewalCount < 2/); // teto por posição, sem loop 403
  assert.match(saimoSrc, /v\.currentTime - netRenewalPos > 15/); // só progresso real devolve orçamento
});
