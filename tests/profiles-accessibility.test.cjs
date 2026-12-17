// Itens 4 (perfis adulto/criança) + 10 (acessibilidade):
// migração/retrocompat (perfil padrão = chaves/campos legados),
// separação de histórico/favoritos/assistidos por perfil, filtro de
// classificação TMDB no perfil criança, legenda bem grande, contraste
// alto e narração TV via speechSynthesis (mock). Sem rede/bun/esbuild:
// extrai o fonte real com strip de tipos (tests/_prod-extract.cjs).
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const storage = {};
global.localStorage = {
  getItem: (key) => (key in storage ? storage[key] : null),
  setItem: (key, val) => { storage[key] = String(val); },
  removeItem: (key) => { delete storage[key]; },
  clear: () => { for (const k of Object.keys(storage)) delete storage[k]; },
  key: (i) => Object.keys(storage)[i] ?? null,
  get length() { return Object.keys(storage).length; },
};
global.window = { dispatchEvent: () => {}, addEventListener: () => {} };
global.document = { addEventListener: () => {}, visibilityState: 'visible' };
global.CustomEvent = class CustomEvent {
  constructor(type, init) { this.type = type; this.detail = init?.detail; }
};

const scope = loadProduction(
  'src/services/profileScope.ts',
  [
    'DEFAULT_PROFILE_ID', 'PROFILES_STORAGE_KEY', 'KIDS_MAX_CERTIFICATION_AGE',
    'sanitizeProfileId', 'isDefaultProfile', 'scopedStorageKey',
    'defaultStorage', 'readActiveProfileId', 'certificationAge',
    'extractTmdbCertification', 'knownKidsCertificationAge', 'isAllowedForKids',
  ],
  { localStorage: global.localStorage },
);

const profiles = loadProduction(
  'src/services/profiles.ts',
  [
    'PROFILE_LIMIT_ADULT_BASE', 'PROFILE_LIMIT_ADULT_PLUS', 'PROFILE_LIMIT_KIDS', 'PROFILE_AVATARS', 'defaultViewerProfile',
    'sanitizeProfile', 'sanitizeProfilesStore', 'mergeProfilesStores',
  ],
  {
    DEFAULT_PROFILE_ID: scope.DEFAULT_PROFILE_ID,
    sanitizeProfileId: scope.sanitizeProfileId,
  },
);

const a11y = loadProduction(
  'src/utils/accessibility.ts',
  [
    'ACCESSIBILITY_STORAGE_KEY', 'HIGH_CONTRAST_CLASS', 'DEFAULT_ACCESSIBILITY_PREFS',
    'defaultStorage', 'sanitizeAccessibilityPrefs', 'loadAccessibilityPrefs', 'saveAccessibilityPrefs', 'defaultSpeech', 'narrationState',
    'applyAccessibilityPrefs', 'narrationTextForElement', 'narrateText',
    'stopNarration', 'isNarrationSupported',
  ],
  { localStorage: global.localStorage, window: global.window },
);

const subtitle = loadProduction(
  'src/utils/subtitleAppearance.ts',
  ['FONT_SIZES', 'BACKGROUNDS', 'FONT_SIZE_CSS', 'FONT_SIZE_FACTOR', 'sanitizeSubtitleAppearance', 'subtitleFontSizeCss', 'subtitleAppearanceStyle', 'DEFAULT_SUBTITLE_APPEARANCE'],
  {},
);

beforeEach(() => {
  global.localStorage.clear();
});

test('migração: sem dados, só o perfil padrão adulto (herda o legado)', () => {
  const store = profiles.sanitizeProfilesStore(null);
  assert.equal(store.profiles.length, 1);
  assert.equal(store.profiles[0].id, 'principal');
  assert.equal(store.profiles[0].kind, 'adult');
  assert.equal(store.activeId, 'principal');
  // Lixo não quebra e o padrão sempre existe.
  assert.equal(profiles.sanitizeProfilesStore('lixo').profiles[0].id, 'principal');
  assert.equal(profiles.sanitizeProfilesStore({ profiles: [{ id: 'x' }] }).profiles.length, 2);
});

test('retrocompat: perfil padrão usa chaves legadas; outros são sufixados', () => {
  assert.equal(scope.scopedStorageKey('playinfinity_playback_history', 'principal'),
    'playinfinity_playback_history');
  assert.equal(scope.scopedStorageKey('playinfinity_user_favorites', 'principal'),
    'playinfinity_user_favorites');
  assert.equal(scope.scopedStorageKey('playinfinity_playback_history', 'pkid1'),
    'playinfinity_playback_history__p_pkid1');
  assert.equal(scope.sanitizeProfileId('../../etc'), 'principal');
  assert.equal(scope.isDefaultProfile(null), true);
});

test('merge de perfis: updatedAt vence, tombstone não ressuscita, ativo local fica', () => {
  const local = {
    profiles: [
      { id: 'principal', name: 'Principal', kind: 'adult', avatar: 'laranja', createdAt: 1, updatedAt: 1 },
      { id: 'pkid', name: 'Maria', kind: 'kids', avatar: 'verde', createdAt: 2, updatedAt: 10 },
    ],
    activeId: 'pkid',
    deleted: { pold: 50 },
    updatedAt: 10,
  };
  const remote = {
    profiles: [
      { id: 'pkid', name: 'Maria Antiga', kind: 'kids', avatar: 'azul', createdAt: 2, updatedAt: 5 },
      { id: 'pold', name: 'Apagado', kind: 'adult', avatar: 'azul', createdAt: 1, updatedAt: 5 },
      { id: 'pnew', name: 'João', kind: 'adult', avatar: 'azul', createdAt: 3, updatedAt: 6 },
    ],
    activeId: 'principal',
    deleted: {},
    updatedAt: 6,
  };
  const merged = profiles.mergeProfilesStores(local, remote);
  const byId = Object.fromEntries(merged.profiles.map((p) => [p.id, p]));
  assert.equal(byId.pkid.name, 'Maria');
  assert.equal(byId.pold, undefined);
  assert.equal(byId.pnew.name, 'João');
  assert.equal(merged.activeId, 'pkid');
  assert.equal(merged.profiles.length, 3); // sem corte confiscador
});

test('classificação TMDB: BR primeiro, US fallback, idades BR/US', () => {
  const movie = {
    release_dates: { results: [
      { iso_3166_1: 'US', release_dates: [{ certification: 'R' }] },
      { iso_3166_1: 'BR', release_dates: [{ certification: '16' }] },
    ] },
  };
  assert.equal(scope.extractTmdbCertification(movie), '16');
  const series = { content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-Y7' }] } };
  assert.equal(scope.extractTmdbCertification(series), 'TV-Y7');
  assert.equal(scope.extractTmdbCertification({}), null);
  assert.equal(scope.certificationAge('L'), 0);
  assert.equal(scope.certificationAge('12'), 12);
  assert.equal(scope.certificationAge('TV-PG'), 10);
  assert.equal(scope.certificationAge('PG-13'), 14);
  assert.equal(scope.certificationAge(''), null);
  assert.equal(scope.certificationAge('NR'), null);
});

test('perfil criança: teto 12 com classificação; sem ela, fora (decisão 2026-12-16)', () => {
  assert.equal(scope.isAllowedForKids({ certification: 'L', genres: ['Animação'] }), true);
  assert.equal(scope.isAllowedForKids({ certification: '12', genres: ['Aventura'] }), true);
  assert.equal(scope.isAllowedForKids({ certification: '14', genres: ['Aventura'] }), false);
  assert.equal(scope.isAllowedForKids({ certification: '18' }), false);
  assert.equal(scope.isAllowedForKids({ adult: true, certification: 'L' }), false);
  // Sem classificação no TMDB: NÃO entra, mesmo gênero infantil.
  assert.equal(scope.isAllowedForKids({ genres: ['Animação', 'Família'] }), false);
  assert.equal(scope.isAllowedForKids({ genre_ids: [16, 10751] }), false);
  // Rating curado em formato de classificação conta; nota TMDB não.
  assert.equal(scope.isAllowedForKids({ rating: 'L', genres: ['Animação'] }), true);
  assert.equal(scope.isAllowedForKids({ rating: '16' }), false);
  assert.equal(scope.isAllowedForKids({ rating: '7.9 ★', genres: ['Animação'] }), false);
  assert.equal(scope.isAllowedForKids({ rating: '7.9', genres: ['Animação'] }), false);
  assert.equal(scope.isAllowedForKids({ genres: ['Terror'] }), false);
  assert.equal(scope.isAllowedForKids({ genre_ids: [80] }), false);
  assert.equal(scope.isAllowedForKids(null), false);
});

// --- Integração: histórico/assistidos/favoritos separados por perfil ---
function loadHistoryAndWatched() {
  const { stripTypeScriptTypes } = require('node:module');
  const root = path.resolve(__dirname, '..');
  const guardsSrc = stripTypeScriptTypes(
    fs.readFileSync(path.join(root, 'src/hooks/playerProgressGuards.ts'), 'utf8'),
  );
  const guards = new Function(
    `${guardsSrc.replace(/^export\s+/gm, '')}\nreturn { isCompletedPosition };`,
  )();
  const mockAuth = { currentUser: null };
  const load = (rel) => {
    const src = stripTypeScriptTypes(fs.readFileSync(path.join(root, rel), 'utf8'));
    const names = [...src.matchAll(/export\s+(?:async\s+)?function\s+(\w+)|export\s+const\s+(\w+)/g)]
      .map((m) => m[1] || m[2]);
    const code = src
      .replace(/^import\s+.*$/gm, '')
      .replace(/^export\s+\{[^}]*\}.*$/gm, '')
      .replace(/^export\s+/gm, '');
    const factory = new Function(
      'getAllCatalogItems', 'getDetails', 'db', 'auth',
      'doc', 'getDoc', 'setDoc', 'updateDoc', 'runTransaction', 'serverTimestamp',
      'isCompletedPosition',
      'DEFAULT_PROFILE_ID', 'readActiveProfileId', 'sanitizeProfileId', 'scopedStorageKey',
      'localStorage', 'window', 'document', 'CustomEvent',
      `${code}\nreturn { ${names.join(', ')} };`,
    );
    return factory(
      () => [], async () => null, {}, mockAuth,
      () => ({}), async () => ({ exists: () => false, data: () => ({}) }),
      async () => {}, async () => {}, async () => {}, () => 'TS',
      guards.isCompletedPosition,
      scope.DEFAULT_PROFILE_ID, scope.readActiveProfileId,
      scope.sanitizeProfileId, scope.scopedStorageKey,
      global.localStorage, global.window, global.document, global.CustomEvent,
    );
  };
  return {
    ...load('src/services/playbackHistory.ts'),
    ...load('src/services/watchedEpisodes.ts'),
  };
}

function setActiveProfile(id, kind) {
  global.localStorage.setItem('playinfinity_profiles_v1', JSON.stringify({
    profiles: [
      { id: 'principal', name: 'Principal', kind: 'adult', avatar: 'laranja', createdAt: 1, updatedAt: 1 },
      { id, name: 'Maria', kind, avatar: 'verde', createdAt: 2, updatedAt: 2 },
    ],
    activeId: id,
    deleted: {},
    updatedAt: 2,
  }));
}

test('onde-parei/histórico e assistidos não vazam entre perfis', () => {
  const api = loadHistoryAndWatched();
  // Legado do perfil principal já existia antes dos perfis.
  global.localStorage.setItem('playinfinity_playback_history', JSON.stringify({
    'movie:1': {
      id: 1, tmdbId: 1, title: 'Filme Adulto', type: 'movie', mediaType: 'movie',
      currentTime: 900, duration: 3600, progressPercent: 25, updatedAt: 1000,
    },
  }));

  setActiveProfile('pkid', 'kids');
  api.clearLocalPlaybackHistoryState();
  api.clearLocalWatchedEpisodesState();
  // Criança não vê o onde-parei do principal.
  assert.deepEqual(api.getPlaybackHistory(), []);
  api.savePlaybackProgress({
    id: 2, tmdbId: 2, title: 'Desenho', type: 'series', season: 1, episode: 3,
    currentTime: 300, duration: 1200, imageUrl: 'https://img.example/d.jpg',
  });
  api.markEpisodeWatched(2, 1, 3, true);
  assert.equal(api.getPlaybackHistory()[0].title, 'Desenho');
  assert.equal(api.getPlaybackHistory()[0].profileId, 'pkid');
  assert.equal(api.isEpisodeWatched(2, 1, 3), true);
  // Chave legada intacta (cliente antigo continua no principal).
  const legacy = JSON.parse(global.localStorage.getItem('playinfinity_playback_history'));
  assert.equal(legacy['movie:1'].title, 'Filme Adulto');
  assert.equal(legacy['series:2'], undefined);
  assert.ok(global.localStorage.getItem('playinfinity_playback_history__p_pkid'));
  assert.ok(global.localStorage.getItem('playinfinity_watched_episodes__p_pkid'));

  // Volta ao principal: histórico legado lá, desenho não vaza.
  setActiveProfile('principal', 'adult');
  assert.deepEqual(api.getPlaybackHistory().map((i) => i.title), ['Filme Adulto']);
  assert.equal(api.isEpisodeWatched(2, 1, 3), false);
  assert.equal(api.getEpisodeResume(2, 'series', 1, 3), null);
});

test('favoritos separados por perfil; principal na chave legada', () => {
  const fav = loadProduction(
    'src/services/favorites.ts',
    ['getFavoriteIds', 'saveFavoriteIds'],
    {
      localStorage: global.localStorage,
      window: global.window,
      DEFAULT_FAVORITE_IDS: [],
      FAVORITES_STORAGE_KEY: 'playinfinity_user_favorites',
      DEFAULT_PROFILE_ID: scope.DEFAULT_PROFILE_ID,
      readActiveProfileId: scope.readActiveProfileId,
      sanitizeProfileId: scope.sanitizeProfileId,
      scopedStorageKey: scope.scopedStorageKey,
      syncFavoritesToCloud: () => {},
      cachedFavRaw: undefined,
      cachedFavIds: [],
      cachedFavProfileId: 'principal',
    },
  );
  // cached* são `let` do módulo: a extração não os compartilha, então
  // valida pelo storage (fonte da verdade) em vez do cache.
  setActiveProfile('pkid', 'kids');
  fav.saveFavoriteIds([10, 11]);
  assert.equal(global.localStorage.getItem('playinfinity_user_favorites'), null);
  assert.equal(global.localStorage.getItem('playinfinity_user_favorites__p_pkid'), '[10,11]');
  setActiveProfile('principal', 'adult');
  fav.saveFavoriteIds([99]);
  assert.equal(global.localStorage.getItem('playinfinity_user_favorites'), '[99]');
  assert.equal(global.localStorage.getItem('playinfinity_user_favorites__p_pkid'), '[10,11]');
});

test('nuvem por perfil: campos irmãos, legado só do principal', () => {
  const history = read('src/services/playbackHistory.ts');
  assert.match(history, /historicoReproducaoPorPerfil/);
  assert.match(history, /historicoRemovidoPorPerfil/);
  const favorites = read('src/services/favorites.ts');
  assert.match(favorites, /favoritosPorPerfil/);
  const watched = read('src/services/watchedEpisodes.ts');
  assert.match(watched, /episodiosAssistidosPorPerfil/);
  const profilesSrc = read('src/services/profiles.ts');
  assert.match(profilesSrc, /perfis: cloudStore/);
  // Troca rápida + gestão na UI.
  const app = read('src/App.tsx');
  assert.match(app, /ProfileSwitcherModal/);
  assert.match(app, /Trocar de perfil/);
  const settings = read('src/components/ProfileSettings.tsx');
  assert.match(settings, /Quem está assistindo/);
  assert.match(settings, /Criança/);
  // Limpeza de troca de conta apaga perfis + escopos.
  const safe = read('src/utils/safeStorage.ts');
  assert.match(safe, /playinfinity_profiles_v1/);
  assert.match(safe, /__p_/);
});

test('acessibilidade: prefs desligadas por padrão e saneadas', () => {
  assert.deepEqual(a11y.loadAccessibilityPrefs(), { highContrast: false, tvNarration: false });
  assert.deepEqual(a11y.sanitizeAccessibilityPrefs({ highContrast: 'sim', tvNarration: 1 }),
    { highContrast: false, tvNarration: false });
  const saved = a11y.saveAccessibilityPrefs({ highContrast: true, tvNarration: false });
  assert.equal(saved.highContrast, true);
  assert.deepEqual(a11y.loadAccessibilityPrefs(), { highContrast: true, tvNarration: false });
});

test('contraste alto: classe no documento, reversível', () => {
  const classes = new Set();
  const root = { classList: { toggle: (name, force) => { force ? classes.add(name) : classes.delete(name); } } };
  a11y.applyAccessibilityPrefs({ highContrast: true, tvNarration: false }, root);
  assert.ok(classes.has('pi-high-contrast'));
  a11y.applyAccessibilityPrefs({ highContrast: false, tvNarration: false }, root);
  assert.equal(classes.has('pi-high-contrast'), false);
  const css = read('src/index.css');
  assert.match(css, /html\.pi-high-contrast/);
  // Foco TV visível conferido: contorno sólido além da sombra.
  assert.match(css, /\[data-tv-focused="true"\][\s\S]*?outline: 3px solid/);
});

test('narração TV: speechSynthesis local, cancela anterior, sem suporte é no-op', () => {
  const spoken = [];
  let cancels = 0;
  const speech = {
    cancel: () => { cancels++; },
    speak: (u) => spoken.push(u),
    getVoices: () => [{ lang: 'pt-BR' }],
  };
  assert.equal(a11y.isNarrationSupported(speech), true);
  assert.equal(a11y.isNarrationSupported(null), false);
  assert.equal(a11y.narrateText('Filmes', { speech, immediate: true }), true);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0].text, 'Filmes');
  assert.equal(spoken[0].lang, 'pt-BR');
  assert.ok(cancels >= 1);
  // Mesmo texto de novo não repete; texto novo cancela e fala.
  a11y.narrateText('Filmes', { speech, immediate: true });
  assert.equal(spoken.length, 1);
  a11y.narrateText('Séries', { speech, immediate: true });
  assert.equal(spoken.length, 2);
  assert.equal(a11y.narrateText('Início', { speech: null, immediate: true }), false);
  a11y.stopNarration(speech);
  assert.equal(
    a11y.narrationTextForElement({ getAttribute: (n) => (n === 'aria-label' ? 'TV Ao Vivo' : null), textContent: 'x' }),
    'TV Ao Vivo',
  );
});

test('legenda bem grande configurável (GGG) sem quebrar prefs antigas', () => {
  assert.deepEqual(subtitle.sanitizeSubtitleAppearance({ fontSize: 'xxlarge', background: 'solid' }),
    { fontSize: 'xxlarge', background: 'solid' });
  assert.deepEqual(subtitle.sanitizeSubtitleAppearance({ fontSize: 'gigante' }),
    subtitle.DEFAULT_SUBTITLE_APPEARANCE);
  const style = subtitle.subtitleAppearanceStyle({ fontSize: 'xxlarge', background: 'solid' });
  assert.match(String(style.fontSize), /68px/);
  const controls = read('src/components/player/SubtitleAppearanceControls.tsx');
  assert.match(controls, /xxlarge/);
  assert.match(controls, /Legenda bem grande/);
  const settings = read('src/components/ProfileSettings.tsx');
  assert.match(settings, /Legenda grande/);
  assert.match(settings, /Contraste alto/);
  assert.match(settings, /Narração do menu da TV/);
});
