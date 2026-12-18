// Favoritos dinâmicos: metadados locais + resolução com fallback.
// Religado à produção (antes era um script solto reimplementando
// saveDynamicMeta/resolveFavorites localmente, sem node:test). As funções
// reais de src/services/favorites.ts são extraídas e executadas; só as
// dependências de borda (catálogo estático, TMDB, imagens) são stubadas.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadProduction } = require('./_prod-extract.cjs');

const storage = {};
global.localStorage = {
  getItem: (key) => (key in storage ? storage[key] : null),
  setItem: (key, val) => { storage[key] = String(val); },
  removeItem: (key) => { delete storage[key]; },
  clear: () => { Object.keys(storage).forEach((k) => delete storage[k]); },
};

const staticCatalog = [
  { id: 101, tmdbId: 101, title: 'The Walking Dead', type: 'series' },
  { id: 102, tmdbId: 102, title: 'Invencível', type: 'series' },
  { id: 201, tmdbId: 201, title: 'Transformers: O Início', type: 'movie' },
];

// getDetails é trocado por teste (offline / sucesso remoto).
let getDetailsImpl = async () => { throw new Error('Offline ou timeout de rede'); };

// Escopo de perfil real (módulo puro) injetado nas funções extraídas.
const scope = loadProduction(
  'src/services/profileScope.ts',
  ['DEFAULT_PROFILE_ID', 'PROFILES_STORAGE_KEY', 'sanitizeProfileId', 'scopedStorageKey', 'readActiveProfileId', 'defaultStorage', 'extractTmdbCertification'],
  { localStorage: global.localStorage },
);

const fav = loadProduction(
  'src/services/favorites.ts',
  [
    'DYNAMIC_FAVORITES_META_KEY',
    'FAVORITE_TYPES_KEY',
    'getStoredFavoriteTypes',
    'saveStoredFavoriteTypes',
    'getStoredDynamicFavoritesMeta',
    'saveDynamicFavoriteMeta',
    'removeDynamicFavoriteMeta',
    'buildCatalogItemFromTmdb',
    'tmdbFavoriteCache',
    'getStaticFavoriteItems',
    'resolveFavoriteItems',
  ],
  {
    localStorage: global.localStorage,
    getAllCatalogItems: () => staticCatalog,
    getDetails: (...args) => getDetailsImpl(...args),
    formatImageUrl: (p) => (p ? `https://image.tmdb.org/t/p/w500${p}` : ''),
    formatResponsiveBackdropUrl: (p) => (p ? `https://image.tmdb.org/t/p/w780${p}` : ''),
    FALLBACK_POSTER_IMAGE: 'fallback-poster.jpg',
    FALLBACK_BACKDROP_IMAGE: 'fallback-backdrop.jpg',
    readActiveProfileId: scope.readActiveProfileId,
    scopedStorageKey: scope.scopedStorageKey,
    // Kids estrito (2026-12-16): buildCatalogItemFromTmdb extrai a
    // classificação dos detalhes; sem injetar a função real a resolução
    // remota quebrava e caía no placeholder 'Conteúdo #id'.
    extractTmdbCertification: scope.extractTmdbCertification,
  },
);

beforeEach(() => {
  global.localStorage.clear();
  fav.tmdbFavoriteCache.clear();
  getDetailsImpl = async () => { throw new Error('Offline ou timeout de rede'); };
});

test('salvar e recuperar metadados de série dinâmica (Você / 78191)', () => {
  fav.saveDynamicFavoriteMeta({
    id: 78191, tmdbId: 78191, title: 'VOCÊ',
    posterUrl: 'https://image.tmdb.org/t/p/w500/voce.jpg',
    type: 'series', year: 2018, rating: '8.1 ★',
  });
  const stored = fav.getStoredDynamicFavoritesMeta();
  assert.equal(stored[78191]?.title, 'VOCÊ');
  assert.equal(stored[78191]?.year, 2018);
  assert.equal(stored[78191]?.playerUrl, 'https://v1.watchplay.shop/tvshow/78191/1/1');
  // Persistiu sob a chave real de produção.
  assert.ok(storage[fav.DYNAMIC_FAVORITES_META_KEY]);
  // Remoção limpa o meta.
  fav.removeDynamicFavoriteMeta(78191);
  assert.equal(fav.getStoredDynamicFavoritesMeta()[78191], undefined);
});

test('resolução instantânea via cache local mesmo se o TMDB falhar', async () => {
  fav.saveDynamicFavoriteMeta({ id: 78191, tmdbId: 78191, title: 'VOCÊ', type: 'series', year: 2018 });
  const resolved = await fav.resolveFavoriteItems([101, 78191]);
  assert.equal(resolved.length, 2);
  assert.equal(resolved.find((i) => i.id === 78191)?.title, 'VOCÊ');
  assert.equal(resolved.find((i) => i.id === 101)?.title, 'The Walking Dead');
});

test('cache frio + rede fora: ID favoritado nunca é descartado', async () => {
  const resolved = await fav.resolveFavoriteItems([78191]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].id, 78191);
  assert.equal(resolved[0].title, 'Conteúdo #78191');
});

test('sucesso remoto (TMDB) resolve e persiste no cache local', async () => {
  getDetailsImpl = async (id, type) => {
    if (type !== 'tv') throw new Error('não é filme');
    return {
      id, name: 'Série do TMDB', poster_path: '/poster.jpg', backdrop_path: '/bg.jpg',
      genres: [{ name: 'Drama' }], overview: 'Sinopse', first_air_date: '2023-01-01',
      vote_average: 8.4, imdb_id: 'tt0000001',
      content_ratings: { results: [{ iso_3166_1: 'BR', rating: 'L' }] },
    };
  };
  const resolved = await fav.resolveFavoriteItems([99999]);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].title, 'SÉRIE DO TMDB');
  assert.equal(resolved[0].type, 'series');
  assert.equal(resolved[0].certification, 'L', 'classificação TMDB acompanha o favorito (kids estrito)');
  assert.equal(fav.getStoredDynamicFavoritesMeta()[99999]?.title, 'SÉRIE DO TMDB');
});
