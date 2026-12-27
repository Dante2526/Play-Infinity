const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

/**
 * 2026-12-26 23:54 (Near, app Android): download do Harry Potter E2
 * seguia "Conexão interrompida — aguardando para retomar" mesmo após
 * a v1.5.151 subir às 23:51.
 *
 * Causa: o app Capacitor carrega o site remoto, mas a sessão aberta
 * antes do deploy continua no bundle antigo. A detecção de release
 * nova era poll de 5min + confirmação só no poll seguinte (até
 * ~10min), então a tarefa de download viva seguia executando o
 * código anterior ao conserto. E o reload silencioso nem enxergava
 * download em andamento: ir p/ segundo plano mataria a transferência
 * (parcial em RAM) sem aviso.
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
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, console, URL, setTimeout, clearTimeout, require: () => ({}) });
  return exports;
}

describe("app Android não fica preso no bundle velho após deploy", () => {
  test("reload silencioso nunca com download em andamento", (t) => {
    const mod = loadTsModule("src/services/appUpdateCheck.ts");
    if (!mod) return t.skip("typescript ausente");
    const base = {
      confirmed: "rel-2",
      dismissed: null,
      playerOpen: false,
      videoPlaying: false,
      playerIframePresent: false,
      downloadInFlight: false,
    };
    assert.strictEqual(mod.shouldSilentReloadForUpdate(base), true, "ocioso atualiza");
    assert.strictEqual(
      mod.shouldSilentReloadForUpdate({ ...base, downloadInFlight: true }),
      false,
      "download vivo: segundo plano não mata a transferência",
    );
  });

  test("detecção rápida: poll 1min + confirmação em 15s", (t) => {
    const mod = loadTsModule("src/services/appUpdateCheck.ts");
    if (!mod) return t.skip("typescript ausente");
    assert.strictEqual(mod.UPDATE_POLL_MS, 60_000);
    assert.strictEqual(mod.UPDATE_CONFIRM_RECHECK_MS, 15_000);
    // Pior caso até o banner: 1 poll + 1 confirmação, não ~10min.
    assert.ok(mod.UPDATE_POLL_MS + mod.UPDATE_CONFIRM_RECHECK_MS <= 75_000);
    const banner = read("src/components/WebUpdateBanner.tsx");
    assert.match(banner, /setInterval\(check, UPDATE_POLL_MS\)/);
    assert.match(banner, /UPDATE_CONFIRM_RECHECK_MS/, "candidata confirma sem esperar o poll");
    assert.match(banner, /watchRef\.current\.candidate/, "recheck só com candidata pendente");
    for (const ev of ["focus", "pageshow", "online"]) {
      assert.match(banner, new RegExp(`addEventListener\\("${ev}"`), `acorda em ${ev}`);
    }
  });

  test("banner enxerga download vivo e avisa que atualizar interrompe", () => {
    const banner = read("src/components/WebUpdateBanner.tsx");
    assert.match(banner, /getActiveDownloads\(\)\.some\(\(d\) => isDownloadInFlight\(d\.status\)\)/);
    assert.match(banner, /downloadInFlight: hasDownloadInFlight\(\)/, "sinal vai p/ a trava do reload silencioso");
    assert.match(banner, /Atualizar interrompe o download em andamento/);
    assert.match(banner, /playinfinity:active_download_update/, "estado acompanha o download ao vivo");
  });

  test("reabrir o app pega a versão nova: remoto + index no-store", () => {
    const cap = read("capacitor.config.ts");
    assert.match(cap, /url: 'https:\/\/play-infinity\.stream'/, "app carrega o site remoto");
    const server = read("server.ts");
    assert.match(
      server,
      /filePath\.endsWith\("\.html"\)[\s\S]{0,200}no-store, no-cache, must-revalidate/,
      "index.html nunca sai de cache velho",
    );
    const sw = read("public/firebase-messaging-sw.js");
    assert.match(sw, /request\.mode === "navigate"[\s\S]{0,300}fetch\(request\)/, "navegação é network-first no SW");
  });
});
