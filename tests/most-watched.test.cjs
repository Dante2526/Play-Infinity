// "10 Mais Assistidos": ranking só de audiência real, item é
// filme/série (título sem sufixo de episódio, arte real do título,
// sem foto genérica de cinema como capa), sem duplicados e sem seed
// inventado disfarçado. Lógica pura em src/services/mostWatchedLogic.ts
// (loader esbuild -> bun -> import direto, sem bun também roda).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let mw;

before(async () => {
  const entry = 'src/services/mostWatchedLogic';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    mw = mod.exports;
  } catch {
    try {
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      mw = require(tmp);
    } catch {
      mw = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const TMDB = (p) => `https://image.tmdb.org/t/p/w780${p}`;
const item = (extra = {}) => ({
  id: 42, tmdbId: 42, title: 'FANTASMAS', type: 'series',
  imageUrl: TMDB('/poster.jpg'), backdropUrl: TMDB('/backdrop.jpg'),
  posterUrl: TMDB('/poster.jpg'), views: 3,
  lastWatched: '2026-12-13T20:00:00.000Z', ...extra,
});

test('título: sufixo de episódio sai, título legítimo fica', () => {
  assert.equal(mw.cleanMostWatchedTitle('FANTASMAS - T4:E1 "Paciência"'), 'FANTASMAS');
  assert.equal(mw.cleanMostWatchedTitle('Fantasmas - T4:E1 Paciência'), 'Fantasmas');
  assert.equal(mw.cleanMostWatchedTitle('Série - S01E02 O Começo'), 'Série');
  assert.equal(mw.cleanMostWatchedTitle('Filme (T1:E1)'), 'Filme');
  assert.equal(mw.cleanMostWatchedTitle('Homem-Aranha: Um Novo Dia'), 'Homem-Aranha: Um Novo Dia');
  assert.equal(mw.cleanMostWatchedTitle('Tudo em Todo Lugar'), 'Tudo em Todo Lugar');
});

test('capa: foto genérica de cinema nunca é arte do título', () => {
  assert.equal(mw.isRealMostWatchedArtwork(mw.GENERIC_MOST_WATCHED_ARTWORK), false);
  assert.equal(mw.isRealMostWatchedArtwork(
    'https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=500&q=80'), false);
  assert.equal(mw.isRealMostWatchedArtwork(TMDB('/backdrop.jpg')), true);
  assert.equal(mw.isRealMostWatchedArtwork(''), false);
  assert.equal(mw.isRealMostWatchedArtwork(undefined), false);
});

test('item do screenshot: episódio + foto genérica não entra na fileira', () => {
  const polluted = item({
    title: 'FANTASMAS - T4:E1 "Paciência"',
    imageUrl: mw.GENERIC_MOST_WATCHED_ARTWORK,
    backdropUrl: mw.GENERIC_MOST_WATCHED_ARTWORK,
    posterUrl: undefined,
  });
  assert.equal(mw.normalizeMostWatchedItem(polluted), null);
  assert.deepEqual(mw.rankMostWatched([polluted]), []);
});

test('card: backdrop é a capa landscape, poster é reserva, título limpo', () => {
  const card = mw.normalizeMostWatchedItem(item({ title: 'FANTASMAS - T4:E1 "Paciência"' }));
  assert.equal(card.title, 'FANTASMAS');
  assert.equal(card.imageUrl, TMDB('/backdrop.jpg'));
  const noBackdrop = mw.normalizeMostWatchedItem(item({ backdropUrl: undefined, imageUrl: undefined }));
  assert.equal(noBackdrop.imageUrl, TMDB('/poster.jpg'));
  assert.equal(mw.normalizeMostWatchedItem(item({ tmdbId: 0, id: 0 })), null);
});

test('duplicados do mesmo título fundem e somam views reais', () => {
  const ranked = mw.rankMostWatched([
    item({ title: 'FANTASMAS - T4:E1 "Paciência"', views: 2 }),
    item({ views: 5, lastWatched: '2026-12-13T21:00:00.000Z' }),
    item({ id: 43, tmdbId: 43, title: 'OUTRA SÉRIE', views: 4 }),
    // Mesmo TMDB ID em filme é outro título: não funde.
    item({ type: 'movie', title: 'FANTASMAS O FILME', views: 1 }),
  ]);
  assert.equal(ranked.length, 3);
  assert.equal(ranked[0].title, 'FANTASMAS');
  assert.equal(ranked[0].views, 7);
  assert.equal(ranked[0].lastWatched, '2026-12-13T21:00:00.000Z');
  assert.equal(ranked[2].type, 'movie');
});

test('seed inventado não vira audiência; só o excedente real conta', () => {
  const seed = item({ views: 95 });
  const seedByKey = new Map([[mw.mostWatchedKey(seed), seed]]);
  // Registro igual ao seed: nenhuma reprodução real comprovada.
  assert.deepEqual(mw.rankMostWatched([item({ views: 95 })], { seedByKey }), []);
  // 3 reproduções reais acima da baseline: entra com views=3.
  const ranked = mw.rankMostWatched([item({ views: 98 })], { seedByKey });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].views, 3);
  // Registro do seed poluído herda título/arte canônicos do seed.
  const healed = mw.rankMostWatched([
    item({ title: 'FANTASMAS - T4:E1 "Paciência"', imageUrl: mw.GENERIC_MOST_WATCHED_ARTWORK, backdropUrl: mw.GENERIC_MOST_WATCHED_ARTWORK, posterUrl: undefined, views: 96 }),
  ], { seedByKey });
  assert.equal(healed[0].title, 'FANTASMAS');
  assert.equal(healed[0].imageUrl, TMDB('/backdrop.jpg'));
});

test('ordenação: views reais desc, desempate por reprodução recente, limite', () => {
  const ranked = mw.rankMostWatched([
    item({ id: 1, tmdbId: 1, title: 'A', views: 5, lastWatched: '2026-12-13T10:00:00.000Z' }),
    item({ id: 2, tmdbId: 2, title: 'B', views: 5, lastWatched: '2026-12-13T12:00:00.000Z' }),
    item({ id: 3, tmdbId: 3, title: 'C', views: 9 }),
    item({ id: 4, tmdbId: 4, title: 'D', views: 0 }),
  ], { limit: 2 });
  assert.deepEqual(ranked.map((i) => i.title), ['C', 'B']);
});

test('wiring: home sem fallback inventado, fonte confirmada, some sem dado', () => {
  const home = read('src/pages/HomePage.tsx');
  assert.ok(!home.includes('useState<any[]>(mostWatched)'), 'sem lista estática inicial');
  assert.match(home, /rankMostWatched\(mostWatchedCandidates/);
  assert.match(home, /\.filter\(item => isMediaAvailable\(item\)\)/);
  // Exibição passa por displayedMostWatched (filtro kids com metadado
  // provado, caçada catálogo 2026-12-15); seção some sem dado real.
  assert.match(home, /displayedMostWatched\.length > 0 && \(/);
  assert.match(home, /displayedMostWatched\.length >= 10 \? "10 Mais Assistidos" : "Mais Assistidos"/);
});

test('wiring: servidor registra arte real, limpa episódio e não semeia ranking', () => {
  const route = read('server/routes/catalog.ts');
  assert.match(route, /cleanMostWatchedTitle\(sanitizeString\(title/);
  assert.match(route, /isRealMostWatchedArtwork\(url\)/);
  assert.ok(!route.includes('safeImageUrl = sanitizeString(imageUrl, 500) || "https://images.unsplash.com'),
    'track-play não inventa capa genérica');
  assert.match(route, /items: getMostWatched\(30\)/);
  const service = read('server/services/mostWatched.ts');
  assert.ok(!service.includes('return [...INITIAL_MOST_WATCHED]'), 'seed não entra no cache');
  assert.match(service, /seedByKey: MOST_WATCHED_SEED_BY_KEY/);
  const app = read('src/App.tsx');
  assert.match(app, /imageUrl,\s*\n\s*backdropUrl,\s*\n\s*posterUrl/);
  // Chamadores de episódio abrem com o título da série.
  assert.ok(!read('src/components/ReleaseCalendarPage.tsx').includes('seriesTitle} - T'));
  assert.ok(!read('src/components/NotificationModal.tsx').includes('seriesTitle} - T'));
});
