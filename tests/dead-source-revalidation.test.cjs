const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

// Mesmo padrão de byte-auto-remove.test.cjs: transpila o módulo puro com
// typescript quando disponível; sem node_modules, pula com aviso (no CI
// executa). Determinístico, sem bun, sem rede.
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

const HOUR = 60 * 60 * 1000;
const T0 = 1_700_000_000_000;

describe("Byte letra J: decisão morto/transitório (deadSourceShared)", () => {
  test("404/410 = definitivo; 403/429/5xx/timeout = transitório, nunca conta", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    assert.strictEqual(shared.classifyHttpStatus(404), "dead");
    assert.strictEqual(shared.classifyHttpStatus(410), "dead");
    for (const status of [0, 401, 403, 408, 429, 500, 502, 503]) {
      assert.strictEqual(shared.classifyHttpStatus(status), "inconclusive", `status ${status}`);
    }
    assert.strictEqual(shared.classifyHttpStatus(200), "alive");
  });

  test("2 falhas definitivas em ciclos distintos confirmam; 1 só vira suspeito", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const first = shared.applyProbeOutcome(null, "dead", T0);
    assert.strictEqual(first.counted, true);
    assert.strictEqual(first.becameDead, false);
    assert.strictEqual(first.entry.strikes, 1);
    assert.strictEqual(first.entry.deadSince, undefined);

    // Segundo strike dentro do gap mínimo: mesmo episódio, não conta.
    const tooSoon = shared.applyProbeOutcome(first.entry, "dead", T0 + 30 * 60 * 1000);
    assert.strictEqual(tooSoon.counted, false);
    assert.strictEqual(tooSoon.becameDead, false);
    assert.strictEqual(tooSoon.entry.strikes, 1);

    // Após o gap (ciclo distinto de verdade): confirma e entra na dead list.
    const second = shared.applyProbeOutcome(
      first.entry,
      "dead",
      T0 + shared.DEAD_MIN_STRIKE_GAP_MS + 1
    );
    assert.strictEqual(second.counted, true);
    assert.strictEqual(second.becameDead, true);
    assert.strictEqual(second.entry.strikes, 2);
    assert.ok(second.entry.deadSince > T0);
  });

  test("inconclusivo não conta nem limpa; vivo limpa strike", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const suspect = shared.applyProbeOutcome(null, "dead", T0).entry;
    const inconclusive = shared.applyProbeOutcome(suspect, "inconclusive", T0 + 7 * HOUR);
    assert.strictEqual(inconclusive.counted, false);
    assert.strictEqual(inconclusive.entry.strikes, 1);
    assert.strictEqual(inconclusive.entry.deadSince, undefined);

    const alive = shared.applyProbeOutcome(suspect, "alive", T0 + 7 * HOUR);
    assert.strictEqual(alive.entry, null);
    assert.strictEqual(alive.resurrected, false);

    // Inconclusivo sem histórico não cria entrada.
    assert.strictEqual(shared.applyProbeOutcome(null, "inconclusive", T0).entry, null);
  });

  test("ressurreição: fonte reaparece e sai da dead list automaticamente", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const dead = {
      strikes: 2,
      firstStrikeAt: T0,
      lastStrikeAt: T0 + 7 * HOUR,
      lastCheckedAt: T0 + 7 * HOUR,
      deadSince: T0 + 7 * HOUR,
    };
    const back = shared.applyProbeOutcome(dead, "alive", T0 + 31 * HOUR);
    assert.strictEqual(back.entry, null);
    assert.strictEqual(back.resurrected, true);

    // Continua morto: mantém deadSince original, sem strike novo.
    const still = shared.applyProbeOutcome(dead, "dead", T0 + 31 * HOUR);
    assert.strictEqual(still.entry.deadSince, dead.deadSince);
    assert.strictEqual(still.becameDead, false);
  });

  test("teto de novos mortos do ciclo segura a entrada, não o strike", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const suspect = shared.applyProbeOutcome(null, "dead", T0).entry;
    const held = shared.applyProbeOutcome(suspect, "dead", T0 + 7 * HOUR, {
      admitToDeadList: false,
    });
    assert.strictEqual(held.counted, true);
    assert.strictEqual(held.becameDead, false);
    assert.strictEqual(held.entry.strikes, 2);
    assert.strictEqual(held.entry.deadSince, undefined);
    // Próximo ciclo distinto admite.
    const admitted = shared.applyProbeOutcome(held.entry, "dead", T0 + 14 * HOUR);
    assert.strictEqual(admitted.becameDead, true);
  });
});

describe("Byte letra J: guarda anti-catástrofe", () => {
  test("fração enorme falhando de uma vez = outage, não remoção em massa", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const outage = shared.evaluateCycleCatastrophe({ checked: 60, alive: 20, dead: 40, inconclusive: 0 });
    assert.strictEqual(outage.catastrophe, true);
    assert.ok(outage.deadRatio > 0.35);

    const normal = shared.evaluateCycleCatastrophe({ checked: 60, alive: 55, dead: 5, inconclusive: 0 });
    assert.strictEqual(normal.catastrophe, false);

    // Amostra conclusiva pequena não dispara por ruído (prioritários).
    const small = shared.evaluateCycleCatastrophe({ checked: 6, alive: 0, dead: 6, inconclusive: 0 });
    assert.strictEqual(small.catastrophe, false);

    // Inconclusivo não entra no denominador nem vira morto.
    const transient = shared.evaluateCycleCatastrophe({ checked: 60, alive: 10, dead: 2, inconclusive: 48 });
    assert.strictEqual(transient.catastrophe, false);
    assert.strictEqual(transient.conclusive, 12);
  });
});

describe("Byte letra J: amostra do ciclo e dead list", () => {
  test("prioritários devidos primeiro (teto metade), varredura round-robin gira", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const ids = Array.from({ length: 100 }, (_, i) => i + 1);
    const now = T0 + 48 * HOUR;
    const entries = {
      "movie:10": { strikes: 1, firstStrikeAt: T0, lastStrikeAt: T0, lastCheckedAt: T0 },
      "series:20": {
        strikes: 2, firstStrikeAt: T0, lastStrikeAt: T0 + 7 * HOUR,
        lastCheckedAt: T0 + 7 * HOUR, deadSince: T0 + 7 * HOUR,
      },
      // Suspeito recente: ainda dentro do gap, não é devido.
      "movie:30": { strikes: 1, firstStrikeAt: now - HOUR, lastStrikeAt: now - HOUR, lastCheckedAt: now - HOUR },
    };
    const batch = shared.selectCycleBatch(ids, entries, 0, 10, now);
    assert.deepStrictEqual(Array.from(batch.priorityKeys).sort(), ["movie:10", "series:20"]);
    assert.strictEqual(batch.sweepIds.length, 8);
    assert.ok(!batch.sweepIds.includes(10) && !batch.sweepIds.includes(20));
    // Cursor aponta para depois do último ID varrido (1..8), sem pular ninguém.
    assert.strictEqual(batch.nextCursor, 8);

    // Cursor no fim gira para o começo sem travar.
    const wrapped = shared.selectCycleBatch(ids, {}, 95, 10, now);
    assert.deepStrictEqual(Array.from(wrapped.sweepIds), [96, 97, 98, 99, 100, 1, 2, 3, 4, 5]);
    assert.strictEqual(wrapped.nextCursor, 5);
  });

  test("isEntryDue respeita gap de strike, recheck inconclusivo e ressurreição", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const suspect = { strikes: 1, firstStrikeAt: T0, lastStrikeAt: T0, lastCheckedAt: T0 };
    assert.strictEqual(shared.isEntryDue(suspect, T0 + 5 * HOUR), false);
    assert.strictEqual(shared.isEntryDue(suspect, T0 + 7 * HOUR), true);
    // Checagem inconclusiva recente segura a confirmação por 1h.
    const inconclusive = { ...suspect, lastCheckedAt: T0 + 7 * HOUR };
    assert.strictEqual(shared.isEntryDue(inconclusive, T0 + 7 * HOUR + 30 * 60 * 1000), false);
    assert.strictEqual(shared.isEntryDue(inconclusive, T0 + 8 * HOUR + 1), true);
    // Morto: recheck de ressurreição a cada 24h.
    const dead = { ...suspect, strikes: 2, deadSince: T0, lastCheckedAt: T0 };
    assert.strictEqual(shared.isEntryDue(dead, T0 + 23 * HOUR), false);
    assert.strictEqual(shared.isEntryDue(dead, T0 + 25 * HOUR), true);
  });

  test("buildDeadLists separa filme/série e ignora suspeito", (t) => {
    const shared = loadTsModule("server/services/deadSourceShared.ts");
    if (!shared) return t.skip("typescript ausente (sem node_modules) — rode npm ci; no CI esta unidade executa");
    const entries = {
      "movie:9": { strikes: 2, firstStrikeAt: T0, lastStrikeAt: T0, lastCheckedAt: T0, deadSince: T0 },
      "movie:3": { strikes: 2, firstStrikeAt: T0, lastStrikeAt: T0, lastCheckedAt: T0, deadSince: T0 },
      "series:7": { strikes: 2, firstStrikeAt: T0, lastStrikeAt: T0, lastCheckedAt: T0, deadSince: T0 },
      "movie:5": { strikes: 1, firstStrikeAt: T0, lastStrikeAt: T0, lastCheckedAt: T0 },
      "lixo": { strikes: 2, firstStrikeAt: T0, lastStrikeAt: T0, lastCheckedAt: T0, deadSince: T0 },
    };
    const lists = shared.buildDeadLists(entries);
    assert.deepStrictEqual(Array.from(lists.movie), [3, 9]);
    assert.deepStrictEqual(Array.from(lists.series), [7]);
    assert.strictEqual(shared.countSuspects(entries), 1);
  });
});

describe("Byte letra J: contrato e fiação", () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

  test("serviço escreve dead-source-ids.json atômico no formato do contrato", () => {
    const service = read("server/services/deadSourceRevalidation.ts");
    assert.match(service, /dead-source-ids\.json/);
    assert.match(service, /movie: lists\.movie/);
    assert.match(service, /series: lists\.series/);
    assert.match(service, /updatedAt: new Date\(now\)\.toISOString\(\)/);
    assert.match(service, /renameSync/); // escrita atômica tmp+rename
    assert.match(service, /NODE_APP_INSTANCE/); // só instância primária
  });

  test("arquivos runtime fora do git; registro mínimo no server.ts", () => {
    const gitignore = read(".gitignore");
    assert.match(gitignore, /^data\/dead-source-ids\.json$/m);
    assert.match(gitignore, /^data\/dead-source-state\.json$/m);
    const server = read("server.ts");
    assert.match(server, /startDeadSourceRevalidation\(reportDeadSourceDegradationToByte\)/);
  });

  test("Byte: 1 linha resumo no visual original, sem botão/categoria nova", () => {
    const widget = read("src/components/AdminMascotWidget.tsx");
    assert.match(widget, /Fontes mortas removidas da home:/);
    assert.match(widget, /revalidação ok/);
    assert.strictEqual((widget.match(/deadSources/g) || []).length >= 3, true);
  });
});
