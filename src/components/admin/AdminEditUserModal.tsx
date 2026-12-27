import React, { useState } from "react";
import { Check, DollarSign, Key, Loader2, Percent, Plus, Timer, X } from "lucide-react";
import { doc, updateDoc, arrayUnion, getDoc } from "firebase/firestore";
import { getAuth, signInWithEmailAndPassword, updateEmail, updatePassword } from "firebase/auth";
import { initializeApp, deleteApp } from "firebase/app";
import { db, firebaseConfig } from "../../services/firebase";
import { getFriendlyErrorMessage } from "../../utils/errorTranslator";
import {
  createSubscriptionHistoryEntry,
  formatDatePtBr,
  isShortTrialPlan,
  type PaymentOrigin,
  type SubscriptionEventType,
  type SubscriptionHistoryEntry,
} from "../../utils/subscriptionHistory";
import {
  getClientExpirationStatus,
  parseCurrencyInput,
  formatCurrencyDisplay,
  formatIsoToLocalInput,
} from "../../utils/adminUsers";
import type { ClientUser } from "../../types/admin";
import { registerClientPasswordAdmin } from "../../services/passwordVaultClient";

interface UseAdminEditUserOptions {
  // Recarrega a lista de clientes no pai (loadStats) após salvar edição
  // ou registrar/remover evento manual do histórico.
  onUsersChanged: () => Promise<void>;
  // Toasts de ação do pai, com a mesma duração de exibição de antes.
  onActionSuccessToast: (message: string, durationMs: number) => void;
  onActionErrorToast: (message: string, durationMs: number) => void;
}

// Estado e handlers de edição de cliente + histórico manual (Fase 3 da
// refatoração): viviam inline no AdminPage. O formulário de evento manual
// fica no drawer da lista (AdminUsersList) e o modal de edição é o
// AdminEditUserModal abaixo — os dois consomem este mesmo controller,
// preservando a seleção/estado compartilhados sem contexto global.
export function useAdminEditUser({ onUsersChanged, onActionSuccessToast, onActionErrorToast }: UseAdminEditUserOptions) {
  const [manualHistType, setManualHistType] = useState<SubscriptionEventType>("renewal");
  const [manualHistOrigin, setManualHistOrigin] = useState<PaymentOrigin>("manual_admin");
  const [manualHistDate, setManualHistDate] = useState<string>(() => new Date().toISOString().split("T")[0]);
  const [manualHistNote, setManualHistNote] = useState<string>("");
  const [manualHistSavingId, setManualHistSavingId] = useState<string | null>(null);

  // Edit User State
  const [editingUser, setEditingUser] = useState<ClientUser | null>(null);
  const [editEmail, setEditEmail] = useState("");
  const [editName, setEditName] = useState("");
  const [editPassword, setEditPassword] = useState("");
  const [editMonthlyPrice, setEditMonthlyPrice] = useState<"9.90" | "12.99" | "13.00" | "17.00">("12.99");
  const [editAccessType, setEditAccessType] = useState<"mensal" | "anual" | "teste" | "vitalicio" | "4horas" | "1dia" | "30min" | "7dias">("mensal");
  const [editExpirationDate, setEditExpirationDate] = useState("");
  const [editLoading, setEditLoading] = useState(false);
  const [editError, setEditError] = useState("");
  const [editSuccess, setEditSuccess] = useState("");
  const [editNotes, setEditNotes] = useState("");
  const [editFixedDiscount, setEditFixedDiscount] = useState<number>(0);
  const [editOneTimeDiscount, setEditOneTimeDiscount] = useState<number>(0);
  const [editFixedDiscountStr, setEditFixedDiscountStr] = useState<string>("0,00");
  const [editOneTimeDiscountStr, setEditOneTimeDiscountStr] = useState<string>("0,00");

  const handleOpenEdit = (user: ClientUser) => {
    setEditingUser(user);
    setEditName(user.name || "");
    setEditEmail(user.email || "");
    setEditPassword(user.initialPassword || "");
    setEditAccessType(user.accessType || "mensal");
    // Plus (17) e base antigo (13) precisam sobreviver à edição: salvar
    // qualquer campo não pode rebaixar plano nem mudar a tarifa sozinho.
    setEditMonthlyPrice(
      user.plano === "plus" || user.monthlyFee?.includes("17") ? "17.00"
      : user.monthlyFee?.includes("9,90") || user.monthlyFee?.includes("9.90") ? "9.90"
      : user.monthlyFee?.includes("13") ? "13.00"
      : "12.99"
    );
    setEditExpirationDate(formatIsoToLocalInput(user.expirationDate));
    setEditNotes(user.notes || "");
    const fixed = user.fixedDiscount || 0;
    setEditFixedDiscount(fixed);
    setEditFixedDiscountStr(fixed > 0 ? formatCurrencyDisplay(fixed) : "0,00");

    const oneTime = user.oneTimeDiscount || 0;
    setEditOneTimeDiscount(oneTime);
    setEditOneTimeDiscountStr(oneTime > 0 ? formatCurrencyDisplay(oneTime) : "0,00");
    setEditError("");
    setEditSuccess("");
  };

  const applyQuickEditDuration = (
    hours: number | "vitalicio",
    type: "teste" | "4horas" | "1dia" | "mensal" | "vitalicio" | "30min" | "7dias"
  ) => {
    setEditAccessType(type);
    if (type === "vitalicio" || hours === "vitalicio") {
      const vit = new Date();
      vit.setFullYear(2099);
      setEditExpirationDate(formatIsoToLocalInput(vit.toISOString()));
      return;
    }

    const now = Date.now();
    let baseTime = now;
    if (editExpirationDate) {
      const parsed = new Date(editExpirationDate).getTime();
      if (!isNaN(parsed) && parsed > now) {
        baseTime = parsed;
      }
    }

    const target = new Date(baseTime + hours * 60 * 60 * 1000);
    setEditExpirationDate(formatIsoToLocalInput(target.toISOString()));
  };

  const applyFromNow = (
    hours: number,
    type: "teste" | "4horas" | "1dia" | "mensal" | "30min" | "7dias"
  ) => {
    setEditAccessType(type);
    const target = new Date(Date.now() + hours * 60 * 60 * 1000);
    setEditExpirationDate(formatIsoToLocalInput(target.toISOString()));
  };

  const handleAddManualHistoryEntry = async (client: ClientUser) => {
    setManualHistSavingId(client.id);
    try {
      const parsedDate = manualHistDate
        ? new Date(`${manualHistDate}T12:00:00`)
        : new Date();
      const validIso = !isNaN(parsedDate.getTime())
        ? parsedDate.toISOString()
        : new Date().toISOString();

      const prevHistory: SubscriptionHistoryEntry[] = Array.isArray(client.subscriptionHistory)
        ? [...client.subscriptionHistory]
        : [];

      const defaultNoteMap: Record<SubscriptionEventType, string> = {
        joined: "Entrada do cliente no aplicativo",
        first_subscription:
          manualHistOrigin === "app"
            ? "1ª assinatura paga pelo App (Asaas)"
            : "1ª assinatura liberada manualmente pelo Admin",
        renewal:
          manualHistOrigin === "app"
            ? "Renovação paga pelo App (Asaas)"
            : "Renovação feita manualmente pelo Admin",
        reactivation:
          manualHistOrigin === "app"
            ? "Voltou a assinar e pagou pelo App"
            : "Voltou a assinar com renovação manual do Admin",
        not_renewed: "Mês em que o cliente não renovou a assinatura",
        revoked: "Assinatura cancelada/revogada",
        cancellation: "Renovação cancelada pelo cliente (acesso até o fim do período)",
        plus_upgrade: "Upgrade p/ o Plano Plus pagando só a diferença do ciclo",
        trial: "Período de teste liberado",
      };

      const entry = createSubscriptionHistoryEntry({
        type: manualHistType,
        origin: manualHistType === "not_renewed" ? "system" : manualHistOrigin,
        date: validIso,
        plan: client.accessType || "mensal",
        amount: client.monthlyFee,
        paymentMethod:
          manualHistType === "not_renewed"
            ? "Não renovou no mês"
            : manualHistOrigin === "app"
              ? "Pagamento pelo App (Asaas)"
              : "Renovação Manual (Admin)",
        note: manualHistNote.trim() || defaultNoteMap[manualHistType],
      });

      void prevHistory;
      const updates: any = {
        // arrayUnion: não sobrescreve entrada que pagamento/outro admin
        // gravou enquanto a lista estava aberta (array velho apagava).
        subscriptionHistory: arrayUnion(entry),
      };
      if (
        manualHistType === "first_subscription" ||
        manualHistType === "renewal" ||
        manualHistType === "reactivation"
      ) {
        updates.lastPaymentOrigin = manualHistOrigin;
        updates.lastRenewalAt = validIso;
        if (manualHistType === "first_subscription" || !client.firstSubscribedAt) {
          updates.firstSubscribedAt = validIso;
        }
      }

      await updateDoc(doc(db, "usuarios", client.id), updates);
      try {
        await updateDoc(doc(db, "users", client.id), updates);
      } catch {}

      setManualHistNote("");
      onActionSuccessToast(`Registro histórico adicionado para "${client.name || client.email}"!`, 4000);
      await onUsersChanged();
    } catch (err: any) {
      onActionErrorToast(getFriendlyErrorMessage(err, "Erro ao salvar registro no histórico."), 5000);
    } finally {
      setManualHistSavingId(null);
    }
  };

  const handleDeleteHistoryEntry = async (client: ClientUser, entryId: string) => {
    setManualHistSavingId(client.id);
    try {
      // Lê fresco: filtrar o array velho da lista apagava entradas novas.
      let prevHistory: SubscriptionHistoryEntry[] = Array.isArray(client.subscriptionHistory)
        ? client.subscriptionHistory
        : [];
      try {
        const snap = await getDoc(doc(db, "usuarios", client.id));
        if (snap.exists() && Array.isArray(snap.data()?.subscriptionHistory)) {
          prevHistory = snap.data().subscriptionHistory;
        }
      } catch { /* usa o da lista */ }
      const updatedHistory = prevHistory.filter((h) => h && h.id !== entryId);
      await updateDoc(doc(db, "usuarios", client.id), {
        subscriptionHistory: updatedHistory,
      });
      try {
        await updateDoc(doc(db, "users", client.id), {
          subscriptionHistory: updatedHistory,
        });
      } catch {}
      onActionSuccessToast("Registro removido do histórico.", 3500);
      await onUsersChanged();
    } catch (err: any) {
      onActionErrorToast(getFriendlyErrorMessage(err, "Erro ao remover registro do histórico."), 5000);
    } finally {
      setManualHistSavingId(null);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setEditLoading(true);
    setEditError("");
    setEditSuccess("");

    const trimmedName = editName.trim();
    const trimmedEmail = editEmail.trim();
    const trimmedPass = editPassword.trim();

    if (!trimmedEmail) {
      setEditError("O e-mail não pode ficar em branco.");
      setEditLoading(false);
      return;
    }

    if (trimmedPass && trimmedPass.length < 6) {
      setEditError("A senha deve conter no mínimo 6 caracteres.");
      setEditLoading(false);
      return;
    }

    try {
      // 1. Atualiza na coleção 'usuarios' do Firestore
      const updates: any = {
        email: trimmedEmail,
        tipoAcesso: editAccessType,
        accessType: editAccessType,
        notes: editNotes,
        fixedDiscount: editFixedDiscount,
        oneTimeDiscount: editOneTimeDiscount,
      };
      if (trimmedName !== undefined) {
        updates.nome = trimmedName;
      }
      // Senha não vai no documento: cofre criptografado, após o Auth.

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const prevExpMs = editingUser.expirationDate ? new Date(editingUser.expirationDate).getTime() : 0;
      const wasExpiredBeforeEdit = getClientExpirationStatus(editingUser, nowMs) === "expired";
      let newExpIsoForHistory: string | null = null;

      if (editAccessType === "vitalicio") {
        const vit = new Date();
        vit.setFullYear(2099);
        updates.dataExpiracao = vit.toISOString();
        updates.expirationDate = vit.toISOString();
        updates.assinatura = "ATIVA";
        updates.subscription = "ACTIVE";
        if (editingUser.accessType !== "vitalicio") {
          newExpIsoForHistory = vit.toISOString();
        }
      } else if (editExpirationDate) {
        const expDate = new Date(editExpirationDate);
        if (!isNaN(expDate.getTime())) {
          updates.dataExpiracao = expDate.toISOString();
          updates.expirationDate = expDate.toISOString();
          if (expDate.getTime() > nowMs) {
            updates.assinatura = "ATIVA";
            updates.subscription = "ACTIVE";
            // Se estendeu o vencimento em relação ao anterior (ou reativou conta expirada), registra renovação manual
            if (!prevExpMs || isNaN(prevExpMs) || expDate.getTime() > prevExpMs + 60 * 60 * 1000 || wasExpiredBeforeEdit) {
              newExpIsoForHistory = expDate.toISOString();
            }
          } else {
            updates.assinatura = "EXPIRADA";
            updates.subscription = "INACTIVE";
          }
        }
      }

      if (editAccessType === "mensal" || editAccessType === "anual") {
        // Anual (+1Ano) também tem mensalidade-base e plano: antes a
        // seção sumia e salvar qualquer campo apagava o valor.
        updates.valorMensalidade = Number(editMonthlyPrice);
        updates.valor = editMonthlyPrice.replace(".", ",");
        // plano acompanha o valor nos dois sentidos: transferir pro
        // 17 grava "plus" (libera download/telas Plus) e voltar pro
        // 12,99/13/9,90 grava "standard" (não fica Plus de graça).
        updates.plano = editMonthlyPrice === "17.00" ? "plus" : "standard";
      } else {
        updates.valorMensalidade = null;
        updates.valor = null;
        updates.plano = null;
      }

      if (newExpIsoForHistory) {
        const isTrialEdit = isShortTrialPlan(editAccessType);
        const hadFirstSub = Boolean(editingUser.historySummary?.firstSubscribedAt || editingUser.firstSubscribedAt);
        const evType: SubscriptionEventType = isTrialEdit
          ? "trial"
          : !hadFirstSub
            ? "first_subscription"
            : wasExpiredBeforeEdit
              ? "reactivation"
              : "renewal";
        const feeTxt = editAccessType === "mensal" || editAccessType === "anual" ? editMonthlyPrice.replace(".", ",") : undefined;
        const prevHistory: SubscriptionHistoryEntry[] = Array.isArray(editingUser.subscriptionHistory)
          ? [...editingUser.subscriptionHistory]
          : [];
        const newEntry = createSubscriptionHistoryEntry({
          type: evType,
          origin: "manual_admin",
          date: nowIso,
          expirationDate: newExpIsoForHistory,
          plan: editAccessType,
          amount: feeTxt,
          paymentMethod: "Renovação Manual (Admin)",
          note:
            evType === "reactivation"
              ? `Cliente voltou e teve o vencimento renovado manualmente pelo Admin (até ${formatDatePtBr(newExpIsoForHistory)})`
              : evType === "first_subscription"
                ? `1ª assinatura definida manualmente pelo Admin (até ${formatDatePtBr(newExpIsoForHistory)})`
                : `Vencimento renovado manualmente pelo Admin (até ${formatDatePtBr(newExpIsoForHistory)})`,
        });
        void prevHistory;
        updates.subscriptionHistory = arrayUnion(newEntry);
        updates.dataPagamento = nowIso;
        updates.lastRenewalAt = nowIso;
        updates.lastPaymentOrigin = "manual_admin";
        updates.lastPaymentMethod = "Renovação Manual (Admin)";
        if (!isTrialEdit && !hadFirstSub) {
          updates.firstSubscribedAt = nowIso;
        }
      }

      await updateDoc(doc(db, "usuarios", editingUser.id), updates);
      try {
        await updateDoc(doc(db, "users", editingUser.id), updates);
      } catch(e){console.warn("Silenced error:", e);}

      // 2. Sincroniza e-mail/senha no Firebase Auth via app temporário.
      // Sem a senha atual conhecida não dá p/ trocar no Auth: avisar em
      // vez de fingir sucesso (Firestore muda, login continua o antigo).
      const oldPass = editingUser.initialPassword;
      const wantsAuthChange =
        trimmedEmail !== editingUser.email || (trimmedPass && trimmedPass !== oldPass);
      if (wantsAuthChange && !oldPass) {
        setEditError("Dados salvos no painel, mas NÃO foi possível trocar e-mail/senha do login: a senha atual do cliente não é conhecida. O login continua com e-mail/senha antigos.");
        await onUsersChanged();
        setEditLoading(false);
        return;
      }
      if (oldPass) {
        let tempApp: any = null;
        try {
          const tempAppName = `editAuth_${Date.now()}`;
          tempApp = initializeApp(firebaseConfig, tempAppName);
          const tempAuth = getAuth(tempApp);

          const userCred = await signInWithEmailAndPassword(tempAuth, editingUser.email, oldPass);
          
          if (trimmedPass && trimmedPass !== oldPass) {
            await updatePassword(userCred.user, trimmedPass);
          }
          
          if (trimmedEmail !== editingUser.email) {
            await updateEmail(userCred.user, trimmedEmail);
          }
        } catch (authErr: any) {
          console.warn("[AdminPage] Falha ao sincronizar alteração no Firebase Auth:", authErr);
          if (wantsAuthChange) {
            // E-mail OU senha: qualquer falha aqui significa login antigo
            // valendo — sucesso seria mentira e trancaria o cliente fora
            // com a senha nova que o painel mostra.
            const msg = authErr?.code === "auth/email-already-in-use"
              ? "Este novo e-mail já está cadastrado em outra conta."
              : authErr?.code === "auth/requires-recent-login"
              ? "O Firebase exigiu recadastro. Recomendado criar um novo usuário com o e-mail oficial."
              : authErr?.code === "auth/wrong-password" || authErr?.code === "auth/invalid-credential"
              ? "A senha atual registrada não confere com o login — troca não aplicada no Firebase Auth."
              : (authErr?.message || "Erro de sincronização de login.");
            setEditError(`Aviso: Os dados foram salvos no painel, mas o login oficial no Firebase Auth falhou: ${msg}`);
            await onUsersChanged();
            setEditLoading(false);
            return;
          }
        } finally {
          if (tempApp) {
            try { await deleteApp(tempApp); } catch(e){console.warn("Silenced error:", e);}
          }
        }
      }

      // Senha nova no cofre (criptografada), depois do login trocado.
      // Falha aqui não desfaz o login: avisa que o painel ficou sem a
      // cópia nova em vez de mostrar sucesso completo.
      if (trimmedPass && trimmedPass !== oldPass) {
        const vaultResult = await registerClientPasswordAdmin(editingUser.id, trimmedPass);
        if (!vaultResult.ok) {
          setEditError(`Login atualizado, mas a senha nova NÃO foi registrada no cofre: ${vaultResult.error}`);
          await onUsersChanged();
          setEditLoading(false);
          return;
        }
      }

      setEditSuccess("Dados e tempo de acesso atualizados com sucesso!");
      await onUsersChanged();
      setTimeout(() => {
        setEditingUser(null);
        setEditSuccess("");
      }, 1000);
    } catch (err: any) {
      setEditError(getFriendlyErrorMessage(err, "Erro ao atualizar dados do cliente."));
    } finally {
      setEditLoading(false);
    }
  };

  return {
    // Histórico manual (formulário no drawer da lista)
    manualHistType, setManualHistType,
    manualHistOrigin, setManualHistOrigin,
    manualHistDate, setManualHistDate,
    manualHistNote, setManualHistNote,
    manualHistSavingId,
    handleAddManualHistoryEntry,
    handleDeleteHistoryEntry,
    // Modal de edição
    editingUser, setEditingUser,
    editEmail, setEditEmail,
    editName, setEditName,
    editPassword, setEditPassword,
    editMonthlyPrice, setEditMonthlyPrice,
    editAccessType, setEditAccessType,
    editExpirationDate, setEditExpirationDate,
    editLoading,
    editError,
    editSuccess,
    editNotes, setEditNotes,
    editFixedDiscount, setEditFixedDiscount,
    editOneTimeDiscount, setEditOneTimeDiscount,
    editFixedDiscountStr, setEditFixedDiscountStr,
    editOneTimeDiscountStr, setEditOneTimeDiscountStr,
    handleOpenEdit,
    applyQuickEditDuration,
    applyFromNow,
    handleSaveEdit,
  };
}

export type AdminEditUserController = ReturnType<typeof useAdminEditUser>;

// Modal de edição de credenciais/acesso do cliente (JSX movido verbatim
// do AdminPage; DOM, classes e handlers idênticos).
export function AdminEditUserModal({ controller }: { controller: AdminEditUserController }) {
  const {
    editingUser, setEditingUser,
    editEmail, setEditEmail,
    editName, setEditName,
    editPassword, setEditPassword,
    editMonthlyPrice, setEditMonthlyPrice,
    editAccessType, setEditAccessType,
    editExpirationDate, setEditExpirationDate,
    editLoading,
    editError,
    editSuccess,
    editNotes, setEditNotes,
    editFixedDiscount, setEditFixedDiscount,
    editOneTimeDiscount, setEditOneTimeDiscount,
    editFixedDiscountStr, setEditFixedDiscountStr,
    editOneTimeDiscountStr, setEditOneTimeDiscountStr,
    applyQuickEditDuration,
    applyFromNow,
    handleSaveEdit,
  } = controller;

  const [closingEdit, setClosingEdit] = React.useState(false);
  const closeEditTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => () => {
    if (closeEditTimerRef.current) clearTimeout(closeEditTimerRef.current);
  }, []);
  React.useEffect(() => {
    setClosingEdit(false);
    if (closeEditTimerRef.current) {
      clearTimeout(closeEditTimerRef.current);
      closeEditTimerRef.current = null;
    }
  }, [editingUser]);
  const closeEditModal = () => {
    if (closingEdit) return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setEditingUser(null);
      return;
    }
    setClosingEdit(true);
    if (closeEditTimerRef.current) clearTimeout(closeEditTimerRef.current);
    closeEditTimerRef.current = setTimeout(() => {
      closeEditTimerRef.current = null;
      setClosingEdit(false);
      setEditingUser(null);
    }, 180);
  };

  return (
    <>
      {/* Modal de Edição de Credenciais */}
      {editingUser && (
        <div className={`fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-4 bg-black/80 backdrop-blur-md ${closingEdit ? "pi-admin-backdrop-out" : "animate-fade-in"}`}>
          <div className={`bg-[#1c1c1e] border border-white/10 rounded-2xl p-3.5 sm:p-5 max-w-md w-full shadow-2xl relative flex flex-col ${closingEdit ? "pi-admin-modal-out" : "pi-admin-modal-in"} max-h-[85dvh] sm:max-h-[90vh]`}>
            {/* Cabeçalho do Modal */}
            <div className="flex items-center justify-between gap-2 mb-2.5 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-2 bg-orange-500/20 text-orange-500 rounded-xl shrink-0">
                  <Key className="w-4 h-4 sm:w-5 sm:h-5" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-base sm:text-lg font-bold text-white leading-tight">Editar Acesso</h3>
                  <p className="text-xs text-white/50 truncate max-w-[200px] sm:max-w-xs">{editingUser.name || editingUser.email}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeEditModal}
                className="p-1.5 text-white/40 hover:text-white hover:bg-white/10 rounded-full transition-colors shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="flex flex-col flex-1 min-h-0">
              <div className="overflow-y-auto custom-scrollbar p-1 flex-1 space-y-3">
              {editSuccess && (
                <div className="mb-2.5 py-1.5 px-3 bg-green-500/10 border border-green-500/20 rounded-xl text-green-400 text-xs font-medium shrink-0 pi-admin-success-pop">
                  ✅ {editSuccess}
                </div>
              )}

              {editError && (
                <div className="mb-2.5 py-1.5 px-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 text-xs font-medium shrink-0 pi-admin-error-shake">
                  ❌ {editError}
                </div>
              )}

              <div className="space-y-2.5 shrink-0">
                {/* Nome e E-mail em 2 Colunas */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label className="block text-white/60 text-[10px] font-bold uppercase tracking-wider mb-1">Nome</label>
                  <input
                    type="text"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    className="w-full bg-white/5 border border-white/10 py-1.5 px-2.5 text-white rounded-lg focus:outline-none focus:ring-1 focus:ring-orange-500 text-xs font-medium"
                    placeholder="Nome (opcional)"
                  />
                </div>

                <div>
                  <label className="block text-white/60 text-[10px] font-bold uppercase tracking-wider mb-1">E-mail</label>
                  <input
                    type="email"
                    value={editEmail}
                    onChange={(e) => setEditEmail(e.target.value)}
                    required
                    className="w-full bg-white/5 border border-white/10 py-1.5 px-2.5 text-white rounded-lg focus:outline-none focus:ring-1 focus:ring-orange-500 text-xs font-medium"
                    placeholder="cliente@email.com"
                  />
                </div>
              </div>

              {/* Senha */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-white/60 text-[10px] font-bold uppercase tracking-wider">Nova Senha</label>
                  <span className="text-[10px] text-white/40">Vazio = manter atual</span>
                </div>
                <input
                  type="text"
                  value={editPassword}
                  onChange={(e) => setEditPassword(e.target.value)}
                  className="w-full bg-white/5 border border-white/10 py-1.5 px-2.5 text-white rounded-lg focus:outline-none focus:ring-1 focus:ring-orange-500 text-xs font-mono"
                  placeholder="Digite nova senha ou mantenha atual"
                />
              </div>

              {/* Programação de Tempo & Duração do Teste / Acesso */}
              <div className="p-2.5 rounded-xl bg-black/40 border border-white/10 space-y-2">
                <div className="flex items-center justify-between">
                  <label className="text-white/80 text-[10px] sm:text-[11px] font-bold uppercase tracking-wider flex items-center gap-1.5">
                    <Timer className="w-3.5 h-3.5 text-orange-400" />
                    Tempo de Uso / Duração
                  </label>

                  {/* Indicador de Status Atual */}
                  {(() => {
                    if (editAccessType === "vitalicio") {
                      return (
                        <span className="px-2 py-0.5 rounded-full text-[9px] sm:text-[10px] font-bold bg-purple-500/20 text-purple-300 border border-purple-500/30">
                          Acesso Vitalício
                        </span>
                      );
                    }
                    if (!editExpirationDate) {
                      return (
                        <span className="px-2 py-0.5 rounded-full text-[9px] sm:text-[10px] font-bold bg-white/10 text-white/50">
                          Sem data definida
                        </span>
                      );
                    }
                    const exp = new Date(editExpirationDate).getTime();
                    const isExp = isNaN(exp) ? false : exp <= Date.now();
                    return (
                      <span className={`px-2 py-0.5 rounded-full text-[9px] sm:text-[10px] font-bold ${
                        isExp 
                          ? 'bg-red-500/20 text-red-400 border border-red-500/30 motion-safe:animate-pulse'
                          : 'bg-green-500/20 text-green-400 border border-green-500/30'
                      }`}>
                        {isExp ? 'Expirado' : 'Válido / Ativo'}
                      </span>
                    );
                  })()}
                </div>

                {/* Seleção de Duração / Plano em Grade Compacta */}
                <div className="grid grid-cols-4 sm:grid-cols-7 gap-1.5 sm:gap-1">
                  <button
                    type="button"
                    onClick={() => applyFromNow(0.5, '30min')}
                    className={`py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-center truncate ${
                      editAccessType === '30min'
                        ? 'bg-emerald-500 text-white shadow-sm'
                        : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    30 Min
                  </button>
                  <button
                    type="button"
                    onClick={() => applyFromNow(1, 'teste')}
                    className={`py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-center truncate ${
                      editAccessType === 'teste'
                        ? 'bg-amber-500 text-white shadow-sm'
                        : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    1h Teste
                  </button>
                  <button
                    type="button"
                    onClick={() => applyFromNow(4, '4horas')}
                    className={`py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-center truncate ${
                      editAccessType === '4horas'
                        ? 'bg-orange-500 text-white shadow-sm'
                        : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    4 Horas
                  </button>
                  <button
                    type="button"
                    onClick={() => applyFromNow(24, '1dia')}
                    className={`py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-center truncate ${
                      editAccessType === '1dia'
                        ? 'bg-teal-500 text-white shadow-sm'
                        : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    1 Dia
                  </button>
                  <button
                    type="button"
                    onClick={() => applyFromNow(168, '7dias')}
                    className={`py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-center truncate ${
                      editAccessType === '7dias'
                        ? 'bg-cyan-500 text-white shadow-sm'
                        : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    7 Dias
                  </button>
                  <button
                    type="button"
                    onClick={() => applyFromNow(720, 'mensal')}
                    className={`py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-center truncate ${
                      editAccessType === 'mensal'
                        ? 'bg-blue-500 text-white shadow-sm'
                        : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    Mensal
                  </button>
                  <button
                    type="button"
                    onClick={() => applyQuickEditDuration('vitalicio', 'vitalicio')}
                    className={`py-1.5 px-0.5 rounded-lg text-[10px] font-bold transition-all text-center truncate ${
                      editAccessType === 'vitalicio'
                        ? 'bg-purple-500 text-white shadow-sm'
                        : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    Vitalício
                  </button>
                </div>

                {/* Extensão Rápida (+ Tempo) */}
                <div className="flex items-center gap-1.5 pt-1.5 border-t border-white/5">
                  <span className="text-white/40 text-[10px] font-bold shrink-0 flex items-center gap-0.5">
                    <Plus className="w-2.5 h-2.5 text-orange-400" />
                    Somar:
                  </span>
                  <div className="grid grid-cols-5 gap-1 flex-1">
                    <button
                      type="button"
                      onClick={() => applyQuickEditDuration(0.5, '30min')}
                      className="py-1 px-1 rounded-md bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/20 text-[10px] font-bold text-center"
                    >
                      +30 Min
                    </button>
                    <button
                      type="button"
                      onClick={() => applyQuickEditDuration(1, 'teste')}
                      className="py-1 px-1 rounded-md bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/20 text-[10px] font-bold text-center"
                    >
                      +1h
                    </button>
                    <button
                      type="button"
                      onClick={() => applyQuickEditDuration(4, '4horas')}
                      className="py-1 px-1 rounded-md bg-orange-500/10 hover:bg-orange-500/20 text-orange-300 border border-orange-500/20 text-[10px] font-bold text-center"
                    >
                      +4 Horas
                    </button>
                    <button
                      type="button"
                      onClick={() => applyQuickEditDuration(24, '1dia')}
                      className="py-1 px-1 rounded-md bg-teal-500/10 hover:bg-teal-500/20 text-teal-300 border border-teal-500/20 text-[10px] font-bold text-center"
                    >
                      +1 Dia
                    </button>
                    <button
                      type="button"
                      onClick={() => applyQuickEditDuration(168, '7dias')}
                      className="py-1 px-1 rounded-md bg-cyan-500/10 hover:bg-cyan-500/20 text-cyan-300 border border-cyan-500/20 text-[10px] font-bold text-center"
                    >
                      +7 Dias
                    </button>
                  </div>
                </div>

                {/* Campo Data e Hora de Expiração Programada */}
                {editAccessType !== 'vitalicio' && (
                  <div className="flex items-center gap-2 pt-1.5 border-t border-white/5">
                    <label className="text-white/50 text-[10px] font-medium shrink-0">
                      Expira em:
                    </label>
                    <input
                      type="datetime-local"
                      value={editExpirationDate}
                      onChange={(e) => setEditExpirationDate(e.target.value)}
                      className="w-full bg-white/5 border border-white/10 py-1 px-2.5 text-white rounded-lg focus:outline-none focus:ring-1 focus:ring-orange-500 text-[11px] font-mono"
                    />
                  </div>
                )}
              </div>

              {/* Campo de Comentários / Notas */}
              <div>
                <label className="block text-white/60 text-[10px] font-bold uppercase tracking-wider mb-1">Comentários / Notas</label>
                <textarea
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  className="w-full bg-white/5 border border-white/10 rounded-xl px-2.5 py-2 text-white text-[11px] font-medium resize-none h-16 focus:outline-none focus:ring-1 focus:ring-orange-500 custom-scrollbar"
                  placeholder="Anotações expansíveis sobre este cliente..."
                />
              </div>

              {/* Cartão Unificado: Mensalidade & Descontos com Espaços Distintos */}
              {(editAccessType === "mensal" || editAccessType === "anual") && (
                <div className="p-2.5 sm:p-3 rounded-xl bg-black/40 border border-white/10 space-y-3">
                  {/* Espaço 1: Valor da Mensalidade */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-white/80 text-[10px] sm:text-[11px] font-bold uppercase tracking-wider flex items-center gap-1.5">
                        <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
                        Valor da Mensalidade
                      </label>
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditMonthlyPrice("12.99")}
                          className={`py-1 px-2.5 rounded-lg font-bold text-[11px] transition-all cursor-pointer ${
                            editMonthlyPrice === "12.99"
                              ? "pi-admin-plan-flip bg-orange-500 text-white shadow-md shadow-orange-500/30 ring-2 ring-orange-400/50"
                              : "bg-white/5 text-white/60 hover:text-white"
                          }`}
                        >
                          R$ 12,99 (Padrão)
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditMonthlyPrice("13.00")}
                          className={`py-1 px-2.5 rounded-lg font-bold text-[11px] transition-all cursor-pointer ${
                            editMonthlyPrice === "13.00"
                              ? "pi-admin-plan-flip bg-orange-500 text-white shadow-md shadow-orange-500/30 ring-2 ring-orange-400/50"
                              : "bg-white/5 text-white/60 hover:text-white"
                          }`}
                        >
                          R$ 13,00 (Antigo)
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditMonthlyPrice("17.00")}
                          className={`py-1 px-2.5 rounded-lg font-bold text-[11px] transition-all cursor-pointer ${
                            editMonthlyPrice === "17.00"
                              ? "pi-admin-plan-flip bg-orange-500 text-white shadow-md shadow-orange-500/30 ring-2 ring-orange-400/50"
                              : "bg-white/5 text-white/60 hover:text-white"
                          }`}
                        >
                          R$ 17,00 (Plus)
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditMonthlyPrice("9.90")}
                          className={`py-1 px-2.5 rounded-lg font-bold text-[11px] transition-all cursor-pointer ${
                            editMonthlyPrice === "9.90"
                              ? "pi-admin-plan-flip bg-orange-500 text-white shadow-md shadow-orange-500/30 ring-2 ring-orange-400/50"
                              : "bg-white/5 text-white/60 hover:text-white"
                          }`}
                        >
                          R$ 9,90
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Espaço 2: Descontos na Assinatura (Espaço Próprio com Divisor Sutil) */}
                  <div className="pt-2.5 border-t border-white/5 space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-white/80 text-[10px] sm:text-[11px] font-bold uppercase tracking-wider flex items-center gap-1.5">
                        <Percent className="w-3.5 h-3.5 text-orange-400" />
                        Descontos na Assinatura
                      </label>
                      <span className="text-[10px] text-white/40 font-medium">Opcional</span>
                    </div>

                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-white/60 text-[10px] font-bold uppercase tracking-wider mb-1">
                          Desconto Fixo
                        </label>
                        <div className="relative">
                          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-white/40 text-xs font-bold pointer-events-none select-none">
                            R$
                          </span>
                          <input
                            type="text"
                            inputMode="decimal"
                            value={editFixedDiscountStr}
                            onChange={(e) => {
                              const raw = e.target.value.replace(/[^\d.,]/g, '');
                              setEditFixedDiscountStr(raw);
                              setEditFixedDiscount(parseCurrencyInput(raw));
                            }}
                            onBlur={() => {
                              const parsed = parseCurrencyInput(editFixedDiscountStr);
                              setEditFixedDiscount(parsed);
                              setEditFixedDiscountStr(formatCurrencyDisplay(parsed));
                            }}
                            onFocus={(e) => {
                              if (editFixedDiscountStr === "0,00" || editFixedDiscountStr === "0") {
                                e.target.select();
                              }
                            }}
                            className="w-full bg-white/5 border border-white/10 py-1.5 pl-8 pr-2.5 text-white rounded-lg focus:outline-none focus:ring-1 focus:ring-orange-500 focus:border-orange-500 text-xs font-medium [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none transition-all"
                            placeholder="0,00"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="block text-white/60 text-[10px] font-bold uppercase tracking-wider mb-1">
                          Desconto Único
                        </label>
                        <div className="relative">
                          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-white/40 text-xs font-bold pointer-events-none select-none">
                            R$
                          </span>
                          <input
                            type="text"
                            inputMode="decimal"
                            value={editOneTimeDiscountStr}
                            onChange={(e) => {
                              const raw = e.target.value.replace(/[^\d.,]/g, '');
                              setEditOneTimeDiscountStr(raw);
                              setEditOneTimeDiscount(parseCurrencyInput(raw));
                            }}
                            onBlur={() => {
                              const parsed = parseCurrencyInput(editOneTimeDiscountStr);
                              setEditOneTimeDiscount(parsed);
                              setEditOneTimeDiscountStr(formatCurrencyDisplay(parsed));
                            }}
                            onFocus={(e) => {
                              if (editOneTimeDiscountStr === "0,00" || editOneTimeDiscountStr === "0") {
                                e.target.select();
                              }
                            }}
                            className="w-full bg-white/5 border border-white/10 py-1.5 pl-8 pr-2.5 text-white rounded-lg focus:outline-none focus:ring-1 focus:ring-orange-500 focus:border-orange-500 text-xs font-medium [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none transition-all"
                            placeholder="0,00"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

                </div>
              </div>

              {/* Botões de Ação */}
              <div className="flex items-center justify-end gap-2 pt-3 mt-3 border-t border-white/10 shrink-0">
                <button
                  type="button"
                  onClick={closeEditModal}
                  className="px-3.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-white/70 hover:text-white text-xs font-semibold transition-colors"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={editLoading}
                  className="px-4 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold transition-all disabled:opacity-50 shadow-md shadow-orange-600/30 flex items-center gap-1.5"
                >
                  {editLoading ? <Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  {editLoading ? "Salvando..." : "Salvar Alterações"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
