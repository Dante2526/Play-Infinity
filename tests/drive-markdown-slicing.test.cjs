// Snapshot do Drive fatiado (2026-12-16): os 3 arquivos gigantes
// (frontend ~2,45 MB, backend ~1,95 MB) truncavam na leitura de outro
// agente pelo Google Drive e a análise saía incompleta. O gerador agora
// fatia em partes de até 200 KB com índice; arquivo-fonte maior que o
// teto é dividido por linhas com marcador de parte/faixa.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const { splitFileSections, packParts, MAX_PART_BYTES, PART_OVERHEAD_BYTES, isIgnored } =
  require('../scripts/generate-drive-markdown.cjs');

const byteLen = (s) => Buffer.byteLength(s, 'utf8');

test('arquivo pequeno vira uma seção só, sem marcador de parte', () => {
  const sections = splitFileSections('src/a.ts', 'const a = 1;\n', MAX_PART_BYTES - PART_OVERHEAD_BYTES);
  assert.equal(sections.length, 1);
  assert.match(sections[0], /Arquivo: `src\/a\.ts`/);
  assert.doesNotMatch(sections[0], /parte \d+ de \d+/);
});

test('arquivo gigante é dividido por linhas, sem perder nem duplicar linha', () => {
  const lines = Array.from({ length: 4000 }, (_, i) => `linha ${i + 1} ${'x'.repeat(60)}`);
  const budget = 64 * 1024;
  const sections = splitFileSections('src/components/VideoPlayerModal.tsx', lines.join('\n'), budget);
  assert.ok(sections.length > 1, 'deveria fatiar');
  for (const s of sections) assert.ok(byteLen(s) <= budget, `seção acima do orçamento: ${byteLen(s)}`);
  // Marcadores sequenciais e faixas contíguas cobrindo 1..4000.
  let expectedStart = 1;
  sections.forEach((s, i) => {
    const m = s.match(/\(parte (\d+) de (\d+) — linhas (\d+)–(\d+)\)/);
    assert.ok(m, `sem marcador na seção ${i}`);
    assert.equal(Number(m[1]), i + 1);
    assert.equal(Number(m[2]), sections.length);
    assert.equal(Number(m[3]), expectedStart);
    expectedStart = Number(m[4]) + 1;
  });
  assert.equal(expectedStart, 4001);
  // Conteúdo íntegro: toda linha aparece exatamente uma vez.
  const joined = sections.join('');
  for (const probe of ['linha 1 ', 'linha 2000 ', 'linha 4000 ']) {
    assert.equal(joined.split(probe).length - 1, 1, probe);
  }
});

test('packParts respeita o teto incluindo a reserva de cabeçalho/rodapé', () => {
  const budget = MAX_PART_BYTES - PART_OVERHEAD_BYTES;
  const sections = Array.from({ length: 30 }, (_, i) => `## seção ${i}\n${'y'.repeat(30 * 1024)}\n`);
  const parts = packParts(sections);
  assert.ok(parts.length > 1);
  assert.equal(parts.flat().length, sections.length, 'nenhuma seção perdida');
  for (const part of parts) {
    const bytes = part.reduce((acc, s) => acc + byteLen(s), 0);
    assert.ok(bytes <= budget, `parte acima do orçamento: ${bytes}`);
    assert.ok(bytes + PART_OVERHEAD_BYTES <= MAX_PART_BYTES);
  }
});

test('sync envia a lista dinâmica (índice + partes), sem os 3 gigantes fixos nem token embutido', () => {
  const sync = fs.readFileSync(path.join(root, 'scripts/sync-to-gdrive.cjs'), 'utf8');
  assert.doesNotMatch(sync, /"1_Frontend_Telas_e_Players\.md",\s*"2_Backend_e_Rotas\.md"/);
  assert.match(sync, /readdirSync\(DOCS_DIR\)/);
  assert.doesNotMatch(sync, /GDRIVE_SECRET_TOKEN \|\| "[^"]+"/, 'sem fallback de token no código');
  const gen = fs.readFileSync(path.join(root, 'scripts/generate-drive-markdown.cjs'), 'utf8');
  assert.match(gen, /00_INDICE\.md/);
  assert.match(gen, /_parte-/);
});

test('snapshot inclui tests/scripts/.github/android/public/data sem segredo nem catálogo', () => {
  for (const f of ['tests/a.cjs','scripts/x.py','.github/workflows/main.yml','android/app/src/main/java/A.java','public/offline.html','public/manifest.json','data/external-channels.clean.txt','android/gradlew']) {
    assert.equal(isIgnored(f), false, f);
  }
  for (const f of ['android/app/google-services.json','android/app/src/main/assets/public/server.cjs','data/encontrei-catalog.json','public/data/vizer-movie-ids.json','x.keystore','.env','node_modules/a.js']) {
    assert.equal(isIgnored(f), true, f);
  }
  const gen = fs.readFileSync(path.join(root, 'scripts/generate-drive-markdown.cjs'), 'utf8');
  for (const prefix of ['4_Testes','5_Scripts_e_CI','6_Android_Nativo','7_Public_e_Data']) assert.match(gen, new RegExp(prefix));
  assert.match(gen, /Fora do snapshot \(listados, sem conteúdo\)/);
});
