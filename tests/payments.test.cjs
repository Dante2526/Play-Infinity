const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const express = require('express');
const esbuild = require('esbuild');

// Exercise the real HTTP router. Only authentication, Firestore and Asaas are
// replaced; no real accounts, credentials or payments are used.
process.env.NODE_ENV = 'test'; // paymentActionLimiter pula em teste (ver payments.ts)
const nativeFetch = global.fetch;
const originalKey = process.env.ASAAS_API_KEY;
const originalToken = process.env.ASAAS_WEBHOOK_TOKEN;
let server, base, documents, writes, subscriptionCalls, providerPayment;
let providerUnavailable, dbUnavailable, subscriptionOwner, transactionQueue, subscriptionValue, subscriptionBillingType;
let subscriptionStatus, subscriptionDeleted, deleteCalls, providerPaymentsList, subscriptionSearchResults;
let cardChargeStatus, cardChargeHttpStatus, payWithCardCalls, createdDifferencePayments;
const userPath = 'usuarios/test-user';

function ref(documentPath) {
  return {
    path: documentPath,
    collection: name => ({ doc: id => ref(`${documentPath}/${name}/${id}`) }),
    get: async () => snapshot(documentPath),
    set: async (data, options) => {
      const previous = options?.merge ? documents.get(documentPath) : {};
      documents.set(documentPath, { ...previous, ...structuredClone(data) });
      writes.push(documentPath);
    },
  };
}
function snapshot(documentPath) {
  const data = documents.get(documentPath);
  return { exists: data !== undefined, data: () => data && structuredClone(data) };
}
const db = {
  collection: name => ({ doc: id => ref(`${name}/${id}`) }),
  // Serialize and commit atomically, matching the relevant transaction contract.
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
        writes.push(document.path);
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
          ? 'export const getAdminDb = () => globalThis.__paymentTestDb();'
          : 'export const verifyFirebaseUserToken = async token => token === "test-token" ? {uid:"test-user",email:"test@example.invalid"} : null;',
      }));
    } }],
  });
  globalThis.__paymentTestDb = () => dbUnavailable ? null : db;
  const filename = path.join(root, 'tests', 'virtual-payments.cjs');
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
    if (url.pathname.endsWith('/customers')) return Response.json({ data: [{ id: 'cus_test' }] });
    if (url.pathname.endsWith('/subscriptions/sub_test') && options.method === 'DELETE') {
      deleteCalls++;
      subscriptionStatus = 'INACTIVE';
      subscriptionDeleted = true;
      return Response.json({ deleted: true, id: 'sub_test' });
    }
    if (url.pathname.endsWith('/subscriptions/sub_test') && !options.method) {
      if (subscriptionStatus === 'NOT_FOUND') return Response.json({ errors: [{ description: 'not found' }] }, { status: 404 });
      return Response.json({ id: 'sub_test', externalReference: subscriptionOwner, status: subscriptionStatus, deleted: subscriptionDeleted, value: subscriptionValue, billingType: subscriptionBillingType });
    }
    if (url.pathname.endsWith('/subscriptions') && !options.method) {
      // Busca da reconciliação por externalReference
      return Response.json({ data: subscriptionSearchResults });
    }
    if (/\/subscriptions(?:\/sub_test)?$/.test(url.pathname)) {
      const payload = JSON.parse(options.body);
      subscriptionCalls.push({ method: options.method, payload });
      // Asaas stateful: POST/PUT atualiza a assinatura que o GET seguinte lê
      // (valor/billingType/externalReference) — sem isso o reuso anti-dupla-
      // cobrança reusava um estado que a troca cartão->PIX já tinha mudado.
      if (payload.value != null) subscriptionValue = payload.value;
      if (payload.billingType) subscriptionBillingType = payload.billingType;
      if (payload.externalReference) subscriptionOwner = payload.externalReference;
      return Response.json({ id: 'sub_test' });
    }
    if (url.pathname.endsWith('/payments') && options.method === 'POST') {
      // Cobrança avulsa da diferença do upgrade Plus no meio do ciclo.
      const payload = JSON.parse(options.body);
      createdDifferencePayments.push(payload);
      providerPayment = {
        id: 'pay_diff', status: 'PENDING', value: payload.value,
        billingType: payload.billingType, externalReference: payload.externalReference,
        dueDate: payload.dueDate, invoiceUrl: 'https://example.invalid/diff',
      };
      return Response.json({ ...providerPayment });
    }
    if (url.pathname.endsWith('/payments')) {
      if (providerPaymentsList) return Response.json({ data: providerPaymentsList });
      return Response.json({ data: [
        { id: 'pay_old', status: 'RECEIVED', dueDate: '2025-01-01', externalReference: subscriptionOwner, subscription: 'sub_test', invoiceUrl: 'https://example.invalid/old' },
        { id: 'pay_test', status: 'PENDING', dueDate: '2026-02-01', externalReference: subscriptionOwner, subscription: 'sub_test', invoiceUrl: 'https://example.invalid/invoice' },
      ] });
    }
    if (/\/payments\/[a-zA-Z0-9_-]+\/payWithCreditCard$/.test(url.pathname)) {
      payWithCardCalls.push(JSON.parse(options.body));
      if (cardChargeHttpStatus !== 200) {
        return Response.json({ errors: [{ description: 'Transação recusada' }] }, { status: cardChargeHttpStatus });
      }
      return Response.json({
        id: url.pathname.split('/').at(-2), status: cardChargeStatus, externalReference: subscriptionOwner,
        subscription: 'sub_test', billingType: 'CREDIT_CARD', value: subscriptionValue,
        paymentDate: new Date().toISOString().split('T')[0],
        dueDate: new Date().toISOString().split('T')[0],
      });
    }
    if (/\/payments\/[a-zA-Z0-9_-]+\/pixQrCode$/.test(url.pathname)) {
      return Response.json({ success: true, encodedImage: 'iVBORw0KGgo=', payload: '000201PIX' });
    }
    if (/\/payments\/[a-zA-Z0-9_-]+$/.test(url.pathname)) {
      if (providerUnavailable) throw new Error('Simulated Asaas outage');
      return Response.json(providerPayment);
    }
    throw new Error(`Unexpected external request: ${url.hostname}${url.pathname}`);
  };
});

beforeEach(() => {
  documents = new Map([[userPath, { assinatura: 'ATIVA', valorMensalidade: 13 }]]);
  writes = [];
  subscriptionCalls = [];
  providerUnavailable = dbUnavailable = false;
  subscriptionOwner = 'test-user';
  subscriptionValue = 13;
  subscriptionBillingType = 'PIX';
  subscriptionStatus = 'ACTIVE';
  subscriptionDeleted = false;
  deleteCalls = 0;
  providerPaymentsList = null;
  subscriptionSearchResults = [];
  cardChargeStatus = 'CONFIRMED';
  cardChargeHttpStatus = 200;
  payWithCardCalls = [];
  createdDifferencePayments = [];
  transactionQueue = Promise.resolve();
  providerPayment = {
    id: 'pay_test', externalReference: 'test-user', subscription: 'sub_test',
    status: 'RECEIVED', paymentDate: '2026-01-31', dueDate: '2026-01-31',
  };
  process.env.ASAAS_API_KEY = 'test-placeholder';
  process.env.ASAAS_WEBHOOK_TOKEN = 'test-webhook';
});

after(async () => {
  global.fetch = nativeFetch;
  delete globalThis.__paymentTestDb;
  for (const [key, value] of [['ASAAS_API_KEY', originalKey], ['ASAAS_WEBHOOK_TOKEN', originalToken]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await new Promise(resolve => server.close(resolve));
});

async function post(endpoint, body, headers = {}) {
  const response = await nativeFetch(base + endpoint, {
    method: 'POST', headers: {
      'content-type': 'application/json', authorization: 'Bearer test-token',
      'asaas-access-token': 'test-webhook', ...headers,
    }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
const subscribe = body => post('/api/create-subscription', body);
const reconcile = (body = { force: true }, headers) => post('/api/reconcile-subscription', body, headers);
const cancel = headers => post('/api/cancel-subscription', {}, headers);
const webhook = (event = 'PAYMENT_RECEIVED', payment = {}) => post('/api/webhook/asaas', {
  event, payment: { id: 'pay_test', externalReference: 'test-user', ...payment },
});

test('Plus always creates a full R$17 monthly subscription, including tampered fees', async () => {
  for (const fee of [13, 9.9, 16.99, 200, '16,99']) {
    documents.set(userPath, { assinatura: 'ATIVA', valorMensalidade: fee });
    assert.equal((await subscribe({ plan: 'plus', value: 0.01 })).status, 200);
    const { payload } = subscriptionCalls.at(-1);
    assert.equal(payload.value, 17);
    assert.equal(payload.cycle, 'MONTHLY');
    assert.equal(payload.externalReference, 'test-user|PLUS');
  }
});

test('standard ignores arbitrary fees and client signup dates; explicit legacy fee remains', async () => {
  for (const fee of [16.99, 0.01, '113', null]) {
    documents.set(userPath, { valorMensalidade: fee, criadoEm: '2000-01-01' });
    assert.equal((await subscribe({ plan: 'standard', description: 'plus', externalReference: 'another-user' })).status, 200);
    assert.equal(subscriptionCalls.at(-1).payload.value, 12.99);
    assert.equal(subscriptionCalls.at(-1).payload.externalReference, 'test-user');
  }
  documents.set(userPath, { valorMensalidade: 9.9 });
  await subscribe({ plan: 'standard' });
  assert.equal(subscriptionCalls.at(-1).payload.value, 9.9);
});

test('Plus updates the linked active subscription without creating parallel recurrence', async () => {
  documents.set(userPath, { subscriptionId: 'sub_test', valorMensalidade: 13 });
  assert.equal((await subscribe({ plan: 'plus' })).status, 200);
  assert.equal(subscriptionCalls.length, 1);
  assert.equal(subscriptionCalls[0].method, 'PUT');
  assert.equal(subscriptionCalls[0].payload.value, 17);
  assert.equal(subscriptionCalls[0].payload.updatePendingPayments, true);
  assert.equal(subscriptionCalls[0].payload.nextDueDate, undefined);
});

test('upgrade refuses a subscription owned by another user', async () => {
  documents.set(userPath, { subscriptionId: 'sub_test' });
  subscriptionOwner = 'another-user';
  assert.equal((await subscribe({ plan: 'plus' })).status, 400);
  assert.equal(subscriptionCalls.length, 0);
});

test('authentication and plan validation prevent subscription creation', async () => {
  assert.equal((await post('/api/create-subscription', {}, { authorization: '' })).status, 401);
  assert.equal((await subscribe({ plan: 'invalid' })).status, 400);
  assert.equal(subscriptionCalls.length, 0);
});

test('stale overdue/refund/deletion events cannot deactivate a received payment', async () => {
  for (const event of ['PAYMENT_OVERDUE', 'PAYMENT_REFUNDED', 'PAYMENT_DELETED']) {
    const result = await webhook(event);
    assert.equal(result.status, 200);
    assert.equal(result.body.ignored, 'Evento desatualizado');
  }
  assert.equal(writes.length, 0);
});

test('API outage or missing API key never trusts even a signed event', async () => {
  providerUnavailable = true;
  assert.equal((await webhook()).status, 503);
  providerUnavailable = false;
  delete process.env.ASAAS_API_KEY;
  assert.equal((await webhook()).status, 503);
  assert.equal(writes.length, 0);
});

test('rejects invalid webhook token, payment identity and user reference', async () => {
  assert.equal((await post('/api/webhook/asaas', {}, { 'asaas-access-token': 'wrong' })).status, 401);
  assert.equal((await webhook('PAYMENT_RECEIVED', { id: '../other' })).status, 400);
  assert.equal((await webhook('PAYMENT_RECEIVED', { externalReference: 'other-user' })).status, 400);
  assert.equal(writes.length, 0);
});

test('concurrent confirmations and redeliveries credit a payment exactly once', async () => {
  const results = await Promise.all([webhook('PAYMENT_CONFIRMED'), webhook(), webhook()]);
  assert.ok(results.every(result => result.status === 200));
  assert.equal(writes.filter(p => p === userPath).length, 1);
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-01T00:00:00.000Z');
  const previous = structuredClone(documents.get(userPath));
  await webhook();
  assert.deepEqual(documents.get(userPath), previous);
});

test('a delayed first delivery uses the payment date, not delivery time', async () => {
  await webhook();
  assert.equal(documents.get(userPath).dataPagamento, '2026-01-31T00:00:00.000Z');
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-01T00:00:00.000Z');
});

test('an older payment cannot overwrite a newer subscription or shorten access', async () => {
  const user = { assinatura: 'ATIVA', subscriptionId: 'sub_new', asaasPaymentDate: '2026-03-01', dataExpiracao: '2026-04-01' };
  documents.set(userPath, user);
  await webhook();
  assert.deepEqual(documents.get(userPath), user);
});

test('negative events for a different payment cannot revoke the current paid period', async () => {
  const user = { assinatura: 'ATIVA', subscriptionId: 'sub_new', asaasPaymentId: 'pay_new', dataExpiracao: '2099-01-01' };
  documents.set(userPath, user);
  for (const [event, status] of [['PAYMENT_REFUNDED', 'REFUNDED'], ['PAYMENT_DELETED', 'PENDING'], ['PAYMENT_OVERDUE', 'OVERDUE']]) {
    providerPayment.status = status;
    providerPayment.deleted = event === 'PAYMENT_DELETED';
    assert.equal((await webhook(event)).status, 200);
  }
  assert.deepEqual(documents.get(userPath), user);
});

test('current payment refund revokes access; a later confirmation cannot reactivate it', async () => {
  await webhook();
  providerPayment.status = 'REFUNDED';
  await webhook('PAYMENT_REFUNDED');
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
  providerPayment.status = 'RECEIVED';
  await webhook();
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
});

test('real overdue payment revokes only an expired period of its subscription', async () => {
  documents.set(userPath, { assinatura: 'ATIVA', subscriptionId: 'sub_test', dataExpiracao: '2099-01-01' });
  providerPayment.status = 'OVERDUE';
  await webhook('PAYMENT_OVERDUE');
  assert.equal(documents.get(userPath).assinatura, 'ATIVA');
  documents.set(userPath, { assinatura: 'ATIVA', subscriptionId: 'sub_test', dataExpiracao: '2000-01-01' });
  await webhook('PAYMENT_OVERDUE');
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
});

test('a persisted payment marker prevents reapplication after a server restart', async () => {
  documents.set(`${userPath}/asaasPayments/pay_test`, { paidApplied: true, status: 'CONFIRMED' });
  const previous = structuredClone(documents.get(userPath));
  await webhook();
  assert.deepEqual(documents.get(userPath), previous);
  assert.equal(writes.length, 0);
});

test('invalid authoritative dates cannot grant access', async () => {
  providerPayment.paymentDate = 'not-a-date';
  assert.equal((await webhook()).status, 400);
  assert.equal(writes.length, 0);
});

test('Plus stores the same R$17 tariff used by the subscription', async () => {
  providerPayment.externalReference = 'test-user|PLUS';
  assert.equal((await webhook('PAYMENT_RECEIVED', { externalReference: 'test-user|PLUS' })).status, 200);
  assert.equal(documents.get(userPath).plano, 'plus');
  assert.equal(documents.get(userPath).valorMensalidade, 17);
});

test('database unavailability returns retryable errors instead of acknowledging lost payments', async () => {
  dbUnavailable = true;
  assert.equal((await webhook()).status, 503);
  assert.equal((await subscribe({ plan: 'plus' })).status, 503);
  assert.equal(writes.length, 0);
  assert.equal(subscriptionCalls.length, 0);
});

test('credit card loyalty discount subtracts R$ 1,00 on standard, legacy and plus while PIX keeps full price', async () => {
  const cardFields = {
    billingType: 'CREDIT_CARD',
    creditCard: { holderName: 'TESTE', number: '4111111111111111', expiryMonth: '12', expiryYear: '2030', ccv: '123' },
    creditCardHolderInfo: { name: 'TESTE', email: 'test@example.invalid', cpfCnpj: '12345678901', postalCode: '01001000', addressNumber: '10', mobilePhone: '11999999999' },
  };

  // Standard novo/reassinar: 12,99 no PIX -> 11,99 no Cartão (doc antigo 13 não segura checkout novo)
  documents.set(userPath, { valorMensalidade: 13 });
  assert.equal((await subscribe({ plan: 'standard', ...cardFields })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 11.99);
  assert.equal((await subscribe({ plan: 'standard', billingType: 'PIX' })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 12.99);

  // Legacy: 9.90 -> 8.90 no Cartão, 9.90 no PIX
  documents.set(userPath, { valorMensalidade: 9.9 });
  assert.equal((await subscribe({ plan: 'standard', ...cardFields })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 8.9);
  assert.equal((await subscribe({ plan: 'standard', billingType: 'PIX' })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 9.9);

  // Plus: 17 -> 16 no Cartão, 17 no PIX
  documents.set(userPath, { valorMensalidade: 13 });
  assert.equal((await subscribe({ plan: 'plus', ...cardFields })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 16);
  assert.equal((await subscribe({ plan: 'plus', billingType: 'PIX' })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 17);

  // Novo usuário sem valorMensalidade definido entra direto no pacote de R$ 12,99 (nunca 9,90)
  documents.set(userPath, { assinatura: 'INATIVA', criadoEm: '2026-11-22T10:00:00.000Z' });
  assert.equal((await subscribe({ plan: 'standard', ...cardFields })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 11.99);
  assert.equal((await subscribe({ plan: 'standard', billingType: 'PIX' })).status, 200);
  assert.equal(subscriptionCalls.at(-1).payload.value, 12.99);

  // Não permite desconto de cartão sem enviar os dados do cartão
  assert.equal((await subscribe({ plan: 'standard', billingType: 'CREDIT_CARD' })).status, 500);
});

test('new users and visitors never see 9,90 pricing anywhere in client checkout UI', () => {
  const fs = require('node:fs');
  const paywallSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/PaywallModal.tsx'), 'utf8');
  const authSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/AuthModal.tsx'), 'utf8');

  // Cadastro de novos usuários entra direto no valor de R$ 12,99
  assert.match(authSrc, /valorMensalidade:\s*12\.99/);
  assert.match(authSrc, /valor:\s*"12,99"/);

  // PaywallModal isola o 9,90 estritamente ao UID legado confirmado no Firestore e nunca renderiza 9,90 fixo na UI
  // Modo Plus fixa 17,00; fora dele o 9,90 segue isolado ao UID legado.
  assert.match(paywallSrc, /const baseFee = isPlusPlan \? 17\.00 : \(currentUid && legacyFeeUid === currentUid \? 9\.90 : 12\.99\);/);
  const paywallJsx = paywallSrc.slice(paywallSrc.indexOf('return ('));
  assert.ok(paywallJsx.length > 0, 'JSX section should exist in PaywallModal.tsx');
  assert.doesNotMatch(paywallJsx, /9[,.]90|8[,.]90/);
  // Card de desconto fidelidade no cartão aparece para todos (novos em 12,99->11,99 e legados em 9,90->8,90)
  assert.match(paywallJsx, /Desconto Fidelidade/);
});

test('round7b: same active plan reuses subscription, never creates a parallel one', async () => {
  documents.set(userPath, { subscriptionId: 'sub_test', valorMensalidade: 13 });
  const result = await subscribe({ plan: 'standard', billingType: 'PIX', email: 'victim@example.invalid' });
  assert.equal(result.status, 200);
  // QR pendente nunca é sucesso: alreadyActive falso p/ o cliente
  // mostrar o QR em vez de anunciar assinatura ativa sem pagamento.
  assert.equal(result.body.alreadyActive, false);
  assert.equal(result.body.paymentConfirmed, false);
  assert.equal(result.body.paymentStatus, 'PENDING');
  // Assinante antigo (R$13) que volta ao checkout: PUT na MESMA assinatura
  // p/ o preço novo R$12,99 — nunca uma segunda recorrência paralela.
  assert.equal(subscriptionCalls.length, 1);
  assert.equal(subscriptionCalls[0].method, 'PUT');
  assert.equal(subscriptionCalls[0].payload.value, 12.99);
  // QR/invoice come from the PENDING payment, not the old paid one.
  assert.equal(result.body.invoiceUrl, 'https://example.invalid/invoice');
  assert.ok(result.body.pixQrCode);
});

test('round7b: downgrade Plus to base updates the same subscription via PUT', async () => {
  documents.set(userPath, { subscriptionId: 'sub_test', valorMensalidade: 17, plano: 'plus' });
  subscriptionOwner = 'test-user|PLUS';
  subscriptionValue = 17;
  const result = await subscribe({ plan: 'standard', billingType: 'PIX' });
  assert.equal(result.status, 200);
  assert.equal(subscriptionCalls.length, 1);
  assert.equal(subscriptionCalls[0].method, 'PUT');
  assert.equal(subscriptionCalls[0].payload.value, 12.99);
  assert.equal(subscriptionCalls[0].payload.externalReference, 'test-user');
});

test('round7b: Plus upgrade with paid period charges only the R$4 difference', async () => {
  // Decisão do dono (2026-12-16): meio de ciclo não concede Plus grátis —
  // cobra só a diferença e o Plus só ativa após o pagamento confirmar.
  const expiry = new Date(Date.now() + 20 * 86400000).toISOString();
  documents.set(userPath, {
    subscriptionId: 'sub_test', valorMensalidade: 13, assinatura: 'ATIVA',
    dataExpiracao: expiry,
  });
  const result = await subscribe({ plan: 'plus', billingType: 'PIX' });
  assert.equal(result.status, 200);
  assert.equal(result.body.pending, true);
  assert.equal(result.body.upgradeDifference, 4);
  assert.equal(createdDifferencePayments.length, 1);
  assert.equal(createdDifferencePayments[0].value, 4);
  assert.equal(createdDifferencePayments[0].externalReference, 'test-user|PLUS_UPGRADE');
  assert.equal(subscriptionCalls.length, 0);
  assert.notEqual(documents.get(userPath).plano, 'plus');
  assert.equal(documents.get(userPath).dataExpiracao, expiry);
});

test('round7b: new subscription persists subscriptionId before any payment', async () => {
  documents.set(userPath, { assinatura: 'INATIVA', valorMensalidade: 13 });
  assert.equal((await subscribe({ plan: 'standard', billingType: 'PIX' })).status, 200);
  assert.equal(documents.get(userPath).subscriptionId, 'sub_test');
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
});

test('round7b: invalid billingType is rejected before Asaas', async () => {
  assert.equal((await subscribe({ plan: 'standard', billingType: 'BOLETO' })).status, 400);
  assert.equal(subscriptionCalls.length, 0);
});

test('round7b: early renewal stacks from current expiry, not payment date', async () => {
  documents.set(userPath, {
    assinatura: 'ATIVA', subscriptionId: 'sub_test',
    asaasPaymentDate: '2025-12-31', dataExpiracao: '2026-01-31T00:00:00.000Z',
  });
  providerPayment.paymentDate = '2026-01-20';
  providerPayment.dueDate = '2026-01-31';
  await webhook();
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-01T00:00:00.000Z');
});

test('round7b: chargeback revokes the current paid period', async () => {
  await webhook();
  assert.equal(documents.get(userPath).assinatura, 'ATIVA');
  providerPayment.status = 'CHARGEBACK_REQUESTED';
  await webhook('PAYMENT_CHARGEBACK_REQUESTED');
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
});

test('round7b: legacy users-only doc receives the webhook write', async () => {
  documents.delete(userPath);
  documents.set('users/test-user', { assinatura: 'INATIVA', nome: 'Legado' });
  await webhook();
  assert.equal(documents.get('users/test-user').assinatura, 'ATIVA');
  assert.equal(documents.get('users/test-user').nome, 'Legado');
  assert.equal(documents.has(userPath), false);
});

// ---------------------------------------------------------------------------
// Reconciliação de webhook perdido + cancelamento da renovação
// ---------------------------------------------------------------------------

test('reconcile credits a confirmed payment whose webhook was lost, exactly once', async () => {
  documents.set(userPath, { assinatura: 'EXPIRADA', subscriptionId: 'sub_test', dataExpiracao: '2026-01-15T00:00:00.000Z' });
  providerPaymentsList = [
    { id: 'pay_lost', status: 'CONFIRMED', externalReference: 'test-user', subscription: 'sub_test', billingType: 'PIX', value: 13, paymentDate: '2026-01-31', dueDate: '2026-01-31' },
    { id: 'pay_pending', status: 'PENDING', externalReference: 'test-user', subscription: 'sub_test', dueDate: '2026-02-28' },
  ];
  const first = await reconcile();
  assert.equal(first.status, 200);
  assert.equal(first.body.credited, 1);
  assert.equal(documents.get(userPath).assinatura, 'ATIVA');
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-01T00:00:00.000Z');
  // Segunda chamada (e o webhook tardio) não creditam de novo.
  const second = await reconcile();
  assert.equal(second.body.credited, 0);
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-01T00:00:00.000Z');
  providerPayment = { id: 'pay_lost', externalReference: 'test-user', subscription: 'sub_test', status: 'RECEIVED', paymentDate: '2026-01-31', dueDate: '2026-01-31' };
  // O detalhe da cobrança no fixture é /payments/pay_test; simula a
  // reentrega reusando o id conhecido com o mesmo marcador já gravado.
  documents.set(`${userPath}/asaasPayments/pay_test`, documents.get(`${userPath}/asaasPayments/pay_lost`));
  await webhook();
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-01T00:00:00.000Z');
});

test('reconcile never credits another user, pending or overdue payments, and never revokes', async () => {
  const user = { assinatura: 'ATIVA', subscriptionId: 'sub_test', dataExpiracao: '2027-01-01T00:00:00.000Z', asaasPaymentId: 'pay_current' };
  documents.set(userPath, user);
  providerPaymentsList = [
    { id: 'pay_other', status: 'RECEIVED', externalReference: 'another-user', subscription: 'sub_test', paymentDate: '2026-01-31' },
    { id: 'pay_overdue', status: 'OVERDUE', externalReference: 'test-user', subscription: 'sub_test', dueDate: '2026-01-31' },
    { id: 'pay_refunded', status: 'REFUNDED', externalReference: 'test-user', subscription: 'sub_test', paymentDate: '2026-01-31' },
  ];
  const result = await reconcile();
  assert.equal(result.status, 200);
  assert.equal(result.body.credited, 0);
  assert.deepEqual(documents.get(userPath), user);
});

test('reconcile finds an orphan subscription by externalReference and requires auth', async () => {
  documents.set(userPath, { assinatura: 'INATIVA' });
  subscriptionSearchResults = [
    { id: 'sub_test', externalReference: 'test-user', status: 'ACTIVE' },
    { id: 'sub_alheia', externalReference: 'another-user', status: 'ACTIVE' },
  ];
  providerPaymentsList = [
    { id: 'pay_orphan', status: 'RECEIVED', externalReference: 'test-user|PLUS', subscription: 'sub_test', billingType: 'CREDIT_CARD', value: 16, paymentDate: '2026-01-31' },
  ];
  assert.equal((await reconcile({ force: true }, { authorization: '' })).status, 401);
  const result = await reconcile();
  assert.equal(result.body.credited, 1);
  assert.equal(documents.get(userPath).plano, 'plus');
  assert.equal(documents.get(userPath).subscriptionId, 'sub_test');
});

test('reconcile without any subscription is an honest no-op', async () => {
  documents.set(userPath, { assinatura: 'INATIVA' });
  const result = await reconcile();
  assert.equal(result.status, 200);
  assert.equal(result.body.credited, 0);
  assert.equal(result.body.reason, 'no_subscription');
});

test('cancel deletes recurrence in Asaas and keeps the paid period untouched', async () => {
  documents.set(userPath, {
    assinatura: 'ATIVA', subscriptionId: 'sub_test',
    dataExpiracao: '2027-02-01T00:00:00.000Z', plano: 'standard',
  });
  const result = await cancel();
  assert.equal(result.status, 200);
  assert.equal(result.body.cancelled, true);
  assert.equal(result.body.accessUntil, '2027-02-01T00:00:00.000Z');
  assert.equal(deleteCalls, 1);
  const user = documents.get(userPath);
  assert.equal(user.assinatura, 'ATIVA');
  assert.equal(user.dataExpiracao, '2027-02-01T00:00:00.000Z');
  assert.equal(user.subscriptionCancelAtPeriodEnd, true);
  assert.equal(user.cancelledSubscriptionId, 'sub_test');
  assert.ok(user.subscriptionCancelledAt);
  assert.ok(user.subscriptionHistory.some(e => e.type === 'cancellation'));
  // Idempotente: segundo clique não apaga de novo nem muda o período.
  const again = await cancel();
  assert.equal(again.body.alreadyCancelled, true);
  assert.equal(deleteCalls, 1);
  assert.equal(documents.get(userPath).dataExpiracao, '2027-02-01T00:00:00.000Z');
});

test('cancel without recurrence or vitalicio is refused honestly', async () => {
  documents.set(userPath, { assinatura: 'ATIVA', dataExpiracao: '2027-02-01T00:00:00.000Z' });
  assert.equal((await cancel()).status, 400);
  documents.set(userPath, { assinatura: 'ATIVA', subscriptionId: 'sub_test', tipoAcesso: 'vitalicio' });
  assert.equal((await cancel()).status, 400);
  assert.equal((await cancel({ authorization: '' })).status, 401);
  assert.equal(deleteCalls, 0);
});

test('resubscribe after cancel creates a new subscription and clears the cancellation mark', async () => {
  documents.set(userPath, {
    assinatura: 'ATIVA', subscriptionId: 'sub_test', dataExpiracao: '2027-02-01T00:00:00.000Z',
    subscriptionCancelledAt: '2026-12-15T00:00:00.000Z', subscriptionCancelAtPeriodEnd: true,
    cancelledSubscriptionId: 'sub_test', valorMensalidade: 13,
  });
  subscriptionStatus = 'INACTIVE';
  subscriptionDeleted = true;
  const result = await subscribe({ plan: 'standard', billingType: 'PIX' });
  assert.equal(result.status, 200);
  assert.equal(subscriptionCalls.length, 1);
  assert.equal(subscriptionCalls[0].method, 'POST');
  const user = documents.get(userPath);
  assert.equal(user.subscriptionCancelledAt, null);
  assert.equal(user.subscriptionCancelAtPeriodEnd, false);
  assert.equal(user.cancelledSubscriptionId, null);
  // Período pago anterior não é encurtado pela nova assinatura pendente.
  assert.equal(user.dataExpiracao, '2027-02-01T00:00:00.000Z');
});

test('resubscribe also works when Asaas already forgot the cancelled subscription (404)', async () => {
  documents.set(userPath, {
    assinatura: 'EXPIRADA', subscriptionId: 'sub_test', dataExpiracao: '2026-01-01T00:00:00.000Z',
    subscriptionCancelledAt: '2026-12-15T00:00:00.000Z', cancelledSubscriptionId: 'sub_test',
    valorMensalidade: 13,
  });
  subscriptionStatus = 'NOT_FOUND';
  const result = await subscribe({ plan: 'standard', billingType: 'PIX' });
  assert.equal(result.status, 200);
  assert.equal(subscriptionCalls[0].method, 'POST');
});

test('webhook of cancelled subscription neither revokes the paid period nor reactivates recurrence', async () => {
  documents.set(userPath, {
    assinatura: 'ATIVA', subscriptionId: 'sub_test', asaasPaymentId: 'pay_current',
    dataExpiracao: '2027-02-01T00:00:00.000Z',
    subscriptionCancelledAt: '2026-12-15T00:00:00.000Z', subscriptionCancelAtPeriodEnd: true,
    cancelledSubscriptionId: 'sub_test',
  });
  // Fatura pendente apagada junto com a assinatura: não derruba o período.
  providerPayment = { id: 'pay_test', externalReference: 'test-user', subscription: 'sub_test', status: 'PENDING', deleted: true };
  assert.equal((await webhook('PAYMENT_DELETED')).status, 200);
  assert.equal(documents.get(userPath).assinatura, 'ATIVA');
  assert.equal(documents.get(userPath).dataExpiracao, '2027-02-01T00:00:00.000Z');
  // Pagamento tardio da assinatura cancelada credita o período pago,
  // mas a marca de cancelamento permanece (recorrência não volta).
  providerPayment = { id: 'pay_late', externalReference: 'test-user', subscription: 'sub_test', status: 'RECEIVED', paymentDate: '2027-01-20', dueDate: '2027-01-20', billingType: 'PIX', value: 13 };
  assert.equal((await webhook('PAYMENT_RECEIVED', { id: 'pay_late' })).status, 200);
  const user = documents.get(userPath);
  assert.equal(user.assinatura, 'ATIVA');
  assert.ok(new Date(user.dataExpiracao).getTime() > new Date('2027-02-01T00:00:00.000Z').getTime());
  assert.equal(user.subscriptionCancelAtPeriodEnd, true);
  assert.equal(user.cancelledSubscriptionId, 'sub_test');
});

// ---------------------------------------------------------------------------
// Janela PIX de ~1 dia (alinhamento fatura × acesso) + cartão recusado
// anunciando sucesso. Criar assinatura/QR não é pagamento confirmado.
// ---------------------------------------------------------------------------

const cardCheckout = {
  billingType: 'CREDIT_CARD',
  creditCard: { holderName: 'TESTE', number: '4111111111111111', expiryMonth: '12', expiryYear: '2030', ccv: '123' },
  creditCardHolderInfo: { name: 'TESTE', email: 'test@example.invalid', cpfCnpj: '12345678901', postalCode: '01001000', addressNumber: '10', mobilePhone: '11999999999' },
};
const pendingCharge = (overrides = {}) => ({
  id: 'pay_test', status: 'PENDING', externalReference: 'test-user',
  subscription: 'sub_test', billingType: 'CREDIT_CARD', value: 12,
  dueDate: new Date().toISOString().split('T')[0], ...overrides,
});

test('pix window: first payment anchors access to invoice due date, not payment date', async () => {
  documents.set(userPath, { assinatura: 'INATIVA', valorMensalidade: 13 });
  // Assinatura criada hoje, fatura vence amanhã (16), cliente paga hoje (15):
  // acesso até 16/fev + 1 dia de graça — cobre o vencimento da próxima
  // fatura (16/fev) em vez de expirar na véspera.
  providerPayment = {
    id: 'pay_test', externalReference: 'test-user', subscription: 'sub_test',
    status: 'RECEIVED', billingType: 'PIX', value: 13,
    paymentDate: '2026-01-15', dueDate: '2026-01-16',
  };
  await webhook();
  assert.equal(documents.get(userPath).dataExpiracao, '2026-02-17T00:00:00.000Z');
});

test('pix window: already-misaligned base is repaired in one cycle, grace never accumulates', async () => {
  // Base antiga: acesso expira 31/jan, fatura vence 01/fev (janela de 1 dia).
  // Pagando adiantado em 20/jan, o novo acesso ancora em 01/fev+1mês+graça.
  documents.set(userPath, {
    assinatura: 'ATIVA', subscriptionId: 'sub_test',
    asaasPaymentDate: '2025-12-31', dataExpiracao: '2026-01-31T00:00:00.000Z',
  });
  providerPayment = {
    id: 'pay_test', externalReference: 'test-user', subscription: 'sub_test',
    status: 'RECEIVED', billingType: 'PIX', value: 13,
    paymentDate: '2026-01-20', dueDate: '2026-02-01',
  };
  await webhook();
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-02T00:00:00.000Z');
  // Ciclo seguinte: expiry 02/mar é só a graça após o vencimento 01/mar;
  // pagar em 25/fev ancora em 01/mar (expiry 02/abr), sem +1 dia acumulado.
  providerPayment = {
    id: 'pay_next', externalReference: 'test-user', subscription: 'sub_test',
    status: 'RECEIVED', billingType: 'PIX', value: 13,
    paymentDate: '2026-02-25', dueDate: '2026-03-01',
  };
  await webhook('PAYMENT_RECEIVED', { id: 'pay_next' });
  assert.equal(documents.get(userPath).dataExpiracao, '2026-04-02T00:00:00.000Z');
});

test('pix window: late payment still gets a full month from payment, early far invoice grants no extra months', async () => {
  documents.set(userPath, { assinatura: 'EXPIRADA', valorMensalidade: 13 });
  providerPayment = {
    id: 'pay_test', externalReference: 'test-user', subscription: 'sub_test',
    status: 'RECEIVED', billingType: 'PIX', value: 13,
    paymentDate: '2026-02-10', dueDate: '2026-02-01',
  };
  await webhook();
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-11T00:00:00.000Z');
  // Fatura com vencimento distante sem período vigente colado não ancora:
  // vale pago+1mês+graça, não dueDate+1mês.
  documents.set(userPath, { assinatura: 'INATIVA', valorMensalidade: 13 });
  providerPayment = {
    id: 'pay_far', externalReference: 'test-user', subscription: 'sub_test',
    status: 'RECEIVED', billingType: 'PIX', value: 13,
    paymentDate: '2026-02-10', dueDate: '2026-03-20',
  };
  await webhook('PAYMENT_RECEIVED', { id: 'pay_far' });
  assert.equal(documents.get(userPath).dataExpiracao, '2026-03-11T00:00:00.000Z');
});

test('card: success only with CONFIRMED charge, credited synchronously', async () => {
  documents.set(userPath, { assinatura: 'INATIVA', valorMensalidade: 13 });
  providerPaymentsList = [pendingCharge()];
  const result = await subscribe({ plan: 'standard', ...cardCheckout });
  assert.equal(result.status, 200);
  assert.equal(result.body.paymentConfirmed, true);
  assert.equal(result.body.paymentStatus, 'CONFIRMED');
  assert.equal(payWithCardCalls.length, 1);
  const user = documents.get(userPath);
  assert.equal(user.assinatura, 'ATIVA');
  assert.ok(new Date(user.dataExpiracao).getTime() > Date.now());
  assert.equal(user.subscriptionId, 'sub_test');
  // Webhook tardio da mesma cobrança não credita segundo período.
  providerPayment = {
    id: 'pay_test', externalReference: 'test-user', subscription: 'sub_test',
    status: 'CONFIRMED', billingType: 'CREDIT_CARD', value: 12,
    paymentDate: new Date().toISOString().split('T')[0],
    dueDate: new Date().toISOString().split('T')[0],
  };
  const expiry = user.dataExpiracao;
  await webhook('PAYMENT_CONFIRMED');
  assert.equal(documents.get(userPath).dataExpiracao, expiry);
});

test('card: declined charge is honest 402, no access, retry reuses the same subscription', async () => {
  documents.set(userPath, { assinatura: 'INATIVA', valorMensalidade: 13 });
  providerPaymentsList = [pendingCharge()];
  cardChargeHttpStatus = 400;
  const refused = await subscribe({ plan: 'standard', ...cardCheckout });
  assert.equal(refused.status, 402);
  assert.equal(refused.body.success, false);
  assert.equal(refused.body.paymentConfirmed, false);
  assert.match(refused.body.error, /recusado/);
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
  // Assinatura persistida: retry é PUT na mesma, nunca uma segunda órfã.
  assert.equal(documents.get(userPath).subscriptionId, 'sub_test');
  cardChargeHttpStatus = 200;
  const retry = await subscribe({ plan: 'standard', ...cardCheckout });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.paymentConfirmed, true);
  assert.deepEqual(subscriptionCalls.map(c => c.method), ['POST', 'PUT']);
  assert.equal(documents.get(userPath).assinatura, 'ATIVA');
});

test('card: risk analysis is pending, never success, and does not charge again', async () => {
  documents.set(userPath, { assinatura: 'INATIVA', valorMensalidade: 13 });
  providerPaymentsList = [pendingCharge({ status: 'AWAITING_RISK_ANALYSIS' })];
  const result = await subscribe({ plan: 'standard', ...cardCheckout });
  assert.equal(result.status, 200);
  assert.equal(result.body.paymentConfirmed, false);
  assert.equal(result.body.pending, true);
  assert.equal(result.body.paymentStatus, 'AWAITING_RISK_ANALYSIS');
  assert.equal(payWithCardCalls.length, 0);
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
});

test('card: swapping card during a paid period updates the card without charging now', async () => {
  const expiry = new Date(Date.now() + 20 * 86400000).toISOString();
  documents.set(userPath, {
    assinatura: 'ATIVA', subscriptionId: 'sub_test', valorMensalidade: 13, dataExpiracao: expiry,
  });
  subscriptionBillingType = 'CREDIT_CARD';
  subscriptionValue = 12;
  providerPaymentsList = [pendingCharge({ dueDate: expiry.split('T')[0] })];
  const result = await subscribe({ plan: 'standard', ...cardCheckout });
  assert.equal(result.status, 200);
  assert.equal(result.body.cardUpdated, true);
  assert.equal(result.body.paymentConfirmed, false);
  assert.equal(payWithCardCalls.length, 0);
  assert.equal(documents.get(userPath).dataExpiracao, expiry);
});

test('card: pix-to-card switch charges the existing pending invoice; plus expired grants plus only on confirmation', async () => {
  documents.set(userPath, {
    assinatura: 'EXPIRADA', subscriptionId: 'sub_test', valorMensalidade: 13,
    dataExpiracao: '2026-01-01T00:00:00.000Z',
  });
  subscriptionBillingType = 'PIX';
  providerPaymentsList = [pendingCharge({ billingType: 'PIX', value: 13 })];
  const switched = await subscribe({ plan: 'standard', ...cardCheckout });
  assert.equal(switched.body.paymentConfirmed, true);
  assert.equal(subscriptionCalls[0].method, 'PUT');
  assert.equal(subscriptionCalls[0].payload.billingType, 'CREDIT_CARD');
  assert.equal(payWithCardCalls.length, 1);

  documents.set(userPath, {
    assinatura: 'EXPIRADA', subscriptionId: 'sub_test', valorMensalidade: 13,
    dataExpiracao: '2026-01-01T00:00:00.000Z',
  });
  subscriptionOwner = 'test-user';
  providerPaymentsList = [pendingCharge({ id: 'pay_plus', externalReference: 'test-user|PLUS', value: 16 })];
  cardChargeHttpStatus = 400;
  const refusedPlus = await subscribe({ plan: 'plus', ...cardCheckout });
  assert.equal(refusedPlus.status, 402);
  assert.notEqual(documents.get(userPath).plano, 'plus');
  cardChargeHttpStatus = 200;
  const plus = await subscribe({ plan: 'plus', ...cardCheckout });
  assert.equal(plus.body.paymentConfirmed, true);
  assert.equal(documents.get(userPath).plano, 'plus');
  assert.equal(documents.get(userPath).assinatura, 'ATIVA');
});

test('card: resubscribe after cancellation charges now and stacks on the paid period', async () => {
  const expiry = new Date(Date.now() + 20 * 86400000).toISOString();
  documents.set(userPath, {
    assinatura: 'ATIVA', subscriptionId: 'sub_test', valorMensalidade: 13,
    dataExpiracao: expiry,
    subscriptionCancelledAt: new Date().toISOString(),
    subscriptionCancelAtPeriodEnd: true, cancelledSubscriptionId: 'sub_test',
  });
  subscriptionStatus = 'INACTIVE';
  subscriptionDeleted = true;
  providerPaymentsList = [pendingCharge()];
  const result = await subscribe({ plan: 'standard', ...cardCheckout });
  assert.equal(result.body.paymentConfirmed, true);
  assert.equal(payWithCardCalls.length, 1);
  const user = documents.get(userPath);
  assert.ok(new Date(user.dataExpiracao).getTime() > new Date(expiry).getTime() + 27 * 86400000);
  assert.equal(user.subscriptionCancelledAt, null);
});

test('pix: generated QR is pending, never confirmed success', async () => {
  documents.set(userPath, { assinatura: 'INATIVA', valorMensalidade: 13 });
  const result = await subscribe({ plan: 'standard', billingType: 'PIX' });
  assert.equal(result.status, 200);
  assert.ok(result.body.pixQrCode);
  assert.equal(result.body.paymentConfirmed, false);
  assert.equal(result.body.paymentStatus, 'PENDING');
  assert.equal(documents.get(userPath).assinatura, 'INATIVA');
});

test('paywall guard: success alert only under paymentConfirmed, card pending stays honest', () => {
  const fs = require('node:fs');
  const paywall = fs.readFileSync(path.resolve(__dirname, '../src/components/PaywallModal.tsx'), 'utf8');
  const confirmedAt = paywall.indexOf('if (data.paymentConfirmed)');
  const successAt = paywall.indexOf('Assinatura confirmada com sucesso!');
  assert.ok(confirmedAt > -1 && successAt > confirmedAt, 'sucesso só após paymentConfirmed');
  assert.match(paywall, /data\.cardUpdated/);
  assert.match(paywall, /AWAITING_RISK_ANALYSIS/);
  assert.match(paywall, /ainda não foi liberado/);
  // Nenhum sucesso incondicional por método de pagamento.
  assert.doesNotMatch(paywall, /else if \(method === 'CREDIT_CARD'\) \{\s*alert/);
});
