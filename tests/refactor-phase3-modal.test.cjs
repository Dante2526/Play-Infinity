/**
 * Refatoração Fase 3 (modal JSX): seletor temporada/episódio, header
 * mini-player, header padrão, notificações e overlay de carregamento
 * extraídos de VideoPlayerModal.tsx para src/components/player/Modal*.tsx
 * sem mudança de comportamento/visual. Componentes presentacionais (só
 * props/callbacks, sem estado/efeitos); o núcleo (troca de servidor/
 * fallback/watchdogs/postMessage/prepareStartup) e o iframe/skin
 * permanecem no modal.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const modal = read('src/components/VideoPlayerModal.tsx');
const miniHeader = read('src/components/player/ModalMiniHeader.tsx');
const header = read('src/components/player/ModalHeader.tsx');
const picker = read('src/components/player/ModalSeasonEpisodePicker.tsx');
const notices = read('src/components/player/ModalNotices.tsx');
const overlay = read('src/components/player/ModalLoadingOverlay.tsx');

test('modal renderiza os cinco componentes Modal* na ordem original do JSX', () => {
  const order = ['<ModalMiniHeader', '<ModalHeader', '<ModalSeasonEpisodePicker', '<ModalNotices', '<ModalLoadingOverlay'];
  let last = -1;
  for (const tag of order) {
    const i = modal.indexOf(tag);
    assert.ok(i > last, `${tag} fora de ordem ou ausente`);
    last = i;
  }
  for (const name of ['ModalMiniHeader', 'ModalHeader', 'ModalSeasonEpisodePicker', 'ModalNotices', 'ModalLoadingOverlay']) {
    assert.match(modal, new RegExp(`import \\{ ${name} \\} from "\\./player/${name}";`));
  }
});

test('componentes Modal* são presentacionais: sem estado, efeitos ou postMessage', () => {
  for (const [name, src] of Object.entries({ miniHeader, header, picker, notices })) {
    assert.ok(!/useState|useEffect|useRef|postMessage|fetch\(/.test(src), `${name} não pode ter estado/efeito/postMessage/fetch`);
  }
  // Exceção legítima (transição de próximo episódio): o overlay tem só
  // estado local de apresentação (relógio da espera p/ limiar do spinner/
  // failsafe e erro de imagem da cobertura) — continua sem postMessage,
  // fetch ou qualquer lógica de player/servidor.
  assert.ok(!/postMessage|fetch\(/.test(overlay), 'overlay não pode ter postMessage/fetch');
  assert.match(overlay, /shouldShowTransitionSpinner/);
});

test('ModalMiniHeader: arraste, toggle play via pipControlAction e fechar preservados', () => {
  assert.match(miniHeader, /isMiniPlayer && !isNativePiP/);
  assert.match(miniHeader, /onPointerDown=\{handleMiniHeaderPointerDown\}/);
  assert.match(miniHeader, /new CustomEvent\("pipControlAction", \{ detail: \{ action: "toggle", source: "vod" \} \}\)/);
  assert.match(miniHeader, /onClick=\{handleToggleMiniPlayer\}/);
  assert.match(miniHeader, /title="Restaurar em Tela Cheia"/);
  assert.ok(!modal.includes('Restaurar em Tela Cheia'), 'JSX do mini header não pode duplicar no modal');
});

test('ModalHeader: título, selo T:E/Filme e fechar preservados', () => {
  assert.match(header, /!isExpanded && !isMiniPlayer && !isNativePiP/);
  assert.match(header, /isSeries \? `T\$\{season\}:E\$\{episode\}` : "Filme"/);
  assert.match(header, /title="Fechar \(Esc\)"/);
});

test('ModalSeasonEpisodePicker: temporadas, episódios e marcações de assistido preservados', () => {
  assert.match(picker, /!isExpanded && !isMiniPlayer && !isNativePiP && isSeries/);
  assert.match(picker, /availableSeasons\.map/);
  assert.match(picker, /isSeasonFullyWatched\(resolvedId, s, sCount\)/);
  assert.match(picker, /markSeasonWatched\(resolvedId, season, totalSeasonEpisodes, !isCurrentSeasonDone\)/);
  assert.match(picker, /Verificando episódios\.\.\./);
  assert.match(picker, /Temporada não disponível no momento\./);
  assert.match(picker, /ref=\{isCurrent \? activeEpisodeBtnRef : null\}/);
  assert.match(picker, /nextAvailableEpisodeNumber\(episodeNumbers, episode\) \?\? episode \+ 1/);
  assert.match(picker, /toggleEpisodeWatched\(resolvedId, season, episode\)/);
  assert.ok(!modal.includes('Verificando episódios'), 'JSX do seletor não pode duplicar no modal');
  assert.ok(!modal.includes('season-scrollbar'), 'scroll do seletor não pode duplicar no modal');
});

test('ModalNotices: avanço automático e abertura pulada com desfazer preservados', () => {
  assert.match(notices, /autoNextNotice && !isMiniPlayer && !isNativePiP/);
  assert.match(notices, /Episódio concluído! Reproduzindo Episódio \{autoNextNotice\.nextEp\}\.\.\./);
  assert.match(notices, /skipNotice && !isMiniPlayer && !isNativePiP/);
  assert.match(notices, /onClick=\{handleUndoSkip\}/);
});

test('ModalLoadingOverlay: condição show calculada no modal com refs, cobertura de transição', () => {
  // A leitura de playbackConfirmedRef no render continua no modal.
  // Pausa intencional confirmada pronta (pausedReady, auditoria 10)
  // também encerra a cobertura — sem fingir playbackConfirmed.
  assert.match(modal, /show=\{Boolean\(!error && \(isLoading \|\| \(isSkinSupportedServerKey\(selectedServerKey\) \? \(\(!playbackConfirmedRef\.current && !pausedReady\) \|\| !iframeVisible\) : \(activeIframeUrl && !playerSkinReady\)\)\)\)\}/);
  assert.match(overlay, /if \(!show\) return null;/);
  assert.match(overlay, /`Carregando Episódio \$\{episode\}\.\.\.`/);
  assert.match(overlay, /`Carregando \$\{title \|\| "Vídeo"\}\.\.\.`/);
  assert.ok(!modal.includes('Carregando Episódio'), 'JSX do overlay não pode duplicar no modal');
});

test('núcleo e iframe/skin permanecem no modal', () => {
  assert.match(modal, /<iframe/);
  assert.match(modal, /<NetflixPlayerSkin/);
  assert.match(modal, /handleServerSwitch/);
  assert.match(modal, /handleSilentFallback/);
  assert.match(modal, /prepareStartup/);
});
