// Animações do painel admin: uma por tipo de ação, movimento
// reduzido desligando tudo e fantasma de saída sem segurar a ação.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");
const css = read("src/index.css");

const anim = loadProduction("src/utils/adminAnimations.ts", [
  "ADMIN_EXIT_MS",
  "adminStaggerDelayMs",
  "adminRemovedIds",
  "shouldGhostAdminExit",
]);

describe("admin animações: lógica pura", () => {
  test("stagger cresce com teto", () => {
    assert.equal(anim.adminStaggerDelayMs(0), 0);
    assert.equal(anim.adminStaggerDelayMs(2), 90);
    assert.equal(anim.adminStaggerDelayMs(50), 450);
    assert.equal(anim.adminStaggerDelayMs(-3), 0);
  });

  test("removidos são só os que sumiram", () => {
    assert.deepEqual(anim.adminRemovedIds(["a", "b", "c"], ["a", "c"]), ["b"]);
    assert.deepEqual(anim.adminRemovedIds(["a"], ["a", "b"]), []);
  });

  test("fantasma só em remoção pontual, não em troca de filtro", () => {
    assert.equal(anim.shouldGhostAdminExit(1, 40), true);
    assert.equal(anim.shouldGhostAdminExit(2, 3), true);
    assert.equal(anim.shouldGhostAdminExit(30, 40), false);
    assert.equal(anim.shouldGhostAdminExit(0, 40), false);
  });
});

describe("admin animações: CSS distinto por ação", () => {
  const classes = [
    "pi-admin-row-in",
    "pi-admin-revoke-exit",
    "pi-admin-delete-exit",
    "pi-admin-success-pop",
    "pi-admin-time-added",
    "pi-admin-time-float",
    "pi-admin-plan-flip",
    "pi-admin-copy-check",
    "pi-admin-error-shake",
    "pi-admin-toast-in",
    "pi-admin-toast-error",
    "pi-admin-modal-in",
    "pi-admin-section-in",
    "pi-admin-chip-pop",
    "pi-admin-expand-in",
    "pi-admin-skeleton",
    "pi-admin-bell-swing",
    "pi-admin-block-slam",
    "pi-admin-unblock-rise",
    "pi-admin-resolve-sweep",
    "pi-admin-save-glow",
    "pi-admin-refresh-spin",
    "pi-admin-count-pop",
    "pi-admin-created-in",
    "pi-admin-tab-pop",
    "pi-admin-modal-out",
    "pi-admin-backdrop-out",
    "pi-admin-toast-out",
    "pi-admin-status-flip",
    "pi-admin-empty-in",
    "pi-admin-panel-out",
  ];

  test("cada ação tem keyframe próprio definido", () => {
    for (const cls of classes) {
      assert.ok(css.includes(`.${cls}`), `classe ${cls} definida`);
    }
    const keyframes = new Set([...css.matchAll(/@keyframes (pi-admin-[a-z-]+)/g)].map((m) => m[1]));
    assert.ok(keyframes.size >= 26, `keyframes distintos: ${keyframes.size}`);
  });

  test("movimento reduzido desliga todas", () => {
    const adminCss = css.slice(css.indexOf("Painel admin:"), css.indexOf("Site (fora do admin)"));
    const reduced = adminCss.slice(adminCss.lastIndexOf("@media (prefers-reduced-motion: reduce)"));
    for (const cls of classes) {
      assert.ok(reduced.includes(`.${cls}`), `${cls} no reduced-motion`);
    }
    assert.ok(reduced.includes("animation: none"));
  });

  test("animações são curtas (nenhuma passa de 1.5s)", () => {
    for (const m of css.matchAll(/\.pi-admin-[a-z-]+\s*\{[^}]*animation:[^;}]*?(\d+(?:\.\d+)?)s/g)) {
      assert.ok(Number(m[1]) <= 1.5, `duração ${m[1]}s`);
    }
  });
});

describe("admin animações: ligadas nas ações reais", () => {
  test("revogar usa fantasma de saída na lista de usuários", () => {
    const list = read("src/components/admin/AdminUsersList.tsx");
    assert.ok(list.includes("useAdminExitGhosts(filteredUsers)"));
    assert.ok(list.includes("pi-admin-revoke-exit"));
    assert.ok(list.includes("pi-admin-time-float"));
    assert.ok(list.includes("pi-admin-copy-check"));
    assert.ok(list.includes("pi-admin-plan-flip"));
    assert.ok(list.includes("pi-admin-delete-exit"));
  });

  test("página admin: toast, aba, modal e tempo vindo da ação", () => {
    const page = read("src/pages/AdminPage.tsx");
    assert.ok(page.includes("pi-admin-toast-in"));
    assert.ok(page.includes("pi-admin-toast-error"));
    assert.ok(page.includes("pi-admin-section-in"));
    assert.ok(page.includes("pi-admin-modal-in"));
    assert.ok(page.includes("setRecentlyExtended"));
  });

  test("irmãos: push, bugs, bloqueios, canais, saúde, cadastro, edição", () => {
    assert.ok(read("src/components/AdminPushNotifications.tsx").includes("pi-admin-bell-swing"));
    assert.ok(read("src/components/AdminBugReports.tsx").includes("pi-admin-resolve-sweep"));
    assert.ok(read("src/components/ServerBlocksAdmin.tsx").includes("pi-admin-block-slam"));
    const channels = read("src/components/AdminLiveChannels.tsx");
    assert.ok(channels.includes("pi-admin-block-slam"));
    assert.ok(channels.includes("pi-admin-unblock-rise"));
    assert.ok(read("src/components/AdminHealthMonitor.tsx").includes("pi-admin-refresh-spin"));
    assert.ok(read("src/components/admin/AdminCreateUserForm.tsx").includes("pi-admin-success-pop"));
    assert.ok(read("src/components/admin/AdminEditUserModal.tsx").includes("pi-admin-modal-in"));
    assert.ok(read("src/components/admin/AdminLastClientCard.tsx").includes("pi-admin-created-in"));
    assert.ok(read("src/components/admin/AdminUsersDashboard.tsx").includes("pi-admin-count-pop"));
  });
  test("rodada 2: aba, fechamentos, saúde, vazios, mascote, deploy", () => {
    const page = read("src/pages/AdminPage.tsx");
    assert.ok(page.includes("pi-admin-tab-pop"));
    assert.ok(page.includes("pi-admin-toast-out"));
    assert.ok(page.includes("pi-admin-modal-out"));
    assert.ok(page.includes("closeAdminModal"));
    const confirm = read("src/components/ConfirmModal.tsx");
    assert.ok(confirm.includes("pi-admin-modal-out"));
    assert.ok(confirm.includes("lastOpenProps"));
    const health = read("src/components/AdminHealthMonitor.tsx");
    assert.ok(health.includes("pi-admin-status-flip"));
    assert.ok(health.includes("pi-admin-skeleton"));
    assert.ok(read("src/components/AdminMascotWidget.tsx").includes("pi-admin-panel-out"));
    assert.ok(read("src/components/AdminDeployMonitor.tsx").includes("pi-admin-modal-in"));
    for (const f of [
      "src/components/admin/AdminUsersList.tsx",
      "src/components/AdminBugReports.tsx",
      "src/components/AdminLiveChannels.tsx",
      "src/components/ServerBlocksAdmin.tsx",
      "src/components/AdminPushNotifications.tsx",
    ]) assert.ok(read(f).includes("pi-admin-empty-in"), f);
  });
});
