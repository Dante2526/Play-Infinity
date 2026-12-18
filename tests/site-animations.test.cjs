// Animações do site (fora do admin): sistema pi-site-* distinto por
// superfície/ação, stagger com teto, reduced-motion desliga tudo e
// cada classe usada no código existe no CSS.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");

const root = path.join(__dirname, "..");
const css = fs.readFileSync(path.join(root, "src/index.css"), "utf8");
function srcFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? srcFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}
const src = srcFiles(path.join(root, "src")).map((p) => fs.readFileSync(p, "utf8")).join("\n");

const anim = loadProduction("src/utils/siteAnimations.ts", [
  "SITE_EXIT_MS",
  "siteStaggerDelayMs",
  "siteRemovedIds",
  "shouldGhostSiteExit",
]);

describe("site animações: lógica pura", () => {
  test("stagger cresce com teto", () => {
    assert.equal(anim.siteStaggerDelayMs(0), 0);
    assert.equal(anim.siteStaggerDelayMs(4), 140);
    assert.equal(anim.siteStaggerDelayMs(50), 280);
    assert.equal(anim.siteStaggerDelayMs(-2), 0);
  });
  test("fantasma só em remoção pontual", () => {
    assert.deepEqual(anim.siteRemovedIds([1, 2, 3], [1, 3]), [2]);
    assert.equal(anim.shouldGhostSiteExit(1, 20), true);
    assert.equal(anim.shouldGhostSiteExit(9, 20), false);
    assert.equal(anim.shouldGhostSiteExit(0, 20), false);
    assert.ok(anim.SITE_EXIT_MS <= 400);
  });
});

describe("site animações: CSS", () => {
  test("keyframes pi-site distintos e classes definidas", () => {
    const keyframes = new Set([...css.matchAll(/@keyframes (pi-site-[a-z-]+)/g)].map((m) => m[1]));
    assert.ok(keyframes.size >= 16, `keyframes: ${keyframes.size}`);
    for (const cls of keyframes) assert.ok(css.includes(`animation: ${cls}`), cls);
  });
  test("toda classe pi-site usada no código existe no CSS", () => {
    const used = new Set([...src.matchAll(/\b(pi-site-[a-z-]+)\b/g)].map((m) => m[1]));
    assert.ok(used.size >= 12, `usadas: ${used.size}`);
    for (const cls of used) assert.ok(css.includes(`.${cls}`), `${cls} definida`);
  });
  test("reduced-motion desliga o sistema inteiro", () => {
    const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");
    for (const cls of [".pi-site-page-in", ".pi-site-card-in", ".pi-site-remove-exit", ".pi-site-skeleton", ".pi-site-fav-pop"]) {
      assert.ok(blocks.includes(cls), cls);
    }
  });
  test("superfícies principais ligadas", () => {
    for (const rel of [
      "src/pages/HomePage.tsx", "src/components/ContentRow.tsx",
      "src/components/ContinueWatchingRow.tsx", "src/pages/DetailsPage.tsx",
      "src/pages/FavoritesPage.tsx", "src/components/NotificationModal.tsx",
      "src/components/ReleaseCalendarPage.tsx", "src/pages/GlobalSearchPage.tsx",
      "src/pages/ProviderPage.tsx", "src/components/LiveTvPage.tsx",
      "src/pages/DownloadsPage.tsx", "src/pages/UserProfilePage.tsx",
      "src/components/AuthModal.tsx", "src/components/PaywallModal.tsx",
    ]) {
      assert.match(fs.readFileSync(path.join(root, rel), "utf8"), /pi-site-/, rel);
    }
  });
});
