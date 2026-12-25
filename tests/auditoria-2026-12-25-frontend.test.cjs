/**
 * Auditoria 2026-12-25 (frontend):
 * 1) Quadrinho da fonte jon (kind='comics', id 'jon:...') não é mangá:
 *    kind manda em isMangaRef, persiste no progresso e manda na seção
 *    do Continuar lendo / limpar histórico. Entrada antiga sem kind
 *    cai no prefixo do id (jon antigo segue mangá — limitação conhecida).
 * 2) detectDeviceMetadata grava userAgent de rawUa (navigator quando
 *    chamado sem parâmetro, como buildDeviceSessionPayload faz),
 *    truncado em 150 — antes gravava sempre ''.
 * Helpers puros compilados via esbuild, como hq-frontend/device-sessions.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');

function loadModule(entry, virtualName) {
  const output = esbuild.buildSync({
    entryPoints: [path.join(root, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
  });
  const filename = path.join(root, 'tests', virtualName);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

/** Extrai isMangaRef/sectionOfId/sectionOfEntry da página e executa de verdade. */
function loadSectionHelpers() {
  const page = read('src/pages/ComicsPage.tsx');
  const argOf = { isMangaRef: 'ref', sectionOfId: 'id', sectionOfEntry: 'entry' };
  const code = Object.keys(argOf).map((name) => {
    const start = page.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} existe em ComicsPage`);
    const end = page.indexOf('\n}\n', start);
    assert.notEqual(end, -1, `${name} tem fechamento`);
    const body = page.slice(start, end + 2);
    // Só a assinatura tem tipos TS; o corpo é JS puro.
    return body.replace(/^function \w+\([^\n]*\{/, `function ${name}(${argOf[name]}) {`);
  }).join('\n');
  return new Function(`${code}\nreturn { isMangaRef, sectionOfId, sectionOfEntry };`)();
}

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('isMangaRef: kind comics da fonte jon não é mangá (kind manda)', () => {
  const { isMangaRef, sectionOfId } = loadSectionHelpers();
  assert.equal(isMangaRef({ id: 'jon:123', provider: 'jon', kind: 'comics' }), false);
  assert.equal(isMangaRef({ id: 'jon:123', kind: 'comics' }), false);
  assert.equal(isMangaRef({ id: 'jon:123', provider: 'jon', kind: 'manga' }), true);
  // Sem kind, o prefixo continua valendo (legado).
  assert.equal(isMangaRef({ id: 'jon:123', provider: 'jon' }), true);
  assert.equal(isMangaRef({ id: 'manga:abc' }), true);
  assert.equal(isMangaRef({ id: 42, provider: 'hqnow', kind: 'comics' }), false);
  assert.equal(isMangaRef(null), false);
  assert.equal(sectionOfId('jon:123'), 'manga', 'sectionOfId sem kind segue pelo prefixo');
});

test('progresso: kind comics do jon fica em Quadrinhos e limpar Mangás não apaga', () => {
  const progress = loadModule('src/services/hqProgress.ts', 'virtual-hq-progress-auditoria.cjs');
  const { sectionOfEntry } = loadSectionHelpers();
  const storage = fakeStorage();
  const entry = {
    seriesId: 'jon:123', kind: 'comics', seriesName: 'HQ do Jon',
    chapterId: 'jon:123:1', chapterName: 'Capítulo 1',
    page: 3, pageCount: 20, updatedAt: 100, completed: false,
  };
  progress.upsertHqProgress(storage, 'u', 'p', entry);
  const saved = progress.readHqProgress(storage, 'u', 'p')['jon:123'];
  assert.equal(saved.kind, 'comics', 'kind persiste no storage');
  assert.equal(sectionOfEntry(saved), 'comics');

  const store = progress.readHqProgress(storage, 'u', 'p');
  const inSection = (section) =>
    progress.listHqContinueReading(store).filter((e) => sectionOfEntry(e) === section);
  assert.deepEqual(inSection('comics').map((e) => e.seriesId), ['jon:123']);
  assert.deepEqual(inSection('manga'), [], 'não aparece no Continuar lendo de Mangás');

  const afterClearManga = progress.clearHqProgress(
    storage, 'u', 'p', (e) => sectionOfEntry(e) === 'manga',
  );
  assert.ok(afterClearManga['jon:123'], 'limpar histórico de Mangás não apaga quadrinho jon');

  const afterClearComics = progress.clearHqProgress(
    storage, 'u', 'p', (e) => sectionOfEntry(e) === 'comics',
  );
  assert.deepEqual(afterClearComics, {}, 'limpar Quadrinhos apaga o quadrinho jon');
});

test('progresso: upsert sem kind preserva kind antigo; kind inválido é descartado', () => {
  const progress = loadModule('src/services/hqProgress.ts', 'virtual-hq-progress-auditoria.cjs');
  const storage = fakeStorage();
  const base = {
    seriesId: 'jon:9', seriesName: 'HQ', chapterId: 'c1', chapterName: 'C1',
    page: 1, pageCount: 10, updatedAt: 10, completed: false,
  };
  progress.upsertHqProgress(storage, 'u', 'p', { ...base, kind: 'comics' });
  progress.upsertHqProgress(storage, 'u', 'p', { ...base, page: 2, updatedAt: 20 });
  assert.equal(
    progress.readHqProgress(storage, 'u', 'p')['jon:9'].kind,
    'comics',
    'gravação nova sem kind não apaga a seção conhecida',
  );

  storage.setItem(
    progress.hqProgressStorageKey('u', 'p'),
    JSON.stringify({ 'jon:9': { ...base, kind: 'livro' } }),
  );
  assert.equal(
    progress.readHqProgress(storage, 'u', 'p')['jon:9'].kind,
    undefined,
    'kind fora de comics|manga não é preservado',
  );
});

test('progresso: entrada antiga sem kind usa o prefixo (jon antigo segue mangá)', () => {
  const progress = loadModule('src/services/hqProgress.ts', 'virtual-hq-progress-auditoria.cjs');
  const { sectionOfEntry } = loadSectionHelpers();
  const storage = fakeStorage();
  storage.setItem(
    progress.hqProgressStorageKey('u', 'p'),
    JSON.stringify({
      'jon:velho': {
        seriesId: 'jon:velho', seriesName: 'Antiga', chapterId: 'c1', chapterName: 'C1',
        page: 1, pageCount: 10, updatedAt: 10, completed: false,
      },
      77: {
        seriesId: '77', seriesName: 'HQ Now', chapterId: 'c2', chapterName: 'C2',
        page: 1, pageCount: 10, updatedAt: 20, completed: false,
      },
    }),
  );
  const store = progress.readHqProgress(storage, 'u', 'p');
  assert.equal(store['jon:velho'].kind, undefined);
  assert.equal(sectionOfEntry(store['jon:velho']), 'manga', 'fallback por prefixo');
  assert.equal(sectionOfEntry(store['77']), 'comics');
  const after = progress.clearHqProgress(storage, 'u', 'p', (e) => sectionOfEntry(e) === 'manga');
  assert.deepEqual(Object.keys(after), ['77'], 'limpar Mangás só tira a entrada antiga jon');
});

test('contrato: saveReaderProgress grava kind e filtros usam sectionOfEntry', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /if \(ref\.kind === "comics"\) return false;/, 'kind comics retorna false imediato');
  assert.match(
    page,
    /kind: chapter\.kind \?\? reader\.kind \?\? \(isMangaRef\(\{ id: chapter\.seriesId \?\? undefined, provider: chapter\.provider, kind: chapter\.kind \}\) \? "manga" : "comics"\)/,
    'progresso grava kind do ticket, depois o da sessão, só então o prefixo',
  );
  // Sessão captura o kind conhecido ao abrir: ticket Jon sem kind
  // aberto da seção Quadrinhos não persiste como mangá pelo prefixo.
  assert.match(page, /const resolvedKind = data\.chapter\.kind \?\? fallback\?\.kind/);
  assert.match(page, /kind: chapter\.kind \?\? selectedSeries\.kind/);
  assert.match(page, /kind: entry\.kind/);
  assert.match(page, /kind: reader\.kind \}\)/);
  const uses = page.match(/sectionOfEntry\(entry\) === section/g) || [];
  assert.equal(uses.length, 2, 'Continuar lendo e limpar histórico filtram por sectionOfEntry');
  assert.doesNotMatch(page, /sectionOfId\(entry\.seriesId\) === section/, 'nenhum filtro por id cru sobrou');
});

test('detectDeviceMetadata: userAgent = rawUa truncado em 150, inclusive sem parâmetro', () => {
  const { detectDeviceMetadata } = loadModule(
    'src/services/deviceSessionService.ts',
    'virtual-device-session-auditoria.cjs',
  );
  const longUa = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 ${'x'.repeat(200)}`;
  const explicit = detectDeviceMetadata(longUa);
  assert.equal(explicit.userAgent, longUa.slice(0, 150));
  assert.equal(explicit.userAgent.length, 150);

  // Sem parâmetro é como buildDeviceSessionPayload chama: vale navigator.userAgent.
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const navUa = `Mozilla/5.0 (Linux; Android 14; SM-S918B) Chrome/120.0 Mobile ${'y'.repeat(200)}`;
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: navUa },
    configurable: true,
  });
  try {
    const fromNavigator = detectDeviceMetadata();
    assert.equal(fromNavigator.userAgent, navUa.slice(0, 150), 'sem parâmetro não grava vazio');
    assert.equal(fromNavigator.type, 'mobile');
  } finally {
    if (original) Object.defineProperty(globalThis, 'navigator', original);
    else delete globalThis.navigator;
  }

  const source = read('src/services/deviceSessionService.ts');
  assert.doesNotMatch(source, /\(uaString \|\| ""\)\.slice\(0, 150\)/, 'nenhum return usa uaString cru');
  assert.equal((source.match(/userAgent: rawUa\.slice\(0, 150\)/g) || []).length, 6, 'todos os returns usam rawUa');
});
