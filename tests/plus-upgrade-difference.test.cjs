const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const esbuild = require('esbuild');

// Upgrade Plus no meio do ciclo (decisão do dono 2026-12-16): período base
// vigente paga SÓ a diferença (R$ 4 base / R$ 7,10 legado), Plus só após
// pagamento confirmado, vencimento intacto, recorrência só sobe depois.
// Roteador HTTP real; só auth, Firestore e Asaas são substituídos —
// nenhuma cobrança real, nenhuma credencial.
const nativeFetch = global.fetch;
const originalKey = process.env.ASAAS_API_KEY;
const originalToken = process.env.ASAAS_WEBHOOK_TOKEN;
let server, base, documents, transactionQueue;
let sub, payments, createdPayments, subscriptionCalls, deletedPayments;
let createPaymentBehavior, paymentSeq;
const userPath = 'usuarios/test-user';
const DAY = 24 * 3600 * 1000;
const expiryIso = () => new Date(Date.now() + 15 * DAY).toISOString();
const todayIso = () => new Date().toISOString().split('T')[0];

function ref(documentPath) {
  return {
    path: documentPath,
    collection: name => ({ doc: id => ref(`${documentPath}/${name}/${id}`) }),
    get: async () => snapshot(documentPath),
    set: async (data, options) => {
      const previous = options?.merge ? documents.get(documentPath) : {};
      documents.set(documentPath, { ...previous, ...structuredClone(data) });
    },
  };
}
function snapshot(documentPath) {
  const data = documents.get(documentPath);
  return { exists: data !== undefined, data: () => data && structuredClone(data) };
}
const db = {
  collection: name => ({ doc: id => ref(`${name}/${id}`) }),
  runTransaction(callback) {
    const operation = transactionQueue.then(async () => {
      const pending = [];
      const result = await callback({
        get: async document => snapshot(document.path),
        set: (document, data, options) => pending.push({ document, data, options }),
      });
      for (const { document, data, options } of pending) {
        const previous = options?.merge ? documents.get(document.path) : {};
        documents.set(document.path, { ...previous, ...structuredClone(data) });
      }
      return result;
    });
    transactionQueue = operation.catch(() => {});
    return operation;
  },
};

before(async () => {
  const root = path.resolve(__dirname, '..');
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: ['server/routes/payments.ts'],
    bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external',
    plugins: [{ name: 'payment-fixtures', setup(build) {
      build.onResolve({ filter: /firebaseAdmin|requireAdminAuth/ }, args => ({ path: args.path, namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({
        loader: 'js',
        contents: args.path.includes('firebaseAdmin')
          ? 'export const getAdminDb = () => globalThis.__plusUpgradeTestDb();'
          : 'export const verifyFirebaseUserToken = async token => token === "test-token" ? {uid:"test-user",email:"test@example.invalid"} : null;',
      }));
    } }],
  });
  globalThis.__plusUpgradeTestDb = () => db;
  const filename = path.join(root, 'tests', 'virtual-plus-upgrade.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(result.outputFiles[0].text, filename);
  const app = express();
  app.use(express.json());
  app.use(compiled.exports.default);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const method = options.method || 'GET';
    if (url.pathname.endsWith('/customers')) return Response.json({ data: [{ id: 'cus_test' }] });
    if (url.pathname.endsWith('/subscriptions/sub_test')) {
      if (method === 'GET') {
        if (!sub) return Response.json({ errors: [{ description: 'not found' }] }, { status: 404 });
        return Response.json({ ...sub });
      }
      if (method === 'DELETE') {
        sub = { ...sub, status: 'INACTIVE', deleted: true };
        return Response.json({ deleted: true, id: 'sub_test' });
      }
      const payload = JSON.parse(options.body);
      subscriptionCalls.push({ method, payload });
      sub = { ...sub, value: payload.value ?? sub.value, billingType: payload.billingType ?? sub.billingType, externalReference: payload.externalReference ?? sub.externalReference };
      return Response.json({ id: 'sub_test', ...sub });
    }
    if (url.pathname.endsWith('/subscriptions')) {
      if (method === 'GET') {
        const wanted = url.searchParams.get('externalReference');
        return Response.json({ data: sub && sub.externalReference === wanted ? [{ ...sub }] : [] });
      }
      const payload = JSON.parse(options.body);
      subscriptionCalls.push({ method, payload });
      sub = { id: 'sub_test', status: 'ACTIVE', deleted: false, value: payload.value, billingType: payload.billingType, externalReference: payload.externalReference };
      return Response.json({ id: 'sub_test', ...sub });
    }
    if (url.pathname.endsWith('/payments') && method === 'POST') {
      const payload = JSON.parse(options.body);
      if (createPaymentBehavior === 'REFUSED_HTTP') {
        return Response.json({ errors: [{ description: 'Transação recusada' }] }, { status: 400 });
      }
      const payment = {
        id: `pay_diff_${++paymentSeq}`,
        status: createPaymentBehavior,
        value: payload.value,
        billingType: payload.billingType,
        externalReference: payload.externalReference,
        dueDate: payload.dueDate,
        invoiceUrl: 'https://example.invalid/invoice',
        ...(createPaymentBehavior === 'CONFIRMED' || createPaymentBehavior === 'RECEIVED'
          ? { paymentDate: todayIso(), confirmedDate: todayIso() } : {}),
      };
      payments.set(payment.id, payment);
      createdPayments.push({ payload, payment });
      return Response.json({ ...payment });
    }
    if (url.pathname.endsWith('/payments') && method === 'GET') {
      const bySubscription = url.searchParams.get('subscription');
      const byReference = url.searchParams.get('externalReference');
      const status = url.searchParams.get('status');
      let list = [...payments.values()];
      if (bySubscription) list = list.filter(p => p.subscription === bySubscription);
      if (byReference) list = list.filter(p => p.externalReference === byReference);
      if (status) list = list.filter(p => p.status === status);
      return Response.json({ data: list.map(p => ({ ...p })) });
    }
    const pixMatch = /\/payments\/([a-zA-Z0-9_-]+)\/pixQrCode$/.exec(url.pathname);
    if (pixMatch) return Response.json({ success: true, encodedImage: 'iVBORw0KGgo=', payload: '000201PIX' });
    const paymentMatch = /\/payments\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
    if (paymentMatch) {
      const payment = payments.get(paymentMatch[1]);
      if (!payment) return Response.json({ errors: [{ description: 'not found' }] }, { status: 404 });
      if (method === 'DELETE') {
        deletedPayments.push(payment.id);
        payment.deleted = true;
        payment.status = 'DELETED';
        return Response.json({ deleted: true, id: payment.id });
      }
      return Response.json({ ...payment });
    }
    throw new Error(`Unexpected external request: ${url.hostname}${url.pathname}`);
  };
});

beforeEach(() => {
  documents = new Map();
  transactionQueue = Promise.resolve();
  sub = { id: 'sub_test', status: 'ACTIVE', deleted: false, value: 13, billingType: 'PIX', externalReference: 'test-user' };
  payments = new Map();
  createdPayments = [];
  subscriptionCalls = [];
  deletedPayments = [];
  createPaymentBehavior = 'PENDING';
  paymentSeq = 0;
  process.env.ASAAS_API_KEY = 'test-key';
  process.env.ASAAS_WEBHOOK_TOKEN = 'test-webhook';
});

after(async () => {
  global.fetch = nativeFetch;
  delete globalThis.__plusUpgradeTestDb;
  for (const [key, value] of [['ASAAS_API_KEY', originalKey], ['ASAAS_WEBHOOK_TOKEN', originalToken]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await new Promise(resolve => server.close(resolve));
});

async function post(endpoint, body) {
  const response = await nativeFetch(base + endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer test-token',
      'asaas-access-token': 'test-webhook',
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
const cardBody = {
  plan: 'plus', billingType: 'CREDIT_CARD', name: 'Teste', cpfCnpj: '12345678901',
  creditCard: { holderName: 'TESTE', number: '4111111111111111', expiryMonth: '12', expiryYear: '2030', ccv: '123' },
  creditCardHolderInfo: { name: 'Teste', email: 'test@example.invalid', cpfCnpj: '12345678901', postalCode: '01001000', addressNumber: '1', mobilePhone: '11999999999' },
};
const pixBody = { plan: 'plus', billingType: 'PIX', name: 'Teste', cpfCnpj: '12345678901' };
const webhook = (event, payment) => post('/api/webhook/asaas', { event, payment });
const user = () => documents.get(userPath);

function setActiveBase(extra = {}) {
  const expiry = expiryIso();
  documents.set(userPath, {
    assinatura: 'ATIVA', plano: 'standard', valorMensalidade: 13, valor: '13,00',
    subscriptionId: 'sub_test', dataExpiracao: expiry,
    asaasPaymentId: 'pay_base', asaasPaymentDate: new Date(Date.now() - 15 * DAY).toISOString(),
    ...extra,
  });
  return expiry;
}

test('Pix base R$13 vigente: cobra só R$4, Plus só após webhook, vencimento intacto, recorrência sobe p/ R$17', async () => {
  const expiry = setActiveBase();
  const res = await post('/api/create-subscription', pixBody);
  assert.equal(res.status, 200);
  assert.equal(res.body.pending, true);
  assert.equal(res.body.paymentConfirmed, false);
  assert.equal(res.body.upgradeDifference, 4);
  assert.ok(res.body.pixQrCode.encodedImage);
  assert.equal(createdPayments.length, 1);
  assert.equal(createdPayments[0].payload.value, 4);
  assert.equal(createdPayments[0].payload.billingType, 'PIX');
  assert.equal(createdPayments[0].payload.externalReference, 'test-user|PLUS_UPGRADE');
  // Nada liberado nem recorrência mexida antes de pagar.
  assert.equal(user().plano, 'standard');
  assert.equal(sub.value, 13);
  assert.equal(subscriptionCalls.length, 0);

  const payment = payments.get(res.body.paymentId);
  payment.status = 'RECEIVED';
  payment.paymentDate = todayIso();
  assert.equal((await webhook('PAYMENT_RECEIVED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' })).status, 200);
  assert.equal(user().plano, 'plus');
  assert.equal(user().valorMensalidade, 17);
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(user().asaasPaymentId, 'pay_base');
  assert.equal(sub.value, 17);
  assert.equal(sub.externalReference, 'test-user|PLUS');
  assert.equal(subscriptionCalls.at(-1).payload.updatePendingPayments, true);
  assert.equal(user().subscriptionHistory.filter(e => e.type === 'plus_upgrade').length, 1);

  // Webhook repetido: não ativa/cobra de novo, histórico não duplica.
  const callsBefore = subscriptionCalls.length;
  await webhook('PAYMENT_RECEIVED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  await webhook('PAYMENT_CONFIRMED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().subscriptionHistory.filter(e => e.type === 'plus_upgrade').length, 1);
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(subscriptionCalls.length, callsBefore);
});

test('cartão base R$12 vigente: diferença R$4 confirmada ativa Plus e recorrência vai p/ R$16', async () => {
  const expiry = setActiveBase();
  sub = { ...sub, value: 12, billingType: 'CREDIT_CARD' };
  createPaymentBehavior = 'CONFIRMED';
  const res = await post('/api/create-subscription', cardBody);
  assert.equal(res.status, 200);
  assert.equal(res.body.paymentConfirmed, true);
  assert.equal(res.body.upgradeDifference, 4);
  assert.equal(createdPayments[0].payload.value, 4);
  assert.equal(user().plano, 'plus');
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(sub.value, 16);
  assert.equal(sub.externalReference, 'test-user|PLUS');
});

test('base novo R$12,99/R$11,99: diferença R$4,01 nos dois métodos', async () => {
  setActiveBase({ valorMensalidade: 12.99, valor: '12,99' });
  sub = { ...sub, value: 12.99, billingType: 'PIX' };
  let res = await post('/api/create-subscription', pixBody);
  assert.equal(res.body.upgradeDifference, 4.01);
  assert.equal(createdPayments[0].payload.value, 4.01);

  documents.clear(); payments.clear(); createdPayments = [];
  setActiveBase({ valorMensalidade: 12.99, valor: '12,99' });
  sub = { id: 'sub_test', status: 'ACTIVE', deleted: false, value: 11.99, billingType: 'CREDIT_CARD', externalReference: 'test-user' };
  createPaymentBehavior = 'CONFIRMED';
  res = await post('/api/create-subscription', cardBody);
  assert.equal(res.body.upgradeDifference, 4.01);
  assert.equal(createdPayments[0].payload.value, 4.01);
  assert.equal(user().plano, 'plus');
  assert.equal(sub.value, 16);
});

test('legado R$9,90: diferença proporcional de R$7,10 no Pix e no cartão (R$8,90→R$16)', async () => {
  setActiveBase({ valorMensalidade: 9.9, valor: '9,90' });
  sub = { ...sub, value: 9.9, billingType: 'PIX' };
  let res = await post('/api/create-subscription', pixBody);
  assert.equal(res.body.upgradeDifference, 7.1);
  assert.equal(createdPayments[0].payload.value, 7.1);

  documents.clear();
  setActiveBase({ valorMensalidade: 9.9, valor: '9,90' });
  sub = { id: 'sub_test', status: 'ACTIVE', deleted: false, value: 8.9, billingType: 'CREDIT_CARD', externalReference: 'test-user' };
  createPaymentBehavior = 'CONFIRMED';
  res = await post('/api/create-subscription', cardBody);
  assert.equal(res.body.upgradeDifference, 7.1);
  assert.equal(user().plano, 'plus');
  assert.equal(sub.value, 16);
});

test('vitalício e já-Plus não são cobrados; sem período vigente vale o Plus cheio', async () => {
  setActiveBase({ tipoAcesso: 'vitalicio' });
  let res = await post('/api/create-subscription', pixBody);
  assert.equal(res.body.alreadyActive, true);
  assert.equal(createdPayments.length, 0);
  assert.equal(subscriptionCalls.length, 0);

  documents.clear();
  setActiveBase({ plano: 'plus', valorMensalidade: 17 });
  sub = { ...sub, value: 17, externalReference: 'test-user|PLUS' };
  res = await post('/api/create-subscription', pixBody);
  assert.equal(res.status, 200);
  assert.equal(createdPayments.length, 0);

  documents.clear();
  setActiveBase({ dataExpiracao: new Date(Date.now() - DAY).toISOString(), assinatura: 'EXPIRADA' });
  sub = { ...sub, value: 13, externalReference: 'test-user' };
  res = await post('/api/create-subscription', pixBody);
  assert.equal(res.status, 200);
  assert.equal(createdPayments.length, 0);
  assert.equal(subscriptionCalls.at(-1).payload.value, 17);
  assert.equal(subscriptionCalls.at(-1).payload.externalReference, 'test-user|PLUS');
  assert.equal(user().plano, 'standard');
});

test('duplo clique reusa a mesma cobrança Pix; concorrente não cria segunda', async () => {
  setActiveBase();
  const first = await post('/api/create-subscription', pixBody);
  const second = await post('/api/create-subscription', pixBody);
  assert.equal(first.body.paymentId, second.body.paymentId);
  assert.equal(createdPayments.length, 1);

  documents.clear();
  payments.clear();
  createdPayments = [];
  setActiveBase();
  const results = await Promise.all([
    post('/api/create-subscription', pixBody),
    post('/api/create-subscription', pixBody),
  ]);
  assert.equal(createdPayments.length, 1);
  assert.ok(results.some(r => r.status === 200 && r.body.pending));
  assert.ok(results.every(r => r.status === 200 || r.status === 409));
});

test('cartão recusado não ativa Plus, não quebra a base nem mexe na recorrência; retry funciona', async () => {
  const expiry = setActiveBase();
  sub = { ...sub, value: 12, billingType: 'CREDIT_CARD' };
  createPaymentBehavior = 'REFUSED_HTTP';
  const res = await post('/api/create-subscription', cardBody);
  assert.equal(res.status, 402);
  assert.equal(user().plano, 'standard');
  assert.equal(user().assinatura, 'ATIVA');
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(user().plusUpgradePending, null);
  assert.equal(sub.value, 12);
  assert.equal(subscriptionCalls.length, 0);

  createPaymentBehavior = 'CONFIRMED';
  const retry = await post('/api/create-subscription', cardBody);
  assert.equal(retry.body.paymentConfirmed, true);
  assert.equal(user().plano, 'plus');
});

test('Pix vencido não quebra a base; nova tentativa exclui a cobrança antiga antes de criar outra', async () => {
  const expiry = setActiveBase();
  const first = await post('/api/create-subscription', pixBody);
  const payment = payments.get(first.body.paymentId);
  payment.status = 'OVERDUE';
  await webhook('PAYMENT_OVERDUE', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'standard');
  assert.equal(user().assinatura, 'ATIVA');
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(user().plusUpgradePending.status, 'OVERDUE');

  const second = await post('/api/create-subscription', pixBody);
  assert.equal(second.status, 200);
  assert.notEqual(second.body.paymentId, first.body.paymentId);
  assert.deepEqual(deletedPayments, [first.body.paymentId]);
  assert.equal(createdPayments.length, 2);
});

test('método diferente do atual é recusado com o método certo, sem cobrar', async () => {
  setActiveBase();
  const res = await post('/api/create-subscription', cardBody);
  assert.equal(res.status, 400);
  assert.equal(res.body.upgradeBillingType, 'PIX');
  assert.equal(res.body.upgradeDifference, 4);
  assert.equal(createdPayments.length, 0);
  assert.equal(user().plano, 'standard');
});

test('reconciliação ativa Plus de webhook perdido e sobe a recorrência, sem duplicar', async () => {
  const expiry = setActiveBase();
  const res = await post('/api/create-subscription', pixBody);
  const payment = payments.get(res.body.paymentId);
  payment.status = 'RECEIVED';
  payment.paymentDate = todayIso();
  const rec = await post('/api/reconcile-subscription', { force: true });
  assert.equal(rec.body.credited, 1);
  assert.equal(user().plano, 'plus');
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(sub.value, 17);
  const rec2 = await post('/api/reconcile-subscription', { force: true });
  assert.equal(rec2.body.credited, 0);
  assert.equal(user().subscriptionHistory.filter(e => e.type === 'plus_upgrade').length, 1);
});

test('valor divergente nunca ativa Plus; diferença paga após o ciclo não concede nem estende', async () => {
  setActiveBase();
  payments.set('pay_wrong', {
    id: 'pay_wrong', status: 'RECEIVED', value: 0.01, billingType: 'PIX',
    externalReference: 'test-user|PLUS_UPGRADE', paymentDate: todayIso(), dueDate: todayIso(),
  });
  await webhook('PAYMENT_RECEIVED', { id: 'pay_wrong', externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'standard');
  assert.equal(sub.value, 13);

  documents.clear();
  const pastExpiry = new Date(Date.now() - 2 * DAY).toISOString();
  setActiveBase({ dataExpiracao: pastExpiry });
  documents.set(`${userPath}/asaasPayments/pay_late`, {
    kind: 'plus_upgrade', expectedAmount: 4, fromListValue: 13, targetValue: 17,
    cycleExpiry: pastExpiry, subscriptionId: 'sub_test',
  });
  payments.set('pay_late', {
    id: 'pay_late', status: 'RECEIVED', value: 4, billingType: 'PIX',
    externalReference: 'test-user|PLUS_UPGRADE', paymentDate: todayIso(), dueDate: todayIso(),
  });
  await webhook('PAYMENT_RECEIVED', { id: 'pay_late', externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'standard');
  assert.equal(user().dataExpiracao, pastExpiry);
  assert.equal(user().plusUpgradeRefundNeeded.paymentId, 'pay_late');
});

test('estorno da diferença remove o Plus, mantém base/vencimento e desce a recorrência', async () => {
  const expiry = setActiveBase();
  const res = await post('/api/create-subscription', pixBody);
  const payment = payments.get(res.body.paymentId);
  payment.status = 'RECEIVED';
  payment.paymentDate = todayIso();
  await webhook('PAYMENT_RECEIVED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'plus');
  assert.equal(sub.value, 17);

  payment.status = 'REFUNDED';
  await webhook('PAYMENT_REFUNDED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'standard');
  assert.equal(user().assinatura, 'ATIVA');
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(user().valorMensalidade, 13);
  assert.equal(sub.value, 13);
  assert.equal(sub.externalReference, 'test-user');
});

test('renovação cancelada com período vigente: diferença ativa Plus até o vencimento, sem recorrência nova', async () => {
  const expiry = setActiveBase({
    subscriptionCancelledAt: new Date().toISOString(),
    cancelledSubscriptionId: 'sub_test',
  });
  sub = { ...sub, status: 'INACTIVE', deleted: true };
  const res = await post('/api/create-subscription', pixBody);
  assert.equal(res.body.upgradeDifference, 4);
  const payment = payments.get(res.body.paymentId);
  payment.status = 'RECEIVED';
  payment.paymentDate = todayIso();
  await webhook('PAYMENT_RECEIVED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'plus');
  assert.equal(user().dataExpiracao, expiry);
  assert.equal(subscriptionCalls.length, 0);
});

test('já-Plus com downgrade agendado desfaz sem cobrar diferença de novo', async () => {
  setActiveBase({ plano: 'plus', valorMensalidade: 17, valor: '17,00' });
  sub = { ...sub, value: 13, externalReference: 'test-user' };
  const res = await post('/api/create-subscription', pixBody);
  assert.equal(res.status, 200);
  assert.equal(res.body.upgraded, true);
  assert.equal(createdPayments.length, 0);
  assert.equal(sub.value, 17);
  assert.equal(sub.externalReference, 'test-user|PLUS');
});

test('assinatura UNDEFINED: diferença no Pix e recorrência sobe mantendo UNDEFINED', async () => {
  setActiveBase();
  sub = { ...sub, value: 13, billingType: 'UNDEFINED' };
  const res = await post('/api/create-subscription', pixBody);
  assert.equal(res.body.upgradeDifference, 4);
  const payment = payments.get(res.body.paymentId);
  payment.status = 'RECEIVED';
  payment.paymentDate = todayIso();
  await webhook('PAYMENT_RECEIVED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'plus');
  assert.equal(sub.value, 17);
  assert.equal(sub.billingType, 'UNDEFINED');
});

test('doc legado só em users: upgrade grava e ativa no doc legado', async () => {
  const expiry = expiryIso();
  documents.set('users/test-user', {
    assinatura: 'ATIVA', plano: 'standard', valorMensalidade: 13,
    subscriptionId: 'sub_test', dataExpiracao: expiry,
  });
  const res = await post('/api/create-subscription', pixBody);
  assert.equal(res.body.upgradeDifference, 4);
  const payment = payments.get(res.body.paymentId);
  payment.status = 'RECEIVED';
  payment.paymentDate = todayIso();
  await webhook('PAYMENT_RECEIVED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(documents.get('users/test-user').plano, 'plus');
  assert.equal(documents.get('users/test-user').dataExpiracao, expiry);
  assert.equal(documents.get(userPath), undefined);
});

test('cartão em análise de risco não ativa; confirmação posterior via webhook ativa e sobe p/ R$16', async () => {
  setActiveBase();
  sub = { ...sub, value: 12, billingType: 'CREDIT_CARD' };
  createPaymentBehavior = 'AWAITING_RISK_ANALYSIS';
  const res = await post('/api/create-subscription', cardBody);
  assert.equal(res.status, 200);
  assert.equal(res.body.pending, true);
  assert.equal(user().plano, 'standard');
  assert.equal(sub.value, 12);
  const payment = payments.get(res.body.paymentId);
  payment.status = 'CONFIRMED';
  payment.paymentDate = todayIso();
  await webhook('PAYMENT_CONFIRMED', { id: payment.id, externalReference: 'test-user|PLUS_UPGRADE' });
  assert.equal(user().plano, 'plus');
  assert.equal(sub.value, 16);
});

test('UI mostra pagar só a diferença no paywall Plus e no perfil', () => {
  const root = path.resolve(__dirname, '..');
  const paywall = fs.readFileSync(path.join(root, 'src/components/PaywallModal.tsx'), 'utf8');
  const profile = fs.readFileSync(path.join(root, 'src/pages/UserProfilePage.tsx'), 'utf8');
  assert.match(paywall, /Pagar só a diferença de R\$/);
  assert.match(paywall, /vencimento continua o mesmo/);
  assert.match(profile, /Plano Plus: pague só a diferença/);
  assert.match(profile, /plan="plus"/);
});
