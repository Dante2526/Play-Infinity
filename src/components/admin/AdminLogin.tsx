import React, { useState } from "react";
import { ShieldAlert, Mail, Lock, Eye, EyeOff } from "lucide-react";
import { auth, firebaseConfig } from "../../services/firebase";
import { getFriendlyErrorMessage } from "../../utils/errorTranslator";
import { TurnstileWidget } from "../TurnstileWidget";
import { isNativeAppOrWebView } from "../../utils/isNativeAppOrWebView";
import { registerAdminFcmToken } from "../../services/pushNotifications";
import { checkLoginGuard, reportLoginGuard, isCredentialFailure } from "../../services/loginGuardClient";

interface AdminLoginProps {
  onBack: () => void;
  onAuthenticated: () => void;
}

export function AdminLogin({ onBack, onAuthenticated }: AdminLoginProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    let tempApp: any = null;
    try {
      // Mesma guarda do login do cliente: 5 erros (conta+IP) -> 15 min.
      const guard = await checkLoginGuard(email, "login");
      if (guard.blocked) {
        setError(guard.message || "Muitas tentativas sem sucesso. Aguarde 15 minutos e tente novamente.");
        return;
      }
      // Verifica num app secundário em memória: tentar o painel com
      // conta sem privilégio NÃO pode derrubar a sessão principal
      // (todas as abas caíam no login). Só admin confirmado entra
      // na sessão principal.
      const { initializeApp, deleteApp } = await import("firebase/app");
      const { getAuth, initializeAuth, inMemoryPersistence, signInWithEmailAndPassword } = await import("firebase/auth");
      tempApp = initializeApp(firebaseConfig, `adminLogin_${Date.now()}`);
      const tempAuth = (() => {
        try { return initializeAuth(tempApp, { persistence: inMemoryPersistence }); }
        catch { return getAuth(tempApp); }
      })();
      const verified = await signInWithEmailAndPassword(tempAuth, email, password);
      void reportLoginGuard(email, "success", "login");
      const adminEmails = ["naylanmoreira350@gmail.com", "cbeth761@gmail.com"];
      const verifiedEmail = verified.user.email?.trim().toLowerCase() || "";
      if (adminEmails.includes(verifiedEmail)) {
        const userCredential = await signInWithEmailAndPassword(auth, email, password);
        onAuthenticated();
        sessionStorage.setItem("adminSessionToken", userCredential.user.uid);
        sessionStorage.setItem("adminEmail", verifiedEmail);
        sessionStorage.setItem("isAdmin", "true");
        registerAdminFcmToken(userCredential.user.uid, verifiedEmail).catch(() => {});
      } else {
        setError("Acesso negado. Este e-mail não possui privilégios de administrador.");
      }
    } catch (err: any) {
      let friendly = getFriendlyErrorMessage(err, "Erro ao autenticar. Verifique suas credenciais.");
      if (isCredentialFailure(err?.code)) {
        const guard = await reportLoginGuard(email, "failure", "login");
        if (guard.blocked && guard.message) friendly = guard.message;
      }
      setError(friendly);
    } finally {
      if (tempApp) {
        const { deleteApp } = await import("firebase/app").catch(() => ({ deleteApp: null as any }));
        if (deleteApp) await deleteApp(tempApp).catch(() => {});
      }
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0a0a0a] flex items-center justify-center p-4 pt-[calc(var(--pi-safe-top)+1rem)]">
      <div className="bg-[#1c1c1e]/80 backdrop-blur-3xl border border-white/10 w-full max-w-sm rounded-[28px] overflow-hidden shadow-[0_8px_32px_rgba(0,0,0,0.5)] p-8 sm:p-10 animate-fade-in">
        <div className="flex justify-center mb-6">
          <div className="w-16 h-16 bg-orange-500/10 rounded-full flex items-center justify-center">
            <ShieldAlert className="w-8 h-8 text-orange-500" />
          </div>
        </div>
        <h2 className="text-[24px] font-extrabold text-white text-center mb-2">Bem-vindo(a) de volta!</h2>
        <p className="text-white/50 text-[14px] text-center mb-8">Acesso restrito à equipe administrativa.</p>

        {error && (
          <div className="mb-6 p-3 bg-red-500/10 border border-red-500/20 rounded-[20px] text-red-400 text-sm text-center font-medium pi-admin-error-shake">
            {error}
          </div>
        )}

        <form onSubmit={handleLogin} className="space-y-4">
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
              <Mail className="h-5 w-5 text-white/40" />
            </div>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-4 pl-12 pr-5 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px] rounded-[22px]"
              placeholder="E-mail Administrativo"
              required
            />
          </div>
          
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none">
              <Lock className="h-5 w-5 text-white/40" />
            </div>
            <input
              type={showPassword ? "text" : "password"}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-4 pl-12 pr-12 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px] rounded-[22px]"
              placeholder="Senha"
              required
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute inset-y-0 right-0 pr-4 flex items-center text-white/40 hover:text-white transition-colors"
              tabIndex={-1}
            >
              {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
            </button>
          </div>

          {/* Turnstile apenas no navegador: no app nativo/WebViews o desafio
              não completa por política de cookies de terceiros */}
          {!isNativeAppOrWebView() && (
            <TurnstileWidget
              onVerify={() => {}}
            />
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-orange-600 hover:bg-orange-500 active:scale-[0.98] text-white font-bold text-[16px] py-4 rounded-[22px] transition-all mt-3 disabled:opacity-50 shadow-[0_4px_14px_rgba(234,88,12,0.4)]"
          >
            {loading ? "Verificando..." : "Entrar no Painel"}
          </button>
        </form>
        
        <button 
          onClick={onBack}
          className="w-full mt-6 text-white/40 hover:text-white transition-colors text-sm font-medium"
        >
          Voltar para o App
        </button>
      </div>
    </div>
  );
}
