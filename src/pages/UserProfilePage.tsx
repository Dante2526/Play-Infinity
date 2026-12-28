import React, { useState, useEffect, useRef } from "react";
import { AnimatePresence } from "motion/react";
import { Capacitor } from "@capacitor/core";
import { removeFcmTokenFromCloud, registerFcmToken, markNotifGranted, markNotifDismissed, markNotifDenied, getNativeNotifPermission } from "../services/pushNotifications";
import { clearLocalUserData } from "../utils/safeStorage";
import { getOfflinePrefs, setOfflinePrefs } from "../services/smartDownloads";
import {
  Play,
  Bookmark,
  BookmarkCheck,
  Home,
  Film,
  Tv,
  CalendarDays,
  Calendar,
  List as ListIcon,
  Search,
  Star,
  StarHalf,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ThumbsUp,
  MessageSquare,
  Send,
  Check,
  Info,
  Radio,
  Loader2,
  Clock,
  Layers,
  X,
  CheckCircle2,
  ShieldCheck,
  FileText,
  Bell,
  Mic,
  MicOff,
  KeyRound,
  Lock,
  AlertCircle,
  ArrowDownToLine,
  Activity,
  Gauge
} from "lucide-react";
import { useVoiceSearch } from "../hooks/useVoiceSearch";

import { CatalogItem, isCamForItem, WATCHPLAY_DORAMA_IDS } from "../utils/mediaUtils";
import { 
  searchMulti, 
  getDetails, 
  getSeasonDetails, 
  formatImageUrl, 
  getGenreNames, 
  getProviderSeries,
  getProviderMovies,
  discoverMovies,
  discoverSeries,
  getGenreIdByName,
  getMovieReleases,
  getSeriesReleases,
  getAnimes,
  getDoramas,
  FALLBACK_POSTER_IMAGE,
  FALLBACK_BACKDROP_IMAGE,
  TMDBItem, 
  TMDBDetails, 
  Season,
  getTrending,
  getTrailer,
  TrailerVideo
} from "../services/tmdb";
import { getFriendlyErrorMessage } from "../utils/errorTranslator";

function lazyWithRetry<T extends React.ComponentType<any>>(
  componentImport: () => Promise<any>
) {
  return React.lazy(async () => {
    try {
      const module = await componentImport();
      return { default: module.default || Object.values(module)[0] };
    } catch (error) {
      console.warn("[LazyRetry] Dynamic import failed, reloading page...", error);
      const hasReloaded = sessionStorage.getItem("lazy-reload");
      if (!hasReloaded) {
        sessionStorage.setItem("lazy-reload", "true");
        window.location.reload();
      }
      throw error;
    }
  });
}

const WebhookPanelModal = lazyWithRetry(() => import("../components/WebhookPanelModal"));
const ReleaseCalendarPage = lazyWithRetry(() => import("../components/ReleaseCalendarPage"));
const LiveTvPage = lazyWithRetry(() => import("../components/LiveTvPage"));
const NotificationModal = lazyWithRetry(() => import("../components/NotificationModal"));
const PaywallModal = lazyWithRetry(() => import("../components/PaywallModal").then(m => ({ default: m.PaywallModal })));
import { VirtualRemote } from "../components/VirtualRemote";
import {
  getFavoriteIds,
  toggleFavorite,
  isItemFavorite,
  getStaticFavoriteItems,
  resolveFavoriteItems,
  SERIES_EPISODE_SCHEDULE,
  getScheduleForFavorites,
  localDateString
} from "../services/favorites";
import {
  getFavoriteEpisodeNotifications,
  getReadNotificationIds,
  syncNotificationsInBackground
} from "../services/notifications";
import { isCalendarVisible } from "../utils/episodeSourceGate";
import {
  isEpisodeWatched,
  toggleEpisodeWatched,
  markSeasonWatched,
  isSeasonFullyWatched,
  getSeasonWatchedCount,
  clearLocalWatchedEpisodesState
} from "../services/watchedEpisodes";
import { getPlaybackHistory, PlaybackHistoryItem, removePlaybackItem, clearLocalPlaybackHistoryState } from "../services/playbackHistory";
import { AccessibilitySettingsSection, ProfileSettingsSection } from "../components/ProfileSettings";
import { AppSettingsPanel, ViewingHistoryPanel } from "../components/ProfileHistorySettings";
import { filterForKidsProfile, useKidsProfile } from "../hooks/useKidsProfile";

const FALLBACK_POSTER = "https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=500&q=80";
const FALLBACK_BACKDROP = "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=1200&q=80";

const handlePosterError = (e: React.SyntheticEvent<HTMLImageElement, Event>, backdropUrl?: string) => {
  const target = e.currentTarget;
  if (backdropUrl && target.src !== backdropUrl) {
    target.src = backdropUrl;
  } else {
    target.onerror = null;
    target.src = FALLBACK_POSTER;
  }
};



import { OnPlayHandler } from "../types";
import { buildReferralLink, generateReferralCode } from "../services/referralService";
import { Gift, Share2, Copy as CopyIcon } from "lucide-react";
import { auth, db } from "../services/firebase";
import { registerOwnPassword } from "../services/passwordVaultClient";
import { unregisterDeviceSession } from "../services/deviceSessionService";
import { doc, getDoc, updateDoc } from "firebase/firestore";
import { resolveUserDocRef } from "../services/userDocCloudFetch";
import { signOut, updatePassword, reauthenticateWithCredential, EmailAuthProvider, updateProfile } from "firebase/auth";

const GEEK_AVATARS = [
  { id: "ironman", url: "https://image.tmdb.org/t/p/w500/78lPtwv72eTNqFW9COBYI0dWDJa.jpg", name: "Homem de Ferro" },
  { id: "batman", url: "https://image.tmdb.org/t/p/w500/74xTEgt7R36Fpooo50r9T25onhq.jpg", name: "Batman" },
  { id: "spiderman", url: "https://image.tmdb.org/t/p/w500/c24sv2weTHPsmDa7jEMN0m2P3RT.jpg", name: "Homem-Aranha" },
  { id: "deadpool", url: "https://image.tmdb.org/t/p/w500/8cdWjvZQUExUUTzyp4t6EDMubfO.jpg", name: "Deadpool" },
  { id: "superman", url: "https://image.tmdb.org/t/p/w500/8GFtkImmK0K1VaUChR0n9O61CFU.jpg", name: "Superman" },
  { id: "vader", url: "https://image.tmdb.org/t/p/w500/doeFDzZ0Ywp8YUoRaEhVE5UBqka.jpg", name: "Darth Vader" },
  { id: "heisenberg", url: "https://image.tmdb.org/t/p/w500/anFx9aTOOYqgS3v7x3R84Kz67ly.jpg", name: "Heisenberg" },
  { id: "johnwick", url: "https://image.tmdb.org/t/p/w500/wXqWR7dHncNRbxoEGybEy7QTe9h.jpg", name: "John Wick" },
  { id: "mandalorian", url: "https://image.tmdb.org/t/p/w500/sWgBv7LV2PRoQgkxwlibdGXKz1S.jpg", name: "O Mandaloriano" },
  { id: "harleyquinn", url: "https://image.tmdb.org/t/p/w500/h4VB6m0RwcicVEZvzftYZyKXs6K.jpg", name: "Arlequina" },
  { id: "oppenheimer", url: "https://image.tmdb.org/t/p/w500/8Gxv8gSFCU0XGDykEGv7zR1n2ua.jpg", name: "Oppenheimer" },
  { id: "thor", url: "https://image.tmdb.org/t/p/w500/rzRwTcFvttcN1ZpX2xv4j3tSdJu.jpg", name: "Thor" }
];

export function UserProfilePage({ 
  onNavigate,
  onItemClick,
  onPlay
}: { 
  onNavigate: (type: string) => void,
  onItemClick?: (id: number, item?: CatalogItem) => void,
  onPlay?: OnPlayHandler
}) {
  const [favoriteIds, setFavoriteIds] = useState<number[]>(getFavoriteIds());
  const [userReferralCode, setUserReferralCode] = useState<string>("");
  const [referredFriendsCount, setReferredFriendsCount] = useState<number>(0);
  const [referralDiscountSummary, setReferralDiscountSummary] = useState<any>(null);
  const [isCopiedRef, setIsCopiedRef] = useState<boolean>(false);
  const [userName, setUserName] = useState<string>(() => {
    return auth.currentUser?.displayName || (auth.currentUser?.email ? auth.currentUser.email.split('@')[0] : "Naylan Moreira");
  });
  const [userAvatar, setUserAvatar] = useState<string | null>(auth.currentUser?.photoURL || null);
  const [isAvatarModalOpen, setIsAvatarModalOpen] = useState(false);
  const [avatarLoading, setAvatarLoading] = useState(false);
  const [subscriptionLabel, setSubscriptionLabel] = useState<string>("Assinante Premium • Acesso Ilimitado");
  const [isVitalicio, setIsVitalicio] = useState<boolean>(false);
  // Cancelamento da renovação: só existe p/ quem tem assinatura recorrente
  // no Asaas (subscriptionId). Manual/vitalício não oferece o botão.
  const [subscriptionInfo, setSubscriptionInfo] = useState<{
    subscriptionId: string | null;
    cancelled: boolean;
    accessUntil: string | null;
    periodActive: boolean;
    isPlus: boolean;
    isLegacyFee: boolean;
    listFee: number;
  }>({ subscriptionId: null, cancelled: false, accessUntil: null, periodActive: false, isPlus: false, isLegacyFee: false, listFee: 12.99 });
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [cancelError, setCancelError] = useState("");
  const [resubscribeOpen, setResubscribeOpen] = useState(false);
  // Monta na 1ª abertura e fica: desmontar no fechamento cortava o exit.
  const [resubscribeEverOpened, setResubscribeEverOpened] = useState(false);
  useEffect(() => { if (resubscribeOpen) setResubscribeEverOpened(true); }, [resubscribeOpen]);
  // Upgrade Plus no meio do ciclo (só a diferença, vencimento mantido).
  const [plusUpgradeOpen, setPlusUpgradeOpen] = useState(false);
  const [plusUpgradeEverOpened, setPlusUpgradeEverOpened] = useState(false);
  useEffect(() => { if (plusUpgradeOpen) setPlusUpgradeEverOpened(true); }, [plusUpgradeOpen]);

  // Estados do Modal de Troca de Senha e fechamento animado dos modais de perfil
  const [isChangePasswordOpen, setIsChangePasswordOpen] = useState(false);
  const [closingProfileModal, setClosingProfileModal] = useState<"password" | "avatar" | null>(null);
  const profileModalCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (profileModalCloseTimerRef.current) clearTimeout(profileModalCloseTimerRef.current);
  }, []);
  const closeProfileModalSmoothly = (which: "password" | "avatar", applyClose: () => void) => {
    if (closingProfileModal === which) return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setClosingProfileModal(null);
      applyClose();
      return;
    }
    setClosingProfileModal(which);
    if (profileModalCloseTimerRef.current) clearTimeout(profileModalCloseTimerRef.current);
    profileModalCloseTimerRef.current = setTimeout(() => {
      profileModalCloseTimerRef.current = null;
      setClosingProfileModal((cur) => (cur === which ? null : cur));
      applyClose();
    }, 180);
  };
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [passwordError, setPasswordError] = useState("");
  const [passwordSuccess, setPasswordSuccess] = useState("");

  // ===== Notifições Push (toggle manual — caminho de reativação para quem
  // recusou o modal educativo ou bloqueou no navegador) =====
  const [pushEnabled, setPushEnabled] = useState<boolean>(() => {
    // App nativo: o WebView não expõe Notification.permission — usa a
    // existência do token FCM local como fonte da verdade.
    if (Capacitor.isNativePlatform()) return !!localStorage.getItem("playinfinity_fcm_token");
    return typeof Notification !== "undefined" && Notification.permission === "granted" && !!localStorage.getItem("playinfinity_fcm_token");
  });
  const [pushBusy, setPushBusy] = useState(false);
  // (8) Aviso de episódio novo direcionado (só séries que assiste/favorita)
  const [newEpisodePush, setNewEpisodePush] = useState<boolean>(() => getOfflinePrefs().newEpisodePush);
  useEffect(() => {
    const sync = () => setNewEpisodePush(getOfflinePrefs().newEpisodePush);
    window.addEventListener("playinfinity:offline_prefs_updated", sync);
    return () => window.removeEventListener("playinfinity:offline_prefs_updated", sync);
  }, []);
  // Mensagem de aviso exibida quando o navegador bloqueou as notificações
  // (não dá pra re-promptar nativo — usuário precisa desbloquear nas settings).
  const [pushBlockedMessage, setPushBlockedMessage] = useState<string | null>(null);

  const handlePushToggle = async () => {
    const user = auth.currentUser;
    if (!user || pushBusy) return;
    setPushBusy(true);
    setPushBlockedMessage(null);
    try {
      if (pushEnabled) {
        // Desativa: remove o token deste aparelho e marca decisão 'denied'.
        // decideNotifGate respeita isto (retorna 'hidden' mesmo se browser
        // perm='granted') — não reativa sozinho, só via toggle.
        await removeFcmTokenFromCloud();
        await markNotifDenied(user.uid);
        setPushEnabled(false);
      } else {
        // Ativa: precisa que o sistema NÃO tenha bloqueado as notificações.
        if (Capacitor.isNativePlatform()) {
          // App nativo: consulta o estado real no SO (o WebView não expõe
          // Notification.permission).
          const osPerm = await getNativeNotifPermission();
          if (osPerm === "denied") {
            // Bloqueado no Android — o diálogo nativo é suprimido; só reativa
            // manualmente nos Ajustes do aparelho.
            setPushBlockedMessage(
              "As notificações do app estão desativadas no Android. Abra Ajustes → Aplicativos → Play Infinity → Notificações e ative \"Mostrar notificações\". Depois volte aqui e ative o interruptor novamente."
            );
            await markNotifDenied(user.uid);
            return;
          }
        } else if (typeof Notification !== "undefined" && Notification.permission === "denied") {
          // Navegador bloqueou — não dá pra re-promptar nativo.
          setPushBlockedMessage(
            "O navegador bloqueou as notificações deste site. Para reativar, abra as configurações do navegador → Permissões do site → Notificações → Permitir, e recarregue a página."
          );
          await markNotifDenied(user.uid);
          return;
        }
        const ok = await registerFcmToken(user.uid);
        if (ok) {
          await markNotifGranted(user.uid);
          setPushEnabled(true);
        } else {
          // Falha no registro: no app nativo com permissão OK no SO, a causa
          // quase certa é APK antigo SEM config do Firebase (google-services.json
          // faltava nos builds até 71/1.4.39). No browser, usuário dispensou o
          // prompt nativo sem decidir.
          setPushBlockedMessage(
            Capacitor.isNativePlatform()
              ? "Não foi possível registrar as notificações — o app instalado parece estar numa versão antiga. Atualize o aplicativo para a versão mais recente e tente de novo."
              : "Não foi possível ativar — você fechou o pedido do navegador sem decidir? Tente novamente em alguns instantes."
          );
          await markNotifDismissed(user.uid);
        }
      }
    } finally {
      setPushBusy(false);
    }
  };

  const handleLogout = async () => {
    try {
      const currentUid = auth.currentUser?.uid;
      if (currentUid) {
        await unregisterDeviceSession(currentUid);
      }
      await removeFcmTokenFromCloud(); // Remove o token FCM deste aparelho antes de sair
      // clearLocalUserData() cobre TODAS as chaves reais de dados de conta
      // (playinfinity_user_favorites, favorite_timestamps, read_notifications,
      // deleted_history, comments_*, caches de agenda, etc.). A lista manual
      // antiga removia a chave morta "playinfinity_favorites" — os favoritos
      // reais sobravam no navegador até um login seguinte mesclá-los na conta
      // nova. Limpa ANTES do signOut pra garantir limpeza mesmo se o signOut
      // falhar (o onAuthStateChanged(null) do App.tsx chama de novo — idempotente).
      clearLocalUserData();
      clearLocalPlaybackHistoryState();
      clearLocalWatchedEpisodesState();
      await signOut(auth);
      onNavigate('home');
    } catch (err) {
      console.error("Erro ao encerrar sessão:", err);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError("");
    setPasswordSuccess("");

    if (newPassword.length < 6) {
      setPasswordError("A nova senha deve ter no mínimo 6 caracteres.");
      return;
    }

    if (newPassword !== confirmPassword) {
      setPasswordError("A confirmação não coincide com a nova senha.");
      return;
    }

    const user = auth.currentUser;
    if (!user || !user.email) {
      setPasswordError("Usuário não autenticado.");
      return;
    }

    setPasswordLoading(true);

    try {
      // 1. Reautentica com a senha atual para validação de segurança
      const credential = EmailAuthProvider.credential(user.email, currentPassword);
      await reauthenticateWithCredential(user, credential);

      // 2. Atualiza a senha no Authentication
      await updatePassword(user, newPassword);

      // 3. Registra a nova senha no cofre do servidor (criptografada,
      // fora do documento do cliente) para o painel continuar em dia.
      const vaultResult = await registerOwnPassword(newPassword);
      if (!vaultResult.ok) {
        console.warn("[Perfil] Senha nova não registrada no cofre:", vaultResult.error);
        setPasswordSuccess("Senha alterada! Só não foi possível sincronizar a cópia do painel agora.");
      } else {
        setPasswordSuccess("Senha alterada com sucesso!");
      }
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setTimeout(() => {
        setIsChangePasswordOpen(false);
        setPasswordSuccess("");
      }, 1800);
    } catch (err: any) {
      console.error("Erro ao alterar senha:", err);
      setPasswordError(getFriendlyErrorMessage(err, "Não foi possível alterar a senha. Tente novamente."));
    } finally {
      setPasswordLoading(false);
    }
  };

  const handleAvatarSelect = async (url: string) => {
    if (!auth.currentUser) return;
    setAvatarLoading(true);
    try {
      await updateProfile(auth.currentUser, { photoURL: url });
      try { await updateDoc(doc(db, "usuarios", auth.currentUser.uid), { photoURL: url }); } catch(e){console.warn("Silenced error:", e);}
      try { await updateDoc(doc(db, "users", auth.currentUser.uid), { photoURL: url }); } catch(e){console.warn("Silenced error:", e);}
      setUserAvatar(url);
      closeProfileModalSmoothly("avatar", () => setIsAvatarModalOpen(false));
    } catch (err) {
      console.error("Erro ao atualizar avatar:", err);
      alert("Não foi possível atualizar o avatar. Tente novamente.");
    } finally {
      setAvatarLoading(false);
    }
  };

  const handleCancelSubscription = async () => {
    const user = auth.currentUser;
    if (!user || cancelBusy) return;
    setCancelBusy(true);
    setCancelError("");
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/cancel-subscription", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Não foi possível cancelar agora. Tente novamente.");
      }
      setSubscriptionInfo((prev) => ({
        ...prev,
        cancelled: true,
        accessUntil: typeof data.accessUntil === "string" ? data.accessUntil : prev.accessUntil,
      }));
      setCancelConfirmOpen(false);
    } catch (err: any) {
      setCancelError(getFriendlyErrorMessage(err, "Não foi possível cancelar agora. Tente novamente."));
    } finally {
      setCancelBusy(false);
    }
  };

  useEffect(() => {
    const fetchUserData = async () => {
      const user = auth.currentUser;
      if (!user) return;
      
      let vitalicio = false;

      // 1. Admin pelo próprio doc (mesmo critério do isAdmin() das
      // regras): query por e-mail em administradores era negada p/
      // todo não-admin.
      try {
        const adminSnap = await getDoc(doc(db, "administradores", user.uid));
        if (adminSnap.exists()) vitalicio = true;
      } catch (adminErr) {
        console.warn("Verificação de administradores:", adminErr);
      }

      // 2. Consulta o documento do usuário
      try {
        let snap = await getDoc(doc(db, "usuarios", user.uid));
        if (!snap.exists()) {
          snap = await getDoc(doc(db, "users", user.uid));
        }
        if (snap.exists()) {
          const data = snap.data();

          // Sincroniza código de indicação
          const myRef = data.referralCode || generateReferralCode(data.nome || data.displayName, user.email, user.uid);
          setUserReferralCode(myRef);
          setReferralDiscountSummary(data.referralDiscountSummary || null);
          if (!data.referralCode) {
            try { const ref = await resolveUserDocRef(user.uid); if (ref) updateDoc(ref, { referralCode: myRef }).catch(() => {}); } catch(e){}
          }

          // Total de amigos na rede vem do servidor (query do cliente
          // em usuarios de terceiros é negada pelas regras).
          try {
            const token = await user.getIdToken().catch(() => null);
            if (token) {
              fetch("/api/referral/sync", {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                body: "{}",
              }).then((r) => r.json()).then((data) => {
                if (typeof data?.referredFriendsCount === "number") {
                  setReferredFriendsCount(data.referredFriendsCount);
                }
              }).catch(() => {});
            }
          } catch (e) {}

          // Sincroniza nome
          const name = data.nome || data.name || data.displayName || data.nomeExibicao;
          if (name) {
            setUserName(name);
          } else if (user.displayName) {
            setUserName(user.displayName);
          } else if (user.email) {
            setUserName(user.email.split('@')[0]);
          }

          // Verifica se tipo de acesso é vitalício
          const tipoAcesso = (data.tipoAcesso || data.accessType || "").toLowerCase();
          if (tipoAcesso === "vitalicio" || tipoAcesso === "vitalício") {
            vitalicio = true;
          }

          const rawExpInfo = data.dataExpiracao || data.expirationDate || null;
          const expMsInfo = rawExpInfo ? new Date(rawExpInfo).getTime() : NaN;
          const rawFeeInfo = data.valorMensalidade ?? data.valor ?? data.monthlyFee;
          setSubscriptionInfo({
            subscriptionId: typeof data.subscriptionId === "string" && data.subscriptionId ? data.subscriptionId : null,
            cancelled: !!data.subscriptionCancelledAt,
            accessUntil: rawExpInfo,
            periodActive: Number.isFinite(expMsInfo) && expMsInfo > Date.now(),
            isPlus: data.plano === "plus",
            isLegacyFee: rawFeeInfo === 9.90 || rawFeeInfo === "9,90" || rawFeeInfo === "9.90",
            listFee: (() => {
              const parsed = typeof rawFeeInfo === "number" ? rawFeeInfo
                : typeof rawFeeInfo === "string" ? Number(rawFeeInfo.replace(".", "").replace(",", ".")) : NaN;
              return Number.isFinite(parsed) && parsed > 0 && parsed < 17 ? parsed : 12.99;
            })(),
          });

          if (vitalicio) {
            setIsVitalicio(true);
            setSubscriptionLabel("Assinante Premium • Acesso Ilimitado Vitalício");
          } else {
            setIsVitalicio(false);
            const rawExp = data.dataExpiracao || data.expirationDate;
            if (rawExp) {
              const expDate = new Date(rawExp);
              if (!isNaN(expDate.getTime())) {
                const isPast = expDate.getTime() < Date.now();
                const isTeste = tipoAcesso === "teste";
                if (isTeste) {
                  const timeStr = expDate.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
                  const dateStr = expDate.toLocaleDateString("pt-BR");
                  setSubscriptionLabel(isPast 
                    ? `Acesso Teste Vencido em: ${dateStr} às ${timeStr}`
                    : `Vencimento: ${dateStr} às ${timeStr}`
                  );
                } else {
                  const dateStr = expDate.toLocaleDateString("pt-BR");
                  setSubscriptionLabel(isPast 
                    ? `Assinatura Vencida em: ${dateStr}`
                    : `Vencimento: ${dateStr}`
                  );
                }
              } else {
                setSubscriptionLabel(`Vencimento: ${rawExp}`);
              }
            } else {
              setSubscriptionLabel("Assinante Ativo");
            }
          }
        } else {
          // Se não houver documento em users, mas for admin
          if (vitalicio) {
            setIsVitalicio(true);
            setSubscriptionLabel("Assinante Premium • Acesso Ilimitado Vitalício");
          }
        }
      } catch (err) {
        console.error("Erro ao carregar perfil do usuário:", err);
      }
    };
    fetchUserData();
  }, []);

  const userInitial = (userName.trim() || 'N').charAt(0).toUpperCase();

  const kidsProfile = useKidsProfile();
  const [openProfilePanel, setOpenProfilePanel] = useState<'history' | 'settings' | null>(null);
  const [favoriteItems, setFavoriteItems] = useState<CatalogItem[]>(() => getStaticFavoriteItems(getFavoriteIds()));
  const visibleFavoriteItems = filterForKidsProfile<CatalogItem>(favoriteItems, kidsProfile);
  const [scheduleTick, setScheduleTick] = useState<number>(0);
  // Token de identidade da resolução de favoritos: resolve antigo e
  // lento (TMDB) não sobrescreve o resultado da lista/perfil atual —
  // `mounted` sozinho não distinguia duas resoluções vivas.
  const favoriteResolveTokenRef = useRef(0);
  const resolveFavoritesGuarded = (ids: number[]) => {
    const token = ++favoriteResolveTokenRef.current;
    const signature = ids.join(',');
    resolveFavoriteItems(ids).then(items => {
      if (favoriteResolveTokenRef.current === token
        && getFavoriteIds().join(',') === signature) {
        setFavoriteItems(items);
      }
    }).catch(() => {});
  };

  // Resolve favoritos completos (catálogo estático + cache local + TMDB para itens fora do catálogo local)
  useEffect(() => {
    resolveFavoritesGuarded(favoriteIds);
    if (favoriteIds.length > 0) {
      syncNotificationsInBackground(favoriteIds);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favoriteIds]);

  useEffect(() => {
    let mounted = true;
    const handleFavUpdate = (e: any) => {
      const ids = e.detail || getFavoriteIds();
      setFavoriteIds(ids);
      setFavoriteItems(getStaticFavoriteItems(ids));
      resolveFavoritesGuarded(ids);
    };
    const handleScheduleUpdate = () => {
      if (mounted) setScheduleTick(t => t + 1);
    };
    window.addEventListener("playinfinity:favorites_updated", handleFavUpdate);
    window.addEventListener("playinfinity:notifications_updated", handleScheduleUpdate);
    return () => {
      mounted = false;
      window.removeEventListener("playinfinity:favorites_updated", handleFavUpdate);
      window.removeEventListener("playinfinity:notifications_updated", handleScheduleUpdate);
    };
  }, []);

  // Data LOCAL (UTC virava o dia às 21h no Brasil e a "semana"
  // contava episódio de amanhã como hoje / perdia o de hoje).
  const todayStr = localDateString();
  const nextWeekDate = new Date();
  nextWeekDate.setDate(nextWeekDate.getDate() + 7);
  const nextWeekStr = localDateString(nextWeekDate);
  const followedSeries = visibleFavoriteItems.filter(item => item.type === 'series');
  const scheduledEpisodes = React.useMemo(() => getScheduleForFavorites(favoriteIds), [favoriteIds, scheduleTick]);
  // Kids: contagem só de série visível no perfil criança (a agenda vem
  // de todos os favoritos; episódio adulto escondido não conta).
  const kidsVisibleSeriesIds = new Set(
    followedSeries.flatMap(item => [Number(item.id), Number(item.tmdbId)]).filter(n => n > 0),
  );
  const thisWeekEpisodes = scheduledEpisodes.filter(
    e => (!kidsProfile || kidsVisibleSeriesIds.has(Number(e.seriesId)) || (e.tmdbId ? kidsVisibleSeriesIds.has(Number(e.tmdbId)) : false))
      && isCalendarVisible(e, todayStr)
      && (e.status === 'today' || (e.status !== 'season_ended' && e.status !== 'series_ended' && e.airDate >= todayStr && e.airDate <= nextWeekStr))
  );

  return (
    <div className="pi-site-page-in flex-1 w-full flex flex-col z-20 relative min-h-screen pt-28 md:pt-32 px-4 md:px-12 bg-[#0a0a0a] pb-24 text-white">
      <div className="max-w-4xl mx-auto w-full">
        <h1 className="text-3xl md:text-5xl font-black text-white tracking-tighter mb-8 uppercase text-center md:text-left">
          Meu Perfil
        </h1>
        
        {/* Card do Usuário */}
        <div className="pi-site-hero-in bg-[#111111] border border-white/5 rounded-3xl p-6 md:p-8 mb-8 flex flex-col md:flex-row items-center md:items-start gap-6 md:gap-8 shadow-xl relative overflow-hidden">
          {/* Decorative glow */}
          <div className="absolute -top-32 -right-32 w-96 h-96 bg-orange-600/10 rounded-full blur-[100px] pointer-events-none"></div>
          
          <button 
            onClick={() => setIsAvatarModalOpen(true)}
            className="group relative w-24 h-24 md:w-32 md:h-32 rounded-full border-[4px] border-[#0a0a0a] flex items-center justify-center shadow-[0_0_30px_rgba(234,88,12,0.6)] shrink-0 overflow-hidden transition-transform hover:scale-105 bg-gradient-to-tr from-orange-600 to-orange-400"
          >
            {userAvatar ? (
              <img key={userAvatar} src={userAvatar} alt={userName} className="pi-site-content-in w-full h-full object-cover" />
            ) : (
              <span className="font-black text-4xl md:text-5xl text-white">{userInitial}</span>
            )}
            
            {/* Hover Overlay */}
            <div className="absolute inset-0 bg-black/60 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col items-center justify-center gap-1 backdrop-blur-sm">
              <span className="text-white text-xs font-bold uppercase tracking-wider">Alterar</span>
            </div>
          </button>
          
          <div className="flex flex-col items-center md:items-start flex-1 text-center md:text-left">
            <h2 className="text-2xl md:text-3xl font-bold text-white mb-1">{userName}</h2>
            <div className="mb-5 flex items-center justify-center md:justify-start">
              <span className="inline-flex items-center px-3 py-1 rounded-full bg-orange-500/10 border border-orange-500/20 text-orange-300 text-xs font-semibold tracking-wide">
                {subscriptionLabel}
              </span>
            </div>

            {/* Cancelamento da renovação (só assinatura recorrente no Asaas;
                perfil kids não mexe na assinatura do responsável) */}
            {!kidsProfile && !isVitalicio && subscriptionInfo.subscriptionId && (
              <div className="mb-6 w-full max-w-md text-left">
                {subscriptionInfo.cancelled ? (
                  <div className="rounded-2xl border border-amber-500/25 bg-amber-500/10 p-4">
                    <p className="text-sm text-amber-200 font-semibold">Renovação cancelada</p>
                    <p className="text-xs text-neutral-300 mt-1 leading-relaxed">
                      {subscriptionInfo.periodActive && subscriptionInfo.accessUntil
                        ? <>Seu acesso continua até <strong>{new Date(subscriptionInfo.accessUntil).toLocaleDateString("pt-BR")}</strong> e nenhuma nova cobrança será feita.</>
                        : "Nenhuma nova cobrança será feita."}
                      {" "}Para voltar, assine novamente quando quiser.
                    </p>
                    <button
                      type="button"
                      onClick={() => setResubscribeOpen(true)}
                      className="mt-3 px-4 py-2.5 min-h-[44px] bg-orange-600 hover:bg-orange-500 active:scale-95 text-white rounded-xl text-xs font-bold transition-all cursor-pointer"
                    >
                      Assinar novamente
                    </button>
                  </div>
                ) : cancelConfirmOpen ? (
                  <div className="rounded-2xl border border-red-500/25 bg-red-500/10 p-4">
                    <p className="text-sm text-white font-semibold">Cancelar a renovação?</p>
                    <p className="text-xs text-neutral-300 mt-1 leading-relaxed">
                      {subscriptionInfo.periodActive && subscriptionInfo.accessUntil
                        ? <>Cancela a renovação automática: seu acesso continua até <strong>{new Date(subscriptionInfo.accessUntil).toLocaleDateString("pt-BR")}</strong>, sem novas cobranças depois disso.</>
                        : "Cancela a renovação automática e nenhuma nova cobrança será feita."}
                      {" "}Você pode assinar de novo quando quiser.
                    </p>
                    {cancelError && <p className="text-xs text-red-400 mt-2">{cancelError}</p>}
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setCancelConfirmOpen(false)}
                        disabled={cancelBusy}
                        className="px-4 py-2.5 min-h-[44px] bg-white/10 hover:bg-white/15 text-white rounded-xl text-xs font-bold transition-all cursor-pointer disabled:opacity-50"
                      >
                        Manter assinatura
                      </button>
                      <button
                        type="button"
                        onClick={handleCancelSubscription}
                        disabled={cancelBusy}
                        className="px-4 py-2.5 min-h-[44px] bg-red-600 hover:bg-red-500 active:scale-95 text-white rounded-xl text-xs font-bold transition-all cursor-pointer disabled:opacity-50 flex items-center gap-2"
                      >
                        {cancelBusy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                        {cancelBusy ? "Cancelando..." : "Cancelar renovação"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => { setCancelError(""); setCancelConfirmOpen(true); }}
                    className="text-xs font-semibold text-neutral-400 hover:text-red-300 underline underline-offset-4 transition-colors cursor-pointer min-h-[44px]"
                  >
                    Cancelar renovação da assinatura
                  </button>
                )}
              </div>
            )}
            {!kidsProfile && !isVitalicio && !subscriptionInfo.subscriptionId && subscriptionInfo.periodActive && (
              <p className="mb-6 text-[11px] text-neutral-500 max-w-md text-left">
                Seu acesso não tem renovação automática no app — nada a cancelar por aqui.
              </p>
            )}

            {/* Upgrade Plus no meio do ciclo: período base vigente paga só
                a diferença (R$ 4,01 base novo / R$ 4,00 base antigo / legado R$ 7,10), vencimento mantido,
                Plus só após o pagamento confirmar. */}
            {!kidsProfile && !isVitalicio && !subscriptionInfo.isPlus
              && !subscriptionInfo.cancelled && subscriptionInfo.periodActive && (
              <div className="mb-6 w-full max-w-md text-left rounded-2xl border border-purple-500/25 bg-purple-500/10 p-4">
                <p className="text-sm text-purple-200 font-semibold">Plano Plus: pague só a diferença</p>
                <p className="text-xs text-neutral-300 mt-1 leading-relaxed">
                  Seu ciclo atual já está pago
                  {subscriptionInfo.accessUntil
                    ? <> até <strong>{new Date(subscriptionInfo.accessUntil).toLocaleDateString("pt-BR")}</strong></>
                    : ""}.
                  Pague só a diferença de <strong>R$ {(17 - subscriptionInfo.listFee).toFixed(2).replace(".", ",")}</strong> agora
                  e libere um 2º perfil, downloads offline e 2 telas ao mesmo tempo em perfis diferentes, sem mudar seu vencimento.
                  Depois, o Plus custa R$ 17,00/mês no Pix ou R$ 16,00/mês no cartão.
                </p>
                <button
                  type="button"
                  onClick={() => setPlusUpgradeOpen(true)}
                  className="mt-3 px-4 py-2.5 min-h-[44px] bg-purple-600 hover:bg-purple-500 active:scale-95 text-white rounded-xl text-xs font-bold transition-all cursor-pointer"
                >
                  Quero o Plus pagando só a diferença
                </button>
              </div>
            )}
            
            {/* Badges de estatísticas */}
            <div className="grid grid-cols-3 gap-3 w-full max-w-md mb-6">
              <button 
                type="button"
                tabIndex={0}
                onClick={() => onNavigate('favorites')}
                className="bg-white/5 hover:bg-white/10 border border-white/10 rounded-2xl p-3 text-center cursor-pointer transition-all hover:scale-105"
                title="Ver Favoritos"
              >
                <span className="block text-xl font-black text-orange-500">{kidsProfile ? visibleFavoriteItems.length : Math.max(favoriteItems.length, favoriteIds.length)}</span>
                <span className="text-[11px] text-neutral-400 font-medium ml-[3px]">Favoritos</span>
              </button>

              <button 
                type="button"
                tabIndex={0}
                onClick={() => onNavigate('calendar')}
                className="bg-white/5 hover:bg-white/10 border border-white/10 rounded-2xl p-3 text-center cursor-pointer transition-all hover:scale-105"
                title="Ver Séries Seguidas"
              >
                <span className="block text-xl font-black text-white">{followedSeries.length}</span>
                <span className="text-[11px] text-neutral-400 font-medium ml-[3px]">Séries Seguidas</span>
              </button>

              <button 
                type="button"
                tabIndex={0}
                onClick={() => onNavigate('calendar')}
                className="bg-white/5 hover:bg-white/10 border border-white/10 rounded-2xl p-3 text-center cursor-pointer transition-all hover:scale-105"
                title="Ver Lançamentos da Semana"
              >
                <span className="block text-xl font-black text-emerald-400">{thisWeekEpisodes.length}</span>
                <span className="text-[11px] text-neutral-400 font-medium ml-[3px]">Lançamentos</span>
              </button>
            </div>
          </div>
        </div>

        {/* CARD INDIQUE UM AMIGO */}
        {userReferralCode && (
          <div className="pi-site-row-in bg-gradient-to-br from-orange-600/15 via-[#161616] to-[#111111] border border-orange-500/25 rounded-2xl sm:rounded-3xl p-4 sm:p-6 md:p-8 mb-8 shadow-xl relative overflow-hidden w-full min-w-0">
            <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-5 sm:gap-6 w-full min-w-0">
              <div className="flex-1 min-w-0 w-full">
                <div className="flex items-center gap-2 mb-2 flex-wrap">
                  <div className="p-2 bg-orange-500/20 text-orange-400 rounded-xl shrink-0">
                    <Gift className="w-5 h-5" />
                  </div>
                  <h3 className="text-lg sm:text-xl md:text-2xl font-black text-white break-words min-w-0">
                    Indique um Amigo & Acompanhe sua Rede
                  </h3>
                  {referredFriendsCount > 0 && (
                    <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 shrink-0">
                      {referredFriendsCount} {referredFriendsCount === 1 ? 'amigo indicado' : 'amigos indicados'}
                    </span>
                  )}
                </div>
                <p className="text-neutral-400 text-xs sm:text-sm leading-relaxed max-w-2xl break-words">
                  Compartilhe seu link exclusivo. Quando seu amigo se cadastrar por ele e pagar a primeira mensalidade, você ganha <strong className="text-emerald-300">R$ 2,00 de desconto</strong> na sua próxima mensalidade — automático.
                </p>

                {referralDiscountSummary && (referralDiscountSummary.applied > 0 || referralDiscountSummary.pending > 0) && (
                  <p className="mt-3 rounded-xl bg-emerald-500/10 border border-emerald-500/25 px-3.5 py-2.5 text-sm font-semibold text-emerald-300 max-w-xl">
                    {referralDiscountSummary.applied > 0
                      ? "Seu desconto de R$ 2 já está aplicado na sua próxima mensalidade. 🎉"
                      : `Você tem ${referralDiscountSummary.pending} desconto(s) de R$ 2 aguardando a próxima mensalidade.`}
                  </p>
                )}

                {/* Caixa do Link e Ações Mobile-First */}
                <div className="mt-4 flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 max-w-xl w-full min-w-0">
                  <div className="bg-black/60 border border-white/10 rounded-xl px-3.5 py-2.5 text-xs text-white/80 font-mono flex-1 min-w-0 truncate select-all">
                    {buildReferralLink(userReferralCode)}
                  </div>
                  <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 w-full sm:w-auto shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        const link = buildReferralLink(userReferralCode);
                        navigator.clipboard.writeText(link);
                        setIsCopiedRef(true);
                        setTimeout(() => setIsCopiedRef(false), 2500);
                      }}
                      className="px-4 py-2.5 bg-orange-500 hover:bg-orange-600 active:scale-95 text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer shadow-lg shadow-orange-500/20 min-h-[44px]"
                    >
                      {isCopiedRef ? (
                        <>
                          <Check className="pi-site-check-pop w-4 h-4 text-white" />
                          <span>Copiado!</span>
                        </>
                      ) : (
                        <>
                          <CopyIcon className="w-4 h-4" />
                          <span>Copiar Link</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const link = buildReferralLink(userReferralCode);
                        const msg = encodeURIComponent(`Assista a filmes, séries, doramas e animes em alta definição no Play Infinity!\n\nAcesse pelo meu link e teste grátis por 30 minutos:\n${link}`);
                        window.open(`https://api.whatsapp.com/send?text=${msg}`, '_blank');
                      }}
                      className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer shadow-lg shadow-emerald-600/20 min-h-[44px]"
                      title="Compartilhar no WhatsApp"
                    >
                      <Share2 className="w-4 h-4" />
                      <span>WhatsApp</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Perfis adulto/criança + acessibilidade (legenda/contraste/narração) */}
        <ProfileSettingsSection />
        <AccessibilitySettingsSection />

        {/* PRÉVIA DOS FAVORITOS NO PERFIL */}
        <div className="pi-site-row-in mb-10">
          <div className="flex items-center justify-between mb-4">
            <h3 className="text-xl font-bold text-white pl-3 border-l-4 border-orange-500 flex items-center gap-2">
              <Bookmark className="w-4 h-4 text-orange-500" />
              <span className="ml-[3px]">Meus Favoritos</span>
            </h3>
            {visibleFavoriteItems.length > 0 && (
              <button 
                type="button"
                tabIndex={0}
                onClick={() => onNavigate('favorites')}
                className="px-3.5 py-1.5 rounded-full bg-white/10 hover:bg-orange-600 border border-white/10 hover:border-orange-500 text-orange-400 hover:text-white text-xs font-semibold transition-all flex items-center gap-1.5 cursor-pointer shadow-sm hover:shadow-[0_0_15px_rgba(234,88,12,0.4)]"
                title="Ver lista completa de favoritos"
              >
                <span className="text-center ml-[3px]">Ver todos ({visibleFavoriteItems.length})</span>
                <ChevronRight className="w-3.5 h-3.5 ml-0" />
              </button>
            )}
          </div>

          {visibleFavoriteItems.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4">
              {visibleFavoriteItems.slice(0, 4).map((item, idx) => (
                <div 
                  key={item.id}
                  style={{ ["--pi-delay" as any]: `${Math.min(idx, 8) * 35}ms` }} 
                  tabIndex={0}
                  role="button"
                  onClick={() => onItemClick?.(item.id, item)}
                  onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onItemClick?.(item.id, item); } }}
                  className="pi-site-card-in relative rounded-2xl overflow-hidden bg-[#121212] border border-neutral-800 hover:border-orange-500/50 transition-all duration-300 group cursor-pointer aspect-[2/3]"
                >
                  <img 
                    src={item.posterUrl || item.imageUrl} 
                    alt={item.title} 
                    className="w-full h-full object-cover group-hover:scale-105 group-[.tv-focused]:scale-105 transition-transform duration-500"
                    loading="lazy"
                    onError={(e) => handlePosterError(e, item.backdropUrl)}
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/30 to-transparent"></div>

                  <div className="absolute top-2.5 left-2.5 z-10 px-2 py-0.5 rounded bg-black/60 backdrop-blur-md text-[10px] font-bold text-orange-400 uppercase">
                    {item.type === 'series' ? 'Série' : 'Filme'}
                  </div>

                  {/* Play Overlay */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 group-[.tv-focused]:opacity-100 group-focus:opacity-100 transition-opacity">
                    <div 
                      onClick={(e) => {
                        e.stopPropagation();
                        if (kidsProfile) { onItemClick?.(item.id, item); return; }
                        onPlay?.(
                          item.title, 
                          item.playerUrl, 
                          item.type, 
                          item.tmdbId || item.id, 
                          item.imdbId, 
                          1, 
                          1, 
                          item.quality, 
                          isCamForItem(item),
                          undefined,
                          false,
                          item.imageUrl,
                          item.backdropUrl,
                          item.posterUrl
                        );
                      }}
                      className="w-12 h-12 bg-orange-600 rounded-full flex items-center justify-center shadow-[0_0_20px_rgba(234,88,12,0.8)] text-white hover:scale-110 active:scale-95 transition-transform"
                    >
                      <Play className="w-5 h-5 fill-white ml-0.5" />
                    </div>
                  </div>

                  <div className="absolute bottom-3 inset-x-0 px-3 text-center">
                    <span className="block font-bold text-xs text-white truncate drop-shadow-md">
                      {item.title}
                    </span>
                    <span className="block text-[10px] text-neutral-400 mt-0.5">
                      {item.year} • {item.rating}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="pi-site-empty-in bg-[#111111] border border-white/5 rounded-2xl p-6 text-center text-neutral-500">
              <p className="text-sm">Você ainda não possui títulos nos favoritos.</p>
              <button 
                onClick={() => onNavigate('home')} 
                className="mt-3 px-4 py-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-semibold transition-colors cursor-pointer"
              >
                Explorar Catálogo
              </button>
            </div>
          )}
        </div>

        {/* Menu de Configurações */}
        <div className="space-y-3">
          <h3 className="text-xl font-bold text-white mb-4 pl-3 border-l-4 border-orange-500">
            Navegação & Preferências
          </h3>
          
          {[
            { 
              label: 'Meus Downloads', 
              desc: 'Filmes e episódios baixados no seu dispositivo',
              icon: <ArrowDownToLine className="w-5 h-5 text-blue-400" />,
              onClick: () => onNavigate('downloads') 
            },
            { 
              label: 'Minha Lista de Favoritos', 
              desc: `${favoriteItems.length} títulos salvos`,
              icon: <Bookmark className="w-5 h-5 text-orange-500" />,
              onClick: () => onNavigate('favorites') 
            },
            { 
              label: 'Calendário de Lançamentos', 
              desc: `${followedSeries.length} séries seguidas • ${thisWeekEpisodes.length} lançamentos esta semana`,
              icon: <CalendarDays className="w-5 h-5 text-orange-500" />,
              onClick: () => onNavigate('calendar') 
            },
            { 
              label: 'Histórico de Visualização',
              desc: 'Títulos assistidos recentemente',
              icon: <Clock className="w-5 h-5 text-neutral-400" />,
              panel: 'history' as const,
              onClick: () => setOpenProfilePanel(openProfilePanel === 'history' ? null : 'history')
            },
            { 
              label: 'Configurações do Aplicativo',
              desc: 'Comando de voz, qualidade de vídeo e preferências de reprodução',
              icon: <Info className="w-5 h-5 text-neutral-400" />,
              panel: 'settings' as const,
              onClick: () => setOpenProfilePanel(openProfilePanel === 'settings' ? null : 'settings')
            }
          ].map((item, i) => (
            <React.Fragment key={i}>
            <div
              tabIndex={0}
              role="button"
              onClick={item.onClick}
              style={{ ["--pi-delay" as any]: `${Math.min(i, 8) * 35}ms` }}
              className="pi-site-card-in bg-white/5 hover:bg-white/10 border border-white/5 rounded-2xl p-4 sm:p-5 flex items-center justify-between cursor-pointer transition-colors group"
            >
              <div className="flex items-center gap-4">
                <div className="p-2.5 rounded-xl bg-black/40 border border-white/5 shrink-0">
                  {item.icon}
                </div>
                <div>
                  <span className="font-semibold text-neutral-200 group-hover:text-white transition-colors block text-sm sm:text-base">
                    {item.label}
                  </span>
                  {item.desc && (
                    <span className="text-xs text-neutral-400 block mt-0.5">
                      {item.desc}
                    </span>
                  )}
                </div>
              </div>
              <ChevronRight className={`w-5 h-5 text-neutral-500 group-hover:text-orange-500 transition-all shrink-0 ${'panel' in item && openProfilePanel === item.panel ? 'rotate-90 text-orange-500' : ''}`} />
            </div>
            {'panel' in item && openProfilePanel === item.panel && (
              <div className="pi-site-drawer-in">
                {item.panel === 'history'
                  ? <ViewingHistoryPanel kidsProfile={kidsProfile} onItemClick={onItemClick} onPlay={onPlay} />
                  : <AppSettingsPanel />}
              </div>
            )}
            </React.Fragment>
          ))}

          {/* Notificações Push — ativar/desativar manualmente (único caminho
              de reativação para quem recusou o modal educativo) */}
          <div className="bg-white/5 hover:bg-white/10 border border-white/5 rounded-2xl p-4 sm:p-5 flex items-center justify-between transition-colors group mt-8">
            <div className="flex items-center gap-4">
              <div className="p-2.5 rounded-xl bg-black/40 border border-white/5 shrink-0">
                <Bell key={pushEnabled ? "on" : "off"} className={`w-5 h-5 ${pushEnabled ? "text-orange-500 pi-site-bell-swing" : "text-neutral-500"}`} />
              </div>
              <div>
                <span className="font-semibold text-neutral-200 group-hover:text-white transition-colors block text-sm sm:text-base">
                  Notificações Push
                </span>
                <span className="text-xs text-neutral-400 block mt-0.5">
                  {pushEnabled ? "Ativadas neste aparelho — filmes, séries e novidades" : "Desativadas — ative para receber lançamentos"}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={handlePushToggle}
              disabled={pushBusy}
              className={`relative w-12 h-7 rounded-full transition-colors shrink-0 cursor-pointer disabled:opacity-50 ${pushEnabled ? "bg-orange-600" : "bg-neutral-700"}`}
              aria-label={pushEnabled ? "Desativar notificações" : "Ativar notificações"}
            >
              <span
                className={`absolute top-0.5 left-0.5 w-6 h-6 bg-white rounded-full shadow transition-transform ${pushEnabled ? "translate-x-5" : "translate-x-0"}`}
              />
              {pushBusy && (
                <span className="absolute inset-0 flex items-center justify-center">
                  <span className="w-4 h-4 border-2 border-white/60 border-t-transparent rounded-full animate-spin" />
                </span>
              )}
            </button>
          </div>

          {/* (8) Episódio novo: push só de séries que assiste/favorita */}
          <div className="bg-white/5 hover:bg-white/10 border border-white/5 rounded-2xl p-4 sm:p-5 flex items-center justify-between transition-colors group mt-3">
            <div className="flex items-center gap-4">
              <div className="p-2.5 rounded-xl bg-black/40 border border-white/5 shrink-0">
                <Bell key={newEpisodePush ? "on" : "off"} className={`w-5 h-5 ${newEpisodePush ? "text-orange-500 pi-site-bell-swing" : "text-neutral-500"}`} />
              </div>
              <div>
                <span className="font-semibold text-neutral-200 group-hover:text-white transition-colors block text-sm sm:text-base">
                  Episódio novo das minhas séries
                </span>
                <span className="text-xs text-neutral-400 block mt-0.5">
                  {newEpisodePush ? "Avisamos só das séries que você assiste ou favorita" : "Desativado — sem aviso de episódio novo"}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setNewEpisodePush(setOfflinePrefs({ newEpisodePush: !newEpisodePush }).newEpisodePush)}
              className={`relative w-12 h-7 rounded-full transition-colors shrink-0 cursor-pointer ${newEpisodePush ? "bg-orange-600" : "bg-neutral-700"}`}
              aria-label={newEpisodePush ? "Desativar aviso de episódio novo" : "Ativar aviso de episódio novo"}
              aria-pressed={newEpisodePush}
            >
              <span
                className={`absolute top-0.5 left-0.5 w-6 h-6 bg-white rounded-full shadow transition-transform ${newEpisodePush ? "translate-x-5" : "translate-x-0"}`}
              />
            </button>
          </div>

          {pushBlockedMessage && (
            <div className="mt-2 mb-1 p-3 bg-amber-500/10 border border-amber-500/25 rounded-xl text-amber-300 text-xs leading-relaxed flex gap-2 items-start">
              <span className="shrink-0 mt-0.5">⚠️</span>
              <span>{pushBlockedMessage}</span>
            </div>
          )}

          <button 
            type="button" 
            onClick={() => {
              setPasswordError("");
              setPasswordSuccess("");
              setCurrentPassword("");
              setNewPassword("");
              setConfirmPassword("");
              setIsChangePasswordOpen(true);
            }}
            className="w-full mt-8 py-4 text-center font-bold text-neutral-200 hover:text-white bg-white/5 hover:bg-white/10 rounded-2xl transition-all border border-white/5 hover:border-white/15 text-sm cursor-pointer active:scale-98 flex items-center justify-center gap-2 shadow-sm"
          >
            <KeyRound className="w-4 h-4 text-orange-500" />
            <span>Trocar Senha</span>
          </button>

          <button 
            type="button"
            onClick={handleLogout}
            className="w-full mt-3 py-4 text-center font-bold text-red-500 hover:text-red-400 hover:bg-red-500/10 rounded-2xl transition-colors border border-transparent hover:border-red-500/20 text-sm cursor-pointer active:scale-98"
          >
            Encerrar Sessão
          </button>
        </div>
      </div>

      {/* Modal de Troca de Senha */}
      {isChangePasswordOpen && (
        <div className={`fixed inset-0 z-[9999] flex items-center justify-center bg-black/70 backdrop-blur-md p-4 sm:p-6 ${closingProfileModal === "password" ? "pi-site-backdrop-out" : "animate-fade-in"}`}>
          <div className={`${closingProfileModal === "password" ? "pi-site-modal-out" : "pi-site-drawer-in"} bg-[#1c1c1e]/90 backdrop-blur-3xl border border-white/10 w-full max-w-sm sm:max-w-md overflow-hidden relative shadow-[0_8px_32px_rgba(0,0,0,0.6)]`} style={{ borderRadius: '28px' }}>
            <button
              type="button"
              onClick={() => closeProfileModalSmoothly("password", () => setIsChangePasswordOpen(false))}
              className="absolute top-5 right-5 w-8 h-8 flex items-center justify-center rounded-full bg-white/5 hover:bg-white/10 text-white/50 hover:text-white transition-all cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>

            <div className="p-8 sm:p-10">
              <div className="text-center mb-8 mt-2">
                <div className="w-12 h-12 bg-orange-500/10 border border-orange-500/20 text-orange-500 rounded-2xl flex items-center justify-center mx-auto mb-3">
                  <KeyRound className="w-6 h-6" />
                </div>
                <h2 className="text-[24px] leading-tight font-extrabold text-white tracking-tight mb-2">
                  Trocar Senha
                </h2>
                <p className="text-white/50 text-[14px] font-medium px-2">
                  Informe sua senha atual e escolha uma nova senha de acesso.
                </p>
              </div>

              {passwordError && (
                <div className="mb-6 p-4 bg-red-500/10 border border-red-500/20 flex items-start gap-3 text-red-400 text-sm rounded-[20px]">
                  <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
                  <span className="font-medium leading-relaxed">{passwordError}</span>
                </div>
              )}

              {passwordSuccess && (
                <div className="pi-site-content-in mb-6 p-4 bg-green-500/10 border border-green-500/20 flex items-start gap-3 text-green-400 text-sm rounded-[20px]">
                  <CheckCircle2 className="pi-site-check-pop w-5 h-5 shrink-0 mt-0.5" />
                  <span className="font-medium leading-relaxed">{passwordSuccess}</span>
                </div>
              )}

              <form onSubmit={handlePasswordSubmit} className="space-y-4">
                <div>
                  <label className="block text-white/60 text-xs font-bold mb-1.5 ml-1">Senha Atual</label>
                  <div className="relative group">
                    <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none transition-colors group-focus-within:text-orange-500 text-white/30">
                      <Lock className="h-[18px] w-[18px]" />
                    </div>
                    <input
                      type="password"
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-3.5 pl-11 pr-4 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px] rounded-[20px]"
                      placeholder="Sua senha atual"
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-white/60 text-xs font-bold mb-1.5 ml-1">Nova Senha</label>
                  <div className="relative group">
                    <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none transition-colors group-focus-within:text-orange-500 text-white/30">
                      <Lock className="h-[18px] w-[18px]" />
                    </div>
                    <input
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-3.5 pl-11 pr-4 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px] rounded-[20px]"
                      placeholder="Mínimo 6 caracteres"
                      minLength={6}
                      required
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-white/60 text-xs font-bold mb-1.5 ml-1">Confirmar Nova Senha</label>
                  <div className="relative group">
                    <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none transition-colors group-focus-within:text-orange-500 text-white/30">
                      <Lock className="h-[18px] w-[18px]" />
                    </div>
                    <input
                      type="password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      className="w-full bg-white/5 hover:bg-white/10 focus:bg-white/10 border-0 py-3.5 pl-11 pr-4 text-white placeholder-white/30 focus:outline-none focus:ring-2 focus:ring-orange-500 transition-all font-medium text-[15px] rounded-[20px]"
                      placeholder="Repita a nova senha"
                      minLength={6}
                      required
                    />
                  </div>
                </div>

                <div className="pt-2">
                  <button
                    type="submit"
                    disabled={passwordLoading}
                    className="w-full bg-orange-600 hover:bg-orange-500 active:scale-[0.98] text-white font-bold text-[15px] py-4 rounded-[22px] transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-[0_4px_14px_rgba(234,88,12,0.4)] flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {passwordLoading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Atualizando...</span>
                      </>
                    ) : (
                      <span>Atualizar Senha</span>
                    )}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {(resubscribeOpen || resubscribeEverOpened) && (
        <React.Suspense fallback={null}>
          <PaywallModal isOpen={resubscribeOpen} onClose={() => setResubscribeOpen(false)} allowResubscribe />
        </React.Suspense>
      )}

      {(plusUpgradeOpen || plusUpgradeEverOpened) && (
        <React.Suspense fallback={null}>
          <PaywallModal isOpen={plusUpgradeOpen} onClose={() => setPlusUpgradeOpen(false)} plan="plus" />
        </React.Suspense>
      )}

      {/* Modal de Seleção de Avatar */}
      {isAvatarModalOpen && (
        <div className={`fixed inset-0 z-[9999] flex items-center justify-center p-4 sm:p-6 ${closingProfileModal === "avatar" ? "pi-site-backdrop-out" : "animate-fade-in"}`}>
          <div className="absolute inset-0 bg-black/80 backdrop-blur-xl" onClick={() => !avatarLoading && closeProfileModalSmoothly("avatar", () => setIsAvatarModalOpen(false))} />
          <div 
            className={`${closingProfileModal === "avatar" ? "pi-site-modal-out" : "pi-site-drawer-in"} bg-[#111111] border border-white/10 w-full max-w-3xl relative flex flex-col overflow-hidden shadow-2xl max-h-[85vh]`} 
            style={{ borderRadius: '24px' }}
          >
            <div className="flex items-center justify-between p-6 border-b border-white/5 bg-[#1a1a1c]">
              <div>
                <h3 className="text-xl font-bold text-white mb-1">Escolha seu Avatar</h3>
                <p className="text-sm text-neutral-400">Selecione um personagem para o seu perfil</p>
              </div>
              <button
                onClick={() => closeProfileModalSmoothly("avatar", () => setIsAvatarModalOpen(false))}
                disabled={avatarLoading}
                className="w-10 h-10 flex items-center justify-center rounded-full bg-white/5 hover:bg-white/10 text-white/70 hover:text-white transition-all disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 overflow-y-auto">
              <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-4">
                {GEEK_AVATARS.map((avatar) => (
                  <button
                    key={avatar.id}
                    onClick={() => handleAvatarSelect(avatar.url)}
                    disabled={avatarLoading}
                    className={`relative aspect-square rounded-full overflow-hidden border-[3px] transition-all group ${
                      userAvatar === avatar.url 
                        ? 'pi-site-chip-pop border-orange-500 shadow-[0_0_15px_rgba(249,115,22,0.5)] scale-105' 
                        : 'border-transparent hover:border-white/30 hover:scale-105'
                    } ${avatarLoading ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}`}
                  >
                    <img 
                      src={avatar.url} 
                      alt={avatar.name}
                      className="w-full h-full object-cover"
                      loading="lazy"
                    />
                    {userAvatar === avatar.url && (
                      <div className="absolute inset-0 bg-orange-500/20 flex items-center justify-center">
                        <CheckCircle2 className="pi-site-check-pop w-8 h-8 text-white drop-shadow-md" />
                      </div>
                    )}
                    
                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent p-2 opacity-0 group-hover:opacity-100 transition-opacity flex items-end justify-center">
                      <span className="text-[10px] font-bold text-white text-center leading-tight shadow-black drop-shadow-md">
                        {avatar.name}
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </div>
            
            {avatarLoading && (
              <div className="absolute inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-10">
                <Loader2 className="w-8 h-8 text-orange-500 animate-spin" />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
