// Interações: legenda × troca de servidor/áudio, Live × PiP/voltar e
// voz × loading/countdown/modal. Helpers puros + fiação (source).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..');
let transition;
let subtitleSync;
let shell;

before(async () => {
  try {
    const esbuild = require('esbuild');
    const load = async (entry) => {
      const out = await esbuild.build({
        stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
        bundle: true, platform: 'node', format: 'cjs', write: false,
      });
      const mod = { exports: {} };
      new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
      return mod.exports;
    };
    transition = await load('src/services/nextEpisodeTransition');
    subtitleSync = await load('src/utils/subtitleSync');
    shell = await load('src/utils/playerShellState');
  } catch {
    transition = await import(pathToFileURL(path.join(root, 'src/services/nextEpisodeTransition.ts')).href);
    subtitleSync = await import(pathToFileURL(path.join(root, 'src/utils/subtitleSync.ts')).href);
    shell = await import(pathToFileURL(path.join(root, 'src/utils/playerShellState.ts')).href);
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('countdown ativo/cancelado suprime o card, não o comando explícito de próximo episódio', () => {
  const base = { currentKey: '42:1:3' };
  // Countdown contando: card da skin some, voz/N avança na hora.
  assert.deepEqual(
    transition.decideNextEpisodeInteraction({ ...base, countdownActive: true }),
    { promptSuppressed: true, advanceBlocked: false, explicitNavBlocked: false },
  );
  // Countdown cancelado (latch): idem — antes voz caía no vazio.
  assert.deepEqual(
    transition.decideNextEpisodeInteraction({ ...base, countdownActive: false, latchKey: '42:1:3' }),
    { promptSuppressed: true, advanceBlocked: false, explicitNavBlocked: false },
  );
  // Tela de fim: idem.
  assert.equal(
    transition.decideNextEpisodeInteraction({ ...base, countdownActive: false, endScreen: true }).advanceBlocked,
    false,
  );
  // Transição em curso bloqueia avanço (já está avançando), mas ir p/
  // episódio específico/anterior continua explícito e válido.
  assert.deepEqual(
    transition.decideNextEpisodeInteraction({ ...base, countdownActive: false, transitioning: true }),
    { promptSuppressed: true, advanceBlocked: true, explicitNavBlocked: false },
  );
  // Convidado da sala: tudo bloqueado (quem avança é o anfitrião).
  assert.deepEqual(
    transition.decideNextEpisodeInteraction({ ...base, countdownActive: false, guest: true }),
    { promptSuppressed: true, advanceBlocked: true, explicitNavBlocked: true },
  );
  // Nada acontecendo: card livre, nada bloqueado.
  assert.deepEqual(
    transition.decideNextEpisodeInteraction({ ...base, countdownActive: false }),
    { promptSuppressed: false, advanceBlocked: false, explicitNavBlocked: false },
  );
});

test('pref de legenda é foto da abertura do episódio: troca de servidor não inverte o auto', () => {
  // Abriu sem pref (auto só anime): desligar no dublado grava pref=false
  // p/ o próximo episódio, mas a foto deste episódio segue undefined —
  // o servidor legendado sem legenda própria auto-liga pelo anime.
  let snap = subtitleSync.subtitlePreferenceSnapshot(null, '42:1:3', undefined);
  snap = subtitleSync.subtitlePreferenceSnapshot(snap, '42:1:3', false);
  assert.equal(snap.preferredEnabled, undefined);
  // Próximo episódio: a foto nova já nasce com a pref gravada.
  snap = subtitleSync.subtitlePreferenceSnapshot(snap, '42:1:4', false);
  assert.equal(snap.preferredEnabled, false);
  // Ligar no legendado não sobrepõe o dublado neste episódio…
  let snap2 = subtitleSync.subtitlePreferenceSnapshot(null, '7:movie', undefined);
  snap2 = subtitleSync.subtitlePreferenceSnapshot(snap2, '7:movie', true);
  assert.equal(snap2.preferredEnabled, undefined);
  // …mas vale como pref na abertura do próximo título.
  snap2 = subtitleSync.subtitlePreferenceSnapshot(snap2, '8:movie', true);
  assert.equal(snap2.preferredEnabled, true);
});

test('chave de restauração da legenda inclui o título (mesmo S:E/rótulos não vazam)', () => {
  const a = subtitleSync.subtitleRestoreKey({ titleIdentity: 'tv:42:1:1', labels: ['Legenda PT-BR'] });
  const b = subtitleSync.subtitleRestoreKey({ titleIdentity: 'tv:99:1:1', labels: ['Legenda PT-BR'] });
  assert.notEqual(a, b);
});

test('pausa por voz durante loading fica pendente e reaplica na fonte nova', () => {
  const pending = { identity: '42:1:3', serverKey: 'srv_byse', requestedAtMs: 1000, lastSentAtMs: 1000 };
  const at = (over) => shell.decidePendingPause({
    pending, identity: '42:1:3', serverKey: 'srv_byse', paused: false, nowMs: 2000, ...over,
  });
  assert.equal(at({}), 'send', 'tick tocando da fonte nova recebe o PAUSE');
  assert.equal(at({ nowMs: 1200 }), 'wait', 'throttle entre reenvios');
  assert.equal(at({ paused: true }), 'done', 'tick pausado confirma e encerra');
  assert.equal(at({ paused: undefined }), 'wait', 'sem sinal discreto, aguarda');
  assert.equal(at({ serverKey: 'srv_vip' }), 'expired', 'trocou de servidor depois do pedido: descarta');
  assert.equal(at({ identity: '42:1:4' }), 'expired', 'trocou de episódio depois do pedido: descarta');
  assert.equal(at({ nowMs: 1000 + shell.PENDING_PAUSE_TTL_MS + 1 }), 'expired', 'TTL vence');
  assert.equal(shell.decidePendingPause({
    pending: null, identity: '42:1:3', serverKey: 'srv_byse', paused: false, nowMs: 2000,
  }), 'none');
});

test('fiação: skin usa bloqueio separado, snapshot de pref e pausa pendente', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /suppressed: nextAdvanceBlocked \?\? nextEpisodePromptSuppressed/);
  assert.match(skin, /nextExplicitNavBlocked \?\? nextEpisodePromptSuppressed/);
  assert.match(skin, /subtitlePreferenceSnapshot\(/);
  assert.match(skin, /preferredEnabled: subtitlePrefSnapshot\.preferredEnabled/);
  assert.match(skin, /decidePendingPause\(/);
  assert.match(skin, /pendingPauseRef\.current = null;\s*\n\s*lastVoicePlayAtRef/);
});

test('fiação: modal passa interação separada e chaves com identidade do título', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /decideNextEpisodeInteraction\(/);
  assert.match(modal, /nextAdvanceBlocked=\{nextEpisodeInteraction\.advanceBlocked\}/);
  assert.match(modal, /nextExplicitNavBlocked=\{nextEpisodeInteraction\.explicitNavBlocked\}/);
  assert.match(modal, /subtitleRestoreKey\(\{\s*\n\s*titleIdentity: healthIdentity,/);
  assert.match(modal, /const prefsKey = `\$\{healthIdentityRef\.current\}:\$\{selectedServerKey\}`/);
});

test('fiação: trocar de servidor restaura offset/escala sem refetch do VTT', () => {
  const cues = read('src/hooks/useSubtitleCues.ts');
  // Fetch só depende da URL; restauração de offset é efeito próprio.
  assert.match(cues, /\}, \[subtitleUrl\]\);/);
  assert.match(cues, /\}, \[subtitleOffsetStorageKey, subtitleSeasonOffsetKey, legacyOffsetStorageKey, legacySeasonOffsetKey\]\);/);
});

test('fiação: Live sincroniza pausa do PiP/MediaSession e restaura fullscreen ao expandir', () => {
  const mini = read('src/hooks/useLiveMiniPlayer.ts');
  assert.match(mini, /onUserPausedChange\?: \(paused: boolean\) => void/);
  // PiP pause/play/toggle, background, dismissed e MediaSession.
  assert.ok((mini.match(/onUserPausedChangeRef\.current\?\.\(true\)/g) || []).length >= 4);
  assert.ok((mini.match(/onUserPausedChangeRef\.current\?\.\(false\)/g) || []).length >= 3);
  assert.match(mini, /setIsMiniPlayer\(false\);\s*\n\s*setIsFullscreen\(true\);/);
  const live = read('src/components/LivePlayerModal.tsx');
  assert.match(live, /onUserPausedChange: \(paused\) => \{ userPausedRef\.current = paused; \}/);
  assert.match(live, /useLiveFullscreen\(\{ containerRef, setIsFullscreen, isFullscreen \}\)/);
  const fsHook = read('src/hooks/useLiveFullscreen.ts');
  assert.match(fsHook, /const isCurrentlyFullscreen = isFullscreen \|\| isNativeFullscreenActive\(\);/);
});
