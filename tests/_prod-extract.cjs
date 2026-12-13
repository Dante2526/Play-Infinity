// Helper de teste: extrai declarações REAIS do fonte de produção e as
// executa (strip de tipos do Node), sem node_modules/esbuild/bun.
// Usado para religar testes que antes reimplementavam a lógica localmente:
// se a função de produção mudar de nome/comportamento, o teste quebra.
// Suporta: `function nome(...) {...}`, `async function`, `const nome = (...) => {...}`,
// `const nome = async (...) => {...}`, `const nome = (...) => expr;` e
// `const NOME = <literal>;`. Dependências livres são injetadas via `globals`.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');

/** Índice do fim (exclusivo) do bloco `{...}` que começa em `start`. */
function blockEnd(src, start) {
  let depth = 0;
  let prev = '';
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1] || '';
    if (c === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && next === '*') { i = src.indexOf('*/', i) + 1; continue; }
    if (c === '"' || c === "'" || c === '`') {
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') i++;
        else if (c === '`' && src[i] === '$' && src[i + 1] === '{') {
          // Template com interpolação: pula o bloco ${...} balanceado.
          i = blockEnd(src, i + 1) - 1;
        }
        i++;
      }
      prev = c;
      continue;
    }
    if (c === '/' && '(,=:[!&|?{};'.includes(prev)) {
      // Regex literal: pula até o '/' final (respeitando classe []).
      i++;
      let inClass = false;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '[') inClass = true;
        else if (src[i] === ']') inClass = false;
        else if (src[i] === '/' && !inClass) break;
        i++;
      }
      prev = '/';
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
    if (!/\s/.test(c)) prev = c;
  }
  throw new Error('bloco não fechado ao extrair declaração de produção');
}

function extractDeclaration(src, name, relPath) {
  const decl = new RegExp(
    `(?:export\\s+)?(?:async\\s+)?(?:function\\s+${name}\\s*\\(|const\\s+${name}\\b[^=\\n]*=)`,
  ).exec(src);
  assert.ok(decl, `${name} não encontrada em ${relPath} (produção mudou? atualize o teste)`);
  const isFunction = /function\s/.test(decl[0]);
  if (isFunction) {
    // Pula parâmetros e acha o corpo.
    let i = decl.index + decl[0].length - 1;
    let depth = 0;
    for (; i < src.length; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')' && --depth === 0) { i++; break; }
    }
    const bodyStart = src.indexOf('{', i);
    assert.ok(bodyStart > 0, `corpo de ${name} não encontrado em ${relPath}`);
    return src.slice(decl.index, blockEnd(src, bodyStart)).replace(/^export\s+/, '');
  }
  // const nome = ... : corpo em bloco após '=>' ou expressão até ';' no nível 0.
  const rest = src.slice(decl.index);
  const arrowBlock = /=>\s*\{/.exec(rest);
  const semi = rest.indexOf(';');
  if (arrowBlock && (semi === -1 || arrowBlock.index < semi)) {
    const bodyStart = decl.index + arrowBlock.index + arrowBlock[0].length - 1;
    // Só é corpo se o '{' vem logo após a seta (não é objeto retornado: '=> ({').
    if (!/=>\s*\(/.test(rest.slice(0, arrowBlock.index + 3))) {
      return src.slice(decl.index, blockEnd(src, bodyStart)).replace(/^export\s+/, '');
    }
  }
  assert.ok(semi > 0, `declaração de ${name} sem ';' em ${relPath}`);
  // Expressão pode conter ';' dentro de bloco (ex.: new Map() não; objeto sim):
  // avança balanceando chaves/parênteses até o ';' de nível 0.
  let depth = 0;
  for (let i = decl.index; i < src.length; i++) {
    const c = src[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') depth--;
    else if (c === ';' && depth === 0) {
      return src.slice(decl.index, i + 1).replace(/^export\s+/, '');
    }
  }
  throw new Error(`fim da declaração de ${name} não encontrado em ${relPath}`);
}

/**
 * Carrega declarações reais de `relPath` executando-as com `globals` livres.
 * Retorna { nome: valor } para cada nome pedido.
 */
function loadProduction(relPath, names, globals = {}) {
  const src = stripTypeScriptTypes(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
  const chunks = names.map((name) => extractDeclaration(src, name, relPath));
  const globalNames = Object.keys(globals);
  const factory = new Function(
    ...globalNames,
    `${chunks.join('\n')}\nreturn { ${names.join(', ')} };`,
  );
  return factory(...globalNames.map((n) => globals[n]));
}

module.exports = { loadProduction, ROOT };
