/**
 * Auditoria de leituras Firestore 2026-12-27: drenos periódicos e
 * por-espectador que restavam após o pacote de quota de 2026-12-26.
 * Travas de fiação: cada correção nomeada não pode regredir em
 * silêncio (varredura de coleção inteira voltando, heartbeat relendo
 * doc do usuário, boot com 5 getDoc do mesmo doc...).
 */
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

describe("quota: lease por espectador", () => {
  const src = read("server/services/playbackLeases.ts");
  test("heartbeat usa cache de plano e release não lê doc do usuário", () => {
    assert.match(src, /operation === "heartbeat" \? cachedLeasePlan\(uid, now\)/);
    assert.match(src, /operation !== "release" && !cachedPlan/);
    assert.match(src, /LEASE_PLAN_CACHE_TTL_MS = 5 \* 60 \* 1000/);
    assert.match(src, /primeLeasePlan\(uid, resolvedPlan, now\)/);
  });
  test("heartbeat com TTL folgado não grava", () => {
    assert.match(src, /heartbeatFreshEnough/);
    assert.match(src, /ownExisting\.expiresAt - now > 40_000/);
  });
});

describe("quota: sync de histórico durante o play", () => {
  test("max wait 120s (pausa/fechar/pagehide flusham na hora)", () => {
    assert.match(read("src/services/playbackHistory.ts"), /PLAYBACK_CLOUD_SYNC_MAX_WAIT_MS = 120000/);
    assert.match(read("src/components/NetflixPlayerSkin.tsx"), /flushPlaybackHistoryCloud/);
  });
});

describe("quota: boot sem 5 getDoc do mesmo doc", () => {
  test("fetch compartilhado com dedupe+TTL curto", () => {
    const shared = read("src/services/userDocCloudFetch.ts");
    assert.match(shared, /TTL_MS = 10_000/);
    assert.match(shared, /cached\.uid === uid/);
  });
  for (const rel of [
    "src/services/favorites.ts",
    "src/services/profiles.ts",
    "src/services/notifications.ts",
    "src/services/playbackHistory.ts",
    "src/services/watchedEpisodes.ts",
  ]) {
    test(`${rel} usa fetchUserDocShared no fetch da nuvem`, () => {
      assert.match(read(rel), /fetchUserDocShared\(user\.uid\)/);
    });
  }
});

describe("quota: presença", () => {
  test("sem assistir = 10min; tocando mantém 3min", () => {
    const app = read("src/App.tsx");
    assert.match(app, /!force && !playing && Date\.now\(\) - lastPresenceAt < 10 \* 60000/);
    assert.match(app, /setInterval\(updatePresence, 3 \* 60000\)/);
  });
});

describe("quota: varreduras de coleção", () => {
  test("dunning filtra granted (não varre todos 2x/dia)", () => {
    assert.match(read("server/services/dunningWatcher.ts"),
      /collection\("usuarios"\)\.where\("notifPermission", "==", "granted"\)\.get\(\)/);
  });
  test("notif-stats com cache 5min + stale-if-error + select enxuto", () => {
    const ops = read("server/routes/adminOps.ts");
    assert.match(ops, /NOTIF_STATS_TTL_MS = 5 \* 60 \* 1000/);
    assert.match(ops, /stale: true/);
    assert.match(ops, /collection\("usuarios"\)\.select\(/);
  });
  test("aba push não faz getDocs próprio (reusa notif-stats)", () => {
    const push = read("src/components/AdminPushNotifications.tsx");
    assert.doesNotMatch(push, /getDocs\(collection/);
    assert.match(push, /for \(const u of notifUsers\)/);
  });
  test("token admin desvincula por consulta de token, sem varrer usuarios", () => {
    const sentinel = read("server/services/adminSentinel.ts");
    assert.match(sentinel, /where\("fcmTokens", "array-contains", cleanToken\)/);
    assert.doesNotMatch(sentinel, /collection\("usuarios"\)\.select\("email", "fcmToken", "fcmTokens"\)\.get\(\)/);
  });
  test("créditos de indicação com orderBy+limit", () => {
    assert.match(read("server/services/referralDiscount.ts"),
      /collection\("referral_credits"\)\.orderBy\("grantedAt", "desc"\)\.limit\(limit\)\.get\(\)/);
  });
  test("bugs do painel com limit(200)", () => {
    assert.match(read("src/components/AdminBugReports.tsx"), /limit\(200\)/);
  });
});
