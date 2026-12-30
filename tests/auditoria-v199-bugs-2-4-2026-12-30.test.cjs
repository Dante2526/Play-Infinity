// Auditoria v199, bugs 2 e 4 (v1.5.200 local, sem enviar):
// 2) "Assistindo Agora" inconsistente: contador/modal contavam
//    presenca (lastActive 5min) e a lista chamava a mesma pessoa de
//    "Ativo agora" (so lease vivo era "Assistindo"). Unificado:
//    isWatchingNow = lease vivo, sem admin, nas tres superficies.
// 4) Legenda piscando: activeAudio vinha do find na serversList, que
//    esvazia no skeleton/refresh do seletor (null) e o auto desligava
//    e religava. Agora vem do activeServerAudio do modal
//    (knownServerAudio) com trava do ultimo confirmado por
//    titulo+servidor (stableActiveAudio).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

const sub = loadProduction("src/utils/subscriptionStatus.ts", ["ADMIN_EMAILS", "isAdminEmail"]);
const admin = loadProduction(
  "src/utils/adminUsers.ts",
  ["isWatchingNow", "isRecentlyActive", "countWatchingNow"],
  { isAdminEmail: sub.isAdminEmail },
);
const sync = loadProduction("src/utils/subtitleSync.ts", [
  "stableActiveAudio",
  "subtitleAutoEnabled",
  "serverProvidesOwnSubtitle",
]);

const NOW = 1_700_000_000_000;
const lease = [{ label: "Chrome (Windows)" }];

test("bug2: assistindo agora e so lease vivo, presenca nao conta", () => {
  // Lease vivo mesmo com heartbeat de presenca atrasado: assistindo.
  assert.equal(admin.isWatchingNow({ email: "a@b.com", playbackNowDevices: lease }), true);
  // Presenca recente sem lease: NAO assistindo (era o contador/modal).
  assert.equal(admin.isWatchingNow({ email: "a@b.com", playbackNowDevices: [] }), false);
  assert.equal(admin.isWatchingNow({ email: "a@b.com" }), false);
  assert.equal(admin.isWatchingNow({ email: "a@b.com", playbackNowDevices: null }), false);
  // Admin com lease continua fora.
  assert.equal(admin.isWatchingNow({ email: sub.ADMIN_EMAILS[0], playbackNowDevices: lease }), false);
  assert.equal(
    admin.countWatchingNow([
      { email: "a@b.com", playbackNowDevices: lease },
      { email: "c@d.com", playbackNowDevices: [] },
      { email: sub.ADMIN_EMAILS[1], playbackNowDevices: lease },
      { email: "e@f.com", playbackNowDevices: [...lease, { label: "Smart TV" }] },
    ]),
    2,
  );
});

test("bug2: presenca recente segue distinta (Ativo agora), admin fora", () => {
  const recent = new Date(NOW - 60_000).toISOString();
  const stale = new Date(NOW - 10 * 60_000).toISOString();
  assert.equal(admin.isRecentlyActive({ email: "a@b.com", lastActive: recent }, NOW), true);
  assert.equal(admin.isRecentlyActive({ email: "a@b.com", lastActive: stale }, NOW), false);
  assert.equal(admin.isRecentlyActive({ email: sub.ADMIN_EMAILS[0], lastActive: recent }, NOW), false);
  assert.equal(admin.isRecentlyActive({ email: "a@b.com", lastActive: "lixo" }, NOW), false);
});

test("bug2: contador, modal e lista usam a mesma regra (lease vivo)", () => {
  const service = read("src/services/adminUsersService.ts");
  assert.match(service, /isWatchingNow\(\{/);
  assert.doesNotMatch(service, /fiveMinutesAgo/);
  const page = read("src/pages/AdminPage.tsx");
  assert.match(page, /usersList\.filter\(isWatchingNow\)/);
  assert.doesNotMatch(page, /Atividade recente, sem player confirmado/);
  assert.doesNotMatch(page, /atividade nos últimos 5 minutos/);
  const list = read("src/components/admin/AdminUsersList.tsx");
  assert.match(list, /const watchingNow = isWatchingNow\(client\)/);
  assert.match(list, /isOnlineNow = watchingNow \|\| isRecentlyActive\(client\)/);
  assert.match(list, /Assistindo agora · \$\{playbackLabel\}/);
  assert.doesNotMatch(read("src/components/admin/AdminUsersDashboard.tsx"), /últimos 5 minutos/);
});

test("bug4: unknown/nulo transitorio nao apaga o audio confirmado", () => {
  let s = sync.stableActiveAudio(null, "t1:srv_byse", "leg");
  assert.equal(s.audio, "leg");
  // Skeleton/refresh: lista vazia (null) e health expirado (unknown).
  s = sync.stableActiveAudio(s, "t1:srv_byse", null);
  assert.equal(s.audio, "leg");
  s = sync.stableActiveAudio(s, "t1:srv_byse", "unknown");
  assert.equal(s.audio, "leg");
  // O auto da legenda nao pisca nesse intervalo.
  assert.equal(
    sync.subtitleAutoEnabled({ serverKey: "srv_byse", audio: s.audio, preferredEnabled: false }),
    true,
  );
  // Audio novo confirmado troca na hora.
  s = sync.stableActiveAudio(s, "t1:srv_byse", "dub");
  assert.equal(s.audio, "dub");
  s = sync.stableActiveAudio(s, "t1:srv_byse", null);
  assert.equal(s.audio, "dub");
});

test("bug4: troca de titulo/servidor zera a trava (sem vazar audio)", () => {
  const s = sync.stableActiveAudio(null, "t1:srv_byse", "leg");
  assert.equal(sync.stableActiveAudio(s, "t1:srv_mixdrop", null).audio, "unknown");
  assert.equal(sync.stableActiveAudio(s, "t2:srv_byse", "unknown").audio, "unknown");
  assert.equal(sync.stableActiveAudio(null, "t1:srv_byse", undefined).audio, "unknown");
});

test("bug4: modal passa activeServerAudio e a skin usa a trava", () => {
  const modal = read("src/components/VideoPlayerModal.tsx");
  assert.match(modal, /activeServerAudio=\{isOfflineMediaUrl \|\| selectedServerKey === "srv_download" \? "unknown" : activeServerAudio\}/);
  const skin = read("src/components/NetflixPlayerSkin.tsx");
  assert.match(skin, /activeServerAudio \?\? serversList\?\.find\(srv => srv\.key === activeServerKey\)\?\.audio/);
  assert.match(skin, /activeAudio: stableAudio\.audio/);
  assert.doesNotMatch(skin, /activeAudio: serversList/);
});
