import { collection, doc, getDoc, getDocs, updateDoc } from "firebase/firestore";
import { db } from "./firebase";
import {
  buildClientSubscriptionHistory,
  createSubscriptionHistoryEntry,
  formatDatePtBr,
  isShortTrialPlan,
  toMonthKey,
  type SubscriptionHistoryEntry,
} from "../utils/subscriptionHistory";
import { resolveUserDevices } from "./deviceSessionService";
import type { ClientUser } from "../types/admin";
import { fetchAdminPasswords } from "./passwordVaultClient";
import { adminFetch } from "./adminApi";
import type { PlaybackNowDevice } from "../types/admin";

/**
 * Atualiza o(s) doc(s) EXISTENTE(s) do cliente (usuarios e/ou legado
 * users). O padrão antigo updateDoc(usuarios) -> try users nunca
 * chegava no legado: updateDoc em doc inexistente lança e a edição
 * de conta só-users morria no primeiro passo.
 */
export async function updateAdminUserDocs(id: string, updates: Record<string, any>): Promise<void> {
  const refs = [doc(db, "usuarios", id), doc(db, "users", id)];
  const snaps = await Promise.all(refs.map((ref) => getDoc(ref)));
  const existing = refs.filter((_, i) => snaps[i].exists());
  if (existing.length === 0) throw new Error("Cliente não encontrado no banco de dados.");
  await Promise.all(existing.map((ref) => updateDoc(ref, updates)));
}

export interface AdminUsersStats {
  total: number;
  active: number;
  inactive: number;
  watchingNow: number;
  totalDevices: number;
}

/**
 * Carga da lista de clientes do Admin (extraída do AdminPage na Fase 4 da
 * refatoração, sem mudança de comportamento).
 *
 * ATENÇÃO: não é só leitura — durante a carga faz migrações e escritas no
 * Firestore (histórico de vencimento sem renovação + assinatura EXPIRADA,
 * mensalidade legada), na mesma ordem e condições originais. Os Sets de ids
 * já migrados vivem no pai (refs por sessão) e entram por parâmetro: são os
 * mesmos objetos, então a guarda "uma vez por sessão/doc" é idêntica.
 * Erros propagam pro chamador, que mantém catch/finally (loading) originais.
 */
export async function loadAdminUsers(
  migratedExpiredIds: Set<string>,
  migratedFeeIds: Set<string>,
): Promise<{ list: ClientUser[]; stats: AdminUsersStats }> {
  // Senhas vêm do cofre do servidor (descriptografadas só p/ admin);
  // a chamada também dispara a migração do legado em texto puro.
  const [primarySnap, legacySnap, vault, playbackNow] = await Promise.all([
    getDocs(collection(db, "usuarios")),
    getDocs(collection(db, "users")),
    fetchAdminPasswords(),
    // Player aberto agora (lease vivo) por uid; falha = sem prova,
    // nunca derruba a lista nem inventa aparelho.
    adminFetch("/api/admin/playback-now")
      .then(async (r) => (r.ok ? await r.json().catch(() => null) : null))
      .then((d) => (d?.available && d.byUid && typeof d.byUid === "object" ? d.byUid : {}))
      .catch(() => ({})),
  ]);
  // usuarios autoritativo; legado só entra sem doc principal do
  // mesmo uid (antes legado sumia da lista se usuarios não estivesse
  // vazio, e migração gravava em usuarios inexistente).
  const primaryIds = new Set(primarySnap.docs.map((d) => d.id));
  const userDocs = [
    ...primarySnap.docs,
    ...legacySnap.docs.filter((d) => !primaryIds.has(d.id)),
  ];

  let total = 0;
  let active = 0;
  let inactive = 0;
  let watchingNow = 0;
  let totalDevices = 0;
  const list: ClientUser[] = [];
  
  const fiveMinutesAgo = new Date();
  fiveMinutesAgo.setMinutes(fiveMinutesAgo.getMinutes() - 5);

  userDocs.forEach((docSnap) => {
    total++;
    const data = docSnap.data();
    
    const isExplicitlyActive = (data.subscription === "ACTIVE" || data.assinatura === "ATIVA");
    const expDateStr = data.dataExpiracao || data.expirationDate;
    let isExpired = false;

    if (expDateStr) {
      const expDate = new Date(expDateStr);
      if (!isNaN(expDate.getTime()) && expDate.getFullYear() < 2099) {
        isExpired = expDate.getTime() <= Date.now();
      }
    }

    const activeStatus = isExplicitlyActive && !isExpired;

    if (activeStatus) {
      active++;
    } else {
      inactive++;
    }

    let currentRawHistory: SubscriptionHistoryEntry[] = Array.isArray(data.subscriptionHistory)
      ? [...data.subscriptionHistory]
      : Array.isArray(data.historicoAssinatura)
        ? [...data.historicoAssinatura]
        : [];

    if (isExplicitlyActive && isExpired) {
      try {
        const expIso = expDateStr || new Date().toISOString();
        const expMKey = toMonthKey(expIso);
        const hasNotRenewedForMonth = currentRawHistory.some(
          (h: any) => h && (h.type === "not_renewed" || h.type === "revoked") && h.monthKey === expMKey
        );
        if (!hasNotRenewedForMonth && !isShortTrialPlan(data.tipoAcesso || data.accessType)) {
          const expiredEntry = createSubscriptionHistoryEntry({
            type: "not_renewed",
            origin: "system",
            date: expIso,
            monthKey: expMKey,
            expirationDate: expIso,
            paymentMethod: "Vencimento sem renovação",
            note: `Assinatura venceu em ${formatDatePtBr(expIso)} sem renovação no prazo`,
          });
          currentRawHistory = [...currentRawHistory, expiredEntry];
        }
        if (!migratedExpiredIds.has(docSnap.id)) {
          migratedExpiredIds.add(docSnap.id);
          updateDoc(docSnap.ref, {
            assinatura: "EXPIRADA",
            subscription: "INACTIVE",
            subscriptionHistory: currentRawHistory,
          }).catch((err) => {
            migratedExpiredIds.delete(docSnap.id);
            console.warn("Silenced error:", err);
          });
        }
      } catch(e){console.warn("Silenced error:", e);}
    }

    // Pessoas assistindo nos últimos 5 minutos (exclui administradores)
    const adminEmails = ["naylanmoreira350@gmail.com", "cbeth761@gmail.com"];
    const userEmailLower = (data.email || "").toLowerCase();
    const isAdminUser = adminEmails.includes(userEmailLower);

    if (!isAdminUser && (data.lastActive || data.ultimoAcesso)) {
      const lastActiveDate = new Date(data.lastActive || data.ultimoAcesso);
      if (lastActiveDate >= fiveMinutesAgo) {
        watchingNow++;
      }
    }

    const rawFee = data.valorMensalidade ?? data.valor ?? data.monthlyFee;
    let feeFormatted: string | undefined = undefined;
    if (rawFee !== undefined && rawFee !== null && rawFee !== "") {
      if (typeof rawFee === "number") {
        feeFormatted = rawFee === 17 ? "17,00" : rawFee === 12.99 ? "12,99" : rawFee === 13 ? "13,00" : "9,90";
      } else {
        const str = String(rawFee);
        feeFormatted = str.includes("17") ? "17,00" : str.includes("12,99") || str.includes("12.99") ? "12,99" : str.includes("13") ? "13,00" : "9,90";
      }
    } else if ((data.tipoAcesso || data.accessType || "mensal") === "mensal") {
      const createdDate = data.criadoEm || data.createdAt;
      const isLegacy = !createdDate || new Date(createdDate) < new Date("2026-09-19T00:00:00-03:00");
      // Plus sem valor gravado não pode ser "migrado" pra 12,99/9,90.
      const assignedNum = data.plano === "plus" ? 17.00 : isLegacy ? 9.90 : 12.99;
      const assignedTxt = data.plano === "plus" ? "17,00" : isLegacy ? "9,90" : "12,99";
      feeFormatted = assignedTxt;
      
      // Grava automaticamente o campo no documento do cliente no Firestore (uma vez por sessão/doc)
      if (!migratedFeeIds.has(docSnap.id)) {
        migratedFeeIds.add(docSnap.id);
        try {
          updateDoc(docSnap.ref, {
            valorMensalidade: assignedNum,
            valor: assignedTxt
          }).catch(() => {
            migratedFeeIds.delete(docSnap.id);
          });
        } catch(e){
          migratedFeeIds.delete(docSnap.id);
          console.warn("Silenced error:", e);
        }
      }
    }

    const fcmTokensCount = Array.isArray(data.fcmTokens)
      ? data.fcmTokens.filter((t: any) => typeof t === "string" && t.trim()).length
      : (typeof data.fcmToken === "string" && data.fcmToken.trim() ? 1 : 0);
    const resolvedDevs = resolveUserDevices(data.devices, fcmTokensCount, data.ultimoAcesso || data.lastActive);
    totalDevices += resolvedDevs.count;

    const historySummary = buildClientSubscriptionHistory({
      ...data,
      monthlyFee: feeFormatted,
      subscriptionHistory: currentRawHistory,
    });

    list.push({
      id: docSnap.id,
      name: data.nome || data.name || data.displayName || data.nomeExibicao || "",
      email: data.email || "Sem e-mail",
      subscription: activeStatus ? "ACTIVE" : "INACTIVE",
      accessType: data.tipoAcesso || data.accessType || "mensal",
      monthlyFee: feeFormatted,
      plano: data.plano,
      expirationDate: data.dataExpiracao || data.expirationDate,
      // Cofre primeiro; legado em texto puro só como transição (antes
      // da migração rodar). Valor enc:v1: nunca é exibido como senha.
      initialPassword: vault.passwords[docSnap.id]
        || [data.senha, data.senhaInicial, data.initialPassword].find(
          (v: any) => typeof v === "string" && v.length > 0 && !v.startsWith("enc:v1:"),
        ),
      passwordError: vault.errors[docSnap.id]
        || (vault.unavailable && !vault.passwords[docSnap.id]
          ? "Cofre indisponível: chave de criptografia não configurada no servidor."
          : undefined),
      createdAt: data.criadoEm || data.createdAt,
      lastActive: data.ultimoAcesso || data.lastActive,
      notes: data.notes || "",
      fixedDiscount: Number(data.fixedDiscount) || 0,
      oneTimeDiscount: Number(data.oneTimeDiscount) || 0,
      referralCode: data.referralCode,
      referredBy: data.referredBy,
      referredByName: data.referredByName,
      rootReferrer: data.rootReferrer,
      rootReferrerName: data.rootReferrerName,
      referralLevel: typeof data.referralLevel === "number" ? data.referralLevel : 0,
      referralChain: Array.isArray(data.referralChain) ? data.referralChain : [],
      referralStatus: data.referralStatus || (data.trialUntil ? "trial" : (activeStatus ? "active" : "registered")),
      trialUntil: data.trialUntil || data.testeExpiracao || data.testarAte,
      devices: data.devices || {},
      devicesCount: resolvedDevs.count,
      devicesList: resolvedDevs.activeDevices,
      isDevicesEstimated: resolvedDevs.isEstimated,
      playbackNowDevices: Array.isArray((playbackNow as any)[docSnap.id])
        ? ((playbackNow as any)[docSnap.id] as PlaybackNowDevice[])
        : [],
      acquisitionSource: (data.acquisitionSource === "saimon" || data.acquisitionSource === "embedtv")
        ? data.acquisitionSource
        : null,
      paymentDate: data.dataPagamento || data.paymentDate,
      asaasPaymentId: data.asaasPaymentId,
      asaasPaymentDate: data.asaasPaymentDate,
      subscriptionId: data.subscriptionId,
      createdByAdmin: Boolean(data.criadoPorAdmin),
      firstSubscribedAt: historySummary.firstSubscribedAt || undefined,
      lastRenewalAt: historySummary.lastRenewalAt || undefined,
      lastPaymentOrigin: historySummary.lastPaymentOrigin,
      lastPaymentMethod: historySummary.lastPaymentMethodLabel,
      subscriptionHistory: currentRawHistory,
      historySummary,
    });
  });

  // Ordenar pelos mais recentes criados
  list.sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return timeB - timeA;
  });

  return { list, stats: { total, active, inactive, watchingNow, totalDevices } };
}
