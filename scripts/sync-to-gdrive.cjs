const fs = require("fs");
const path = require("path");

const DOCS_DIR = path.resolve(__dirname, "..", ".tmp", "drive-docs");
const WEBHOOK_URL = (process.env.GDRIVE_WEBHOOK_URL || "").trim();
const SECRET_TOKEN = (process.env.GDRIVE_SECRET_TOKEN || "").trim();

async function main() {
  if (!WEBHOOK_URL) {
    console.error("❌ ERRO FATAL: GDRIVE_WEBHOOK_URL não configurada no GitHub Secrets.");
    process.exit(1);
  }
  if (!SECRET_TOKEN) {
    // Sem fallback embutido: token padrão no código anula a proteção do
    // webhook para qualquer um com acesso ao repositório.
    console.error("❌ ERRO FATAL: GDRIVE_SECRET_TOKEN não configurada no GitHub Secrets.");
    process.exit(1);
  }

  if (!WEBHOOK_URL.includes("/exec")) {
    console.warn("⚠️ AVISO: A URL do webhook deve terminar com '/exec' (URL de Implantação do App da Web).");
    console.warn(`URL recebida: ${WEBHOOK_URL}`);
  }

  // Snapshot fatiado (2026-12-16): índice + partes numeradas. A lista é
  // dinâmica — o que o gerador deixou em .tmp/drive-docs é o que sobe,
  // índice primeiro. Os 3 arquivos gigantes antigos não são mais
  // gerados; se ainda existirem na pasta do Drive, apague-os lá para o
  // agente não ler a versão truncada/defasada.
  if (!fs.existsSync(DOCS_DIR)) {
    console.error(`❌ ERRO FATAL: pasta do snapshot não existe: ${DOCS_DIR} (rode generate-drive-markdown.cjs antes)`);
    process.exit(1);
  }
  const filesToSync = fs
    .readdirSync(DOCS_DIR)
    .filter((name) => name.endsWith(".md"))
    .sort();
  if (filesToSync.length === 0) {
    console.error("❌ ERRO FATAL: nenhum .md para sincronizar em .tmp/drive-docs.");
    process.exit(1);
  }
  console.log(`📚 ${filesToSync.length} arquivo(s) do snapshot fatiado para sincronizar.`);

  for (const fileName of filesToSync) {
    const filePath = path.join(DOCS_DIR, fileName);
    const content = fs.readFileSync(filePath, "utf8");
    const payload = JSON.stringify({
      token: SECRET_TOKEN,
      fileName,
      content,
    });

    console.log(`📤 Enviando ${fileName} (${(Buffer.byteLength(content) / 1024).toFixed(1)} KB) para o Google Drive...`);

    try {
      const res = await fetch(WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        redirect: "follow",
      });

      const text = await res.text();
      console.log(`[Status ${res.status}] Resposta para ${fileName}: ${text.substring(0, 150)}`);

      if (text.includes("accounts.google.com") || text.includes("Sign in")) {
        console.error("❌ O Google Drive está exigindo Login! Configure a implantação como 'Quem tem acesso: Qualquer pessoa'.");
        process.exit(1);
      }

      if (!text.includes("OK:") && !text.includes("atualizado") && !text.includes("gravado")) {
        console.error(`❌ O Google Drive recusou a gravação de ${fileName}! Resposta recebida: ${text}`);
        process.exit(1);
      }
    } catch (err) {
      console.error(`Erro ao enviar ${fileName}:`, err.message);
      process.exit(1);
    }
  }

  console.log("🏁 Todos os arquivos foram enviados e confirmados com sucesso no Google Drive!");
}

main().catch((err) => {
  console.error("Falha no sync:", err);
  process.exit(1);
});
