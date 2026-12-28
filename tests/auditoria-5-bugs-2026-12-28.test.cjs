// Auditoria 28/12 (snapshot 3a3b257): tombstones vazando entre
// contas, fallbacks de indicação quebrados por toLowerCase, regex
// literal com escape duplo, centerKind zerado em empate e slug sem
// escape em RegExp de capítulos de mangá.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("clearLocalUserData apaga tombstones/tipos do perfil principal", () => {
  const safe = read("src/utils/safeStorage.ts");
  assert.match(safe, /"playinfinity_favorite_tombstones"/);
  assert.match(safe, /"playinfinity_favorite_types"/);
  // Chaves reais dos serviços conferem com a lista de limpeza.
  const fav = read("src/services/favorites.ts");
  assert.match(fav, /FAVORITE_TOMBSTONES_KEY = "playinfinity_favorite_tombstones"/);
  assert.match(fav, /FAVORITE_TYPES_KEY = "playinfinity_favorite_types"/);
});

test("indicação: UID case-sensitive e e-mail com maiúsculas resolvem", () => {
  const svc = read("src/services/referralService.ts");
  assert.doesNotMatch(svc, /cleanCode = code\.trim\(\)\.toLowerCase\(\)/);
  const payments = read("server/routes/payments.ts");
  const block = payments.slice(
    payments.indexOf("/api/referral/resolve"),
    payments.indexOf("/api/referral/sync"),
  );
  assert.match(block, /const rawCode = .*req\.body\?\.code.*\.trim\(\)/);
  assert.match(block, /doc\(rawCode\)\.get\(\)/);
  assert.doesNotMatch(block, /doc\(code\)\.get\(\)/);
  // E-mail: tenta normalizado e como veio (contas antigas).
  assert.match(block, /emailVariant/);
  // Cadastro novo grava e-mail normalizado.
  assert.match(read("src/components/AuthModal.tsx"), /email: email\.trim\(\)\.toLowerCase\(\)/);
});

test("fallback de episódio ativo casa HTML real (sem escape duplo)", () => {
  const diag = read("server/routes/diagnostics.ts");
  const line = diag.split("\n").find((l) => l.includes("activeMatch ="));
  assert.ok(line, "linha do activeMatch existe");
  assert.doesNotMatch(line, /\\\\s\+|\\\\d\+/);
  const re = /class=["'][^"']*episodeOption\s+active[^"']*["'][^>]*data-contentid=["'](\d+)["']/i;
  const html = '<a class="episodeOption active" data-contentid="12345">E1</a>';
  assert.equal(html.match(re)[1], "12345");
});

test("centerKind não zera em empate com o índice 0", () => {
  const balloon = read("src/services/hqBalloonMode.ts");
  assert.match(balloon, /indexOf\(centerKindMax, 1\)/);
  const counts = [5, 5, 1, 0];
  const max = Math.max(counts[1], counts[2], counts[3]);
  assert.equal(counts.indexOf(max, 1), 1);
});

test("slug escapado e ponto decimal literal no parser de capítulos", () => {
  const hq = read("server/services/hqProviders.ts");
  assert.match(hq, /function escapeRegExp/);
  assert.match(hq, /escapeRegExp\(slug\)/);
  assert.doesNotMatch(hq, /new RegExp\(`\^\/manga\/\$\{slug\}\//);
  assert.ok(!hq.includes('"/" + slug +'), "slug cru não entra em RegExp");
  const escapeRegExp = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp("^/" + escapeRegExp("a.b") + "-capitulo-([0-9]+(?:\\.[0-9]+)?)/?$", "i");
  assert.equal(re.exec("/a.b-capitulo-10.5")[1], "10.5");
  assert.equal(re.exec("/axb-capitulo-10x5"), null);
});
