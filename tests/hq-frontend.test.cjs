/**
 * HQ frontend MVP: contrato com /api/hq/*, gate Plus/vitalício,
 * Kids fora, progresso escopado por uid+perfil e leitor.
 * Progresso é simulado de verdade (helper puro via esbuild);
 * o resto é trava estática do contrato combinado com o backend.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');

async function loadProgress() {
  const output = await esbuild.build({
    stdin: {
      contents: "export * from './src/services/hqProgress';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-hq-progress.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('progresso: chave escopa uid + perfil e não mistura contas/perfis', async () => {
  const progress = await loadProgress();
  const storage = fakeStorage();
  const entry = {
    seriesId: 's1', seriesName: 'Série', chapterId: 'c1', chapterName: 'Capítulo 1',
    page: 4, pageCount: 20, updatedAt: 100, completed: false,
  };
  progress.upsertHqProgress(storage, 'uid-a', 'perfil-1', entry);
  assert.equal(progress.readHqProgress(storage, 'uid-a', 'perfil-1').s1.page, 4);
  assert.deepEqual(progress.readHqProgress(storage, 'uid-a', 'perfil-2'), {}, 'outro perfil não vê');
  assert.deepEqual(progress.readHqProgress(storage, 'uid-b', 'perfil-1'), {}, 'outra conta não vê');
  assert.notEqual(
    progress.hqProgressStorageKey('uid-a', 'perfil-1'),
    progress.hqProgressStorageKey('uid-a', 'perfil-2'),
  );
});

test('progresso: continuar lendo ordena, exclui concluído e clampa página', async () => {
  const progress = await loadProgress();
  const storage = fakeStorage();
  progress.upsertHqProgress(storage, 'u', 'p', {
    seriesId: 'velha', seriesName: 'Velha', chapterId: 'c1', chapterName: 'C1',
    page: 1, pageCount: 10, updatedAt: 10, completed: false,
  });
  progress.upsertHqProgress(storage, 'u', 'p', {
    seriesId: 'nova', seriesName: 'Nova', chapterId: 'c2', chapterName: 'C2',
    page: 99, pageCount: 10, updatedAt: 20, completed: false,
  });
  const store = progress.readHqProgress(storage, 'u', 'p');
  assert.equal(store.nova.page, 9, 'página clampada na última');
  assert.equal(store.nova.completed, true, 'última página conclui');
  const list = progress.listHqContinueReading(store);
  assert.deepEqual(list.map((e) => e.seriesId), ['velha'], 'concluído sai do continuar lendo');
  storage.setItem(progress.hqProgressStorageKey('u', 'p'), '{quebrado');
  assert.deepEqual(progress.readHqProgress(storage, 'u', 'p'), {}, 'storage quebrado não derruba');
});

test('contrato: endpoints HQ, debounce, paginação e stale', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /fetchHq<HqHomeResponse>\("\/api\/hq\/home"\)/);
  assert.match(page, /\/api\/hq\/publisher\/\$\{encodeURIComponent\(String\(publisher\.id\)\)\}\?offset=\$\{offset\}&limit=\$\{PAGE_LIMIT\}/);
  assert.match(page, /\/api\/hq\/search\?q=\$\{encodeURIComponent\(term\)\}/);
  assert.match(page, /\/api\/hq\/series\/\$\{encodeURIComponent\(String\(item\.id\)\)\}/);
  assert.match(page, /\/api\/hq\/chapter\/\$\{encodeURIComponent\(String\(chapterId\)\)\}\/ticket/);
  assert.match(page, /\}, 350\);/, 'busca com debounce de 350ms');
  assert.match(page, /Carregar mais/, 'paginação por carregar mais');
  assert.match(page, /home\?\.stale/, 'aviso stale discreto');
  assert.match(page, /Novidades/);
  assert.match(page, /Mais lidos/);
  assert.match(page, /"marvel" \? "Marvel" : "DC"/, 'abas Marvel/DC');
  assert.match(page, /SkeletonCards/, 'skeleton de carregamento');
  assert.match(page, /Tentar de novo/, 'erro com retry');
});

test('gate: leitura só via usePlusFeatureGate + ticket Bearer; 403 abre card Plus', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /usePlusFeatureGate\(\{/);
  assert.match(page, /icon: "book"/);
  assert.match(page, /guard\(\(\) => requestChapter\(chapterId, coverUrl, fallback\)\)/, 'clique passa pelo gate');
  assert.match(page, /user\.getIdToken\(\)/, 'Firebase ID token');
  assert.match(page, /Authorization: `Bearer \$\{token\}`/);
  assert.match(page, /method: "POST"/);
  assert.match(page, /error\.status === 403[\s\S]{0,300}openOffer\(\)/, '403 do servidor abre card Plus');
  assert.match(page, /error\.status === 401/, '401 honesto');
  assert.match(page, /error\.status === 404/, '404 honesto');
  assert.match(page, /error\.status === 503/, '503 honesto');
  const gate = read('src/components/PlusDownloadGate.tsx');
  assert.match(gate, /icon: "download" \| "book"/, 'gate estendido sem quebrar download');
  assert.match(gate, /DOWNLOAD_COPY[\s\S]*icon: "download"/, 'copy de download intacta');
  assert.match(gate, /useDownloadPlanGate/, 'hook de download segue existindo');
});

test('indisponível honesto: capítulo não legível nunca abre', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /chapter\.readable === true && selectedSeries\.available !== false/);
  assert.match(page, /disabled=\{!readable \|\| openingChapter\}/);
  assert.match(page, /Indisponível/);
  assert.match(page, /pages\.length === 0[\s\S]{0,120}sem páginas legíveis/, 'ticket sem páginas não finge leitura');
});

test('leitor: vertical, preload 3, zoom 1-3x, observer, teclado, anterior/próximo', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /new IntersectionObserver/, 'página atual via IntersectionObserver');
  assert.match(page, /currentPage \+ 3/, 'preload das próximas 3');
  assert.match(page, /Math\.min\(3, Math\.max\(1, value\)\)/, 'zoom limitado 1-3x');
  assert.match(page, /onDoubleClick/, 'zoom toque duplo/clique duplo');
  assert.match(page, /event\.touches\.length === 2/, 'zoom pinça');
  assert.match(page, /"PageDown"/, 'TV/teclado rola leitor');
  assert.match(page, /event\.key === "Escape"/, 'Esc fecha');
  assert.match(page, /previousChapterId/);
  assert.match(page, /nextChapterId/);
  assert.match(page, /Recarregar página/, 'erro por página com retry');
  assert.match(page, /Continuar lendo/);
  assert.match(page, /--pi-safe-top/, 'safe-area no leitor/página');
  assert.doesNotMatch(page, /downloadChapter|offlineChapter|baixarCapitulo/i, 'sem offline/download de HQ');
});

test('kids fora: nav/acesso escondidos, redirect home e defesa na página', () => {
  const app = read('src/App.tsx');
  assert.match(app, /'comics'/, "view 'comics'");
  assert.match(app, /const ComicsPage = lazyWithRetry/, 'ComicsPage lazy');
  assert.match(app, /requestedState\.type === 'comics' && kidsLiveRef\.current/, 'navegar pra comics no kids volta home');
  assert.match(app, /activeProfile\.kind === 'kids' && viewState\.type === 'comics'[\s\S]{0,120}navigateTo\(\{ type: 'home' \}, true\)/, 'trocar pra kids em comics volta home');
  const kidsGuards = app.match(/activeProfile\.kind !== 'kids'/g) || [];
  assert.ok(kidsGuards.length >= 4, `desktop/mobile/render/footer escondem no kids (${kidsGuards.length})`);
  assert.match(app, /profileId=\{activeProfile\.id\}/);
  assert.match(app, /isKids=\{activeProfile\.kind === 'kids'\}/);
  assert.match(app, /label: "Quadrinhos", type: "comics"/, 'footer link');
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /if \(isKids\) return null;/, 'defesa na própria página');
  assert.match(page, /if \(isKids\) return;/, 'sem fetch no kids');
});
