import { PageLoading, PlayerLoading, DialogLoading, lazyWithRetry } from "./components/LoadingStates";
import { CatalogItem, checkIsCam, isKidsSafe, WATCHPLAY_DORAMA_IDS } from "./utils/mediaUtils";
import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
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
  Sparkles,
  Clock,
  Layers,
  X,
  CheckCircle2,
  ShieldCheck,
  FileText,
  Bell,
  Mic,
  MicOff,
  ArrowDownToLine,
  BookOpen
} from "lucide-react";
import { useVoiceSearch } from "./hooks/useVoiceSearch";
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
} from "./services/tmdb";

import { mergeCustomLiveServers, type LiveChannel } from "./data/liveChannels";
import { subscribeLiveChannelSettings, mergeChannelsWithSettings, type LiveChannelSettings } from "./services/liveChannelService";
import { fetchLiveCatalogue } from "./services/liveCatalogue";
import { GlobalErrorModal } from "./components/GlobalErrorModal";
const AuthModal = lazyWithRetry(() => import("./components/AuthModal").then(m => ({ default: m.AuthModal })));
const PaywallModal = lazyWithRetry(() => import("./components/PaywallModal").then(m => ({ default: m.PaywallModal })));
const AppPopup = lazyWithRetry(() => import("./components/AppPopup").then(m => ({ default: m.AppPopup })));
import { useSubscription } from "./hooks/useSubscription";
import { canStartPlayback, isAdminEmail, playbackCutDecision, type PlaybackAccessState } from "./utils/subscriptionStatus";
import { authBootTimeoutMs, shouldDeferBootNull, shouldRevokeAccount } from "./utils/authBootGate";
import { reconcileSubscription } from "./services/subscriptionReconcile";
import { onAuthStateChanged, User, signOut } from "firebase/auth";
import { doc, onSnapshot, updateDoc } from "firebase/firestore";
import { auth, db } from "./services/firebase";
import { firestoreQuotaBackoffRemainingMs, isFirestoreQuotaError, noteFirestoreError } from "./services/firestoreQuotaBackoff";
import { isAiStudioOrDevEnvironment } from "./utils/envUtils";
import { safeSessionStorage, safeLocalStorage, clearLocalUserData, LAST_UID_STORAGE_KEY, shouldPreserveLocalOnAuthNull, shouldClearLocalForIncomingUser } from "./utils/safeStorage";
import { useSmartTV } from "./hooks/useSmartTV";
import { isSmartTvRuntime, isSmartTvUserAgent } from "./utils/smartTvKeys";
import { Capacitor } from "@capacitor/core";
import { StatusBar } from "./utils/statusBar";
import { applyNativeInsets } from "./utils/safeArea";
import { PiP } from "./utils/pipPlugin";
import { decideBackAction, getPlayerShellState, runBackInterceptors } from "./utils/playerShellState";
import {
  requestMicrophonePermission,
  isMicrophonePermissionGranted
} from "./services/voicePermissionService";

const WebhookPanelModal = lazyWithRetry(() => import("./components/WebhookPanelModal"));
const ReleaseCalendarPage = lazyWithRetry(() => import("./components/ReleaseCalendarPage"));
const LiveTvPage = lazyWithRetry(() => import("./components/LiveTvPage"));
const SagasPage = lazyWithRetry(() => import("./components/SagasPage"));
const LivePlayerModal = lazyWithRetry(() => import("./components/LivePlayerModal"), {player:true});
const NotificationModal = lazyWithRetry(() => import("./components/NotificationModal"));
// Componentes de fundo/fora do caminho crítico: chunk próprio, fora do
// parse inicial. silent: se o chunk falhar, somem sem bloco de erro.
const VirtualRemote = lazyWithRetry(() => import("./components/VirtualRemote").then(m => ({ default: m.VirtualRemote })), { silent: true });
const BugFeedbackListener = lazyWithRetry(() => import("./components/BugFeedbackListener").then(m => ({ default: m.BugFeedbackListener })), { silent: true });
const NotificationPermissionGate = lazyWithRetry(() => import("./components/NotificationPermissionGate").then(m => ({ default: m.NotificationPermissionGate })), { silent: true });
import {
  getFavoriteIds,
  toggleFavorite,
  isItemFavorite,
  getAllCatalogItems,
  SERIES_EPISODE_SCHEDULE,
  getScheduleForFavorites,
  fetchFavoritesFromCloud
} from "./services/favorites";
import {
  getFavoriteEpisodeNotifications,
  markAllNotificationsAsRead,
  fetchReadNotificationsFromCloud,
  applyRemoteReadNotifications,
  filterKidsVisibleNotifications
} from "./services/notifications";
import {
  isEpisodeWatched,
  toggleEpisodeWatched,
  markSeasonWatched,
  isSeasonFullyWatched,
  getSeasonWatchedCount,
  fetchWatchedFromCloud,
  clearLocalWatchedEpisodesState
} from "./services/watchedEpisodes";
import { getPlaybackHistory, getItemPlayback, PlaybackHistoryItem, removePlaybackItem, fetchHistoryFromCloud, applyRemoteHistory, clearLocalPlaybackHistoryState, flushPlaybackHistoryCloud } from "./services/playbackHistory";
import { applyRemoteProfiles, clearLocalProfilesState, fetchProfilesFromCloud, getActiveProfile, profileAvatarGradient } from "./services/profiles";
import { DEFAULT_PROFILE_ID, PROFILES_UPDATED_EVENT, certificationAge, extractTmdbCertification, filterLiveChannelsForKids, isAllowedForKids, isLiveChannelAllowedForKids, knownKidsCertificationAge, readActiveProfileId, resolveKidsLiveChannel, resolveKidsPlaybackGate } from "./services/profileScope";
import { clearLocalFavoritesState } from "./services/favorites";
const clearLocalHqProgressSyncState = () => { void import('./services/hqProgressSync').then(m => m.clearLocalHqProgressSyncState()).catch(() => {}); };
const fetchHqProgressFromCloud = (uid?: string, profileId?: string) => import('./services/hqProgressSync').then(m => m.fetchHqProgressFromCloud(uid, profileId)).catch(() => {});
const ProfileSwitcherModal = lazyWithRetry(() => import("./components/ProfileSettings").then(m => ({ default: m.ProfileSwitcherModal })));
import { applyAccessibilityPrefs, loadAccessibilityPrefs, narrateText, narrationTextForElement, stopNarration, ACCESSIBILITY_EVENT } from "./utils/accessibility";
import { Users } from "lucide-react";
import { findHistoryEntry, isOfflinePlaybackUrl, resolveOfflineResumeTarget, resolveResumeTarget } from "./components/ContinueWatchingRow";
import { clearDownloadHistory, downloadIdForPlayback, getDownloadHistory, getOfflinePlaybackInUse, hasPlayableOfflineDownloads, reconcileInterruptedDownloads, resolveOfflinePlaybackFor, setOfflinePlaybackInUse, syncOfflineSidecar } from "./services/downloadService";
import { getCustomChannels } from "./services/liveTvStorage";
import {
  KIDS_DOWNLOAD_CERT_KEY,
  readKidsDownloadCerts,
  rememberKidsDownloadCert,
  kidsDownloadProofAllows,
} from "./hooks/useNextMovieInfo";
import { canEnterOfflineLocalMode, shouldLandOnDownloadsOffline } from "./services/offlineShell";
import { registerDeviceSession, buildDeviceSessionPayload } from "./services/deviceSessionService";
import {
  acquirePlaybackLease,
  hasPlaybackLeaseSession,
  releaseAllPlaybackLeases,
  releasePlaybackLease,
  type ActiveScreenInfo,
  type PlaybackLeaseBlockReason,
  type PlaybackLeaseSlot,
} from "./services/playbackLease";
import { ScreenLimitOverlay } from "./components/ScreenLimitOverlay";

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


const loadHomePage = () => import('./pages/HomePage').then(m => ({ default: m.HomePage }));
// Preload imediato da HomePage no cold-boot para eliminar cascata App.js → HomePage.js
if (typeof window !== 'undefined' && (window.location.pathname === '/' || window.location.pathname === '')) {
  void loadHomePage();
}
const HomePage = lazyWithRetry(loadHomePage);
const DetailsPage = lazyWithRetry(() => import('./pages/DetailsPage').then(m => ({ default: m.DetailsPage })));
const GlobalSearchPage = lazyWithRetry(() => import('./pages/GlobalSearchPage').then(m => ({ default: m.GlobalSearchPage })));
const UserProfilePage = lazyWithRetry(() => import('./pages/UserProfilePage').then(m => ({ default: m.UserProfilePage })));
const FavoritesPage = lazyWithRetry(() => import('./pages/FavoritesPage').then(m => ({ default: m.FavoritesPage })));
const DownloadsPage = lazyWithRetry(() => import('./pages/DownloadsPage').then(m => ({ default: m.DownloadsPage })));
const ComicsPage = lazyWithRetry(() => import('./pages/ComicsPage').then(m => ({ default: m.ComicsPage })));
const GlobalCatalogPage = lazyWithRetry(() => import('./pages/GlobalCatalogPage').then(m => ({ default: m.GlobalCatalogPage })));
const ProviderPage = lazyWithRetry(() => import('./pages/ProviderPage').then(m => ({ default: m.ProviderPage })));
const PrivacyPolicyPage = lazyWithRetry(() => import('./pages/PrivacyPolicyPage').then(m => ({ default: m.default })));
const VideoPlayerModal = lazyWithRetry(() => import("./components/VideoPlayerModal").then(m => ({ default: m.VideoPlayerModal })), {player:true});
import { NavItem, DesktopNavButton } from './components/NavItem';
const FloatingDownloadWidget = lazyWithRetry(() => import('./components/FloatingDownloadWidget').then(m => ({ default: m.FloatingDownloadWidget })), { silent: true });
const WhatsNewModal = lazyWithRetry(() => import('./components/WhatsNewModal').then(m => ({ default: m.WhatsNewModal })));
const AppUpdateBanner = lazyWithRetry(() => import('./components/AppUpdateBanner').then(m => ({ default: m.AppUpdateBanner })), { silent: true });
const TravelExpiryBanner = lazyWithRetry(() => import('./components/TravelExpiryBanner').then(m => ({ default: m.TravelExpiryBanner })), { silent: true });
// smartDownloads/push/playbackStartup/watchPartyLogic: dynamic import
// (so rodam pos-mount/no clique; fora do parse inicial da TV).
const clearLocalSmartDownloadsState = () => { void import('./services/smartDownloads').then(m => m.clearLocalSmartDownloadsState()).catch(() => {}); };

const AdminPage = lazyWithRetry(() => import("./pages/AdminPage").then(m => ({ default: m.AdminPage })));

import { OnPlayHandler } from "./types";

export default function App() {
  type ViewState = { 
    type: 'home' | 'movies' | 'series' | 'calendar' | 'provider' | 'search' | 'profile' | 'favorites' | 'downloads' | 'comics' | 'details' | 'live-tv' | 'admin' | 'privacy' | 'sagas';
    id?: string;
    itemData?: CatalogItem;
    previous?: any;
  };

  const { isSmartTV } = useSmartTV();

  // Essencial primeiro (TV): UI de fundo (popup, novidades, gate de push,
  // controle virtual, widget de download) so monta depois da home, em idle.
  // Os chunks lazy nao competem com boot/login/home na CPU fraca da TV.
  const [deferredUiReady, setDeferredUiReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const ready = () => { if (!cancelled) setDeferredUiReady(true); };
    const ric = (window as any)?.requestIdleCallback as ((cb: () => void, opts?: { timeout: number }) => number) | undefined;
    const cic = (window as any)?.cancelIdleCallback as ((id: number) => void) | undefined;
    if (typeof ric === 'function') {
      const id = ric(ready, { timeout: 4000 });
      return () => { cancelled = true; cic?.(id); };
    }
    const timer = window.setTimeout(ready, 2500);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, []);

  // Perfil de visualização ativo (adulto/criança) + troca rápida.
  const [activeProfile, setActiveProfile] = useState(() => getActiveProfile());
  const [profileSwitcherOpen, setProfileSwitcherOpen] = useState(false);
  const [hqReaderOpen, setHqReaderOpen] = useState(false);
  // Sinal p/ o card de nova versão não aparecer durante a leitura.
  useEffect(() => {
    document.body.classList.toggle('hq-reader-open', hqReaderOpen);
    return () => {
      document.body.classList.remove('hq-reader-open');
    };
  }, [hqReaderOpen]);
  useEffect(() => {
    const syncProfile = () => setActiveProfile(getActiveProfile());
    window.addEventListener(PROFILES_UPDATED_EVENT, syncProfile);
    window.addEventListener("storage", syncProfile);
    return () => {
      window.removeEventListener(PROFILES_UPDATED_EVENT, syncProfile);
      window.removeEventListener("storage", syncProfile);
    };
  }, []);

  const activeProfileIdRef = useRef(activeProfile.id);
  useEffect(() => {
    if (activeProfileIdRef.current === activeProfile.id) return;
    activeProfileIdRef.current = activeProfile.id;
    // Envia o que ficou sujo do perfil anterior e baixa o escopo do novo.
    void flushPlaybackHistoryCloud();
    if (auth.currentUser) {
      fetchHistoryFromCloud();
      fetchFavoritesFromCloud();
      fetchWatchedFromCloud();
      void fetchHqProgressFromCloud(auth.currentUser.uid, activeProfile.id);
    }
  }, [activeProfile.id]);

  // Acessibilidade do aparelho: contraste alto + narração do menu TV
  // (speechSynthesis local, desligada por padrão; só narra foco de
  // navegação TV/teclado, nunca clique de mouse/toque).
  useEffect(() => {
    let prefs = loadAccessibilityPrefs();
    applyAccessibilityPrefs(prefs);
    const onPrefs = (e: Event) => {
      prefs = (e as CustomEvent).detail || loadAccessibilityPrefs();
      applyAccessibilityPrefs(prefs);
      if (!prefs.tvNarration) stopNarration();
    };
    const onFocusIn = (e: FocusEvent) => {
      if (!prefs.tvNarration) return;
      const el = e.target as HTMLElement | null;
      if (!el || el === document.body) return;
      const tvFocus =
        el.getAttribute?.("data-tv-focused") === "true" ||
        document.body.classList.contains("is-smart-tv") ||
        document.body.classList.contains("using-keyboard");
      if (!tvFocus) return;
      if (el.closest?.(".virtual-remote-container")) return;
      const text = narrationTextForElement(el);
      if (text) narrateText(text);
    };
    window.addEventListener(ACCESSIBILITY_EVENT, onPrefs);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener(ACCESSIBILITY_EVENT, onPrefs);
      document.removeEventListener("focusin", onFocusIn);
      stopNarration();
    };
  }, []);

  const [viewState, setViewState] = useState<ViewState>(() => {
    const pathUpper = window.location.pathname.toUpperCase();
    const searchUpper = window.location.search.toUpperCase();
    if (pathUpper.includes('/ADM')) {
      return { type: 'admin' };
    }
    if (
      pathUpper.includes('/PRIVACY') || 
      pathUpper.includes('/PRIVACIDADE') || 
      pathUpper.includes('/POLITICA') ||
      searchUpper.includes('PAGE=PRIVACY') ||
      searchUpper.includes('PAGE=PRIVACIDADE')
    ) {
      return { type: 'privacy' };
    }
    // Modo avião com download salvo: pousa em Downloads (home é API
    // e só mostraria erro/loading sem rede).
    try {
      if (shouldLandOnDownloadsOffline({
        online: navigator.onLine !== false,
        hasOfflineDownloads: hasPlayableOfflineDownloads(getDownloadHistory()),
      })) {
        return { type: 'downloads' };
      }
    } catch { /* storage indisponível: segue o fluxo normal */ }
    if (window.history.state && window.history.state.type) {
      if (window.history.state.type === 'comics' && getActiveProfile().kind === 'kids') {
        return { type: 'home' };
      }
      return window.history.state;
    }
    return { type: 'home' };
  });

  const [playerModal, setPlayerModal] = useState<{
    isOpen: boolean;
    title: string;
    url?: string;
    mediaType?: 'movie' | 'series';
    tmdbId?: number;
    imdbId?: string;
    season?: number;
    episode?: number;
    quality?: string;
    isCam?: boolean;
    isAnime?: boolean;
    initialTime?: number;
    autoFullscreen?: boolean;
    imageUrl?: string;
    backdropUrl?: string;
    posterUrl?: string;
    serverKey?: string;
    partyCode?: string;
  }>({
    isOpen: false,
    title: "",
    url: "https://v2.watchplay.shop/movie/tt22084616",
  });

  // Estado do player de TV ao vivo, elevado para o App.tsx (mesmo padrão do playerModal acima)
  // para que o canal continue tocando -- inclusive no mini player -- ao navegar entre páginas.
  const [activeLiveChannel, setActiveLiveChannel] = useState<LiveChannel | null>(null);
  // Trava do Live (mesmo critério do VOD): openLiveChannel é definido antes
  // do useSubscription, então o estado de acesso vive num ref espelhado
  // logo após o hook. Sem concessão de sessão: venceu no meio, cortou
  // (decisão do dono 2026-12-16, sem graça pós-vencimento).
  const liveAccessStateRef = useRef<PlaybackAccessState>({
    subscriptionLoading: true,
    isPremium: false,
    isTrialActive: false,
    isDevEnvironment: isAiStudioOrDevEnvironment(),
  });
  const openPaywallRef = useRef<() => void>(() => {});
  // Encerrar cast ao fechar player/logout/revogação: import dinâmico
  // (chunk do CastModal já carregou se houve cast; não pesa o boot).
  const endCastSessionBestEffort = useCallback(() => {
    void import("./components/CastModal")
      .then((m) => m.endCastSession())
      .catch(() => {});
  }, []);
  // Sessão de cast observável no App (item 3/5/6): vencimento, troca
  // p/ kids e erro/aviso de legenda valem p/ a TV também, mesmo com
  // os Detalhes desmontados.
  const [castSessionUi, setCastSessionUi] = useState<{
    active: boolean; isLive: boolean; error: string | null;
    subtitleWarning: string | null; title: string | null;
  }>({ active: false, isLive: false, error: null, subtitleWarning: null, title: null });
  const [castNoticeDismissed, setCastNoticeDismissed] = useState<string>("");
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    const subscribe = () => {
      void import("./components/CastModal").then((m) => {
        if (cancelled || unsubscribe) return;
        const sync = (session: any) => setCastSessionUi({
          active: session.active, isLive: session.isLive,
          error: session.error, subtitleWarning: session.subtitleWarning,
          title: session.title,
        });
        sync(m.getCastSessionState());
        unsubscribe = m.subscribeCastSession(sync);
      }).catch(() => {});
    };
    // Só carrega o chunk quando um cast existe (lease "cast" vivo);
    // sem cast, boot não paga o CastModal.
    if (hasPlaybackLeaseSession("cast")) subscribe();
    else {
      timer = setInterval(() => {
        if (hasPlaybackLeaseSession("cast")) {
          if (timer) clearInterval(timer);
          subscribe();
        }
      }, 3000);
    }
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
      unsubscribe?.();
    };
  }, []);
  const liveAccessAllowed = useCallback((): boolean => {
    const access = liveAccessStateRef.current;
    // Deslogado nunca inicia/continua Live (loading otimista é p/
    // sessão resolvendo, não p/ ausência de conta). Dev segue livre.
    if (!auth.currentUser && !access.isDevEnvironment) return false;
    return canStartPlayback(access);
  }, []);
  const [liveChannelsList, setLiveChannelsList] = useState<LiveChannel[]>([]);
  const [pendingLiveEditChannelId, setPendingLiveEditChannelId] = useState<string | null>(null);
  // Base do snapshot da lista do player: a lista exibida é recalculada
  // dela a cada mudança de settings/catálogo (remoção do Byte some da
  // gaveta/prev-next/voz sem fechar o player; restauração volta).
  const liveChannelsBaseRef = useRef<LiveChannel[]>([]);
  const liveSettingsRef = useRef<LiveChannelSettings | null>(null);
  // Perfil criança no Live: a lista do player (gaveta/zap/voz) nasce
  // filtrada da LiveTvPage, mas settings/refresh de catálogo abaixo
  // recalculavam a partir do catálogo INTEIRO — em 60s os canais
  // adultos voltavam p/ gaveta/zap/voz da criança. Todo recálculo
  // passa pelo filtro quando o perfil ativo é criança.
  const kidsLiveRef = useRef(activeProfile.kind === "kids");
  kidsLiveRef.current = activeProfile.kind === "kids";
  const scopeLiveList = useCallback((list: LiveChannel[]): LiveChannel[] =>
    kidsLiveRef.current ? filterLiveChannelsForKids(list) : list, []);

  // ── Limite de telas simultâneas ──────────────────────────────────
  // Login/dispositivos livres; só reprodução simultânea na mesma
  // conta conta (servidor decide, cliente fino em playbackLease.ts).
  // blocked = este aparelho é o 2º a tocar; revoked = outro aparelho
  // assumiu (takeover) e este pausou sem fechar/perder posição.
  const [screenLimitPrompt, setScreenLimitPrompt] = useState<{
    variant: "blocked" | "revoked";
    slot: PlaybackLeaseSlot;
    title?: string;
    backdropUrl?: string;
    active: ActiveScreenInfo[];
    reason?: PlaybackLeaseBlockReason | null;
    // Bloqueio com o player JÁ aberto (offline->online na troca de
    // episódio): fechar o overlay também fecha o modal, senão sobra
    // a 2ª tela de erro/estado morto atrás. Bloqueio na abertura
    // (modal fechado ou mini de outro título) NÃO marca: dismiss só
    // limpa a sessão barrada.
    closePlayerOnDismiss?: boolean;
  } | null>(null);
  const [screenLimitBusy, setScreenLimitBusy] = useState(false);
  const screenLimitPendingRef = useRef<(() => Promise<boolean>) | null>(null);
  const playerModalRef = useRef(playerModal);
  playerModalRef.current = playerModal;
  const activeLiveChannelRef = useRef(activeLiveChannel);
  activeLiveChannelRef.current = activeLiveChannel;
  const liveOpenTokenRef = useRef(0);
  const openPlayerRef = useRef<((...args: any[]) => Promise<boolean>) | null>(null);
  const openLiveChannelRef = useRef<((...args: any[]) => boolean) | null>(null);

  // Pausa LOCAL de um slot (revogação ou abertura do outro player no
  // mesmo aparelho: VOD+Live não tocam juntos nem se autobloqueiam).
  const pauseLocalPlayback = useCallback((slot: PlaybackLeaseSlot) => {
    try {
      if (slot === "vod") {
        window.dispatchEvent(new CustomEvent("playinfinity:screen-limit-pause"));
      } else if (slot === "live") {
        window.dispatchEvent(new CustomEvent("pipControlAction", {
          detail: { action: "pause", source: "live" },
        }));
      }
    } catch { /* player trocando de estado */ }
  }, []);
  const resumeLocalPlayback = useCallback((slot: PlaybackLeaseSlot) => {
    try {
      if (slot === "vod") {
        window.dispatchEvent(new CustomEvent("playinfinity:screen-limit-resume"));
      } else if (slot === "live") {
        window.dispatchEvent(new CustomEvent("pipControlAction", {
          detail: { action: "play", source: "live" },
        }));
      }
    } catch { /* player trocando de estado */ }
  }, []);

  // Heartbeat descobriu takeover alheio: pausa na hora e mostra o
  // aviso retomável sobre o player (posição preservada).
  const handleLeaseRevoked = useCallback((slot: PlaybackLeaseSlot, active: ActiveScreenInfo[], reason?: PlaybackLeaseBlockReason | null) => {
    pauseLocalPlayback(slot);
    // Item 3: revogação também derruba a TV (cast VOD/Live não segue
    // tocando fora do limite de telas).
    endCastSessionBestEffort();
    setScreenLimitPrompt({
      variant: "revoked",
      slot,
      title: slot === "vod"
        ? playerModalRef.current.title
        : activeLiveChannelRef.current?.name,
      backdropUrl: slot === "vod"
        ? (playerModalRef.current.backdropUrl || playerModalRef.current.posterUrl || playerModalRef.current.imageUrl)
        : undefined,
      active,
      reason: reason ?? null,
    });
  }, [pauseLocalPlayback, endCastSessionBestEffort]);

  const openLiveChannel = useCallback((
    channel: LiveChannel,
    allChannels: LiveChannel[],
    leaseOpts?: { takeover?: boolean },
  ): boolean => {
    // Kids: canal ativo nasce na versão filtrada (só servidores
    // oficiais); sem como provar os oficiais, não abre.
    const effectiveChannel = kidsLiveRef.current ? resolveKidsLiveChannel(channel) : channel;
    if (!effectiveChannel) return false;
    // Re-resolvido se trocar p/ Kids durante o acquire (abaixo).
    let channelToOpen = effectiveChannel;
    // Sem premium/trial (e fora do loading da assinatura): não reproduz,
    // abre o mesmo paywall do VOD. A página Live continua navegável
    // (visível-mas-bloqueado); só a reprodução é travada.
    if (!liveAccessAllowed()) {
      openPaywallRef.current();
      return false;
    }
    const openNow = () => {
      const scoped = scopeLiveList(allChannels);
      liveChannelsBaseRef.current = scoped;
      setLiveChannelsList(scopeLiveList(
        liveSettingsRef.current ? mergeChannelsWithSettings(scoped, liveSettingsRef.current) : scoped
      ));
      // Mesmo aparelho: abrir o Live pausa o VOD local (sem
      // autobloqueio; o lease do VOD segue segurado pelo player).
      if (playerModalRef.current.isOpen) pauseLocalPlayback("vod");
      // Cast dos Detalhes tocando na TV + Live local = 2 telas: encerra.
      if (hasPlaybackLeaseSession("cast")) {
        releasePlaybackLease("cast");
        endCastSessionBestEffort();
      }
      // Item 40: clicar no canal já ativo não reinicia — mantém o
      // objeto tocando (servidores frescos chegam pelo refresh do
      // catálogo e aplicam em reload/erro, item 22). Kids com versão
      // filtrada diferente da ativa troca de verdade (segurança).
      const currentActive = activeLiveChannelRef.current;
      if (currentActive && currentActive.id === channelToOpen.id
        && (!kidsLiveRef.current || channelToOpen === currentActive
          || channelToOpen.servers === currentActive.servers)) {
        return;
      }
      setActiveLiveChannel(channelToOpen);
    };
    // Sessão já concedida (zap/reabrir/mini): só heartbeat, abre já.
    if (hasPlaybackLeaseSession("live") && !leaseOpts?.takeover) {
      openNow();
      return true;
    }
    // Acquire ANTES de tocar. A assinatura síncrona é do contrato da
    // LiveTvPage (fullscreen no clique): true = intenção aceita; o
    // canal só monta após granted/fail-open, e o 409 vira overlay
    // sobre a página (sem montar player, sem tela preta).
    const token = ++liveOpenTokenRef.current;
    void acquirePlaybackLease("live", "live", {
      takeover: leaseOpts?.takeover,
      onRevoked: (active, reason) => handleLeaseRevoked("live", active, reason),
    }).then((lease) => {
      if (liveOpenTokenRef.current !== token) return;
      // Trocou p/ Kids durante o acquire: canal adulto não abre com
      // a versão pré-troca (o efeito Kids só fecha canal JÁ aberto);
      // canal infantil re-resolve p/ versão filtrada. Sem versão
      // segura, libera o lease recém-adquirido e não abre.
      if (kidsLiveRef.current) {
        const resolved = resolveKidsLiveChannel(channel);
        if (!resolved) {
          releasePlaybackLease("live");
          return;
        }
        channelToOpen = resolved;
      }
      if (lease.status === "blocked") {
        screenLimitPendingRef.current = async () =>
          openLiveChannelRef.current?.(channel, allChannels, { takeover: true }) === true;
        setScreenLimitPrompt({
          variant: "blocked",
          slot: "live",
          title: channelToOpen.name,
          active: lease.active,
          reason: lease.reason,
        });
        return;
      }
      openNow();
    });
    return true;
  }, [scopeLiveList, liveAccessAllowed, pauseLocalPlayback, handleLeaseRevoked, endCastSessionBestEffort]);
  openLiveChannelRef.current = openLiveChannel;

  // Snapshot vivo enquanto o player está aberto: settings em tempo real
  // (blockedChannelIds do Byte/admin) + catálogo a cada 60s (sync de
  // canais/URLs). Item 22: o canal TOCANDO recebe servidores/token
  // frescos na prop, mas o modal os segura pendentes sem interromper
  // o saudável — aplicam em reload/erro/zap.
  const activeLiveChannelId = activeLiveChannel?.id ?? null;
  const activeHadLocalCustomRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeLiveChannelId) return;
    const recompute = () => {
      const base = liveChannelsBaseRef.current;
      if (!base.length) return;
      setLiveChannelsList(scopeLiveList(
        liveSettingsRef.current ? mergeChannelsWithSettings(base, liveSettingsRef.current) : base
      ));
    };
    const unsubscribe = subscribeLiveChannelSettings((settings) => {
      liveSettingsRef.current = settings;
      recompute();
    });
    const closeActiveCustomChannel = () => {
      liveOpenTokenRef.current++;
      releasePlaybackLease("live");
      setActiveLiveChannel(null);
      endCastSessionBestEffort();
    };
    const refreshCatalogue = () => {
      void fetchLiveCatalogue().then((catalogue) => {
        const catalogueIds = new Set(catalogue.map((c) => c.id));
        // Item 40: "Limpar Importados" apaga o storage custom; a base
        // antiga NÃO preserva nem mescla de volta o que foi removido.
        const localCustomById = new Map(getCustomChannels().map((c) => [c.id, c]));
        const baseById = new Map<string, LiveChannel>(liveChannelsBaseRef.current.map((c) => [c.id, c]));
        const customOnly = liveChannelsBaseRef.current.filter((c) =>
          c.isCustom && !catalogueIds.has(c.id) && localCustomById.has(c.id));
        const refreshed = catalogue.map((ch) => {
          const official = { ...ch, isOfficial: true, officialServers: ch.servers };
          const localCustom = localCustomById.get(ch.id);
          return localCustom
            ? { ...official, servers: mergeCustomLiveServers(ch.servers, localCustom.servers), isCustom: true }
            : official;
        });
        // Criança: base também filtrada (senão o próximo recompute de
        // settings ressuscita canal adulto na gaveta/zap/voz).
        liveChannelsBaseRef.current = scopeLiveList([...customOnly, ...refreshed]);
        recompute();
        // Canal ativo: servidores frescos na prop (modal segura
        // pendente); custom ativo removido fecha na hora.
        const active = activeLiveChannelRef.current;
        if (active && active.id === activeLiveChannelId) {
          if (localCustomById.has(active.id)) {
            activeHadLocalCustomRef.current = active.id;
          }
          const fresh = refreshed.find((c) => c.id === active.id);
          const customRemoved = active.isCustom && !localCustomById.has(active.id)
            && (!fresh || activeHadLocalCustomRef.current === active.id);
          if (customRemoved) {
            activeHadLocalCustomRef.current = null;
            closeActiveCustomChannel();
          } else if (fresh) {
            const freshServers = kidsLiveRef.current
              ? (fresh.officialServers || fresh.servers)
              : fresh.servers;
            const sameServers = JSON.stringify(freshServers.map((s) => s.url))
              === JSON.stringify((active.servers || []).map((s) => s.url));
            if (!sameServers) {
              setActiveLiveChannel((prev) => (prev && prev.id === fresh.id
                ? { ...prev, servers: freshServers, officialServers: fresh.officialServers, isCustom: fresh.isCustom }
                : prev));
            }
          }
        }
      }).catch(() => {});
    };
    const catalogueTimer = setInterval(refreshCatalogue, 60_000);
    // Limpar Importados acontece na LiveTvPage sem evento p/ o App:
    // checagem leve do storage enquanto um custom está ativo fecha o
    // canal removido em segundos, sem esperar o refresh de 60s.
    const customWatchTimer = setInterval(() => {
      const active = activeLiveChannelRef.current;
      if (!active || active.id !== activeLiveChannelId || !active.isCustom) return;
      const localCustomIds = new Set(getCustomChannels().map((c) => c.id));
      if (localCustomIds.has(active.id)) {
        activeHadLocalCustomRef.current = active.id;
        return;
      }
      const inBase = liveChannelsBaseRef.current.some((c) => c.id === active.id && c.isOfficial);
      if (!inBase || activeHadLocalCustomRef.current === active.id) {
        activeHadLocalCustomRef.current = null;
        liveChannelsBaseRef.current = liveChannelsBaseRef.current
          .filter((c) => c.id !== active.id || c.isOfficial);
        recompute();
        closeActiveCustomChannel();
      }
    }, 3000);
    return () => {
      unsubscribe();
      clearInterval(catalogueTimer);
      clearInterval(customWatchTimer);
    };
  }, [activeLiveChannelId, scopeLiveList, endCastSessionBestEffort]);

  // Troca p/ perfil criança com Live tocando: canal fora do Infantil
  // fecha (mesma regra do VOD ao apertar a restrição); canal Infantil
  // continua SÓ na versão filtrada — o ativo adulto podia estar no
  // servidor custom mesclado, e filtrar só a lista ao redor deixava
  // esse servidor tocando p/ criança. Sem snapshot oficial p/ provar
  // os servidores, fecha. Lista ao redor é refiltrada na hora.
  useEffect(() => {
    if (activeProfile.kind !== "kids" || !activeLiveChannel) return;
    const resolved = resolveKidsLiveChannel(activeLiveChannel);
    if (!resolved) {
      // Libera a tela do Live na hora, sem depender só do efeito de
      // transição aberto→fechado (ordem de efeitos/reabertura rápida
      // não pode segurar o lease do canal adulto fechado).
      liveOpenTokenRef.current++;
      releasePlaybackLease("live");
      setActiveLiveChannel(null);
      liveChannelsBaseRef.current = [];
      setLiveChannelsList([]);
      endCastSessionBestEffort();
      return;
    }
    if (resolved !== activeLiveChannel) {
      setActiveLiveChannel(resolved);
    }
    liveChannelsBaseRef.current = filterLiveChannelsForKids(liveChannelsBaseRef.current);
    setLiveChannelsList((list) => filterLiveChannelsForKids(list));
  }, [activeProfile.kind, activeLiveChannel, endCastSessionBestEffort]);

  // Item 3: trocar p/ perfil criança encerra cast VOD (título adulto
  // não segue na TV) e cast Live de canal fora do Infantil. Canal
  // Infantil resolvido continua — o modal recarrega a versão filtrada.
  useEffect(() => {
    if (activeProfile.kind !== "kids" || !castSessionUi.active) return;
    const liveKidsSafe = castSessionUi.isLive
      && activeLiveChannel
      && resolveKidsLiveChannel(activeLiveChannel);
    if (!liveKidsSafe) {
      releasePlaybackLease("cast");
      endCastSessionBestEffort();
    }
  }, [activeProfile.kind, castSessionUi.active, castSessionUi.isLive, activeLiveChannel, endCastSessionBestEffort]);

  const closeLiveChannel = useCallback(() => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    // Cancela abertura em voo e libera a tela do Live na hora.
    liveOpenTokenRef.current++;
    releasePlaybackLease("live");
    setScreenLimitPrompt((prev) => (prev?.slot === "live" ? null : prev));
    setActiveLiveChannel(null);
    // Fechar o player encerra o cast dele (TV não segue tocando).
    endCastSessionBestEffort();
  }, [endCastSessionBestEffort]);

  const [webhookModalOpen, setWebhookModalOpen] = useState(false);
  const [notificationModalOpen, setNotificationModalOpen] = useState(false);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState<number>(0);
  
  // Autenticação Firebase & Assinatura
  const isDevEnvironment = isAiStudioOrDevEnvironment();
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [userDisplayName, setUserDisplayName] = useState<string>("");
  const [isAuthInitialized, setIsAuthInitialized] = useState(false);
  // Boot offline: rede + sessão anterior + downloads locais decidem
  // o modo local (login sem rede é impossível). wasLoggedIn é lido
  // uma vez, antes de qualquer limpeza do listener de auth.
  const [isOnline, setIsOnline] = useState<boolean>(() => typeof navigator === "undefined" || navigator.onLine !== false);
  const wasLoggedInRef = useRef<boolean>(false);
  try {
    if (!wasLoggedInRef.current) {
      wasLoggedInRef.current = localStorage.getItem("playinfinity_logged_in") === "true";
    }
  } catch { /* TV/storage bloqueado */ }
  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [isPaywallOpen, setIsPaywallOpen] = useState(false);
  // Paywall monta na 1ª abertura (lazy preservado) e fica montado:
  // desmontar junto com o fechamento cortava a animação de saída.
  const [paywallEverOpened, setPaywallEverOpened] = useState(false);
  useEffect(() => { if (isPaywallOpen) setPaywallEverOpened(true); }, [isPaywallOpen]);
  // Aviso do gate kids central (openPlayer/party): título fora do
  // perfil criança não abre e a criança/responsável vê o porquê.
  const [kidsBlockedNotice, setKidsBlockedNotice] = useState<string>("");
  const kidsBlockedNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showKidsBlockedNotice = useCallback((title: string) => {
    setKidsBlockedNotice(
      title
        ? `"${title}" não está disponível no perfil criança.`
        : "Este título não está disponível no perfil criança.",
    );
    if (kidsBlockedNoticeTimerRef.current) clearTimeout(kidsBlockedNoticeTimerRef.current);
    kidsBlockedNoticeTimerRef.current = setTimeout(() => setKidsBlockedNotice(""), 5000);
  }, []);
  const { isPremium, trial, loading: subscriptionLoading, accessState } = useSubscription();
  const isTrialActive = trial.isTrialActive;
  liveAccessStateRef.current = {
    subscriptionLoading,
    isPremium,
    isTrialActive,
    isDevEnvironment,
  };
  // Paywall nunca abre deslogado (logout/revogação fecham player sem
  // cobrança fantasma por cima da tela de login). Dev segue livre.
  openPaywallRef.current = () => {
    if (auth.currentUser || isDevEnvironment) setIsPaywallOpen(true);
  };

  // Modo local offline: sem rede e sem sessão restaurada, mas com
  // download salvo de sessão anterior — app abre restrito aos
  // arquivos locais em vez de travar no login. Voltou a rede sem
  // sessão, o login volta a mandar (isOnline entra na decisão).
  const offlineLocalMode = useMemo(() => canEnterOfflineLocalMode({
    online: isOnline,
    wasLoggedIn: wasLoggedInRef.current,
    hasOfflineDownloads: hasPlayableOfflineDownloads(getDownloadHistory()),
    authInitialized: isAuthInitialized,
    hasUser: !!currentUser,
  }), [isOnline, isAuthInitialized, currentUser]);
  const offlineLocalModeRef = useRef(false);
  offlineLocalModeRef.current = offlineLocalMode;

  // Fonte ATUAL do VOD (item 18): a URL inicial não manda — episódio
  // baixado que avança p/ streaming é streaming (lease "vod" vivo) e
  // streaming que troca p/ download é arquivo local (download em
  // uso, lease liberado). Sinais mantidos pelo player/navegação.
  const [vodCurrentSource, setVodCurrentSource] = useState<"streaming" | "offline">("streaming");
  useEffect(() => {
    if (!playerModal.isOpen) return;
    setVodCurrentSource(
      isOfflinePlaybackUrl(playerModal.url) || playerModal.serverKey === "srv_download"
        ? "offline" : "streaming",
    );
    const syncSource = () => {
      if (hasPlaybackLeaseSession("vod")) setVodCurrentSource("streaming");
      else if (getOfflinePlaybackInUse()) setVodCurrentSource("offline");
    };
    syncSource();
    const timer = setInterval(syncSource, 1000);
    return () => clearInterval(timer);
  }, [playerModal.isOpen, playerModal.url, playerModal.serverKey, playerModal.tmdbId]);

  // Sem graça pós-vencimento (decisão do dono 2026-12-16): verificação
  // confirmada sem acesso (inclui vencer no meio da sessão) fecha o
  // player na hora e abre o paywall. Só 'unverified' (snapshot nunca
  // chegou) espera a janela de verificação — ausência de prova não é
  // vencimento, e cortar aí era cobrança fantasma em rede lenta.
  useEffect(() => {
    if (!playerModal.isOpen) return;
    // Arquivo já baixado tocando local: nada é confiscado por plano
    // vencido/não confirmado offline (download feito continua
    // tocando — regra do download, distinta do corte do streaming).
    if (vodCurrentSource === "offline") return;
    const decision = playbackCutDecision({
      subscriptionLoading, isPremium, isTrialActive, isDevEnvironment, accessState,
    });
    if (decision === "keep") return;
    if (!currentUser) {
      setPlayerModal((prev) => ({ ...prev, isOpen: false, partyCode: undefined }));
      endCastSessionBestEffort();
      return;
    }
    if (decision === "cut-now") {
      setPlayerModal((prev) => ({ ...prev, isOpen: false, partyCode: undefined }));
      endCastSessionBestEffort();
      if (auth.currentUser?.uid === currentUser.uid) setIsPaywallOpen(true);
      return;
    }
    const waitUid = currentUser.uid;
    const waitTimer = window.setTimeout(() => {
      setPlayerModal((prev) => ({ ...prev, isOpen: false, partyCode: undefined }));
      endCastSessionBestEffort();
      if (auth.currentUser?.uid === waitUid) setIsPaywallOpen(true);
    }, 60000);
    return () => window.clearTimeout(waitTimer);
  }, [subscriptionLoading, isPremium, isTrialActive, playerModal.isOpen, vodCurrentSource, isDevEnvironment, currentUser, accessState, endCastSessionBestEffort]);

  // Item 3: mesmo corte p/ o cast (TV não escapa do vencimento, nem
  // com Detalhes desmontados). Live cast também cai aqui e no corte
  // do Live abaixo.
  const castActiveRef = useRef(false);
  castActiveRef.current = castSessionUi.active;
  useEffect(() => {
    if (!castSessionUi.active) return;
    const decision = playbackCutDecision({
      subscriptionLoading, isPremium, isTrialActive, isDevEnvironment, accessState,
    });
    if (decision === "keep") return;
    const cutCast = () => {
      releasePlaybackLease("cast");
      endCastSessionBestEffort();
    };
    if (!currentUser) {
      cutCast();
      return;
    }
    if (decision === "cut-now") {
      cutCast();
      if (auth.currentUser?.uid === currentUser.uid) setIsPaywallOpen(true);
      return;
    }
    const waitUid = currentUser.uid;
    const waitTimer = window.setTimeout(() => {
      if (!castActiveRef.current) return;
      cutCast();
      if (auth.currentUser?.uid === waitUid) setIsPaywallOpen(true);
    }, 60000);
    return () => window.clearTimeout(waitTimer);
  }, [castSessionUi.active, subscriptionLoading, isPremium, isTrialActive, isDevEnvironment, currentUser, accessState, endCastSessionBestEffort]);

  // Aviso discreto do fim do teste de 30 min no VOD: faltando 5 e
  // 1 min, um por marco, sem pausar nem cobrir controles. Assinante
  // não vê.
  const [trialWarning, setTrialWarning] = useState<string>("");
  const trialWarningShownRef = useRef<Set<string>>(new Set());
  const trialWarningTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const trialUntil = trial.trialUntil;
    if (!playerModal.isOpen || isPremium || !isTrialActive || !trialUntil || isDevEnvironment) {
      return;
    }
    const timers: ReturnType<typeof setTimeout>[] = [];
    const showWarning = (minutes: number) => {
      const key = `${trialUntil}:${minutes}`;
      if (trialWarningShownRef.current.has(key)) return;
      trialWarningShownRef.current.add(key);
      setTrialWarning(
        minutes === 1
          ? "Seu teste grátis termina em 1 minuto."
          : "Seu teste grátis termina em 5 minutos.",
      );
      if (trialWarningTimerRef.current) clearTimeout(trialWarningTimerRef.current);
      trialWarningTimerRef.current = setTimeout(() => setTrialWarning(""), 6000);
    };
    for (const minutes of [5, 1]) {
      const delay = trialUntil - minutes * 60_000 - Date.now();
      if (delay > 0) {
        timers.push(setTimeout(() => showWarning(minutes), delay));
      } else if (trialUntil - Date.now() > (minutes === 5 ? 60_000 : 0)) {
        // Abriu já dentro da janela do marco: avisa uma vez agora.
        showWarning(minutes);
      }
    }
    return () => timers.forEach((timer) => clearTimeout(timer));
  }, [playerModal.isOpen, isPremium, isTrialActive, trial.trialUntil, isDevEnvironment]);

  // Mesmo corte p/ o Live, sem concessão de sessão: venceu no meio
  // (mini-player/zapping inclusive), fecha e abre o paywall na hora
  // com verificação confirmada; 'unverified' espera a verificação.
  useEffect(() => {
    if (!activeLiveChannel) return;
    const decision = playbackCutDecision({
      subscriptionLoading, isPremium, isTrialActive, isDevEnvironment, accessState,
    });
    if (decision === "keep") return;
    if (!currentUser) {
      setActiveLiveChannel(null);
      endCastSessionBestEffort();
      return;
    }
    if (decision === "cut-now") {
      setActiveLiveChannel(null);
      endCastSessionBestEffort();
      if (auth.currentUser?.uid === currentUser.uid) setIsPaywallOpen(true);
      return;
    }
    const waitUid = currentUser.uid;
    const waitTimer = window.setTimeout(() => {
      setActiveLiveChannel(null);
      endCastSessionBestEffort();
      if (auth.currentUser?.uid === waitUid) setIsPaywallOpen(true);
    }, 60000);
    return () => window.clearTimeout(waitTimer);
  }, [subscriptionLoading, isPremium, isTrialActive, activeLiveChannel, isDevEnvironment, currentUser, accessState, endCastSessionBestEffort]);

  // Sidecar offline (public/offline.html): escritor ÚNICO é o
  // downloadService (formato com fileName commitado + classificação).
  // O App só dispara a sincronização na troca de perfil/login; um
  // segundo escritor aqui sobrescrevia o arquivo sem fileName.
  const writeOfflineSidecar = useCallback(async (
    _profile: { id: string; kind: string } | null,
  ): Promise<void> => {
    await syncOfflineSidecar();
  }, []);

  // Boot: reconcilia download interrompido/órfão e o sidecar sem
  // depender de abrir a aba Downloads (itens 33/34).
  useEffect(() => {
    try { reconcileInterruptedDownloads(); } catch { /* best-effort */ }
    void syncOfflineSidecar();
  }, []);

  // Logout/troca de conta/revogação derrubam Live E VOD na hora:
  // listas/base somem, paywall não abre
  // deslogado e o cast da conta anterior encerra. Sem isto o Live
  // seguia tocando (mini) atrás da tela de login / p/ conta nova.
  const teardownPlaybackForAccountChange = useCallback(() => {
    // Logout/troca/revogação libera as telas deste aparelho (token em
    // memória do serviço cobre o release mesmo após o signOut).
    liveOpenTokenRef.current++;
    releaseAllPlaybackLeases();
    setScreenLimitPrompt(null);
    screenLimitPendingRef.current = null;
    setActiveLiveChannel(null);
    liveChannelsBaseRef.current = [];
    setLiveChannelsList([]);
    setPlayerModal((prev) => ({ ...prev, isOpen: false, partyCode: undefined }));
    setIsPaywallOpen(false);
    endCastSessionBestEffort();
  }, [endCastSessionBestEffort]);

  // Item 34: logout/troca/revogação de verdade cancela downloads em
  // voo e apaga blobs/registros (órfãos eternos da conta anterior).
  // Boot offline SEM sessão nunca chama isto: o modo avião depende
  // desses arquivos.
  const clearDownloadsOnLogout = useCallback(() => {
    setOfflinePlaybackInUse(null);
    clearDownloadHistory();
    try {
      localStorage.removeItem("playinfinity_download_exclusions");
      localStorage.removeItem(KIDS_DOWNLOAD_CERT_KEY);
    } catch { /* storage bloqueado */ }
    void writeOfflineSidecar(null);
  }, [writeOfflineSidecar]);

  // Sidecar acompanha perfil ativo e downloads (troca de perfil é o
  // momento crítico p/ a página offline escopar kids certo).
  useEffect(() => {
    if (!currentUser && !offlineLocalMode) return;
    const write = () => void writeOfflineSidecar({
      id: activeProfile.id, kind: activeProfile.kind,
    });
    write();
    window.addEventListener("playinfinity:downloads_updated", write);
    return () => window.removeEventListener("playinfinity:downloads_updated", write);
  }, [activeProfile.id, activeProfile.kind, currentUser, offlineLocalMode, writeOfflineSidecar]);

  // Fechar o VOD (X/loading) encerra o cast dele, limpa a sala e
  // libera a tela (outro aparelho pode tocar em seguida).
  const closePlayerModal = useCallback(() => {
    releasePlaybackLease("vod");
    setScreenLimitPrompt((prev) => (prev?.slot === "vod" ? null : prev));
    setPlayerModal((prev) => ({ ...prev, isOpen: false, partyCode: undefined }));
    endCastSessionBestEffort();
  }, [endCastSessionBestEffort]);

  // Reconciliação de webhook perdido no login: conta logada sem acesso
  // confirmado pode ter pago com o webhook do Asaas perdido (ex.: 503 de
  // madrugada). Uma consulta por conta/sessão; o servidor só credita
  // pagamento confirmado no Asaas e a idempotência impede crédito duplo.
  const reconciledUidRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentUser || subscriptionLoading || isPremium || isTrialActive || isDevEnvironment) return;
    if (reconciledUidRef.current === currentUser.uid) return;
    reconciledUidRef.current = currentUser.uid;
    void reconcileSubscription();
  }, [currentUser, subscriptionLoading, isPremium, isTrialActive, isDevEnvironment]);

  // Fechar o player por qualquer caminho (X, paywall, troca de conta)
  // libera o download em reprodução p/ a limpeza automática adiada.
  useEffect(() => {
    if (!playerModal.isOpen) setOfflinePlaybackInUse(null);
  }, [playerModal.isOpen]);

  // Fechar VOD/Live por qualquer caminho (paywall, kids, revogação de
  // conta) libera a tela. Só na transição aberto→fechado: no boot o
  // sessionStorage guarda a sessão p/ reload renovar o mesmo lease.
  const prevPlayerOpenRef = useRef(false);
  useEffect(() => {
    if (prevPlayerOpenRef.current && !playerModal.isOpen) {
      releasePlaybackLease("vod");
    }
    prevPlayerOpenRef.current = playerModal.isOpen;
  }, [playerModal.isOpen]);
  const prevLiveOpenRef = useRef(false);
  useEffect(() => {
    if (prevLiveOpenRef.current && !activeLiveChannel) {
      releasePlaybackLease("live");
    }
    prevLiveOpenRef.current = !!activeLiveChannel;
  }, [activeLiveChannel]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    StatusBar.hideActionBar?.().catch(() => {});
    // Status bar imersiva estilo HBO Max: transparente sobre a capa,
    // ícones claros; a altura da barra vira --pi-native-top pro header
    // descer abaixo do relógio/ícones sem faixa escura separada.
    StatusBar.setStyle?.({ style: "DARK" }).catch(() => {});
    const syncInsets = (detail?: any) => {
      if (detail && typeof detail.top === "number") {
        applyNativeInsets(document.documentElement, detail);
        return;
      }
      StatusBar.getInsets?.()
        .then((insets) => applyNativeInsets(document.documentElement, insets))
        .catch(() => {});
    };
    syncInsets();
    const onInsets = (e: Event) => syncInsets((e as any)?.detail ?? e);
    window.addEventListener("piInsetsChanged", onInsets);
    window.addEventListener("resize", syncInsets);
    window.addEventListener("orientationchange", syncInsets);
    const handleFullscreen = async () => {
      if (document.fullscreenElement) {
        await StatusBar.hide().catch(() => {});
      } else {
        await StatusBar.show().catch(() => {});
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreen);
    document.addEventListener('webkitfullscreenchange', handleFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreen);
      document.removeEventListener('webkitfullscreenchange', handleFullscreen);
      window.removeEventListener("piInsetsChanged", onInsets);
      window.removeEventListener("resize", syncInsets);
      window.removeEventListener("orientationchange", syncInsets);
    };
  }, []);

  // Dono único do "Voltar": controle Smart TV (tv_back), controle
  // virtual e botão/gesto voltar do Android (android_back, via
  // MainActivity.onBackPressed). Ordem: overlay/fullscreen expandido
  // (interceptores: drawer/áudio colapsa fullscreen primeiro) ->
  // modal do App -> player/live em card -> home (mini segue tocando)
  // -> minimizar. Marca handled/preventDefault SEMPRE que age: sem
  // isso o VirtualRemote chamava history.back() junto e o popstate
  // mexia na view embaixo do player que acabara de fechar.
  const lastBackAtRef = useRef(0);
  // handleBack (voltar um passo na pilha) é definido mais abaixo;
  // o ref sempre aponta pra versão atual sem TDZ no efeito.
  const backStepRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (Capacitor.isNativePlatform()) {
      PiP.setBackHandlerReady?.().catch(() => {});
    }
    const handleBack = (e: Event) => {
      const now = Date.now();
      if (now - lastBackAtRef.current < 350) {
        e.preventDefault();
        return;
      }
      lastBackAtRef.current = now;
      const markHandled = () => {
        e.preventDefault();
        const detail = (e as CustomEvent).detail;
        if (detail && typeof detail === 'object') detail.handled = true;
      };
      // 1) Overlay com trap (áudio/legendas, drawer, menu) ou player
      //    expandido: fecha/colapsa SÓ isso, player segue aberto.
      if (runBackInterceptors()) {
        markHandled();
        return;
      }
      const shell = getPlayerShellState();
      const action = decideBackAction({
        appModalOpen: isAuthModalOpen || isPaywallOpen || notificationModalOpen || webhookModalOpen || profileSwitcherOpen,
        playerOpen: playerModal.isOpen,
        playerMini: shell.playerMini,
        liveOpen: Boolean(activeLiveChannel),
        liveMini: shell.liveMini,
        viewType: viewState.type,
      });
      markHandled();
      switch (action) {
        case 'close-modal':
          if (isAuthModalOpen) setIsAuthModalOpen(false);
          else if (isPaywallOpen) setIsPaywallOpen(false);
          else if (notificationModalOpen) setNotificationModalOpen(false);
          else if (webhookModalOpen) setWebhookModalOpen(false);
          else if (profileSwitcherOpen) setProfileSwitcherOpen(false);
          break;
        case 'close-player':
          // O modal limpa fullscreen/orientação/PiP no efeito de
          // fechamento (antes vazava fullscreen+landscape pra home).
          setPlayerModal(prev => ({ ...prev, isOpen: false, partyCode: undefined }));
          endCastSessionBestEffort();
          break;
        case 'close-live':
          closeLiveChannel();
          break;
        case 'navigate-back':
          // Um passo na pilha (Busca -> Filme A -> Filme B volta pro A),
          // via history.back()/popstate; markHandled acima impede o
          // VirtualRemote/useSmartTV de chamar history.back() junto.
          backStepRef.current();
          break;
        case 'minimize-app':
          // Raiz: minimiza como o Home (nunca mata o app/posição).
          // Na web/TV não há o que minimizar: fica na home.
          if (Capacitor.isNativePlatform()) {
            PiP.minimizeApp?.().catch(() => {});
          }
          break;
      }
    };

    window.addEventListener('playinfinity:tv_back', handleBack);
    window.addEventListener('playinfinity:android_back', handleBack);
    return () => {
      window.removeEventListener('playinfinity:tv_back', handleBack);
      window.removeEventListener('playinfinity:android_back', handleBack);
    };
  }, [playerModal.isOpen, activeLiveChannel, isAuthModalOpen, isPaywallOpen, notificationModalOpen, webhookModalOpen, profileSwitcherOpen, viewState.type, closeLiveChannel, endCastSessionBestEffort]);

  useEffect(() => {
    const wasLoggedIn = localStorage.getItem("playinfinity_logged_in") === "true";
    // Uid anterior p/ detectar troca direta de conta (sem passar por
    // null): Live/VOD/concessão e dados locais da conta velha não
    // sobrevivem p/ conta nova.
    let previousUid: string | null = null;
    // Null de boot de quem estava logado é transitório até
    // authStateReady() assentar (mesma regra do useSubscription):
    // sem isto, deploy/reload com restauração lenta caía na tela
    // de login com a sessão viva (relato 2026-12-30).
    let authReadySettled = false;
    let deferredBootNull = false;
    let disposed = false;
    const authTimeout = setTimeout(() => {
      // Teto duro: Auth travado de vez destrava p/ login; se a
      // sessão restaurou nesse meio-tempo, ela manda.
      if (auth.currentUser) void handleAuthState(auth.currentUser, true);
      else setIsAuthInitialized(true);
    }, authBootTimeoutMs(wasLoggedIn));
    const settleAuthReady = () => {
      authReadySettled = true;
      if (disposed || !deferredBootNull) return;
      deferredBootNull = false;
      void handleAuthState(auth.currentUser, true);
    };
    if (typeof (auth as any).authStateReady === "function") {
      (auth as any).authStateReady().then(settleAuthReady).catch(settleAuthReady);
    } else {
      authReadySettled = true;
    }
    const handleAuthState = async (user: User | null, force = false) => {
      if (!force && shouldDeferBootNull({
        userUid: user?.uid ?? null,
        previousUid,
        wasLoggedIn,
        authReadySettled,
      })) {
        deferredBootNull = true;
        return;
      }
      deferredBootNull = false;
      clearTimeout(authTimeout);
      const accountChanged = previousUid !== null && previousUid !== (user?.uid ?? null);
      const hadSessionThisRun = previousUid !== null;
      previousUid = user?.uid ?? null;
      // Item 34: só logout/troca com sessão nesta execução apaga
      // downloads; boot sem sessão (modo avião) preserva.
      if (!user || accountChanged) {
        teardownPlaybackForAccountChange();
        if (hadSessionThisRun) clearDownloadsOnLogout();
      }
      // Boot com null preservou o local em quarentena (ver abaixo):
      // se quem entra é OUTRA conta, limpa antes de baixar/mesclar.
      const quarantinedOtherAccount = Boolean(user) && !hadSessionThisRun &&
        shouldClearLocalForIncomingUser({
          lastUid: localStorage.getItem(LAST_UID_STORAGE_KEY),
          uid: user?.uid,
        });
      if ((accountChanged && user) || quarantinedOtherAccount) {
        // Troca direta: limpa o local da conta anterior antes de
        // baixar o da nova (favoritos/custom Live inclusos).
        clearLocalUserData();
        clearLocalPlaybackHistoryState();
        clearLocalWatchedEpisodesState();
        clearLocalFavoritesState();
        clearLocalHqProgressSyncState();
        clearLocalProfilesState();
        clearLocalSmartDownloadsState();
        setActiveProfile(getActiveProfile());
        setUserDisplayName("");
      }
      setCurrentUser(user);
      setIsAuthInitialized(true);
      if (user) {
        localStorage.setItem("playinfinity_logged_in", "true");
        localStorage.setItem(LAST_UID_STORAGE_KEY, user.uid);
        // O registro de push agora é coordenado pelo NotificationPermissionGate
        // (modal educativo que respeita quem recusou). O prompt direto do
        // navegador aqui no login era invasivo e não explicava o valor.
        if (user.email) {
          localStorage.setItem("playinfinity_last_email", user.email);
        }
        if (user.displayName) {
          setUserDisplayName(user.displayName);
        }
        registerDeviceSession(user.uid); // Registra aparelho conectado no Firestore
        // Perfis primeiro: histórico/favoritos/assistidos são por perfil.
        void fetchProfilesFromCloud().then(() => {
          fetchHistoryFromCloud(); // Baixa histórico e mescla no login
          fetchFavoritesFromCloud(); // Baixa favoritos da nuvem
          fetchWatchedFromCloud(); // Baixa episódios assistidos
          void fetchHqProgressFromCloud(); // Continuar lendo HQ/mangá
        });
        fetchReadNotificationsFromCloud(); // Baixa notificações lidas
      } else if (
        previousUid === null &&
        typeof navigator !== "undefined" && !navigator.onLine &&
        wasLoggedInRef.current &&
        hasPlayableOfflineDownloads(getDownloadHistory())
      ) {
        // Boot sem rede e sessão não restaurada: NÃO limpar o local
        // agora — apagaria a lista de downloads que o modo local
        // offline vai tocar. Se a rede voltar e seguir sem sessão,
        // o próximo evento de auth (ou login) limpa normalmente.
        setUserDisplayName("");
      } else if (shouldPreserveLocalOnAuthNull({ hadSessionThisRun, wasLoggedIn })) {
        // Boot com null de quem estava logado (duas abas inicializando
        // Auth: admin + filme, mesma conta): NÃO apagar histórico/
        // dirty locais — o progresso de hoje pode existir só no
        // aparelho (nuvem congelada por quota) e o relogin da mesma
        // conta mescla e reenvia. Outra conta entrando limpa acima
        // (quarantinedOtherAccount); logout explícito já limpou
        // antes do signOut e cai aqui com hadSessionThisRun.
        setUserDisplayName("");
      } else {
        setUserDisplayName("");
        clearLocalUserData();
        clearLocalPlaybackHistoryState();
        clearLocalWatchedEpisodesState();
        clearLocalFavoritesState();
        clearLocalHqProgressSyncState();
        clearLocalProfilesState();
        clearLocalSmartDownloadsState();
        setActiveProfile(getActiveProfile());
      }
    };
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      void handleAuthState(user);
    });
    return () => {
      disposed = true;
      clearTimeout(authTimeout);
      unsubscribe();
    };
  }, [teardownPlaybackForAccountChange, clearDownloadsOnLogout]);

  // Mantém o token FCM atualizado no Firestore quando o FCM o rotaciona (app nativo Android)
  useEffect(() => { let cleanup: (() => void) | undefined; let cancelled = false; void import('./services/pushNotifications').then(m => { if (!cancelled) cleanup = m.setupFcmTokenRefreshListener(); }).catch(() => {}); return () => { cancelled = true; cleanup?.(); }; }, []);

  // (5/7/8) Download inteligente + modo viagem + audiência de
  // episódio novo: motor em background, sem bloquear a abertura.
  useEffect(() => { let cleanup: (() => void) | undefined; let cancelled = false; void import('./services/smartDownloads').then(m => { if (!cancelled) cleanup = m.startSmartDownloads(); }).catch(() => {}); return () => { cancelled = true; cleanup?.(); }; }, []);

  // Captura código de indicação da URL (?ref=, ?ind=, ?r=) e persiste com segurança.
  // Também captura o canal de aquisição (?src=saimon|embedtv ou referrer embedtv.cc).
  useEffect(() => {
    void import("./services/referralService").then(m => { m.captureReferralFromUrl(); m.captureAcquisitionSourceFromUrl(); }).catch(() => {});
  }, []);

  // Solicita proativamente permissão de microfone no primeiro toque
  // autêntico — SÓ no site real, já logado e navegando no catálogo.
  // Painel admin, privacidade, login e checkout nunca pedem: voz/wake
  // é do site/player, não dessas superfícies. Ao sair delas (login
  // feito, paywall fechado, voltar do admin) o efeito rearma e o
  // próximo toque no site pede. Em Smart TV nunca: só o botão de voz
  // pede (prompt nativo na abertura trava o controle remoto).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (isSmartTV || isSmartTvRuntime()) return;
    if (!currentUser) return;
    if (viewState.type === 'admin' || viewState.type === 'privacy') return;
    if (isAuthModalOpen || isPaywallOpen) return;
    if (isMicrophonePermissionGranted()) return;

    const askMicOnFirstTouch = () => {
      requestMicrophonePermission().catch(() => {});
    };

    window.addEventListener('pointerdown', askMicOnFirstTouch, { once: true });
    return () => {
      window.removeEventListener('pointerdown', askMicOnFirstTouch);
    };
  }, [isSmartTV, currentUser, viewState.type, isAuthModalOpen, isPaywallOpen]);

  // Reinscreve o listener do doc do usuário quando ele morre por erro transitório
  // (token expirado → regras veem request.auth == null e negam a leitura).
  const [userDocEpoch, setUserDocEpoch] = useState(0);
  const userDocRetriesRef = useRef(0);
  // Assinatura do histórico remoto já aplicado via onSnapshot (anti-loop).
  const appliedRemoteHistoryRef = useRef<string | null>(null);
  const viewStateTypeRef = useRef(viewState.type);
  viewStateTypeRef.current = viewState.type;
  const viewStateRef = useRef(viewState);
  viewStateRef.current = viewState;
  const subscriptionStateRef = useRef({
    subscriptionLoading,
    isPremium,
    isTrialActive,
    isDevEnvironment,
  });
  subscriptionStateRef.current = {
    subscriptionLoading,
    isPremium,
    isTrialActive,
    isDevEnvironment,
  };

  useEffect(() => {
    userDocRetriesRef.current = 0;
    appliedRemoteHistoryRef.current = null;
  }, [currentUser]);

  // Monitora a existência do usuário no Firestore em tempo real com proteção anti-falso-positivo para mobile.
  // Conta legada (só users/{uid}) ganha listener secundário no doc
  // legado: nome/histórico/perfis/HQ/notificações e revogação em
  // tempo real, sem reload (auditoria v1.5.170). No máximo um
  // listener legado; morre quando usuarios/{uid} passar a existir,
  // no logout/troca (cleanup do efeito) e na revogação.
  useEffect(() => {
    if (!currentUser) return;

    let isSubscribed = true;
    let revoking = false;
    const userRef = doc(db, "usuarios", currentUser.uid);
    const legacyRef = doc(db, "users", currentUser.uid);
    let unsubscribeLegacyUserDoc: (() => void) | null = null;
    let legacyExists: boolean | null = null;

    // Contador de verificações para evitar deslogar por oscilação de rede móvel ou suspensão de aba
    let missingConfirmations = 0;

    const clearLegacyListener = () => {
      unsubscribeLegacyUserDoc?.();
      unsubscribeLegacyUserDoc = null;
    };

    // Aplica o doc do usuário (principal ou legado): nome, perfis,
    // histórico, HQ e notificações lidas em tempo real.
    const handleUserDocData = (data: any, hasPendingWrites: boolean) => {
      const name = data.nome || data.name || data.displayName;
      if (name && isSubscribed) {
        setUserDisplayName(name);
      }
      // Histórico em tempo real: progresso feito em outro aparelho entra
      // sem reabrir o app. Merge direto deste snapshot via
      // applyRemoteHistory (por updatedAt/tombstone, dispara
      // history_updated p/ as superfícies), sem getDoc extra. Sem loop:
      // escrita própria chega com hasPendingWrites e é ignorada, a
      // assinatura impede reaplicar o mesmo snapshot, e o merge só
      // empurra de volta se difere da nuvem (converge no push seguinte).
      // Perfis em tempo real (lista criada em outro aparelho aparece).
      if (isSubscribed && !hasPendingWrites && data.perfis) {
        applyRemoteProfiles(data.perfis);
      }
      if (isSubscribed && !hasPendingWrites &&
          (data.historicoReproducao || data.historicoRemovido || data.historicoReproducaoPorPerfil)) {
        const remoteHistory = data.historicoReproducao || {};
        const remoteItems: any[] = Array.isArray(remoteHistory)
          ? remoteHistory
          : Object.values(remoteHistory);
        const byProfile = data.historicoReproducaoPorPerfil || {};
        const byProfileItems: any[] = Object.entries(byProfile).flatMap(([pid, map]: [string, any]) =>
          Object.values(map || {}).map((h: any) => ({ ...h, __pid: pid })),
        );
        const signature = [...remoteItems, ...byProfileItems]
          .map((h: any) => `${h?.__pid || ''}:${h?.id}:${h?.season ?? ''}:${h?.episode ?? ''}:${h?.currentTime ?? ''}:${h?.updatedAt ?? ''}:${h?.completed ? 1 : 0}:${h?.episodeTitle ?? ''}`)
          .sort()
          .join('|') + '#' + Object.entries(data.historicoRemovido || {})
            .map(([k, v]) => `${k}:${v}`).sort().join('|')
          + '#' + Object.entries(data.historicoRemovidoPorPerfil || {})
            .flatMap(([pid, map]: [string, any]) => Object.entries(map || {}).map(([k, v]) => `${pid}:${k}:${v}`))
            .sort().join('|');
        if (signature !== appliedRemoteHistoryRef.current) {
          appliedRemoteHistoryRef.current = signature;
          const activeId = readActiveProfileId();
          applyRemoteHistory(remoteHistory, data.historicoRemovido || {}, currentUser.uid, DEFAULT_PROFILE_ID, {
            pushBack: activeId === DEFAULT_PROFILE_ID,
          });
          for (const [pid, map] of Object.entries(byProfile)) {
            applyRemoteHistory(map || {}, data.historicoRemovidoPorPerfil?.[pid] || {}, currentUser.uid, pid, {
              pushBack: activeId === pid,
            });
          }
        }
      }

      // Continuar lendo HQ/mangá em tempo real, do mesmo snapshot
      // (zero leitura extra): merge por updatedAt/tombstone; escrita
      // própria pendente é ignorada e o push-back só agenda quando o
      // local difere da nuvem (converge, sem loop). Sem campo HQ na
      // nuvem, o progresso local antigo sobe (migração pré-sync).
      if (isSubscribed && !hasPendingWrites) {
        { const uid = currentUser.uid; void import("./services/hqProgressSync").then(m => { if (auth.currentUser?.uid === uid) m.applyRemoteHqProgress(data, uid); }).catch(() => {}); }
      }

      // Sincroniza notificações lidas POR PERFIL (principal legado +
      // readNotificationsPorPerfil), sem vazar leitura entre perfis.
      if (isSubscribed && applyRemoteReadNotifications(data)) {
        window.dispatchEvent(new CustomEvent("playinfinity:notifications_updated"));
      }
    };

    // Revogação só com confirmação direta nos dois docs (nunca por
    // oscilação de rede/cache/conta recém-criada/admin).
    const confirmAndRevokeIfMissing = async () => {
      if (!isSubscribed || revoking) return;
      if (sessionStorage.getItem("isAdmin") === "true" && viewStateTypeRef.current === 'admin') return;
      if (typeof navigator !== "undefined" && !navigator.onLine) return;
      const userCreationTime = currentUser.metadata?.creationTime ? new Date(currentUser.metadata.creationTime).getTime() : 0;
      if ((Date.now() - userCreationTime) < 60000) return;
      try {
        // Do servidor, nos três docs: cache ausente/quota/token não
        // provam revogação (erro cai no catch e mantém a sessão).
        const { getDocFromServer } = await import("firebase/firestore");
        const directCheck = await getDocFromServer(userRef);
        if (directCheck.exists()) {
          missingConfirmations = 0;
          return;
        }
        const legacySnap = await getDocFromServer(legacyRef);
        if (legacySnap.exists()) {
          missingConfirmations = 0;
          attachLegacyListener();
          return;
        }
        const adminSnap = await getDocFromServer(doc(db, "administradores", currentUser.uid));
        if (!shouldRevokeAccount({
          primaryExists: false,
          legacyExists: false,
          adminDocExists: adminSnap.exists(),
          isAdmin: isAdminEmail(currentUser.email),
        })) {
          missingConfirmations = 0;
          return;
        }
      } catch (e) {
        return;
      }
      if (!isSubscribed || revoking) return;
      revoking = true;
      console.warn("[Auth] Conta revogada ou removida do banco de dados. Encerrando sessão...");
      clearLegacyListener();
      clearLocalUserData();
      clearLocalPlaybackHistoryState();
      clearLocalWatchedEpisodesState();
      clearLocalFavoritesState();
      clearLocalHqProgressSyncState();
      clearLocalProfilesState();
      clearLocalSmartDownloadsState();
      // Derruba Live+VOD+cast e volta p/ login ANTES do signOut:
      // se ele falhar, nada segue tocando p/ conta revogada.
      teardownPlaybackForAccountChange();
      setCurrentUser(null);
      clearDownloadsOnLogout();
      setActiveProfile(getActiveProfile());
      setViewState({ type: 'home' });
      setUserDisplayName("");
      try {
        await signOut(auth);
      } catch (e) {
        console.error("Erro ao encerrar sessão:", e);
      }
    };

    const attachLegacyListener = () => {
      if (!isSubscribed || revoking || unsubscribeLegacyUserDoc) return;
      unsubscribeLegacyUserDoc = onSnapshot(legacyRef, { includeMetadataChanges: false }, (snap) => {
        if (!isSubscribed || revoking) return;
        if (sessionStorage.getItem("isAdmin") === "true" && viewStateTypeRef.current === 'admin') return;
        if (typeof navigator !== "undefined" && !navigator.onLine) return;
        if (snap.metadata?.fromCache && !snap.exists()) return;
        if (snap.exists()) {
          legacyExists = true;
          missingConfirmations = 0;
          handleUserDocData(snap.data(), !!snap.metadata?.hasPendingWrites);
          return;
        }
        // Legado sumiu: se ele existia, é revogação em tempo real
        // (confirma nos dois docs antes de deslogar). Se nunca
        // existiu, quem decide é o contador do principal — conta
        // recém-criada pode ainda estar gravando o doc.
        const wasLegacy = legacyExists === true;
        legacyExists = false;
        if (wasLegacy) void confirmAndRevokeIfMissing();
      }, (err) => {
        console.warn("[Auth] Listener do documento legado do usuário:", err);
        // Listener morto: zera p/ reanexar no próximo snapshot do
        // principal/epoch; quota/token seguem o mesmo retry limitado.
        unsubscribeLegacyUserDoc = null;
        legacyExists = null;
        handleListenerError(err);
      });
    };

    const handleListenerError = (err: any) => {
      // Quota estourada: reinscrever na hora só martela BatchGet
      // (log 2026-12-27). Espera a janela do disjuntor fechar.
      if (isFirestoreQuotaError(err)) {
        const wait = noteFirestoreError(err);
        const timer = setTimeout(() => {
          if (isSubscribed) setUserDocEpoch((v) => v + 1);
        }, wait);
        void timer;
        return;
      }
      // Um onSnapshot que dispara erro MORRE (não se recupera sozinho). Se a causa
      // for token expirado, forçar o refresh e rescrever o listener restaura a
      // sessão — limitado a 2 tentativas para nunca entrar em loop.
      (async () => {
        try {
          await currentUser.getIdToken(true);
        } catch {
          /* segue para a nova tentativa de qualquer forma */
        }
        if (isSubscribed && userDocRetriesRef.current < 2) {
          userDocRetriesRef.current += 1;
          setUserDocEpoch((v) => v + 1);
        }
      })();
    };

    const unsubscribeUserDoc = onSnapshot(userRef, { includeMetadataChanges: false }, async (snap) => {
      if (!isSubscribed || revoking) return;
      // Se o admin estiver visualizando o painel administrativo, não deslogar
      if (sessionStorage.getItem("isAdmin") === "true" && viewStateTypeRef.current === 'admin') return;

      // Se o dispositivo estiver offline, não tenta revogar
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        return;
      }

      // Se o snapshot veio do cache local sem dados do servidor durante transição de rede, ignora
      if (snap.metadata?.fromCache && !snap.exists()) {
        return;
      }

      if (!snap.exists()) {
        // Principal ausente confirmado pelo servidor: legado entra em
        // tempo real já (sem esperar o contador anti-revogação).
        attachLegacyListener();
        if (legacyExists === true) return;
        missingConfirmations++;
        // Exige pelo menos 3 leituras consecutivas confirmadas antes de revogar
        if (missingConfirmations < 3) {
          return;
        }
        await confirmAndRevokeIfMissing();
        return;
      }

      // Principal existe: ele manda, listener legado sai de cena.
      clearLegacyListener();
      legacyExists = null;
      missingConfirmations = 0;
      handleUserDocData(snap.data(), !!snap.metadata?.hasPendingWrites);
    }, (err) => {
      console.warn("[Auth] Listener do documento do usuário:", err);
      handleListenerError(err);
    });

    return () => {
      isSubscribed = false;
      clearLegacyListener();
      unsubscribeUserDoc();
    };
  }, [currentUser, userDocEpoch, teardownPlaybackForAccountChange, clearDownloadsOnLogout]);

  const userInitial = (activeProfile.id !== DEFAULT_PROFILE_ID
    ? activeProfile.name
    : userDisplayName || currentUser?.displayName || currentUser?.email || (isDevEnvironment ? 'DEV' : 'N')
  ).trim().charAt(0).toUpperCase() || 'P';

  // Heartbeat para rastrear "Pessoas Assistindo Agora" (Ignora administradores e tela de adm)
  useEffect(() => {
    if (!currentUser) return;
    
    // Lista de administradores para não constar como cliente assistindo
    const adminEmails = ["naylanmoreira350@gmail.com", "cbeth761@gmail.com"];
    if (currentUser.email && adminEmails.includes(currentUser.email)) {
      return;
    }

    let lastPresenceAt = 0;
    const updatePresence = async (force = false) => {
      if (viewStateTypeRef.current === 'admin') {
        return;
      }
      // Quota estourada: presença não martela escrita a cada 3min.
      if (firestoreQuotaBackoffRemainingMs() > 0) return;
      const playing = typeof document !== "undefined" && Array.from(document.querySelectorAll("video")).some(
        (v) => !v.paused && !v.ended && v.readyState > 2,
      );
      // Aba oculta sem vídeo tocando não está "assistindo agora": pular
      // economiza escrita no Firestore (e o onSnapshot que ela dispara
      // em todos os aparelhos da conta). PiP/áudio em segundo plano
      // continua contando; ao voltar pra tela, atualiza na hora abaixo.
      if (typeof document !== "undefined" && document.hidden && !playing) return;
      // Navegando sem assistir: presença a cada 10min basta (era 3min
      // = escrita + entrega aos listeners do doc em cada aba/aparelho,
      // 20/h por aba aberta). Tocando, mantém 3min ("assistindo
      // agora" do painel usa janela de 5min). Auditoria 2026-12-27.
      if (!force && !playing && Date.now() - lastPresenceAt < 10 * 60000) return;
      lastPresenceAt = Date.now();
      // Presença + sessão do aparelho numa escrita só (antes eram dois
      // updateDoc no mesmo documento a cada 3 min = dobro de writes e
      // de snapshots propagados).
      const nowIso = new Date().toISOString();
      const device = buildDeviceSessionPayload();
      const payload = {
        ultimoAcesso: nowIso,
        lastActive: nowIso,
        [`devices.${device.id}`]: device,
      };
      try {
        // Usa updateDoc para não recriar documento se ele tiver sido excluído
        await updateDoc(doc(db, "usuarios", currentUser.uid), payload);
      } catch (err) {
        if (isFirestoreQuotaError(err)) { noteFirestoreError(err); return; }
        try {
          await updateDoc(doc(db, "users", currentUser.uid), payload);
        } catch(e){ noteFirestoreError(e); console.warn("Silenced error:", e);}
      }
    };
    updatePresence();
    const interval = setInterval(updatePresence, 3 * 60000); // A cada 3 minutos
    const onVisible = () => { if (!document.hidden) void updatePresence(true); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [currentUser]);

  // Notificações que o perfil atual VÊ: no kids, mesmo filtro do modal
  // (badge não conta episódio escondido; abrir o sino não marca o
  // escondido como lido).
  const getVisibleEpisodeNotifications = (favIds: number[]) => {
    const notifs = getFavoriteEpisodeNotifications(favIds);
    return activeProfile.kind === "kids"
      ? filterKidsVisibleNotifications(notifs, getAllCatalogItems())
      : notifs;
  };

  // Carrega e atualiza a contagem de episódios novos das séries favoritas
  useEffect(() => {
    const updateUnread = () => {
      try {
        const favIds = getFavoriteIds();
        const notifs = getVisibleEpisodeNotifications(favIds);
        const unread = notifs.filter(n => n.isNew).length;
        setUnreadNotificationsCount(unread);
      } catch (err) {
        console.error("Erro ao atualizar contagem de notificações:", err);
      }
    };

    updateUnread();

    window.addEventListener("playinfinity:notifications_updated", updateUnread);
    window.addEventListener("playinfinity:favorites_updated", updateUnread);
    window.addEventListener("playinfinity:watched_updated", updateUnread);
    window.addEventListener(PROFILES_UPDATED_EVENT, updateUnread);

    return () => {
      window.removeEventListener("playinfinity:notifications_updated", updateUnread);
      window.removeEventListener("playinfinity:favorites_updated", updateUnread);
      window.removeEventListener("playinfinity:watched_updated", updateUnread);
      window.removeEventListener(PROFILES_UPDATED_EVENT, updateUnread);
    };
    // Troca de perfil recalcula o badge (favoritos/lidas/kids mudam).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeProfile.id, activeProfile.kind]);

  // Sincronização com o botão de voltar e avançar nativo do navegador
  useEffect(() => {
    if (!window.history.state) {
      window.history.replaceState({ type: 'home' }, '');
    }

    const handlePopState = (e: PopStateEvent) => {
      const state = (e && e.state) || window.history.state;
      const pathUpper = window.location.pathname.toUpperCase();
      if (pathUpper.includes('/PRIVACY') || pathUpper.includes('/PRIVACIDADE') || pathUpper.includes('/POLITICA')) {
        setViewState({ type: 'privacy' });
      } else if (state && state.type) {
        setViewState(state);
      } else {
        setViewState({ type: 'home' });
      }
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Garante que qualquer navegação entre telas ou detalhes sempre role instantaneamente para o topo absoluto (0, 0)
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, [viewState.type, viewState.id]);

  const navigateTo = useCallback((requestedState: ViewState, replace = false) => {
    const newState = requestedState.type === 'comics' && kidsLiveRef.current
      ? { type: 'home' as const }
      : requestedState;
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    if (replace) {
      window.history.replaceState(newState, '');
    } else {
      window.history.pushState(newState, '');
    }
    setViewState(newState);
  }, []);

  // Quadrinhos é fora do perfil Kids: trocar pra Kids estando lá volta pra home.
  useEffect(() => {
    if (activeProfile.kind === 'kids' && viewState.type === 'comics') {
      navigateTo({ type: 'home' }, true);
    }
  }, [activeProfile.kind, navigateTo, viewState.type]);

  const handleBack = useCallback(() => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      navigateTo(viewStateRef.current.previous || { type: 'home' }, true);
    }
  }, [navigateTo]);
  backStepRef.current = handleBack;

  const handleToggleProfile = useCallback(() => {
    if (!currentUser && !isDevEnvironment) {
      setIsAuthModalOpen(true);
      return;
    }

    const currentView = viewStateRef.current;
    if (currentView.type === 'profile' || currentView.type === 'favorites') {
      if (currentView.previous && currentView.previous.type !== 'profile' && currentView.previous.type !== 'favorites') {
        navigateTo(currentView.previous);
      } else {
        navigateTo({ type: 'home' });
      }
    } else {
      navigateTo({ type: 'profile', previous: currentView });
    }
  }, [currentUser, isDevEnvironment, navigateTo]);

  // Busca por voz da home (botão mic no header): fala → termo → página de
  // busca já preenchida e disparada. Motor com fallback WebAudio/STT onde
  // não há Web Speech (ver hooks/useVoiceSearch + utils/voiceCapture).
  const [voiceSearch, setVoiceSearch] = useState({ query: '', nonce: 0 });
  const {
    isListening: isVoiceSearchListening,
    interimTranscript: voiceSearchInterim,
    error: voiceSearchError,
    isSupported: isVoiceSearchSupported,
    toggleListening: toggleVoiceSearch,
    clearError: clearVoiceSearchError
  } = useVoiceSearch({
    onResult: (spokenText) => {
      setVoiceSearch((prev) => ({ query: spokenText, nonce: prev.nonce + 1 }));
      navigateTo({ type: 'search' });
    }
  });

  const navigateToDetails = useCallback((id: number, itemData?: CatalogItem) => {
    navigateTo({ type: 'details', id: id.toString(), itemData, previous: viewStateRef.current });
  }, [navigateTo]);

  const handleProviderSelect = useCallback((p: string) => {
    navigateTo({ type: 'provider', id: p });
  }, [navigateTo]);

  const handleNavigateToLiveTv = useCallback(() => {
    navigateTo({ type: 'live-tv' });
  }, [navigateTo]);

  const handleNavigateToSagas = useCallback(() => {
    navigateTo({ type: 'sagas' });
  }, [navigateTo]);

  const handleNavigateToCalendar = useCallback(() => {
    navigateTo({ type: 'calendar' });
  }, [navigateTo]);

  const handleNavigateToSeries = useCallback(() => {
    navigateTo({ type: 'series' });
  }, [navigateTo]);

  const handleNavigateByType = useCallback((type: string) => {
    navigateTo({ type: type as any });
  }, [navigateTo]);

  const handlePendingLiveEditHandled = useCallback(() => {
    setPendingLiveEditChannelId(null);
  }, []);

  const handleAdminBack = useCallback(() => {
    window.history.replaceState({ type: 'home' }, '', '/');
    setViewState({ type: 'home' });
  }, []);

  const isPlayerOverlayActive = playerModal.isOpen || !!activeLiveChannel;

  // Pausa animações CSS infinitas da cena de fundo quando um player cobre a tela
  useEffect(() => {
    document.body.classList.toggle('player-overlay-active', isPlayerOverlayActive);
    return () => {
      document.body.classList.remove('player-overlay-active');
    };
  }, [isPlayerOverlayActive]);

  // Gate kids CENTRAL de reprodução VOD: toda abertura passa por
  // openPlayer (home/busca/detalhes/downloads, link ?party= e a troca
  // de título da sala — switchTitle do VideoPlayerModal chama
  // onPlayMovie, que é este openPlayer). Mesmo critério dos Detalhes:
  // metadado que reprova bloqueia já; classificação desconhecida
  // espera os detalhes TMDB (pending, não toca no escuro); detalhes
  // assentados sem classificação bloqueiam (decisão do dono 2026-12-16).
  // Sem tmdbId não há como verificar: perfil criança não abre.
  const ensureKidsCanPlay = useCallback(async (input: {
    title: string;
    mediaType?: 'movie' | 'series';
    tmdbId?: number;
    isAnime?: boolean;
    season?: number;
    episode?: number;
    /** Abertura de arquivo baixado (blob/local): prova registrada vale. */
    isOfflineDownload?: boolean;
  }): Promise<boolean> => {
    if (!kidsLiveRef.current) return true;
    const catalogItem = input.tmdbId
      ? getAllCatalogItems().find((item) =>
          (item.tmdbId === input.tmdbId || item.id === input.tmdbId) &&
          (!input.mediaType || item.type === input.mediaType))
      : undefined;
    const allowedBy = (certification: string | null, details: any) =>
      isAllowedForKids({
        certification,
        rating: (catalogItem as any)?.rating,
        adult: details?.adult === true || (catalogItem as any)?.adult === true,
        genres: (Array.isArray(catalogItem?.genres) && catalogItem.genres.length > 0
          ? catalogItem.genres
          : details?.genres) as any,
      }) &&
      isKidsSafe({
        ...(catalogItem || {}),
        title: input.title || catalogItem?.title,
        tmdbId: input.tmdbId,
        isAnime: input.isAnime ?? (catalogItem as any)?.isAnime,
        isDorama: (catalogItem as any)?.isDorama,
        original_language: details?.original_language ?? (catalogItem as any)?.original_language,
      });
    const catalogCertification = (catalogItem as any)?.certification || null;
    const initialGate = resolveKidsPlaybackGate({
      kidsProfile: true,
      allowedByMetadata: allowedBy(catalogCertification, null),
      certificationKnown: certificationAge(catalogCertification) !== null || knownKidsCertificationAge(catalogItem as any) !== null,
      detailsPending: true,
    });
    if (initialGate === "blocked") {
      showKidsBlockedNotice(input.title);
      return false;
    }
    // Download próprio do kids: registro p/ prova offline e leitura
    // da prova já registrada (item 19).
    const ownDownload = input.tmdbId && input.mediaType
      ? getDownloadHistory().find((d) =>
          d.id === downloadIdForPlayback({
            tmdbId: input.tmdbId as number, type: input.mediaType as 'movie' | 'series',
            season: input.season, episode: input.episode,
          })
          && d.profileId === readActiveProfileId()
          && d.hasOfflineBlob)
        || getDownloadHistory().find((d) =>
          Number(d.tmdbId) === Number(input.tmdbId)
          && d.type === input.mediaType
          && d.profileId === readActiveProfileId()
          && d.hasOfflineBlob)
      : undefined;
    if (initialGate === "allowed") {
      if (ownDownload && catalogCertification) {
        rememberKidsDownloadCert(ownDownload.id, catalogCertification, readActiveProfileId());
      }
      return true;
    }
    // Pending + download próprio com classificação provada no
    // registro: toca em modo avião sem esperar TMDB (o openPlayer
    // resolve a cópia local depois do gate). Sem prova, segue
    // pending/bloqueado como antes.
    if (ownDownload) {
      const registered = readKidsDownloadCerts()[ownDownload.id];
      if (kidsDownloadProofAllows({
        downloadProfileId: ownDownload.profileId,
        activeProfileId: readActiveProfileId(),
        registeredProfileId: registered?.profileId,
        registeredCertificationAge: certificationAge(registered?.certification ?? ownDownload.certification),
      }) && ownDownload.adult !== true && allowedBy(registered?.certification || ownDownload.certification || null, null)) {
        return true;
      }
    }
    // pending: classificação incógnita — espera o TMDB como Detalhes.
    if (!input.tmdbId) {
      showKidsBlockedNotice(input.title);
      return false;
    }
    const detailsType = (input.mediaType || catalogItem?.type) === 'series' ? 'tv' : 'movie';
    let details: any = null;
    try {
      details = await getDetails(input.tmdbId, detailsType);
    } catch {
      details = null; // settled com falha: sem classificação provada, kids não abre
    }
    // Perfil pode ter trocado durante o fetch: adulto não é barrado;
    // criança continua barrada pelo veredito final.
    if (!kidsLiveRef.current) return true;
    const certification = extractTmdbCertification(details) || catalogCertification;
    const finalGate = resolveKidsPlaybackGate({
      kidsProfile: true,
      allowedByMetadata: allowedBy(certification, details),
      certificationKnown: certificationAge(certification) !== null || knownKidsCertificationAge(catalogItem as any) !== null,
      detailsPending: false,
    });
    if (finalGate !== "allowed") {
      showKidsBlockedNotice(input.title);
      return false;
    }
    if (ownDownload && certification) {
      rememberKidsDownloadCert(ownDownload.id, certification, readActiveProfileId());
    }
    return true;
  }, [showKidsBlockedNotice]);

  const openPlayer = useCallback(async (
    title: string,
    url?: string,
    mediaType?: 'movie' | 'series',
    tmdbId?: number,
    imdbId?: string,
    season?: number,
    episode?: number,
    quality?: string,
    isCam?: boolean,
    initialTime?: number,
    autoFullscreen?: boolean,
    imageUrl?: string,
    backdropUrl?: string,
    posterUrl?: string,
    isAnime?: boolean,
    serverKey?: string,
    leaseOpts?: { takeover?: boolean }
  ): Promise<boolean> => {
    // Gate kids antes de tudo (nem paywall p/ título barrado).
    const kidsCheckedAtStart = kidsLiveRef.current;
    if (!(await ensureKidsCanPlay({
      title, mediaType, tmdbId, isAnime, season, episode,
      isOfflineDownload: isOfflinePlaybackUrl(url) || serverKey === "srv_download",
    }))) {
      return false;
    }
    const {
      subscriptionLoading: subLoading,
      isPremium: prem,
      isTrialActive: trialActive,
      isDevEnvironment: devEnv,
    } = subscriptionStateRef.current;
    // Arquivo já baixado (blob/arquivo local) toca sem plano
    // confirmado — inclusive modo avião/modo local offline: nada é
    // confiscado. No modo local, SÓ arquivo local abre (streaming
    // sem sessão não).
    if (offlineLocalModeRef.current && !isOfflinePlaybackUrl(url)) {
      return false;
    }
    if (!isOfflinePlaybackUrl(url) && !subLoading && !prem && !trialActive && !devEnv) {
      // Sem paywall deslogado (login é a tela que manda).
      if (auth.currentUser || devEnv) setIsPaywallOpen(true);
      return false;
    }
    // Enquanto subscriptionLoading===true (Auth/Firestore ainda resolvendo a
    // sessão após reload/deploy) a reprodução segue otimista: quem é Premium
    // (cache local ou bypass admin/vitalício) nunca vê a cobrança fantasma.
    // Se o usuário NÃO for premium de fato, o useEffect de expiração acima
    // fecha o player e abre o paywall assim que loading termina.

    // Quando autoFullscreen for solicitado (ex: ao clicar em Continue Assistindo),
    // aciona a tela cheia nativa imediatamente no clique do usuário para ocultar as barras do navegador
    if (autoFullscreen) {
      const isSmartTV = isSmartTvUserAgent(navigator.userAgent);
      const elem = document.documentElement;
      const requestFS =
        elem.requestFullscreen ||
        (elem as any).webkitRequestFullscreen ||
        (elem as any).mozRequestFullScreen ||
        (elem as any).msRequestFullscreen;

      if (requestFS && !document.fullscreenElement && !isSmartTV) {
        try {
          const res = requestFS.call(elem, { navigationUI: "hide" });
          if (res && typeof res.catch === "function") {
            res.catch(() => {
              try {
                const fallbackPromise = requestFS.call(elem);
                if (fallbackPromise && typeof fallbackPromise.catch === "function") {
                  fallbackPromise.catch(() => {});
                }
              } catch(_){console.warn("Silenced error:", _);}
            });
          }
        } catch (_) {
          try {
            const fallbackPromise = requestFS.call(elem);
            if (fallbackPromise && typeof fallbackPromise.catch === "function") {
              fallbackPromise.catch(() => {});
            }
          } catch(_){console.warn("Silenced error:", _);}
        }
      }

      if (screen.orientation && typeof (screen.orientation as any).lock === "function") {
        try {
          const lockPromise = (screen.orientation as any).lock("landscape");
          if (lockPromise && typeof lockPromise.catch === "function") {
            lockPromise.catch(() => {});
          }
        } catch(_){console.warn("Silenced error:", _);}
      }
    }

    // Retomada central: sem posição explícita, consulta o histórico antes
    // de abrir — hero/busca/favoritos/downloads/detalhes retomam de onde
    // parou (ou apontam o próximo episódio se o salvo concluiu), sem
    // forçar T1E1. Posição explícita é respeitada (0 = reassistir do
    // início, só assim abre do zero) e o recuo de ~5s da retomada fria é
    // aplicado aqui, onde a posição é passada ao player. Nada é gravado
    // nem apagado ao abrir: o progresso salvo só muda quando o player
    // toca de verdade e salva o novo ponto.
    let resolvedSeason = season;
    let resolvedEpisode = episode;
    let resolvedInitialTime = initialTime;
    let resolvedServerKey = serverKey;
    let resolvedMediaType = mediaType;
    let resolvedUrl = url;
    try {
      const pointerEntry = (tmdbId || imdbId)
        ? findHistoryEntry(getPlaybackHistory(), { tmdbId, imdbId }, mediaType)
        : null;
      // Offline: a entrada EXATA do episódio baixado manda na posição
      // (o pointer pode estar em outro episódio — abrir o E1 baixado
      // com pointer no E5 recomeçava do zero e apagava o progresso
      // próprio do E1). getItemPlayback cai p/ o pointer se não há
      // entrada exata; resolveOfflineResumeTarget guarda o S/E.
      const historyEntry = isOfflinePlaybackUrl(url) && tmdbId && mediaType
        ? (getItemPlayback(tmdbId, mediaType, season, episode) || pointerEntry)
        : pointerEntry;
      // Arquivo offline é de um episódio específico: a retomada nunca
      // troca o S/E dele (concluído avançava mantendo o blob anterior).
      const target = isOfflinePlaybackUrl(url)
        ? resolveOfflineResumeTarget(historyEntry, { mediaType, season, episode, initialTime })
        : resolveResumeTarget(historyEntry, {
            mediaType,
            season,
            episode,
            initialTime,
          });
      resolvedSeason = target.season;
      resolvedEpisode = target.episode;
      resolvedInitialTime = target.initialTime;
      if (!resolvedServerKey && target.serverKey) resolvedServerKey = target.serverKey;
      if (!resolvedMediaType && historyEntry) {
        resolvedMediaType = (historyEntry.mediaType || historyEntry.type) === 'series' ? 'series' : 'movie';
      }
      // Série sem S/E e sem histórico: estreia no T1E1 (não é "forçar" —
      // não há progresso; com progresso, o target acima já resolveu).
      if (resolvedMediaType === 'series' && (!resolvedSeason || !resolvedEpisode)) {
        resolvedSeason = resolvedSeason || 1;
        resolvedEpisode = resolvedEpisode || 1;
      }
      // URL /tvshow/<id>/<S>/<E> acompanha o episódio resolvido.
      if (resolvedUrl && resolvedSeason && resolvedEpisode) {
        resolvedUrl = resolvedUrl.replace(
          /(\/tvshow\/[^/]+\/)\d+\/\d+/,
          `$1${resolvedSeason}/${resolvedEpisode}`,
        );
      }
    } catch (err) {
      console.warn("[Resume] Falha ao resolver retomada, abrindo como pedido:", err);
    }

    // Título/episódio-alvo já baixado toca LOCAL (Continuar/Detalhes/
    // busca): offline abre sem rede, online não gasta dados. Blob
    // corrompido/ausente devolve null e segue streaming. Tocar já
    // baixado nunca passa pelo gate Plus; kids só o próprio download
    // (resolveOfflinePlaybackFor confere o dono).
    if (!isOfflinePlaybackUrl(resolvedUrl) && tmdbId && resolvedMediaType) {
      const offline = await resolveOfflinePlaybackFor({
        tmdbId,
        type: resolvedMediaType === 'series' ? 'series' : 'movie',
        season: resolvedSeason,
        episode: resolvedEpisode,
      });
      if (offline) {
        resolvedUrl = offline.url;
        resolvedServerKey = "srv_download"; // cópia baixada, fonte honesta
      }
    }

    // Download em reprodução fica protegido da limpeza automática
    // (expirado/assistido) até fechar/trocar de título: apagar o
    // arquivo nativo no meio derrubava o playback offline.
    setOfflinePlaybackInUse(
      isOfflinePlaybackUrl(resolvedUrl) && tmdbId
        ? downloadIdForPlayback({
            tmdbId,
            type: resolvedMediaType === 'series' ? 'series' : 'movie',
            season: resolvedSeason,
            episode: resolvedEpisode,
          })
        : null,
    );

    // Trocou p/ perfil criança durante a abertura assíncrona (offline/
    // retomada): o gate roda de novo antes de abrir de fato.
    if (kidsLiveRef.current && !kidsCheckedAtStart) {
      if (!(await ensureKidsCanPlay({
        title, mediaType: resolvedMediaType, tmdbId, isAnime,
        season: resolvedSeason, episode: resolvedEpisode,
        isOfflineDownload: isOfflinePlaybackUrl(resolvedUrl),
      }))) {
        setOfflinePlaybackInUse(null);
        return false;
      }
    }

    // Limite de telas simultâneas: acquire ANTES de montar o player,
    // depois de resolver download local. Arquivo baixado/offline é
    // isento (e libera a vaga se a sessão era streaming); trailer nem
    // passa por openPlayer. Sessão já concedida (troca de título da
    // sala, episódio, servidor) só renova — sem autobloqueio. Erro
    // nosso é fail-open; só o 409 mostra o overlay sobre a capa.
    if (isOfflinePlaybackUrl(resolvedUrl)) {
      releasePlaybackLease("vod");
    } else {
      // Candidates em paralelo ao lease: consulta pura, o modal consome
      // a mesma promise — clique não paga lease -> candidates em série.
      const candId = tmdbId || imdbId;
      if (candId) void import("./services/playbackStartup").then(m => m.prefetchPlaybackCandidates({
        id: String(candId),
        type: resolvedMediaType === 'series' ? 'tv' : 'movie',
        season: resolvedSeason || 1,
        episode: resolvedEpisode || 1,
        name: title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '',
        preferred: resolvedServerKey,
      })).catch(() => {});
      const lease = await acquirePlaybackLease("vod", "vod", {
        takeover: leaseOpts?.takeover,
        onRevoked: (active, reason) => handleLeaseRevoked("vod", active, reason),
      });
      if (lease.status === "blocked") {
        setOfflinePlaybackInUse(null);
        screenLimitPendingRef.current = () =>
          openPlayerRef.current?.(
            title, url, mediaType, tmdbId, imdbId, season, episode,
            quality, isCam, initialTime, autoFullscreen, imageUrl,
            backdropUrl, posterUrl, isAnime, serverKey, { takeover: true },
          ) ?? Promise.resolve(false);
        setScreenLimitPrompt({
          variant: "blocked",
          slot: "vod",
          title,
          backdropUrl: backdropUrl || posterUrl || imageUrl,
          active: lease.active,
          reason: lease.reason,
        });
        return false;
      }
    }
    // Mesmo aparelho: abrir o VOD pausa o Live local; cast dos
    // Detalhes na TV + VOD local seriam 2 telas, então encerra.
    if (activeLiveChannelRef.current) pauseLocalPlayback("live");
    if (hasPlaybackLeaseSession("cast")) {
      releasePlaybackLease("cast");
      endCastSessionBestEffort();
    }

    setPlayerModal({
      isOpen: true,
      title,
      url: resolvedUrl || "https://v2.watchplay.shop/movie/tt22084616",
      mediaType: resolvedMediaType,
      tmdbId,
      imdbId,
      season: resolvedSeason,
      episode: resolvedEpisode,
      quality,
      isCam: isCam || checkIsCam(title, quality),
      isAnime,
      initialTime: resolvedInitialTime,
      autoFullscreen,
      imageUrl,
      backdropUrl,
      posterUrl,
      serverKey: resolvedServerKey
    });

    // Registra reprodução para o Top 10 Mais Assistidos dos usuários
    try {
      fetch("/api/track-play", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          type: mediaType || "movie",
          tmdbId,
          imdbId,
          quality,
          playerUrl: url,
          // Arte real do título: sem isto o ranking ganhava foto
          // genérica como capa. Backdrop/poster são do filme/série;
          // imageUrl pode ser still de episódio, vai só como reserva.
          imageUrl,
          backdropUrl,
          posterUrl
        })
      }).catch(err => console.warn("[TrackPlay] Falha ao registrar audiência:", err));
    } catch (err) {
      console.warn("[TrackPlay] Erro ao disparar registro:", err);
    }
    return true;
  }, [ensureKidsCanPlay, handleLeaseRevoked, pauseLocalPlayback, endCastSessionBestEffort]);
  openPlayerRef.current = openPlayer;

  // Overlay do limite de telas: "Assistir aqui" (blocked) reabre com
  // takeover explícito; "Continuar aqui" (revoked) readquire a vaga
  // encerrando o outro aparelho e retoma de onde pausou.
  const handleScreenLimitTakeover = useCallback(async () => {
    const prompt = screenLimitPrompt;
    if (!prompt || screenLimitBusy) return;
    setScreenLimitBusy(true);
    try {
      if (prompt.variant === "blocked") {
        const pending = screenLimitPendingRef.current;
        screenLimitPendingRef.current = null;
        const opened = pending ? await pending() : false;
        if (opened) setScreenLimitPrompt(null);
        return;
      }
      const lease = await acquirePlaybackLease(prompt.slot, prompt.slot, {
        takeover: true,
        onRevoked: (active) => handleLeaseRevoked(prompt.slot, active),
      });
      if (lease.status === "blocked") {
        setScreenLimitPrompt({ ...prompt, active: lease.active, reason: lease.reason });
        return;
      }
      setScreenLimitPrompt(null);
      resumeLocalPlayback(prompt.slot);
    } finally {
      setScreenLimitBusy(false);
    }
  }, [screenLimitPrompt, screenLimitBusy, handleLeaseRevoked, resumeLocalPlayback]);

  // Offline→online dentro do player (drawer/autoplay): acquire novo
  // barrado mostra o mesmo overlay da abertura; "Assistir aqui"
  // toma a vaga e repete a navegação p/ o episódio streaming.
  const handlePlayerLeaseBlocked = useCallback((
    active: ActiveScreenInfo[],
    reason: PlaybackLeaseBlockReason | null,
    retry: () => Promise<void>,
  ) => {
    screenLimitPendingRef.current = async () => {
      const lease = await acquirePlaybackLease("vod", "vod", {
        takeover: true,
        onRevoked: (a, r) => handleLeaseRevoked("vod", a, r),
      });
      if (lease.status === "blocked") return false;
      await retry();
      return true;
    };
    setScreenLimitPrompt({
      variant: "blocked",
      slot: "vod",
      title: playerModalRef.current.title,
      backdropUrl: playerModalRef.current.backdropUrl || playerModalRef.current.posterUrl || playerModalRef.current.imageUrl,
      active,
      reason,
      closePlayerOnDismiss: true,
    });
  }, [handleLeaseRevoked]);

  const handleScreenLimitDismiss = useCallback(() => {
    const prompt = screenLimitPrompt;
    if (!prompt) return;
    screenLimitPendingRef.current = null;
    setScreenLimitPrompt(null);
    if (prompt.variant === "blocked") {
      // Não tocou: limpa a sessão barrada p/ próxima tentativa nascer nova.
      releasePlaybackLease(prompt.slot);
      // Offline->online dentro do player: o modal já trocou de
      // episódio e ficou sem stream; fechar o overlay fecha o modal
      // junto (sem 2ª tela de erro atrás). Takeover não passa aqui.
      if (prompt.closePlayerOnDismiss && prompt.slot === "vod") closePlayerModal();
      return;
    }
    // Revogado e escolheu fechar: encerra o player pausado.
    if (prompt.slot === "vod") closePlayerModal();
    else if (prompt.slot === "live") closeLiveChannel();
  }, [screenLimitPrompt, closePlayerModal, closeLiveChannel]);

  // Watch party por link (?party=CODIGO): depois do login, busca a
  // sala e abre direto no título/episódio/servidor do anfitrião; o
  // modal entra na sala sozinho via initialPartyCode. Sala inválida/
  // expirada ou regras ainda não publicadas: limpa o parâmetro e o
  // app segue solo, sem bloquear nada.
  const partyLinkConsumedRef = useRef(false);
  useEffect(() => {
    if (!currentUser || partyLinkConsumedRef.current) return;
    if (!new URLSearchParams(window.location.search).get("party")) return;
    partyLinkConsumedRef.current = true;
    const stripParam = () => {
      try {
        const url = new URL(window.location.href);
        url.searchParams.delete("party");
        window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      } catch { /* URL estranha: parâmetro fica, consumo já marcado */ }
    };
    void (async () => {
      try {
        const [{ fetchWatchRoom }, { parsePartyCodeFromSearch, extrapolatedPosition }] = await Promise.all([
          import("./services/watchParty"),
          import("./services/watchPartyLogic"),
        ]);
        const code = parsePartyCodeFromSearch(window.location.search);
        if (!code) return;
        const room = await fetchWatchRoom(code);
        stripParam();
        // Gate kids central dentro do openPlayer: título do anfitrião
        // fora do perfil criança NÃO abre e NÃO entra na sala (aviso
        // do gate explica). Só com abertura aceita o código entra.
        const opened = await openPlayer(
          room.media.title,
          undefined,
          room.media.mediaType,
          room.media.tmdbId,
          room.media.imdbId,
          room.state.season,
          room.state.episode,
          undefined,
          undefined,
          extrapolatedPosition(room.state, Date.now(), Date.now()),
          false,
          room.media.imageUrl,
          room.media.backdropUrl,
          room.media.posterUrl,
          room.media.isAnime,
          room.state.serverKey || undefined,
        );
        if (opened) {
          setPlayerModal((prev) => (prev.isOpen ? { ...prev, partyCode: code } : prev));
        }
      } catch {
        stripParam();
      }
    })();
  }, [currentUser, openPlayer]);

  // Deep link do QR de cast (?cast=1&type=... — item 7): a TV abre o
  // link, loga e cai no CONTEÚDO, não na home. Consumo só após login
  // e sempre pelos gates centrais (openPlayer: kids/plano/telas;
  // openLiveChannel: kids/plano/telas) — nunca autoplay sem gate.
  const castLinkConsumedRef = useRef(false);
  useEffect(() => {
    if ((!currentUser && !isDevEnvironment) || castLinkConsumedRef.current) return;
    if (new URLSearchParams(window.location.search).get("cast") !== "1") return;
    castLinkConsumedRef.current = true;
    const stripParams = () => {
      try {
        const url = new URL(window.location.href);
        for (const key of ["cast", "type", "tmdb", "season", "episode", "channel", "title"]) {
          url.searchParams.delete(key);
        }
        window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      } catch { /* consumo já marcado */ }
    };
    void (async () => {
      try {
        const { parseCastDeepLink } = await import("./services/webCastSdk");
        const link = parseCastDeepLink(window.location.search);
        if (!link) return;
        if (link.kind === "live") {
          const catalogue = await fetchLiveCatalogue().catch(() => [] as LiveChannel[]);
          const normalize = (value: string) => value.trim().toLowerCase();
          const channel = catalogue.find((c) => c.id === link.liveChannelId)
            || (link.title
              ? catalogue.find((c) => normalize(c.name) === normalize(link.title as string))
              : undefined);
          stripParams();
          if (channel) {
            const official = { ...channel, isOfficial: true, officialServers: channel.servers };
            const accepted = openLiveChannel(official, catalogue.map((c) => ({ ...c, isOfficial: true, officialServers: c.servers })));
            if (!accepted) navigateTo({ type: 'live-tv' });
          } else {
            navigateTo({ type: 'live-tv' });
          }
          return;
        }
        const mediaType = link.kind === "series" ? "series" : "movie";
        const catalogItem = getAllCatalogItems().find((item) =>
          Number(item.tmdbId || item.id) === link.tmdbId && item.type === mediaType);
        let title = link.title || catalogItem?.title || "";
        let posterUrl = catalogItem?.posterUrl || catalogItem?.imageUrl;
        let backdropUrl = catalogItem?.backdropUrl;
        if (!title && link.tmdbId) {
          const details: any = await getDetails(link.tmdbId, mediaType === "series" ? "tv" : "movie")
            .catch(() => null);
          title = details?.title || details?.name || "";
          posterUrl = posterUrl || formatImageUrl(details?.poster_path, "w500");
          backdropUrl = backdropUrl || formatImageUrl(details?.backdrop_path, "w1280");
        }
        stripParams();
        if (!title || !link.tmdbId) {
          if (link.tmdbId) navigateToDetails(link.tmdbId, catalogItem);
          return;
        }
        await openPlayer(
          title,
          mediaType === "series"
            ? `https://v1.watchplay.shop/tvshow/${link.tmdbId}/${link.season || 1}/${link.episode || 1}`
            : `https://v1.watchplay.shop/movie/${link.tmdbId}`,
          mediaType,
          link.tmdbId,
          (catalogItem as any)?.imdbId,
          link.season,
          link.episode,
          undefined,
          undefined,
          undefined,
          false,
          posterUrl,
          backdropUrl,
          posterUrl,
          Boolean((catalogItem as any)?.isAnime),
          undefined,
        );
      } catch {
        stripParams();
      }
    })();
  }, [currentUser, isDevEnvironment, openPlayer, openLiveChannel, navigateTo, navigateToDetails]);

  if (!isAuthInitialized) {
    return (
      <div className="bg-[#0a0a0a] min-h-screen flex items-center justify-center">
        <Loader2 className="w-10 h-10 text-orange-500 animate-spin" />
      </div>
    );
  }

  // TELA DE BLOQUEIO INICIAL (FORÇA O LOGIN ANTES DO CATÁLOGO)
  // No Google AI Studio (desenvolvimento/testes), desabilita para permitir testes diretos de funções
  // Na versão de deploy (produção), a tela de login permanece 100% ativa e obrigatória,
  // EXCETO para telas públicas como a Política de Privacidade (obrigatória para o Google Play) e Admin
  if (!currentUser && !offlineLocalMode && viewState.type !== 'admin' && viewState.type !== 'privacy' && !isDevEnvironment) {
    return (
      <div className="bg-[#0a0a0a] min-h-screen relative overflow-hidden flex flex-col">
        <React.Suspense fallback={null}><AppUpdateBanner /></React.Suspense>
        {/* Background Cinematográfico Desfocado */}
        <div className="absolute inset-0 z-0">
          <img 
            src="https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=1920&q=80" 
            className="w-full h-full object-cover opacity-20" 
            alt="Background" 
          />
          <div className="absolute inset-0 bg-gradient-to-t from-black via-black/80 to-transparent"></div>
        </div>

        {/* Top Branding (Visível apenas na tela de bloqueio) */}
        <div className="relative z-10 w-full px-8 pb-6 pt-[calc(var(--pi-safe-top)+1.5rem)] flex justify-between items-center">
          <div className="font-black text-2xl tracking-tighter flex items-center select-none">
            <span className="text-white">Play</span>
            <span className="text-orange-500 ml-1">Infinity</span>
          </div>
        </div>

        {/* Modal Fixado */}
        <div className="relative z-10 flex-1 w-full h-full">
           <React.Suspense fallback={null}>
             <AuthModal isOpen={true} onClose={() => {}} isDismissible={false} />
           </React.Suspense>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-[#0a0a0a] min-h-screen text-white font-sans flex flex-col lg:pb-0 w-full max-w-[100vw] overflow-x-hidden relative">
      <React.Suspense fallback={null}><AppUpdateBanner /></React.Suspense>
      {/* HEADER DESKTOP */}
      {viewState.type !== 'admin' && viewState.type !== 'privacy' && !hqReaderOpen && (
        <header className="hidden lg:flex fixed top-4 lg:top-6 left-1/2 -translate-x-1/2 w-[96%] max-w-7xl items-center justify-between gap-2 xl:gap-4 px-3.5 xl:px-5 2xl:px-6 py-2 lg:py-2.5 bg-[#0a0a0a]/60 backdrop-blur-2xl border border-white/10 rounded-full z-50 shadow-[0_10px_40px_-10px_rgba(0,0,0,0.8)]">
        <div 
          tabIndex={-1}
          data-no-tv-focus="true"
          className="font-black text-lg lg:text-xl xl:text-2xl tracking-tighter flex items-center shrink-0 ml-1 cursor-pointer select-none outline-none"
          onClick={() => navigateTo({ type: 'home' })}
        >
          <span className="text-white">Play</span><span className="text-orange-500 ml-1">Infinity</span>
        </div>

        <nav className="flex items-center gap-0.5 xl:gap-1 bg-black/40 p-1 rounded-full border border-white/5 shrink-0">
          <DesktopNavButton
            onClick={() => navigateTo({ type: 'home' })}
            isActive={viewState.type === 'home' || viewState.type === 'provider'}
            className={`px-2 xl:px-3 2xl:px-4 py-1.5 xl:py-2 rounded-full text-xs xl:text-sm font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none cursor-pointer ${viewState.type === 'home' || viewState.type === 'provider' ? 'bg-orange-600/20 text-orange-500 shadow-[inset_0_1px_rgba(255,255,255,0.1)]' : 'hover:bg-white/10 text-neutral-300 hover:text-white'}`}
          >
            Início
          </DesktopNavButton>
          <DesktopNavButton
            onClick={() => navigateTo({ type: 'movies' })}
            isActive={viewState.type === 'movies'}
            className={`px-2 xl:px-3 2xl:px-4 py-1.5 xl:py-2 rounded-full text-xs xl:text-sm font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none cursor-pointer ${viewState.type === 'movies' ? 'bg-orange-600/20 text-orange-500 shadow-[inset_0_1px_rgba(255,255,255,0.1)]' : 'hover:bg-white/10 text-neutral-300 hover:text-white'}`}
          >
            Filmes
          </DesktopNavButton>
          <DesktopNavButton
            onClick={() => navigateTo({ type: 'series' })}
            isActive={viewState.type === 'series'}
            className={`px-2 xl:px-3 2xl:px-4 py-1.5 xl:py-2 rounded-full text-xs xl:text-sm font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none cursor-pointer ${viewState.type === 'series' ? 'bg-orange-600/20 text-orange-500 shadow-[inset_0_1px_rgba(255,255,255,0.1)]' : 'hover:bg-white/10 text-neutral-300 hover:text-white'}`}
          >
            Séries
          </DesktopNavButton>
          <DesktopNavButton
            onClick={() => navigateTo({ type: 'live-tv' })}
            isActive={viewState.type === 'live-tv'}
            contentClassName="gap-1.5"
            className={`px-2 xl:px-3 2xl:px-4 py-1.5 xl:py-2 rounded-full text-xs xl:text-sm font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none flex items-center cursor-pointer ${viewState.type === 'live-tv' ? 'bg-orange-600/20 text-orange-500 shadow-[inset_0_1px_rgba(255,255,255,0.1)]' : 'hover:bg-white/10 text-neutral-300 hover:text-white'}`}
          >
            <span className="w-1.5 h-1.5 xl:w-2 xl:h-2 rounded-full bg-red-500 animate-pulse"></span>
            <span className="whitespace-nowrap">TV Ao Vivo</span>
          </DesktopNavButton>
          {activeProfile.kind !== 'kids' && (
          <DesktopNavButton
            onClick={() => navigateTo({ type: 'comics' })}
            isActive={viewState.type === 'comics'}
            contentClassName="gap-1 xl:gap-1.5"
            className={`px-2 xl:px-3 2xl:px-4 py-1.5 xl:py-2 rounded-full text-xs xl:text-sm font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none flex items-center cursor-pointer ${viewState.type === 'comics' ? 'bg-purple-600/20 text-purple-300 border border-purple-500/30 shadow-[inset_0_1px_rgba(255,255,255,0.1)]' : 'hover:bg-white/10 text-neutral-300 hover:text-white'}`}
          >
            <BookOpen className="w-3 h-3 xl:w-3.5 xl:h-3.5 text-purple-300" />
            <span className="whitespace-nowrap">Quadrinhos</span>
          </DesktopNavButton>
          )}
          <DesktopNavButton
            onClick={() => navigateTo({ type: 'downloads' })}
            isActive={viewState.type === 'downloads'}
            contentClassName="gap-1 xl:gap-1.5"
            className={`px-2 xl:px-3 2xl:px-4 py-1.5 xl:py-2 rounded-full text-xs xl:text-sm font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none flex items-center cursor-pointer ${viewState.type === 'downloads' ? 'bg-blue-600/20 text-blue-400 border border-blue-500/30 shadow-[inset_0_1px_rgba(255,255,255,0.1)]' : 'hover:bg-white/10 text-neutral-300 hover:text-white'}`}
          >
            <ArrowDownToLine className="w-3 h-3 xl:w-3.5 xl:h-3.5 text-blue-400" />
            <span className="whitespace-nowrap">Downloads</span>
          </DesktopNavButton>
          <DesktopNavButton
            onClick={() => navigateTo({ type: 'calendar' })}
            isActive={viewState.type === 'calendar'}
            contentClassName="gap-1 xl:gap-1.5"
            className={`px-2 xl:px-3 2xl:px-4 py-1.5 xl:py-2 rounded-full text-xs xl:text-sm font-medium transition-[background-color,color,box-shadow] motion-reduce:transition-none flex items-center cursor-pointer ${viewState.type === 'calendar' ? 'bg-orange-600/20 text-orange-500 shadow-[inset_0_1px_rgba(255,255,255,0.1)]' : 'hover:bg-white/10 text-neutral-300 hover:text-white'}`}
          >
            <CalendarDays className="w-3 h-3 xl:w-3.5 xl:h-3.5" />
            <span className="whitespace-nowrap">Calendário</span>
          </DesktopNavButton>
        </nav>

        <div className="flex items-center gap-1.5 xl:gap-2 2xl:gap-2.5 shrink-0">
          <button 
            onClick={() => navigateTo({ type: 'search' })}
            className={`transition-colors p-2 xl:p-2.5 rounded-full border cursor-pointer ${viewState.type === 'search' ? 'bg-orange-600/20 text-orange-500 border-orange-500/50' : 'text-neutral-300 hover:text-white bg-white/5 hover:bg-white/10 border-white/10'}`}
            title="Buscar"
          >
            <Search className="w-3.5 h-3.5 xl:w-4 xl:h-4" />
          </button>

          {/* BUSCA POR VOZ (home/header): fala o título → busca disparada */}
          {isVoiceSearchSupported && viewState.type !== 'search' && (
            <button
              onClick={toggleVoiceSearch}
              className={`relative transition-colors p-2 xl:p-2.5 rounded-full border cursor-pointer ${isVoiceSearchListening ? 'bg-gradient-to-r from-red-600 to-orange-600 text-white border-red-500/60 shadow-[0_0_15px_rgba(239,68,68,0.7)]' : 'text-neutral-300 hover:text-orange-400 bg-white/5 hover:bg-orange-500/10 border-white/10'}`}
              title={isVoiceSearchListening ? "Parar de ouvir" : "Buscar por voz"}
              aria-label={isVoiceSearchListening ? "Parar de ouvir" : "Buscar por voz"}
            >
              {isVoiceSearchListening && (
                <span className="absolute inset-0 rounded-full bg-red-500/40 animate-ping pointer-events-none" />
              )}
              <Mic className={`w-3.5 h-3.5 xl:w-4 xl:h-4 relative z-10 ${isVoiceSearchListening ? 'animate-pulse' : ''}`} />
            </button>
          )}

          {/* BOTÃO DE NOTIFICAÇÕES (DESKTOP) */}
          <button 
            onClick={() => {
              setNotificationModalOpen(true);
              const favIds = getFavoriteIds();
              // Só marca o que o perfil atual VÊ (kids não marca
              // episódio escondido dele como lido).
              const notifs = getVisibleEpisodeNotifications(favIds);
              markAllNotificationsAsRead(notifs.map(n => n.id));
              setUnreadNotificationsCount(0);
            }}
            className="relative transition-colors p-2 xl:p-2.5 rounded-full border cursor-pointer text-neutral-300 hover:text-white bg-white/5 hover:bg-white/10 border-white/10 hover:border-orange-500/40"
            title="Notificações de Episódios"
          >
            <Bell key={unreadNotificationsCount} className={`w-3.5 h-3.5 xl:w-4 xl:h-4 ${unreadNotificationsCount > 0 ? 'pi-site-bell-swing' : ''}`} />
            {unreadNotificationsCount > 0 && (
              <span key={`badge-${unreadNotificationsCount}`} className="pi-site-badge-pop absolute -top-1 -right-1 flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-orange-600 text-[10px] font-black text-white shadow-lg">
                {unreadNotificationsCount > 9 ? '9+' : unreadNotificationsCount}
              </span>
            )}
          </button>

          {/* TROCA RÁPIDA DE PERFIL (adulto/criança) */}
          <button
            onClick={() => setProfileSwitcherOpen(true)}
            className="relative transition-colors p-2 xl:p-2.5 rounded-full border cursor-pointer text-neutral-300 hover:text-white bg-white/5 hover:bg-white/10 border-white/10 hover:border-orange-500/40"
            title={`Perfil: ${activeProfile.name} — trocar`}
            aria-label={`Trocar de perfil (atual: ${activeProfile.name})`}
          >
            <Users className="w-3.5 h-3.5 xl:w-4 xl:h-4" />
          </button>

          <button
            tabIndex={0}
            role="button"
            onClick={handleToggleProfile}
            className={`w-8 h-8 xl:w-9 xl:h-9 2xl:w-10 2xl:h-10 rounded-full bg-gradient-to-tr ${profileAvatarGradient(activeProfile.avatar)} border-[2px] flex items-center justify-center font-bold text-xs xl:text-sm cursor-pointer motion-safe:[@media(hover:hover)]:hover:scale-105 transition-[transform,border-color,box-shadow] motion-reduce:transition-none outline-none overflow-hidden shrink-0 ${viewState.type === 'profile' || viewState.type === 'favorites' ? 'border-orange-500 shadow-[0_0_20px_rgba(234,88,12,0.8)]' : 'border-[#0a0a0a] shadow-[0_0_15px_rgba(234,88,12,0.4)]'}`}
            title={viewState.type === 'profile' || viewState.type === 'favorites' ? 'Fechar Perfil' : 'Meu Perfil'}
          >
            {activeProfile.id === DEFAULT_PROFILE_ID && currentUser?.photoURL ? (
              <img src={currentUser.photoURL} alt="Avatar" className="w-full h-full object-cover" />
            ) : (
              userInitial
            )}
          </button>
        </div>
      </header>
      )}

      {/* MOBILE BRANDING ON TOP */}
      {viewState.type !== 'admin' && viewState.type !== 'privacy' && !hqReaderOpen && (
      <div className="lg:hidden absolute top-0 left-0 w-full flex justify-between items-center px-2 min-[380px]:px-4 pb-7 pt-[calc(var(--pi-safe-top)+0.75rem)] z-50 pointer-events-none max-w-full bg-gradient-to-b from-black/60 via-black/25 to-transparent">
        <div 
          tabIndex={-1}
          data-no-tv-focus="true"
          className="font-black text-base min-[380px]:text-xl tracking-tighter flex items-center drop-shadow-md cursor-pointer pointer-events-auto shrink-0 select-none bg-transparent border-0 p-0 outline-none"
          onClick={() => navigateTo({ type: 'home' })}
        >
          <span className="text-white">Play</span><span className="text-orange-500 ml-1">Infinity</span>
        </div>
        
        {/* AÇÕES NO CANTO SUPERIOR DIREITO (MOBILE) */}
        <div className="pointer-events-auto shrink-0 flex items-center gap-1 min-[380px]:gap-1.5 sm:gap-2">
          {/* BOTÃO DE AGENDA (MOBILE, fora do Kids: no Kids a Agenda fica no
              bottom nav, então aqui duplicaria; Quadrinhos tomou o bottom) */}
          {activeProfile.kind !== 'kids' && (
          <button
            tabIndex={0}
            onClick={() => navigateTo({ type: 'calendar' })}
            className={`p-1.5 min-[380px]:p-2 rounded-full border motion-safe:active:scale-95 transition-[background-color,color,transform] motion-reduce:transition-none shadow-md cursor-pointer ${
              viewState.type === 'calendar'
                ? 'bg-orange-600/30 text-orange-400 border-orange-500/50 shadow-[0_0_12px_rgba(234,88,12,0.5)]'
                : 'bg-[#161616]/90 backdrop-blur-md border-white/10 text-neutral-300 hover:text-white'
            }`}
            title="Agenda"
            aria-label="Agenda"
          >
            <CalendarDays className="w-3.5 h-3.5 min-[380px]:w-4 min-[380px]:h-4 text-orange-400" />
          </button>
          )}

          {/* BOTÃO DE DOWNLOADS (MOBILE) */}
          <button 
            tabIndex={0}
            onClick={() => navigateTo({ type: 'downloads' })}
            className={`p-1.5 min-[380px]:p-2 rounded-full border motion-safe:active:scale-95 transition-[background-color,color,transform] motion-reduce:transition-none shadow-md cursor-pointer ${
              viewState.type === 'downloads'
                ? 'bg-blue-600/30 text-blue-400 border-blue-500/50 shadow-[0_0_12px_rgba(59,130,246,0.5)]'
                : 'bg-[#161616]/90 backdrop-blur-md border-white/10 text-neutral-300 hover:text-white'
            }`}
            title="Central de Downloads"
          >
            <ArrowDownToLine className="w-3.5 h-3.5 min-[380px]:w-4 min-[380px]:h-4 text-blue-400" />
          </button>

          {/* BUSCA POR VOZ (MOBILE): mesmo motor do desktop; na página de
              busca o mic próprio do campo assume, sem duplicar captura */}
          {isVoiceSearchSupported && viewState.type !== 'search' && (
          <button
            tabIndex={0}
            onClick={toggleVoiceSearch}
            className={`relative p-1.5 min-[380px]:p-2 rounded-full border motion-safe:active:scale-95 transition-[background-color,color,transform] motion-reduce:transition-none shadow-md cursor-pointer ${
              isVoiceSearchListening
                ? 'bg-gradient-to-r from-red-600 to-orange-600 text-white border-red-500/60 shadow-[0_0_15px_rgba(239,68,68,0.7)]'
                : 'bg-[#161616]/90 backdrop-blur-md border-white/10 text-neutral-300 hover:text-orange-400'
            }`}
            title={isVoiceSearchListening ? "Parar de ouvir" : "Buscar por voz"}
            aria-label={isVoiceSearchListening ? "Parar de ouvir" : "Buscar por voz"}
          >
            {isVoiceSearchListening && (
              <span className="absolute inset-0 rounded-full bg-red-500/40 animate-ping pointer-events-none" />
            )}
            <Mic className={`w-3.5 h-3.5 min-[380px]:w-4 min-[380px]:h-4 relative z-10 ${isVoiceSearchListening ? 'animate-pulse' : ''}`} />
          </button>
          )}

          {/* BOTÃO DE NOTIFICAÇÕES (MOBILE) */}
          <button 
            tabIndex={0}
            onClick={() => {
              setNotificationModalOpen(true);
              const favIds = getFavoriteIds();
              // Só marca o que o perfil atual VÊ (kids não marca
              // episódio escondido dele como lido).
              const notifs = getVisibleEpisodeNotifications(favIds);
              markAllNotificationsAsRead(notifs.map(n => n.id));
              setUnreadNotificationsCount(0);
            }}
            className="relative p-1.5 min-[380px]:p-2 rounded-full bg-[#161616]/90 backdrop-blur-md border border-white/10 text-neutral-300 hover:text-white motion-safe:active:scale-95 transition-[background-color,color,transform] motion-reduce:transition-none shadow-md cursor-pointer"
            title="Notificações de Episódios"
          >
            <Bell key={unreadNotificationsCount} className={`w-3.5 h-3.5 min-[380px]:w-4 min-[380px]:h-4 ${unreadNotificationsCount > 0 ? 'pi-site-bell-swing' : ''}`} />
            {unreadNotificationsCount > 0 && (
              <span key={`badge-${unreadNotificationsCount}`} className="pi-site-badge-pop absolute -top-1 -right-1 flex h-4 min-w-[16px] px-1 items-center justify-center rounded-full bg-orange-600 text-[10px] font-black text-white shadow-lg">
                {unreadNotificationsCount > 9 ? '9+' : unreadNotificationsCount}
              </span>
            )}
          </button>

          {/* TROCA RÁPIDA DE PERFIL (MOBILE) */}
          <button
            tabIndex={0}
            onClick={() => setProfileSwitcherOpen(true)}
            className="p-1.5 min-[380px]:p-2 rounded-full bg-[#161616]/90 backdrop-blur-md border border-white/10 text-neutral-300 hover:text-white motion-safe:active:scale-95 transition-[background-color,color,transform] motion-reduce:transition-none shadow-md cursor-pointer"
            title={`Perfil: ${activeProfile.name} — trocar`}
            aria-label={`Trocar de perfil (atual: ${activeProfile.name})`}
          >
            <Users className="w-3.5 h-3.5 min-[380px]:w-4 min-[380px]:h-4" />
          </button>

          <button
            tabIndex={0}
            role="button"
            onClick={handleToggleProfile}
            className={`w-8 h-8 min-[380px]:w-9 min-[380px]:h-9 rounded-full bg-gradient-to-tr ${profileAvatarGradient(activeProfile.avatar)} border-[2px] flex items-center justify-center font-bold text-xs shadow-lg cursor-pointer transition-[transform,border-color,box-shadow] motion-reduce:transition-none motion-safe:active:scale-95 outline-none overflow-hidden ${
              viewState.type === 'profile' || viewState.type === 'favorites' 
                ? 'border-white ring-2 ring-orange-500 shadow-[0_0_15px_rgba(234,88,12,0.8)] scale-105' 
                : 'border-white/20 hover:border-orange-500'
            }`}
            title={viewState.type === 'profile' || viewState.type === 'favorites' ? 'Fechar Perfil' : 'Meu Perfil'}
          >
            {activeProfile.id === DEFAULT_PROFILE_ID && currentUser?.photoURL ? (
              <img src={currentUser.photoURL} alt="Avatar" className="w-full h-full object-cover" />
            ) : (
              userInitial
            )}
          </button>
        </div>
      </div>
      )}

      {/* AVISO DA BUSCA POR VOZ (desktop + mobile): fora dos headers,
          senão o header desktop escondido engolia o aviso no celular */}
      {viewState.type !== 'admin' && viewState.type !== 'privacy' && (
        <>
        {isVoiceSearchListening && (
          <div className="pi-site-content-in fixed top-[calc(var(--pi-safe-top)+4.5rem)] lg:top-20 left-1/2 max-w-[calc(100vw-2rem)] -translate-x-1/2 z-[120] flex items-center gap-2.5 px-4 py-2.5 rounded-full bg-black/90 border border-orange-500/50 shadow-2xl text-white text-xs sm:text-sm pointer-events-none">
            <span className="relative flex items-center justify-center w-6 h-6 rounded-full bg-orange-600/20 text-orange-500 shrink-0">
              <span className="absolute inset-0 rounded-full bg-orange-500/30 animate-ping" />
              <Mic className="w-3.5 h-3.5 relative z-10 animate-pulse" />
            </span>
            <span className="font-semibold">Ouvindo…</span>
            <span className="text-neutral-400 truncate max-w-[50vw]">
              {voiceSearchInterim ? `"${voiceSearchInterim}"` : 'Fale o filme, série ou canal'}
            </span>
          </div>
        )}
        {voiceSearchError && !isVoiceSearchListening && (
          <div className="pi-site-content-in fixed top-[calc(var(--pi-safe-top)+4.5rem)] lg:top-20 left-1/2 max-w-[calc(100vw-2rem)] -translate-x-1/2 z-[120] flex items-center gap-2 px-4 py-2.5 rounded-full bg-red-950/90 border border-red-500/50 shadow-2xl text-red-200 text-xs sm:text-sm">
            <MicOff className="w-4 h-4 text-red-400 shrink-0" />
            <span className="truncate max-w-[70vw]">{voiceSearchError}</span>
            <button onClick={clearVoiceSearchError} className="p-0.5 hover:text-white shrink-0 cursor-pointer" title="Fechar aviso">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}
        </>
      )}

      <div className="app-bg-scene flex-1 flex flex-col w-full">
      <React.Suspense fallback={<PageLoading view={viewState.type} />}>
        {viewState.type === 'details' && viewState.id ? (
        <DetailsPage 
          key={`details-${viewState.itemData?.type || 'unknown'}-${viewState.id}`}
          itemId={Number(viewState.id)} 
          initialItem={viewState.itemData}
          onBack={handleBack} 
          onItemClick={navigateToDetails}
          onPlay={openPlayer}
          onNavigateToCalendar={handleNavigateToCalendar}
          onRequirePlan={() => openPaywallRef.current()}
        />
      ) : viewState.type === 'provider' && viewState.id ? (
        <ProviderPage provider={viewState.id} onBack={handleBack} onItemClick={navigateToDetails} onPlay={openPlayer} />
      ) : viewState.type === 'movies' || viewState.type === 'series' ? (
        <GlobalCatalogPage type={viewState.type} onItemClick={navigateToDetails} onPlay={openPlayer} />
      ) : viewState.type === 'live-tv' ? (
        
          <LiveTvPage
            onBack={handleBack}
            activeChannel={activeLiveChannel}
            onPlayChannel={openLiveChannel}
            onCloseActiveChannel={closeLiveChannel}
            pendingEditChannelId={pendingLiveEditChannelId}
            onPendingEditHandled={handlePendingLiveEditHandled}
          />
        
      ) : viewState.type === 'calendar' ? (
        
          <ReleaseCalendarPage onItemClick={navigateToDetails} onPlay={openPlayer} onNavigateToSeries={handleNavigateToSeries} />
        
      ) : viewState.type === 'search' ? (
        <GlobalSearchPage onItemClick={navigateToDetails} onPlay={openPlayer} initialQuery={voiceSearch.query} initialQueryNonce={voiceSearch.nonce} />
      ) : viewState.type === 'profile' ? (
        <UserProfilePage onNavigate={handleNavigateByType} onItemClick={navigateToDetails} onPlay={openPlayer} />
      ) : viewState.type === 'favorites' ? (
        <FavoritesPage onBack={handleBack} onItemClick={navigateToDetails} onPlay={openPlayer} onNavigateToCalendar={handleNavigateToCalendar} />
      ) : viewState.type === 'downloads' ? (
        <DownloadsPage onItemClick={navigateToDetails} onPlay={openPlayer} onNavigate={handleNavigateByType} />
      ) : viewState.type === 'comics' && activeProfile.kind !== 'kids' ? (
        <ComicsPage
          key={`comics-${activeProfile.id}`}
          profileId={activeProfile.id}
          isKids={activeProfile.kind === 'kids'}
          onBack={handleBack}
          onReaderOpenChange={setHqReaderOpen}
        />
      ) : viewState.type === 'sagas' ? (
        <SagasPage onItemClick={navigateToDetails} onPlay={openPlayer} />
      ) : viewState.type === 'privacy' ? (
        <PrivacyPolicyPage />
      ) : viewState.type === 'admin' ? (
        
          <AdminPage onBack={handleAdminBack} />
        
      ) : (
        <HomePage 
          onProviderSelect={handleProviderSelect} 
          onItemClick={navigateToDetails} 
          onPlay={openPlayer} 
          onNavigateToLiveTv={handleNavigateToLiveTv}
          onNavigateToSagas={handleNavigateToSagas}
          isOverlayActive={isPlayerOverlayActive}
        />
      )}
      </React.Suspense>
      </div>

      {/* Footer Area */}
      {viewState.type !== 'admin' && viewState.type !== 'downloads' && viewState.type !== 'privacy' && (
      <footer className="pt-16 pb-24 lg:pb-10 flex flex-col items-center text-center opacity-80 border-t border-neutral-900 mt-12 bg-[#0a0a0a] relative z-20">
        <div className="font-black text-4xl tracking-tighter flex items-center mb-6">
          <span className="text-white">Play</span><span className="text-orange-500 ml-1">Infinity</span>
        </div>
        
        <p className="text-neutral-500 text-sm max-w-md mx-auto mb-8 px-4">
          Filmes, séries e animes online grátis — atualizados todos os dias, em dublado e legendado.
        </p>

        <div className="flex flex-wrap justify-center gap-3 mb-10">
          {[
            { label: "Início", type: "home" },
            { label: "Filmes", type: "movies" },
            { label: "Séries", type: "series" },
            { label: "Sagas", type: "sagas" },
            { label: "TV Ao Vivo", type: "live-tv" },
            ...(activeProfile.kind !== 'kids' ? [{ label: "Quadrinhos", type: "comics" }] : []),
            { label: "Favoritos", type: "favorites" },
            { label: "Downloads", type: "downloads" },
            { label: "Calendário", type: "calendar" },
            { label: "Buscar", type: "search" }
          ].map(btn => (
             <button 
               key={btn.label} 
               onClick={() => navigateTo({ type: btn.type as any })}
               className="bg-neutral-900 hover:bg-neutral-800 text-neutral-300 px-5 py-2.5 rounded-full text-sm font-medium transition-colors border border-neutral-800 cursor-pointer"
             >
               {btn.label}
             </button>
          ))}
        </div>

        {/* AVISO LEGAL & COMPLIANCE DMCA */}
        <div className="w-full max-w-4xl mx-auto px-4 mt-2">
          <div className="bg-[#121212] border border-neutral-800/80 rounded-2xl p-5 sm:p-7 text-center shadow-xl">
            <div className="flex flex-col items-center justify-center mb-4 border-b border-neutral-800/80 pb-3">
              <ShieldCheck className="w-6 h-6 text-orange-500 mb-2" />
              <h3 className="text-orange-500 font-bold text-sm tracking-wide uppercase text-center max-w-xl">
                Aviso Legal & Termos de Isenção de Responsabilidade
              </h3>
              <span className="block text-xs text-orange-400/90 font-semibold mt-1 normal-case tracking-normal text-center">
                (DMCA Compliance)
              </span>
            </div>

            <div className="text-neutral-400 text-xs sm:text-[13px] leading-relaxed space-y-3 font-normal text-center">
              <p className="max-w-3xl mx-auto">
                O <strong className="text-neutral-200">Play Infinity</strong> funciona de maneira 100% equivalente a mecanismos de busca da internet (tais como Google, Bing ou DuckDuckGo). Nós <strong className="text-neutral-200">NÃO hospedamos, NÃO transmitimos, NÃO realizamos upload e NÃO armazenamos</strong> nenhum arquivo de vídeo, filme, série, transmissão de TV, áudio ou qualquer mídia protegida por direitos autorais em servidores próprios.
              </p>
              
              <p className="max-w-3xl mx-auto">
                Todo e qualquer conteúdo audiovisual apresentado, reproduzido ou referenciado nesta aplicação é disponibilizado, gerido e hospedado exclusivamente por provedores e servidores terceiros, publicamente acessíveis na rede mundial de computadores, de forma totalmente independente e fora do nosso alcance ou controle técnico.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1.5 pb-1 max-w-3xl mx-auto">
                <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-3 text-center">
                  <div className="flex items-center justify-center gap-2 text-neutral-200 font-semibold text-xs mb-1">
                    <FileText className="w-4 h-4 text-orange-400" />
                    <span>Mera Indexação Pública</span>
                  </div>
                  <p className="text-[11px] text-neutral-400 leading-normal">
                    Nossa plataforma opera exclusivamente como um agregador e indexador de metadados e links públicos disponibilizados pela própria web aberta.
                  </p>
                </div>

                <div className="bg-neutral-900/90 border border-neutral-800 rounded-xl p-3 text-center">
                  <div className="flex items-center justify-center gap-2 text-neutral-200 font-semibold text-xs mb-1">
                    <ShieldCheck className="w-4 h-4 text-orange-400" />
                    <span>Conformidade com a DMCA</span>
                  </div>
                  <p className="text-[11px] text-neutral-400 leading-normal">
                    Respeitamos integralmente os direitos de propriedade intelectual e atuamos de boa-fé em estrita conformidade com a legislação de direitos autorais.
                  </p>
                </div>
              </div>

              <p className="text-neutral-500 text-[11px] leading-relaxed pt-1 max-w-3xl mx-auto">
                Se você é detentor dos direitos autorais de qualquer obra ou representante legal e identifica alguma irregularidade, solicitamos que entre em contato diretamente com o serviço de hospedagem terceiro responsável pela guarda física do arquivo em questão para a sua efetiva remoção da rede. Para solicitações de desindexação de metadados em nosso catálogo, consulte os canais oficiais de contato.
              </p>
            </div>
          </div>
        </div>
      </footer>
      )}

      {/* MOBILE BOTTOM NAVIGATION (iOS FROSTED GLASS DOCK) */}
      {viewState.type !== 'admin' && viewState.type !== 'privacy' && !hqReaderOpen && (
      <div className="lg:hidden fixed bottom-[calc(var(--pi-safe-bottom)+0.75rem)] sm:bottom-[calc(var(--pi-safe-bottom)+1.5rem)] left-1/2 -translate-x-1/2 w-[94%] max-w-sm sm:max-w-md z-50 pointer-events-none">
        <nav className="relative bg-black/40 backdrop-blur-2xl backdrop-saturate-150 border border-white/15 rounded-full px-2 py-1.5 flex items-center justify-around shadow-[0_12px_36px_rgba(0,0,0,0.5),inset_0_1px_1px_rgba(255,255,255,0.2)] pointer-events-auto">
          <div className="flex items-center justify-between w-full">
            <NavItem onClick={() => navigateTo({ type: 'home' })} icon={<Home />} label="Início" isActive={viewState.type === 'home' || viewState.type === 'provider'} />
            <NavItem onClick={() => navigateTo({ type: 'movies' })} icon={<Film />} label="Filmes" isActive={viewState.type === 'movies'} />
            <NavItem onClick={() => navigateTo({ type: 'series' })} icon={<Tv />} label="Séries" isActive={viewState.type === 'series'} />
            <NavItem onClick={() => navigateTo({ type: 'live-tv' })} icon={<Radio />} label="TV" isActive={viewState.type === 'live-tv'} />
            {activeProfile.kind === 'kids' ? (
              <NavItem onClick={() => navigateTo({ type: 'calendar' })} icon={<CalendarDays />} label="Agenda" isActive={viewState.type === 'calendar'} />
            ) : (
              <NavItem onClick={() => navigateTo({ type: 'comics' })} icon={<BookOpen />} label="Quadrinhos" isActive={viewState.type === 'comics'} />
            )}
            <NavItem onClick={() => navigateTo({ type: 'search' })} icon={<Search />} label="Buscar" isActive={viewState.type === 'search'} />
          </div>
        </nav>
      </div>
      )}

      {deferredUiReady && viewState.type !== 'admin' && viewState.type !== 'privacy' && (
        <React.Suspense fallback={null}><VirtualRemote isHidden={playerModal.isOpen || !!activeLiveChannel || hqReaderOpen} /></React.Suspense>
      )}
      
      {/* Auth & Paywall Modals (Carregados sob demanda) */}
      {profileSwitcherOpen && (
        <React.Suspense fallback={<DialogLoading onClose={() => setProfileSwitcherOpen(false)} />}>
          <ProfileSwitcherModal isOpen={profileSwitcherOpen} onClose={() => setProfileSwitcherOpen(false)} />
        </React.Suspense>
      )}
      {isAuthModalOpen && (
        <React.Suspense fallback={null}>
          <AuthModal isOpen={isAuthModalOpen} onClose={() => setIsAuthModalOpen(false)} />
        </React.Suspense>
      )}
      {(isPaywallOpen || paywallEverOpened) && (
        <React.Suspense fallback={null}>
          <PaywallModal isOpen={isPaywallOpen} onClose={() => setIsPaywallOpen(false)} />
        </React.Suspense>
      )}
      <GlobalErrorModal />
      {/* Pop-ups do admin (indicação etc.): ao entrar, fechar some na sessão.
          Fora do perfil kids, do admin e enquanto paywall/player estão abertos. */}
      {deferredUiReady && currentUser && viewState.type !== 'admin' && viewState.type !== 'privacy' && (
        <React.Suspense fallback={null}>
          <AppPopup
            uid={currentUser.uid}
            enabled={activeProfile.kind !== "kids" && !isPaywallOpen && !playerModal.isOpen && !activeLiveChannel}
            onOpenComics={() => navigateTo({ type: 'comics' })}
          />
        </React.Suspense>
      )}
      {trialWarning && (
        <div
          role="status"
          className="pi-site-content-in fixed top-20 left-1/2 -translate-x-1/2 z-[100000] max-w-[92vw] rounded-full bg-black/85 border border-white/20 px-5 py-2.5 text-sm text-white shadow-2xl pointer-events-none text-center"
        >
          {trialWarning}
        </div>
      )}
      {screenLimitPrompt && (
        <ScreenLimitOverlay
          variant={screenLimitPrompt.variant}
          title={screenLimitPrompt.title}
          backdropUrl={screenLimitPrompt.backdropUrl}
          active={screenLimitPrompt.active}
          reason={screenLimitPrompt.reason}
          busy={screenLimitBusy}
          onTakeover={() => void handleScreenLimitTakeover()}
          onDismiss={handleScreenLimitDismiss}
        />
      )}
      {/* Erro/aviso de legenda do cast (itens 5/6): visível mesmo fora
          dos Detalhes/Live; dispensar não encerra a sessão. */}
      {(castSessionUi.error || castSessionUi.subtitleWarning)
        && castNoticeDismissed !== (castSessionUi.error || castSessionUi.subtitleWarning) && (
        <div
          role="alert"
          className="pi-site-content-in fixed bottom-[calc(var(--pi-safe-bottom)+6rem)] lg:bottom-8 left-1/2 -translate-x-1/2 z-[100002] w-[94%] max-w-md rounded-2xl bg-black/92 border border-amber-500/50 px-4 py-3 shadow-2xl backdrop-blur-md flex items-start gap-3"
        >
          <p className="flex-1 text-sm leading-relaxed text-amber-200">
            {castSessionUi.error || castSessionUi.subtitleWarning}
          </p>
          <button
            type="button"
            onClick={() => setCastNoticeDismissed(
              castSessionUi.error || castSessionUi.subtitleWarning || "",
            )}
            className="shrink-0 min-h-[36px] px-2 text-sm font-bold text-white cursor-pointer"
          >
            OK
          </button>
        </div>
      )}
      {kidsBlockedNotice && (
        <div
          role="alert"
          className="pi-site-content-in fixed top-20 left-1/2 -translate-x-1/2 z-[100000] max-w-[92vw] rounded-full bg-black/90 border border-orange-500/50 px-5 py-2.5 text-sm text-white shadow-2xl pointer-events-none text-center"
        >
          {kidsBlockedNotice}
        </div>
      )}
      {deferredUiReady && viewState.type !== 'admin' && viewState.type !== 'privacy' && (
        <>
          <React.Suspense fallback={null}>
            <WhatsNewModal />
          </React.Suspense>
          {/* Na página de downloads o card do item é o único estado:
              nada de popup flutuante duplicado sobre ele. */}
          {viewState.type !== 'downloads' && (
            <React.Suspense fallback={null}>
              <FloatingDownloadWidget onNavigateToDownloads={() => navigateTo({ type: 'downloads' })} />
              <TravelExpiryBanner onNavigateToDownloads={() => navigateTo({ type: 'downloads' })} />
            </React.Suspense>
          )}
        </>
      )}

      {/* Modals Carregados Sob Demanda (Code Splitting) */}
      <>
        {playerModal.isOpen && (
          <React.Suspense fallback={<PlayerLoading title={playerModal.title} onClose={closePlayerModal} />}><VideoPlayerModal
            isOpen={playerModal.isOpen}
            onClose={closePlayerModal}
            title={playerModal.title}
            defaultUrl={playerModal.url}
            mediaType={playerModal.mediaType}
            tmdbId={playerModal.tmdbId}
            imdbId={playerModal.imdbId}
            initialSeason={playerModal.season}
            initialEpisode={playerModal.episode}
            quality={playerModal.quality}
            isCam={playerModal.isCam}
            isAnime={playerModal.isAnime}
            initialTime={playerModal.initialTime}
            autoFullscreen={playerModal.autoFullscreen}
            imageUrl={playerModal.imageUrl}
            backdropUrl={playerModal.backdropUrl}
            posterUrl={playerModal.posterUrl}
            initialServerKey={playerModal.serverKey}
            initialPartyCode={playerModal.partyCode}
            onPlayMovie={openPlayer}
            onLeaseRevoked={(active, reason) => handleLeaseRevoked("vod", active, reason)}
            onLeaseBlocked={handlePlayerLeaseBlocked}
          /></React.Suspense>
        )}

        {/* Player de TV ao vivo: montado na raiz do app (fora do switch de páginas) para que o
            canal continue tocando -- inclusive minimizado no mini player -- ao navegar entre páginas,
            do mesmo jeito que já acontece com o VideoPlayerModal de filmes/séries acima. */}
        {activeLiveChannel && (
          <React.Suspense fallback={<PlayerLoading onClose={closeLiveChannel} />}><LivePlayerModal
            channel={activeLiveChannel}
            allChannels={liveChannelsList}
            onClose={closeLiveChannel}
            onSelectChannel={(newChan) => {
              // Item 40: mesmo canal não reinicia (gaveta já trata;
              // voz/zap que caírem aqui também).
              if (activeLiveChannelRef.current?.id === newChan.id
                && !kidsLiveRef.current) return true;
              if (kidsLiveRef.current && !isLiveChannelAllowedForKids(newChan)) return false;
              // Kids troca p/ versão filtrada (só oficiais); sem prova, recusa.
              const effectiveChannel = kidsLiveRef.current
                ? resolveKidsLiveChannel(newChan)
                : newChan;
              if (!effectiveChannel) return false;
              // Zapping/gaveta/voz passam pela mesma trava da abertura;
              // sessão concedida troca de canal sem fricção.
              if (!liveAccessAllowed()) {
                openPaywallRef.current();
                return false;
              }
              setActiveLiveChannel(effectiveChannel);
              return true;
            }}
            onEditChannel={(ch) => {
              // Edição de servidores só existe na tela de TV ao vivo; navega até lá e sinaliza
              // qual canal deve abrir automaticamente no modal de edição.
              setPendingLiveEditChannelId(ch.id);
              navigateTo({ type: 'live-tv' });
            }}
          /></React.Suspense>
        )}

        {webhookModalOpen && (
          <React.Suspense fallback={<DialogLoading onClose={() => setWebhookModalOpen(false)} />}><WebhookPanelModal
            isOpen={webhookModalOpen}
            onClose={() => setWebhookModalOpen(false)}
            onPlayItem={(title, url) => openPlayer(title, url)}
          /></React.Suspense>
        )}

        <React.Suspense fallback={<DialogLoading onClose={() => setNotificationModalOpen(false)} />}><>
          {notificationModalOpen && (
            <NotificationModal
              key="notification-modal"
              isOpen={true}
              onClose={() => setNotificationModalOpen(false)}
              onPlayEpisode={(title, url, mediaType, tmdbId, imdbId, season, episode, quality, isCam, initialTime, autoFullscreen, imageUrl, backdropUrl, posterUrl, isAnime) => {
                openPlayer(title, url, mediaType, tmdbId, imdbId, season, episode, quality, isCam, initialTime, autoFullscreen, imageUrl, backdropUrl, posterUrl, isAnime);
              }}
              onNavigateToSeries={(seriesId, itemData) => {
                navigateToDetails(seriesId, itemData);
              }}
              onNavigateToCalendar={() => {
                navigateTo({ type: 'calendar' });
              }}
            />
          )}
        </></React.Suspense>
        
        {deferredUiReady && (<React.Suspense fallback={null}><BugFeedbackListener /></React.Suspense>)}

        {/* Gate global de permissão de push: modal educativo na primeira visita
            (logado), respeita quem recusou — nunca re-pergunta. Oculto no painel
            admin (registro próprio pelo mascote) e em Smart TVs. */}
        {deferredUiReady && (<React.Suspense fallback={null}>
          <NotificationPermissionGate
            currentUser={currentUser}
            isAuthInitialized={isAuthInitialized}
            enabled={!isSmartTV && viewState.type !== 'admin'}
          />
        </React.Suspense>)}
      </>

      {/* CSS Utility for hiding scrollbar while keeping functionality */}
      <style>{`
        .scrollbar-hide::-webkit-scrollbar {
            display: none;
        }
        .scrollbar-hide {
            -ms-overflow-style: none; /* IE and Edge */
            scrollbar-width: none; /* Firefox */
        }
      `}</style>
    </div>
  );
}

/* Subcomponents */
