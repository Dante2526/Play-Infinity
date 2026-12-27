const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
process.env.ASAAS_API_KEY = 'test-key';

async function loadTs(rel, virtualName) {
  const out = await esbuild.build({
    entryPoints: [path.join(ROOT, rel)],
    bundle: true, format: 'cjs', platform: 'node', packages: 'external', write: false,
  });
  const filename = path.join(ROOT, 'tests', virtualName);
  const m = new Module(filename, module);
  m.filename = filename; m.paths = module.paths;
  m._compile(out.outputFiles[0].text, filename);
  return m.exports;
}

let RD, POP;
const nativeFetch = global.fetch;
let documents, subscriptions, transactionQueue;

function snapshot(p) {
  const data = documents.get(p);
  return { exists: data !== undefined, id: p.split('/').pop(), data: () => data && structuredClone(data) };
}
function ref(p) {
  return {
    id: p.split('/').pop(), path: p,
    collection: (name) => collection(`${p}/${name}`),
    get: async () => snapshot(p),
    set: async (data, options) => {
      const prev = options?.merge ? documents.get(p) : {};
      documents.set(p, { ...prev, ...structuredClone(data) });
    },
  };
}
function collection(name) {
  return {
    doc: (id) => ref(`${name}/${id}`),
    where: (field, _op, value) => ({
      get: async () => {
        const docs = [];
        for (const [p, data] of documents) {
          if (p.startsWith(`${name}/`) && p.split('/').length === name.split('/').length + 1 && data[field] === value) {
            docs.push({ id: p.split('/').pop(), data: () => structuredClone(data) });
          }
        }
        return { forEach: (fn) => docs.forEach(fn), docs, empty: docs.length === 0 };
      },
    }),
    get: async () => {
      const docs = [];
      for (const [p, data] of documents) {
        if (p.startsWith(`${name}/`) && p.split('/').length === name.split('/').length + 1) {
          docs.push({ id: p.split('/').pop(), data: () => structuredClone(data) });
        }
      }
      return { forEach: (fn) => docs.forEach(fn), docs, empty: docs.length === 0 };
    },
  };
}
const db = {
  collection,
  runTransaction(callback) {
    const operation = transactionQueue.then(async () => {
      const pending = [];
      const result = await callback({
        get: async (document) => snapshot(document.path),
        set: (document, data, options) => pending.push({ document, data, options }),
      });
      for (const { document, data, options } of pending) {
        const prev = options?.merge ? documents.get(document.path) : {};
        documents.set(document.path, { ...prev, ...structuredClone(data) });
      }
      return result;
    });
    transactionQueue = operation.catch(() => {});
    return operation;
  },
};

function seedUser(uid, data) { documents.set(`usuarios/${uid}`, data); }
function seedSub(id, data) { subscriptions.set(id, { id, status: 'ACTIVE', deleted: false, billingType: 'PIX', nextDueDate: '2027-01-10', ...data }); }
const credit = (indicatedId) => documents.get(`referral_credits/${indicatedId}`);

before(async () => {
  RD = await loadTs('server/services/referralDiscount.ts', 'virtual-referral-discount.cjs');
  POP = await loadTs('src/utils/appPopups.ts', 'virtual-app-popups.cjs');
  global.fetch = async (input, options = {}) => {
    const url = new URL(input);
    const m = url.pathname.match(/\/subscriptions\/(.+)$/);
    if (m) {
      const sub = subscriptions.get(decodeURIComponent(m[1]));
      if (!sub) return Response.json({}, { status: 404 });
      if (options.method === 'PUT') {
        const payload = JSON.parse(options.body);
        if (payload.value != null) sub.value = payload.value;
        return Response.json({ id: sub.id });
      }
      return Response.json(structuredClone(sub));
    }
    return Response.json({}, { status: 404 });
  };
});
after(() => { global.fetch = nativeFetch; });

function reset() {
  documents = new Map(); subscriptions = new Map(); transactionQueue = Promise.resolve();
}

test('indicado pagou 1ª mensalidade: R$2 aplicado na próxima fatura e mês seguinte volta ao normal', async () => {
  reset();
  seedUser('indicador', { nome: 'Ana', email: 'ana@x.invalid', plano: 'standard', valorMensalidade: 13, subscriptionId: 'sub_ana' });
  seedSub('sub_ana', { externalReference: 'indicador', value: 13 });
  const indicated = { nome: 'Beto', email: 'beto@x.invalid', referredBy: 'indicador', referredByName: 'Ana' };

  const out = await RD.grantReferralCreditOnFirstPayment(db, 'beto', indicated, { id: 'pay_beto_1', value: 13 });
  assert.equal(out.granted, true);
  assert.equal(credit('beto').status, 'applied');
  assert.equal(credit('beto').fullValue, 13);
  assert.equal(credit('beto').appliedValue, 11);
  assert.equal(credit('beto').validUntil, '2027-01-10');
  assert.equal(subscriptions.get('sub_ana').value, 11);
  assert.equal(documents.get('usuarios/indicador').referralDiscountSummary.applied, 1);

  // Webhook duplicado/reconciliação não concede de novo.
  const dup = await RD.grantReferralCreditOnFirstPayment(db, 'beto', indicated, { id: 'pay_beto_1', value: 13 });
  assert.equal(dup.granted, false);
  assert.equal(subscriptions.get('sub_ana').value, 11);

  // Pagamento em valor cheio não consome; o com desconto consome e restaura.
  await RD.markReferralDiscountUsedOnPayment(db, 'indicador', { id: 'pay_full', value: 13 });
  assert.equal(credit('beto').status, 'applied');
  await RD.markReferralDiscountUsedOnPayment(db, 'indicador', { id: 'pay_ana_jan', value: 11 });
  assert.equal(credit('beto').status, 'used');
  assert.equal(subscriptions.get('sub_ana').value, 13);
});

test('várias indicações: um crédito por ciclo, sem zerar a mensalidade', async () => {
  reset();
  seedUser('ind', { nome: 'Ana', email: 'ana@x.invalid', plano: 'plus', valorMensalidade: 17, subscriptionId: 'sub1' });
  seedSub('sub1', { externalReference: 'ind|PLUS', value: 17 });
  await RD.grantReferralCreditOnFirstPayment(db, 'a1', { email: 'a1@x.invalid', referredBy: 'ind' }, { id: 'p1', value: 13 });
  await RD.grantReferralCreditOnFirstPayment(db, 'a2', { email: 'a2@x.invalid', referredBy: 'ind' }, { id: 'p2', value: 13 });
  assert.equal(credit('a1').status, 'applied');
  assert.equal(credit('a2').status, 'pending');
  assert.equal(subscriptions.get('sub1').value, 15);

  await RD.markReferralDiscountUsedOnPayment(db, 'ind', { id: 'pay_ind_1', value: 15 });
  assert.equal(credit('a1').status, 'used');
  assert.equal(credit('a2').status, 'applied');
  assert.equal(subscriptions.get('sub1').value, 15);

  await RD.markReferralDiscountUsedOnPayment(db, 'ind', { id: 'pay_ind_2', value: 15 });
  assert.equal(credit('a2').status, 'used');
  assert.equal(subscriptions.get('sub1').value, 17);
});

test('sem recorrência (teste/manual): pendente entra no checkout; cancelamento devolve p/ pendente', async () => {
  reset();
  seedUser('ind', { nome: 'Ana', email: 'ana@x.invalid', tipoAcesso: 'teste' });
  await RD.grantReferralCreditOnFirstPayment(db, 'a1', { email: 'a1@x.invalid', referredBy: 'ind' }, { id: 'p1', value: 13 });
  assert.equal(credit('a1').status, 'pending');

  const peeked = await RD.peekReferralDiscountForCheckout(db, 'ind', documents.get('usuarios/ind'));
  assert.equal(peeked.id, 'a1');
  await RD.attachReferralDiscountToSubscription(db, 'ind', 'a1', 'sub_new', 12, 10, 'CREDIT_CARD', 'standard');
  assert.equal(credit('a1').status, 'applied');
  assert.equal(credit('a1').appliedValue, 10);

  // Cancelou antes de pagar a fatura com desconto: volta a pendente.
  documents.set('usuarios/ind', { ...documents.get('usuarios/ind'), subscriptionId: 'sub_new', subscriptionCancelledAt: new Date().toISOString() });
  await RD.syncReferralDiscountBilling(db, 'ind');
  assert.equal(credit('a1').status, 'pending');
});

test('estorno do indicado revoga não usado e restaura; usado fica registrado', async () => {
  reset();
  seedUser('ind', { nome: 'Ana', email: 'ana@x.invalid', valorMensalidade: 9.9, subscriptionId: 'sub1' });
  seedSub('sub1', { externalReference: 'ind', value: 9.9 });
  await RD.grantReferralCreditOnFirstPayment(db, 'a1', { email: 'a1@x.invalid', referredBy: 'ind' }, { id: 'p1', value: 13 });
  assert.equal(subscriptions.get('sub1').value, 7.9);
  await RD.revokeReferralCreditForRefundedPayment(db, 'a1', 'p1', 'PAYMENT_REFUNDED');
  assert.equal(credit('a1').status, 'revoked');
  assert.equal(subscriptions.get('sub1').value, 9.9);

  // Indicado paga de verdade depois: crédito renasce.
  await RD.grantReferralCreditOnFirstPayment(db, 'a1', { email: 'a1@x.invalid', referredBy: 'ind' }, { id: 'p2', value: 13 });
  assert.equal(credit('a1').status, 'applied');
  await RD.markReferralDiscountUsedOnPayment(db, 'ind', { id: 'pay_ind', value: 7.9 });
  assert.equal(credit('a1').status, 'used');
  await RD.revokeReferralCreditForRefundedPayment(db, 'a1', 'p2', 'PAYMENT_CHARGEBACK_REQUESTED');
  assert.equal(credit('a1').status, 'used');
  assert.ok(credit('a1').refundAfterUseAt);
});

test('autoindicação, vitalício e indicador inexistente não geram desconto utilizável', async () => {
  reset();
  seedUser('ind', { nome: 'Ana', email: 'ana@x.invalid', valorMensalidade: 13 });
  let out = await RD.grantReferralCreditOnFirstPayment(db, 'ind', { email: 'ana@x.invalid', referredBy: 'ind' }, { id: 'p0', value: 13 });
  assert.equal(out.status, 'revoked');
  out = await RD.grantReferralCreditOnFirstPayment(db, 'a9', { email: 'ana@x.invalid', referredBy: 'ind' }, { id: 'p9', value: 13 });
  assert.equal(out.status, 'revoked');
  assert.equal(credit('a9').revokeReason, 'autoindicacao');

  seedUser('vit', { nome: 'Vitor', email: 'vit@x.invalid', tipoAcesso: 'vitalicio' });
  out = await RD.grantReferralCreditOnFirstPayment(db, 'a8', { email: 'a8@x.invalid', referredBy: 'vit' }, { id: 'p8', value: 13 });
  assert.equal(out.status, 'not_applicable');

  out = await RD.grantReferralCreditOnFirstPayment(db, 'a7', { email: 'a7@x.invalid', referredBy: 'sumiu' }, { id: 'p7', value: 13 });
  assert.equal(out.status, 'revoked');
  assert.equal(credit('a7').revokeReason, 'indicador_nao_encontrado');
});

test('valores cheios por plano/método e teto mínimo da cobrança', () => {
  assert.equal(RD.fullMonthlyValue({ plano: 'standard', valorMensalidade: 13 }, 'u', 'PIX'), 13);
  assert.equal(RD.fullMonthlyValue({ plano: 'standard', valorMensalidade: 13 }, 'u', 'CREDIT_CARD'), 12);
  assert.equal(RD.fullMonthlyValue({ plano: 'standard', valorMensalidade: 12.99 }, 'u', 'PIX'), 12.99);
  assert.equal(RD.fullMonthlyValue({ plano: 'standard', valorMensalidade: 12.99 }, 'u', 'CREDIT_CARD'), 11.99);
  assert.equal(RD.fullMonthlyValue({ plano: 'standard' }, 'u', 'PIX'), 12.99);
  assert.equal(RD.fullMonthlyValue({ plano: 'plus', valorMensalidade: 17 }, 'u|PLUS', 'CREDIT_CARD'), 16);
  assert.equal(RD.fullMonthlyValue({ plano: 'standard', valorMensalidade: 9.9 }, 'u', 'CREDIT_CARD'), 8.9);
  assert.deepEqual(RD.computeDiscountedValue(13), { discountedValue: 11, discount: 2 });
  assert.deepEqual(RD.computeDiscountedValue(12.99), { discountedValue: 10.99, discount: 2 });
  assert.deepEqual(RD.computeDiscountedValue(11.99), { discountedValue: 9.99, discount: 2 });
  assert.deepEqual(RD.computeDiscountedValue(2.5), { discountedValue: 1, discount: 1.5 });
});

test('pop-ups: indicação, quadrinhos e voz ligados por padrão, exemplos desligados, fechar some na sessão', () => {
  const defaults = POP.mergeAppPopupsConfig(null);
  assert.equal(defaults.find((p) => p.id === 'indicacao').enabled, true);
  const quadrinhos = defaults.find((p) => p.id === 'quadrinhos');
  assert.equal(quadrinhos.template, 'comics');
  assert.equal(quadrinhos.enabled, true);
  assert.equal(quadrinhos.ctaLabel, 'Quero ver');
  assert.match(quadrinhos.title, /Quadrinhos/);
  assert.match(quadrinhos.body, /testar a leitura por 30 minutos, uma vez/, 'popup menciona o teste de 30 min');
  assert.match(quadrinhos.body, /teste começa ao tocar em Quero ver/, 'clique que ativa é avisado');
  assert.match(quadrinhos.body, /Plano Plus/);
  assert.match(quadrinhos.body, /R\$ 17\/mês/);
  assert.deepEqual(defaults.filter((p) => p.enabled).map((p) => p.id), ['indicacao', 'quadrinhos', 'voz']);
  assert.ok(defaults.length >= 6);

  // Config antiga salva sem o quadrinhos: ele entra pelo padrão ligado.
  const oldSaved = POP.mergeAppPopupsConfig({ popups: [{ id: 'indicacao', enabled: true }] });
  assert.equal(oldSaved.find((p) => p.id === 'quadrinhos').enabled, true);

  const merged = POP.mergeAppPopupsConfig({ popups: [
    { id: 'indicacao', enabled: false, title: '  ', body: 'Texto novo', ctaLabel: 'Copiar', updatedAt: '2026-12-18T00:00:00Z' },
    { id: 'quadrinhos', enabled: false },
    { id: 'manutencao', enabled: true, title: 'Manutenção domingo', body: 'Das 2h às 4h', ctaLabel: 'Ok' },
    { id: 'desconhecido', enabled: true },
  ] });
  assert.equal(merged.find((p) => p.id === 'quadrinhos').enabled, false, 'admin desliga o quadrinhos');
  assert.equal(merged.find((p) => p.id === 'indicacao').enabled, false);
  assert.equal(merged.find((p) => p.id === 'indicacao').body, 'Texto novo');
  assert.match(merged.find((p) => p.id === 'indicacao').title, /R\$ 2/);

  const dismissed = new Set([POP.popupDismissKey('u1', merged.find((p) => p.id === 'manutencao'))]);
  const visible = POP.visibleAppPopups(merged, 'u1', (k) => dismissed.has(k));
  // Manutenção fechada na sessão; sobra só o card de voz (ligado por padrão).
  assert.deepEqual(visible.map((p) => p.id), ['voz']);
  // Outro usuário / nova sessão: manutenção volta (voz + manutenção).
  assert.deepEqual(POP.visibleAppPopups(merged, 'u2', () => false).map((p) => p.id), ['voz', 'manutencao']);
});

test('fiação: pagamento concede, webhook revoga, checkout aplica, admin lista, app mostra', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const payments = read('server/routes/payments.ts');
  assert.match(payments, /grantReferralCreditOnFirstPayment/);
  assert.match(payments, /firstSubscription = historyType === "first_subscription"/);
  assert.match(payments, /revokeReferralCreditForRefundedPayment/);
  assert.match(payments, /peekReferralDiscountForCheckout/);
  assert.match(payments, /\/api\/referral\/sync/);
  const adminOps = read('server/routes/adminOps.ts');
  assert.match(adminOps, /\/referral-credits/);
  assert.match(read('src/App.tsx'), /<AppPopup/);
  assert.match(read('src/App.tsx'), /onOpenComics=\{\(\) => navigateTo\(\{ type: 'comics' \}\)\}/, 'App passa onOpenComics navegando pra HQ');
  assert.match(read('src/pages/AdminPage.tsx'), /AdminPopupsReferrals/);
  assert.match(read('src/components/admin/AdminPopupsReferrals.tsx'), /popup\.template === "comics" \? "Quadrinhos/, 'label do quadrinhos no admin');
  const popup = read('src/components/AppPopup.tsx');
  assert.match(popup, /buildReferralLink/);
  assert.match(popup, /sessionStorage\.setItem\(popupDismissKey/);
  assert.match(popup, /current\.template === "comics"/);
  assert.match(popup, /isComics \? BookOpen/, 'ícone BookOpen no popup de HQ');
  assert.match(popup, /onClick=\{\(\) => void openComics\(\)\}/, 'CTA do HQ navega');
  assert.match(popup, /isReferral \|\| isComics \? "Agora não"/, 'secundário Agora não');
});
