import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence } from "motion/react";
import { mapSourceEpisodeToTmdb } from "../utils/tmdbSourceSeasonMapping";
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
  Download,
  Cast,
  Bug
} from "lucide-react";
import { isSeasonEpisodeReleased, formatEpisodeAirDate } from "../utils/playerIntegration";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { useVoiceSearch } from "../hooks/useVoiceSearch";
import { getAvailableEpisodes, getAvailableSeasonsState } from "../services/episodeAvailability";
import { audioBadgeLabel } from "../services/availabilityHints";
import { classifyTmdbReleaseEvidence } from "../utils/camQuality";
import { CamQualityNotice } from "../components/CamQualityNotice";
import { resolveSeasonsDisplay } from "../utils/episodeSourceGate";
import {
  pauseLocalMiniPlayers,
  parseYoutubePlayerMessage,
  isYoutubePlayingMessage,
  isYoutubeEmbedBlockedError,
  nextTrailerIndexAfterError,
} from "../utils/trailerPlayback";
import type { EpisodeAvailabilityInfo } from "../services/episodeAvailability";
import {
  checkMovieDownloadAvailability,
  checkEpisodeDownloadAvailability,
  triggerDirectDownload,
  downloadIntentStillValid,
  getDownloadHistory,
  DownloadAvailability
} from "../services/downloadService";
import { useSubscription } from "../hooks/useSubscription";
import { canStartPlayback } from "../utils/subscriptionStatus";
import { isAiStudioOrDevEnvironment } from "../utils/envUtils";
import {
  verifyExactSourceProof,
  isNextValidationFresh,
  NEXT_SOURCE_PROOF_TTL_MS,
  NEXT_SOURCE_ABSENT_TTL_MS,
  readKidsDownloadCerts,
  rememberKidsDownloadCert,
  kidsDownloadProofAllows,
} from "../hooks/useNextMovieInfo";

import { CatalogItem, isCamForItem, rememberCamEvidence, effectiveQualityForItem, checkLiveAvailabilityBatch, classifyAnimeDorama, quickAvailabilityCheck, WATCHPLAY_ANIME_IDS, WATCHPLAY_DORAMA_IDS, isKidsSafe, normalizeCatalogItem, normalizeCatalogRating, normalizeGenres, getAudioHint } from "../utils/mediaUtils";
import { 
  resolveCardIdentity,
  getSeasonDetails, 
  formatImageUrl,
  formatResponsiveBackdropUrl,
  rankAndFormatTrailerVideos,
  hasBrazilianTrailer,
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
  TMDBItem, 
  TMDBDetails, 
  Season,
  getTrending,
  getTrailer,
  getTrailerList,
  getSimilarRecommendations,
  getSimilarTitles,
  mergeSimilarResults,
  getDetails,
  fetchEnglishOverview,
  TrailerVideo
} from "../services/tmdb";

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

const CastModal = lazyWithRetry(() => import("../components/CastModal").then(m => ({ default: m.CastModal })));
import {
  acquirePlaybackLease,
  releasePlaybackLease,
  setPlaybackLeaseStillActive,
  type ActiveScreenInfo,
  type PlaybackLeaseBlockReason,
} from "../services/playbackLease";
import { ScreenLimitOverlay } from "../components/ScreenLimitOverlay";
const ReportBugModal = lazyWithRetry(() => import("../components/ReportBugModal").then(m => ({ default: m.ReportBugModal })));

const EPISODE_PAGE_SIZE = 30;

interface EpisodeRowData {
  ep: number;
  name: string;
  duration: string;
  desc: string;
  stillPath: string | null;
  airDate: string | null;
}

const EpisodeListItem = React.memo(function EpisodeListItem({
  ep,
  selectedSeason,
  watched,
  progressPercent,
  remainingLabel,
  isUpcoming,
  airDateFormatted,
  isDownloading,
  enterDelayMs,
  checkPopNonce,
  onPrewarm,
  onPlayEpisode,
  onToggleWatched,
  onDownloadEpisode,
  onCastEpisode,
  onReportEpisode,
}: {
  ep: EpisodeRowData;
  selectedSeason: number;
  watched: boolean;
  /** Progresso salvo deste episódio (0–100), quando houver. */
  progressPercent?: number;
  remainingLabel?: string;
  isUpcoming: boolean;
  airDateFormatted: string | null;
  isDownloading: boolean;
  /** Stagger de entrada da linha (teto aplicado por quem chama). */
  enterDelayMs?: number;
  /** >0 só no episódio recém-marcado visto: dispara o check-pop uma vez. */
  checkPopNonce?: number;
  onPrewarm: (epNum: number) => void;
  onPlayEpisode: (epNum: number) => void;
  onToggleWatched: (epNum: number) => void;
  onDownloadEpisode: (epNum: number) => void;
  onCastEpisode: (epNum: number) => void;
  onReportEpisode: (epNum: number) => void;
}) {
  return (
    <div
      style={{ '--pi-delay': `${enterDelayMs ?? 0}ms` } as React.CSSProperties}
      className={`pi-site-row-in flex items-center justify-between p-3 sm:p-3.5 border rounded-xl transition-colors group ${
        watched
          ? "bg-[#131914] border-emerald-500/30 hover:border-emerald-500/50"
          : isUpcoming
          ? "bg-[#141414] border-neutral-800/60 opacity-90"
          : "bg-[#171717] hover:bg-[#202020] border-neutral-800/80 hover:border-orange-500/40"
      }`}
    >
      <div
        className={`flex items-center gap-3 sm:gap-3.5 flex-1 min-w-0 ${isUpcoming ? "cursor-default" : "cursor-pointer"}`}
        tabIndex={isUpcoming ? -1 : 0}
        role={isUpcoming ? "region" : "button"}
        onMouseEnter={isUpcoming ? undefined : () => onPrewarm(ep.ep)}
        onClick={isUpcoming ? undefined : () => onPlayEpisode(ep.ep)}
      >
        {/* Coluna esquerda (mobile): prévia em cima, T:E e data curta
            logo abaixo, tudo alinhado à esquerda pela imagenzinha.
            No desktop T:E/data seguem na linha do título. */}
        <div className="flex flex-col items-start gap-1 shrink-0">
        {ep.stillPath ? (
          <div className="relative w-16 h-11 sm:w-20 sm:h-13 rounded-lg overflow-hidden shrink-0 bg-neutral-900 border border-neutral-800">
            <img
              src={ep.stillPath}
              alt={ep.name}
              className={`w-full h-full object-cover transition-transform duration-300 ${isUpcoming ? "opacity-75" : "group-hover:scale-105"}`}
              loading="lazy"
              decoding="async"
              onError={(e) => {
                (e.currentTarget as HTMLElement).style.display = 'none';
              }}
            />
            <div className={`absolute bottom-1 left-1 px-1.5 py-0.5 rounded text-[10px] font-bold ${
              watched
                ? "bg-emerald-950/90 text-emerald-300 border border-emerald-500/40"
                : "bg-black/80 text-white"
            }`}>
              {ep.ep}
            </div>
          </div>
        ) : (
          <div className={`w-8 h-8 rounded-xl flex items-center justify-center font-bold text-xs transition-colors shrink-0 border ${
            watched
              ? "bg-emerald-950/40 text-emerald-300 border-emerald-500/30"
              : "bg-orange-600/20 text-orange-500 border-orange-500/20 group-hover:bg-orange-600 group-hover:text-white"
          }`}>
            {ep.ep}
          </div>
        )}
        <span className="sm:hidden text-[11px] font-bold text-orange-400/90 tracking-wide leading-tight">
          T{selectedSeason}:E{ep.ep}
        </span>
        {airDateFormatted && !isUpcoming && (
          <span className="sm:hidden text-[11px] text-neutral-400 font-medium whitespace-nowrap leading-tight">
            {airDateFormatted}
          </span>
        )}
        </div>
        <div className="flex-1 min-w-0 pr-1">
          <div className="hidden sm:flex items-center gap-2 flex-wrap mb-0.5">
            <span className="text-[11px] font-bold text-orange-400/90 tracking-wide">
              T{selectedSeason}:E{ep.ep}
            </span>
            {airDateFormatted && !isUpcoming && (
              <span className="text-[11px] text-neutral-400 font-medium whitespace-nowrap">
                • {airDateFormatted}
              </span>
            )}
            <h4 className={`text-sm font-bold transition-colors truncate max-w-full ${watched ? "text-neutral-300 opacity-80" : isUpcoming ? "text-neutral-300" : "text-white group-hover:text-orange-400"}`}>
              {ep.name}
            </h4>
          </div>
          {ep.name && (
            <h4 className={`sm:hidden text-sm font-bold truncate max-w-full mb-0.5 ${watched ? "text-neutral-300 opacity-80" : isUpcoming ? "text-neutral-300" : "text-white group-hover:text-orange-400"}`}>
              {ep.name}
            </h4>
          )}
          <p className="text-xs text-neutral-400 line-clamp-2 leading-relaxed">{ep.desc}</p>
          {progressPercent !== undefined && progressPercent > 0 && !watched && (
            <div className="mt-1.5 flex items-center gap-2">
              <div
                role="progressbar"
                aria-label={`Progresso do episódio ${ep.ep}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(progressPercent)}
                className="h-1 w-full max-w-[180px] rounded-full bg-white/15 overflow-hidden"
              >
                <div className="h-full bg-orange-500 rounded-full" style={{ width: `${Math.min(100, progressPercent)}%` }} />
              </div>
              <span className="text-[11px] font-semibold text-orange-300 whitespace-nowrap">
                {remainingLabel ? `Restam ${remainingLabel}` : `${Math.round(progressPercent)}% assistido`}
              </span>
            </div>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 sm:gap-2.5 shrink-0 ml-2 sm:ml-3">
        <span className="text-xs text-neutral-500 hidden sm:inline mr-1">{ep.duration}</span>

        {isUpcoming ? (
          <div
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-orange-500/10 border border-orange-500/30 text-orange-400 text-xs font-semibold shrink-0"
            title={`Lançamento agendado para ${airDateFormatted || 'em breve'}`}
          >
            <Clock className="w-3.5 h-3.5 stroke-[2] text-orange-400 shrink-0" />
            <span>Em breve{airDateFormatted ? ` • ${airDateFormatted}` : ''}</span>
          </div>
        ) : (
          <>
            <button
              tabIndex={0}
              role="button"
              onClick={(e) => {
                e.stopPropagation();
                onToggleWatched(ep.ep);
              }}
              className={`w-8 h-8 rounded-xl flex items-center justify-center transition-colors cursor-pointer border active:scale-95 ${
                watched
                  ? "bg-emerald-600 border-emerald-500 text-white shadow-md shadow-emerald-600/30"
                  : "bg-white/5 hover:bg-white/15 border-white/20 hover:border-white/40 text-white"
              }`}
              title={watched ? "Desmarcar como assistido" : "Marcar como assistido"}
            >
              <span key={checkPopNonce ?? 0} className={`inline-flex${checkPopNonce ? ' pi-site-check-pop' : ''}`}>
                <Check className="w-4 h-4 stroke-[3] text-white" />
              </span>
            </button>

            <button
              tabIndex={0}
              role="button"
              onClick={(e) => {
                e.stopPropagation();
                onDownloadEpisode(ep.ep);
              }}
              disabled={isDownloading}
              className="w-8 h-8 rounded-full bg-blue-500/10 hover:bg-blue-600 flex items-center justify-center text-blue-400 hover:text-white hover:scale-105 active:scale-95 transition-colors cursor-pointer border border-blue-500/30 hover:border-blue-500 shadow-sm"
              title={`Baixar episódio ${ep.ep} em HD`}
            >
              {isDownloading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-400" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
            </button>

            <div
              tabIndex={0}
              role="button"
              onClick={(e) => {
                e.stopPropagation();
                onCastEpisode(ep.ep);
              }}
              className="w-8 h-8 rounded-full bg-orange-500/10 flex items-center justify-center text-orange-400 hover:text-white hover:bg-orange-600 hover:scale-105 active:scale-95 transition-colors cursor-pointer border border-orange-500/30 hover:border-orange-500 shadow-sm"
              title="Transmitir este episódio"
            >
              <Cast className="w-3.5 h-3.5" />
            </div>

            <div
              tabIndex={0}
              role="button"
              onClick={(e) => {
                e.stopPropagation();
                onReportEpisode(ep.ep);
              }}
              className="w-8 h-8 rounded-full bg-red-500/10 flex items-center justify-center text-red-400 hover:text-white hover:bg-red-600 hover:scale-105 active:scale-95 transition-colors cursor-pointer border border-red-500/30 hover:border-red-500 shadow-sm"
              title="Reportar problema neste episódio"
            >
              <Bug className="w-3.5 h-3.5" />
            </div>

            <div
              tabIndex={0}
              role="button"
              onClick={() => onPlayEpisode(ep.ep)}
              className="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-white hover:bg-orange-600 hover:scale-105 active:scale-95 transition-colors cursor-pointer"
              title="Assistir este episódio"
            >
              <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
            </div>
          </>
        )}
      </div>
    </div>
  );
});

const WebhookPanelModal = lazyWithRetry(() => import("../components/WebhookPanelModal"));
const ReleaseCalendarPage = lazyWithRetry(() => import("../components/ReleaseCalendarPage"));
const LiveTvPage = lazyWithRetry(() => import("../components/LiveTvPage"));
const NotificationModal = lazyWithRetry(() => import("../components/NotificationModal"));
import { VirtualRemote } from "../components/VirtualRemote";
import {
  getFavoriteIds,
  toggleFavorite,
  isItemFavorite,
  getAllCatalogItems,
  SERIES_EPISODE_SCHEDULE,
  getScheduleForFavorites
} from "../services/favorites";
import {
  getFavoriteEpisodeNotifications,
  getReadNotificationIds
} from "../services/notifications";
import {
  isEpisodeWatched,
  toggleEpisodeWatched,
  markSeasonWatched,
  isSeasonFullyWatched,
  getSeasonWatchedCount,
  getInitialUnwatchedSeason
} from "../services/watchedEpisodes";
import { getEpisodeResume, getPlaybackHistory, getSavedEpisodeResume, PlaybackHistoryItem, removePlaybackItem } from "../services/playbackHistory";
import { isKidsProfileActive } from "../services/profiles";
import { certificationAge, extractTmdbCertification, isAllowedForKids, knownKidsCertificationAge, PROFILES_UPDATED_EVENT, readActiveProfileId, readActiveProfileKind, resolveKidsPlaybackGate } from "../services/profileScope";
import {
  findHistoryEntry,
  formatRemainingTime,
  isResumeCompleted,
  resolveResumeTarget,
  resumeRemainingSeconds,
} from "../components/ContinueWatchingRow";

// Sem capa real = placeholder honesto (gradiente/título), nunca foto
// genérica de banco de imagem fingindo ser a arte do título.
const honestImage = (url?: string | null) =>
  url && !url.includes('images.unsplash.com') ? url : undefined;

const handlePosterError = (e: React.SyntheticEvent<HTMLImageElement, Event>, backdropUrl?: string) => {
  const target = e.currentTarget;
  const backdrop = honestImage(backdropUrl);
  if (backdrop && target.src !== backdrop) {
    target.src = backdrop;
  } else {
    target.onerror = null;
    target.style.display = 'none';
  }
};

// Classificação de similares (kids) com cache de sessão: reabrir
// detalhes não re-sonda os mesmos títulos.
const similarCertificationCache = new Map<string, { certification: string | null; expiresAt: number }>();
const SIMILAR_CERT_POSITIVE_TTL = 7 * 24 * 60 * 60 * 1000;
const SIMILAR_CERT_NEGATIVE_TTL = 10 * 60 * 1000;



import { OnPlayHandler } from "../types";
import { triggerDetailsPrewarm, cancelDetailsPrewarm, shouldSkipDetailsPrewarm } from "../services/detailsPrewarm";
import { useDownloadPlanGate } from "../components/PlusDownloadGate";

export function DetailsPage({ 
  itemId, 
  initialItem,
  onBack, 
  onItemClick,
  onPlay,
  onNavigateToCalendar,
  onRequirePlan
}: {
  itemId: number,
  initialItem?: CatalogItem,
  onBack: () => void,
  onItemClick: (id: number, item?: CatalogItem) => void,
  onPlay?: OnPlayHandler,
  onNavigateToCalendar?: () => void,
  /** Cast sem plano ativo: App abre o paywall (item 3). */
  onRequirePlan?: () => void,
  key?: React.Key
}) {
  const allCatalogs = React.useMemo(() => getAllCatalogItems(), []);
  // Trava por plano: botão aparece p/ todos, só Plus/vitalício baixa;
  // resto vê o card do Plus (R$ 17) ao clicar.
  const { guardDownload, downloadGateModal } = useDownloadPlanGate();
  const [item, setItem] = useState<CatalogItem>(() => {
    if (initialItem) return normalizeCatalogItem(initialItem);
    const found = allCatalogs.find(i => i.id === itemId || i.tmdbId === itemId);
    if (found) return normalizeCatalogItem(found);
    return {
      id: itemId,
      tmdbId: itemId,
      title: '',
      imageUrl: '',
      posterUrl: '',
      backdropUrl: '',
      type: 'series',
      genres: [],
      synopsis: '',
      playerUrl: `https://v1.watchplay.shop/tvshow/${itemId}/1/1`
    } as CatalogItem;
  });
  
  const [tmdbDetails, setTmdbDetails] = useState<TMDBDetails | null>(null);
  // itemId cujos detalhes TMDB já resolveram (sucesso ou falha): o gate
  // kids não libera play antes disso quando a classificação é incógnita.
  const [tmdbSettledItemId, setTmdbSettledItemId] = useState<number | null>(null);
  const [tmdbSimilar, setTmdbSimilar] = useState<CatalogItem[]>([]);
  const [synopsisEn, setSynopsisEn] = useState<{ id: number; text: string } | null>(null);
  const [loadingTmdb, setLoadingTmdb] = useState(false);
  const [selectedSeason, setSelectedSeason] = useState(1);
  const [seasonDataState, setSeasonDataState] = useState<{ id: number; season: number; data: Season } | null>(null);
  const [loadingSeason, setLoadingSeason] = useState<boolean>(false);
  const [castUrl, setCastUrl] = useState<string | null>(null);
  // Legenda externa do cast (item 5): URL VTT acessível p/ TV buscar
  // + se ela é necessária (áudio legendado/anime). Sem URL utilizável
  // o CastModal avisa — nunca perde em silêncio.
  const [castSubtitle, setCastSubtitle] = useState<{ url: string | null; wanted: boolean }>({
    url: null, wanted: false,
  });
  // Estado da sessão de cast p/ exibir erro/aviso e controlar a TV
  // daqui (itens 5/6): play/pause agem no receiver, não no local.
  const [castSessionUi, setCastSessionUi] = useState<{
    active: boolean; error: string | null; subtitleWarning: string | null;
    playerState: string | null; title: string | null;
  }>({ active: false, error: null, subtitleWarning: null, playerState: null, title: null });
  const { isPremium: castIsPremium, trial: castTrial, loading: castSubLoading } = useSubscription();
  const castAccessRef = useRef({ subscriptionLoading: true, isPremium: false, isTrialActive: false });
  castAccessRef.current = {
    subscriptionLoading: castSubLoading,
    isPremium: castIsPremium,
    isTrialActive: castTrial.isTrialActive,
  };
  const [castMediaDetails, setCastMediaDetails] = useState<{ mediaType: 'movie' | 'series', tmdbId: number, imdbId?: string, season?: number, episode?: number } | undefined>(undefined);
  // Limite de telas no cast dos Detalhes (antes era o furo: cast sem
  // passar por openPlayer). Acquire antes de abrir o seletor; lease
  // segura enquanto a TV toca, libera se o seletor fechar sem cast.
  const [castScreenPrompt, setCastScreenPrompt] = useState<{
    variant: "blocked" | "revoked";
    active: ActiveScreenInfo[];
    reason?: PlaybackLeaseBlockReason | null;
  } | null>(null);
  const [castScreenBusy, setCastScreenBusy] = useState(false);
  const castStartedRef = useRef(false);
  const lastCastRef = useRef<{
    url: string;
    details?: { mediaType: 'movie' | 'series', tmdbId: number, imdbId?: string, season?: number, episode?: number };
  } | null>(null);

  // Fim/desconexão do cast (TV/botão do Chrome/plugin nativo/App
  // encerrando p/ abrir VOD/Live): reseta o started e libera a tela
  // na hora. Sem isto castStartedRef ficava true p/ sempre — o
  // heartbeat segurava o lease de TV morta e fechar o seletor de um
  // cast seguinte nunca liberava. Seletor aberto sem cast iniciado
  // NÃO libera aqui (castStarted false): quem libera é o onClose.
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    void import("../components/CastModal").then((m) => {
      if (cancelled) return;
      unsubscribe = m.subscribeCastSession((session) => {
        if (!session.active && castStartedRef.current) {
          castStartedRef.current = false;
          releasePlaybackLease("cast");
        }
        setCastSessionUi({
          active: session.active,
          error: session.error,
          subtitleWarning: session.subtitleWarning,
          playerState: session.playerState,
          title: session.title,
        });
      });
    }).catch(() => {});
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  // Sair dos Detalhes (desmontar): seletor aberto SEM cast iniciado
  // libera a tela (stillActive null renovaria p/ sempre). Cast já
  // tocando na TV NÃO encerra nem libera ao navegar (Voltar p/
  // procurar outro título com o filme na TV): o checker do
  // heartbeat aponta p/ o estado de módulo do CastModal
  // (markCastStarted), que sobrevive ao desmonte e cai em
  // SESSION_ENDED/desconexão — aí o heartbeat libera sozinho, sem
  // lease preso. Encerrar de verdade segue nos caminhos próprios:
  // abrir VOD/Live (2 telas), logout/troca de conta e revogação.
  useEffect(() => () => {
    if (!castStartedRef.current) releasePlaybackLease("cast");
  }, []);

  // Sincronizar item e dados quando itemId ou initialItem mudarem
  useEffect(() => {
    if (initialItem) {
      setItem(normalizeCatalogItem(initialItem));
    } else {
      const found = allCatalogs.find(i => i.id === itemId || i.tmdbId === itemId);
      if (found) {
        setItem(normalizeCatalogItem(found));
      } else if (itemId) {
        setItem(prev => (prev.id === itemId || prev.tmdbId === itemId ? prev : {
          id: itemId,
          tmdbId: itemId,
          title: '',
          imageUrl: '',
          posterUrl: '',
          backdropUrl: '',
          type: 'series',
          genres: [],
          synopsis: '',
          playerUrl: `https://v1.watchplay.shop/tvshow/${itemId}/1/1`
        } as CatalogItem));
      }
    }
  }, [itemId, initialItem, allCatalogs]);

  const [isFavorite, setIsFavorite] = useState<boolean>(() => isItemFavorite(itemId, item.tmdbId, item.type));
  // Animações pontuais (uma vez, sem segurar a ação): nonce > 0 só
  // depois do gesto do usuário, nunca na montagem inicial.
  const [favPopNonce, setFavPopNonce] = useState(0);
  const [lastCheckedEp, setLastCheckedEp] = useState<{ season: number; ep: number; nonce: number } | null>(null);
  const [seasonCheckNonce, setSeasonCheckNonce] = useState(0);
  const [, setWatchedUpdateTick] = useState(0);
  const [trailerVideo, setTrailerVideo] = useState<TrailerVideo | null>(null);
  const [trailerVideosList, setTrailerVideosList] = useState<TrailerVideo[]>([]);
  const [selectedTrailerIndex, setSelectedTrailerIndex] = useState<number>(0);
  const [isTrailerModalOpen, setIsTrailerModalOpen] = useState<boolean>(false);
  const [loadingTrailer, setLoadingTrailer] = useState<boolean>(false);
  // Trailers cujo embed o YouTube bloqueou (onError 100/101/150):
  // fora da seleção, o próximo candidato assume (TMDB incluso).
  const [failedTrailerKeys, setFailedTrailerKeys] = useState<string[]>([]);
  const inlineTrailerIframeRef = useRef<HTMLIFrameElement | null>(null);
  const modalTrailerIframeRef = useRef<HTMLIFrameElement | null>(null);
  const [movieDownloadInfo, setMovieDownloadInfo] = useState<DownloadAvailability | null>(null);
  const [isCheckingDownload, setIsCheckingDownload] = useState<boolean>(false);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [episodeDownloads, setEpisodeDownloads] = useState<Record<number, DownloadAvailability>>({});
  const [downloadingEp, setDownloadingEp] = useState<number | null>(null);
  
  // States para o modal de reporte de bug
  const [isReportModalOpen, setIsReportModalOpen] = useState(false);
  const [reportEpisodeInfo, setReportEpisodeInfo] = useState<string | undefined>(undefined);

  // Troca de título (ex.: "Parecido com esse"): detalhes/similares do
  // título anterior não podem vazar p/ o novo (classificação inclusa).
  // Correção de identidade (tmdbId muda p/ outro título) idem: sem
  // resetar o settled, o gate kids liberava com a classificação do
  // título anterior enquanto os detalhes novos não chegavam.
  useEffect(() => {
    setTmdbDetails(null);
    setTmdbSettledItemId(null);
    setTmdbSimilar([]);
    setSynopsisEn(null);
    setTrailerVideo(null);
    setTrailerVideosList([]);
    setFailedTrailerKeys([]);
    setSelectedTrailerIndex(0);
  }, [itemId, item.tmdbId]);

  // Garante que a página de detalhes sempre abra exatamente no topo absoluto (0, 0)
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
  }, [itemId]);


  // Sincronizar episódios assistidos
  useEffect(() => {
    const handleWatchedUpdate = () => setWatchedUpdateTick(t => t + 1);
    window.addEventListener("playinfinity:watched_updated", handleWatchedUpdate);
    return () => {
      window.removeEventListener("playinfinity:watched_updated", handleWatchedUpdate);
    };
  }, []);

  // Histórico em tempo real (local ou vindo de outro aparelho via
  // onSnapshot no App): CTA "Continuar" e progresso da grade acompanham.
  const [, setHistoryUpdateTick] = useState(0);
  useEffect(() => {
    const handleHistoryUpdate = () => setHistoryUpdateTick(t => t + 1);
    window.addEventListener("playinfinity:history_updated", handleHistoryUpdate);
    return () => {
      window.removeEventListener("playinfinity:history_updated", handleHistoryUpdate);
    };
  }, []);

  // Sincronizar estado de favoritos
  useEffect(() => {
    const checkFav = () => isItemFavorite(itemId, item.tmdbId || item.id, item.type);

    setIsFavorite(checkFav());

    const handleFavUpdate = () => {
      setIsFavorite(checkFav());
    };

    window.addEventListener("playinfinity:favorites_updated", handleFavUpdate);
    return () => {
      window.removeEventListener("playinfinity:favorites_updated", handleFavUpdate);
    };
  }, [itemId, item.id, item.tmdbId, item.type]);

  const handleToggleFavorite = () => {
    const favTargetId = Number(item.tmdbId || item.id || itemId);
    const newState = toggleFavorite(favTargetId, {
      id: favTargetId,
      tmdbId: item.tmdbId || item.id || itemId,
      title: item.title,
      posterUrl: item.posterUrl || item.imageUrl,
      imageUrl: item.imageUrl || item.posterUrl,
      backdropUrl: item.backdropUrl,
      type: item.type,
      year: item.year,
      rating: item.rating,
      genres: item.genres,
      duration: item.duration,
      match: item.match,
      playerUrl: item.playerUrl,
      imdbId: item.imdbId,
      adult: item.adult,
      original_language: item.original_language,
      genre_ids: item.genre_ids,
      isAnime: item.isAnime,
      isDorama: item.isDorama,
      certification: item.certification
    });
    setIsFavorite(newState);
    setFavPopNonce(n => n + 1);
  };

  // Carregar dados estendidos do TMDB e Trailer Oficial caso disponível
  React.useEffect(() => {
    let isMounted = true;
    const loadDetails = async () => {
      const targetId = item.tmdbId || item.id;
      if (!targetId || isNaN(Number(targetId))) {
        if (isMounted) setTmdbSettledItemId(itemId);
        return;
      }
      try {
        setLoadingTmdb(true);
        setLoadingTrailer(true);

        const requestedType: 'movie' | 'tv' = item.type === 'series' ? 'tv' : 'movie';
        const identity = await resolveCardIdentity({ id: Number(targetId), type: requestedType, title: item.title });

        // Card mal catalogado (ex.: filme marcado como série com id de outro filme):
        // corrige o item para o id/tipo reais achados na busca por título. Mata o
        // 404 recorrente, usa o player/fileId certo e o trailer no tipo correto.
        if (identity.corrected && (identity.type !== requestedType || identity.id !== Number(targetId))) {
          // Obra trocada: imdb/classificação/capa/sinopse do card errado
          // NÃO acompanham (imdb velho tocava o filme errado e a
          // classificação velha decidia o gate kids da obra nova).
          setItem(prev => ({
            ...prev,
            type: identity.type === 'movie' ? 'movie' : 'series',
            tmdbId: identity.id,
            imdbId: undefined,
            certification: undefined,
            rating: undefined,
            synopsis: '',
            imageUrl: '',
            posterUrl: '',
            backdropUrl: '',
            year: undefined,
            releaseDate: undefined,
            originalTitle: undefined,
            original_language: undefined,
            genre_ids: [],
            genres: [],
            adult: undefined,
            isAnime: undefined,
            isDorama: undefined,
            quality: undefined,
            camEvidence: undefined,
            provider: undefined,
            audioHint: undefined,
            playerUrl: identity.type === 'movie'
              ? `https://v1.watchplay.shop/movie/${identity.id}`
              : `https://v1.watchplay.shop/tvshow/${identity.id}/1/1`
          }));
        }

        const details = identity.detailsOk ? identity.details : null;

        // Só aplica detalhes reais: DEFAULT_DETAILS (id 0 sem temporadas) não deve
        // sobrescrever sinopse/pôster/gêneros já vindos do catálogo. Aceita também
        // o fallback do cache de temporadas (id 0 + seasons preenchidas).
        const hasUsableDetails = !!(details && (details.id !== 0 || (Array.isArray(details.seasons) && details.seasons.length > 0)) && !('status_code' in (details as any)));

        if (isMounted && hasUsableDetails) {
          setTmdbDetails(details);
          // Evidência CAM: cinema-sem-digital marca; digital/streaming
          // lançado apaga tag/popup mesmo com quality CAM velho no card.
          const camEvidence = classifyTmdbReleaseEvidence(details as any);
          if (camEvidence !== 'unknown') {
            rememberCamEvidence(identity.type, identity.id, camEvidence);
            setItem(prev => ({
              ...prev,
              camEvidence,
              quality: camEvidence === 'normal' && (prev.quality === 'CAM' || prev.quality === 'TS')
                ? 'HD' as const
                : prev.quality,
            }));
          }
          // Enriquecer item se faltar sinopse ou imagens
          const detailGenres = normalizeGenres(details.genres);
          const detailGenreIds = (details.genres || []).map((g: any) => g?.id).filter((id: any) => Number.isInteger(id));
          const flags = classifyAnimeDorama({
            type: identity.type === 'tv' ? 'series' : 'movie',
            genre_ids: detailGenreIds,
            original_language: details.original_language,
            origin_country: details.origin_country,
          });
          setItem(prev => ({
            ...prev,
            title: details.title || details.name || prev.title,
            originalTitle: details.original_title || details.original_name || prev.originalTitle,
            synopsis: details.overview || prev.synopsis,
            backdropUrl: details.backdrop_path ? formatResponsiveBackdropUrl(details.backdrop_path) : prev.backdropUrl,
            posterUrl: details.poster_path ? formatImageUrl(details.poster_path, 'w500') : prev.posterUrl,
            imageUrl: details.poster_path ? formatImageUrl(details.poster_path, 'w500') : prev.imageUrl,
            year: details.release_date ? parseInt(details.release_date.substring(0, 4)) : details.first_air_date ? parseInt(details.first_air_date.substring(0, 4)) : prev.year,
            releaseDate: details.release_date || details.first_air_date || prev.releaseDate,
            rating: details.vote_average ? `${details.vote_average.toFixed(1)} ★` : prev.rating,
            // genres [] do TMDB não apaga os gêneros locais conhecidos.
            genres: detailGenres.length > 0 ? detailGenres : prev.genres,
            genre_ids: detailGenreIds.length > 0 ? detailGenreIds : prev.genre_ids,
            // original_language ausente não sobrescreve o conhecido
            // (gate kids lê esse campo).
            original_language: details.original_language || prev.original_language,
            adult: details.adult === true ? true : prev.adult,
            certification: extractTmdbCertification(details) || prev.certification,
            imdbId: details.imdb_id || prev.imdbId,
            isAnime: Boolean(prev.isAnime || initialItem?.isAnime || flags.isAnime || WATCHPLAY_ANIME_IDS.includes(identity.id)),
            isDorama: Boolean(prev.isDorama || initialItem?.isDorama || flags.isDorama || WATCHPLAY_DORAMA_IDS.includes(identity.id))
          }));
          // Sinopse pt vazia: fallback em inglês, exibido rotulado.
          if (!details.overview && !initialItem?.synopsis) {
            const en = await fetchEnglishOverview(identity.id, identity.type).catch(() => '');
            if (isMounted && en) setSynopsisEn({ id: identity.id, text: en });
          }
        }
        if (isMounted) setLoadingTmdb(false);

        // Trailer/recomendações: reaproveita append_to_response=videos,recommendations
        // do mesmo RTT de resolveCardIdentity (3 RTTs → 1 RTT) e só faz fallback se ausentes.
        // "Parecido com esse": o complemento /similar é decidido PÓS-filtro
        // de fonte (antes, 20 crus cortados pré-filtro e o complemento só
        // se recommendations cru viesse <8 — grade final curta mesmo com
        // similar de sobra). Desconhecido confirma em lote, como a busca.
        let trailers: any[] = [];
        let formattedRecs: CatalogItem[] = [];
        if (identity.corrected || identity.detailsOk) {
          const similarType = identity.type;
          const trailerContext = {
            localizedTitle: details?.title || details?.name || item.title,
            originalTitle: details?.original_title || details?.original_name || item.originalTitle,
          };
          const appendedRawVideos = Array.isArray(details?.videos?.results)
            ? details!.videos!.results!
            : [];
          const appendedVideos = appendedRawVideos.length > 0
            ? rankAndFormatTrailerVideos(appendedRawVideos, trailerContext)
            : null;
          const appendedRecs = details?.recommendations && Array.isArray(details.recommendations.results)
            ? details.recommendations
            : null;

          const [t, r] = await Promise.all([
            // Prioridade PT-BR: append só encerra a busca com trailer
            // PT-BR de verdade. Inglês, PT-PT, teaser ou clip em
            // português confirma no endpoint dedicado e, sem PT-BR no
            // TMDB, na reserva oficial do YouTube antes de aceitar
            // inglês. O append entra na mescla (trailer sem idioma que
            // a busca dedicada não vê não se perde).
            appendedVideos && hasBrazilianTrailer(appendedVideos)
              ? Promise.resolve(appendedVideos)
              : getTrailerList(identity.id, identity.type, { ...trailerContext, appendedRawVideos })
                  .then(list => (list.length > 0 ? list : (appendedVideos || list)))
                  .catch(() => appendedVideos || []),
            appendedRecs
              ? Promise.resolve(appendedRecs)
              : getSimilarRecommendations(identity.id, identity.type).catch(() => null)
          ]);
          trailers = t;
          const recResults: TMDBItem[] = Array.isArray(r?.results) ? r.results : [];

          const collectConfirmed = async (raw: TMDBItem[]): Promise<CatalogItem[]> => {
            const candidates = raw.filter((cand: TMDBItem) =>
              cand.poster_path && (cand.title || cand.name) &&
              cand.id !== Number(targetId) && cand.id !== identity.id);
            const kindOf = (cand: TMDBItem) =>
              (cand.media_type ? cand.media_type === 'tv' : similarType === 'tv') ? 'tv' as const : 'movie' as const;
            const unknown = candidates
              .filter(cand => quickAvailabilityCheck({ id: cand.id, title: cand.title || cand.name, type: kindOf(cand) }) === 'unknown');
            // Blocos de 25 (teto de sonda) até encher o buffer de
            // exibição: mandar 40 de uma vez deixava 15 sem sonda e
            // a grade curta mesmo com similar confirmado depois.
            const batchConfirmed = new Set<string>();
            const alreadyAvailable = candidates.length - unknown.length;
            for (let start = 0; start < unknown.length; start += 25) {
              if (alreadyAvailable + batchConfirmed.size >= 18) break;
              const chunk = unknown.slice(start, start + 25);
              const confirmedChunk = await checkLiveAvailabilityBatch(
                chunk.map(cand => ({ id: cand.id, type: kindOf(cand), name: cand.title || cand.name })),
              ).catch(() => new Set<string>());
              for (const key of confirmedChunk) batchConfirmed.add(key);
            }
            return candidates
              .filter((cand: TMDBItem) => {
                const kind = kindOf(cand);
                const verdict = quickAvailabilityCheck({ id: cand.id, title: cand.title || cand.name, type: kind });
                return verdict === 'available' || batchConfirmed.has(`${kind}:${cand.id}`);
              })
              .map((cand: TMDBItem) => {
                const isSeriesCand = kindOf(cand) === 'tv';
                const year = parseInt((cand.release_date || cand.first_air_date || '').substring(0, 4), 10);
                const flags = classifyAnimeDorama({
                  type: isSeriesCand ? 'series' : 'movie',
                  genre_ids: cand.genre_ids || [],
                  original_language: cand.original_language,
                  origin_country: cand.origin_country,
                });
                return {
                  id: cand.id,
                  tmdbId: cand.id,
                  title: cand.title || cand.name || '',
                  originalTitle: cand.original_title || cand.original_name || undefined,
                  type: isSeriesCand ? 'series' as const : 'movie' as const,
                  imageUrl: formatImageUrl(cand.poster_path, 'w500'),
                  posterUrl: formatImageUrl(cand.poster_path, 'w500'),
                  backdropUrl: cand.backdrop_path ? formatResponsiveBackdropUrl(cand.backdrop_path) : formatImageUrl(cand.poster_path, 'w500'),
                  synopsis: cand.overview || '',
                  year: Number.isInteger(year) && year > 0 ? year : undefined,
                  releaseDate: cand.release_date || cand.first_air_date || undefined,
                  rating: cand.vote_average ? `${cand.vote_average.toFixed(1)} ★` : undefined,
                  genres: getGenreNames(cand.genre_ids || []),
                  genre_ids: cand.genre_ids || [],
                  adult: cand.adult === true,
                  original_language: cand.original_language,
                  isAnime: flags.isAnime || WATCHPLAY_ANIME_IDS.includes(cand.id),
                  isDorama: flags.isDorama || WATCHPLAY_DORAMA_IDS.includes(cand.id),
                  playerUrl: isSeriesCand
                    ? `https://v1.watchplay.shop/tvshow/${cand.id}/1/1`
                    : `https://v1.watchplay.shop/movie/${cand.id}`,
                };
              });
          };

          const SIMILAR_TARGET = 10;
          formattedRecs = await collectConfirmed(mergeSimilarResults(recResults, [], identity.id, 100));
          if (formattedRecs.length < SIMILAR_TARGET) {
            const similar = await getSimilarTitles(identity.id, identity.type).catch(() => null);
            formattedRecs = await collectConfirmed(
              mergeSimilarResults(recResults, similar?.results, identity.id, 100));
            if (formattedRecs.length < SIMILAR_TARGET) {
              const [recPage2, similarPage2] = await Promise.all([
                getSimilarRecommendations(identity.id, identity.type, 2).catch(() => null),
                getSimilarTitles(identity.id, identity.type, 2).catch(() => null),
              ]);
              formattedRecs = await collectConfirmed(mergeSimilarResults(
                [...recResults, ...(recPage2?.results || [])],
                [...(similar?.results || []), ...(similarPage2?.results || [])],
                identity.id, 100));
            }
          }

          // Kids: classificação dos confirmados (lote/cache) — sem ela o
          // filtro kids apagava a seção inteira. Regra intacta: sem
          // classificação conhecida, continua fora.
          if (isKidsProfileActive() && formattedRecs.length > 0) {
            const targets = formattedRecs.slice(0, 18);
            let cursor = 0;
            await Promise.all([0, 1, 2].map(async () => {
              while (cursor < targets.length) {
                const sim = targets[cursor++];
                const key = `${sim.type}:${sim.id}`;
                const cachedEntry = similarCertificationCache.get(key);
                if (cachedEntry && cachedEntry.expiresAt > Date.now()) {
                  if (cachedEntry.certification) sim.certification = cachedEntry.certification;
                  continue;
                }
                const simDetails = await getDetails(sim.id, sim.type === 'series' ? 'tv' : 'movie').catch(() => null);
                const certification = extractTmdbCertification(simDetails);
                // Falha transitória (sem detalhes) não cacheia negativo;
                // "sem classificação" de verdade expira em 10min.
                if (simDetails && simDetails.id === sim.id) {
                  if (similarCertificationCache.size >= 500) {
                    similarCertificationCache.delete(similarCertificationCache.keys().next().value!);
                  }
                  similarCertificationCache.set(key, {
                    certification,
                    expiresAt: Date.now() + (certification ? SIMILAR_CERT_POSITIVE_TTL : SIMILAR_CERT_NEGATIVE_TTL),
                  });
                }
                if (certification) sim.certification = certification;
                if (!sim.original_language && simDetails?.original_language) {
                  sim.original_language = simDetails.original_language;
                }
              }
            }));
          }
        }

        if (isMounted) {
          if (Array.isArray(trailers) && trailers.length > 0) {
            setTrailerVideosList(trailers);
            setTrailerVideo(trailers[0]);
            setSelectedTrailerIndex(0);
            setFailedTrailerKeys([]);
          } else {
            setTrailerVideosList([]);
            setTrailerVideo(null);
          }
          // Buffer além dos 6 exibidos: filtro kids/dedupe corta depois.
          setTmdbSimilar(formattedRecs.slice(0, 18));

          setLoadingTrailer(false);
        }


      } catch (err) {
        console.warn("Erro ao buscar detalhes no TMDB:", err);
      } finally {
        if (isMounted) {
          setLoadingTmdb(false);
          setLoadingTrailer(false);
          setTmdbSettledItemId(itemId);
        }
      }
    };
    loadDetails();
    return () => { isMounted = false; };
  }, [itemId, item.tmdbId]);

  // Verificar disponibilidade de download para filmes via MixDrop
  useEffect(() => {
    let active = true;
    if (item.type === 'movie') {
      const targetId = Number(item.tmdbId || item.id);
      if (targetId && !isNaN(targetId)) {
        setIsCheckingDownload(true);
        checkMovieDownloadAvailability(targetId, item.title)
          .then(res => {
            if (active) {
              setMovieDownloadInfo(res);
              setIsCheckingDownload(false);
            }
          })
          .catch(() => {
            if (active) setIsCheckingDownload(false);
          });
      }
    } else {
      setMovieDownloadInfo(null);
    }
    return () => { active = false; };
  }, [item.type, item.id, item.tmdbId, item.title]);

  const isSeries = item.type === 'series';
  const effectiveTmdbId = item.tmdbId || item.id;
  const isAnimeItem = Boolean(item.isAnime || initialItem?.isAnime);
  const isDoramaItem = Boolean(item.isDorama || initialItem?.isDorama);
  // Episódios só valem p/ o título+temporada que os geraram: na troca de
  // temporada a lista anterior aparecia rotulada como a nova (clicável,
  // marcável e envenenando a contagem conhecida da temporada nova).
  const seasonData = seasonDataState
    && seasonDataState.id === Number(effectiveTmdbId)
    && seasonDataState.season === selectedSeason
    ? seasonDataState.data
    : null;

  const [catalogSeasonsState, setCatalogSeasonsState] = useState<{ id: number; seasons: number[]; verified: boolean } | null>(null);
  const [seasonsRetryNonce, setSeasonsRetryNonce] = useState(0);
  // Temporadas verificadas de outro título (correção de identidade) não vazam.
  const catalogSeasonsEntry = catalogSeasonsState && catalogSeasonsState.id === Number(effectiveTmdbId)
    ? catalogSeasonsState : null;
  const catalogSeasons = catalogSeasonsEntry?.seasons ?? null;
  // Enquanto sincroniza: skeleton, nunca a lista do TMDB que pode
  // sumir segundos depois (bug Sweetpea T2). Inconclusivo: estado
  // honesto com retry, sem temporada fantasma.
  const seasonsDisplay = React.useMemo(() => resolveSeasonsDisplay({
    catalogSeasons,
    verified: catalogSeasonsEntry ? catalogSeasonsEntry.verified : null,
  }), [catalogSeasons, catalogSeasonsEntry]);

  // Consulta se a série possui temporadas verificadas com conteúdo reproduzível nos servidores
  useEffect(() => {
    if (!isSeries || !effectiveTmdbId) return;
    let isMounted = true;
    const declared = (tmdbDetails?.seasons || [])
      .filter(s => s.season_number > 0 && s.episode_count > 0)
      .map(s => s.season_number);
    const candidates = declared.length > 0 ? declared : (selectedSeason ? [selectedSeason] : [1]);

    // O catálogo pode descobrir temporadas enquanto os metadados ainda carregam.

    getAvailableSeasonsState(effectiveTmdbId, candidates.length > 0 ? candidates : undefined).then((state) => {
      if (!isMounted) return;
      setCatalogSeasonsState((prev) => {
        // Re-sincronização inconclusiva não apaga temporada já provada
        // deste título; transitório não é ausência.
        if (!state.verified && prev && prev.id === Number(effectiveTmdbId) && prev.verified) return prev;
        return { id: Number(effectiveTmdbId), seasons: state.seasons, verified: state.verified };
      });
    });
    return () => {
      isMounted = false;
    };
  }, [isSeries, effectiveTmdbId, tmdbDetails, loadingTmdb, seasonsRetryNonce]);

  // Lista de temporadas disponíveis: só verificadas. Sincronizando ou
  // inconclusivo = lista vazia (a UI mostra skeleton/estado honesto).
  const availableSeasons = React.useMemo(
    () => (seasonsDisplay.kind === 'ready' ? seasonsDisplay.seasons : []),
    [seasonsDisplay],
  );

  // Se a temporada selecionada não existir na lista, seleciona a primeira disponível
  useEffect(() => {
    if (availableSeasons.length > 0 && !availableSeasons.includes(selectedSeason)) {
      setSelectedSeason(availableSeasons[0]);
    }
  }, [availableSeasons, selectedSeason]);

  const seasonsScrollRef = React.useRef<HTMLDivElement>(null);
  const currentSeasonButtonRef = React.useRef<HTMLButtonElement>(null);

  // Auto-scroll suave para centralizar a temporada ativa na barra
  React.useEffect(() => {
    if (currentSeasonButtonRef.current && seasonsScrollRef.current) {
      currentSeasonButtonRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'center'
      });
    }
  }, [selectedSeason]);

  const [episodeAvailabilityInfo, setEpisodeAvailabilityInfo] = React.useState<EpisodeAvailabilityInfo | null>(null);

  // Memoriza contagens reais de episódios por temporada descobertas no catálogo/detalhes
  const [knownSeasonCounts, setKnownSeasonCounts] = useState<Record<number, number>>({});

  const userManuallySelectedSeasonRef = React.useRef(false);
  const autoSeasonResolvedForIdRef = React.useRef<string | null>(null);

  // Reseta a seleção automática quando o usuário abre outra série
  useEffect(() => {
    userManuallySelectedSeasonRef.current = false;
    autoSeasonResolvedForIdRef.current = null;
    // Contagem conhecida é do título: não vaza pra série nova (Math.max).
    setKnownSeasonCounts({});
  }, [effectiveTmdbId]);

  // Ao abrir uma série com mais de 1 temporada, abre direto na primeira temporada ainda não concluída
  useEffect(() => {
    if (!isSeries || !effectiveTmdbId || loadingTmdb || availableSeasons.length <= 1) return;
    const seriesKey = String(effectiveTmdbId);
    if (userManuallySelectedSeasonRef.current || autoSeasonResolvedForIdRef.current === seriesKey) return;

    // Progresso salvo manda: abre na temporada onde parou (ou na do
    // próximo episódio, se o salvo concluiu no fim da temporada).
    const savedEntry = findHistoryEntry(
      getPlaybackHistory(),
      { tmdbId: effectiveTmdbId },
      'series',
    );
    const savedTarget = resolveResumeTarget(savedEntry, { mediaType: 'series' });
    if (savedTarget.season && availableSeasons.includes(savedTarget.season) &&
        (savedTarget.kind === 'resume' || savedTarget.kind === 'next-episode')) {
      autoSeasonResolvedForIdRef.current = seriesKey;
      if (savedTarget.season !== selectedSeason) {
        setSelectedSeason(savedTarget.season);
      }
      return;
    }

    const targetSeason = getInitialUnwatchedSeason(effectiveTmdbId, availableSeasons, (s) => {
      const tmdbEpCount = tmdbDetails?.seasons?.find(season => season.season_number === s)?.episode_count || 0;
      return Math.max(knownSeasonCounts[s] || 0, tmdbEpCount);
    });
    autoSeasonResolvedForIdRef.current = seriesKey;
    if (targetSeason !== selectedSeason) {
      setSelectedSeason(targetSeason);
    }
  }, [isSeries, effectiveTmdbId, loadingTmdb, availableSeasons, tmdbDetails, knownSeasonCounts, selectedSeason]);

  // Consulta proativa no catálogo para temporadas onde o TMDB possui contagem suspeita (<= 1)
  useEffect(() => {
    const numericTmdbId = Number(effectiveTmdbId);
    if (!isSeries || !Number.isInteger(numericTmdbId) || numericTmdbId <= 0 || !availableSeasons.length) return;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    availableSeasons.forEach(s => {
      const tmdbCount = tmdbDetails?.seasons?.find(season => season.season_number === s)?.episode_count || 0;
      if (tmdbCount <= 1) {
        fetch(`${getApiBaseUrl()}/api/catalog-season?tmdb_id=${numericTmdbId}&season=${s}`, {
          signal: controller?.signal,
        })
          .then(r => r.ok ? r.json() : null)
          .then(data => {
            if (!controller?.signal.aborted && data && Array.isArray(data.episodes) && data.episodes.length > 0) {
              const maxEp = Math.max(...data.episodes.map((ep: any) => Number(ep?.episode_number ?? ep) || 0));
              setKnownSeasonCounts(prev => ({
                ...prev,
                [s]: Math.max(prev[s] || 0, maxEp)
              }));
            }
          })
          .catch(() => {});
      }
    });
    return () => { controller?.abort(); };
  }, [isSeries, effectiveTmdbId, availableSeasons, tmdbDetails]);

  // Buscar episódios reais da temporada selecionada no TMDB sempre que mudar série ou temporada
  useEffect(() => {
    if (!isSeries || !effectiveTmdbId || isNaN(Number(effectiveTmdbId))) return;
    let isMounted = true;
    setLoadingSeason(true);
    setEpisodeAvailabilityInfo(null);

    getSeasonDetails(Number(effectiveTmdbId), selectedSeason)
      .then(data => {
        if (isMounted && data && !('status_code' in (data as any))) {
          setSeasonDataState({ id: Number(effectiveTmdbId), season: selectedSeason, data });
          if (data.catalogEpisodes) return;
          const totalCount = Math.max(0, ...(data.episodes || []).map((ep: any) => Number(ep.episode_number) || 0)) || 24;
          getAvailableEpisodes(Number(effectiveTmdbId), selectedSeason, totalCount)
            .then(info => {
              if (isMounted && info && Array.isArray(info.episodes) && info.episodes.length > 0) {
                setEpisodeAvailabilityInfo(info);
              }
            })
            .catch(() => {});
        }
      })
      .catch(err => {
        console.warn(`[DetailsPage] Erro ao carregar episódios da T${selectedSeason}:`, err);
      })
      .finally(() => {
        if (isMounted) setLoadingSeason(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isSeries, effectiveTmdbId, selectedSeason]);

  // Lista dinâmica de episódios formatados da temporada atual com streaming comprovado
  const currentEpisodes = React.useMemo(() => {
    // Disponibilidade só vale p/ o título+temporada que a geraram:
    // sem amarrar id/season, a resposta atrasada de outra temporada
    // filtrava/liberava episódios desta.
    const eav = episodeAvailabilityInfo &&
      episodeAvailabilityInfo.season === selectedSeason &&
      (episodeAvailabilityInfo.tmdbId === undefined ||
        episodeAvailabilityInfo.tmdbId === Number(effectiveTmdbId))
      ? episodeAvailabilityInfo : null;
    const verifiedNumbers = new Set<number>([
      ...(seasonData?.catalogVerifiedEpisodes || []),
      ...(eav?.verifiedFromCatalog ? eav.episodes || [] : []),
      ...(seasonData?.catalogEpisodes
        ? (seasonData.episodes || []).map(ep => ep.episode_number)
        : []),
    ]);
    if (seasonData?.catalogEpisodes && !seasonData.episodes?.length) return [];
    if (seasonData?.episodes && seasonData.episodes.length > 0) {
      let eps = seasonData.episodes;
      // Só oculta episódios quando a resposta é DEFINITIVA (vinda do catálogo local).
      // Respostas de sondagem de rede (verifiedFromCatalog === false) não devem
      // remover episódios declarados pelo TMDB — uma falha de probe (ex: IDs
      // de fonte divergentes/HxH) não significa que o episódio não existe.
      if (eav && eav.verifiedFromCatalog && Array.isArray(eav.episodes)) {
        eps = eps.filter(ep => verifiedNumbers.has(ep.episode_number));
      }
      return eps.map(ep => ({
        ep: ep.episode_number,
        name: ep.name && ep.name.trim() !== "" ? ep.name : `Episódio ${ep.episode_number}`,
        duration: (ep as any).runtime ? `${(ep as any).runtime}m` : "",
        desc: ep.overview && ep.overview.trim() !== "" ? ep.overview : "",
        stillPath: ep.still_path ? formatImageUrl(ep.still_path, 'w300') : null,
        airDate: ep.air_date || null,
        verified: verifiedNumbers.has(ep.episode_number)
      }));
    }

    // Fallback só com contagem REAL conhecida (TMDB/catálogo). Sem ela,
    // nada de inventar episódios. Linha de contagem sem data e sem
    // verificado nasce "Em breve" não clicável (verified=false).
    const count = seasonData?.episode_count || tmdbDetails?.seasons?.find(s => s.season_number === selectedSeason)?.episode_count || 0;
    return Array.from({ length: count }, (_, idx) => {
      const epNum = idx + 1;
      return {
        ep: epNum,
        name: `Episódio ${epNum}`,
        duration: "",
        desc: "",
        stillPath: null,
        airDate: null as string | null,
        verified: verifiedNumbers.has(epNum)
      };
    });
  }, [seasonData, episodeAvailabilityInfo, selectedSeason, item.title, tmdbDetails, effectiveTmdbId]);



  // Total da temporada é o MAIOR número de episódio, não a contagem
  // de linhas: grade verificada não-contígua [1,3,10] tem total 10 —
  // contar linhas fazia rollover/resume pular de temporada cedo.
  const totalSeasonEpisodes = currentEpisodes.reduce((max, ep) => Math.max(max, ep.ep || 0), 0);
  // Marcar temporada = só episódios já lançados, nos números reais da
  // grade (verificada pode ser não-contígua; futuro não nasce assistido).
  // Lançado = verificado no catálogo OU air_date passada. Sem data e
  // sem verificado é "Em breve", nunca clicável/marcável.
  const isEpisodeReleasedRow = (ep: { airDate: string | null; verified?: boolean }) =>
    ep.verified === true || (Boolean(ep.airDate) && isSeasonEpisodeReleased(ep.airDate));
  const releasedEpisodeNumbers = currentEpisodes
    .filter(ep => isEpisodeReleasedRow(ep))
    .map(ep => ep.ep);

  // Atualiza contagem quando a temporada ativa carrega seus episódios reais
  useEffect(() => {
    if (selectedSeason && totalSeasonEpisodes > 0) {
      setKnownSeasonCounts(prev => {
        if (prev[selectedSeason] === totalSeasonEpisodes) return prev;
        return { ...prev, [selectedSeason]: totalSeasonEpisodes };
      });
    }
  }, [selectedSeason, totalSeasonEpisodes]);

  // Retomada nos detalhes: CTA consulta o histórico (sem forçar T1E1 nem
  // episódio 1 da temporada selecionada). Concluído -> próximo episódio,
  // com rollover de temporada quando a contagem é conhecida aqui.
  const historyEntry = findHistoryEntry(
    getPlaybackHistory(),
    { tmdbId: effectiveTmdbId, imdbId: item.imdbId },
    isSeries ? 'series' : 'movie',
  );
  let resumeTarget = resolveResumeTarget(historyEntry, { mediaType: item.type });
  let seriesFinished = false;
  if (isSeries && resumeTarget.kind === 'next-episode' && resumeTarget.season && resumeTarget.episode) {
    const seasonCount = knownSeasonCounts[resumeTarget.season] ||
      tmdbDetails?.seasons?.find(s => s.season_number === resumeTarget.season)?.episode_count || 0;
    if (seasonCount > 0 && resumeTarget.episode > seasonCount) {
      const nextSeason = availableSeasons.filter(s => s > resumeTarget.season!).sort((a, b) => a - b)[0];
      if (nextSeason) {
        resumeTarget = { season: nextSeason, episode: 1, initialTime: 0, kind: 'next-episode' };
      } else {
        seriesFinished = true;
      }
    }
  }
  // Item 17: "Próximo T:E" só é anunciado com fonte provada do
  // episódio exato (igual ao sino) e a prova expira — TMDB sozinho
  // anunciava episódio sem servidor e a validação nunca vencida.
  // Sem prova fresca o CTA não promete o próximo (volta p/ temporada).
  const nextProofKey = isSeries && resumeTarget.kind === 'next-episode'
    && resumeTarget.season && resumeTarget.episode
    ? `${effectiveTmdbId}:${resumeTarget.season}:${resumeTarget.episode}`
    : null;
  const [nextEpisodeProof, setNextEpisodeProof] = useState<{
    key: string; proven: boolean; expiresAt: number;
  } | null>(null);
  useEffect(() => {
    if (!nextProofKey || !resumeTarget.season || !resumeTarget.episode) return;
    if (nextEpisodeProof?.key === nextProofKey
      && isNextValidationFresh(nextEpisodeProof.expiresAt, Date.now())) {
      const timer = setTimeout(
        () => setNextEpisodeProof((prev) => (prev?.key === nextProofKey ? null : prev)),
        Math.max(1000, nextEpisodeProof.expiresAt - Date.now()),
      );
      return () => clearTimeout(timer);
    }
    let cancelled = false;
    void verifyExactSourceProof({
      tmdbId: Number(effectiveTmdbId), type: 'tv',
      season: resumeTarget.season, episode: resumeTarget.episode, name: item.title,
    }).then((proven) => {
      if (cancelled) return;
      setNextEpisodeProof({
        key: nextProofKey,
        proven: proven === true,
        expiresAt: Date.now() + (proven === true
          ? NEXT_SOURCE_PROOF_TTL_MS : NEXT_SOURCE_ABSENT_TTL_MS),
      });
    });
    return () => { cancelled = true; };
    // resumeTarget S/E estão na chave.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextProofKey, nextEpisodeProof?.key, nextEpisodeProof?.expiresAt]);
  const nextEpisodeProven = Boolean(nextProofKey
    && nextEpisodeProof?.key === nextProofKey
    && nextEpisodeProof.proven
    && isNextValidationFresh(nextEpisodeProof.expiresAt, Date.now()));
  const hasResume = !seriesFinished &&
    (resumeTarget.kind === 'resume'
      || (resumeTarget.kind === 'next-episode' && nextEpisodeProven));
  const resumeRemaining = historyEntry && resumeTarget.kind === 'resume'
    ? formatRemainingTime(resumeRemainingSeconds(historyEntry))
    : null;
  const mainCtaLabel = hasResume
    ? isSeries && resumeTarget.season && resumeTarget.episode
      ? `${resumeTarget.kind === 'next-episode' ? 'Próximo' : 'Continuar'} T${resumeTarget.season}:E${resumeTarget.episode}${resumeRemaining ? ` • restam ${resumeRemaining}` : ''}`
      : `Continuar${resumeRemaining ? ` • restam ${resumeRemaining}` : ''}`
    : isSeries ? `Assistir Temporada ${selectedSeason}` : 'Assistir Filme';

  // URL de reprodução: Aponta para WatchPlayer com skin Netflix e autoplay
  const targetPlayerUrl = isSeries
    ? (item.playerUrl || `https://v1.watchplay.shop/tvshow/${effectiveTmdbId}/${selectedSeason}/1`)
    : (item.playerUrl || `https://v1.watchplay.shop/movie/${item.imdbId || effectiveTmdbId}`);

  // Perfil criança: classificação TMDB acima do teto bloqueia a
  // reprodução aqui (mesmo se chegou por link/busca). Sem classificação
  // conhecida após o TMDB assentar, bloqueia (decisão do dono 2026-12-16).
  const [kidsProfile, setKidsProfile] = useState<boolean>(() => isKidsProfileActive());
  useEffect(() => {
    const syncKids = () => setKidsProfile(isKidsProfileActive());
    window.addEventListener(PROFILES_UPDATED_EVENT, syncKids);
    return () => window.removeEventListener(PROFILES_UPDATED_EVENT, syncKids);
  }, []);
  const certification = extractTmdbCertification(tmdbDetails) || item.certification || null;
  const certificationYears = certificationAge(certification) ?? knownKidsCertificationAge(item);
  // Mesmo critério das fileiras/busca (classificação >12, adult, gênero
  // adulto e heurística kids) + janela pending: sem classificação
  // conhecida e com o TMDB ainda a caminho, play/download/cast/trailer
  // esperam — antes dava p/ tocar título 18+ no intervalo do fetch.
  const kidsGateRaw = resolveKidsPlaybackGate({
    kidsProfile,
    allowedByMetadata:
      isAllowedForKids({
        certification,
        rating: item.rating,
        adult: tmdbDetails?.adult === true || item.adult === true,
        genres: (Array.isArray(item.genres) && item.genres.length > 0
          ? item.genres
          : tmdbDetails?.genres) as any,
      }) &&
      isKidsSafe({
        ...item,
        isAnime: isAnimeItem,
        isDorama: isDoramaItem,
        original_language: (tmdbDetails as any)?.original_language ?? item.original_language,
      }),
    certificationKnown: certificationYears !== null,
    detailsPending: tmdbSettledItemId !== itemId,
  });
  // Item 19: download do próprio kids com classificação provada no
  // registro toca em modo avião sem depender do TMDB. Sem prova
  // registrada, o gate cru manda (sem classificação = fora do kids).
  const ownKidsDownload = kidsProfile
    ? getDownloadHistory().find((d) =>
        Number(d.tmdbId) === Number(effectiveTmdbId)
        && d.type === (isSeries ? 'series' : 'movie')
        && d.profileId === readActiveProfileId()
        && d.hasOfflineBlob)
    : undefined;
  const registeredKidsCert = ownKidsDownload
    ? readKidsDownloadCerts()[ownKidsDownload.id]
    : undefined;
  const kidsDownloadProven = Boolean(ownKidsDownload && kidsDownloadProofAllows({
    downloadProfileId: ownKidsDownload.profileId,
    activeProfileId: readActiveProfileId(),
    registeredProfileId: registeredKidsCert?.profileId,
    registeredCertificationAge: certificationAge(registeredKidsCert?.certification ?? ownKidsDownload.certification),
  }) && isAllowedForKids({
    certification: registeredKidsCert?.certification ?? ownKidsDownload.certification,
    adult: item.adult === true || ownKidsDownload.adult === true,
  }) && isKidsSafe({ ...item, isAnime: isAnimeItem, isDorama: isDoramaItem }));
  const kidsGate = kidsDownloadProven ? "allowed" as const : kidsGateRaw;
  // Prova nova (catálogo/TMDB liberou): registra p/ o modo avião.
  useEffect(() => {
    if (!kidsProfile || kidsGateRaw !== "allowed" || !certification) return;
    const own = getDownloadHistory().find((d) =>
      Number(d.tmdbId) === Number(effectiveTmdbId)
      && d.type === (isSeries ? 'series' : 'movie')
      && d.profileId === readActiveProfileId());
    if (own) rememberKidsDownloadCert(own.id, certification, readActiveProfileId());
  }, [kidsProfile, kidsGateRaw, certification, effectiveTmdbId, isSeries]);
  const kidsBlocked = kidsGate === "blocked";
  const kidsPending = kidsGate === "pending";
  // Seletor de cast aberto + troca p/ kids fora do gate: fecha e
  // libera a tela (não nasce cast adulto p/ criança).
  useEffect(() => {
    if (kidsProfile && kidsGate !== "allowed" && castUrl && !castStartedRef.current) {
      setCastUrl(null);
      setCastMediaDetails(undefined);
      releasePlaybackLease("cast");
    }
  }, [kidsProfile, kidsGate, castUrl]);

  const synopsisEnText = !item.synopsis && synopsisEn && synopsisEn.id === Number(effectiveTmdbId)
    ? synopsisEn.text : null;
  const releaseDateStr = tmdbDetails?.release_date || tmdbDetails?.first_air_date || item.releaseDate || null;
  const isFutureRelease = Boolean(releaseDateStr && releaseDateStr > new Date().toISOString().slice(0, 10) && !hasResume);
  const releaseDateLabel = releaseDateStr
    ? releaseDateStr.split('-').reverse().join('/') : null;
  // Série sem temporada verificada (skeleton/inconclusivo): CTA não
  // promete assistir o que ainda não foi provado. Com progresso salvo,
  // o episódio de retomada é fato e o CTA segue.
  const seasonsCtaBlocked = isSeries && !hasResume && seasonsDisplay.kind !== 'ready';
  const mainCtaBlocked = kidsPending || isFutureRelease || seasonsCtaBlocked;

  // Pré-aquecimento candidates-first do alvo EXATO do CTA (item 3):
  // retomada/próximo provado, série finalizada (T1E1) ou temporada
  // selecionada E1 — o mesmo episódio que handleMainPlay abre, não o
  // primeiro não-visto aproximado de antes. Gates: online, sem
  // saveData/2G, aba visível e kids liberado; CTA bloqueado não
  // aquece. Sem cache de hints: cada alvo consulta candidates.
  const ctaPrewarmSeason = !isSeries
    ? undefined
    : seriesFinished
      ? 1
      : hasResume && resumeTarget.season
        ? resumeTarget.season
        : selectedSeason;
  const ctaPrewarmEpisode = !isSeries
    ? undefined
    : seriesFinished
      ? 1
      : hasResume && resumeTarget.episode
        ? resumeTarget.episode
        : 1;
  useEffect(() => {
    const targetId = Number(effectiveTmdbId);
    if (!Number.isInteger(targetId) || targetId < 1 || mainCtaBlocked || kidsGate !== "allowed") {
      return;
    }
    let cancelled = false;
    let needsRetry = false;
    const canRun = () => {
      const connection = (navigator as any).connection;
      return !shouldSkipDetailsPrewarm({
        online: navigator.onLine,
        saveData: connection?.saveData === true,
        effectiveType: connection?.effectiveType,
        hidden: document.visibilityState === "hidden",
        kidsAllowed: kidsGate === "allowed",
      });
    };
    const attempt = () => {
      if (cancelled) return;
      needsRetry = false;
      void triggerDetailsPrewarm({
        id: targetId,
        type: isSeries ? "tv" : "movie",
        season: ctaPrewarmSeason,
        episode: ctaPrewarmEpisode,
        name: item.title,
        isAnime: isAnimeItem,
        debounceMs: 50,
        canRun,
      }).then((result) => {
        // Gate fechado no disparo (oculto/offline): tenta de novo
        // quando voltar visível/online, sem repetir após sucesso.
        if (!cancelled && result === "discarded") needsRetry = true;
      });
    };
    attempt();
    const retry = () => {
      if (needsRetry && document.visibilityState === "visible" && navigator.onLine) attempt();
    };
    document.addEventListener("visibilitychange", retry);
    window.addEventListener("online", retry);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", retry);
      window.removeEventListener("online", retry);
      cancelDetailsPrewarm();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveTmdbId, isSeries, ctaPrewarmSeason, ctaPrewarmEpisode, item.title, isAnimeItem, mainCtaBlocked, kidsGate]);

  const handleMainPlay = () => {
    if (kidsGate !== "allowed") return;
    if (isFutureRelease || seasonsCtaBlocked) return;
    if (hasResume && isSeries && resumeTarget.season && resumeTarget.episode) {
      onPlay?.(
        item.title,
        `https://v1.watchplay.shop/tvshow/${effectiveTmdbId}/${resumeTarget.season}/${resumeTarget.episode}`,
        'series',
        effectiveTmdbId ? Number(effectiveTmdbId) : undefined,
        item.imdbId,
        resumeTarget.season,
        resumeTarget.episode,
        effectiveQualityForItem(item),
        isCamForItem(item),
        // undefined = openPlayer resolve posição/recuo; 0 = próximo episódio.
        resumeTarget.kind === 'next-episode' ? 0 : undefined,
        false,
        item.imageUrl || displayPoster,
        item.backdropUrl || displayBackdrop,
        item.posterUrl || displayPoster,
        isAnimeItem,
        historyEntry?.serverKey || item.serverKey
      );
      return;
    }
    onPlay?.(
      item.title,
      targetPlayerUrl,
      item.type,
      effectiveTmdbId ? Number(effectiveTmdbId) : undefined,
      item.imdbId,
      // Sem progresso: temporada selecionada, episódio resolvido no
      // openPlayer (histórico ou estreia). Série finalizada: reassistir
      // explícito do T1E1. Filme: sem S/E, posição do histórico.
      isSeries ? (seriesFinished ? 1 : selectedSeason) : undefined,
      isSeries ? (seriesFinished ? 1 : undefined) : undefined,
      effectiveQualityForItem(item),
      isCamForItem(item),
      seriesFinished ? 0 : undefined,
      false,
      item.imageUrl || displayPoster,
      item.backdropUrl || displayBackdrop,
      item.posterUrl || displayPoster,
      isAnimeItem,
      item.serverKey
    );
  };

  // Abrir do zero só explícito: posição 0 respeitada pelo openPlayer e o
  // progresso salvo não é apagado aqui — só muda se tocar de verdade.
  const handleRestartPlay = () => {
    if (kidsGate !== "allowed") return;
    onPlay?.(
      item.title,
      isSeries
        ? `https://v1.watchplay.shop/tvshow/${effectiveTmdbId}/1/1`
        : targetPlayerUrl,
      item.type,
      effectiveTmdbId ? Number(effectiveTmdbId) : undefined,
      item.imdbId,
      isSeries ? 1 : undefined,
      isSeries ? 1 : undefined,
      effectiveQualityForItem(item),
      isCamForItem(item),
      0,
      false,
      item.imageUrl || displayPoster,
      item.backdropUrl || displayBackdrop,
      item.posterUrl || displayPoster,
      isAnimeItem,
      item.serverKey
    );
  };

  const synopsis = item.synopsis || synopsisEnText || "Sinopse não disponível em português.";
  const year = item.year || undefined;
  // rating mistura nota ("7,9 ★") e classificação ("16") conforme a origem:
  // cada um só aparece com o rótulo certo, e ausência não inventa "14".
  const normalizedRating = normalizeCatalogRating(item.rating);
  const voteRating = normalizedRating?.includes('★') ? normalizedRating : undefined;
  const certRating = !voteRating && normalizedRating && /^(L|\d{1,2})$/.test(normalizedRating)
    ? normalizedRating : undefined;
  const tmdbRuntime = !isSeries && tmdbDetails?.runtime
    ? `${Math.floor(tmdbDetails.runtime / 60)}h ${String(tmdbDetails.runtime % 60).padStart(2, '0')}m`
    : isSeries && seasonsDisplay.kind === 'ready'
      // Contagem só das temporadas com fonte provada — o total do TMDB
      // anunciava temporada que não dá pra assistir (Sweetpea T2).
      ? `${seasonsDisplay.seasons.length} ${seasonsDisplay.seasons.length === 1 ? 'Temporada' : 'Temporadas'}`
      : undefined;
  const duration = item.duration && !/^(Filme|Série)$/.test(item.duration) ? item.duration : tmdbRuntime;
  const displayBackdrop = item.backdropUrl || item.imageUrl;
  const displayPoster = item.posterUrl || item.imageUrl;

  const currentGenres: string[] = React.useMemo(
    () =>
      normalizeGenres(
        Array.isArray(item.genres) && item.genres.length > 0
          ? item.genres
          : tmdbDetails?.genres
      ),
    [item.genres, tmdbDetails?.genres]
  );

  // Windowing progressivo para temporadas longas (animes/séries com 100–200+ episódios)
  const [visibleEpisodeCount, setVisibleEpisodeCount] = useState(EPISODE_PAGE_SIZE);
  const episodesSentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setVisibleEpisodeCount(EPISODE_PAGE_SIZE);
  }, [effectiveTmdbId, selectedSeason]);

  useEffect(() => {
    const sentinel = episodesSentinelRef.current;
    if (!sentinel || visibleEpisodeCount >= currentEpisodes.length) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleEpisodeCount((prev) => Math.min(prev + EPISODE_PAGE_SIZE, currentEpisodes.length));
        }
      },
      { rootMargin: '400px 0px' }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visibleEpisodeCount, currentEpisodes.length]);

  const episodeDownloadsRef = useRef(episodeDownloads);
  episodeDownloadsRef.current = episodeDownloads;

  const handleEpisodePrewarm = React.useCallback((epNum: number) => {
    // Hover/foco de episódio: mesmo candidates-first do CTA (anime
    // incluído via AniDigital), gates idênticos — nada de Byse cego.
    if (kidsGate !== "allowed" || !effectiveTmdbId) return;
    const canRun = () => {
      const connection = (navigator as any).connection;
      return !shouldSkipDetailsPrewarm({
        online: navigator.onLine,
        saveData: connection?.saveData === true,
        effectiveType: connection?.effectiveType,
        hidden: document.visibilityState === "hidden",
        kidsAllowed: kidsGate === "allowed",
      });
    };
    void triggerDetailsPrewarm({
      id: Number(effectiveTmdbId),
      type: 'tv',
      season: selectedSeason,
      episode: epNum,
      name: item.title,
      isAnime: isAnimeItem,
      debounceMs: 250,
      canRun,
    });
  }, [effectiveTmdbId, selectedSeason, item.title, isAnimeItem, kidsGate]);

  const handleEpisodePlay = React.useCallback((epNum: number) => {
    if (kidsGate !== "allowed") return;
    const epUrl = isSeries
      ? `https://v1.watchplay.shop/tvshow/${effectiveTmdbId}/${selectedSeason}/${epNum}`
      : `https://v1.watchplay.shop/movie/${item.imdbId || effectiveTmdbId}`;
    const savedResume = isSeries
      ? getSavedEpisodeResume(
          { id: item.id, tmdbId: effectiveTmdbId, imdbId: item.imdbId },
          selectedSeason,
          epNum
        )
      : null;
    onPlay?.(
      item.title,
      epUrl,
      'series',
      Number(effectiveTmdbId),
      item.imdbId,
      selectedSeason,
      epNum,
      effectiveQualityForItem(item),
      isCamForItem(item),
      // Episódio clicado na grade é escolha explícita: com progresso dele,
      // retoma; sem, abre do início dele (0 explícito impede o openPlayer
      // de desviar p/ o episódio salvo de outra posição).
      savedResume?.currentTime ?? 0,
      false,
      item.imageUrl || displayPoster,
      item.backdropUrl || displayBackdrop,
      item.posterUrl || displayPoster,
      isAnimeItem,
      savedResume?.serverKey || item.serverKey
    );
  }, [isSeries, effectiveTmdbId, selectedSeason, item, onPlay, displayPoster, displayBackdrop, isAnimeItem, kidsGate]);

  const handleEpisodeToggleWatched = React.useCallback((epNum: number) => {
    const wasWatched = isEpisodeWatched(effectiveTmdbId, selectedSeason, epNum);
    toggleEpisodeWatched(effectiveTmdbId, selectedSeason, epNum);
    if (!wasWatched) {
      setLastCheckedEp(prev => ({ season: selectedSeason, ep: epNum, nonce: (prev?.nonce ?? 0) + 1 }));
    }
  }, [effectiveTmdbId, selectedSeason]);

  const handleEpisodeDownload = React.useCallback((epNum: number) => {
    if (kidsGate !== "allowed") return;
    // Intenção amarrada ao perfil do clique: a espera do gate e da
    // disponibilidade não pode atravessar troca p/ kids e gravar o
    // download com dono errado.
    const intent = { profileId: readActiveProfileId(), profileKind: readActiveProfileKind() };
    guardDownload(async () => {
    setDownloadingEp(epNum);
    try {
      let info = episodeDownloadsRef.current[epNum];
      if (!info || !info.available) {
        const tmdbNum = Number(effectiveTmdbId);
        info = await checkEpisodeDownloadAvailability(tmdbNum, selectedSeason, epNum, item.title);
      }
      if (!downloadIntentStillValid(intent, {
        profileId: readActiveProfileId(),
        profileKind: readActiveProfileKind(),
      })) {
        return;
      }
      if (info && info.directDownloadUrl) {
        triggerDirectDownload(info.directDownloadUrl, info.fileName, {
          tmdbId: item.tmdbId || item.id || itemId,
          title: item.title,
          type: "series",
          season: selectedSeason,
          episode: epNum,
          posterUrl: item.posterUrl || item.imageUrl,
          backdropUrl: item.backdropUrl,
          quality: "HD",
          isAnime: isAnimeItem,
          audio: info.audio,
          certification,
          adult: item.adult === true || tmdbDetails?.adult === true,
          downloadUrls: info.downloadUrls,
          downloadCandidateAudios: info.downloadCandidateAudios,
          intentProfileId: intent.profileId,
          intentProfileKind: intent.profileKind
        });
      } else {
        alert("Download indisponível para este episódio no momento.");
      }
    } catch (err) {
      console.warn("Download check failed", err);
    } finally {
      setTimeout(() => setDownloadingEp(null), 1500);
    }
    });
  }, [effectiveTmdbId, selectedSeason, item, itemId, guardDownload, kidsGate]);

  // Gates do cast (item 3): plano, kids e telas — cast não escapa de
  // nenhum. Plano vencido/sem acesso abre o paywall (nunca seletor de
  // TV); kids fora do gate não transmite; acquire antes do seletor.
  // Bloqueado mostra overlay; revogado depois encerra o cast.
  const castPlanAllowed = React.useCallback((): boolean => canStartPlayback({
    ...castAccessRef.current,
    isDevEnvironment: isAiStudioOrDevEnvironment(),
  }), []);
  const openCastWithLease = React.useCallback(async (
    url: string,
    details?: { mediaType: 'movie' | 'series', tmdbId: number, imdbId?: string, season?: number, episode?: number },
    takeover = false,
  ): Promise<boolean> => {
    if (readActiveProfileKind() === "kids" && kidsGate !== "allowed") return false;
    if (!castPlanAllowed()) {
      onRequirePlan?.();
      return false;
    }
    lastCastRef.current = { url, details };
    // Legenda externa (item 5): áudio legendado provado ou anime
    // busca o VTT PT-BR em paralelo com o lease; a URL vai ao
    // CastModal e, sem URL utilizável, ele avisa em vez de silenciar.
    const subtitleWanted = isAnimeItem
      || getAudioHint(Number(details?.tmdbId || effectiveTmdbId), details?.mediaType === 'series' ? 'tv' : 'movie') === 'sub';
    setCastSubtitle({ url: null, wanted: subtitleWanted });
    if (subtitleWanted && details?.tmdbId) {
      const mappedSub = details.mediaType === 'series'
        ? mapSourceEpisodeToTmdb(Number(details.tmdbId), details.season || 1, details.episode || 1)
        : null;
      const params = new URLSearchParams({
        tmdb: String(details.tmdbId),
        type: details.mediaType === 'series' ? 'tv' : 'movie',
        lang: 'pt-BR',
        ...(mappedSub
          ? { season: String(mappedSub.season), episode: String(mappedSub.episode) }
          : {}),
      });
      void fetch(`${getApiBaseUrl()}/api/subtitles?${params.toString()}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((data: any) => {
          const raw = typeof data?.url === 'string' ? data.url
            : typeof data?.alternatives?.[0]?.url === 'string' ? data.alternatives[0].url : null;
          if (raw) {
            setCastSubtitle({
              url: raw.startsWith('/') ? `${getApiBaseUrl()}${raw}` : raw,
              wanted: true,
            });
          }
        })
        .catch(() => { /* sem legenda: CastModal avisa pelo wanted */ });
    }
    const lease = await acquirePlaybackLease("cast", "cast", {
      takeover,
      onRevoked: (active, reason) => {
        castStartedRef.current = false;
        void import("../components/CastModal")
          .then((m) => m.endCastSession())
          .catch(() => {});
        setCastScreenPrompt({ variant: "revoked", active, reason });
      },
    });
    if (lease.status === "blocked") {
      setCastScreenPrompt({ variant: "blocked", active: lease.active, reason: lease.reason });
      return false;
    }
    // Trocou p/ kids ou o plano venceu durante o acquire: seletor não
    // abre e a vaga volta (cast não nasce fora dos gates).
    if ((readActiveProfileKind() === "kids" && kidsGate !== "allowed") || !castPlanAllowed()) {
      releasePlaybackLease("cast");
      if (!castPlanAllowed()) onRequirePlan?.();
      return false;
    }
    // Seletor aberto ainda não é cast tocando: o checker de "cast
    // acabou" só entra quando o cast inicia (markCastStarted no
    // CastModal; senão o heartbeat liberaria a vaga com o seletor
    // aberto após uma revogação). Com cast anterior ainda tocando,
    // mantém o checker de módulo: zerar aqui prendia o lease se a
    // TV desconectasse depois de navegar p/ fora dos Detalhes.
    if (!castStartedRef.current) setPlaybackLeaseStillActive("cast", null);
    // TV vai tocar: pausa VOD/Live locais deste aparelho (mini).
    pauseLocalMiniPlayers();
    setCastScreenPrompt(null);
    setCastUrl(url);
    setCastMediaDetails(details);
    return true;
  }, [kidsGate, castPlanAllowed, onRequirePlan, isAnimeItem, effectiveTmdbId]);

  const handleEpisodeCast = React.useCallback((epNum: number) => {
    if (kidsGate !== "allowed") return;
    const epUrl = `https://v1.watchplay.shop/tvshow/${effectiveTmdbId}/${selectedSeason}/${epNum}`;
    void openCastWithLease(epUrl, {
      mediaType: 'series',
      tmdbId: Number(effectiveTmdbId),
      imdbId: item.imdbId,
      season: selectedSeason,
      episode: epNum
    });
  }, [effectiveTmdbId, selectedSeason, item.imdbId, kidsGate, openCastWithLease]);

  const handleEpisodeReport = React.useCallback((epNum: number) => {
    setReportEpisodeInfo(`Temporada ${selectedSeason} - Episódio ${epNum}`);
    setIsReportModalOpen(true);
  }, [selectedSeason]);

  // "Parecido com esse": somente recommendations/similar do TMDB para
  // este título (já filtrados por disponibilidade). Sem completar com
  // catálogo genérico — se o TMDB não devolver nada, a seção some.
  const similarItems = React.useMemo(() => {
    const list: CatalogItem[] = [];
    const seen = new Set<string>([
      `${item.type}:${item.id}`,
      `${item.type}:${Number(item.tmdbId)}`,
    ]);
    for (const sim of tmdbSimilar) {
      const key = `${sim.type}:${sim.tmdbId || sim.id}`;
      if (seen.has(key)) continue;
      if (kidsProfile && !(isAllowedForKids(sim as any) && isKidsSafe(sim as any))) continue;
      seen.add(key);
      list.push(sim);
      if (list.length >= 6) break;
    }
    return list;
  }, [tmdbSimilar, item.id, item.tmdbId, item.type, kidsProfile]);

  const handleSimilarClick = (sim: CatalogItem) => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    onItemClick(sim.id, sim);
  };

  // Trailer ativo = selecionado que ainda não falhou no embed; se o
  // selecionado bloqueou, o primeiro candidato são assume. Todos
  // bloqueados => activeTrailer null (botão/seção somem, modal mostra
  // "indisponível" em vez de iframe quebrado).
  const trailerCandidates = trailerVideosList.length > 0
    ? trailerVideosList
    : trailerVideo ? [trailerVideo] : [];
  const failedTrailerKeySet = new Set(failedTrailerKeys);
  const activeTrailerIndex = trailerCandidates[selectedTrailerIndex] &&
      !failedTrailerKeySet.has(trailerCandidates[selectedTrailerIndex].key)
    ? selectedTrailerIndex
    : trailerCandidates.findIndex((t) => !failedTrailerKeySet.has(t.key));
  const activeTrailer = activeTrailerIndex >= 0 ? trailerCandidates[activeTrailerIndex] : null;
  const trailerPlaybackRef = useRef({ candidates: trailerCandidates, activeIndex: activeTrailerIndex, failedKeys: failedTrailerKeys });
  trailerPlaybackRef.current = { candidates: trailerCandidates, activeIndex: activeTrailerIndex, failedKeys: failedTrailerKeys };

  // Handshake da API do YouTube: sem "listening" o iframe com
  // enablejsapi=1 não emite onStateChange/onError p/ a página.
  const registerTrailerIframe = React.useCallback((frame: HTMLIFrameElement | null) => {
    const send = () => {
      try {
        frame?.contentWindow?.postMessage(
          JSON.stringify({ event: "listening", id: "play-infinity-trailer", channel: "widget" }),
          "https://www.youtube.com",
        );
      } catch { /* iframe trocando */ }
    };
    send();
    // O player pode ainda não estar escutando no onLoad: repete.
    window.setTimeout(send, 500);
    window.setTimeout(send, 1500);
  }, []);

  const pauseInlineTrailer = React.useCallback(() => {
    try {
      inlineTrailerIframeRef.current?.contentWindow?.postMessage(
        JSON.stringify({ event: "command", func: "pauseVideo", args: [] }),
        "https://www.youtube.com",
      );
    } catch { /* iframe trocando */ }
  }, []);

  // Abrir o trailer pausa mini VOD + mini Live (mesmos eventos do
  // cast) e o trailer inline, senão os áudios se sobrepõem. Fechar
  // NÃO retoma sozinho: padrão do app (cast não retoma; screen-limit
  // só retoma no "Continuar aqui") e retomar despausaria mini que o
  // próprio usuário tinha pausado — ele retoma no mini, visível.
  const openTrailerModal = React.useCallback(() => {
    pauseLocalMiniPlayers();
    pauseInlineTrailer();
    setIsTrailerModalOpen(true);
  }, [pauseInlineTrailer]);

  useEffect(() => {
    const onYoutubeMessage = (event: MessageEvent) => {
      if (event.origin !== "https://www.youtube.com") return;
      const frames = [inlineTrailerIframeRef.current, modalTrailerIframeRef.current];
      if (!frames.some((frame) => frame?.contentWindow && frame.contentWindow === event.source)) return;
      const message = parseYoutubePlayerMessage(event.data);
      // Trailer inline tocando (play manual) também cala os minis.
      if (isYoutubePlayingMessage(message)) {
        pauseLocalMiniPlayers();
        return;
      }
      // Embed bloqueado/removido: marca e pula p/ o próximo
      // candidato ranqueado (cobre reserva oficial e trailer TMDB).
      if (isYoutubeEmbedBlockedError(message)) {
        const { candidates, activeIndex, failedKeys } = trailerPlaybackRef.current;
        const current = candidates[activeIndex];
        if (!current) return;
        const failed = new Set([...failedKeys, current.key]);
        setFailedTrailerKeys([...failed]);
        const next = nextTrailerIndexAfterError({
          keys: candidates.map((t) => t.key),
          currentIndex: activeIndex,
          failedKeys: failed,
        });
        if (next !== null) setSelectedTrailerIndex(next);
      }
    };
    window.addEventListener("message", onYoutubeMessage);
    return () => window.removeEventListener("message", onYoutubeMessage);
  }, []);

  return (
    <div className="flex-1 w-full flex flex-col z-20 relative min-h-screen bg-[#0a0a0a] animate-in fade-in duration-500">
      
      {/* Hero Cover Cinematográfico */}
      <div className="relative w-full min-h-[82vh] md:min-h-[88vh] lg:min-h-[92vh] flex flex-col justify-end group overflow-hidden">
        {honestImage(displayBackdrop) ? (
          <img
            src={honestImage(displayBackdrop)}
            alt={item.title}
            decoding="async"
            className="absolute inset-0 w-full h-full object-cover object-center scale-105 transition-transform duration-1000"
            onError={(e) => {
              e.currentTarget.onerror = null;
              e.currentTarget.style.display = 'none';
            }}
          />
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-neutral-800 via-neutral-900 to-black" aria-hidden="true" />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-[#0a0a0a] via-[#0a0a0a]/60 to-transparent pointer-events-none"></div>
        <div className="absolute inset-0 bg-gradient-to-r from-[#0a0a0a] via-[#0a0a0a]/50 to-transparent pointer-events-none"></div>
        <div className="absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-black/60 via-black/25 to-transparent pointer-events-none"></div>
        
        {/* Back Button */}
        <button 
          onClick={onBack}
          className="absolute top-[calc(var(--pi-safe-top)+5rem)] left-4 sm:top-[calc(var(--pi-safe-top)+6rem)] sm:left-6 lg:top-28 lg:left-12 z-40 flex items-center gap-2 text-xs md:text-sm font-bold text-white px-4 py-2.5 rounded-full bg-black/70 hover:bg-orange-600 border border-white/15 hover:border-orange-500 shadow-2xl backdrop-blur-md transition-all duration-300 hover:scale-105 active:scale-95 cursor-pointer group"
          title="Voltar para a página anterior"
        >
          <ArrowLeft className="w-4 h-4 group-hover:-translate-x-1 transition-transform" />
          <span>Voltar</span>
        </button>

        {/* Informações do Filme/Série sobre o Hero (Com pt seguro para nunca sobrepor o menu superior fixo) */}
        <div className="relative z-10 w-full flex flex-col justify-end flex-1 px-4 pt-28 sm:pt-32 md:pt-36 lg:pt-40 pb-10 md:px-12 md:pb-16 mx-auto max-w-7xl">
          <div className="mt-auto max-w-4xl pi-site-hero-in">
            {/* Tag TMDB / Tipo */}
            <div className="flex items-center gap-2.5 mb-4 flex-wrap">
              <span className="px-3 py-1 bg-orange-600/30 text-orange-400 border border-orange-500/40 rounded-full text-xs font-black tracking-wider uppercase">
                {isSeries ? 'Série Oficial' : 'Filme Oficial'}
              </span>
              {isDoramaItem && (
                <span className="px-3 py-1 bg-pink-600/30 text-pink-400 border border-pink-500/40 rounded-full text-xs font-black tracking-wider uppercase">
                  Dorama Coreano
                </span>
              )}
              {isFutureRelease && (
                <span className="px-3 py-1 bg-sky-600/30 text-sky-300 border border-sky-500/40 rounded-full text-xs font-black tracking-wider uppercase">
                  Em breve{releaseDateLabel ? ` • ${releaseDateLabel}` : ''}
                </span>
              )}
              {isCamForItem(item) && (
                <span className="px-3 py-1 bg-amber-500/25 text-amber-300 border border-amber-500/50 rounded-full text-xs font-black uppercase tracking-wider flex items-center gap-1.5 shadow-[0_0_12px_rgba(245,158,11,0.3)]">
                  <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse"></span>
                  CAM • Imagem de Cinema
                </span>
              )}
            </div>

            <h1 className="text-4xl md:text-6xl lg:text-7xl font-black text-white tracking-tighter uppercase drop-shadow-[0_4px_24px_rgba(0,0,0,0.9)] leading-[0.95] mb-5">
              {item.title}
            </h1>

            {/* Metadados */}
            <div className="flex flex-wrap items-center gap-3 md:gap-4 text-sm md:text-base font-semibold text-neutral-200 mb-6 drop-shadow-md">
              {voteRating && (
                <span className="text-orange-500 font-bold flex items-center gap-1">
                  <Star className="w-4 h-4 fill-orange-500" />
                  {voteRating.replace(' ★', '')}
                </span>
              )}
              {year && <span>{year}</span>}
              {(certification || certRating) && (
                <span className="px-2 py-0.5 border border-neutral-600 rounded text-xs text-neutral-300 font-bold" title="Classificação indicativa">{certification || certRating}</span>
              )}
              {duration && <span>{duration}</span>}
              {item.provider && (
                <span className="text-xs uppercase tracking-wider text-neutral-400">{item.provider}</span>
              )}
            </div>

            {/* Ações de Reprodução e Opções */}
            <div className="flex flex-col gap-3 md:gap-4 mb-2 max-w-xl">
              {kidsBlocked && (
                <div role="note" className="rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
                  Este título{certification ? ` tem classificação ${certification}` : ""} e não está
                  disponível no perfil criança. Troque para um perfil adulto para assistir.
                </div>
              )}
              {isFutureRelease && releaseDateLabel && (
                <span className="text-xs font-semibold text-sky-300">
                  Estreia em {releaseDateLabel} — ainda não disponível para assistir.
                </span>
              )}
              {/* Botão Principal: Continuar (com progresso) ou Assistir.
                  Kids bloqueado: sem botão; pending: desabilitado até a
                  classificação resolver (sem spinner de tela). */}
              {!kidsBlocked && (
              <button
                onClick={handleMainPlay}
                disabled={mainCtaBlocked}
                aria-disabled={mainCtaBlocked || undefined}
                className="w-full sm:w-fit min-w-[280px] flex items-center justify-center gap-3 bg-orange-600 hover:bg-orange-500 text-white font-bold py-3.5 md:py-4 px-8 md:px-10 rounded-full transition-all text-base md:text-lg shadow-[0_0_25px_rgba(234,88,12,0.5)] cursor-pointer hover:scale-105 active:scale-95 disabled:opacity-60 disabled:cursor-wait disabled:hover:scale-100"
              >
                <Play className="w-5 h-5 md:w-6 md:h-6 fill-current" />
                {kidsPending
                  ? "Verificando classificação…"
                  : isFutureRelease
                    ? `Em breve${releaseDateLabel ? ` • ${releaseDateLabel}` : ''}`
                    : seasonsCtaBlocked
                      ? seasonsDisplay.kind === 'skeleton'
                        ? "Verificando temporadas…"
                        : "Temporadas não confirmadas"
                      : mainCtaLabel}
              </button>
              )}
              {!kidsBlocked && hasResume && !isFutureRelease && (
                <button
                  onClick={handleRestartPlay}
                  className="w-full sm:w-fit flex items-center justify-center gap-2 bg-white/10 hover:bg-white/20 text-white font-semibold py-2.5 px-6 rounded-full transition-all text-sm border border-white/20 hover:border-white/40 cursor-pointer backdrop-blur-md active:scale-95"
                  title="Abrir do início sem apagar o progresso salvo até tocar"
                >
                  Reassistir do início
                </button>
              )}

              {/* Botões Secundários: Grid de 2 ou 3 colunas para organização */}
              <div className="flex flex-wrap items-center gap-3 w-full">
                
                {/* Botão Reportar Bug */}
                <button
                  onClick={() => {
                    setReportEpisodeInfo(isSeries ? `Temporada ${selectedSeason}` : undefined);
                    setIsReportModalOpen(true);
                  }}
                  className="flex items-center justify-center gap-2 bg-red-600/20 hover:bg-red-600/30 text-red-400 hover:text-red-300 font-bold py-3.5 px-6 rounded-full transition-all text-sm border border-red-500/40 hover:border-red-500/70 cursor-pointer backdrop-blur-md hover:scale-105 active:scale-95 shadow-lg group"
                  title="Reportar problema de reprodução"
                >
                  <Bug className="w-4 h-4 text-red-400 group-hover:scale-110 transition-transform" />
                  <span>Reportar Erro</span>
                </button>
                
                {/* Botão Baixar Filme (Disponível via MixDrop + Oracle VPS) */}
                {!isSeries && kidsGate === "allowed" && (
                  isCheckingDownload ? (
                    <button disabled className="flex items-center justify-center gap-2.5 bg-blue-600/10 text-blue-400/50 font-bold py-3.5 px-6 rounded-full text-sm border border-blue-500/20 cursor-not-allowed backdrop-blur-md">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Verificando...</span>
                    </button>
                  ) : movieDownloadInfo?.available && movieDownloadInfo.directDownloadUrl ? (
                    <button
                      type="button"
                      onClick={() => guardDownload(() => {
                        if (!movieDownloadInfo.directDownloadUrl) return;
                        // Gate já garante mesmo perfil/conta do clique
                        // (pending amarrado); intenção segue p/ o commit.
                        const intent = { profileId: readActiveProfileId(), profileKind: readActiveProfileKind() };
                        setIsDownloading(true);
                        triggerDirectDownload(movieDownloadInfo.directDownloadUrl, movieDownloadInfo.fileName, {
                          tmdbId: item.tmdbId || item.id || itemId,
                          title: item.title,
                          type: "movie",
                          posterUrl: item.posterUrl || item.imageUrl,
                          backdropUrl: item.backdropUrl,
                          quality: item.quality || "HD",
                          isAnime: isAnimeItem,
                          audio: movieDownloadInfo.audio,
                          certification,
                          adult: item.adult === true || tmdbDetails?.adult === true,
                          downloadUrls: movieDownloadInfo.downloadUrls,
                          downloadCandidateAudios: movieDownloadInfo.downloadCandidateAudios,
                          intentProfileId: intent.profileId,
                          intentProfileKind: intent.profileKind
                        });
                        setTimeout(() => setIsDownloading(false), 4000);
                      })}
                      disabled={isDownloading}
                      className="flex items-center justify-center gap-2 bg-blue-600/20 hover:bg-blue-600/30 text-blue-400 hover:text-blue-300 font-bold py-3.5 px-6 rounded-full transition-all text-sm border border-blue-500/40 hover:border-blue-500/70 cursor-pointer backdrop-blur-md hover:scale-105 active:scale-95 shadow-lg group"
                      title="Baixar filme em alta definição"
                    >
                      {isDownloading ? (
                        <Loader2 className="w-4 h-4 animate-spin text-blue-400" />
                      ) : (
                        <Download className="w-4 h-4 text-blue-400 group-hover:scale-110 transition-transform" />
                      )}
                      <span>{isDownloading ? "Iniciando..." : "Baixar"}</span>
                      <span className="px-1.5 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30 text-[9px] font-black uppercase">
                        HD
                      </span>
                    </button>
                  ) : null
                )}

                {/* Botão Transmitir Filme para a TV */}
                {!isSeries && kidsGate === "allowed" && (
                  <button
                    type="button"
                    onClick={() => {
                      const targetPlayerUrl = `https://v1.watchplay.shop/movie/${item.imdbId || effectiveTmdbId}`;
                      void openCastWithLease(targetPlayerUrl, {
                        mediaType: 'movie',
                        tmdbId: Number(effectiveTmdbId),
                        imdbId: item.imdbId
                      });
                    }}
                    className="flex items-center justify-center gap-2 bg-orange-500/10 hover:bg-orange-500/20 text-orange-400 hover:text-orange-300 font-bold py-3.5 px-6 rounded-full transition-all text-sm border border-orange-500/30 hover:border-orange-500/50 cursor-pointer backdrop-blur-md hover:scale-105 active:scale-95 shadow-lg group"
                    title="Transmitir para Smart TV"
                  >
                    <Cast className="w-4 h-4 text-orange-400 group-hover:scale-110 transition-transform" />
                    <span>Transmitir</span>
                  </button>
                )}

                {/* Botão Assistir Trailer */}
                {kidsGate !== "allowed" ? null : loadingTrailer ? (
                  <button disabled className="flex items-center justify-center gap-2 bg-white/5 text-white/40 font-bold py-3.5 px-6 rounded-full text-sm border border-white/10 cursor-not-allowed backdrop-blur-md">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Trailer...</span>
                  </button>
                ) : activeTrailer ? (
                  (() => {
                    return (
                      <button 
                        tabIndex={0} 
                        role="button" 
                        onClick={openTrailerModal}
                        className="flex items-center justify-center gap-2 bg-white/10 hover:bg-white/20 text-white font-bold py-3.5 px-6 rounded-full transition-all text-sm border border-white/20 hover:border-white/40 cursor-pointer backdrop-blur-md hover:scale-105 active:scale-95 shadow-lg group"
                        title="Assistir trailer oficial"
                      >
                        <Film className="w-4 h-4 text-orange-400 group-hover:scale-110 transition-transform" />
                        <span>Trailer</span>
                        {activeTrailer?.isDubbed ? (
                          <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[9px] font-black uppercase">
                            Dub
                          </span>
                        ) : activeTrailer?.isSubtitled ? (
                          <span className="px-1.5 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30 text-[9px] font-black uppercase">
                            Leg
                          </span>
                        ) : activeTrailer?.locale?.startsWith('pt') ? (
                          <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[9px] font-black uppercase">
                            {activeTrailer.locale === 'pt' ? 'PT' : activeTrailer.locale}
                          </span>
                        ) : null}
                      </button>
                    );
                  })()
                ) : null}

                {/* Botão Favorito */}
                <button 
                  onClick={() => { if (isFavorite || kidsGate === "allowed") handleToggleFavorite(); }}
                  className={`w-12 h-12 shrink-0 flex items-center justify-center rounded-full transition-all border backdrop-blur-md cursor-pointer ${isFavorite ? 'bg-orange-600/30 border-orange-500 text-orange-500 shadow-[0_0_20px_rgba(234,88,12,0.4)]' : 'bg-neutral-900/60 hover:bg-neutral-800 border-white/10 text-neutral-400 hover:text-white'}`}
                  title={isFavorite ? "Remover dos Favoritos / Deixar de Seguir" : "Adicionar aos Favoritos"}
                >
                  <span key={favPopNonce} className={`inline-flex${favPopNonce ? ' pi-site-fav-pop' : ''}`}>
                    {isFavorite ? <BookmarkCheck className="w-5 h-5 fill-current" /> : <Bookmark className="w-5 h-5" />}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Conteúdo Principal / Colunas */}
      <div className="pi-site-content-in max-w-7xl mx-auto px-4 md:px-12 pb-24 w-full grid grid-cols-1 lg:grid-cols-3 gap-10 lg:gap-14 relative z-30 pt-8">
        
        {/* Coluna Esquerda: Poster oficial e detalhes completos */}
        <div className="lg:col-span-2 space-y-10">

          {/* BANNER DE CRONOGRAMA DE EPISÓDIOS (Se for série com agendamento) */}
          {isSeries && SERIES_EPISODE_SCHEDULE[Number(effectiveTmdbId)] && (
            <div className="pi-site-card-in bg-gradient-to-r from-[#171412] via-[#1a1512] to-[#121212] border border-orange-500/30 rounded-2xl p-5 md:p-6 shadow-xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 rounded-xl bg-orange-600/20 text-orange-500 border border-orange-500/30 flex items-center justify-center shrink-0 shadow-[0_0_15px_rgba(234,88,12,0.2)]">
                  <CalendarDays className="w-6 h-6" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-[10px] font-black uppercase tracking-wider text-orange-500">
                      Agenda de Lançamentos
                    </span>
                    <span className="px-2 py-0.2 rounded-full bg-orange-500/10 text-orange-400 border border-orange-500/20 text-[10px] font-semibold">
                      {SERIES_EPISODE_SCHEDULE[Number(effectiveTmdbId)].length} episódios programados
                    </span>
                  </div>
                  <h4 className="font-bold text-white text-base mt-0.5">
                    Próximo: {SERIES_EPISODE_SCHEDULE[Number(effectiveTmdbId)][0]?.episodeTitle}
                  </h4>
                  <p className="text-xs text-neutral-400 mt-0.5">
                    {SERIES_EPISODE_SCHEDULE[Number(effectiveTmdbId)][0]?.dayOfWeek} às {SERIES_EPISODE_SCHEDULE[Number(effectiveTmdbId)][0]?.airTime} • {isFavorite ? 'Série salva nos seus Favoritos' : 'Favorite a série para seguir'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2.5 w-full sm:w-auto shrink-0">
                {!isFavorite && (
                  <button
                    onClick={() => { if (isFavorite || kidsGate === "allowed") handleToggleFavorite(); }}
                    className="pi-site-chip-pop flex-1 sm:flex-initial px-4 py-2.5 rounded-full bg-orange-600/20 hover:bg-orange-600/30 text-orange-400 border border-orange-500/30 text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <Bookmark className="w-3.5 h-3.5" />
                    <span>+ Seguir Série</span>
                  </button>
                )}
                {onNavigateToCalendar && (
                  <button
                    onClick={onNavigateToCalendar}
                    className="flex-1 sm:flex-initial px-4 py-2.5 rounded-full bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold shadow-[0_0_15px_rgba(234,88,12,0.3)] transition-all cursor-pointer flex items-center justify-center gap-1.5"
                  >
                    <Calendar className="w-3.5 h-3.5" />
                    <span>Ver Calendário</span>
                  </button>
                )}
              </div>
            </div>
          )}
          
          {/* Card com Poster e Sinopse */}
          <div style={{ '--pi-delay': '60ms' } as React.CSSProperties} className="pi-site-card-in flex flex-col sm:flex-row gap-6 items-start bg-[#121212] border border-neutral-800/80 p-6 rounded-2xl shadow-xl">
            <div className="w-36 sm:w-44 shrink-0 rounded-xl overflow-hidden shadow-2xl border border-neutral-700 mx-auto sm:mx-0">
              {honestImage(displayPoster) ? (
                <img
                  src={honestImage(displayPoster)}
                  alt={item.title}
                  loading="lazy"
                  decoding="async"
                  className="w-full h-auto object-cover aspect-[2/3]"
                  onError={(e) => handlePosterError(e, displayBackdrop)}
                />
              ) : (
                <div className="w-full aspect-[2/3] bg-gradient-to-br from-neutral-800 via-neutral-900 to-black flex flex-col items-center justify-center gap-2 px-3 text-center" aria-hidden="true">
                  <Film className="w-8 h-8 text-neutral-600" />
                  <span className="text-xs font-bold text-neutral-400 line-clamp-3">{item.title}</span>
                </div>
              )}
            </div>
            <div className="flex-1 space-y-4">
              <div className="flex items-center gap-2">
                <span className="text-xs font-bold uppercase tracking-widest text-orange-500">
                  {synopsisEnText ? 'Sinopse em inglês (sem tradução disponível)' : 'Sinopse Oficial'}
                </span>
                {loadingTmdb && <Loader2 className="w-3 h-3 text-orange-500 animate-spin" />}
              </div>
              <p className="text-base sm:text-lg text-neutral-200 leading-relaxed font-normal">
                {synopsis}
              </p>
              
              <div className="flex flex-wrap gap-2 pt-2">
                {currentGenres.map((g, idx) => (
                  <span key={`${g}-${idx}`} style={{ '--pi-delay': `${Math.min(idx, 7) * 35}ms` } as React.CSSProperties} className="pi-site-card-in inline-block px-3 py-1 bg-[#1c1c1c] border border-neutral-800 rounded-lg text-xs font-medium text-neutral-300">
                    {g}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* Se for série: Lista de Temporadas e Episódios */}
          {isSeries && (
            <div className="pi-site-drawer-in bg-[#121212] border border-neutral-800/80 rounded-2xl p-6 space-y-5 shadow-xl">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
                <div className="flex items-start sm:items-center justify-between sm:justify-start gap-2 w-full sm:w-auto">
                  <div className="flex items-center gap-2 shrink-0">
                    <Tv className="w-5 h-5 text-orange-500 shrink-0" />
                    <h3 className="text-lg font-bold text-white leading-tight">Episódios & Temporadas</h3>
                  </div>
                  <span className="text-[11px] px-2.5 py-1 rounded-full bg-neutral-800 text-neutral-300 font-medium whitespace-nowrap shrink-0">
                    {/* Removido: contador "X de Y assistidos" */}
                  </span>
                </div>
                
                {seasonsDisplay.kind === 'ready' && (
                <div className="flex items-center gap-2.5 min-w-0 max-w-full">
                  {/* Botão Marcar Temporada como Vista (Largura padronizada sem layout shift) */}
                  <button
                    tabIndex={0} role="button" onClick={() => {
                      const fullyWatched = isSeasonFullyWatched(effectiveTmdbId, selectedSeason, totalSeasonEpisodes, releasedEpisodeNumbers);
                      markSeasonWatched(effectiveTmdbId, selectedSeason, totalSeasonEpisodes, !fullyWatched, releasedEpisodeNumbers);
                      if (!fullyWatched) setSeasonCheckNonce(n => n + 1);
                    }}
                    className={`shrink-0 justify-center px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 border backdrop-blur-sm active:scale-95 ${
                      isSeasonFullyWatched(effectiveTmdbId, selectedSeason, totalSeasonEpisodes, releasedEpisodeNumbers)
                        ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/25 shadow-[0_0_12px_rgba(16,185,129,0.15)]"
                        : "bg-white/5 text-neutral-300 border-white/10 hover:bg-white/10 hover:text-white hover:border-white/20"
                    }`}
                    title="Marcar ou desmarcar todos os episódios desta temporada como vistos"
                  >
                    <span key={seasonCheckNonce} className={`inline-flex${seasonCheckNonce ? ' pi-site-check-pop' : ''}`}>
                      <Check className={`w-3.5 h-3.5 ${isSeasonFullyWatched(effectiveTmdbId, selectedSeason, totalSeasonEpisodes, releasedEpisodeNumbers) ? "text-emerald-400 stroke-[3]" : "text-neutral-400"}`} />
                    </span>
                    <span>
                      {isSeasonFullyWatched(effectiveTmdbId, selectedSeason, totalSeasonEpisodes, releasedEpisodeNumbers) ? `T${selectedSeason} Vista` : `Marcar T${selectedSeason}`}
                    </span>
                  </button>

                  {/* Seletor de Temporadas com Scrollbar Bonita, Suporte a Roda do Mouse e Setas */}
                  <div className="relative flex items-center min-w-0 max-w-full">
                    {availableSeasons.length > 5 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (seasonsScrollRef.current) {
                            seasonsScrollRef.current.scrollBy({ left: -140, behavior: 'smooth' });
                          }
                        }}
                        className="flex items-center justify-center w-6 h-6 rounded-lg bg-black/60 hover:bg-white/10 text-neutral-400 hover:text-white border border-white/10 shrink-0 mr-1 cursor-pointer transition-all active:scale-90"
                        title="Rolar temporadas para a esquerda"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                    )}

                    <div
                      ref={seasonsScrollRef}
                      onWheel={(e) => {
                        if (e.deltaY !== 0) {
                          e.currentTarget.scrollLeft += e.deltaY;
                        }
                      }}
                      className="flex items-center gap-1.5 overflow-x-auto season-scrollbar bg-black/40 p-1 pb-2 rounded-xl border border-white/5 max-w-full min-w-0 scroll-smooth"
                    >
                      {availableSeasons.map(s => {
                        const tmdbEpCount = tmdbDetails?.seasons?.find(season => season.season_number === s)?.episode_count || 0;
                        const seasonEpCount = (s === selectedSeason && totalSeasonEpisodes > 0)
                          ? totalSeasonEpisodes
                          : Math.max(knownSeasonCounts[s] || 0, tmdbEpCount || 0);
                        // Contagem desconhecida não vira 6: temporada de 24
                        // com 6 assistidos ganhava o selo de concluída.
                        const seasonDone = isSeasonFullyWatched(effectiveTmdbId, s, seasonEpCount);
                        const isCurrent = selectedSeason === s;
                        return (
                          <button
                            key={s}
                            ref={isCurrent ? currentSeasonButtonRef : undefined}
                            onClick={() => {
                              userManuallySelectedSeasonRef.current = true;
                              autoSeasonResolvedForIdRef.current = String(effectiveTmdbId || '');
                              setSelectedSeason(s);
                            }}
                            className={`relative px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 shrink-0${isCurrent ? ' pi-site-chip-pop' : ''} ${
                              isCurrent
                                ? 'bg-gradient-to-r from-orange-600 to-amber-600 text-white shadow-md shadow-orange-600/30 font-extrabold'
                                : seasonDone
                                  ? 'bg-emerald-950/40 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-900/50'
                                  : 'text-neutral-400 hover:text-white hover:bg-white/5'
                            }`}
                            title={seasonDone ? `Temporada ${s} (Assistida)` : `Temporada ${s}`}
                          >
                            <span>T{s}</span>
                            {seasonDone && (
                              <span key={isCurrent ? seasonCheckNonce : 0} className={`inline-flex${isCurrent && seasonCheckNonce ? ' pi-site-check-pop' : ''}`}>
                                <Check className={`w-3 h-3 ${isCurrent ? "text-white" : "text-emerald-400"} stroke-[3]`} />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {availableSeasons.length > 5 && (
                      <button
                        type="button"
                        onClick={() => {
                          if (seasonsScrollRef.current) {
                            seasonsScrollRef.current.scrollBy({ left: 140, behavior: 'smooth' });
                          }
                        }}
                        className="flex items-center justify-center w-6 h-6 rounded-lg bg-black/60 hover:bg-white/10 text-neutral-400 hover:text-white border border-white/10 shrink-0 ml-1 cursor-pointer transition-all active:scale-90"
                        title="Rolar temporadas para a direita"
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
                )}
              </div>

              {/* Sincronizando disponibilidade: skeleton no lugar das
                  temporadas/episódios — nunca temporada que some depois. */}
              {seasonsDisplay.kind === 'skeleton' && (
                <div className="space-y-3" role="status" aria-label="Carregando temporadas disponíveis">
                  <div className="flex gap-1.5">
                    {[0, 1, 2].map((i) => (
                      <div key={i} className="h-8 w-14 rounded-lg bg-white/5 pi-site-skeleton" />
                    ))}
                  </div>
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="h-20 rounded-2xl bg-white/5 pi-site-skeleton" />
                  ))}
                </div>
              )}
              {seasonsDisplay.kind === 'inconclusive' && (
                <div className="pi-site-empty-in py-4 text-sm text-neutral-400 space-y-3" role="status">
                  <p>Não foi possível confirmar as temporadas disponíveis para assistir agora.</p>
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogSeasonsState(null);
                      setSeasonsRetryNonce((n) => n + 1);
                    }}
                    className="min-h-[44px] px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-neutral-200 transition-colors cursor-pointer"
                  >
                    Tentar novamente
                  </button>
                </div>
              )}

              {/* Lista de episódios da temporada selecionada */}
              {seasonsDisplay.kind === 'ready' && loadingSeason && (
                <div className="flex items-center justify-center py-4 text-orange-400 gap-2 text-xs font-medium bg-white/5 rounded-xl">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Carregando episódios da Temporada {selectedSeason}...</span>
                </div>
              )}
              {seasonsDisplay.kind === 'ready' && !loadingSeason && currentEpisodes.length === 0 && (
                <p className="pi-site-empty-in py-4 text-sm text-neutral-400" role="status">
                  Não foi possível confirmar a lista de episódios desta temporada. Tente novamente em instantes.
                </p>
              )}

              {seasonsDisplay.kind === 'ready' && (
              <div className="space-y-3">
                {currentEpisodes.slice(0, visibleEpisodeCount).map((ep, epIndex) => {
                  const watched = isEpisodeWatched(effectiveTmdbId, selectedSeason, ep.ep);
                  const isUpcoming = !isEpisodeReleasedRow(ep);
                  const airDateFormatted = formatEpisodeAirDate(ep.airDate);
                  // Progresso salvo na grade POR EPISÓDIO
                  // (getEpisodeResume: todos os episódios com progresso
                  // próprio, não só o mais recente do pointer).
                  // Fallback pelo pointer cobre id divergente/imdb.
                  const epHistory = getEpisodeResume(effectiveTmdbId, 'series', selectedSeason, ep.ep) || (
                    historyEntry &&
                    Number(historyEntry.season) === selectedSeason &&
                    Number(historyEntry.episode) === ep.ep &&
                    !isResumeCompleted(historyEntry)
                      ? historyEntry
                      : null
                  );
                  const epProgress = epHistory
                    ? (Number(epHistory.progressPercent) ||
                        (epHistory.duration ? (epHistory.currentTime / epHistory.duration) * 100 : 0))
                    : undefined;
                  return (
                    <EpisodeListItem
                      key={ep.ep}
                      ep={ep}
                      selectedSeason={selectedSeason}
                      watched={watched}
                      progressPercent={epProgress}
                      remainingLabel={epHistory ? formatRemainingTime(resumeRemainingSeconds(epHistory)) || undefined : undefined}
                      isUpcoming={isUpcoming}
                      airDateFormatted={airDateFormatted}
                      isDownloading={downloadingEp === ep.ep}
                      enterDelayMs={Math.min(epIndex, 9) * 40}
                      checkPopNonce={lastCheckedEp && lastCheckedEp.season === selectedSeason && lastCheckedEp.ep === ep.ep ? lastCheckedEp.nonce : 0}
                      onPrewarm={handleEpisodePrewarm}
                      onPlayEpisode={handleEpisodePlay}
                      onToggleWatched={handleEpisodeToggleWatched}
                      onDownloadEpisode={handleEpisodeDownload}
                      onCastEpisode={handleEpisodeCast}
                      onReportEpisode={handleEpisodeReport}
                    />
                  );
                })}
                {visibleEpisodeCount < currentEpisodes.length && (
                  <div ref={episodesSentinelRef} className="pt-2 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setVisibleEpisodeCount((prev) => Math.min(prev + EPISODE_PAGE_SIZE, currentEpisodes.length))}
                      className="min-h-[44px] px-5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-bold text-neutral-200 transition-colors cursor-pointer"
                    >
                      Mostrar mais episódios ({currentEpisodes.length - visibleEpisodeCount} restantes)
                    </button>
                  </div>
                )}
              </div>
              )}
            </div>
          )}

          {/* Seção Dedicada: Trailer Oficial */}
          {kidsGate === "allowed" && activeTrailer && (() => {
            if (!activeTrailer) return null;
            return (
              <div id="trailer-section" className="pi-site-content-in space-y-4 pt-2">
                <div className="flex items-center gap-3 pb-2 border-b border-neutral-800/60">
                  <div className="w-10 h-10 rounded-xl bg-orange-600/20 text-orange-500 flex items-center justify-center border border-orange-500/30 shrink-0 shadow-[0_0_15px_rgba(234,88,12,0.15)]">
                    <Film className="w-5 h-5 text-orange-400" />
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-white font-bold text-lg">Trailer Oficial</h3>
                      {activeTrailer.isDubbed ? (
                        <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-black uppercase tracking-wider flex items-center gap-1">
                          <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                          {activeTrailer.locale === 'pt-PT' ? 'Dublado PT-PT' : 'Dublado PT-BR'}
                        </span>
                      ) : activeTrailer.isSubtitled ? (
                        <span className="px-2.5 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30 text-[10px] font-black uppercase tracking-wider">
                          {activeTrailer.locale === 'pt-PT' ? 'Legendado (PT-PT)' : activeTrailer.locale === 'pt-BR' ? 'Legendado (PT-BR)' : 'Legendado'}
                        </span>
                      ) : activeTrailer.locale?.startsWith('pt') ? (
                        <span className="px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-black uppercase tracking-wider">
                          {activeTrailer.locale === 'pt' ? 'Português' : activeTrailer.locale}
                        </span>
                      ) : (
                        <span className="px-2.5 py-0.5 rounded-full bg-white/10 text-neutral-300 border border-white/10 text-[10px] font-semibold">
                          Áudio Original
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Player 16:9 Cinematográfico do YouTube */}
                <div className="relative aspect-video w-full rounded-2xl overflow-hidden bg-black border border-neutral-800 shadow-2xl group hover:border-orange-500/40 transition-all">
                  <iframe
                    ref={inlineTrailerIframeRef}
                    onLoad={(e) => registerTrailerIframe(e.currentTarget)}
                    key={`yt-iframe-${activeTrailer.key}`}
                    src={`https://www.youtube.com/embed/${activeTrailer.key}?autoplay=0&rel=0&modestbranding=1&playsinline=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`}
                    title={activeTrailer.name || "Trailer Oficial"}
                    className="w-full h-full border-0"
                    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
                    loading="lazy"
                    referrerPolicy="strict-origin-when-cross-origin"
                  />
                </div>
              </div>
            );
          })()}

          {/* Final da Coluna Principal */}
        </div>

        {/* Coluna Direita: Parecido com esse (TMDB recommendations/similar).
            Sem resultado real, a seção não aparece. Clique abre os
            detalhes do título parecido. */}
        {similarItems.length > 0 && (
        <div className="space-y-6">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-bold text-neutral-400 uppercase tracking-[0.2em]">Parecido com esse</h3>
            <span className="text-xs text-orange-500 font-semibold">TMDB</span>
          </div>
          <div className="grid grid-cols-2 gap-4">
             {similarItems.map((sim, idx) => (
               <div
                 key={`sim-${sim.type}-${sim.id}-${idx}`}
                 tabIndex={0}
                 role="button"
                 aria-label={`Ver detalhes de ${sim.title}`}
                 onClick={() => handleSimilarClick(sim)}
                 onKeyDown={(e) => {
                   if (e.key === "Enter" || e.key === " ") {
                     e.preventDefault();
                     handleSimilarClick(sim);
                   }
                 }}
                 style={{ '--pi-delay': `${Math.min(idx, 7) * 40}ms` } as React.CSSProperties}
                 className="pi-site-card-in relative rounded-xl overflow-hidden border border-neutral-800/80 group cursor-pointer aspect-[2/3] hover:border-orange-500/60 transition-all duration-300 shadow-lg hover:shadow-[0_0_20px_rgba(234,88,12,0.2)] hover:scale-[1.02] active:scale-95"
               >
                  <img 
                    src={sim.posterUrl || sim.imageUrl} 
                    alt={sim.title} 
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500" 
                    loading="lazy" 
                    onError={(e) => handlePosterError(e, sim.backdropUrl)}
                  />
                  {audioBadgeLabel(getAudioHint(sim.id, sim.type === 'series' ? 'tv' : 'movie')) && (
                    <span className={`absolute top-2 left-2 z-10 px-2 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow-md pointer-events-none ${audioBadgeLabel(getAudioHint(sim.id, sim.type === 'series' ? 'tv' : 'movie')) === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
                      {audioBadgeLabel(getAudioHint(sim.id, sim.type === 'series' ? 'tv' : 'movie'))}
                    </span>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/20 to-transparent"></div>
                  
                  {/* Play Overlay */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                    <div className="w-10 h-10 rounded-full bg-orange-600 text-white flex items-center justify-center shadow-lg transform scale-90 group-hover:scale-100 transition-transform">
                      <Play className="w-4 h-4 fill-current ml-0.5" />
                    </div>
                  </div>

                  <span className="absolute bottom-3 inset-x-0 mx-2 text-center font-bold text-xs uppercase text-white drop-shadow-md line-clamp-1">
                    {sim.title}
                  </span>
               </div>
             ))}
          </div>
        </div>
        )}

      </div>

      {/* Modal Cinematográfico de Trailer Oficial.
          Portal no body: ancestral animado (animate-in da raiz) vira
          bloco contêiner do fixed e o painel centra no documento
          inteiro, fora da tela — áudio tocando, só backdrop visível. */}
      {isTrailerModalOpen && createPortal(
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-black/85 backdrop-blur-xl animate-in fade-in duration-200"
          onClick={() => setIsTrailerModalOpen(false)}
        >
          <div 
            className="pi-site-drawer-in relative w-full max-w-4xl bg-neutral-900 border border-neutral-800 rounded-2xl sm:rounded-3xl overflow-hidden shadow-[0_0_50px_rgba(0,0,0,0.8)] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            {(() => {
              return (
                <>
                  <div className="flex items-center justify-between px-4 sm:px-6 py-3.5 border-b border-neutral-800 bg-neutral-950/60 backdrop-blur-md">
                    <div className="flex items-center gap-3 min-w-0 pr-2">
                      <div className="w-8 h-8 rounded-lg bg-orange-600/20 text-orange-500 flex items-center justify-center border border-orange-500/30 shrink-0">
                        <Film className="w-4 h-4 text-orange-400" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <h3 className="text-white font-bold text-sm sm:text-base truncate">
                            {item.title} — Trailer Oficial
                          </h3>
                          {activeTrailer?.isDubbed ? (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold uppercase shrink-0">
                              Dublado
                            </span>
                          ) : activeTrailer?.isSubtitled ? (
                            <span className="px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30 text-[10px] font-bold uppercase shrink-0">
                              Legendado
                            </span>
                          ) : activeTrailer?.locale?.startsWith('pt') ? (
                            <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-[10px] font-bold uppercase shrink-0">
                              {activeTrailer.locale === 'pt' ? 'Português' : activeTrailer.locale}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() => setIsTrailerModalOpen(false)}
                        className="w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-all cursor-pointer hover:scale-105 active:scale-95"
                        title="Fechar Trailer (Esc)"
                      >
                        <X className="w-5 h-5" />
                      </button>
                    </div>
                  </div>

                  {/* Video Player */}
                  {activeTrailer ? (
                    <div className="relative aspect-video w-full bg-black">
                      <iframe
                        ref={modalTrailerIframeRef}
                        onLoad={(e) => registerTrailerIframe(e.currentTarget)}
                        key={`modal-yt-${activeTrailer.key}`}
                        src={`https://www.youtube.com/embed/${activeTrailer.key}?autoplay=1&rel=0&modestbranding=1&playsinline=1&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`}
                        title={activeTrailer.name || "Trailer"}
                        className="w-full h-full border-0"
                        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
                        referrerPolicy="strict-origin-when-cross-origin"
                      />
                    </div>
                  ) : (
                    <div className="aspect-video w-full flex items-center justify-center bg-black text-neutral-400 text-sm">
                      Trailer indisponível no momento.
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </div>,
        document.body,
      )}

      {isCamForItem(item) && kidsGate === "allowed" && (
        <CamQualityNotice
          title={item.title}
          mediaType={item.type}
          tmdbId={Number(effectiveTmdbId) || item.tmdbId || item.id}
        />
      )}

      {castUrl && (
        <React.Suspense fallback={null}>
          <CastModal
            onClose={() => {
              setCastUrl(null);
              setCastMediaDetails(undefined);
              // Fechou o seletor sem transmitir: libera a tela. Com
              // cast tocando na TV, o lease segue no heartbeat.
              if (!castStartedRef.current) releasePlaybackLease("cast");
            }}
            onCastStarted={() => {
              castStartedRef.current = true;
              // Checker do heartbeat NÃO aponta p/ este ref: navegar
              // (desmontar) com a TV tocando mataria o checker/lease.
              // Quem registra é markCastStarted, no estado de módulo
              // do CastModal (getCastSessionState().active).
            }}
            streamUrl={castUrl}
            title={item.title}
            mediaDetails={castMediaDetails}
            subtitleUrl={castSubtitle.url}
            subtitleLanguage="pt-BR"
            subtitleWanted={castSubtitle.wanted}
          />
        </React.Suspense>
      )}

      {/* Cast deste título na TV: erro/aviso de legenda visíveis e
          controles agindo no receiver (itens 5/6). */}
      {(castSessionUi.active && (castStartedRef.current || castSessionUi.title === item.title)
        || castSessionUi.error) && (
        <div
          role="status"
          className="fixed left-1/2 -translate-x-1/2 bottom-[calc(var(--pi-safe-bottom)+5.5rem)] lg:bottom-8 z-[100001] w-[94%] max-w-md rounded-2xl bg-black/90 border border-orange-500/40 px-4 py-3 shadow-2xl backdrop-blur-md"
        >
          <p className="text-sm font-semibold text-white">
            {castSessionUi.active ? `Transmitindo para a TV: ${castSessionUi.title || item.title}` : 'Transmissão encerrada'}
          </p>
          {castSessionUi.subtitleWarning && (
            <p className="mt-1 text-xs leading-relaxed text-amber-300">{castSessionUi.subtitleWarning}</p>
          )}
          {castSessionUi.error && (
            <p className="mt-1 text-xs leading-relaxed text-red-300">{castSessionUi.error}</p>
          )}
          {castSessionUi.active && (
            <div className="mt-2.5 flex gap-2">
              <button
                type="button"
                onClick={() => {
                  const paused = /^PAUSED$/i.test(castSessionUi.playerState || '');
                  void import("../components/CastModal")
                    .then((m) => m.controlCastMedia(paused ? 'play' : 'pause'))
                    .catch(() => {});
                }}
                className="min-h-[40px] flex-1 rounded-full bg-white/10 hover:bg-white/20 text-sm font-semibold text-white cursor-pointer"
              >
                {/^PAUSED$/i.test(castSessionUi.playerState || '') ? 'Continuar na TV' : 'Pausar na TV'}
              </button>
              <button
                type="button"
                onClick={() => {
                  void import("../components/CastModal")
                    .then((m) => m.endCastSession())
                    .catch(() => {});
                }}
                className="min-h-[40px] flex-1 rounded-full bg-orange-600 hover:bg-orange-500 text-sm font-semibold text-white cursor-pointer"
              >
                Encerrar
              </button>
            </div>
          )}
        </div>
      )}

      {castScreenPrompt && (
        <ScreenLimitOverlay
          variant={castScreenPrompt.variant}
          title={item.title}
          backdropUrl={displayBackdrop}
          active={castScreenPrompt.active}
          reason={castScreenPrompt.reason}
          busy={castScreenBusy}
          onTakeover={() => {
            const last = lastCastRef.current;
            if (!last || castScreenBusy) return;
            setCastScreenBusy(true);
            void openCastWithLease(last.url, last.details, true)
              .finally(() => setCastScreenBusy(false));
          }}
          onDismiss={() => {
            setCastScreenPrompt(null);
            castStartedRef.current = false;
            releasePlaybackLease("cast");
          }}
        />
      )}

      {downloadGateModal}

      {isReportModalOpen && (
        <React.Suspense fallback={null}>
          <ReportBugModal
            isOpen={isReportModalOpen}
            onClose={() => setIsReportModalOpen(false)}
            mediaId={String(item.tmdbId || item.id || itemId)}
            mediaTitle={item.title}
            mediaType={item.type === 'series' ? 'tv' : 'movie'}
            episodeInfo={reportEpisodeInfo}
          />
        </React.Suspense>
      )}
  </div>
);
}
