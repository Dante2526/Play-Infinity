const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

/**
 * 2026-12-26 (Near): aba do admin e aba do filme abertas no mesmo
 * Chrome, mesma conta. Recarregar o admin p/ pegar o deploy derrubou
 * o filme na outra aba; ao voltar pelo Continue Assistindo, retomou
 * no ponto antigo (30min) em vez do de hoje (50min).
 */

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

function loadTsModule(relPath, extraGlobals = {}) {
  let ts;
  try {
    ts = require("typescript");
  } catch {
    return null;
  }
  const vm = require("node:vm");
  const source = read(relPath);
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, {
    exports,
    console,
    URL,
    setTimeout,
    clearTimeout,
    require: () => ({}),
    ...extraGlobals,
  });
  return exports;
}

describe("admin recarrega sem derrubar o filme da outra aba", () => {
  test("reload silencioso nunca com player aberto (pausado conta)", (t) => {
    const mod = loadTsModule("src/services/appUpdateCheck.ts");
    if (!mod) return t.skip("typescript ausente");
    const { shouldSilentReloadForUpdate } = mod;
    const base = {
      confirmed: "rel-2",
      dismissed: null,
      playerOpen: false,
      videoPlaying: false,
      playerIframePresent: false,
    };
    assert.strictEqual(shouldSilentReloadForUpdate(base), true, "ocioso em 2º plano atualiza");
    assert.strictEqual(
      shouldSilentReloadForUpdate({ ...base, playerOpen: true }),
      false,
      "filme aberto/pausado na aba: nunca recarrega junto com o admin",
    );
    assert.strictEqual(shouldSilentReloadForUpdate({ ...base, videoPlaying: true }), false);
    assert.strictEqual(shouldSilentReloadForUpdate({ ...base, playerIframePresent: true }), false);
    assert.strictEqual(shouldSilentReloadForUpdate({ ...base, confirmed: null }), false);
    assert.strictEqual(
      shouldSilentReloadForUpdate({ ...base, dismissed: "rel-2" }),
      false,
      "dispensado nesta sessão não recarrega",
    );
  });

  test("banner lê o sinal de player aberto do App (VOD+Live, pausado inclusive)", () => {
    const banner = read("src/components/WebUpdateBanner.tsx");
    assert.match(banner, /player-overlay-active/, "classe que o App liga com playerModal/Live abertos");
    assert.match(banner, /live-player-open/);
    assert.match(banner, /data-player-open/);
    assert.match(banner, /shouldSilentReloadForUpdate\(/);
    const app = read("src/App.tsx");
    assert.match(
      app,
      /classList\.toggle\('player-overlay-active', isPlayerOverlayActive\)/,
      "App mantém o sinal enquanto o player estiver aberto",
    );
    assert.match(app, /const isPlayerOverlayActive = playerModal\.isOpen \|\| !!activeLiveChannel/);
  });
});

describe("Continue retoma no ponto de hoje, não no card velho", () => {
  const loadRow = () => {
    // Helpers puros extraídos do fonte real (bloco anterior ao JSX),
    // mesmo padrão de tests/resume-surfaces.test.cjs.
    const { stripTypeScriptTypes } = require("node:module");
    const src = read("src/components/ContinueWatchingRow.tsx");
    const start = src.indexOf("export const RESUME_REWIND_SECONDS");
    const end = src.indexOf("\ninterface ContinueWatchingItem");
    assert.ok(start > 0 && end > start, "bloco de helpers não encontrado");
    const code = stripTypeScriptTypes(src.slice(start, end)).replace(/^export\s+/gm, "");
    return new Function(
      `${code}\nreturn { resolveResumeTarget, resolveOfflineResumeTarget, fresherHistoryResumeTime };`,
    )();
  };

  test("filme: card velho 30min + histórico fresco 50min retoma em ~50", (t) => {
    const mod = loadRow();
    const history = { id: 1, type: "movie", currentTime: 3000, duration: 3600, updatedAt: 2000 };
    const target = mod.resolveResumeTarget(history, { mediaType: "movie", initialTime: 1800 });
    assert.strictEqual(target.kind, "resume");
    assert.ok(target.initialTime >= 2990 && target.initialTime <= 3000, `retomou em ${target.initialTime}`);
  });

  test("reassistir do início (explícito 0) e explícito à frente seguem respeitados", (t) => {
    const mod = loadRow();
    const history = { id: 1, type: "movie", currentTime: 3000, duration: 3600, updatedAt: 2000 };
    assert.strictEqual(
      mod.resolveResumeTarget(history, { mediaType: "movie", initialTime: 0 }).initialTime,
      0,
    );
    const ahead = mod.resolveResumeTarget(history, { mediaType: "movie", initialTime: 3300 });
    assert.strictEqual(ahead.kind, "explicit");
    assert.ok(ahead.initialTime >= 3290);
  });

  test("série: mesmo episódio fresco vence; episódio diferente da grade não", (t) => {
    const mod = loadRow();
    const history = {
      id: 2, type: "series", season: 1, episode: 3,
      currentTime: 3000, duration: 3600, updatedAt: 2000,
    };
    const same = mod.resolveResumeTarget(history, {
      mediaType: "series", season: 1, episode: 3, initialTime: 1800,
    });
    assert.ok(same.initialTime >= 2990, `mesmo episódio retomou em ${same.initialTime}`);
    const other = mod.resolveResumeTarget(history, {
      mediaType: "series", season: 1, episode: 1, initialTime: 600,
    });
    assert.strictEqual(other.kind, "explicit", "grade em outro episódio é escolha do usuário");
    assert.ok(other.initialTime <= 600);
  });

  test("auth null transitório no boot não apaga histórico/dirty locais", (t) => {
    const mod = loadTsModule("src/utils/safeStorage.ts");
    if (!mod) return t.skip("typescript ausente");
    // Boot (sem sessão nesta execução) de quem estava logado: preserva.
    assert.strictEqual(
      mod.shouldPreserveLocalOnAuthNull({ hadSessionThisRun: false, wasLoggedIn: true }),
      true,
    );
    // Sessão caiu no meio / logout explícito: limpa como antes.
    assert.strictEqual(
      mod.shouldPreserveLocalOnAuthNull({ hadSessionThisRun: true, wasLoggedIn: true }),
      false,
    );
    assert.strictEqual(
      mod.shouldPreserveLocalOnAuthNull({ hadSessionThisRun: false, wasLoggedIn: false }),
      false,
    );
    // Quarentena só volta p/ a mesma conta.
    assert.strictEqual(
      mod.shouldClearLocalForIncomingUser({ lastUid: "uid-a", uid: "uid-a" }),
      false,
    );
    assert.strictEqual(
      mod.shouldClearLocalForIncomingUser({ lastUid: "uid-a", uid: "uid-b" }),
      true,
    );
    assert.strictEqual(
      mod.shouldClearLocalForIncomingUser({ lastUid: null, uid: "uid-b" }),
      false,
    );
    assert.strictEqual(
      mod.shouldClearLocalBeforeLogin({ lastEmail: "a@b.com", email: " A@b.com " }),
      false,
      "relogin da mesma conta preserva a quarentena",
    );
    assert.strictEqual(
      mod.shouldClearLocalBeforeLogin({ lastEmail: "a@b.com", email: "c@b.com" }),
      true,
    );
    assert.strictEqual(
      mod.shouldClearLocalBeforeLogin({ lastEmail: null, email: "a@b.com" }),
      true,
    );
    const authModal = read("src/components/AuthModal.tsx");
    assert.match(authModal, /shouldClearLocalBeforeLogin\(/);
    const app = read("src/App.tsx");
    assert.match(app, /shouldPreserveLocalOnAuthNull\(\{ hadSessionThisRun, wasLoggedIn \}\)/);
    assert.match(app, /quarantinedOtherAccount/);
    assert.match(app, /setItem\(LAST_UID_STORAGE_KEY, user\.uid\)/);
  });

  test("progresso salvo em outra aba avisa esta aba (storage -> history_updated)", () => {
    const svc = read("src/services/playbackHistory.ts");
    assert.match(svc, /addEventListener\("storage"/);
    assert.match(svc, /STORAGE_KEY\}__p_/);
    assert.match(svc, /playinfinity:history_updated/);
  });
});
