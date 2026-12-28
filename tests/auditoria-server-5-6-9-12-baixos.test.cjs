// Auditoria server itens 5/6/9/10/11/12 + baixos (2026-12-17).
// Comportamental onde dá (extração do fonte real, sem rede/cobrança real);
// assert de fonte nos wrappers HTML gerados e nos tetos de leitura.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { loadProduction, ROOT } = require('./_prod-extract.cjs');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DAY = 24 * 3600 * 1000;

// --- fakes Firestore mínimos -------------------------------------------------
function fakeDb(docs) {
  const ref = (p) => ({
    path: p,
    collection: (name) => ({ doc: (id) => ref(`${p}/${name}/${id}`) }),
    get: async () => ({ exists: docs.has(p), data: () => docs.get(p) && structuredClone(docs.get(p)) }),
    set: async (data, opts) => {
      docs.set(p, { ...(opts?.merge ? docs.get(p) : {}), ...structuredClone(data) });
    },
  });
  const db = {
    collection: (name) => ({ doc: (id) => ref(`${name}/${id}`) }),
    runTransaction: async (cb) => {
      const pending = [];
      const result = await cb({
        get: async (r) => ({ exists: docs.has(r.path), data: () => docs.get(r.path) && structuredClone(docs.get(r.path)) }),
        set: (r, data, opts) => pending.push([r, data, opts]),
      });
      for (const [r, data, opts] of pending) {
        docs.set(r.path, { ...(opts?.merge ? docs.get(r.path) : {}), ...structuredClone(data) });
      }
      return result;
    },
  };
  return { db, ref };
}

// --- Item 10a: paymentDate date-only no mesmo dia credita --------------------
test('10a: cobrança nova date-only no mesmo dia do asaasPaymentDate ISO credita (e é idempotente)', async () => {
  const { applyConfirmedAsaasPayment } = loadProduction(
    'server/routes/payments.ts', ['applyConfirmedAsaasPayment'],
    { markReferralDiscountUsedOnPayment: async () => {}, grantReferralCreditOnFirstPayment: async () => {} });
  const today = new Date().toISOString().split('T')[0];
  const expiry = new Date(Date.now() + 20 * DAY).toISOString();
  const docs = new Map([['usuarios/u1', {
    assinatura: 'ATIVA', plano: 'standard', dataExpiracao: expiry,
    asaasPaymentDate: `${today}T15:00:00.000Z`, asaasPaymentId: 'pay_old',
    firstSubscribedAt: new Date(Date.now() - 40 * DAY).toISOString(),
    subscriptionHistory: [],
  }]]);
  const { db, ref } = fakeDb(docs);
  const payment = {
    id: 'pay_new', status: 'RECEIVED', value: 13, billingType: 'PIX',
    paymentDate: today, dueDate: new Date(Date.now() + DAY).toISOString().split('T')[0],
    subscription: 'sub_1',
  };
  const first = await applyConfirmedAsaasPayment(db, ref('usuarios/u1'), payment, false, 'RECEIVED');
  assert.equal(first.credited, true, 'date-only de hoje não é cobrança antiga');
  const after = docs.get('usuarios/u1');
  assert.ok(new Date(after.dataExpiracao).getTime() > new Date(expiry).getTime(), 'empilhou período');
  assert.equal(after.asaasPaymentDate, `${today}T15:00:00.000Z`, 'âncora não regride p/ meia-noite');
  const second = await applyConfirmedAsaasPayment(db, ref('usuarios/u1'), payment, false, 'RECEIVED');
  assert.equal(second.credited, false, 'mesma cobrança não credita duas vezes');
});

test('10a: date-only de dia anterior ao último pagamento não credita', async () => {
  const { applyConfirmedAsaasPayment } = loadProduction(
    'server/routes/payments.ts', ['applyConfirmedAsaasPayment'],
    { markReferralDiscountUsedOnPayment: async () => {}, grantReferralCreditOnFirstPayment: async () => {} });
  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - DAY).toISOString().split('T')[0];
  const expiry = new Date(Date.now() + 20 * DAY).toISOString();
  const docs = new Map([['usuarios/u1', {
    assinatura: 'ATIVA', plano: 'standard', dataExpiracao: expiry,
    asaasPaymentDate: `${today}T15:00:00.000Z`, subscriptionHistory: [],
  }]]);
  const { db, ref } = fakeDb(docs);
  const result = await applyConfirmedAsaasPayment(db, ref('usuarios/u1'), {
    id: 'pay_old2', status: 'RECEIVED', value: 13, billingType: 'PIX',
    paymentDate: yesterday, dueDate: yesterday, subscription: 'sub_1',
  }, false, 'RECEIVED');
  assert.equal(result.credited, false);
  assert.equal(docs.get('usuarios/u1').dataExpiracao, expiry);
});

// --- Item 5: pending definitivo limpa, transitório mantém --------------------
function loadUpgrade(fetchImpl) {
  return loadProduction('server/routes/payments.ts', ['handlePlusUpgradeDifference'], {
    getAsaasBaseUrl: () => 'https://asaas.test',
    getAsaasHeaders: () => ({}),
    plusMonthlyValue: (b) => (b === 'CREDIT_CARD' ? 16 : 17),
    parseFeeValue: (v) => (typeof v === 'number' ? v : null),
    PAID_ASAAS_STATUSES: ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'],
    applyConfirmedPlusUpgradePayment: async () => ({ credited: true }),
    syncPlusUpgradeBillingState: async () => {},
    resolveAsaasCustomer: async () => 'cus_1',
    fetchPixQrCode: async () => null,
    roundMoney: (v) => Number(v.toFixed(2)),
    PLUS_MONTHLY_PRICE: 17, CREDIT_CARD_DISCOUNT: 1, STANDARD_MONTHLY_PRICE: 12.99,
    fetch: fetchImpl,
  }).handlePlusUpgradeDifference;
}

function upgradeFixture(pendingResponse) {
  const expiry = new Date(Date.now() + 15 * DAY).toISOString();
  const docs = new Map([['usuarios/u1', {
    assinatura: 'ATIVA', plano: 'standard', dataExpiracao: expiry, valorMensalidade: 13,
    plusUpgradePending: { paymentId: 'pay_dead', amount: 4, billingType: 'PIX', cycleExpiry: expiry },
  }]]);
  const { db, ref } = fakeDb(docs);
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(`${opts.method || 'GET'} ${url}`);
    if ((opts.method || 'GET') === 'POST') {
      return { ok: true, status: 200, json: async () => ({ id: 'pay_new', status: 'PENDING', invoiceUrl: 'https://asaas.test/i' }) };
    }
    return pendingResponse;
  };
  const args = {
    db, userRef: ref('usuarios/u1'), userId: 'u1', email: 'u1@example.com',
    name: 'U', cpfCnpj: null, creditCard: null, creditCardHolderInfo: null,
    requestedBillingType: 'PIX',
  };
  return { docs, calls, args, fetchImpl };
}

test('5: pending com cobrança 404 limpa e gera cobrança nova (sem 409 eterno)', async () => {
  const { docs, calls, args, fetchImpl } = upgradeFixture(
    { ok: false, status: 404, json: async () => ({}) });
  const result = await loadUpgrade(fetchImpl)(args);
  assert.equal(result.status, 200);
  assert.equal(result.body.paymentId, 'pay_new');
  assert.equal(docs.get('usuarios/u1').plusUpgradePending.paymentId, 'pay_new');
  assert.ok(calls.some((c) => c.startsWith('POST ')), 'criou cobrança nova');
});

test('5: pending deleted/referência divergente limpa e gera cobrança nova', async () => {
  const { docs, args, fetchImpl } = upgradeFixture({
    ok: true, status: 200,
    json: async () => ({ id: 'pay_dead', status: 'PENDING', deleted: true, externalReference: 'outro|PLUS_UPGRADE' }),
  });
  const result = await loadUpgrade(fetchImpl)(args);
  assert.equal(result.status, 200);
  assert.equal(docs.get('usuarios/u1').plusUpgradePending.paymentId, 'pay_new');
});

test('5: pending com 5xx transitório mantém pendente e não cobra de novo', async () => {
  const { docs, calls, args, fetchImpl } = upgradeFixture(
    { ok: false, status: 502, json: async () => ({}) });
  const result = await loadUpgrade(fetchImpl)(args);
  assert.equal(result.status, 503);
  assert.equal(docs.get('usuarios/u1').plusUpgradePending.paymentId, 'pay_dead', 'pendente preservado');
  assert.ok(!calls.some((c) => c.startsWith('POST ')), 'nenhuma cobrança nova');
});

// --- Item 10b: e-mail só do token --------------------------------------------
test('10b: create-subscription não usa req.body.email', () => {
  const src = read('server/routes/payments.ts');
  assert.ok(!src.includes('req.body.email'), 'fallback de e-mail do body removido');
  assert.ok(src.includes('const email = userEmail;'));
});

// --- Item 6: tetos de leitura + filterBases IPv6 ------------------------------
test('6: nenhum .text()/.arrayBuffer() sem teto fora do util de cap e do cheerio', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        const rel = path.relative(ROOT, full);
        if (rel === 'server/utils/httpSecurity.ts') continue;
        read(rel).split('\n').forEach((line, i) => {
          if (/\.(text|arrayBuffer)\(\)/.test(line) && !line.includes('$(') && !line.includes('$(el)')) {
            offenders.push(`${rel}:${i + 1}`);
          }
        });
      }
    }
  };
  walk(path.join(ROOT, 'server'));
  assert.deepEqual(offenders, []);
  assert.ok(read('server/routes/saimoRoutes.ts').includes('readBytesWithCap(upstream, 4 * 1024 * 1024)'));
});

test('6: filterBasesText barra IPv6 privado e mantém público', () => {
  const { isPrivateOrLocalIpAddress } = loadProduction(
    'server/utils/helpers.ts', ['isPrivateOrLocalIpAddress'], { net });
  const { filterBasesText } = loadProduction(
    'server/services/saimoCatalogScraper.ts', ['filterBasesText'],
    { net, isPrivateOrLocalIpAddress });
  const text = [
    'base: 1 http://[::1]/x',
    'base: 2 http://[fd00::1]/x',
    'base: 3 http://[fe80::1]/x',
    'base: 4 http://[::ffff:127.0.0.1]/x',
    'base: 5 http://192.168.0.1/x',
    'base: 6 https://painel.example.com/x',
    'base: 7 http://[2606:4700:4700::1111]/x',
    'base: 8 http://8.8.8.8/x',
  ].join('\n');
  const { lines, kept, skipped } = filterBasesText(text);
  assert.equal(kept, 3);
  assert.equal(skipped, 5);
  assert.ok(lines.some((l) => l.startsWith('base: 7 ')), 'IPv6 público mantido');
});

// --- Item 9/12: wrappers -------------------------------------------------------
test('9: todo handler message de wrapper server exige source === window.parent', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) {
        const rel = path.relative(ROOT, full);
        // Linhas em branco não contam: a guarda tem que ser o próximo
        // código do handler, independente da formatação do wrapper.
        const lines = read(rel).split('\n').filter((l) => l.trim());
        lines.forEach((line, i) => {
          if (/addEventListener\(["']message["']/.test(line)) {
            const window3 = lines.slice(i, i + 4).join('\n');
            if (!/\.source !== window\.parent/.test(window3)) offenders.push(`${rel}:${i + 1}`);
          }
        });
      }
    }
  };
  walk(path.join(ROOT, 'server'));
  assert.deepEqual(offenders, []);
});

test('9: SET_SUBTITLE_URL só aceita same-origin http(s) em todos os wrappers', () => {
  for (const rel of [
    'server/routes/nativePlayerRoutes.ts', 'server/routes/animeStreamRoutes.ts',
    'server/routes/mixdrop.ts', 'server/routes/myembedRoutes.ts',
    'server/routes/watchplayerRoutes.ts',
  ]) {
    const src = read(rel);
    const handlers = (src.match(/type === 'SET_SUBTITLE_URL'/g) || []).length;
    const validations = (src.match(/_subUrl\.origin !== \(window\.__PI_OWN_ORIGIN__ \|\| window\.location\.origin\)|_subUrl\.origin !== window\.location\.origin/g) || []).length;
    assert.ok(handlers >= 1 && validations >= handlers, `${rel}: ${validations}/${handlers} validados`);
    assert.ok(!src.includes('track.src = e.data.url'), `${rel}: src cru removido`);
  }
});

test('9: erro native offline não reporta fatal e re-dispara no online', () => {
  const src = read('server/routes/nativePlayerRoutes.ts');
  assert.ok(src.includes('navigator.onLine === false'));
  assert.ok(src.includes('__piNativeErrorWhileOffline'));
  assert.ok(src.includes("addEventListener('online'"));
});

test('12: shield para a varredura DOM ao tocar e hash do getVideo é encodado', () => {
  const src = read('server/routes/myembedRoutes.ts');
  assert.ok(src.includes('if (scanPlaying || Date.now() - vipDomScanStartedAt > 60000)'));
  assert.ok(src.includes('clearInterval(vipDomScanInterval)'));
  assert.ok(src.includes('data=${encHash}&do=getVideo'));
  assert.ok(src.includes('hash=${encHash}&r='));
  assert.ok(!src.includes('data=${hh}&do=getVideo'));
});

// --- Item 11: subtitle-file + OpenSubtitles ------------------------------------
test('11: subtitle-file só serve .vtt direto do cache (sem .meta.json/symlink)', () => {
  const src = read('server/routes/subtitlesRoutes.ts');
  assert.ok(src.includes('isDirectVtt'));
  assert.ok(src.includes('realpathSync'));
  assert.ok(src.includes('fetchWithValidatedRedirects(subUrl'));
  assert.ok(src.includes('isPrivateOrLocalHost(parsedSubUrl.hostname)'));
});

// --- Baixos ---------------------------------------------------------------------
test('baixo: playbackHealth id tt é unknown em byse/saimo, nunca NaN/unavailable', () => {
  const src = read('server/routes/playbackHealth.ts');
  assert.ok(!src.includes('getPlaybackCataloguePresence(Number(id)'));
  assert.equal((src.match(/imdb_id_unsupported/g) || []).length, 2);
});

test('baixo: newReleasesWatcher inclui legado users sem furar opt-out', () => {
  const src = read('server/services/newReleasesWatcher.ts');
  assert.ok(src.includes('db.collection("users").where("notifPermission", "==", "granted")'));
  assert.ok(src.includes('mergeAuthoritativeUserDocs(db, primarySnap.docs, legacySnap.docs)')); // principal autoritativo (opt-out vence) no helper compartilhado
});

test('baixo: streamberry-hls tem um único res.once close de requisição', () => {
  const src = read('server/routes/streamberryRoutes.ts');
  // 1 no helper de backpressure + 1 na rota (antes eram 2 na rota)
  assert.equal((src.match(/^\s*res\.once\("close"/gm) || []).length, 2);
  assert.ok(src.includes('stallUpstream = stall;'));
});

test('baixo: mostWatched sync usa fingerprint ino+ctime+mtime+size', () => {
  const src = read('server/services/mostWatched.ts');
  assert.ok(src.includes('stat.ino === mostWatchedDiskIno'));
  assert.ok(src.includes('stat.ctimeMs === mostWatchedDiskCtimeMs'));
  assert.ok(!src.includes('stat.mtimeMs <= mostWatchedDiskMtimeMs'));
});

test('baixo: breaker não despeja host ativo aberto no teto de 64', () => {
  const { createProviderCircuitBreaker } = loadProduction(
    'server/services/providerCircuitBreaker.ts', ['createProviderCircuitBreaker']);
  let nowMs = 1000000;
  const breaker = createProviderCircuitBreaker({
    failureThreshold: 1, cooldownMs: 60000, now: () => nowMs,
  });
  breaker.recordTransientFailure('ativo-aberto');
  assert.equal(breaker.isOpen('ativo-aberto'), true);
  for (let i = 0; i < 63; i++) breaker.allow(`ocioso-${i}`);
  breaker.allow('novo-host'); // estoura o teto: despeja ocioso, não o aberto
  assert.equal(breaker.isOpen('ativo-aberto'), true, 'host aberto sobrevive ao despejo');
  nowMs += 61000;
  assert.equal(breaker.allow('ativo-aberto'), true, 'half-open após cooldown');
});
