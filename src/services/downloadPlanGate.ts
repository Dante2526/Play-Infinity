/**
 * downloadPlanGate.ts — trava do download por plano (decisão do dono):
 *
 * O botão de baixar aparece para todos, mas só baixa de verdade quem
 * está no Plano Plus (R$ 17/mês) ou é vitalício. Base (R$ 13), legado
 * (R$ 9,90) e trial clicam e veem o card oferecendo o Plus.
 * Downloads já feitos continuam tocando (nada é confiscado).
 *
 * Lógica pura, sem React/Firebase: a UI (PlusDownloadGate) decide com
 * o status vivo do useSubscription; o motor automático
 * (smartDownloads) decide com o cache síncrono da assinatura.
 */

export const PLUS_MONTHLY_FEE = 17.0;
export const PLUS_MONTHLY_FEE_TEXT = "17,00";

export interface DownloadPlanStatus {
  loading: boolean;
  isPremium: boolean;
  isPlus: boolean;
  isVitalicio: boolean;
}

export type DownloadGateDecision = "allowed" | "blocked-plan" | "pending";

/**
 * Plus só libera com a assinatura ativa: `plano === "plus"` sozinho
 * (deriveStatus) continua true depois do vencimento, e Plus expirado
 * não baixa. Vitalício libera sempre (admin entra como vitalício).
 */
export function canDownloadWithPlan(status: {
  isPremium: boolean;
  isPlus: boolean;
  isVitalicio: boolean;
}): boolean {
  return status.isVitalicio || (status.isPlus && status.isPremium);
}

/**
 * Decisão do clique:
 * - loading: "pending" — não baixa nem mostra card errado; a UI guarda
 *   a ação e resolve quando o plano confirmar (useSubscription tem
 *   timeout de segurança, então nunca fica pendente para sempre).
 * - Plus ativo/vitalício: "allowed".
 * - resto (base, legado, trial, sem assinatura): "blocked-plan".
 */
export function decideDownloadGate(status: DownloadPlanStatus): DownloadGateDecision {
  if (status.loading) return "pending";
  return canDownloadWithPlan(status) ? "allowed" : "blocked-plan";
}

/**
 * Motor automático (smart/travel): decide pelo cache síncrono da
 * assinatura. Sem cache (plano ainda desconhecido neste aparelho) o
 * automático fica dormente — preferência salva, nada baixa sozinho —
 * até o useSubscription confirmar e gravar o cache.
 */
export function canAutoDownloadWithCachedPlan(
  cached: { isPremium: boolean; isPlus: boolean; isVitalicio: boolean } | null,
): boolean {
  if (!cached) return false;
  return canDownloadWithPlan(cached);
}

/**
 * Mesma regra p/ outras features Plus (ex.: criar perfis extras,
 * decisão do dono): só Plus ativo ou vitalício; botão aparece pra
 * todos e o clique de quem não é mostra o card do Plus.
 */
export const canUsePlusFeature = canDownloadWithPlan;
export const decidePlusGate = decideDownloadGate;
export type PlusGateDecision = DownloadGateDecision;
