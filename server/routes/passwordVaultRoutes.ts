import { Router, type Request, type Response } from "express";
import { getAdminDb } from "../firebaseAdmin.js";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth.js";
import {
  PasswordVaultUnavailableError,
  invalidateDecryptedPasswordsCache,
  migrateLegacyPasswords,
  readAllDecryptedPasswords,
  storeUserPassword,
} from "../services/passwordVault.js";

// A migração varre usuarios + users inteiros (2N leituras). Rodava a
// CADA GET /api/admin/credenciais — e o painel recarregava a lista a
// cada minuto: 2N leituras/min só de migração já concluída, dreno
// direto da quota (RESOURCE_EXHAUSTED em 2026-12-26). Agora: sucesso
// vale 24h, falha tenta de novo em 1h, e o boot já migra na subida.
let nextMigrationAt = 0;
let migrationInFlight: Promise<void> | null = null;

async function migrateLegacyThrottled(db: any): Promise<void> {
  if (Date.now() < nextMigrationAt) return;
  if (migrationInFlight) return migrationInFlight;
  migrationInFlight = (async () => {
    try {
      const result = await migrateLegacyPasswords(db);
    nextMigrationAt = Date.now() + (result.skippedNoKey ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000);
      nextMigrationAt = Date.now() + (result.skippedNoKey ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000);
      if (result.migrated > 0 || result.cleaned > 0) invalidateDecryptedPasswordsCache(db);
    } catch (err) {
      nextMigrationAt = Date.now() + 60 * 60 * 1000;
      console.warn("[passwordVault] Migração oportunista falhou:", err);
    } finally {
      migrationInFlight = null;
    }
  })();
  return migrationInFlight;
}

/**
 * Rotas do cofre de senhas dos clientes.
 *
 * - POST /api/credencial/senha — o próprio cliente (token Firebase)
 *   registra a senha dele; o servidor criptografa. Nunca devolve senha.
 * - POST /api/admin/credenciais/:uid — admin grava a senha de um
 *   cliente (cadastro manual/edição). Protegida pelo requireAdminAuth
 *   global de /api/admin/* no server.ts.
 * - GET /api/admin/credenciais — admin lê todas descriptografadas
 *   (painel). Antes de ler, roda a migração oportunista do legado.
 *
 * Sem PASSWORD_ENCRYPTION_KEY: 503 honesto, nada gravado em texto puro.
 */
export const passwordVaultRouter = Router();

function isValidPasswordInput(value: unknown): value is string {
  return typeof value === "string" && value.length >= 6 && value.length <= 256;
}

function handleVaultError(err: unknown, res: Response, context: string): void {
  if (err instanceof PasswordVaultUnavailableError) {
    res.status(503).json({ success: false, error: err.message, code: "password_vault_unavailable" });
    return;
  }
  console.error(`[passwordVault] Erro em ${context}:`, err);
  res.status(500).json({ success: false, error: "Erro interno ao processar a senha." });
}

passwordVaultRouter.post("/api/credencial/senha", async (req: Request, res: Response) => {
  const authHeader = req.header("authorization") || req.header("Authorization") || "";
  const token = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return res.status(401).json({ success: false, error: "Token ausente" });
  }
  const senha = (req.body || {}).senha;
  if (!isValidPasswordInput(senha)) {
    return res.status(400).json({ success: false, error: "Senha inválida." });
  }
  try {
    const decodedUser = await verifyFirebaseUserToken(token);
    if (!decodedUser) {
      return res.status(401).json({ success: false, error: "Token inválido ou expirado" });
    }
    const db = getAdminDb();
    if (!db) {
      return res.status(500).json({ success: false, error: "Banco de dados indisponível" });
    }
    // Só a própria senha: o uid vem do token, nunca do corpo.
    await storeUserPassword(db, decodedUser.uid, senha);
    return res.json({ success: true });
  } catch (err) {
    return handleVaultError(err, res, "POST /api/credencial/senha");
  }
});

passwordVaultRouter.post("/api/admin/credenciais/:uid", async (req: Request, res: Response) => {
  const uid = String(req.params.uid || "").trim();
  const senha = (req.body || {}).senha;
  if (!uid || uid.length > 128) {
    return res.status(400).json({ success: false, error: "Cliente inválido." });
  }
  if (!isValidPasswordInput(senha)) {
    return res.status(400).json({ success: false, error: "Senha inválida." });
  }
  try {
    const db = getAdminDb();
    if (!db) {
      return res.status(500).json({ success: false, error: "Banco de dados indisponível" });
    }
    await storeUserPassword(db, uid, senha);
    return res.json({ success: true });
  } catch (err) {
    return handleVaultError(err, res, "POST /api/admin/credenciais/:uid");
  }
});

passwordVaultRouter.get("/api/admin/credenciais", async (_req: Request, res: Response) => {
  try {
    const db = getAdminDb();
    if (!db) {
      return res.status(500).json({ success: false, error: "Banco de dados indisponível" });
    }
    // Migração oportunista com throttle (ver migrateLegacyThrottled).
    await migrateLegacyThrottled(db);
    const { passwords, errors } = await readAllDecryptedPasswords(db);
    return res.json({ success: true, passwords, errors });
  } catch (err) {
    return handleVaultError(err, res, "GET /api/admin/credenciais");
  }
});

/** Migração no boot (chamada pelo server.ts, só instância primária). */
export async function runPasswordVaultBootMigration(): Promise<void> {
  try {
    const db = getAdminDb();
    if (!db) return;
    const result = await migrateLegacyPasswords(db);
    if (result.skippedNoKey) {
      console.warn("[passwordVault] PASSWORD_ENCRYPTION_KEY ausente: senhas legadas seguem como estão e nenhuma senha nova será gravada até a chave ser configurada.");
    } else if (result.migrated > 0 || result.cleaned > 0) {
      console.log(`[passwordVault] Migração de senhas: ${result.migrated} criptografadas, ${result.cleaned} documentos limpos.`);
    }
  } catch (err) {
    console.warn("[passwordVault] Migração no boot falhou (painel tenta de novo ao abrir):", err);
  }
}
