import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Sun,
  Tv,
  Cast,
  Lock,
  Unlock,
  Gauge,
  Layers,
  MessageSquareText,
  Subtitles,
  SkipForward,
  FastForward,
  X,
  Check,
  Volume2,
  VolumeX,
  Volume1,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  Scan,
  Loader2,
  Film,
  Mic,
  MicOff,
  AudioLines,
  AudioWaveform,
  Sparkles,
  CheckCircle2,
} from "lucide-react";
import { usePlayerVoiceAssistant } from "../hooks/usePlayerVoiceAssistant";
import type { PlayerVoiceAction } from "../utils/voiceCommandParser";
import { savePlaybackProgress, playbackIdentityKey, shouldSaveProgressForIdentity } from "../services/playbackHistory";
import { getTimelinePreviewImages } from "../services/tmdb";
import { Capacitor } from "@capacitor/core";
import { parseVtt, findActiveSubtitleText, computeSnapOffsetToSpeech, type VttCue } from "../utils/vttParser";
import { computeNextEpisode, formatEpisodeAirDate } from "../utils/playerIntegration";
import { PiP } from "../utils/pipPlugin";

export interface NetflixPlayerStatus {
  currentTime: number;
  duration: number;
  paused: boolean;
  muted: boolean;
  volume: number;
  buffered: number;
  playbackRate: number;
  readyState: number;
  buffering?: boolean;
  /** Identidade (mediaId:season:episode) do conteúdo que gerou este status. */
  identity?: string;
}

interface NetflixPlayerSkinProps {
  title: string;
  isSeries: boolean;
  season?: number;
  episode?: number;
  totalEpisodes?: number;
  availableSeasons?: number[];
  onSeasonChange?: (newSeason: number) => void;
  episodesList?: Array<{
    episode_number: number;
    name?: string;
    overview?: string;
    still_path?: string;
    air_date?: string;
  }>;
  catalogVerifiedEpisodes?: number[];
  onClose: () => void;
  onCastRequest?: () => void;
  onEpisodeChange?: (newEpisode: number) => void;
  onSkipIntro: () => void;
  skipDurationSeconds: number;
  isIntroActive: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onSetFullscreen?: (expand: boolean) => void;
  needsNativeFullscreenPrompt?: boolean;
  onRequestNativeFullscreen?: () => void;
  onDismissNativeFullscreenPrompt?: () => void;
  activeServerKey?: string;
  onServerChange?: (serverKey: string) => void;
  serversList?: Array<{
    key: string;
    label: string;
    name?: string;
    badge?: string;
  }>;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  onBrightnessChange?: (brightness: number) => void;
  isCam?: boolean;
  quality?: string;
  isRotated?: boolean;
  onToggleRotate?: () => void;
  isExternalPlayer?: boolean;
  mediaId?: string | number;
  tmdbId?: number;
  imdbId?: string;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  aspectRatio?: 'contain' | 'cover' | 'stretch';
  onToggleAspectRatio?: () => void;
  onTogglePiP?: () => void;
  onSetMiniPlayer?: (enable: boolean) => void;
  isMiniPlayer?: boolean;
  passThroughClicks?: boolean;
  isAnime?: boolean;
  subtitleUrl?: string | null;
  subtitleAlternatives?: Array<{ url: string; label: string }>;
  activeSubtitleIndex?: number;
  onSelectSubtitleAlternative?: (index: number) => void;
  subtitleStatus?: 'idle' | 'loading' | 'ready' | 'unavailable';
  onRetrySubtitle?: () => void;
  nextMovieInfo?: NextMovieInfo | null;
  onPlayNextMovie?: (movie: NextMovieInfo) => void;
  onPlaybackPausedChange?: (paused: boolean) => void;
}

export interface NextMovieInfo {
  id: number;
  title: string;
  backdrop_path?: string;
  poster_path?: string;
  overview?: string;
  release_date?: string;
  sagaTitle?: string;
  imdb_id?: string;
}

// parseVtt, VttCue e timeToSeconds extraídos para src/utils/vttParser.ts
// (relatório #12: teste de regressão em node puro, sem deps React/Firebase).
// O regex de strip de tags agora cobre TODAS as tags HTML <...>, não apenas
// timestamps VTT — previne XSS via legendas externas do SubtitleCat.
function formatTime(sec: number): string {
  if (isNaN(sec) || sec < 0) return "00:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) {
    return `${h}:${m < 10 ? "0" : ""}${m}:${s < 10 ? "0" : ""}${s}`;
  }
  return `${m < 10 ? "0" : ""}${m}:${s < 10 ? "0" : ""}${s}`;
}

const isTouchDevice = typeof window !== "undefined" && ("ontouchstart" in window || navigator.maxTouchPoints > 0);

export const NetflixPlayerSkin: React.FC<NetflixPlayerSkinProps> = ({
  title,
  isSeries,
  season = 1,
  episode = 1,
  totalEpisodes,
  availableSeasons,
  onSeasonChange,
  episodesList,
  catalogVerifiedEpisodes,
  onClose,
  onCastRequest,
  onEpisodeChange,
  onSkipIntro,
  skipDurationSeconds,
  isIntroActive,
  isFullscreen,
  onToggleFullscreen,
  onSetFullscreen,
  needsNativeFullscreenPrompt = false,
  onRequestNativeFullscreen,
  onDismissNativeFullscreenPrompt,
  iframeRef,
  onBrightnessChange,
  isRotated = false,
  onToggleRotate,
  isExternalPlayer = false,
  quality,
  isCam,
  mediaId,
  tmdbId,
  imdbId,
  imageUrl,
  backdropUrl,
  posterUrl,
  aspectRatio = 'contain',
  onToggleAspectRatio,
  onTogglePiP,
  onSetMiniPlayer,
  isMiniPlayer = false,
  passThroughClicks = false,
  isAnime = false,
  subtitleUrl = null,
  subtitleAlternatives = [],
  activeSubtitleIndex = 0,
  onSelectSubtitleAlternative,
  subtitleStatus = 'idle',
  onRetrySubtitle,
  activeServerKey = "srv_watchplay",
  onServerChange,
  serversList,
  nextMovieInfo = null,
  onPlayNextMovie,
  onPlaybackPausedChange,
}) => {
  const isEffectiveExternal = Boolean(isExternalPlayer || passThroughClicks);

  // Estado do player via postMessage
  const [playerStatus, setPlayerStatus] = useState<NetflixPlayerStatus>({
    currentTime: 0,
    duration: 0,
    paused: true,
    muted: false,
    volume: 1,
    buffered: 0,
    playbackRate: 1,
    readyState: 0,
  });

  // Identidade do conteúdo atual: status carimbado com ela só pode salvar
  // progresso neste episódio/título (troca rápida não grava o tempo do
  // episódio anterior no novo).
  const currentIdentity = playbackIdentityKey(tmdbId || mediaId, season, episode);
  const currentIdentityRef = useRef(currentIdentity);
  currentIdentityRef.current = currentIdentity;

  const awaitingMetadata = !isEffectiveExternal && playerStatus.duration <= 0 && playerStatus.currentTime <= 0 && playerStatus.readyState < 2;
  const showMediaLoading = awaitingMetadata || !!playerStatus.buffering;

  // Visibilidade dos controles (auto-hide após 2.8s)
  const [controlsVisible, setControlsVisible] = useState<boolean>(true);
  const controlsVisibleRef = useRef<boolean>(true);
  controlsVisibleRef.current = controlsVisible;
  const hideTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Autoplay mudo pelo navegador (política de autoplay) — sugere um clique para ativar o som
  const [autoplayMutedBanner, setAutoplayMutedBanner] = useState<boolean>(false);

  // Bloqueio de tela (Lock Mode da Netflix)
  const [isLocked, setIsLocked] = useState<boolean>(false);
  const [isLocking, setIsLocking] = useState<boolean>(false);
  const [showUnlockPrompt, setShowUnlockPrompt] = useState<boolean>(false);
  const unlockPromptTimerRef = useRef<NodeJS.Timeout | null>(null);

  const handleLockScreen = () => {
    setIsLocking(true);
    setTimeout(() => {
      setIsLocked(true);
      setIsLocking(false);
      setControlsVisible(false);
    }, 300);
  };

  // Controle de brilho da tela (Slider vertical à esquerda)
  const [brightness, setBrightness] = useState<number>(1.0);
  const [isDraggingBrightness, setIsDraggingBrightness] = useState<boolean>(false);
  const brightnessBarRef = useRef<HTMLDivElement>(null);
  const brightnessTrackRef = useRef<HTMLDivElement>(null); // ref da barra interna (trilho real)

  // Controle de som da tela (Slider vertical à direita, simétrico ao de brilho)
  const [isDraggingVolume, setIsDraggingVolume] = useState<boolean>(false);
  const volumeBarRef = useRef<HTMLDivElement>(null);
  const volumeTrackRef = useRef<HTMLDivElement>(null); // ref da barra interna de volume

  // Controle de arraste da barra de progresso (scrubber) com fidelidade absoluta de toque
  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [scrubTime, setScrubTime] = useState<number>(0);
  const scrubTimeRef = useRef<number>(0);
  const seekOriginTimeRef = useRef<number>(0);
  const lastSeekTargetRef = useRef<number>(0);
  const lastSeekTimeRef = useRef<number>(0);
  const wasPlayingBeforeScrubRef = useRef<boolean>(false);
  const [isSeekingTransition, setIsSeekingTransition] = useState<boolean>(false);
  const isSeekingTransitionRef = useRef<boolean>(false);
  isSeekingTransitionRef.current = isSeekingTransition;
  const seekTransitionTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverPosPercent, setHoverPosPercent] = useState<number>(0);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const [timelinePreviews, setTimelinePreviews] = useState<string[]>([]);

  // Carrega lista de miniaturas de cenas reais (TMDB) para prévia na barra de progresso
  useEffect(() => {
    let isMounted = true;
    const fetchPreviews = async () => {
      const targetId = tmdbId || (mediaId && !mediaId.startsWith('tt') ? Number(mediaId) : null);
      if (!targetId || isNaN(targetId)) {
        if (isMounted) setTimelinePreviews([]);
        return;
      }
      try {
        const imgs = await getTimelinePreviewImages(
          targetId,
          isSeries ? 'tv' : 'movie',
          isSeries ? season : undefined,
          isSeries ? episode : undefined
        );
        if (isMounted && imgs.length > 0) {
          setTimelinePreviews(imgs);
          // Pré-carrega as 12 primeiras imagens na memória para troca sem delay
          imgs.slice(0, 12).forEach((url) => {
            const preImg = new Image();
            preImg.src = url;
          });
        }
      } catch (err) {
        console.warn("[NetflixPlayerSkin] Erro ao carregar miniaturas de timeline:", err);
      }
    };

    fetchPreviews();
    return () => { isMounted = false; };
  }, [tmdbId, mediaId, isSeries, season, episode]);

  // Popups auxiliares (Velocidade, Episódios, Áudio & Legendas)
  const [showSpeedMenu, setShowSpeedMenu] = useState<boolean>(false);
  const [showEpisodeDrawer, setShowEpisodeDrawer] = useState<boolean>(false);
  const [showAudioSubtitleModal, setShowAudioSubtitleModal] = useState<boolean>(false);
  const selectedServerBtnRef = useRef<HTMLButtonElement | null>(null);
  const activeDrawerEpisodeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!showAudioSubtitleModal) return;
    const rafId = requestAnimationFrame(() => {
      selectedServerBtnRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(rafId);
  }, [showAudioSubtitleModal]);

  useEffect(() => {
    if (!showEpisodeDrawer) return;
    const rafId = requestAnimationFrame(() => {
      activeDrawerEpisodeRef.current?.scrollIntoView({ block: 'center' });
    });
    return () => cancelAnimationFrame(rafId);
  }, [showEpisodeDrawer, episode, season]);

  // Preferências selecionadas no modal de áudio/legendas (derivado do servidor)
  const selectedAudio = ["srv_saimo", "srv_saimo_hls", "srv_saimo_mp4"].includes(activeServerKey) ? "saimo" : activeServerKey === "srv_vip" ? "vip" : activeServerKey === "srv_nixplay" ? "nixplay" : activeServerKey === "srv_mixdrop" ? "mixdrop" : activeServerKey === "srv_byse" ? "byse" : activeServerKey === "srv_streamtape" ? "streamtape" : activeServerKey === "srv_vidmoly" ? "vidmoly" : activeServerKey === "srv_vidara" ? "vidara" : activeServerKey === "srv_lulu" ? "lulu" : activeServerKey === "srv_vidsrc" ? "vidsrc" : activeServerKey === "srv_watchplay" ? "watchplay" : "en-US";
    const [selectedSubtitle, setSelectedSubtitle] = useState<string>(isAnime ? "on" : "off");
  // Escolha manual do usuário vence a sincronização automática com isAnime
  // (que pode resolver tarde, após os detalhes da série carregarem).
  const subtitleManuallyChosenRef = useRef(false);
  const chooseSubtitle = useCallback((value: string) => {
    subtitleManuallyChosenRef.current = true;
    setSelectedSubtitle(value);
  }, []);
  useEffect(() => {
    if (!subtitleManuallyChosenRef.current) {
      setSelectedSubtitle(isAnime ? "on" : "off");
    }
  }, [isAnime]);

  // Estado dos cues VTT, carregamento, relógio interpolado 60fps e offset persistente por título
  const [vttCues, setVttCues] = useState<VttCue[]>([]);
  const [vttFetching, setVttFetching] = useState<boolean>(false);
  const [vttLoadFailed, setVttLoadFailed] = useState<boolean>(false);
  const [activeCue, setActiveCue] = useState<string | null>(null);
  const [subtitleOffset, setSubtitleOffset] = useState<number>(0);
  const hasActiveSubtitlesRef = useRef<boolean>(false);
  hasActiveSubtitlesRef.current = selectedSubtitle === "on" && vttCues.length > 0;

  const subtitleOffsetStorageKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart) return null;
    return isSeries
      ? `playinfinity_sub_offset_tv_${idPart}_s${season || 1}_e${episode || 1}`
      : `playinfinity_sub_offset_movie_${idPart}`;
  }, [tmdbId, mediaId, isSeries, season, episode]);

  const subtitleSeasonOffsetKey = useMemo(() => {
    const idPart = tmdbId || mediaId;
    if (!idPart || !isSeries) return null;
    return `playinfinity_sub_offset_tv_${idPart}_s${season || 1}`;
  }, [tmdbId, mediaId, isSeries, season]);

  const updateSubtitleOffset = useCallback((nextVal: number | ((prev: number) => number)) => {
    setSubtitleOffset((prev) => {
      const computed = typeof nextVal === "function" ? nextVal(prev) : nextVal;
      const rounded = Math.round(computed * 100) / 100;
      try {
        if (subtitleOffsetStorageKey) {
          if (rounded === 0) localStorage.removeItem(subtitleOffsetStorageKey);
          else localStorage.setItem(subtitleOffsetStorageKey, String(rounded));
        }
        if (subtitleSeasonOffsetKey && rounded !== 0) {
          localStorage.setItem(subtitleSeasonOffsetKey, String(rounded));
        }
      } catch {}
      return rounded;
    });
  }, [subtitleOffsetStorageKey, subtitleSeasonOffsetKey]);

  // Relógio interpolado de alta precisão (~16ms) para eliminar o jitter de 300ms do postMessage
  const subtitleClockRef = useRef({
    time: 0,
    perfMs: 0,
    paused: true,
    buffering: false,
    rate: 1,
  });
  useEffect(() => {
    subtitleClockRef.current = {
      time: playerStatus.currentTime || 0,
      perfMs: typeof performance !== "undefined" ? performance.now() : Date.now(),
      paused: Boolean(playerStatus.paused),
      buffering: Boolean(playerStatus.buffering),
      rate: Number(playerStatus.playbackRate) || 1,
    };
  }, [playerStatus.currentTime, playerStatus.paused, playerStatus.buffering, playerStatus.playbackRate]);

  const getInterpolatedSubtitleTime = useCallback(() => {
    const c = subtitleClockRef.current;
    if (c.paused || c.buffering) return c.time;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    // Limita a extrapolação a 0.65s caso o iframe pare de emitir heartbeats por stall
    const elapsedSec = Math.min(0.65, Math.max(0, (now - c.perfMs) / 1000));
    return c.time + elapsedSec * c.rate;
  }, []);

  // Carrega e parseia o arquivo VTT quando subtitleUrl muda (restaura offset salvo do episódio/temporada)
  useEffect(() => {
    let restoredOffset = 0;
    try {
      const rawEp = subtitleOffsetStorageKey ? localStorage.getItem(subtitleOffsetStorageKey) : null;
      const rawSeason = !rawEp && subtitleSeasonOffsetKey ? localStorage.getItem(subtitleSeasonOffsetKey) : null;
      const parsedVal = Number(rawEp ?? rawSeason);
      if (Number.isFinite(parsedVal) && Math.abs(parsedVal) <= 120) {
        restoredOffset = Math.round(parsedVal * 100) / 100;
      }
    } catch {}
    setSubtitleOffset(restoredOffset);

    // Troca de versão/episódio: cues da versão anterior saem da tela já,
    // não quando o fetch novo terminar (nem para sempre, se ele pendurar).
    setVttCues([]);
    setActiveCue(null);
    if (!subtitleUrl) {
      setVttFetching(false);
      setVttLoadFailed(false);
      return;
    }
    const controller = new AbortController();
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 10000);
    setVttFetching(true);
    setVttLoadFailed(false);
    fetch(subtitleUrl, { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      })
      .then((text) => {
        if (controller.signal.aborted) return;
        const parsed = parseVtt(text);
        setVttCues(parsed);
        setVttLoadFailed(parsed.length === 0);
        setVttFetching(false);
      })
      .catch((err) => {
        // Abort por cleanup (troca de URL/desmonte) é silencioso; abort por
        // timeout é falha de carregamento visível, com retry disponível.
        if (!timedOut && (controller.signal.aborted || err?.name === "AbortError")) return;
        setVttCues([]);
        setVttLoadFailed(true);
        setVttFetching(false);
      })
      .finally(() => clearTimeout(timeoutId));
    return () => {
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [subtitleUrl, subtitleOffsetStorageKey, subtitleSeasonOffsetKey]);

  // Motor de sincronização 60fps: atualiza activeCue somente quando o texto muda (zero re-render extra)
  useEffect(() => {
    if (!vttCues.length || selectedSubtitle !== "on") {
      setActiveCue(null);
      return;
    }
    let rafId = 0;
    let lastText: string | null = null;

    const tick = () => {
      const exactTime = getInterpolatedSubtitleTime();
      const nextText = findActiveSubtitleText(vttCues, exactTime, subtitleOffset);
      if (nextText !== lastText) {
        lastText = nextText;
        setActiveCue(nextText);
      }
      if (!subtitleClockRef.current.paused && !subtitleClockRef.current.buffering) {
        rafId = requestAnimationFrame(tick);
      }
    };

    tick();
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [vttCues, selectedSubtitle, subtitleOffset, playerStatus.currentTime, playerStatus.paused, playerStatus.buffering, getInterpolatedSubtitleTime]);

  const handleSnapSubtitleToSpeech = useCallback(() => {
    if (!vttCues.length) return;
    const exactTime = getInterpolatedSubtitleTime();
    const snapped = computeSnapOffsetToSpeech(vttCues, exactTime, subtitleOffset, 12);
    if (snapped !== null) {
      updateSubtitleOffset(snapped);
    }
  }, [vttCues, getInterpolatedSubtitleTime, subtitleOffset, updateSubtitleOffset]);

  useEffect(() => {
    if (iframeRef && iframeRef.current && iframeRef.current.contentWindow) {
      try {
        iframeRef.current.contentWindow.postMessage(
          { type: isEffectiveExternal ? "NETFLIX_SKIN_INACTIVE" : "NETFLIX_SKIN_ACTIVE" },
          "*"
        );
      } catch (e) {
        // Ignora erros de CORS ao tentar fazer postMessage
      }
    }
  }, [isEffectiveExternal, iframeRef]);

  // Re-envia o status se o iframe recarregar ou emitir status (assim garante que o state tá em sync)
  useEffect(() => {
    if (iframeRef && iframeRef.current && iframeRef.current.contentWindow && playerStatus.duration > 0) {
      try {
        iframeRef.current.contentWindow.postMessage(
          { type: isEffectiveExternal ? "NETFLIX_SKIN_INACTIVE" : "NETFLIX_SKIN_ACTIVE" },
          "*"
        );
      } catch (e) {}
    }
  }, [playerStatus.duration, isEffectiveExternal, iframeRef]);

  const displayAudioServers = useMemo(() => {
    if (serversList && serversList.length > 0) {
      return serversList;
    }
    // srv_streamtape não aparece aqui: é um servidor de fallback interno,
    // resolvido automaticamente pelo VideoPlayerModal quando o primário falha.
    return [
      { key: "srv_mixdrop", label: "MixDrop HD" },
      { key: "srv_byse", label: "BYSE HD" },
      { key: "srv_saimo_hls", label: "Saimo Play HD" },
      { key: "srv_saimo_mp4", label: "Saimo Turbo" },
      { key: "srv_anidigital", label: "Anime Digital" },
      { key: "srv_watchplay", label: "WatchPlayer" },
      { key: "srv_vip", label: "VIP Player" },
      { key: "srv_vidmoly", label: "VidMoly HD" },
      { key: "srv_vidara", label: "Vidara HD" },
      { key: "srv_lulu", label: "Lulu HD" },
      { key: "srv_vidsrc", label: "Seriesflix HD" },
    ];
  }, [serversList]);

  // Rastreamento se a abertura já foi pulada neste episódio
  const [hasSkippedThisEpisode, setHasSkippedThisEpisode] = useState<boolean>(false);

  // ---------------------------------------------------------------------
  // Confiabilidade da sincronização com o player real (dentro do iframe)
  // ---------------------------------------------------------------------
  // A skin não tem acesso direto ao <video>: tudo que ela "sabe" vem de
  // postMessage. Esses controles evitam que a UI minta sobre o estado real
  // quando o iframe para de reportar (buffer, provider que não implementa
  // o protocolo, aba em segundo plano, etc.)
  const lastRealStatusAtRef = useRef<number>(Date.now()); // timestamp da última mensagem de status válida e confiável
  const firstSyncAtRef = useRef<number>(0); // timestamp do primeiro sync real recebido
  const [hasEverSynced, setHasEverSynced] = useState<boolean>(false); // já recebemos ao menos 1 status real?
  const [isSyncStale, setIsSyncStale] = useState<boolean>(false); // já sincronizou, mas parou de reportar

  // Valida se a mensagem recebida vem de uma origem em que confiamos
  // (o próprio app, ou o domínio que nós mesmos carregamos no iframe).
  // Evita que scripts/anúncios de terceiros dentro do embed falsifiquem status.
  const isTrustedMessageOrigin = useCallback(
    (origin: string, source?: MessageEventSource | null) => {
      const currentFrameWindow = iframeRef.current?.contentWindow;
      // Se a mensagem veio comprovadamente da janela do nosso próprio iframe, é 100% confiável
      if (source && currentFrameWindow && source === currentFrameWindow) {
        return true;
      }
      // Ponte local offline (sem iframe montado): aceita apenas eventos emitidos pela própria window
      if (!currentFrameWindow && source === window && origin === window.location.origin) {
        return true;
      }
      // Bloqueia mensagens residuais de iframes same-origin já desmontados (ex: episódio/servidor anterior)
      if (origin === window.location.origin) {
        return false;
      }

      if (!origin) return false;
      
      const TRUSTED_ORIGINS = new Set([
        "https://v1.watchplay.shop",
        "https://v2.watchplay.shop",
        "https://watchplay.shop",
        "https://playerflix.ink",
        "https://myembed.biz",
      ]);

      if (TRUSTED_ORIGINS.has(origin)) {
        return !source || !currentFrameWindow || source === currentFrameWindow;
      }

      try {
        const iframeSrc = iframeRef.current?.src;
        if (iframeSrc && new URL(iframeSrc, window.location.href).origin === origin) {
          return !source || !currentFrameWindow || source === currentFrameWindow;
        }
      } catch {
        // ignora URL inválida
      }
      // Se a origem for "null" por causa de sandbox, mas a janela é o nosso iframe
      if (origin === "null" && source && currentFrameWindow) {
        try {
          if (source === currentFrameWindow) return true;
        } catch(e){console.warn("Silenced error:", e);}
      }
      return false;
    },
    [iframeRef]
  );

  useEffect(() => {
    setHasSkippedThisEpisode(false);
    setPlayerStatus({
      currentTime: 0,
      duration: 0,
      paused: true,
      muted: false,
      volume: 1,
      buffered: 0,
      playbackRate: 1,
      readyState: 0,
    });
    setIsSyncStale(false);
    setHasEverSynced(false);
    firstSyncAtRef.current = 0;
    lastRealStatusAtRef.current = Date.now();
  }, [episode, season, mediaId]);

  // Ao alternar de servidor no mesmo conteúdo, limpa flags transitórias sem zerar a posição da timeline
  useEffect(() => {
    setAutoplayMutedBanner(false);
    setIsSyncStale(false);
    setIsSeekingTransition(false);
    lastSeekTimeRef.current = 0;
    firstSyncAtRef.current = 0;
    lastRealStatusAtRef.current = Date.now();
  }, [activeServerKey]);

  useEffect(() => {
    const currentlyPlaying = isEffectiveExternal ? true : !playerStatus.paused;
    if (Capacitor.isNativePlatform()) {
      PiP.setPlayingStatus({ isPlaying: currentlyPlaying }).catch(() => {});
    }
    try {
      if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
        navigator.mediaSession.playbackState = currentlyPlaying ? "playing" : "paused";
      }
    } catch {}
  }, [playerStatus.paused, isEffectiveExternal]);

  useEffect(() => {
    return () => {
      if (Capacitor.isNativePlatform()) {
        PiP.setPlayingStatus({ isPlaying: false }).catch(() => {});
      }
      try {
        if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
          navigator.mediaSession.playbackState = "none";
        }
      } catch {}
    };
  }, []);


  // Gestos Touch Mobile Verticais (Esquerda = Brilho, Direita = Volume)
  const touchStartYRef = useRef<number | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const touchModeRef = useRef<"brightness" | "volume" | null>(null);
  const initialBrightnessRef = useRef<number>(1.0);
  const initialVolumeRef = useRef<number>(1.0);
  const [touchHud, setTouchHud] = useState<{ type: "brightness" | "volume"; value: number } | null>(null);
  const touchHudTimerRef = useRef<NodeJS.Timeout | null>(null);

  const handleScreenTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1 || isLocked) return;
    const t = e.touches[0];
    touchStartXRef.current = t.clientX;
    touchStartYRef.current = t.clientY;
    initialBrightnessRef.current = brightness;
    initialVolumeRef.current = playerStatus.volume;

    // Detecta o lado esquerdo visual da tela:
    // Se isRotated = true, o lado esquerdo visual do vídeo corresponde à metade superior do celular físico
    const isBrightnessZone = isRotated
      ? t.clientY < (window.innerHeight || 600) / 2
      : t.clientX < (window.innerWidth || 600) / 2;

    touchModeRef.current = isBrightnessZone ? "brightness" : "volume";
  };

  const handleScreenTouchMove = (e: React.TouchEvent) => {
    if (!touchModeRef.current || touchStartYRef.current === null || isLocked) return;
    if (e.cancelable) e.preventDefault();
    const t = e.touches[0];

    // Deslocamento vertical físico: positivo = dedo movendo PARA CIMA na tela do celular
    const dy = touchStartYRef.current - t.clientY;
    // Deslocamento horizontal físico: positivo = dedo movendo PARA A DIREITA na tela do celular
    const dx = t.clientX - (touchStartXRef.current ?? t.clientX);

    let delta = 0;
    if (isRotated) {
      // Quando o vídeo está rotacionado por software em 90°:
      // Se o usuário estiver segurando o aparelho na horizontal virado na mão, o movimento principal é em X:
      if (Math.abs(dx) > Math.abs(dy)) {
        delta = dx;
      } else {
        // Se estiver segurando o celular na vertical física normal, mover para cima é no eixo Y:
        delta = dy;
      }
    } else {
      // Orientação normal (seja celular em pé ou deitado nativamente em paisagem):
      // Mover o dedo PARA CIMA na tela física SEMPRE tem dy > 0 e AUMENTA o brilho
      delta = dy;
    }

    if (Math.abs(delta) < 4) return; // Sensibilidade ágil (limiar mínimo de 4px)

    const screenDimension = isRotated ? (window.innerWidth || 600) : (window.innerHeight || 400);
    const effectiveSpan = Math.max(220, screenDimension * 0.45);
    const deltaRatio = delta / effectiveSpan;

    if (touchHudTimerRef.current) clearTimeout(touchHudTimerRef.current);

    if (touchModeRef.current === "brightness") {
      const rawB = initialBrightnessRef.current + deltaRatio * 1.0;
      const newB = Math.max(0.2, Math.min(1.2, rawB));
      setBrightness(newB);
      if (onBrightnessChange) onBrightnessChange(newB);
      const pct = Math.round(Math.max(0, Math.min(1, (newB - 0.2) / 1.0)) * 100);
      setTouchHud({ type: "brightness", value: pct });

      // Ancoragem dinâmica sem zona morta: ao atingir 0% ou 100%, reancora
      // para que qualquer movimento na direção oposta responda imediatamente
      if (rawB > 1.2) {
        initialBrightnessRef.current = 1.2;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      } else if (rawB < 0.2) {
        initialBrightnessRef.current = 0.2;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      }
    } else if (touchModeRef.current === "volume") {
      const rawV = initialVolumeRef.current + deltaRatio;
      const newV = Math.max(0, Math.min(1, rawV));
      sendCommand({ type: "SET_VOLUME", volume: newV });
      setPlayerStatus((p) => ({ ...p, volume: newV, muted: newV === 0 }));
      const pct = Math.round(newV * 100);
      setTouchHud({ type: "volume", value: pct });

      if (rawV > 1) {
        initialVolumeRef.current = 1;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      } else if (rawV < 0) {
        initialVolumeRef.current = 0;
        touchStartYRef.current = t.clientY;
        touchStartXRef.current = t.clientX;
      }
    }
  };

  const handleScreenTouchEnd = () => {
    touchStartYRef.current = null;
    touchStartXRef.current = null;
    touchModeRef.current = null;
    if (touchHudTimerRef.current) clearTimeout(touchHudTimerRef.current);
    touchHudTimerRef.current = setTimeout(() => {
      setTouchHud(null);
    }, 1200);
  };

  // Picture-in-Picture: Prioriza o PiP nativo do Android quando no APK; fallback para in-app no navegador
  const applyMiniPlayerState = useCallback((enable: boolean) => {
    if (enable) {
      if (isMiniPlayer) return;
      if (Capacitor.isNativePlatform()) {
        const currentlyPlaying = isEffectiveExternal ? true : !playerStatus.paused;
        PiP.enter({ isPlaying: currentlyPlaying }).catch(() => {
          if (onSetMiniPlayer) onSetMiniPlayer(true);
          else onTogglePiP?.();
        });
      } else if (onSetMiniPlayer) {
        onSetMiniPlayer(true);
      } else {
        onTogglePiP?.();
      }
      return;
    }

    if (!isMiniPlayer) return;
    if (onSetMiniPlayer) onSetMiniPlayer(false);
    else onTogglePiP?.();
  }, [isMiniPlayer, onSetMiniPlayer, onTogglePiP, isEffectiveExternal, playerStatus.paused]);

  const handleTogglePiP = () => {
    applyMiniPlayerState(!isMiniPlayer);
  };

  // Salvamento contínuo do progresso para a fileira "Continue Assistindo"
  const lastSavedTimeRef = useRef<number>(0);
  const lastSavedServerKeyRef = useRef<string | undefined>(undefined);
  const lastSavedIdentityRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    // Troca de episódio/título: zera o marcador de save para o diff de 4s
    // não ser medido contra o tempo do conteúdo anterior.
    if (lastSavedIdentityRef.current !== currentIdentity) {
      lastSavedIdentityRef.current = currentIdentity;
      lastSavedTimeRef.current = 0;
      lastSavedServerKeyRef.current = activeServerKey;
    }
    if (!mediaId || playerStatus.duration <= 0 || playerStatus.currentTime < 2) return;
    // Status ainda é do episódio/título anterior (props já trocaram, o
    // iframe novo ainda não reportou): nunca salvar neste registro.
    if (!shouldSaveProgressForIdentity(playerStatus.identity, currentIdentity)) return;
    const serverChanged = Boolean(activeServerKey && activeServerKey !== lastSavedServerKeyRef.current);
    if (Math.abs(playerStatus.currentTime - lastSavedTimeRef.current) >= 4 || serverChanged) {
      lastSavedTimeRef.current = playerStatus.currentTime;
      lastSavedServerKeyRef.current = activeServerKey;
      savePlaybackProgress({
        id: tmdbId || mediaId,
        tmdbId,
        imdbId,
        title,
        type: isSeries ? "series" : "movie",
        season,
        episode,
        currentTime: playerStatus.currentTime,
        duration: playerStatus.duration,
        imageUrl,
        backdropUrl,
        posterUrl,
        quality,
        isAnime,
        serverKey: activeServerKey,
      });
    }
  }, [playerStatus.currentTime, playerStatus.duration, playerStatus.identity, currentIdentity, mediaId, tmdbId, imdbId, title, isSeries, season, episode, imageUrl, backdropUrl, posterUrl, quality, isAnime, activeServerKey]);

  // Expor comando de telemetria sob demanda no console principal F12
  useEffect(() => {
    (window as any).nixplayStats = () => {
      if (iframeRef.current?.contentWindow) {
        iframeRef.current.contentWindow.postMessage({ type: "REQUEST_NIXPLAY_STATS" }, "*");
      } else {
        console.warn("[NixPlay Telemetria] Iframe do player não está acessível no momento.");
      }
    };
    return () => {
      delete (window as any).nixplayStats;
    };
  }, [iframeRef]);

  const currentTimeRef = useRef(playerStatus.currentTime);
  currentTimeRef.current = playerStatus.currentTime;

  // Envia comandos universais para o iframe (compatível com WatchPlayer, EmbedSU, VidSrc e players HTML5)
  const sendCommand = useCallback(
    (command: Record<string, any>) => {
      if (iframeRef.current?.contentWindow) {
        try {
          iframeRef.current.contentWindow.postMessage(command, "*");

          // Variantes de compatibilidade apenas para embeds externos; iframes same-origin homologados
          // tratam o comando canônico e evitam chamadas triplas de v.play() no mesmo tick (AbortError no mobile)
          if (isEffectiveExternal && command.type === "PLAY") {
            iframeRef.current.contentWindow.postMessage({ type: "play" }, "*");
            iframeRef.current.contentWindow.postMessage({ action: "play" }, "*");
          } else if (isEffectiveExternal && command.type === "PAUSE") {
            iframeRef.current.contentWindow.postMessage({ type: "pause" }, "*");
            iframeRef.current.contentWindow.postMessage({ action: "pause" }, "*");
          } else if (isEffectiveExternal && command.type === "TOGGLE_PLAY") {
            iframeRef.current.contentWindow.postMessage({ type: "togglePlay" }, "*");
            iframeRef.current.contentWindow.postMessage({ action: "togglePlay" }, "*");
          } else if (
            isEffectiveExternal &&
            (command.type === "SEEK_ABSOLUTE" ||
            command.type === "SEEK" ||
            command.type === "SEEK_RELATIVE")
          ) {
            const t =
              typeof command.time === "number"
                ? command.time
                : typeof command.targetTime === "number"
                ? command.targetTime
                : typeof command.seconds === "number"
                ? currentTimeRef.current + command.seconds
                : undefined;
            if (typeof t === "number" && !isNaN(t)) {
              iframeRef.current.contentWindow.postMessage({ type: "SEEK", targetTime: t }, "*");
              iframeRef.current.contentWindow.postMessage({ type: "SEEK_ABSOLUTE", time: t }, "*");
              iframeRef.current.contentWindow.postMessage({ type: "seek", time: t }, "*");
              iframeRef.current.contentWindow.postMessage({ action: "seek", time: t }, "*");
            }
          } else if (isEffectiveExternal && command.type === "SET_VOLUME") {
            iframeRef.current.contentWindow.postMessage({ type: "setVolume", volume: command.volume }, "*");
          } else if (isEffectiveExternal && command.type === "SET_MUTED") {
            iframeRef.current.contentWindow.postMessage({ type: "setMuted", muted: command.muted }, "*");
          }
        } catch (e) {
          console.error("Erro ao enviar comando para o player:", e);
        }
      }
      window.postMessage(command, "*");
    },
    [iframeRef, isEffectiveExternal]
  );

  // Assistente de Voz Nativo Infinity (Zero API Key)
  const pausedByWakeRef = useRef(false);
  const isPausedRef = useRef(playerStatus.paused);
  isPausedRef.current = playerStatus.paused;
  const lastVoicePlayAtRef = useRef(0);
  const playLockUntilRef = useRef(0);
  const suppressControlsUntilRef = useRef(0);
  const lastPlayRetryAtRef = useRef(0);
  const manualPauseAtRef = useRef(0);

  useEffect(() => {
    onPlaybackPausedChange?.(isEffectiveExternal ? false : playerStatus.paused);
  }, [playerStatus.paused, isEffectiveExternal, onPlaybackPausedChange]);

  // Escuta controles nativos Play/Pause do Picture-in-Picture Android (RemoteAction -> pipControlAction)
  // e registra MediaSession para navegadores/fones Bluetooth
  useEffect(() => {
    const applyPiPPlay = () => {
      const now = Date.now();
      pausedByWakeRef.current = false;
      playLockUntilRef.current = now + 1800;
      lastPlayRetryAtRef.current = now;
      sendCommand({ type: "PLAY" });
      setPlayerStatus((p) => ({ ...p, paused: false }));
    };

    const applyPiPPause = () => {
      const now = Date.now();
      pausedByWakeRef.current = false;
      manualPauseAtRef.current = now;
      playLockUntilRef.current = 0;
      lastVoicePlayAtRef.current = 0;
      sendCommand({ type: "PAUSE" });
      setPlayerStatus((p) => ({ ...p, paused: true }));
    };

    const handlePiPControlAction = (e: any) => {
      const action = e?.detail?.action ?? e?.action;
      if (action === "play") {
        applyPiPPlay();
      } else if (action === "pause") {
        applyPiPPause();
      } else if (action === "toggle") {
        if (isPausedRef.current) {
          applyPiPPlay();
        } else {
          applyPiPPause();
        }
      }
    };

    window.addEventListener("pipControlAction", handlePiPControlAction);

    try {
      if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
        navigator.mediaSession.setActionHandler("play", applyPiPPlay);
        navigator.mediaSession.setActionHandler("pause", applyPiPPause);
      }
    } catch {}

    return () => {
      window.removeEventListener("pipControlAction", handlePiPControlAction);
      try {
        if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
          navigator.mediaSession.setActionHandler("play", null);
          navigator.mediaSession.setActionHandler("pause", null);
        }
      } catch {}
    };
  }, [sendCommand]);

  const resumeIfPausedByWake = useCallback(() => {
    if (pausedByWakeRef.current) {
      const now = Date.now();
      pausedByWakeRef.current = false;
      lastVoicePlayAtRef.current = now;
      playLockUntilRef.current = now + 2800;
      suppressControlsUntilRef.current = now + 3000;
      lastPlayRetryAtRef.current = now;
      sendCommand({ type: "PLAY" });
      setPlayerStatus((p) => ({ ...p, paused: false }));
    }
  }, [sendCommand]);

  const handleSkipIntroAction = useCallback(() => {
    const sec = skipDurationSeconds || 40;
    setPlayerStatus((prev) => {
      const maxDur = prev.duration > 0 ? prev.duration : 99999;
      const target = Math.max(0, Math.min(prev.currentTime + sec, maxDur - 5));
      seekOriginTimeRef.current = prev.currentTime;
      lastSeekTargetRef.current = target;
      lastSeekTimeRef.current = Date.now();
      return { ...prev, currentTime: target };
    });
    onSkipIntro();
  }, [onSkipIntro, skipDurationSeconds]);

  const handleVoiceCommand = useCallback((action: PlayerVoiceAction, _label: string) => {
    switch (action) {
      case 'PLAY': {
        const now = Date.now();
        lastVoicePlayAtRef.current = now;
        playLockUntilRef.current = now + 2800;
        suppressControlsUntilRef.current = now + 3000;
        lastPlayRetryAtRef.current = now;
        pausedByWakeRef.current = false;
        sendCommand({ type: "PLAY" });
        setPlayerStatus(p => ({ ...p, paused: false }));
        return;
      }
      case 'PAUSE':
        playLockUntilRef.current = 0;
        lastVoicePlayAtRef.current = 0;
        pausedByWakeRef.current = false;
        sendCommand({ type: "PAUSE" });
        setPlayerStatus(p => ({ ...p, paused: true }));
        return;
      case 'NEXT_EPISODE':
        pausedByWakeRef.current = false;
        if (isSeries) {
          handlePlayNextRef.current();
        }
        return;
      case 'SKIP_INTRO':
        handleSkipIntroAction();
        break;
      case 'VOLUME_UP':
        setPlayerStatus(prev => {
          const cur = prev.muted ? 0 : prev.volume;
          const next = Math.min(1, Math.max(0, Math.round((cur + 0.1) * 10) / 10));
          sendCommand({ type: "SET_VOLUME", volume: next });
          if (prev.muted && next > 0) {
            sendCommand({ type: "SET_MUTED", muted: false });
            setAutoplayMutedBanner(false);
          }
          return { ...prev, volume: next, muted: next === 0 };
        });
        break;
      case 'VOLUME_DOWN':
        setPlayerStatus(prev => {
          const cur = prev.muted ? 0 : prev.volume;
          const next = Math.min(1, Math.max(0, Math.round((cur - 0.1) * 10) / 10));
          sendCommand({ type: "SET_VOLUME", volume: next });
          if (prev.muted && next > 0) {
            sendCommand({ type: "SET_MUTED", muted: false });
            setAutoplayMutedBanner(false);
          }
          return { ...prev, volume: next, muted: next === 0 };
        });
        break;
      case 'MUTE':
        setPlayerStatus(prev => {
          const nextMuted = !prev.muted;
          sendCommand({ type: "SET_MUTED", muted: nextMuted });
          return { ...prev, muted: nextMuted };
        });
        break;
      case 'SEEK_FORWARD':
        sendCommand({ type: "SEEK_RELATIVE", seconds: 10 });
        break;
      case 'SEEK_REWIND':
        sendCommand({ type: "SEEK_RELATIVE", seconds: -10 });
        break;
      case 'FULLSCREEN':
        if (onSetFullscreen) {
          onSetFullscreen(true);
        } else if (!isFullscreen) {
          onToggleFullscreen();
        }
        break;
      case 'EXIT_FULLSCREEN':
        if (onSetFullscreen) {
          onSetFullscreen(false);
        } else if (isFullscreen) {
          onToggleFullscreen();
        }
        break;
      case 'MINI_PLAYER':
        applyMiniPlayerState(true);
        break;
      case 'EXIT_MINI_PLAYER':
        applyMiniPlayerState(false);
        break;
      case 'ASPECT_RATIO':
        onToggleAspectRatio?.();
        break;
    }

    resumeIfPausedByWake();
  }, [sendCommand, isSeries, onEpisodeChange, episode, handleSkipIntroAction, onToggleFullscreen, onSetFullscreen, isFullscreen, applyMiniPlayerState, onToggleAspectRatio, resumeIfPausedByWake]);

  const handleWakeWord = useCallback(() => {
    // Não pausa se o vídeo já está pausado, ou se acabou de dar PLAY por voz (proteção anti-eco/duplicata de navegadores mobile)
    if (Date.now() - lastVoicePlayAtRef.current < 2500) {
      return;
    }
    if (!isPausedRef.current) {
      playLockUntilRef.current = 0;
      pausedByWakeRef.current = true;
      suppressControlsUntilRef.current = Date.now() + 6500;
      sendCommand({ type: "PAUSE" });
      setPlayerStatus(p => ({ ...p, paused: true }));
    }
  }, [sendCommand]);

  const handleVoiceSessionStarting = useCallback(() => {
    const now = Date.now();
    if (isPausedRef.current || now - manualPauseAtRef.current < 1500) return;
    // Suprime apenas a abertura automática dos controles caso o SpeechRecognizer
    // cause oscilação transitória no celular — NUNCA pré-arma playLockUntilRef aqui,
    // pois disparar PLAY 400ms após rec.start() rouba o AudioFocus de volta no Android
    // e mata o reconhecimento de voz em loop infinito.
    suppressControlsUntilRef.current = Math.max(suppressControlsUntilRef.current, now + 3000);
  }, []);

  const handleAudioFocusConflict = useCallback(() => {
    const now = Date.now();
    if (now - manualPauseAtRef.current < 1500) return;
    lastVoicePlayAtRef.current = now;
    playLockUntilRef.current = now + 2800;
    suppressControlsUntilRef.current = now + 3000;
    lastPlayRetryAtRef.current = now;
    pausedByWakeRef.current = false;
    sendCommand({ type: "PLAY" });
    setPlayerStatus(p => ({ ...p, paused: false }));
  }, [sendCommand]);

  const {
    isSupported: voiceSupported,
    isListening: voiceListening,
    isContinuous: voiceContinuous,
    isAwake: voiceAwake,
    feedback: voiceFeedback,
    triggerPushToTalk,
    toggleContinuousMode
  } = usePlayerVoiceAssistant({
    onCommand: handleVoiceCommand,
    onWakeWordDetected: handleWakeWord,
    onWakeExpired: resumeIfPausedByWake,
    onAudioFocusConflict: handleAudioFocusConflict,
    onSessionStarting: handleVoiceSessionStarting,
    isPlaying: !playerStatus.paused
  });

  // Escuta mensagens e atualiza o estado da Skin Netflix
  useEffect(() => {
    const handleMessage = (e: MessageEvent) => {
      if (!e.data || typeof e.data !== "object") return;
      if (!isTrustedMessageOrigin(e.origin, e.source)) return; // ignora mensagens de origens não confiáveis
      const msgType = e.data.type || e.data.event;
      // Navegador bloqueou o autoplay com som e o embed iniciou mudo —
      // avisa a skin para sugerir um clique do usuário (gesto confiável) que ativa o som.
      if (msgType === "WATCHPLAY_AUTOPLAY_MUTED") {
        setAutoplayMutedBanner((prev) => (prev ? prev : true));
        return;
      }

      // Telemetria do NixPlay recebida no F12
      if (msgType === "NIXPLAY_TELEMETRY_EVENT") {
        if (!iframeRef.current?.contentWindow || e.source !== iframeRef.current.contentWindow) return;
        if (e.data.event === "stall") {
          console.group(
            `%c[NixPlay Telemetria] ⚠️ ENGASGO/TRAVAMENTO DETECTADO (${e.data.reason})`,
            "background:#e50914;color:#fff;font-weight:bold;padding:2px 6px;border-radius:3px;"
          );
          console.log(`⏱️ Posição: ${e.data.currentTime}s | Duração travado: ${e.data.duration}s`);
          console.log(
            `📦 Buffer à frente: ${e.data.bufferAhead}s ${
              e.data.bufferAhead < 0.5 ? "🔴 (CRÍTICO / SECO)" : "🟡 (BAIXO)"
            }`
          );
          if (e.data.quality) {
            console.log(
              `🎞️ Quadros perdidos: ${e.data.quality.droppedFrames} de ${e.data.quality.totalFrames}`
            );
          }
          console.log(`🌐 Servidor CDN: ${e.data.src}`);
          console.log(`📊 Total de engasgos nesta sessão: ${e.data.totalStalls}`);
          console.groupEnd();

          // Auto-Healer no nível da Skin: desativa e redireciona travamentos/buffer seco recorrentes
          const dur = Number(e.data.duration) || 0;
          const stalls = Number(e.data.totalStalls) || 0;
          const buf = Number(e.data.bufferAhead) || 0;
          const reasonStr = String(e.data.reason || "");

          if (reasonStr.includes("frame_freeze")) {
            if (dur === 3 || dur === 6) {
              console.log("%c[NetflixPlayerSkin] ⚡ Enviando comando de desengasgo (PLAY + SEEK +0.01s) para o iframe...", "color:#f59e0b;font-weight:bold;");
              sendCommand({ type: "SEEK_RELATIVE", seconds: 0.01 });
              sendCommand({ type: "PLAY" });
            } else if (dur >= 8) {
              console.warn("%c[NetflixPlayerSkin] 🚨 Frame freeze irrecuperável (>8s). Disparando comutação de emergência...", "color:#ef4444;font-weight:bold;");
              window.postMessage({ type: "WATCHPLAY_ERROR", reason: "frame_freeze_unrecoverable", playerFrameUrl: iframeRef.current?.src }, "*");
            }
          } else if (reasonStr.includes("waiting") || buf < 0.1) {
            // MixDrop owns a bounded rebuffer/reload sequence in its iframe.
            // Keep the telemetry, but do not interrupt it with an earlier switch.
            if (reasonStr.startsWith("MixDrop:")) return;
            // Buffer seco persistente: só comuta se o vídeo estiver REALMENTE sem buffer (buf < 0.5s)
            // e travado continuamente por mais de 7 segundos, OU 5+ engasgos severos com buffer seco.
            // Se houver buffer à frente (ex: buf >= 1.5s), NUNCA dispara erro fatal nem derruba o player.
            const isBufferReallyDry = buf < 0.5;
            const isLongContinuousFreeze = dur >= 7 && isBufferReallyDry;
            const isSevereRecurrentStall = stalls >= 5 && dur >= 3 && isBufferReallyDry;

            if (isLongContinuousFreeze || isSevereRecurrentStall) {
              console.warn(`%c[NetflixPlayerSkin] 🚨 Servidor com buffer seco irrecuperável (${stalls} engasgos, travado: ${dur}s, buffer: ${buf}s). Comutando para servidor mais rápido...`, "color:#ef4444;font-weight:bold;");
              window.postMessage({ type: "WATCHPLAY_ERROR", reason: "buffer_depleted_frequent_stalls", playerFrameUrl: iframeRef.current?.src }, "*");
            }
          }
        } else if (e.data.event === "recovered") {
          console.log(
            `%c[NixPlay Telemetria] ✅ Recuperado após ${e.data.stallDuration}s de travamento (Buffer agora: ${e.data.bufferAhead}s)`,
            "color:#4ade80;font-weight:bold;"
          );
        }
        return;
      }
      if (
        msgType === "WATCHPLAY_STATUS" ||
        msgType === "PLAYER_STATUS" ||
        msgType === "status" ||
        msgType === "timeupdate"
      ) {
        const data = e.data.data || e.data;

        // Sinal real do player
        const hasRealSignal =
          data.currentTime > 0 || data.duration > 0 || data.readyState >= 2;

        if (hasRealSignal) {
          lastRealStatusAtRef.current = Date.now();
          if (firstSyncAtRef.current === 0) {
            firstSyncAtRef.current = Date.now();
          }
          setIsSyncStale((prev) => (prev ? false : prev));
          setHasEverSynced((prev) => (prev ? prev : true));
        }

        const incomingTime = typeof data.currentTime === "number" ? data.currentTime : null;

        // Se o player voltou a reproduzir normalmente no novo ponto após um seek (frente ou trás), encerra a transição imediatamente
        const seekTarget = lastSeekTargetRef.current;
        const seekOrigin = seekOriginTimeRef.current;
        const seekForward = seekTarget >= seekOrigin;
        const reachedSeekTarget = incomingTime !== null && (
          Math.abs(incomingTime - seekTarget) <= 1.5 ||
          (seekForward && incomingTime >= seekTarget - 0.5 && incomingTime <= seekTarget + 12) ||
          (!seekForward && incomingTime <= seekTarget + 1.5 && incomingTime < seekOrigin - 0.5)
        );
        if (isSeekingTransitionRef.current && !data.paused && reachedSeekTarget) {
          setIsSeekingTransition(false);
          if (seekTransitionTimerRef.current) clearTimeout(seekTransitionTimerRef.current);
        }

        const nowMs = Date.now();
        const isPlayLocked = nowMs < playLockUntilRef.current;
        if (data.paused === true && isPlayLocked && nowMs - lastPlayRetryAtRef.current >= 400) {
          lastPlayRetryAtRef.current = nowMs;
          sendCommand({ type: "PLAY" });
        }

        setPlayerStatus((prev) => {
          let updatedTime = prev.currentTime;
          const isSeekingLock = nowMs - lastSeekTimeRef.current < 1500;

          if (incomingTime !== null) {
            if (isSeekingLock) {
              // Durante o lock pós-seek, sincroniza de imediato quando o player alcança o novo ponto (ou keyframe)
              if (reachedSeekTarget) {
                updatedTime = incomingTime;
                lastSeekTimeRef.current = 0;
              } else {
                // Descarta pacotes obsoletos em trânsito anteriores ao momento do seek
                updatedTime = seekTarget;
              }
            } else {
              updatedTime = incomingTime;
            }
          }

          const resolvedPaused = typeof data.paused === "boolean"
            ? (data.paused && isPlayLocked ? false : data.paused)
            : prev.paused;

          const nextDuration = typeof data.duration === "number" && data.duration > 0 ? data.duration : prev.duration;
          const nextMuted = typeof data.muted === "boolean" ? data.muted : prev.muted;
          const nextVolume = typeof data.volume === "number" ? data.volume : prev.volume;
          const nextBuffered = typeof data.buffered === "number" ? data.buffered : prev.buffered;
          const nextPlaybackRate = typeof data.playbackRate === "number" ? data.playbackRate : prev.playbackRate;
          const nextReadyState = typeof data.readyState === "number" ? data.readyState : prev.readyState;
          const nextBuffering = data.buffering === true || (!(data.duration > 0 || prev.duration > 0 || data.currentTime > 0 || prev.currentTime > 0) && !(data.readyState >= 2));

          // Evita re-renderizar toda a arvore da skin 4x-10x/s quando apenas
          // fracoes de segundo mudam e nenhum estado discreto foi alterado.
          const timeTolerance = (controlsVisibleRef.current || hasActiveSubtitlesRef.current) ? 0.25 : 0.9;
          const isFirstNonZeroTick = prev.currentTime === 0 && updatedTime > 0;
          const isUnchanged =
            prev.identity === currentIdentityRef.current &&
            !isFirstNonZeroTick &&
            !isSeekingTransitionRef.current &&
            nextDuration === prev.duration &&
            resolvedPaused === prev.paused &&
            nextMuted === prev.muted &&
            nextVolume === prev.volume &&
            nextPlaybackRate === prev.playbackRate &&
            nextReadyState === prev.readyState &&
            nextBuffering === prev.buffering &&
            Math.abs(nextBuffered - prev.buffered) < 0.5 &&
            Math.abs(updatedTime - prev.currentTime) < timeTolerance;

          if (isUnchanged) {
            return prev;
          }

          return {
            ...prev,
            identity: currentIdentityRef.current,
            currentTime: updatedTime,
            duration: nextDuration,
            paused: resolvedPaused,
            muted: nextMuted,
            volume: nextVolume,
            buffered: nextBuffered,
            playbackRate: nextPlaybackRate,
            readyState: nextReadyState,
            buffering: nextBuffering,
          };
        });

        // Vídeo com som ativo → remove o aviso de som bloqueado
        if (typeof data.muted === "boolean" && data.muted === false) {
          setAutoplayMutedBanner((prev) => (prev ? false : prev));
        }
      }
    };

    window.addEventListener("message", handleMessage);
    sendCommand({ type: "REQUEST_STATUS" });

    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, [sendCommand, isTrustedMessageOrigin]);

  // Ao trocar de episódio/temporada, reinicia o aviso de som bloqueado E reseta muted
  useEffect(() => {
    setAutoplayMutedBanner(false);
    setPlayerStatus((p) => ({ ...p, muted: false }));
  }, [episode, season]);

  // Gesto do usuário (clique) habilita o som que o navegador bloqueou no autoplay
  const handleEnableSound = useCallback(() => {
    sendCommand({ type: "SET_MUTED", muted: false });
    sendCommand({ type: "PLAY" });
    setPlayerStatus((p) => ({ ...p, muted: false }));
    setAutoplayMutedBanner(false);
  }, [sendCommand]);

  // Sincronização periódica ativa com o iframe a cada 2.5s para manter o relógio fiel ao vídeo real
  useEffect(() => {
    if (playerStatus.paused) return;
    const syncInterval = setInterval(() => {
      sendCommand({ type: "REQUEST_STATUS" });
    }, 2500);
    return () => clearInterval(syncInterval);
  }, [playerStatus.paused, sendCommand]);

  // Vigia (watchdog): se já sincronizamos alguma vez e o player real parou
  // de reportar por mais de 10s enquanto deveria estar tocando, assumimos que
  // ele travou/deu buffer.
  // Grace period de 6s após o primeiro sync evita falsos positivos no
  // carregamento inicial (especialmente em localhost com HMR/devserver).
  useEffect(() => {
    if (!hasEverSynced) return;
    const watchdog = setInterval(() => {
      const now = Date.now();
      const gracePeriodActive = firstSyncAtRef.current > 0 && now - firstSyncAtRef.current < 6000;
      if (gracePeriodActive) {
        setIsSyncStale(false);
        return;
      }
      const stale = !playerStatus.paused && now - lastRealStatusAtRef.current > 10000;
      setIsSyncStale(stale);
    }, 1500);
    return () => clearInterval(watchdog);
  }, [hasEverSynced, playerStatus.paused]);

  // Reseta o timer de auto-hide ao mover o mouse ou tocar
  const handleUserActivity = useCallback(() => {
    if (isLocked) {
      // Quando bloqueado, toque mostra o prompt para desbloquear
      setShowUnlockPrompt(true);
      if (unlockPromptTimerRef.current) clearTimeout(unlockPromptTimerRef.current);
      unlockPromptTimerRef.current = setTimeout(() => {
        setShowUnlockPrompt(false);
      }, 3000);
      return;
    }

    setControlsVisible(true);
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
    }

    if (
      (!playerStatus.paused || isEffectiveExternal) &&
      !isScrubbing &&
      !isDraggingBrightness &&
      !isDraggingVolume &&
      !showSpeedMenu &&
      !showEpisodeDrawer &&
      !showAudioSubtitleModal
    ) {
      hideTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, isEffectiveExternal ? 3500 : 2800);
    }
  }, [
    isLocked,
    playerStatus.paused,
    isEffectiveExternal,
    isScrubbing,
    isDraggingBrightness,
    isDraggingVolume,
    showSpeedMenu,
    showEpisodeDrawer,
    showAudioSubtitleModal,
  ]);

  useEffect(() => {
    if (isEffectiveExternal) {
      handleUserActivity();
      return;
    }
    const now = Date.now();
    const isVoiceSilentCycle =
      now < suppressControlsUntilRef.current ||
      now < playLockUntilRef.current ||
      pausedByWakeRef.current;

    if (playerStatus.paused) {
      if (!isVoiceSilentCycle) {
        setControlsVisible(true);
        if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      }
    } else {
      // Quando o vídeo está em reprodução, agenda apenas o auto-hide dos controles
      // sem forçar setControlsVisible(true) ao recuperar AudioFocus do microfone no celular.
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      if (
        !isScrubbing &&
        !isDraggingBrightness &&
        !isDraggingVolume &&
        !showSpeedMenu &&
        !showEpisodeDrawer &&
        !showAudioSubtitleModal
      ) {
        hideTimerRef.current = setTimeout(() => {
          setControlsVisible(false);
        }, 2800);
      }
    }
  }, [
    playerStatus.paused,
    isEffectiveExternal,
    isScrubbing,
    isDraggingBrightness,
    isDraggingVolume,
    showSpeedMenu,
    showEpisodeDrawer,
    showAudioSubtitleModal,
  ]);

  const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);
  const handleMouseMoveActivity = useCallback((e: MouseEvent | React.MouseEvent) => {
    if (isTouchDevice) return;
    const nativeEvt = (e as React.MouseEvent).nativeEvent || (e as MouseEvent);
    if ((nativeEvt as any)?.sourceCapabilities?.firesTouchEvents) return;
    const x = e.clientX;
    const y = e.clientY;
    if (lastMousePosRef.current) {
      const dx = Math.abs(x - lastMousePosRef.current.x);
      const dy = Math.abs(y - lastMousePosRef.current.y);
      if (dx < 3 && dy < 3) return;
    }
    lastMousePosRef.current = { x, y };
    handleUserActivity();
  }, [handleUserActivity]);

  useEffect(() => {
    const handleWindowTouch = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (touch) {
        const h = window.innerHeight || 500;
        // Se tocar perto do topo (header) ou da base, acorda os controles do skin
        if (touch.clientY < h * 0.25 || touch.clientY > h * 0.75) {
          handleUserActivity();
        }
      }
    };
    if (!isTouchDevice) {
      window.addEventListener("mousemove", handleMouseMoveActivity, { passive: true });
    }
    window.addEventListener("touchstart", handleWindowTouch, { passive: true });
    return () => {
      window.removeEventListener("mousemove", handleMouseMoveActivity);
      window.removeEventListener("touchstart", handleWindowTouch);
    };
  }, [handleUserActivity, handleMouseMoveActivity]);

  // Play / Pause
  // Atualiza o estado local de forma otimista (resposta instantânea na UI),
  // mas isso é só um "palpite" até o iframe confirmar via postMessage.
  // Se o real player não confirmar em ~1.2s, mostramos um aviso sutil de
  // que aquela ação pode não ter chegado ao vídeo de fato — em vez de fingir
  // pra sempre que está tudo sincronizado.
  const actionUnconfirmedTimerRef = useRef<NodeJS.Timeout | null>(null);
  const requestActionConfirmation = useCallback(() => {
    const statusAtRequest = lastRealStatusAtRef.current;
    if (actionUnconfirmedTimerRef.current) clearTimeout(actionUnconfirmedTimerRef.current);
    actionUnconfirmedTimerRef.current = setTimeout(() => {
      // Se nenhum status novo chegou desde que a ação foi disparada, o comando
      // provavelmente não foi reconhecido por esse player específico.
      if (lastRealStatusAtRef.current === statusAtRequest) {
        setIsSyncStale(true);
      }
    }, 1200);
  }, []);

  const handleTogglePlay = () => {
    if (isLocked) return;
    pausedByWakeRef.current = false;
    const now = Date.now();
    if (playerStatus.paused) {
      playLockUntilRef.current = now + 1800;
      lastPlayRetryAtRef.current = now;
      sendCommand({ type: "PLAY" });
      setPlayerStatus((p) => ({ ...p, paused: false }));
    } else {
      manualPauseAtRef.current = now;
      playLockUntilRef.current = 0;
      lastVoicePlayAtRef.current = 0;
      sendCommand({ type: "PAUSE" });
      setPlayerStatus((p) => ({ ...p, paused: true }));
    }
    if (hasEverSynced) requestActionConfirmation();
    handleUserActivity();
  };

  // Salto relativo (-10s / +10s)
  const handleSeekRelative = (seconds: number) => {
    if (isLocked) return;
    const shouldResume = !playerStatus.paused;
    const maxDur = playerStatus.duration > 0 ? playerStatus.duration : 99999;
    const newTarget = Math.max(0, Math.min(playerStatus.currentTime + seconds, maxDur - 0.5));
    seekOriginTimeRef.current = playerStatus.currentTime;
    lastSeekTargetRef.current = newTarget;
    lastSeekTimeRef.current = Date.now();
    sendCommand({ type: "SEEK_RELATIVE", seconds, time: newTarget, resumePlay: shouldResume });
    setPlayerStatus((p) => ({ ...p, currentTime: newTarget }));
    setIsSeekingTransition(true);
    if (seekTransitionTimerRef.current) clearTimeout(seekTransitionTimerRef.current);
    seekTransitionTimerRef.current = setTimeout(() => {
      setIsSeekingTransition(false);
    }, 1400);
    handleUserActivity();
  };

  // Alterar taxa de velocidade
  const handlePlaybackRate = (rate: number) => {
    sendCommand({ type: "SET_PLAYBACK_RATE", rate });
    setPlayerStatus((p) => ({ ...p, playbackRate: rate }));
    setShowSpeedMenu(false);
    handleUserActivity();
  };

  // Controle de Brilho da Netflix (Sol à esquerda - Exibido apenas em Tela Cheia)
  const updateBrightnessFromPoint = useCallback(
    (clientX: number, clientY: number) => {
      const trackEl = brightnessTrackRef.current || brightnessBarRef.current;
      if (!trackEl) return;
      const rect = trackEl.getBoundingClientRect();
      let ratio: number;

      if (rect.width > rect.height) {
        // Barra orientada horizontalmente no ecrã (ex: quando o player está sob rotação de 90°)
        // No sentido de rotação de 90° horário: rect.left é o mínimo (0%) e rect.right é o máximo (100%)
        ratio = (clientX - rect.left) / Math.max(1, rect.width);
      } else {
        // Barra vertical padrão: rect.bottom é o mínimo (0%) e rect.top é o máximo (100%)
        ratio = (rect.bottom - clientY) / Math.max(1, rect.height);
      }

      const clampedRatio = Math.max(0, Math.min(1, ratio));
      const val = Math.round((0.2 + clampedRatio * 1.0) * 100) / 100;
      if (lastBrightnessValRef.current === val) return;
      lastBrightnessValRef.current = val;
      setBrightness(val);
      if (onBrightnessChange) {
        onBrightnessChange(val);
      }
    },
    [onBrightnessChange]
  );

  const lastBrightnessValRef = useRef<number | null>(null);
  const brightnessRafRef = useRef<number | null>(null);
  const pendingBrightnessPtRef = useRef<{ x: number; y: number } | null>(null);

  const scheduleBrightnessUpdate = useCallback((clientX: number, clientY: number) => {
    pendingBrightnessPtRef.current = { x: clientX, y: clientY };
    if (brightnessRafRef.current !== null) return;
    brightnessRafRef.current = requestAnimationFrame(() => {
      brightnessRafRef.current = null;
      const pt = pendingBrightnessPtRef.current;
      if (pt) updateBrightnessFromPoint(pt.x, pt.y);
    });
  }, [updateBrightnessFromPoint]);

  const handleBrightnessMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsDraggingBrightness(true);
    updateBrightnessFromPoint(e.clientX, e.clientY);
  };

  const handleBrightnessTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
    setIsDraggingBrightness(true);
    if (e.touches[0]) {
      updateBrightnessFromPoint(e.touches[0].clientX, e.touches[0].clientY);
    }
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isDraggingBrightness) {
        scheduleBrightnessUpdate(e.clientX, e.clientY);
      }
    };
    const handleTouchMove = (e: TouchEvent) => {
      if (isDraggingBrightness && e.touches[0]) {
        if (e.cancelable) e.preventDefault();
        scheduleBrightnessUpdate(e.touches[0].clientX, e.touches[0].clientY);
      }
    };
    const handleEnd = () => {
      if (isDraggingBrightness) {
        setIsDraggingBrightness(false);
      }
    };
    if (isDraggingBrightness) {
      window.addEventListener("mousemove", handleMouseMove);
      window.addEventListener("mouseup", handleEnd);
      window.addEventListener("touchmove", handleTouchMove, { passive: false });
      window.addEventListener("touchend", handleEnd);
      window.addEventListener("touchcancel", handleEnd);
    }
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleEnd);
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("touchend", handleEnd);
      window.removeEventListener("touchcancel", handleEnd);
      if (brightnessRafRef.current !== null) {
        cancelAnimationFrame(brightnessRafRef.current);
        brightnessRafRef.current = null;
      }
    };
  }, [isDraggingBrightness, scheduleBrightnessUpdate]);

  // Controle de Volume da Netflix (Alto-falante à direita - Exibido apenas em Tela Cheia, simétrico ao Brilho)
  // Ref de muted + coalescência RAF + quantização de 1% para não recriar listeners nem renderizar a 120Hz no drag
  const isMutedRef = useRef(playerStatus.muted);
  isMutedRef.current = playerStatus.muted;
  const lastVolumeValRef = useRef<number | null>(null);
  const volumeRafRef = useRef<number | null>(null);
  const pendingVolumePtRef = useRef<{ x: number; y: number } | null>(null);

  const updateVolumeFromPoint = useCallback(
    (clientX: number, clientY: number) => {
      const trackEl = volumeTrackRef.current || volumeBarRef.current;
      if (!trackEl) return;
      const rect = trackEl.getBoundingClientRect();
      let ratio: number;

      if (rect.width > rect.height) {
        // Barra horizontalizada sob rotação de 90°
        ratio = (clientX - rect.left) / Math.max(1, rect.width);
      } else {
        // Barra vertical padrão
        ratio = (rect.bottom - clientY) / Math.max(1, rect.height);
      }

      const clampedRatio = Math.round(Math.max(0, Math.min(1, ratio)) * 100) / 100;
      if (lastVolumeValRef.current === clampedRatio && !(clampedRatio > 0 && isMutedRef.current)) return;
      lastVolumeValRef.current = clampedRatio;

      sendCommand({ type: "SET_VOLUME", volume: clampedRatio });
      if (clampedRatio > 0 && isMutedRef.current) {
        sendCommand({ type: "SET_MUTED", muted: false });
      }
      setPlayerStatus((p) => ({
        ...p,
        volume: clampedRatio,
        muted: clampedRatio === 0 ? true : p.muted && clampedRatio === 0,
      }));
    },
    [sendCommand]
  );

  const scheduleVolumeUpdate = useCallback((clientX: number, clientY: number) => {
    pendingVolumePtRef.current = { x: clientX, y: clientY };
    if (volumeRafRef.current !== null) return;
    volumeRafRef.current = requestAnimationFrame(() => {
      volumeRafRef.current = null;
      const pt = pendingVolumePtRef.current;
      if (pt) updateVolumeFromPoint(pt.x, pt.y);
    });
  }, [updateVolumeFromPoint]);

  const handleVolumeMouseDown = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsDraggingVolume(true);
    updateVolumeFromPoint(e.clientX, e.clientY);
  };

  const handleVolumeTouchStart = (e: React.TouchEvent) => {
    e.stopPropagation();
    setIsDraggingVolume(true);
    if (e.touches[0]) {
      updateVolumeFromPoint(e.touches[0].clientX, e.touches[0].clientY);
    }
  };

  useEffect(() => {
    const handleMouseMove = (e: MouseEvent) => {
      if (isDraggingVolume) {
        scheduleVolumeUpdate(e.clientX, e.clientY);
      }
    };
    const handleTouchMove = (e: TouchEvent) => {
      if (isDraggingVolume && e.touches[0]) {
        if (e.cancelable) e.preventDefault();
        scheduleVolumeUpdate(e.touches[0].clientX, e.touches[0].clientY);
      }
    };
    const handleEnd = () => {
      if (isDraggingVolume) {
        setIsDraggingVolume(false);
      }
    };
    if (isDraggingVolume) {
      window.addEventListener("mousemove", handleMouseMove);
      window.addEventListener("mouseup", handleEnd);
      window.addEventListener("touchmove", handleTouchMove, { passive: false });
      window.addEventListener("touchend", handleEnd);
      window.addEventListener("touchcancel", handleEnd);
    }
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleEnd);
      window.removeEventListener("touchmove", handleTouchMove);
      window.removeEventListener("touchend", handleEnd);
      window.removeEventListener("touchcancel", handleEnd);
      if (volumeRafRef.current !== null) {
        cancelAnimationFrame(volumeRafRef.current);
        volumeRafRef.current = null;
      }
    };
  }, [isDraggingVolume, scheduleVolumeUpdate]);

  // Controle da Barra de Progresso (Scrubber) com Fidelidade de Toque e Suporte a Rotação
  const getTimeFromEvent = useCallback((clientX: number, clientY: number): number => {
    if (!progressBarRef.current || playerStatus.duration <= 0) return 0;
    const rect = progressBarRef.current.getBoundingClientRect();
    let pos = 0;
    if (isRotated) {
      // Quando a tela está rotacionada 90° em modo paisagem, o eixo visual da barra acompanha o eixo Y da tela física
      const h = rect.height || 1;
      pos = Math.max(0, Math.min(1, (clientY - rect.top) / h));
    } else {
      const w = rect.width || 1;
      pos = Math.max(0, Math.min(1, (clientX - rect.left) / w));
    }
    return pos * playerStatus.duration;
  }, [isRotated, playerStatus.duration]);

  const handleProgressBarMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!progressBarRef.current || playerStatus.duration <= 0) return;
    const time = getTimeFromEvent(e.clientX, e.clientY);
    const posPercent = (time / playerStatus.duration) * 100;
    setHoverPosPercent(posPercent);
    setHoverTime(time);

    if (isScrubbing) {
      scrubTimeRef.current = time;
      setScrubTime(time);
    }
  };

  const handleProgressBarMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (isLocked || playerStatus.duration <= 0) return;
    wasPlayingBeforeScrubRef.current = !playerStatus.paused;
    const time = getTimeFromEvent(e.clientX, e.clientY);
    const posPercent = (time / playerStatus.duration) * 100;
    setHoverPosPercent(posPercent);
    setHoverTime(time);
    scrubTimeRef.current = time;
    setIsScrubbing(true);
    setScrubTime(time);
  };

  const handleProgressBarTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (isLocked || playerStatus.duration <= 0) return;
    const touch = e.touches[0];
    if (!touch) return;
    wasPlayingBeforeScrubRef.current = !playerStatus.paused;
    const time = getTimeFromEvent(touch.clientX, touch.clientY);
    const posPercent = (time / playerStatus.duration) * 100;
    setHoverPosPercent(posPercent);
    setHoverTime(time);
    scrubTimeRef.current = time;
    setIsScrubbing(true);
    setScrubTime(time);
  };

  useEffect(() => {
    const handleGlobalMouseMove = (e: MouseEvent) => {
      if (!isScrubbing) return;
      const time = getTimeFromEvent(e.clientX, e.clientY);
      const posPercent = (time / playerStatus.duration) * 100;
      setHoverPosPercent(posPercent);
      setHoverTime(time);
      scrubTimeRef.current = time;
      setScrubTime(time);
    };

    const handleGlobalTouchMove = (e: TouchEvent) => {
      if (!isScrubbing) return;
      if (e.cancelable) e.preventDefault();
      const touch = e.touches[0];
      if (!touch) return;
      const time = getTimeFromEvent(touch.clientX, touch.clientY);
      const posPercent = (time / playerStatus.duration) * 100;
      setHoverPosPercent(posPercent);
      setHoverTime(time);
      scrubTimeRef.current = time;
      setScrubTime(time);
    };

    const handleGlobalMouseUp = (e: MouseEvent) => {
      if (!isScrubbing) return;
      const time = scrubTimeRef.current;
      seekOriginTimeRef.current = currentTimeRef.current;
      lastSeekTargetRef.current = time;
      lastSeekTimeRef.current = Date.now();
      const shouldResume = wasPlayingBeforeScrubRef.current;

      sendCommand({ type: "SEEK_ABSOLUTE", time, resumePlay: shouldResume });
      setPlayerStatus((p) => ({ ...p, currentTime: time }));
      setIsScrubbing(false);
      setHoverTime(null);
      setIsSeekingTransition(true);

      if (seekTransitionTimerRef.current) clearTimeout(seekTransitionTimerRef.current);
      seekTransitionTimerRef.current = setTimeout(() => {
        setIsSeekingTransition(false);
      }, 1400);
      handleUserActivity();
    };

    const handleGlobalTouchEnd = (e: TouchEvent) => {
      if (!isScrubbing) return;
      const time = scrubTimeRef.current;
      seekOriginTimeRef.current = currentTimeRef.current;
      lastSeekTargetRef.current = time;
      lastSeekTimeRef.current = Date.now();
      const shouldResume = wasPlayingBeforeScrubRef.current;

      sendCommand({ type: "SEEK_ABSOLUTE", time, resumePlay: shouldResume });
      setPlayerStatus((p) => ({ ...p, currentTime: time }));
      setIsScrubbing(false);
      setHoverTime(null);
      setIsSeekingTransition(true);

      if (seekTransitionTimerRef.current) clearTimeout(seekTransitionTimerRef.current);
      seekTransitionTimerRef.current = setTimeout(() => {
        setIsSeekingTransition(false);
      }, 1400);
      handleUserActivity();
    };

    if (isScrubbing) {
      window.addEventListener("mousemove", handleGlobalMouseMove);
      window.addEventListener("mouseup", handleGlobalMouseUp);
      window.addEventListener("touchmove", handleGlobalTouchMove, { passive: false });
      window.addEventListener("touchend", handleGlobalTouchEnd);
      window.addEventListener("touchcancel", handleGlobalTouchEnd);
    }

    return () => {
      window.removeEventListener("mousemove", handleGlobalMouseMove);
      window.removeEventListener("mouseup", handleGlobalMouseUp);
      window.removeEventListener("touchmove", handleGlobalTouchMove);
      window.removeEventListener("touchend", handleGlobalTouchEnd);
      window.removeEventListener("touchcancel", handleGlobalTouchEnd);
    };
  }, [isScrubbing, getTimeFromEvent, sendCommand, handleUserActivity, playerStatus.duration]);

  // Atalhos de teclado
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Dona única dos atalhos S/N/F (o modal não trata mais essas teclas).
      // Nunca sequestra atalhos do navegador/sistema (Ctrl+F, Cmd+S, Alt+...).
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (
        document.activeElement &&
        (document.activeElement.tagName === "INPUT" || document.activeElement.tagName === "TEXTAREA")
      ) {
        return;
      }

      const keyLower = (e.key || "").toLowerCase();

      switch (keyLower) {
        case " ":
        case "k":
        case "mediaplaypause":
          e.preventDefault();
          handleTogglePlay();
          break;
        case "mediaplay":
        case "play":
          e.preventDefault();
          if (playerStatus.paused) handleTogglePlay();
          break;
        case "mediapause":
        case "pause":
          e.preventDefault();
          if (!playerStatus.paused) handleTogglePlay();
          break;
        case "enter":
          // Tecla OK/Enter de controle remoto de TV: se não houver botão/input focado, aciona Play/Pause
          if (!document.activeElement || document.activeElement.tagName !== "BUTTON") {
            e.preventDefault();
            handleTogglePlay();
          }
          break;
        case "mediafastforward":
          e.preventDefault();
          handleSeekRelative(10);
          break;
        case "mediarewind":
          e.preventDefault();
          handleSeekRelative(-10);
          break;
        case "arrowleft":
          e.preventDefault();
          handleSeekRelative(-10);
          break;
        case "arrowright":
          e.preventDefault();
          handleSeekRelative(10);
          break;
        case "f":
          e.preventDefault();
          if (needsNativeFullscreenPrompt && onRequestNativeFullscreen) {
            onRequestNativeFullscreen();
          } else {
            onToggleFullscreen();
          }
          break;
        case "s":
          // Sem gate de série: o handler antigo do modal aceitava S também
          // em filme; manter o atalho em todos os modos.
          e.preventDefault();
          setHasSkippedThisEpisode(true);
          handleSkipIntroAction();
          break;
        case "n":
          if (isSeries) {
            e.preventDefault();
            handlePlayNextRef.current?.();
          }
          break;
        case "m":
          e.preventDefault();
          sendCommand({ type: "SET_MUTED", muted: !playerStatus.muted });
          setPlayerStatus((p) => ({ ...p, muted: !p.muted }));
          break;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    handleTogglePlay,
    playerStatus.muted,
    sendCommand,
    onToggleFullscreen,
    needsNativeFullscreenPrompt,
    onRequestNativeFullscreen,
    isSeries,
    handleSkipIntroAction,
    onEpisodeChange,
    episode,
  ]);

  // Cálculos da timeline
  const hasValidDuration = playerStatus.duration > 0 && !isNaN(playerStatus.duration) && playerStatus.duration !== Infinity;
  const displayCurrentTime = isScrubbing ? scrubTime : playerStatus.currentTime;
  const duration = hasValidDuration ? playerStatus.duration : 0;
  const remainingTime = hasValidDuration ? Math.max(0, duration - displayCurrentTime) : 0;
  const playedPercent = hasValidDuration && duration > 0 ? Math.min(100, Math.max(0, (displayCurrentTime / duration) * 100)) : 0;
  const bufferedPercent = hasValidDuration && duration > 0 ? Math.min(100, Math.max(0, (playerStatus.buffered / duration) * 100)) : 0;

  // ========================================================
  // RECURSO: PRÓXIMO EPISÓDIO FLUTUANTE (NETFLIX & DISNEY+)
  // ========================================================
  const nextEpisode = useMemo(() => {
    return computeNextEpisode({
      isSeries,
      episode,
      season,
      episodesList,
      availableSeasons,
      totalEpisodes,
      catalogVerifiedEpisodes,
    });
  }, [isSeries, episodesList, episode, season, availableSeasons, totalEpisodes, catalogVerifiedEpisodes]);

  // Galeria local instantânea de cenas dos episódios da temporada (já em memória via episodesList)
  const seasonEpisodeStills = useMemo(() => {
    if (!isSeries || !episodesList || episodesList.length === 0) return [];
    return episodesList
      .filter((e) => e && e.still_path)
      .map((e) => `https://image.tmdb.org/t/p/w300${e.still_path}`);
  }, [isSeries, episodesList]);

  // Miniatura da cena correspondente ao ponto da timeline (hover ou touch)
  const previewThumbnail = useMemo(() => {
    const activeGallery = timelinePreviews.length > 0 ? timelinePreviews : seasonEpisodeStills;
    if (activeGallery.length > 0 && hoverPosPercent !== null && hoverPosPercent !== undefined) {
      const idx = Math.min(
        activeGallery.length - 1,
        Math.max(0, Math.floor((hoverPosPercent / 100) * activeGallery.length))
      );
      return activeGallery[idx];
    }
    if (isSeries && nextEpisode?.still_path) {
      return `https://image.tmdb.org/t/p/w300${nextEpisode.still_path}`;
    }
    return backdropUrl || imageUrl || null;
  }, [timelinePreviews, seasonEpisodeStills, hoverPosPercent, isSeries, nextEpisode, backdropUrl, imageUrl]);

  // Posição horizontal do card com clamp nas laterais para nunca vazar da tela
  const clampedPosPercent = useMemo(() => {
    if (!progressBarRef.current) return Math.max(8, Math.min(92, hoverPosPercent));
    const barWidth = progressBarRef.current.clientWidth || 300;
    const halfCardPx = barWidth < 450 ? 64 : 88;
    const targetPx = (hoverPosPercent / 100) * barWidth;
    const clampedPx = Math.max(halfCardPx + 4, Math.min(barWidth - halfCardPx - 4, targetPx));
    return (clampedPx / barWidth) * 100;
  }, [hoverPosPercent]);



  const isMovieContinuation = !isSeries && !!nextMovieInfo;
  const [showNextEpisodePrompt, setShowNextEpisodePrompt] = useState<boolean>(false);
  const [isPromptDismissed, setIsPromptDismissed] = useState<boolean>(false);

  // Reseta estado do prompt ao trocar de episódio, temporada ou filme
  useEffect(() => {
    setShowNextEpisodePrompt(false);
    setIsPromptDismissed(false);
  }, [episode, season, tmdbId, mediaId, nextMovieInfo?.id]);

  // Handler unificado para avançar para o próximo episódio ou próximo filme
  const handlePlayNextRef = useRef<() => void>(() => {});
  const handlePlayNext = useCallback(() => {
    setShowNextEpisodePrompt(false);
    setIsPromptDismissed(true);

    if (isMovieContinuation && nextMovieInfo && onPlayNextMovie) {
      onPlayNextMovie(nextMovieInfo);
    } else if (isSeries) {
      if (nextEpisode?.isNextSeason && onSeasonChange) {
        onSeasonChange(nextEpisode.seasonNumber);
      } else if (nextEpisode && onEpisodeChange) {
        onEpisodeChange(nextEpisode.episode_number);
      } else if (!nextEpisode && (!episodesList || episodesList.length === 0) && onEpisodeChange && typeof episode === 'number') {
        onEpisodeChange(episode + 1);
      }
    }
  }, [isMovieContinuation, nextMovieInfo, onPlayNextMovie, isSeries, nextEpisode, episodesList, episode, onSeasonChange, onEpisodeChange]);
  handlePlayNextRef.current = handlePlayNext;

  // Handler para dispensar o prompt e ver os créditos completos
  const handleDismissNextPrompt = useCallback(() => {
    setShowNextEpisodePrompt(false);
    setIsPromptDismissed(true);
  }, []);

  // Monitora o progresso para ativar o card nos créditos finais (séries ou filmes de franquia)
  // Sem avanço automático: o card fica visível aguardando o clique do usuário
  useEffect(() => {
    if (isPromptDismissed || !hasValidDuration) return;

    if (isSeries && nextEpisode) {
      // Séries: créditos finais nos últimos 120 segundos ou quando o vídeo chega ao fim
      const isNearEnd = (duration >= 120 && remainingTime <= 80 && playedPercent >= 80) || (remainingTime <= 5 && duration > 0);
      if (isNearEnd) {
        if (!showNextEpisodePrompt) {
          setShowNextEpisodePrompt(true);
        }
      } else if (remainingTime > 95 && showNextEpisodePrompt) {
        setShowNextEpisodePrompt(false);
      }
    } else if (isMovieContinuation && nextMovieInfo) {
      // Filmes: créditos finais nos últimos 120 segundos (ou 90% assistido em longa-metragens >= 10min)
      if (duration >= 600 && remainingTime <= 120 && remainingTime > 2 && playedPercent >= 90) {
        if (!showNextEpisodePrompt) {
          setShowNextEpisodePrompt(true);
        }
      } else if (remainingTime > 150 && showNextEpisodePrompt) {
        setShowNextEpisodePrompt(false);
      }
    }
  }, [remainingTime, playedPercent, hasValidDuration, duration, isSeries, nextEpisode, isMovieContinuation, nextMovieInfo, isPromptDismissed, showNextEpisodePrompt]);

  // Formato do título central da Netflix: S1:E1 ou Nome do Filme
  const topTitleText = isSeries
    ? `S${season}:E${episode}`
    : `"${title || "Filme"}"`;

  // Ocultar controles nativos em players externos é resolvido bloqueando eventos de ponteiro no iframe,
  // permitindo que a Skin Netflix seja a única UI interativa (z-index superior).

  return (
    <div
      onMouseMove={handleMouseMoveActivity}
      onClick={handleUserActivity}
      className={`absolute inset-0 z-30 select-none overflow-hidden transition-all duration-300 pointer-events-none ${
        controlsVisible && !isLocked ? "cursor-default" : "cursor-none"
      }`}
    >
      {/* Camada de Ajuste de Brilho Visual (Escurece ou Clareia o Vídeo com compatibilidade total) */}
      <div
        className={`absolute inset-0 pointer-events-none z-10 ${
          isDraggingBrightness || touchHud?.type === "brightness" ? "transition-none" : "transition-colors duration-75"
        }`}
        style={{
          backgroundColor:
            brightness < 1.0
              ? `rgba(0, 0, 0, ${((1.0 - brightness) * 0.85).toFixed(2)})`
              : brightness > 1.0
              ? `rgba(255, 255, 255, ${((brightness - 1.0) * 0.45).toFixed(2)})`
              : "transparent",
        }}
      />

      {/* Clique simples no fundo para Play/Pause e Gestos Touch Mobile */}
      <div
        className={`absolute inset-0 z-0 touch-none ${
          isEffectiveExternal ? "pointer-events-none" : "cursor-default pointer-events-auto"
        }`}
        onDoubleClick={
          isEffectiveExternal
            ? undefined
            : needsNativeFullscreenPrompt && onRequestNativeFullscreen
            ? onRequestNativeFullscreen
            : onToggleFullscreen
        }
      />

      {/* HUD Flutuante de Gestos Touch (Brilho & Volume) */}
      {touchHud && (
        <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 z-50 pointer-events-none bg-black/85 backdrop-blur-md border border-white/20 px-6 py-4 rounded-3xl flex flex-col items-center gap-2.5 text-white shadow-2xl animate-in zoom-in-95 fade-in duration-150">
          {touchHud.type === "brightness" ? (
            <Sun className="w-8 h-8 text-amber-400 stroke-[2] animate-pulse" />
          ) : (
            <Volume2 className="w-8 h-8 text-white stroke-[2] animate-pulse" />
          )}
          <span className="text-xs font-bold uppercase tracking-wider text-neutral-300">
            {touchHud.type === "brightness" ? "Brilho" : "Volume"}
          </span>
          <div className="w-28 h-2 bg-white/20 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-75 ${
                touchHud.type === "brightness" ? "bg-amber-400" : "bg-orange-500"
              }`}
              style={{ width: `${touchHud.value}%` }}
            />
          </div>
          <span className="text-xs font-black tabular-nums text-white">{touchHud.value}%</span>
        </div>
      )}

      {/* Aviso de Som Bloqueado pelo Navegador (autoplay mudo) — clique ativa o som */}
      {autoplayMutedBanner && (
        <button
          onClick={handleEnableSound}
          className="absolute bottom-24 sm:bottom-28 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 px-4 py-2.5 rounded-full bg-black/90 border border-amber-400/50 text-white text-[11px] sm:text-xs font-bold shadow-2xl backdrop-blur-md hover:bg-neutral-900 hover:border-amber-400 transition-all active:scale-95 cursor-pointer animate-in fade-in slide-in-from-bottom-3 duration-300 pointer-events-auto max-w-[92%]"
          title="Ativar som"
        >
          <VolumeX className="w-4 h-4 text-amber-400 shrink-0" />
          <span className="truncate">Som bloqueado pelo navegador — toque para ativar</span>
        </button>
      )}

      {/* Gradientes Suaves de Cinema (Superior e Inferior) */}
      <div
        className={`absolute inset-0 pointer-events-none transition-opacity duration-300 ${
          controlsVisible && !isLocked ? "opacity-100" : "opacity-0"
        }`}
      >
        <div className="absolute top-0 left-0 right-0 h-28 sm:h-36 bg-gradient-to-b from-black/90 via-black/50 to-transparent" />
        {!isEffectiveExternal && (
          <div className="absolute bottom-0 left-0 right-0 h-36 sm:h-44 bg-gradient-to-t from-black/95 via-black/60 to-transparent" />
        )}
      </div>

      {/* ===== SUBTITLE OVERLAY ===== */}
      {activeCue && selectedSubtitle === "on" && (
        <div
          style={{
            position: "absolute",
            bottom: "15%",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 30,
            pointerEvents: "none",
            textAlign: "center",
            maxWidth: "80%",
          }}
        >
          <span
            style={{
              display: "inline-block",
              background: "transparent",
              color: "#fff",
              fontSize: "clamp(18px, 3vw, 32px)",
              fontFamily: '"Helvetica Neue", Helvetica, Arial, sans-serif',
              fontWeight: 700,
              padding: "0",
              lineHeight: 1.25,
              textShadow: "0px 0px 7px rgba(0,0,0,1), 0px 0px 5px rgba(0,0,0,1), -1px -1px 0 #000, 1px -1px 0 #000, -1px 1px 0 #000, 1px 1px 0 #000",
              whiteSpace: "pre-line",
            }}
          >
            {activeCue}
          </span>
        </div>
      )}
      {/* ========================================================
          MODO BLOQUEADO (LOCK MODE DA NETFLIX)
          ======================================================== */}
      {isLocked && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            setShowUnlockPrompt(true);
            if (unlockPromptTimerRef.current) clearTimeout(unlockPromptTimerRef.current);
            unlockPromptTimerRef.current = setTimeout(() => {
              setShowUnlockPrompt(false);
            }, 3500);
          }}
          className="absolute inset-0 z-40 flex items-end justify-center pb-16 cursor-pointer pointer-events-auto"
        >
          {showUnlockPrompt && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                setIsLocked(false);
                setShowUnlockPrompt(false);
                setControlsVisible(true);
              }}
              className="flex items-center gap-2.5 px-6 py-3.5 rounded-full bg-black/90 border border-white/30 text-white font-bold text-sm shadow-2xl backdrop-blur-md hover:bg-neutral-900 transition-all active:scale-95 cursor-pointer animate-in fade-in zoom-in duration-200 group"
            >
              <Lock className="w-5 h-5 text-orange-500 group-hover:hidden transition-all animate-pulse" />
              <Unlock className="w-5 h-5 text-emerald-400 hidden group-hover:inline transition-all" />
              <span>Tela Bloqueada. Toque para Desbloquear</span>
            </button>
          )}
        </div>
      )}

      {/* ========================================================
          1. BARRA SUPERIOR (HEADER EXATO DA NETFLIX)
          Centro: Título + Badge CAM | Direita: Tela Cheia + X
          ======================================================== */}
      {!isMiniPlayer && (
        <div
          className={`absolute top-0 left-0 right-0 z-20 px-3 sm:px-6 pt-2.5 sm:pt-4 flex items-center justify-between gap-2 sm:gap-4 transition-all duration-300 ${
            controlsVisible && !isLocked ? "opacity-100 translate-y-0 pointer-events-auto" : "opacity-0 -translate-y-4 pointer-events-none"
          }`}
        >
        {/* Esquerda: Cadeado (Lock) — só ícone, canto superior esquerdo, apenas em tela cheia */}
        {isFullscreen ? (
          <button
            onClick={handleLockScreen}
            title="Bloquear controles da tela"
            aria-label="Bloquear controles da tela"
            className="group w-8 h-8 sm:w-10 sm:h-10 flex items-center justify-center text-white/90 hover:text-white transition-colors cursor-pointer shrink-0"
          >
            {isLocking ? (
              <Lock className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.7] text-orange-500 scale-110 transition-transform animate-pulse shrink-0" />
            ) : (
              <Unlock className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.7] text-white/80 group-hover:text-white transition-transform group-hover:scale-110 shrink-0" />
            )}
          </button>
        ) : (
          <div className="w-8 sm:w-10 pointer-events-none"></div>
        )}

        {/* Centro: Título formatado S1:E1 "Pilot" com Centralização Absoluta Perfeita */}
        <div className="absolute left-1/2 -translate-x-1/2 top-2.5 sm:top-4 bottom-0 flex items-center justify-center pointer-events-none max-w-[50%] sm:max-w-[65%] px-2 z-10 gap-2">
          <span className="text-white text-xs sm:text-sm md:text-base font-semibold tracking-wide drop-shadow truncate block text-center">
            {topTitleText}
          </span>
          {isEffectiveExternal && (
            <span className="hidden xs:inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 shadow-sm shrink-0">
              Controles Nativos
            </span>
          )}
        </div>

        {/* Direita: Botão Aspect Ratio (Apenas em Tela Cheia) + Botão PiP + Botão Girar Tela + Botão Tela Cheia + Botão Fechar X */}
        <div className="flex items-center justify-end gap-1 sm:gap-2 ml-auto z-20">
          {/* Botão Aspect Ratio (Zoom / Preencher / Esticar) - Exibido exclusivamente em TELA CHEIA */}
          {isFullscreen && onToggleAspectRatio && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                onToggleAspectRatio();
              }}
              className={`p-1.5 sm:p-2 transition-all cursor-pointer rounded-full hover:bg-white/10 flex items-center gap-1 ${
                aspectRatio === "cover"
                  ? "text-orange-400 bg-orange-500/20"
                  : aspectRatio === "stretch"
                  ? "text-amber-400 bg-amber-500/20"
                  : "text-white/90 hover:text-white"
              }`}
              title={`Proporção: ${
                aspectRatio === "cover" ? "Preencher (Zoom)" : aspectRatio === "stretch" ? "Esticar" : "Ajustar (Padrão)"
              }`}
            >
              <Scan className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.8]" />
              <span className="text-[10px] font-bold hidden sm:inline uppercase tracking-tight">
                {aspectRatio === "cover" ? "Zoom" : aspectRatio === "stretch" ? "Esticar" : "Ajustar"}
              </span>
            </button>
          )}

          {/* Botão Picture-in-Picture (Mini-Player Flutuante) */}
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleTogglePiP();
            }}
            className={`p-1.5 sm:p-2 transition-colors cursor-pointer rounded-full hover:bg-white/10 ${
              isMiniPlayer ? "text-orange-400 bg-orange-500/20" : "text-white/90 hover:text-white"
            }`}
            title={isMiniPlayer ? "Restaurar Player Normal" : "Mini-Player Flutuante (Picture-in-Picture)"}
          >
            <PictureInPicture2 className="w-4 h-4 sm:w-5 sm:h-5 stroke-[1.8]" />
          </button>

          {/* Botão Assistente de Voz Infinity com Ícones & Animações Premium */}
          {voiceSupported && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                if (voiceAwake) {
                  toggleContinuousMode();
                } else {
                  triggerPushToTalk();
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                toggleContinuousMode();
              }}
              className={`p-1.5 sm:p-2 transition-all duration-300 cursor-pointer rounded-full relative flex items-center justify-center min-h-[44px] min-w-[44px] ${
                voiceAwake
                  ? "text-amber-300 border border-orange-500/70 backdrop-blur-md bg-gradient-to-r from-orange-600/40 via-amber-600/35 to-orange-600/40 shadow-[0_0_20px_rgba(249,115,22,0.65)] scale-105"
                  : "text-white/90 hover:text-white hover:bg-white/10"
              }`}
              aria-label={
                voiceAwake
                  ? "Ouvindo comando de voz. Clique para desativar"
                  : voiceContinuous && voiceListening
                  ? "Falar comando de voz ou dizer Infinity"
                  : "Ativar assistente de voz"
              }
              title={
                voiceAwake
                  ? "Ouvindo comando agora! (Clique para desativar o assistente de voz)"
                  : voiceContinuous && voiceListening
                  ? 'Clique para falar um comando ou diga "Infinity" (Botão direito: Desativar)'
                  : "Clique para ativar e falar comando de voz"
              }
            >
              {voiceAwake ? (
                <div className="relative flex items-center justify-center">
                  <AudioWaveform className="w-5 h-5 sm:w-6 sm:h-6 text-orange-400 stroke-[2.2] animate-pulse" />
                  <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-emerald-400 animate-ping" />
                  <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-emerald-400" />
                </div>
              ) : voiceContinuous ? (
                <div className="relative flex items-center justify-center">
                  <AudioLines className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
                  <span className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full bg-emerald-400/90" />
                </div>
              ) : (
                <AudioLines className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
              )}
            </button>
          )}

          {/* Botão de Transmitir removido e movido para a interface principal (DetailsPage) */}

          {isFullscreen && needsNativeFullscreenPrompt && onRequestNativeFullscreen && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onRequestNativeFullscreen();
              }}
              className="p-1.5 sm:p-2 text-orange-400 hover:text-orange-300 bg-orange-500/15 hover:bg-orange-500/25 border border-orange-500/40 transition-colors cursor-pointer rounded-full min-h-[44px] min-w-[44px] flex items-center justify-center"
              title="Ativar Tela Cheia Real do Navegador (F)"
              aria-label="Ativar Tela Cheia Real do Navegador"
            >
              <Maximize2 className="w-5 h-5 sm:w-6 sm:h-6 stroke-[2]" />
            </button>
          )}

          <button
            onClick={(e) => {
              e.stopPropagation();
              onToggleFullscreen();
            }}
            className="p-1.5 sm:p-2 text-white/90 hover:text-white transition-colors cursor-pointer rounded-full hover:bg-white/10 min-h-[44px] min-w-[44px] flex items-center justify-center"
            title={isFullscreen ? "Sair da Tela Cheia / Widescreen (F)" : "Tela Cheia / Modo Widescreen (F)"}
          >
            {isFullscreen ? (
              <Minimize2 className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
            ) : (
              <Maximize2 className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
            )}
          </button>

          <button
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            className="p-1.5 sm:p-2 text-white/90 hover:text-white transition-colors cursor-pointer rounded-full hover:bg-white/10"
            title="Fechar (Esc)"
          >
            <X className="w-5 h-5 sm:w-6 sm:h-6 stroke-[1.8]" />
          </button>
        </div>
      </div>
      )}

      {/* Aura Neon de Cinema no Perímetro do Player APENAS quando o Assistente desperta para a voz humana */}
      {(voiceAwake || (voiceFeedback.visible && voiceFeedback.type === 'listening')) && (
        <div className="absolute inset-0 pointer-events-none z-40 transition-opacity duration-300 ring-2 ring-inset ring-orange-500/60 shadow-[inset_0_0_50px_rgba(249,115,22,0.28)] rounded-none sm:rounded-2xl animate-pulse" />
      )}

      {/* Aviso clicável quando o navegador bloqueia requestFullscreen automático em comando de voz */}
      {isFullscreen && needsNativeFullscreenPrompt && !isLocked && !isMiniPlayer && onRequestNativeFullscreen && (
        <div className="absolute bottom-24 sm:bottom-28 left-1/2 -translate-x-1/2 z-50 pointer-events-auto flex items-center gap-1.5 max-w-[calc(100vw-2rem)] rounded-full bg-neutral-950/92 backdrop-blur-xl border border-orange-500/50 shadow-[0_10px_35px_rgba(0,0,0,0.9),0_0_20px_rgba(249,115,22,0.3)] p-1 pl-3 animate-in fade-in zoom-in-95">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRequestNativeFullscreen();
            }}
            className="flex items-center gap-2 text-xs sm:text-sm font-bold text-white hover:text-orange-300 transition-colors cursor-pointer min-h-[44px] pr-1 min-w-0"
          >
            <Maximize2 className="w-4 h-4 text-orange-400 shrink-0" />
            <span className="truncate">Clique aqui ou aperte F para Tela Cheia real</span>
          </button>
          {onDismissNativeFullscreenPrompt && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDismissNativeFullscreenPrompt();
              }}
              aria-label="Fechar aviso de tela cheia"
              className="w-11 h-11 rounded-full flex items-center justify-center text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      )}

      {/* Feedback Visual Futurista do Assistente de Voz Infinity */}
      {voiceFeedback.visible && (
        <div className="absolute top-16 sm:top-20 left-1/2 -translate-x-1/2 z-50 pointer-events-none flex items-center gap-3 px-5 py-2.5 rounded-2xl bg-neutral-950/90 backdrop-blur-2xl border border-white/20 text-white shadow-[0_12px_40px_rgba(0,0,0,0.9),0_0_25px_rgba(249,115,22,0.35)] transition-all duration-300 animate-in fade-in zoom-in-95">
          {voiceFeedback.type === "listening" ? (
            /* Equalizador Animado de Ondas Sonoras (Soundwave Visualizer) */
            <div className="flex items-center gap-1 h-5 px-1">
              <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.6s_ease-in-out_infinite] h-3.5" />
              <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.4s_ease-in-out_infinite_0.15s] h-5" />
              <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.7s_ease-in-out_infinite_0.3s] h-2.5" />
              <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.5s_ease-in-out_infinite_0.45s] h-4" />
              <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.65s_ease-in-out_infinite_0.2s] h-3" />
            </div>
          ) : voiceFeedback.type === "success" ? (
            <div className="flex items-center justify-center w-6 h-6 rounded-full bg-emerald-500/20 text-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.5)]">
              <CheckCircle2 className="w-4 h-4 stroke-[2.5]" />
            </div>
          ) : voiceFeedback.type === "error" ? (
            <div className="flex items-center justify-center w-6 h-6 rounded-full bg-rose-500/20 text-rose-400 shadow-[0_0_12px_rgba(244,63,94,0.5)]">
              <MicOff className="w-4 h-4 stroke-[2.5]" />
            </div>
          ) : (
            <Sparkles className="w-5 h-5 text-amber-400 animate-spin [animation-duration:6s]" />
          )}

          <div className="flex flex-col min-w-0">
            <span className="text-[10px] font-bold text-orange-400 uppercase tracking-wider flex items-center gap-1">
              <Sparkles className="w-2.5 h-2.5 inline" />
              Assistente Infinity
            </span>
            <span className="text-xs sm:text-sm font-bold text-white tracking-wide truncate max-w-[280px] sm:max-w-[400px]">
              {voiceFeedback.text}
            </span>
          </div>
        </div>
      )}

      {/* ========================================================
          2. CONTROLE VERTICAL DE BRILHO DA NETFLIX (SOL À ESQUERDA)
          Exibido apenas quando estiver em TELA CHEIA (isFullscreen)
          ======================================================== */}
      {isFullscreen && !isEffectiveExternal && isTouchDevice && (
        <div
          ref={brightnessBarRef}
          onMouseDown={handleBrightnessMouseDown}
          onTouchStart={handleBrightnessTouchStart}
          onTouchMove={(e) => {
            if (e.touches[0]) {
              if (e.cancelable) e.preventDefault();
              updateBrightnessFromPoint(e.touches[0].clientX, e.touches[0].clientY);
            }
          }}
          className={`flex absolute left-3 sm:left-6 md:left-8 top-1/2 -translate-y-1/2 z-30 flex-col items-center gap-2.5 p-2 rounded-2xl transition-[opacity,transform] duration-300 touch-none cursor-pointer w-12 sm:w-14 select-none ${
            controlsVisible && !isLocked ? "opacity-100 translate-x-0 pointer-events-auto" : "opacity-0 -translate-x-4 pointer-events-none"
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Indicador Numérico de Porcentagem */}
          <div
            className={`w-10 sm:w-11 h-5 sm:h-6 flex items-center justify-center rounded-full bg-black/85 border text-white font-mono font-bold text-[10px] sm:text-xs backdrop-blur-md shadow-xl transition-colors duration-150 select-none tabular-nums shrink-0 ${
              isDraggingBrightness ? "opacity-100 border-white/60 bg-black/95 text-white" : "opacity-85 border-white/25 text-white/90"
            }`}
          >
            {Math.round(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100)}%
          </div>

          <Sun className="w-4 h-4 sm:w-5 sm:h-5 text-white drop-shadow stroke-[2] select-none shrink-0" />

          {/* Barra Vertical de Brilho da Netflix em Branco Sólido */}
          <div
            ref={brightnessTrackRef}
            className="relative w-3 sm:w-3.5 h-32 sm:h-40 landscape:h-28 landscape:sm:h-32 bg-black/60 border border-white/25 rounded-full overflow-hidden flex flex-col justify-end backdrop-blur-md group/slider shadow-2xl shrink-0"
            title={`Brilho: ${Math.round(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100)}%`}
          >
            <div
              className={`w-full bg-white rounded-full shadow-md ${
                isDraggingBrightness || touchHud?.type === "brightness" ? "transition-none" : "transition-all duration-75"
              }`}
              style={{
                height: `${(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100).toFixed(1)}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* ========================================================
          2.1 CONTROLE VERTICAL DE SOM DA NETFLIX (LADO OPOSTO - DIREITA)
          Exibido apenas quando estiver em TELA CHEIA (isFullscreen), idêntico ao Brilho
          ======================================================== */}
      {isFullscreen && !isEffectiveExternal && isTouchDevice && (
        <div
          ref={volumeBarRef}
          onMouseDown={handleVolumeMouseDown}
          onTouchStart={handleVolumeTouchStart}
          onTouchMove={(e) => {
            if (e.touches[0]) {
              if (e.cancelable) e.preventDefault();
              updateVolumeFromPoint(e.touches[0].clientX, e.touches[0].clientY);
            }
          }}
          className={`flex absolute right-3 sm:right-6 md:right-8 top-1/2 -translate-y-1/2 z-30 flex-col items-center gap-2.5 p-2 rounded-2xl transition-[opacity,transform] duration-300 touch-none cursor-pointer w-12 sm:w-14 select-none ${
            controlsVisible && !isLocked ? "opacity-100 translate-x-0 pointer-events-auto" : "opacity-0 translate-x-4 pointer-events-none"
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Indicador Numérico de Porcentagem */}
          <div
            className={`w-10 sm:w-11 h-5 sm:h-6 flex items-center justify-center rounded-full bg-black/85 border text-white font-mono font-bold text-[10px] sm:text-xs backdrop-blur-md shadow-xl transition-colors duration-150 select-none tabular-nums shrink-0 ${
              isDraggingVolume ? "opacity-100 border-white/60 bg-black/95 text-white" : "opacity-85 border-white/25 text-white/90"
            }`}
          >
            {playerStatus.muted ? 0 : Math.round(playerStatus.volume * 100)}%
          </div>

          {/* Ícone de Som com Toggle Rápido de Mudo */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              const newMuted = !playerStatus.muted;
              sendCommand({ type: "SET_MUTED", muted: newMuted });
              setPlayerStatus((p) => ({ ...p, muted: newMuted }));
            }}
            className="text-white hover:scale-110 active:scale-95 transition-transform cursor-pointer p-0.5"
            title={playerStatus.muted ? "Desmutar áudio" : "Mutar áudio"}
          >
            {playerStatus.muted || playerStatus.volume === 0 ? (
              <VolumeX className="w-4 h-4 sm:w-5 sm:h-5 text-red-400 drop-shadow stroke-[2] select-none shrink-0" />
            ) : playerStatus.volume < 0.5 ? (
              <Volume1 className="w-4 h-4 sm:w-5 sm:h-5 text-white drop-shadow stroke-[2] select-none shrink-0" />
            ) : (
              <Volume2 className="w-4 h-4 sm:w-5 sm:h-5 text-white drop-shadow stroke-[2] select-none shrink-0" />
            )}
          </button>

          {/* Barra Vertical de Som da Netflix em Branco Sólido */}
          <div
            ref={volumeTrackRef}
            className="relative w-3 sm:w-3.5 h-32 sm:h-40 landscape:h-28 landscape:sm:h-32 bg-black/60 border border-white/25 rounded-full overflow-hidden flex flex-col justify-end backdrop-blur-md group/slider shadow-2xl shrink-0"
            title={`Volume: ${playerStatus.muted ? 0 : Math.round(playerStatus.volume * 100)}%`}
          >
            <div
              className={`w-full bg-white rounded-full shadow-md ${
                isDraggingVolume || touchHud?.type === "volume" ? "transition-none" : "transition-all duration-75"
              }`}
              style={{
                height: `${(playerStatus.muted ? 0 : Math.min(100, Math.max(0, playerStatus.volume * 100))).toFixed(1)}%`,
              }}
            />
          </div>
        </div>
      )}

      {/* ========================================================
          3. CONTROLES CENTRAIS (RETROCEDER 10s, PLAY/PAUSE, AVANÇAR 10s)
          Espaçamento responsivo e confortável
          ======================================================== */}
      {/* Spinner Central de Seek quando controles estão ocultos */}
      {!controlsVisible && (isSeekingTransition || showMediaLoading) && !isLocked && (
        <div className="absolute inset-0 flex items-center justify-center z-25 pointer-events-none transition-opacity duration-200">
          <div className="p-3.5 sm:p-4 rounded-full bg-black/60 backdrop-blur-md shadow-2xl border border-white/10">
            <Loader2 className="w-8 h-8 sm:w-10 sm:h-10 text-[#E50914] animate-spin drop-shadow-md" />
          </div>
        </div>
      )}

      {!isEffectiveExternal && (
        <div
          className={`absolute inset-0 flex items-center justify-center gap-5 xs:gap-8 sm:gap-16 md:gap-24 z-20 pointer-events-none transition-all duration-300 ${
            controlsVisible && !isLocked
              ? "opacity-100 scale-100"
              : "opacity-0 scale-95 pointer-events-none"
          }`}
        >
          {/* Retroceder 10 Segundos (oculto no modo mini-player) */}
          {!isMiniPlayer && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleSeekRelative(-10);
              }}
              className={`relative p-2 sm:p-3 text-white/90 hover:text-white hover:scale-110 active:scale-95 transition-all cursor-pointer group ${
                controlsVisible && !isLocked && !isEffectiveExternal ? "pointer-events-auto" : "pointer-events-none"
              }`}
              title="Voltar 10s"
            >
              <RotateCcw className="w-8 h-8 sm:w-11 sm:h-11 md:w-13 md:h-13 stroke-[1.6]" />
              <span className="absolute inset-0 flex items-center justify-center text-[9px] sm:text-[11px] md:text-xs font-black pt-0.5 sm:pt-1 pointer-events-none">
                10
              </span>
            </button>
          )}

          {/* Play / Pause Central ou Spinner Indicador de Seek */}
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleTogglePlay();
            }}
            data-tv-primary="true"
            data-tv-focusable="true"
            className={`p-2 sm:p-4 text-white hover:scale-110 active:scale-95 transition-all cursor-pointer bg-transparent border-0 outline-none focus:outline-none focus:ring-0 shadow-none ${
              controlsVisible && !isLocked && !isEffectiveExternal ? "pointer-events-auto" : "pointer-events-none"
            }`}
            title={playerStatus.paused ? "Reproduzir" : "Pausar"}
          >
            {isSeekingTransition || showMediaLoading ? (
              <Loader2 className={`${isMiniPlayer ? "w-10 h-10" : "w-11 h-11 sm:w-16 sm:h-16 md:w-20 md:h-20"} text-[#E50914] animate-spin drop-shadow-[0_4px_16px_rgba(0,0,0,0.8)]`} />
            ) : playerStatus.paused ? (
              <Play className={`${isMiniPlayer ? "w-10 h-10" : "w-11 h-11 sm:w-16 sm:h-16 md:w-20 md:h-20"} fill-white text-white translate-x-0.5 sm:translate-x-1 drop-shadow-[0_4px_16px_rgba(0,0,0,0.8)]`} />
            ) : (
              <Pause className={`${isMiniPlayer ? "w-10 h-10" : "w-11 h-11 sm:w-16 sm:h-16 md:w-20 md:h-20"} fill-white text-white drop-shadow-[0_4px_16px_rgba(0,0,0,0.8)]`} />
            )}
          </button>

          {/* Avançar 10 Segundos (oculto no modo mini-player) */}
          {!isMiniPlayer && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleSeekRelative(10);
              }}
              className={`relative p-2 sm:p-3 text-white/90 hover:text-white hover:scale-110 active:scale-95 transition-all cursor-pointer group ${
                controlsVisible && !isLocked && !isEffectiveExternal ? "pointer-events-auto" : "pointer-events-none"
              }`}
              title="Avançar 10s"
            >
              <RotateCw className="w-8 h-8 sm:w-11 sm:h-11 md:w-13 md:h-13 stroke-[1.6]" />
              <span className="absolute inset-0 flex items-center justify-center text-[9px] sm:text-[11px] md:text-xs font-black pt-0.5 sm:pt-1 pointer-events-none">
                10
              </span>
            </button>
          )}
        </div>
      )}

      {/* ========================================================
          5. PARTE INFERIOR: PROGRESS BAR + BOTÕES DA NETFLIX
          Barra vermelha + botões com espaçamento amplo (sem botão Share)
          ======================================================== */}
      {/* Barra de Progresso Fina e Contínua na Borda (quando controles completos estão ocultos) */}


      {!isMiniPlayer && (
        <div
          className={`absolute bottom-0 left-0 right-0 z-20 pt-1.5 flex flex-col transition-all duration-300 ${
            controlsVisible && !isLocked ? "opacity-100 translate-y-0 pointer-events-auto" : "opacity-0 translate-y-4 pointer-events-none"
          }`}
          style={{ 
            paddingBottom: "max(1.5rem, env(safe-area-inset-bottom, 1.5rem))",
            paddingLeft: "max(0.75rem, env(safe-area-inset-left, 0px))",
            paddingRight: "max(0.75rem, env(safe-area-inset-right, 0px))"
          }}
          onClick={(e) => e.stopPropagation()}
        >
        {/* LINHA DA TIMELINE (SCRUBBER) - apenas para players integrados */}
        {!isEffectiveExternal && (
          <div className="px-3 sm:px-6 md:px-8 w-full flex items-center gap-2.5 sm:gap-4 mb-1 sm:mb-2">
            {/* Tempo Decorrido Atual à Esquerda */}
            <span className="text-white/90 text-[11px] sm:text-xs font-medium tabular-nums select-none shrink-0 drop-shadow min-w-[34px] text-right">
              {formatTime(displayCurrentTime)}
            </span>

            <div
              ref={progressBarRef}
              onMouseMove={handleProgressBarMouseMove}
              onMouseLeave={() => setHoverTime(null)}
              onMouseDown={handleProgressBarMouseDown}
              onTouchStart={handleProgressBarTouchStart}
              className="relative flex-1 py-3 -my-3 h-10 flex items-center cursor-pointer group touch-none select-none"
            >
              {/* Card Flutuante de Prévia da Timeline (Miniatura 16:9 + Timestamp Estilo Netflix & Disney+) */}
              {(hoverTime !== null || isScrubbing) && hasValidDuration && (
                <div
                  className="absolute -top-28 sm:-top-36 -translate-x-1/2 z-50 pointer-events-none flex flex-col items-center animate-in fade-in zoom-in-95 duration-150 origin-bottom"
                  style={{ left: `${clampedPosPercent}%` }}
                >
                  <div className="w-32 sm:w-44 bg-neutral-950/95 backdrop-blur-2xl border border-white/20 rounded-xl overflow-hidden shadow-[0_15px_40px_rgba(0,0,0,0.95)] ring-1 ring-orange-500/30">
                    {/* Miniatura 16:9 */}
                    <div className="relative w-full aspect-video bg-neutral-900 overflow-hidden">
                      {previewThumbnail ? (
                        <img
                          src={previewThumbnail}
                          alt="Prévia da cena"
                          className="w-full h-full object-cover"
                          loading="eager"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center bg-neutral-800 text-neutral-500">
                          <Film className="w-6 h-6 opacity-40 text-orange-400" />
                        </div>
                      )}
                      <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent pointer-events-none" />
                      {/* Badge de Cena / Episódio */}
                      <div className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-black/80 backdrop-blur-sm border border-white/10 text-[8px] font-black text-orange-400 uppercase tracking-wider">
                        {isSeries ? (episode ? `E${episode}` : "Episódio") : "Cena"}
                      </div>
                    </div>

                    {/* Rodapé com Timestamp em Destaque */}
                    <div className="py-1 px-2 bg-neutral-950 flex items-center justify-between border-t border-white/10">
                      <span className="text-[11px] sm:text-xs font-extrabold text-white tabular-nums tracking-wide">
                        {formatTime(hoverTime ?? scrubTime)}
                      </span>
                      <span className="text-[8px] sm:text-[9px] font-bold text-neutral-400 uppercase tracking-wider">
                        Prévia
                      </span>
                    </div>
                  </div>

                  {/* Triângulo Indicador da Agulha */}
                  <div className="w-2 h-2 bg-neutral-950 border-r border-b border-white/20 rotate-45 -mt-1 shadow-md" />
                </div>
              )}

              {/* Trilho cinza de fundo */}
              <div className="relative w-full h-1 sm:h-1.5 bg-neutral-600/70 rounded-full overflow-hidden">
                {/* Barra de Buffer */}
                <div
                  className="absolute top-0 bottom-0 left-0 bg-white/30"
                  style={{ width: `${bufferedPercent}%` }}
                />
                {/* Barra Vermelha Netflix */}
                <div
                  className="absolute top-0 bottom-0 left-0 bg-[#E50914]"
                  style={{ width: `${playedPercent}%` }}
                />
              </div>

              {/* Knob Redondo Vermelho da Netflix (Thumb) */}
              <div
                className={`absolute top-1/2 -translate-y-1/2 -translate-x-1/2 rounded-full bg-[#E50914] shadow-md shadow-black/80 pointer-events-none transition-transform ${
                  isScrubbing ? "w-5 h-5 scale-125 ring-4 ring-[#E50914]/30" : "w-3.5 h-3.5 sm:w-4 sm:h-4 group-hover:scale-125"
                }`}
                style={{ left: `${playedPercent}%` }}
              />
            </div>

            {/* Tempo Restante / Total à Direita (ex: -48:04 ou --:--) */}
            <span className="text-white/90 text-[11px] sm:text-xs font-normal tabular-nums select-none shrink-0 drop-shadow flex items-center gap-1.5 min-w-[34px]">
              {hasValidDuration ? (remainingTime > 0 ? `-${formatTime(remainingTime)}` : formatTime(duration)) : "--:--"}
            </span>
          </div>
        )}

        {/* LINHA DE AÇÕES INFERIORES: DISCRETA, ELEGANTE E PROPORCIONAL EM TELAS MÓVEIS E DESKTOP */}
        <div className="w-full flex items-center justify-center gap-3 xs:gap-4 sm:gap-7 md:gap-11 text-white text-xs px-2">
          {/* 1. Velocidade (Apenas em player integrado) */}
          {!isEffectiveExternal && (
            <button
              onClick={() => setShowSpeedMenu(true)}
              className="flex items-center gap-1 sm:gap-1.5 py-1 px-1 sm:px-1.5 text-white/90 hover:text-white transition-colors cursor-pointer group"
              title="Velocidade de reprodução"
            >
              <Gauge className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
              <span className="font-normal text-[10px] xs:text-[11px] sm:text-xs whitespace-nowrap">
                Velocidade ({playerStatus.playbackRate}x)
              </span>
            </button>
          )}

          {/* 2. Bloquear Tela: movido para o canto superior esquerdo (header) — apenas ícone */}

          {/* 3. Pular Abertura (Apenas para séries em Tela Cheia) */}
          {isFullscreen && isSeries && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleSkipIntroAction();
              }}
              className="flex items-center gap-1 sm:gap-1.5 py-1 px-1 sm:px-1.5 text-white/90 hover:text-white transition-colors cursor-pointer group"
              title={`Pular Abertura (+${skipDurationSeconds || 40}s) - Tecla S`}
            >
              <FastForward className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] group-hover:text-orange-400 transition-colors shrink-0" />
              <span className="font-normal text-[10px] xs:text-[11px] sm:text-xs whitespace-nowrap">
                Pular Abertura
              </span>
            </button>
          )}

          {/* 4. Episódios (Apenas para séries em Tela Cheia) */}
          {isFullscreen && isSeries && (
            <button
              onClick={() => setShowEpisodeDrawer((prev) => !prev)}
              className="flex items-center gap-1 sm:gap-1.5 py-1 px-1 sm:px-1.5 text-white/90 hover:text-white transition-colors cursor-pointer group"
              title="Lista de episódios"
            >
              <Layers className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
              <span className="font-normal text-[10px] xs:text-[11px] sm:text-xs whitespace-nowrap">Episódios</span>
            </button>
          )}

          {/* 5. Áudio + Servidor (Sempre visível: cartão e tela cheia) */}
          <button
            onClick={() => setShowAudioSubtitleModal(true)}
            className="flex items-center gap-1 sm:gap-1.5 py-1 px-1 sm:px-1.5 text-white/90 hover:text-white transition-colors cursor-pointer group"
            title="Áudio + Servidor"
          >
            <MessageSquareText className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
            <span className="font-normal text-[10px] xs:text-[11px] sm:text-xs whitespace-nowrap">
              Áudio + Servidor
            </span>
          </button>

          {/* 6. Próximo Episódio (Apenas para séries em Tela Cheia quando houver próximo) */}
          {isFullscreen && isSeries && Boolean(nextEpisode) && (
            <button
              onClick={handlePlayNext}
              className="flex items-center gap-1 sm:gap-1.5 py-1 px-1 sm:px-1.5 text-white/90 hover:text-white transition-colors cursor-pointer group"
              title={nextEpisode?.isNextSeason ? `Próxima Temporada (T${nextEpisode.seasonNumber}:E1)` : "Próximo Episódio (Tecla N)"}
            >
              <SkipForward className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
              <span className="font-normal text-[10px] xs:text-[11px] sm:text-xs whitespace-nowrap">
                {nextEpisode?.isNextSeason ? "Próx. Temp." : "Próx. Ep."}
              </span>
            </button>
          )}
        </div>
      </div>
      )}

      {/* ========================================================
          MODAL: VELOCIDADE DE REPRODUÇÃO (ESTÉTICA OFICIAL NETFLIX)
          ======================================================== */}
      {showSpeedMenu && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            setShowSpeedMenu(false);
          }}
          className="absolute inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-200 pointer-events-auto"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm sm:max-w-md bg-[#161616]/95 border border-neutral-800 rounded-2xl p-5 sm:p-6 shadow-2xl text-white space-y-5 animate-in zoom-in-95 duration-200"
          >
            {/* Cabeçalho */}
            <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-white">
                  <Gauge className="w-4 h-4 stroke-[2]" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white leading-tight">Velocidade de Reprodução</h3>
                  <p className="text-xs text-neutral-400">Ajuste o ritmo do filme ou episódio</p>
                </div>
              </div>
              <button
                onClick={() => setShowSpeedMenu(false)}
                className="p-1.5 rounded-full hover:bg-neutral-800 text-neutral-400 hover:text-white transition-colors cursor-pointer"
                title="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Seletor de Velocidade Estilo Régua Netflix */}
            <div className="space-y-4">
              <div className="grid grid-cols-5 gap-2">
                {[0.5, 0.75, 1, 1.25, 1.5].map((rate) => {
                  const isSelected = playerStatus.playbackRate === rate;
                  return (
                    <button
                      key={rate}
                      onClick={() => handlePlaybackRate(rate)}
                      className={`flex flex-col items-center justify-center py-3 px-1 rounded-xl transition-all cursor-pointer border ${
                        isSelected
                          ? "bg-white text-black border-white font-bold shadow-lg shadow-white/20 scale-[1.03]"
                          : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                      }`}
                    >
                      <span className="text-sm sm:text-base font-bold tabular-nums">
                        {rate}x
                      </span>
                      <span className={`text-[10px] mt-0.5 ${isSelected ? "text-neutral-700 font-semibold" : "text-neutral-500"}`}>
                        {rate === 1 ? "Padrão" : rate < 1 ? "Lento" : "Rápido"}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Status e Descrição */}
              <div className="px-3.5 py-2.5 rounded-xl bg-neutral-900/90 border border-neutral-800 flex items-center justify-between text-xs">
                <span className="text-neutral-400 font-medium">Velocidade Selecionada:</span>
                <span className="font-bold text-white flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                  {playerStatus.playbackRate === 1 ? "1x (Velocidade Normal)" : `${playerStatus.playbackRate}x (${playerStatus.playbackRate < 1 ? "Câmera Lenta" : "Aceleração"})`}
                </span>
              </div>
            </div>

            {/* Botão de Fechar / Aplicar */}
            <button
              onClick={() => setShowSpeedMenu(false)}
              className="w-full py-2.5 bg-neutral-800 hover:bg-neutral-700 text-white text-xs sm:text-sm font-semibold rounded-xl transition-colors cursor-pointer"
            >
              Concluir
            </button>
          </div>
        </div>
      )}

      {/* ========================================================
          DRAWER / MODAL: EPISODES (NETFLIX STYLE)
          ======================================================== */}
      {showEpisodeDrawer && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            setShowEpisodeDrawer(false);
          }}
          className="absolute inset-0 z-50 bg-black/80 backdrop-blur-sm flex justify-end p-2.5 sm:p-4 md:p-6 animate-in fade-in duration-200 pointer-events-auto"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full sm:w-96 h-full bg-[#141414]/95 border border-neutral-800/90 rounded-2xl sm:rounded-3xl flex flex-col shadow-2xl overflow-hidden animate-in slide-in-from-right duration-250 pointer-events-auto"
          >
            {/* Cabeçalho do Drawer */}
            <div className="p-4 sm:p-5 border-b border-neutral-800 flex items-start justify-between gap-2">
              <div className="flex-1 min-w-0">
                <h3 className="text-white font-bold text-base sm:text-lg">Episódios</h3>
                {availableSeasons && availableSeasons.length > 1 && onSeasonChange ? (
                  <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                    <span className="text-xs text-neutral-400 mr-1">Temporada:</span>
                    {availableSeasons.map((s) => (
                      <button
                        key={s}
                        onClick={() => onSeasonChange(s)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                          season === s
                            ? "bg-red-600 text-white shadow-sm font-extrabold"
                            : "bg-neutral-800 text-neutral-400 hover:text-white hover:bg-neutral-700"
                        }`}
                      >
                        T{s}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-neutral-400 mt-0.5">Temporada {season}</p>
                )}
              </div>
              <button
                onClick={() => setShowEpisodeDrawer(false)}
                className="p-2 text-neutral-400 hover:text-white rounded-full hover:bg-neutral-800 transition-colors cursor-pointer shrink-0"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Lista de Episódios com Scrollbar Ultrafina e Elegante */}
            <div className="flex-1 overflow-y-auto p-4 space-y-2 custom-scrollbar">
              {episodesList && episodesList.length > 0 ? (
                episodesList.map((ep) => {
                  const epNum = ep.episode_number;
                  const isCurrent = episode === epNum;
                  return (
                    <button
                      key={epNum}
                      ref={isCurrent ? activeDrawerEpisodeRef : null}
                      onClick={() => {
                        if (onEpisodeChange) onEpisodeChange(epNum);
                        setShowEpisodeDrawer(false);
                      }}
                      className={`w-full text-left p-2.5 sm:p-3 rounded-xl sm:rounded-2xl transition-all flex items-center justify-between cursor-pointer border ${
                        isCurrent
                          ? "bg-white/10 border-white/30 text-white shadow-md shadow-black/40"
                          : "bg-neutral-900/60 hover:bg-neutral-800 border-neutral-800/80 text-neutral-300"
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1 mr-2">
                        {ep.still_path ? (
                          <div className="relative w-16 h-10 rounded-lg overflow-hidden bg-neutral-800 shrink-0 border border-white/5">
                            <img
                              src={`https://image.tmdb.org/t/p/w185${ep.still_path}`}
                              alt={ep.name || `Episódio ${epNum}`}
                              className="w-full h-full object-cover"
                              loading="lazy"
                            />
                            <div className="absolute bottom-0.5 right-0.5 bg-black/80 px-1 rounded text-[9px] font-bold text-white">
                              {epNum}
                            </div>
                          </div>
                        ) : (
                          <span
                            className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-xs shrink-0 ${
                              isCurrent ? "bg-white text-black font-bold" : "bg-neutral-800 text-neutral-400"
                            }`}
                          >
                            {epNum}
                          </span>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-semibold text-sm truncate text-neutral-200">
                              {ep.name ? `${epNum}. ${ep.name}` : `Episódio ${epNum}`}
                            </span>
                            {formatEpisodeAirDate(ep.air_date) && (
                              <span className="text-[10px] text-neutral-400 font-medium whitespace-nowrap shrink-0">
                                • {formatEpisodeAirDate(ep.air_date)}
                              </span>
                            )}
                          </div>
                          {ep.overview && (
                            <p className="text-[11px] text-neutral-400 line-clamp-1 mt-0.5 font-normal">
                              {ep.overview}
                            </p>
                          )}
                        </div>
                      </div>
                      {isCurrent && <Check className="w-4 h-4 text-[#E50914] shrink-0" />}
                    </button>
                  );
                })
              ) : (
                Array.from({ length: totalEpisodes }, (_, i) => i + 1).map((epNum) => (
                  <button
                    key={epNum}
                    ref={episode === epNum ? activeDrawerEpisodeRef : null}
                    onClick={() => {
                      if (onEpisodeChange) onEpisodeChange(epNum);
                      setShowEpisodeDrawer(false);
                    }}
                    className={`w-full text-left p-3 rounded-xl sm:rounded-2xl transition-all flex items-center justify-between cursor-pointer border ${
                      episode === epNum
                        ? "bg-white/10 border-white/30 text-white"
                        : "bg-neutral-900/60 hover:bg-neutral-800 border-neutral-800/80 text-neutral-300"
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <span
                        className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-xs ${
                          episode === epNum ? "bg-white text-black font-bold" : "bg-neutral-800 text-neutral-400"
                        }`}
                      >
                        {epNum}
                      </span>
                      <span className="font-medium text-sm">
                        Episódio {epNum}
                      </span>
                    </div>
                    {episode === epNum && <Check className="w-4 h-4 text-[#E50914]" />}
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* ========================================================
          MODAL: AUDIO & SUBTITLES (NETFLIX STYLE)
          ======================================================== */}
      {showAudioSubtitleModal && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            setShowAudioSubtitleModal(false);
          }}
          className="absolute inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-200 pointer-events-auto"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-sm sm:max-w-lg bg-[#161616]/95 border border-neutral-800 rounded-2xl p-4 sm:p-5 shadow-2xl text-white space-y-3 sm:space-y-4 animate-in zoom-in-95 duration-200 pointer-events-auto max-h-[90%] overflow-y-auto"
          >
            {/* Cabeçalho */}
            <div className="flex items-center justify-between border-b border-neutral-800 pb-2 sm:pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-white">
                  <MessageSquareText className="w-4 h-4 stroke-[2]" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white leading-tight">Áudio + Servidor</h3>
                  <p className="text-xs text-neutral-400">Escolha o servidor e o idioma de reprodução</p>
                </div>
              </div>
              <button
                onClick={() => setShowAudioSubtitleModal(false)}
                className="p-1.5 rounded-full hover:bg-neutral-800 text-neutral-400 hover:text-white transition-colors cursor-pointer"
                title="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
              {/* Coluna de Áudio */}
              <div className="space-y-2">
                <h4 className="text-xs uppercase font-bold text-neutral-400 tracking-wider flex items-center gap-1.5 px-0.5">
                  <Volume2 className="w-3.5 h-3.5 text-neutral-400" />
                  Áudio / Servidor
                </h4>
                <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                  {displayAudioServers.map((srv) => {
                    const isSelected = activeServerKey === srv.key;
                    return (
                      <button
                        key={srv.key}
                        ref={isSelected ? selectedServerBtnRef : null}
                        onClick={() => onServerChange?.(srv.key)}
                        className={`w-full min-h-[44px] text-left px-3.5 py-2 rounded-xl text-xs sm:text-sm flex items-center justify-between transition-all cursor-pointer border ${
                          isSelected
                            ? "bg-white text-black font-bold border-white shadow-lg shadow-white/20"
                            : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                        }`}
                      >
                        <div className="flex flex-col pr-2 min-w-0">
                          <span className="font-medium truncate">{srv.label || srv.name || srv.key}</span>
                          {srv.badge && (
                            <span className={`text-[10px] line-clamp-1 ${isSelected ? "text-neutral-700" : "text-neutral-400"}`}>
                              {srv.badge}
                            </span>
                          )}
                        </div>
                        {isSelected && <Check className="w-4 h-4 text-black shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Coluna de Legendas */}
              <div className="space-y-2 min-w-0">
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <h4 className="text-xs uppercase font-bold text-neutral-400 tracking-wider flex items-center gap-1.5">
                    <Subtitles className="w-3.5 h-3.5 text-neutral-400" />
                    Legendas
                  </h4>
                  {(subtitleStatus === 'loading' || vttFetching) ? (
                    <span className="text-[10px] text-neutral-400 font-medium">Buscando...</span>
                  ) : vttCues.length > 0 && !vttLoadFailed ? (
                    <span className="text-[10px] text-emerald-400 font-semibold">PT-BR pronta</span>
                  ) : (subtitleStatus === 'unavailable' || vttLoadFailed) ? (
                    <span className="text-[10px] text-amber-400/90 font-medium">Indisponível</span>
                  ) : null}
                </div>
                <div className="space-y-1.5">
                  <button
                    onClick={() => chooseSubtitle("on")}
                    className={`w-full min-h-[44px] text-left px-4 py-3 rounded-xl text-xs sm:text-sm flex items-center justify-between transition-all cursor-pointer border relative ${
                      selectedSubtitle === "on"
                        ? "bg-gradient-to-r from-emerald-500/10 to-emerald-500/5 text-emerald-400 font-bold border-emerald-500/50 shadow-lg shadow-emerald-500/10"
                        : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                    }`}
                  >
                    <span>Ativada</span>
                    {selectedSubtitle === "on" && <Check className="w-4 h-4 shrink-0 text-emerald-400" />}
                  </button>

                  <button
                    onClick={() => chooseSubtitle("off")}
                    className={`w-full min-h-[44px] text-left px-4 py-3 rounded-xl text-xs sm:text-sm flex items-center justify-between transition-all cursor-pointer border relative ${
                      selectedSubtitle === "off"
                        ? "bg-gradient-to-r from-rose-500/10 to-rose-500/5 text-rose-400 font-bold border-rose-500/50 shadow-lg shadow-rose-500/10"
                        : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                    }`}
                  >
                    <span>Desativada</span>
                    {selectedSubtitle === "off" && <Check className="w-4 h-4 shrink-0 text-rose-400" />}
                  </button>

                  {selectedSubtitle === "on" && (!subtitleUrl || vttLoadFailed) && subtitleStatus !== 'loading' && !vttFetching && (
                    <div className="mt-2 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-300 space-y-2">
                      <p className="leading-snug">Legenda PT-BR não encontrada para este título.</p>
                      {onRetrySubtitle && (
                        <button
                          onClick={onRetrySubtitle}
                          className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-200 text-xs font-semibold transition-colors cursor-pointer"
                        >
                          Tentar buscar novamente
                        </button>
                      )}
                    </div>
                  )}

                  {/* Controles de Sincronia de Legenda */}
                  {selectedSubtitle === "on" && subtitleUrl && !vttLoadFailed && (
                    <div className="mt-4 pt-3 border-t border-white/10 space-y-2.5">
                      {subtitleAlternatives.length > 1 && onSelectSubtitleAlternative && (
                        <div>
                          <p className="text-[10px] text-neutral-400 font-medium uppercase tracking-wide mb-1.5">
                            Versão da Legenda ({activeSubtitleIndex + 1}/{subtitleAlternatives.length})
                          </p>
                          <div className="flex gap-1.5">
                            {subtitleAlternatives.map((alt, idx) => (
                              <button
                                key={alt.url}
                                onClick={() => {
                                  updateSubtitleOffset(0);
                                  onSelectSubtitleAlternative(idx);
                                }}
                                className={`flex-1 min-h-[44px] px-2 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer ${
                                  idx === activeSubtitleIndex
                                    ? "bg-emerald-500/15 border-emerald-500/50 text-emerald-300"
                                    : "bg-white/5 hover:bg-white/10 border-white/10 text-neutral-300"
                                }`}
                              >
                                {alt.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[10px] text-neutral-400 font-medium uppercase tracking-wide">
                          Sincronizar ({(subtitleOffset > 0 ? "+" : "") + subtitleOffset.toFixed(1)}s)
                        </p>
                        {subtitleOffset !== 0 && (
                          <button
                            onClick={() => updateSubtitleOffset(0)}
                            className="text-[10px] text-orange-400 hover:text-orange-300 font-semibold cursor-pointer px-1.5 py-0.5"
                          >
                            Zerar
                          </button>
                        )}
                      </div>

                      <button
                        onClick={handleSnapSubtitleToSpeech}
                        className="w-full min-h-[44px] px-3 py-2 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/35 text-emerald-300 text-xs font-bold transition-colors cursor-pointer"
                        title="Alinha automaticamente a fala mais próxima ao instante atual do vídeo"
                      >
                        Sincronizar na fala agora
                      </button>

                      <div className="grid grid-cols-4 gap-1.5">
                        <button
                          onClick={() => updateSubtitleOffset(prev => prev - 1)}
                          className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer"
                          title="Atrasar Legenda (-1s)"
                        >
                          -1s
                        </button>
                        <button
                          onClick={() => updateSubtitleOffset(prev => prev - 0.2)}
                          className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer"
                          title="Atrasar Legenda (-0.2s)"
                        >
                          -0.2s
                        </button>
                        <button
                          onClick={() => updateSubtitleOffset(prev => prev + 0.2)}
                          className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer"
                          title="Adiantar Legenda (+0.2s)"
                        >
                          +0.2s
                        </button>
                        <button
                          onClick={() => updateSubtitleOffset(prev => prev + 1)}
                          className="min-h-[44px] py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs font-bold text-neutral-300 transition-colors cursor-pointer"
                          title="Adiantar Legenda (+1s)"
                        >
                          +1s
                        </button>
                      </div>
                      <div className="text-[9px] text-neutral-500 text-center leading-tight">
                        Toque em "Sincronizar na fala" quando ouvir a frase começar, ou ajuste fino (±0.2s).
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Botão de Fechar / Concluir */}
            <button
              onClick={() => setShowAudioSubtitleModal(false)}
              className="w-full py-2.5 bg-neutral-800 hover:bg-neutral-700 text-white text-xs sm:text-sm font-semibold rounded-xl transition-colors cursor-pointer"
            >
              Concluir
            </button>
          </div>
        </div>
      )}

      {/* ========================================================
          CARD FLUTUANTE: PRÓXIMO EPISÓDIO OU PRÓXIMO FILME DA SAGA
          ======================================================== */}
      {showNextEpisodePrompt && ((isSeries && nextEpisode) || (isMovieContinuation && nextMovieInfo)) && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute bottom-16 sm:bottom-20 left-3 right-3 sm:left-auto sm:right-6 sm:w-[410px] z-40 transition-all duration-300 animate-in fade-in slide-in-from-bottom-4 pointer-events-auto"
        >
          <div className="bg-neutral-950/95 backdrop-blur-2xl border border-white/15 rounded-2xl shadow-[0_15px_50px_rgba(0,0,0,0.9)] overflow-hidden">
            {/* Cabeçalho do Card */}
            <div className="px-4 pt-3 pb-2 flex items-center justify-between border-b border-white/5">
              <div className="flex items-center gap-2">
                <span className="relative flex h-2.5 w-2.5">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-orange-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-orange-500"></span>
                </span>
                <span className="text-[11px] font-black uppercase tracking-wider text-neutral-300">
                  {isMovieContinuation
                    ? "Próximo Filme da Saga"
                    : nextEpisode?.isNextSeason
                      ? `Próxima Temporada (T${nextEpisode.seasonNumber})`
                      : "Próximo Episódio"}
                </span>
              </div>
              <button
                onClick={handleDismissNextPrompt}
                className="w-7 h-7 rounded-full bg-white/5 hover:bg-white/15 flex items-center justify-center text-neutral-400 hover:text-white transition-colors cursor-pointer text-xs"
                title="Assistir aos créditos"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Corpo do Card */}
            <div className="p-3.5 flex gap-3.5 items-center">
              {/* Thumbnail 16:9 */}
              <div
                onClick={handlePlayNext}
                className="relative w-24 sm:w-28 aspect-video rounded-xl overflow-hidden bg-neutral-800 shrink-0 border border-white/10 group cursor-pointer"
              >
                <img
                  src={
                    isMovieContinuation && nextMovieInfo
                      ? (nextMovieInfo.backdrop_path ? `https://image.tmdb.org/t/p/w300${nextMovieInfo.backdrop_path}` : (nextMovieInfo.poster_path ? `https://image.tmdb.org/t/p/w300${nextMovieInfo.poster_path}` : (backdropUrl || posterUrl || '')))
                      : (nextEpisode?.still_path ? `https://image.tmdb.org/t/p/w300${nextEpisode.still_path}` : (backdropUrl || posterUrl || ''))
                  }
                  alt={isMovieContinuation ? (nextMovieInfo?.title || "Próximo Filme") : (nextEpisode?.name || `Episódio ${nextEpisode?.episode_number}`)}
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                  loading="lazy"
                />
                <div className="absolute inset-0 bg-black/30 group-hover:bg-black/10 transition-colors flex items-center justify-center">
                  <div className="w-7 h-7 rounded-full bg-orange-500 text-white flex items-center justify-center shadow-lg shadow-orange-500/40 text-xs pl-0.5">
                    <Play className="w-3.5 h-3.5 fill-white" />
                  </div>
                </div>
              </div>

              {/* Informações e Ação */}
              <div className="flex-1 min-w-0 flex flex-col justify-between space-y-1">
                <div onClick={handlePlayNext} className="cursor-pointer group">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[10px] font-black text-orange-400 group-hover:text-orange-300 uppercase tracking-widest block truncate transition-colors">
                      {isMovieContinuation
                        ? (nextMovieInfo?.sagaTitle || "Continuação da Franquia")
                        : `Temporada ${nextEpisode?.seasonNumber} • Episódio ${nextEpisode?.episode_number}`
                      }
                    </span>
                    {isMovieContinuation && nextMovieInfo?.release_date && (
                      <span className="text-[10px] font-semibold text-neutral-400 shrink-0">
                        {nextMovieInfo.release_date.slice(0, 4)}
                      </span>
                    )}
                  </div>
                  <h4 className="text-xs sm:text-sm font-bold text-white group-hover:text-orange-200 truncate leading-tight mt-0.5 transition-colors">
                    {isMovieContinuation ? nextMovieInfo?.title : (nextEpisode?.name || `Episódio ${nextEpisode?.episode_number}`)}
                  </h4>
                  {(isMovieContinuation ? nextMovieInfo?.overview : nextEpisode?.overview) && (
                    <p className="text-[11px] text-neutral-400 line-clamp-1 sm:line-clamp-2 leading-relaxed mt-0.5">
                      {isMovieContinuation ? nextMovieInfo?.overview : nextEpisode?.overview}
                    </p>
                  )}
                </div>

                {/* Botão Assistir Agora */}
                <button
                  onClick={handlePlayNext}
                  className="w-full py-2 px-3 bg-white hover:bg-neutral-200 text-black font-extrabold text-xs rounded-xl flex items-center justify-center gap-1.5 transition-all active:scale-95 shadow-md shadow-white/10 cursor-pointer hover:shadow-orange-500/20 mt-1"
                >
                  <span>{isMovieContinuation ? "Assistir Próximo Filme" : "Assistir Agora"}</span>
                  <Play className="w-3 h-3 fill-black" />
                </button>
              </div>
            </div>

            {/* Linha de Destaque Laranja/Âmbar */}
            <div className="h-0.5 w-full bg-gradient-to-r from-orange-500 via-amber-500 to-orange-600 shadow-[0_0_10px_rgba(249,115,22,0.5)]" />
          </div>
        </div>
      )}
    </div>
  );
};

