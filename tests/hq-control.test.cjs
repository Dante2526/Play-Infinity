/**
 * Testes do controle admin HQ Now (hqSettings + gate nas rotas /api/hq
 * + payload /api/admin/hq-control). Sem rede/Firestore real: db fake
 * injetado, fetch fake, cache em tmp.
 * Cobertura: validação de domínio (anti-SSRF), fail-open (sem doc /
 * sem credencial / erro / timeout), cache curto + último valor
 * conhecido, toggle/domínios gravando e aplicando env, limpar cache
 * (disco+metadados), status sem probe quando desligado e 503
 * HQ_DISABLED em TODA rota /api/hq com serviço intocado.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const nativeFetch = global.fetch;
let api;
const tmpDirs = [];

function makeTmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-control-test-'));
  tmpDirs.push(dir);
  return dir;
}

function fakeDb(initialDoc, opts = {}) {
  let doc = initialDoc;
  const calls = { get: 0, set: [] };
  return {
    calls,
    getDoc: () => doc,
    collection: () => ({
      doc: () => ({
        get: async () => {
          calls.get++;
          if (opts.getError) throw new Error(opts.getError);
          if (opts.getHang) return new Promise(() => {});
          return { exists: doc != null, data: () => doc };
        },
        set: async (fields, options) => {
          calls.set.push({ fields, options });
          if (opts.setError) throw new Error(opts.setError);
          doc = { ...(doc || {}), ...fields };
        },
      }),
    }),
  };
}

function makeSettings(db, overrides = {}) {
  const applied = [];
  const cleared = { count: 0 };
  const service = api.createHqSettingsService({
    dbProvider: () => db,
    cacheDir: makeTmpDir(),
    applyEnv: (siteUrl, graphqlUrl) => applied.push({ siteUrl, graphqlUrl }),
    clearMetadataCaches: () => {
      cleared.count++;
      return { metadataEntries: 3, coverEntries: 2 };
    },
    metadataStats: () => ({ metadataEntries: 3, coverEntries: 2, inflight: 0 }),
    ...overrides,
  });
  return { service, applied, cleared };
}

before(async () => {
  const out = await esbuild.build({
    stdin: {
      contents: [
        "export { createHqRouter } from './server/routes/hqRoutes';",
        "export { createHqNowService } from './server/services/hqNow';",
        "export { createHqSettingsService, validateHqDomainUrl, buildHqControlStatus, applyHqControlUpdate, HqControlError } from './server/services/hqSettings';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false,
    plugins: [{
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /hqTrial$/ }, a => ({ path: a.path, namespace: 'stub-hq-trial' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-hq-trial' }, () => ({
          contents: 'export const authorizeHqRead = async () => ({ ok: true, uid: "admin-1", kind: "vitalicio", accessUntil: null, activatedNow: false, canActivate: false });',
          loader: 'js',
        }));
        b.onResolve({ filter: /firebaseAdmin$/ }, a => ({ path: a.path, namespace: 'stub-firebase' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-firebase' }, () => ({
          contents: 'export const getAdminDb = () => null;',
          loader: 'js',
        }));
      },
    }],
  });
  const m = new Module(path.join(root, 'tests/virtual-hq-control.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-hq-control.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;
});

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

test('validateHqDomainUrl: aceita domínio https e normaliza', () => {
  assert.deepEqual(api.validateHqDomainUrl('https://HQ-Now.com/', 'site'), { ok: true, value: 'https://hq-now.com' });
  assert.deepEqual(
    api.validateHqDomainUrl('https://admin.hq-now.com/graphql/', 'graphql'),
    { ok: true, value: 'https://admin.hq-now.com/graphql' },
  );
  assert.equal(api.validateHqDomainUrl('https://novo-dominio.com.br', 'site').ok, true);
});

test('validateHqDomainUrl: recusa SSRF/typo', () => {
  const bad = [
    ['http://hq-now.com', 'site'], // sem https
    ['https://user:pass@hq-now.com', 'site'], // credencial
    ['https://127.0.0.1', 'site'],
    ['https://192.168.0.10/graphql', 'graphql'],
    ['https://localhost', 'site'],
    ['https://foo.local', 'site'],
    ['https://foo.internal', 'site'],
    ['https://hq-now.com:8443', 'site'], // porta estranha
    ['https://play-infinity.stream', 'site'], // próprio domínio (loop)
    ['https://admin.play-infinity.stream/graphql', 'graphql'],
    ['https://hq-now.com/caminho', 'site'], // site é só origem
    ['https://admin.hq-now.com', 'graphql'], // graphql sem caminho
    ['https://hq-now.com?x=1', 'site'],
    ['https://admin.hq-now.com/graphql#frag', 'graphql'],
    ['hq-now.com', 'site'], // sem esquema
    ['https://sem-ponto', 'site'],
    ['', 'site'],
  ];
  for (const [raw, kind] of bad) {
    assert.equal(api.validateHqDomainUrl(raw, kind).ok, false, `${raw} (${kind}) deveria ser recusado`);
  }
});

test('fail-open: sem db, doc ausente, erro e timeout = ligado nos padrões', async () => {
  for (const db of [null, fakeDb(null), fakeDb(null, { getError: 'firestore fora' })]) {
    const { service } = makeSettings(db);
    const s = await service.getSettings();
    assert.equal(s.enabled, true);
    assert.equal(s.effectiveSiteUrl, 'https://hq-now.com');
    assert.equal(s.effectiveGraphqlUrl, 'https://admin.hq-now.com/graphql');
    assert.equal(s.source, 'default');
  }
  const hanging = makeSettings(fakeDb(null, { getHang: true }), { readTimeoutMs: 30 });
  const s = await hanging.service.getSettings();
  assert.equal(s.enabled, true);
  assert.match(s.lastError, /timeout/);
});

test('doc salvo: enabled:false desliga, domínios valem, inválido é ignorado com aviso', async () => {
  const db = fakeDb({ enabled: false, siteUrl: 'https://novo.com', graphqlUrl: 'https://api.novo.com/graphql', updatedAt: '2026-12-24T00:00:00Z', updatedBy: 'admin@x' });
  const { service, applied } = makeSettings(db);
  const s = await service.getSettings();
  assert.equal(s.enabled, false);
  assert.equal(s.effectiveSiteUrl, 'https://novo.com');
  assert.equal(s.siteUrlSource, 'firestore');
  assert.equal(s.source, 'firestore');
  assert.deepEqual(applied, [{ siteUrl: 'https://novo.com', graphqlUrl: 'https://api.novo.com/graphql' }]);

  const bad = makeSettings(fakeDb({ enabled: 'sim', siteUrl: 'http://evil.com' }));
  const s2 = await bad.service.getSettings();
  assert.equal(s2.enabled, true, 'só false explícito desliga');
  assert.equal(s2.siteUrl, null);
  assert.equal(s2.effectiveSiteUrl, 'https://hq-now.com');
  assert.match(s2.lastError, /ignorado/);
});

test('cache curto: relê só após TTL; falha depois usa último valor conhecido', async () => {
  let nowMs = 1_000_000;
  const db = fakeDb({ enabled: false });
  const { service } = makeSettings(db, { now: () => nowMs, ttlMs: 15_000 });
  assert.equal((await service.getSettings()).enabled, false);
  assert.equal((await service.getSettings()).enabled, false);
  assert.equal(db.calls.get, 1, 'dentro do TTL não relê o Firestore');

  nowMs += 16_000;
  db.collection = () => ({ doc: () => ({ get: async () => { throw new Error('caiu'); } }) });
  const s = await service.getSettings();
  assert.equal(s.enabled, false, 'desligado continua desligado em falha transitória');
  assert.equal(s.source, 'last-known');
  assert.match(s.lastError, /caiu/);
});

test('quota estourada: mensagem clara, backoff sem reler, último valor manda', async () => {
  let nowMs = 2_000_000;
  const db = fakeDb({ enabled: false });
  const { service } = makeSettings(db, { now: () => nowMs, ttlMs: 60_000, errorBackoffMs: 300_000 });
  assert.equal((await service.getSettings()).enabled, false);
  nowMs += 61_000;
  let gets = 0;
  db.collection = () => ({ doc: () => ({ get: async () => { gets++; throw new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'); } }) });
  const s = await service.getSettings();
  assert.equal(s.enabled, false, 'desligado conhecido continua valendo na quota');
  assert.equal(s.source, 'last-known');
  assert.match(s.lastError, /Quota diária de leituras do Firestore estourada/);
  assert.doesNotMatch(s.lastError, /RESOURCE_EXHAUSTED/);
  nowMs += 120_000; // passou do TTL, dentro do backoff
  await service.getSettings();
  await service.getSettings();
  assert.equal(gets, 1, 'backoff: nenhuma nova leitura com a quota morta');
  nowMs += 181_000; // backoff vencido: tenta de novo
  await service.getSettings();
  assert.equal(gets, 2);

  // Sem leitura nenhuma: padrão fail-open, mesmo backoff.
  let now2 = 3_000_000;
  const db2 = fakeDb(null, { getError: '8 RESOURCE_EXHAUSTED: Quota exceeded.' });
  const fresh = makeSettings(db2, { now: () => now2, ttlMs: 60_000, errorBackoffMs: 300_000 });
  const s2 = await fresh.service.getSettings();
  assert.equal(s2.enabled, true);
  assert.equal(s2.source, 'default');
  now2 += 120_000;
  await fresh.service.getSettings();
  assert.equal(db2.calls.get, 1, 'sem valor bom também não martela');
});

test('updateSettings: grava merge com ator, aplica env e limpa metadados na troca de domínio', async () => {
  const db = fakeDb(null);
  const { service, applied, cleared } = makeSettings(db);
  await service.getSettings();
  const { snapshot, domainsChanged } = await service.updateSettings(
    { enabled: false, siteUrl: 'https://novo.com' },
    'admin@play-infinity.stream',
  );
  assert.equal(snapshot.enabled, false);
  assert.equal(domainsChanged, true);
  assert.equal(cleared.count, 1);
  assert.equal(db.calls.set.length, 1);
  assert.equal(db.calls.set[0].options.merge, true);
  assert.equal(db.calls.set[0].fields.enabled, false);
  assert.equal(db.calls.set[0].fields.siteUrl, 'https://novo.com');
  assert.equal(db.calls.set[0].fields.updatedBy, 'admin@play-infinity.stream');
  assert.deepEqual(applied.at(-1), { siteUrl: 'https://novo.com', graphqlUrl: null });

  // Restaurar padrão: null grava e env volta ao original.
  const back = await service.updateSettings({ siteUrl: null }, 'admin@play-infinity.stream');
  assert.equal(back.snapshot.effectiveSiteUrl, 'https://hq-now.com');
  assert.deepEqual(applied.at(-1), { siteUrl: null, graphqlUrl: null });
});

test('updateSettings sem Firestore ou com erro de escrita: 503 honesto, nada muda', async () => {
  const noDb = makeSettings(null);
  await assert.rejects(
    () => noDb.service.updateSettings({ enabled: false }, 'a@b'),
    err => err instanceof api.HqControlError && err.status === 503,
  );

  const failing = makeSettings(fakeDb({ enabled: true }, { setError: 'permission denied' }));
  await assert.rejects(
    () => failing.service.updateSettings({ enabled: false }, 'a@b'),
    err => err instanceof api.HqControlError && err.status === 503 && /Nada foi alterado/.test(err.message),
  );
  assert.equal((await failing.service.getSettings()).enabled, true);
});

test('applyEnv padrão: domínio salvo entra no process.env e null restaura o original', async () => {
  const prevSite = process.env.HQ_NOW_SITE_URL;
  const prevGraphql = process.env.HQ_NOW_GRAPHQL_URL;
  delete process.env.HQ_NOW_SITE_URL;
  delete process.env.HQ_NOW_GRAPHQL_URL;
  try {
    const db = fakeDb({ siteUrl: 'https://novo.com', graphqlUrl: 'https://api.novo.com/graphql' });
    const service = api.createHqSettingsService({
      dbProvider: () => db,
      cacheDir: makeTmpDir(),
      clearMetadataCaches: () => null,
      metadataStats: () => null,
    });
    await service.getSettings();
    assert.equal(process.env.HQ_NOW_SITE_URL, 'https://novo.com');
    assert.equal(process.env.HQ_NOW_GRAPHQL_URL, 'https://api.novo.com/graphql');
    await service.updateSettings({ siteUrl: null, graphqlUrl: null }, 'a@b');
    assert.equal(process.env.HQ_NOW_SITE_URL, undefined);
    assert.equal(process.env.HQ_NOW_GRAPHQL_URL, undefined);
  } finally {
    if (prevSite === undefined) delete process.env.HQ_NOW_SITE_URL; else process.env.HQ_NOW_SITE_URL = prevSite;
    if (prevGraphql === undefined) delete process.env.HQ_NOW_GRAPHQL_URL; else process.env.HQ_NOW_GRAPHQL_URL = prevGraphql;
  }
});

test('applyHqControlUpdate: valida corpo antes de gravar qualquer coisa', async () => {
  const db = fakeDb(null);
  const { service } = makeSettings(db);
  const invalid = [
    null, [], {}, { clearCache: false },
    { enabled: 'false' }, { clearCache: 'sim' },
    { siteUrl: 'http://evil.com' }, { graphqlUrl: 'https://api.novo.com' },
    { desconhecido: true }, { siteUrl: 42 },
  ];
  for (const body of invalid) {
    await assert.rejects(
      () => api.applyHqControlUpdate(service, body, 'a@b'),
      err => err instanceof api.HqControlError && err.status === 400,
      `corpo ${JSON.stringify(body)} deveria ser 400`,
    );
  }
  assert.equal(db.calls.set.length, 0, 'nenhuma gravação em corpo inválido');
});

test('applyHqControlUpdate: toggle + limpar cache; só cache não grava settings', async () => {
  const db = fakeDb(null);
  const { service } = makeSettings(db);
  const result = await api.applyHqControlUpdate(service, { enabled: false, clearCache: true }, 'a@b');
  assert.equal(result.enabled, false);
  assert.equal(result.actions.settingsSaved, true);
  assert.equal(result.actions.cacheCleared.metadataCleared, true);
  assert.equal(db.calls.set.length, 1);

  const onlyCache = await api.applyHqControlUpdate(service, { clearCache: true }, 'a@b');
  assert.equal(onlyCache.actions.settingsSaved, undefined);
  assert.equal(db.calls.set.length, 1, 'limpar cache sozinho não grava no Firestore');

  const reset = await api.applyHqControlUpdate(service, { siteUrl: '', graphqlUrl: null }, 'a@b');
  assert.equal(reset.siteUrl, null);
  assert.equal(reset.effectiveSiteUrl, 'https://hq-now.com');
});

test('buildHqControlStatus: desligado não sonda upstream; ligado sonda e traz cache', async () => {
  let probes = 0;
  const probe = async () => { probes++; return { status: 'ONLINE', latencyMs: 12 }; };

  const off = makeSettings(fakeDb({ enabled: false }));
  const offStatus = await api.buildHqControlStatus(off.service, probe);
  assert.equal(offStatus.enabled, false);
  assert.equal(offStatus.health, null);
  assert.equal(probes, 0);

  const on = makeSettings(fakeDb(null));
  const onStatus = await api.buildHqControlStatus(on.service, probe);
  assert.equal(onStatus.health.status, 'ONLINE');
  assert.equal(probes, 1);
  assert.equal(onStatus.cache.metadataEntries, 3);
  assert.equal(onStatus.cache.diskFiles, 0);
});

test('cache em disco: stats contam só arquivos do HQ e limpar preserva o resto', async () => {
  const dir = makeTmpDir();
  fs.writeFileSync(path.join(dir, 'aaa.bin'), Buffer.alloc(100));
  fs.writeFileSync(path.join(dir, 'aaa.json'), '{}');
  fs.writeFileSync(path.join(dir, 'bbb.bin.tmp'), Buffer.alloc(10));
  fs.writeFileSync(path.join(dir, 'nao-mexer.txt'), 'fica');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'ccc.bin'), Buffer.alloc(50));

  const { service } = makeSettings(fakeDb(null), { cacheDir: dir });
  const stats = await service.getCacheStats();
  assert.equal(stats.diskFiles, 3);
  assert.equal(stats.diskBytes, 112);

  const cleared = await service.clearCache();
  assert.equal(cleared.diskFilesRemoved, 3);
  assert.equal(cleared.diskBytesFreed, 112);
  assert.equal(fs.existsSync(path.join(dir, 'nao-mexer.txt')), true);
  assert.equal(fs.existsSync(path.join(dir, 'sub', 'ccc.bin')), true, 'sem recursão');
  assert.equal((await service.getCacheStats()).diskFiles, 0);
});

test('hqNow expõe stats/limpeza de metadados pro controle admin', async () => {
  const item = { id: 10, name: 'Batman', editoraId: 1, status: 'Em andamento', hqCover: 'https://static.hq-now.com/c/10.jpg' };
  const service = api.createHqNowService({
    cacheDir: makeTmpDir(),
    fetchFn: async () => new Response(
      JSON.stringify({ data: { getRecentlyUpdatedHqs: [item], getHqsByFilters: [item] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  });
  await service.getHome();
  const stats = service.getCacheStats();
  assert.ok(stats.metadataEntries >= 2);
  assert.equal(stats.coverEntries, 1);
  const cleared = service.clearMetadataCaches();
  assert.equal(cleared.metadataEntries, stats.metadataEntries);
  assert.deepEqual(service.getCacheStats(), { metadataEntries: 0, coverEntries: 0, inflight: 0 });
});

async function withHqServer(deps, fn) {
  const app = express();
  app.use(api.createHqRouter(deps));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    await fn(base);
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
  }
}

function countingService() {
  const calls = [];
  const stub = name => async () => { calls.push(name); throw new Error('não deveria chamar'); };
  return {
    calls,
    service: {
      getHome: async () => { calls.push('getHome'); return { recent: [], mostViewed: [], stale: false, degraded: false }; },
      getPublisher: stub('getPublisher'),
      search: stub('search'),
      getSeries: stub('getSeries'),
      getChapter: stub('getChapter'),
      issueTicket: () => { calls.push('issueTicket'); return { ticket: 'x', expiresAt: 0 }; },
      verifyTicket: () => { calls.push('verifyTicket'); return { uid: 'u', expiresAt: 0 }; },
      getPageImage: stub('getPageImage'),
      getCoverImage: stub('getCoverImage'),
      probeHealth: stub('probeHealth'),
    },
  };
}

test('rotas /api/hq: desligado = 503 HQ_DISABLED em tudo, serviço intocado', async () => {
  const { service, calls } = countingService();
  await withHqServer({ service, getSettings: async () => ({ enabled: false }) }, async base => {
    const routes = [
      ['GET', '/api/hq/home'],
      ['GET', '/api/hq/publisher/1'],
      ['GET', '/api/hq/search?q=batman'],
      ['GET', '/api/hq/series/10'],
      ['POST', '/api/hq/chapter/100/ticket'],
      ['GET', '/api/hq/page/100/1?ticket=abc'],
      ['GET', '/api/hq/cover/10'],
    ];
    for (const [method, route] of routes) {
      const res = await nativeFetch(base + route, { method });
      const body = await res.json();
      assert.equal(res.status, 503, `${method} ${route}`);
      assert.equal(body.code, 'HQ_DISABLED');
      assert.equal(body.success, false);
      assert.match(res.headers.get('cache-control') || '', /no-store/);
    }
  });
  assert.deepEqual(calls, [], 'upstream/serviço nunca é tocado com HQ desligado');
});

test('rotas /api/hq: ligado passa e erro ao ler config é fail-open', async () => {
  const on = countingService();
  await withHqServer({ service: on.service, getSettings: async () => ({ enabled: true }) }, async base => {
    const res = await nativeFetch(base + '/api/hq/home');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).success, true);
  });

  const broken = countingService();
  await withHqServer(
    { service: broken.service, getSettings: async () => { throw new Error('firestore fora'); } },
    async base => {
      const res = await nativeFetch(base + '/api/hq/home');
      assert.equal(res.status, 200, 'erro nosso não derruba quem pagou');
    },
  );
});

test('trialEnabled: padrão ligado, só false explícito desliga, toggle grava e status expõe', async () => {
  const semDoc = makeSettings(fakeDb(null));
  assert.equal((await semDoc.service.getSettings()).trialEnabled, true, 'sem doc = teste ligado');

  const db = fakeDb({ enabled: true, trialEnabled: false });
  const { service } = makeSettings(db);
  assert.equal((await service.getSettings()).trialEnabled, false, 'false salvo desliga');
  assert.equal((await service.getSettings()).enabled, true, 'HQ segue ligado sem teste');

  const status = await api.buildHqControlStatus(service);
  assert.equal(status.trialEnabled, false, 'status do painel expõe o teste');

  const ligado = await api.applyHqControlUpdate(service, { trialEnabled: true }, 'admin@exemplo.com');
  assert.equal(ligado.trialEnabled, true);
  assert.equal(db.getDoc().trialEnabled, true, 'toggle gravou no doc');
  assert.equal(db.getDoc().enabled, true, 'toggle do teste não mexe no liga/desliga do HQ');

  await assert.rejects(
    () => api.applyHqControlUpdate(service, { trialEnabled: 'sim' }, 'admin@exemplo.com'),
    (err) => err.code === 'HQ_CONTROL_INVALID',
    'trialEnabled não-boolean é recusado antes de gravar',
  );
});
