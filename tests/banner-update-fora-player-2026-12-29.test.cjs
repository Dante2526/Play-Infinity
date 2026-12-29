const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

/**
 * 2026-12-29 (Near): o cardzinho de nova versão ele gosta, mas não
 * durante a reprodução. Com player aberto (mesmo pausado) ou lendo
 * HQ/mangá, o aviso espera; ao fechar, volta sem perder a release.
 */

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

function loadTsModule(relPath) {
  let ts;
  try {
    ts = require("typescript");
  } catch {
    return null;
  }
  const vm = require("node:vm");
  const js = ts.transpileModule(read(relPath), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, console, URL, setTimeout, clearTimeout, require: () => ({}) });
  return exports;
}

describe("card de nova versão fora da reprodução", () => {
  test("shouldShowUpdateBanner: home mostra, player/HQ escondem, fechar volta", (t) => {
    const mod = loadTsModule("src/services/appUpdateCheck.ts");
    if (!mod) return t.skip("typescript ausente");
    const { shouldShowUpdateBanner } = mod;
    const base = { confirmed: "rel-2", dismissed: null, playerOpen: false, hqReaderOpen: false };
    assert.strictEqual(shouldShowUpdateBanner(base), true, "na home aparece");
    assert.strictEqual(shouldShowUpdateBanner({ ...base, playerOpen: true }), false, "player aberto/pausado esconde");
    assert.strictEqual(shouldShowUpdateBanner({ ...base, hqReaderOpen: true }), false, "lendo HQ esconde");
    assert.strictEqual(shouldShowUpdateBanner({ ...base, confirmed: null }), false);
    assert.strictEqual(shouldShowUpdateBanner({ ...base, dismissed: "rel-2" }), false);
    // Fechar o player volta a mostrar a mesma release (não perde o aviso).
    assert.strictEqual(shouldShowUpdateBanner({ ...base, playerOpen: false }), true);
  });

  test("banner vigia player (VOD/Live/mini) e leitor HQ e reexibe ao fechar", () => {
    const banner = read("src/components/WebUpdateBanner.tsx");
    assert.match(banner, /shouldShowUpdateBanner\(/);
    assert.match(banner, /player-overlay-active/);
    assert.match(banner, /live-player-open/);
    assert.match(banner, /data-player-open/, "skin/mini montada conta como player aberto");
    assert.match(banner, /hq-reader-open/);
    assert.match(banner, /MutationObserver/, "reage ao fechar sem esperar poll");
    const app = read("src/App.tsx");
    assert.match(app, /classList\.toggle\('hq-reader-open', hqReaderOpen\)/);
    assert.match(app, /const isPlayerOverlayActive = playerModal\.isOpen \|\| !!activeLiveChannel/);
  });
});
