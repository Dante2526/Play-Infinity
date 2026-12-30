'use strict';
/**
 * Near, 2026-12-30: no modal Áudio+Servidor, trocar o idioma do
 * conteúdo (legendado ↔ dublado). Desenho: botões Dublado/Legendado
 * só quando os dois têm servidor confirmado (áudio provado por
 * health/hints); tocar no outro troca pro melhor servidor daquele
 * áudio pelo mesmo onServerChange da troca manual (preserva posição
 * e dá play). Lista agrupada Dublado → Legendado → Outros.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');
function load(entry) {
  const compiled = esbuild.buildSync({ entryPoints: [path.join(__dirname, entry)], bundle: true, platform: 'node', format: 'cjs', write: false });
  const m = new Module(__filename + entry, module);
  m._compile(compiled.outputFiles[0].text, __filename + entry);
  return m.exports;
}
const { groupServersByAudio, bestServerForAudio } = load('../src/services/playerServers.ts');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

const servers = [
  { key: 'srv_byse', audio: 'leg' },
  { key: 'srv_saimo_hls', audio: 'dub' },
  { key: 'srv_mixdrop', audio: 'dub' },
  { key: 'srv_vip', audio: 'unknown' },
  { key: 'srv_watchplay' },
];

test('grupos: Dublado → Legendado → Outros, ordem da cascata dentro do grupo', () => {
  const groups = groupServersByAudio(servers);
  assert.deepEqual(groups.map(g => g.label), ['Dublado', 'Legendado', 'Outros servidores']);
  assert.deepEqual(groups[0].servers.map(s => s.key), ['srv_saimo_hls', 'srv_mixdrop']);
  assert.deepEqual(groups[1].servers.map(s => s.key), ['srv_byse']);
  // Sem prova nunca vira idioma: unknown/ausente cai em Outros.
  assert.deepEqual(groups[2].servers.map(s => s.key), ['srv_vip', 'srv_watchplay']);
});

test('grupo vazio não entra; só um idioma provado = um grupo só', () => {
  assert.deepEqual(groupServersByAudio([{ key: 'a', audio: 'dub' }]).map(g => g.audio), ['dub']);
  assert.deepEqual(groupServersByAudio([]), []);
});

test('melhor do áudio é o primeiro provado; sem prova, undefined', () => {
  assert.equal(bestServerForAudio(servers, 'dub').key, 'srv_saimo_hls');
  assert.equal(bestServerForAudio(servers, 'leg').key, 'srv_byse');
  assert.equal(bestServerForAudio([{ key: 'a', audio: 'unknown' }], 'dub'), undefined);
});

test('modal: toggle só com os dois idiomas provados, troca pelo onServerChange manual', () => {
  const modal = read('src/components/player/AudioSubtitleModal.tsx');
  assert.match(modal, /provenAudios\.length === 2/, 'toggle exige dub+leg provados');
  assert.match(modal, /bestServerForAudio\(displayAudioServers, audio\)/, 'alvo é o melhor daquele áudio');
  assert.match(modal, /onServerChange\?\.\(target\.key\)/, 'mesma troca manual: posição preservada + play');
  assert.match(modal, /aria-label="Idioma do áudio"/);
  assert.match(modal, /Trocar para áudio/, 'rótulo prático da troca');
  // Guest não troca idioma (mesma trava da troca de servidor).
  assert.match(modal, /disabled=\{serverChangeDisabled\}/);
  // Skeleton intacto enquanto verifica: sem toggle/lista parcial.
  assert.match(modal, /!serversLoading && provenAudios\.length === 2/);
  assert.match(modal, /Verificando servidores…/);
  // Agrupado, cabeçalho só com mais de um grupo.
  assert.match(modal, /audioGroups\.map/);
  assert.match(modal, /audioGroups\.length > 1/);
});

test('troca manual preserva posição e dá play (contrato existente)', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /Troca MANUAL de servidor é intenção de assistir/);
  assert.match(modal, /const resumePosition = confirmedResumePosition\(\)/);
});
