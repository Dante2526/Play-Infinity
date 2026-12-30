/**
 * Cópia da outra fonte pra QUALQUER falha (2026-12-29, pedido do dono):
 * se a cópia do Encontrei falhar (502, timeout, placeholder, MSE,
 * indisponível), tenta a cópia do Vizer — e vice-versa — pra
 * Byse/StreamTape/MixDrop, antes de sair do servidor, sem loop e sem
 * repetir cópia tentada.
 *
 * Furos fechados aqui:
 * - MixDrop: rotação de cópia só existia fora do plano de startup; na
 *   abertura (plano ativo) a falha caía direto pro próximo servidor.
 * - StreamTape: recovery parava em 3 cópias tentadas.
 * - Byse: renovação excluía só a cópia atual (ping-pong A->B->A).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('MixDrop: rotação de cópia roda também no plano de startup, antes de sair do servidor', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  const planBranch = modal.indexOf("if(plan&&plan.identity===healthIdentityRef.current");
  const rotationInPlan = modal.indexOf('const rotation=await rotateMixdropCopy();', planBranch);
  const attemptsAdd = modal.indexOf('fallbackAttemptsRef.current.add(selectedServerKey);', planBranch);
  assert.ok(planBranch > 0 && rotationInPlan > planBranch, 'plano de startup tenta outra cópia');
  assert.ok(rotationInPlan < attemptsAdd, 'rotação antes de marcar o servidor como tentado/esgotado');
  // Helper único pros dois caminhos (plano e fora do plano).
  assert.equal(modal.split('await rotateMixdropCopy()').length - 1, 2);
  // Exclude acumulado no routing: cópia tentada nunca repete.
  const routing = read('src/services/mixdropSourceRouting.ts');
  assert.match(routing, /current\.failed\.add\(current\.current\)/);
  assert.match(routing, /exclude: \[\.\.\.current\.failed\]\.join\(','\)/);
  assert.match(routing, /current\.failed\.has\(data\.fileId\)/);
});

test('StreamTape: recovery tenta cópias distintas além de 3, sem repetir', () => {
  const recovery = read('server/services/streamtapeRecovery.ts');
  assert.match(recovery, /tried\.size >= 8/);
  assert.match(recovery, /exclude=' \+ encodeURIComponent\(Array\.from\(tried\)\.join\(','\)\)/);
  assert.match(recovery, /tried\.has\(data\.fileId\)/);
});

test('Byse: renovação exclui TODAS as cópias já tentadas (sem ping-pong)', () => {
  const routes = read('server/routes/byseRoutes.ts');
  assert.match(routes, /var byseTriedFileIds = \[currentFileId\]/);
  assert.match(routes, /exclude='\+encodeURIComponent\(byseTriedFileIds\.join\(','\)\)/);
  assert.match(routes, /byseTriedFileIds\.push\(data\.fileId\)/);
});

test('servidor: seleção sonda todas as cópias e refresh consulta a outra fonte', () => {
  const catalogue = read('server/services/catalogueSources.ts');
  // Encontrei + Vizer mesclados, dedup só por fileId idêntico.
  assert.match(catalogue, /mergeCatalogueCopies\(\[primaryByse, vizerByse\]\)/);
  assert.match(catalogue, /const sources = mergeCatalogueCopies\(found\.map/);
  // 2ª passada com refresh (Vizer live) nos três provedores.
  assert.match(read('server/routes/byseRoutes.ts'), /deps\.sources\(id,season,episode,name,true\)/);
  assert.match(read('server/routes/mixdrop.ts'), /getMixdropSources\(id, season, episode, context!\.name, true\)/);
  assert.match(read('server/routes/streamtapeRoutes.ts'), /getStreamtapeSources\(identity\.id, identity\.season, identity\.episode, identity\.name, true\)/);
});
