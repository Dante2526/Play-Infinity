const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const modal = fs.readFileSync(
  path.resolve(__dirname, '../src/components/player/AudioSubtitleModal.tsx'),
  'utf8',
);

test('modal de legenda usa português simples, sem jargão de fps/drift', () => {
  for (const texto of [
    'Versão da legenda',
    'Ajuste da legenda',
    'Acertar com a fala agora',
    'Legenda sai do tempo aos poucos?',
    'Deixe no Automático. Só mude se ela for atrasando ou adiantando cada vez mais.',
    'Correção 1',
    'Correção 2',
    'Nenhuma',
    'Quando a pessoa começar a falar, toque em “Acertar com a fala agora”.',
  ]) {
    assert.ok(modal.includes(texto), `faltou: ${texto}`);
  }
  for (const jargao of ['Ritmo (drift de fps)', '25→23,976', '24→23,976', 'fonte/release', 'ajuste fino (±0.2s)']) {
    assert.ok(!modal.includes(jargao), `jargão voltou: ${jargao}`);
  }
  // Os modos internos não mudam: só o texto que o cliente lê.
  for (const modo of ['"auto"', '"25-to-23976"', '"24-to-23976"', '"none"']) {
    assert.ok(modal.includes(modo), `modo sumiu: ${modo}`);
  }
});
