/**
 * Auditoria do commit 7321492 (v1.5.169): 5 bugs + irmãos do mesmo
 * contrato (legado users/{uid} invisível / rota pública sem teto).
 * Comportamento onde dá (hqTrial cold-start, merge autoritativo),
 * guarda estática no restante.
 */
const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const esbuild = require("esbuild");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
let api;

before(async () => {
  const out = await esbuild.build({
    stdin: {
      contents: [
        "export { authorizeHqRead } from './server/services/hqTrial';",
        "export { mergeAuthoritativeUserDocs } from './server/services/userDocs';",
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    write: false,
    plugins: [{
      name: "stubs",
      setup(b) {
        b.onResolve({ filter: /firebaseAdmin$/ }, (a) => ({ path: a.path, namespace: "stub-firebase" }));
        b.onLoad({ filter: /.*/, namespace: "stub-firebase" }, () => ({
          contents: "export const getAdminDb = () => null;",
          loader: "js",
        }));
        b.onResolve({ filter: /requireAdminAuth$/ }, (a) => ({ path: a.path, namespace: "stub-auth" }));
        b.onLoad({ filter: /.*/, namespace: "stub-auth" }, () => ({
          contents: "export const verifyFirebaseUserToken = async () => null;",
          loader: "js",
        }));
      },
    }],
  });
  const m = new Module(path.join(root, "tests/virtual-auditoria-v169.cjs"), module);
  m.filename = path.join(root, "tests/virtual-auditoria-v169.cjs");
  m.paths = module.paths;
  m._compile(out.outputFiles[0].text, m.filename);
  api = m.exports;
});

const MIN = 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();
const reqWith = (uid) => ({
  header: (name) => (String(name).toLowerCase() === "authorization" ? `Bearer token-${uid}` : ""),
});
const depsFor = (db, at) => ({
  db,
  now: () => at,
  verifyToken: async (token) => {
    const uid = String(token).replace(/^Bearer\s+/i, "").replace(/^token-/, "");
    return { uid, email: `${uid}@exemplo.com`, emailVerified: true };
  },
});

// 1. [ALTO] cold-start error não prende legado em 403 falso
test("hqTrial: erro cold-start, backoff passa, legado users volta (peek e activate)", async () => {
  const now = Date.now();
  const store = {
    usuarios: {},
    users: {
      legadoPlus: { plano: "plus", assinatura: "ATIVA", dataExpiracao: iso(now + 30 * 24 * 60 * MIN) },
      legadoBase: { assinatura: "EXPIRADA", dataExpiracao: iso(now - 24 * 60 * MIN) },
    },
  };
  let down = true;
  const writes = [];
  const refFor = (collection, uid) => ({
    collection,
    uid,
    get: async () => {
      if (down) throw new Error("quota");
      return { exists: uid in store[collection], data: () => store[collection][uid] };
    },
  });
  const db = {
    collection: (name) => ({ doc: (uid) => refFor(name, uid) }),
    runTransaction: async (fn) => fn({
      get: async (ref) => ref.get(),
      set: (ref, fields) => {
        writes.push({ collection: ref.collection, uid: ref.uid });
        store[ref.collection][ref.uid] = { ...(store[ref.collection][ref.uid] || {}), ...fields };
      },
    }),
  };

  for (const [uid, mode] of [["legadoPlus", "peek"], ["legadoBase", "activate"]]) {
    const during = await api.authorizeHqRead(reqWith(uid), { mode }, depsFor(db, now));
    assert.equal(during.ok, false, uid);
    assert.equal(during.status, 503, `${uid}: quota vira 503 honesto`);
  }
  down = false;
  const after = now + 6 * MIN; // backoff de 5min vencido
  const peek = await api.authorizeHqRead(reqWith("legadoPlus"), { mode: "peek" }, depsFor(db, after));
  assert.equal(peek.ok, true, `Plus legado não fica preso em 403 após recuperar: ${JSON.stringify(peek)}`);
  assert.equal(peek.kind, "plus");
  const act = await api.authorizeHqRead(reqWith("legadoBase"), { mode: "activate" }, depsFor(db, after));
  assert.equal(act.ok, true, "activate legado após recuperar");
  assert.deepEqual(writes, [{ collection: "users", uid: "legadoBase" }], "janela grava no doc legado");
  const src = read("server/services/hqTrial.ts");
  assert.match(src, /const hasKnownCollection = Boolean\(cached\?\.data\);/);
  assert.doesNotMatch(src, /!snap\.exists && !cached\)/);
});

// 4. merge autoritativo (watchers/painel): principal manda, legado órfão entra
test("mergeAuthoritativeUserDocs: dedupe por uid, opt-out no principal vence, órfão entra", async () => {
  const doc = (coll, id) => ({ id, ref: { path: `${coll}/${id}` }, data: () => ({}) });
  const primaryExisting = new Set(["optout"]);
  const db = {
    collection: () => ({
      doc: (id) => ({ get: async () => ({ exists: primaryExisting.has(id) }) }),
    }),
  };
  const merged = await api.mergeAuthoritativeUserDocs(
    db,
    [doc("usuarios", "a"), doc("usuarios", "b")],
    [doc("users", "b"), doc("users", "optout"), doc("users", "legado")],
  );
  assert.deepEqual(merged.map((d) => d.ref.path), ["usuarios/a", "usuarios/b", "users/legado"]);
  // Varredura completa: sem leitura extra de existência.
  const dbBoom = { collection: () => { throw new Error("não devia ler"); } };
  const full = await api.mergeAuthoritativeUserDocs(
    dbBoom, [doc("usuarios", "a")], [doc("users", "a"), doc("users", "legado")],
    { primaryScanComplete: true },
  );
  assert.deepEqual(full.map((d) => d.ref.path), ["usuarios/a", "users/legado"]);
});

// 2. [MÉDIO] speedtest-up removida (sem uso em src, corpo cru sem teto)
test("sem rota /api/speedtest-up; down segue com limiter e teto", () => {
  const diag = read("server/routes/diagnostics.ts");
  assert.doesNotMatch(diag, /router\.post\("\/api\/speedtest-up"/);
  assert.match(diag, /router\.get\("\/api\/speedtest-down", speedtestLimiter/);
  assert.doesNotMatch(read("src/components/WhatsNewModal.tsx"), /speedtest-(up|down)/);
});

// 3. [MÉDIO] leituras de push resolvem o doc real
test("gate e tokenReceived leem via fetchUserDocShared (legado incluído)", () => {
  for (const rel of ["src/components/NotificationPermissionGate.tsx", "src/services/pushNotifications.ts", "src/services/watchParty.ts"]) {
    const src = read(rel);
    assert.match(src, /fetchUserDocShared/, rel);
    assert.doesNotMatch(src, /getDoc\(doc\(db, "usuarios"/, rel);
  }
});

// 4. watchers/painel consultam as duas coleções e atualizam via ref
test("catalog/dunning/adminOps/adminSentinel cobrem legado com principal autoritativo", () => {
  const catalog = read("server/services/catalogWatcher.ts");
  assert.match(catalog, /mergeAuthoritativeUserDocs\(db, primaryDocs, legacyDocs\)/);
  assert.match(catalog, /\["usuarios", "users"\]|db\.collection\("users"\)/);
  const dunning = read("server/services/dunningWatcher.ts");
  assert.match(dunning, /db\.collection\("users"\)\.where\("notifPermission"/);
  assert.match(dunning, /candidate\.ref\.update\(update\)/);
  assert.doesNotMatch(dunning, /collection\("usuarios"\)\.doc\(candidate\.docId\)\.update/);
  const admin = read("server/routes/adminOps.ts");
  assert.match(admin, /primaryScanComplete: true/);
  assert.match(admin, /await ref\.update\(update\)/);
  assert.doesNotMatch(admin, /collection\("usuarios"\)\.doc\(docId\)\.update/);
  const sentinel = read("server/services/adminSentinel.ts");
  assert.match(sentinel, /\["usuarios", "users"\]\.flatMap/);
  assert.match(sentinel, /ownerDocs\.set\(d\.ref\.path, d\)/);
});

// 5. [BAIXO] Paywall confirma legado também reassinaando
test("handleCheckPayment lê users sem pular reassinatura, com vencimento estendido", () => {
  const src = read("src/components/PaywallModal.tsx");
  const check = src.slice(src.indexOf("const handleCheckPayment"), src.indexOf("const handleCopyPix"));
  assert.doesNotMatch(check, /!isPaid && !allowResubscribe/);
  assert.match(check, /if \(!isPaid\) \{/);
  assert.equal((check.match(/initialExpiryRef\.current \+ 12 \* 3600 \* 1000/g) || []).length, 2,
    "mesma checagem de extensão nos dois docs");
});

// Irmãos cliente: lista/edição/criação admin não escondem nem atropelam legado
test("admin cliente: lista mescla, edição atualiza existente, criação não atropela legado", () => {
  const svc = read("src/services/adminUsersService.ts");
  assert.match(svc, /export async function updateAdminUserDocs/);
  assert.match(svc, /legacySnap\.docs\.filter\(\(d\) => !primaryIds\.has\(d\.id\)\)/);
  assert.doesNotMatch(svc, /updateDoc\(doc\(db, "usuarios", docSnap\.id\)/);
  for (const rel of ["src/components/admin/AdminEditUserModal.tsx", "src/pages/AdminPage.tsx"]) {
    assert.match(read(rel), /updateAdminUserDocs\(/, rel);
  }
  const create = read("src/components/admin/AdminCreateUserForm.tsx");
  assert.match(create, /getDoc\(doc\(db, "users", loginCred\.user\.uid\)\)/);
  assert.match(create, /primarySnap\.exists\(\) \|\| legacySnap\.exists\(\)/);
});
