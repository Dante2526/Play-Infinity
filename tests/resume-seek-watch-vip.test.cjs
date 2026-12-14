// Retomada/troca de servidor: quem honra ?t= na URL do iframe e quem
// só obedece ao postMessage SEEK. WatchPlayer/VIP ignoram t — suprimir
// o SEEK deles voltava pra 00:00 (bug crítico 2026-12-13).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

function loadTs(rel) {
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', rel)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const m = new Module(__filename, module);
  m._compile(build.outputFiles[0].text, __filename);
  return m.exports;
}

const keys = loadTs('src/utils/playerServerKeys.ts');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('honram t: wrappers que leem req.query.t e fazem seek inicial', () => {
  for (const key of ['srv_mixdrop', 'srv_streamtape', 'srv_byse', 'srv_vidara',
    'srv_lulu', 'srv_saimo', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_anidigital']) {
    assert.equal(keys.serverHonorsResumeTimeParam(key), true, key);
  }
});

test('não honram t: WatchPlayer e VIP (só SEEK via postMessage)', () => {
  assert.equal(keys.serverHonorsResumeTimeParam('srv_watchplay'), false);
  assert.equal(keys.serverHonorsResumeTimeParam('srv_vip'), false);
  assert.equal(keys.serverHonorsResumeTimeParam(null), false);
  assert.equal(keys.serverHonorsResumeTimeParam('srv_desconhecido'), false);
});

test('Watch/VIP com &t=2700 NÃO suprimem o SEEK (retomada em 45:00)', () => {
  assert.equal(keys.urlAlreadyCarriesResumeTime(
    'srv_watchplay', '/api/watchplayer-stream?url=https%3A%2F%2Fv2.watchplay.shop%2Ftvshow%2F1%2F1%2F1&t=2700', 2700), false);
  assert.equal(keys.urlAlreadyCarriesResumeTime(
    'srv_vip', '/api/vip-proxy-iframe?id=1&s=1&e=1&t=2700', 2700), false);
  assert.equal(keys.urlAlreadyCarriesResumeTime(
    'srv_vip', '/api/myembed-stream?id=1&type=movie&t=2700', 2700), false);
});

test('quem honra t perto do alvo suprime o SEEK duplicado', () => {
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_byse', '/api/byse-proxy-iframe?id=1&t=2700', 2700), true);
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_mixdrop', '/api/md-stream?url=x&t=2699', 2700), true);
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_saimo_hls', '/api/saimo-proxy-iframe?id=1&t=2700.5', 2700), true);
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_vidara', '/api/streamberry-proxy-iframe?provider=vidara&t=2700'), true);
});

test('t longe do alvo (corte proporcional) não suprime: SEEK corretivo', () => {
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_byse', '/api/byse-proxy-iframe?id=1&t=2700', 1800), false);
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_byse', '/api/byse-proxy-iframe?id=1', 2700), false);
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_byse', '/api/byse-proxy-iframe?id=1&t=0', 0), false);
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_byse', '', 2700), false);
  assert.equal(keys.urlAlreadyCarriesResumeTime('srv_byse', null, 2700), false);
});

test('modal usa a decisão explícita nos dois pontos de SEEK inicial', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.equal((modal.match(/urlAlreadyCarriesResumeTime\(/g) || []).length, 2);
  assert.doesNotMatch(modal, /isSkinSupportedServerKey\(selectedServerKey\) &&\s*\n?\s*urlCarriedTime/);
  assert.doesNotMatch(modal, /isSkinSupportedServerKey\(selectedServerKey\) && \/\[&\\?\]t=/);
});

test('wrappers Watch/VIP tratam SEEK/SEEK_ABSOLUTE (destino do SEEK liberado)', () => {
  assert.match(read('server/routes/watchplayerRoutes.ts'), /case "SEEK":\s*\n\s*case "SEEK_ABSOLUTE":/);
  assert.match(read('server/routes/myembedRoutes.ts'), /case "SEEK":\s*\n\s*case "seek":\s*\n\s*case "SEEK_ABSOLUTE":/);
});

test('redirects legados preservam t em vez de descartar', () => {
  const redirects = read('server/routes/playerRedirects.ts');
  assert.match(redirects, /watchplayer-stream\?url=\$\{encodeURIComponent\(target\)\}\$\{resumeTimeParam\(t\)\}/);
  assert.match(redirects, /myembed-stream\?id=\$\{id\}&type=tv&s=\$\{season\}&e=\$\{episode\}\$\{nameParam\}\$\{resumeTimeParam\(t\)\}/);
  assert.match(read('server.ts'), /resumeT > 0 \? `&t=\$\{resumeT\}` : ""/);
});

// --- Bug 2: unmute forçado do VIP -------------------------------------------

test('VIP: sem watchdog de volume e sem forçar volume=1 no unmute', () => {
  const vip = read('server/routes/myembedRoutes.ts');
  assert.doesNotMatch(vip, /v\.muted \|\| v\.volume < 0\.1/);
  assert.doesNotMatch(vip, /function tryUnmute\(\) \{[^}]*v\.volume = 1/);
  assert.match(vip, /if \(_userVolumeControl\) return;/);
  assert.match(vip, /ua && !ua\.hasBeenActive\) \{ notifyAutoplayMuted\(\); return; \}/);
  assert.match(vip, /type: "WATCHPLAY_AUTOPLAY_MUTED"/);
});

test('VIP: comando de volume/mute da skin marca controle do usuário', () => {
  const vip = read('server/routes/myembedRoutes.ts');
  assert.equal((vip.match(/markUserVolumeControl\(\);/g) || []).length, 2);
  assert.match(vip, /case "SET_VOLUME":\s*\n\s*case "setVolume":\s*\n\s*markUserVolumeControl\(\);/);
  assert.match(vip, /case "SET_MUTED":\s*\n\s*case "setMuted":\s*\n\s*markUserVolumeControl\(\);/);
});

// --- Bug 3: watchdog de seek sabotando startLoad ----------------------------

for (const [name, rel] of [['VIP', 'server/routes/myembedRoutes.ts'], ['Watch', 'server/routes/watchplayerRoutes.ts']]) {
  test(`${name}: watchdog de seek observa e só recupera uma vez após 2,8s sem progresso`, () => {
    const src = read(rel);
    assert.match(src, /nowMs - lastProgressAt > 2800/);
    assert.match(src, /if \(!recovered && nowMs - lastProgressAt > 2800\) \{\s*\n\s*recovered = true;/);
    // startLoad direto só no helper dedupado e na recuperação tardia única
    assert.equal((src.match(/\.startLoad\(targetTime\)/g) || []).length, 1, 'recuperação única');
    assert.match(src, /function startLoadOnceForSeek\(hls, target\)/);
    assert.match(src, /nowMs - _lastSeekStartLoad\.at < 1500/);
  });
}

test('VIP: startLoad de erro fatal de rede continua (event-driven, teto 2 sem iniciar)', () => {
  const vip = read('server/routes/myembedRoutes.ts');
  assert.match(vip, /_fatalNetworkRetries <= 2/);
});

// --- Pop de fogo na troca de aba (barra inferior) ----------------------------

test('NavItem: pop só ao se tornar ativo, decorativo e sem travar navegação', () => {
  const nav = read('src/components/NavItem.tsx');
  assert.match(nav, /if \(isActive && !wasActiveRef\.current\)/);
  assert.match(nav, /pi-nav-flame-ring/);
  assert.match(nav, /pi-nav-ember/);
  assert.match(nav, /aria-hidden="true"/);
  assert.match(nav, /aria-current=\{isActive \? 'page' : undefined\}/);
  assert.match(nav, /data-tv-focusable="true"/);
});

test('CSS do pop: laranja do tema e prefers-reduced-motion respeitado', () => {
  const css = read('src/index.css');
  assert.match(css, /@keyframes pi-nav-icon-pop/);
  assert.match(css, /@keyframes pi-nav-flame-ring/);
  assert.match(css, /@keyframes pi-nav-ember/);
  assert.match(css, /border: 2px solid #f97316/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\n\s*\.pi-nav-icon-pop,/);
});
