import { useState, useEffect } from "react";
import { doc, onSnapshot, setDoc } from "firebase/firestore";
import { auth, db } from "../services/firebase";
import { isAiStudioOrDevEnvironment } from "../utils/envUtils";
import {
  deriveStatus,
  isAdminEmail,
  parseTrialTimestamp,
  NO_TRIAL,
  TRIAL_DURATION_MS,
  readCachedSubscription,
  writeCachedSubscription,
  clearCachedSubscription,
  type TrialStatus,
} from "../utils/subscriptionStatus";

// Re-exportações para compatibilidade com quem já importa de useSubscription
// (PaywallModal.tsx importa TRIAL_DURATION_MS; App.tsx importa useSubscription).
export { TRIAL_DURATION_MS } from "../utils/subscriptionStatus";
export type { TrialStatus } from "../utils/subscriptionStatus";

/** Ativa o teste de 30 minutos, gravando a expiração no Firestore do usuário logado. */
export async function startTrial(): Promise<boolean> {
  const user = auth.currentUser;
  if (!user) return false;
  try {
    const token = await user.getIdToken();
    const res = await fetch("/api/start-trial", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`
      }
    });
    if (res.ok) {
      return true;
    }
    const data = await res.json().catch(() => ({}));
    console.warn("[Trial] O servidor negou o teste:", data.error);
    return false;
  } catch (err) {
    console.error("[Trial] Falha ao ativar teste de 30 min:", err);
    return false;
  }
}

/** Estado da verificação de assinatura (B4): 'confirmed' = snapshot do
 * Firestore (ou signout/admin) decidiu; 'unverified' = safety timeout
 * estourou sem snapshot — NÃO é "sem acesso confirmado"; 'pending' =
 * ainda verificando. Quem fecha player/paywall deve olhar isto, não
 * só isPremium=false + loading=false. */
export type SubscriptionAccessState = 'pending' | 'confirmed' | 'unverified';

export function subscriptionAccessState(input: {
  snapshotReceived: boolean;
  safetyTimedOut: boolean;
  signedOutConfirmed?: boolean;
  adminConfirmed?: boolean;
}): SubscriptionAccessState {
  if (input.snapshotReceived || input.signedOutConfirmed || input.adminConfirmed) return 'confirmed';
  return input.safetyTimedOut ? 'unverified' : 'pending';
}

export function useSubscription() {
  const isDev = isAiStudioOrDevEnvironment();
  // Anti-flash de cobrança: lê o cache síncrono do localStorage ANTES do
  // primeiro render. Se o usuário era Premium/Vitalício na sessão anterior,
  // isPremium já nasce true — o paywall nunca pisca enquanto o Auth/Firestore
  // resolvem a sessão (loading=true). O onSnapshot corrige em segundos.
  const initialCache = readCachedSubscription();
  const [isPremium, setIsPremium] = useState<boolean>(isDev || (initialCache?.isPremium ?? false));
  const [trial, setTrial] = useState<TrialStatus>(NO_TRIAL);
  const [isPlus, setIsPlus] = useState<boolean>(initialCache?.isPlus ?? false);
  const [isVitalicio, setIsVitalicio] = useState<boolean>(initialCache?.isVitalicio ?? false);
  const [loading, setLoading] = useState<boolean>(!isDev);
  const [accessState, setAccessState] = useState<SubscriptionAccessState>(isDev ? 'confirmed' : 'pending');
  const [snapshotReceived, setSnapshotReceived] = useState<boolean>(false);

  useEffect(() => {
    const expiryTimerRef: { current: number | null } = { current: null };
    const dataRef: { current: any | null } = { current: null };
    // E-mail do usuário logado (para o bypass administrativo no deriveStatus).
    // Ref em vez de estado: applyStatus roda dentro de callbacks/timers.
    const emailRef: { current: string | null } = { current: null };
    const uidRef: { current: string | null } = { current: null };
    let disposed = false;
    // Invalida retries pendentes quando a autenticação muda (logout/login rápido):
    // sem isso, um retry atrasado de um usuário podia sobrescrever o status premium
    // recém-carregado de outro.
    let authGeneration = 0;
    // Se já vimos um usuário nesta vida da página: distingue signout REAL do
    // estado inicial null do onAuthStateChanged (que dispara antes da sessão
    // persistida restaurar). O cache só é limpo no primeiro caso.
    let sawSignedInUser = false;
    let snapshotReceivedRef = false;
    const markSnapshotReceived = () => {
      snapshotReceivedRef = true;
      setSnapshotReceived(true);
      setAccessState('confirmed');
    };

    // Timeout de segurança contra travamento de verificação:
    // Em deploys pesados (download de novos chunks + cold boot do Auth/Firestore),
    // 4.5s podia estourar antes da sessão restaurar. 8s evita destravar falso-negativo
    // e preserva Premium se o cache local confirmar assinatura ativa.
    const safetyTimeout = window.setTimeout(() => {
      if (!disposed) {
        const cachedRaw = readCachedSubscription();
        // Cache de outra conta (troca sem signout limpo) não confirma nada.
        const cached = cachedRaw && (!cachedRaw.uid || cachedRaw.uid === uidRef.current)
          ? cachedRaw
          : null;
        if (cached?.isPremium || isAdminEmail(emailRef.current)) {
          setIsPremium(true);
          setIsPlus(cached?.isPlus ?? false);
          setIsVitalicio(cached?.isVitalicio ?? isAdminEmail(emailRef.current));
        } else if (cachedRaw?.uid && cachedRaw.uid !== uidRef.current) {
          // Cache com dono conhecido mas sessão de outra conta (ou
          // nenhuma resolvida): o estado inicial anti-flash nasceu
          // desse cache — sem reset, rejeitar o cache aqui não adiantava
          // e o gate de download liberava p/ a conta errada após 8s.
          setIsPremium(isDev);
          setIsPlus(false);
          setIsVitalicio(false);
        }
        // Sem snapshot até aqui: unverified, não sem-acesso-confirmado.
        // loading destrava pra UI não travar, mas accessState denuncia
        // que isPremium=false é ausência de prova, não prova de ausência.
        if (!snapshotReceivedRef) setAccessState('unverified');
        setLoading(false);
      }
    }, 8000);

    const clearExpiryTimer = () => {
      if (expiryTimerRef.current !== null) {
        window.clearTimeout(expiryTimerRef.current);
        expiryTimerRef.current = null;
      }
    };

    // Listeners do doc do usuário (principal + legado) vivem no escopo
    // do useEffect: o Firebase Auth IGNORA o retorno do callback de
    // onAuthStateChanged, então cleanup declarado lá dentro nunca
    // rodava e cada logout/troca/retry vazava um onSnapshot zumbi
    // (auditoria v1.5.170). No máximo um de cada, sempre limpos antes
    // de reanexar, na troca de conta e no cleanup real do efeito.
    let activeUnsubscribeSnap: (() => void) | null = null;
    let legacyUnsubscribeSnap: (() => void) | null = null;
    const clearSnapshotListener = () => {
      activeUnsubscribeSnap?.();
      activeUnsubscribeSnap = null;
    };
    const clearLegacySnapshotListener = () => {
      legacyUnsubscribeSnap?.();
      legacyUnsubscribeSnap = null;
    };
    const clearAllSnapshotListeners = () => {
      clearSnapshotListener();
      clearLegacySnapshotListener();
    };

    // Agenda uma nova verificação para o próximo vencimento (assinatura ou teste).
    // Sem isso, o isPremium só mudaria quando o doc do Firestore fosse alterado.
    const scheduleExpiryCheck = (data: any, gen: number) => {
      clearExpiryTimer();
      const now = Date.now();
      const candidates: number[] = [];

      const expDateStr = data.dataExpiracao || data.expirationDate;
      if (expDateStr) {
        const exp = new Date(expDateStr);
        if (!isNaN(exp.getTime()) && exp.getFullYear() < 2099 && exp.getTime() > now) {
          candidates.push(exp.getTime());
        }
      }
      const trialUntil = parseTrialTimestamp(
        data.testarAte ?? data.testarAteEm ?? data.testeExpiracao ?? data.trialUntil
      );
      if (trialUntil !== null && trialUntil > now) {
        candidates.push(trialUntil);
      }

      if (candidates.length === 0) return;
      const next = Math.min(...candidates);
      const remaining = Math.max(0, next - now);
      expiryTimerRef.current = window.setTimeout(() => {
        expiryTimerRef.current = null;
        if (disposed || gen !== authGeneration || !dataRef.current) return;
        applyStatus(dataRef.current, gen);
      }, Math.min(remaining + 250, 24 * 60 * 60 * 1000));
    };

    // gen = geração da conta que gerou o dado. Sem ele, um await da conta
    // anterior (legado/retry) aplicava status dela sobre a nova e ainda
    // gravava o cache com o uid novo (uidRef já trocado).
    const applyStatus = (data: any, gen: number) => {
      if (disposed || gen !== authGeneration) return;
      markSnapshotReceived();
      dataRef.current = data;
      // Passa o e-mail: administradores recebem isPremium/isVitalicio direto,
      // sem verificação de expiração (prioridade absoluta anti-cobrança-fantasma).
      const status = deriveStatus(data, emailRef.current);
      setIsPremium(status.isPremium);
      setTrial(status.trial);
      setIsPlus(status.isPlus);
      setIsVitalicio(status.isVitalicio);
      // Espelha o status confirmado pelo Firestore no cache local: é isso que
      // faz o próximo reload nascer com isPremium correto (sem flash).
      writeCachedSubscription({
        isPremium: status.isPremium,
        isPlus: status.isPlus,
        isVitalicio: status.isVitalicio,
        uid: uidRef.current,
        expiresAt: status.expiresAt,
      });
      scheduleExpiryCheck(data, gen);
    };

    // Escuta a autenticação para atrelar o snapshot ao usuário logado
    const unsubscribeAuth = auth.onAuthStateChanged((user) => {
      const gen = ++authGeneration;
      // Logout, troca de conta ou re-login: listeners da sessão
      // anterior morrem aqui (o gen guard barra callbacks atrasados,
      // mas só o unsubscribe para as leituras/quota).
      clearAllSnapshotListeners();
      if (user) {
        // Troca de conta com o hook montado: o estado da conta anterior
        // (Plus/premium) não pode valer p/ a nova enquanto o snapshot
        // não chega — reseta e volta p/ loading (gate fica pendente).
        // uidRef nasce null a cada montagem: o dono do cache inicial
        // também conta como "conta anterior" (hook montado já logado
        // na conta B com cache Plus da conta A).
        const previousUid = uidRef.current ?? initialCache?.uid ?? null;
        if (previousUid && previousUid !== user.uid) {
          // Timer de expiração/dados da conta anterior não podem
          // reaplicar o status dela sobre a nova (o cleanup retornado
          // ao onAuthStateChanged é ignorado pelo Firebase).
          clearExpiryTimer();
          dataRef.current = null;
          setIsPremium(isDev);
          setTrial(NO_TRIAL);
          setIsPlus(false);
          setIsVitalicio(false);
          setLoading(!isDev);
          snapshotReceivedRef = false;
          setSnapshotReceived(false);
          setAccessState(isDev ? 'confirmed' : 'pending');
          clearCachedSubscription();
        }
        uidRef.current = user.uid;
        sawSignedInUser = true;
        emailRef.current = user.email || null;
        // Bypass administrativo imediato: contas do dono já liberam Premium/Vitalício
        // antes mesmo do onSnapshot responder — imune a cache frio pós-deploy.
        if (isAdminEmail(user.email)) {
          setAccessState('confirmed');
          setIsPremium(true);
          setIsVitalicio(true);
          writeCachedSubscription({
            isPremium: true,
            isPlus: false,
            isVitalicio: true,
            uid: user.uid,
            expiresAt: null,
          });
          setLoading(false);
        }
        // Aplica o doc (principal ou legado) e, se estava ATIVA mas
        // já expirou, marca EXPIRADA no MESMO doc de onde veio.
        const applyUserDoc = async (data: any, ref: any) => {
          applyStatus(data, gen);
          const isExplicitlyActive = data.subscription === "ACTIVE" || data.assinatura === "ATIVA";
          const expDateStr = data.dataExpiracao || data.expirationDate;
          let isExpired = false;
          if (expDateStr) {
            const expDate = new Date(expDateStr);
            if (!isNaN(expDate.getTime()) && expDate.getFullYear() < 2099) {
              isExpired = expDate.getTime() <= Date.now();
            }
          }
          if (isExplicitlyActive && isExpired) {
            try {
              const { updateDoc } = await import("firebase/firestore");
              if (disposed || gen !== authGeneration) return;
              await updateDoc(ref, {
                assinatura: "EXPIRADA",
                subscription: "INACTIVE",
              });
            } catch (e) {
              console.warn("Silenced error:", e);
            }
          }
          if (!disposed && gen === authGeneration) setLoading(false);
        };

        const applyNoUserDoc = () => {
          if (disposed || gen !== authGeneration) return;
          clearExpiryTimer();
          markSnapshotReceived();
          if (isAdminEmail(emailRef.current)) {
            setIsPremium(true);
            setIsVitalicio(true);
            setLoading(false);
            return;
          }
          setIsPremium(isDev);
          setTrial(NO_TRIAL);
          setIsPlus(false);
          setIsVitalicio(false);
          setLoading(false);
        };

        // Conta legada (só users/{uid}): listener em tempo real no
        // doc legado — pagamento/upgrade/revogação refletem sem
        // reload (auditoria v1.5.170). No máximo um; morre quando o
        // principal passar a existir, no logout/troca e no cleanup.
        let legacyRetryAttempt = 0;
        let primaryDocExists = false;
        const attachLegacySubscriptionListener = (targetUser: any) => {
          if (disposed || gen !== authGeneration || legacyUnsubscribeSnap || primaryDocExists) return;
          const legacyRef = doc(db, "users", targetUser.uid);
          legacyUnsubscribeSnap = onSnapshot(
            legacyRef,
            async (legacySnap) => {
              if (disposed || gen !== authGeneration) return;
              if (legacySnap.metadata?.fromCache && !legacySnap.exists()) return;
              legacyRetryAttempt = 0;
              if (legacySnap.exists()) {
                await applyUserDoc(legacySnap.data(), legacyRef);
              } else {
                applyNoUserDoc();
              }
            },
            (err) => {
              // Listener morto por erro: zera e reanexa com retry
              // limitado (o principal ausente pode nunca reemitir);
              // status atual preservado durante a janela.
              console.warn("[useSubscription] Listener legado indisponível:", err?.message || err);
              legacyUnsubscribeSnap = null;
              if (legacyRetryAttempt < 2) {
                legacyRetryAttempt += 1;
                window.setTimeout(() => {
                  if (!disposed && gen === authGeneration) {
                    attachLegacySubscriptionListener(targetUser);
                  }
                }, 600);
              }
            }
          );
        };

        const attachUserSubscriptionListener = (targetUser: any, retryAttempt = 0) => {
          if (disposed || gen !== authGeneration) return;
          const userRef = doc(db, "usuarios", targetUser.uid);

          // Retry nunca sobrescreve sem cancelar o anterior.
          clearSnapshotListener();
          activeUnsubscribeSnap = onSnapshot(
            userRef,
            async (snapshot) => {
              if (disposed || gen !== authGeneration) return;
              // Pós-deploy pesado o Firestore pode emitir um snapshot inicial vindo
              // do cache local vazio (fromCache=true, exists=false) antes do servidor
              // responder. Ignora esse snapshot provisório para nunca piscar o Paywall.
              if (snapshot.metadata?.fromCache && !snapshot.exists()) {
                return;
              }
              if (snapshot.exists()) {
                // Principal existe: ele manda, legado sai de cena.
                primaryDocExists = true;
                clearLegacySnapshotListener();
                await applyUserDoc(snapshot.data(), userRef);
              } else {
                primaryDocExists = false;
                attachLegacySubscriptionListener(targetUser);
              }
            },
            (err) => {
              if (disposed || gen !== authGeneration) return;
              clearExpiryTimer();

              // Detecta rejeição transitória por expiração ou renovação de token (Missing or insufficient permissions)
              const errMsg = String(err?.message || "").toLowerCase();
              const errCode = String((err as any)?.code || "").toLowerCase();
              const isPermissionIssue =
                errCode.includes("permission-denied") ||
                errMsg.includes("permission") ||
                errMsg.includes("insufficient");

              if (isPermissionIssue && retryAttempt < 2) {
                console.warn(`[useSubscription] Sessão em renovação (tentativa ${retryAttempt + 1}/2). Atualizando credencial...`);
                (async () => {
                  try {
                    const currentUser = auth.currentUser;
                    if (currentUser) await currentUser.getIdToken(true);
                  } catch (tokenErr) {
                    console.warn("[useSubscription] Falha ao renovar token ID:", tokenErr);
                  }

                  await new Promise((resolve) => setTimeout(resolve, 600));
                  if (disposed || gen !== authGeneration) return;

                  // Reestabelece a escuta em tempo real com a nova credencial válida
                  attachUserSubscriptionListener(targetUser, retryAttempt + 1);
                })();
                return;
              }

              // Se as tentativas se esgotarem ou for outro erro de rede, registra aviso limpo e tenta leitura única
              console.warn("[useSubscription] Listener do usuário indisponível:", err?.message || err);

              (async () => {
                if (disposed || gen !== authGeneration) return;
                try {
                  const { getDoc, doc: docFn } = await import("firebase/firestore");
                  const retrySnap = await getDoc(docFn(db, "usuarios", targetUser.uid));
                  if (disposed || gen !== authGeneration) return;
                  if (retrySnap.exists()) {
                    await applyUserDoc(retrySnap.data(), userRef);
                    return;
                  }
                  // Principal ausente: cai pro legado antes de desistir.
                  const legacySnap = await getDoc(docFn(db, "users", targetUser.uid));
                  if (disposed || gen !== authGeneration) return;
                  if (legacySnap.exists()) {
                    await applyUserDoc(legacySnap.data(), docFn(db, "users", targetUser.uid));
                    attachLegacySubscriptionListener(targetUser);
                    return;
                  }
                } catch (retryErr) {
                  console.warn("Silenced error:", retryErr);
                }
                if (disposed || gen !== authGeneration) return;
                // Anti-Cobrança Repentina: preserva Premium se for admin ou houver cache válido durante instabilidade de rede
                const cachedRaw = readCachedSubscription();
                const cachedSub = cachedRaw && (!cachedRaw.uid || cachedRaw.uid === uidRef.current)
                  ? cachedRaw
                  : null;
                if (isAdminEmail(emailRef.current) || cachedSub?.isPremium) {
                  console.warn("[useSubscription] Rede transitória indisponível: preservando status Premium do cache local.");
                  setIsPremium(true);
                  setIsPlus(cachedSub?.isPlus ?? false);
                  setIsVitalicio(cachedSub?.isVitalicio ?? isAdminEmail(emailRef.current));
                  setLoading(false);
                  return;
                }
                setIsPremium(isDev);
                setTrial(NO_TRIAL);
                setIsPlus(false);
                setIsVitalicio(false);
                setLoading(false);
              })();
            }
          );
        };

        attachUserSubscriptionListener(user, 0);
      } else {
        // Só limpa o cache quando um usuário REALMENTE saiu (vimos um logado
        // antes nesta página). O callback null inicial do boot não limpa —
        // senão o cache anti-flash seria apagado em todo reload antes da
        // sessão persistida do Firebase Auth restaurar, anulando o fix.
        if (sawSignedInUser) {
          clearCachedSubscription();
        }
        const finalizeSignedOut = () => {
          if (disposed || gen !== authGeneration || auth.currentUser) return;
          emailRef.current = null;
          uidRef.current = null;
          sawSignedInUser = false;
          clearExpiryTimer();
          setIsPremium(isDev);
          setTrial(NO_TRIAL);
          setIsPlus(false);
          setIsVitalicio(false);
          setAccessState('confirmed');
          setLoading(false);
        };
        // No boot pós-deploy, aguarda authStateReady() antes de derrubar o
        // cache otimista (isPremium=true) para false. Se a sessão persistida
        // restaurar nesse intervalo, auth.currentUser já estará preenchido e
        // o Paywall nunca chega a abrir.
        if (!sawSignedInUser && typeof (auth as any).authStateReady === "function") {
          (auth as any).authStateReady().then(finalizeSignedOut).catch(finalizeSignedOut);
        } else {
          finalizeSignedOut();
        }
      }
    });

    return () => {
      disposed = true;
      window.clearTimeout(safetyTimeout);
      clearExpiryTimer();
      clearAllSnapshotListeners();
      unsubscribeAuth();
    };
  }, []);

  return { isPremium, trial, isPlus, isVitalicio, loading, accessState, snapshotReceived };
}
