const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadProduction } = require('./_prod-extract.cjs');

// 2026-12-26: Byse amarelo permanente — embed_frame_url rotacionou pra
// ahetxy.org, que responde 403 no challenge pra qualquer IP, enquanto
// n1mwq.org e o reserva respondem 200. O breaker existia mas ninguem
// consultava. MixDrop idem: mxdrop.top/e/ redireciona pra
// mixdroop.net e o codigo rejeitava o destino.
const core = fs.readFileSync(path.join(__dirname, '..', 'server/services/byse/core.ts'), 'utf8');
const mix = fs.readFileSync(path.join(__dirname, '..', 'server/routes/mixdrop.ts'), 'utf8');

test('byse: candidatos = descoberto + conhecidos, sem duplicar', () => {
  const { byseCandidateOrigins } = loadProduction(
    'server/services/byse/core.ts', ['byseCandidateOrigins'],
    { BYSE_DEFAULT_EMBED_HOSTS: ['n1mwq.org', 'fpgvjbo5k8c8rd.org'] });
  assert.deepEqual(byseCandidateOrigins('ahetxy.org'),
    ['https://ahetxy.org', 'https://n1mwq.org', 'https://fpgvjbo5k8c8rd.org']);
  assert.deepEqual(byseCandidateOrigins('n1mwq.org'),
    ['https://n1mwq.org', 'https://fpgvjbo5k8c8rd.org']);
});

test('byse: 403 de challenge e falha de host, nao do arquivo', () => {
  const { isByseHostLevelFailure } = loadProduction(
    'server/services/byse/core.ts', ['isByseHostLevelFailure'],
    { byseFailureStatus: (e) => { const m = String(e.message).match(/\((\d{3})\)/) || String(e.message).match(/HTTP (\d{3})/); return m ? Number(m[1]) : null; },
      isByseTransientFailure: () => false });
  assert.equal(isByseHostLevelFailure(
    new Error('BYSE upstream HTTP 403 (ahetxy.org/api/videos/access/challenge)')), true);
  assert.equal(isByseHostLevelFailure(new Error('embed/details falhou (404)')), false);
  // selecao consulta o breaker e nao tombstona por falha de host
  assert.match(core, /if \(isByseHostBlocked\(origin\)\) continue;/);
  assert.match(core, /isByseTokenInvalidStatus\(status\) && !isByseHostLevelFailure\(err\)/);
});

test('mixdrop: mixdroop.net exato aceito, resto segue fechado', () => {
  const { isMixdropEmbedHost } = loadProduction(
    'server/routes/mixdrop.ts', ['isMixdropEmbedHost'],
    { isServerBlacklisted: () => false });
  assert.equal(isMixdropEmbedHost('mixdroop.net'), true);
  assert.equal(isMixdropEmbedHost('mxdrop.top'), true);
  assert.equal(isMixdropEmbedHost('evil-mixdroop.net'), false);
  assert.equal(isMixdropEmbedHost('sub.mixdroop.net'), false);
  assert.equal(isMixdropEmbedHost('example.com'), false);
  // motivo saneado logado, sem fileId/URL
  assert.match(mix, /logMixdropFailure\("redirect-host", 403\)/);
  assert.doesNotMatch(mix, /logMixdropFailure\([^)]*fileId/);
});
