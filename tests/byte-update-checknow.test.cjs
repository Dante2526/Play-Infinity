const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

/**
 * Regressões de 2026-12-12 (Byte com 73 alertas na UI antiga após deploy):
 *  a. Sessão longa (SPA/WebView) nunca percebia deploy novo e arquivos
 *     públicos sem hash ficavam 30d em cache (incl. o SW do FCM).
 *  b. "Testar Agora" segurava a requisição pela bateria inteira (estourava
 *     socket/proxy) e a bateria manual não atualizava lastCheckTime.
 *  c. Alertas legados sem metadata.source agrupavam em "outra".
 */

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

function loadTsModule(relPath, extraGlobals = {}) {
  let ts;
  try {
    ts = require("typescript");
  } catch {
    return null; // sem node_modules local: unidade roda no CI
  }
  const vm = require("node:vm");
  const source = read(relPath);
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, console, URL, setTimeout, clearTimeout, ...extraGlobals });
  return exports;
}

describe("Byte: UI nova após deploy + Testar Agora", () => {
  test("a1. index.html no-store, assets com hash immutable, públicos sem hash revalidam", () => {
    const server = read("server.ts");
    assert.match(server, /filePath\.endsWith\("\.html"\)[\s\S]{0,200}no-store/, "HTML nunca cacheado");
    assert.match(server, /\/assets\/[\s\S]{0,200}immutable/, "Assets com hash têm cache imutável");
    assert.match(
      server,
      /\(js\|json\|webmanifest\)[\s\S]{0,400}no-cache, must-revalidate/,
      "SW/manifest/scripts sem hash não podem ficar no maxAge de 30d"
    );
    // Health é o sinal de release: sem cache heurístico
    const healthBlock = server.slice(server.indexOf('"/api/health"'), server.indexOf('"/api/health"') + 500);
    assert.match(healthBlock, /Cache-Control", "no-store/, "/api/health responde no-store");
  });

  test("a2. Watcher de release: baseline, confirmação dupla e alternância de cluster", (t) => {
    const mod = loadTsModule("src/services/appUpdateCheck.ts");
    if (!mod) return t.skip('typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa');
    const { advanceReleaseWatch, INITIAL_RELEASE_WATCH } = mod;
    let s = INITIAL_RELEASE_WATCH;
    s = advanceReleaseWatch(s, "development");
    assert.strictEqual(s.baseline, null, "development não vira baseline");
    s = advanceReleaseWatch(s, "rel-1");
    assert.strictEqual(s.baseline, "rel-1");
    assert.strictEqual(s.confirmed, null);
    s = advanceReleaseWatch(s, "rel-1");
    assert.strictEqual(s.confirmed, null, "mesma release não é update");
    // Deploy em cluster alternando: uma leitura nova isolada não confirma
    s = advanceReleaseWatch(s, "rel-2");
    assert.strictEqual(s.candidate, "rel-2");
    assert.strictEqual(s.confirmed, null);
    s = advanceReleaseWatch(s, "rel-1");
    assert.strictEqual(s.candidate, null, "alternância descarta a candidatura");
    assert.strictEqual(s.confirmed, null);
    // Duas leituras seguidas da release nova confirmam
    s = advanceReleaseWatch(s, "rel-2");
    s = advanceReleaseWatch(s, "rel-2");
    assert.strictEqual(s.confirmed, "rel-2");
    // Falha de leitura não mexe no estado
    assert.strictEqual(advanceReleaseWatch(s, null), s);
    assert.strictEqual(advanceReleaseWatch(s, ""), s);
  });

  test("a3. Banner de nova versão montado e recarrega sem interromper playback", () => {
    const main = read("src/main.tsx");
    assert.match(main, /WebUpdateBanner/, "Banner montado na raiz");
    const banner = read("src/components/WebUpdateBanner.tsx");
    assert.match(banner, /visibilitychange/, "Verifica ao voltar ao primeiro plano");
    assert.match(banner, /hasPlayingVideo\(\)/, "Reload em segundo plano só sem vídeo tocando");
    assert.match(banner, /Nova versão do Play Infinity disponível/);
    const svc = read("src/services/appUpdateCheck.ts");
    assert.match(svc, /fetch\("\/api\/health", \{ cache: "no-store" \}\)/, "Release lida sem cache");
  });

  test("b1. Bateria manual atualiza lastCheckTime (fim da bateria)", () => {
    const sentinel = read("server/services/adminSentinel.ts");
    assert.strictEqual(
      sentinel.includes("if (!manual) lastCheckTime = now;"),
      false,
      "Manual não pode congelar o relógio do painel"
    );
    assert.match(sentinel, /lastCheckTime = Date\.now\(\);/, "lastCheckTime = conclusão da bateria");
  });

  test("b2. check-now não-bloqueante nas duas instâncias", () => {
    const sentinel = read("server/services/adminSentinel.ts");
    const fn = sentinel.slice(
      sentinel.indexOf("export async function requestSentinelCheck"),
      sentinel.indexOf("async function pollCheckRequests")
    );
    assert.strictEqual(fn.includes("45_000"), false, "Sem espera bloqueante de 45s na secundária");
    assert.strictEqual(
      /await runSentinelCheck\(forcePush/.test(fn),
      false,
      "Primária dispara sem aguardar a bateria inteira na requisição"
    );
    assert.match(fn, /pending: true/, "Resposta honesta: verificação pendente/em andamento");
    assert.match(fn, /updateSharedField\("checkRequest"/, "Secundária solicita à primária via doc do ciclo");
  });

  test("b3. Widget acompanha a bateria até lastCheckTime avançar", () => {
    const widget = read("src/components/AdminMascotWidget.tsx");
    assert.match(widget, /checkNow\?\.pending/, "Widget trata resposta pendente");
    assert.match(widget, /fresh\.lastCheckTime > prevCheckTime/, "Polling rápido até a bateria nova concluir");
    assert.strictEqual((widget.match(/check-now/g) || []).length, 1, "check-now só no botão manual");
  });

  test("b4. Respostas do Sentinela nunca vêm de cache", () => {
    const ops = read("server/routes/adminOps.ts");
    assert.match(
      ops,
      /adminOpsRouter\.use\("\/sentinel"[\s\S]{0,200}no-store/,
      "status/check-now/dismiss com Cache-Control no-store"
    );
  });

  test("c. metadata.source/statusCode: bateria grava e legado ganha backfill", () => {
    const sentinel = read("server/services/adminSentinel.ts");
    assert.match(sentinel, /source: source\.key/, "Alerta de canal grava metadata.source");
    assert.match(sentinel, /statusCode: res\.statusCode/, "Alerta de canal grava metadata.statusCode");
    assert.match(sentinel, /function enrichChannelAlertMetadata/, "Backfill para alertas legados sem source");
    assert.match(sentinel, /enrichChannelAlertMetadata\(alerts\)/, "buildStatus enriquece antes de agrupar");
    assert.match(
      sentinel,
      /source: existing\.metadata\?\.source \|\| source\.key/,
      "Inconclusivo/breaker também preenche source do alerta existente"
    );
    const shared = read("server/services/sentinelShared.ts");
    assert.match(shared, /meta\.source/, "Agrupamento usa metadata.source");
    assert.match(shared, /meta\.statusCode/, "Agrupamento usa metadata.statusCode");
  });
});
