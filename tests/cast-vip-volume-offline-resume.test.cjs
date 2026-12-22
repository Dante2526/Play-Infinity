// Bateria itens 3/5/6/11 (parte Cast + VIP/myembed):
// 3  Cast resolve link direto p/ wrapper HTML de qualquer servidor,
//    nao so WatchPlay; URL ja direta e live nao sao trocadas.
// 5  SET_VOLUME >0 desmuta nos dois wrappers VIP (Artplayer + fallback).
// 6  offline nao emite UNAVAILABLE (buffer segue); online retoma.
// 11 ?t= posiciona nos dois wrappers; SEEK do modal cancela o inicial.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const cast = read('src/components/CastModal.tsx');
const vip = read('server/routes/myembedRoutes.ts');

// Sem bun/esbuild: extrai isDirectCastUrl da fonte e avalia a logica real.
const sdk = read('src/services/webCastSdk.ts');
const fnSrc = sdk.slice(sdk.indexOf('export function isDirectCastUrl'));
const fnBody = fnSrc.slice(0, fnSrc.indexOf('\n}\n') + 3)
  .replace('export function isDirectCastUrl(url: string): boolean', 'function isDirectCastUrl(url)')
  .replace('let parsed: URL;', 'let parsed;');
const isDirectCastUrl = new Function(fnBody + '; return isDirectCastUrl;')();

test('3: wrapper HTML/embed nao e direto; stream de midia e', () => {
  for (const u of [
    'https://v1.watchplay.shop/movie/123',
    '/api/watchplayer-stream?url=x',
    '/api/myembed-stream?id=1&type=movie',
    '/api/md-stream?url=x',
    '/api/vip-proxy-iframe?id=1',
    '/api/watchplay-proxy-iframe?id=1',
  ]) assert.equal(isDirectCastUrl(u), false, u);
  for (const u of [
    '/api/byse-stream?id=1',
    '/api/saimo-stream?id=1&prefer=hls',
    '/api/streamberry-hls?u=x',
    'https://cdn.example.com/filme/master.m3u8?token=abc',
    'https://cdn.example.com/filme/video.mp4',
  ]) assert.equal(isDirectCastUrl(u), true, u);
});

test('3: resolve sempre que nao-direto (sem gate WatchPlay), live fora', () => {
  assert.doesNotMatch(cast, /isDefaultWatchplay/);
  assert.match(cast, /const needsDirectResolution = !isLive && !!mediaDetails && !isDirectCastUrl\(finalUrl\);/);
  assert.match(cast, /if \(mediaDetails && needsDirectResolution\)/);
  // Resultado da resolucao so entra se for direto de verdade.
  assert.match(cast, /data\.videoUrl && isDirectCastUrl\(data\.videoUrl\)/);
  assert.match(cast, /data\.success && data\.url && isDirectCastUrl\(data\.url\)/);
  // Sem link direto: mensagem honesta nos 4 fluxos (web, externo,
  // nativo VOD e nativo Live validado — item 23), sem empurrar p/ o
  // App Externo que falharia igual; QR e a saida real.
  assert.equal((cast.match(/nem o Chromecast nem o App Externo conseguem reproduzir/g) || []).length, 4);
});

test('5: SET_VOLUME manual define muted=(vol===0) nos dois wrappers; volume clampado', () => {
  // Novo modelo (auditoria 10): sem preserveMuted, volume 0 muta e
  // >0 desmuta via muted = (vol === 0); restore automático
  // (preserveMuted) não mexe no muted. Bloco guardado nos 2 wrappers.
  assert.equal((vip.match(/if \(!e\.data\.preserveMuted\) \{/g) || []).length, 2);
  assert.equal((vip.match(/var vol = Math\.max\(0, Math\.min\(1, e\.data\.volume\)\);/g) || []).length, 2);
  // Artplayer: art + video; fallback: artInstance + video.
  assert.match(vip, /if \(!e\.data\.preserveMuted\) \{\s*\n\s*if \(art\) art\.muted = \(vol === 0\);\s*\n\s*if \(v\) v\.muted = \(vol === 0\);/);
  assert.match(vip, /if \(!e\.data\.preserveMuted\) \{[\s\S]{0,200}window\.artInstance\.muted = \(vol === 0\)[\s\S]{0,120}v\.muted = \(vol === 0\);/);
  // Nenhum desmute incondicional por volume >0 sobrou.
  assert.doesNotMatch(vip, /if \(vol > 0/);
  // NaN nao passa (setter de volume lancaria e mataria o sendStatus).
  assert.equal((vip.match(/isFinite\(e\.data\.volume\)/g) || []).length, 2);
});

test('6: offline nao mata; fatal de rede offline nao conta retry', () => {
  assert.doesNotMatch(vip, /vip_network_offline/);
  assert.match(vip, /case Hls\.ErrorTypes\.NETWORK_ERROR:\s*\n(?:.*\n)*?\s*if \(navigator\.onLine === false\) break;/);
  // Online retoma load e play (so se tocava antes), nos dois wrappers.
  assert.match(vip, /window\.addEventListener\('online', function\(\) \{[\s\S]{0,600}art\.hls\.startLoad\(\)/);
  assert.match(vip, /_vipWasPlayingBeforeOffline && v && v\.paused/);
  assert.match(vip, /_vipFallbackWasPlaying && v && v\.paused/);
  // Erro nativo/fast-fail offline adia; persistindo online, emite.
  assert.match(vip, /_vipNativeErrorWhileOffline = true; return;/);
  assert.match(vip, /if \(navigator\.onLine === false\) return;\s*\n\s*if \(v\.error \|\| v\.networkState === 3\)/);
});

test('11: ?t= parseado com clamp e aplicado nos dois wrappers', () => {
  assert.match(vip, /const t = Math\.floor\(Number\(req\.query\.t\) \|\| 0\);\s*\n\s*return t > 2 \? Math\.min\(t, 86400\) : 0;/);
  assert.equal((vip.match(/var initialSeek = \$\{initialSeekSec\};/g) || []).length, 2);
  assert.match(vip, /art\.on\("video:loadedmetadata", applyInitialSeek\);/);
  assert.match(vip, /_initialSeekPoll = setInterval/);
  // Alem do fim nao seeka (nao encerra o titulo).
  assert.equal((vip.match(/initialSeek >= dur - 2/g) || []).length, 2);
  // SEEK/SEEK_RELATIVE/SKIP do modal cancelam o inicial (2 wrappers x 3).
  assert.equal((vip.match(/_initialSeekPending = false;/g) || []).length >= 6, true);
});
