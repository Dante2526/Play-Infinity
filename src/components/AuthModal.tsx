import React, { useState, useEffect } from "react";
import { X, Lock, Mail, AlertCircle, User } from "lucide-react";
import { createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, updateProfile, sendPasswordResetEmail, deleteUser } from "firebase/auth";
import { doc, getDocFromServer, setDoc } from "firebase/firestore";
import { auth, db } from "../services/firebase";
import { clearLocalUserData, shouldClearLocalBeforeLogin } from "../utils/safeStorage";
import { clearLocalPlaybackHistoryState } from "../services/playbackHistory";
import { clearLocalWatchedEpisodesState } from "../services/watchedEpisodes";
import { reportAppError } from "./GlobalErrorModal";
import { getFriendlyErrorMessage } from "../utils/errorTranslator";
import { TurnstileWidget } from "./TurnstileWidget";
import { isNativeAppOrWebView } from "../utils/isNativeAppOrWebView";
import {
  getStoredReferralCode,
  resolveReferrerData,
  computeReferralLineage,
  generateReferralCode,
  clearStoredReferralCode,
  captureAcquisitionSourceFromUrl
} from "../services/referralService";
import { registerOwnPassword } from "../services/passwordVaultClient";
import { checkLoginGuard, reportLoginGuard, isCredentialFailure } from "../services/loginGuardClient";

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  isDismissible?: boolean;
}

export function AuthModal({ isOpen, onClose, isDismissible = true }: AuthModalProps) {
  const [isLogin, setIsLogin] = useState(true);
  const [email, setEmail] = useState(() => {
    return localStorage.getItem("playinfinity_last_email") || "";
  });
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [resetSent, setResetSent] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  // Fechamento pelo X anima a saída (180ms) antes de desmontar;
  // sucesso de login fecha na hora pelo onClose direto.
  const [isClosing, setIsClosing] = useState(false);
  useEffect(() => { if (isOpen) setIsClosing(false); }, [isOpen]);
  const handleClose = () => {
    if (isClosing) return;
    setIsClosing(true);
    window.setTimeout(onClose, 180);
  };

  // No app nativo (Capacitor) e em WebViews Android o desafio do Cloudflare
  // Turnstile não completa: o WebView bloqueia cookies de terceiros por
  // padrão e o widget fica travado em "Verificando..." infinitamente,
  // bloqueando o login. Como o token é uma trava exclusivamente client-side
  // e o app nativo é um cliente controlado (APK assinado), a verificação só
  // se aplica ao navegador. O app segue protegido pelo rate limit do
  // Firebase Auth (auth/too-many-requests).
  const isNativeApp = isNativeAppOrWebView();

  if (!isOpen) return null;

  // Recuperação de senha: não existia caminho nenhum — quem esquecia a
  // senha dependia do suporte/admin. Resposta genérica (não revela se o
  // e-mail tem conta); o Firebase aplica rate-limit próprio no envio.
  const handleResetPassword = async () => {
    setError("");
    setResetSent(false);
    if (!email.trim()) {
      setError("Informe o seu e-mail acima para receber o link de recuperação.");
      return;
    }
    setLoading(true);
    try {
      // Guarda no servidor: 5 pedidos de recuperação (conta+IP) -> 15 min.
      const guard = await checkLoginGuard(email, "reset");
      if (guard.blocked) {
        setError(guard.message || "Muitas tentativas. Aguarde alguns minutos e tente novamente.");
        return;
      }
      await reportLoginGuard(email, "attempt", "reset");
      await sendPasswordResetEmail(auth, email.trim());
      setResetSent(true);
    } catch (err: any) {
      if (err?.code === "auth/invalid-email") {
        setError("Informe um e-mail válido para receber o link de recuperação.");
      } else if (err?.code === "auth/too-many-requests") {
        setError("Muitas tentativas. Aguarde alguns minutos e tente novamente.");
      } else if (err?.code === "auth/user-not-found") {
        // Mesma resposta de sucesso: não enumerar contas cadastradas.
        setResetSent(true);
      } else {
        setError(getFriendlyErrorMessage(err, "Não foi possível enviar o link. Tente novamente."));
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");

    // Validação estrita de campos obrigatórios
    if (!isLogin) {
      if (!name.trim()) {
        setError("Por favor, preencha o seu nome.");
        return;
      }
      if (!email.trim()) {
        setError("Por favor, informe o seu e-mail.");
        return;
      }
      if (!password.trim() || password.length < 6) {
        setError("A senha é obrigatória e deve ter pelo menos 6 caracteres.");
        return;
      }
    } else {
      if (!email.trim()) {
        setError("Por favor, informe o seu e-mail.");
        return;
      }
      if (!password.trim()) {
        setError("Por favor, informe a sua senha.");
        return;
      }
    }

    if (!isNativeApp && !turnstileToken) {
      setError("Por favor, resolva a verificação de segurança (Anti-Bot).");
      return;
    }

    setLoading(true);

    try {
      if (isLogin) {
        // Guarda no servidor: 5 erros (conta+IP) -> espera 15 min.
        const guard = await checkLoginGuard(email, "login");
        if (guard.blocked) {
          setError(guard.message || "Muitas tentativas sem sucesso. Aguarde 15 minutos e tente novamente.");
          return;
        }
        // Limpa resquícios locais de contas anteriores antes de logar.
        // clearLocalUserData cobre TODAS as chaves reais de dados de conta
        // (playinfinity_user_favorites, favorite_timestamps, read_notifications,
        // deleted_history, etc.) — o removeItem manual antigo apagava a chave
        // morta "playinfinity_favorites" e deixava os favoritos de verdade no
        // localStorage, que o fetchFavoritesFromCloud() mesclava pra conta nova
        // (e sincronizava pro Firestore dela via syncFavoritesToCloud).
        // Reset em memória junto: cache/dirty dos serviços não pode
        // ressuscitar histórico/watched da conta anterior. EXCEÇÃO:
        // relogin da mesma conta preserva o local em quarentena
        // (progresso que só existe no aparelho, nuvem congelada por
        // quota — 2026-12-26); uid trocado com mesmo e-mail é limpo
        // pelo App ao detectar a conta entrante.
        if (shouldClearLocalBeforeLogin({
          lastEmail: localStorage.getItem("playinfinity_last_email"),
          email,
        })) {
          clearLocalUserData();
          clearLocalPlaybackHistoryState();
          clearLocalWatchedEpisodesState();
        }

        const userCred = await signInWithEmailAndPassword(auth, email.trim(), password);
        void reportLoginGuard(email, "success", "login");
        // Verifica se a conta ainda existe no Firestore (não foi revogada/excluída)
        try {
          let userSnap = await getDocFromServer(doc(db, "usuarios", userCred.user.uid));
          if (!userSnap.exists()) {
            userSnap = await getDocFromServer(doc(db, "users", userCred.user.uid));
          }
          if (!userSnap.exists()) {
            userSnap = await getDocFromServer(doc(db, "administradores", userCred.user.uid));
          }
          if (!userSnap.exists()) {
            await signOut(auth);
            localStorage.removeItem("playinfinity_logged_in");
            throw new Error("Sua conta foi desativada ou removida. Entre em contato com o suporte.");
          }
        } catch (docErr: any) {
          if (docErr?.message?.includes("desativada ou removida")) throw docErr;
          // Erro de leitura (quota, permission-denied transitório,
          // offline) NÃO prova conta removida e não derruba a sessão
          // recém-autenticada — antes qualquer falha deslogava e a
          // pessoa caía de volta no login (relato 2026-12-30). Conta
          // removida de verdade é o exists()=false nos três docs
          // acima; acesso segue barrado pelo gate de assinatura e
          // pela revogação confirmada do App.
          console.warn("[Auth] Verificação do documento inconclusiva, sessão mantida:", docErr);
        }
      } else {
        // Limpa resquícios locais de contas anteriores ANTES de criar a
        // conta (igual ao login): sem isso, histórico/favoritos/
        // episódios assistidos do aparelho eram mesclados e
        // sincronizados para a conta nova. O reset de estado em
        // memória evita que os caches dos serviços ressuscitem o que
        // o clearLocalUserData apagou do storage.
        clearLocalUserData();
        clearLocalPlaybackHistoryState();
        clearLocalWatchedEpisodesState();

        const userCred = await createUserWithEmailAndPassword(auth, email.trim(), password);
        if (userCred.user) {
          try {
            await updateProfile(userCred.user, { displayName: name.trim() });
          } catch (profileErr) {
            console.warn("[Auth] Não foi possível salvar displayName nativo:", profileErr);
          }

          // Resolução de linhagem e indicação em cadeia (Rede de Amigos)
          const refCode = getStoredReferralCode();
          let lineage = {
            referredBy: null as string | null,
            referredByName: null as string | null,
            rootReferrer: null as string | null,
            rootReferrerName: null as string | null,
            referralLevel: 0,
            referralChain: [] as string[]
          };

          if (refCode) {
            try {
              const referrer = await resolveReferrerData(refCode, await userCred.user.getIdToken().catch(() => undefined));
              if (referrer && referrer.id !== userCred.user.uid) {
                lineage = computeReferralLineage(referrer);
              }
            } catch (refErr) {
              console.warn("[Auth] Erro ao calcular linhagem de indicação:", refErr);
            }
          }

          const myReferralCode = generateReferralCode(name, email, userCred.user.uid);

          // Canal de aquisição (saimon / embedtv) — captura automática da URL
          // (?src=saimon|embedtv) ou referrer (embedtv.cc). Persistente por 30 dias.
          const acquisitionSource = captureAcquisitionSourceFromUrl();

          try {
            await setDoc(doc(db, "usuarios", userCred.user.uid), {
              nome: name.trim(),
              email: email.trim().toLowerCase(),
              // Senha NÃO vai no documento (o cliente lê o próprio doc):
              // o servidor guarda criptografada no cofre, logo abaixo.
              assinatura: "INATIVA",
              tipoAcesso: "mensal",
              valorMensalidade: 12.99,
              valor: "12,99",
              criadoEm: new Date().toISOString(),
              referralCode: myReferralCode,
              referredBy: lineage.referredBy,
              referredByName: lineage.referredByName,
              rootReferrer: lineage.rootReferrer,
              rootReferrerName: lineage.rootReferrerName,
              referralLevel: lineage.referralLevel,
              referralChain: lineage.referralChain,
              referralStatus: "registered",
              acquisitionSource: acquisitionSource || null
            }, { merge: true });
          } catch (docErr) {
            // Sem doc, a conta Auth vira órfã: recadastro diz "e-mail em
            // uso" e login diz "conta removida". Desfaz a criação p/ o
            // cliente poder tentar de novo com o mesmo e-mail.
            await deleteUser(userCred.user).catch(async () => {
              await signOut(auth).catch(() => {});
            });
            throw docErr;
          }

          // Registra a senha no cofre do servidor (criptografada, fora
          // do documento do cliente). Best-effort: se o servidor estiver
          // sem a chave, o cadastro NÃO trava — só o painel fica sem a
          // cópia da senha até ela ser registrada numa troca de senha.
          const vaultResult = await registerOwnPassword(password);
          if (!vaultResult.ok) {
            console.warn("[Auth] Senha não registrada no cofre:", vaultResult.error);
          }

          clearStoredReferralCode();
          // O canal de aquisição é mantido em storage por 30 dias para preservar
          // a origem em cadastros futuros no mesmo aparelho. Não é exibido nem
          // editável na UI admin; o dado gravado fica preservado no documento.
        }
      }

      // Salva no localStorage que este navegador tem um usuário conectado
      localStorage.setItem("playinfinity_logged_in", "true");
      localStorage.setItem("playinfinity_last_email", email.trim());

      // Notifica o gerenciador nativo de senhas do navegador se disponível
      if (typeof window !== "undefined" && 'credentials' in navigator && (window as any).PasswordCredential) {
        try {
          const cred = new (window as any).PasswordCredential({
            id: email.trim(),
            password: password,
            name: (!isLogin && name.trim()) ? name.trim() : email.split('@')[0]
          });
          navigator.credentials.store(cred).catch(() => {});
        } catch(credErr){console.warn("Silenced error:", credErr);}
      }

      // Sem pedido de microfone no login/cadastro: o App pede no
      // primeiro toque já dentro do site real (logado, fora do admin).
      onClose(); // Autenticação com sucesso
    } catch (err: any) {
      let friendly = getFriendlyErrorMessage(err, "Erro na autenticação. Tente novamente.");
      if (isLogin && isCredentialFailure(err?.code)) {
        const guard = await reportLoginGuard(email, "failure", "login");
        if (guard.blocked && guard.message) friendly = guard.message;
        else if (typeof guard.remaining === "number" && guard.remaining > 0 && guard.remaining <= 2) {
          friendly += ` Restam ${guard.remaining} tentativa${guard.remaining === 1 ? "" : "s"} antes da espera de 15 minutos.`;
        }
      }
      setError(friendly);
      const isExpectedAuthOrNetworkError =
        err.code === "auth/invalid-credential" ||
        err.code === "auth/invalid-login-credentials" ||
        err.code === "auth/user-not-found" ||
        err.code === "auth/wrong-password" ||
        err.code === "auth/invalid-email" ||
        err.code === "auth/email-already-in-use" ||
        err.code === "auth/weak-password" ||
        err.code === "auth/too-many-requests" ||
        err.code === "auth/network-request-failed" ||
        err.code === "unavailable" ||
        (err.message && err.message.toLowerCase().includes("client is offline")) ||
        (err.message && err.message.toLowerCase().includes("offline")) ||
        (typeof navigator !== 'undefined' && !navigator.onLine);

      if (!isExpectedAuthOrNetworkError) {
        reportAppError(err, 'Autenticação / Conta de Usuário');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className={`fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-6 pt-[calc(var(--pi-safe-top)+0.75rem)] sm:pt-[calc(var(--pi-safe-top)+1.5rem)] overflow-y-auto animate-fade-in motion-reduce:animate-none ${isNativeApp ? "bg-black/95" : "bg-black/60 backdrop-blur-md"}`}>
      <div
        className={`${isNativeApp ? "bg-[#1c1c1e]/95" : "bg-[#1c1c1e]/80 backdrop-blur-3xl"} border border-white/10 w-full max-w-sm sm:max-w-md relative shadow-[0_8px_32px_rgba(0,0,0,0.5)] ${isClosing ? "pi-site-modal-out" : "pi-site-drawer-in"} my-auto max-h-[calc(100vh-1.5rem)] sm:max-h-[calc(100vh-3rem)] overflow-y-auto overflow-x-hidden`}
        style={{ borderRadius: '28px' }}
      >
        {isDismissible && (
          <button
            onClick={handleClose}
            className="absolute top-4 right-4 w-8 h-8 flex items-center justify-center rounded-full bg-white/5 hover:bg-white/10 text-white/50 hover:text-white transition-all z-10"
          >
            <X className="w-4 h-4" />
          </button>
        )}

        <div className="p-6 sm:p-8">
          <div className="text-center mb-6 sm:mb-8 mt-1">
            <h2 key={isLogin ? "login" : "signup"} className="pi-site-content-in text-[26px] sm:text-[28px] leading-tight font-extrabold text-white tracking-tight mb-2">
              {isLogin ? "Entrar" : "Criar Conta"}
            </h2>
            <p className="text-white/50 text-[14px] sm:text-[15px] font-medium px-2 sm:px-4">
              {isLogin 
                ? "Acesse sua conta para continuar assistindo de onde parou." 
                : "Crie sua conta para sincronizar seus favoritos em qualquer tela."}
            </p>
          </div>

          {error && (
            <div className="pi-site-content-in mb-5 p-3.5 bg-red-500/10 border border-red-500/20 flex items-start gap-3 text-red-400 text-sm" style={{ borderRadius: '20px' }}>
              <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
              <span className="font-medium leading-relaxed">{error}</span>
            </div>
          )}

          {resetSent && (
            <div className="pi-site-content-in mb-5 p-3.5 bg-emerald-500/10 border border-emerald-500/20 flex items-start gap-3 text-emerald-300 text-sm" style={{ borderRadius: '20px' }}>
              <Mail className="pi-site-check-pop w-5 h-5 shrink-0 mt-0.5" />
              <span className="font-medium leading-relaxed">
                Se houver uma conta com esse e-mail, enviamos um link para criar uma nova senha. Confira a caixa de entrada e o spam.
              </span>
            </div>
          )}

          <form onSubmit={handleSubmit} method="post" action="#" autoComplete="on" className="space-y-3 sm:space-y-4">
            {!isLogin && (
              <div>
                <label className="block text-white/70 text-xs font-bold mb-1.5 ml-2 uppercase tracking-wider">
                  Seu Nome <span className="text-orange-500">*</span>
                </label>
                <div className="relative group">
                  <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none transition-colors group-focus-within:text-orange-500 text-white/30">
                    <User className="h-[18px] w-[18px]" />
                  </div>
                  <input
                    id="auth-name"
                    name="name"
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    autoComplete="name"
                    className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-3.5 sm:py-4 pl-11 pr-4 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px]"
                    style={{ borderRadius: '22px' }}
                    placeholder="Nome Completo"
                    required
                  />
                </div>
              </div>
            )}

            <div>
              {!isLogin && (
                <label className="block text-white/70 text-xs font-bold mb-1.5 ml-2 uppercase tracking-wider">
                  Seu E-mail <span className="text-orange-500">*</span>
                </label>
              )}
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none transition-colors group-focus-within:text-orange-500 text-white/30">
                  <Mail className="h-[18px] w-[18px]" />
                </div>
                <input
                  id="auth-email"
                  name="username"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-3.5 sm:py-4 pl-11 pr-4 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px]"
                  style={{ borderRadius: '22px' }}
                  placeholder="Seu E-mail"
                  required
                />
              </div>
            </div>

            <div>
              {!isLogin && (
                <label className="block text-white/70 text-xs font-bold mb-1.5 ml-2 uppercase tracking-wider">
                  Sua Senha <span className="text-orange-500">*</span>
                </label>
              )}
              <div className="relative group">
                <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none transition-colors group-focus-within:text-orange-500 text-white/30">
                  <Lock className="h-[18px] w-[18px]" />
                </div>
                <input
                  id="auth-password"
                  name="password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete={isLogin ? "current-password" : "new-password"}
                  className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-3.5 sm:py-4 pl-11 pr-4 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px]"
                  style={{ borderRadius: '22px' }}
                  placeholder={isLogin ? "Senha" : "Senha (mínimo 6 caracteres)"}
                  minLength={6}
                  required
                />
              </div>
            </div>

            {/* Verificação Cloudflare Turnstile (apenas navegador — no app nativo
                o desafio não completa por política de cookies do WebView) */}
            {!isNativeApp && (
              <TurnstileWidget
                onVerify={(token) => {
                  setTurnstileToken(token);
                  setError("");
                }}
                onError={() => setTurnstileToken(null)}
                onExpire={() => setTurnstileToken(null)}
              />
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full bg-orange-600 hover:bg-orange-500 active:scale-[0.98] text-white font-bold text-[16px] py-3.5 sm:py-4 transition-all mt-1 disabled:opacity-50 disabled:cursor-not-allowed shadow-[0_4px_14px_rgba(234,88,12,0.4)] cursor-pointer"
              style={{ borderRadius: '22px' }}
            >
              {loading ? "Aguarde..." : (isLogin ? "Entrar" : "Criar Conta")}
            </button>

            {isLogin && (
              <button
                type="button"
                onClick={handleResetPassword}
                disabled={loading}
                className="w-full text-center text-sm text-white/50 hover:text-orange-400 font-semibold py-1 transition-colors disabled:opacity-50 cursor-pointer"
              >
                Esqueci minha senha
              </button>
            )}
          </form>

          <div className="mt-6 sm:mt-8 text-center text-[15px] text-white/50 font-medium">
            {isLogin ? "Novo por aqui? " : "Já tem uma conta? "}
            <button
              type="button"
              onClick={() => {
                setIsLogin(!isLogin);
                setError("");
              }}
              className="text-orange-500 hover:text-orange-400 font-bold transition-colors ml-1"
            >
              {isLogin ? "Assine agora" : "Entre agora"}
            </button>
          </div>

          {/* Link público da Política de Privacidade para o Google Play Console */}
          <div className="mt-5 sm:mt-6 pt-4 border-t border-white/10 text-center text-xs text-white/40">
            <span>Ao continuar, você concorda com a nossa </span>
            <a
              href="/privacidade"
              onClick={(e) => {
                e.preventDefault();
                window.history.pushState({ type: 'privacy' }, '', '/privacidade');
                try {
                  window.dispatchEvent(new PopStateEvent('popstate', { state: { type: 'privacy' } }));
                } catch {
                  window.dispatchEvent(new Event('popstate'));
                }
              }}
              className="text-neutral-400 hover:text-orange-400 underline underline-offset-2 transition-colors cursor-pointer inline-block py-1"
            >
              Política de Privacidade
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
