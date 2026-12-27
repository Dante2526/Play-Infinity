/**
 * Regressão: Polimento de Transições (Tela Cheia FLIP universal, Players,
 * Gavetas, Modais do Site e Abas Novas do Admin) + Auditoria 23cea78/17bee27.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

function loadTs(rel) {
  const out = esbuild.buildSync({
    entryPoints: [path.join(root, rel)],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  const mod = { exports: {} };
  new Function("module", "exports", "require", out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

test("auditoria 1: server.ts mantém originAgentCluster: false em commonHelmet", () => {
  const src = read("server.ts");
  assert.match(src, /const commonHelmet = \{[\s\S]{0,350}?originAgentCluster:\s*false\s*as\s*const/);
});

test("auditoria 2: encontreiLookup registra completed.set(chainSeason, true) e deadline na cadeia", () => {
  const src = read("server/routes/encontreiLookup.ts");
  assert.match(src, /const remainingMs = deadlineAt - Date\.now\(\);/);
  assert.match(src, /completed\.set\(chainSeason,\s*true\);\s*\n\s*probedSeasons\.push\(chainSeason\);\s*\n\s*seasonsToProbe\.push\(chainSeason\);/);
});

test("auditoria 3: skipMarkerSources marca falha transitória, usa anti-SSRF e rota responde no-store", async () => {
  const { createSkipMarkerSources } = loadTs("server/services/skipMarkerSources.ts");
  const jsonRes = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  // 429/500 = transitório (não cachear por 1h no navegador)
  const transientSources = createSkipMarkerSources({
    fetchFn: async () => jsonRes({ error: "rate limit" }, 429),
    animeListsCacheFile: null,
  });
  const r1 = await transientSources.fetchIntroHaterResult({ imdbId: "tt0944947", season: 1, episode: 1 });
  assert.deepEqual(r1, { segments: [], transient: true });

  // 404 = ausência definitiva (pode cachear)
  const definitiveSources = createSkipMarkerSources({
    fetchFn: async () => jsonRes({ error: "not found" }, 404),
    animeListsCacheFile: null,
  });
  const r2 = await definitiveSources.fetchIntroHaterResult({ imdbId: "tt0944947", season: 1, episode: 2 });
  assert.deepEqual(r2, { segments: [], transient: false });

  const routes = read("server/routes/skipMarkerRoutes.ts");
  assert.equal((routes.match(/result\.transient \? "no-store" : "public, max-age=3600"/g) || []).length, 3);

  const sourcesSrc = read("server/services/skipMarkerSources.ts");
  assert.match(sourcesSrc, /fetchWithValidatedRedirects/);
  assert.match(sourcesSrc, /checkPrivateHost:\s*isPrivateOrLocalHost/);
  assert.match(sourcesSrc, /shared-data",\s*"anime-lists-index\.json"/);
});

test("auditoria 4: creditsMarker repassa baseUrl: getApiBaseUrl() p/ fetchExtraSkipSources", () => {
  const src = read("src/services/creditsMarker.ts");
  assert.match(src, /baseUrl:\s*getApiBaseUrl\(\)/);
  assert.doesNotMatch(read("src/components/VideoPlayerModal.tsx"), /tmdbSourceSeasonMapping\.ts["']/);
});

test("transições: playerExpandAnimation exporta animatePlayerExit e duration customizável no FLIP", () => {
  const mod = loadTs("src/utils/playerExpandAnimation.ts");
  assert.equal(typeof mod.animatePlayerExit, "function");
  assert.ok(mod.PLAYER_EXIT_DURATION_MS >= 120 && mod.PLAYER_EXIT_DURATION_MS <= 240);
});

test("transições: players, gavetas da skin, modais do site e abas novas do Admin têm saída/feedback", () => {
  const css = read("src/index.css");
  assert.ok(css.includes(".pi-site-backdrop-out"));
  assert.ok(css.includes(".pi-site-drawer-right-out"));

  assert.match(read("src/components/VideoPlayerModal.tsx"), /animatePlayerExit\(exitTarget\)/);
  assert.match(read("src/components/LivePlayerModal.tsx"), /animatePlayerEntrance\(containerRef\.current\)/);
  assert.match(read("src/components/LivePlayerModal.tsx"), /animatePlayerExit\(el\)/);
  assert.match(read("src/components/live/LiveChannelDrawer.tsx"), /pi-site-drawer-right-out/);

  assert.match(read("src/components/NetflixPlayerSkin.tsx"), /requestCloseSkinOverlay/);
  assert.match(read("src/components/player/SpeedMenu.tsx"), /pi-site-modal-out/);
  assert.match(read("src/components/player/AudioSubtitleModal.tsx"), /pi-site-modal-out/);
  const epDrawer = read("src/components/player/EpisodeDrawer.tsx");
  assert.match(epDrawer, /pi-site-drawer-right-out/);
  assert.match(epDrawer, /key=\{season\}[^>]*pi-site-content-in/);

  assert.match(read("src/components/CastModal.tsx"), /pi-site-modal-out/);
  assert.match(read("src/components/ReportBugModal.tsx"), /pi-site-modal-out/);
  assert.match(read("src/components/NotificationModal.tsx"), /useReducedMotion/);
  assert.match(read("src/pages/UserProfilePage.tsx"), /closeProfileModalSmoothly/);

  assert.match(read("src/components/admin/AdminEditUserModal.tsx"), /pi-admin-modal-out/);
  const popups = read("src/components/admin/AdminPopupsReferrals.tsx");
  assert.match(popups, /pi-admin-revoke-exit/);
  assert.match(popups, /pi-admin-chip-pop/);
  assert.match(popups, /pi-admin-save-glow/);
  assert.match(read("src/components/admin/AdminHqControl.tsx"), /pi-admin-success-pop/);
  const hqLib = read("src/components/admin/AdminHqLibrary.tsx");
  assert.match(hqLib, /pi-admin-delete-exit/);
  assert.match(hqLib, /pi-admin-empty-in/);
});
