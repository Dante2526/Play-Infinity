const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { extractReferralCode } = require("../src/services/referralLogic.cjs");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// 1. [CRÍTICO] sync não cria doc sombra em usuarios/ p/ conta legada users/
test("syncs resolvem o doc real e abortam sem doc (sem sombra)", () => {
  const helper = read("src/services/userDocCloudFetch.ts");
  assert.match(helper, /export async function resolveUserDocRef/);
  assert.match(helper, /collection \? doc\(db, collection, uid\) : null/);
  for (const rel of [
    "src/services/favorites.ts",
    "src/services/notifications.ts",
    "src/services/hqProgressSync.ts",
    "src/services/profiles.ts",
    "src/services/smartDownloads.ts",
    "src/services/pushNotifications.ts",
  ]) {
    const src = read(rel);
    assert.match(src, /resolveUserDocRef/, rel);
    assert.doesNotMatch(src, /setDoc\(doc\(db, "usuarios"/, rel);
    assert.doesNotMatch(src, /updateDoc\(doc\(db, "usuarios"/, rel);
  }
  // Histórico/assistidos: legada grava só em users/, nenhum doc não escreve.
  for (const rel of ["src/services/playbackHistory.ts", "src/services/watchedEpisodes.ts"]) {
    const src = read(rel);
    assert.match(src, /targetCollection/, rel);
    assert.match(src, /doc\(db, "users", capturedUid\)/, rel);
    assert.doesNotMatch(src, /setDoc\(doc\(db, "usuarios", capturedUid\)/, rel);
  }
});

// 2. [ALTO] falha transitória do Asaas não apaga restorePending/applied
test("fetchSubscription discrimina 404 de erro transitório e sync aborta no erro", () => {
  const src = read("server/services/referralDiscount.ts");
  assert.match(src, /res\.status === 404\) return \{ status: "not_found" \}/);
  assert.match(src, /if \(!res\.ok\) return \{ status: "error" \}/);
  assert.match(src, /if \(fetched\?\.status === "error"\) return;/);
  // O aborto vem antes do bloco que limpa restorePending/reverte applied.
  assert.ok(src.indexOf('fetched?.status === "error"') < src.indexOf("if (!subscriptionUsable)"));
});

// 3. [MÉDIO] caixa do código de indicação preservada ponta a ponta
test("extractReferralCode preserva maiúsculas (UID case-sensitive)", () => {
  assert.equal(extractReferralCode("https://play-infinity.stream/?ref=AbC123XyZ"), "AbC123XyZ");
  assert.equal(extractReferralCode("https://play-infinity.stream/?ind=AMIGO_RAIZ"), "AMIGO_RAIZ");
  assert.equal(extractReferralCode("https://play-infinity.stream/?ref=carlos-123"), "carlos-123");
  const svc = read("src/services/referralService.ts");
  const stored = svc.slice(svc.indexOf("export function getStoredReferralCode"), svc.indexOf("export function clearStoredReferralCode"));
  assert.doesNotMatch(stored, /toLowerCase/);
});

// 4. [MÉDIO] troca rápida de conta não grava perfis/prefs da anterior
test("profiles e offlinePrefs capturam uid e cancelam timer na troca", () => {
  const profiles = read("src/services/profiles.ts");
  assert.match(profiles, /const capturedUid = auth\?\.currentUser\?\.uid;/);
  assert.match(profiles, /user\.uid !== capturedUid/);
  assert.match(profiles, /clearLocalProfilesState[\s\S]{0,200}clearTimeout\(syncTimer\)/);
  const smart = read("src/services/smartDownloads.ts");
  assert.match(smart, /const capturedUid = auth\?\.currentUser\?\.uid;/);
  assert.match(smart, /export function clearLocalSmartDownloadsState/);
  assert.match(read("src/App.tsx"), /clearLocalSmartDownloadsState\(\)/);
});
