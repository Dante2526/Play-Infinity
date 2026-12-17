import { auth } from "./firebase";

/**
 * Reconciliação de webhook perdido do Asaas.
 *
 * Se o webhook de pagamento se perdeu (servidor fora do ar no instante da
 * entrega e retentativas esgotadas), o cliente pagou mas o Firestore nunca
 * liberou. Esta chamada pede ao servidor p/ consultar o Asaas e creditar
 * período confirmado ainda não creditado — a mesma lógica/idempotência do
 * webhook roda lá; aqui é só o gatilho (login sem acesso, paywall aberto,
 * botão "Já paguei").
 *
 * Dedup/cooldown no cliente: chamadas automáticas repetidas (login +
 * paywall) compartilham a mesma requisição e respeitam 60s entre consultas;
 * `force` (clique explícito do usuário) ignora o cooldown, nunca o dedup
 * de requisição em andamento. Falha de rede/servidor é silenciosa: o
 * paywall continua sendo o caminho normal.
 */

export interface ReconcileResult {
  success: boolean;
  credited: number;
  accessUntil?: string | null;
}

const COOLDOWN_MS = 60_000;
let inflight: Promise<ReconcileResult> | null = null;
let inflightUid: string | null = null;
let lastRunAt = 0;
let lastUid: string | null = null;

export async function reconcileSubscription(options?: { force?: boolean }): Promise<ReconcileResult> {
  const user = auth.currentUser;
  if (!user) return { success: false, credited: 0 };
  // Inflight é por conta: troca de conta durante a chamada não pode
  // receber o resultado (credited) da anterior como se fosse dela.
  if (inflight && inflightUid === user.uid) return inflight;
  const now = Date.now();
  if (!options?.force && lastUid === user.uid && now - lastRunAt < COOLDOWN_MS) {
    return { success: true, credited: 0 };
  }
  lastUid = user.uid;
  lastRunAt = now;
  inflightUid = user.uid;
  let request: Promise<ReconcileResult>;
  request = (async (): Promise<ReconcileResult> => {
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/reconcile-subscription", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ force: !!options?.force }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) return { success: false, credited: 0 };
      return {
        success: true,
        credited: typeof data.credited === "number" ? data.credited : 0,
        accessUntil: typeof data.accessUntil === "string" ? data.accessUntil : null,
      };
    } catch {
      return { success: false, credited: 0 };
    } finally {
      // Só limpa se ainda é a requisição vigente (outra conta pode ter
      // iniciado a dela enquanto esta resolvia).
      if (inflight === request) {
        inflight = null;
        inflightUid = null;
      }
    }
  })();
  inflight = request;
  return inflight;
}
