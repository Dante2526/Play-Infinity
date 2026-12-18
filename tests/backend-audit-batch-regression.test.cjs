const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// Sem bun e sem dependências: import direto do .ts (type-stripping do
// Node >=22.6); fallback esbuild (padrão dos testes backend) se o
// runtime não suportar.
async function load(entry) {
  const root = path.resolve(__dirname, '..');
  try {
    return await import(pathToFileURL(path.join(root, entry + '.ts')).href);
  } catch {
    const esbuild = require('esbuild');
    const Module = require('node:module');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const file = path.join(root, 'tests/_backend-audit-bundle.cjs');
    const mod = new Module(file, module);
    mod.filename = file;
    mod.paths = module.paths;
    mod._compile(out.outputFiles[0].text, file);
    return mod.exports;
  }
}
const read = (rel) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

test('breaker: sonda half-open sem registro expira pelo lease (não mata o provedor)', async () => {
  const { createProviderCircuitBreaker } = await load('server/services/providerCircuitBreaker');
  let now = 0;
  const breaker = createProviderCircuitBreaker({ failureThreshold: 1, cooldownMs: 100, halfOpenLeaseMs: 1000, now: () => now });
  breaker.recordTransientFailure('p');
  assert.equal(breaker.allow('p'), false);
  now = 150;
  assert.equal(breaker.allow('p'), true, 'primeira sonda passa');
  assert.equal(breaker.allow('p'), false, 'segunda espera a sonda');
  // Chamador retornou sem record*: lease vence e outra sonda pode passar.
  now = 150 + 1001;
  assert.equal(breaker.allow('p'), true);
  breaker.releaseHalfOpen('p');
  assert.equal(breaker.allow('p'), true);
  breaker.recordDefinitive('p');
  assert.equal(breaker.isOpen('p'), false);
});

test('pool: admissão cheia é busy transitório, não troca camada de áudio', async () => {
  const { createMediaSourcePool } = await load('server/services/mediaSourcePool');
  let releaseHanging;
  const hanging = new Promise((resolve) => { releaseHanging = resolve; });
  const pool = createMediaSourcePool({
    admissionWaitMs: 30,
    timeoutMs: 5000,
    resolve: async (id) => (id.startsWith('hang') ? hanging.then(() => null) : 'https://cdn.example/' + id),
    probe: async () => true,
  });
  // Aquece a cópia legendada (cache válido).
  const leg = await pool.select([{ fileId: 'leg1', source: 'vizer', audio: 'Legendado' }]);
  assert.equal(leg.fileId, 'leg1');
  // Lota a admissão (6 medições penduradas).
  const fills = Array.from({ length: 6 }, (_, i) =>
    pool.select([{ fileId: 'hang' + i, source: 'vizer', audio: 'Dublado' }]));
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Dublado busy + legendado válido em cache: NÃO desce de camada.
  const selected = await pool.select([
    { fileId: 'dub1', source: 'vizer', audio: 'Dublado' },
    { fileId: 'leg1', source: 'vizer', audio: 'Legendado' },
  ]);
  assert.equal(selected, null);
  releaseHanging();
  await Promise.all(fills);
  // Depois que libera, o dublado volta a ser selecionável (sem penalidade).
  const after = await pool.select([{ fileId: 'dub1', source: 'vizer', audio: 'Dublado' }]);
  assert.equal(after.fileId, 'dub1');
});

test('packer: parser puro sem executar código do upstream', async () => {
  const { unpackDeanEdwards } = await load('server/utils/packer');
  const html = "eval(function(p,a,c,k,e,d){}('0 1',10,2,'MDCore.wurl|ok'.split('|')))";
  assert.equal(unpackDeanEdwards(html), 'MDCore.wurl ok');
  assert.equal(unpackDeanEdwards('<html>sem packer</html>'), '');
  assert.ok(!read('server/routes/mixdrop.ts').includes('new Function'));
});

test('pickMixdrop: provedor só em servers_leg não é descartado', async () => {
  const { pickMixdrop } = await load('server/utils/encontreiParsing');
  const picked = pickMixdrop({ servers_dub: 'mixdrop=aaa111', servers_leg: 'byse=bbb222&mixdrop=ccc333' });
  assert.equal(picked.mixdrop, 'aaa111');
  assert.equal(picked.byse, 'bbb222');
  assert.equal(picked.server_audio.mixdrop, 'Dublado');
  assert.equal(picked.server_audio.byse, 'Legendado');
});

test('regressões de conteúdo/SSRF presentes no backend', () => {
  const mixdrop = read('server/routes/mixdrop.ts');
  assert.ok(!mixdrop.includes("audio: 'Dublado' }, ...list]"), 'hint explícito não rotula Dublado');
  assert.ok(mixdrop.includes('isMixdropEmbedHost'));
  assert.ok(mixdrop.includes('redirect: "manual"'));

  const streamberry = read('server/services/streamberryResolver.ts');
  assert.ok(streamberry.includes('recordDefinitive(opts.provider)'), 'sem candidatos registra no breaker');
  assert.ok(streamberry.includes('staleStream'), 'stale-if-error no refresh');

  const byse = read('server/services/byse/core.ts');
  assert.ok(byse.includes('__del__:'), 'tombstone no cache compartilhado');
  assert.ok(byse.includes('BYSE_MAX_BACKGROUND_RENEWALS'), 'teto de renovação background');
  assert.ok(!read('server/routes/byseRoutes.ts').includes('pool.select(sources,[])'), 'exclude não re-seleciona');

  const saimo = read('server/routes/saimoRoutes.ts');
  // Sessão por abertura: id do cliente só validado (8-64 [A-Za-z0-9_-]),
  // senão UUID novo — nunca sessão crua da query.
  assert.ok(saimo.includes('streamParams.set("session", /^[A-Za-z0-9_-]{8,64}$/.test(clientSession) ? clientSession : randomUUID())'));
  assert.ok(saimo.includes('Saimo sources temporarily unavailable'), 'deadline não vira 404 definitivo');

  const vip = read('server/routes/myembedRoutes.ts');
  assert.ok(!vip.includes('tt22084616'), 'sem título padrão embutido');
  assert.ok(vip.includes('parseInt(season) <= 1'), 'ep>50 respeita temporada explícita');
  assert.ok(read('server/routes/playerRedirects.ts').includes('season <= 1'));

  const catalogue = read('server/services/catalogueSources.ts');
  assert.ok(catalogue.includes('LIVE_DISCOVERED_TTL_MS'), 'discovered com TTL');

  const embed = read('server/services/embedPlayerProxy.ts');
  assert.ok(embed.includes('DISCOVERED_HOST_TTL_MS'));
  assert.ok(embed.includes('redirect: "manual"'));

  const native = read('server/routes/nativePlayerRoutes.ts');
  assert.ok(!native.includes("decodeURIComponent('${encodedUrl}')"), 'URL não injetada entre aspas simples');

  const scrub = read('server/services/scrubCaptureScript.ts');
  assert.ok(scrub.includes('__pi_scrub'));
  assert.ok(scrub.includes('cacheKey'));

  const ani = read('server/services/anidigitalResolver.ts');
  assert.ok(!ani.includes('(s - 1) * 12'), 'sem chute de absoluto');
});
