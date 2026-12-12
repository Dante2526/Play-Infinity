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
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  // Map/Set do host: sem isso, o contexto vm tem intrínsecos próprios e um
  // Map criado no teste falha no `instanceof Map` do módulo (realm cruzado),
  // caindo no ramo Record e retornando 0 alvos — flaky conforme o ambiente
  // tem ou não typescript instalado (sem ele o teste retorna cedo).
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

describe("Byte: remover canais mortos agora (prune-now)", () => {
  test("só confirmados (dupla bateria); suspeito/inconclusivo sem confirmação fora", () => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (!shared) return;
    const alerts = [
      mk("morto1", "saimo-externo"),
      mk("morto2", "saimo-externo"),
      mk("suspeito", "saimo-externo", 403),
      mk("inconclusivo", "saimo", 0),
      { id: "bug:pending_reports", category: "bug", level: "warning", title: "", message: "", detectedAt: 1, metadata: {} },
    ];
    const confirmed = { "channel:morto1": 500, "channel:morto2": 600 };
    const targets = shared.selectPruneNowTargets(alerts, confirmed, {});
    assert.deepStrictEqual(Array.from(targets, (t) => t.channelId), ["morto1", "morto2"]);
    assert.strictEqual(targets[0].downSince, 500);
    // Map também funciona (memória da primária)
    const viaMap = shared.selectPruneNowTargets(alerts, new Map(Object.entries(confirmed)), {});
    assert.strictEqual(viaMap.length, 2);
    // Sem confirmações registradas: nada é removido
    assert.strictEqual(shared.selectPruneNowTargets(alerts, {}, {}).length, 0);
    assert.strictEqual(shared.selectPruneNowTargets(alerts, null, {}).length, 0);
  });

  test("escopo por fonte e por channelIds; idempotente com já removidos", () => {
    const shared = loadTsModule("server/services/sentinelShared.ts");
    if (!shared) return;
    const alerts = [mk("a", "saimo-externo"), mk("b", "saimo-externo"), mk("c", "saimo")];
    const confirmed = { "channel:a": 1, "channel:b": 2, "channel:c": 3 };
    assert.deepStrictEqual(
      Array.from(shared.selectPruneNowTargets(alerts, confirmed, { source: "saimo" }), (t) => t.channelId),
      ["c"]
    );
    assert.deepStrictEqual(
      Array.from(shared.selectPruneNowTargets(alerts, confirmed, { channelIds: ["b", "c", "inexistente"] }), (t) => t.channelId),
      ["b", "c"]
    );
    // Já removido não conta de novo (segunda chamada = 0)
    assert.deepStrictEqual(
      Array.from(shared.selectPruneNowTargets(alerts, confirmed, { alreadyPrunedIds: ["a", "b", "c"] })),
      []
    );
    // Duplicado no snapshot conta uma vez
    assert.strictEqual(
      shared.selectPruneNowTargets([mk("a", "saimo"), mk("a", "saimo")], confirmed, {}).length,
      1
    );
  });

  test("endpoint, função e instâncias: fiação completa", () => {
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /export async function pruneConfirmedChannelsNow/);
    assert.match(sentinel, /selectPruneNowTargets\(status\.activeAlerts, confirmed/);
    assert.match(sentinel, /updateBlockedChannelIds\(channelIds, \[\]\)/, "Oculta via blockedChannelIds");
    assert.match(sentinel, /manual: true/, "Registro marca remoção manual");
    assert.match(sentinel, /clearChannelEpisode\(t\.alert\.id\)/, "Alerta encerrado na remoção");
    assert.match(sentinel, /await restoreCycleState\(\);\n  const status = await getSentinelStatusShared\(\);/, "Adota estado da outra instância antes de decidir/persistir");
    assert.match(sentinel, /updateSharedField\("prunedRegistry"/, "Secundária mescla registro compartilhado");
    assert.match(sentinel, /prunedIds\.has\(/, "Status filtra podados na leitura (badge cai nas duas instâncias)");
    // Bateria não sonda oculto e sync não ressuscita: visibleChannels filtra blocked
    assert.match(sentinel, /const visibleChannels = liveChannels\.filter\(\(ch\) => !blockedIds\.includes\(ch\.id\)\)/);

    const ops = fs.readFileSync(path.join(__dirname, "..", "server", "routes", "adminOps.ts"), "utf-8");
    assert.match(ops, /\/sentinel\/prune-now/, "Rota prune-now existe");
    assert.match(ops, /pruneConfirmedChannelsNow\(/);
    assert.match(ops, /channelIds\.length > 1000/, "Escopo por ids tem teto");
    assert.match(ops, /result\.failed/, "Falha de Firestore responde erro, não sucesso falso");
  });

  test("UI: botão geral e por grupo com confirmação, distinto de dispensar", () => {
    const widget = fs.readFileSync(path.join(__dirname, "..", "src", "components", "AdminMascotWidget.tsx"), "utf-8");
    assert.match(widget, /Remover canais fora agora \(\{channelsDown\}\)/, "Botão geral com contagem");
    assert.match(widget, /Remover canais fora agora \(\{group\.count\}\)/, "Botão por grupo/fonte");
    assert.match(widget, /\/api\/admin\/sentinel\/prune-now/);
    assert.match(widget, /pendingPrune/, "Confirmação inline antes de remover");
    assert.match(widget, /Confirmar remoção/);
    assert.match(widget, /setPendingPrune\(null\)/, "Cancelar fecha a confirmação");
    assert.doesNotMatch(widget, /window\.(confirm|alert|prompt)\(/, "Sem diálogo nativo");
    assert.match(widget, /somem da lista do cliente imediatamente \(não é só dispensar o alerta\)/);
    assert.match(widget, /Dispensar só some o alerta\. Remover oculta o canal/);
    assert.match(widget, /data\?\.pruned > 0/, "Feedback com quantos foram removidos");
    assert.match(widget, /Dispensar grupo/, "Dispensar continua existindo, distinto");
  });

  test("restauração volta a exibir e episódio não volta junto", () => {
    const sentinel = fs.readFileSync(path.join(__dirname, "..", "server", "services", "adminSentinel.ts"), "utf-8");
    assert.match(sentinel, /export async function restorePrunedChannel/);
    assert.match(sentinel, /updateBlockedChannelIds\(\[\], \[channelId\]\)/, "Restaurar tira de blockedChannelIds");
    assert.match(sentinel, /clearChannelEpisode\(`channel:\$\{channelId\}`\)/, "Restaurado só alerta após nova dupla bateria");
    const widget = fs.readFileSync(path.join(__dirname, "..", "src", "components", "AdminMascotWidget.tsx"), "utf-8");
    assert.match(widget, /\/api\/admin\/sentinel\/pruned\/restore/);
    assert.match(widget, /restauração\s*\n?\s*volta a exibir na lista do cliente/);
    // Cliente some com ocultado: merge filtra blockedChannelIds
    const svc = fs.readFileSync(path.join(__dirname, "..", "src", "services", "liveChannelService.ts"), "utf-8");
    assert.match(svc, /filter\(ch => includeBlocked \|\| !blockedSet\.has\(ch\.id\)\)/);
  });
});
