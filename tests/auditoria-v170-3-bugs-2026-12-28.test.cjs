/**
 * Auditoria do commit 4bc4014 (v1.5.170): 3 bugs — listener zumbi em
 * useSubscription, hash/flag de sync sem persistir em smartDownloads
 * e conta legada users/{uid} sem tempo real (useSubscription + App).
 * Guardas estáticas sobre os contratos corrigidos.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const sub = read("src/hooks/useSubscription.ts");
const smart = read("src/services/smartDownloads.ts");
const app = read("src/App.tsx");

// 1. [ALTO] listeners no escopo do useEffect, sem return morto
test("useSubscription: unsubscribe vive no useEffect e limpa em auth/retry/cleanup", () => {
  const effectScope = sub.indexOf("let activeUnsubscribeSnap");
  const authCallback = sub.indexOf("auth.onAuthStateChanged");
  assert.ok(effectScope > -1 && effectScope < authCallback, "declarado antes do callback de auth");
  assert.match(sub, /const clearSnapshotListener = \(\) => \{\s*activeUnsubscribeSnap\?\.\(\);\s*activeUnsubscribeSnap = null;/);
  assert.match(sub, /const clearLegacySnapshotListener = \(\) => \{\s*legacyUnsubscribeSnap\?\.\(\);\s*legacyUnsubscribeSnap = null;/);
  // início de cada disparo de auth (logout/troca/re-login)
  assert.match(sub, /const gen = \+\+authGeneration;\s*\/\/ Logout[\s\S]*?clearAllSnapshotListeners\(\);/);
  // retry cancela o anterior antes de reanexar
  assert.match(sub, /\/\/ Retry nunca sobrescreve sem cancelar o anterior\.\s*clearSnapshotListener\(\);\s*activeUnsubscribeSnap = onSnapshot\(/);
  // cleanup real do efeito
  assert.match(sub, /disposed = true;[\s\S]*?clearAllSnapshotListeners\(\);\s*unsubscribeAuth\(\);/);
  // return morto do callback de auth sumiu
  assert.doesNotMatch(sub, /attachUserSubscriptionListener\(user, 0\);\s*return \(\) => \{/);
});

// 3a. [MÉDIO] legado em tempo real no useSubscription
test("useSubscription: onSnapshot secundário em users, um só, principal manda", () => {
  assert.match(sub, /const attachLegacySubscriptionListener = \(targetUser: any\) => \{\s*if \(disposed \|\| gen !== authGeneration \|\| legacyUnsubscribeSnap \|\| primaryDocExists\) return;/);
  assert.match(sub, /legacyUnsubscribeSnap = onSnapshot\(\s*legacyRef,/);
  // principal existe -> legado sai; principal ausente -> legado entra
  assert.match(sub, /if \(snapshot\.exists\(\)\) \{\s*\/\/ Principal existe: ele manda, legado sai de cena\.\s*primaryDocExists = true;\s*clearLegacySnapshotListener\(\);/);
  assert.match(sub, /\} else \{\s*primaryDocExists = false;\s*attachLegacySubscriptionListener\(targetUser\);\s*\}/);
  // fallback de erro cai pro legado antes de desistir
  assert.match(sub, /const legacySnap = await getDoc\(docFn\(db, "users", targetUser\.uid\)\);[\s\S]*?attachLegacySubscriptionListener\(targetUser\);/);
  // expirada marca no doc de origem (principal ou legado)
  assert.match(sub, /await updateDoc\(ref, \{\s*assinatura: "EXPIRADA",/);
});

// 3b. [MÉDIO] legado em tempo real no App (nome/sync/revogação)
test("App: listener legado único, limpo no principal/cleanup, revogação confirmada", () => {
  assert.match(app, /let unsubscribeLegacyUserDoc: \(\(\) => void\) \| null = null;/);
  assert.match(app, /const attachLegacyListener = \(\) => \{\s*if \(!isSubscribed \|\| revoking \|\| unsubscribeLegacyUserDoc\) return;/);
  assert.match(app, /unsubscribeLegacyUserDoc = onSnapshot\(legacyRef,/);
  // mesmo tratamento de dados p/ principal e legado
  assert.match(app, /handleUserDocData\(snap\.data\(\), !!snap\.metadata\?\.hasPendingWrites\)/);
  assert.match(app, /const handleUserDocData = \(data: any, hasPendingWrites: boolean\) => \{/);
  assert.ok((app.match(/handleUserDocData\(snap\.data\(\)/g) || []).length >= 2, "principal + legado");
  // principal existe -> legado sai; cleanup limpa os dois
  assert.match(app, /\/\/ Principal existe: ele manda, listener legado sai de cena\.\s*clearLegacyListener\(\);/);
  assert.match(app, /return \(\) => \{\s*isSubscribed = false;\s*clearLegacyListener\(\);\s*unsubscribeUserDoc\(\);\s*\};/);
  // legado que existia e sumiu -> confirma nos dois docs antes de deslogar
  assert.match(app, /const wasLegacy = legacyExists === true;\s*legacyExists = false;\s*if \(wasLegacy\) void confirmAndRevokeIfMissing\(\);/);
  assert.match(app, /const directCheck = await getDocFromServer\(userRef\);[\s\S]*?const legacySnap = await getDocFromServer\(legacyRef\);[\s\S]*?const adminSnap = await getDocFromServer\(doc\(db, "administradores", currentUser\.uid\)\);/);
});

// 2. [MÉDIO] hash persiste e prefsFetchedUid só após a rede
test("smartDownloads: hash do seriesAssistindo persiste via loadState+saveState", () => {
  assert.match(smart, /await setDoc\(userRef, \{ seriesAssistindo: ids \}, \{ merge: true \}\);[\s\S]*?const fresh = loadState\(\);\s*fresh\.syncedSeriesHash = hash;\s*fresh\.syncedSeriesUid = user\.uid;\s*saveState\(fresh\);/);
});

test("smartDownloads: prefsFetchedUid marca só após leitura concluir", () => {
  // scan não marca antes da rede (só se já há preferência local)
  assert.doesNotMatch(smart, /state\.prefsFetchedUid = user\.uid;\s*void fetchOfflinePrefsFromCloud/);
  assert.match(smart, /if \(safeLocalStorage\.getItem\(PREFS_KEY\)\) \{\s*state\.prefsFetchedUid = user\.uid;\s*\} else \{\s*void fetchOfflinePrefsFromCloud\(user\.uid\);/);
  // fetch marca depois do getDoc concluir, recarregando o estado
  const fetchBody = smart.slice(smart.indexOf("async function fetchOfflinePrefsFromCloud"));
  assert.ok(fetchBody.indexOf("await getDoc(userRef)") < fetchBody.indexOf("markPrefsFetched(uid);\n  } catch"), "marca após getDoc");
  assert.match(smart, /function markPrefsFetched\(uid: string\): void \{\s*if \(auth\?\.currentUser\?\.uid !== uid\) return;\s*const fresh = loadState\(\);\s*fresh\.prefsFetchedUid = uid;\s*saveState\(fresh\);/);
  // troca de conta durante a leitura não adota prefs da anterior
  assert.match(fetchBody, /if \(auth\?\.currentUser\?\.uid !== uid\) return;/);
});
