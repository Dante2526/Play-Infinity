import React, { useState } from "react";
import { Users } from "lucide-react";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { createUserWithEmailAndPassword, updateProfile, getAuth, initializeAuth, inMemoryPersistence, signInWithEmailAndPassword } from "firebase/auth";
import { initializeApp, deleteApp } from "firebase/app";
import { db, firebaseConfig } from "../../services/firebase";
import { CustomDatePicker } from "../CustomDatePicker";
import { getFriendlyErrorMessage } from "../../utils/errorTranslator";
import {
  createSubscriptionHistoryEntry,
  isShortTrialPlan,
  type SubscriptionHistoryEntry,
} from "../../utils/subscriptionHistory";
import type { LastCreatedUser } from "./AdminLastClientCard";
import { registerClientPasswordAdmin } from "../../services/passwordVaultClient";

interface AdminCreateUserFormProps {
  // Chamado após criar o cliente: o pai guarda as credenciais exibidas
  // no card do último cliente e recarrega a lista (loadStats).
  onCreated: (createdUser: LastCreatedUser) => Promise<void>;
}

// Formulário de cadastro manual de cliente (Fase 2 da refatoração):
// estado, validação, criação Firebase/Firestore e mensagens idênticos
// aos que viviam inline no AdminPage.
export function AdminCreateUserForm({ onCreated }: AdminCreateUserFormProps) {
  // User Creation State
  const [newName, setNewName] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [paymentDate, setPaymentDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [accessType, setAccessType] = useState<"mensal" | "teste" | "vitalicio" | "4horas" | "1dia" | "30min" | "7dias">("mensal");
  const [monthlyPrice, setMonthlyPrice] = useState<"9.90" | "12.99" | "17.00">("12.99");
  const [createLoading, setCreateLoading] = useState(false);
  const [createSuccess, setCreateSuccess] = useState("");
  const [createError, setCreateError] = useState("");

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError("");
    setCreateSuccess("");

    // Validação estrita de campos obrigatórios
    if (!newName.trim()) {
      setCreateError("O campo Nome do Cliente é obrigatório.");
      return;
    }

    const cleanEmail = newEmail.trim().toLowerCase();
    if (!cleanEmail) {
      setCreateError("O campo E-mail do Cliente é obrigatório.");
      return;
    }

    // Validação preventiva de erros comuns de digitação de e-mail
    if (cleanEmail.includes(".@")) {
      setCreateError("O e-mail contém um ponto '.' antes do '@' (ex: '01.@'). Remova esse ponto para prosseguir.");
      return;
    }
    if (cleanEmail.includes("@.") || cleanEmail.endsWith(".")) {
      setCreateError("O e-mail contém um ponto '.' em posição inválida. Verifique a digitação.");
      return;
    }
    const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!emailRegex.test(cleanEmail)) {
      setCreateError("Formato de e-mail inválido. Verifique se digitou corretamente (ex: cliente@hotmail.com).");
      return;
    }

    if (!newPassword.trim() || newPassword.length < 6) {
      setCreateError("A senha é obrigatória e deve ter pelo menos 6 caracteres.");
      return;
    }
    if (accessType === "mensal" && !paymentDate) {
      setCreateError("A data de pagamento é obrigatória para o plano mensal.");
      return;
    }

    setCreateLoading(true);
    let tempApp: any = null;

    try {
      const tempAppName = `createAuth_${Date.now()}`;
      tempApp = initializeApp(firebaseConfig, tempAppName);
      const tempAuth = (() => {
        try { return initializeAuth(tempApp, { persistence: inMemoryPersistence }); }
        catch { return getAuth(tempApp); }
      })();

      let userUid = "";

      try {
        // 1. Cria a conta no Authentication usando app secundário isolado
        const userCredential = await createUserWithEmailAndPassword(tempAuth, cleanEmail, newPassword);
        userUid = userCredential.user.uid;
      
        // 2. Atualiza nome no perfil do Auth
        try {
          await updateProfile(userCredential.user, {
            displayName: newName.trim()
          });
        } catch (pErr) {
          console.warn("Falha ao atualizar displayName no Auth:", pErr);
        }
      } catch (authErr: any) {
        if (authErr.code === "auth/email-already-in-use") {
          // Conta Auth já existe: só recupera se for órfã de verdade
          // (sem doc em usuarios NEM no legado users — checar só
          // usuarios criava doc principal por cima da conta legada).
          // Senha diferente = e-mail de outro cliente, não recupera.
          try {
            const loginCred = await signInWithEmailAndPassword(tempAuth, cleanEmail, newPassword);
            const [primarySnap, legacySnap] = await Promise.all([
              getDoc(doc(db, "usuarios", loginCred.user.uid)),
              getDoc(doc(db, "users", loginCred.user.uid)),
            ]);
            if (primarySnap.exists() || legacySnap.exists()) throw authErr;
            userUid = loginCred.user.uid;
            try {
              await updateProfile(loginCred.user, { displayName: newName.trim() });
            } catch(e){console.warn("Silenced error:", e);}
          } catch (loginErr: any) {
            throw authErr;
          }
        } else {
          throw authErr;
        }
      }

      // 3. Calcula data de expiração
      let expirationDate: Date;
      let payDate = new Date();
      let expireStr = "";
    
      if (accessType === "teste") {
        expirationDate = new Date();
        expirationDate.setHours(expirationDate.getHours() + 1);
        expireStr = "Em 1 hora (" + expirationDate.toLocaleTimeString('pt-BR') + ")";
      } else if (accessType === "30min") {
        expirationDate = new Date(Date.now() + 30 * 60 * 1000);
        expireStr = "Em 30 minutos (" + expirationDate.toLocaleTimeString('pt-BR') + ")";
      } else if (accessType === "4horas") {
        expirationDate = new Date();
        expirationDate.setHours(expirationDate.getHours() + 4);
        expireStr = "Em 4 horas (" + expirationDate.toLocaleTimeString('pt-BR') + ")";
      } else if (accessType === "1dia") {
        expirationDate = new Date();
        expirationDate.setHours(expirationDate.getHours() + 24);
        expireStr = "Em 1 dia (" + (expirationDate.toLocaleDateString('pt-BR') + " às " + expirationDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })) + ")";
      } else if (accessType === "7dias") {
        expirationDate = new Date();
        expirationDate.setHours(expirationDate.getHours() + 168);
        expireStr = "Em 7 dias (" + expirationDate.toLocaleDateString('pt-BR') + " às " + expirationDate.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) + ")";
      } else if (accessType === "vitalicio") {
        expirationDate = new Date();
        expirationDate.setFullYear(2099);
        expireStr = "Vitalício";
      } else {
        payDate = new Date(paymentDate + "T12:00:00");
        expirationDate = new Date(payDate);
        expirationDate.setMonth(expirationDate.getMonth() + 1);
        expireStr = expirationDate.toLocaleDateString('pt-BR');
      }

      // 4. Salva no banco de dados na coleção 'usuarios' com campos limpos em português
      const valorNum = monthlyPrice === "17.00" ? 17.00 : monthlyPrice === "12.99" ? 12.99 : 9.90;
      const valorTxt = monthlyPrice === "17.00" ? "17,00" : monthlyPrice === "12.99" ? "12,99" : "9,90";
      const createdNowIso = new Date().toISOString();
      const isTrialCreate = isShortTrialPlan(accessType);
      const initialHistory: SubscriptionHistoryEntry[] = [
        createSubscriptionHistoryEntry({
          type: "joined",
          origin: "manual_admin",
          date: createdNowIso,
          paymentMethod: "Cadastro Manual (Admin)",
          note: "Cliente cadastrado manualmente pelo administrador",
        }),
        createSubscriptionHistoryEntry({
          type: isTrialCreate ? "trial" : "first_subscription",
          origin: "manual_admin",
          date: payDate.toISOString(),
          expirationDate: expirationDate.toISOString(),
          plan: accessType,
          amount: accessType === "mensal" ? valorTxt : undefined,
          paymentMethod: isTrialCreate ? "Teste Manual (Admin)" : "Ativação Manual (Admin)",
          note: isTrialCreate
            ? `Período de teste liberado manualmente pelo Admin (${accessType})`
            : `1ª assinatura ativada manualmente pelo Admin (${accessType}${accessType === "mensal" ? ` - R$ ${valorTxt}` : ""})`,
        }),
      ];

      await setDoc(doc(db, "usuarios", userUid), {
        email: cleanEmail,
        nome: newName.trim(),
        assinatura: "ATIVA",
        dataPagamento: payDate.toISOString(),
        dataExpiracao: expirationDate.toISOString(),
        criadoPorAdmin: true,
        tipoAcesso: accessType,
        valorMensalidade: accessType === "mensal" ? valorNum : null,
        valor: accessType === "mensal" ? valorTxt : null,
        // isPlus lê plano === "plus": sem isto, cliente criado no
        // Plus manual pagava 17 mas não liberava download/telas Plus.
        ...(accessType === "mensal" ? { plano: monthlyPrice === "17.00" ? "plus" : "standard" } : {}),
        // Senha fora do documento: cofre criptografado no servidor.
        criadoEm: createdNowIso,
        firstSubscribedAt: isTrialCreate ? null : payDate.toISOString(),
        lastRenewalAt: payDate.toISOString(),
        lastPaymentOrigin: "manual_admin",
        lastPaymentMethod: isTrialCreate ? "Teste Manual (Admin)" : "Ativação Manual (Admin)",
        subscriptionHistory: initialHistory,
      });

      // Registra a senha no cofre (criptografada). Se o servidor
      // estiver sem a chave, o cliente existe e loga normal — mas o
      // painel fica sem a cópia, e isso é dito em vez de fingir ok.
      const vaultResult = await registerClientPasswordAdmin(userUid, newPassword);
      if (!vaultResult.ok) {
        setCreateError(`Cliente criado, mas a senha NÃO foi registrada no cofre: ${vaultResult.error} Anote a senha agora e registre depois pela edição.`);
      }

      setCreateSuccess(`Cliente "${newName.trim()}" criado com sucesso!${accessType === 'mensal' ? ` Mensalidade: R$ ${valorTxt}.` : ''} O acesso expira em: ${expireStr}`);
      const createdUser: LastCreatedUser = {
        name: newName.trim(),
        email: cleanEmail,
        password: newPassword,
        expirationDate: expireStr,
        monthlyFee: accessType === 'mensal' ? `R$ ${valorTxt}` : undefined
      };

      setNewName("");
      setNewEmail("");
      setNewPassword("");
      setMonthlyPrice("12.99");
      await onCreated(createdUser);
    } catch (err: any) {
      setCreateError(getFriendlyErrorMessage(err, "Não foi possível criar o acesso do cliente."));
    } finally {
      if (tempApp) {
        try { await deleteApp(tempApp); } catch(e){console.warn("Silenced error:", e);}
      }
      setCreateLoading(false);
    }
  };


  return (
  <div className="mt-8 bg-[#1c1c1e]/60 border border-white/10 backdrop-blur-xl rounded-2xl sm:rounded-[28px] p-4 sm:p-6 lg:p-8 mb-6 sm:mb-8 shadow-xl relative z-10">
    <h3 className="text-lg sm:text-xl font-bold text-white mb-1.5 flex items-center gap-2.5">
      <div className="p-2 bg-orange-500/20 text-orange-500 rounded-xl shrink-0">
        <Users className="w-4 h-4 sm:w-5 sm:h-5" />
      </div>
      Cadastrar Cliente Manualmente
    </h3>
    <p className="text-white/50 text-xs sm:text-sm mb-4 max-w-2xl">
      Crie acessos para seus clientes. Escolha o tipo de acesso desejado e gere as credenciais instantaneamente.
    </p>

    {createSuccess && (
      <div className="mb-4 p-3 sm:p-4 bg-green-500/10 border border-green-500/20 rounded-xl sm:rounded-[20px] text-green-400 pi-admin-success-pop text-xs sm:text-sm font-medium">
        ✅ {createSuccess}
      </div>
    )}
    
    {createError && (
      <div className="mb-4 p-3 sm:p-4 bg-red-500/10 border border-red-500/20 rounded-xl sm:rounded-[20px] text-red-400 pi-admin-error-shake text-xs sm:text-sm font-medium">
        ❌ {createError}
      </div>
    )}

    <form onSubmit={handleCreateUser} className="space-y-4">
      {/* Tipo de Acesso (Grade Compacta) */}
      <div>
        <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1.5 uppercase tracking-wider ml-1">Tipo de Acesso</label>
        <div className="grid grid-cols-4 sm:grid-cols-7 gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={() => setAccessType('30min')}
            className={`py-2 sm:py-2.5 px-1 rounded-xl sm:rounded-[22px] font-bold text-xs sm:text-sm transition-all text-center ${
              accessType === '30min' 
                ? 'pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30' 
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}
          >
            30 Min
          </button>
          <button
            type="button"
            onClick={() => setAccessType('teste')}
            className={`py-2 sm:py-2.5 px-1 rounded-xl sm:rounded-[22px] font-bold text-xs sm:text-sm transition-all text-center ${
              accessType === 'teste' 
                ? 'pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30' 
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}
          >
            1 Hora
          </button>
          <button
            type="button"
            onClick={() => setAccessType('4horas')}
            className={`py-2 sm:py-2.5 px-1 rounded-xl sm:rounded-[22px] font-bold text-xs sm:text-sm transition-all text-center ${
              accessType === '4horas' 
                ? 'pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30' 
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}
          >
            4 Horas
          </button>
          <button
            type="button"
            onClick={() => setAccessType('1dia')}
            className={`py-2 sm:py-2.5 px-1 rounded-xl sm:rounded-[22px] font-bold text-xs sm:text-sm transition-all text-center ${
              accessType === '1dia' 
                ? 'pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30' 
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}
          >
            1 Dia
          </button>
          <button
            type="button"
            onClick={() => setAccessType('7dias')}
            className={`py-2 sm:py-2.5 px-1 rounded-xl sm:rounded-[22px] font-bold text-xs sm:text-sm transition-all text-center ${
              accessType === '7dias' 
                ? 'pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30' 
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}
          >
            7 Dias
          </button>
          <button
            type="button"
            onClick={() => setAccessType('mensal')}
            className={`py-2 sm:py-2.5 px-1 rounded-xl sm:rounded-[22px] font-bold text-xs sm:text-sm transition-all text-center ${
              accessType === 'mensal' 
                ? 'pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30' 
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}
          >
            Mensal
          </button>
          <button
            type="button"
            onClick={() => setAccessType('vitalicio')}
            className={`col-span-2 sm:col-span-1 py-2 sm:py-2.5 px-1 rounded-xl sm:rounded-[22px] font-bold text-xs sm:text-sm transition-all text-center ${
              accessType === 'vitalicio' 
                ? 'pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30' 
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}
          >
            Vitalício
          </button>
        </div>
      </div>

      

      {/* Campos de Cadastro */}
      {accessType === 'mensal' ? (
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
            <div>
              <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1 uppercase tracking-wider ml-1">
                Nome do Cliente <span className="text-orange-500">*</span>
              </label>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border border-white/10 py-2 sm:py-2.5 px-3.5 text-white placeholder-white/30 focus:outline-none focus:ring-1 focus:ring-orange-500 transition-all font-medium text-xs sm:text-sm rounded-xl sm:rounded-[20px]"
                placeholder="Ex: João Silva"
                required
              />
            </div>

            <div>
              <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1 uppercase tracking-wider ml-1">
                E-mail do Cliente <span className="text-orange-500">*</span>
              </label>
              <input
                type="email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border border-white/10 py-2 sm:py-2.5 px-3.5 text-white placeholder-white/30 focus:outline-none focus:ring-1 focus:ring-orange-500 transition-all font-medium text-xs sm:text-sm rounded-xl sm:rounded-[20px]"
                placeholder="cliente@email.com"
                required
              />
            </div>
            
            <div>
              <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1 uppercase tracking-wider ml-1">
                Senha Criada <span className="text-orange-500">*</span>
              </label>
              <input
                type="text"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border border-white/10 py-2 sm:py-2.5 px-3.5 text-white placeholder-white/30 focus:outline-none focus:ring-1 focus:ring-orange-500 transition-all font-medium text-xs sm:text-sm rounded-xl sm:rounded-[20px]"
                placeholder="Ex: 123456"
                minLength={6}
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 sm:gap-3">
            <div>
              <CustomDatePicker 
                label="Data do Pagamento *"
                value={paymentDate}
                onChange={(date) => setPaymentDate(date)}
              />
            </div>

            <div>
              <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1 uppercase tracking-wider ml-1">
                Valor da Mensalidade <span className="text-orange-500">*</span>
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setMonthlyPrice("12.99")}
                  className={`flex-1 h-[42px] sm:h-[46px] rounded-xl sm:rounded-[20px] font-bold text-xs sm:text-sm transition-all flex items-center justify-center gap-1.5 ${
                    monthlyPrice === "12.99"
                      ? "pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30 ring-2 ring-orange-400/50"
                      : "bg-white/5 text-white/60 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <span>R$ 12,99 (Padrão)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMonthlyPrice("17.00")}
                  className={`flex-1 h-[42px] sm:h-[46px] rounded-xl sm:rounded-[20px] font-bold text-xs sm:text-sm transition-all flex items-center justify-center gap-1.5 ${
                    monthlyPrice === "17.00"
                      ? "pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30 ring-2 ring-orange-400/50"
                      : "bg-white/5 text-white/60 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <span>R$ 17,00 (Plus)</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMonthlyPrice("9.90")}
                  className={`flex-1 h-[42px] sm:h-[46px] rounded-xl sm:rounded-[20px] font-bold text-xs sm:text-sm transition-all flex items-center justify-center gap-1.5 ${
                    monthlyPrice === "9.90"
                      ? "pi-admin-chip-pop bg-orange-500 text-white shadow-md shadow-orange-500/30 ring-2 ring-orange-400/50"
                      : "bg-white/5 text-white/60 hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <span>R$ 9,90</span>
                </button>
              </div>
            </div>

            <div className="flex items-end">
              <button
                type="submit"
                disabled={createLoading}
                className={`w-full h-[42px] sm:h-[46px] bg-orange-600 hover:bg-orange-500 active:scale-[0.98] text-white font-bold text-xs sm:text-sm rounded-xl sm:rounded-[20px] transition-all disabled:opacity-50 shadow-md shadow-orange-600/30 ${createSuccess ? "pi-admin-save-glow" : ""}`}
              >
                {createLoading ? "Criando..." : "Criar Acesso"}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
          <div>
            <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1 uppercase tracking-wider ml-1">
              Nome do Cliente <span className="text-orange-500">*</span>
            </label>
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border border-white/10 py-2 sm:py-2.5 px-3.5 text-white placeholder-white/30 focus:outline-none focus:ring-1 focus:ring-orange-500 transition-all font-medium text-xs sm:text-sm rounded-xl sm:rounded-[20px]"
              placeholder="Ex: João Silva"
              required
            />
          </div>

          <div>
            <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1 uppercase tracking-wider ml-1">
              E-mail do Cliente <span className="text-orange-500">*</span>
            </label>
            <input
              type="email"
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border border-white/10 py-2 sm:py-2.5 px-3.5 text-white placeholder-white/30 focus:outline-none focus:ring-1 focus:ring-orange-500 transition-all font-medium text-xs sm:text-sm rounded-xl sm:rounded-[20px]"
              placeholder="cliente@email.com"
              required
            />
          </div>
          
          <div>
            <label className="block text-white/60 text-[10px] sm:text-xs font-bold mb-1 uppercase tracking-wider ml-1">
              Senha Criada <span className="text-orange-500">*</span>
            </label>
            <input
              type="text"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border border-white/10 py-2 sm:py-2.5 px-3.5 text-white placeholder-white/30 focus:outline-none focus:ring-1 focus:ring-orange-500 transition-all font-medium text-xs sm:text-sm rounded-xl sm:rounded-[20px]"
              placeholder="Ex: 123456"
              minLength={6}
              required
            />
          </div>

          <div className="flex items-end">
            <button
              type="submit"
              disabled={createLoading}
              className="w-full h-[42px] sm:h-[46px] bg-orange-600 hover:bg-orange-500 active:scale-[0.98] text-white font-bold text-xs sm:text-sm rounded-xl sm:rounded-[20px] transition-all disabled:opacity-50 shadow-md shadow-orange-600/30"
            >
              {createLoading ? "Criando..." : "Criar Acesso"}
            </button>
          </div>
        </div>
      )}
    </form>
  </div>
  );
}
