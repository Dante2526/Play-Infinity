import React, { useState, useEffect, useRef } from "react";
import { Users, Tv, Activity, ShieldAlert, LogOut, Loader2, X, CheckCircle2, AlertTriangle, Server, Ban, Bug, Bell, Megaphone } from "lucide-react";
import { buildReferralLink, generateReferralCode } from "../services/referralService";
import {
  createSubscriptionHistoryEntry,
  isShortTrialPlan,
  type SubscriptionEventType,
  type SubscriptionHistoryEntry,
} from "../utils/subscriptionHistory";
import { collection, getDocs, query, where, doc, deleteDoc, arrayUnion } from "firebase/firestore";
import { auth, db } from "../services/firebase";
import { getFriendlyErrorMessage } from "../utils/errorTranslator";
import { AdminDeployMonitor } from "../components/AdminDeployMonitor";
import { ServerBlocksAdmin } from "../components/ServerBlocksAdmin";
import { AdminHealthMonitor } from "../components/AdminHealthMonitor";
import { AdminHqControl } from "../components/admin/AdminHqControl";
import { AdminHqLibrary } from "../components/admin/AdminHqLibrary";
import { AdminBugReports } from "../components/AdminBugReports";
import { AdminPushNotifications } from "../components/AdminPushNotifications";
import { AdminLiveChannels } from "../components/AdminLiveChannels";
import { EncontreiCookieAlert, EncontreiCookieBadge } from "../components/EncontreiCookieAlert";
import { AdminMascotWidget } from "../components/AdminMascotWidget";
import { AdminLogin } from "../components/admin/AdminLogin";
import { AdminUsersDashboard } from "../components/admin/AdminUsersDashboard";
import { AdminLastClientCard, type LastCreatedUser } from "../components/admin/AdminLastClientCard";
import { AdminCreateUserForm } from "../components/admin/AdminCreateUserForm";
import { AdminEditUserModal, useAdminEditUser } from "../components/admin/AdminEditUserModal";
import { AdminUsersList } from "../components/admin/AdminUsersList";
import { AdminPopupsReferrals } from "../components/admin/AdminPopupsReferrals";
import type { ClientUser } from "../types/admin";
import {
  getClientExpirationStatus,
  countExpirationFilters,
  filterAdminUsers,
  buildReferralCounts,
  buildReferralNetworks,
  buildCredentialWhatsAppMessage,
  isWatchingNow,
  type ExpirationFilterType,
} from "../utils/adminUsers";

import { registerAdminFcmToken } from "../services/pushNotifications";
import { loadAdminUsers, updateAdminUserDocs } from "../services/adminUsersService";

export type { ClientUser } from "../types/admin";

interface AdminPageProps {
  onBack: () => void;
}

export function AdminPage({ onBack }: AdminPageProps) {
  const [isAdmin, setIsAdmin] = useState(false);
  const [isCheckingAuth, setIsCheckingAuth] = useState(!!sessionStorage.getItem("adminSessionToken"));
  const [adminSection, setAdminSection] = useState<"users" | "deploy" | "blocks" | "health" | "bugs" | "push" | "channels" | "popups">(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const t = p.get("tab") || p.get("section");
      if (t && ["users", "deploy", "blocks", "health", "bugs", "push", "channels", "popups"].includes(t)) {
        return t as any;
      }
    }
    return "users";
  });

  // Sincroniza a aba atual na URL (?tab=...). Sem isso, um ?tab= antigo (ex.: link de
  // notificação do Byte "/admin?tab=channels") fica congelado na URL e um F5 restaura
  // a aba VELHA em vez da atual. Com a sincronização: F5 restaura a aba corrente;
  // abrir do zero (sem ?tab=) continua caindo no default "users".
  useEffect(() => {
    try {
      const p = new URLSearchParams(window.location.search);
      if (p.get("tab") === adminSection) return;
      p.set("tab", adminSection);
      const qs = p.toString();
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${qs ? `?${qs}` : ""}`,
      );
    } catch {
      /* histórico indisponível (raro) — aba em memória já mudou, segue o jogo */
    }
  }, [adminSection]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribeAuth: (() => void) | null = null;

    const checkAuth = async () => {
      try {
        const { onAuthStateChanged } = await import("firebase/auth");
        if (cancelled) return;

        // Null de boot antes de authStateReady é transitório: não
        // conclui "não é admin" nem desinscreve (senão a sessão
        // restaurada logo depois nunca reabria o painel).
        let authReadySettled = false;
        let sawUser = false;
        const applyAuth = (user: any) => {
          if (cancelled) return;
          if (user) sawUser = true;
          if (!user && !sawUser && !authReadySettled) return;
          const adminEmails = ["naylanmoreira350@gmail.com", "cbeth761@gmail.com"];
          const email = user?.email?.trim().toLowerCase() || "";
          if (user && adminEmails.includes(email)) {
            sessionStorage.setItem("adminEmail", email);
            sessionStorage.setItem("adminSessionToken", user.uid);
            sessionStorage.setItem("isAdmin", "true");
            setIsAdmin(true);
            registerAdminFcmToken(user.uid, email).catch(() => {});
          } else {
            sessionStorage.removeItem("adminSessionToken");
            sessionStorage.removeItem("adminEmail");
            sessionStorage.removeItem("isAdmin");
            setIsAdmin(false);
          }
          setIsCheckingAuth(false);
        };
        const settle = () => {
          authReadySettled = true;
          applyAuth(auth.currentUser);
        };
        if (typeof (auth as any).authStateReady === "function") {
          (auth as any).authStateReady().then(settle).catch(settle);
        } else {
          authReadySettled = true;
        }
        unsubscribeAuth = onAuthStateChanged(auth, applyAuth);
      } catch (err) {
        if (cancelled) return;
        sessionStorage.removeItem("adminSessionToken");
        sessionStorage.removeItem("adminEmail");
        sessionStorage.removeItem("isAdmin");
        setIsAdmin(false);
        setIsCheckingAuth(false);
      }
    };

    checkAuth();

    return () => {
      cancelled = true;
      if (unsubscribeAuth) {
        unsubscribeAuth();
        unsubscribeAuth = null;
      }
    };
  }, []);
  const migratedExpiredIdsRef = useRef<Set<string>>(new Set());
  const migratedFeeIdsRef = useRef<Set<string>>(new Set());
  const [stats, setStats] = useState({
    total: 0,
    active: 0,
    inactive: 0,
    watchingNow: 0,
    totalDevices: 0
  });
  const [selectedDevicesUser, setSelectedDevicesUser] = useState<ClientUser | null>(null);
  const [selectedHistoryUserId, setSelectedHistoryUserId] = useState<string | null>(null);

  // Client List State
  const [loadingUsers, setLoadingUsers] = useState(true);
  const [usersLoadError, setUsersLoadError] = useState<string | null>(null);
  const [usersList, setUsersList] = useState<ClientUser[]>([]);
  const [searchTerm, setSearchTerm] = useState("");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [selectedNetworkRoot, setSelectedNetworkRoot] = useState<string>("all");
  const [expirationFilter, setExpirationFilter] = useState<ExpirationFilterType>("all");

  // Contadores para os filtros de vencimento
  const expirationFilterCounts = React.useMemo(
    () => countExpirationFilters(usersList),
    [usersList],
  );

  // Lista de clientes filtrada de forma memoizada e consistente
  const filteredUsers = React.useMemo(
    () => filterAdminUsers(usersList, searchTerm, selectedNetworkRoot, expirationFilter),
    [usersList, searchTerm, selectedNetworkRoot, expirationFilter],
  );

  // Mapeia o tamanho das redes de amigos e ancestrais
  const referralCounts = React.useMemo(() => buildReferralCounts(usersList), [usersList]);

  // Lista agregada das redes com amigos originais (raízes)
  const referralNetworks = React.useMemo(() => buildReferralNetworks(usersList), [usersList]);

  const handleCopyClientReferralLink = (client: ClientUser) => {
    const code = client.referralCode || generateReferralCode(client.name, client.email, client.id);
    const link = buildReferralLink(code);
    copyToClipboard(link, `ref-${client.id}`);
  };

  const [lastCreatedUser, setLastCreatedUser] = useState<LastCreatedUser | null>(null);
  const [copiedCredentialField, setCopiedCredentialField] = useState<string | null>(null);
  const [showCredentialPassword, setShowCredentialPassword] = useState(false);

  const handleCopyCredentialText = (text: string, fieldName: string) => {
    if (!text) return;
    try {
      navigator.clipboard?.writeText(text);
      setCopiedCredentialField(fieldName);
      setTimeout(() => {
        setCopiedCredentialField((prev) => (prev === fieldName ? null : prev));
      }, 2000);
    } catch (e) {
      console.warn("Erro ao copiar para clipboard:", e);
    }
  };

  const handleShareWhatsAppCredential = () => {
    if (!lastCreatedUser) return;
    const msg = buildCredentialWhatsAppMessage(lastCreatedUser);
    const url = `https://wa.me/?text=${encodeURIComponent(msg)}`;
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleCopyFullCredentialAccess = () => {
    if (!lastCreatedUser) return;
    const msg = buildCredentialWhatsAppMessage(lastCreatedUser);
    handleCopyCredentialText(msg, "full_message");
  };

  // Revoke Access State
  const [revokeEmail, setRevokeEmail] = useState("");
  const [revokeLoading, setRevokeLoading] = useState(false);
  const [revokeSuccess, setRevokeSuccess] = useState("");
  const [revokeError, setRevokeError] = useState("");
  const [confirmRevokeUser, setConfirmRevokeUser] = useState<ClientUser | null>(null);

  const [quickExtendLoadingId, setQuickExtendLoadingId] = useState<string | null>(null);
  const [recentlyExtended, setRecentlyExtended] = useState<{ id: string; label: string; at: number } | null>(null);
  const [actionSuccessToast, setActionSuccessToast] = useState<string | null>(null);
  const [actionErrorToast, setActionErrorToast] = useState<string | null>(null);
  const [toastLeaving, setToastLeaving] = useState<"success" | "error" | null>(null);
  const [closingModal, setClosingModal] = useState<"viewers" | "revoke" | null>(null);
  const closeAdminModal = (which: "viewers" | "revoke") => {
    setClosingModal(which);
    setTimeout(() => {
      if (which === "viewers") setShowActiveViewersModal(false);
      else setConfirmRevokeUser(null);
      setClosingModal(null);
    }, 180);
  };

  // Estado do Modal de Usuários Assistindo Agora
  const [showActiveViewersModal, setShowActiveViewersModal] = useState(false);
  const [expandedNotesId, setExpandedNotesId] = useState<string | null>(null);

  const copyToClipboard = (text: string, key: string) => {
    navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 2000);
  };

  const loadStats = async () => {
    try {
      const { list, stats: nextStats } = await loadAdminUsers(
        migratedExpiredIdsRef.current,
        migratedFeeIdsRef.current,
      );
      setUsersList(list);
      setStats(nextStats);
      setUsersLoadError(null);
    } catch (err: any) {
      console.error("Erro ao carregar estatísticas", err);
      // Erro de leitura NUNCA vira "0 clientes": mantém lista anterior
      // e mostra causa. permission-denied pós-rules = e-mail admin
      // não verificado no Firebase Auth (isAdmin exige verificado).
      setUsersLoadError(
        err?.code === "permission-denied"
          ? "Sem permissão para ler os clientes. A conta admin precisa estar com o e-mail verificado no Firebase. Os dados não foram apagados."
          : "Não foi possível carregar os clientes agora. Os dados não foram apagados; tente de novo.",
      );
    } finally {
      setLoadingUsers(false);
    }
  };

  useEffect(() => {
    if (isAdmin) {
      loadStats();
      // 5min e só com a aba visível: cada recarga lê a coleção de
      // clientes inteira (+ cofre) — a cada 1min isso drenava a quota
      // diária de leituras do Firestore (RESOURCE_EXHAUSTED 2026-12-26).
      const interval = setInterval(() => {
        if (typeof document === "undefined" || !document.hidden) loadStats();
      }, 5 * 60000);
      return () => clearInterval(interval);
    }
  }, [isAdmin]);


  // Edição de cliente + histórico manual (controller da Fase 3): estado e
  // handlers em useAdminEditUser; toasts e recarga da lista seguem no pai.
  const showActionSuccessToast = (message: string, durationMs: number) => {
    setToastLeaving(null);
    setActionSuccessToast(message);
    setTimeout(() => setToastLeaving("success"), Math.max(0, durationMs - 200));
    setTimeout(() => { setActionSuccessToast(null); setToastLeaving(null); }, durationMs);
  };
  const showActionErrorToast = (message: string, durationMs: number) => {
    setToastLeaving(null);
    setActionErrorToast(message);
    setTimeout(() => setToastLeaving("error"), Math.max(0, durationMs - 200));
    setTimeout(() => { setActionErrorToast(null); setToastLeaving(null); }, durationMs);
  };
  const editUserController = useAdminEditUser({
    onUsersChanged: loadStats,
    onActionSuccessToast: showActionSuccessToast,
    onActionErrorToast: showActionErrorToast,
  });

  const handleRevokeDirect = (user: ClientUser) => {
    setConfirmRevokeUser(user);
  };

  const confirmRevokeAction = async () => {
    if (!confirmRevokeUser) return;
    try {
      await deleteDoc(doc(db, "usuarios", confirmRevokeUser.id));
      try { await deleteDoc(doc(db, "users", confirmRevokeUser.id)); } catch(e){console.warn("Silenced error:", e);}
      setRevokeSuccess(`Acesso de ${confirmRevokeUser.email} revogado com sucesso!`);
      await loadStats();
    } catch (err: any) {
      setRevokeError(getFriendlyErrorMessage(err, "Erro ao revogar acesso do cliente."));
    } finally {
      setConfirmRevokeUser(null);
    }
  };

  const handleRevokeAccess = async (e: React.FormEvent) => {
    e.preventDefault();
    setRevokeLoading(true);
    setRevokeError("");
    setRevokeSuccess("");

    try {
      let q = query(collection(db, "usuarios"), where("email", "==", revokeEmail));
      let snap = await getDocs(q);

      if (snap.empty) {
        const qOld = query(collection(db, "users"), where("email", "==", revokeEmail));
        snap = await getDocs(qOld);
      }

      if (snap.empty) {
        setRevokeError("Nenhum cliente ativo encontrado com esse e-mail.");
        setRevokeLoading(false);
        return;
      }

      for (const document of snap.docs) {
        await deleteDoc(document.ref);
        try { await deleteDoc(doc(db, "usuarios", document.id)); } catch(e){console.warn("Silenced error:", e);}
        try { await deleteDoc(doc(db, "users", document.id)); } catch(e){console.warn("Silenced error:", e);}
      }

      setRevokeSuccess(`Acesso de ${revokeEmail} revogado com sucesso!`);
      setRevokeEmail("");
      await loadStats();
    } catch (err: any) {
      setRevokeError(getFriendlyErrorMessage(err, "Erro ao revogar acesso do cliente."));
    } finally {
      setRevokeLoading(false);
    }
  };

  const handleQuickExtend = async (
    client: ClientUser, 
    hoursToAdd: number, 
    newType: "teste" | "4horas" | "1dia" | "mensal" | "anual" | "30min" | "7dias"
  ) => {
    setQuickExtendLoadingId(client.id);
    try {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      let baseTime = now;
      const wasExpired = getClientExpirationStatus(client, now) === "expired";
      if (client.expirationDate) {
        const prev = new Date(client.expirationDate).getTime();
        // Se ainda não expirou, soma ao tempo restante; se já expirou, renova a partir de agora
        if (!isNaN(prev) && prev > now) {
          baseTime = prev;
        }
      }

      let targetDate: Date;
      if (newType === "anual") {
        targetDate = new Date(baseTime);
        targetDate.setFullYear(targetDate.getFullYear() + 1);
      } else if (newType === "mensal" && hoursToAdd >= 720) {
        targetDate = new Date(baseTime);
        targetDate.setMonth(targetDate.getMonth() + 1);
      } else {
        targetDate = new Date(baseTime + hoursToAdd * 60 * 60 * 1000);
      }

      const durationLabel =
        newType === "anual"
          ? "1 ano"
          : newType === "mensal" && hoursToAdd >= 720
            ? "1 mês"
          : hoursToAdd === 0.5
            ? "30 minutos"
            : hoursToAdd === 1
              ? "1 hora"
              : hoursToAdd === 4
                ? "4 horas"
                : hoursToAdd === 24
                  ? "1 dia"
                  : hoursToAdd === 168
                    ? "7 dias"
                    : `${hoursToAdd} horas`;

      const isTrialExtend = isShortTrialPlan(newType);
      const hadFirstSub = Boolean(client.historySummary?.firstSubscribedAt || client.firstSubscribedAt);
      const eventType: SubscriptionEventType = isTrialExtend
        ? "trial"
        : !hadFirstSub
          ? "first_subscription"
          : wasExpired
            ? "reactivation"
            : "renewal";

      const prevHistory: SubscriptionHistoryEntry[] = Array.isArray(client.subscriptionHistory)
        ? [...client.subscriptionHistory]
        : [];
      const historyEntry = createSubscriptionHistoryEntry({
        type: eventType,
        origin: "manual_admin",
        date: nowIso,
        expirationDate: targetDate.toISOString(),
        plan: newType,
        amount: newType === "mensal" ? (client.monthlyFee || "12,99") : newType === "anual" ? (Number(String(client.monthlyFee || "12,99").replace(",", ".")) * 12).toFixed(2).replace(".", ",") : undefined,
        paymentMethod: "Renovação Manual (Admin)",
        note:
          eventType === "reactivation"
            ? `Cliente voltou e foi renovado manualmente pelo Admin (+${durationLabel})`
            : eventType === "first_subscription"
              ? `1ª assinatura ativada manualmente pelo Admin (+${durationLabel})`
              : isTrialExtend
                ? `Tempo de teste estendido manualmente pelo Admin (+${durationLabel})`
                : `Renovação manual realizada pelo Admin (+${durationLabel})`,
      });
      void prevHistory;
      const updatedHistory = arrayUnion(historyEntry);

      const updates: any = {
        assinatura: "ATIVA",
        subscription: "ACTIVE",
        dataPagamento: nowIso,
        dataExpiracao: targetDate.toISOString(),
        expirationDate: targetDate.toISOString(),
        tipoAcesso: newType,
        accessType: newType,
        lastRenewalAt: nowIso,
        lastPaymentOrigin: "manual_admin",
        lastPaymentMethod: "Renovação Manual (Admin)",
        subscriptionHistory: updatedHistory,
        ...(!isTrialExtend && !hadFirstSub ? { firstSubscribedAt: nowIso } : {}),
      };

      await updateAdminUserDocs(client.id, updates);

      setRecentlyExtended({ id: client.id, label: durationLabel, at: Date.now() });
      setTimeout(() => setRecentlyExtended((prev) => (prev?.id === client.id ? null : prev)), 1500);
      showActionSuccessToast(`Acesso de "${client.name || client.email}" renovado manualmente por mais ${durationLabel}!`, 4000);

      await loadStats();
    } catch (err: any) {
      console.error("Erro ao renovar tempo:", err);
      showActionErrorToast(getFriendlyErrorMessage(err, "Erro ao renovar tempo de acesso."), 5000);
    } finally {
      setQuickExtendLoadingId(null);
    }
  };

  if (isCheckingAuth) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <Loader2 className="w-8 h-8 text-red-600 animate-spin" />
      </div>
    );
  }

  if (!isAdmin) {
    return <AdminLogin onBack={onBack} onAuthenticated={() => setIsAdmin(true)} />;
  }

  return (
    <div className="min-h-screen bg-[#0a0a0a] pb-10 sm:pb-16 pt-[calc(var(--pi-safe-top)+5rem)] px-4 sm:px-8 relative">
      {/* Toast de Notificação de Renovação / Ação */}
      {actionSuccessToast && (
        <div className={`fixed top-6 right-6 z-50 p-4 bg-emerald-600 text-white font-bold text-sm rounded-2xl shadow-2xl shadow-emerald-500/40 flex items-center gap-3 ${toastLeaving === "success" ? "pi-admin-toast-out" : "pi-admin-toast-in"} border border-emerald-400/30`}>
          <CheckCircle2 className="w-5 h-5 text-white shrink-0" />
          <span>{actionSuccessToast}</span>
        </div>
      )}
      {actionErrorToast && (
        <div className={`fixed top-6 right-6 z-50 p-4 bg-red-600 text-white font-bold text-sm rounded-2xl shadow-2xl shadow-red-500/40 flex items-center gap-3 ${toastLeaving === "error" ? "pi-admin-toast-out" : "pi-admin-toast-error"} border border-red-400/30`}>
          <AlertTriangle className="w-5 h-5 text-white shrink-0" />
          <span>{actionErrorToast}</span>
        </div>
      )}

      <div className="w-full max-w-[1680px] mx-auto animate-fade-in">
        
        {/* Header Admin em Cartão */}
        <div className="p-4 sm:p-6 bg-white/5 border border-white/10 rounded-2xl sm:rounded-3xl backdrop-blur-xl mb-6 sm:mb-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 sm:gap-4 min-w-0">
            <div className="p-2.5 sm:p-3 bg-orange-500/10 border border-orange-500/20 rounded-2xl shrink-0">
              <ShieldAlert className="w-6 h-6 sm:w-7 sm:h-7 text-orange-500" />
            </div>
            <div className="min-w-0">
              <h1 className="text-xl sm:text-2xl md:text-3xl font-black tracking-tight text-white truncate">
                Painel Administrativo
              </h1>
              <p className="text-white/50 text-xs sm:text-sm mt-0.5 truncate sm:whitespace-normal">
                Visão geral em tempo real
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 w-full sm:w-auto justify-end shrink-0">
            <button 
              type="button"
              onClick={() => {
                sessionStorage.removeItem("adminSessionToken");
                sessionStorage.removeItem("adminEmail");
                sessionStorage.removeItem("isAdmin");
                setIsAdmin(false);
              }}
              className="flex items-center justify-center gap-2 px-5 py-2.5 bg-red-500/10 hover:bg-red-500/20 text-red-400 hover:text-red-300 border border-red-500/20 rounded-2xl font-semibold text-sm transition-all cursor-pointer min-h-[44px] w-full sm:w-auto"
            >
              <LogOut className="w-4 h-4 shrink-0" />
              <span>Sair do Painel</span>
            </button>
          </div>
        </div>

        {adminSection !== "health" && <EncontreiCookieAlert />}

        {/* Navegação entre Abas do Painel */}
        <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-2 sm:gap-3 mb-8 border-b border-white/10 pb-4 w-full">
          <button
            type="button"
            onClick={() => setAdminSection("users")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer w-full ${
              adminSection === "users"
                ? "bg-orange-600 text-white shadow-lg shadow-orange-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Users className="w-4 h-4 shrink-0" />
            <span className="truncate">
              <span className="hidden md:inline">Gestão de </span>Usuários<span className="hidden sm:inline"> & Assinaturas</span>
            </span>
            <span className="px-1.5 sm:px-2 py-0.5 rounded-full text-[10px] sm:text-xs bg-black/30 font-mono shrink-0">
              {usersList.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setAdminSection("blocks")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer w-full ${
              adminSection === "blocks"
                ? "bg-orange-600 text-white shadow-lg shadow-orange-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Ban className="w-4 h-4 text-red-400 shrink-0" />
            <span className="truncate">
              <span className="hidden md:inline">Conteúdo </span>Bloqueado
            </span>
          </button>

          <button
            type="button"
            onClick={() => setAdminSection("deploy")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer relative w-full ${
              adminSection === "deploy"
                ? "bg-orange-600 text-white shadow-lg shadow-orange-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Server className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="truncate">
              <span className="hidden md:inline">Status de </span>Deploy<span className="hidden lg:inline"> & VPS Oracle</span>
            </span>
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0"></span>
          </button>

          <button
            type="button"
            onClick={() => setAdminSection("health")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer relative w-full ${
              adminSection === "health"
                ? "bg-orange-600 text-white shadow-lg shadow-orange-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Activity className="w-4 h-4 text-blue-400 shrink-0" />
            <span className="truncate">
              <span className="hidden md:inline">Saúde & </span>Scrapers
            </span>
          </button>
          <button
            type="button"
            onClick={() => setAdminSection("bugs")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer relative w-full ${
              adminSection === "bugs"
                ? "bg-red-600 text-white shadow-lg shadow-red-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Bug className="w-4 h-4 text-red-400 shrink-0" />
            <span className="truncate">
              Bugs
            </span>
          </button>
          <button
            type="button"
            onClick={() => setAdminSection("channels")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer relative w-full ${
              adminSection === "channels"
                ? "bg-orange-600 text-white shadow-lg shadow-orange-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Tv className="w-4 h-4 text-orange-400 shrink-0" />
            <span className="truncate">
              TV Ao Vivo
            </span>
          </button>

          <button
            type="button"
            onClick={() => setAdminSection("push")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer relative w-full ${
              adminSection === "push"
                ? "bg-purple-600 text-white shadow-lg shadow-purple-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Bell className="w-4 h-4 text-purple-400 shrink-0" />
            <span className="truncate">
              Push
            </span>
          </button>

          <button
            type="button"
            onClick={() => setAdminSection("popups")}
            className={`flex items-center justify-center gap-1.5 sm:gap-2.5 px-2 sm:px-5 py-2.5 sm:py-3 rounded-2xl font-bold text-xs sm:text-sm transition-all cursor-pointer relative w-full ${
              adminSection === "popups"
                ? "bg-orange-600 text-white shadow-lg shadow-orange-600/30 pi-admin-tab-pop"
                : "bg-white/5 hover:bg-white/10 text-white/60 hover:text-white"
            }`}
          >
            <Megaphone className="w-4 h-4 text-orange-400 shrink-0" />
            <span className="truncate">
              Pop-ups<span className="hidden sm:inline"> & Indicações</span>
            </span>
          </button>
        </div>

        <div key={adminSection} className="pi-admin-section-in">
        {adminSection === "channels" ? (
          <AdminLiveChannels />
        ) : adminSection === "health" ? (
          <>
            <AdminHealthMonitor />
            <AdminHqControl />
            <AdminHqLibrary />
          </>
        ) : adminSection === "deploy" ? (
          <AdminDeployMonitor />
        ) : adminSection === "blocks" ? (
          <ServerBlocksAdmin />
        ) : adminSection === "bugs" ? (
          <AdminBugReports />
        ) : adminSection === "push" ? (
          <AdminPushNotifications />
        ) : adminSection === "popups" ? (
          <AdminPopupsReferrals usersList={usersList} />
        ) : (
          <>
        {usersLoadError && (
          <div role="alert" className="mb-4 rounded-2xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
            <p className="font-semibold">Erro ao carregar clientes — números abaixo não são reais.</p>
            <p className="mt-1">{usersLoadError}</p>
            <button type="button" onClick={() => { setLoadingUsers(true); void loadStats(); }} className="mt-3 rounded-xl bg-red-500/20 px-4 py-2 font-semibold text-red-100">
              Tentar de novo
            </button>
          </div>
        )}
        <AdminUsersDashboard stats={stats} loadingUsers={loadingUsers} onWatchingNowClick={() => setShowActiveViewersModal(true)} />

        <AdminUsersList
          usersList={usersList}
          filteredUsers={filteredUsers}
          loadingUsers={loadingUsers}
          searchTerm={searchTerm}
          onSearchTermChange={setSearchTerm}
          copiedKey={copiedKey}
          onCopyToClipboard={copyToClipboard}
          selectedNetworkRoot={selectedNetworkRoot}
          onSelectedNetworkRootChange={setSelectedNetworkRoot}
          expirationFilter={expirationFilter}
          onExpirationFilterChange={setExpirationFilter}
          expirationFilterCounts={expirationFilterCounts}
          referralCounts={referralCounts}
          referralNetworks={referralNetworks}
          onCopyClientReferralLink={handleCopyClientReferralLink}
          selectedDevicesUser={selectedDevicesUser}
          onSelectedDevicesUserChange={setSelectedDevicesUser}
          selectedHistoryUserId={selectedHistoryUserId}
          onSelectedHistoryUserIdChange={setSelectedHistoryUserId}
          manualHistType={editUserController.manualHistType}
          onManualHistTypeChange={editUserController.setManualHistType}
          manualHistOrigin={editUserController.manualHistOrigin}
          onManualHistOriginChange={editUserController.setManualHistOrigin}
          manualHistDate={editUserController.manualHistDate}
          onManualHistDateChange={editUserController.setManualHistDate}
          manualHistNote={editUserController.manualHistNote}
          onManualHistNoteChange={editUserController.setManualHistNote}
          manualHistSavingId={editUserController.manualHistSavingId}
          onAddManualHistoryEntry={editUserController.handleAddManualHistoryEntry}
          onDeleteHistoryEntry={editUserController.handleDeleteHistoryEntry}
          onOpenEdit={editUserController.handleOpenEdit}
          onRevokeDirect={handleRevokeDirect}
          onQuickExtend={handleQuickExtend}
          quickExtendLoadingId={quickExtendLoadingId}
          recentlyExtended={recentlyExtended}
          expandedNotesId={expandedNotesId}
          onExpandedNotesIdChange={setExpandedNotesId}
        />

        {/* Último Cliente Cadastrado */}
        {lastCreatedUser && (
          <AdminLastClientCard
            user={lastCreatedUser}
            copiedField={copiedCredentialField}
            showPassword={showCredentialPassword}
            onDismiss={() => setLastCreatedUser(null)}
            onCopyCredentialText={handleCopyCredentialText}
            onTogglePassword={() => setShowCredentialPassword(!showCredentialPassword)}
            onShareWhatsApp={handleShareWhatsAppCredential}
            onCopyFullCredential={handleCopyFullCredentialAccess}
          />
        )}

        {/* Cadastro Manual de Usuário (PIX) */}
        <AdminCreateUserForm
          onCreated={async (createdUser) => {
            setLastCreatedUser(createdUser);
            await loadStats();
          }}
        />

          </>
        )}
        </div>

      </div>

      <AdminEditUserModal controller={editUserController} />

      {/* Modal de Usuários Assistindo Agora (Apenas Nome e Bolinha Verde) */}
      {showActiveViewersModal && (
        <div className={`fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md ${closingModal === "viewers" ? "pi-admin-backdrop-out" : "animate-fade-in"}`}>
          <div className={`bg-[#1c1c1e] border border-white/10 rounded-[28px] p-6 sm:p-8 max-w-md w-full shadow-2xl relative ${closingModal === "viewers" ? "pi-admin-modal-out" : "pi-admin-modal-in"}`}>
            <button
              type="button"
              onClick={() => closeAdminModal("viewers")}
              className="absolute top-5 right-5 p-2 text-white/40 hover:text-white hover:bg-white/10 rounded-full transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-center gap-3 mb-6">
              <div className="p-3 bg-orange-500 text-white rounded-2xl shadow-lg shadow-orange-500/30 animate-pulse">
                <Activity className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-xl font-bold text-white flex items-center gap-2">
                  <span>Assistindo Agora</span>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-black bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                    {stats.watchingNow}
                  </span>
                </h3>
                <p className="text-xs text-white/50">Player aberto agora</p>
              </div>
            </div>

            {/* Lista dos Usuários Ativos (Apenas Nome + Bolinha Verde) */}
            <div className="max-h-[360px] overflow-y-auto space-y-2 pr-1 custom-scrollbar">
              {(() => {
                // Mesma regra do contador e da lista: lease vivo.
                const activeUsers = usersList.filter(isWatchingNow);

                if (activeUsers.length === 0) {
                  return (
                    <div className="text-center py-8 text-white/40 text-sm pi-admin-empty-in">
                      Nenhum usuário assistindo no momento.
                    </div>
                  );
                }

                return activeUsers.map(user => {
                  const initial = (user.name || user.email || "U").trim().charAt(0).toUpperCase();
                  return (
                    <div 
                      key={user.id}
                      className="flex items-center justify-between p-3.5 rounded-2xl bg-white/5 hover:bg-white/10 border border-white/5 transition-all"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {/* Avatar */}
                        <div className="w-10 h-10 rounded-full bg-gradient-to-tr from-orange-600 to-orange-400 flex items-center justify-center font-bold text-white text-sm shrink-0 shadow-md">
                          {initial}
                        </div>
                        {/* Apenas o Nome do Usuário */}
                        <span className="min-w-0">
                          <span className="block font-bold text-white text-sm truncate">
                            {user.name || user.email.split("@")[0] || "Usuário"}
                          </span>
                          <span className="block text-[11px] text-white/50 truncate">
                            {`Assistindo em ${(user.playbackNowDevices || []).map((d) => d.label).join(" + ")}`}
                          </span>
                        </span>
                      </div>

                      {/* Bolinha Verde */}
                      <span className="relative flex h-3 w-3 shrink-0 ml-3" title="Online agora">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                        <span className="relative inline-flex rounded-full h-3 w-3 bg-emerald-500"></span>
                      </span>
                    </div>
                  );
                });
              })()}
            </div>

            <div className="mt-6 pt-4 border-t border-white/5 flex justify-end">
              <button
                type="button"
                onClick={() => closeAdminModal("viewers")}
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-white font-bold text-sm transition-all cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal de Confirmação de Revogação */}
      {isAdmin && <AdminMascotWidget onSelectSection={setAdminSection} />}

      {confirmRevokeUser && (
        <div className={`fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md ${closingModal === "revoke" ? "pi-admin-backdrop-out" : "animate-fade-in"}`}>
          <div className={`bg-[#1c1c1e] border border-white/10 rounded-[28px] p-6 sm:p-8 max-w-md w-full shadow-2xl relative ${closingModal === "revoke" ? "pi-admin-modal-out" : "pi-admin-modal-in"}`}>
            <button
              type="button"
              onClick={() => closeAdminModal("revoke")}
              className="absolute top-5 right-5 p-2 text-white/40 hover:text-white hover:bg-white/10 rounded-full transition-colors"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex items-center gap-3 mb-6">
              <div className="p-3 bg-red-500/20 text-red-500 rounded-2xl">
                <ShieldAlert className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-xl font-bold text-white">Revogar Acesso</h3>
                <p className="text-xs text-white/50">{confirmRevokeUser.name || confirmRevokeUser.email}</p>
              </div>
            </div>

            <p className="text-white/80 text-sm mb-6 leading-relaxed">
              Tem certeza que deseja revogar o acesso de <strong className="text-white">{confirmRevokeUser.name ? `${confirmRevokeUser.name} (${confirmRevokeUser.email})` : confirmRevokeUser.email}</strong>?
              <br/><br/>
              <span className="text-red-400">O cliente perderá acesso imediatamente. A exclusão é permanente (histórico e dados do cadastro somem, sem desfazer).</span>
            </p>

            <div className="flex items-center justify-end gap-3 pt-4 border-t border-white/5">
              <button
                type="button"
                onClick={() => closeAdminModal("revoke")}
                className="px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-white/70 hover:text-white text-sm font-semibold transition-colors"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => { void confirmRevokeAction(); closeAdminModal("revoke"); }}
                className="px-6 py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-bold transition-all shadow-lg shadow-red-600/30 flex items-center gap-2"
              >
                Sim, Revogar Acesso
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
