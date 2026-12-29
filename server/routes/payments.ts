import { Router } from "express";
import rateLimit from "express-rate-limit";
import { getAdminDb } from "../firebaseAdmin";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth";
import { timingSafeCompare } from "../utils/helpers";
import { readTextWithCap } from "../utils/httpSecurity";
import {
  adjustedRecurringValue,
  attachReferralDiscountToSubscription,
  computeDiscountedValue,
  grantReferralCreditOnFirstPayment,
  markReferralDiscountUsedOnPayment,
  peekReferralDiscountForCheckout,
  refreshReferralDiscountSummary,
  revokeReferralCreditForRefundedPayment,
  syncReferralDiscountBilling,
} from "../services/referralDiscount";

const router = Router();

export const getAsaasHeaders = () => ({
  "access_token": process.env.ASAAS_API_KEY || "",
  "Content-Type": "application/json",
  "User-Agent": "PlayInfinity/1.0.0"
});

export const getAsaasBaseUrl = () => process.env.ASAAS_ENVIRONMENT === "sandbox" ? "https://sandbox.asaas.com/api/v3" : "https://api.asaas.com/v3";

export const CREDIT_CARD_DISCOUNT = 1.00;
export const STANDARD_MONTHLY_PRICE = 12.99;
export const PLUS_MONTHLY_PRICE = 17.00;
export const LEGACY_MONTHLY_PRICE = 9.90;

/** Valor mensal do Plus no método: R$ 17 Pix / R$ 16 cartão (desconto R$ 1). */
export function plusMonthlyValue(billingType: string): number {
  return billingType === "CREDIT_CARD"
    ? PLUS_MONTHLY_PRICE - CREDIT_CARD_DISCOUNT
    : PLUS_MONTHLY_PRICE;
}

export function parseFeeValue(raw: any): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Number(raw.includes(",")
      ? raw.replace(/\./g, "").replace(",", ".")
      : raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function isVitalicioData(user: any): boolean {
  const tipo = String(user?.tipoAcesso || user?.accessType || "").toLowerCase();
  if (tipo === "vitalicio" || tipo === "vitalício") return true;
  const expMs = new Date(user?.dataExpiracao || user?.expirationDate || 0).getTime();
  return Number.isFinite(expMs) && new Date(expMs).getUTCFullYear() >= 2099;
}

const roundMoney = (value: number) => Number(value.toFixed(2));

// ---------------------------------------------------------------------------
// Helpers compartilhados: autenticação, doc do usuário e crédito de pagamento
// confirmado (webhook + reconciliação usam EXATAMENTE a mesma regra).
// ---------------------------------------------------------------------------

/** Autentica pelo token Firebase (header Bearer ou body.idToken). */
export async function authenticatePaymentUser(req: any): Promise<{ userId: string; userEmail: string } | null> {
  const authHeader = req.header("authorization") || req.header("Authorization");
  let token = "";
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.slice(7).trim();
  } else if (req.body?.idToken && typeof req.body.idToken === "string") {
    token = req.body.idToken.trim();
  }
  if (!token) return null;
  const verifiedUser = await verifyFirebaseUserToken(token);
  if (!verifiedUser?.uid) return null;
  return { userId: verifiedUser.uid, userEmail: verifiedUser.email?.trim() || "" };
}

/**
 * Doc do usuário onde ele vive: `usuarios` é o padrão; legado que só existe
 * em `users` recebe a escrita lá (gravar em `usuarios` criava doc parcial e
 * o cliente perdia perfil/histórico do doc legado).
 */
export async function resolveUserRef(db: any, userId: string): Promise<any> {
  const primaryRef = db.collection("usuarios").doc(userId);
  const primarySnap = await primaryRef.get();
  if (primarySnap.exists) return primaryRef;
  const legacyRef = db.collection("users").doc(userId);
  if ((await legacyRef.get()).exists) return legacyRef;
  return primaryRef;
}

export const PAID_ASAAS_STATUSES = ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"];

/**
 * Credita UM período por cobrança confirmada no Asaas — fonte única da
 * regra usada pelo webhook e pela reconciliação de webhook perdido:
 * idempotência via asaasPayments/{paymentId} (CONFIRMED+RECEIVED da mesma
 * cobrança = um período só; cobrança estornada marcada revoked nunca
 * reativa), empilha a partir do vencimento vigente, plano Plus pela
 * referência, histórico registrado. Retorna credited=false quando já
 * estava aplicado/revogado ou é cobrança antiga superada por outra.
 */
export async function applyConfirmedAsaasPayment(
  db: any,
  userRef: any,
  realPayment: any,
  isPlus: boolean,
  currentStatus: string
): Promise<{ credited: boolean }> {
  const rawPaidDate = realPayment.paymentDate || realPayment.confirmedDate || realPayment.clientPaymentDate || realPayment.dueDate;
  const paidDate = new Date(rawPaidDate);
  if (!Number.isFinite(paidDate.getTime())) return { credited: false };
  // Asaas manda paymentDate como YYYY-MM-DD (meia-noite UTC) enquanto
  // asaasPaymentDate gravado é ISO com hora: cobrança NOVA paga no mesmo
  // dia, depois da anterior, parecia "antiga" (00:00 < 15:00) e nunca
  // creditava — nem no reprocesso, pois a data não muda. Date-only
  // compara por DIA (UTC); timestamp completo segue comparando exato.
  const paidDateOnly = typeof rawPaidDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawPaidDate.trim());
  const paymentRef = userRef.collection("asaasPayments").doc(realPayment.id);
  let credited = false;
  let firstSubscription = false;
  let payerData: any = null;
  let payerId = "";
  // Transação garante aplicação única mesmo com entregas simultâneas ou após restart.
  await db.runTransaction(async (transaction: any) => {
    const [userSnap, processedSnap] = await Promise.all([
      transaction.get(userRef), transaction.get(paymentRef)
    ]);
    const user = userSnap.data() || {};
    const processed = processedSnap.data() || {};
    // CONFIRMED e RECEIVED da mesma cobrança concedem um único período.
    if (processed.paidApplied || processed.revoked) return;
    const previousRaw = new Date(user.asaasPaymentDate || 0).getTime();
    const previousDate = Number.isFinite(previousRaw) ? previousRaw : 0;
    const previousDayStart = Math.floor(previousDate / (24 * 3600 * 1000)) * 24 * 3600 * 1000;
    const notOlderThanPrevious = paidDateOnly
      ? paidDate.getTime() >= previousDayStart
      : paidDate.getTime() >= previousDate;
    if (notOlderThanPrevious) {
      const existingExpiry = new Date(user.dataExpiracao || 0).getTime();
      // Alinhamento fatura × acesso (janela de ~1 dia no PIX): a 1ª
      // fatura vence amanhã (nextDueDate), mas o acesso vencia 1 mês
      // após o PAGAMENTO de hoje — no ciclo seguinte a fatura vencia
      // ~1 dia DEPOIS do acesso expirar e o cliente em dia caía no
      // paywall todo mês. A âncora do período é o VENCIMENTO da fatura
      // paga (dueDate): acesso até dueDate+1mês, que é exatamente o
      // vencimento da próxima fatura. Isso corrige também a base
      // antiga já desalinhada (expiry = due-1) num ciclo só, sem
      // mexer no nextDueDate da criação (risco de compensação no
      // mesmo dia segue evitado). Renovação paga ANTES do vencimento
      // empilha a partir do fim do período vigente/dueDate, não da
      // data do pagamento. Vitalício (2099) não empilha.
      // dueDate só ancora quando é coerente com o período: fatura
      // gerada até 40 dias antes do vencimento (padrão Asaas) paga
      // adiantado tem expiry vigente colado no dueDate; fatura com
      // vencimento distante e sem período vigente colado não concede
      // meses extras — aí vale pago+1mês.
      const DAY_MS = 24 * 3600 * 1000;
      const dueMs = new Date(realPayment.dueDate || 0).getTime();
      const expiryUsable = Number.isFinite(existingExpiry) && existingExpiry > paidDate.getTime()
        && new Date(existingExpiry).getUTCFullYear() < 2099;
      const dueLeadMs = Number.isFinite(dueMs) ? dueMs - paidDate.getTime() : -1;
      const dueAnchors = dueLeadMs > 0 && (
        dueLeadMs <= 3 * DAY_MS
        || (dueLeadMs <= 45 * DAY_MS && expiryUsable && existingExpiry <= dueMs + 2 * DAY_MS)
      );
      let stackBase = expiryUsable ? existingExpiry : paidDate.getTime();
      if (dueAnchors) {
        // expiry vigente é só a graça (<=2 dias) depois deste
        // vencimento, ou ainda está antes dele (base antiga
        // desalinhada): ancora no vencimento p/ a graça não
        // acumular +1 dia a cada ciclo. Período empilhado bem além
        // do vencimento (reassinar) continua empilhando do expiry.
        stackBase = expiryUsable && existingExpiry > dueMs + 2 * DAY_MS
          ? existingExpiry
          : Math.max(paidDate.getTime(), dueMs);
      }
      // Um mês calendário, limitado ao último dia do mês (31/jan -> 28/fev),
      // + 1 dia de graça: o acesso cobre o dia inteiro do vencimento da
      // próxima fatura (expiry à meia-noite UTC = 21h BRT da véspera
      // derrubava o cliente em dia na noite anterior ao vencimento).
      const expires = new Date(stackBase);
      const day = expires.getUTCDate();
      expires.setUTCDate(1);
      expires.setUTCMonth(expires.getUTCMonth() + 1);
      const lastDay = new Date(Date.UTC(expires.getUTCFullYear(), expires.getUTCMonth() + 1, 0)).getUTCDate();
      expires.setUTCDate(Math.min(day, lastDay));
      expires.setTime(expires.getTime() + DAY_MS);
      const newExpIso = new Date(Math.max(
        expires.getTime(),
        Number.isFinite(existingExpiry) ? existingExpiry : 0
      )).toISOString();
      const prevHistory: any[] = Array.isArray(user.subscriptionHistory) ? [...user.subscriptionHistory] : [];
      const hadPreviousSub = Boolean(
        user.firstSubscribedAt ||
        user.asaasPaymentDate ||
        user.dataPagamento ||
        prevHistory.some((e: any) => e && (e.type === "first_subscription" || e.type === "renewal" || e.type === "reactivation"))
      );
      const wasInactiveOrExpired =
        hadPreviousSub &&
        (user.assinatura === "INATIVA" ||
          user.assinatura === "EXPIRADA" ||
          (Number.isFinite(existingExpiry) && existingExpiry > 0 && existingExpiry < paidDate.getTime() - 3 * 24 * 3600 * 1000));
      const historyType = !hadPreviousSub
        ? "first_subscription"
        : wasInactiveOrExpired
          ? "reactivation"
          : "renewal";
      const billingLabel =
        realPayment.billingType === "PIX"
          ? "PIX pelo App (Asaas)"
          : realPayment.billingType === "CREDIT_CARD"
            ? "Cartão pelo App (Asaas)"
            : "Pagamento pelo App (Asaas)";
      const paidMonthKey = `${paidDate.getUTCFullYear()}-${String(paidDate.getUTCMonth() + 1).padStart(2, "0")}`;
      const amountStr =
        typeof realPayment.value === "number" && Number.isFinite(realPayment.value) && realPayment.value > 0
          ? realPayment.value.toFixed(2).replace(".", ",")
          : isPlus
            ? "17,00"
            : typeof user.valor === "string"
              ? user.valor
              : typeof user.valorMensalidade === "number" && user.valorMensalidade > 0
                ? user.valorMensalidade.toFixed(2).replace(".", ",")
                : "12,99";
      // Upgrade Plus pago cuja subida da recorrência ainda não sincronizou
      // (PUT falhou): a renovação pode cair no valor base uma vez — o
      // cliente já pagou a diferença e não perde o Plus por falha nossa;
      // a reconciliação segue tentando subir a recorrência p/ o Plus.
      const keepPlus = !isPlus && user.plano === "plus" && !!user.plusUpgradeSyncPending;
      const effectivePlus = isPlus || keepPlus;
      const entryId = `asaas_${realPayment.id}`;
      if (!prevHistory.some((e: any) => e && e.id === entryId)) {
        prevHistory.push({
          id: entryId,
          type: historyType,
          origin: "app",
          paymentMethod: billingLabel,
          date: paidDate.toISOString(),
          monthKey: paidMonthKey,
          expirationDate: newExpIso,
          plan: effectivePlus ? "plus" : "mensal",
          amount: amountStr,
          note:
            historyType === "first_subscription"
              ? `1ª assinatura confirmada pelo App (${billingLabel})`
              : historyType === "reactivation"
                ? `Cliente voltou e renovou novamente pelo App (${billingLabel})`
                : `Renovação confirmada pelo App (${billingLabel})`,
        });
      }
      // Pagamento de assinatura NOVA (cliente cancelou e assinou de novo)
      // limpa a marca de cancelamento. Pagamento tardio da assinatura
      // CANCELADA credita o período pago, mas a renovação continua
      // cancelada — não reativa a recorrência que não existe mais.
      const clearCancellation = !!user.cancelledSubscriptionId
        && !!realPayment.subscription
        && realPayment.subscription !== user.cancelledSubscriptionId;
      transaction.set(userRef, {
        assinatura: "ATIVA",
        subscriptionId: realPayment.subscription || user.subscriptionId || "",
        asaasPaymentId: realPayment.id,
        asaasPaymentDate: new Date(Math.max(paidDate.getTime(), previousDate)).toISOString(),
        dataPagamento: paidDate.toISOString(),
        dataExpiracao: newExpIso,
        plano: effectivePlus ? "plus" : "standard",
        ...(effectivePlus ? { valorMensalidade: 17.00, valor: "17,00" } : {}),
        ...(clearCancellation ? {
          subscriptionCancelledAt: null,
          subscriptionCancelAtPeriodEnd: false,
          cancelledSubscriptionId: null,
        } : {}),
        firstSubscribedAt: user.firstSubscribedAt || paidDate.toISOString(),
        lastRenewalAt: paidDate.toISOString(),
        lastPaymentOrigin: "app",
        lastPaymentMethod: billingLabel,
        subscriptionHistory: prevHistory,
        ultimoAcesso: new Date().toISOString()
      }, { merge: true });
      credited = true;
      firstSubscription = historyType === "first_subscription";
      payerData = user;
      payerId = userRef.id || String(userRef.path || "").split("/").pop() || "";
    }
    // Idempotência SÓ quando o efeito foi aplicado: cobrança antiga
    // (paidDate < asaasPaymentDate vigente) não credita agora, mas
    // gravar paidApplied:true aqui bloqueava qualquer reprocesso
    // futuro (ex.: âncora corrigida/reconciliação) p/ sempre.
    if (credited) {
      transaction.set(paymentRef, { paidApplied: true, status: currentStatus }, { merge: true });
    }
  });
  if (credited && payerId) {
    // Desconto de indicação: fatura com desconto paga consome o crédito e
    // a recorrência volta ao cheio; 1ª assinatura de indicado concede
    // R$ 2 ao indicador. Best-effort: nunca desfaz o pagamento creditado.
    await markReferralDiscountUsedOnPayment(db, payerId, realPayment).catch(() => {});
    if (firstSubscription) {
      await grantReferralCreditOnFirstPayment(db, payerId, payerData, realPayment).catch(() => {});
    }
  }
  return { credited };
}

// ---------------------------------------------------------------------------
// Upgrade Plus no meio do ciclo (decisão do dono, 2026-12-16): quem já pagou
// o ciclo base paga SÓ a diferença p/ o Plus — base novo R$ 12,99→Plus
// R$ 17 = R$ 4,01 no Pix; cartão R$ 11,99→R$ 16 = R$ 4,01. Quem já estava
// em R$ 13/R$ 12 mantém diferença de R$ 4 até reassinar; legado R$ 9,90→R$ 17 = R$ 7,10 (cartão
// R$ 8,90→R$ 16 = R$ 7,10). Desenho:
//  - cobrança AVULSA no Asaas (POST /payments, externalReference
//    `${uid}|PLUS_UPGRADE`), no MESMO método da assinatura atual — trocar de
//    método no meio do ciclo misturaria preços (Pix→cartão seria R$ 3) e o
//    cartão novo não poderia ser gravado na recorrência via webhook;
//  - Plus só ativa após pagamento CONFIRMADO (webhook/reconciliação/cartão
//    síncrono, mesma regra idempotente asaasPayments/{id});
//  - vencimento original intacto: não empilha mês, não reseta ciclo, não
//    mexe em asaasPaymentId/asaasPaymentDate (âncoras da renovação);
//  - a recorrência só sobe p/ o valor Plus DEPOIS do pagamento (PUT com
//    updatePendingPayments): recusado/expirado não quebra o plano base nem
//    faz o próximo ciclo cobrar Plus de quem não virou Plus. Se o PUT
//    falhar, plusUpgradeSyncPending fica marcado e a reconciliação retenta;
//  - vitalício já tem tudo (nada a cobrar); sem período vigente não é meio
//    de ciclo — vale o fluxo normal de assinatura Plus cheia.
// ---------------------------------------------------------------------------

/** Busca ou cria o cliente Asaas pelo e-mail da conta autenticada. */
export async function resolveAsaasCustomer(email: string, name: any, cpfCnpj: any): Promise<string> {
  const baseUrl = getAsaasBaseUrl();
  const headers = getAsaasHeaders();
  const cusRes = await fetch(`${baseUrl}/customers?email=${encodeURIComponent(email)}`, { signal: AbortSignal.timeout(15000), headers });
  if (cusRes.status === 401) throw new Error("Chave da API do Asaas inválida ou expirada. Verifique o arquivo .env");
  const { text: cusText, exceeded: cusExceeded } = await readTextWithCap(cusRes, 1024 * 1024);
  if (cusExceeded) throw new Error("Resposta do Asaas excedeu o limite.");
  const cusData = cusText ? JSON.parse(cusText) : {};
  if (cusData.data && cusData.data.length > 0) return cusData.data[0].id;
  const newCusRes = await fetch(`${baseUrl}/customers`, {
    signal: AbortSignal.timeout(15000), method: "POST", headers,
    body: JSON.stringify({ name: name || email, email, cpfCnpj }),
  });
  const newCusData = await newCusRes.json();
  if (!newCusData.id) throw new Error("Falha ao resolver o cliente no Asaas.");
  return newCusData.id;
}

/**
 * Ativa o Plus de uma cobrança de diferença CONFIRMADA — fonte única da
 * regra p/ webhook, reconciliação e cartão síncrono. Idempotente via
 * asaasPayments/{id}; valida o valor contra a expectativa gravada na
 * criação (fallback: diferença calculada do plano vigente); pagamento de
 * ciclo já encerrado não concede Plus no ciclo seguinte — marca
 * plusUpgradeRefundNeeded p/ estorno manual, sem tocar no plano base.
 */
export async function applyConfirmedPlusUpgradePayment(
  db: any,
  userRef: any,
  realPayment: any,
  currentStatus: string
): Promise<{ credited: boolean }> {
  const paidDate = new Date(realPayment.paymentDate || realPayment.confirmedDate || realPayment.clientPaymentDate || realPayment.dueDate);
  if (!Number.isFinite(paidDate.getTime())) return { credited: false };
  const paymentRef = userRef.collection("asaasPayments").doc(realPayment.id);
  let credited = false;
  await db.runTransaction(async (transaction: any) => {
    const [userSnap, processedSnap] = await Promise.all([
      transaction.get(userRef), transaction.get(paymentRef),
    ]);
    const user = userSnap.data() || {};
    const processed = processedSnap.data() || {};
    if (processed.paidApplied || processed.revoked) return;

    const billingType = realPayment.billingType === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX";
    const targetValue = typeof processed.targetValue === "number"
      ? processed.targetValue
      : plusMonthlyValue(billingType);
    const fromListValue = typeof processed.fromListValue === "number"
      ? processed.fromListValue
      : parseFeeValue(user.valorMensalidade ?? user.valor) ?? STANDARD_MONTHLY_PRICE;
    const expectedAmount = typeof processed.expectedAmount === "number"
      ? processed.expectedAmount
      : roundMoney(targetValue - (fromListValue - (billingType === "CREDIT_CARD" ? CREDIT_CARD_DISCOUNT : 0)));
    const paidAmount = typeof realPayment.value === "number" ? realPayment.value : NaN;
    if (!Number.isFinite(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.01) {
      // Valor divergente nunca ativa Plus (nem quebra a base).
      transaction.set(paymentRef, {
        kind: "plus_upgrade", status: currentStatus, amountMismatch: true,
        expectedAmount, paidAmount: Number.isFinite(paidAmount) ? paidAmount : null,
      }, { merge: true });
      return;
    }

    const expiryMs = new Date(user.dataExpiracao || user.expirationDate || 0).getTime();
    const cycleExpiryMs = new Date(processed.cycleExpiry || user.dataExpiracao || 0).getTime();
    const DAY_MS = 24 * 3600 * 1000;
    const paidWithinCycle = !Number.isFinite(cycleExpiryMs) || cycleExpiryMs <= 0
      || paidDate.getTime() <= cycleExpiryMs + DAY_MS;
    if (user.plano === "plus" || !paidWithinCycle || !(expiryMs > Date.now())) {
      // Já é Plus (pagou cheio no meio tempo) ou pagou a diferença de um
      // ciclo que já acabou: não concede de novo nem estende vencimento;
      // fica marcado p/ estorno manual da diferença.
      transaction.set(paymentRef, {
        kind: "plus_upgrade", paidApplied: true, status: currentStatus,
        expiredCycle: !paidWithinCycle || !(expiryMs > Date.now()),
        needsRefund: true,
      }, { merge: true });
      transaction.set(userRef, {
        plusUpgradePending: null,
        plusUpgradeRefundNeeded: {
          paymentId: realPayment.id, amount: paidAmount, at: new Date().toISOString(),
        },
      }, { merge: true });
      return;
    }

    const billingLabel = billingType === "PIX" ? "PIX pelo App (Asaas)" : "Cartão pelo App (Asaas)";
    const prevHistory: any[] = Array.isArray(user.subscriptionHistory) ? [...user.subscriptionHistory] : [];
    const entryId = `asaas_plus_upgrade_${realPayment.id}`;
    if (!prevHistory.some((e: any) => e && e.id === entryId)) {
      prevHistory.push({
        id: entryId,
        type: "plus_upgrade",
        origin: "app",
        paymentMethod: billingLabel,
        date: paidDate.toISOString(),
        monthKey: `${paidDate.getUTCFullYear()}-${String(paidDate.getUTCMonth() + 1).padStart(2, "0")}`,
        expirationDate: user.dataExpiracao || user.expirationDate || undefined,
        plan: "plus",
        amount: paidAmount.toFixed(2).replace(".", ","),
        note: `Upgrade p/ o Plano Plus pagando só a diferença (${billingLabel}); vencimento mantido`,
      });
    }
    const subscriptionId = processed.subscriptionId || user.subscriptionId || "";
    transaction.set(userRef, {
      // Só o plano muda: assinatura, vencimento e âncoras de renovação
      // (asaasPaymentId/asaasPaymentDate) ficam exatamente como estavam.
      plano: "plus",
      valorMensalidade: PLUS_MONTHLY_PRICE,
      valor: "17,00",
      plusUpgradePending: null,
      plusUpgradePaymentId: realPayment.id,
      plusUpgradePaidAt: paidDate.toISOString(),
      plusUpgradeFromListValue: fromListValue,
      plusUpgradeCycleExpiry: processed.cycleExpiry || user.dataExpiracao || null,
      // Recorrência sobe p/ o Plus no sync (logo após, ou reconciliação).
      // Renovação cancelada/manual não tem recorrência p/ subir.
      plusUpgradeSyncPending: !!subscriptionId && !user.subscriptionCancelledAt,
      subscriptionHistory: prevHistory,
      ultimoAcesso: new Date().toISOString(),
    }, { merge: true });
    transaction.set(paymentRef, {
      kind: "plus_upgrade", paidApplied: true, status: currentStatus,
    }, { merge: true });
    credited = true;
  });
  return { credited };
}

/**
 * Sobe (ou, em estorno da diferença, desce) a recorrência Asaas p/ o valor
 * do plano vigente após upgrade pago. Idempotente: GET confere antes do
 * PUT; falha mantém a flag p/ a reconciliação retentar. Nunca cria
 * assinatura nova nem cobra nada.
 */
export async function syncPlusUpgradeBillingState(
  db: any,
  userRef: any,
  userId: string,
  cardData?: { creditCard: any; creditCardHolderInfo: any }
): Promise<void> {
  const snap = await userRef.get();
  const user = snap.exists ? snap.data() : null;
  if (!user) return;
  const revert = !!user.plusUpgradeRevertPending;
  if (!revert && !user.plusUpgradeSyncPending) return;
  const subscriptionId = typeof user.subscriptionId === "string" ? user.subscriptionId : "";
  const clearFlags = async () => {
    await userRef.set({
      plusUpgradeSyncPending: false, plusUpgradeRevertPending: false,
    }, { merge: true }).catch(() => {});
  };
  // Sem recorrência viva (cancelou/manual): nada a sincronizar.
  if (!subscriptionId || user.subscriptionCancelledAt) return clearFlags();
  const baseUrl = getAsaasBaseUrl();
  const headers = getAsaasHeaders();
  const subUrl = `${baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`;
  let current: any;
  try {
    const currentRes = await fetch(subUrl, { signal: AbortSignal.timeout(15000), headers });
    if (currentRes.status === 404) return clearFlags();
    if (!currentRes.ok) return; // flag fica; reconciliação retenta
    current = await currentRes.json();
  } catch {
    return;
  }
  if (![userId, `${userId}|PLUS`].includes(current.externalReference)) return clearFlags();
  if (current.status !== "ACTIVE" || current.deleted) return clearFlags();

  const isCard = current.billingType === "CREDIT_CARD";
  const fromListValue = parseFeeValue(user.plusUpgradeFromListValue) ?? STANDARD_MONTHLY_PRICE;
  const fullTargetValue = revert
    ? roundMoney(fromListValue - (isCard ? CREDIT_CARD_DISCOUNT : 0))
    : plusMonthlyValue(current.billingType);
  // Desconto de indicação aplicado neste ciclo sobrevive ao PUT do upgrade.
  const targetValue = await adjustedRecurringValue(db, userId, fullTargetValue);
  const targetReference = revert ? userId : `${userId}|PLUS`;
  if (current.value === targetValue && current.externalReference === targetReference) {
    return clearFlags();
  }
  try {
    const putRes = await fetch(subUrl, {
      signal: AbortSignal.timeout(15000), method: "PUT", headers,
      body: JSON.stringify({
        value: targetValue,
        externalReference: targetReference,
        billingType: current.billingType,
        updatePendingPayments: true,
        description: revert
          ? `Play Infinity Premium (R$ ${targetValue.toFixed(2).replace(".", ",")})`
          : `Play Infinity Plus${isCard ? " (Cartão - Desconto Fidelidade)" : ""} (R$ ${targetValue.toFixed(2).replace(".", ",")})`,
        // Cartão informado no upgrade síncrono também atualiza o meio da
        // recorrência; via webhook/reconciliação o cartão em arquivo fica.
        ...(!revert && cardData && isCard
          ? { creditCard: cardData.creditCard, creditCardHolderInfo: cardData.creditCardHolderInfo }
          : {}),
      }),
    });
    if (putRes.ok) await clearFlags();
  } catch {
    // Flag permanece; reconciliação retenta sem cobrar de novo.
  }
}

/**
 * Eventos não-pagos da cobrança de diferença: vencida/excluída limpa o
 * pendente sem tocar na base; estorno/chargeback DEPOIS de ativado remove
 * o Plus e agenda a descida da recorrência — base vigente e vencimento
 * intactos. Se já houve renovação Plus cheia depois, o Plus fica.
 */
export async function handlePlusUpgradeNonPaidEvent(
  db: any,
  userRef: any,
  paymentId: string,
  event: string,
  currentStatus: string
): Promise<void> {
  const paymentRef = userRef.collection("asaasPayments").doc(paymentId);
  await db.runTransaction(async (transaction: any) => {
    const [userSnap, processedSnap] = await Promise.all([
      transaction.get(userRef), transaction.get(paymentRef),
    ]);
    const user = userSnap.data() || {};
    const processed = processedSnap.data() || {};
    const pendingMatches = user.plusUpgradePending?.paymentId === paymentId;
    if (event === "PAYMENT_OVERDUE") {
      // Pix vencido ainda pode ser pago tardiamente: não revoga a
      // cobrança nem apaga o pendente — a próxima tentativa precisa
      // saber qual cobrança excluir antes de criar outra (senão o
      // cliente poderia pagar duas diferenças).
      if (pendingMatches) {
        transaction.set(userRef, {
          plusUpgradePending: { ...user.plusUpgradePending, status: "OVERDUE" },
        }, { merge: true });
      }
      transaction.set(paymentRef, { kind: "plus_upgrade", status: currentStatus }, { merge: true });
      return;
    }
    // DELETED / REFUNDED / CHARGEBACK: confirmação atrasada nunca reativa.
    transaction.set(paymentRef, {
      kind: "plus_upgrade", revoked: true, status: currentStatus,
    }, { merge: true });
    const updates: any = {};
    if (pendingMatches) updates.plusUpgradePending = null;
    const isAppliedUpgrade = user.plusUpgradePaymentId === paymentId && user.plano === "plus";
    const renewalAfterUpgrade = !!user.asaasPaymentDate && !!user.plusUpgradePaidAt
      && new Date(user.asaasPaymentDate).getTime() > new Date(user.plusUpgradePaidAt).getTime();
    if (isAppliedUpgrade && event !== "PAYMENT_DELETED" && !renewalAfterUpgrade) {
      const fromListValue = parseFeeValue(user.plusUpgradeFromListValue) ?? STANDARD_MONTHLY_PRICE;
      const prevHistory: any[] = Array.isArray(user.subscriptionHistory) ? [...user.subscriptionHistory] : [];
      const entryId = `asaas_plus_upgrade_revoke_${paymentId}`;
      if (!prevHistory.some((e: any) => e && e.id === entryId)) {
        const nowIso = new Date().toISOString();
        prevHistory.push({
          id: entryId,
          type: "revoked",
          origin: "app",
          paymentMethod: "Estorno/Cancelamento (Asaas)",
          date: nowIso,
          monthKey: `${new Date(nowIso).getUTCFullYear()}-${String(new Date(nowIso).getUTCMonth() + 1).padStart(2, "0")}`,
          note: `Diferença do upgrade Plus estornada (${event}); Plus removido, plano base e vencimento mantidos`,
        });
      }
      updates.plano = "standard";
      updates.valorMensalidade = fromListValue;
      updates.valor = fromListValue.toFixed(2).replace(".", ",");
      updates.plusUpgradeSyncPending = false;
      updates.plusUpgradeRevertPending = !!user.subscriptionId && !user.subscriptionCancelledAt;
      updates.subscriptionHistory = prevHistory;
    }
    if (Object.keys(updates).length > 0) {
      transaction.set(userRef, updates, { merge: true });
    }
    void processed;
  });
}

async function fetchPixQrCode(paymentId: string): Promise<any> {
  try {
    const qrRes = await fetch(
      `${getAsaasBaseUrl()}/payments/${encodeURIComponent(paymentId)}/pixQrCode`,
      { signal: AbortSignal.timeout(15000), headers: getAsaasHeaders() }
    );
    const qrData = await qrRes.json().catch(() => null);
    return qrData && qrData.success !== false && qrData.encodedImage ? qrData : null;
  } catch {
    return null;
  }
}

/**
 * Cria (ou reusa) a cobrança avulsa da diferença p/ quem tem período base
 * vigente. Retorna {status, body} no mesmo formato do checkout existente
 * (pixQrCode/pending/paymentConfirmed) p/ a UI reaproveitar o fluxo.
 */
export async function handlePlusUpgradeDifference(args: {
  db: any; userRef: any; userId: string; email: string;
  name: any; cpfCnpj: any; creditCard: any; creditCardHolderInfo: any;
  requestedBillingType: string; remoteIp?: string;
}): Promise<{ status: number; body: any }> {
  const { db, userRef, userId } = args;
  const baseUrl = getAsaasBaseUrl();
  const headers = getAsaasHeaders();
  const userSnap = await userRef.get();
  const user = userSnap.exists ? userSnap.data() : {};
  const expiryIso = user.dataExpiracao || user.expirationDate || null;
  const expiryMs = new Date(expiryIso || 0).getTime();

  // Assinatura recorrente viva define método e valor atual (autoritativo:
  // cobre base/cartão/legado sem depender do doc). Cancelada/manual não
  // tem recorrência: método é o escolhido e o valor vem do doc.
  let activeSub: any = null;
  const subscriptionId = typeof user.subscriptionId === "string" ? user.subscriptionId : "";
  if (subscriptionId && !user.subscriptionCancelledAt) {
    const currentRes = await fetch(`${baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`, {
      signal: AbortSignal.timeout(15000), headers,
    });
    if (currentRes.status !== 404) {
      if (!currentRes.ok) {
        return { status: 503, body: { success: false, error: "Não foi possível verificar a assinatura atual." } };
      }
      const current = await currentRes.json();
      if (![userId, `${userId}|PLUS`].includes(current.externalReference)) {
        return { status: 400, body: { success: false, error: "Assinatura incompatível com o usuário." } };
      }
      if (current.status === "ACTIVE" && !current.deleted) activeSub = current;
    }
  }

  let method: string;
  let fromPaidValue: number;
  let fromListValue: number;
  let targetValue: number;
  if (activeSub) {
    method = activeSub.billingType === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX";
    fromPaidValue = Number(activeSub.value);
    fromListValue = roundMoney(fromPaidValue + (method === "CREDIT_CARD" ? CREDIT_CARD_DISCOUNT : 0));
    targetValue = plusMonthlyValue(activeSub.billingType);
  } else {
    method = args.requestedBillingType === "CREDIT_CARD" ? "CREDIT_CARD" : "PIX";
    fromListValue = parseFeeValue(user.valorMensalidade ?? user.valor) ?? STANDARD_MONTHLY_PRICE;
    fromPaidValue = roundMoney(fromListValue - (method === "CREDIT_CARD" ? CREDIT_CARD_DISCOUNT : 0));
    targetValue = plusMonthlyValue(method);
  }
  const difference = roundMoney(targetValue - fromPaidValue);
  if (!Number.isFinite(difference) || difference <= 0.01 || difference >= PLUS_MONTHLY_PRICE) {
    return {
      status: 409,
      body: {
        success: false,
        error: "Sua assinatura já está no valor do Plus para o próximo ciclo. Se o Plus não estiver ativo, fale com o suporte antes de pagar qualquer diferença.",
      },
    };
  }
  if (activeSub && args.requestedBillingType !== method) {
    return {
      status: 400,
      body: {
        success: false,
        upgradeBillingType: method,
        upgradeDifference: difference,
        error: method === "PIX"
          ? `Seu plano atual é no Pix: a diferença do upgrade é de R$ ${difference.toFixed(2).replace(".", ",")} no Pix, mantendo seu vencimento.`
          : `Seu plano atual é no cartão: a diferença do upgrade é de R$ ${difference.toFixed(2).replace(".", ",")} no cartão, mantendo seu vencimento.`,
      },
    };
  }
  if (method === "CREDIT_CARD" && (!args.creditCard || !args.creditCardHolderInfo)) {
    return { status: 400, body: { success: false, error: "Dados do cartão e do titular são obrigatórios para pagamento via cartão de crédito." } };
  }

  const pendingBody = async (payment: any) => ({
    success: true,
    pending: true,
    paymentConfirmed: false,
    paymentStatus: payment.status || "PENDING",
    paymentId: payment.id,
    invoiceUrl: payment.invoiceUrl || null,
    pixQrCode: method === "PIX" ? await fetchPixQrCode(payment.id) : undefined,
    upgradeDifference: difference,
    upgradeBillingType: method,
    accessUntil: expiryIso,
  });
  const confirmedBody = (payment: any) => ({
    success: true,
    upgraded: true,
    accessActive: true,
    paymentConfirmed: true,
    paymentStatus: payment.status,
    paymentId: payment.id,
    upgradeDifference: difference,
    upgradeBillingType: method,
    accessUntil: expiryIso,
  });

  // Reuso anti-dupla-cobrança: diferença pendente do mesmo ciclo/método/
  // valor é a MESMA cobrança (duplo clique, reabrir o Pix). Vencida ou de
  // outro ciclo é excluída no Asaas antes de criar outra — Pix vencido
  // pago tardiamente + cobrança nova seriam duas diferenças pagas.
  const pending = user.plusUpgradePending;
  if (pending?.paymentId) {
    // Limpeza transacional só se o pendente ainda é ESTA cobrança (outra
    // requisição pode ter criado uma nova no meio tempo — nunca apaga a dela).
    const clearStalePending = async () => {
      try {
        await db.runTransaction(async (transaction: any) => {
          const snap = await transaction.get(userRef);
          if (snap.data()?.plusUpgradePending?.paymentId === pending.paymentId) {
            transaction.set(userRef, { plusUpgradePending: null }, { merge: true });
          }
        });
      } catch { /* próxima tentativa revalida e limpa */ }
    };
    try {
      const payRes = await fetch(`${baseUrl}/payments/${encodeURIComponent(pending.paymentId)}`, {
        signal: AbortSignal.timeout(15000), headers,
      });
      if (payRes.status === 404) {
        // Cobrança não existe mais no Asaas: definitivo. Sem limpar, o
        // claim abaixo via paymentId eterno e devolvia 409 PROCESSING
        // pra sempre (upgrade impossível sem mexer no doc na mão).
        await clearStalePending();
      } else if (!payRes.ok) {
        // 5xx/429 transitório: pendente FICA (a cobrança pode estar viva
        // e pagável — criar outra por cima = dupla diferença).
        return { status: 503, body: { success: false, error: "Não foi possível verificar a cobrança de diferença pendente. Tente novamente." } };
      } else {
        const existing = await payRes.json();
        const definitiveDead = existing.deleted || existing.status === "DELETED"
          || ["REFUNDED", "REFUND_IN_PROGRESS", "CHARGEBACK_REQUESTED", "CHARGEBACK_DISPUTE", "AWAITING_CHARGEBACK_REVERSAL"].includes(existing.status)
          || existing.externalReference !== `${userId}|PLUS_UPGRADE`;
        if (definitiveDead) {
          // Excluída/estornada/referência de outro dono: nunca mais é
          // pagável por este usuário — limpa e segue p/ cobrança nova.
          await clearStalePending();
        } else {
          if (PAID_ASAAS_STATUSES.includes(existing.status)) {
            await applyConfirmedPlusUpgradePayment(db, userRef, existing, existing.status);
            await syncPlusUpgradeBillingState(db, userRef, userId,
              method === "CREDIT_CARD" ? { creditCard: args.creditCard, creditCardHolderInfo: args.creditCardHolderInfo } : undefined);
            return { status: 200, body: confirmedBody(existing) };
          }
          const sameCharge = pending.amount === difference
            && pending.billingType === method
            && new Date(pending.cycleExpiry || 0).getTime() === expiryMs;
          if (sameCharge && ["PENDING", "AWAITING_RISK_ANALYSIS"].includes(existing.status)) {
            return { status: 200, body: await pendingBody(existing) };
          }
          const deleteRes = await fetch(`${baseUrl}/payments/${encodeURIComponent(pending.paymentId)}`, {
            signal: AbortSignal.timeout(15000), method: "DELETE", headers,
          });
          if (!deleteRes.ok) {
            // Não conseguiu excluir: nunca cria uma segunda por cima.
            if (sameCharge) return { status: 200, body: await pendingBody(existing) };
            return {
              status: 409,
              body: { success: false, error: "Já existe uma cobrança de diferença pendente que não pôde ser substituída. Aguarde ela vencer ou fale com o suporte." },
            };
          }
          await userRef.set({ plusUpgradePending: null }, { merge: true }).catch(() => {});
        }
      }
    } catch {
      return { status: 503, body: { success: false, error: "Não foi possível verificar a cobrança de diferença pendente. Tente novamente." } };
    }
  }

  // Claim transacional: dois cliques simultâneos (inclusive workers
  // diferentes) geram UMA cobrança; o segundo recebe PROCESSING e, ao
  // tentar de novo, reusa a pendente acima.
  const claimId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const claimState: "claimed" | "busy" | "alreadyPlus" = await db.runTransaction(async (transaction: any) => {
    const snap = await transaction.get(userRef);
    const current = snap.data() || {};
    if (current.plano === "plus") return "alreadyPlus";
    const currentPending = current.plusUpgradePending;
    const claimAgeMs = Date.now() - new Date(currentPending?.createdAt || 0).getTime();
    if (currentPending && currentPending.claimId !== claimId
      && (currentPending.paymentId || claimAgeMs < 90 * 1000)) {
      return "busy";
    }
    transaction.set(userRef, {
      plusUpgradePending: {
        status: "CREATING", claimId, amount: difference, billingType: method,
        cycleExpiry: expiryIso, createdAt: new Date().toISOString(),
      },
    }, { merge: true });
    return "claimed";
  });
  if (claimState === "alreadyPlus") {
    return { status: 200, body: { success: true, alreadyActive: true, accessActive: true, paymentConfirmed: false, paymentStatus: "NEXT_CYCLE", accessUntil: expiryIso } };
  }
  if (claimState === "busy") {
    return {
      status: 409,
      body: { success: false, paymentConfirmed: false, paymentStatus: "PROCESSING", error: "A cobrança da diferença já está sendo gerada. Aguarde alguns segundos e tente novamente — você não será cobrado duas vezes." },
    };
  }
  const clearClaim = async () => {
    try {
      await db.runTransaction(async (transaction: any) => {
        const snap = await transaction.get(userRef);
        if (snap.data()?.plusUpgradePending?.claimId === claimId) {
          transaction.set(userRef, { plusUpgradePending: null }, { merge: true });
        }
      });
    } catch { /* claim expira sozinho em 90s */ }
  };

  let customerId: string;
  try {
    customerId = await resolveAsaasCustomer(args.email, args.name, args.cpfCnpj);
  } catch (err: any) {
    await clearClaim();
    return { status: 502, body: { success: false, error: err.message || "Falha ao resolver o cliente no Asaas." } };
  }

  // Vencimento da diferença: amanhã, sem passar do fim do ciclo vigente
  // (pagar depois do vencimento não compraria Plus de ciclo encerrado).
  const due = new Date(Math.min(Date.now() + 24 * 3600 * 1000, expiryMs));
  if (due.getTime() < Date.now()) due.setTime(Date.now());
  const paymentPayload: any = {
    customer: customerId,
    billingType: method,
    value: difference,
    dueDate: due.toISOString().split("T")[0],
    description: `Play Infinity Plus — diferença do upgrade no meio do ciclo (R$ ${difference.toFixed(2).replace(".", ",")})`,
    externalReference: `${userId}|PLUS_UPGRADE`,
  };
  if (method === "CREDIT_CARD") {
    paymentPayload.creditCard = args.creditCard;
    paymentPayload.creditCardHolderInfo = args.creditCardHolderInfo;
    if (args.remoteIp) paymentPayload.remoteIp = args.remoteIp;
  }

  let payment: any;
  try {
    const payRes = await fetch(`${baseUrl}/payments`, {
      signal: AbortSignal.timeout(60000), method: "POST", headers,
      body: JSON.stringify(paymentPayload),
    });
    payment = await payRes.json().catch(() => null);
    if (!payRes.ok || !payment?.id) {
      await clearClaim();
      if (method === "CREDIT_CARD") {
        return {
          status: 402,
          body: { success: false, paymentConfirmed: false, paymentStatus: "REFUSED", error: "O cartão foi recusado e nenhuma cobrança foi confirmada. Seu plano atual continua ativo — confira os dados ou use outro cartão." },
        };
      }
      return { status: 502, body: { success: false, error: payment?.errors?.[0]?.description || "Falha ao gerar a cobrança da diferença." } };
    }
  } catch {
    // Timeout/rede: a cobrança PODE ter sido criada/capturada. O claim
    // segura nova tentativa por 90s e webhook/reconciliação ativam se
    // confirmou — nunca anuncia recusa nem cobra de novo às cegas.
    return {
      status: 503,
      body: { success: false, paymentConfirmed: false, paymentStatus: "UNKNOWN", error: "Não foi possível confirmar a cobrança da diferença agora. Aguarde um instante e verifique — não é necessário pagar outra vez." },
    };
  }

  // Expectativa p/ validação do webhook + pendente p/ reuso. Falha aqui
  // não perde o pagamento: o webhook valida pela diferença calculada.
  try {
    await userRef.collection("asaasPayments").doc(payment.id).set({
      kind: "plus_upgrade", status: payment.status || "PENDING",
      expectedAmount: difference, fromListValue, targetValue,
      billingType: method, cycleExpiry: expiryIso,
      subscriptionId: activeSub?.id || null,
    }, { merge: true });
    await userRef.set({
      plusUpgradePending: {
        paymentId: payment.id, amount: difference, billingType: method,
        cycleExpiry: expiryIso, createdAt: new Date().toISOString(),
      },
    }, { merge: true });
  } catch (persistErr) {
    console.warn("[Asaas] Falha ao persistir cobrança de diferença:", persistErr);
  }

  if (PAID_ASAAS_STATUSES.includes(payment.status)) {
    await applyConfirmedPlusUpgradePayment(db, userRef, payment, payment.status);
    await syncPlusUpgradeBillingState(db, userRef, userId,
      method === "CREDIT_CARD" ? { creditCard: args.creditCard, creditCardHolderInfo: args.creditCardHolderInfo } : undefined);
    return { status: 200, body: confirmedBody(payment) };
  }
  if (payment.status === "AWAITING_RISK_ANALYSIS") {
    return { status: 200, body: await pendingBody(payment) };
  }
  if (method === "CREDIT_CARD") {
    // Cartão não confirmado na criação = recusa: exclui a cobrança e
    // limpa o pendente; base e recorrência ficam exatamente como estavam.
    await fetch(`${baseUrl}/payments/${encodeURIComponent(payment.id)}`, {
      signal: AbortSignal.timeout(15000), method: "DELETE", headers,
    }).catch(() => null);
    await userRef.set({ plusUpgradePending: null }, { merge: true }).catch(() => {});
    return {
      status: 402,
      body: { success: false, paymentConfirmed: false, paymentStatus: payment.status || "REFUSED", error: "O cartão foi recusado e nenhuma cobrança foi confirmada. Seu plano atual continua ativo — confira os dados ou use outro cartão." },
    };
  }
  return { status: 200, body: await pendingBody(payment) };
}

const paymentActionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  // Suíte local martela os 3 endpoints do mesmo IP em <1min; produção
  // fixa NODE_ENV=production, então o teto vale onde importa.
  skip: () => process.env.NODE_ENV === "test",
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Muitas tentativas. Aguarde um instante." },
});


// Criar Assinatura e retornar link de pagamento (Seguro: Preço e userId definidos exclusivamente pelo servidor)
// paymentActionLimiter como nos irmãos reconcile/cancel: sem ele, o
// endpoint que cria cliente/assinatura/cobrança no Asaas era o único
// de pagamento sem teto por IP (spam de assinaturas/cobranças).
// Retry da sincronização do desconto de indicação na entrada do app:
// aplica crédito pendente / restaura valor cheio se um PUT anterior falhou.
// Resolução do indicador no SERVIDOR (Admin SDK): as regras do
// Firestore só deixam ler o próprio doc, então a busca do cliente em
// usuarios de terceiros sempre tomava permission-denied e nenhuma
// indicação de cliente comum vinculava linhagem. Retorna só o mínimo
// público da linhagem — nunca e-mail nem dado do indicador.
router.post("/api/referral/resolve", paymentActionLimiter, async (req, res) => {
  // Chamadas Asaas sequenciais de até 15s cada podem passar do
  // socket global de 30s na VPS saturada. Sem restore manual.
  req.socket?.setTimeout(90_000);
  try {
    const authenticated = await authenticatePaymentUser(req);
    if (!authenticated) {
      return res.status(401).json({ success: false, error: "Acesso não autorizado: Você precisa estar logado." });
    }
    const db = getAdminDb();
    if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
    const rawCode = typeof req.body?.code === "string" ? req.body.code.trim() : "";
    const code = rawCode.toLowerCase();
    if (!rawCode || rawCode.length > 128) return res.json({ success: true, referrer: null });
    const pick = (snap: any) => {
      if (!snap?.exists) return null;
      const d = snap.data() || {};
      return {
        id: snap.id,
        name: String(d.nome || d.name || d.displayName || "Amigo").slice(0, 120),
        referralCode: typeof d.referralCode === "string" ? d.referralCode : code,
        rootReferrer: typeof d.rootReferrer === "string" ? d.rootReferrer : null,
        rootReferrerName: typeof d.rootReferrerName === "string" ? d.rootReferrerName.slice(0, 120) : null,
        referralLevel: typeof d.referralLevel === "number" ? d.referralLevel : 0,
        referralChain: Array.isArray(d.referralChain)
          ? d.referralChain.filter((x: any) => typeof x === "string").slice(0, 100)
          : [],
      };
    };
    let referrer: any = null;
    for (const coll of ["usuarios", "users"]) {
      const byCode = await db.collection(coll).where("referralCode", "==", code).limit(1).get();
      if (!byCode.empty) { referrer = pick(byCode.docs[0]); break; }
    }
    if (!referrer && code.includes("@")) {
      // Contas antigas podem ter e-mail gravado com maiúsculas:
      // tenta normalizado e como veio.
      for (const emailVariant of code === rawCode ? [code] : [code, rawCode]) {
        for (const coll of ["usuarios", "users"]) {
          const byEmail = await db.collection(coll).where("email", "==", emailVariant).limit(1).get();
          if (!byEmail.empty) { referrer = pick(byEmail.docs[0]); break; }
        }
        if (referrer) break;
      }
    }
    if (!referrer) {
      for (const coll of ["usuarios", "users"]) {
        // UID do Firebase Auth é case-sensitive: usa como veio.
        const byId = await db.collection(coll).doc(rawCode).get();
        if (byId.exists) { referrer = pick(byId); break; }
      }
    }
    if (referrer && referrer.id === authenticated.userId) referrer = null;
    return res.json({ success: true, referrer });
  } catch (err: any) {
    console.error("[ReferralResolve] Erro ao resolver indicador:", err);
    return res.status(500).json({ success: false, error: "Não foi possível resolver a indicação agora." });
  }
});

router.post("/api/referral/sync", paymentActionLimiter, async (req, res) => {
  // Chamadas Asaas sequenciais de até 15s cada podem passar do
  // socket global de 30s na VPS saturada. Sem restore manual.
  req.socket?.setTimeout(90_000);
  try {
    const authenticated = await authenticatePaymentUser(req);
    if (!authenticated) {
      return res.status(401).json({ success: false, error: "Acesso não autorizado: Você precisa estar logado." });
    }
    const db = getAdminDb();
    if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
    await syncReferralDiscountBilling(db, authenticated.userId).catch(() => {});
    const summary = await refreshReferralDiscountSummary(db, authenticated.userId).catch(() => null);
    // Contador da rede no servidor: query do cliente em usuarios de
    // terceiros é negada pelas regras (contador ficava 0 p/ comum).
    let referredFriendsCount: number | null = null;
    try {
      const [a, b] = await Promise.all([
        db.collection("usuarios").where("rootReferrer", "==", authenticated.userId).count().get(),
        db.collection("users").where("rootReferrer", "==", authenticated.userId).count().get(),
      ]);
      referredFriendsCount = Number(a.data().count || 0) + Number(b.data().count || 0);
    } catch { referredFriendsCount = null; }
    return res.json({ success: true, summary, referredFriendsCount });
  } catch (err: any) {
    console.error("[ReferralDiscount] Erro na sincronização:", err);
    return res.status(500).json({ success: false, error: "Não foi possível sincronizar o desconto agora." });
  }
});

router.post("/api/create-subscription", paymentActionLimiter, async (req, res) => {
  // Chamadas Asaas sequenciais de até 15s cada (cliente, assinatura,
  // cobranças, QR Pix) e captura no cartão até 60s: a espera
  // desenhada passa do socket global de 30s, que resetava a
  // conexão no meio do pagamento (QR nunca chegava; no cartão a
  // resposta honesta nem saía). Socket com folga, sem restore
  // manual (Node restaura sozinho no keep-alive).
  req.socket?.setTimeout(180_000);
  try {
    // 1. Autenticação mandatória: extrai e valida o token do usuário
    const authenticated = await authenticatePaymentUser(req);
    const userId = authenticated?.userId || "";
    const userEmail = authenticated?.userEmail || "";

    // Se não autenticou via token válido, bloqueia imediatamente
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: "Acesso não autorizado: Você precisa estar logado com sua conta para assinar."
      });
    }

    // E-mail da cobrança é SÓ o da conta autenticada (claim do token
    // verificado). O e-mail do body é editável no checkout: aceitá-lo —
    // inclusive como fallback sem claim — permitia criar/pendurar a
    // assinatura no cliente Asaas de outra pessoa (a busca de cliente é
    // por e-mail) e mandar a fatura p/ endereço alheio. Conta sem e-mail
    // no token (anônima/telefone) não emite cobrança até ter e-mail.
    const email = userEmail;
    const { name, cpfCnpj, creditCard, creditCardHolderInfo, billingType = "UNDEFINED" } = req.body;
    if (!email) return res.status(400).json({ success: false, error: "Sua conta não tem um e-mail verificado para emissão da cobrança. Entre novamente com sua conta de e-mail e tente de novo." });
    if (!["PIX", "CREDIT_CARD", "UNDEFINED"].includes(billingType)) {
      return res.status(400).json({ success: false, error: "Forma de pagamento inválida." });
    }

    const baseUrl = getAsaasBaseUrl();
    const headers = getAsaasHeaders();

    // 3. O SERVIDOR define o valor do plano e externalReference (IGNORA req.body.value e req.body.externalReference)
    const requestedPlan = typeof req.body.plan === "string" ? req.body.plan.toLowerCase().trim() : "standard";
    if (!["standard", "plus"].includes(requestedPlan)) {
      return res.status(400).json({ success: false, error: "Plano inválido." });
    }
    const isPlusPlan = requestedPlan === "plus";
    let basePrice = isPlusPlan ? PLUS_MONTHLY_PRICE : STANDARD_MONTHLY_PRICE;
    const externalReference = isPlusPlan ? `${userId}|PLUS` : userId;

    // A assinatura mensal sempre cobra o plano completo. Valores arbitrários e
    // datas de cadastro fornecidas pelo cliente não concedem descontos.
    let existingSubscriptionId = "";
    let currentExpiryMs = 0;
    let hadCancellation = false;
    let currentUserData: any = null;
    // Ref ÚNICA da requisição (usuarios, ou users legado): leitura e
    // TODAS as escritas abaixo usam ela. Escrever direto em
    // usuarios/{uid} p/ conta legada criava doc parcial que sombreava
    // o doc users/{uid} (perfil/histórico somem p/ o cliente).
    let resolvedUserRef: any = null;
    try {
      const db = getAdminDb();
      if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
      resolvedUserRef = await resolveUserRef(db, userId);
      const userSnap = await resolvedUserRef.get();
      const userData = userSnap.exists ? userSnap.data() : null;
      currentUserData = userData;
      existingSubscriptionId = typeof userData?.subscriptionId === "string" ? userData.subscriptionId : "";
      hadCancellation = !!userData?.subscriptionCancelledAt;
      const expMs = new Date(userData?.dataExpiracao || userData?.expirationDate || 0).getTime();
      currentExpiryMs = Number.isFinite(expMs) ? expMs : 0;
      const rawValue = userData?.valorMensalidade ?? userData?.valor ?? userData?.monthlyFee;
      // Tarifa legada explícita, protegida pelas regras do Firestore.
      if (!isPlusPlan && (rawValue === 9.90 || rawValue === "9,90" || rawValue === "9.90")) basePrice = 9.90;
    } catch (error) {
      return res.status(503).json({ success: false, error: "Não foi possível consultar a assinatura atual." });
    }

    // Vitalício já tem tudo (inclusive download/telas do Plus): nada a
    // cobrar e nenhuma recorrência a criar/subir.
    if (isPlusPlan && isVitalicioData(currentUserData)) {
      return res.json({
        success: true, alreadyActive: true, accessActive: true,
        paymentConfirmed: false, paymentStatus: "NEXT_CYCLE",
      });
    }

    // Upgrade Plus no meio do ciclo: período base vigente e ainda não é
    // Plus → cobra SÓ a diferença (R$ 4,01 base novo / R$ 4 base antigo / R$ 7,10 legado), Plus só
    // após confirmar, vencimento intacto. Sem período vigente segue o
    // fluxo normal abaixo (assinatura Plus cheia). Quem já é Plus com
    // downgrade agendado também segue abaixo: o PUT de volta não cobra
    // nada agora porque o ciclo Plus já foi pago.
    const hasActivePeriod = currentExpiryMs > Date.now()
      && (currentUserData?.assinatura === "ATIVA" || currentUserData?.subscription === "ACTIVE");
    if (isPlusPlan && hasActivePeriod && currentUserData?.plano !== "plus") {
      const db = getAdminDb();
      if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
      const userRef = await resolveUserRef(db, userId);
      const result = await handlePlusUpgradeDifference({
        db, userRef, userId, email, name, cpfCnpj,
        creditCard, creditCardHolderInfo,
        requestedBillingType: billingType,
        remoteIp: req.ip || undefined,
      });
      return res.status(result.status).json(result.body);
    }

    // Desconto fidelidade de R$ 1,00 exclusivo para assinatura recorrente no Cartão de Crédito
    const isCreditCard = billingType === "CREDIT_CARD";
    const appliedDiscount = isCreditCard ? CREDIT_CARD_DISCOUNT : 0;
    // Desconto de indicação (R$ 2 em uma mensalidade): crédito pendente ou
    // já aplicado entra neste checkout; o mês seguinte volta ao cheio no
    // pagamento desta fatura (markReferralDiscountUsedOnPayment).
    const referralDb = getAdminDb();
    const referralCredit = referralDb
      ? await peekReferralDiscountForCheckout(referralDb, userId, currentUserData).catch(() => null)
      : null;
    const fullPrice = Number(Math.max(1, basePrice - appliedDiscount).toFixed(2));
    const finalPrice = referralCredit
      ? computeDiscountedValue(fullPrice).discountedValue
      : fullPrice;
    const description = `Play Infinity ${isPlusPlan ? "Plus" : "Premium"}${isCreditCard ? " (Cartão - Desconto Fidelidade)" : ""}${referralCredit ? " (Desconto de Indicação)" : ""} (R$ ${finalPrice.toFixed(2).replace('.', ',')})`;

    // 2. Busca ou cria cliente no Asaas
    const customerId = await resolveAsaasCustomer(email, name, cpfCnpj);

    // 4. Cria Assinatura no Asaas com os dados blindados
    const nextDueDate = new Date();
    // Vence amanhã para evitar bloqueios de compensação no dia atual.
    // Isso NÃO abre mais janela de paywall: no crédito do pagamento o
    // acesso ancora neste vencimento (dueDate+1mês+1 dia de graça em
    // applyConfirmedAsaasPayment), alinhado à próxima fatura.
    nextDueDate.setDate(nextDueDate.getDate() + 1);

    const subPayload: any = {
      customer: customerId,
      billingType, // "CREDIT_CARD" ou "UNDEFINED"
      value: finalPrice,
      nextDueDate: nextDueDate.toISOString().split('T')[0],
      cycle: "MONTHLY",
      description,
      externalReference // MANDATÓRIO: Definido pelo servidor a partir do UID autenticado!
    };

    if (isCreditCard) {
      if (!creditCard || !creditCardHolderInfo) {
        throw new Error("Dados do cartão e do titular são obrigatórios para pagamento via cartão de crédito.");
      }
      subPayload.creditCard = creditCard;
      subPayload.creditCardHolderInfo = creditCardHolderInfo;
      
      // No cartão, o pagamento inicial pode ser debitado na hora (hoje)
      delete subPayload.nextDueDate;
    }

    // Assinatura existente ACTIVE nunca ganha uma segunda recorrência
    // paralela (cobrança dupla todo mês):
    //  - mesmo plano: reusa a assinatura e devolve a cobrança pendente
    //    (duplo clique/retry/reabrir o PIX não cria assinatura nova);
    //  - plano diferente (upgrade Plus OU downgrade p/ base): PUT na
    //    mesma assinatura, atualizando valor e cobrança pendente.
    let subscriptionUrl = `${baseUrl}/subscriptions`;
    let subscriptionMethod = "POST";
    let reusedSubscription = false;
    let upgradedToPlus = false;
    if (existingSubscriptionId) {
      const currentRes = await fetch(`${subscriptionUrl}/${encodeURIComponent(existingSubscriptionId)}`, {
        signal: AbortSignal.timeout(15000), headers
      });
      // 404 = assinatura apagada no Asaas (cancelamento): não há
      // recorrência p/ reusar nem p/ duplicar — cria uma nova abaixo.
      // Status != ACTIVE/deleted também cai na criação nova.
      if (currentRes.status !== 404) {
        if (!currentRes.ok) throw new Error("Não foi possível verificar a assinatura atual.");
        const current = await currentRes.json();
        if (![userId, `${userId}|PLUS`].includes(current.externalReference)) {
          return res.status(400).json({ success: false, error: "Assinatura incompatível com o usuário." });
        }
        if (current.status === "ACTIVE" && !current.deleted) {
        // Cartão nunca reusa: reenviar o checkout é como o cliente troca
        // o cartão (vencido/recusado) — PUT atualiza o meio de pagamento.
        if (!isCreditCard && current.externalReference === externalReference && current.value === finalPrice && current.billingType === billingType) {
          reusedSubscription = true;
        } else {
          subscriptionUrl += `/${encodeURIComponent(existingSubscriptionId)}`;
          subscriptionMethod = "PUT";
          delete subPayload.nextDueDate;
          delete subPayload.customer;
          subPayload.updatePendingPayments = true;
          upgradedToPlus = isPlusPlan && current.externalReference === userId;
        }
        }
      }
    }
    let subData: any = { id: existingSubscriptionId };
    if (!reusedSubscription) {
      const subRes = await fetch(subscriptionUrl, {
        signal: AbortSignal.timeout(15000), method: subscriptionMethod,
        headers, body: JSON.stringify(subPayload)
      });
      subData = await subRes.json();
      if (!subRes.ok || subData.errors) {
        // Cartão recusado/inválido na criação/validação: resposta
        // honesta e genérica (detalhe interno do emissor não vai p/
        // o cliente). Nenhuma assinatura nova foi criada nesse caso;
        // no PUT a existente segue intacta p/ retry sem duplicar.
        if (isCreditCard) {
          return res.status(402).json({
            success: false,
            paymentConfirmed: false,
            paymentStatus: "REFUSED",
            error: "Não foi possível confirmar o cartão. Confira os dados ou use outro cartão ou Pix — nenhuma cobrança foi confirmada.",
          });
        }
        throw new Error(subData.errors?.[0]?.description || "Falha ao salvar assinatura no Asaas.");
      }
      // Persiste o vínculo já na criação (sem ativar nada): sem isso, quem
      // gerava o PIX e fechava o modal criava uma assinatura órfã nova a
      // cada tentativa, pois subscriptionId só era gravado no webhook pago.
      // Meio de ciclo NÃO concede Plus grátis aqui: quem tem período base
      // vigente cai no branch da diferença acima (Plus só após pagar os
      // R$ 4/R$ 7,10). Este PUT sem cobrança nova só resta p/ quem JÁ é
      // Plus neste ciclo e tinha downgrade agendado — ciclo Plus já pago,
      // só a recorrência volta ao valor Plus p/ o próximo vencimento.
      const grantPlusNow = upgradedToPlus && currentExpiryMs > Date.now()
        && currentUserData?.plano === "plus";
      try {
        const db = getAdminDb();
        const userRef = resolvedUserRef || (db ? await resolveUserRef(db, userId) : null);
        await userRef?.set({
          subscriptionId: subData.id,
          // Assinatura nova/atualizada = renovação ativa de novo: a marca
          // de cancelamento anterior não pode seguir dizendo o contrário.
          subscriptionCancelledAt: null,
          subscriptionCancelAtPeriodEnd: false,
          cancelledSubscriptionId: null,
          ...(grantPlusNow ? { plano: "plus", valorMensalidade: 17.00, valor: "17,00" } : {}),
        }, { merge: true });
      } catch (persistErr) {
        console.warn("[Asaas] Falha ao persistir subscriptionId:", persistErr);
      }
      if (referralCredit && referralDb && subData.id) {
        await attachReferralDiscountToSubscription(
          referralDb, userId, referralCredit.id, subData.id,
          fullPrice, finalPrice, billingType, isPlusPlan ? "plus" : "standard"
        ).catch(() => {});
      }
      if (grantPlusNow) {
        // Plus já pago neste ciclo (downgrade desfeito); a cobrança no
        // valor Plus só ocorre no próximo vencimento.
        return res.json({
          success: true, subscriptionId: subData.id, upgraded: true,
          accessActive: true, paymentConfirmed: false, paymentStatus: "NEXT_CYCLE",
        });
      }
    } else if (hadCancellation) {
      try {
        const db = getAdminDb();
        const userRef = resolvedUserRef || (db ? await resolveUserRef(db, userId) : null);
        await userRef?.set({
          subscriptionCancelledAt: null,
          subscriptionCancelAtPeriodEnd: false,
          cancelledSubscriptionId: null,
        }, { merge: true });
      } catch (persistErr) {
        console.warn("[Asaas] Falha ao limpar marca de cancelamento:", persistErr);
      }
    }

    if (reusedSubscription && referralCredit && referralDb && subData.id) {
      await attachReferralDiscountToSubscription(
        referralDb, userId, referralCredit.id, subData.id,
        fullPrice, finalPrice, billingType, isPlusPlan ? "plus" : "standard"
      ).catch(() => {});
    }

    // 3. Cartão: criar/atualizar a assinatura NÃO é pagamento
    // confirmado (validação do cartão, análise de risco, captura
    // recusada ou cobrança só no vencimento deixavam o cliente sem
    // acesso vendo "sucesso"). Só anuncia sucesso com a cobrança em
    // CONFIRMED/RECEIVED (creditada aqui pela mesma regra idempotente
    // do webhook) — recusa/pendente volta honesto, sem fechar o
    // paywall como pago. A assinatura já está persistida acima, então
    // retry é PUT na mesma recorrência, nunca órfã/duplicada.
    if (isCreditCard) {
      const ownReferences = [userId, `${userId}|PLUS`];
      let charges: any[] = [];
      try {
        const chargesRes = await fetch(
          `${baseUrl}/payments?subscription=${encodeURIComponent(subData.id)}&limit=100`,
          { signal: AbortSignal.timeout(15000), headers }
        );
        if (!chargesRes.ok) throw new Error("charges lookup failed");
        const chargesData = await chargesRes.json();
        charges = (Array.isArray(chargesData.data) ? chargesData.data : [])
          .filter((p: any) => p && typeof p.id === "string" && !p.deleted
            && (!p.externalReference || ownReferences.includes(p.externalReference))
            && (!p.subscription || p.subscription === subData.id));
      } catch {
        return res.status(503).json({
          success: false, paymentConfirmed: false, paymentStatus: "UNKNOWN",
          subscriptionId: subData.id,
          error: "A assinatura foi registrada, mas não foi possível confirmar a cobrança agora. Aguarde um instante e verifique — não é necessário pagar de novo.",
        });
      }
      const byDueAsc = [...charges].sort((a, b) =>
        String(a.dueDate || "").localeCompare(String(b.dueDate || "")));
      const openCharge = byDueAsc.find((p: any) =>
        ["PENDING", "OVERDUE", "AWAITING_RISK_ANALYSIS"].includes(p.status));
      // Cobrança agora só quando o acesso precisa liberar/empilhar já:
      // período vencido/inexistente, upgrade sem período vigente ou
      // reassinar após cancelamento (novo mês soma ao vigente). Troca
      // de cartão com período pago vigente só atualiza o meio — cobrar
      // a fatura futura agora anteciparia um mês sem o cliente pedir.
      const needsChargeNow = currentExpiryMs <= Date.now() || hadCancellation;

      const creditAndConfirm = async (charge: any) => {
        const db = getAdminDb();
        if (!db) return null;
        const userRef = await resolveUserRef(db, userId);
        await applyConfirmedAsaasPayment(
          db, userRef, charge,
          charge.externalReference === `${userId}|PLUS` || (!charge.externalReference && isPlusPlan),
          charge.status
        );
        const snap = await userRef.get();
        const data = snap.exists ? snap.data() : null;
        const expMs = new Date(data?.dataExpiracao || 0).getTime();
        const planOk = !isPlusPlan || data?.plano === "plus";
        return Number.isFinite(expMs) && expMs > Date.now() && planOk
          ? { accessUntil: data.dataExpiracao }
          : null;
      };

      if (needsChargeNow) {
        // Webhook perdido de cobrança já paga: credita a mais recente
        // (idempotente) antes de cobrar qualquer coisa de novo.
        const paidCharges = byDueAsc.filter((p: any) => PAID_ASAAS_STATUSES.includes(p.status));
        const latestPaid = paidCharges[paidCharges.length - 1];
        if (latestPaid) {
          const confirmed = await creditAndConfirm(latestPaid);
          if (confirmed) {
            return res.json({
              success: true, subscriptionId: subData.id,
              paymentConfirmed: true, paymentStatus: latestPaid.status,
              paymentId: latestPaid.id, accessUntil: confirmed.accessUntil,
            });
          }
        }
        if (openCharge?.status === "AWAITING_RISK_ANALYSIS") {
          return res.json({
            success: true, subscriptionId: subData.id, pending: true,
            paymentConfirmed: false, paymentStatus: openCharge.status,
            paymentId: openCharge.id,
          });
        }
        if (openCharge) {
          // Cobra a fatura EXISTENTE com o cartão informado (mesmo
          // paymentId: não cria segunda cobrança). Cobre a 1ª fatura
          // ainda PENDING, a troca Pix→cartão (PUT não captura a
          // pendente) e o retry após recusa com outro cartão.
          let payData: any = null;
          let payOk = false;
          let payTransportError = false;
          try {
            const payRes = await fetch(
              `${baseUrl}/payments/${encodeURIComponent(openCharge.id)}/payWithCreditCard`,
              {
                signal: AbortSignal.timeout(60000), method: "POST", headers,
                body: JSON.stringify({
                  creditCard, creditCardHolderInfo,
                  ...(req.ip ? { remoteIp: req.ip } : {}),
                }),
              }
            );
            payOk = payRes.ok;
            payData = await payRes.json().catch(() => null);
          } catch {
            // Timeout/rede: a cobrança PODE ter sido capturada — não
            // é recusa. Webhook/reconciliação credita se confirmou.
            payTransportError = true;
            payData = null;
          }
          if (payTransportError) {
            return res.status(503).json({
              success: false, subscriptionId: subData.id,
              paymentConfirmed: false, paymentStatus: "UNKNOWN",
              error: "Não foi possível confirmar a cobrança agora. Aguarde um instante e verifique seu acesso antes de tentar de novo — não é necessário pagar outra vez.",
            });
          }
          if (payOk && payData && PAID_ASAAS_STATUSES.includes(payData.status)) {
            const charge = {
              ...openCharge, ...payData,
              externalReference: payData.externalReference || openCharge.externalReference || externalReference,
              subscription: payData.subscription || subData.id,
              billingType: "CREDIT_CARD",
            };
            const confirmed = await creditAndConfirm(charge);
            return res.json({
              success: true, subscriptionId: subData.id,
              paymentConfirmed: true, paymentStatus: payData.status,
              paymentId: openCharge.id,
              accessUntil: confirmed?.accessUntil || null,
            });
          }
          if (payData?.status === "AWAITING_RISK_ANALYSIS") {
            return res.json({
              success: true, subscriptionId: subData.id, pending: true,
              paymentConfirmed: false, paymentStatus: payData.status,
              paymentId: openCharge.id,
            });
          }
          return res.status(402).json({
            success: false, subscriptionId: subData.id,
            paymentConfirmed: false,
            paymentStatus: payData?.status || "REFUSED",
            error: "O cartão foi recusado e nenhuma cobrança foi confirmada. Confira os dados, use outro cartão ou pague no Pix.",
          });
        }
        // Assinatura criada mas a 1ª cobrança ainda não apareceu na
        // listagem (geração assíncrona): pendente honesto, o webhook/
        // reconciliação credita quando confirmar.
        return res.json({
          success: true, subscriptionId: subData.id, pending: true,
          paymentConfirmed: false, paymentStatus: "PROCESSING",
        });
      }

      // Período pago vigente: cartão atualizado p/ o próximo ciclo.
      return res.json({
        success: true, subscriptionId: subData.id,
        cardUpdated: true, accessActive: true,
        paymentConfirmed: false,
        paymentStatus: openCharge?.status || "NEXT_CYCLE",
        nextDueDate: openCharge?.dueDate || subData.nextDueDate || null,
      });
    }

    // 4. Processamento adicional baseado no método
    let invoiceUrl;
    let pixQrCode;

    if (billingType !== "CREDIT_CARD") {
      // Só cobrança PENDENTE serve p/ pagar: numa assinatura existente a
      // lista traz pagamentos antigos já pagos, e pegar data[0] devolvia
      // fatura/QR de cobrança paga (upgrade PIX nunca gerava QR pagável).
      const payRes = await fetch(
        `${baseUrl}/payments?subscription=${encodeURIComponent(subData.id)}&status=PENDING&limit=100`,
        { signal: AbortSignal.timeout(15000), headers }
      );
      const payData = await payRes.json();
      const pending = (Array.isArray(payData.data) ? payData.data : [])
        .filter((p: any) => p && (p.status === "PENDING" || p.status === "OVERDUE"))
        .sort((a: any, b: any) => String(a.dueDate || "").localeCompare(String(b.dueDate || "")));
      const firstPayment = pending[0];
      if (!firstPayment) {
        // Reuso/PUT sem cobrança pendente = ciclo já pago; nada a cobrar
        // agora (a recorrência segue no valor atualizado). accessActive
        // só é verdade com período vigente — sem ele, nada foi pago e
        // o cliente não pode ver sucesso (downgrade/PUT sem pendente
        // caía num erro de QR ausente no cliente).
        if (reusedSubscription || subscriptionMethod === "PUT") {
          const accessActive = currentExpiryMs > Date.now();
          return res.json({
            success: true, subscriptionId: subData.id,
            alreadyActive: reusedSubscription && accessActive,
            upgraded: upgradedToPlus && accessActive,
            accessActive, pending: !accessActive,
            paymentConfirmed: false, paymentStatus: "NEXT_CYCLE",
          });
        }
        throw new Error("Cobrança inicial não foi gerada.");
      }

      invoiceUrl = firstPayment.invoiceUrl;

      // Se for PIX explícito, busca a imagem do QR Code e o copia-e-cola
      if (billingType === "PIX") {
        const qrRes = await fetch(`${baseUrl}/payments/${firstPayment.id}/pixQrCode`, { signal: AbortSignal.timeout(15000), headers });
        const qrData = await qrRes.json();
        if (qrData.success !== false) {
          pixQrCode = qrData;
        }
      }
    }

    // QR gerado é cobrança PENDENTE, nunca pagamento confirmado:
    // o acesso só libera no webhook/reconciliação após o Pix cair.
    res.json({
      success: true, invoiceUrl, subscriptionId: subData.id, pixQrCode,
      alreadyActive: false, pending: true,
      paymentConfirmed: false, paymentStatus: "PENDING",
    });
  } catch (err: any) {
    console.error("[Asaas] Erro ao criar assinatura:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Webhook de recebimento de pagamentos com validação estrita (Token + Consulta à API do Asaas)
router.post("/api/webhook/asaas", async (req, res) => {
  // Chamadas Asaas sequenciais de até 15s cada podem passar do
  // socket global de 30s na VPS saturada. Sem restore manual.
  req.socket?.setTimeout(90_000);
  try {
    const configuredToken = (process.env.ASAAS_WEBHOOK_TOKEN || "").trim();
    const receivedToken = (req.header("asaas-access-token") || "").trim();

    // 1. Validação do Token de Acesso do Webhook com comparação em tempo constante.
    // Produção sem token configurado NÃO processa (503 p/ o Asaas
    // retentar e a reconciliação cobrir): antes caía p/ "só conferir
    // na API", que prova a cobrança mas não prova quem chamou — um
    // terceiro podia disparar eventos (ex.: estorno/overdue) à vontade.
    if (!configuredToken && process.env.NODE_ENV === "production") {
      console.error("[Webhook Asaas] ASAAS_WEBHOOK_TOKEN não configurado em produção — webhook recusado (503).");
      return res.status(503).json({ success: false, error: "Webhook indisponível: token não configurado." });
    }
    if (configuredToken) {
      if (!receivedToken || !timingSafeCompare(receivedToken, configuredToken)) {
        console.warn("[Webhook Asaas] Rejeitado: asaas-access-token ausente ou inválido.");
        return res.status(401).json({ success: false, error: "Acesso não autorizado: Token de webhook inválido." });
      }
    } else {
      console.warn("[Webhook Asaas] ALERTA DE SEGURANÇA: ASAAS_WEBHOOK_TOKEN não configurado no .env! Exigindo verificação estrita via API do Asaas.");
    }

    const { event, payment } = req.body || {};

    if (typeof event !== "string" || !event || !payment || typeof payment !== "object") {
      return res.status(400).json({ success: false, error: "Payload do webhook incompleto ou inválido." });
    }

    // O Asaas envia um 'externalReference' que nós injetamos na assinatura
    if (!payment.externalReference) {
      return res.json({ received: true, ignored: "Sem externalReference" });
    }

    // O estado atual da API é obrigatório, inclusive para eventos autenticados:
    // um webhook legítimo pode chegar atrasado ou fora de ordem.
    if (!process.env.ASAAS_API_KEY) {
      return res.status(503).json({ success: false, error: "Verificação de pagamento indisponível." });
    }
    if (typeof payment.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(payment.id)) {
      return res.status(400).json({ success: false, error: "ID de pagamento inválido." });
    }
    const handledStatuses: Record<string, string[]> = {
      PAYMENT_RECEIVED: ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"],
      PAYMENT_CONFIRMED: ["RECEIVED", "CONFIRMED", "RECEIVED_IN_CASH"],
      PAYMENT_OVERDUE: ["OVERDUE"],
      PAYMENT_REFUNDED: ["REFUNDED"],
      PAYMENT_DELETED: ["DELETED"],
      // Chargeback de cartão: sem tratar, o cliente contestava no banco,
      // recebia o dinheiro de volta e mantinha o Premium até o vencimento.
      PAYMENT_CHARGEBACK_REQUESTED: ["CHARGEBACK_REQUESTED", "CHARGEBACK_DISPUTE"],
      PAYMENT_CHARGEBACK_DISPUTE: ["CHARGEBACK_DISPUTE", "CHARGEBACK_REQUESTED"],
    };
    if (!Object.prototype.hasOwnProperty.call(handledStatuses, event)) {
      return res.json({ received: true, ignored: "Evento não processado" });
    }
    let realPayment: any;
    try {
      const response = await fetch(`${getAsaasBaseUrl()}/payments/${encodeURIComponent(payment.id)}`, {
        signal: AbortSignal.timeout(15000), headers: getAsaasHeaders()
      });
      if (!response.ok) {
        return res.status(503).json({ success: false, error: "Não foi possível verificar a cobrança." });
      }
      realPayment = await response.json();
    } catch (error) {
      return res.status(503).json({ success: false, error: "Falha na verificação de pagamento." });
    }
    if (realPayment.id !== payment.id || realPayment.externalReference !== payment.externalReference) {
      return res.status(400).json({ success: false, error: "Cobrança incompatível com o webhook." });
    }
    const currentStatus = realPayment.deleted ? "DELETED" : realPayment.status;
    if (!handledStatuses[event].includes(currentStatus)) {
      return res.json({ received: true, ignored: "Evento desatualizado" });
    }
    const reference = /^([a-zA-Z0-9_-]+)(\|PLUS_UPGRADE|\|PLUS)?$/.exec(realPayment.externalReference);
    if (!reference) {
      return res.status(400).json({ success: false, error: "Referência de usuário inválida." });
    }
    const db = getAdminDb();
    if (!db) {
      return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
    }
    const userRef = await resolveUserRef(db, reference[1]);
    const isPaid = event === "PAYMENT_RECEIVED" || event === "PAYMENT_CONFIRMED";
    const paidDate = new Date(realPayment.paymentDate || realPayment.confirmedDate || realPayment.clientPaymentDate || realPayment.dueDate);
    if (isPaid && !Number.isFinite(paidDate.getTime())) {
      return res.status(400).json({ success: false, error: "Data de pagamento inválida." });
    }
    if (reference[2] === "|PLUS_UPGRADE") {
      // Cobrança avulsa da diferença: ativa o Plus sem empilhar mês nem
      // tocar nas âncoras da renovação; não-pago nunca revoga a base.
      if (isPaid) {
        await applyConfirmedPlusUpgradePayment(db, userRef, realPayment, currentStatus);
      } else {
        await handlePlusUpgradeNonPaidEvent(db, userRef, payment.id, event, currentStatus);
      }
      // Sobe/desce a recorrência conforme o resultado (best-effort: a
      // flag fica p/ a reconciliação se o PUT falhar agora).
      await syncPlusUpgradeBillingState(db, userRef, reference[1]);
    } else if (isPaid) {
      // Mesma regra/idempotência da reconciliação (applyConfirmedAsaasPayment).
      await applyConfirmedAsaasPayment(db, userRef, realPayment, !!reference[2], currentStatus);
    } else {
      const paymentRef = userRef.collection("asaasPayments").doc(payment.id);
      await db.runTransaction(async (transaction: any) => {
        const [userSnap] = await Promise.all([transaction.get(userRef)]);
        const user = userSnap.data() || {};
        // Uma cobrança antiga/outra assinatura não pode revogar o pagamento atual.
        const sameSubscription = !!realPayment.subscription && realPayment.subscription === user.subscriptionId;
        const expired = new Date(user.dataExpiracao || 0).getTime() <= Date.now();
        const shouldRevoke = event === "PAYMENT_OVERDUE"
          ? sameSubscription && expired
          : user.asaasPaymentId === payment.id;
        if (shouldRevoke) {
          const nowIso = new Date().toISOString();
          const nowDate = new Date(nowIso);
          const revokeMonthKey = `${nowDate.getUTCFullYear()}-${String(nowDate.getUTCMonth() + 1).padStart(2, "0")}`;
          const prevHistory: any[] = Array.isArray(user.subscriptionHistory) ? [...user.subscriptionHistory] : [];
          const revokeId = `asaas_revoke_${payment.id}_${event}`;
          if (!prevHistory.some((e: any) => e && e.id === revokeId)) {
            prevHistory.push({
              id: revokeId,
              type: event === "PAYMENT_OVERDUE" ? "not_renewed" : "revoked",
              origin: "app",
              paymentMethod: event === "PAYMENT_OVERDUE" ? "Fatura Vencida (Asaas)" : "Estorno/Cancelamento (Asaas)",
              date: nowIso,
              monthKey: revokeMonthKey,
              note:
                event === "PAYMENT_OVERDUE"
                  ? "Cliente não renovou a assinatura no vencimento (fatura em atraso no Asaas)"
                  : `Pagamento estornado ou removido no Asaas (${event})`,
            });
          }
          transaction.set(userRef, {
            assinatura: "INATIVA",
            updatedAt: nowIso,
            subscriptionHistory: prevHistory,
          }, { merge: true });
        }
        // Impede que a confirmação atrasada de uma cobrança estornada a reative.
        // PAYMENT_DELETED da fatura pendente de assinatura cancelada cai
        // aqui com id != asaasPaymentId: não revoga o período já pago.
        if (event !== "PAYMENT_OVERDUE") {
          transaction.set(paymentRef, { revoked: true, status: currentStatus }, { merge: true });
        }
      });
      // Estorno/chargeback da 1ª fatura do indicado revoga o crédito de
      // indicação ainda não usado e restaura a recorrência do indicador.
      if (event !== "PAYMENT_OVERDUE") {
        await revokeReferralCreditForRefundedPayment(db, reference[1], payment.id, event).catch(() => {});
      }
    }

    res.json({ received: true });
  } catch (err: any) {
    console.error("[Webhook Asaas] Erro:", err);
    res.status(500).json({ error: err.message });
  }
});


// ---------------------------------------------------------------------------
// Reconciliação de webhook perdido: o cliente pagou, o webhook se perdeu
// (servidor fora do ar + retentativas esgotadas) e o acesso nunca liberou.
// Consulta o Asaas (fonte autoritativa, com a nossa chave) pelas cobranças
// da assinatura DO PRÓPRIO usuário autenticado e credita as confirmadas
// ainda não creditadas, reusando applyConfirmedAsaasPayment — mesma
// idempotência do webhook, sem crédito duplo. Nunca revoga nada aqui.
// ---------------------------------------------------------------------------
const reconcileCooldownByUid = new Map<string, number>();
const reconcileInflightByUid = new Map<string, Promise<any>>();
const RECONCILE_COOLDOWN_MS = 20 * 1000;
// force ("Já paguei") fura o cooldown automático, mas não é ilimitado:
// cada reconcile bate em vários endpoints do Asaas, então clique
// repetido/script respeita este piso por usuário.
export const RECONCILE_FORCE_MIN_COOLDOWN_MS = 5 * 1000;

/** Throttle puro da reconciliação (testável sem relógio real). */
export function reconcileThrottled(
  now: number,
  lastRunAt: number,
  force: boolean,
): boolean {
  const elapsed = now - (lastRunAt || 0);
  return force
    ? elapsed < RECONCILE_FORCE_MIN_COOLDOWN_MS
    : elapsed < RECONCILE_COOLDOWN_MS;
}

async function reconcileUserSubscription(userId: string): Promise<any> {
  const db = getAdminDb();
  if (!db) return { status: 503, body: { success: false, error: "Banco de dados indisponível." } };
  if (!process.env.ASAAS_API_KEY) {
    return { status: 503, body: { success: false, error: "Verificação de pagamento indisponível." } };
  }
  const baseUrl = getAsaasBaseUrl();
  const headers = getAsaasHeaders();
  const userRef = await resolveUserRef(db, userId);
  const userSnap = await userRef.get();
  const userData = userSnap.exists ? userSnap.data() : null;

  const ownReferences = [userId, `${userId}|PLUS`];
  const subscriptionIds = new Set<string>();
  if (typeof userData?.subscriptionId === "string" && userData.subscriptionId) {
    subscriptionIds.add(userData.subscriptionId);
  }
  // Assinatura órfã (subscriptionId nunca gravado no doc): busca pela
  // externalReference do próprio UID. O filtro exato abaixo vale mesmo se
  // o Asaas ignorar o parâmetro — cobrança de outro usuário nunca entra.
  for (const reference of ownReferences) {
    try {
      const searchRes = await fetch(
        `${baseUrl}/subscriptions?externalReference=${encodeURIComponent(reference)}&limit=100`,
        { signal: AbortSignal.timeout(15000), headers }
      );
      if (!searchRes.ok) continue;
      const searchData = await searchRes.json();
      for (const sub of Array.isArray(searchData.data) ? searchData.data : []) {
        if (sub?.id && ownReferences.includes(sub.externalReference)) {
          subscriptionIds.add(sub.id);
        }
      }
    } catch {
      // Busca é complementar; o subscriptionId do doc segue valendo.
    }
  }
  // Cobranças avulsas de diferença do upgrade Plus (webhook perdido delas
  // também precisa reconciliar, inclusive p/ quem não tem recorrência —
  // manual/cancelado com período vigente). Filtro exato pela referência.
  const upgradePayments: any[] = [];
  try {
    const upgradeRes = await fetch(
      `${baseUrl}/payments?externalReference=${encodeURIComponent(`${userId}|PLUS_UPGRADE`)}&limit=100`,
      { signal: AbortSignal.timeout(15000), headers }
    );
    if (upgradeRes.ok) {
      const upgradeData = await upgradeRes.json();
      for (const payment of Array.isArray(upgradeData.data) ? upgradeData.data : []) {
        if (!payment || typeof payment.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(payment.id)) continue;
        if (payment.deleted) continue;
        if (!PAID_ASAAS_STATUSES.includes(payment.status)) continue;
        if (payment.externalReference !== `${userId}|PLUS_UPGRADE`) continue;
        const paidDate = new Date(payment.paymentDate || payment.confirmedDate || payment.clientPaymentDate || payment.dueDate);
        if (!Number.isFinite(paidDate.getTime())) continue;
        upgradePayments.push(payment);
      }
    }
  } catch {
    // Busca complementar; webhook continua sendo o caminho principal.
  }
  if (subscriptionIds.size === 0 && upgradePayments.length === 0
    && !userData?.plusUpgradeSyncPending && !userData?.plusUpgradeRevertPending) {
    return { status: 200, body: { success: true, credited: 0, checked: 0, reason: "no_subscription" } };
  }

  const paidPayments: any[] = [];
  for (const subscriptionId of subscriptionIds) {
    const payRes = await fetch(
      `${baseUrl}/payments?subscription=${encodeURIComponent(subscriptionId)}&limit=100`,
      { signal: AbortSignal.timeout(15000), headers }
    );
    if (!payRes.ok) {
      return { status: 503, body: { success: false, error: "Não foi possível consultar as cobranças no Asaas." } };
    }
    const payData = await payRes.json();
    for (const payment of Array.isArray(payData.data) ? payData.data : []) {
      if (!payment || typeof payment.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(payment.id)) continue;
      if (payment.deleted) continue;
      if (!PAID_ASAAS_STATUSES.includes(payment.status)) continue;
      if (!ownReferences.includes(payment.externalReference)) continue;
      const paidDate = new Date(payment.paymentDate || payment.confirmedDate || payment.clientPaymentDate || payment.dueDate);
      if (!Number.isFinite(paidDate.getTime())) continue;
      paidPayments.push(payment);
    }
  }
  // Ordem cronológica (empilha certo); teto nas 24 mais recentes.
  paidPayments.sort((a, b) =>
    new Date(a.paymentDate || a.confirmedDate || a.clientPaymentDate || a.dueDate).getTime()
    - new Date(b.paymentDate || b.confirmedDate || b.clientPaymentDate || b.dueDate).getTime());
  const candidates = paidPayments.slice(-24);

  let credited = 0;
  for (const payment of candidates) {
    const result = await applyConfirmedAsaasPayment(
      db, userRef, payment, payment.externalReference === `${userId}|PLUS`, payment.status
    );
    if (result.credited) credited++;
  }
  // Diferenças do upgrade depois das renovações (ordem cronológica entre
  // elas); mesma idempotência do webhook, sem ativar duas vezes.
  upgradePayments.sort((a, b) =>
    new Date(a.paymentDate || a.confirmedDate || a.clientPaymentDate || a.dueDate).getTime()
    - new Date(b.paymentDate || b.confirmedDate || b.clientPaymentDate || b.dueDate).getTime());
  for (const payment of upgradePayments.slice(-24)) {
    const result = await applyConfirmedPlusUpgradePayment(db, userRef, payment, payment.status);
    if (result.credited) credited++;
  }
  // Recorrência sobe/desce conforme upgrade pago/estornado (retry do PUT
  // que pode ter falhado no webhook) — nunca cobra nada aqui.
  await syncPlusUpgradeBillingState(db, userRef, userId);
  await syncReferralDiscountBilling(db, userId).catch(() => {});
  const afterSnap = await userRef.get();
  const after = afterSnap.exists ? afterSnap.data() : null;
  return {
    status: 200,
    body: {
      success: true,
      credited,
      checked: candidates.length + upgradePayments.length,
      accessUntil: after?.dataExpiracao || null,
      assinatura: after?.assinatura || null,
    },
  };
}

router.post("/api/reconcile-subscription", paymentActionLimiter, async (req, res) => {
  // Chamadas Asaas sequenciais de até 15s cada podem passar do
  // socket global de 30s na VPS saturada. Sem restore manual.
  req.socket?.setTimeout(90_000);
  try {
    const authenticated = await authenticatePaymentUser(req);
    if (!authenticated) {
      return res.status(401).json({ success: false, error: "Acesso não autorizado: Você precisa estar logado." });
    }
    const { userId } = authenticated;
    const inflight = reconcileInflightByUid.get(userId);
    if (inflight) {
      const shared = await inflight;
      return res.status(shared.status).json(shared.body);
    }
    // Cooldown por usuário nas chamadas automáticas (login/paywall, 20s);
    // force=true é o clique explícito "Já paguei": consulta na hora,
    // mas respeita o piso de 5s (RECONCILE_FORCE_MIN_COOLDOWN_MS).
    // Suíte local chama force em sequência p/ o mesmo uid — mesmo
    // precedente do paymentActionLimiter, o piso não vale em test.
    const now = Date.now();
    if (process.env.NODE_ENV !== "test"
      && reconcileThrottled(now, reconcileCooldownByUid.get(userId) || 0, !!req.body?.force)) {
      return res.json({ success: true, credited: 0, checked: 0, throttled: true });
    }
    if (reconcileCooldownByUid.size > 1000) {
      for (const [uid, at] of reconcileCooldownByUid) {
        if (now - at >= RECONCILE_COOLDOWN_MS) reconcileCooldownByUid.delete(uid);
      }
    }
    reconcileCooldownByUid.set(userId, now);
    const operation = reconcileUserSubscription(userId);
    reconcileInflightByUid.set(userId, operation);
    try {
      const result = await operation;
      return res.status(result.status).json(result.body);
    } finally {
      reconcileInflightByUid.delete(userId);
    }
  } catch (err: any) {
    console.error("[Asaas] Erro na reconciliação:", err);
    return res.status(500).json({ success: false, error: "Não foi possível verificar o pagamento agora." });
  }
});

// ---------------------------------------------------------------------------
// Cancelamento da renovação (padrão Netflix): apaga a assinatura recorrente
// no Asaas e marca no Firestore que não renova, MANTENDO o acesso até o fim
// do período já pago (assinatura/dataExpiracao não mudam). Assinar de novo
// pelo checkout existente cria assinatura nova — o anti-duplicidade trata
// assinatura apagada/inativa como inexistente.
// ---------------------------------------------------------------------------
router.post("/api/cancel-subscription", paymentActionLimiter, async (req, res) => {
  // Chamadas Asaas sequenciais de até 15s cada podem passar do
  // socket global de 30s na VPS saturada. Sem restore manual.
  req.socket?.setTimeout(90_000);
  try {
    const authenticated = await authenticatePaymentUser(req);
    if (!authenticated) {
      return res.status(401).json({ success: false, error: "Acesso não autorizado: Você precisa estar logado." });
    }
    const { userId } = authenticated;
    const db = getAdminDb();
    if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
    if (!process.env.ASAAS_API_KEY) {
      return res.status(503).json({ success: false, error: "Cancelamento indisponível no momento." });
    }
    const userRef = await resolveUserRef(db, userId);
    const userSnap = await userRef.get();
    const userData = userSnap.exists ? userSnap.data() : null;
    const tipoAcesso = String(userData?.tipoAcesso || userData?.accessType || "").toLowerCase();
    if (tipoAcesso === "vitalicio" || tipoAcesso === "vitalício") {
      return res.status(400).json({ success: false, error: "Acesso vitalício não tem renovação para cancelar." });
    }
    const subscriptionId = typeof userData?.subscriptionId === "string" ? userData.subscriptionId : "";
    if (!subscriptionId) {
      return res.status(400).json({
        success: false,
        error: "Nenhuma assinatura recorrente encontrada para cancelar. Se o seu acesso foi liberado manualmente, ele não renova sozinho.",
      });
    }
    const accessUntil = userData?.dataExpiracao || userData?.expirationDate || null;
    if (userData?.subscriptionCancelledAt && userData?.cancelledSubscriptionId === subscriptionId) {
      return res.json({ success: true, cancelled: true, alreadyCancelled: true, accessUntil });
    }

    const baseUrl = getAsaasBaseUrl();
    const headers = getAsaasHeaders();
    const subUrl = `${baseUrl}/subscriptions/${encodeURIComponent(subscriptionId)}`;
    const currentRes = await fetch(subUrl, { signal: AbortSignal.timeout(15000), headers });
    if (currentRes.status !== 404) {
      if (!currentRes.ok) {
        return res.status(503).json({ success: false, error: "Não foi possível consultar a assinatura no Asaas." });
      }
      const current = await currentRes.json();
      if (![userId, `${userId}|PLUS`].includes(current.externalReference)) {
        return res.status(400).json({ success: false, error: "Assinatura incompatível com o usuário." });
      }
      if (current.status === "ACTIVE" && !current.deleted) {
        const deleteRes = await fetch(subUrl, {
          signal: AbortSignal.timeout(15000), method: "DELETE", headers,
        });
        if (!deleteRes.ok) {
          return res.status(502).json({ success: false, error: "O Asaas não confirmou o cancelamento. Tente novamente." });
        }
      }
      // Inativa/apagada no Asaas: a recorrência já não existe; só marca.
    }

    const nowIso = new Date().toISOString();
    await db.runTransaction(async (transaction: any) => {
      const snap = await transaction.get(userRef);
      const user = snap.data() || {};
      const prevHistory: any[] = Array.isArray(user.subscriptionHistory) ? [...user.subscriptionHistory] : [];
      const entryId = `asaas_cancel_${subscriptionId}`;
      if (!prevHistory.some((e: any) => e && e.id === entryId)) {
        prevHistory.push({
          id: entryId,
          type: "cancellation",
          origin: "app",
          paymentMethod: "Cancelamento pelo App",
          date: nowIso,
          monthKey: `${new Date(nowIso).getUTCFullYear()}-${String(new Date(nowIso).getUTCMonth() + 1).padStart(2, "0")}`,
          expirationDate: accessUntil || undefined,
          note: accessUntil
            ? `Renovação cancelada pelo cliente; acesso mantido até ${accessUntil}`
            : "Renovação cancelada pelo cliente",
        });
      }
      // Só a marca de não-renovação: assinatura e vencimento intactos.
      transaction.set(userRef, {
        subscriptionCancelledAt: nowIso,
        subscriptionCancelAtPeriodEnd: true,
        cancelledSubscriptionId: subscriptionId,
        subscriptionHistory: prevHistory,
        updatedAt: nowIso,
      }, { merge: true });
    });
    // Desconto aplicado na fatura que não vai mais existir volta a
    // pendente p/ a próxima assinatura — não é consumido pelo cancelamento.
    await syncReferralDiscountBilling(db, userId).catch(() => {});
    return res.json({ success: true, cancelled: true, alreadyCancelled: false, accessUntil });
  } catch (err: any) {
    console.error("[Asaas] Erro ao cancelar assinatura:", err);
    return res.status(500).json({ success: false, error: "Não foi possível cancelar agora. Tente novamente." });
  }
});

export default router;
