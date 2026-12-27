// Guarda das classes de animação de entrada (animate-in e família).
// O app usa a sintaxe do tailwindcss-animate sem o plugin instalado:
// sem a definição em index.css, modal/toast/menu abriam secos.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const css = fs.readFileSync(path.join(root, "src/index.css"), "utf8").replace(/\r\n/g, "\n");

function srcFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? srcFiles(p) : /\.(tsx?|css)$/.test(e.name) ? [p] : [];
  });
}
const src = srcFiles(path.join(root, "src"))
  .map((p) => fs.readFileSync(p, "utf8"))
  .join("\n");

test("animate-in/fade-in/scale-up existem e animam sem sobrescrever transform", () => {
  for (const cls of [".animate-in", ".animate-fade-in", ".animate-scale-up"]) {
    assert.ok(css.includes(cls), `classe ${cls} definida`);
  }
  // Propriedades individuais compõem com -translate-x-1/2 dos toasts;
  // animar transform quebraria a centralização ao fim da animação.
  const enter = css.slice(css.indexOf("@keyframes pi-enter"));
  const block = enter.slice(0, enter.indexOf("\n}\n"));
  assert.match(block, /translate:/);
  assert.match(block, /scale:/);
  assert.doesNotMatch(block, /transform:/);
});

test("todo modificador de entrada usado no código tem definição", () => {
  const used = new Set(
    [...src.matchAll(/\b(fade-in|zoom-in(?:-\d+)?|slide-in-from-[a-z]+(?:-\d+|-full)?)\b/g)].map(
      (m) => m[1],
    ),
  );
  // fade-in sozinho também é a classe animate-fade-in (definida acima).
  for (const mod of used) {
    assert.ok(
      css.includes(`.animate-in.${mod}`) || css.includes(`.animate-${mod}`),
      `modificador ${mod} definido em index.css`,
    );
  }
});

test("duration-* junto de animate-in define a duração da entrada", () => {
  const used = new Set(
    [...src.matchAll(/animate-in[^"]*?\bduration-(\d+)\b/g)].map((m) => m[1]),
  );
  assert.ok(used.size > 0, "há usos de animate-in com duration-*");
  for (const d of used) {
    assert.ok(
      css.includes(`.animate-in.duration-${d}`),
      `duration-${d} mapeada pra --pi-enter-duration`,
    );
  }
});

test("movimento reduzido desliga entrada e loops decorativos", () => {
  const blocks = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/g)].map(
    (m) => m[1],
  );
  const joined = blocks.join("\n");
  for (const cls of [".animate-in", ".animate-fade-in", ".animate-pulse", ".animate-ping"]) {
    assert.ok(joined.includes(cls), `${cls} desligada em reduced-motion`);
  }
});

test("exit do Paywall roda: sem return antecipado e chamador mantém montado", () => {
  const paywall = fs.readFileSync(path.join(root, "src/components/PaywallModal.tsx"), "utf8");
  assert.doesNotMatch(paywall, /if \(!isOpen\) return null;/);
  assert.match(paywall, /<AnimatePresence>\s*\{isOpen && \(/);
  // Hooks nunca depois do return do JSX (quebra ao fechar montado).
  assert.ok(paywall.indexOf("copiedTimerRef = useRef") < paywall.indexOf("<AnimatePresence>"));
  const app = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
  assert.match(app, /paywallEverOpened/);
});

test("variante motion-safe sobre classe custom não é usada (Tailwind não gera)", () => {
  assert.doesNotMatch(src, /motion-safe:animate-in|motion-safe:fade-in/);
});
