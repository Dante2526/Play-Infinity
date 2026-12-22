/**
 * Caçada de reprodução v1.5.110 (2026-12-22) — item 38:
 * fallback MSE→nativo com posição 0 voltava pro ponto de retomada
 * (streamtapeRoutes `v.currentTime || initialSeek`, mixdrop
 * `el.currentTime || initialResumeAt`). Posição 0 legítima (já tocou /
 * seek aplicado) fica 0; posição ainda não carregada retoma certo.
 * Extrai as expressões reais dos wrappers e avalia com fixtures.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const streamtape = read('server/routes/streamtapeRoutes.ts');
const mixdrop = read('server/routes/mixdrop.ts');

function extract(src, re, label) {
  const m = src.match(re);
  assert.ok(m, `expressão não encontrada: ${label}`);
  return m[1];
}

// StreamTape: pos do mseNative e getTime da recovery usam a mesma guarda.
const stPosExpr = extract(streamtape, /var pos = (v\.currentTime \|\| \(!appliedInitial[^\n]*?);/, 'streamtape pos');
const stGetTimeExpr = extract(streamtape, /getTime: function\(\) \{ return (v\.currentTime \|\| \(!appliedInitial[^\n]*?); \}/, 'streamtape getTime');
const stPos = new Function('v', 'appliedInitial', 'hasEverPlayed', 'initialSeek', `return (${stPosExpr});`);
const stGetTime = new Function('v', 'appliedInitial', 'hasEverPlayed', 'initialSeek', `return (${stGetTimeExpr});`);

// MixDrop: pos do mseNative (pendente vence; retomada só antes de tocar).
const mdPosExpr = extract(mixdrop, /var pos = (pendingSeekTarget !== null \? pendingSeekTarget : [^\n]*?);/, 'mixdrop pos');
const mdPos = new Function('pendingSeekTarget', 'el', 'playbackEverStarted', 'initialResumeAt', `return (${mdPosExpr});`);

test('item 38 StreamTape: 0 legítimo fica 0, não carregado retoma', () => {
  for (const fn of [stPos, stGetTime]) {
    // Ainda não carregou/não tocou: currentTime 0 é ausência de posição.
    assert.equal(fn({ currentTime: 0 }, false, false, 600), 600);
    // Seek pro início já aplicado: 0 é a posição pedida.
    assert.equal(fn({ currentTime: 0 }, true, true, 600), 0);
    // Já tocou e voltou ao 0 sem seek pendente: não ressuscita retomada.
    assert.equal(fn({ currentTime: 0 }, false, true, 600), 0);
    // Posição atual manda sobre a retomada.
    assert.equal(fn({ currentTime: 300 }, false, true, 600), 300);
    assert.equal(fn({ currentTime: 0 }, false, false, 0), 0);
  }
});

test('item 38 MixDrop: 0 legítimo fica 0, não carregado retoma', () => {
  // Seek diferido pendente vence tudo, inclusive alvo 0.
  assert.equal(mdPos(0, { currentTime: 600 }, true, 600), 0);
  assert.equal(mdPos(450, { currentTime: 0 }, false, 600), 450);
  // Nada tocou ainda: currentTime 0 retoma no ponto salvo.
  assert.equal(mdPos(null, { currentTime: 0 }, false, 600), 600);
  // Já tocou e está no 0: posição legítima, sem voltar pra retomada.
  assert.equal(mdPos(null, { currentTime: 0 }, true, 600), 0);
  // Posição atual manda sobre a retomada.
  assert.equal(mdPos(null, { currentTime: 300 }, true, 600), 300);
});

test('item 38: fallback grava pos na retomada e seek mantém initialSeek', () => {
  // StreamTape: applySeek/getTime durante o load nativo releem
  // initialSeek — tem que ser o pos do fallback, não a retomada velha.
  assert.match(streamtape, /var pos = v\.currentTime \|\| \(!appliedInitial && !hasEverPlayed \? initialSeek : 0\) \|\| 0;\n(?:.*\n)*?\s*initialSeek = pos;\n\s*appliedInitial = false;/);
  // Os 4 comandos de seek supersedem a retomada mesmo pousando já.
  for (const target of ['seekTarget', 'absTarget', 'relTarget', 'introTarget']) {
    assert.match(streamtape, new RegExp(`initialSeek = ${target};\\n\\s*appliedInitial = v\\.readyState >= 1;`), target);
  }
  // MixDrop: art.on("ready") relê initialResumeAt após o fallback.
  assert.match(mixdrop, /initialResumeAt = pos;/);
  // Nenhum irmão sem guarda sobra nos dois arquivos.
  assert.doesNotMatch(streamtape, /currentTime \|\| initialSeek/);
  assert.doesNotMatch(mixdrop, /currentTime\) \|\| initialResumeAt/);
});
