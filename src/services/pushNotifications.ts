/// <reference types="vite/client" />
import { Capacitor } from "@capacitor/core";
import { FirebaseMessaging } from "@capacitor-firebase/messaging";
import { doc, updateDoc, getDoc, arrayUnion, arrayRemove } from "firebase/firestore";
import { auth, db, app } from "./firebase";
import { fetchUserDocShared, resolveUserDocRef } from "./userDocCloudFetch";

const FCM_LOCAL_TOKEN_KEY = "playinfinity_fcm_token";
const FCM_ADMIN_LOCAL_TOKEN_KEY = "playinfinity_admin_fcm_token";

let registerInFlight = false;

// ---------------------------------------------------------------------------
// Modelagem de 3 estados da decisão de notificações (antes era binária).
//
// notifPermission no Firestore (usuarios/{uid}):
//  - 'granted'   → aceitou — passa a receber pushes de lançamentos/dunning.
//  - 'dismissed' → dispensou o modal educativo ("Agora não" / X) sem decidir
//                  no nível do navegador — pode ser re-promptado nativo após
//                  cooldown crescente (7 → 14 → 30 dias por repeat).
//  - 'denied'    → navegador/app BLOQUEOU no nível do sistema. O navegador
//                  não permite re-promptar nativo — só mostrando um modal de
//                  instruções (como desbloquear nas settings do navegador).
//                  Reexibido a cada 30 dias.
//
// Extras:
//  - notifDecidedAt: timestamp da última decisão (para calcular cooldown).
//  - notifPromptCount: quantas vezes o modal foi exibido (backoff do dismiss).
//  - notifPermissionUpdatedAt: compat com leituras legadas.
//
// Sessão atual (in-memory, NÃO persiste entre abas/recarregamentos):
//  - setSessionDismissed() marca que o usuário acabou de dispensar o modal
//    nesta sessão. Evita reabrir o modal imediatamente em navegação SPA.
// ---------------------------------------------------------------------------

const SESSION_DISMISS_COOLDOWN_MS = 60 * 60 * 1000; // 1h na mesma sessão
let sessionDismissedAt = 0;

/** Chamado quando o usuário dispensa o modal nesta sessão. */
export function setSessionDismissed(): void {
  sessionDismissedAt = Date.now();
}

/** True se o usuário dispensou o modal nesta sessão há menos de 1h. */
export function wasSessionDismissedRecently(): boolean {
  return sessionDismissedAt > 0 && Date.now() - sessionDismissedAt < SESSION_DISMISS_COOLDOWN_MS;
}

// Backward-compat: legado callers usavam isNotifLocallyDeclined/setNotifLocallyDeclined
// como "recusou definitivo". Mantemos as funções com semântica compatível mas
// preferimos usar markNotifGranted / markNotifDismissed / markNotifDenied nos
// novos callers.
const NOTIF_DECLINED_LOCAL_KEY = "playinfinity_notif_declined";

/** @deprecated usar wasSessionDismissedRecently() / markNotifDismissed(). */
export function isNotifLocallyDeclined(): boolean {
  // Limpa flag legada se presente — não usamos mais localStorage pra isto.
  try { localStorage.removeItem(NOTIF_DECLINED_LOCAL_KEY); } catch { /* noop */ }
  return wasSessionDismissedRecently();
}

/** @deprecated usar setSessionDismissed() / markNotif*(). */
export function setNotifLocallyDeclined(declined: boolean): void {
  try { localStorage.removeItem(NOTIF_DECLINED_LOCAL_KEY); } catch { /* noop */ }
  if (declined) setSessionDismissed();
}

/**
 * Persiste a decisão do usuário sobre notificações push no Firestore.
 * Status: 'granted' | 'dismissed' | 'denied' (era 'granted' | 'denied').
 * Atualiza notifDecidedAt (cooldown) e notifPermissionUpdatedAt (compat).
 */
export async function saveNotifPermission(
  userId: string,
  status: "granted" | "dismissed" | "denied"
): Promise<void> {
  try {
    const ref = await resolveUserDocRef(userId);
    if (!ref) return;
    // Se for 'dismissed', incrementa notifPromptCount (conta quantas vezes
    // o modal foi exibido — usado pelo backoff 7→14→30 dias).
    if (status === "dismissed") {
      const snap = await getDoc(ref);
      const current = snap.exists() ? Number(snap.data()?.notifPromptCount) || 0 : 0;
      await updateDoc(ref, {
        notifPermission: "dismissed",
        notifDecidedAt: Date.now(),
        notifPermissionUpdatedAt: Date.now(),
        notifPromptCount: current + 1,
      });
      return;
    }
    await updateDoc(ref, {
      notifPermission: status,
      notifDecidedAt: Date.now(),
      notifPermissionUpdatedAt: Date.now(),
    });
  } catch (error) {
    console.warn("[Push] Falha ao salvar decisão de notificações:", error);
  }
}

/** Marca que o usuário ACEITOU notificações (atalho para saveNotifPermission 'granted'). */
export async function markNotifGranted(userId: string): Promise<void> {
  await saveNotifPermission(userId, "granted");
}

/** Marca que o usuário DISPENSOU o modal educativo (re-promptará após cooldown). */
export async function markNotifDismissed(userId: string): Promise<void> {
  await saveNotifPermission(userId, "dismissed");
  setSessionDismissed();
}

/**
 * Marca que o usuário BLOQUEOU no navegador/app (permission='denied').
 * Não incrementa notifPromptCount — decisão final até o usuário desbloquear
 * manualmente nas settings do navegador.
 */
export async function markNotifDenied(userId: string): Promise<void> {
  await saveNotifPermission(userId, "denied");
}

// ---------------------------------------------------------------------------
// Lógica de decisão do gate — função PURA (testável sem Firebase/DOM).
// Extraída em src/services/notifGateLogic.ts para permitir teste isolado.
// ---------------------------------------------------------------------------

export {
  decideNotifGate,
  dismissedCooldownMs,
  type NotifGateAction,
  type BrowserPermission,
} from "./notifGateLogic";

// ---------------------------------------------------------------------------
// Nativos (Capacitor/Android): estado real da permissão no nível do SO.
//
// O WebView do Android NÃO expõe Notification.permission (typeof Notification
// === 'undefined'), então decidir o fluxo do gate no app exige consultar o
// plugin nativo. checkPermissions() reflete o estado do SO:
//  - 'granted' → notificações permitidas (ou Android <13, sem runtime perm).
//  - 'denied'  → BLOQUEADO no sistema (dialog nativo suprimido — só reativa
//                manualmente nas configurações do app).
//  - 'prompt'  → ainda não decidido → o diálogo nativo PODE ser exibido.
// Mapeamos 'prompt' → 'default' para reaproveitar a mesma decideNotifGate.
// ---------------------------------------------------------------------------

/** Estado da permissão nativa, nos mesmos valores de Notification.permission. */
export type NativeNotifPermission = "granted" | "denied" | "default";

/**
 * Consulta o estado da permissão de notificação no SO (app nativo).
 * Retorna null quando não é app nativo ou o plugin falhou — o caller deve
 * usar o fallback 'native' (comportamento conservador antigo).
 */
export async function getNativeNotifPermission(): Promise<NativeNotifPermission | null> {
  if (!Capacitor.isNativePlatform()) return null;
  try {
    const status = await FirebaseMessaging.checkPermissions();
    const receive = String((status as any)?.receive || "");
    if (receive === "granted") return "granted";
    if (receive === "denied") return "denied";
    return "default"; // 'prompt' (dialog nativo ainda pode aparecer) ou desconhecido
  } catch {
    return null; // plugin indisponível (APK muito antigo) — caller usa fallback
  }
}

/**
 * Abre a tela de notificações do app nas configurações do Android
 * (Ajustes → Aplicativos → Play Infinity → Notificações). Único caminho
 * para quem BLOQUEOU no nível do SO — o diálogo nativo é suprimido.
 * Retorna false quando indisponível (navegador ou APK antigo sem o plugin
 * OpenNotificationSettings, que entrou no APK 71/1.4.39).
 */
export async function openNativeNotificationSettings(): Promise<boolean> {
  if (!Capacitor.isNativePlatform()) return false;
  try {
    const cap = Capacitor as any;
    if (typeof cap.isPluginAvailable !== "function" || !cap.isPluginAvailable("OpenNotificationSettings")) {
      return false;
    }
    await cap.Plugins.OpenNotificationSettings.open();
    return true;
  } catch {
    return false;
  }
}

/**
 * Salva/atualiza o token FCM do dispositivo no Firestore.
 * Usa arrayUnion no campo `fcmTokens` para suportar múltiplos dispositivos
 * por usuário sem sobrescrever o token de outros aparelhos.
 * O campo `fcmToken` é mantido por compatibilidade com leituras legadas.
 */
async function saveFcmTokenToCloud(userId: string, token: string): Promise<void> {
  try {
    const ref = await resolveUserDocRef(userId);
    if (!ref) return;
    await updateDoc(ref, {
      fcmTokens: arrayUnion(token),
      fcmToken: token,
      fcmTokenUpdatedAt: Date.now()
    });
  } catch (error) {
    console.warn("[Push] Falha ao salvar token FCM no Firestore:", error);
  }
}

/**
 * Registra o dispositivo para receber push (FCM).
 * - App nativo (Capacitor/Android): plugin @capacitor-firebase/messaging.
 * - Web: Firebase JS SDK + service worker (public/firebase-messaging-sw.js)
 *   + VAPID key (VITE_FIREBASE_VAPID_KEY no .env, gerada no Firebase Console).
 * Retorna true quando o token foi obtido e salvo no Firestore.
 */
export async function registerFcmToken(userId: string): Promise<boolean> {
  if (registerInFlight) return false;
  registerInFlight = true;
  try {
    if (Capacitor.isNativePlatform()) {
      const result = await FirebaseMessaging.requestPermissions();
      const granted = result?.receive === "granted";
      // O token FCM existe mesmo sem POST_NOTIFICATIONS concedida: salva
      // sempre, pra que conceder depois nos Ajustes do Android ja faca o
      // push aparecer na status bar sem depender de novo registro no app.
      const tokenResult = await FirebaseMessaging.getToken();
      const token = tokenResult?.token;
      if (token) {
        localStorage.setItem(FCM_LOCAL_TOKEN_KEY, token);
        await saveFcmTokenToCloud(userId, token);
      }
      return granted && Boolean(token);
    }

    // --- Web (navegador) ---
    const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined;
    if (!vapidKey) {
      console.info("[Push] Push web desativado: configure VITE_FIREBASE_VAPID_KEY (chave de par Web Push no Firebase Console).");
      return false;
    }
    if (typeof Notification === "undefined" || typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return false;
    }
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return false;

    const { getMessaging, getToken, isSupported } = await import("firebase/messaging");
    if (!(await isSupported())) return false;

    const swRegistration = await navigator.serviceWorker.register("/firebase-messaging-sw.js");
    const messaging = getMessaging(app);
    const token = await getToken(messaging, {
      vapidKey,
      serviceWorkerRegistration: swRegistration
    });
    if (token) {
      localStorage.setItem(FCM_LOCAL_TOKEN_KEY, token);
      await saveFcmTokenToCloud(userId, token);
      return true;
    }
    return false;
  } catch (error) {
    console.warn("[Push] FCM bloqueado ou erro ao registrar:", error);
    return false;
  } finally {
    registerInFlight = false;
  }
}

/**
 * Remove o token deste dispositivo do Firestore (usado no logout) — best effort.
 * Garante que um usuário deslogado pare de receber push neste aparelho,
 * sem afetar os tokens de outros dispositivos da mesma conta.
 */
export async function removeFcmTokenFromCloud(): Promise<void> {
  try {
    const user = auth.currentUser;
    if (!user) return;
    const token = localStorage.getItem(FCM_LOCAL_TOKEN_KEY);
    if (!token) return;
    const ref = await resolveUserDocRef(user.uid);
    if (!ref) return;
    await updateDoc(ref, {
      fcmTokens: arrayRemove(token),
      fcmToken: null // campo legado: o array fcmTokens passa a ser a fonte da verdade
    });
    localStorage.removeItem(FCM_LOCAL_TOKEN_KEY);
  } catch (error) {
    console.warn("[Push] Falha ao remover token FCM no logout:", error);
  }
}

/** Abre os detalhes do título do push sem recarregar o app: o App escuta
 *  popstate e troca a view pelo history.state (mesmo mecanismo do voltar). */
function openPushTitle(tmdbIdRaw: unknown): boolean {
  const tmdbId = Number(tmdbIdRaw);
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return false;
  try {
    window.history.pushState(
      { type: "details", id: String(Math.floor(tmdbId)) },
      "",
      `/?pushTmdbId=${Math.floor(tmdbId)}`,
    );
    window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Listener de rotação de token FCM (app nativo) + clique em push
 * (nativo e web via service worker). Retorna cleanup p/ useEffect.
 * O clique abre os detalhes do título certo (data.tmdbId); push sem
 * título só traz o app pra frente. Na abertura a frio pela notificação
 * web, o destino vem em ?pushTmdbId= e é consumido aqui.
 */
export function setupFcmTokenRefreshListener(): () => void {
  const cleanups: Array<() => void> = [];

  // Abertura a frio (web): consome ?pushTmdbId= uma vez.
  try {
    const params = new URLSearchParams(window.location.search);
    const pending = params.get("pushTmdbId");
    if (pending) {
      params.delete("pushTmdbId");
      const qs = params.toString();
      window.history.replaceState(
        window.history.state,
        "",
        `${window.location.pathname}${qs ? `?${qs}` : ""}`,
      );
      // Espera o App montar o listener de popstate antes de navegar.
      const timer = setTimeout(() => openPushTitle(pending), 350);
      cleanups.push(() => clearTimeout(timer));
    }
  } catch { /* sem URL legível: segue sem deep link */ }

  // Clique web com aba aberta: o SW posta o destino em vez de recarregar.
  try {
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const onSwMessage = (event: MessageEvent) => {
        const data = (event as any)?.data;
        if (data?.type !== "playinfinity:push-click") return;
        if (data.tmdbId) openPushTitle(data.tmdbId);
      };
      navigator.serviceWorker.addEventListener("message", onSwMessage);
      cleanups.push(() => navigator.serviceWorker.removeEventListener("message", onSwMessage));
    }
  } catch { /* SW indisponível */ }

  if (!Capacitor.isNativePlatform()) {
    // Web em primeiro plano: o FCM NÃO exibe sozinho (só background via
    // SW) — sem onMessage, push manual/lançamento com a aba aberta
    // sumia em silêncio. Exibe pela registration do SW (mesmo clique/
    // destino do background), só com permissão concedida.
    let fgCancelled = false;
    (async () => {
      try {
        if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
        const { getMessaging, onMessage, isSupported } = await import("firebase/messaging");
        if (fgCancelled || !(await isSupported())) return;
        const unsubscribe = onMessage(getMessaging(app), async (payload: any) => {
          try {
            const data = payload?.data || {};
            const title = payload?.notification?.title || data.title || "Play Infinity";
            const body = payload?.notification?.body || data.body || "";
            const rawUrl = typeof data.url === "string" && data.url.startsWith("/") ? data.url : "/";
            const url = data.tmdbId && rawUrl === "/" ? `/?pushTmdbId=${encodeURIComponent(data.tmdbId)}` : rawUrl;
            const registration = await navigator.serviceWorker.getRegistration();
            if (registration) {
              await registration.showNotification(title, {
                body,
                icon: "/logo.png",
                badge: "/favicon.png",
                tag: data.tag || data.type || undefined,
                data: { url, tmdbId: data.tmdbId || null, type: data.type || null },
              } as NotificationOptions);
            }
          } catch { /* exibição é best-effort */ }
        });
        if (fgCancelled) unsubscribe();
        else cleanups.push(unsubscribe);
      } catch { /* messaging indisponível nesta web */ }
    })();
    return () => {
      fgCancelled = true;
      cleanups.forEach((fn) => fn());
    };
  }
  let cancelled = false;
  const handles: any[] = [];
  const track = (promise: Promise<any>) => {
    promise
      .then((h: any) => {
        if (cancelled) h?.remove?.();
        else handles.push(h);
      })
      .catch(() => {});
  };
  track(FirebaseMessaging.addListener("tokenReceived", async (event: any) => {
    try {
      const token = event?.token;
      const user = auth.currentUser;
      if (!token || !user) return;
      // Rotação não ressuscita token de quem desligou as notificações:
      // sem isto, desligar no perfil removia o token e a próxima rotação
      // gravava de novo por baixo dos panos.
      try {
        // Doc real: opt-out gravado no legado users/{uid} também
        // barra a ressurreição do token na rotação.
        const shared = await fetchUserDocShared(user.uid);
        const perm = shared.exists ? shared.data?.notifPermission : undefined;
        if (perm === "denied" || perm === "dismissed") return;
      } catch { /* doc ilegível: mantém comportamento de atualizar */ }
      localStorage.setItem(FCM_LOCAL_TOKEN_KEY, token);
      await saveFcmTokenToCloud(user.uid, token);
    } catch (error) {
      console.warn("[Push] Erro ao processar tokenReceived:", error);
    }
  }));
  // Toque na notificação com app em background/fechado (Android).
  track(FirebaseMessaging.addListener("notificationActionPerformed", (event: any) => {
    const data = event?.notification?.data || {};
    if (data.tmdbId) {
      openPushTitle(data.tmdbId);
    } else if (typeof data.url === "string" && data.url.includes("pushTmdbId=")) {
      try {
        openPushTitle(new URL(data.url, "https://play-infinity.stream").searchParams.get("pushTmdbId"));
      } catch { /* url inválida: só abre o app */ }
    }
  }));
  return () => {
    cancelled = true;
    cleanups.forEach((fn) => fn());
    handles.forEach((h) => h?.remove?.());
  };
}


/**
 * Registra o navegador do Painel Admin (/admin) especificamente no Guardião (Sentinel).
 * IMPORTANTE:
 * - Nunca registra o aplicativo nativo de assistir (Capacitor/APK), mesmo que o admin
 *   use o mesmo e-mail (ex: naylanmoreira350@gmail.com) na conta comum de assistir.
 * - Não grava em `usuarios/{uid}.fcmTokens` / `fcmToken` (que são exclusivos das
 *   notificações de catálogo/filmes/séries do app de assistir).
 * - Envia exclusivamente para /api/admin/sentinel/register-token (`system_settings/admin_push_tokens`).
 */
export async function registerAdminFcmToken(_userId: string, userEmail?: string): Promise<string | null> {
  try {
    // O aplicativo Android nativo (APK) é exclusivo para assistir conteúdos.
    // Alertas administrativos (Vizer, Encontrei, Canais, Bugs) só devem ir para o Painel Admin Web.
    if (Capacitor.isNativePlatform()) {
      return null;
    }

    let token = localStorage.getItem(FCM_ADMIN_LOCAL_TOKEN_KEY);

    // Navegador Web do Painel Admin (Samsung Internet, Chrome, etc.)
    const vapidKey = import.meta.env.VITE_FIREBASE_VAPID_KEY as string | undefined;
    if (vapidKey && typeof Notification !== "undefined" && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const permission = await Notification.requestPermission();
      if (permission === "granted") {
        const { getMessaging, getToken, isSupported } = await import("firebase/messaging");
        if (await isSupported()) {
          const swRegistration = await navigator.serviceWorker.register("/firebase-messaging-sw.js");
          const messaging = getMessaging(app);
          const webToken = await getToken(messaging, { vapidKey, serviceWorkerRegistration: swRegistration });
          if (webToken) {
            token = webToken;
            localStorage.setItem(FCM_ADMIN_LOCAL_TOKEN_KEY, token);
          }
        }
      }
    }

    if (!token) return null;

    // Registra exclusivamente no cofre do Sentinela (system_settings/admin_push_tokens)
    try {
      const { adminFetch } = await import("./adminApi");
      await adminFetch("/api/admin/sentinel/register-token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, email: userEmail, source: "admin_panel_web" })
      });
    } catch (e) {
      console.warn("[Push] Falha ao registrar token no Sentinela da VPS:", e);
    }

    return token;
  } catch (err) {
    console.warn("[Push] Erro em registerAdminFcmToken:", err);
    return null;
  }
}
