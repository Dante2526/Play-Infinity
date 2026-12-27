import crypto from "crypto";
import { getAdminFieldValue } from "../firebaseAdmin.js";

/**
 * Cofre de senhas dos clientes (decisão do Near, 2026-12-15).
 *
 * A senha que o painel admin mostra NÃO mora mais em texto puro no
 * documento do cliente (`usuarios/{uid}`), que o próprio cliente lê.
 * Ela mora criptografada (AES-256-GCM, IV aleatório por registro) na
 * coleção `credenciais/{uid}`, que nenhuma regra do Firestore libera
 * para clientes — só o servidor (Admin SDK) lê/escreve, e só entrega
 * o texto puro para admin autenticado.
 *
 * A chave (32 bytes) vive SOMENTE na env `PASSWORD_ENCRYPTION_KEY`
 * do servidor (base64 ou hex). Nunca no banco, nunca no código.
 * Sem a env: nenhuma senha nova é gravada (nem em texto puro) e a
 * migração do legado não roda — login/cadastro seguem normais porque
 * quem autentica é o Firebase Auth, não este cofre.
 */

export const PASSWORD_VAULT_COLLECTION = "credenciais";
const FORMAT_PREFIX = "enc:v1:";
const LEGACY_FIELDS = ["senha", "senhaInicial", "initialPassword"] as const;

export class PasswordVaultUnavailableError extends Error {
  constructor(message = "Chave de criptografia de senhas não configurada no servidor (PASSWORD_ENCRYPTION_KEY).") {
    super(message);
    this.name = "PasswordVaultUnavailableError";
  }
}

/** Chave de 32 bytes da env (base64 ou hex). Null = cofre indisponível. */
export function getPasswordEncryptionKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = String(env.PASSWORD_ENCRYPTION_KEY || "").trim();
  if (!raw) return null;
  const candidates = [
    () => Buffer.from(raw, "base64"),
    () => (/^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.alloc(0)),
  ];
  for (const decode of candidates) {
    try {
      const key = decode();
      if (key.length === 32) return key;
    } catch { /* tenta o próximo formato */ }
  }
  return null;
}

export function isEncryptedPassword(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(FORMAT_PREFIX);
}

/** AES-256-GCM, IV aleatório: enc:v1:<iv>:<tag>:<ciphertext> (base64url). */
export function encryptPassword(plain: string, key: Buffer | null = getPasswordEncryptionKey()): string {
  if (!key) throw new PasswordVaultUnavailableError();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return FORMAT_PREFIX + [iv, tag, ciphertext].map((b) => b.toString("base64url")).join(":");
}

/**
 * Descriptografa um valor enc:v1:. Valor legado em texto puro volta
 * como está (transição); valor cifrado adulterado ou com chave errada
 * LANÇA — nunca devolve lixo silencioso.
 */
export function decryptPassword(value: string, key: Buffer | null = getPasswordEncryptionKey()): string {
  if (!isEncryptedPassword(value)) return value;
  if (!key) throw new PasswordVaultUnavailableError();
  const parts = value.slice(FORMAT_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("Senha criptografada em formato inválido.");
  const [iv, tag, ciphertext] = parts.map((p) => Buffer.from(p, "base64url"));
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function deleteSentinel(): any {
  const fieldValue = getAdminFieldValue();
  return fieldValue ? fieldValue.delete() : null;
}

/** Apaga os campos legados de senha dos docs do cliente (usuarios/users). */
async function clearLegacyPasswordFields(db: any, uid: string): Promise<void> {
  const del = deleteSentinel();
  if (!del) return;
  const updates: Record<string, any> = {};
  for (const field of LEGACY_FIELDS) updates[field] = del;
  for (const collectionName of ["usuarios", "users"]) {
    try {
      const ref = db.collection(collectionName).doc(uid);
      const snap = await ref.get();
      if (!snap.exists) continue;
      const data = snap.data() || {};
      if (LEGACY_FIELDS.some((f) => data[f] !== undefined)) {
        await ref.set(updates, { merge: true });
      }
    } catch { /* limpeza oportunista: a migração tenta de novo */ }
  }
}

/**
 * Grava a senha do cliente criptografada e limpa qualquer resíduo em
 * texto puro do documento dele. Sem chave: lança
 * PasswordVaultUnavailableError e NADA é gravado.
 */
export async function storeUserPassword(db: any, uid: string, plain: string): Promise<void> {
  const encrypted = encryptPassword(plain); // lança sem chave, antes de qualquer escrita
  decryptedCache.delete(db);
  await db.collection(PASSWORD_VAULT_COLLECTION).doc(uid).set(
    { senha: encrypted, atualizadoEm: new Date().toISOString() },
    { merge: true },
  );
  await clearLegacyPasswordFields(db, uid);
}

export interface PasswordMigrationResult {
  migrated: number;
  cleaned: number;
  skippedNoKey: boolean;
}

/**
 * Migração idempotente do legado: para cada doc de cliente com senha
 * em texto puro, criptografa para `credenciais/{uid}` (se já houver
 * registro no cofre, ele vence — é o mais novo) e apaga os campos
 * legados. Rodar de novo não faz nada. Sem chave: não toca em nada
 * (o legado continua como estava até a chave existir).
 */
export async function migrateLegacyPasswords(db: any): Promise<PasswordMigrationResult> {
  const key = getPasswordEncryptionKey();
  if (!key) return { migrated: 0, cleaned: 0, skippedNoKey: true };
  const del = deleteSentinel();
  if (!del) return { migrated: 0, cleaned: 0, skippedNoKey: true };

  let migrated = 0;
  let cleaned = 0;
  for (const collectionName of ["usuarios", "users"]) {
    const snap = await db.collection(collectionName).get();
    for (const docSnap of snap.docs) {
      const data = docSnap.data() || {};
      const legacyValue = LEGACY_FIELDS.map((f) => data[f]).find(
        (v) => typeof v === "string" && v.length > 0,
      ) as string | undefined;
      const hasLegacyField = LEGACY_FIELDS.some((f) => data[f] !== undefined);
      if (!hasLegacyField) continue;

      if (legacyValue) {
        const vaultRef = db.collection(PASSWORD_VAULT_COLLECTION).doc(docSnap.id);
        const vaultSnap = await vaultRef.get();
        const existing = vaultSnap.exists ? vaultSnap.data()?.senha : undefined;
        if (!isEncryptedPassword(existing)) {
          await vaultRef.set(
            {
              senha: isEncryptedPassword(legacyValue) ? legacyValue : encryptPassword(legacyValue, key),
              atualizadoEm: new Date().toISOString(),
              migradoDeLegado: true,
            },
            { merge: true },
          );
          migrated++;
        }
      }
      const updates: Record<string, any> = {};
      for (const field of LEGACY_FIELDS) updates[field] = del;
      await docSnap.ref.set(updates, { merge: true });
      cleaned++;
    }
  }
  return { migrated, cleaned, skippedNoKey: false };
}

export interface DecryptedPasswords {
  passwords: Record<string, string>;
  errors: Record<string, string>;
}

/**
 * Lê o cofre inteiro e descriptografa (uso do painel admin).
 * Falha por registro (chave errada/adulteração) vira erro daquele
 * cliente, sem derrubar a lista inteira.
 */
// Cache da leitura completa: o painel recarrega a lista de clientes
// a cada 5min e cada carga lia a coleção credenciais inteira (N
// leituras; com usuarios = 2N/5min de painel aberto). TTL de 10min
// faz recargas alternadas acertarem o cache (metade do dreno);
// escrita pelo mesmo processo invalida na hora, outro worker vê a
// senha nova em ≤10min na lista. Auditoria de quota 2026-12-27.
const decryptedCache = new WeakMap<object, { at: number; value: DecryptedPasswords }>();
const DECRYPTED_CACHE_MS = 10 * 60_000;

export function invalidateDecryptedPasswordsCache(db: any): void {
  if (db && (typeof db === "object" || typeof db === "function")) decryptedCache.delete(db);
}

export async function readAllDecryptedPasswords(db: any): Promise<DecryptedPasswords> {
  const key = getPasswordEncryptionKey();
  if (!key) throw new PasswordVaultUnavailableError();
  const cached = decryptedCache.get(db);
  if (cached && Date.now() - cached.at < DECRYPTED_CACHE_MS) return cached.value;
  const snap = await db.collection(PASSWORD_VAULT_COLLECTION).get();
  const passwords: Record<string, string> = {};
  const errors: Record<string, string> = {};
  for (const docSnap of snap.docs) {
    const value = docSnap.data()?.senha;
    if (typeof value !== "string" || !value) continue;
    try {
      passwords[docSnap.id] = decryptPassword(value, key);
    } catch {
      errors[docSnap.id] = "Não foi possível descriptografar (chave incorreta ou registro adulterado).";
    }
  }
  const value = { passwords, errors };
  decryptedCache.set(db, { at: Date.now(), value });
  return value;
}
