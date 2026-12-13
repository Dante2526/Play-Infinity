import { Router } from "express";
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

// Criar Assinatura e retornar link de pagamento (Seguro: Preço e userId definidos exclusivamente pelo servidor)
router.post("/api/create-subscription", async (req, res) => {
  try {
    // 1. Autenticação mandatória: extrai e valida o token do usuário
    const authHeader = req.header("authorization") || req.header("Authorization");
    let token = "";
    if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
      token = authHeader.slice(7).trim();
    } else if (req.body.idToken && typeof req.body.idToken === "string") {
      token = req.body.idToken.trim();
    }

    let userId = "";
    let userEmail = "";

    if (token) {
      const verifiedUser = await verifyFirebaseUserToken(token);
      if (verifiedUser && verifiedUser.uid) {
        userId = verifiedUser.uid;
        if (verifiedUser.email) {
          userEmail = verifiedUser.email.trim();
        }
      }
    }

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
    try {
      const db = getAdminDb();
      if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
      let userSnap = await db.collection("usuarios").doc(userId).get();
      if (!userSnap.exists) userSnap = await db.collection("users").doc(userId).get();
      const userData = userSnap.exists ? userSnap.data() : null;
      existingSubscriptionId = typeof userData?.subscriptionId === "string" ? userData.subscriptionId : "";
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
    nextDueDate.setDate(nextDueDate.getDate() + 1); // Vence amanhã para evitar bloqueios de compensação no dia atual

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
    let subData: any = { id: existingSubscriptionId };
    if (!reusedSubscription) {
      const subRes = await fetch(subscriptionUrl, {
        signal: AbortSignal.timeout(15000), method: subscriptionMethod,
        headers, body: JSON.stringify(subPayload)
      });
      subData = await subRes.json();
      if (!subRes.ok || subData.errors) {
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
          ...(grantPlusNow ? { plano: "plus", valorMensalidade: 17.00, valor: "17,00" } : {}),
        }, { merge: true });
      } catch (persistErr) {
        console.warn("[Asaas] Falha ao persistir subscriptionId:", persistErr);
      }
      if (grantPlusNow) {
        return res.json({ success: true, subscriptionId: subData.id, upgraded: true });
      }
    }

    // 3. Processamento adicional baseado no método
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
        // agora (a recorrência segue no valor atualizado).
        if (reusedSubscription || subscriptionMethod === "PUT") {
          return res.json({ success: true, subscriptionId: subData.id, alreadyActive: reusedSubscription, upgraded: upgradedToPlus });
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

    res.json({ success: true, invoiceUrl, subscriptionId: subData.id, pixQrCode, alreadyActive: reusedSubscription });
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
    // Usuário legado que só existe em `users`: gravar em `usuarios` criava
    // um doc parcial (só assinatura) e o cliente passava a ler dele,
    // perdendo perfil/histórico do doc legado. Escreve onde o doc vive.
    let userRef = db.collection("usuarios").doc(reference[1]);
    const primarySnap = await userRef.get();
    if (!primarySnap.exists) {
      const legacyRef = db.collection("users").doc(reference[1]);
      if ((await legacyRef.get()).exists) userRef = legacyRef;
    }
    const paymentRef = userRef.collection("asaasPayments").doc(payment.id);
    const isPaid = event === "PAYMENT_RECEIVED" || event === "PAYMENT_CONFIRMED";
    const paidDate = new Date(realPayment.paymentDate || realPayment.confirmedDate || realPayment.clientPaymentDate || realPayment.dueDate);
    if (isPaid && !Number.isFinite(paidDate.getTime())) {
      return res.status(400).json({ success: false, error: "Data de pagamento inválida." });
    }
    // Transação garante aplicação única mesmo com entregas simultâneas ou após restart.
    await db.runTransaction(async (transaction: any) => {
      const [userSnap, processedSnap] = await Promise.all([
        transaction.get(userRef), transaction.get(paymentRef)
      ]);
      const user = userSnap.data() || {};
      const processed = processedSnap.data() || {};
      if (isPaid) {
        // CONFIRMED e RECEIVED da mesma cobrança concedem um único período.
        if (processed.paidApplied || processed.revoked) return;
        const previousDate = new Date(user.asaasPaymentDate || 0).getTime();
        if (paidDate.getTime() >= previousDate) {
          const existingExpiry = new Date(user.dataExpiracao || 0).getTime();
          const isPlus = !!reference[2];
          // Renovação paga ANTES do vencimento empilha a partir do fim do
          // período vigente, não da data do pagamento: max(pago+1mês,
          // vencimento) fazia quem pagava a fatura gerada dias antes
          // perder esses dias todo mês. Vitalício (2099) não empilha.
          const stackBase = Number.isFinite(existingExpiry) && existingExpiry > paidDate.getTime()
            && new Date(existingExpiry).getUTCFullYear() < 2099
            ? existingExpiry
            : paidDate.getTime();
          // Um mês calendário, limitado ao último dia do mês (31/jan -> 28/fev).
          const expires = new Date(stackBase);
          const day = expires.getUTCDate();
          expires.setUTCDate(1);
          expires.setUTCMonth(expires.getUTCMonth() + 1);
          const lastDay = new Date(Date.UTC(expires.getUTCFullYear(), expires.getUTCMonth() + 1, 0)).getUTCDate();
          expires.setUTCDate(Math.min(day, lastDay));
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
          const entryId = `asaas_${payment.id}`;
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
          transaction.set(userRef, {
            assinatura: "ATIVA",
            subscriptionId: realPayment.subscription || "",
            asaasPaymentId: payment.id,
            asaasPaymentDate: paidDate.toISOString(),
            dataPagamento: paidDate.toISOString(),
            dataExpiracao: newExpIso,
            plano: isPlus ? "plus" : "standard",
            ...(isPlus ? { valorMensalidade: 17.00, valor: "17,00" } : {}),
            firstSubscribedAt: user.firstSubscribedAt || paidDate.toISOString(),
            lastRenewalAt: paidDate.toISOString(),
            lastPaymentOrigin: "app",
            lastPaymentMethod: billingLabel,
            subscriptionHistory: prevHistory,
            ultimoAcesso: new Date().toISOString()
          }, { merge: true });
        }
        transaction.set(paymentRef, { paidApplied: true, status: currentStatus }, { merge: true });
      } else {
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
        if (event !== "PAYMENT_OVERDUE") {
          transaction.set(paymentRef, { revoked: true, status: currentStatus }, { merge: true });
        }
      }
    });

    res.json({ received: true });
  } catch (err: any) {
    console.error("[Webhook Asaas] Erro:", err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
