// Gera o snapshot do código-fonte em Markdown para o Google Drive,
// FATIADO em partes pequenas (teto de 200 KB por arquivo).
//
// Motivo (2026-12-16): o snapshot antigo eram 3 arquivos gigantes
// (frontend ~2,45 MB, backend ~1,95 MB) e o agente que lia pelo Drive
// truncava a leitura no meio — a análise saía incompleta sem ele saber.
// Agora: 00_INDICE.md + partes numeradas por área, cada uma legível
// inteira. Arquivo-fonte maior que o teto é dividido por linhas, com
// marcador "(parte X de Y — linhas A–B)" em cada pedaço.
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const OUTPUT_DIR = path.join(ROOT_DIR, ".tmp", "drive-docs");

// Teto por arquivo gerado (bytes, incluindo cabeçalho/rodapé da parte).
const MAX_PART_BYTES = Math.max(
  32 * 1024,
  (parseInt(process.env.DRIVE_MD_MAX_KB || "200", 10) || 200) * 1024
);
// Reserva para cabeçalho + rodapé de cada parte ao empacotar.
const PART_OVERHEAD_BYTES = 1536;

const VALID_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".cjs", ".mjs", ".css", ".json", ".md", ".html", ".rules", ".yml", ".yaml", ".java", ".gradle", ".xml", ".properties", ".py", ".sh", ".txt", ".svg", ".vtt", ".pro", ".bat", ".patch"]);
// Arquivos de texto sem extensão que fazem parte do código/CI.
const VALID_FILENAMES = new Set(["gradlew", ".gitignore", ".nvmrc"]);

// Arquivos ou diretórios que NUNCA devem entrar (dados, binários, gerados).
const IGNORED_PATHS = [
  "node_modules",
  "dist",
  ".git",
  ".tmp",
  "scratch",
  "brain",
  "graphify-out",
  "package-lock.json",
  // Gerados/cópias dentro das pastas novas: assets do Capacitor é cópia
  // do build web + catálogos (14 MB), não código nativo.
  "android/app/src/main/assets",
  "android/app/build",
  "android/build",
  "android/.gradle",
  "android/capacitor-cordova-android-plugins/build",
];

function isIgnored(relPath) {
  const norm = relPath.replace(/\\/g, "/");
  for (const ign of IGNORED_PATHS) {
    if (norm === ign || norm.startsWith(ign + "/")) return true;
  }
  // Bloquear JSON de dados (catálogos/cache), manter só config conhecida.
  if (
    norm.endsWith(".json") &&
    !/(^|\/)(package|tsconfig[^/]*|firebase|capacitor\.config|metadata|manifest)\.json$/.test(norm)
  ) {
    return true;
  }
  // HTML de captura/debug na raiz não é código do app; public/ entra.
  if (norm.endsWith(".html") && norm !== "index.html" && !norm.startsWith("public/")) return true;
  // Segredos e binários nunca entram, mesmo nas pastas novas.
  if (/(^|\/)(google-services\.json|.*\.(keystore|jks|pem|key|p12|pfx)|\.env(\..*)?|credentials[^/]*|.*secret[^/]*)$/i.test(norm)) return true;
  return false;
}

function collectFiles(dir, baseDir = ROOT_DIR) {
  let results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = path.relative(baseDir, fullPath);
    if (isIgnored(relPath)) continue;
    if (entry.isDirectory()) {
      results = results.concat(collectFiles(fullPath, baseDir));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (VALID_EXTENSIONS.has(ext) || VALID_FILENAMES.has(entry.name)) results.push({ fullPath, relPath });
    }
  }
  return results;
}

const norm = (p) => p.replace(/\\/g, "/");
const byteLen = (s) => Buffer.byteLength(s, "utf8");

// Divide o conteúdo de UM arquivo-fonte em seções Markdown que cabem no
// orçamento. Arquivo que cabe vira uma seção só; maior que o orçamento é
// cortado por linhas (nunca no meio de uma linha), cada pedaço com
// cabeçalho próprio dizendo parte e faixa de linhas.
function splitFileSections(relPath, content, budgetBytes) {
  const ext = path.extname(relPath).replace(".", "") || "txt";
  const clean = content.replace(/\s+$/, "");
  const single = `## 📄 Arquivo: \`${relPath}\`\n\n\`\`\`${ext}\n${clean}\n\`\`\`\n\n---\n\n`;
  if (byteLen(single) <= budgetBytes) return [single];

  const lines = clean.split("\n");
  // Primeiro passo: agrupar linhas em pedaços crus que caibam com folga
  // para o cabeçalho "(parte X de Y — linhas A–B)".
  const headerReserve = byteLen(`## 📄 Arquivo: \`${relPath}\` (parte 99 de 99 — linhas 99999–99999)\n\n\`\`\`${ext}\n\n\`\`\`\n\n---\n\n`);
  const chunkBudget = Math.max(1024, budgetBytes - headerReserve);
  const chunks = [];
  let current = [];
  let currentBytes = 0;
  let startLine = 1;
  lines.forEach((line, idx) => {
    const lineBytes = byteLen(line) + 1;
    if (current.length > 0 && currentBytes + lineBytes > chunkBudget) {
      chunks.push({ startLine, endLine: idx, text: current.join("\n") });
      current = [];
      currentBytes = 0;
      startLine = idx + 1;
    }
    // Linha única maior que o orçamento: entra sozinha (não há como
    // cortar sem quebrar a linha; a parte pode passar do teto só aqui).
    current.push(line);
    currentBytes += lineBytes;
  });
  if (current.length > 0) {
    chunks.push({ startLine, endLine: lines.length, text: current.join("\n") });
  }
  return chunks.map(
    (c, i) =>
      `## 📄 Arquivo: \`${relPath}\` (parte ${i + 1} de ${chunks.length} — linhas ${c.startLine}–${c.endLine})\n\n\`\`\`${ext}\n${c.text}\n\`\`\`\n\n---\n\n`
  );
}

// Empacota seções em partes respeitando o teto (com a reserva de
// cabeçalho/rodapé). Retorna array de arrays de seções.
function packParts(sections, maxBytes = MAX_PART_BYTES) {
  const budget = maxBytes - PART_OVERHEAD_BYTES;
  const parts = [];
  let current = [];
  let currentBytes = 0;
  for (const section of sections) {
    const size = byteLen(section);
    if (current.length > 0 && currentBytes + size > budget) {
      parts.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(section);
    currentBytes += size;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

function gitInfo() {
  const run = (args) => {
    try {
      return execFileSync("git", args, { cwd: ROOT_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "";
    }
  };
  const head = run(["rev-parse", "--short", "HEAD"]);
  const dirty = run(["status", "--porcelain"]);
  const dirtyCount = dirty ? dirty.split("\n").filter(Boolean).length : 0;
  return { head: head || "desconhecido", dirtyCount };
}

function buildCategory({ filePrefix, title, description, files, generatedAt, baseInfo }) {
  const sorted = [...files].sort((a, b) => norm(a.relPath).localeCompare(norm(b.relPath)));
  const sectionBudget = MAX_PART_BYTES - PART_OVERHEAD_BYTES;
  const sections = [];
  const sectionFile = []; // arquivo-fonte de cada seção (p/ índice)
  for (const f of sorted) {
    let content;
    try {
      content = fs.readFileSync(f.fullPath, "utf8");
    } catch (err) {
      console.warn(`Erro ao ler arquivo ${norm(f.relPath)}:`, err.message);
      continue;
    }
    for (const section of splitFileSections(norm(f.relPath), content, sectionBudget)) {
      sections.push(section);
      sectionFile.push(norm(f.relPath));
    }
  }
  const packed = packParts(sections);
  const total = packed.length;
  const parts = [];
  let cursor = 0;
  packed.forEach((partSections, i) => {
    const partFiles = [...new Set(sectionFile.slice(cursor, cursor + partSections.length))];
    cursor += partSections.length;
    const fileName = `${filePrefix}_parte-${String(i + 1).padStart(2, "0")}-de-${String(total).padStart(2, "0")}.md`;
    let md = `# ${title} — parte ${i + 1} de ${total}\n\n`;
    md += `> **Descrição:** ${description}\n`;
    md += `> **Gerado em:** ${generatedAt} · **Base:** commit \`${baseInfo.head}\`${baseInfo.dirtyCount ? ` + ${baseInfo.dirtyCount} arquivo(s) modificado(s) não commitado(s)` : ""}\n`;
    md += `> **Nesta parte:** ${partFiles.length} arquivo(s)-fonte — leia \`00_INDICE.md\` primeiro e as partes em ordem.\n\n---\n\n`;
    md += partSections.join("");
    md +=
      i + 1 < total
        ? `> ⏭️ Fim da parte ${i + 1} de ${total}. Continue em \`${filePrefix}_parte-${String(i + 2).padStart(2, "0")}-de-${String(total).padStart(2, "0")}.md\`.\n`
        : `> 🏁 Fim de ${title} (parte ${total} de ${total}).\n`;
    parts.push({ fileName, content: md, files: partFiles, bytes: byteLen(md) });
  });
  return { title, description, sourceCount: sorted.length, parts };
}

function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  // Limpa saídas antigas: os 3 arquivos gigantes não podem sobrar e
  // voltar a ser sincronizados junto das partes.
  for (const name of fs.readdirSync(OUTPUT_DIR)) {
    if (name.endsWith(".md")) fs.unlinkSync(path.join(OUTPUT_DIR, name));
  }

  const allFiles = collectFiles(ROOT_DIR);
  const has = (f, prefixes) => prefixes.some((p) => norm(f.relPath) === p || norm(f.relPath).startsWith(p + "/"));

  const categories = [
    {
      filePrefix: "1_Frontend_Telas_e_Players",
      title: "Play Infinity - Frontend, Telas e Players",
      description: "Componentes React, skins de player de vídeo, modais, páginas, hooks e entrada do app.",
      files: allFiles.filter((f) =>
        has(f, ["src/components", "src/pages", "src/hooks", "src/styles", "src/App.tsx", "src/main.tsx", "src/index.css", "index.html"])
      ),
    },
    {
      filePrefix: "2_Backend_e_Rotas",
      title: "Play Infinity - Backend, Rotas e Servidores",
      description: "Servidor Express, rotas de vídeo, resolvers, proxies de streaming e worker.",
      files: allFiles.filter((f) =>
        has(f, ["server", "server.ts", "proxy.mjs", "remote-proxy.mjs", "ecosystem.config.cjs", "worker"])
      ),
    },
    {
      filePrefix: "3_Arquitetura_e_Tipos",
      title: "Play Infinity - Arquitetura, Serviços e Tipos",
      description: "Serviços, tipos, dados/catálogo, utilitários, configurações e documentação do repositório.",
      files: allFiles.filter((f) =>
        has(f, [
          "src/services", "src/types", "src/data", "src/utils", "src/data.ts", "src/types.ts",
          "capacitor.config.ts", "vite.config.ts", "tailwind.config.js", "postcss.config.js",
          "package.json", "tsconfig.json", "firebase.json", "firestore.rules", "docs",
          "AGENTS.md", "README.md", "VOD_ARCHITECTURE.md", "ORACLE_PROXY.md",
          "INFRAESTRUTURA_ORACLE_E_CLOUDFLARE.md",
          // walkthrough.md fica fora: é diário de sessões (~700 KB), não código.
        ])
      ),
    },
    {
      filePrefix: "4_Testes",
      title: "Play Infinity - Testes",
      description: "Suíte de testes (tests/), guardas de regressão e simulações.",
      files: allFiles.filter((f) => has(f, ["tests"])),
    },
    {
      filePrefix: "5_Scripts_e_CI",
      title: "Play Infinity - Scripts e CI",
      description: "Scripts de operação/build (scripts/) e workflows do GitHub Actions (.github/).",
      files: allFiles.filter((f) => has(f, ["scripts", ".github"])),
    },
    {
      filePrefix: "6_Android_Nativo",
      title: "Play Infinity - Android Nativo",
      description: "Projeto Android/Capacitor: Java, Gradle, manifesto e recursos XML (sem binários nem assets gerados).",
      files: allFiles.filter((f) => has(f, ["android"])),
    },
    {
      filePrefix: "7_Public_e_Data",
      title: "Play Infinity - Public e Data",
      description: "Arquivos públicos (public/: offline, privacidade, engines) e dados em texto (data/); catálogos JSON grandes ficam listados no índice, sem despejar.",
      files: allFiles.filter((f) => has(f, ["public", "data"])),
    },
  ];

  const generatedAt = new Date().toISOString();
  const baseInfo = gitInfo();
  const built = categories.map((c) => buildCategory({ ...c, generatedAt, baseInfo }));

  // Índice: ordem de leitura, escopo e mapa parte → arquivos.
  let index = `# Play Infinity - Codebase (índice do snapshot)\n\n`;
  index += `> **Gerado em:** ${generatedAt} · **Base:** commit \`${baseInfo.head}\`${baseInfo.dirtyCount ? ` + ${baseInfo.dirtyCount} arquivo(s) modificado(s) não commitado(s) na árvore local` : " (árvore limpa)"}\n`;
  index += `> **Formato:** snapshot fatiado em partes de no máximo ${Math.round(MAX_PART_BYTES / 1024)} KB para nenhum arquivo truncar na leitura. Leia este índice primeiro, depois as partes em ordem numérica.\n`;
  index += `> **Arquivo-fonte dividido:** quando um arquivo passa do teto, ele aparece como \`(parte X de Y — linhas A–B)\` em partes consecutivas — junte os pedaços na ordem.\n`;
  index += `> **Cobertura:** frontend, backend, serviços/tipos/configs/docs, \`tests/\`, \`scripts/\`, \`.github/\`, \`android/\` (código nativo), \`public/\` e \`data/\` (texto) — tudo fatiado no mesmo teto.\n`;
  index += `> **Fora do snapshot (de propósito):** \`node_modules/\`, \`graphify-out/\`, lockfiles, binários (png/jar/map), assets gerados do Capacitor, segredos (google-services.json, keystores, .env) e JSON de dados/catálogo grande — estes últimos estão listados pelo nome no fim deste índice, sem conteúdo.\n\n`;
  let totalBytes = 0;
  let totalParts = 0;
  for (const cat of built) {
    index += `## ${cat.title}\n\n${cat.description} (${cat.sourceCount} arquivos-fonte em ${cat.parts.length} parte(s))\n\n`;
    for (const part of cat.parts) {
      totalBytes += part.bytes;
      totalParts += 1;
      const first = part.files[0] || "-";
      const last = part.files[part.files.length - 1] || "-";
      index += `- \`${part.fileName}\` (${(part.bytes / 1024).toFixed(1)} KB) — \`${first}\`${part.files.length > 1 ? ` … \`${last}\`` : ""}\n`;
    }
    index += `\n`;
  }
  // Manifesto do que ficou fora por tamanho/binário/segredo nas pastas
  // novas: o auditor sabe que existe sem o snapshot despejar catálogo.
  const excluded = [];
  const scanExcluded = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = norm(path.relative(ROOT_DIR, full));
      if (e.isDirectory()) { if (!["node_modules", ".git", "build", ".gradle"].includes(e.name)) scanExcluded(full); continue; }
      if (!/^(tests|scripts|\.github|android|public|data)\//.test(rel)) continue;
      if (allFiles.some((f) => norm(f.relPath) === rel)) continue;
      try { excluded.push({ rel, kb: fs.statSync(full).size / 1024 }); } catch {}
    }
  };
  for (const d of ["tests", "scripts", ".github", "android", "public", "data"]) scanExcluded(path.join(ROOT_DIR, d));
  if (excluded.length) {
    index += `## Fora do snapshot (listados, sem conteúdo)\n\n`;
    for (const e of excluded.sort((a, b) => a.rel.localeCompare(b.rel))) {
      index += `- \`${e.rel}\` (${e.kb.toFixed(1)} KB)\n`;
    }
    index += `\n`;
  }
  index += `**Total:** ${totalParts} parte(s), ${(totalBytes / 1024).toFixed(1)} KB de snapshot.\n`;

  fs.writeFileSync(path.join(OUTPUT_DIR, "00_INDICE.md"), index, "utf8");
  console.log(`✅ 00_INDICE.md (${(byteLen(index) / 1024).toFixed(1)} KB)`);
  for (const cat of built) {
    for (const part of cat.parts) {
      fs.writeFileSync(path.join(OUTPUT_DIR, part.fileName), part.content, "utf8");
      console.log(`✅ ${part.fileName} (${(part.bytes / 1024).toFixed(1)} KB, ${part.files.length} arquivo(s))`);
    }
  }
  console.log(`🏁 Snapshot fatiado: ${totalParts} parte(s) + índice, teto de ${Math.round(MAX_PART_BYTES / 1024)} KB/arquivo.`);
}

if (require.main === module) main();

module.exports = { splitFileSections, packParts, MAX_PART_BYTES, PART_OVERHEAD_BYTES, isIgnored, collectFiles };
