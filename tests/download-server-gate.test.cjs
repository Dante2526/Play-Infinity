/**
 * Trava do /api/download NO SERVIDOR (decisão do dono 2026-12-16):
 * só Plus ativo ou vitalício baixa; base/vencido/sem auth bloqueia.
 * Lógica real extraída da produção (_prod-extract, sem bun/deps):
 * decisão por doc, ticket assinado e autorização completa com
 * Firebase/Firestore falsos injetados.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// deriveStatus real (mesma regra do cliente) + dependências dele.
const sub = loadProduction('src/utils/subscriptionStatus.ts', [
  'ADMIN_EMAILS', 'isAdminEmail', 'parseTrialTimestamp', 'deriveStatus',
]);

// Assinatura com o mesmo contrato de helpers.signProxyUrl (HMAC hex).
const SECRET = 'segredo-de-teste';
const signProxyUrl = (payload) =>
  crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
const verifyProxySignature = (payload, sig) => {
  const expected = signProxyUrl(payload);
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  } catch {
    return false;
  }
};

const access = loadProduction(
  'server/services/downloadAccess.ts',
  [
    'DOWNLOAD_TICKET_TTL_MS',
    'decideDownloadAccess',
    'downloadTicketPayload',
    'downloadIdentityKey',
    'issueDownloadTicket',
    'verifyDownloadTicket',
    'bearerTokenOf',
  ],
  { deriveStatus: sub.deriveStatus, isAdminEmail: sub.isAdminEmail, signProxyUrl, verifyProxySignature },
);

const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
const past = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
const plusAtivo = { plano: 'plus', assinatura: 'ATIVA', dataExpiracao: future };
const plusVencido = { plano: 'plus', assinatura: 'ATIVA', dataExpiracao: past };
const baseAtivo = { plano: 'standard', assinatura: 'ATIVA', dataExpiracao: future };
const vitalicio = { tipoAcesso: 'vitalicio' };

test('decisão por doc: Plus ativo e vitalício baixam; base, vencido e sem doc não', () => {
  assert.deepEqual(access.decideDownloadAccess(plusAtivo), { allowed: true, reason: 'plus' });
  assert.deepEqual(access.decideDownloadAccess(vitalicio), { allowed: true, reason: 'vitalicio' });
  assert.deepEqual(
    access.decideDownloadAccess({ accessType: 'vitalício', plano: 'standard' }),
    { allowed: true, reason: 'vitalicio' },
  );
  assert.deepEqual(access.decideDownloadAccess(baseAtivo), { allowed: false, reason: 'base' });
  assert.deepEqual(access.decideDownloadAccess(plusVencido), { allowed: false, reason: 'expired' });
  assert.deepEqual(access.decideDownloadAccess(null), { allowed: false, reason: 'no-doc' });
  assert.deepEqual(access.decideDownloadAccess({}), { allowed: false, reason: 'base' });
  // Trial assistindo não é Plus.
  assert.equal(
    access.decideDownloadAccess({ testeExpiracao: future }).allowed,
    false,
  );
});

test('admin (dono) baixa mesmo sem doc/plano — só com e-mail verificado', () => {
  const adminEmail = sub.ADMIN_EMAILS[0];
  assert.equal(access.decideDownloadAccess(null, adminEmail, true).allowed, true);
  assert.equal(access.decideDownloadAccess(baseAtivo, adminEmail, true).allowed, true);
  // Conta com e-mail de admin sem provar posse não ganha download.
  assert.equal(access.decideDownloadAccess(null, adminEmail, false).allowed, false);
  assert.equal(access.decideDownloadAccess(baseAtivo, adminEmail).allowed, false);
});

test('ticket: válido p/ o arquivo, inválido p/ outro, vencido e forjado', () => {
  const now = Date.now();
  const { ticket, expiresAt } = access.issueDownloadTicket('uid-123', 'fileABC', now);
  assert.equal(expiresAt, now + access.DOWNLOAD_TICKET_TTL_MS);
  assert.deepEqual(access.verifyDownloadTicket(ticket, 'fileABC', now), {
    uid: 'uid-123', fileId: 'fileABC', expiresAt, identityKey: '',
  });
  // Outro arquivo com o mesmo ticket: não.
  assert.equal(access.verifyDownloadTicket(ticket, 'outroFile', now), null);
  // Vencido: não (retomada depois do prazo pede ticket novo).
  assert.equal(access.verifyDownloadTicket(ticket, 'fileABC', expiresAt + 1), null);
  // Assinatura adulterada / formato lixo: não.
  const forged = ticket.replace(/[0-9a-f]{64}$/, '0'.repeat(64));
  assert.equal(access.verifyDownloadTicket(forged, 'fileABC', now), null);
  assert.equal(access.verifyDownloadTicket('lixo', 'fileABC', now), null);
  assert.equal(access.verifyDownloadTicket('', 'fileABC', now), null);
  // Estender o prazo na mão quebra a assinatura.
  const extended = ticket.replace(/^\d+/, String(expiresAt + 99999999));
  assert.equal(access.verifyDownloadTicket(extended, 'fileABC', now), null);
});

// Autorização completa com Firebase/Firestore injetados.
function loadAuthorize({ users = {}, docs = {}, dbNull = false, getImpl = null } = {}) {
  return loadProduction(
    'server/services/downloadAccess.ts',
    [
      'DOWNLOAD_TICKET_TTL_MS',
      'decideDownloadAccess',
      'downloadTicketPayload',
      'issueDownloadTicket',
      'verifyDownloadTicket',
      'bearerTokenOf',
      'authRequired',
      'plusRequired',
      'authUnavailable',
      'DOWNLOAD_PLAN_CACHE_TTL_MS',
      'DOWNLOAD_PLAN_STALE_MS',
      'DOWNLOAD_PLAN_ERROR_BACKOFF_MS',
      'downloadPlanCache',
      'resultFromPlanData',
      'decideForUser',
      'authorizeDownloadTicketIssue',
      'authorizeDownloadRequest',
    ],
    {
      deriveStatus: sub.deriveStatus,
      isAdminEmail: sub.isAdminEmail,
      signProxyUrl,
      verifyProxySignature,
      verifyFirebaseUserToken: async (token) => users[token] || null,
      getAdminDb: () => (dbNull ? null : {
        collection: (name) => ({
          doc: (uid) => ({
            get: async () => {
              if (getImpl) return getImpl(name, uid);
              const data = docs[`${name}/${uid}`];
              return { exists: !!data, data: () => data };
            },
          }),
        }),
      }),
    },
  );
}
const reqWith = ({ token, ticket } = {}) => ({
  header: (name) =>
    name.toLowerCase() === 'authorization' && token ? `Bearer ${token}` : undefined,
  query: ticket ? { ticket } : {},
});

test('emissão de ticket: Plus/vitalício ok; base/vencido 403; sem auth 401', async () => {
  const auth = loadAuthorize({
    users: {
      'tok-plus': { uid: 'u-plus', email: 'plus@x.com' },
      'tok-vit': { uid: 'u-vit', email: 'vit@x.com' },
      'tok-base': { uid: 'u-base', email: 'base@x.com' },
      'tok-vencido': { uid: 'u-vencido', email: 'vencido@x.com' },
      'tok-legado': { uid: 'u-legado', email: 'legado@x.com' },
    },
    docs: {
      'usuarios/u-plus': plusAtivo,
      'usuarios/u-vit': vitalicio,
      'usuarios/u-base': baseAtivo,
      'usuarios/u-vencido': plusVencido,
      'users/u-legado': plusAtivo, // legado só em users também decide
    },
  });
  assert.equal((await auth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }))).ok, true);
  assert.equal((await auth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-vit' }))).ok, true);
  assert.equal((await auth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-legado' }))).ok, true);

  const base = await auth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-base' }));
  assert.deepEqual([base.ok, base.status, base.code], [false, 403, 'PLUS_REQUIRED']);
  const vencido = await auth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-vencido' }));
  assert.deepEqual([vencido.ok, vencido.status, vencido.code], [false, 403, 'PLUS_REQUIRED']);

  const semAuth = await auth.authorizeDownloadTicketIssue(reqWith({}));
  assert.deepEqual([semAuth.ok, semAuth.status, semAuth.code], [false, 401, 'AUTH_REQUIRED']);
  const tokenRuim = await auth.authorizeDownloadTicketIssue(reqWith({ token: 'forjado' }));
  assert.deepEqual([tokenRuim.ok, tokenRuim.status], [false, 401]);
});

test('GET /api/download: ticket válido ou Bearer com direito; resto bloqueia', async () => {
  const auth = loadAuthorize({
    users: { 'tok-plus': { uid: 'u-plus', email: 'plus@x.com' } },
    docs: { 'usuarios/u-plus': plusAtivo },
  });
  const { ticket } = auth.issueDownloadTicket('u-plus', 'fileABC');
  assert.equal((await auth.authorizeDownloadRequest(reqWith({ ticket }), 'fileABC')).ok, true);
  assert.equal((await auth.authorizeDownloadRequest(reqWith({ token: 'tok-plus' }), 'fileABC')).ok, true);

  // Sem nada (guest/link direto com fileId): 401, não baixa.
  const guest = await auth.authorizeDownloadRequest(reqWith({}), 'fileABC');
  assert.deepEqual([guest.ok, guest.status, guest.code], [false, 401, 'AUTH_REQUIRED']);
  // Ticket de outro arquivo / vencido: 401 próprio.
  const outro = await auth.authorizeDownloadRequest(reqWith({ ticket }), 'outroFile');
  assert.deepEqual([outro.ok, outro.status, outro.code], [false, 401, 'DOWNLOAD_TICKET_INVALID']);
  // Ticket inválido mas Bearer válido: Bearer salva (app atualizado).
  assert.equal(
    (await auth.authorizeDownloadRequest(reqWith({ ticket: 'lixo', token: 'tok-plus' }), 'fileABC')).ok,
    true,
  );
});

test('Firestore indisponível fecha com 503 próprio (não libera, não diz sem-Plus)', async () => {
  const auth = loadAuthorize({
    users: { 'tok-plus': { uid: 'u-plus', email: 'plus@x.com' } },
    dbNull: true,
  });
  const result = await auth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }));
  assert.deepEqual([result.ok, result.status, result.code], [false, 503, 'DOWNLOAD_AUTH_UNAVAILABLE']);
});

test('cliente: pedido de ticket a partir da URL e rótulos de erro', () => {
  const client = loadProduction('src/services/downloadService.ts', [
    'downloadTicketRequestFor',
    'downloadAuthorizationErrorLabel',
    'downloadRetryLabel',
  ]);
  assert.deepEqual(
    client.downloadTicketRequestFor('https://play-infinity.stream/api/download?url=abc123&filename=Filme.mp4'),
    {
      endpoint: 'https://play-infinity.stream/api/download-ticket',
      origin: 'https://play-infinity.stream',
      rawUrl: 'abc123',
      filename: 'Filme.mp4',
    },
  );
  assert.equal(client.downloadTicketRequestFor('https://x.com/api/md-proxy?url=abc'), null);
  assert.equal(client.downloadTicketRequestFor('https://x.com/api/download'), null);
  assert.match(client.downloadAuthorizationErrorLabel('PLUS_REQUIRED'), /Plus/);
  assert.match(client.downloadAuthorizationErrorLabel('AUTH_REQUIRED'), /login/i);
  // 503 de autorização não é "servidor de vídeo respondeu 503".
  assert.match(
    client.downloadRetryLabel({ name: 'DownloadHttpError', status: 503, authorizationUnavailable: true }),
    /Plano não confirmado/,
  );
});

test('fiação: rota de ticket existe e o GET autoriza ANTES de resolver o arquivo', () => {
  const mixdrop = read('server/routes/mixdrop.ts');
  assert.ok(mixdrop.includes('router.post("/api/download-ticket"'));
  const getBlock = mixdrop.slice(mixdrop.indexOf('router.get("/api/download"'));
  const authAt = getBlock.indexOf('authorizeDownloadRequest');
  const resolveAt = getBlock.indexOf('resolveFreshMixdropToken');
  assert.ok(authAt > 0 && resolveAt > authAt, 'autorização antes de qualquer resolução upstream');
  // Cliente pede ticket nos dois caminhos (web <a> e fetch nativo).
  const service = read('src/services/downloadService.ts');
  assert.ok((service.match(/authorizeDownloadUrl\((url|candidate)[,)]/g) || []).length >= 2);
  // 403 do servidor abre o card do Plus existente.
  assert.ok(read('src/components/PlusDownloadGate.tsx').includes('DOWNLOAD_PLUS_REQUIRED_EVENT'));
});


test('quota do Firestore não trava admin verificado nem Plus já provado', async () => {
  const adminEmail = sub.ADMIN_EMAILS[0];
  // Admin verificado decide sem ler o doc: db indisponível não vira 503.
  const adminAuth = loadAuthorize({
    users: { 'tok-admin': { uid: 'u-admin', email: adminEmail, emailVerified: true } },
    dbNull: true,
  });
  assert.equal((await adminAuth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-admin' }))).ok, true);
  // Admin NÃO verificado continua sem atalho.
  const unverified = loadAuthorize({
    users: { 'tok-admin2': { uid: 'u-admin2', email: adminEmail, emailVerified: false } },
    dbNull: true,
  });
  assert.equal((await unverified.authorizeDownloadTicketIssue(reqWith({ token: 'tok-admin2' }))).status, 503);

  // Plus provado 1x; depois a leitura estoura quota: último doc bom
  // libera, com backoff (sem reler a cada retry do card).
  let reads = 0;
  let quota = false;
  const plusAuth = loadAuthorize({
    users: { 'tok-plus': { uid: 'u-plus', email: 'plus@x.com' } },
    getImpl: async () => {
      reads += 1;
      if (quota) throw new Error('8 RESOURCE_EXHAUSTED: Quota exceeded');
      return { exists: true, data: () => plusAtivo };
    },
  });
  assert.equal((await plusAuth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }))).ok, true);
  quota = true;
  // Dentro do TTL nem relê.
  assert.equal((await plusAuth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }))).ok, true);
  assert.equal(reads, 1);
  // Passado o TTL, a leitura estoura quota e o último doc bom libera;
  // o retry seguinte usa backoff sem reler.
  plusAuth.downloadPlanCache.get('u-plus').at -= plusAuth.DOWNLOAD_PLAN_CACHE_TTL_MS + 1000;
  assert.equal((await plusAuth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }))).ok, true);
  assert.equal(reads, 2);
  assert.equal((await plusAuth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }))).ok, true);
  assert.equal(reads, 2);

  // Sem prova anterior + quota = 503 honesto (não libera no escuro),
  // e o backoff impede martelar a leitura a cada tentativa.
  let reads2 = 0;
  const coldAuth = loadAuthorize({
    users: { 'tok-plus': { uid: 'u-plus', email: 'plus@x.com' } },
    getImpl: async () => { reads2 += 1; throw new Error('8 RESOURCE_EXHAUSTED: Quota exceeded'); },
  });
  assert.equal((await coldAuth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }))).status, 503);
  assert.equal((await coldAuth.authorizeDownloadTicketIssue(reqWith({ token: 'tok-plus' }))).status, 503);
  assert.equal(reads2, 1);
});


test('ticket assina identidade: trocar título/episódio/nome na query invalida', () => {
  const now = Date.now();
  const identity = { tmdbId: 42, type: 'tv', season: 1, episode: 2, name: 'Série X' };
  const key = access.downloadIdentityKey(identity);
  const { ticket } = access.issueDownloadTicket('uid-123', 'fileMorto', now, key);
  assert.equal(access.verifyDownloadTicket(ticket, 'fileMorto', now, key)?.uid, 'uid-123');
  // Outro episódio / outro título / outro nome / sem identidade: não.
  assert.equal(access.verifyDownloadTicket(ticket, 'fileMorto', now,
    access.downloadIdentityKey({ ...identity, episode: 3 })), null);
  assert.equal(access.verifyDownloadTicket(ticket, 'fileMorto', now,
    access.downloadIdentityKey({ ...identity, tmdbId: 99 })), null);
  assert.equal(access.verifyDownloadTicket(ticket, 'fileMorto', now,
    access.downloadIdentityKey({ ...identity, name: 'Outra' })), null);
  assert.equal(access.verifyDownloadTicket(ticket, 'fileMorto', now, ''), null);
  assert.equal(access.verifyDownloadTicket(ticket, 'fileMorto', now), null);
  // Ticket sem identidade não ganha fallback adicionando query.
  const plain = access.issueDownloadTicket('uid-123', 'fileABC', now).ticket;
  assert.equal(access.verifyDownloadTicket(plain, 'fileABC', now, key), null);
  // Fiação: emissão assina (exceto Saimo) e as duas rotas conferem.
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /target\.provider === "saimo" \? "" : downloadIdentityKey\(identity\)/);
  assert.match(mix, /authorizeDownloadRequest\(\s*req, claimId, downloadIdentityKey\(downloadIdentity\)/);
  const tape = read('server/routes/streamtapeRoutes.ts');
  assert.match(tape, /authorizeDownloadRequest\(req, rawUrl, identityKey\)/);
});
