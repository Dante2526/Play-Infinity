const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("push Android: manifest declara POST_NOTIFICATIONS e canal default do FCM", () => {
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
  assert.match(manifest, /com\.google\.firebase\.messaging\.default_notification_channel_id/);
  assert.match(manifest, /play_infinity_updates/);
});

test("push Android: MainActivity cria canal IMPORTANCE_HIGH com o mesmo id", () => {
  const main = read("android/app/src/main/java/com/playinfinity/app/MainActivity.java");
  assert.match(main, /new NotificationChannel\(\s*"play_infinity_updates"/);
  assert.match(main, /IMPORTANCE_HIGH/);
});

test("push Android: payload do servidor tem notification + android high + channelId", () => {
  const payload = read("server/services/pushPayload.ts");
  assert.match(payload, /ANDROID_PUSH_CHANNEL_ID = "play_infinity_updates"/);
  assert.match(payload, /notification: \{ title, body \}/);
  assert.match(payload, /priority: "high"/);
  assert.match(payload, /channelId: ANDROID_PUSH_CHANNEL_ID/);
  // Todos os remetentes de push pro usuario usam o payload padrao
  for (const f of [
    "server/services/catalogWatcher.ts",
    "server/services/newReleasesWatcher.ts",
    "server/services/dunningWatcher.ts",
    "server/routes/adminOps.ts",
  ]) {
    assert.match(read(f), /buildPushPayload\(/, f);
  }
});

test("push Android: foreground apresenta banner/badge/som e token salva sem permissao", () => {
  assert.match(read("capacitor.config.ts"), /presentationOptions: \["alert", "badge", "sound"\]/);
  const client = read("src/services/pushNotifications.ts");
  assert.match(client, /const granted = result\?\.receive === "granted"/);
  assert.match(client, /return granted && Boolean\(token\)/);
});
