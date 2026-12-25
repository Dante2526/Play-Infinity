/**
 * Refatoração Fase 1 (itens 6–8): helpers puros do Admin e derivação de
 * URL do Live extraídos sem mudança de comportamento.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');

async function loadModule(exportsFrom, file) {
  const output = await esbuild.build({
    stdin: { contents: `export ${exportsFrom} from '${file}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-refactor-${path.basename(file, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('adminUsers: status de vencimento preserva as regras originais', async () => {
  const { getClientExpirationStatus } = await loadModule('{ getClientExpirationStatus }', './src/utils/adminUsers.ts');
  const now = Date.parse('2026-12-12T12:00:00Z');
  assert.equal(getClientExpirationStatus({ accessType: 'vitalicio', subscription: 'INACTIVE' }, now), 'vitalicio');
  // 2100-06-01: vitalício em qualquer fuso (2099-01-01T00:00Z cai em 2098
  // local em America/Sao_Paulo e viraria 'active' — comportamento original).
  assert.equal(getClientExpirationStatus({ subscription: 'ACTIVE', expirationDate: '2100-06-01T00:00:00Z' }, now), 'vitalicio');
  assert.equal(getClientExpirationStatus({ subscription: 'ACTIVE', expirationDate: '2026-12-12T11:00:00Z' }, now), 'expired');
  assert.equal(getClientExpirationStatus({ subscription: 'ACTIVE', expirationDate: '2026-12-14T11:00:00Z' }, now), 'expiring_soon');
  assert.equal(getClientExpirationStatus({ subscription: 'ACTIVE', expirationDate: '2027-01-12T12:00:00Z' }, now), 'active');
  assert.equal(getClientExpirationStatus({ subscription: 'INACTIVE' }, now), 'expired');
  assert.equal(getClientExpirationStatus({ subscription: 'ACTIVE' }, now), 'active');
  assert.equal(getClientExpirationStatus({ subscription: 'ACTIVE', expirationDate: 'lixo' }, now), 'active');
});

test('adminUsers: contagens, filtro e redes de indicação', async () => {
  const m = await loadModule(
    '{ countExpirationFilters, filterAdminUsers, buildReferralCounts, buildReferralNetworks }',
    './src/utils/adminUsers.ts',
  );
  const now = Date.parse('2026-12-12T12:00:00Z');
  const users = [
    { id: '1', name: 'Ana', email: 'ana@x.com', subscription: 'ACTIVE', expirationDate: '2027-01-01T00:00:00Z', referralCode: 'ANA1' },
    { id: '2', name: 'Beto', email: 'beto@x.com', subscription: 'ACTIVE', expirationDate: '2026-12-13T00:00:00Z', referredBy: '1', rootReferrer: '1', rootReferrerName: 'Ana', referralChain: ['1'] },
    { id: '3', name: 'Cida', email: 'cida@x.com', subscription: 'INACTIVE', referredBy: '1', rootReferrer: '1', rootReferrerName: 'Ana', referralChain: ['1'], referralStatus: 'trial' },
    { id: '4', name: 'Davi', email: 'davi@x.com', subscription: 'ACTIVE', accessType: 'vitalicio' },
  ];
  assert.deepEqual(m.countExpirationFilters(users, now), { all: 4, active: 2, expiringSoon: 1, expired: 1 });
  // Busca 'ana' casa também rootReferrerName='Ana' dos indicados (2 e 3),
  // além da própria Ana — comportamento original do filtro.
  assert.deepEqual(m.filterAdminUsers(users, 'ana', 'all', 'all', now).map(u => u.id), ['1', '2', '3']);
  assert.deepEqual(m.filterAdminUsers(users, '', '1', 'all', now).map(u => u.id), ['1', '2', '3']);
  assert.deepEqual(m.filterAdminUsers(users, '', 'all', 'active', now).map(u => u.id), ['1', '4']);
  assert.deepEqual(m.filterAdminUsers(users, '', 'all', 'expired', now).map(u => u.id), ['3']);
  assert.deepEqual(m.buildReferralCounts(users).get('1'), { direct: 2, network: 2, active: 1, trial: 1 });
  assert.deepEqual(m.buildReferralNetworks(users), [{ rootId: '1', rootName: 'Ana', total: 2, active: 1, trial: 1 }]);
});

test('adminUsers: moeda, data local e mensagem WhatsApp', async () => {
  const m = await loadModule(
    '{ parseCurrencyInput, formatCurrencyDisplay, formatIsoToLocalInput, buildCredentialWhatsAppMessage }',
    './src/utils/adminUsers.ts',
  );
  assert.equal(m.parseCurrencyInput(''), 0);
  assert.equal(m.parseCurrencyInput('20'), 20);
  assert.equal(m.parseCurrencyInput('20,5'), 20.5);
  assert.equal(m.parseCurrencyInput('1.234,56'), 1234.56);
  assert.equal(m.parseCurrencyInput('R$ 13,00'), 13);
  assert.equal(m.parseCurrencyInput('-5'), 5); // comportamento original: sinal é removido no clean
  assert.equal(m.formatCurrencyDisplay(1234.5), '1.234,50');
  assert.equal(m.formatIsoToLocalInput(undefined), '');
  assert.equal(m.formatIsoToLocalInput('lixo'), '');
  assert.match(m.formatIsoToLocalInput('2026-12-12T15:30:00'), /^2026-12-12T15:30$/);
  const msg = m.buildCredentialWhatsAppMessage({ name: 'Ana', email: 'ana@x.com', password: 'segredo', expirationDate: '12/01/2027', monthlyFee: 'R$ 13,00' });
  assert.equal(msg, [
    'Olá, Ana!',
    '',
    'Seu acesso ao Play Infinity já está liberado.',
    '',
    'Dados de acesso:',
    'Site: https://play-infinity.stream',
    'App Android: https://play.google.com/store/apps/details?id=com.playinfinity.app',
    'E-mail: ana@x.com',
    'Senha: segredo',
    'Mensalidade: R$ 13,00',
    'Vencimento: 12/01/2027',
    '',
    'É só abrir o site ou o app e entrar com seu e-mail e senha.',
    'Guarde esses dados e não compartilhe sua senha.',
    '',
    'Qualquer dúvida, é só me chamar por aqui. Bom filme!',
  ].join('\n'));
  // Emoji já virou "?" no rascunho do wa.me no aparelho do dono: a mensagem
  // fica só com texto e pontuação simples, sem símbolo nem marcação.
  assert.doesNotMatch(msg, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}*\uFFFD]/u);
  const semFee = m.buildCredentialWhatsAppMessage({ email: 'a@x.com', expirationDate: '12/01/2027' });
  assert.doesNotMatch(semFee, /Mensalidade/);
  assert.doesNotMatch(semFee, /Senha:/);
});

test('liveStreamUrl: derivação preserva proxy, interno, externo e cache-bust', async () => {
  const { deriveLiveStreamUrl } = await loadModule('{ deriveLiveStreamUrl }', './src/services/liveStreamUrl.ts');

  // Web + proxy
  let d = deriveLiveStreamUrl({ url: 'https://cdn.exemplo/x.m3u8', isProxy: true }, 0, false);
  assert.equal(d.proxyBase, '');
  assert.equal(d.streamUrl, `/api/live-stream-proxy?url=${encodeURIComponent('https://cdn.exemplo/x.m3u8')}`);
  assert.equal(d.isDashStream, false);
  assert.equal(d.isEmbedStream, false);

  // Nativo + interno com reload
  d = deriveLiveStreamUrl({ url: '/api/iptv/10' }, 3, true);
  assert.equal(d.proxyBase, 'https://play-infinity.stream');
  assert.equal(d.streamUrl, 'https://play-infinity.stream/api/iptv/10?_cb=3');
  assert.equal(d.isInternalApi, true);

  // External-channel já carrega retry/_cb no rawUrl, sem sufixo duplicado
  d = deriveLiveStreamUrl({ url: '/api/external-channel?canal=globo' }, 2, false);
  assert.equal(d.streamUrl, '/api/external-channel?canal=globo&retry=2&_cb=2');
  assert.equal(d.cacheBustSuffix, '');

  // Externo direto NÃO ganha cache-bust (só proxy/interno anexam o sufixo;
  // comportamento original preservado na extração).
  d = deriveLiveStreamUrl({ url: 'https://cdn.exemplo/x.m3u8?token=1' }, 1, false);
  assert.equal(d.streamUrl, 'https://cdn.exemplo/x.m3u8?token=1');

  // Embed não ganha cache-bust; DASH detectado pela rota
  d = deriveLiveStreamUrl({ url: 'https://embed.exemplo/player', isEmbed: true }, 5, false);
  assert.equal(d.streamUrl, 'https://embed.exemplo/player');
  assert.equal(d.isEmbedStream, true);
  d = deriveLiveStreamUrl({ url: '/api/bolodechocolate?canal=x' }, 0, false);
  assert.equal(d.isDashStream, true);

  // Sem servidor
  d = deriveLiveStreamUrl(undefined, 0, false);
  assert.equal(d.streamUrl, '');
  assert.equal(d.isDashStream, false);
});
