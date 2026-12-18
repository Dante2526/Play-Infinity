// TDZ em render: factory de useMemo/useState executa NA HORA, então
// referenciar const/let declarado depois no mesmo escopo derruba o
// componente inteiro (ReferenceError: Cannot access X before
// initialization — crash do VideoPlayerModal com saimoSessionRef,
// declarado ~1100 linhas depois do useMemo de servidores).
// tsc não pega: uso dentro de closure é válido pra ele.
// Este teste varre src/ e reprova referência imediata (inicializador
// de variável no nível da função, incluindo corpo da factory de
// useMemo/useState) a const/let declarado depois no mesmo bloco.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const root = path.join(__dirname, "..");

function srcFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? srcFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

function bindingNames(name, out = []) {
  if (!name) return out;
  if (ts.isIdentifier(name)) out.push(name.text);
  else if (name.elements) name.elements.forEach((el) => bindingNames(el.name, out));
  return out;
}

// Referências executadas imediatamente dentro de `node`: não desce em
// função aninhada, exceto factory de useMemo/useState (roda no render).
function immediateRefs(node, refs = []) {
  if (!node) return refs;
  if (ts.isIdentifier(node)) { refs.push(node); return refs; }
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) return refs;
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText();
    const immediateFactory = /(^|\.)(useMemo|useState)$/.test(callee);
    immediateRefs(node.expression, refs);
    node.arguments.forEach((arg, i) => {
      if (i === 0 && immediateFactory && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) {
        const shadowed = new Set(arg.parameters.flatMap((p) => bindingNames(p.name)));
        const inner = [];
        immediateRefs(arg.body, inner);
        refs.push(...inner.filter((r) => !shadowed.has(r.text)));
      } else {
        immediateRefs(arg, refs);
      }
    });
    return refs;
  }
  node.forEachChild((c) => { immediateRefs(c, refs); });
  return refs;
}

function scanFile(file) {
  const src = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(
    file, src, ts.ScriptTarget.Latest, true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const hits = [];
  const visit = (node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
         ts.isArrowFunction(node) || ts.isMethodDeclaration(node)) &&
        node.body && ts.isBlock(node.body)) {
      const decls = new Map(); // nome -> índice do statement
      node.body.statements.forEach((st, i) => {
        if (ts.isVariableStatement(st) && !(st.declarationList.flags & ts.NodeFlags.Var)) {
          for (const d of st.declarationList.declarations) {
            for (const n of bindingNames(d.name)) if (!decls.has(n)) decls.set(n, i);
          }
        }
      });
      node.body.statements.forEach((st, i) => {
        if (!ts.isVariableStatement(st)) return;
        for (const d of st.declarationList.declarations) {
          if (!d.initializer) continue;
          for (const ref of immediateRefs(d.initializer)) {
            const declaredAt = decls.get(ref.text);
            if (declaredAt === undefined || declaredAt <= i) continue;
            const p = ref.parent;
            if (p && ts.isPropertyAccessExpression(p) && p.name === ref) continue;
            if (p && ts.isPropertyAssignment(p) && p.name === ref && p.initializer !== ref) continue;
            if (p && ts.isShorthandPropertyAssignment(p)) { /* é referência de verdade */ }
            const line = sf.getLineAndCharacterOfPosition(ref.getStart()).line + 1;
            hits.push(`${path.relative(root, file)}:${line} usa '${ref.text}' antes da declaração (TDZ no render)`);
          }
        }
      });
    }
    node.forEachChild((c) => { visit(c); });
  };
  visit(sf);
  return hits;
}

describe("TDZ: useMemo/useState não referencia const declarado depois", () => {
  test("nenhum arquivo de src/ tem referência imediata a declaração posterior", () => {
    const hits = srcFiles(path.join(root, "src")).flatMap(scanFile);
    assert.deepEqual(hits, [], hits.join("\n"));
  });

  test("saimoSessionRef declarado antes do useMemo de servidores", () => {
    const modal = fs.readFileSync(path.join(root, "src/components/VideoPlayerModal.tsx"), "utf8");
    const decl = modal.indexOf("const saimoSessionRef");
    const memo = modal.indexOf("const servers: PlayerServerItem[] = useMemo");
    assert.ok(decl > 0 && memo > 0 && decl < memo, "declaração precisa vir antes do useMemo");
  });
});
