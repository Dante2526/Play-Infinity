// Indicação/favoritos/legado bloqueados pelas regras do Firestore
// p/ cliente comum (auditoria 27/12): resolução e contador da rede no
// servidor, campos reais de sync liberados com teto, legado só some.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("indicação resolve no servidor, sem ler usuarios de terceiros no cliente", () => {
  const svc = read("src/services/referralService.ts");
  assert.match(svc, /\/api\/referral\/resolve/);
  assert.doesNotMatch(svc, /collection\(db, "usuarios"\)/);
  const payments = read("server/routes/payments.ts");
  assert.match(payments, /router\.post\("\/api\/referral\/resolve", paymentActionLimiter/);
  assert.match(payments, /authenticatePaymentUser\(req\)/);
  // Resposta mínima: nenhum e-mail do indicador vaza.
  const resolveBlock = payments.slice(payments.indexOf("/api/referral/resolve"), payments.indexOf("/api/referral/sync"));
  assert.doesNotMatch(resolveBlock, /email: d\.email/);
  assert.match(resolveBlock, /referrer\.id === authenticated\.userId/);
  // Cadastro passa o token da conta recém-criada.
  assert.match(read("src/components/AuthModal.tsx"), /resolveReferrerData\(refCode, await userCred\.user\.getIdToken/);
});

test("contador da rede vem do sync do servidor; perfil não consulta terceiros", () => {
  const payments = read("server/routes/payments.ts");
  assert.match(payments, /referredFriendsCount/);
  assert.match(payments, /where\("rootReferrer", "==", authenticated\.userId\)\.count\(\)/);
  const profile = read("src/pages/UserProfilePage.tsx");
  assert.doesNotMatch(profile, /where\("rootReferrer"/);
  assert.doesNotMatch(profile, /where\("email", "==", user\.email\)/);
  assert.match(profile, /getDoc\(doc\(db, "administradores", user\.uid\)\)/);
});

test("regras liberam campos reais de favoritos/notificações com teto", () => {
  const rules = read("firestore.rules");
  for (const field of [
    "favoritosRemovidos", "favoritosTimestamps", "favoritosTipos",
    "favoritosTodosPerfis", "favoritosRemovidosPorPerfil",
    "favoritosTimestampsPorPerfil", "favoritosTiposPorPerfil",
    "readNotificationsPorPerfil",
  ]) {
    // create + update (setDoc merge em doc novo cai em create)
    assert.ok(rules.split(`"${field}"`).length >= 3, `${field} em create+update+validação`);
  }
  // Leitura de usuarios continua fechada (não relaxar).
  assert.match(rules, /allow read: if isOwner\(userId\) \|\| isAdmin\(\);/);
});

test("legado playbackHistory/watchedEpisodes só pode ser apagado", () => {
  const rules = read("firestore.rules");
  assert.match(rules, /!affectedKeys\.hasAny\(\["playbackHistory"\]\) \|\| !\("playbackHistory" in request\.resource\.data\)/);
  assert.match(rules, /!affectedKeys\.hasAny\(\["watchedEpisodes"\]\) \|\| !\("watchedEpisodes" in request\.resource\.data\)/);
  assert.match(rules, /favOk && legacyOk/);
});

test("renewTravelItem relê a fila antes de gravar (sem lost update)", () => {
  const smart = read("src/services/smartDownloads.ts");
  const renew = smart.slice(smart.indexOf("export async function renewTravelItem"));
  assert.equal((renew.match(/getTravelQueue\(\)\.map/g) || []).length, 2);
  assert.doesNotMatch(renew.slice(0, renew.indexOf("downloadTravelItemNow")), /saveTravelQueue\(\s*queue\.map/);
});

test("centerKind do balão ignora texto denso (índice 0)", () => {
  const balloon = read("src/services/hqBalloonMode.ts");
  assert.match(balloon, /Math\.max\(centerKindCounts\[1\], centerKindCounts\[2\], centerKindCounts\[3\]\)/);
  assert.doesNotMatch(balloon, /indexOf\(Math\.max\(\.\.\.centerKindCounts\)\)/);
});
