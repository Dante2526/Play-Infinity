/**
 * Disjuntor compartilhado de quota do Firestore (cliente).
 *
 * Log do Near 2026-12-27 00:07: quota diária estourada
 * (resource-exhausted / 429) e BatchGetDocuments martelando a cada
 * ~1s. Causa: cada serviço (histórico, episódios, favoritos, perfis,
 * notificações, presença, listener do doc) tratava quota como erro
 * transitório comum — retry de 5–60s por serviço, flush imediato
 * (pagehide/visibility/fechar player) furando o timer de backoff, e
 * o listener do doc reinscrevendo na hora. Somados, viravam leitura
 * por segundo contra uma quota que só volta no reset diário.
 *
 * Regra: o primeiro resource-exhausted/429 abre o disjuntor pra
 * TODOS os syncs do cliente por uma janela longa e escalonada
 * (5min → 15 → 30 → 60min teto), persistida no localStorage pra
 * reload/outra aba respeitarem. Enquanto aberto, nenhum sync/fetch/
 * presença tenta — o dado local segue valendo e a flag suja garante
 * o reenvio quando a janela fechar. Sucesso de qualquer sync fecha
 * o disjuntor e zera a escalada.
 */

const STORAGE_KEY = "playinfinity_firestore_quota_backoff";
export const FIRESTORE_QUOTA_BACKOFF_STEPS_MS = [5, 15, 30, 60].map((m) => m * 60_000);

interface QuotaBackoffState {
  until: number;
  step: number;
}

const memoryStateRef: { current: QuotaBackoffState | null } = { current: null };

function readState(): QuotaBackoffState | null {
  if (memoryStateRef.current) return memoryStateRef.current;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const until = Number(parsed?.until) || 0;
    const step = Math.max(0, Math.floor(Number(parsed?.step)) || 0);
    if (!until) return null;
    memoryStateRef.current = { until, step };
    return memoryStateRef.current;
  } catch {
    return null;
  }
}

function writeState(state: QuotaBackoffState | null) {
  memoryStateRef.current = state;
  try {
    if (state) localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {}
}

/** Erro de quota do Firestore: resource-exhausted, 429 ou mensagem. */
export function isFirestoreQuotaError(error: any): boolean {
  const code = String(error?.code || "");
  if (code === "resource-exhausted" || code.endsWith("/resource-exhausted")) return true;
  if (Number(error?.status) === 429 || Number(error?.statusCode) === 429) return true;
  const message = String(error?.message || error || "");
  return /quota exceeded|resource[-_ ]exhausted/i.test(message);
}

/** Delay da janela de quota para a tentativa (1-based), com teto. */
export function firestoreQuotaBackoffMs(attempt: number): number {
  const a = Math.max(1, Math.floor(Number(attempt)) || 1);
  return FIRESTORE_QUOTA_BACKOFF_STEPS_MS[
    Math.min(a - 1, FIRESTORE_QUOTA_BACKOFF_STEPS_MS.length - 1)
  ];
}

/**
 * Registra um erro: se for quota, abre/escalona o disjuntor e devolve
 * quantos ms faltam pra próxima tentativa; senão devolve 0.
 * Erro de quota durante janela já aberta NÃO escalona de novo (era o
 * martelo: cada serviço empurrando a janela e logando).
 */
export function noteFirestoreError(error: any, now: number = Date.now()): number {
  if (!isFirestoreQuotaError(error)) return 0;
  const current = readState();
  if (current && current.until > now) return current.until - now;
  const step = current ? Math.min(current.step + 1, FIRESTORE_QUOTA_BACKOFF_STEPS_MS.length - 1) : 0;
  const delay = FIRESTORE_QUOTA_BACKOFF_STEPS_MS[step];
  writeState({ until: now + delay, step });
  return delay;
}

/** Ms restantes da janela aberta (0 = pode tentar). */
export function firestoreQuotaBackoffRemainingMs(now: number = Date.now()): number {
  const current = readState();
  if (!current) return 0;
  return Math.max(0, current.until - now);
}

export function isFirestoreQuotaBackoffActive(now: number = Date.now()): boolean {
  return firestoreQuotaBackoffRemainingMs(now) > 0;
}

/** Sync/fetch que deu certo: quota voltou, fecha o disjuntor. */
export function noteFirestoreSuccess(): void {
  if (readState()) writeState(null);
}

/** Só para testes/troca de conta: zera memória + persistido. */
export function clearFirestoreQuotaBackoff(): void {
  writeState(null);
}
