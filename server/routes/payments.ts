import { Router } from "express";
import rateLimit from "express-rate-limit";
import { getAdminDb } from "../firebaseAdmin";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth";
import { timingSafeCompare } from "../utils/helpers";

const router = Router();

export const getAsaasHeaders = () => ({
  "access_token": process.env.ASAAS_API_KEY || "",
  "Content-Type": "application/json",
  "User-Agent": "PlayInfinity/1.0.0"
});

export const getAsaasBaseUrl = () => process.env.ASAAS_ENVIRONMENT === "sandbox" ? "https://sandbox.asaas.com/api/v3" : "https://api.asaas.com/v3";

export const CREDIT_CARD_DISCOUNT = 1.00;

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
  const paidDate = new Date(realPayment.paymentDate || realPayment.confirmedDate || realPayment.clientPaymentDate || realPayment.dueDate);
  if (!Number.isFinite(paidDate.getTime())) return { credited: false };
  const paymentRef = userRef.collection("asaasPayments").doc(realPayment.id);
  let credited = false;
  // Transação garante aplicação única mesmo com entregas simultâneas ou após restart.
  await db.runTransaction(async (transaction: any) => {
    const [userSnap, processedSnap] = await Promise.all([
      transaction.get(userRef), transaction.get(paymentRef)
    ]);
    const user = userSnap.data() || {};
    const processed = processedSnap.data() || {};
    // CONFIRMED e RECEIVED da mesma cobrança concedem um único período.
    if (processed.paidApplied || processed.revoked) return;
    const previousDate = new Date(user.asaasPaymentDate || 0).getTime();
    if (paidDate.getTime() >= previousDate) {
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
              : user.valorMensalidade === 9.9
                ? "9,90"
                : "13,00";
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
          plan: isPlus ? "plus" : "mensal",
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
        asaasPaymentDate: paidDate.toISOString(),
        dataPagamento: paidDate.toISOString(),
        dataExpiracao: newExpIso,
        plano: isPlus ? "plus" : "standard",
        ...(isPlus ? { valorMensalidade: 17.00, valor: "17,00" } : {}),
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
    }
    transaction.set(paymentRef, { paidApplied: true, status: currentStatus }, { merge: true });
  });
  return { credited };
}

const paymentActionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Muitas tentativas. Aguarde um instante." },
});


// Criar Assinatura e retornar link de pagamento (Seguro: Preço e userId definidos exclusivamente pelo servidor)
router.post("/api/create-subscription", async (req, res) => {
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

    // E-mail da cobrança é o da conta autenticada (token). O e-mail do body
    // é editável no checkout: aceitá-lo permitia criar/pendurar a assinatura
    // no cliente Asaas de outra pessoa (busca de cliente é por e-mail) e
    // mandar a fatura p/ endereço alheio. Body só é fallback sem e-mail no token.
    const email = userEmail || (typeof req.body.email === "string" ? req.body.email.trim() : "");
    const { name, cpfCnpj, creditCard, creditCardHolderInfo, billingType = "UNDEFINED" } = req.body;
    if (!email) return res.status(400).json({ error: "E-mail obrigatório para emissão da cobrança." });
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
    let basePrice = isPlusPlan ? 17.00 : 13.00;
    const externalReference = isPlusPlan ? `${userId}|PLUS` : userId;

    // A assinatura mensal sempre cobra o plano completo. Valores arbitrários e
    // datas de cadastro fornecidas pelo cliente não concedem descontos.
    let existingSubscriptionId = "";
    let currentExpiryMs = 0;
    let hadCancellation = false;
    try {
      const db = getAdminDb();
      if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
      let userSnap = await db.collection("usuarios").doc(userId).get();
      if (!userSnap.exists) userSnap = await db.collection("users").doc(userId).get();
      const userData = userSnap.exists ? userSnap.data() : null;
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

    // Desconto fidelidade de R$ 1,00 exclusivo para assinatura recorrente no Cartão de Crédito
    const isCreditCard = billingType === "CREDIT_CARD";
    const appliedDiscount = isCreditCard ? CREDIT_CARD_DISCOUNT : 0;
    const finalPrice = Number(Math.max(1, basePrice - appliedDiscount).toFixed(2));
    const description = `Play Infinity ${isPlusPlan ? "Plus" : "Premium"}${isCreditCard ? " (Cartão - Desconto Fidelidade)" : ""} (R$ ${finalPrice.toFixed(2).replace('.', ',')})`;

    // 2. Busca ou cria cliente no Asaas
    let customerId = "";
    const cusRes = await fetch(`${baseUrl}/customers?email=${encodeURIComponent(email)}`, { signal: AbortSignal.timeout(15000), headers });
    if (cusRes.status === 401) throw new Error("Chave da API do Asaas inválida ou expirada. Verifique o arquivo .env");
    const cusText = await cusRes.text();
    const cusData = cusText ? JSON.parse(cusText) : {};
    
    if (cusData.data && cusData.data.length > 0) {
      customerId = cusData.data[0].id;
    } else {
      const newCusRes = await fetch(`${baseUrl}/customers`, { signal: AbortSignal.timeout(15000),
        method: "POST",
        headers,
        body: JSON.stringify({ name: name || email, email, cpfCnpj })
      });
      const newCusData = await newCusRes.json();
      customerId = newCusData.id;
    }

    if (!customerId) throw new Error("Falha ao resolver o cliente no Asaas.");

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
      // Upgrade com período pago vigente concede o Plus já: o PUT só muda
      // a próxima cobrança (R$ 17) e nenhum webhook chega até o próximo
      // ciclo — sem conceder aqui, o cliente "assinava o Plus", via
      // sucesso e continuava sem download por até um mês. Período vencido
      // não concede: só o pagamento (webhook) libera.
      const grantPlusNow = upgradedToPlus && currentExpiryMs > Date.now();
      try {
        const db = getAdminDb();
        await db?.collection("usuarios").doc(userId).set({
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
      if (grantPlusNow) {
        // Plus concedido já sobre o período pago vigente; a cobrança
        // no novo valor só ocorre no próximo vencimento — acesso
        // concedido é fato, pagamento novo ainda não.
        return res.json({
          success: true, subscriptionId: subData.id, upgraded: true,
          accessActive: true, paymentConfirmed: false, paymentStatus: "NEXT_CYCLE",
        });
      }
    } else if (hadCancellation) {
      try {
        const db = getAdminDb();
        await db?.collection("usuarios").doc(userId).set({
          subscriptionCancelledAt: null,
          subscriptionCancelAtPeriodEnd: false,
          cancelledSubscriptionId: null,
        }, { merge: true });
      } catch (persistErr) {
        console.warn("[Asaas] Falha ao limpar marca de cancelamento:", persistErr);
      }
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
  try {
    const configuredToken = process.env.ASAAS_WEBHOOK_TOKEN;
    const receivedToken = (req.header("asaas-access-token") || "").trim();

    // 1. Validação do Token de Acesso do Webhook com comparação em tempo constante
    if (configuredToken) {
      if (!receivedToken || !timingSafeCompare(receivedToken, configuredToken.trim())) {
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
    const reference = /^([a-zA-Z0-9_-]+)(\|PLUS)?$/.exec(realPayment.externalReference);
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
    if (isPaid) {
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
  if (subscriptionIds.size === 0) {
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
  const afterSnap = await userRef.get();
  const after = afterSnap.exists ? afterSnap.data() : null;
  return {
    status: 200,
    body: {
      success: true,
      credited,
      checked: candidates.length,
      accessUntil: after?.dataExpiracao || null,
      assinatura: after?.assinatura || null,
    },
  };
}

router.post("/api/reconcile-subscription", paymentActionLimiter, async (req, res) => {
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
    // Cooldown por usuário nas chamadas automáticas (login/paywall);
    // force=true é o clique explícito "Já paguei" e consulta na hora.
    const now = Date.now();
    if (!req.body?.force && now - (reconcileCooldownByUid.get(userId) || 0) < RECONCILE_COOLDOWN_MS) {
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
    return res.json({ success: true, cancelled: true, alreadyCancelled: false, accessUntil });
  } catch (err: any) {
    console.error("[Asaas] Erro ao cancelar assinatura:", err);
    return res.status(500).json({ success: false, error: "Não foi possível cancelar agora. Tente novamente." });
  }
});

export default router;
