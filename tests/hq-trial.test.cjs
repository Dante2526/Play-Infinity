/**
 * Testes do trial HQ de 30 min (hqTrial + rotas /api/hq/trial/* e
 * ticket). Sem rede/Firestore real: db fake com transação serializada,
 * token fake injetado.
 * Cobertura: matriz pura da decisão (Plus/vitalício direto, teste
 * geral no mesmo relógio sem consumir janela, cliente existente
 * base/legado/expirado com janela única, pessoa nova sem ativar nada
 * por HQ, teste só-geral expirado sem janela separada, janela usada
 * sem renovação, trial desligado pelo admin), ativação idempotente
 * em transação (simultânea inclusive), doc legado `users`, ticket
 * capado em min(6h, fim da janela), capítulo indisponível não
 * queimando a janela e status sem ativar.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');
const express = require('express');

const root = path.resolve(__dirname, '..');
const nativeFetch = global.fetch;
let api;

const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const now = Date.now();

before(async () => {
  const out = await esbuild.build({
    stdin: {
      contents: [
        "export { decideHqAccess, hasPaidHistory, authorizeHqRead, HQ_TRIAL_DURATION_MS } from './server/services/hqTrial';",
        "export { createHqRouter } from './server/routes/hqRoutes';",
        "export { createHqNowService, HqUnavailableError } from './server/services/hqNow';",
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
        b.onResolve({ filter: /firebaseAdmin$/ }, a => ({ path: a.path, namespace: 'stub-firebase' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-firebase' }, () => ({
          contents: 'export const getAdminDb = () => null;',
          loader: 'js',
        }));
        b.onResolve({ filter: /requireAdminAuth$/ }, a => ({ path: a.path, namespace: 'stub-auth' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-auth' }, () => ({
          contents: 'export const verifyFirebaseUserToken = async () => null;',
          loader: 'js',
        }));
      },
    }],
  });
  const m = new Module(path.join(root, 'tests/virtual-hq-trial.cjs'), module);
  m.filename = path.join(root, 'tests/virtual-hq-trial.cjs');
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;
});

// ---------- decisão pura ----------

const decide = (data, opts = {}) => api.decideHqAccess(data, { now, ...opts });

test('decisão: Plus ativo e vitalício leem direto, sem janela', () => {
  const plus = decide({ plano: 'plus', assinatura: 'ATIVA', dataExpiracao: iso(now + 30 * 24 * 60 * MIN) });
  assert.deepEqual(plus, { kind: 'plus', allowed: true, canActivate: false, accessUntil: null });
  const vitalicio = decide({ tipoAcesso: 'vitalicio', assinatura: 'INATIVA' });
  assert.equal(vitalicio.kind, 'vitalicio');
  assert.equal(vitalicio.allowed, true);
  // Admin só com e-mail verificado; sem doc idem.
  assert.equal(decide({}, { email: 'naylanmoreira350@gmail.com', emailVerified: true }).kind, 'vitalicio');
  assert.equal(decide(null, { email: 'naylanmoreira350@gmail.com', emailVerified: true }).kind, 'vitalicio');
  assert.notEqual(decide({}, { email: 'naylanmoreira350@gmail.com', emailVerified: false }).kind, 'vitalicio');
  assert.equal(decide(null).kind, 'no-doc');
});

test('decisão: teste geral ativo lê no mesmo relógio, sem consumir janela HQ', () => {
  const until = now + 12 * MIN;
  for (const field of ['trialUntil', 'testarAte', 'testarAteEm', 'testeExpiracao']) {
    const d = decide({ assinatura: 'INATIVA', tipoAcesso: 'mensal', [field]: iso(until) });
    assert.equal(d.kind, 'general-trial', field);
    assert.equal(d.allowed, true, field);
    assert.equal(d.canActivate, false, field);
    assert.equal(d.accessUntil, until, field);
  }
  // Cliente existente em teste geral também usa o relógio geral primeiro.
  const base = decide({ plano: 'standard', assinatura: 'ATIVA', dataExpiracao: iso(now + 10 * 24 * 60 * MIN), trialUntil: iso(until) });
  assert.equal(base.kind, 'general-trial');
  // Plano curto do admin vigente: acesso temporário até o vencimento.
  const curto = decide({ assinatura: 'ATIVA', tipoAcesso: '7dias', dataExpiracao: iso(now + 2 * 24 * 60 * MIN), criadoPorAdmin: true });
  assert.equal(curto.kind, 'general-trial');
  assert.equal(curto.accessUntil, now + 2 * 24 * 60 * MIN);
});

test('decisão: cliente existente base/legado/expirado pode ativar a janela única', () => {
  const casos = {
    'base ativo': { plano: 'standard', assinatura: 'ATIVA', dataExpiracao: iso(now + 10 * 24 * 60 * MIN) },
    'legado ativo sem plano': { assinatura: 'ATIVA', dataExpiracao: iso(now + 10 * 24 * 60 * MIN), valorMensalidade: 9.9 },
    'base expirado': { plano: 'standard', assinatura: 'EXPIRADA', dataExpiracao: iso(now - 24 * 60 * MIN) },
    'ativa mas vencida': { assinatura: 'ATIVA', dataExpiracao: iso(now - MIN) },
    'plus expirado': { plano: 'plus', assinatura: 'EXPIRADA', dataExpiracao: iso(now - 24 * 60 * MIN) },
    'inativa com pagamento Asaas': { assinatura: 'INATIVA', asaasPaymentId: 'pay_1', plano: 'standard' },
    'teste curto antigo mas pagou depois': { tipoAcesso: 'teste', assinatura: 'EXPIRADA', plano: 'standard', firstSubscribedAt: iso(now - 90 * 24 * 60 * MIN) },
  };
  for (const [nome, data] of Object.entries(casos)) {
    const d = decide(data);
    assert.equal(d.kind, 'hq-trial-available', nome);
    assert.equal(d.canActivate, true, nome);
    assert.equal(d.allowed, false, nome);
  }
});

test('decisão: pessoa nova não ativa nada por HQ; só-teste expirado não ganha janela separada', () => {
  const novo = decide({ assinatura: 'INATIVA', tipoAcesso: 'mensal', valorMensalidade: 12.99, criadoEm: iso(now) });
  assert.equal(novo.kind, 'general-trial-available');
  assert.equal(novo.canActivate, false);
  assert.equal(novo.allowed, false);

  const soTeste = decide({ assinatura: 'INATIVA', tipoAcesso: 'mensal', trialUntil: iso(now - MIN), trialUsado: true });
  assert.equal(soTeste.kind, 'trial-exhausted');
  assert.equal(soTeste.canActivate, false);

  const curtoExpirado = decide({ assinatura: 'ATIVA', tipoAcesso: '7dias', dataExpiracao: iso(now - MIN), criadoPorAdmin: true, dataPagamento: iso(now - 7 * 24 * 60 * MIN) });
  assert.equal(curtoExpirado.canActivate, false, 'plano curto do admin não é cliente pagante');
});

test('decisão: janela HQ vigente lê até o fim; usada/vencida nunca renova', () => {
  const until = now + 5 * MIN;
  const vigente = decide({ plano: 'standard', assinatura: 'ATIVA', hqTrialUntil: iso(until), hqTrialUsedAt: iso(until - 30 * MIN) });
  assert.deepEqual(vigente, { kind: 'hq-trial', allowed: true, canActivate: false, accessUntil: until });

  const vencida = decide({ plano: 'standard', assinatura: 'ATIVA', hqTrialUntil: iso(now - MIN), hqTrialUsedAt: iso(now - 31 * MIN) });
  assert.equal(vencida.kind, 'hq-trial-used');
  assert.equal(vencida.canActivate, false);
  assert.equal(vencida.allowed, false);

  const soUsedAt = decide({ plano: 'standard', assinatura: 'ATIVA', hqTrialUsedAt: iso(now - 60 * MIN) });
  assert.equal(soUsedAt.kind, 'hq-trial-used', 'hqTrialUsedAt sozinho já marca uso');
});

test('decisão: trial desligado pelo admin barra teste, Plus/vitalício intactos', () => {
  const off = { trialEnabled: false };
  assert.equal(decide({ plano: 'standard', assinatura: 'ATIVA' }, off).kind, 'trial-disabled');
  assert.equal(decide({ trialUntil: iso(now + 10 * MIN) }, off).kind, 'trial-disabled');
  assert.equal(decide({ plano: 'standard', hqTrialUntil: iso(now + 10 * MIN) }, off).kind, 'trial-disabled');
  assert.equal(decide({ plano: 'plus', assinatura: 'ATIVA', dataExpiracao: iso(now + 24 * 60 * MIN) }, off).kind, 'plus');
  assert.equal(decide({ tipoAcesso: 'vitalicio' }, off).kind, 'vitalicio');
});

// ---------- authorize + transação ----------

function fakeDb(docs) {
  // docs: { usuarios: {uid: data}, users: {uid: data} }
  const store = { usuarios: { ...(docs.usuarios || {}) }, users: { ...(docs.users || {}) } };
  const writes = [];
  let txChain = Promise.resolve();
  const refFor = (collection, uid) => ({
    collection,
    uid,
    get: async () => ({ exists: uid in store[collection], data: () => store[collection][uid] }),
  });
  return {
    store,
    writes,
    collection: (name) => ({ doc: (uid) => refFor(name, uid) }),
    runTransaction: (fn) => {
      // Serializa como o Firestore: a segunda transação relê o doc já gravado.
      const run = txChain.then(() =>
        fn({
          get: async (ref) => ref.get(),
          set: (ref, fields) => {
            writes.push({ collection: ref.collection, uid: ref.uid, fields });
            store[ref.collection][ref.uid] = { ...(store[ref.collection][ref.uid] || {}), ...fields };
          },
        }),
      );
      txChain = run.catch(() => {});
      return run;
    },
  };
}

const reqWith = (uid) => ({
  header: (name) => (String(name).toLowerCase() === 'authorization' && uid ? `Bearer token-${uid}` : ''),
});
const depsFor = (db, at = now) => ({
  db,
  now: () => at,
  verifyToken: async (token) => {
    const uid = String(token).replace('Bearer ', '').replace('token-', '');
    return uid ? { uid, email: `${uid}@exemplo.com`, emailVerified: true } : null;
  },
});

test('authorize: peek não grava; activate grava janela única idempotente (simultâneo inclusive)', async () => {
  const db = fakeDb({ usuarios: { base1: { plano: 'standard', assinatura: 'ATIVA', dataExpiracao: iso(now + 10 * 24 * 60 * MIN) } } });
  const deps = depsFor(db);

  const peek = await api.authorizeHqRead(reqWith('base1'), { mode: 'peek' }, deps);
  assert.equal(peek.ok, false);
  assert.equal(peek.kind, 'hq-trial-available');
  assert.equal(peek.canActivate, true);
  assert.equal(db.writes.length, 0, 'peek nunca ativa');

  const [a, b] = await Promise.all([
    api.authorizeHqRead(reqWith('base1'), { mode: 'activate' }, deps),
    api.authorizeHqRead(reqWith('base1'), { mode: 'activate' }, deps),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.accessUntil, now + api.HQ_TRIAL_DURATION_MS);
  assert.equal(b.accessUntil, a.accessUntil, 'segunda chamada devolve a MESMA janela');
  assert.equal([a, b].filter((r) => r.activatedNow).length, 1, 'só uma ativação de verdade');
  assert.equal(db.writes.length, 1, 'uma gravação só');
  assert.equal(db.store.usuarios.base1.hqTrialUntil, iso(now + 30 * MIN));
  assert.equal(db.store.usuarios.base1.hqTrialUsedAt, iso(now));

  // Depois de vencer, activate não renova.
  const later = await api.authorizeHqRead(reqWith('base1'), { mode: 'activate' }, depsFor(db, now + 31 * MIN));
  assert.equal(later.ok, false);
  assert.equal(later.kind, 'hq-trial-used');
  assert.equal(later.code, 'PLUS_REQUIRED');
  assert.equal(db.writes.length, 1, 'sem renovação');
});

test('authorize: teste geral e pessoa nova não gravam janela; legado users grava no doc legado', async () => {
  const db = fakeDb({
    usuarios: {
      novo1: { assinatura: 'INATIVA', tipoAcesso: 'mensal' },
      teste1: { assinatura: 'INATIVA', trialUntil: iso(now + 9 * MIN) },
    },
    users: {
      legado1: { assinatura: 'EXPIRADA', dataExpiracao: iso(now - 24 * 60 * MIN) },
    },
  });
  const deps = depsFor(db);

  const novo = await api.authorizeHqRead(reqWith('novo1'), { mode: 'activate' }, deps);
  assert.equal(novo.ok, false);
  assert.equal(novo.code, 'HQ_GENERAL_TRIAL_AVAILABLE');
  assert.equal(db.writes.length, 0, 'HQ não ativa nada pra pessoa nova');

  const teste = await api.authorizeHqRead(reqWith('teste1'), { mode: 'activate' }, deps);
  assert.equal(teste.ok, true);
  assert.equal(teste.kind, 'general-trial');
  assert.equal(teste.accessUntil, now + 9 * MIN);
  assert.equal(db.writes.length, 0, 'teste geral não consome janela HQ');

  const legado = await api.authorizeHqRead(reqWith('legado1'), { mode: 'activate' }, deps);
  assert.equal(legado.ok, true);
  assert.equal(legado.activatedNow, true);
  assert.equal(db.writes[0].collection, 'users', 'janela no doc legado que o cliente lê');
});

test('authorize: sem token 401, db fora 503, sem doc 403', async () => {
  const db = fakeDb({ usuarios: {} });
  const semToken = await api.authorizeHqRead(reqWith(null), { mode: 'peek' }, depsFor(db));
  assert.equal(semToken.status, 401);
  const semDoc = await api.authorizeHqRead(reqWith('orfao'), { mode: 'activate' }, depsFor(db));
  assert.equal(semDoc.status, 403);
  assert.equal(semDoc.kind, 'no-doc');
  const quebrado = { collection: () => { throw new Error('firestore fora'); } };
  // uid nunca provado neste processo: sem doc bom, db fora = 503.
  const fora = await api.authorizeHqRead(reqWith('sem-prova1'), { mode: 'peek' }, depsFor(quebrado));
  assert.equal(fora.status, 503);
  assert.equal(fora.code, 'HQ_AUTH_UNAVAILABLE');
});

test('authorize: quota não trava admin verificado nem acesso já provado (igual download)', async () => {
  const quota = { collection: () => { throw new Error('8 RESOURCE_EXHAUSTED: Quota exceeded.'); } };
  const adminDeps = (at = now, emailVerified = true) => ({
    db: quota,
    now: () => at,
    verifyToken: async () => ({ uid: 'dono1', email: 'naylanmoreira350@gmail.com', emailVerified }),
  });
  // Admin verificado decide sem ler o Firestore, peek e activate.
  for (const mode of ['peek', 'activate']) {
    const dono = await api.authorizeHqRead(reqWith('dono1'), { mode }, adminDeps());
    assert.equal(dono.ok, true, `admin verificado lê com quota estourada (${mode})`);
    assert.equal(dono.kind, 'vitalicio');
  }
  // Admin NÃO verificado não ganha atalho: cai na leitura e no 503.
  const naoVerificado = await api.authorizeHqRead(reqWith('dono1'), { mode: 'peek' }, adminDeps(now, false));
  assert.equal(naoVerificado.status, 503);

  // Plus já provado neste processo: leitura seguinte sob quota usa o
  // último doc bom mesmo passado o TTL fresco, sem reler no backoff.
  const db = fakeDb({ usuarios: { plus1: { plano: 'plus', assinatura: 'ATIVA', dataExpiracao: iso(now + 30 * 24 * 60 * MIN) } } });
  const provado = await api.authorizeHqRead(reqWith('plus1'), { mode: 'peek' }, depsFor(db));
  assert.equal(provado.ok, true);
  assert.equal(provado.kind, 'plus');
  const sobQuota = await api.authorizeHqRead(reqWith('plus1'), { mode: 'peek' }, depsFor(quota, now + 10 * MIN));
  assert.equal(sobQuota.ok, true, 'Plus provado não trava na quota');
  assert.equal(sobQuota.kind, 'plus');
  const noBackoff = await api.authorizeHqRead(reqWith('plus1'), { mode: 'activate' }, depsFor(quota, now + 11 * MIN));
  assert.equal(noBackoff.ok, true, 'backoff serve o provado sem martelar o Firestore');

  // Janela HQ vigente provada idem; vencida no doc bom não libera.
  const dbJanela = fakeDb({ usuarios: { janela1: { plano: 'standard', assinatura: 'ATIVA', hqTrialUntil: iso(now + 20 * MIN), hqTrialUsedAt: iso(now - 10 * MIN) } } });
  assert.equal((await api.authorizeHqRead(reqWith('janela1'), { mode: 'peek' }, depsFor(dbJanela))).ok, true);
  const janelaQuota = await api.authorizeHqRead(reqWith('janela1'), { mode: 'peek' }, depsFor(quota, now + 10 * MIN));
  assert.equal(janelaQuota.ok, true);
  assert.equal(janelaQuota.accessUntil, now + 20 * MIN);
  const janelaVencida = await api.authorizeHqRead(reqWith('janela1'), { mode: 'peek' }, depsFor(quota, now + 21 * MIN));
  assert.equal(janelaVencida.ok, false, 'janela vencida não libera pelo cache');
  assert.equal(janelaVencida.status, 503);

  // Só elegível a ativar (sem acesso provado): quota = 503 honesto,
  // nunca ativa janela sem gravar (repetiria a cada pedido).
  const dbBase = fakeDb({ usuarios: { basequota1: { plano: 'standard', assinatura: 'ATIVA', dataExpiracao: iso(now + 10 * 24 * 60 * MIN) } } });
  const elegivel = await api.authorizeHqRead(reqWith('basequota1'), { mode: 'peek' }, depsFor(dbBase));
  assert.equal(elegivel.canActivate, true);
  const ativarQuota = await api.authorizeHqRead(reqWith('basequota1'), { mode: 'activate' }, depsFor(quota, now + 10 * MIN));
  assert.equal(ativarQuota.ok, false);
  assert.equal(ativarQuota.status, 503);
  assert.equal(dbBase.writes.length, 0, 'nenhuma janela gravada/ativada no escuro');
});

// ---------- rotas ----------

async function withHqServer(deps, fn) {
  const app = express();
  app.use(express.json());
  app.use(api.createHqRouter(deps));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    await fn('http://127.0.0.1:' + server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('rotas: status não ativa, activate ativa uma vez, trialEnabled do admin chega na decisão', async () => {
  // uid próprio: o cache de plano é estado do processo (base1 já provou janela acima)
  const db = fakeDb({ usuarios: { rota1: { plano: 'standard', assinatura: 'ATIVA' } } });
  const seenTrialEnabled = [];
  const authorizeHq = (req, opts) => {
    seenTrialEnabled.push(opts.trialEnabled);
    return api.authorizeHqRead(req, opts, depsFor(db));
  };
  const service = { getChapter: async () => { throw new Error('não devia buscar capítulo'); } };
  await withHqServer({ service, authorizeHq, getSettings: async () => ({ enabled: true, trialEnabled: true }) }, async (base) => {
    const headers = { authorization: 'Bearer token-rota1' };
    const status = await (await nativeFetch(base + '/api/hq/trial/status', { headers })).json();
    assert.equal(status.kind, 'hq-trial-available');
    assert.equal(status.canActivate, true);
    assert.equal(db.writes.length, 0, 'status nunca ativa');

    const act = await (await nativeFetch(base + '/api/hq/trial/activate', { method: 'POST', headers })).json();
    assert.equal(act.kind, 'hq-trial');
    assert.equal(act.activatedNow, true);
    assert.equal(act.accessUntil, now + 30 * MIN);

    const again = await (await nativeFetch(base + '/api/hq/trial/activate', { method: 'POST', headers })).json();
    assert.equal(again.activatedNow, false);
    assert.equal(again.accessUntil, act.accessUntil);
    assert.equal(db.writes.length, 1);

    const semAuth = await nativeFetch(base + '/api/hq/trial/status');
    assert.equal(semAuth.status, 401);
  });
  assert.ok(seenTrialEnabled.every((v) => v === true));

  // Admin desligou o teste: status diz trial-disabled, sem ativar.
  const db2 = fakeDb({ usuarios: { rota2: { plano: 'standard', assinatura: 'ATIVA' } } });
  await withHqServer({
    service,
    authorizeHq: (req, opts) => api.authorizeHqRead(req, opts, depsFor(db2)),
    getSettings: async () => ({ enabled: true, trialEnabled: false }),
  }, async (base) => {
    const headers = { authorization: 'Bearer token-rota2' };
    const status = await (await nativeFetch(base + '/api/hq/trial/status', { headers })).json();
    assert.equal(status.trialEnabled, false);
    assert.equal(status.kind, 'trial-disabled');
    const act = await (await nativeFetch(base + '/api/hq/trial/activate', { method: 'POST', headers })).json();
    assert.equal(act.kind, 'trial-disabled');
    assert.equal(db2.writes.length, 0);
  });
});

test('rotas: ticket ativa só com capítulo confirmado e expira no fim da janela', async () => {
  const db = fakeDb({ usuarios: { rota3: { plano: 'standard', assinatura: 'ATIVA' } } });
  const authorizeHq = (req, opts) => api.authorizeHqRead(req, opts, depsFor(db));
  let chapterOk = false;
  const issued = [];
  const service = {
    getChapter: async (id) => {
      if (!chapterOk) throw new api.HqUnavailableError('Capítulo indisponível.');
      return {
        id, name: 'Cap 1', number: 1, seriesId: 10, seriesName: 'Série',
        pictures: ['a', 'b'], previousChapterId: null, nextChapterId: null,
      };
    },
    issueTicket: (uid, chapterId, accessUntil) => {
      issued.push({ uid, chapterId, accessUntil });
      return { ticket: 'ticket-fake', expiresAt: accessUntil };
    },
  };
  await withHqServer({ service, authorizeHq, getSettings: async () => ({ enabled: true }) }, async (base) => {
    const headers = { authorization: 'Bearer token-rota3' };
    const falho = await nativeFetch(base + '/api/hq/chapter/100/ticket', { method: 'POST', headers });
    assert.equal(falho.status, 404);
    assert.equal(db.writes.length, 0, 'capítulo indisponível não queima a janela');

    chapterOk = true;
    const okRes = await nativeFetch(base + '/api/hq/chapter/100/ticket', { method: 'POST', headers });
    const ok = await okRes.json();
    assert.equal(okRes.status, 200);
    assert.equal(ok.access.kind, 'hq-trial');
    assert.equal(ok.access.activatedNow, true);
    assert.equal(ok.access.accessUntil, now + 30 * MIN);
    assert.equal(ok.expiresAt, now + 30 * MIN, 'ticket expira no fim da janela');
    assert.equal(issued[0].accessUntil, now + 30 * MIN);
    assert.equal(db.writes.length, 1);
  });
});

test('ticket do hqNow: min(6h, fim da janela); sem janela mantém 6h', () => {
  const service = api.createHqNowService({ fetchFn: async () => { throw new Error('sem rede'); } });
  const antes = Date.now();
  const comJanela = service.issueTicket('u1', 100, antes + 10 * MIN);
  assert.equal(comJanela.expiresAt, antes + 10 * MIN);
  const semJanela = service.issueTicket('u1', 100, null);
  assert.ok(semJanela.expiresAt >= antes + 6 * 60 * MIN - 1000);
  assert.ok(semJanela.expiresAt <= Date.now() + 6 * 60 * MIN + 1000);
  const janelaLonga = service.issueTicket('u1', 100, antes + 48 * 60 * MIN);
  assert.ok(janelaLonga.expiresAt <= Date.now() + 6 * 60 * MIN + 1000, 'janela longa não estende além de 6h');
  assert.ok(service.verifyTicket(comJanela.ticket, 100), 'ticket da janela verifica');
});
