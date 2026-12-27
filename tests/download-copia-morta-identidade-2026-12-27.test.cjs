// Download Dexter New Blood S1E1 ainda 502 pós-v1.5.156 (2026-12-27):
// a cópia StreamTape do lookup estava morta na origem (embed 404),
// mas a seleção por identidade do pool tinha outra cópia viva do
// mesmo episódio. O download só conhecia o fileId morto. Correção:
// identidade do título viaja na URL candidata e no ticket; a rota
// mede a candidata no pool e, morta definitiva, troca pela seleção
// verificada do título (MixDrop idem, irmão do mesmo contrato).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('cliente: candidata MixDrop/StreamTape carrega identidade, Saimo não', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /identity && c\.provider !== "saimo"/);
  assert.match(svc, /&tmdbId=\$\{identity\.tmdbId\}&type=\$\{identity\.type\}/);
  assert.match(svc, /\{ tmdbId, type: "tv", season, episode, name: seriesTitle \}/);
  assert.match(svc, /\{ tmdbId, type: "movie", name: title \}/);
});

test('ticket: identidade atravessa emissão e volta na URL assinada', () => {
  const svc = read('src/services/downloadService.ts');
  assert.match(svc, /identity: request\.identity/);
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /parseDownloadIdentity\(req\.body\?\.identity\)/);
  assert.match(mix, /&ticket=\$\{encodeURIComponent\(ticket\)\}\$\{identityParams\}/);
  // Identidade inválida é ignorada, nunca vira erro de ticket.
  assert.match(mix, /if \(!type \|\| !Number\.isInteger\(tmdbId\)/);
});

test('StreamTape: candidata morta troca pela seleção do título', () => {
  const tape = read('server/routes/streamtapeRoutes.ts');
  assert.match(tape, /sourcePool\.selectDetailed\(\s*\[\{ fileId, source: "direct" as const, audio: "" \}\]\)/);
  assert.match(tape, /verdict && !verdict\.transient/);
  assert.match(tape, /selectIdentitySource\(identity, \[fileId\]\)/);
  assert.match(tape, /fileId: effectiveFileId/);
});

test('MixDrop: candidata morta troca pela seleção do título', () => {
  const mix = read('server/routes/mixdrop.ts');
  assert.match(mix, /mixdropPool\.selectDetailed\(\s*\[\{ fileId, source: "direct" as const, audio: "" \}\]\)/);
  assert.match(mix, /selectAlternativeMixdropCopy\(downloadIdentity, fileId\)/);
  assert.match(mix, /mixdropPool\.select\(list, \[excludeFileId\]\)/);
  // Busy/sem alternativa mantém o caminho normal (resolve/cache).
  assert.match(mix, /else if \(cached && cached\.expiresAt > Date\.now\(\) \+ 60000\)/);
});
