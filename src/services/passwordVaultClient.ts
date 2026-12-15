import { auth } from "./firebase";
import { adminFetch } from "./adminApi";

/**
 * Cliente do cofre de senhas: a senha do cliente não é mais gravada
 * em texto puro no documento dele. Quem grava é o servidor,
 * criptografada, numa coleção que o cliente não lê. O painel admin
 * lê descriptografado via rota protegida.
 */

export interface PasswordVaultResult {
  ok: boolean;
  /** true quando o servidor está sem a chave de criptografia (503). */
  unavailable?: boolean;
  error?: string;
}

async function parseResult(res: Response): Promise<PasswordVaultResult> {
  const data = await res.json().catch(() => null);
  if (res.ok && data?.success) return { ok: true };
  return {
    ok: false,
    unavailable: data?.code === "password_vault_unavailable",
    error: typeof data?.error === "string" ? data.error : "Não foi possível registrar a senha no servidor.",
  };
}

/** O próprio cliente registra a senha dele (cadastro/troca de senha). */
export async function registerOwnPassword(senha: string): Promise<PasswordVaultResult> {
  try {
    const user = auth.currentUser;
    if (!user) return { ok: false, error: "Usuário não autenticado." };
    const token = await user.getIdToken();
    const res = await fetch("/api/credencial/senha", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ senha }),
    });
    return parseResult(res);
  } catch {
    return { ok: false, error: "Não foi possível registrar a senha no servidor." };
  }
}

/** Admin grava a senha de um cliente (cadastro manual/edição). */
export async function registerClientPasswordAdmin(uid: string, senha: string): Promise<PasswordVaultResult> {
  try {
    const res = await adminFetch(`/api/admin/credenciais/${encodeURIComponent(uid)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ senha }),
    });
    return parseResult(res);
  } catch {
    return { ok: false, error: "Não foi possível registrar a senha no servidor." };
  }
}

export interface AdminPasswordsResult {
  passwords: Record<string, string>;
  errors: Record<string, string>;
  unavailable: boolean;
}

/** Admin lê todas as senhas descriptografadas para o painel. */
export async function fetchAdminPasswords(): Promise<AdminPasswordsResult> {
  try {
    const res = await adminFetch("/api/admin/credenciais");
    const data = await res.json().catch(() => null);
    if (res.ok && data?.success) {
      return {
        passwords: data.passwords && typeof data.passwords === "object" ? data.passwords : {},
        errors: data.errors && typeof data.errors === "object" ? data.errors : {},
        unavailable: false,
      };
    }
    return { passwords: {}, errors: {}, unavailable: data?.code === "password_vault_unavailable" };
  } catch {
    return { passwords: {}, errors: {}, unavailable: false };
  }
}
