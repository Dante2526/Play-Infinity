// "Remover do Continue Assistindo" (2026-12-17): a opção existia no
// menu ⋮ mas nascia cortada pelo overflow-hidden do card no celular.
// Menu em portal fixed (posição pura testável) + remoção com
// tombstone que não ressuscita no sync nem no save contínuo do
// mini-player, sem tocar outro perfil; reassistir recria.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadMenuPosition() {
  const src = read('src/components/ContinueWatchingRow.tsx');
  const start = src.indexOf('export const CONTINUE_WATCHING_MENU_WIDTH');
  const end = src.indexOf('\ninterface ContinueWatchingRowProps');
  assert.ok(start > 0 && end > start, 'helper de posição do menu não encontrado');
  const code = stripTypeScriptTypes(src.slice(start, end)).replace(/^export\s+/gm, '');
  return new Function(`${code}\nreturn { continueWatchingMenuPosition, CONTINUE_WATCHING_MENU_WIDTH };`)();
}

test('menu abre abaixo do botão e dentro da tela (celular, card no meio)', () => {
  const { continueWatchingMenuPosition, CONTINUE_WATCHING_MENU_WIDTH } = loadMenuPosition();
  // Screenshot do dono: card ~270px, botão ⋮ no canto superior direito.
  const pos = continueWatchingMenuPosition(
    { left: 300, right: 344, top: 470, bottom: 514 },
    { width: 360, height: 800 },
    160,
  );
  assert.equal(pos.left, 344 - CONTINUE_WATCHING_MENU_WIDTH, 'alinhado à borda direita do botão');
  assert.ok(pos.left + CONTINUE_WATCHING_MENU_WIDTH <= 360 - 8);
  assert.equal(pos.top, 518);
  assert.ok(pos.top + 160 <= 800 - 8, 'menu inteiro visível, remover alcançável');
});

test('menu vira para cima perto do rodapé e clampa nas bordas', () => {
  const { continueWatchingMenuPosition } = loadMenuPosition();
  const bottom = continueWatchingMenuPosition(
    { left: 300, right: 344, top: 700, bottom: 744 },
    { width: 360, height: 800 },
    204,
  );
  assert.ok(bottom.top + 204 <= 700 - 4, 'abre acima do botão sem vazar');
  assert.ok(bottom.top >= 8);
  const leftEdge = continueWatchingMenuPosition(
    { left: 8, right: 52, top: 100, bottom: 144 },
    { width: 360, height: 800 },
    160,
  );
  assert.equal(leftEdge.left, 8, 'não vaza pela esquerda');
  const tiny = continueWatchingMenuPosition(
    { left: 100, right: 144, top: 300, bottom: 344 },
    { width: 320, height: 480 },
    400,
  );
  assert.ok(tiny.maxHeight <= 480 - 16, 'maxHeight cabe na viewport (rola por dentro)');
  assert.ok(tiny.top >= 8 && tiny.top + tiny.maxHeight <= 480 - 8 + 4);
});

test('menu é portal fixed fora do card, com remover nomeado', () => {
  const src = read('src/components/ContinueWatchingRow.tsx');
  assert.match(src, /createPortal\(/);
  assert.match(src, /className="[^"]*fixed z-\[80\] [^"]*overflow-y-auto/);
  assert.match(src, /Remover do Continue Assistindo/);
  assert.doesNotMatch(src, /Remover da lista/);
  // Nada de menu absolute dentro do card overflow-hidden.
  assert.doesNotMatch(src, /absolute top-12 right-2 z-40/);
});

// --- Comportamento real do serviço (strip de tipos, mocks mínimos) ---
const storageMock = {};
global.localStorage = {
  getItem: (key) => (key in storageMock ? storageMock[key] : null),
  setItem: (key, val) => { storageMock[key] = String(val); },
  removeItem: (key) => { delete storageMock[key]; },
  clear: () => { for (const k of Object.keys(storageMock)) delete storageMock[k]; },
  key: (i) => Object.keys(storageMock)[i] ?? null,
  get length() { return Object.keys(storageMock).length; },
};
global.window = { dispatchEvent: () => {}, addEventListener: () => {} };
global.document = { addEventListener: () => {}, visibilityState: 'visible' };
global.CustomEvent = class CustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
};

function loadPureModule(rel) {
  const src = stripTypeScriptTypes(read(rel));
  const names = [...src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)/g)]
    .map((m) => m[1] || m[2]);
  const code = src.replace(/^import\s+.*$/gm, '').replace(/^export\s+/gm, '');
  return new Function(`${code}\nreturn { ${names.join(', ')} };`)();
}

function loadHistory() {
  const guards = loadPureModule('src/hooks/playerProgressGuards.ts');
  const scope = loadPureModule('src/services/profileScope.ts');
  const src = stripTypeScriptTypes(read('src/services/playbackHistory.ts'));
  const names = [...src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)/g)]
    .map((m) => m[1] || m[2]);
  const code = src
    .replace(/^import\s+.*$/gm, '')
    .replace(/^export\s+\{[^}]*\}.*$/gm, '')
    .replace(/^export\s+/gm, '');
  const factory = new Function(
    'getAllCatalogItems', 'getDetails', 'db', 'auth',
    'doc', 'getDoc', 'setDoc', 'updateDoc', 'runTransaction', 'serverTimestamp', 'deleteField', 'FieldPath',
    'isCompletedPosition',
    'DEFAULT_PROFILE_ID', 'readActiveProfileId', 'sanitizeProfileId', 'scopedStorageKey',
    `${code}\nreturn { ${names.join(', ')} };`,
  );
  return factory(
    () => [], async () => null, {}, { currentUser: null },
    () => ({}), async () => ({ exists: () => false, data: () => undefined }),
    async () => {}, async () => {}, async () => {}, () => 'TS',
    () => ({ __delete: true }), class FieldPath { constructor(...s) { this.segments = s; } },
    guards.isCompletedPosition,
    scope.DEFAULT_PROFILE_ID, scope.readActiveProfileId, scope.sanitizeProfileId, scope.scopedStorageKey,
  );
}

const api = loadHistory();

test('remover some, não volta no sync nem no save do mini; outro perfil intacto; reassistir recria', () => {
  global.localStorage.clear();
  api.clearLocalPlaybackHistoryState();

  const save = (over = {}) => api.savePlaybackProgress({
    id: 42, tmdbId: 42, title: 'Filme X', type: 'movie',
    currentTime: 1800, duration: 5400, ...over,
  });
  save();
  assert.equal(api.listContinueWatching().length, 1, 'card na fileira');

  // Outro perfil com o mesmo título: remoção é do perfil ativo.
  save({ profileId: 'kids' });
  assert.equal(api.getPlaybackHistoryForProfile('kids').length, 1);

  api.removePlaybackItem(42, 'movie', undefined, undefined, { tmdbId: 42, title: 'Filme X' });
  assert.equal(api.listContinueWatching().length, 0, 'some da fileira');
  assert.equal(api.getPlaybackHistoryForProfile('kids').length, 1, 'outro perfil intacto');

  // Save contínuo da sessão ainda tocando (mini-player) não ressuscita.
  save({ currentTime: 1900 });
  assert.equal(api.listContinueWatching().length, 0, 'mini tocando não recria o card');

  // Sync da nuvem com a cópia antiga não ressuscita (tombstone).
  const staleRemote = {
    'movie:42': {
      id: 42, tmdbId: 42, title: 'Filme X', type: 'movie',
      currentTime: 1800, duration: 5400, updatedAt: Date.now() - 60000,
    },
  };
  api.applyRemoteHistory(staleRemote, {}, null);
  assert.equal(api.listContinueWatching().length, 0, 'merge com nuvem antiga não ressuscita');

  // Reassistir de propósito (abertura explícita do player) recria.
  api.clearRemovedTitleSuppression({ id: 42, tmdbId: 42, type: 'movie' });
  save({ currentTime: 300 });
  assert.equal(api.listContinueWatching().length, 1, 'reassistir recria o progresso');
});

test('remover série tira o título inteiro (todos os episódios)', () => {
  global.localStorage.clear();
  api.clearLocalPlaybackHistoryState();
  for (const episode of [1, 2, 3]) {
    api.savePlaybackProgress({
      id: 7, tmdbId: 7, title: 'Série Y', type: 'series',
      season: 1, episode, currentTime: 600, duration: 2400,
    });
  }
  assert.equal(api.listContinueWatching().length, 1);
  api.removePlaybackItem(7, 'series', undefined, undefined, { tmdbId: 7, title: 'Série Y' });
  assert.equal(api.listContinueWatching().length, 0);
  assert.equal(api.getPlaybackHistory().length, 0, 'pointer + episódios apagados');
  // Próximo episódio da sessão em andamento também não recria.
  api.savePlaybackProgress({
    id: 7, tmdbId: 7, title: 'Série Y', type: 'series',
    season: 1, episode: 4, currentTime: 300, duration: 2400,
  });
  assert.equal(api.listContinueWatching().length, 0);
});
