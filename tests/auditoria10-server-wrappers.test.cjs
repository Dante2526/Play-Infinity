// Auditoria 10 (servidor): itens 2, 6, 7 e 10-wrappers.
// 2: restore A/V Sync em sessionStorage (origem opaca: nunca
//    persistia) removido na Varredura 2; ?t= nas três vias.
// 6: legenda <track>.mode é expando inútil; mode vive no TextTrack.
// 7: MixDrop perdia ±10s encadeados (ignorava e.data.time), ready
//    forçava volume=1, SET_VOLUME 0 sem muted. Irmãos idem.
// 10: undo de skip intro emitia WATCHPLAY_INTRO_SKIPPED; auto-healer
//    lia window.hls (nunca atribuído) em vez de __lastHlsInstance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const count = (src, re) => (src.match(re) || []).length;

test('item 2: sem restore AV Sync em storage; ?t= aplicado timer/interval/canplay', () => {
  // Varredura 2 item 1: o restore pós-reload lia sessionStorage em
  // origem opaca (shim em memória) — nunca restaurava e o reload do
  // healer virava loop. Restore removido; posição pós-falha é do
  // modal (resume plan + orçamento de reload) e o ?t= da URL segue
  // aplicado nas três vias, sem timer cancelando.
  const w = read('server/routes/watchplayerRoutes.ts');
  assert.ok(!w.includes('applyAvsyncRestore'), 'restore morto removido');
  assert.ok(!w.includes('_pi_avsync_seek_pos'), 'posição não mora em sessionStorage');
  assert.ok(!w.includes('location.reload'), 'healer não recarrega o iframe');
  assert.match(w, /reason: "av_sync_persistent_freeze"/);
  // Timer, interval de 250ms e canplay aplicam o seek inicial.
  assert.ok(count(w, /applyInitialResumeSeek\(v\);/g) >= 2, 'timer + interval');
  assert.match(w, /if \(evtName === 'canplay'\) \{\s*applyInitialResumeSeek\(e\.target\);/);
  // Timer encerra no play sem hold de restore.
  assert.match(w, /if \(!v\.paused\) \{\s*clearInterval\(autoStartTimer\);/);
  // Irmãos sem restore em sessionStorage: myembed/anime já aplicam o
  // ?t= em loadedmetadata/canplay (sem timer que cancele).
  assert.match(read('server/routes/myembedRoutes.ts'), /art\.on\("video:canplay", applyInitialSeek\);/);
  assert.match(read('server/routes/animeStreamRoutes.ts'), /art\.on\("video:canplay", applyInitialSeek\);/);
});

test('item 6: mode no TextTrack (this.track/tr.track) em todo wrapper', () => {
  const expected = {
    'server/routes/watchplayerRoutes.ts': 1,
    'server/routes/nativePlayerRoutes.ts': 1,
    'server/routes/animeStreamRoutes.ts': 3,
    'server/routes/mixdrop.ts': 1,
    'server/routes/myembedRoutes.ts': 2,
  };
  for (const [rel, n] of Object.entries(expected)) {
    const src = read(rel);
    assert.equal(count(src, /if \(this\.track\) this\.track\.mode = 'showing';/g), n, rel);
    assert.equal(count(src, /if \(tr\.track\) tr\.track\.mode = e\.data\.show \? 'showing' : 'hidden';/g), n, rel);
    assert.doesNotMatch(src, /this\.mode = 'showing'|[^.]tr\.mode =/, rel);
  }
});

test('item 7: SEEK_RELATIVE usa e.data.time (encadeado) em todo wrapper', () => {
  // Já usavam time: watchplayer, anime (3), myembed 1º, native.
  assert.match(read('server/routes/watchplayerRoutes.ts'),
    /var newTime = typeof e\.data\.time === "number"/);
  assert.equal(count(read('server/routes/animeStreamRoutes.ts'),
    /typeof e\.data\.time === "number" && !isNaN\(e\.data\.time\)/g), 3);
  // Corrigidos: mixdrop, myembed 2º, saimo, streamtape, anidigital,
  // streamberry, byse.
  assert.match(read('server/routes/mixdrop.ts'),
    /e\.data\.type === "SEEK_RELATIVE" && typeof e\.data\.time === "number" && isFinite\(e\.data\.time\)\s*\? e\.data\.time/);
  assert.match(read('server/routes/myembedRoutes.ts'),
    /var relTarget = typeof e\.data\.time === 'number' && isFinite\(e\.data\.time\)/);
  for (const rel of ['server/routes/saimoRoutes.ts', 'server/routes/streamtapeRoutes.ts',
    'server/services/anidigitalResolver.ts', 'server/services/streamberryResolver.ts']) {
    assert.match(read(rel), /var relTarget = typeof d\.time === "number" && isFinite\(d\.time\)/, rel);
  }
  assert.match(read('server/services/byse/core.ts'),
    /typeof d\.time === "number" && isFinite\(d\.time\) \? d\.time : relBase \+ d\.seconds/);
});

test('item 7: volume 0 manual muta; preserveMuted não desmuta nem muta', () => {
  // Nenhum handler sobra no padrão antigo "só desmuta se >0".
  const files = ['server/routes/mixdrop.ts', 'server/routes/myembedRoutes.ts',
    'server/routes/animeStreamRoutes.ts', 'server/routes/saimoRoutes.ts',
    'server/routes/streamtapeRoutes.ts', 'server/services/anidigitalResolver.ts',
    'server/services/streamberryResolver.ts', 'server/services/byse/core.ts'];
  for (const rel of files) {
    assert.doesNotMatch(read(rel), /(volume|vol|volNext|volVal) > 0 && !\w*\.?preserveMuted/, rel);
  }
  assert.match(read('server/routes/mixdrop.ts'), /if \(!e\.data\.preserveMuted\) \{ mseNativePrefsTouched\.muted = true; art\.muted = \(volVal === 0\); if \(!art\.muted\) \{ manualUnmutePending = (playInFlight|autoPlayInFlight); if \(pendingManualPlay && pendingManualPlay\.el && pendingManualPlay\.el\.isConnected === false\) pendingManualPlay = null; mutedFallbackEngaged = false; autoplayMutedWarningPosted = false; \} else \{ manualUnmutePending = false; mutedFallbackEngaged = false; \} \}/);
  assert.equal(count(read('server/routes/myembedRoutes.ts'), /muted = \(vol === 0\)/g), 4);
  assert.equal(count(read('server/routes/animeStreamRoutes.ts'), /muted = \(volNext === 0\)/g), 4);
  assert.match(read('server/routes/animeStreamRoutes.ts'), /if \(!e\.data\.preserveMuted\) muted = \(volume === 0\);/);
  for (const rel of ['server/routes/saimoRoutes.ts',
    'server/services/anidigitalResolver.ts', 'server/services/streamberryResolver.ts',
    'server/services/byse/core.ts']) {
    assert.match(read(rel), /if \(!d\.preserveMuted\) v\.muted = \(Math\.max\(0, Math\.min\(1, d\.volume\)\) === 0\);/, rel);
  }
  // StreamTape: desmutar por volume também rearma aviso/fallback mudo.
  assert.match(read('server/routes/streamtapeRoutes.ts'), /if \(!d\.preserveMuted\) \{ nativePrefsTouched\.muted = true; v\.muted = \(Math\.max\(0, Math\.min\(1, d\.volume\)\) === 0\); if \(!v\.muted\) \{ manualUnmutePending = (playInFlight|autoPlayInFlight); if \(v\.isConnected === false\) pendingManualPlay = false; mutedFallbackEngaged = false; mutedWarningPosted = false; \} else \{ manualUnmutePending = false; mutedFallbackEngaged = false; \} \}/);
  // Modelo que já estava certo: watchplayer e native.
  assert.match(read('server/routes/watchplayerRoutes.ts'), /if \(!e\.data\.preserveMuted\) v\.muted = \(vol === 0\);/);
  assert.match(read('server/routes/nativePlayerRoutes.ts'), /if \(!cmd\.preserveMuted\) video\.muted = \(cmd\.volume === 0\);/);
  // Ready do MixDrop não sobrescreve SET_VOLUME já recebido.
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /window\.__piMixdropVolumeSet = true;/);
  assert.match(mix, /art\.on\("ready", function\(\) \{ if \(!window\.__piMixdropVolumeSet\)/);
});

test('item 10: undo não emite INTRO_SKIPPED; healer usa __lastHlsInstance', () => {
  const w = read('server/routes/watchplayerRoutes.ts');
  assert.match(w, /if \(sec > 0\) \{\s*try \{\s*window\.parent\.postMessage\(\{\s*type: "WATCHPLAY_INTRO_SKIPPED",/);
  // Só o watchplayer emite o evento (irmãos não emitem: nada a corrigir).
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const emitters = walk(path.join(ROOT, 'server'))
    .filter((f) => f.endsWith('.ts') && fs.readFileSync(f, 'utf8').includes('WATCHPLAY_INTRO_SKIPPED'));
  assert.deepEqual(emitters.map((f) => path.relative(ROOT, f)), ['server/routes/watchplayerRoutes.ts']);
  // window.hls nunca é atribuído em server/**: healer não pode lê-lo.
  for (const f of walk(path.join(ROOT, 'server')).filter((f) => f.endsWith('.ts'))) {
    assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /\|\| window\.hls\b/, path.relative(ROOT, f));
  }
  assert.match(w, /var hls = \(window\.artInstance && window\.artInstance\.hls\) \|\| window\.__lastHlsInstance;/);
  assert.match(read('server/routes/myembedRoutes.ts'),
    /var hls = \(window\.artInstance && window\.artInstance\.hls\) \|\| window\.__lastHlsInstance;/);
  // Quem cria Hls registra a instância (watch já registrava no patch).
  assert.match(read('server/routes/myembedRoutes.ts'), /window\.__lastHlsInstance = hls;/);
  assert.equal(count(read('server/routes/animeStreamRoutes.ts'), /window\.__lastHlsInstance = hls;/g), 2);
});
