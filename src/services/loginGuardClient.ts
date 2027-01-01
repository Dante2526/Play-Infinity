// Guarda de login no servidor (5 erros conta+IP -> 15 min).
// Fail-open: se o nosso servidor não responder, o login segue direto
// no Firebase (que tem o bloqueio próprio) — erro nosso não tranca
// cliente legítimo. Só 429 explícito barra a tentativa.
export type LoginGuardScope = "login" | "reset";

export interface LoginGuardResult {
  blocked: boolean;
  retryAfterSec?: number;
  message?: string;
  remaining?: number;
}

async function postGuard(path: string, body: Record<string, unknown>): Promise<LoginGuardResult> {
  try {
    const resp = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 429) {
      return {
        blocked: true,
        retryAfterSec: Number(data?.retryAfterSec) || 900,
        message: typeof data?.error === "string" && data.error
          ? data.error
          : "Muitas tentativas sem sucesso. Aguarde 15 minutos e tente novamente.",
      };
    }
    return { blocked: false, remaining: typeof data?.remaining === "number" ? data.remaining : undefined };
  } catch {
    return { blocked: false };
  }
}

export function checkLoginGuard(email: string, scope: LoginGuardScope = "login"): Promise<LoginGuardResult> {
  return postGuard("/api/auth/guard/check", { email: email.trim().toLowerCase(), scope });
}

export function reportLoginGuard(
  email: string,
  outcome: "failure" | "success" | "attempt",
  scope: LoginGuardScope = "login",
): Promise<LoginGuardResult> {
  return postGuard("/api/auth/guard/report", { email: email.trim().toLowerCase(), scope, outcome });
}

export function isCredentialFailure(code: unknown): boolean {
  return code === "auth/invalid-credential" ||
    code === "auth/invalid-login-credentials" ||
    code === "auth/wrong-password" ||
    code === "auth/user-not-found";
}
