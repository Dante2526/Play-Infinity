/**
 * Frente offline (2026-12-21):
 *  #5 public/offline.html — legenda de série nunca casava (vídeo traz
 *     S01E02 no nome, legenda tv_<id>_<t>_<e>_subtitle_<título>.pt-BR
 *     não traz tag), sem fallback de uri p/ a legenda, sem dedup de
 *     gerações e track dinâmico sem mode="showing".
 *  #6 ponte offline do VideoPlayerModal — SEEK/SEEK_RELATIVE/
 *     SKIP_INTRO antes do loadedmetadata eram aplicados do 0:00 e
 *     sobrescritos pelo resumeTarget (JSX + status).
 *  Sandbox watchplayer/myembed: validado e NÃO ligado (origem opaca
 *     quebra HOME_URL/API, storage, legenda e HLS sem ACAO) — guarda
 *     documenta a decisão e o allow de autoplay/fullscreen/PiP.
 * offline.html roda de verdade em vm com DOM/Capacitor falsos.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

// --- harness offline.html -------------------------------------------------
function runOfflinePage(files) {
  const html = read('public/offline.html');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const getUriCalls = [];

  function makeEl(tag) {
    const el = {
      tag, children: [], listeners: {}, textContent: '', className: '',
      type: '', hidden: tag === 'video', src: '', track: null,
      appendChild(child) {
        el.children.push(child);
        if (tag === 'video' && child.tag === 'track') {
          child.track = { mode: 'disabled' };
          el.textTracks.push(child.track);
        }
        return child;
      },
      addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
      dispatch(type) { (el.listeners[type] || []).slice().forEach((fn) => fn()); },
      click() { el.dispatch('click'); },
      scrollIntoView() {},
      play() { el.played = true; return Promise.resolve(); },
    };
    if (tag === 'video') {
      el.textTracks = [];
      Object.defineProperty(el, 'innerHTML', {
        set(v) { if (v === '') { el.children = []; el.textTracks = []; } },
        get() { return ''; },
      });
    }
    return el;
  }
  const els = {
    status: makeEl('p'), list: makeEl('div'),
    player: makeEl('video'), retry: makeEl('button'),
  };
  const sandbox = {
    console, Promise,
    // Perfil adulto conhecido: sem metadados a pagina pergunta
    // adulto/crianca ANTES de listar qualquer titulo (item 20).
    localStorage: {
      getItem: (key) => key === 'playinfinity_profiles_v1'
        ? JSON.stringify({ profiles: [{ id: 'adulto', kind: 'adult' }], activeId: 'adulto' })
        : null,
    },
    document: {
      getElementById: (id) => els[id],
      createElement: (tag) => makeEl(tag),
    },
    window: {
      location: {},
      Capacitor: {
        convertFileSrc: (uri) => `capacitor://localhost/_capacitor_file_/${uri}`,
        Plugins: {
          Filesystem: {
            readdir: () => Promise.resolve({ files }),
            getUri: ({ path: p }) => {
              getUriCalls.push(p);
              return Promise.resolve({ uri: `file:///data/${p}` });
            },
          },
        },
      },
    },
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(script, sandbox);
  return { els, getUriCalls };
}
const flush = () => new Promise((r) => setImmediate(r));
async function listButtons(files) {
  const page = runOfflinePage(files);
  await flush(); await flush();
  return { ...page, buttons: page.els.list.children };
}
const labelOf = (btn) => btn.children[0].textContent;

// Nomes reais do offlineStorage/downloadService.
const epVideo = (ep, gen, mtime, extra = {}) => ({
  name: `tv_123_1_${ep}_Serie.Boa.S01E0${ep}.1080p.Legendado.g${gen}.mp4`,
  size: 500_000_000, mtime, uri: `file:///data/tv_123_1_${ep}.g${gen}.mp4`, ...extra,
});
const epSub = (ep, gen, mtime, extra = {}) => ({
  name: `tv_123_1_${ep}_subtitle_Serie.Boa.pt-BR.g${gen}.vtt`,
  size: 40_000, mtime, uri: `file:///data/tv_123_1_${ep}_subtitle.g${gen}.vtt`, ...extra,
});

test('offline.html: legenda de série casa pelo episódio (sem SxxExx no nome da legenda)', async () => {
  const { els, buttons } = await listButtons([
    epVideo(2, '1-aaa', 200), epVideo(3, '1-bbb', 300),
    epSub(2, '1-ccc', 200), epSub(3, '1-ddd', 300),
  ]);
  assert.equal(buttons.length, 2);
  const ep2 = buttons.find((b) => labelOf(b).includes('S01E02'));
  ep2.click();
  await flush(); await flush();
  const tracks = els.player.children.filter((c) => c.tag === 'track');
  assert.equal(tracks.length, 1, 'track anexado');
  assert.match(tracks[0].src, /tv_123_1_2_subtitle/, 'legenda do E2, não a do E3');
  assert.equal(tracks[0].track.mode, 'showing', 'mode showing forçado ao anexar');
  tracks[0].track.mode = 'hidden';
  tracks[0].dispatch('load');
  assert.equal(tracks[0].track.mode, 'showing', 'load do VTT reafirma showing');
  assert.equal(els.player.played, true);
});

test('offline.html: filme casa legenda; episódio sem legenda toca sem track', async () => {
  const { els, buttons } = await listButtons([
    { name: 'movie_55_Filme.Bom.1080p.g1-aaa.mp4', size: 900_000_000, mtime: 10, uri: 'file:///data/m55.mp4' },
    { name: 'movie_55_subtitle_Filme.Bom.pt-BR.g1-bbb.vtt', size: 30_000, mtime: 10, uri: 'file:///data/m55.vtt' },
    epVideo(1, '1-ccc', 20),
  ]);
  buttons.find((b) => labelOf(b).includes('Filme')).click();
  await flush(); await flush();
  assert.equal(els.player.children.filter((c) => c.tag === 'track').length, 1);
  buttons.find((b) => labelOf(b).includes('S01E01')).click();
  await flush(); await flush();
  assert.equal(els.player.children.filter((c) => c.tag === 'track').length, 0,
    'sem legenda do episódio: nenhum track (não vaza a do filme)');
});

test('offline.html: dedup prefere válida/maior — parcial novo não esconde (vídeo e legenda)', async () => {
  const { els, buttons } = await listButtons([
    // Válida completa antiga x parcial novo menor (app morto no meio
    // do re-download): a mais nova NÃO vence no automático (item 20).
    epVideo(2, '1-valida', 100),
    epVideo(2, '2-parcial', 500, { size: 120_000_000, uri: 'file:///data/tv_123_1_2.g2-parcial.mp4' }),
    epSub(2, '2-parcial', 500, { size: 9_000, uri: 'file:///data/tv_123_1_2_subtitle.g2-parcial.vtt' }),
    epSub(2, '1-valida', 100),
    // Re-download com qualidade diferente no nome: mesmo episódio, 1 item.
    { name: 'tv_123_1_2_Serie.Boa.S01E02.720p.Dublado.g3-xxx.mp4', size: 300_000_000, mtime: 400, uri: 'file:///data/720.mp4' },
  ]);
  assert.equal(buttons.length, 1, 'um item por episódio');
  buttons[0].click();
  await flush(); await flush();
  assert.match(els.player.src, /g1-valida/, 'vídeo válido/maior, não o parcial mais novo');
  const track = els.player.children.find((c) => c.tag === 'track');
  assert.match(track.src, /g1-valida/, 'legenda válida/maior, não a parcial mais nova');
});

test('offline.html: sem uri no readdir resolve vídeo e legenda via getUri', async () => {
  const { els, buttons, getUriCalls } = await listButtons([
    { name: epVideo(2, '1-aaa', 100).name, size: 500_000_000, mtime: 100 },
    { name: epSub(2, '1-bbb', 100).name, size: 40_000, mtime: 100 },
  ]);
  buttons[0].click();
  await flush(); await flush();
  assert.equal(getUriCalls.length, 2, 'getUri p/ vídeo e legenda');
  assert.match(els.player.src, /downloads\/tv_123_1_2_/);
  const track = els.player.children.find((c) => c.tag === 'track');
  assert.ok(track, 'legenda sem uri não é descartada');
  assert.match(track.src, /subtitle/);
  assert.equal(track.track.mode, 'showing');
});

// --- modal: fila de seek pré-metadata --------------------------------------
test('modal: seek offline pré-metadata enfileira e pousa vencendo o resumeTarget', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  // Fila + aplicação nos dois loadedmetadata, antes do resumeTarget.
  assert.match(modal, /offlinePendingSeekRef = useRef<\{/);
  assert.match(modal, /const applyOfflinePendingSeek = \(vid: HTMLVideoElement \| null\): boolean => \{/);
  assert.match(modal, /queued\.targetSec \?\? resumeTarget \+ queued\.deltaSec/);
  assert.match(modal, /if \(applyOfflinePendingSeek\(vid\)\) return;/);
  assert.match(modal, /const onLoadedMetadataEv = \(\) => \{\s*\n\s*applyOfflinePendingSeek\(video\);/);
  // SEEK/SEEK_RELATIVE e SKIP_INTRO enfileiram sem metadados.
  assert.match(modal, /case "SEEK":\s*\n\s*case "SEEK_ABSOLUTE":\s*\n\s*case "SEEK_RELATIVE": \{[\s\S]{0,900}video\.readyState < 1/);
  assert.match(modal, /case "SKIP_INTRO": \{[\s\S]{0,300}video\.readyState < 1/);
  // Delta acumula; absoluto substitui; skip clampa dur-5 no pouso.
  assert.match(modal, /queued\.deltaSec \+= delta \?\? 0;/);
  assert.match(modal, /if \(queued\.skipIntro\) finalSec = Math\.min\(finalSec, Math\.max\(0, dur - 5\)\);/);
  // PLAY/TOGGLE seguram com fila; cleanup da ponte limpa a fila.
  assert.match(modal, /case "PLAY":\s*\n\s*if \(offlineResumeSeekPendingRef\.current \|\| offlinePendingSeekRef\.current\)/);
  assert.match(modal, /offlinePendingSeekRef\.current = null;\s*\n\s*\};\s*\n\s*\}, \[isOfflineMediaUrl, activeIframeUrl, error\]\);/);
});

test('modal: intent registra seek offline; retomada interna marcada não sobrescreve', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const intentStart = modal.indexOf('const onIntent = (event: MessageEvent) => {');
  const intent = modal.slice(intentStart, modal.indexOf('window.addEventListener("message", onIntent);', intentStart));
  // Registro ANTES do return offline, com clamp p/ 0.
  const seekIdx = intent.indexOf('!event.data.piInternalResume');
  const offlineReturnIdx = intent.indexOf('if (isOfflineMediaRef.current) return;');
  assert.ok(seekIdx > 0 && offlineReturnIdx > seekIdx, 'seek registra antes do return offline');
  assert.match(intent, /const target = rawTarget === null \? null : Math\.max\(0, rawTarget\);/);
  // As 3 retomadas internas vão marcadas; watchparty (positionSec) não.
  assert.equal((modal.match(/piInternalResume: true/g) || []).length, 3);
  assert.doesNotMatch(modal, /time: positionSec, piInternalResume/);
  // Ponte ignora retomada interna com seek do usuário pendente/fila.
  assert.match(modal, /if \(cmd\.piInternalResume && \(offlinePendingSeekRef\.current\s*\n\s*\|\| pendingSeekRef\.current \|\| video\.readyState < 1\)\)/);
});

test('modal: sandbox watchplayer/myembed não ligado sem shim (decisão documentada)', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const iframeStart = modal.indexOf('<iframe\n                  key={`${activeIframeUrl}');
  assert.ok(iframeStart > 0, 'iframe do player existe');
  const iframe = modal.slice(iframeStart, modal.indexOf('/>', iframeStart));
  // Origem opaca quebraria API/storage/legenda/HLS dos wrappers —
  // sem sandbox até o servidor shimarem (ver comentário no JSX).
  assert.doesNotMatch(iframe, /sandbox=/);
  assert.match(modal, /Sem sandbox \(validado 2026-12-21\)/);
  // Autoplay/fullscreen/PiP seguem liberados no allow.
  assert.match(iframe, /allow="autoplay \*; encrypted-media \*; picture-in-picture \*; fullscreen \*/);
  // postMessage sobreviveria: origin "null" + source === iframe aceito.
  assert.match(modal, /if \(event\.origin === "null" && iframeRef\.current\?\.contentWindow && event\.source === iframeRef\.current\.contentWindow\)/);
});

// Ponte real extraída do .tsx (mesmo padrão da bateria item 8):
// seek pré-metadata enfileira em vez de aplicar do 0:00.
function makeBridge() {
  const src = read('src/components/VideoPlayerModal.tsx');
  const start = src.indexOf('const handleLocalCommand');
  const bodyStart = src.indexOf('=> {', start) + 3;
  let depth = 0; let end = -1;
  for (let i = bodyStart; i < src.length; i++) {
    const c = src[i]; const next = src[i + 1] || '';
    if (c === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && next === '*') { i = src.indexOf('*/', i) + 1; continue; }
    if (c === '"' || c === "'" || c === '`') {
      i++; while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; i++; } continue;
    }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { end = i + 1; break; }
  }
  const chunk = src.slice(start, end).replace('(e: MessageEvent)', '(e)');
  const fakeWindow = {};
  const video = {
    currentTime: 0, duration: NaN, readyState: 0, paused: true,
    muted: false, volume: 1, playbackRate: 1,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; },
  };
  const refs = {
    offlineResumeSeekPendingRef: { current: false },
    offlinePlayAfterSeekRef: { current: false },
    offlinePendingSeekRef: { current: null },
    pendingSeekRef: { current: null },
  };
  const factory = new Function('window', 'video', 'sendLocalStatus', 'normalizePlaybackRate',
    ...Object.keys(refs), `${chunk}\nreturn handleLocalCommand;`);
  const handle = factory(fakeWindow, video, () => {}, (r) => r, ...Object.values(refs));
  return { video, refs, cmd: (data) => handle({ data, source: fakeWindow }) };
}

test('ponte: SEEK/SEEK_RELATIVE/SKIP_INTRO pré-metadata enfileiram (não aplicam do 0)', () => {
  const { video, refs, cmd } = makeBridge();
  cmd({ type: 'SEEK_RELATIVE', seconds: 10 });
  cmd({ type: 'SEEK_RELATIVE', seconds: 10 });
  assert.deepEqual(refs.offlinePendingSeekRef.current,
    { targetSec: null, deltaSec: 20, skipIntro: false }, 'relativos acumulam delta');
  assert.equal(video.currentTime, 0, 'nada aplicado antes do metadata');
  cmd({ type: 'SKIP_INTRO', seconds: 40 });
  assert.deepEqual(refs.offlinePendingSeekRef.current,
    { targetSec: null, deltaSec: 60, skipIntro: true });
  // Absoluto substitui o delta; relativo depois soma no absoluto.
  cmd({ type: 'SEEK_ABSOLUTE', time: 300 });
  cmd({ type: 'SEEK_RELATIVE', seconds: -10 });
  assert.deepEqual(refs.offlinePendingSeekRef.current,
    { targetSec: 290, deltaSec: 0, skipIntro: false });
  // Retomada interna não sobrescreve a fila do usuário.
  cmd({ type: 'SEEK_ABSOLUTE', time: 100, piInternalResume: true });
  assert.equal(refs.offlinePendingSeekRef.current.targetSec, 290);
  // PLAY com fila segura o play p/ depois do pouso.
  cmd({ type: 'PLAY' });
  assert.equal(video.paused, true);
  assert.equal(refs.offlinePlayAfterSeekRef.current, true);
  // Metadata chegou: seek seguinte aplica direto e limpa a fila.
  video.readyState = 4; video.duration = 600;
  cmd({ type: 'SEEK_ABSOLUTE', time: 120 });
  assert.equal(video.currentTime, 120);
  assert.equal(refs.offlinePendingSeekRef.current, null);
});
