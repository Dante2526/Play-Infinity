// Bateria 2026-12-16 itens 1/2/8:
// 1 volume salvo <100% desmutava autoplay mudo (restauração automática
//   sem preserveMuted; wrappers desmutavam; VIP desligava recovery).
// 2 Live: onPlay lia isMutedRef velho (espelho via useEffect pós-commit)
//   e desmutava o fallback mudo do autoplay bloqueado.
// 8 WatchPlayer: autoStartTimer (60ms) atropelava PAUSE intencional e
//   timeupdate disparava ended pausado (seek p/ últimos 1,5s).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

// --- Item 1 -------------------------------------------------------------
const wrappers = {
  'server/routes/myembedRoutes.ts': 3, // VIP art+v, fallback, markUserVolumeControl
  'server/services/byse/core.ts': 1,
  'server/routes/saimoRoutes.ts': 1,
  'server/services/streamberryResolver.ts': 1,
  'server/routes/streamtapeRoutes.ts': 1,
  'server/routes/mixdrop.ts': 2, // art + v
  'server/routes/watchplayerRoutes.ts': 1,
  'server/routes/animeStreamRoutes.ts': 5, // 2 wrappers art+v + stub blogger
  'server/routes/nativePlayerRoutes.ts': 1,
  'server/services/anidigitalResolver.ts': 1, // irmão fora da lista original
};

test('1: restauração automática manda SET_VOLUME com preserveMuted', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  // Smart TV: elemento nasce 100% (rocker do controle manda no ganho);
  // fora dela, restaura prefs com preserveMuted.
  assert.match(modal, /prefs\.volume < 1 && !tvFullVolume\) target\?\.postMessage\(\{ type: "SET_VOLUME", volume: prefs\.volume, preserveMuted: true \}/);
  // Nenhum outro SET_VOLUME automático sem preserveMuted no modal.
  for (const line of modal.split('\n').filter((l) => l.includes('"SET_VOLUME"') && l.includes('postMessage'))) {
    assert.ok(line.includes('preserveMuted: true'), line.trim());
  }
  // Ponte offline obedece o mesmo contrato.
  assert.match(modal, /if \(!cmd\.preserveMuted\) video\.muted = clamped === 0;/);
});

test('1: todo wrapper só mexe no muted em SET_VOLUME sem preserveMuted (muted = vol===0)', () => {
  for (const [file, min] of Object.entries(wrappers)) {
    const src = read(file);
    const guards = (src.match(/preserveMuted/g) || []).length;
    assert.ok(guards >= min, `${file}: ${guards} guardas preserveMuted, esperado >= ${min}`);
    // Nenhum desmute incondicional por volume >0 sobrou.
    assert.doesNotMatch(src, /if \((?:d\.volume|vol|volVal|volNext|volume) > 0\) (?:\{|v\.muted|art\.muted|muted)/, file);
    // Novo modelo (auditoria 10): gesto manual de volume define
    // muted = (vol === 0) — volume 0 muta, >0 desmuta — mas SÓ atrás
    // de !preserveMuted (mesma linha ou bloco aberto logo acima);
    // restauração automática não mexe no muted.
    const lines = src.split('\n');
    lines.forEach((line, i) => {
      if (!/\.muted = \(.*=== 0\)|^\s*muted = \(.*=== 0\)/.test(line)) return;
      const guarded = /!.*preserveMuted/.test(line) ||
        lines.slice(Math.max(0, i - 3), i).some((l) => /if \(!.*preserveMuted\) \{/.test(l));
      assert.ok(guarded, `${file}:${i + 1}: muted=(vol===0) sem guarda !preserveMuted: ${line.trim()}`);
    });
  }
});

test('1: VIP não chama markUserVolumeControl na restauração automática', () => {
  const vip = read('server/routes/myembedRoutes.ts');
  assert.match(vip, /if \(!e\.data\.preserveMuted\) markUserVolumeControl\(\);/);
  // SET_MUTED (gesto real) continua marcando controle do usuário.
  assert.match(vip, /case "SET_MUTED":\s*\n\s*case "setMuted":\s*\n\s*markUserVolumeControl\(\);/);
});

test('1: ação do usuário continua desmutando (slider/gesto/teclado/voz)', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  // Nenhum comando da skin carrega preserveMuted: são gestos.
  assert.doesNotMatch(skin, /preserveMuted/);
  assert.ok((skin.match(/sendCommand\(\{ type: "SET_MUTED", muted: false \}\)/g) || []).length >= 4);
  assert.ok((skin.match(/sendCommand\(\{ type: "SET_VOLUME", volume:/g) || []).length >= 4);
  const sliders = read('src/components/player/SkinVerticalSliders.tsx');
  assert.doesNotMatch(sliders, /preserveMuted/);
});

// --- Item 2 -------------------------------------------------------------
test('2: setIsMuted/setVolume do Live atualizam a ref síncrono', () => {
  const hook = read('src/hooks/useLiveVolume.ts');
  assert.match(hook, /const setIsMuted = useCallback\(\(value: boolean\) => \{\s*\n\s*isMutedRef\.current = value;\s*\n\s*setIsMutedState\(value\);/);
  assert.match(hook, /const setVolume = useCallback\(\(value: number\) => \{\s*\n\s*volumeRef\.current = value;\s*\n\s*setVolumeState\(value\);/);
  // Exportado é o setter síncrono (fallbacks do modal/DASH usam ele).
  assert.match(hook, /return \{\s*\n\s*isMuted,\s*\n\s*setIsMuted,/);
  // onPlay aplica pela ref: com setter síncrono ela já é true no play().
  const modal = read('src/components/LivePlayerModal.tsx');
  assert.match(modal, /onPlay=\{\(\) => \{[\s\S]{0,200}applyUserVolume\(videoRef\.current\)/);
});

test('2: todo fallback mudo marca muted antes do play de retry', () => {
  const modal = read('src/components/LivePlayerModal.tsx');
  const dash = read('src/services/liveDashEngine.ts');
  // MANIFEST_PARSED + loadedmetadata nativo + watchdog 2,5s no modal.
  assert.equal((modal.match(/setIsMuted\(true\);/g) || []).length, 3);
  for (const src of [modal, dash]) {
    for (const m of src.matchAll(/\.muted = true;\s*\n\s*setIsMuted\(true\);\s*\n\s*(?:video|v)\.play\(\)/g)) {
      assert.ok(m, 'fallback ordenado');
    }
  }
  assert.match(dash, /video\.muted = true;\s*\n\s*setIsMuted\(true\);\s*\n\s*video\.play\(\)/);
});

// --- Item 8 -------------------------------------------------------------
test('8: WatchPlayer piUserPaused segura o autoStartTimer', () => {
  const watch = read('server/routes/watchplayerRoutes.ts');
  assert.match(watch, /var piUserPaused = false;/);
  assert.match(watch, /function triggerPlay\(\) \{\s*\n\s*piUserPaused = false;/);
  assert.match(watch, /function triggerPause\(\) \{\s*\n\s*piUserPaused = true;/);
  // Play forçado do tick de 60ms respeita a flag. O restore AV Sync
  // saiu na Varredura 2 (sessionStorage em origem opaca não sobrevive
  // ao reload = loop infinito): freeze persistente emite
  // WATCHPLAY_UNAVAILABLE uma vez e o modal orça reload/fallback.
  assert.match(watch, /if \(!piUserPaused && v\.paused && \(v\.readyState >= 1/);
  assert.doesNotMatch(watch, /_pi_avsync_state|_pi_avsync_seek_pos/);
  assert.match(watch, /reason: "av_sync_persistent_freeze"/);
  // Toggle via artInstance e SEEK resumePlay também mantêm a flag.
  assert.match(watch, /piUserPaused = !\(vBeforeToggle && vBeforeToggle\.paused\);/);
  assert.equal((watch.match(/if \(e\.data\.resumePlay\) piUserPaused = false;/g) || []).length, 2);
  // Pausa intencional não vira timeout_no_stream/no_sources.
  assert.match(watch, /if \(!piUserPaused && !piAutoStartHeld && tries > 40/);
  assert.match(watch, /if \(!piUserPaused && \(!v \|\|/);
});

test('8: ended por timeupdate só tocando; ended nativo intacto', () => {
  const watch = read('server/routes/watchplayerRoutes.ts');
  assert.match(watch, /if \(!v\.paused && dur > 30 && cur >= \(dur - 1\.5\)\) \{\s*\n\s*notifyEpisodeEnded\(\);/);
  assert.match(watch, /document\.addEventListener\('ended'/);
  assert.match(watch, /artInstance\.on\('video:ended', notifyEpisodeEnded\)/);
});

test('8 irmãos: autoplay de evento/timer respeita pausa intencional', () => {
  const vip = read('server/routes/myembedRoutes.ts');
  assert.match(vip, /function tryAutoPlay\(\) \{\s*\n\s*if \(_userPauseIntent\) return;/);
  const saimo = read('server/routes/saimoRoutes.ts');
  assert.match(saimo, /function autoPlay\(\) \{[\s\S]{0,300}if \(userPaused\) return;/);
  // Demais wrappers: ended só pelo evento nativo, sem limiar timeupdate.
  for (const file of [
    'server/routes/nativePlayerRoutes.ts',
    'server/routes/streamtapeRoutes.ts',
    'server/routes/saimoRoutes.ts',
    'server/services/streamberryResolver.ts',
    'server/services/anidigitalResolver.ts',
    'server/routes/mixdrop.ts',
    'server/routes/animeStreamRoutes.ts',
    'server/routes/myembedRoutes.ts',
  ]) {
    assert.doesNotMatch(read(file), /dur(?:ation)? - 1\.5/, file);
  }
});
