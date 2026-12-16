// Seek otimista sem tela de carregamento: pular abertura/recap
// (flutuante, genérico, voz, tecla S, auto-skip), ±10s e scrubber não
// mostram overlay de loading, spinner grande imediato nem tela preta.
// Posição salta ao destino; buffering real além de 600ms ganha cobertura
// leve (backdrop + destino); watchdog faz um re-SEEK + PLAY no mesmo
// servidor e expira em silêncio. Lógica pura em
// src/components/player/optimisticSeek.ts + wiring por leitura de fonte.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let seek;
let resume;

before(async () => {
  const load = async (entry) => {
    try {
      const esbuild = require('esbuild');
      const out = await esbuild.build({
        stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false,
      });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    } catch {
      try {
        // Sem node_modules: bun empacota (resolve imports relativos).
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
        execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
        delete require.cache[tmp];
        return require(tmp);
      } catch {
        return import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
      }
    }
  };
  seek = await load('src/components/player/optimisticSeek');
  resume = await load('src/components/player/resumeCover');
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
// Corpo de uma função/trecho entre dois marcadores (wiring sem DOM).
const slice = (src, from, to) => {
  const start = src.indexOf(from);
  assert.notEqual(start, -1, `marcador inicial ausente: ${from}`);
  const end = to ? src.indexOf(to, start + from.length) : src.length;
  assert.notEqual(end, -1, `marcador final ausente: ${to}`);
  return src.slice(start, end);
};

const T0 = 1_000_000;
const mk = (extra = {}) => seek.createOptimisticSeek({
  kind: 'skip', originSec: 60, targetSec: 150, startedAtMs: T0, wasPlaying: true, ...extra,
});

// ── Criação: só vigia seek tocando, com salto real ───────────────────────

test('create: pausado, salto ínfimo e alvo inválido não ganham cobertura/watchdog', () => {
  assert.equal(mk({ wasPlaying: false }), null, 'pausado: recuperação daria PLAY contra o usuário');
  assert.equal(mk({ targetSec: 60.01 }), null, 'frame-step pousa no buffer');
  assert.equal(mk({ targetSec: NaN }), null);
  assert.equal(mk({ originSec: Infinity }), null);
  const s = mk();
  assert.equal(s.bufferingSinceMs, null);
  assert.equal(s.recoveryAttempted, false);
  assert.equal(s.settled, false);
});

test('limiares: buffering 600ms (mesmo da retomada), recuperação 7s, sem teto de cobertura', () => {
  assert.equal(seek.SEEK_BUFFERING_DELAY_MS, 600);
  assert.equal(seek.SEEK_BUFFERING_DELAY_MS, resume.RESUME_SPINNER_DELAY_MS);
  assert.equal(seek.SEEK_RECOVERY_MS, 7_000);
  assert.equal(seek.SEEK_COVER_MAX_MS, undefined, 'cobertura não expira por tempo bufferizando');
});

// ── Cobertura: nunca imediata, só buffering real além do limiar ─────────

test('cobertura: seek rápido sem buffering nunca cobre; buffering >600ms cobre', () => {
  const s = mk();
  assert.equal(seek.shouldShowSeekCover(s, T0), false, 'nada imediato');
  assert.equal(seek.shouldShowSeekCover(s, T0 + 5_000), false, 'sem buffering reportado, sem cobertura');
  const buffering = seek.observeOptimisticSeek(s, {
    nowMs: T0 + 100, paused: false, buffering: true, readyState: 1, incomingTime: 60,
  }).state;
  assert.equal(buffering.bufferingSinceMs, T0 + 100);
  assert.equal(seek.shouldShowSeekCover(buffering, T0 + 699), false, '599ms de buffering: ainda não');
  assert.equal(seek.shouldShowSeekCover(buffering, T0 + 700), true, '600ms de buffering real: cobertura leve');
  // Buffering que resolve antes do limiar: flash evitado.
  const resolved = seek.observeOptimisticSeek(buffering, {
    nowMs: T0 + 400, paused: false, buffering: false, readyState: 4, incomingTime: 60,
  }).state;
  assert.equal(resolved.bufferingSinceMs, null);
  assert.equal(seek.shouldShowSeekCover(resolved, T0 + 5_000), false);
  // readyState>=3 também limpa o relógio de buffering.
  const ready = seek.observeOptimisticSeek(buffering, {
    nowMs: T0 + 400, paused: false, buffering: undefined, readyState: 3, incomingTime: 60,
  }).state;
  assert.equal(ready.bufferingSinceMs, null);
});

test('cobertura: sem teto bufferizando (conexão lenta); encerrado nunca cobre', () => {
  const s = { ...mk(), bufferingSinceMs: T0, buffering: true };
  assert.equal(seek.shouldShowSeekCover(s, T0 + 15_000), true, 'antigo teto de 15s não derruba mais');
  assert.equal(seek.shouldShowSeekCover(s, T0 + 120_000), true, 'imagem segura até confirmar');
  assert.equal(seek.shouldShowSeekCover({ ...s, settled: true }, T0 + 1_000), false);
  assert.equal(seek.shouldShowSeekCover(null, T0 + 1_000), false);
});

// ── Confirmação honesta no destino ───────────────────────────────────────

test('confirmação: exige tocando, sem buffering, no destino, com frame/avanço', () => {
  const s = mk();
  const obs = (extra) => ({ nowMs: T0 + 300, paused: false, buffering: false, readyState: 4, incomingTime: 150, ...extra });
  assert.equal(seek.observeOptimisticSeek(s, obs({})).action, 'confirmed');
  assert.equal(seek.observeOptimisticSeek(s, obs({ incomingTime: 151 })).action, 'confirmed', 'avanço além do alvo');
  assert.equal(seek.observeOptimisticSeek(s, obs({ incomingTime: 200 })).action, 'confirmed', 'status esparso bem depois do pouso');
  assert.equal(seek.observeOptimisticSeek(s, obs({ incomingTime: 60 })).action, 'none', 'pacote obsoleto da origem não confirma');
  assert.equal(seek.observeOptimisticSeek(s, obs({ buffering: true })).action, 'none', 'buffering no destino ainda não é playing');
  assert.equal(seek.observeOptimisticSeek(s, obs({ readyState: 1 })).action, 'none', 'sem frame pronto não confirma');
  assert.equal(seek.observeOptimisticSeek(s, obs({ incomingTime: null })).action, 'none');
  // Wrapper sem readyState/buffering: posição no destino tocando confirma.
  assert.equal(
    seek.observeOptimisticSeek(s, { nowMs: T0 + 300, paused: false, incomingTime: 150.1 }).action,
    'confirmed',
  );
});

test('confirmação: seek pra trás pousa no alvo ou keyframe anterior', () => {
  const back = mk({ kind: 'relative', originSec: 200, targetSec: 190 });
  const obs = (incomingTime) => ({ nowMs: T0 + 300, paused: false, buffering: false, readyState: 4, incomingTime });
  assert.equal(seek.observeOptimisticSeek(back, obs(190)).action, 'confirmed');
  assert.equal(seek.observeOptimisticSeek(back, obs(188)).action, 'confirmed', 'keyframe antes do alvo');
  assert.equal(seek.observeOptimisticSeek(back, obs(200)).action, 'none', 'ainda na origem');
  assert.equal(seek.reachedSeekTarget(200, 190, 199.6), false, 'pacote obsoleto perto da origem');
});

test('pausa cancela: nunca PLAY por cima do usuário', () => {
  const s = mk();
  const { state, action } = seek.observeOptimisticSeek(s, {
    nowMs: T0 + 2_000, paused: true, buffering: true, readyState: 1, incomingTime: 60,
  });
  assert.equal(action, 'cancelled');
  assert.equal(state.settled, true);
  assert.equal(seek.shouldShowSeekCover(state, T0 + 3_000), false);
  // Encerrado não reage mais, nem ao watchdog.
  assert.equal(seek.checkOptimisticSeekWatchdog(state, T0 + 60_000).action, 'none');
});

// ── Watchdog: uma recuperação leve; expira só sem buffering ─────────────

test('watchdog: re-SEEK+PLAY uma vez aos 7s; sem confirmar e sem buffering, expira sem trocar servidor', () => {
  let s = mk();
  assert.equal(seek.checkOptimisticSeekWatchdog(s, T0 + 6_999).action, 'none');
  const first = seek.checkOptimisticSeekWatchdog(s, T0 + 7_000);
  assert.equal(first.action, 'recover');
  s = first.state;
  assert.equal(s.recoveryAttempted, true);
  assert.equal(seek.checkOptimisticSeekWatchdog(s, T0 + 7_250).action, 'none', 'não repete a recuperação');
  assert.equal(seek.checkOptimisticSeekWatchdog(s, T0 + 13_999).action, 'none');
  const expired = seek.checkOptimisticSeekWatchdog(s, T0 + 14_000);
  assert.equal(expired.action, 'expired');
  assert.equal(expired.state.settled, true);
});

test('watchdog: bufferizando, nunca expira — nem observação, nem relógio sem status', () => {
  let s = mk();
  s = seek.observeOptimisticSeek(s, {
    nowMs: T0 + 100, paused: false, buffering: true, readyState: 1, incomingTime: 60,
  }).state;
  const rec = seek.checkOptimisticSeekWatchdog(s, T0 + 7_000);
  assert.equal(rec.action, 'recover');
  s = rec.state;
  // Relógio sem status novo: último buffering conhecido segura a máquina.
  assert.equal(seek.checkOptimisticSeekWatchdog(s, T0 + 60_000).action, 'none');
  assert.equal(seek.shouldShowSeekCover(s, T0 + 60_000), true, 'cobertura segue sobre a imagem');
  // Buffering resolve mas não confirma no destino: aí sim expira (vídeo, não preto).
  const done = seek.observeOptimisticSeek(s, {
    nowMs: T0 + 61_000, paused: false, buffering: false, readyState: 4, incomingTime: 60,
  });
  assert.equal(done.action, 'expired');
  assert.equal(done.state.settled, true);
});

test('watchdog: confirmação antes do prazo dispensa recuperação; observação também dispara', () => {
  const s = mk();
  const confirmed = seek.observeOptimisticSeek(s, {
    nowMs: T0 + 6_000, paused: false, buffering: false, readyState: 4, incomingTime: 155,
  });
  assert.equal(confirmed.action, 'confirmed');
  assert.equal(seek.checkOptimisticSeekWatchdog(confirmed.state, T0 + 30_000).action, 'none');
  // Status chegando depois do prazo sem confirmar também pede recuperação.
  const late = seek.observeOptimisticSeek(s, {
    nowMs: T0 + 7_100, paused: false, buffering: true, readyState: 1, incomingTime: 60,
  });
  assert.equal(late.action, 'recover');
  assert.equal(late.state.bufferingSinceMs, T0 + 7_100);
});

test('posição exibida fica no destino até confirmar; obsoleto não arrasta de volta', () => {
  const s = mk();
  assert.equal(seek.preserveSeekPosition(150, 60, s), 150, 'status da origem ignorado');
  assert.equal(seek.preserveSeekPosition(150, null, s), 150);
  assert.equal(seek.preserveSeekPosition(150, 150.4, s), 150.4, 'pouso sincroniza');
  assert.equal(seek.preserveSeekPosition(150, 60, null), 150, 'sem seek ativo, exibida manda');
  assert.equal(seek.preserveSeekPosition(42, 60, { ...s, settled: true }), 42);
  assert.match(seek.seekStageLabel(700), /Carregando/);
  assert.match(seek.seekStageLabel(9_000), /carregando/i);
});

// ── Garantia: skip nunca toca loading/iframeVisible/transitionCover ─────

test('modal: handleSkipIntro/handleUndoSkip só postMessage + notice, sem loading', () => {
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  for (const [from, to] of [
    ['const handleSkipIntro =', '// Função para desfazer'],
    ['const handleUndoSkip =', '// Alterar tempo padrão'],
  ]) {
    const body = slice(nav, from, to);
    assert.match(body, /SKIP_INTRO/);
    assert.doesNotMatch(body, /setIsLoading|setIframeVisible|setTransitionCover|setError|setActiveIframeUrl/);
  }
  const modal = read('src/components/VideoPlayerModal.tsx');
  const onSkipSegment = slice(modal, 'onSkipSegment={({', '}}\n              />');
  assert.doesNotMatch(onSkipSegment, /setIsLoading|setIframeVisible|setTransitionCover/);
  const overlay = slice(modal, '<ModalLoadingOverlay', '/>');
  assert.match(overlay, /isLoading/);
  assert.doesNotMatch(overlay, /skip/i, 'overlay de loading não conhece skip');
});

test('skin: caminhos de skip passam pelo seek otimista, sem loading/spinner imediato', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const segment = slice(skin, 'const performSegmentSkip =', 'const handleSkipIntroAction =');
  assert.match(segment, /beginOptimisticSeek\("skip"/);
  assert.match(segment, /SEEK_ABSOLUTE/);
  assert.doesNotMatch(segment, /setIsLoading|setIframeVisible|setTransitionCover|setIsSeekingTransition|setResumeCover/);
  const generic = slice(skin, 'const handleSkipIntroAction =', '// Observação do segmento');
  assert.match(generic, /beginOptimisticSeek\("skip"/);
  assert.match(generic, /onSkipIntro\(\)/);
  assert.doesNotMatch(generic, /setIsLoading|setIframeVisible|setTransitionCover|setIsSeekingTransition|setResumeCover/);
  // Todas as entradas de pular abertura convergem pros dois caminhos acima.
  assert.match(skin, /case 'SKIP_INTRO':\s*\n\s*handleSkipIntroAction\(\)/, 'voz');
  assert.match(skin, /case "skip-intro": setHasSkippedThisEpisode\(true\); handleSkipIntroAction\(\)/, 'tecla S');
  assert.match(skin, /performSegmentSkip\(observation\.autoSkipTarget\.kinds/, 'auto-skip');
  assert.ok((skin.match(/handleSkipIntroAction\(\);\n\s*\}\}/g) || []).length >= 2, 'flutuante + genérico');
});

test('skin: ±10s, scrubber e voz usam o mesmo caminho; pausa/episódio/servidor cancelam', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  const relative = slice(skin, 'const handleSeekRelative =', '// Alterar taxa de velocidade');
  assert.match(relative, /beginOptimisticSeek\("relative"/);
  assert.match(skin, /beginOptimisticSeek\("scrub"/, 'scrubber');
  assert.match(skin, /beginOptimisticSeek\("absolute"/, 'seek por voz (fração)');
  assert.match(skin, /onSeekRelative: \(seconds\) => \{ if \(!watchPartyGuestRef\.current\) handleSeekRelative\(seconds\); \}/, 'gesto ±10s');
  // Cancelamentos: pausa manual, voz, wake, PiP, troca de episódio/servidor.
  assert.ok((skin.match(/cancelOptimisticSeek\(\)/g) || []).length >= 6);
  const recovery = slice(skin, 'const performSeekRecovery =', '// Watchdog/cobertura');
  assert.match(recovery, /SEEK_ABSOLUTE/);
  assert.match(recovery, /type: "PLAY"/);
  assert.doesNotMatch(recovery, /onServerChange|handleServerSwitch|setError|unavailable/i,
    'recuperação é no mesmo servidor, sem marcar indisponível');
});

test('UI: sem spinner grande — pílula discreta, botão central intacto, cobertura leve', () => {
  const center = read('src/components/player/SkinCenterControls.tsx');
  assert.doesNotMatch(center, /isSeekingTransition/, 'transição de seek não pinta UI');
  assert.doesNotMatch(center, /Loader2 className=\{`[^`]*w-16|Loader2 className="w-8|Loader2 className="w-10/,
    'nenhum Loader2 gigante');
  const skinPill = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skinPill, /Loader2 aria-hidden="true" className="w-4 h-4/, 'indicador pequeno centrado no knob');
  assert.match(center, /\{playerStatus\.paused \? \(/, 'botão central só alterna play/pause');
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.doesNotMatch(skin, /isSeekingTransition=\{/, 'skin não passa transição pro visual');
  assert.match(skin, /!resumeCover && !seekCover/, 'pílula some sob as coberturas');
  assert.match(skin, /coverKind="seek"/);
  assert.match(skin, /positionLabel=\{formatTime\(seekCover\.targetSec\)\}/, 'cobertura rotula o destino');
  const cover = read('src/components/player/SkinResumeCover.tsx');
  assert.match(cover, /data-seek-cover/);
  assert.match(cover, /Indo para \{positionLabel\}/);
  assert.match(cover, /pointer-events-none/);
  assert.match(cover, /seekStageLabel/);
});
