// Item 6 da bateria (/api/track-play, Mais Assistidos).
//
// Validação contra o código (2026-12-16):
// - "find não compara type": REFUTADO no caminho principal — o find já
//   era it.type === safeType && tmdbId, a dedupeKey já era
//   tmdb:<type>:<id> e mostWatchedKey já é <type>:<id>. Resíduo real:
//   registro legado sem `type` nunca casava e duplicava ao lado.
// - "teto 100 congela": CONFIRMADO — sort por views + splice(100)
//   removia justamente o título novo de 1 view; a mescla entre
//   workers (item 4) repetia o defeito com slice(0, 100).
// - "IP de x-forwarded-for bruto": CONFIRMADO — primeiro valor do
//   header é forjável pelo cliente; trust proxy=1 já estava em
//   server.ts e req.ip é o IP que o Nginx anexou.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const { loadProduction } = require('./_prod-extract.cjs');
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
const item = (extra = {}) => ({
  id: 42, tmdbId: 42, title: 'FANTASMAS', type: 'series', views: 3,
  lastWatched: '2026-12-16T10:00:00.000Z', ...extra,
});

test('homônimo: filme e série com mesmo TMDB ID/título não fundem', () => {
  const list = [item(), item({ type: 'movie', title: 'FANTASMAS', views: 9 })];
  assert.equal(mw.findMostWatchedMatch(list, 'series', 42, 'FANTASMAS').views, 3);
  assert.equal(mw.findMostWatchedMatch(list, 'movie', 42, 'FANTASMAS').views, 9);
  // Mesmo título, ID diferente: não funde.
  assert.equal(mw.findMostWatchedMatch(list, 'series', 43, 'FANTASMAS'), undefined);
  // type legado 'tv' é série.
  assert.equal(
    mw.findMostWatchedMatch([item({ type: 'tv' })], 'series', 42, 'FANTASMAS').views, 3);
});

test('legado sem type: só adota com ID+título batendo, sem perder views', () => {
  const legacy = item({ type: undefined, views: 17 });
  const adopted = mw.findMostWatchedMatch([legacy], 'series', 42, 'Fantasmas');
  assert.equal(adopted, legacy);
  assert.equal(adopted.views, 17);
  // Título diferente = sem prova de que é o mesmo título: não adota
  // (contagem legada fica preservada, registro tipado nasce ao lado).
  assert.equal(
    mw.findMostWatchedMatch([item({ type: undefined })], 'series', 42, 'OUTRA COISA'),
    undefined);
  assert.equal(mw.hasExplicitMostWatchedType(item({ type: undefined })), false);
  assert.equal(mw.hasExplicitMostWatchedType(item()), true);
});

test('teto: título novo de 1 view entra e quem sai é o menor/mais antigo', () => {
  const full = Array.from({ length: 100 }, (_, i) => item({
    id: i + 1, tmdbId: i + 1, title: `T${i + 1}`, type: 'movie',
    views: 50, lastWatched: '2026-12-01T10:00:00.000Z',
  }));
  // Um empate de views no fundo: sai o assistido há mais tempo.
  full[0] = { ...full[0], views: 2, lastWatched: '2026-11-01T10:00:00.000Z' };
  full[1] = { ...full[1], views: 2, lastWatched: '2026-12-10T10:00:00.000Z' };
  const novo = item({
    id: 999, tmdbId: 999, title: 'NOVO', type: 'movie', views: 1,
    lastWatched: '2026-12-16T12:00:00.000Z',
  });
  const kept = mw.trimMostWatchedItems(
    [...full, novo], 100, new Set([mw.mostWatchedKey(novo)]));
  assert.equal(kept.length, 100);
  assert.ok(kept.some((i) => i.tmdbId === 999), 'novo de 1 view sobrevive ao corte');
  assert.ok(!kept.some((i) => i.tmdbId === 1), 'sai o menor views e mais antigo');
  assert.ok(kept.some((i) => i.tmdbId === 2), 'empate de views: fica o mais recente');
  // Sem protectedKeys explícito, o mais recente também é protegido
  // (caminho da mescla entre workers).
  const kept2 = mw.trimMostWatchedItems([...full, novo], 100);
  assert.ok(kept2.some((i) => i.tmdbId === 999));
  // Abaixo do teto nada sai; ordem é views desc, recente desempata.
  assert.equal(mw.trimMostWatchedItems(full.slice(0, 3), 100).length, 3);
});

test('mescla entre workers: novo título não some no teto e duplicado soma', () => {
  const mostWatchedKey = (raw) => {
    const tmdbId = Number(raw?.tmdbId) || Number(raw?.id);
    return tmdbId ? `${raw?.type === 'series' || raw?.type === 'tv' ? 'series' : 'movie'}:${tmdbId}` : '';
  };
  const { trimMostWatchedItems } = loadProduction('src/services/mostWatchedLogic.ts', [
    'trimMostWatchedItems',
  ], { mostWatchedKey });
  const svc = loadProduction('server/services/mostWatched.ts', [
    'MAX_MOST_WATCHED_ITEMS', 'mergeMostWatchedItems',
  ], { mostWatchedKey, trimMostWatchedItems });

  const disk = Array.from({ length: 100 }, (_, i) => item({
    id: i + 1, tmdbId: i + 1, title: `T${i + 1}`, type: 'movie', views: 50,
    lastWatched: '2026-12-01T10:00:00.000Z',
  }));
  const novo = item({
    id: 999, tmdbId: 999, title: 'NOVO', type: 'movie', views: 1,
    lastWatched: '2026-12-16T12:00:00.000Z',
  });
  const merged = svc.mergeMostWatchedItems(disk, [...disk, novo], new Map());
  assert.equal(merged.items.length, 100);
  assert.ok(merged.items.some((i) => i.tmdbId === 999), 'delta local protege o novo na mescla');
  assert.equal(merged.baselineViews.has('movie:999'), true);

  // Duplicados legados da mesma chave no arquivo somam, não sobrescrevem.
  const dup = svc.mergeMostWatchedItems(
    [item({ views: 10 }), item({ views: 5, lastWatched: '2026-12-16T11:00:00.000Z' })],
    [], new Map(),
  );
  assert.equal(dup.items.length, 1);
  assert.equal(dup.items[0].views, 15);
});

test('wiring: req.ip (trust proxy), find tipado e teto protegido na rota', () => {
  const route = read('server/routes/catalog.ts');
  assert.doesNotMatch(route, /headers\["x-forwarded-for"\]/,
    'track-play não lê x-forwarded-for bruto');
  assert.match(route, /String\(req\.ip \|\| req\.socket\.remoteAddress/);
  assert.match(route, /findMostWatchedMatch\(\s*\n?\s*mostWatchedMemoryCache, safeType, safeTmdbId, cleanTitle/);
  assert.match(route, /trimMostWatchedItems\(/);
  assert.doesNotMatch(route, /mostWatchedMemoryCache\.splice\(100\)/);
  assert.match(read('server.ts'), /app\.set\('trust proxy', 1\)/);
  const service = read('server/services/mostWatched.ts');
  assert.doesNotMatch(service, /items\.slice\(0, MAX_MOST_WATCHED_ITEMS\)/,
    'mescla não corta com slice puro');
});
