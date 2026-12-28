/**
 * Desconto de indicação (Play Infinity) — regra do dono (2026-12-18):
 * indicado cadastra pelo link/código do indicador E paga a 1ª mensalidade
 * confirmada no Asaas => indicador ganha R$ 2,00 de desconto em UMA
 * mensalidade (a próxima), e no mês seguinte o valor volta ao normal.
 *
 * Desenho:
 *  - 1 crédito por indicado, doc `referral_credits/{indicatedUid}` (só o
 *    servidor lê/escreve — regras do Firestore negam cliente por padrão,
 *    Admin SDK ignora regras; painel lê via /api/admin/referral-credits).
 *  - Crédito nasce `pending`; vira `applied` quando a recorrência do
 *    indicador é baixada em R$ 2 no Asaas (PUT value + updatePendingPayments,
 *    que também corrige a fatura pendente já gerada); vira `used` quando
 *    aquela fatura com desconto é paga — aí a recorrência volta ao valor
 *    cheio (mês seguinte normal). Sem recorrência ativa (teste/manual/
 *    cancelado), o crédito fica `pending` e entra no próximo checkout.
 *  - Várias indicações = vários créditos, UM por ciclo: o próximo só
 *    aplica depois que o anterior é usado (nunca zera a mensalidade).
 *  - Vitalício não tem mensalidade: crédito registrado `not_applicable`.
 *  - Estorno/chargeback da 1ª fatura do indicado revoga crédito não usado
 *    (e restaura a recorrência se já estava aplicado). Crédito já usado
 *    não é cobrado de volta — fica registrado o estorno posterior.
 *  - Autoindicação (mesmo uid ou mesmo e-mail) e código inválido não geram
 *    crédito utilizável. Só a 1ª assinatura paga do indicado conta;
 *    reativação/renovação não gera de novo. Só o indicador DIRETO ganha.
 *  - Falha de rede/Asaas nunca quebra pagamento: crédito fica pendente com
 *    syncPending e a sincronização tenta de novo (entrada no app via
 *    /api/referral/sync, checkout, webhook e reconciliação).
 */

export const REFERRAL_DISCOUNT_AMOUNT = 2.0;
const CREDIT_CARD_DISCOUNT = 1.0;
const MIN_CHARGE_VALUE = 1.0;

const roundMoney = (v: number) => Number(v.toFixed(2));

export type ReferralCreditStatus =
  | "pending" | "applied" | "used" | "revoked" | "not_applicable";

export interface ReferralCredit {
  id: string;
  referrerId: string;
  referrerName?: string | null;
  referrerEmail?: string | null;
  indicatedId: string;
  indicatedName?: string | null;
  indicatedEmail?: string | null;
  referralCode?: string | null;
  amount: number;
  status: ReferralCreditStatus;
  grantedAt: string;
  sourcePaymentId?: string | null;
  appliedAt?: string | null;
  appliedSubscriptionId?: string | null;
  /** Valor cheio da mensalidade quando o desconto foi aplicado. */
  fullValue?: number | null;
  /** Valor com desconto cobrado naquele ciclo. */
  appliedValue?: number | null;
  billingType?: string | null;
  plan?: string | null;
  /** Vigência do desconto aplicado: de quando até quando (vencimento da fatura com desconto, quando conhecido). */
  validFrom?: string | null;
  validUntil?: string | null;
  usedAt?: string | null;
  usedPaymentId?: string | null;
  revokedAt?: string | null;
  revokeReason?: string | null;
  refundAfterUseAt?: string | null;
  syncPending?: boolean;
  updatedAt: string;
}

function getAsaasBaseUrl(): string {
  return process.env.ASAAS_ENVIRONMENT === "sandbox"
    ? "https://sandbox.asaas.com/api/v3"
    : "https://api.asaas.com/v3";
}
function getAsaasHeaders() {
  return {
    access_token: process.env.ASAAS_API_KEY || "",
    "Content-Type": "application/json",
    "User-Agent": "PlayInfinity/1.0.0",
  };
}

export function computeDiscountedValue(fullValue: number): { discountedValue: number; discount: number } {
  const discountedValue = roundMoney(Math.max(MIN_CHARGE_VALUE, fullValue - REFERRAL_DISCOUNT_AMOUNT));
  return { discountedValue, discount: roundMoney(fullValue - discountedValue) };
}

function parseFee(raw: any): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Number(raw.includes(",") ? raw.replace(/\./g, "").replace(",", ".") : raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function isVitalicioUser(user: any): boolean {
  const tipo = String(user?.tipoAcesso || user?.accessType || "").toLowerCase();
  if (tipo === "vitalicio" || tipo === "vitalício") return true;
  const expMs = new Date(user?.dataExpiracao || user?.expirationDate || 0).getTime();
  return Number.isFinite(expMs) && new Date(expMs).getUTCFullYear() >= 2099;
}

/**
 * Valor cheio da mensalidade no método: Plus R$ 17 (R$ 16 cartão), base
 * R$ 12,99 (R$ 11,99 cartão); quem já estava em R$ 13/R$ 12 e legado/tarifa
 * manual seguem pelo valor gravado no doc até reassinar.
 * A referência da recorrência manda no plano (downgrade agendado etc.).
 */
export function fullMonthlyValue(user: any, externalReference: string, billingType: string): number {
  const isPlus = externalReference.endsWith("|PLUS") || user?.plano === "plus";
  const list = isPlus ? 17.0 : (parseFee(user?.valorMensalidade ?? user?.valor) ?? 12.99);
  return roundMoney(list - (billingType === "CREDIT_CARD" ? CREDIT_CARD_DISCOUNT : 0));
}

async function resolveUserRef(db: any, userId: string): Promise<any> {
  const primary = db.collection("usuarios").doc(userId);
  if ((await primary.get()).exists) return primary;
  const legacy = db.collection("users").doc(userId);
  if ((await legacy.get()).exists) return legacy;
  return primary;
}

const creditRef = (db: any, indicatedId: string) =>
  db.collection("referral_credits").doc(indicatedId);

export async function listReferralCredits(db: any, referrerId: string): Promise<ReferralCredit[]> {
  const snap = await db.collection("referral_credits")
    .where("referrerId", "==", referrerId).get();
  const credits: ReferralCredit[] = [];
  snap.forEach((doc: any) => credits.push({ id: doc.id, ...doc.data() }));
  credits.sort((a, b) => String(a.grantedAt).localeCompare(String(b.grantedAt)));
  return credits;
}

export async function listAllReferralCredits(db: any, limit = 500): Promise<ReferralCredit[]> {
  const snap = await db.collection("referral_credits").orderBy("grantedAt", "desc").limit(limit).get();
  const credits: ReferralCredit[] = [];
  snap.forEach((doc: any) => credits.push({ id: doc.id, ...doc.data() }));
  credits.sort((a, b) => String(b.grantedAt).localeCompare(String(a.grantedAt)));
  return credits.slice(0, limit);
}

/** Espelho legível pelo próprio cliente (popup/perfil) no doc do indicador. */
export async function refreshReferralDiscountSummary(db: any, referrerId: string): Promise<any> {
  const credits = await listReferralCredits(db, referrerId).catch(() => [] as ReferralCredit[]);
  const by = (s: ReferralCreditStatus) => credits.filter((c) => c.status === s);
  const applied = by("applied")[0] || null;
  const summary = {
    amount: REFERRAL_DISCOUNT_AMOUNT,
    pending: by("pending").length,
    applied: by("applied").length,
    used: by("used").length,
    revoked: by("revoked").length,
    notApplicable: by("not_applicable").length,
    activeAmount: applied ? roundMoney((applied.fullValue ?? 0) - (applied.appliedValue ?? 0)) || REFERRAL_DISCOUNT_AMOUNT : 0,
    activeValidFrom: applied?.validFrom || null,
    activeValidUntil: applied?.validUntil || null,
    updatedAt: new Date().toISOString(),
  };
  try {
    const ref = await resolveUserRef(db, referrerId);
    if ((await ref.get()).exists) {
      await ref.set({ referralDiscountSummary: summary }, { merge: true });
    }
  } catch {
    // Espelho é cosmético; o crédito em referral_credits é a fonte da verdade.
  }
  return summary;
}

/**
 * Concede o crédito quando a 1ª assinatura do indicado é confirmada.
 * Idempotente por indicado; nunca lança (pagamento não quebra por isto).
 */
export async function grantReferralCreditOnFirstPayment(
  db: any,
  indicatedId: string,
  indicatedData: any,
  payment: any
): Promise<{ granted: boolean; status?: ReferralCreditStatus }> {
  try {
    const referrerId = typeof indicatedData?.referredBy === "string" ? indicatedData.referredBy.trim() : "";
    if (!referrerId) return { granted: false };
    const nowIso = new Date().toISOString();
    const ref = creditRef(db, indicatedId);
    let outcome: { granted: boolean; status?: ReferralCreditStatus } = { granted: false };

    const referrerRef = await resolveUserRef(db, referrerId);
    const referrerSnap = await referrerRef.get();
    const referrer = referrerSnap.exists ? referrerSnap.data() : null;

    await db.runTransaction(async (transaction: any) => {
      const existingSnap = await transaction.get(ref);
      const existing = existingSnap.exists ? existingSnap.data() : null;
      // Já existe crédito vivo/usado p/ este indicado: webhook duplicado
      // ou reconciliação não concede de novo. Revogado por estorno pode
      // renascer se o indicado pagar de verdade depois (outra cobrança).
      if (existing && existing.status !== "revoked") {
        outcome = { granted: false, status: existing.status };
        return;
      }
      if (existing && existing.sourcePaymentId === payment?.id) {
        outcome = { granted: false, status: existing.status };
        return;
      }

      const indicatedEmail = String(indicatedData?.email || "").trim().toLowerCase();
      const referrerEmail = String(referrer?.email || "").trim().toLowerCase();
      let status: ReferralCreditStatus = "pending";
      let revokeReason: string | null = null;
      if (!referrer) {
        status = "revoked"; revokeReason = "indicador_nao_encontrado";
      } else if (referrerId === indicatedId || (indicatedEmail && indicatedEmail === referrerEmail)) {
        status = "revoked"; revokeReason = "autoindicacao";
      } else if (isVitalicioUser(referrer)) {
        status = "not_applicable"; revokeReason = "indicador_vitalicio_sem_mensalidade";
      }

      transaction.set(ref, {
        referrerId,
        referrerName: referrer?.nome || referrer?.name || indicatedData?.referredByName || null,
        referrerEmail: referrer?.email || null,
        indicatedId,
        indicatedName: indicatedData?.nome || indicatedData?.name || null,
        indicatedEmail: indicatedData?.email || null,
        referralCode: null,
        amount: REFERRAL_DISCOUNT_AMOUNT,
        status,
        grantedAt: nowIso,
        sourcePaymentId: payment?.id || null,
        appliedAt: null, appliedSubscriptionId: null,
        fullValue: null, appliedValue: null, billingType: null, plan: null,
        validFrom: null, validUntil: null,
        usedAt: null, usedPaymentId: null,
        revokedAt: status === "revoked" ? nowIso : null,
        revokeReason,
        refundAfterUseAt: null,
        syncPending: status === "pending",
        updatedAt: nowIso,
      }, { merge: true });
      outcome = { granted: status === "pending", status };
    });

    if (outcome.status === "pending") {
      // Aplica já na próxima fatura do indicador (best-effort com retry).
      await syncReferralDiscountBilling(db, referrerId).catch(() => {});
    } else {
      await refreshReferralDiscountSummary(db, referrerId).catch(() => {});
    }
    return outcome;
  } catch (err) {
    console.warn("[ReferralDiscount] Falha ao conceder crédito:", (err as any)?.message || err);
    return { granted: false };
  }
}

type FetchSubscriptionResult =
  | { status: "ok"; subscription: any }
  | { status: "not_found" }
  | { status: "error" };

/**
 * 404 definitivo ≠ falha transitória: timeout/5xx/429/rede/chave
 * ausente NÃO podem virar "assinatura cancelada" — isso apagava
 * referralDiscountRestorePending (desconto R$ 2 permanente) e
 * revertia crédito applied p/ pending (uso duplo).
 */
async function fetchSubscription(subscriptionId: string): Promise<FetchSubscriptionResult> {
  if (!process.env.ASAAS_API_KEY) return { status: "error" };
  try {
    const res = await fetch(`${getAsaasBaseUrl()}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      signal: AbortSignal.timeout(15000), headers: getAsaasHeaders(),
    });
    if (res.status === 404) return { status: "not_found" };
    if (!res.ok) return { status: "error" };
    return { status: "ok", subscription: await res.json() };
  } catch {
    return { status: "error" };
  }
}

async function putSubscriptionValue(subscriptionId: string, value: number, billingType: string, discounted: boolean): Promise<boolean> {
  if (!process.env.ASAAS_API_KEY) return false;
  try {
    const res = await fetch(`${getAsaasBaseUrl()}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      signal: AbortSignal.timeout(15000), method: "PUT", headers: getAsaasHeaders(),
      body: JSON.stringify({
        value,
        billingType,
        updatePendingPayments: true,
        description: `Play Infinity${discounted ? " (Desconto de Indicação)" : ""} (R$ ${value.toFixed(2).replace(".", ",")})`,
      }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Alinha a recorrência do indicador com os créditos: aplica UM pendente
 * (baixa R$ 2) ou restaura o valor cheio quando não há desconto vigente.
 * Só toca na assinatura de quem tem crédito/restauração pendente.
 */
export async function syncReferralDiscountBilling(db: any, userId: string): Promise<void> {
  const credits = await listReferralCredits(db, userId).catch(() => [] as ReferralCredit[]);
  const userRef = await resolveUserRef(db, userId);
  const userSnap = await userRef.get();
  const user = userSnap.exists ? userSnap.data() : null;
  if (!user) return;
  const applied = credits.find((c) => c.status === "applied") || null;
  const pending = credits.find((c) => c.status === "pending") || null;
  const restorePending = !!user.referralDiscountRestorePending;
  if (!applied && !pending && !restorePending) {
    if (credits.length) await refreshReferralDiscountSummary(db, userId).catch(() => {});
    return;
  }
  // Upgrade Plus ainda sincronizando: o PUT dele define o valor do ciclo;
  // aplicar/restaurar agora brigaria com ele. O sync roda de novo depois.
  if (user.plusUpgradeSyncPending || user.plusUpgradeRevertPending) return;
  if (isVitalicioUser(user)) {
    // Virou vitalício com crédito na fila: registra e não aplica.
    for (const credit of credits.filter((c) => c.status === "pending" || c.status === "applied")) {
      await creditRef(db, credit.id).set({
        status: "not_applicable", revokeReason: "indicador_vitalicio_sem_mensalidade",
        syncPending: false, updatedAt: new Date().toISOString(),
      }, { merge: true }).catch(() => {});
    }
    await userRef.set({ referralDiscountRestorePending: false }, { merge: true }).catch(() => {});
    await refreshReferralDiscountSummary(db, userId).catch(() => {});
    return;
  }

  const subscriptionId = typeof user.subscriptionId === "string" ? user.subscriptionId : "";
  const fetched = subscriptionId && !user.subscriptionCancelledAt
    ? await fetchSubscription(subscriptionId)
    : null;
  // Falha transitória: não toca em applied nem em restorePending;
  // próximo sync/webhook/reconciliação retenta.
  if (fetched?.status === "error") return;
  const subscription = fetched?.status === "ok" ? fetched.subscription : null;
  const subscriptionUsable = !!subscription
    && [userId, `${userId}|PLUS`].includes(subscription.externalReference)
    && subscription.status === "ACTIVE" && !subscription.deleted;

  if (!subscriptionUsable) {
    // Sem recorrência viva o desconto não se perde: aplicado volta a
    // pendente e entra no próximo checkout; restauração não é necessária
    // (assinatura cancelada/apagada não cobra mais ninguém).
    if (applied) {
      await creditRef(db, applied.id).set({
        status: "pending", appliedAt: null, appliedSubscriptionId: null,
        validFrom: null, validUntil: null, syncPending: true,
        updatedAt: new Date().toISOString(),
      }, { merge: true }).catch(() => {});
    }
    if (restorePending) {
      await userRef.set({ referralDiscountRestorePending: false }, { merge: true }).catch(() => {});
    }
    await refreshReferralDiscountSummary(db, userId).catch(() => {});
    return;
  }

  const billingType = subscription.billingType === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX";
  const fullValue = fullMonthlyValue(user, subscription.externalReference, billingType);
  const activeCredit = applied || pending;
  const desiredValue = activeCredit
    ? computeDiscountedValue(fullValue).discountedValue
    : fullValue;

  let ok = true;
  if (roundMoney(Number(subscription.value) || 0) !== desiredValue) {
    ok = await putSubscriptionValue(subscriptionId, desiredValue, subscription.billingType, !!activeCredit);
  }
  const nowIso = new Date().toISOString();
  if (ok && activeCredit) {
    await creditRef(db, activeCredit.id).set({
      status: "applied",
      appliedAt: activeCredit.appliedAt || nowIso,
      appliedSubscriptionId: subscriptionId,
      fullValue,
      appliedValue: desiredValue,
      billingType,
      plan: subscription.externalReference.endsWith("|PLUS") ? "plus" : "standard",
      validFrom: activeCredit.validFrom || nowIso,
      validUntil: subscription.nextDueDate || activeCredit.validUntil || null,
      syncPending: false,
      updatedAt: nowIso,
    }, { merge: true }).catch(() => {});
  } else if (!ok && activeCredit) {
    await creditRef(db, activeCredit.id).set({
      syncPending: true, updatedAt: nowIso,
    }, { merge: true }).catch(() => {});
  }
  if (ok && restorePending) {
    await userRef.set({ referralDiscountRestorePending: false }, { merge: true }).catch(() => {});
  }
  await refreshReferralDiscountSummary(db, userId).catch(() => {});
}

/** Crédito que entra no checkout (aplicado vigente ou o pendente mais antigo). */
export async function peekReferralDiscountForCheckout(
  db: any, userId: string, userData: any
): Promise<ReferralCredit | null> {
  if (isVitalicioUser(userData)) return null;
  const credits = await listReferralCredits(db, userId).catch(() => [] as ReferralCredit[]);
  return credits.find((c) => c.status === "applied")
    || credits.find((c) => c.status === "pending")
    || null;
}

/** Liga o crédito à assinatura criada/atualizada no checkout. */
export async function attachReferralDiscountToSubscription(
  db: any, userId: string, creditId: string, subscriptionId: string,
  fullValue: number, discountedValue: number, billingType: string, plan: string
): Promise<void> {
  const nowIso = new Date().toISOString();
  await creditRef(db, creditId).set({
    status: "applied",
    appliedAt: nowIso,
    appliedSubscriptionId: subscriptionId,
    fullValue, appliedValue: discountedValue, billingType, plan,
    validFrom: nowIso, validUntil: null, syncPending: false, updatedAt: nowIso,
  }, { merge: true }).catch(() => {});
  await refreshReferralDiscountSummary(db, userId).catch(() => {});
}

/**
 * Valor que a recorrência deve ter após sync de upgrade/downgrade Plus:
 * com desconto de indicação aplicado, o alvo é cheio − R$ 2 (senão o PUT
 * do upgrade apagava o desconto do ciclo).
 */
export async function adjustedRecurringValue(db: any, userId: string, fullValue: number): Promise<number> {
  const credits = await listReferralCredits(db, userId).catch(() => [] as ReferralCredit[]);
  const applied = credits.find((c) => c.status === "applied");
  if (!applied) return fullValue;
  const { discountedValue } = computeDiscountedValue(fullValue);
  await creditRef(db, applied.id).set({
    fullValue, appliedValue: discountedValue, updatedAt: new Date().toISOString(),
  }, { merge: true }).catch(() => {});
  return discountedValue;
}

/**
 * Fatura do indicador paga: se era a fatura com desconto, o crédito é
 * usado e a recorrência volta ao cheio (ou o próximo crédito assume o
 * ciclo seguinte). Pagamento em valor cheio não consome o desconto.
 */
export async function markReferralDiscountUsedOnPayment(
  db: any, userId: string, payment: any
): Promise<void> {
  try {
    const credits = await listReferralCredits(db, userId).catch(() => [] as ReferralCredit[]);
    const applied = credits.find((c) => c.status === "applied");
    if (!applied) return;
    const paidValue = typeof payment?.value === "number" ? payment.value : NaN;
    if (!Number.isFinite(paidValue)) return;
    if (applied.appliedValue != null && Math.abs(paidValue - applied.appliedValue) > 0.01) return;
    const nowIso = new Date().toISOString();
    await creditRef(db, applied.id).set({
      status: "used", usedAt: nowIso, usedPaymentId: payment?.id || null,
      validUntil: applied.validUntil || nowIso, syncPending: false, updatedAt: nowIso,
    }, { merge: true });
    const userRef = await resolveUserRef(db, userId);
    await userRef.set({ referralDiscountRestorePending: true }, { merge: true }).catch(() => {});
    await syncReferralDiscountBilling(db, userId).catch(() => {});
  } catch (err) {
    console.warn("[ReferralDiscount] Falha ao marcar desconto usado:", (err as any)?.message || err);
  }
}

/** Estorno/chargeback/exclusão da 1ª fatura do indicado. */
export async function revokeReferralCreditForRefundedPayment(
  db: any, indicatedId: string, paymentId: string, event: string
): Promise<void> {
  try {
    const ref = creditRef(db, indicatedId);
    const snap = await ref.get();
    if (!snap.exists) return;
    const credit = snap.data();
    if (credit.sourcePaymentId !== paymentId) return;
    const nowIso = new Date().toISOString();
    if (credit.status === "used") {
      // Já usado: não cobra de volta do indicador; fica o registro.
      await ref.set({ refundAfterUseAt: nowIso, updatedAt: nowIso }, { merge: true }).catch(() => {});
      return;
    }
    if (credit.status !== "pending" && credit.status !== "applied") return;
    const wasApplied = credit.status === "applied";
    await ref.set({
      status: "revoked", revokedAt: nowIso,
      revokeReason: `pagamento_indicado_${event.toLowerCase()}`,
      syncPending: false, updatedAt: nowIso,
    }, { merge: true });
    if (wasApplied && credit.referrerId) {
      const referrerRef = await resolveUserRef(db, credit.referrerId);
      await referrerRef.set({ referralDiscountRestorePending: true }, { merge: true }).catch(() => {});
      await syncReferralDiscountBilling(db, credit.referrerId).catch(() => {});
    } else if (credit.referrerId) {
      await refreshReferralDiscountSummary(db, credit.referrerId).catch(() => {});
    }
  } catch (err) {
    console.warn("[ReferralDiscount] Falha ao revogar crédito:", (err as any)?.message || err);
  }
}

/** Revogação manual pelo painel admin (crédito não usado). */
export async function revokeReferralCreditById(
  db: any, creditId: string, reason = "revogado_pelo_admin"
): Promise<{ ok: boolean; error?: string }> {
  const ref = creditRef(db, creditId);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false, error: "Crédito não encontrado." };
  const credit = snap.data();
  if (credit.status === "used") return { ok: false, error: "Crédito já usado não pode ser revogado." };
  if (credit.status === "revoked") return { ok: true };
  const nowIso = new Date().toISOString();
  const wasApplied = credit.status === "applied";
  await ref.set({
    status: "revoked", revokedAt: nowIso, revokeReason: reason,
    syncPending: false, updatedAt: nowIso,
  }, { merge: true });
  if (credit.referrerId) {
    if (wasApplied) {
      const referrerRef = await resolveUserRef(db, credit.referrerId);
      await referrerRef.set({ referralDiscountRestorePending: true }, { merge: true }).catch(() => {});
      await syncReferralDiscountBilling(db, credit.referrerId).catch(() => {});
    } else {
      await refreshReferralDiscountSummary(db, credit.referrerId).catch(() => {});
    }
  }
  return { ok: true };
}
