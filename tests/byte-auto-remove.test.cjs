const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

function loadTsModule(relPath) {
  let ts;
  try {
    ts = require("typescript");
  } catch {
    return null;
  }
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "..", relPath), "utf-8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, console, URL, setTimeout, clearTimeout, Map, Set });
  return exports;
}

const mk = (id, source, code = 502) => ({
  id: `channel:${id}`,
  category: "tv",
  level: "error",
  title: id,
  message: "",
  detectedAt: 1000,
  metadata: { channelId: id, channelName: id, source, sourceLabel: source, statusCode: code, lastSeenAt: 2000 },
});

describe("Byte: remoção automática de canal morto confirmado (letra H)", () => {
  test("confirmado sai; suspeito/inconclusivo sem dupla bateria nunca sai", (t) => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (!shared) return t.skip('typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa');
    const alerts = [mk("morto", "saimo-externo"), mk("suspeito", "saimo-externo", 403), mk("inconclusivo", "saimo", 0)];
    const sel = shared.selectAutoRemovalTargets(
      alerts,
      { "channel:morto": 500 },
      { sourceTotals: { "saimo-externo": 328, saimo: 35 } }
    );
    assert.deepStrictEqual(Array.from(sel.targets, (t) => t.channelId), ["morto"]);
    assert.strictEqual(sel.heldSources.length, 0);
    // Sem confirmação registrada: nada sai sozinho.
    assert.strictEqual(shared.selectAutoRemovalTargets(alerts, {}, { sourceTotals: {} }).targets.length, 0);
  });

  test("caso do dono: 72 de 328 do Saimo (~22%) remove tudo, sem segurar", (t) => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (!shared) return t.skip('typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa');
    const alerts = [];
    const confirmed = {};
    for (let i = 0; i < 72; i++) {
      alerts.push(mk(`ext${i}`, "saimo-externo"));
      confirmed[`channel:ext${i}`] = 1000 + i;
    }
    alerts.push(mk("din1", "saimo"));
    confirmed["channel:din1"] = 2000;
    const sel = shared.selectAutoRemovalTargets(alerts, confirmed, {
      sourceTotals: { "saimo-externo": 328, saimo: 35 },
    });
    assert.strictEqual(sel.targets.length, 73);
    assert.strictEqual(sel.heldSources.length, 0);
    assert.strictEqual(sel.deferred, 0);
  });

  test("guarda anti-catástrofe: fonte >=80% fora (>=10 canais) é segurada", (t) => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (!shared) return t.skip('typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa');
    const alerts = [];
    const confirmed = {};
    for (let i = 0; i < 90; i++) {
      alerts.push(mk(`f${i}`, "fonte-x"));
      confirmed[`channel:f${i}`] = 1000 + i;
    }
    alerts.push(mk("solo", "saimo"));
    confirmed["channel:solo"] = 5000;
    const sel = shared.selectAutoRemovalTargets(alerts, confirmed, {
      sourceTotals: { "fonte-x": 100, saimo: 35 },
    });
    // Fonte inteira fora: nada dela sai em massa; o resto remove normal.
    assert.deepStrictEqual(Array.from(sel.targets, (t) => t.channelId), ["solo"]);
    assert.strictEqual(sel.heldSources.length, 1);
    assert.strictEqual(sel.heldSources[0].source, "fonte-x");
    assert.strictEqual(sel.heldSources[0].confirmedDown, 90);
    assert.strictEqual(sel.heldSources[0].total, 100);
    // Fonte pequena 100% fora não é segurada (canal morto de verdade).
    const small = shared.selectAutoRemovalTargets([mk("u1", "dinamica")], { "channel:u1": 1 }, {
      sourceTotals: { dinamica: 1 },
    });
    assert.strictEqual(small.targets.length, 1);
    assert.strictEqual(small.heldSources.length, 0);
    assert.strictEqual(shared.AUTO_REMOVE_SOURCE_HELD_RATIO, 0.8);
    assert.strictEqual(shared.AUTO_REMOVE_SOURCE_MIN_CHANNELS, 10);
  });

  test("teto por bateria: excedente fica pra próxima, mais antigos primeiro", (t) => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (!shared) return t.skip('typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa');
    const alerts = [];
    const confirmed = {};
    for (let i = 0; i < 5; i++) {
      alerts.push(mk(`c${i}`, "saimo-externo"));
      confirmed[`channel:c${i}`] = 5000 - i * 100; // c4 é o mais antigo
    }
    const sel = shared.selectAutoRemovalTargets(alerts, confirmed, {
      sourceTotals: { "saimo-externo": 328 },
      maxPerBattery: 2,
    });
    assert.deepStrictEqual(Array.from(sel.targets, (t) => t.channelId), ["c4", "c3"]);
    assert.strictEqual(sel.deferred, 3);
    assert.strictEqual(shared.AUTO_REMOVE_MAX_PER_BATTERY, 100);
  });

  test("fiação: ligada por padrão, roda na bateria antes do push, badge limpo", () => {
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /autoRemove: process\.env\.SENTINEL_AUTO_REMOVE !== "0"/, "Ligada por padrão");
    assert.match(sentinel, /autoRemove: data\.pruneConfig\.autoRemove !== false/, "Config antiga sem o campo = ligada");
    assert.match(sentinel, /async function runAutoRemoval/, "Varredura de auto-remoção existe");
    assert.match(sentinel, /selectAutoRemovalTargets\(/, "Usa a seleção pura com guarda");
    assert.match(sentinel, /executeChannelRemoval\(selection\.targets, \{ afterDays: 0, auto: true \}\)/, "Oculta via blockedChannelIds com registro auto");
    assert.match(sentinel, /system:source_outage:/, "Fonte segurada gera alerta agregado");
    assert.match(sentinel, /channel:auto_removed_/, "Push é resumo único da remoção");
    assert.match(sentinel, /lastAutoRemoval/, "Resumo persistido pro balão");
    // Já confirmados persistidos: re-sondagem fresca no início da
    // bateria e só então remoção (sem botão, sem remover quem voltou).
    assert.match(sentinel, /reprobePersistedConfirmed\(\{[\s\S]{0,300}runAutoRemoval/, "Primeira bateria re-sonda e remove os atuais confirmados mortos");
    // Recém-confirmados saem antes do push de queda (sem alerta individual).
    const autoIdx = sentinel.lastIndexOf("await runAutoRemoval({");
    const pushIdx = sentinel.lastIndexOf("await dispatchPushes({ forcePush, skipPush, recovered });");
    assert.ok(autoIdx > 0 && pushIdx > autoIdx, "Auto-remoção antes do push na bateria");
    // Badge: episódio encerrado na remoção + filtro de podados na leitura.
    assert.match(sentinel, /for \(const t of targets\) clearChannelEpisode\(t\.alert\.id\)/);
    assert.match(sentinel, /prunedIds\.has\(/, "Status filtra removidos (badge só reflete o que resta)");
    // Toggle pelo endpoint existente, sem UI de config.
    const ops = fs.readFileSync(path.join(__dirname, "..", "server", "routes", "adminOps.ts"), "utf-8");
    assert.match(ops, /autoRemove: typeof autoRemove === "boolean" \? autoRemove : undefined/);
  });

  test("visual original do Byte: sem grupos/categorias/filtros/botões em massa", () => {
    const widget = fs.readFileSync(path.join(__dirname, "..", "src", "components", "AdminMascotWidget.tsx"), "utf-8");
    // Original: balão, lista simples de alertas individuais, Testar Agora.
    assert.match(widget, /encontrei \$\{alertCount\} ocorrências que precisam de atenção no painel/);
    assert.match(widget, /\{alerts\.map\(\(al\) => \(/, "Lista simples de alertas individuais");
    assert.match(widget, /Testar Agora/);
    assert.match(widget, /Última verificação:/);
    // Uma linha simples de removidos no balão, sem categoria.
    assert.match(widget, /Removi \{status\.autoRemoved\.count\} canal\(is\) morto\(s\) da lista do cliente/);
    // Nada da UI agrupada/config.
    assert.doesNotMatch(widget, /Dispensar grupo|Remover canais fora agora|Filtrar por fonte|Filtrar por status|Todas as fontes/);
    assert.doesNotMatch(widget, /prune-config|prune-now|pendingPrune|expandedGroups|sourceFilter/);
    assert.doesNotMatch(widget, /Poda: ocultar|Dias para poda|canal\(is\) removido\(s\)\/podado\(s\)/);
    assert.doesNotMatch(widget, /window\.(confirm|alert|prompt)\(/, "Sem diálogo nativo");
  });
});
