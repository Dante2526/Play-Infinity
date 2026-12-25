'use strict';
// Pedido do Near (18/12/2026): seletor Áudio/Servidor só com o nome do
// servidor — sem linha descritiva (MP4/HD/Skin Netflix/Sem Anúncios) —
// e selecionado em branco (cor original, pedido do Near 2026-12-25).
// Áudio provado entra curto na mesma linha; sem item 'Não confirmado'.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('seletor: item só nome + áudio curto, sem badge descritivo', () => {
  const modal = read('src/components/player/AudioSubtitleModal.tsx');
  assert.doesNotMatch(modal, /serverBadgeForAudio/, 'badge descritivo fora do seletor');
  assert.doesNotMatch(modal, /\{badge &&/, 'sem segunda linha de descrição');
  assert.match(modal, /\{serverName\}/, 'nome do servidor é o item');
  assert.match(modal, /srv\.audio === 'dub' \? 'Dublado'/, 'dublado curto com prova');
  assert.match(modal, /srv\.audio === 'leg' \? 'Legendado'/, 'legendado curto com prova');
  assert.doesNotMatch(modal, /unconfirmed \? 'Não confirmado'/, 'sem item não confirmado no seletor');
  // Skeleton de uma linha, igual ao item final (sem salto de layout).
  const skeleton = modal.slice(modal.indexOf('serversLoading ? ('), modal.indexOf('displayAudioServers.map'));
  assert.equal((skeleton.match(/bg-white\/10 rounded-md/g) || []).length, 1, 'skeleton uma linha');
});

test('seletor: selecionado branco, foco branco, check preto', () => {
  const modal = read('src/components/player/AudioSubtitleModal.tsx');
  assert.match(modal, /isSelected\s*\n?\s*\? "bg-white text-black font-bold border-white/);
  assert.match(modal, /focus-visible:ring-white/);
  assert.doesNotMatch(modal, /yellow/, 'sem amarelo no seletor');
  assert.match(modal, /<Check className="w-4 h-4 text-black shrink-0" \/>/);
  // Mesmo modal serve desktop/celular/TV (grade responsiva + radiogroup).
  assert.match(modal, /grid grid-cols-1 sm:grid-cols-2/);
  assert.match(modal, /role="radiogroup" aria-label="Servidores de áudio"/);
});
