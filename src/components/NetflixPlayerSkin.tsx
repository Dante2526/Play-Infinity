import React, { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import {
  Gauge,
  Layers,
  MessageSquareText,
  SkipForward,
  FastForward,
  VolumeX,
  Film,
  Loader2,
} from "lucide-react";
import { usePlayerVoiceAssistant } from "../hooks/usePlayerVoiceAssistant";
import type { ParsedVoiceCommand, PlayerVoiceAction } from "../utils/voiceCommandParser";
import { savePlaybackProgress, getItemPlayback, playbackIdentityKey, shouldSaveProgressForIdentity, flushPlaybackHistoryCloud } from "../services/playbackHistory";
import { readActiveProfileId } from "../services/profileScope";
import {
  classifyPendingSeekTick,
  completedSaveTime,
  hasLandedNearExpected,
  isCompletedPosition,
  isFiniteSec,
  isStaleIdentityTick,
  isValidSavePosition,
  nextPendingSeek,
  resolveSavePosition,
  shouldBlockRegressiveSave,
  type PendingSeek,
} from "../hooks/playerProgressGuards";
import { Capacitor } from "@capacitor/core";
import { computeNextEpisode, formatTime, previousAvailableEpisodeNumber } from "../utils/playerIntegration";
import { useControlsVisibility } from "../hooks/useControlsVisibility";
import { useVerticalSlider } from "../hooks/useVerticalSlider";
import { useSubtitleCues } from "../hooks/useSubtitleCues";
import { stableActiveAudio, subtitlePreferenceSnapshot, type StableActiveAudio, type SubtitleAlternative, type SubtitlePreferenceSnapshot } from "../utils/subtitleSync";
import { usePlayerGestures } from "../hooks/usePlayerGestures";
import { useProgressScrubber } from "../hooks/useProgressScrubber";
import { useScrubThumbnails } from "../hooks/useScrubThumbnails";
import { resolveScrubPreview } from "./player/scrubThumbnails";
import { enterPiP, getPipOwner, reportPlaying, clearPlayingSource, claimMediaSession, isMediaSessionOwner, releaseMediaSession } from "../utils/pipPlugin";
import { decideBufferingStallAction, decidePendingPause, sanitizeMediaPosition, shouldHandlePipEvent, shouldPauseOnBackground, type PendingPause } from "../utils/playerShellState";
import { markEpisodeWatched } from "../services/watchedEpisodes";
import { prefersReducedMotion } from "../utils/playerExpandAnimation";
import { SkinLockOverlay } from "./player/SkinLockOverlay";
import { SkinTopBar } from "./player/SkinTopBar";
import { SkinVoiceOverlays } from "./player/SkinVoiceOverlays";
import { SkinVerticalSliders } from "./player/SkinVerticalSliders";
import { SkinCenterControls } from "./player/SkinCenterControls";
import { SpeedMenu } from "./player/SpeedMenu";
import { EpisodeDrawer } from "./player/EpisodeDrawer";
import { scrollWithinContainer } from "../utils/scrollWithinContainer";
import { AudioSubtitleModal } from "./player/AudioSubtitleModal";
import { NextEpisodePrompt } from "./player/NextEpisodePrompt";
import { ScrubPreviewCard } from "./player/ScrubPreviewCard";
import { QualityBadge } from "./player/QualityBadge";
import { useSubtitleAppearance } from "../hooks/useSubtitleAppearance";
import { subtitleAppearanceStyle } from "../utils/subtitleAppearance";
import { resolvePlayerShortcut, PLAYER_SHORTCUTS_HELP } from "../utils/playerKeyboardShortcuts";
import { loadPlayerPrefs, normalizePlaybackRate, updatePlayerPrefs, shouldReapplyPlaybackRate } from "../utils/playerPrefs";
import {
  createIntroSkipTracker,
  emitIntroSkipTelemetry,
  markIntroSkipSettled,
  observeIntroSkip,
  resolveSkipIntroAction,
  skipSegmentLabel,
  type IntroSkipTracker,
  type SkippableSegment,
} from "../services/introSkip";
import { SkinResumeCover } from "./player/SkinResumeCover";
import { alignSkipButtonToProgressBar, centeredSkipBottomInset, skipButtonInsets, type AspectRatioMode } from "./player/skipButtonLayout";
import {
  checkOptimisticSeekWatchdog,
  createOptimisticSeek,
  observeOptimisticSeek,
  preserveSeekPosition,
  shouldShowSeekCover,
  type OptimisticSeekKind,
  type OptimisticSeekState,
} from "./player/optimisticSeek";
import { nextEpisodePromptWindowSeconds, shouldShowNextEpisodePrompt, shouldBlockNextAdvance, shouldRearmNextEpisodePrompt } from "../services/nextEpisodeTransition";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { nextSyncStaleAction } from "../services/playbackRecovery";
import {
  RESUME_INTENT_EVENT,
  RESUME_SPINNER_DELAY_MS,
  RESUME_TELEMETRY_EVENT,
  isLongPause,
  isResumeConfirmedPlaying,
  pauseBucket,
  preserveResumePosition,
  shouldFireResumeIntent,
  type ResumeIntentDetail,
  type ResumeIntentReason,
  type ResumeOutcome,
  type ResumeTelemetryDetail,
} from "./player/resumeCover";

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
  /** Dimensões intrínsecas do vídeo (pillarbox/letterbox do botão pular). */
  videoWidth?: number;
  videoHeight?: number;
  /** Identidade (mediaId:season:episode) do conteúdo que gerou este status. */
  identity?: string;
}

export interface NetflixPlayerSkinProps {
  title: string;
  isSeries: boolean;
  season?: number;
  episode?: number;
  totalEpisodes?: number;
  availableSeasons?: number[];
  onSeasonChange?: (newSeason: number, targetEpisode?: number, opts?: { autoplayIntent?: boolean }) => void;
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
  onEpisodeChange?: (newEpisode: number, opts?: { autoplayIntent?: boolean }) => void;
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
  /** Audio confirmado do servidor ATIVO, direto do modal
   * (knownServerAudio(selectedServerKey)): estavel durante a
   * verificacao do seletor, quando serversList esvazia ([]/skeleton)
   * e o find nela devolvia null — o auto da legenda piscava
   * leg->null->leg a cada refresh de evidência. Ausente (standalone)
   * cai pro audio da serversList, comportamento historico. */
  activeServerAudio?: 'dub' | 'leg' | 'unknown' | null;
  onServerChange?: (serverKey: string) => void;
  serversList?: Array<{
    key: string;
    label: string;
    name?: string;
    badge?: string;
    /** Áudio conhecido deste título (health/hints do modal). Ausente/
     * unknown = voz decide pelo badge (standalone). */
    audio?: 'dub' | 'leg' | 'unknown';
  }>;
  /** Verificação de conteúdo dos servidores em andamento: seletor mostra
   * skeleton, sem lista completa nem fallback fixo. Ausente (standalone
   * sem modal) mantém o comportamento histórico. */
  serversLoading?: boolean;
  /** Abrir o modal Áudio+Servidor pede refresh da evidência ao modal. */
  onServersModalOpen?: () => void;
  /** Fechar o modal Áudio+Servidor avisa o modal: refresh de evidência
   * não dispara com o seletor fechado (troca de episódio em voo). */
  onServersModalClose?: () => void;
  iframeRef: React.RefObject<HTMLIFrameElement | null>;
  onBrightnessChange?: (brightness: number) => void;
  isCam?: boolean;
  quality?: string;
  /** Botão extra na fileira superior direita (ex.: Assistir junto do
   * modal), antes de fullscreen/X. Ausente = fileira histórica. */
  topBarExtra?: React.ReactNode;
  isRotated?: boolean;
  onToggleRotate?: () => void;
  isExternalPlayer?: boolean;
  mediaId?: string | number;
  tmdbId?: number;
  imdbId?: string;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  aspectRatio?: AspectRatioMode;
  onToggleAspectRatio?: () => void;
  onTogglePiP?: () => void;
  onSetMiniPlayer?: (enable: boolean) => void;
  isMiniPlayer?: boolean;
  passThroughClicks?: boolean;
  isAnime?: boolean;
  subtitleUrl?: string | null;
  subtitleAlternatives?: SubtitleAlternative[];
  activeSubtitleIndex?: number;
  onSelectSubtitleAlternative?: (index: number) => void;
  subtitleStatus?: 'idle' | 'loading' | 'ready' | 'unavailable';
  onRetrySubtitle?: () => void;
  /** Legenda preferida salva: liga ao abrir (mesmo fora de anime).
   * Ausente = auto só p/ anime, comportamento histórico. */
  preferredSubtitleEnabled?: boolean;
  /** Usuário ligou/desligou a legenda na skin: modal persiste a pref. */
  onSubtitleEnabledChange?: (enabled: boolean) => void;
  /** Servidor ativo já entrega legenda (hardsub/embutida): a externa
   *  não auto-liga por cima. Ausente = sem legenda própria conhecida. */
  serverHasOwnSubtitle?: boolean;
  /** Duração real do stream conhecida: lookup escolhe a alternativa
   *  cujo último cue encaixa nela (sem vencer escolha manual). */
  onSubtitleDurationKnown?: (durationSec: number) => void;
  nextMovieInfo?: NextMovieInfo | null;
  onPlayNextMovie?: (movie: NextMovieInfo) => void;
  onPlaybackPausedChange?: (paused: boolean) => void;
  /** Pré-aquecimento opcional: hover/toque/foco no play ou volta visível
   * durante pausa. Sem esta prop, a skin emite o CustomEvent
   * 'playinfinity:resume-intent' em window para o modal ligar. */
  onResumeIntent?: (detail: ResumeIntentDetail) => void;
  /** Telemetria leve da retomada (faixa de pausa + tempo até playing).
   * Sem esta prop, emite 'playinfinity:resume-telemetry' em window. */
  onResumeTelemetry?: (detail: ResumeTelemetryDetail) => void;
  initialBrightness?: number;
  /** Modal está mostrando o countdown de autoplay: suprime o card de
   * próximo episódio p/ não duplicar. Ausente = comportamento histórico
   * (card nos créditos, clique manual). */
  nextEpisodePromptSuppressed?: boolean;
  /** Avanço p/ próximo episódio bloqueado (transição em curso ou
   * convidado da sala). Countdown ativo/cancelado suprime só o card,
   * não o comando explícito. Ausente = cai no suprimido (histórico). */
  nextAdvanceBlocked?: boolean;
  /** Navegação explícita p/ episódio específico/anterior bloqueada
   * (só convidado da sala). Ausente = cai no suprimido (histórico). */
  nextExplicitNavBlocked?: boolean;
  /** Usuário dispensou o card de próximo episódio (X): modal registra
   * p/ o countdown de autoplay não reabrir o outro card neste episódio. */
  onNextEpisodePromptDismissed?: () => void;
  /** Velocidade do anfitrião da watch party (convidado): vira a rate
   * desejada da skin sem persistir na pref do convidado. null = fora
   * da sala/host: volta p/ a pref salva. */
  partyPlaybackRate?: number | null;
  /** Convidado da watch party: voz de transporte/áudio/velocidade e
   *  save de progresso ficam desligados (quem manda é o anfitrião;
   *  comandos locais volume/legenda/tela seguem). Ausente = solo/host. */
  watchPartyGuest?: boolean;
  /** Overlay do modal aberto (countdown/tela de fim/chat da sala):
   * atalhos da skin não agem atrás dele. Ausente = nenhum. */
  modalOverlayOpen?: boolean;
  /** PiP nativo: só a camada de legenda externa fica visível (sem
   * controles), com escala própria p/ a janela pequena. */
  isNativePiP?: boolean;
  /** Próximo episódio no modo offline (download/sem rede): alvo já
   *  resolvido pelo modal no índice de baixados; null = nenhum
   *  baixado depois deste. Ausente = cálculo histórico. */
  offlineNextEpisode?: { season: number; episode: number; isNextSeason: boolean } | null;
  /** Início real dos créditos (marcador validado, opcional): antecipa o
   * card discreto "A seguir". Ausente/null = janela por tempo restante. */
  creditsStartSec?: number | null;
  /** Segmentos intro/recap validados (TheIntroDB/provedor): botão
   * "Pular abertura/recap" só dentro do segmento, pulo pro end exato.
   * Ausente/vazio = só o botão genérico atual (+40s). */
  skipSegments?: SkippableSegment[];
  /** Pref "pular abertura/recap automaticamente" (desligada por padrão).
   * Ausente = skin lê/persiste sozinha via playerPrefs (standalone). */
  autoSkipIntro?: boolean;
  onAutoSkipIntroChange?: (enabled: boolean) => void;
  /** Pref "reproduzir próximo episódio automaticamente" (playerPrefs).
   * Ausente = skin lê/persiste sozinha via playerPrefs (standalone). */
  autoplayNext?: boolean;
  onAutoplayNextChange?: (enabled: boolean) => void;
  /** Aviso ao modal de pulo por segmento (notice/desfazer). O seek em si
   * é da skin (SEEK_ABSOLUTE pro end exato). */
  onSkipSegment?: (detail: {
    kind: SkippableSegment["kind"];
    kinds: Array<SkippableSegment["kind"]>;
    fromSec: number;
    toSec: number;
    auto: boolean;
  }) => void;
  /** Posição esperada da fonte recém-carregada (retomada fria já com
   * recuo, troca de servidor/fallback sem recuo): arma o guard
   * anti-regressão — fonte que ignora o seek e toca do zero não
   * sobrescreve a posição salva nos primeiros segundos. `key` muda a
   * cada carga de fonte. Ausente = skin consulta o histórico salvo. */
  resumeGuard?: { key: string; expectedPositionSec: number };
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

const EMPTY_SKIP_SEGMENTS: SkippableSegment[] = [];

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
  topBarExtra,
  mediaId,
  tmdbId,
  imdbId,
  imageUrl,
  backdropUrl,
  posterUrl,
  aspectRatio = 'contain' as AspectRatioMode,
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
  preferredSubtitleEnabled,
  onSubtitleEnabledChange,
  serverHasOwnSubtitle = false,
  onSubtitleDurationKnown,
  activeServerKey = "srv_watchplay",
  activeServerAudio,
  onServerChange,
  serversList,
  serversLoading = false,
  onServersModalOpen,
  onServersModalClose,
  nextMovieInfo = null,
  onPlayNextMovie,
  onPlaybackPausedChange,
  nextEpisodePromptSuppressed,
  nextAdvanceBlocked,
  nextExplicitNavBlocked,
  onNextEpisodePromptDismissed,
  partyPlaybackRate = null,
  watchPartyGuest = false,
  modalOverlayOpen = false,
  isNativePiP = false,
  offlineNextEpisode,
  creditsStartSec = null,
  skipSegments = EMPTY_SKIP_SEGMENTS,
  autoSkipIntro,
  onAutoSkipIntroChange,
  autoplayNext,
  onAutoplayNextChange,
  onSkipSegment,
  onResumeIntent,
  onResumeTelemetry,
  initialBrightness,
  resumeGuard,
}) => {
  const watchPartyGuestRef = useRef(watchPartyGuest);
  watchPartyGuestRef.current = watchPartyGuest;
  // Gate único de transporte do convidado: play/pause/seek/scrubber/
  // gestos/teclado/MediaSession/velocidade/servidor/episódio/auto-skip
  // são do anfitrião. Locais seguem: volume/brilho/legenda/fullscreen/
  // mini/fechar. Handlers antigos (efeitos) leem watchPartyGuestRef.
  const canControlTransport = !watchPartyGuest;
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
  // Estágios do auto-healer de frame_freeze já disparados neste stall
  // (faixa de duração, não igualdade exata: dur vem float .toFixed(2)).
  const freezeHealStagesRef = useRef<{ nudge1: boolean; nudge2: boolean; fatal: boolean }>({ nudge1: false, nudge2: false, fatal: false });
  // Velocidade desejada pelo usuário (pref salva): fonte que reseta
  // sozinha (fallback MSE->nativo/reload interno volta p/ 1x) recebe
  // reaplicação; troca manual persiste na hora, não via status.
  const desiredPlaybackRateRef = useRef<number>(loadPlayerPrefs().playbackRate);
  const lastRateUserChangeAtRef = useRef(0);
  const lastRateReapplyAtRef = useRef(0);
  const applyUserPlaybackRate = useCallback((rawRate: number) => {
    // Guest não persiste rate nem altera a desejada (é a do anfitrião).
    if (watchPartyGuestRef.current) return desiredPlaybackRateRef.current;
    const rate = normalizePlaybackRate(rawRate);
    desiredPlaybackRateRef.current = rate;
    lastRateUserChangeAtRef.current = Date.now();
    updatePlayerPrefs({ playbackRate: rate });
    return rate;
  }, []);
  currentIdentityRef.current = currentIdentity;
  // Watch party (convidado): rate do anfitrião vira a desejada SEM
  // persistir — senão o reapply da skin desfazia a rate da sala a cada
  // status. Ao sair da sala, volta p/ a pref salva do convidado.
  const partyRateAppliedRef = useRef<number | null>(null);
  useEffect(() => {
    const sendRate = (rate: number) => {
      try { iframeRef.current?.contentWindow?.postMessage({ type: "SET_PLAYBACK_RATE", rate }, "*"); } catch {}
      window.postMessage({ type: "SET_PLAYBACK_RATE", rate }, "*");
    };
    if (partyPlaybackRate === null) {
      if (partyRateAppliedRef.current !== null) {
        partyRateAppliedRef.current = null;
        const ownRate = loadPlayerPrefs().playbackRate;
        desiredPlaybackRateRef.current = ownRate;
        sendRate(ownRate);
        setPlayerStatus((p) => ({ ...p, playbackRate: ownRate }));
      }
      return;
    }
    const rate = normalizePlaybackRate(partyPlaybackRate);
    if (partyRateAppliedRef.current === rate) return;
    partyRateAppliedRef.current = rate;
    desiredPlaybackRateRef.current = rate;
    lastRateUserChangeAtRef.current = Date.now();
    sendRate(rate);
    setPlayerStatus((p) => ({ ...p, playbackRate: rate }));
  }, [partyPlaybackRate]);

  const awaitingMetadata = !isEffectiveExternal && playerStatus.duration <= 0 && playerStatus.currentTime <= 0 && playerStatus.readyState < 2;

  // Tamanho do container da skin (tela/modal): junto das dimensões do
  // vídeo, posiciona o botão "Pular abertura/recap" dentro da área
  // real do vídeo, sem invadir a barra preta (pillarbox/letterbox).
  const skinRootRef = useRef<HTMLDivElement | null>(null);
  const [skinSize, setSkinSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const el = skinRootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const width = Math.round(el.clientWidth);
      const height = Math.round(el.clientHeight);
      setSkinSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const skipInsets = skipButtonInsets({
    containerWidth: skinSize.width,
    containerHeight: skinSize.height,
    videoWidth: playerStatus.videoWidth,
    videoHeight: playerStatus.videoHeight,
    aspectRatio,
  });

  // --- Retomada otimista após pausa longa (ver player/resumeCover.ts) ---
  // Sem acesso ao último frame (iframe cross-origin): a cobertura é
  // backdrop/poster + posição congelada, spinner só após buffering real
  // passar do limiar. Estado/refs aqui; início/fim ligados mais abaixo
  // (transição paused, confirmação via postMessage, timers).
  const [resumeCover, setResumeCover] = useState<{
    startedAt: number;
    pauseMs: number;
    frozenTime: number;
    showSpinner: boolean;
    elapsedMs: number;
  } | null>(null);
  const resumeRef = useRef<typeof resumeCover>(null);
  const pausedSinceRef = useRef(0);
  const lastResumeIntentAtRef = useRef(0);
  const endResume = useCallback((outcome: ResumeOutcome, silent = false) => {
    const resume = resumeRef.current;
    if (!resume) return;
    resumeRef.current = null;
    setResumeCover(null);
    if (silent) return;
    const detail: ResumeTelemetryDetail = {
      pauseBucket: pauseBucket(resume.pauseMs),
      resumeMs: Math.max(0, Date.now() - resume.startedAt),
      outcome,
      serverKey: activeServerKey,
    };
    try {
      window.dispatchEvent(new CustomEvent(RESUME_TELEMETRY_EVENT, { detail }));
    } catch {}
    onResumeTelemetry?.(detail);
  }, [activeServerKey, onResumeTelemetry]);
  const endResumeRef = useRef(endResume);
  endResumeRef.current = endResume;

  // Timers da cobertura: spinner após o limiar e relógio do estágio.
  // Sem failsafe de tempo: em conexão lenta a imagem segura até playing
  // confirmado/pausa nova/troca de servidor ou episódio — derrubar por
  // relógio revelava o iframe preto (pedido do dono).
  const resumeStartedAt = resumeCover?.startedAt ?? 0;
  useEffect(() => {
    if (!resumeStartedAt) return;
    const spinnerTimer = setTimeout(() => {
      setResumeCover((r) => (r && r.startedAt === resumeStartedAt ? { ...r, showSpinner: true, elapsedMs: Date.now() - r.startedAt } : r));
    }, RESUME_SPINNER_DELAY_MS);
    const stageTimer = setInterval(() => {
      setResumeCover((r) => (r && r.startedAt === resumeStartedAt ? { ...r, elapsedMs: Date.now() - r.startedAt } : r));
    }, 500);
    return () => {
      clearTimeout(spinnerTimer);
      clearInterval(stageTimer);
    };
  }, [resumeStartedAt]);

  // Visibilidade dos controles (auto-hide após 4s de inatividade)
  const [controlsVisible, setControlsVisible] = useState<boolean>(true);
  const controlsVisibleRef = useRef<boolean>(true);
  controlsVisibleRef.current = controlsVisible;
  const hideTimerRef = useRef<NodeJS.Timeout | null>(null);
  // Estado dos controles no pointerdown da superfície: o toque simples só
  // confirma ~300ms depois (janela do duplo toque) e até lá o click do
  // mesmo toque já pode ter mostrado os controles. Decidir pelo estado
  // atual fazia mostrar-e-esconder no mesmo toque (~1s de controles).
  const controlsVisibleAtSurfaceTapRef = useRef<boolean | null>(null);
  // Foco de teclado/controle (TV) dentro dos controles: não esconder
  // embaixo do foco. Clique de mouse/toque não conta (focus-visible).
  const [controlsKeyboardFocused, setControlsKeyboardFocused] = useState<boolean>(false);

  // Autoplay mudo pelo navegador (política de autoplay) — sugere um clique para ativar o som
  const [autoplayMutedBanner, setAutoplayMutedBanner] = useState<boolean>(false);
  // Espelho p/ callbacks estáveis (slider de volume): banner ativo é mudo
  // real do iframe mesmo quando playerStatus.muted ainda não sincronizou.
  const autoplayMutedBannerRef = useRef(autoplayMutedBanner);
  autoplayMutedBannerRef.current = autoplayMutedBanner;

  // Bloqueio de tela (Lock Mode da Netflix)
  const [isLocked, setIsLocked] = useState<boolean>(false);
  const [isLocking, setIsLocking] = useState<boolean>(false);
  const [showUnlockPrompt, setShowUnlockPrompt] = useState<boolean>(false);
  const unlockPromptTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lockTimerRef = useRef<NodeJS.Timeout | null>(null);
  useEffect(() => () => {
    if (lockTimerRef.current) clearTimeout(lockTimerRef.current);
  }, []);

  const handleLockScreen = () => {
    setIsLocking(true);
    if (lockTimerRef.current) clearTimeout(lockTimerRef.current);
    lockTimerRef.current = setTimeout(() => {
      lockTimerRef.current = null;
      setIsLocked(true);
      setIsLocking(false);
      setControlsVisible(false);
    }, 300);
  };

  // Controle de brilho da tela (Slider vertical à esquerda)
  const [brightness, setBrightness] = useState<number>(() => initialBrightness ?? loadPlayerPrefs().brightness);
  const [isDraggingBrightness, setIsDraggingBrightness] = useState<boolean>(false);
  const subtitleAppearance = useSubtitleAppearance();
  const [showShortcutsHelp, setShowShortcutsHelp] = useState<boolean>(false);
  const shortcutsHelpRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(shortcutsHelpRef, {
    active: showShortcutsHelp,
    onEscape: () => setShowShortcutsHelp(false),
  });
  const brightnessBarRef = useRef<HTMLDivElement>(null);
  const brightnessTrackRef = useRef<HTMLDivElement>(null); // ref da barra interna (trilho real)

  // Controle de som da tela (Slider vertical à direita, simétrico ao de brilho)
  const [isDraggingVolume, setIsDraggingVolume] = useState<boolean>(false);
  const volumeBarRef = useRef<HTMLDivElement>(null);
  const volumeTrackRef = useRef<HTMLDivElement>(null); // ref da barra interna de volume

  // Controle de arraste da barra de progresso (scrubber) + previews da
  // timeline: estado e handlers em useProgressScrubber. sendCommand,
  // handleUserActivity e currentTimeRef são definidos mais abaixo na skin;
  // as closures só executam em eventos, já inicializados.
  const {
    isScrubbing,
    scrubTime,
    // isSeekingTransition é só estado interno (lock/render guard): seek
    // nunca pinta spinner grande — ver player/optimisticSeek.ts.
    setIsSeekingTransition,
    isSeekingTransitionRef,
    seekTransitionTimerRef,
    seekOriginTimeRef,
    lastSeekTargetRef,
    lastSeekTimeRef,
    hoverTime,
    setHoverTime,
    hoverPosPercent,
    progressBarRef,
    timelinePreviews,
    handleProgressBarMouseMove,
    handleProgressBarMouseDown,
    handleProgressBarTouchStart,
  } = useProgressScrubber({
    isLocked,
    isRotated,
    duration: playerStatus.duration,
    paused: playerStatus.paused,
    tmdbId,
    mediaId,
    isSeries,
    season,
    episode,
    sendCommand: (command) => { if (!watchPartyGuestRef.current) sendCommand(command); },
    handleUserActivity: () => handleUserActivity(),
    getCurrentTime: () => currentTimeRef.current,
    onSeekOptimistic: (time) => {
      if (watchPartyGuestRef.current) return;
      beginOptimisticSeek("scrub", currentTimeRef.current, time, !playerStatus.paused);
      setPlayerStatus((p) => ({ ...p, currentTime: time }));
    },
  });

  // Alinhamento do botão pular com a barra de progresso real: mede o
  // fim da barra (borda direita exata) e, no mobile, centraliza entre
  // o avançar 10s e a barra. Controles
  // ocultos deslocam o bloco 16px (translate-y-4); compensa pra o
  // botão não pular quando os controles somem/voltam. Sem barra
  // (externo/mini/rotação) fica o fallback da barra preta.
  const [progressBarInsets, setProgressBarInsets] = useState<{ rightInsetPx: number; bottomInsetPx: number; centeredBottomInsetPx: number | null } | null>(null);
  useEffect(() => {
    const measure = () => {
      const root = skinRootRef.current;
      const bar = progressBarRef.current;
      if (!root || !bar || isEffectiveExternal || isMiniPlayer || isRotated) {
        setProgressBarInsets((prev) => (prev === null ? prev : null));
        return;
      }
      const rootRect = root.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      if (!rootRect.width || !barRect.width) return;
      // Mobile (mesmo critério do topo: <640px OU altura ≤500px): o
      // botão desce pra ficar centralizado entre a base do avançar 10s
      // e o topo da barra, sem encostar em nenhum dos dois. Controles
      // ocultos: barra desloca 16px e o centro escala 0.95 — compensa
      // os dois pra posição não pular quando somem/voltam.
      const isMobileSkin = rootRect.width < 640 || rootRect.height <= 500;
      const barVisible = controlsVisible && !isLocked;
      const progressTopPx = barRect.top - rootRect.top - (barVisible ? 0 : 16);
      let centeredBottomInsetPx: number | null = null;
      if (isMobileSkin) {
        const forward = root.querySelector('[aria-label="Avançar 10 segundos"]');
        if (forward) {
          const forwardRect = forward.getBoundingClientRect();
          const centerY = rootRect.height / 2;
          const forwardBottomPx = barVisible
            ? forwardRect.bottom - rootRect.top
            : centerY + (forwardRect.bottom - rootRect.top - centerY) / 0.95;
          centeredBottomInsetPx = centeredSkipBottomInset({
            containerHeight: rootRect.height,
            forwardBottomPx,
            progressTopPx,
            // Altura real das classes do botão (py-3 + texto + borda).
            buttonHeightPx: rootRect.width >= 640 ? 48 : 44,
          });
        }
      }
      const next = {
        rightInsetPx: Math.round(rootRect.right - barRect.right),
        bottomInsetPx: Math.round(rootRect.bottom - barRect.top + 8 + (barVisible ? 0 : 16)),
        centeredBottomInsetPx,
      };
      setProgressBarInsets((prev) => (prev && prev.rightInsetPx === next.rightInsetPx && prev.bottomInsetPx === next.bottomInsetPx && prev.centeredBottomInsetPx === next.centeredBottomInsetPx ? prev : next));
    };
    measure();
    const timer = window.setTimeout(measure, 340);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (observer && skinRootRef.current) observer.observe(skinRootRef.current);
    if (observer && progressBarRef.current) observer.observe(progressBarRef.current);
    window.addEventListener("resize", measure);
    return () => { window.clearTimeout(timer); observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [controlsVisible, isLocked, isEffectiveExternal, isMiniPlayer, isRotated, skinSize.width, skinSize.height]);
  const alignedSkipInsets = alignSkipButtonToProgressBar(skipInsets, progressBarInsets);

  // Frame REAL da prévia do scrub: pedido ao wrapper same-origin com
  // dwell por bucket de 10s (ver hooks/useScrubThumbnails). WatchPlay
  // (mídia cross-origin) e player externo ficam fora: só o still
  // ilustrativo do episódio. Reset ao trocar título/episódio/servidor.
  const { realThumbnail } = useScrubThumbnails({
    iframeRef,
    targetTime: hoverTime ?? (isScrubbing ? scrubTime : null),
    duration: playerStatus.duration,
    identityKey: `${currentIdentity}:${activeServerKey}`,
    enabled: !isEffectiveExternal && activeServerKey !== "srv_watchplay",
  });

  // --- Seek otimista sem loading (ver player/optimisticSeek.ts) ---
  // Caminho comum de pular abertura/recap (flutuante, genérico, voz,
  // tecla S, auto-skip), ±10s, scrubber e seek absoluto: posição salta
  // ao destino, nada aparece em seek rápido, buffering real além do
  // limiar ganha cobertura leve (backdrop + destino) e o watchdog faz
  // no máximo um re-SEEK + PLAY no mesmo servidor. Nunca toca overlay
  // de carregamento do modal, iframeVisible ou transitionCover.
  const [seekCover, setSeekCover] = useState<{
    targetSec: number;
    startedAtMs: number;
    elapsedMs: number;
  } | null>(null);
  const optimisticSeekRef = useRef<OptimisticSeekState | null>(null);
  // Seek ainda não confirmado pelo player: progresso NUNCA grava o
  // destino otimista (seek que falha + fechar marcava o destino como
  // assistido); flush usa a origem até confirmar. Seeks encadeados
  // mantêm a origem = última posição confirmada (playerProgressGuards).
  const pendingSeekProgressRef = useRef<PendingSeek | null>(null);
  // Seek do usuário aguardando a 1ª gravação pós-confirmação: essa
  // gravação vai com explicitSeek:true p/ a anti-regressão do histórico
  // liberar na hora (seek p/ trás intencional não fica 30s bloqueado).
  const userSeekSavePendingRef = useRef<{ identity: string } | null>(null);
  // Última posição CONFIRMADA por tick real do player (nunca otimista):
  // é o que o save grava quando o pending expira sem confirmar.
  const confirmedPositionRef = useRef<{ identity: string; timeSec: number; atMs: number } | null>(null);
  // Guard anti-regressão da fonte recém-carregada (retomada/troca de
  // servidor): tick "tocando do zero" não sobrescreve a posição salva.
  const antiRegressionRef = useRef<{
    identity: string;
    key: string;
    expectedSec: number;
    firstTickAtMs: number | null;
    landed: boolean;
  } | null>(null);
  // Troca de identidade/servidor: tick residual da fonte antiga logo
  // após a troca não grava no conteúdo novo.
  const sourceChangedAtRef = useRef<{ identity: string; atMs: number }>({ identity: "", atMs: 0 });
  // Identidade que já gravou completed via ended: flush posterior
  // (troca de episódio) não sobrescreve com posição anterior.
  const endedIdentityRef = useRef<string>("");
  const [seekWatchNonce, setSeekWatchNonce] = useState(0);

  const syncSeekCover = useCallback((state: OptimisticSeekState | null) => {
    const now = Date.now();
    if (state && shouldShowSeekCover(state, now)) {
      const elapsedMs = now - state.startedAtMs;
      setSeekCover((prev) =>
        prev &&
        prev.targetSec === state.targetSec &&
        prev.startedAtMs === state.startedAtMs &&
        Math.abs(prev.elapsedMs - elapsedMs) < 200
          ? prev
          : { targetSec: state.targetSec, startedAtMs: state.startedAtMs, elapsedMs },
      );
    } else {
      setSeekCover((prev) => (prev ? null : prev));
    }
  }, []);

  const cancelOptimisticSeek = useCallback(() => {
    optimisticSeekRef.current = null;
    setSeekCover((prev) => (prev ? null : prev));
  }, []);

  const beginOptimisticSeek = useCallback((
    kind: OptimisticSeekKind,
    originSec: number,
    targetSec: number,
    wasPlaying: boolean,
  ) => {
    if (!isFiniteSec(originSec) || !isFiniteSec(targetSec) || targetSec < 0) return;
    seekOriginTimeRef.current = originSec;
    lastSeekTargetRef.current = targetSec;
    lastSeekTimeRef.current = Date.now();
    // Encadeado: origem segue a última confirmada, não o destino
    // otimista intermediário exibido na timeline.
    pendingSeekProgressRef.current = nextPendingSeek(pendingSeekProgressRef.current, {
      originSec,
      targetSec,
      atMs: Date.now(),
      identity: currentIdentityRef.current,
    });
    userSeekSavePendingRef.current = { identity: currentIdentityRef.current };
    // Seek p/ o início depois do ended (reassistir pausado e fechar):
    // destrava o save — senão o flush seguia bloqueado pelo completed
    // e a posição nova nunca gravava.
    if (targetSec < 2 && endedIdentityRef.current === currentIdentityRef.current) {
      endedIdentityRef.current = "";
    }
    // Cobertura nunca é imediata: só buffering real além do limiar liga
    // (syncSeekCover via observação/watchdog). Retomada longa já cobre a
    // tela e player externo não tem skin: sem segunda cobertura.
    setSeekCover(null);
    optimisticSeekRef.current =
      resumeRef.current || isEffectiveExternal
        ? null
        : createOptimisticSeek({ kind, originSec, targetSec, startedAtMs: Date.now(), wasPlaying });
    if (optimisticSeekRef.current) setSeekWatchNonce((n) => n + 1);
  }, [isEffectiveExternal, seekOriginTimeRef, lastSeekTargetRef, lastSeekTimeRef]);

  // Popups auxiliares (Velocidade, Episódios, Áudio & Legendas)
  const [showSpeedMenu, setShowSpeedMenu] = useState<boolean>(false);
  const [showEpisodeDrawer, setShowEpisodeDrawer] = useState<boolean>(false);
  const [showAudioSubtitleModal, setShowAudioSubtitleModal] = useState<boolean>(false);
  const [closingSkinOverlay, setClosingSkinOverlay] = useState<"speed" | "episodes" | "audio" | null>(null);
  const overlayCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (overlayCloseTimerRef.current) clearTimeout(overlayCloseTimerRef.current);
  }, []);
  useEffect(() => {
    if ((showSpeedMenu && closingSkinOverlay === "speed") ||
        (showEpisodeDrawer && closingSkinOverlay === "episodes") ||
        (showAudioSubtitleModal && closingSkinOverlay === "audio")) {
      // Aberto: só limpa se não há timer de saída ativo.
      if (!overlayCloseTimerRef.current) setClosingSkinOverlay(null);
    }
  }, [showSpeedMenu, showEpisodeDrawer, showAudioSubtitleModal, closingSkinOverlay]);
  const requestCloseSkinOverlay = useCallback((which: "speed" | "episodes" | "audio", applyClose: () => void) => {
    if (overlayCloseTimerRef.current) {
      clearTimeout(overlayCloseTimerRef.current);
      overlayCloseTimerRef.current = null;
    }
    if (prefersReducedMotion()) {
      setClosingSkinOverlay(null);
      applyClose();
      return;
    }
    setClosingSkinOverlay(which);
    overlayCloseTimerRef.current = setTimeout(() => {
      overlayCloseTimerRef.current = null;
      setClosingSkinOverlay((cur) => (cur === which ? null : cur));
      applyClose();
    }, 180);
  }, []);
  const selectedServerBtnRef = useRef<HTMLButtonElement | null>(null);
  const activeDrawerEpisodeRef = useRef<HTMLButtonElement | null>(null);

  // Callbacks em refs: identidade instável do pai (selected/episódio
  // mudando com o seletor aberto) não pode rodar cleanup→close→open,
  // re-disparando refresh e puxando o scroll de volta ao selecionado.
  const serversModalOpenRef = useRef(onServersModalOpen);
  serversModalOpenRef.current = onServersModalOpen;
  const serversModalCloseRef = useRef(onServersModalClose);
  serversModalCloseRef.current = onServersModalClose;
  const serversScrolledForOpenRef = useRef(false);
  useLayoutEffect(() => {
    if (!showAudioSubtitleModal) {
      serversScrolledForOpenRef.current = false;
      serversModalCloseRef.current?.();
      return;
    }
    serversModalOpenRef.current?.();
    return () => {
      serversModalCloseRef.current?.();
    };
  }, [showAudioSubtitleModal]);
  // Scroll até o selecionado só quando a lista existe (pós-skeleton:
  // durante a verificação o botão nem renderiza e o rAF da abertura
  // se perdia), 1x por abertura — troca de selected/lista com o
  // seletor aberto não puxa o scroll de volta.
  useEffect(() => {
    if (!showAudioSubtitleModal || serversLoading || serversScrolledForOpenRef.current) return;
    const rafId = requestAnimationFrame(() => {
      if (selectedServerBtnRef.current) {
        serversScrolledForOpenRef.current = true;
        scrollWithinContainer(selectedServerBtnRef.current, { block: 'nearest', behavior: 'smooth' });
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [showAudioSubtitleModal, serversLoading, serversList]);

  // Scroll do drawer até o episódio atual mora no EpisodeDrawer
  // (só a lista rola; scrollIntoView aqui rolava o documento em
  // fullscreen e o palco subia deixando faixa preta embaixo).

  // Preferências selecionadas no modal de áudio/legendas (derivado do servidor)
  const selectedAudio = ["srv_saimo", "srv_saimo_hls", "srv_saimo_mp4"].includes(activeServerKey) ? "saimo" : activeServerKey === "srv_vip" ? "vip" : activeServerKey === "srv_mixdrop" ? "mixdrop" : activeServerKey === "srv_byse" ? "byse" : activeServerKey === "srv_streamtape" ? "streamtape" : activeServerKey === "srv_vidara" ? "vidara" : activeServerKey === "srv_lulu" ? "lulu" : activeServerKey === "srv_watchplay" ? "watchplay" : "en-US";
  // Pref de legenda como foto da abertura deste título/episódio:
  // ligar/desligar aqui persiste p/ o próximo, mas não muda o auto
  // deste episódio ao trocar de servidor (desligar no dublado não
  // pode deixar o legendado sem legenda externa, e vice-versa).
  const subtitlePrefSnapshotRef = useRef<SubtitlePreferenceSnapshot | null>(null);
  const subtitlePrefSnapshot = subtitlePreferenceSnapshot(
    subtitlePrefSnapshotRef.current,
    currentIdentity,
    preferredSubtitleEnabled,
  );
  subtitlePrefSnapshotRef.current = subtitlePrefSnapshot;
  // Audio ativo estavel: prop do modal (knownServerAudio) e a fonte;
  // a trava segura o ultimo confirmado do mesmo titulo+servidor
  // quando a evidencia some transitoriamente (skeleton/health).
  const stableAudioRef = useRef<StableActiveAudio | null>(null);
  const stableAudio = stableActiveAudio(
    stableAudioRef.current,
    `${currentIdentity}:${activeServerKey}`,
    activeServerAudio ?? serversList?.find(srv => srv.key === activeServerKey)?.audio ?? null,
  );
  stableAudioRef.current = stableAudio;
  // Legendas: seleção, cues VTT, offset e snap em useSubtitleCues
  const {
    selectedSubtitle,
    chooseSubtitle: chooseSubtitleRaw,
    vttCues,
    vttFetching,
    vttLoadFailed,
    activeCue,
    subtitleOffset,
    updateSubtitleOffset,
    subtitleScaleMode,
    updateSubtitleScaleMode,
    handleSnapSubtitleToSpeech,
    hasActiveSubtitlesRef,
  } = useSubtitleCues({
    isAnime,
    preferredEnabled: subtitlePrefSnapshot.preferredEnabled,
    subtitleVersionKey: subtitleAlternatives[activeSubtitleIndex]?.label ?? null,
    serverKey: activeServerKey,
    hasEmbeddedSubtitle: serverHasOwnSubtitle,
    // Áudio confirmado do servidor ativo: trocar pra Legendado liga
    // a legenda PT sozinho; Dublado respeita a preferência.
    activeAudio: stableAudio.audio,
    subtitleFpsMilli: subtitleAlternatives[activeSubtitleIndex]?.fpsMilli ?? null,
    subtitleUrl,
    tmdbId,
    mediaId,
    isSeries,
    season,
    episode,
    // Arrastando a timeline, a legenda acompanha o PONTO DO ARRASTE
    // (congelada nele, sem extrapolar): voltar/avançar não deixa a
    // fala da posição antiga na tela. Soltar/cancelar volta ao relógio
    // real (destino otimista ou posição de origem, respectivamente).
    currentTime: isScrubbing ? scrubTime : playerStatus.currentTime,
    paused: playerStatus.paused || isScrubbing,
    buffering: playerStatus.buffering,
    playbackRate: playerStatus.playbackRate,
  });
  const chooseSubtitle = useCallback((value: string) => {
    chooseSubtitleRaw(value);
    onSubtitleEnabledChange?.(value === "on");
  }, [chooseSubtitleRaw, onSubtitleEnabledChange]);

  // Duração real conhecida -> seleção de alternativa por encaixe de
  // timing no lookup (dedupe/manual tratados lá).
  useEffect(() => {
    if (playerStatus.duration > 0) onSubtitleDurationKnown?.(playerStatus.duration);
  }, [playerStatus.duration, onSubtitleDurationKnown]);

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
    // Verificando conteúdo: nada de lista (nem fallback fixo) — o modal
    // de áudio mostra skeleton até a verificação concluir.
    if (serversLoading) {
      return [];
    }
    // serversList definida (mesmo vazia, filtrada pela verificação) é a
    // verdade do modal — fallback fixo só no uso standalone, sem a prop.
    if (serversList) {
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
      { key: "srv_meusanimes", label: "MeusAnimes HD" },
      { key: "srv_watchplay", label: "WatchPlayer" },
      { key: "srv_vip", label: "VIP Player" },
      { key: "srv_vidara", label: "Vidara HD" },
    ];
  }, [serversList, serversLoading]);

  // Rastreamento se a abertura já foi pulada neste episódio
  const [hasSkippedThisEpisode, setHasSkippedThisEpisode] = useState<boolean>(false);

  // Pular abertura/recap por segmento (introSkip.ts): tracker anti-seek
  // por episódio + segmento ativo (botão flutuante) e segmento que contém
  // a posição mesmo assentado (comando manual explícito segue exato).
  const introSkipTrackerRef = useRef<IntroSkipTracker>(createIntroSkipTracker());
  const skipSegmentsRef = useRef<SkippableSegment[]>(skipSegments);
  skipSegmentsRef.current = skipSegments;
  const [activeSkipSegment, setActiveSkipSegment] = useState<SkippableSegment | null>(null);
  const [insideSkipSegment, setInsideSkipSegment] = useState<SkippableSegment | null>(null);
  const [localAutoSkipIntro, setLocalAutoSkipIntro] = useState<boolean>(() => loadPlayerPrefs().autoSkipIntro);
  const autoSkipIntroEnabled = autoSkipIntro ?? localAutoSkipIntro;
  const handleAutoSkipIntroChange = useCallback((enabled: boolean) => {
    if (onAutoSkipIntroChange) onAutoSkipIntroChange(enabled);
    else {
      updatePlayerPrefs({ autoSkipIntro: enabled });
      setLocalAutoSkipIntro(enabled);
    }
  }, [onAutoSkipIntroChange]);
  const [localAutoplayNext, setLocalAutoplayNext] = useState<boolean>(() => loadPlayerPrefs().autoplayNext);
  const autoplayNextEnabled = autoplayNext ?? localAutoplayNext;
  const handleToggleAutoplayNext = useCallback(() => {
    const next = !autoplayNextEnabled;
    if (onAutoplayNextChange) onAutoplayNextChange(next);
    else {
      updatePlayerPrefs({ autoplayNext: next });
      setLocalAutoplayNext(next);
    }
  }, [autoplayNextEnabled, onAutoplayNextChange]);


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
    resumeRef.current = null;
    setResumeCover(null);
    cancelOptimisticSeek();
    // Pending NÃO limpa aqui: o efeito de transição grava a origem do
    // episódio anterior antes de descartar o seek não confirmado.
    pausedSinceRef.current = 0;
    firstSyncAtRef.current = 0;
    lastRealStatusAtRef.current = Date.now();
  }, [episode, season, mediaId, cancelOptimisticSeek]);

  // Ao alternar de servidor no mesmo conteúdo, limpa flags transitórias sem zerar a posição da timeline
  useEffect(() => {
    setAutoplayMutedBanner(false);
    setIsSyncStale(false);
    resumeRef.current = null;
    setResumeCover(null);
    cancelOptimisticSeek();
    // Pending atravessa a troca de servidor/fallback: grava a origem,
    // nunca o destino otimista, até a fonte nova confirmar posição.
    pausedSinceRef.current = 0;
    setIsSeekingTransition(false);
    lastSeekTimeRef.current = 0;
    firstSyncAtRef.current = 0;
    lastRealStatusAtRef.current = Date.now();
  }, [activeServerKey, cancelOptimisticSeek]);

  useEffect(() => {
    // Externo sem status real: assume tocando (auto-PiP). Com sync, a
    // pausa do iframe externo é respeitada — antes era sempre "tocando"
    // e o Home abria PiP pausado com ícone de pause.
    const currentlyPlaying = isEffectiveExternal && !hasEverSynced ? true : !playerStatus.paused;
    if (Capacitor.isNativePlatform()) {
      reportPlaying('vod', currentlyPlaying);
    }
    try {
      // MediaSession é global: VOD no mini não sobrescreve o estado do
      // Live dono (e vice-versa); sem dono, reivindica ao escrever.
      if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession && !isMediaSessionOwner("live")) {
        claimMediaSession("vod");
        navigator.mediaSession.playbackState = currentlyPlaying ? "playing" : "paused";
      }
    } catch {}
  }, [playerStatus.paused, isEffectiveExternal, hasEverSynced]);

  useEffect(() => {
    return () => {
      if (Capacitor.isNativePlatform()) {
        clearPlayingSource('vod');
      }
      try {
        // Só o dono apaga: desmontar o VOD com o Live tocando no mini
        // marcava a MediaSession dele como "none".
        if (isMediaSessionOwner("vod") && typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
          navigator.mediaSession.playbackState = "none";
        }
      } catch {}
    };
  }, []);

  // Gestos Touch Mobile Verticais (Esquerda = Brilho, Direita = Volume):
  // handlers e HUD em usePlayerGestures; sendCommand é definido mais abaixo
  // na skin e a closure só executa em eventos, já inicializado.
  const { touchHud, seekHud, gestureHandlers } =
    usePlayerGestures({
      isLocked,
      isRotated,
      brightness,
      setBrightness,
      onBrightnessChange,
      volume: playerStatus.volume,
      onVolumeChange: (newV) => {
        sendCommand({ type: "SET_VOLUME", volume: newV });
        // Mesmo contrato do slider/teclado/voz: volume>0 desmuta de
        // verdade no iframe e limpa o banner de autoplay mudo — só
        // SET_VOLUME deixava o vídeo mudo com o estado local "com som".
        if (newV > 0) {
          sendCommand({ type: "SET_MUTED", muted: false });
          setAutoplayMutedBanner(false);
        }
        setPlayerStatus((p) => ({ ...p, volume: newV, muted: newV === 0 }));
      },
      onSeekRelative: (seconds) => { if (!watchPartyGuestRef.current) handleSeekRelative(seconds); },
      onSingleTap: () => {
        const wasVisible = controlsVisibleAtSurfaceTapRef.current ?? controlsVisibleRef.current;
        controlsVisibleAtSurfaceTapRef.current = null;
        if (wasVisible) {
          if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
          setControlsVisible(false);
        } else {
          handleUserActivity();
        }
      },
    });

  // Picture-in-Picture: Prioriza o PiP nativo do Android quando no APK; fallback para in-app no navegador
  const applyMiniPlayerState = useCallback((enable: boolean) => {
    if (enable) {
      if (isMiniPlayer) return;
      if (Capacitor.isNativePlatform()) {
        const currentlyPlaying = isEffectiveExternal && !hasEverSynced ? true : !playerStatus.paused;
        enterPiP('vod', currentlyPlaying).catch(() => {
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
  }, [isMiniPlayer, onSetMiniPlayer, onTogglePiP, isEffectiveExternal, playerStatus.paused, hasEverSynced]);

  const handleTogglePiP = () => {
    applyMiniPlayerState(!isMiniPlayer);
  };

  // Salvamento contínuo do progresso para a fileira "Continue Assistindo"
  // Snapshot do conteúdo/fonte: flush de troca de episódio/servidor grava
  // o registro ANTERIOR (identidade/título/servidor dele), não o novo.
  interface ProgressSnapshot {
    identity: string;
    statusIdentity?: string;
    mediaId?: string | number;
    tmdbId?: number;
    imdbId?: string;
    title: string;
    isSeries: boolean;
    season: number;
    episode: number;
    episodeTitle?: string;
    duration: number;
    displayedTime: number;
    serverKey?: string;
    imageUrl?: string;
    backdropUrl?: string;
    posterUrl?: string;
    quality?: string;
    isAnime?: boolean;
    // Marcador de créditos do episódio (prop do modal): sem ele o save
    // só marcava concluído aos 95%/<60s e o resume voltava p/ dentro
    // dos créditos longos em vez de avançar p/ o próximo episódio.
    creditsStartSec?: number | null;
    // Perfil dono da sessão (capturado na montagem da skin = abertura
    // do player): troca de perfil no meio não grava neste título no
    // histórico do novo perfil, nem no flush de unmount.
    profileId: string;
  }
  const sessionProfileIdRef = useRef<string>(readActiveProfileId());
  const watchedMarkedIdentityRef = useRef<string>("");
  const lastSavedTimeRef = useRef<number>(0);
  const lastSavedServerKeyRef = useRef<string | undefined>(undefined);
  const lastSavedIdentityRef = useRef<string | undefined>(undefined);
  const lastProgressSnapshotRef = useRef<ProgressSnapshot | null>(null);
  const buildProgressSnapshot = (): ProgressSnapshot => ({
    identity: currentIdentity,
    statusIdentity: playerStatus.identity,
    mediaId,
    tmdbId,
    imdbId,
    title,
    isSeries,
    season,
    episode,
    // Título do episódio atual quando a lista da temporada já chegou.
    episodeTitle: isSeries
      ? episodesList?.find((ep) => ep.episode_number === episode)?.name
      : undefined,
    duration: playerStatus.duration,
    displayedTime: playerStatus.currentTime,
    serverKey: activeServerKey,
    imageUrl,
    backdropUrl,
    posterUrl,
    quality,
    isAnime,
    // Marcador de créditos é de episódio: filme nunca conclui por
    // marcador (defesa contra marcador vazado de conteúdo anterior).
    creditsStartSec: isSeries ? creditsStartSec : null,
    profileId: sessionProfileIdRef.current,
  });
  // Grava posição já resolvida (honesta): valida NaN/time>duration,
  // concluído (>=95% ou restam <60s) grava a duração cheia.
  const saveSnapshotPosition = (snap: ProgressSnapshot, timeSec: number, force = false, explicitSeek = false) => {
    // Guest não grava onde-parei: título/posição são do anfitrião e
    // poluiriam o Continue Assistindo (e tombstone) do convidado.
    if (watchPartyGuestRef.current) return;
    if (!snap.mediaId || timeSec < 0) return;
    // Seek explícito p/ o início (<2s) GRAVA a posição: o histórico
    // rejeita <2s, então grava o piso 2s com explicitSeek — completed
    // antigo sai e o resume volta do início, sem ressuscitar concluído.
    // Posição natural <2s (abertura) continua sem gravar.
    if (timeSec < 2 && !explicitSeek) return;
    const effectiveTimeSec = timeSec < 2 ? 2 : timeSec;
    if (!isValidSavePosition(effectiveTimeSec, snap.duration)) return;
    const timeToSave = completedSaveTime(effectiveTimeSec, snap.duration, {
      creditsStartSeconds: snap.creditsStartSec,
    });
    if (!force &&
        lastSavedIdentityRef.current === snap.identity &&
        Math.abs(timeToSave - lastSavedTimeRef.current) < 0.5 &&
        snap.serverKey === lastSavedServerKeyRef.current) return;
    lastSavedIdentityRef.current = snap.identity;
    lastSavedTimeRef.current = timeToSave;
    lastSavedServerKeyRef.current = snap.serverKey;
    if (explicitSeek && userSeekSavePendingRef.current?.identity === snap.identity) {
      userSeekSavePendingRef.current = null;
    }
    savePlaybackProgress({
      id: snap.tmdbId || snap.mediaId,
      tmdbId: snap.tmdbId,
      imdbId: snap.imdbId,
      title: snap.title,
      type: snap.isSeries ? "series" : "movie",
      season: snap.season,
      episode: snap.episode,
      episodeTitle: snap.episodeTitle,
      explicitSeek: explicitSeek || undefined,
      creditsStartSeconds: snap.creditsStartSec,
      currentTime: timeToSave,
      duration: snap.duration,
      imageUrl: snap.imageUrl,
      backdropUrl: snap.backdropUrl,
      posterUrl: snap.posterUrl,
      quality: snap.quality,
      isAnime: snap.isAnime,
      serverKey: snap.serverKey,
      profileId: snap.profileId,
    });
  };
  // Posição honesta do snapshot: pending ativo => origem; pending
  // expirado (~9s) => última confirmada; senão a exibida/confirmada.
  const resolveSnapshotSave = (snap: ProgressSnapshot) => {
    const pending = pendingSeekProgressRef.current?.identity === snap.identity
      ? pendingSeekProgressRef.current
      : null;
    const confirmed = confirmedPositionRef.current?.identity === snap.identity
      ? confirmedPositionRef.current.timeSec
      : null;
    return resolveSavePosition({
      displayedTimeSec: snap.displayedTime,
      pending,
      confirmedTimeSec: confirmed,
      nowMs: Date.now(),
    });
  };
  const isRegressiveSave = (snap: ProgressSnapshot, candidateSec: number, usedOrigin: boolean) => {
    const guard = antiRegressionRef.current;
    if (!guard || guard.identity !== snap.identity || usedOrigin) return false;
    return shouldBlockRegressiveSave({
      candidateSec,
      expectedSec: guard.expectedSec,
      guardFirstTickAtMs: guard.firstTickAtMs,
      nowMs: Date.now(),
      landed: guard.landed,
    });
  };
  // Flush imediato (pausar/fechar/ocultar/desmontar/trocar episódio ou
  // servidor): sem ele, os últimos <4s se perdiam. Com seek não
  // confirmado, grava a ORIGEM, nunca o destino otimista.
  // explicitSeek só na gravação da posição pós-seek confirmada (nunca
  // na origem de seek pendente, que é a posição anterior ao seek).
  const explicitSeekFor = (snap: ProgressSnapshot, usedOrigin: boolean) =>
    !usedOrigin && userSeekSavePendingRef.current?.identity === snap.identity;
  const flushSnapshot = (snap: ProgressSnapshot) => {
    if (!snap.mediaId) return;
    if (endedIdentityRef.current === snap.identity) return;
    if (!shouldSaveProgressForIdentity(snap.statusIdentity, snap.identity)) return;
    const resolved = resolveSnapshotSave(snap);
    if (resolved.timeSec === null) return;
    if (resolved.timeSec < 2 && !explicitSeekFor(snap, resolved.usedOrigin)) return;
    if (isRegressiveSave(snap, resolved.timeSec, resolved.usedOrigin)) return;
    saveSnapshotPosition(snap, resolved.timeSec, false, explicitSeekFor(snap, resolved.usedOrigin));
  };
  const flushProgressRef = useRef<() => void>(() => {});
  flushProgressRef.current = () => flushSnapshot(buildProgressSnapshot());
  useEffect(() => {
    if (playerStatus.paused) flushProgressRef.current();
  }, [playerStatus.paused]);
  useEffect(() => {
    // Ordem local -> nuvem: primeiro grava a posição no histórico
    // local (flush), só então dispara o flush da nuvem — o listener
    // global do serviço pode rodar antes e não enxergar este save;
    // este segundo flush (imediato/enfileirado) garante o envio.
    const flushLocalThenCloud = () => {
      flushProgressRef.current();
      void flushPlaybackHistoryCloud();
    };
    const onHidden = () => { if (document.visibilityState === "hidden") flushLocalThenCloud(); };
    const onPageHide = () => flushLocalThenCloud();
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
      flushLocalThenCloud();
    };
  }, []);
  // Troca de episódio/título/servidor (manual, autoplay, fallback):
  // flush do snapshot anterior ANTES de qualquer save do novo; pending
  // de episódio antigo morre depois do flush, pending de troca de
  // servidor atravessa (origem) até a fonte nova confirmar.
  useEffect(() => {
    const snap = buildProgressSnapshot();
    const prev = lastProgressSnapshotRef.current;
    if (prev && (prev.identity !== snap.identity || prev.serverKey !== snap.serverKey)) {
      flushSnapshot(prev);
      sourceChangedAtRef.current = { identity: snap.identity, atMs: Date.now() };
      if (prev.identity !== snap.identity) {
        pendingSeekProgressRef.current = null;
        userSeekSavePendingRef.current = null;
        confirmedPositionRef.current = null;
      } else {
        const expected = resolveSnapshotSave(prev).timeSec ?? prev.displayedTime;
        if (isFiniteSec(expected) && expected > 10) {
          antiRegressionRef.current = {
            identity: snap.identity,
            key: `server:${snap.serverKey}:${Date.now()}`,
            expectedSec: expected,
            firstTickAtMs: null,
            landed: false,
          };
        }
      }
    }
    lastProgressSnapshotRef.current = snap;
  });
  // Arma o anti-regressão da fonte nova: prop do modal (retomada fria
  // com recuo / troca de servidor sem recuo) ou, standalone, histórico.
  const resumeGuardKey = resumeGuard?.key;
  const resumeGuardExpected = resumeGuard?.expectedPositionSec;
  useEffect(() => {
    if (resumeGuardKey !== undefined) {
      antiRegressionRef.current = isFiniteSec(resumeGuardExpected) && resumeGuardExpected > 10
        ? {
            identity: currentIdentity,
            key: resumeGuardKey,
            expectedSec: resumeGuardExpected,
            firstTickAtMs: null,
            landed: false,
          }
        : null;
      return;
    }
    try {
      const item =
        (tmdbId ? getItemPlayback(tmdbId, isSeries ? "series" : "movie", season, episode) : null) ||
        (mediaId ? getItemPlayback(mediaId, isSeries ? "series" : "movie", season, episode) : null);
      const itemMatchesIdentity = !!item && (!isSeries ||
        item.season === undefined || item.episode === undefined ||
        (Number(item.season) === season && Number(item.episode) === episode));
      antiRegressionRef.current = item && itemMatchesIdentity && item.currentTime > 10 && !item.completed
        ? {
            identity: currentIdentity,
            key: `history:${currentIdentity}`,
            expectedSec: item.currentTime,
            firstTickAtMs: null,
            landed: false,
          }
        : null;
    } catch {
      antiRegressionRef.current = null;
    }
  }, [resumeGuardKey, resumeGuardExpected, currentIdentity, tmdbId, mediaId, isSeries, season, episode]);
  useEffect(() => {
    // Troca de episódio/título: zera o marcador de save para o diff de 4s
    // não ser medido contra o tempo do conteúdo anterior.
    if (lastSavedIdentityRef.current !== currentIdentity) {
      lastSavedIdentityRef.current = currentIdentity;
      lastSavedTimeRef.current = 0;
      lastSavedServerKeyRef.current = activeServerKey;
    }
    if (!mediaId) return;
    if (playerStatus.currentTime < 2 &&
        userSeekSavePendingRef.current?.identity !== currentIdentity) return;
    // Status ainda é do episódio/título anterior (props já trocaram, o
    // iframe novo ainda não reportou): nunca salvar neste registro.
    if (!shouldSaveProgressForIdentity(playerStatus.identity, currentIdentity)) return;
    if (endedIdentityRef.current === currentIdentity) return;
    const snap = buildProgressSnapshot();
    const resolved = resolveSnapshotSave(snap);
    // Destino de seek otimista não confirmado não é progresso real;
    // expirado o pending (~9s), grava a última posição confirmada.
    if (resolved.pendingActive) return;
    if (resolved.timeSec === null) return;
    if (resolved.timeSec < 2 && !explicitSeekFor(snap, resolved.usedOrigin)) return;
    if (!isValidSavePosition(resolved.timeSec, snap.duration)) return;
    if (isRegressiveSave(snap, resolved.timeSec, resolved.usedOrigin)) return;
    const serverChanged = Boolean(activeServerKey && activeServerKey !== lastSavedServerKeyRef.current);
    // Entrar nos créditos (marcador) é transição p/ concluído: grava na
    // hora mesmo sem andar 4s desde o último save (dedupe interno evita
    // repetir quando já gravou a duração cheia).
    const completedByMarker = isCompletedPosition(resolved.timeSec, snap.duration, {
      creditsStartSeconds: snap.creditsStartSec,
    });
    if (Math.abs(resolved.timeSec - lastSavedTimeRef.current) >= 4 || serverChanged || completedByMarker) {
      saveSnapshotPosition(snap, resolved.timeSec, false, explicitSeekFor(snap, resolved.usedOrigin));
    }
    // Transição p/ concluído (créditos/≥95%) já vira "Assistido" no
    // drawer/detalhes — antes só ended/avançar marcava e o episódio
    // concluído no histórico não ganhava o selo. Guest não salva/marca.
    if (completedByMarker && snap.isSeries && !watchPartyGuestRef.current &&
        watchedMarkedIdentityRef.current !== snap.identity) {
      watchedMarkedIdentityRef.current = snap.identity;
      const watchedId = snap.tmdbId || snap.mediaId;
      if (watchedId) markEpisodeWatched(watchedId, snap.season, snap.episode, true, snap.profileId);
    }
  }, [playerStatus.currentTime, playerStatus.duration, playerStatus.identity, currentIdentity, mediaId, tmdbId, imdbId, title, isSeries, season, episode, imageUrl, backdropUrl, posterUrl, quality, isAnime, activeServerKey, creditsStartSec]);

  // Expor comando de telemetria sob demanda no console principal F12
  useEffect(() => {
    (window as any).playerStats = () => {
      if (iframeRef.current?.contentWindow) {
        iframeRef.current.contentWindow.postMessage({ type: "REQUEST_PLAYER_STATS" }, "*");
      } else {
        console.warn("[Player Telemetria] Iframe do player não está acessível no momento.");
      }
    };
    return () => {
      delete (window as any).playerStats;
    };
  }, [iframeRef]);

  const currentTimeRef = useRef(playerStatus.currentTime);
  currentTimeRef.current = playerStatus.currentTime;
  const durationRef = useRef(playerStatus.duration);
  durationRef.current = playerStatus.duration;

  // Envia comandos universais para o iframe (compatível com WatchPlayer, EmbedSU e players HTML5)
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
          // AbortError aqui é cancelamento esperado (play interrompido por
          // troca de servidor/episódio), não falha: só debug.
          if ((e as any)?.name === "AbortError") console.debug("[Skin] Comando abortado (cancelamento esperado)");
          else console.error("Erro ao enviar comando para o player:", e);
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
  const isBufferingRef = useRef(Boolean(playerStatus.buffering));
  isBufferingRef.current = Boolean(playerStatus.buffering);
  const isEffectiveExternalRef = useRef(isEffectiveExternal);
  isEffectiveExternalRef.current = isEffectiveExternal;
  const hasEverSyncedRef = useRef(hasEverSynced);
  hasEverSyncedRef.current = hasEverSynced;
  const lastVoicePlayAtRef = useRef(0);
  const playLockUntilRef = useRef(0);
  const suppressControlsUntilRef = useRef(0);
  const lastPlayRetryAtRef = useRef(0);
  const manualPauseAtRef = useRef(0);
  // Pausa por voz durante loading/transição: reaplicada na fonte nova
  // até confirmar (ver decidePendingPause). screenLimit marca a pausa
  // LOCAL do limite de telas: ela vale também p/ guest da sala (cala
  // esta tela), ao contrário da pausa de transporte por voz.
  const pendingPauseRef = useRef<(PendingPause & { screenLimit?: boolean }) | null>(null);
  const activeServerKeyRef = useRef(activeServerKey);
  activeServerKeyRef.current = activeServerKey;

  useEffect(() => {
    onPlaybackPausedChange?.(isEffectiveExternal ? false : playerStatus.paused);
  }, [playerStatus.paused, isEffectiveExternal, onPlaybackPausedChange]);

  const mediaSeekRelativeRef = useRef<(seconds: number) => void>(() => {});
  const mediaEpisodeRef = useRef<{
    episode: number;
    isSeries: boolean;
    episodeNumbers?: number[];
    explicitNavBlocked?: boolean;
    onEpisodeChange?: (n: number) => void;
  }>({ episode: 1, isSeries: false });
  mediaEpisodeRef.current = {
    episode,
    isSeries,
    episodeNumbers: episodesList?.map((e) => Number(e.episode_number)),
    explicitNavBlocked: nextExplicitNavBlocked ?? nextEpisodePromptSuppressed,
    onEpisodeChange,
  };

  // Escuta controles nativos Play/Pause do Picture-in-Picture Android (RemoteAction -> pipControlAction)
  // e registra MediaSession para navegadores/fones Bluetooth
  useEffect(() => {
    const applyPiPPlay = () => {
      if (watchPartyGuestRef.current) return; // transporte é do anfitrião
      const now = Date.now();
      pausedByWakeRef.current = false;
      playLockUntilRef.current = now + 1800;
      lastPlayRetryAtRef.current = now;
      sendCommand({ type: "PLAY" });
      setPlayerStatus((p) => ({ ...p, paused: false }));
    };

    const applyPiPPause = () => {
      if (watchPartyGuestRef.current) return; // idem (background pausa à parte)
      const now = Date.now();
      pausedByWakeRef.current = false;
      cancelOptimisticSeek();
      manualPauseAtRef.current = now;
      playLockUntilRef.current = 0;
      lastVoicePlayAtRef.current = 0;
      sendCommand({ type: "PAUSE" });
      setPlayerStatus((p) => ({ ...p, paused: true }));
    };

    const handlePiPControlAction = (e: any) => {
      // Broadcast VOD+Live: só o dono do PiP (ou a fonte etiquetada no
      // evento interno) reage — o toggle do mini/PiP do Live não pode
      // pausar o VOD que está no mini, e vice-versa.
      if (!shouldHandlePipEvent({ self: "vod", owner: getPipOwner(), eventSource: e?.detail?.source ?? e?.source })) return;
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

    // Background sem PiP (tela bloqueada/Home sem PiP/chamada cheia,
    // via MainActivity.onStop) e fone desconectado (audio_noisy):
    // pausa preservando posição — sem áudio atrás da tela de bloqueio
    // sem nenhum controle. Em PiP nunca pausa (guarda no decide).
    const pauseForBackground = (e: Event) => {
      const inPip = Boolean((e as any)?.detail?.isPiP ?? (e as any)?.isPiP);
      const playing = isEffectiveExternalRef.current && !hasEverSyncedRef.current
        ? true
        : !isPausedRef.current;
      if (!shouldPauseOnBackground({ playing, inPip })) return;
      flushProgressRef.current();
      // Pausa de background é segurança local (sem áudio atrás da tela
      // bloqueada), não transporte da sala: guest também pausa local.
      if (watchPartyGuestRef.current) {
        sendCommand({ type: "PAUSE" });
        setPlayerStatus((p) => ({ ...p, paused: true }));
        return;
      }
      applyPiPPause();
    };
    window.addEventListener("playinfinity:app_stopped", pauseForBackground);
    window.addEventListener("playinfinity:audio_noisy", pauseForBackground);

    // Limite de telas: outro aparelho assumiu (takeover) — pausa LOCAL
    // sem fechar nem perder posição, inclusive p/ guest da sala (o
    // transporte do anfitrião segue; aqui só cala esta tela até o
    // "Continuar aqui" readquirir a vaga e retomar).
    const pauseForScreenLimit = () => {
      flushProgressRef.current();
      cancelOptimisticSeek();
      manualPauseAtRef.current = Date.now();
      playLockUntilRef.current = 0;
      // Revogação no meio do loading/buffering: o PAUSE cai no iframe
      // ainda carregando e a fonte autoplayava atrás do aviso. Mesma
      // pausa pendente da voz, reaplicada nos ticks "tocando" até
      // confirmar (inclusive p/ guest: é pausa local, não transporte).
      if (durationRef.current <= 0 || isBufferingRef.current) {
        const now = Date.now();
        pendingPauseRef.current = {
          identity: currentIdentityRef.current,
          serverKey: activeServerKeyRef.current,
          requestedAtMs: now,
          lastSentAtMs: now,
          screenLimit: true,
        };
        window.dispatchEvent(new CustomEvent("playinfinity:voice_pause_pending"));
      }
      sendCommand({ type: "PAUSE" });
      setPlayerStatus((p) => ({ ...p, paused: true }));
    };
    const resumeFromScreenLimit = () => {
      // Retomada cancela a pausa pendente, senão o próximo tick
      // "tocando" pausava de novo atrás do "Continuar aqui".
      pendingPauseRef.current = null;
      // Guest não controla o transporte: PLAY local dessincronizava
      // da sala. A vaga voltou; quem retoma/sincroniza é o anfitrião.
      if (watchPartyGuestRef.current) return;
      pausedByWakeRef.current = false;
      playLockUntilRef.current = Date.now() + 1800;
      lastPlayRetryAtRef.current = Date.now();
      sendCommand({ type: "PLAY" });
      setPlayerStatus((p) => ({ ...p, paused: false }));
    };
    window.addEventListener("playinfinity:screen-limit-pause", pauseForScreenLimit);
    window.addEventListener("playinfinity:screen-limit-resume", resumeFromScreenLimit);

    try {
      if (typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
        const ms = navigator.mediaSession;
        claimMediaSession("vod");
        ms.setActionHandler("play", applyPiPPlay);
        ms.setActionHandler("pause", applyPiPPause);
        // Fone/controle Bluetooth e notificação: seek e episódio.
        ms.setActionHandler("seekbackward", (d: any) => mediaSeekRelativeRef.current(-(d?.seekOffset || 10)));
        ms.setActionHandler("seekforward", (d: any) => mediaSeekRelativeRef.current(d?.seekOffset || 10));
        ms.setActionHandler("seekto", (d: any) => {
          if (typeof d?.seekTime === "number" && Number.isFinite(d.seekTime)) {
            mediaSeekRelativeRef.current(d.seekTime - currentTimeRef.current);
          }
        });
        // nexttrack delega ao handler unificado (botão/voz/tecla N):
        // avança de temporada no último episódio, pula buraco do
        // catálogo ([1,2,3,5] → E5) e respeita bloqueio de convidado/
        // transição (shouldBlockNextAdvance dentro do handlePlayNext).
        ms.setActionHandler("nexttrack", () => {
          if (mediaEpisodeRef.current.isSeries) handlePlayNextRef.current();
        });
        ms.setActionHandler("previoustrack", () => {
          const ep = mediaEpisodeRef.current;
          if (!ep.isSeries || ep.explicitNavBlocked || !ep.onEpisodeChange) return;
          const prev = previousAvailableEpisodeNumber(ep.episodeNumbers, ep.episode)
            ?? (ep.episode > 1 ? ep.episode - 1 : null);
          if (prev != null) {
            flushProgressRef.current();
            ep.onEpisodeChange(prev);
          }
        });
      }
    } catch {}

    return () => {
      window.removeEventListener("pipControlAction", handlePiPControlAction);
      window.removeEventListener("playinfinity:app_stopped", pauseForBackground);
      window.removeEventListener("playinfinity:audio_noisy", pauseForBackground);
      window.removeEventListener("playinfinity:screen-limit-pause", pauseForScreenLimit);
      window.removeEventListener("playinfinity:screen-limit-resume", resumeFromScreenLimit);
      try {
        // Só limpa se ainda for o dono: desmontar o VOD não apaga os
        // handlers do Live que segue tocando (MediaSession é global).
        if (isMediaSessionOwner("vod") && typeof navigator !== "undefined" && "mediaSession" in navigator && navigator.mediaSession) {
          releaseMediaSession("vod");
          const ms = navigator.mediaSession;
          ms.setActionHandler("play", null);
          ms.setActionHandler("pause", null);
          ms.setActionHandler("seekbackward", null);
          ms.setActionHandler("seekforward", null);
          ms.setActionHandler("seekto", null);
          ms.setActionHandler("nexttrack", null);
          ms.setActionHandler("previoustrack", null);
          ms.metadata = null;
        }
      } catch {}
    };
  }, [sendCommand, cancelOptimisticSeek]);

  // Metadata + posição da MediaSession: sem isso a notificação de
  // mídia (web/PWA/fone) era genérica e sem barra de progresso.
  useEffect(() => {
    try {
      if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !navigator.mediaSession) return;
      if (isMediaSessionOwner("live")) return;
      claimMediaSession("vod");
      const artworkUrl = posterUrl || backdropUrl || imageUrl;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: isSeries ? `${title} · T${season}:E${episode}` : title,
        artist: "Play Infinity",
        artwork: artworkUrl ? [{ src: artworkUrl, sizes: "512x512", type: "image/jpeg" }] : [],
      });
    } catch {}
  }, [title, isSeries, season, episode, posterUrl, backdropUrl, imageUrl]);
  useEffect(() => {
    try {
      if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !navigator.mediaSession?.setPositionState) return;
      // Tick de posição do VOD no mini não pinta a barra do Live dono.
      if (isMediaSessionOwner("live")) return;
      const pos = sanitizeMediaPosition({
        durationSec: playerStatus.duration,
        positionSec: playerStatus.currentTime,
        playbackRate: playerStatus.playbackRate,
      });
      if (pos) navigator.mediaSession.setPositionState(pos);
    } catch {}
  }, [playerStatus.duration, playerStatus.currentTime, playerStatus.playbackRate, playerStatus.paused]);

  const resumeIfPausedByWake = useCallback(() => {
    if (watchPartyGuestRef.current) { pausedByWakeRef.current = false; return; }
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

  // Recuperação leve do watchdog de seek: re-SEEK ao destino + PLAY uma
  // única vez, no mesmo servidor. Nunca troca de servidor nem marca
  // indisponível — seek travado não é prova de servidor morto.
  const performSeekRecovery = useCallback((state: OptimisticSeekState) => {
    if (watchPartyGuestRef.current) return; // transporte do anfitriao
    // Pausa (confirmada ou pendente) vence a recuperação: re-SEEK+PLAY
    // por cima da pausa do usuário era o watchdog desfazendo o pause.
    if (isPausedRef.current || pendingPauseRef.current) return;
    const now = Date.now();
    seekOriginTimeRef.current = state.originSec;
    lastSeekTargetRef.current = state.targetSec;
    lastSeekTimeRef.current = now;
    playLockUntilRef.current = now + 1800;
    lastPlayRetryAtRef.current = now;
    sendCommand({ type: "SEEK_ABSOLUTE", time: state.targetSec });
    sendCommand({ type: "PLAY" });
    setPlayerStatus((prev) => ({ ...prev, currentTime: state.targetSec, paused: false }));
  }, [sendCommand, seekOriginTimeRef, lastSeekTargetRef, lastSeekTimeRef]);

  // Watchdog/cobertura do seek otimista por relógio: cobre o caso sem
  // status novo (iframe mudo) e liga a cobertura ao cruzar o limiar de
  // buffering mesmo entre ticks. Observação de status (handleMessage)
  // confirma/cancela antes, quando há sinal.
  useEffect(() => {
    if (!seekWatchNonce || !optimisticSeekRef.current) return;
    let interval: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (interval) clearInterval(interval);
    };
    const tick = () => {
      const state = optimisticSeekRef.current;
      if (watchPartyGuestRef.current) {
        // Virou guest com seek pendente: cancela sem re-SEEK/PLAY.
        optimisticSeekRef.current = null;
        setSeekCover(null);
        setIsSeekingTransition(false);
        stop();
        return;
      }
      if (!state) {
        setSeekCover((prev) => (prev ? null : prev));
        stop();
        return;
      }
      if (isPausedRef.current || pendingPauseRef.current) {
        cancelOptimisticSeek();
        stop();
        return;
      }
      const { state: next, action } = checkOptimisticSeekWatchdog(state, Date.now());
      if (action === "recover") {
        optimisticSeekRef.current = next;
        performSeekRecovery(next);
        syncSeekCover(next);
      } else if (action === "expired" || action === "cancelled") {
        optimisticSeekRef.current = null;
        setSeekCover(null);
        setIsSeekingTransition(false);
        stop();
      } else {
        optimisticSeekRef.current = next;
        syncSeekCover(next);
      }
    };
    interval = setInterval(tick, 250);
    return stop;
  }, [seekWatchNonce, performSeekRecovery, syncSeekCover, cancelOptimisticSeek, setIsSeekingTransition]);

  // Pulo por segmento: seek absoluto pro end EXATO (nunca +40s cego),
  // assenta o(s) segmento(s) p/ não rearmar neste episódio e avisa o
  // modal (notice/desfazer). Manual e automático passam por aqui.
  const performSegmentSkip = useCallback((
    kinds: Array<SkippableSegment["kind"]>,
    targetEndSec: number,
    outcome: "skipped" | "auto",
  ) => {
    const fromSec = currentTimeRef.current;
    markIntroSkipSettled(introSkipTrackerRef.current, kinds);
    beginOptimisticSeek("skip", fromSec, targetEndSec, !isPausedRef.current);
    sendCommand({ type: "SEEK_ABSOLUTE", time: targetEndSec });
    setPlayerStatus((prev) => ({ ...prev, currentTime: targetEndSec }));
    setHasSkippedThisEpisode(true);
    setActiveSkipSegment(null);
    for (const kind of kinds) {
      const segment = skipSegmentsRef.current.find((seg) => seg.kind === kind);
      emitIntroSkipTelemetry(kind, outcome, segment?.sourcesAgreeing ?? 1);
    }
    onSkipSegment?.({ kind: kinds[0], kinds, fromSec, toSec: targetEndSec, auto: outcome === "auto" });
  }, [sendCommand, onSkipSegment, beginOptimisticSeek]);

  const handleSkipIntroAction = useCallback(() => {
    if (watchPartyGuestRef.current) return;
    // Dentro de intro/recap com marcador: end exato. Sem marcador ou
    // fora do segmento: salto genérico configurado, como sempre foi.
    const action = resolveSkipIntroAction({
      segments: skipSegmentsRef.current,
      currentTime: currentTimeRef.current,
      fallbackSeconds: skipDurationSeconds || 40,
    });
    if (action.type === "segment") {
      performSegmentSkip([action.segment.kind], action.targetEndSec, "skipped");
      return;
    }
    const sec = action.seconds;
    const maxDur = durationRef.current > 0 ? durationRef.current : 99999;
    const target = Math.max(0, Math.min(currentTimeRef.current + sec, maxDur - 5));
    beginOptimisticSeek("skip", currentTimeRef.current, target, !isPausedRef.current);
    setPlayerStatus((prev) => ({ ...prev, currentTime: target }));
    onSkipIntro();
  }, [onSkipIntro, skipDurationSeconds, performSegmentSkip, beginOptimisticSeek]);

  // Observação do segmento a cada tick de posição: botão só dentro do
  // segmento não assentado; auto-skip (pref ligada) pula uma vez por
  // episódio ao entrar, respeitando o anti-seek. Posição ainda não
  // confirmada (sem sync/duração, ou t=0 antes do seek de retomada
  // pousar) não oferece nem pula — só alimenta o maxTime anti-seek.
  useEffect(() => {
    // Posição só vale se o status é DESTE episódio: na maratona o tick
    // residual do episódio anterior (tempo perto do fim) assentava o
    // tracker do novo e pular abertura sumia.
    const positionConfirmed = hasEverSynced && playerStatus.duration > 0 && playerStatus.currentTime > 0 &&
      playerStatus.identity === currentIdentity;
    const observation = observeIntroSkip(introSkipTrackerRef.current, {
      key: currentIdentity,
      positionKey: playerStatus.identity,
      segments: positionConfirmed && isSeries ? skipSegments : [],
      currentTime: playerStatus.currentTime,
      autoSkipEnabled: autoSkipIntroEnabled,
      paused: playerStatus.paused,
    });
    for (const kind of observation.dismissedSegments) {
      const segment = skipSegments.find((seg) => seg.kind === kind);
      emitIntroSkipTelemetry(kind, "dismissed", segment?.sourcesAgreeing ?? 1);
    }
    const sameSegment = (a: SkippableSegment | null, b: SkippableSegment | null) =>
      a === b || (a !== null && b !== null && a.kind === b.kind && a.startSec === b.startSec && a.endSec === b.endSec);
    setActiveSkipSegment((prev) => (sameSegment(prev, observation.activeSegment) ? prev : observation.activeSegment));
    setInsideSkipSegment((prev) => (sameSegment(prev, observation.insideSegment) ? prev : observation.insideSegment));
    if (observation.shouldAutoSkip && observation.autoSkipTarget && !watchPartyGuestRef.current) {
      performSegmentSkip(observation.autoSkipTarget.kinds, observation.autoSkipTarget.targetEndSec, "auto");
    }
  }, [
    playerStatus.currentTime,
    playerStatus.duration,
    playerStatus.identity,
    hasEverSynced,
    isSeries,
    skipSegments,
    currentIdentity,
    autoSkipIntroEnabled,
    performSegmentSkip,
  ]);

  const handleVoiceCommand = useCallback((action: PlayerVoiceAction, _label: string, command?: ParsedVoiceCommand) => {
    // Guest: transporte/áudio/velocidade são do anfitrião — voz local
    // aqui dessincronizava e o reload de áudio somava com o da sala.
    // Locais explícitos (volume/mudo/legenda/tela/mini/aspecto/fechar)
    // continuam valendo.
    if (watchPartyGuestRef.current && [
      'PLAY', 'PAUSE', 'NEXT_EPISODE', 'GO_TO_EPISODE', 'SKIP_INTRO',
      'SEEK_FORWARD', 'SEEK_REWIND', 'SEEK_TO_FRACTION',
      'AUDIO_DUBBED', 'AUDIO_SUBTITLED', 'SET_SPEED',
    ].includes(action)) {
      pausedByWakeRef.current = false;
      return;
    }
    switch (action) {
      case 'PLAY': {
        const now = Date.now();
        pendingPauseRef.current = null;
        lastVoicePlayAtRef.current = now;
        playLockUntilRef.current = now + 2800;
        suppressControlsUntilRef.current = now + 3000;
        lastPlayRetryAtRef.current = now;
        pausedByWakeRef.current = false;
        sendCommand({ type: "PLAY" });
        setPlayerStatus(p => ({ ...p, paused: false }));
        return;
      }
      case 'PAUSE': {
        const now = Date.now();
        playLockUntilRef.current = 0;
        lastVoicePlayAtRef.current = 0;
        manualPauseAtRef.current = now;
        pausedByWakeRef.current = false;
        cancelOptimisticSeek();
        // No meio de loading/troca de servidor/episódio o PAUSE cai no
        // iframe antigo/desmontado e a fonte nova autoplaya: fica
        // pendente e é reaplicado nos ticks "tocando" dela.
        if (durationRef.current <= 0 || isBufferingRef.current) {
          pendingPauseRef.current = {
            identity: currentIdentityRef.current,
            serverKey: activeServerKeyRef.current,
            requestedAtMs: now,
            lastSentAtMs: now,
          };
          // Countdown do próximo episódio congela já: sem tick pausado
          // (buffering) ele avançava e a pausa pendente expirava na
          // troca de identidade — episódio novo autoplayava.
          window.dispatchEvent(new CustomEvent("playinfinity:voice_pause_pending"));
        }
        sendCommand({ type: "PAUSE" });
        setPlayerStatus(p => ({ ...p, paused: true }));
        return;
      }
      case 'NEXT_EPISODE':
        pausedByWakeRef.current = false;
        if (isSeries) {
          handlePlayNextRef.current();
        }
        return;
      case 'GO_TO_EPISODE': {
        pausedByWakeRef.current = false;
        // Countdown/latch/tela de fim suprimem o card, não a ordem
        // explícita de ir p/ um episódio (só convidado é bloqueado).
        if (nextExplicitNavBlocked ?? nextEpisodePromptSuppressed) return;
        const targetEpisode = command?.episode;
        // Buraco no catálogo ([1,2,3,5]): <= total deixava ir p/ um
        // episódio que não existe. Com a lista conhecida, só episódio
        // que está nela; sem lista, vale o teto como antes.
        const knownEpisodes = (episodesList || [])
          .map((ep) => Number(ep.episode_number))
          .filter((n) => Number.isFinite(n));
        if (
          isSeries &&
          typeof targetEpisode === 'number' &&
          targetEpisode >= 1 &&
          targetEpisode !== episode &&
          (knownEpisodes.length > 0
            ? knownEpisodes.includes(targetEpisode)
            : !totalEpisodes || targetEpisode <= totalEpisodes)
        ) {
          flushProgressRef.current();
          onEpisodeChange?.(targetEpisode);
        }
        return;
      }
      case 'CLOSE_PLAYER':
        pausedByWakeRef.current = false;
        flushProgressRef.current();
        onClose();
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
        // Direcional: "mudo"/"silencia" sempre muta (nunca alterna).
        sendCommand({ type: "SET_MUTED", muted: true });
        setPlayerStatus(prev => ({ ...prev, muted: true }));
        break;
      case 'UNMUTE':
        // Direcional: "tira do mudo"/"desmuta" sempre desmuta.
        sendCommand({ type: "SET_MUTED", muted: false });
        setAutoplayMutedBanner(false);
        setPlayerStatus(prev => ({ ...prev, muted: false }));
        break;
      case 'SEEK_FORWARD':
      case 'SEEK_REWIND': {
        const seconds = (command?.seekSeconds ?? 10) * (action === 'SEEK_FORWARD' ? 1 : -1);
        const maxDur = durationRef.current > 0 ? durationRef.current : 99999;
        const target = Math.max(0, Math.min(currentTimeRef.current + seconds, maxDur - 0.5));
        beginOptimisticSeek("relative", currentTimeRef.current, target, !isPausedRef.current);
        sendCommand({ type: "SEEK_RELATIVE", seconds, time: target, resumePlay: !isPausedRef.current });
        setPlayerStatus(prev => ({ ...prev, currentTime: target }));
        break;
      }
      case 'SEEK_TO_FRACTION': {
        const duration = durationRef.current;
        if (duration > 0 && typeof command?.seekFraction === 'number') {
          const target = Math.max(0, Math.min(duration * command.seekFraction, duration - 0.5));
          beginOptimisticSeek("absolute", currentTimeRef.current, target, !isPausedRef.current);
          sendCommand({ type: "SEEK_ABSOLUTE", time: target });
          setPlayerStatus(prev => ({ ...prev, currentTime: target }));
        }
        break;
      }
      case 'SUBTITLES_ON':
        chooseSubtitle("on");
        break;
      case 'SUBTITLES_OFF':
        chooseSubtitle("off");
        break;
      case 'AUDIO_DUBBED':
      case 'AUDIO_SUBTITLED': {
        // Mesmo caminho do modal Áudio/Servidor: troca via onServerChange
        // para um servidor com o áudio pedido PROVADO.
        // Sem servidor compatível na lista, abre o modal para escolha manual.
        const wantDubbed = action === 'AUDIO_DUBBED';
        // Só áudio PROVADO (health/hints via modal) decide: badge
        // "Dublado/Legendado" ambíguo de anime não prova a cópia atual
        // e a voz trocava p/ servidor sem o áudio pedido. Sem prova,
        // abre o seletor p/ escolha manual honesta.
        type VoiceAudioServer = { label?: string; name?: string; badge?: string; audio?: 'dub' | 'leg' | 'unknown' };
        const isDubbed = (srv: VoiceAudioServer) => srv.audio === 'dub';
        const isSubtitled = (srv: VoiceAudioServer) => srv.audio === 'leg';
        const candidates = displayAudioServers.filter(srv => srv.key !== activeServerKey);
        const target = candidates.find(srv => (wantDubbed ? isDubbed(srv) : isSubtitled(srv)));
        const current = displayAudioServers.find(srv => srv.key === activeServerKey);
        const alreadyMatches = current
          ? wantDubbed ? isDubbed(current) : isSubtitled(current)
          : false;
        if (!wantDubbed) chooseSubtitle("on");
        if (alreadyMatches) break; // já no áudio pedido: no-op, sem recarregar
        if (target && onServerChange) {
          flushProgressRef.current();
          onServerChange(target.key);
          return; // troca de servidor recarrega a fonte; não retoma a antiga
        }
        if (!alreadyMatches) {
          setShowAudioSubtitleModal(true);
        }
        break;
      }
      case 'SET_SPEED': {
        const rawRate = command?.playbackRate;
        if (typeof rawRate === 'number' && rawRate > 0) {
          const rate = applyUserPlaybackRate(rawRate);
          sendCommand({ type: "SET_PLAYBACK_RATE", rate });
          setPlayerStatus(prev => ({ ...prev, playbackRate: rate }));
        }
        break;
      }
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
  }, [sendCommand, isSeries, onEpisodeChange, episode, totalEpisodes, episodesList, onClose, chooseSubtitle, displayAudioServers, activeServerKey, onServerChange, handleSkipIntroAction, onToggleFullscreen, onSetFullscreen, isFullscreen, applyMiniPlayerState, onToggleAspectRatio, resumeIfPausedByWake, beginOptimisticSeek, cancelOptimisticSeek, nextEpisodePromptSuppressed, nextExplicitNavBlocked]);

  const handleWakeWord = useCallback(() => {
    if (watchPartyGuestRef.current) return; // wake não pausa o guest
    // Não pausa se o vídeo já está pausado, ou se acabou de dar PLAY por voz (proteção anti-eco/duplicata de navegadores mobile)
    if (Date.now() - lastVoicePlayAtRef.current < 2500) {
      return;
    }
    if (!isPausedRef.current) {
      playLockUntilRef.current = 0;
      pausedByWakeRef.current = true;
      suppressControlsUntilRef.current = Date.now() + 6500;
      cancelOptimisticSeek();
      sendCommand({ type: "PAUSE" });
      setPlayerStatus(p => ({ ...p, paused: true }));
    }
  }, [sendCommand, cancelOptimisticSeek]);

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
    if (watchPartyGuestRef.current) return;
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

      // Telemetria do player recebida no F12
      if (msgType === "PLAYER_TELEMETRY_EVENT") {
        if (!iframeRef.current?.contentWindow || e.source !== iframeRef.current.contentWindow) return;
        if (e.data.event === "stall") {
          const dur = Number(e.data.duration) || 0;
          const stalls = Number(e.data.totalStalls) || 0;
          const buf = Number(e.data.bufferAhead) || 0;
          const reasonStr = String(e.data.reason || "");
          const isColdStartupBuffer =
            (Number(e.data.currentTime) || 0) <= 0.1 &&
            (!e.data.quality || Number(e.data.quality.totalFrames) === 0) &&
            reasonStr.includes("waiting");
          if (!isColdStartupBuffer || dur >= 7) {
            console.group(
              `%c[Player Telemetria] ⚠️ ENGASGO/TRAVAMENTO DETECTADO (${e.data.reason})`,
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
          }

          // Auto-Healer no nível da Skin: desativa e redireciona travamentos/buffer seco recorrentes

          // Guest: nudge (seek+play) e fatal (troca de servidor) sao
          // transporte do anfitriao — telemetria vira so log. Download
          // idem: fatal encerraria arquivo íntegro como corrompido.
          if (watchPartyGuestRef.current || activeServerKeyRef.current === "srv_download") return;
          if (reasonStr.includes("frame_freeze")) {
            // Mesmo guard do waiting abaixo: o MixDrop tem healer interno
            // limitado (nudge +0.01/-0.2 e fatal próprio no iframe).
            // Nudge/fatal da skin aqui disputava o seek com ele e comutava
            // de servidor antes do healer interno esgotar.
            if (reasonStr.startsWith("MixDrop:")) return;
            const stages = freezeHealStagesRef.current;
            if (dur < 2) { stages.nudge1 = false; stages.nudge2 = false; stages.fatal = false; }
            const nudge = () => {
              console.log("%c[NetflixPlayerSkin] ⚡ Enviando comando de desengasgo (PLAY + SEEK +0.01s) para o iframe...", "color:#f59e0b;font-weight:bold;");
              sendCommand({ type: "SEEK_RELATIVE", seconds: 0.01 });
              sendCommand({ type: "PLAY" });
            };
            if (dur >= 3 && dur < 6 && !stages.nudge1) { stages.nudge1 = true; nudge(); }
            else if (dur >= 6 && dur < 8 && !stages.nudge2) { stages.nudge2 = true; nudge(); }
            else if (dur >= 8 && !stages.fatal) {
              stages.fatal = true;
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
          freezeHealStagesRef.current = { nudge1: false, nudge2: false, fatal: false };
          console.log(
            `%c[Player Telemetria] ✅ Recuperado após ${e.data.stallDuration}s de travamento (Buffer agora: ${e.data.bufferAhead}s)`,
            "color:#4ade80;font-weight:bold;"
          );
        }
        return;
      }
      // Ended: grava completed (duração cheia) e trava flush posterior
      // desta identidade — troca de episódio não sobrescreve com a
      // posição anterior nem com origem de seek pendente. Ended residual
      // logo após troca rápida (posição longe do fim) é ignorado.
      const isEndedMessage =
        msgType === "WATCHPLAY_VIDEO_ENDED" ||
        (msgType === "PLAYER_EVENT" && e.data.data?.event === "ended");
      if (isEndedMessage) {
        const snap = lastProgressSnapshotRef.current;
        const nearEnd = !!snap && isCompletedPosition(snap.displayedTime, snap.duration, {
          creditsStartSeconds: snap.creditsStartSec,
        });
        if (snap && snap.identity === currentIdentityRef.current && nearEnd) { // ended espúrio longe do fim não marca concluído
          endedIdentityRef.current = snap.identity;
          pendingSeekProgressRef.current = null;
          userSeekSavePendingRef.current = null;
          cancelOptimisticSeek();
          // Guest não grava completed: ended é do anfitrião e sujaria
          // o Continue Assistindo do convidado (mesmo guard do save contínuo).
          if (!watchPartyGuestRef.current && snap.mediaId && isValidSavePosition(snap.duration, snap.duration) && snap.duration >= 2) {
            confirmedPositionRef.current = { identity: snap.identity, timeSec: snap.duration, atMs: Date.now() };
            lastSavedIdentityRef.current = snap.identity;
            lastSavedTimeRef.current = snap.duration;
            lastSavedServerKeyRef.current = snap.serverKey;
            savePlaybackProgress({
              id: snap.tmdbId || snap.mediaId,
              tmdbId: snap.tmdbId,
              imdbId: snap.imdbId,
              title: snap.title,
              type: snap.isSeries ? "series" : "movie",
              season: snap.season,
              episode: snap.episode,
              episodeTitle: snap.episodeTitle,
              creditsStartSeconds: snap.creditsStartSec,
              currentTime: snap.duration,
              duration: snap.duration,
              imageUrl: snap.imageUrl,
              backdropUrl: snap.backdropUrl,
              posterUrl: snap.posterUrl,
              quality: snap.quality,
              isAnime: snap.isAnime,
              serverKey: snap.serverKey,
              profileId: snap.profileId,
            });
          }
          setPlayerStatus((prev) => ({
            ...prev,
            paused: true,
            currentTime: isFiniteSec(prev.duration) && prev.duration > 0 ? prev.duration : prev.currentTime,
          }));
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

        // Pausa por voz pedida durante loading/transição: reaplica na
        // fonte nova a cada tick "tocando" até ela confirmar pausada.
        // Guest descarta pausa pendente de transporte (voz), mas a do
        // limite de telas é local e precisa calar esta tela mesmo
        // atrás do aviso, sem tocar no transporte do anfitrião.
        if (pendingPauseRef.current && watchPartyGuestRef.current &&
            !pendingPauseRef.current.screenLimit) {
          pendingPauseRef.current = null;
        }
        if (pendingPauseRef.current) {
          const verdict = decidePendingPause({
            pending: pendingPauseRef.current,
            identity: currentIdentityRef.current,
            serverKey: activeServerKeyRef.current,
            paused: typeof data.paused === "boolean" ? data.paused : undefined,
            nowMs: Date.now(),
          });
          if (verdict === "send") {
            pendingPauseRef.current = { ...pendingPauseRef.current, lastSentAtMs: Date.now() };
            playLockUntilRef.current = 0;
            sendCommand({ type: "PAUSE" });
            setPlayerStatus((p) => (p.paused ? p : { ...p, paused: true }));
          } else if (verdict === "done" || verdict === "expired") {
            pendingPauseRef.current = null;
          }
        }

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

        // Tick inválido (NaN/Infinity/negativo ou além da duração) não
        // vira posição: só sinais discretos (paused/duration) seguem.
        const rawIncomingTime = isFiniteSec(data.currentTime) && data.currentTime >= 0
          ? data.currentTime
          : null;
        const incomingDuration = isFiniteSec(data.duration) && data.duration > 0
          ? data.duration
          : null;
        const incomingTime = rawIncomingTime !== null &&
            !(incomingDuration !== null && rawIncomingTime > incomingDuration + 1)
          ? rawIncomingTime
          : null;

        // Tick residual da identidade/fonte anterior após troca rápida:
        // posição muito além do esperado não grava no conteúdo novo.
        if (incomingTime !== null &&
            sourceChangedAtRef.current.identity === currentIdentityRef.current &&
            isStaleIdentityTick({
              incomingSec: incomingTime,
              expectedSec: antiRegressionRef.current?.identity === currentIdentityRef.current
                ? antiRegressionRef.current.expectedSec
                : 0,
              msSinceChange: Date.now() - sourceChangedAtRef.current.atMs,
              pendingTargetSec: pendingSeekProgressRef.current?.targetSec ?? null,
            })) {
          return;
        }

        if (incomingTime !== null) {
          confirmedPositionRef.current = {
            identity: currentIdentityRef.current,
            timeSec: incomingTime,
            atMs: Date.now(),
          };
          const guard = antiRegressionRef.current;
          if (guard && guard.identity === currentIdentityRef.current) {
            if (guard.firstTickAtMs === null) guard.firstTickAtMs = Date.now();
            if (hasLandedNearExpected(incomingTime, guard.expectedSec)) guard.landed = true;
          }
          // Tocando de novo após ended (seek p/ trás/replay): destrava save.
          if (endedIdentityRef.current === currentIdentityRef.current &&
              data.paused === false &&
              incomingDuration !== null &&
              !isCompletedPosition(incomingTime, incomingDuration)) {
            endedIdentityRef.current = "";
          }
        }

        // Retomada confirmada de verdade (frame/avanço, sem buffering):
        // derruba a cobertura. Eco do PLAY sem frame não confirma.
        if (resumeRef.current && isResumeConfirmedPlaying({
          paused: data.paused,
          buffering: data.buffering,
          readyState: data.readyState,
          incomingTime,
          frozenTime: resumeRef.current.frozenTime,
        })) {
          endResumeRef.current("playing");
        }

        // Seek otimista: confirma no destino (derruba cobertura), pausa
        // cancela, buffering além do limiar liga a cobertura leve e o
        // watchdog recupera uma vez no mesmo servidor. Sem overlay de
        // loading/spinner grande em nenhum desfecho.
        if (optimisticSeekRef.current) {
          const { state: nextSeek, action: seekAction } = observeOptimisticSeek(
            optimisticSeekRef.current,
            {
              nowMs: Date.now(),
              paused: data.paused,
              buffering:
                typeof data.buffering === "boolean"
                  ? data.buffering
                  : typeof data.readyState === "number" && data.readyState < 3 && data.paused === false
                    ? true
                    : undefined,
              readyState: data.readyState,
              incomingTime,
            },
          );
          if (seekAction === "confirmed" || seekAction === "cancelled" || seekAction === "expired") {
            optimisticSeekRef.current = null;
            setSeekCover(null);
            if (seekAction !== "confirmed") setIsSeekingTransition(false);
          } else {
            optimisticSeekRef.current = nextSeek;
            if (seekAction === "recover") performSeekRecovery(nextSeek);
            syncSeekCover(nextSeek);
          }
        }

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

        // Seek confirmado no destino (ou falho: status segue na origem
        // bem depois do lock) libera o salvamento de progresso e o
        // anti-regressão (posição escolhida pelo usuário é verdade).
        if (pendingSeekProgressRef.current && incomingTime !== null) {
          const verdict = classifyPendingSeekTick(
            pendingSeekProgressRef.current,
            incomingTime,
            Date.now(),
          );
          if (verdict !== "pending") {
            pendingSeekProgressRef.current = null;
            if (verdict === "failed-origin") userSeekSavePendingRef.current = null;
            if (antiRegressionRef.current?.identity === currentIdentityRef.current) {
              antiRegressionRef.current.landed = true;
            }
          }
        }

        const nowMs = Date.now();
        const isPlayLocked = nowMs < playLockUntilRef.current;
        if (data.paused === true && isPlayLocked && !watchPartyGuestRef.current && nowMs - lastPlayRetryAtRef.current >= 400) {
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
              // Na janela de retomada, status reiniciado (ex.: 0 ao
              // recarregar a fonte) não arrasta a posição exibida; no
              // seek otimista, a posição fica no destino até confirmar.
              updatedTime = preserveSeekPosition(
                preserveResumePosition(prev.currentTime, incomingTime, !!resumeRef.current),
                incomingTime,
                optimisticSeekRef.current,
              );
            }
          }

          const resolvedPaused = typeof data.paused === "boolean"
            ? (data.paused && isPlayLocked ? false : data.paused)
            : prev.paused;

          const nextDuration = isFiniteSec(data.duration) && data.duration > 0 ? data.duration : prev.duration;
          const nextMuted = typeof data.muted === "boolean" ? data.muted : prev.muted;
          const nextVolume = isFiniteSec(data.volume) ? data.volume : prev.volume;
          const nextBuffered = isFiniteSec(data.buffered) ? data.buffered : prev.buffered;
          const nextPlaybackRate = isFiniteSec(data.playbackRate) ? data.playbackRate : prev.playbackRate;
          const nextReadyState = isFiniteSec(data.readyState) ? data.readyState : prev.readyState;
          const nextVideoWidth = isFiniteSec(data.videoWidth) && data.videoWidth > 0 ? data.videoWidth : prev.videoWidth;
          const nextVideoHeight = isFiniteSec(data.videoHeight) && data.videoHeight > 0 ? data.videoHeight : prev.videoHeight;
          const nextBuffering = data.buffering === true || (!(data.duration > 0 || prev.duration > 0 || data.currentTime > 0 || prev.currentTime > 0) && !(data.readyState >= 2));

          // Evita re-renderizar toda a arvore da skin 4x-10x/s quando apenas
          // fracoes de segundo mudam e nenhum estado discreto foi alterado.
          const timeTolerance = (controlsVisibleRef.current || hasActiveSubtitlesRef.current) ? 0.25 : 1.9;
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
            nextVideoWidth === prev.videoWidth &&
            nextVideoHeight === prev.videoHeight &&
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
            videoWidth: nextVideoWidth,
            videoHeight: nextVideoHeight,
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
  }, [sendCommand, isTrustedMessageOrigin, performSeekRecovery, syncSeekCover, setIsSeekingTransition]);

  // Ao trocar de episódio/temporada/título, reinicia o aviso de som
  // bloqueado E reseta muted. mediaId nas deps: outra série no mesmo
  // S:E herdava o banner (e o muted) do título anterior.
  useEffect(() => {
    setAutoplayMutedBanner(false);
    setPlayerStatus((p) => ({ ...p, muted: false }));
  }, [episode, season, mediaId]);

  // Gesto do usuário (clique) habilita o som que o navegador bloqueou no autoplay
  const handleEnableSound = useCallback(() => {
    sendCommand({ type: "SET_MUTED", muted: false });
    // Guest: ativar som é local; PLAY é do anfitrião.
    if (!watchPartyGuestRef.current) sendCommand({ type: "PLAY" });
    setPlayerStatus((p) => ({ ...p, muted: false }));
    setAutoplayMutedBanner(false);
  }, [sendCommand]);

  // Sincronização periódica ativa com o iframe a cada 2.5s para manter o relógio fiel ao vídeo real
  useEffect(() => {
    if (playerStatus.paused) return;
    const syncInterval = setInterval(() => {
      // Wrapper ja empurra status a cada ~300ms; so pedir se calou.
      if (Date.now() - lastRealStatusAtRef.current > 2000) sendCommand({ type: "REQUEST_STATUS" });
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
      // Download local não tem servidor p/ comutar: engasgo de
      // decodificação não é stale punível (fatal virava "corrompido").
      const stale = activeServerKey !== "srv_download" &&
        !playerStatus.paused && now - lastRealStatusAtRef.current > 10000;
      setIsSyncStale(stale);
    }, 1500);
    return () => clearInterval(watchdog);
  }, [hasEverSynced, playerStatus.paused, activeServerKey]);

  // Consumo do isSyncStale (antes calculado e ignorado): stall no meio
  // sem status vira recuperação com orçamento em etapas — probe de
  // status, nudge leve (seek+play) e só então fallback de servidor via
  // WATCHPLAY_ERROR (o modal aplica orçamento de reload/posição/dublado).
  // Pausa, aba oculta, player externo e coberturas de seek/retomada (com
  // watchdog próprio) nunca contam como stall punível.
  const syncStaleRecoveryRef = useRef<{ startedAt: number; actionsTaken: number }>({ startedAt: 0, actionsTaken: 0 });
  useEffect(() => {
    // Guest nao controla transporte: probe/nudge/fallback daqui
    // trocaria o servidor do convidado fora de sincronia com a sala.
    // Download idem: sem servidor p/ comutar, fatal só mata o arquivo.
    if (!isSyncStale || watchPartyGuest || activeServerKey === "srv_download") {
      syncStaleRecoveryRef.current = { startedAt: 0, actionsTaken: 0 };
      return;
    }
    if (!syncStaleRecoveryRef.current.startedAt) {
      syncStaleRecoveryRef.current = { startedAt: Date.now(), actionsTaken: 0 };
    }
    const tick = () => {
      if (resumeCover || seekCover || watchPartyGuestRef.current ||
          activeServerKeyRef.current === "srv_download") return;
      // Seek otimista em voo (ainda sem cobertura visível) tem watchdog
      // próprio: o relógio do stale congela em vez de probe/nudge/
      // fallback competirem com o pouso do seek.
      if (optimisticSeekRef.current) {
        syncStaleRecoveryRef.current = { startedAt: Date.now(), actionsTaken: 0 };
        return;
      }
      const recovery = syncStaleRecoveryRef.current;
      // Reset por volta de aba oculta zera o relógio com stale ainda
      // ligado: rearma a contagem em vez de cair direto no fallback.
      if (!recovery.startedAt) {
        recovery.startedAt = Date.now();
        recovery.actionsTaken = 0;
      }
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        // Offline não é stall punível e não envelhece o episódio:
        // reancora o relógio p/ o retorno online não cair no fallback.
        recovery.startedAt = Date.now();
        recovery.actionsTaken = 0;
        return;
      }
      const action = nextSyncStaleAction({
        elapsedMs: Date.now() - recovery.startedAt,
        actionsTaken: recovery.actionsTaken,
        paused: playerStatus.paused,
        documentHidden: typeof document !== "undefined" && document.visibilityState === "hidden",
        externalPlayer: isEffectiveExternal,
        guest: watchPartyGuestRef.current,
        offline: typeof navigator !== "undefined" && navigator.onLine === false,
      });
      if (!action) return;
      recovery.actionsTaken += 1;
      if (action === "probe") {
        sendCommand({ type: "REQUEST_STATUS" });
      } else if (action === "nudge") {
        console.warn("[NetflixPlayerSkin] Sem status do player: nudge leve (seek+play) antes de trocar de servidor.");
        sendCommand({ type: "SEEK_RELATIVE", seconds: 0.01 });
        sendCommand({ type: "PLAY" });
        sendCommand({ type: "REQUEST_STATUS" });
      } else {
        console.warn("[NetflixPlayerSkin] Player parou de reportar mesmo após probe/nudge. Comutando de servidor...");
        window.postMessage({ type: "WATCHPLAY_ERROR", reason: "sync_stale_unrecoverable", playerFrameUrl: iframeRef.current?.src }, "*");
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [isSyncStale, playerStatus.paused, isEffectiveExternal, resumeCover, seekCover, watchPartyGuest, activeServerKey, sendCommand, iframeRef]);

  // Volta de aba oculta: status estrangulado em background não é stall —
  // relógio de stale ganha graça e pede status fresco já.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      lastRealStatusAtRef.current = Date.now();
      syncStaleRecoveryRef.current = { startedAt: 0, actionsTaken: 0 };
      sendCommand({ type: "REQUEST_STATUS" });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [sendCommand]);

  // Buffering prolongado COM ticks (posição congelada renova o sinal
  // real e o watchdog de ausência nunca dispara): sem avanço tocando/
  // online, nudge aos 45s e fallback aos 60s pelo mesmo caminho do
  // sync-stale (modal preserva posição/áudio, com orçamento próprio).
  // Guest/externo/pausado/offline nunca contam (transporte do host).
  const bufferingStallRef = useRef<{ key: string; startedAt: number; startPosition: number; actionsTaken: number; lastTickAt: number }>(
    { key: "", startedAt: 0, startPosition: 0, actionsTaken: 0, lastTickAt: 0 },
  );
  useEffect(() => {
    const active = Boolean(playerStatus.buffering) && !playerStatus.paused &&
      hasEverSynced && playerStatus.duration > 0 && !isEffectiveExternal &&
      !watchPartyGuest && !resumeCover && !seekCover &&
      activeServerKey !== "srv_download";
    if (!active) {
      bufferingStallRef.current = { key: "", startedAt: 0, startPosition: 0, actionsTaken: 0, lastTickAt: 0 };
      return;
    }
    const key = `${currentIdentity}:${activeServerKey}`;
    if (bufferingStallRef.current.key !== key) {
      bufferingStallRef.current = { key, startedAt: Date.now(), startPosition: currentTimeRef.current, actionsTaken: 0, lastTickAt: Date.now() };
    }
    const id = setInterval(() => {
      const stall = bufferingStallRef.current;
      if (stall.key !== key) return;
      const now = Date.now();
      const tickDeltaMs = stall.lastTickAt ? now - stall.lastTickAt : 1000;
      stall.lastTickAt = now;
      // Offline E background oculto congelam o relógio do stall pelo
      // delta REAL do tick (timer estrangulado em background dispara
      // 1x/min: somar 1000 fixos envelhecia o episódio e a volta p/
      // frente caía direto no nudge/fallback — troca de servidor
      // indevida sobre fonte que nem teve chance de retomar).
      const documentHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (documentHidden || (typeof navigator !== "undefined" && navigator.onLine === false) ||
          optimisticSeekRef.current) {
        // Seek em voo congela o relógio igual offline/oculto: posição
        // congelada durante o pouso não é stall punível (nudge/fallback
        // no meio do seek trocava de servidor à toa).
        stall.startedAt += tickDeltaMs;
        return;
      }
      // Avanço real de posição encerra o episódio de stall.
      if (currentTimeRef.current > stall.startPosition + 0.5) {
        bufferingStallRef.current = { key, startedAt: Date.now(), startPosition: currentTimeRef.current, actionsTaken: 0, lastTickAt: Date.now() };
        return;
      }
      const action = decideBufferingStallAction({
        bufferingMs: Date.now() - stall.startedAt,
        actionsTaken: stall.actionsTaken,
        paused: isPausedRef.current,
        online: typeof navigator === "undefined" || navigator.onLine !== false,
        guest: watchPartyGuestRef.current,
        externalPlayer: isEffectiveExternal,
        documentHidden,
      });
      if (!action) return;
      stall.actionsTaken += 1;
      if (action === "nudge") {
        console.warn("[NetflixPlayerSkin] Buffering sem avanço: nudge leve antes de trocar de servidor.");
        sendCommand({ type: "SEEK_RELATIVE", seconds: 0.01 });
        sendCommand({ type: "PLAY" });
        sendCommand({ type: "REQUEST_STATUS" });
      } else {
        console.warn("[NetflixPlayerSkin] Buffering sem avanço mesmo após nudge. Comutando de servidor...");
        window.postMessage({ type: "WATCHPLAY_ERROR", reason: "buffering_stall_unrecoverable", playerFrameUrl: iframeRef.current?.src }, "*");
      }
    }, 1000);
    return () => clearInterval(id);
  }, [playerStatus.buffering, playerStatus.paused, playerStatus.duration, hasEverSynced, isEffectiveExternal, watchPartyGuest, resumeCover, seekCover, currentIdentity, activeServerKey, sendCommand, iframeRef]);

  const { handleUserActivity, handleMouseMoveActivity } = useControlsVisibility({
    isLocked,
    setShowUnlockPrompt,
    unlockPromptTimerRef,
    setControlsVisible,
    hideTimerRef,
    paused: playerStatus.paused,
    isEffectiveExternal,
    isScrubbing,
    isDraggingBrightness,
    isDraggingVolume,
    showSpeedMenu,
    showEpisodeDrawer,
    showAudioSubtitleModal,
    keepControlsVisible:
      controlsKeyboardFocused || showShortcutsHelp || !!resumeCover || !!seekCover || (!!playerStatus.buffering && hasEverSynced),
    suppressControlsUntilRef,
    playLockUntilRef,
    pausedByWakeRef,
    isTouchDevice,
  });

  // --- Retomada otimista: início/fim pela transição de `paused` ---
  // Centraliza todos os caminhos de play/pause (botão, voz, PiP,
  // MediaSession, gesto): o estado otimista já vira no mesmo tick do PLAY.
  useEffect(() => {
    if (isEffectiveExternal) return;
    const now = Date.now();
    if (playerStatus.paused) {
      if (resumeRef.current) endResumeRef.current("paused-again");
      // Só conta como pausa real depois do primeiro sync: a espera inicial
      // de carregamento é do overlay do modal, não desta cobertura.
      if (hasEverSynced && pausedSinceRef.current === 0) pausedSinceRef.current = now;
      return;
    }
    const pauseMs = pausedSinceRef.current ? now - pausedSinceRef.current : 0;
    pausedSinceRef.current = 0;
    if (pauseMs > 0) {
      // Despausar reancora o relógio de stale: durante a pausa o
      // REQUEST_STATUS periódico para e embeds podem não reportar —
      // sem isto, pausa >10s virava isSyncStale falso no 1º tick do
      // watchdog (probe/nudge/fallback sobre retomada saudável).
      // O buffering-stall já nasce zerado aqui (inativo pausado).
      lastRealStatusAtRef.current = now;
      setIsSyncStale(false);
      syncStaleRecoveryRef.current = { startedAt: 0, actionsTaken: 0 };
    }
    if (hasEverSynced && isLongPause(pauseMs) && !resumeRef.current) {
      const resume = {
        startedAt: now,
        pauseMs,
        frozenTime: currentTimeRef.current,
        showSpinner: false,
        elapsedMs: 0,
      };
      resumeRef.current = resume;
      setResumeCover(resume);
    }
  }, [playerStatus.paused, hasEverSynced, isEffectiveExternal]);

  // Spinner de buffering com limiar: pausa curta/stall breve não pisca
  // spinner; só buffering real além de RESUME_SPINNER_DELAY_MS mostra.
  // (awaitingMetadata inicial continua imediato, como antes.)
  const [bufferingSpinnerVisible, setBufferingSpinnerVisible] = useState(false);
  useEffect(() => {
    if (!playerStatus.buffering || !hasEverSynced || playerStatus.duration <= 0) {
      setBufferingSpinnerVisible(false);
      return;
    }
    const timer = setTimeout(() => setBufferingSpinnerVisible(true), RESUME_SPINNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, [playerStatus.buffering, hasEverSynced, playerStatus.duration]);
  // Indicador discreto (pílula no canto, SkinCenterControls): buffering
  // real além do limiar, fora das coberturas (retomada/seek têm a sua).
  const showMediaLoading =
    awaitingMetadata || (!!playerStatus.buffering && bufferingSpinnerVisible && !resumeCover && !seekCover);

  // Durante a retomada os controles não somem/piscam: ficam visíveis e o
  // auto-hide só recomeça quando o playing confirma (ou a cobertura cai).
  const wasResumingRef = useRef(false);
  useEffect(() => {
    if (resumeCover) {
      wasResumingRef.current = true;
      setControlsVisible(true);
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
    } else if (wasResumingRef.current) {
      wasResumingRef.current = false;
      if (!playerStatus.paused) handleUserActivity();
    }
  }, [resumeCover, playerStatus.paused, handleUserActivity]);

  // Pré-aquecimento: intenção de retomar (hover/toque/foco no play, volta
  // visível) sem dar play. A frente A/modal escuta a prop ou o CustomEvent
  // para renovar URL/prefetch do servidor antes do clique.
  const fireResumeIntent = useCallback((reason: ResumeIntentReason) => {
    if (isEffectiveExternal || !playerStatus.paused || !hasEverSynced || !pausedSinceRef.current) return;
    const now = Date.now();
    const pauseMs = now - pausedSinceRef.current;
    if (!shouldFireResumeIntent(pauseMs, now - lastResumeIntentAtRef.current)) return;
    lastResumeIntentAtRef.current = now;
    const detail: ResumeIntentDetail = {
      reason,
      pauseMs,
      position: currentTimeRef.current,
      serverKey: activeServerKey,
    };
    try {
      window.dispatchEvent(new CustomEvent(RESUME_INTENT_EVENT, { detail }));
    } catch {}
    onResumeIntent?.(detail);
  }, [isEffectiveExternal, playerStatus.paused, hasEverSynced, activeServerKey, onResumeIntent]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") fireResumeIntent("visible");
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [fireResumeIntent]);

  // Play / Pause
  // Atualiza o estado local de forma otimista (resposta instantânea na UI),
  // mas isso é só um "palpite" até o iframe confirmar via postMessage.
  // Se o real player não confirmar em ~1.2s, mostramos um aviso sutil de
  // que aquela ação pode não ter chegado ao vídeo de fato — em vez de fingir
  // pra sempre que está tudo sincronizado.
  const actionUnconfirmedTimerRef = useRef<NodeJS.Timeout | null>(null);
  // Timer de confirmacao nao vaza entre episodios/servidores/unmount:
  // disparar na identidade nova marcava isSyncStale nela (e o recovery
  // agia sobre o episodio errado). Idem seekTransition: flag nao fica
  // presa nem o timer velho limpa a transicao do seek novo.
  useEffect(() => {
    return () => {
      if (actionUnconfirmedTimerRef.current) {
        clearTimeout(actionUnconfirmedTimerRef.current);
        actionUnconfirmedTimerRef.current = null;
      }
      if (seekTransitionTimerRef.current) {
        clearTimeout(seekTransitionTimerRef.current);
        seekTransitionTimerRef.current = null;
      }
      setIsSeekingTransition(false);
    };
  }, [currentIdentity, activeServerKey, seekTransitionTimerRef, setIsSeekingTransition]);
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
    if (isLocked || watchPartyGuestRef.current) return;
    pausedByWakeRef.current = false;
    const now = Date.now();
    if (playerStatus.paused) {
      pendingPauseRef.current = null;
      playLockUntilRef.current = now + 1800;
      lastPlayRetryAtRef.current = now;
      sendCommand({ type: "PLAY" });
      setPlayerStatus((p) => ({ ...p, paused: false }));
    } else {
      manualPauseAtRef.current = now;
      playLockUntilRef.current = 0;
      lastVoicePlayAtRef.current = 0;
      cancelOptimisticSeek();
      if (playerStatus.duration <= 0 || playerStatus.buffering) {
        pendingPauseRef.current = {
          identity: currentIdentityRef.current,
          serverKey: activeServerKeyRef.current,
          requestedAtMs: now,
          lastSentAtMs: now,
        };
        window.dispatchEvent(new CustomEvent("playinfinity:voice_pause_pending"));
      }
      sendCommand({ type: "PAUSE" });
      setPlayerStatus((p) => ({ ...p, paused: true }));
    }
    if (hasEverSynced) requestActionConfirmation();
    handleUserActivity();
  };

  // Salto relativo (-10s / +10s)
  const handleSeekRelative = (seconds: number) => {
    if (isLocked || watchPartyGuestRef.current || !isFiniteSec(playerStatus.currentTime) || !isFiniteSec(seconds)) return;
    const shouldResume = !playerStatus.paused;
    const maxDur = playerStatus.duration > 0 ? playerStatus.duration : 99999;
    const newTarget = Math.max(0, Math.min(playerStatus.currentTime + seconds, maxDur - 0.5));
    beginOptimisticSeek("relative", playerStatus.currentTime, newTarget, shouldResume);
    sendCommand({ type: "SEEK_RELATIVE", seconds, time: newTarget, resumePlay: shouldResume });
    // Seek durante a cobertura: a posição congelada acompanha o alvo.
    if (resumeRef.current) {
      resumeRef.current = { ...resumeRef.current, frozenTime: newTarget };
      setResumeCover(resumeRef.current);
    }
    setPlayerStatus((p) => ({ ...p, currentTime: newTarget }));
    // Transição só interna (lock/render guard): nada de spinner imediato.
    setIsSeekingTransition(true);
    if (seekTransitionTimerRef.current) clearTimeout(seekTransitionTimerRef.current);
    seekTransitionTimerRef.current = setTimeout(() => {
      setIsSeekingTransition(false);
    }, 1400);
    handleUserActivity();
  };

  mediaSeekRelativeRef.current = handleSeekRelative;

  // Alterar taxa de velocidade (menu/teclado): persiste na hora.
  const handlePlaybackRate = (rawRate: number) => {
    if (watchPartyGuestRef.current) { setShowSpeedMenu(false); return; }
    const rate = applyUserPlaybackRate(rawRate);
    sendCommand({ type: "SET_PLAYBACK_RATE", rate });
    setPlayerStatus((p) => ({ ...p, playbackRate: rate }));
    setShowSpeedMenu(false);
    handleUserActivity();
  };

  // Fonte resetou a velocidade sem o usuário pedir (load() interno
  // volta p/ 1x): reaplica a desejada com throttle. Player externo
  // fica fora — lá a velocidade é do provedor.
  useEffect(() => {
    if (isEffectiveExternal || !hasEverSynced) return;
    const now = Date.now();
    if (!shouldReapplyPlaybackRate({
      desiredRate: desiredPlaybackRateRef.current,
      reportedRate: playerStatus.playbackRate,
      nowMs: now,
      lastUserChangeAtMs: lastRateUserChangeAtRef.current,
      lastReapplyAtMs: lastRateReapplyAtRef.current,
    })) return;
    lastRateReapplyAtRef.current = now;
    sendCommand({ type: "SET_PLAYBACK_RATE", rate: desiredPlaybackRateRef.current });
  }, [playerStatus.playbackRate, isEffectiveExternal, hasEverSynced, sendCommand]);

  // Controle de Brilho da Netflix (Sol à esquerda - Exibido apenas em Tela Cheia)
  const lastBrightnessValRef = useRef<number | null>(null);
  const applyBrightnessRatio = useCallback(
    (ratio: number) => {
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
  const {
    updateFromPoint: updateBrightnessFromPoint,
    handleMouseDown: handleBrightnessMouseDown,
    handleTouchStart: handleBrightnessTouchStart,
  } = useVerticalSlider({
    trackRef: brightnessTrackRef,
    barRef: brightnessBarRef,
    isDragging: isDraggingBrightness,
    setIsDragging: setIsDraggingBrightness,
    applyRatio: applyBrightnessRatio,
  });

  // Controle de Volume da Netflix (Alto-falante à direita - Exibido apenas em Tela Cheia, simétrico ao Brilho)
  // Ref de muted + coalescência RAF + quantização de 1% para não recriar listeners nem renderizar a 120Hz no drag
  const isMutedRef = useRef(playerStatus.muted);
  isMutedRef.current = playerStatus.muted;
  const lastVolumeValRef = useRef<number | null>(null);
  const applyVolumeRatio = useCallback(
    (ratio: number) => {
      const clampedRatio = Math.round(Math.max(0, Math.min(1, ratio)) * 100) / 100;
      // Banner de autoplay mudo é mudo real mesmo sem muted local: sem
      // isto o slider subia o volume, ninguém desmutava e o banner ficava.
      const effectivelyMuted = isMutedRef.current || autoplayMutedBannerRef.current;
      if (lastVolumeValRef.current === clampedRatio && !(clampedRatio > 0 && effectivelyMuted)) return;
      lastVolumeValRef.current = clampedRatio;

      sendCommand({ type: "SET_VOLUME", volume: clampedRatio });
      if (clampedRatio > 0 && effectivelyMuted) {
        sendCommand({ type: "SET_MUTED", muted: false });
        setAutoplayMutedBanner(false);
      }
      setPlayerStatus((p) => ({
        ...p,
        volume: clampedRatio,
        muted: clampedRatio === 0 ? true : p.muted && clampedRatio === 0,
      }));
    },
    [sendCommand]
  );
  const {
    updateFromPoint: updateVolumeFromPoint,
    handleMouseDown: handleVolumeMouseDown,
    handleTouchStart: handleVolumeTouchStart,
  } = useVerticalSlider({
    trackRef: volumeTrackRef,
    barRef: volumeBarRef,
    isDragging: isDraggingVolume,
    setIsDragging: setIsDraggingVolume,
    applyRatio: applyVolumeRatio,
  });

  // Atalhos de teclado: dono único (S/N/F inclusive); SmartTV intercepta
  // setas em capture quando a navegação espacial é dona, então não há
  // ação dupla. Resolve puro em playerKeyboardShortcuts.
  // Handler em ref sempre fresco (mesmo padrão dos demais *Ref da skin):
  // o listener é registrado 1x — efeito sem deps removia/readicionava a
  // cada render, e ticks de status renderizam até ~4x/s tocando. Deps
  // com os valores usados também churnariam: handleTogglePlay/
  // handleSeekRelative e props do modal são recriados a cada render.
  const handleKeyDownRef = useRef<(e: KeyboardEvent) => void>(() => {});
  handleKeyDownRef.current = (e: KeyboardEvent) => {
    // Tecla física de volume/mudo do controle da TV passa ANTES das
    // guardas (modal/mini/lock/campo): volume é da TV, não do
    // overlay. Sem preventDefault (ver viaVolumeKey abaixo) p/ o
    // ganho da TV continuar mandando; elemento/slider acompanha e
    // volume>0 desmuta autoplay mudo.
    const volumeKeyAction = resolvePlayerShortcut(e, { isSeries });
    const isVolumeKey = !!volumeKeyAction && "viaVolumeKey" in volumeKeyAction && volumeKeyAction.viaVolumeKey;
    if (!isVolumeKey) {
    // Menu/modal aberto: atalhos do player não agem atrás dele
    // (N/espaço/setas etc.). Escape/Voltar fecha só o overlay via
    // focus-trap; Enter segue nativo no botão focado.
    if (showAudioSubtitleModal || showEpisodeDrawer || showSpeedMenu || showShortcutsHelp || modalOverlayOpen) return;
    if (isMiniPlayer) return; // mini: teclado é da página, não do vídeo minimizado
    if (isLocked) return; // tela travada: teclado/controle não age
    if (!!document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
    if (e.key === "Enter") {
      if (!document.activeElement || document.activeElement.tagName !== "BUTTON") {
        e.preventDefault();
        handleTogglePlay();
      }
      return;
    }
    // Espaço com botão focado é clique NATIVO desse botão (Cancelar/
    // Assistir agora/foco TV), não toggle-play sequestrado.
    if ((e.key === " " || e.key === "Spacebar") &&
        document.activeElement?.tagName === "BUTTON") return;
    if (e.key === "Escape" && showShortcutsHelp) {
      e.preventDefault();
      setShowShortcutsHelp(false);
      return;
    }
    }
    const action = isVolumeKey ? volumeKeyAction : resolvePlayerShortcut(e, {
      isEditableTarget: !!document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName),
      isSeries,
    });
    if (!action) return;
    // Volume físico: NÃO consumir — preventDefault aqui podia
    // travar o volume da própria TV (era "só o slider mexe").
    if (!isVolumeKey) e.preventDefault();
    switch (action.type) {
      case "toggle-play": handleTogglePlay(); break;
      case "play": if (playerStatus.paused) handleTogglePlay(); break;
      case "pause": if (!playerStatus.paused) handleTogglePlay(); break;
      case "seek-relative": handleSeekRelative(action.seconds); break;
      case "seek-percent":
        if (durationRef.current > 0) handleSeekRelative((durationRef.current * action.percent) / 100 - currentTimeRef.current);
        break;
      case "volume-delta": {
        const v = Math.max(0, Math.min(1, Math.round((playerStatus.volume + action.delta) * 100) / 100));
        sendCommand({ type: "SET_VOLUME", volume: v });
        if (v > 0) {
          sendCommand({ type: "SET_MUTED", muted: false });
          setAutoplayMutedBanner(false);
        }
        setPlayerStatus((prev) => ({ ...prev, volume: v, muted: v === 0 }));
        handleUserActivity();
        break;
      }
      case "toggle-mute": {
        // Banner ativo = mudo real no iframe: alternar pelo muted local
        // (ainda false) mutaria de novo em vez de ativar o som.
        const effectivelyMuted = playerStatus.muted || autoplayMutedBanner;
        sendCommand({ type: "SET_MUTED", muted: !effectivelyMuted });
        if (effectivelyMuted) setAutoplayMutedBanner(false);
        setPlayerStatus((prev) => ({ ...prev, muted: !effectivelyMuted }));
        break;
      }
      case "toggle-fullscreen":
        if (needsNativeFullscreenPrompt && onRequestNativeFullscreen) onRequestNativeFullscreen();
        else onToggleFullscreen();
        break;
      case "toggle-subtitles": chooseSubtitle(selectedSubtitle === "on" ? "off" : "on"); break;
      case "toggle-help": setShowShortcutsHelp((v) => !v); break;
      case "next-episode": handlePlayNextRef.current?.(); break;
      case "previous-episode": {
        const prevEp = previousAvailableEpisodeNumber(
          episodesList?.map((e) => Number(e.episode_number)), episode,
        ) ?? (episode > 1 ? episode - 1 : null);
        if (!(nextExplicitNavBlocked ?? nextEpisodePromptSuppressed) && prevEp != null) {
          flushProgressRef.current();
          onEpisodeChange?.(prevEp);
        }
        break;
      }
      case "skip-intro": setHasSkippedThisEpisode(true); handleSkipIntroAction(); break;
      case "speed-delta": handlePlaybackRate(normalizePlaybackRate(playerStatus.playbackRate + action.delta)); break;
      case "frame-step":
        if (playerStatus.paused) handleSeekRelative(action.frames / 30);
        break;
    }
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => handleKeyDownRef.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  // Cálculos da timeline
  const hasValidDuration = playerStatus.duration > 0 && !isNaN(playerStatus.duration) && playerStatus.duration !== Infinity;
  const displayCurrentTime = isScrubbing
    ? scrubTime
    : resumeCover
      ? resumeCover.frozenTime
      : seekCover
        ? seekCover.targetSec
        : playerStatus.currentTime;
  const duration = hasValidDuration ? playerStatus.duration : 0;
  const remainingTime = hasValidDuration ? Math.max(0, duration - displayCurrentTime) : 0;
  const playedPercent = hasValidDuration && duration > 0 ? Math.min(100, Math.max(0, (displayCurrentTime / duration) * 100)) : 0;
  const bufferedPercent = hasValidDuration && duration > 0 ? Math.min(100, Math.max(0, (playerStatus.buffered / duration) * 100)) : 0;

  // ========================================================
  // RECURSO: PRÓXIMO EPISÓDIO FLUTUANTE (NETFLIX & DISNEY+)
  // ========================================================
  const nextEpisode = useMemo(() => {
    if (offlineNextEpisode !== undefined) {
      return offlineNextEpisode
        ? {
            episode_number: offlineNextEpisode.episode,
            name: `Episódio ${offlineNextEpisode.episode}`,
            seasonNumber: offlineNextEpisode.season,
            isNextSeason: offlineNextEpisode.isNextSeason,
          }
        : null;
    }
    return computeNextEpisode({
      isSeries,
      episode,
      season,
      episodesList,
      availableSeasons,
      totalEpisodes,
      catalogVerifiedEpisodes,
    });
  }, [isSeries, episodesList, episode, season, availableSeasons, totalEpisodes, catalogVerifiedEpisodes, offlineNextEpisode]);

  // Toggle "Auto Próx." — definição única, dois lugares por breakpoint
  // (print do Near 2026-12-31: no mobile ele caía pra segunda linha da
  // barra inferior). Mobile (largura <640px OU altura ≤500px, mesmo
  // critério do título no topo — celular em paisagem passa de 640px):
  // fileira superior, ao lado do AJUSTAR. Desktop: barra inferior, como
  // estava. As classes de visibilidade são complementares (display:none
  // tira o outro do layout e da árvore de acessibilidade), então nunca
  // aparecem os dois nem corta botão.
  const showAutoplayNextToggle = isFullscreen && isSeries && canControlTransport && Boolean(nextEpisode);
  const renderAutoplayNextToggle = (visibilityClass: string) =>
    showAutoplayNextToggle ? (
      <button
        type="button"
        role="switch"
        aria-checked={autoplayNextEnabled}
        onClick={(e) => {
          e.stopPropagation();
          handleToggleAutoplayNext();
        }}
        className={`${visibilityClass} items-center gap-1.5 min-h-[44px] px-2.5 py-1 rounded-full border transition-all cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
          autoplayNextEnabled
            ? "bg-[#E50914]/15 border-[#E50914]/65 text-white"
            : "bg-white/10 border-white/25 text-white/70 hover:text-white"
        }`}
        title={autoplayNextEnabled
          ? "Próximo episódio automático: LIGADO"
          : "Próximo episódio automático: DESLIGADO"}
        aria-label="Reprodução automática do próximo episódio"
      >
        <span
          aria-hidden="true"
          className={`relative inline-flex items-center w-7 h-4 rounded-full transition-colors shrink-0 ${
            autoplayNextEnabled ? "bg-[#E50914]" : "bg-neutral-600"
          }`}
        >
          <span
            className={`inline-flex items-center justify-center w-3 h-3 rounded-full bg-white shadow transform transition-transform ${
              autoplayNextEnabled ? "translate-x-3.5" : "translate-x-0.5"
            }`}
          >
            <svg className="w-2 h-2 text-black" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <polygon points="6,4 20,12 6,20" />
            </svg>
          </span>
        </span>
        <span className="font-medium text-[11px] sm:text-xs whitespace-nowrap">Auto Próx.</span>
      </button>
    ) : null;


  // Miniatura da cena correspondente ao ponto da timeline (hover ou touch)
  const previewThumbnail = useMemo(() => {
    // Stills ilustrativos do episódio específico (série) ou backdrops do
    // filme, rotulados no card. Sem timestamp no TMDB, o índice
    // proporcional NÃO é a cena daquele segundo — é só ilustração do
    // título/episódio. Com 1 still, ele aparece em toda a timeline.
    if (timelinePreviews.length > 0 && hoverPosPercent !== null && hoverPosPercent !== undefined) {
      const idx = Math.min(
        timelinePreviews.length - 1,
        Math.max(0, Math.floor((hoverPosPercent / 100) * timelinePreviews.length))
      );
      return timelinePreviews[idx];
    }
    return null;
  }, [timelinePreviews, hoverPosPercent]);

  // Frame real do bucket exato tem prioridade e não é ilustrativo;
  // sem ele ainda (capturando/falhou/servidor fora), still do episódio
  // rotulado como ilustrativo.
  const scrubPreview = resolveScrubPreview(realThumbnail, previewThumbnail);
  // Pílula "Carregando…" centrada no knob vermelho, com clamp nas
  // bordas pra nunca vazar da barra.
  const loadingPillPercent = useMemo(() => {
    const barWidth = progressBarRef.current?.clientWidth || 300;
    const halfPillPx = 62;
    const targetPx = (playedPercent / 100) * barWidth;
    const clampedPx = Math.max(halfPillPx, Math.min(barWidth - halfPillPx, targetPx));
    return (clampedPx / barWidth) * 100;
  }, [playedPercent]);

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
  const nextAdvanceLatchRef = useRef<{ targetKey: string; atMs: number }>({ targetKey: "", atMs: 0 });
  const [showNextEpisodePrompt, setShowNextEpisodePrompt] = useState<boolean>(false);
  const [isPromptDismissed, setIsPromptDismissed] = useState<boolean>(false);

  // Reseta estado do prompt ao trocar de episódio, temporada ou filme
  useEffect(() => {
    setShowNextEpisodePrompt(false);
    setIsPromptDismissed(false);
    nextAdvanceLatchRef.current = { targetKey: "", atMs: 0 };
  }, [episode, season, tmdbId, mediaId, nextMovieInfo?.id]);

  // Handler unificado para avançar para o próximo episódio ou próximo filme
  const handlePlayNextRef = useRef<() => void>(() => {});
  const handlePlayNext = useCallback(() => {
    if (watchPartyGuestRef.current) return;
    // Transição do modal já está avançando (ou convidado): voz/N/
    // clique aqui avançava de novo (pulava um episódio). Countdown
    // ativo/cancelado NÃO bloqueia: comando explícito avança na hora
    // e o countdown morre na troca de identidade. Clique duplo: latch.
    const targetKey = isMovieContinuation && nextMovieInfo
      ? `movie:${nextMovieInfo.id}`
      : `${currentIdentity}->${nextEpisode ? `${nextEpisode.seasonNumber}:${nextEpisode.episode_number}` : episode + 1}`;
    if (shouldBlockNextAdvance({
      suppressed: nextAdvanceBlocked ?? nextEpisodePromptSuppressed,
      targetKey,
      lastTargetKey: nextAdvanceLatchRef.current.targetKey,
      lastAdvanceAtMs: nextAdvanceLatchRef.current.atMs,
      nowMs: Date.now(),
    })) return;
    nextAdvanceLatchRef.current = { targetKey, atMs: Date.now() };
    flushProgressRef.current();
    setShowNextEpisodePrompt(false);
    setIsPromptDismissed(true);

    if (isMovieContinuation && nextMovieInfo && onPlayNextMovie) {
      onPlayNextMovie(nextMovieInfo);
    } else if (isSeries) {
      // Comando explícito de próximo = intenção de assistir: o modal
      // não carrega a pausa do episódio anterior e arma a garantia
      // de autoplay do episódio novo.
      if (nextEpisode?.isNextSeason && onSeasonChange) {
        onSeasonChange(nextEpisode.seasonNumber, nextEpisode.episode_number, { autoplayIntent: true });
      } else if (nextEpisode && onEpisodeChange) {
        onEpisodeChange(nextEpisode.episode_number, { autoplayIntent: true });
      }
      // Sem alvo confirmado (lista não carregada/finale): voz, tecla N
      // e MediaSession não inventam episódio+1 — mesmo alvo do card e
      // do countdown do modal (null).
    }
  }, [isMovieContinuation, nextMovieInfo, onPlayNextMovie, isSeries, nextEpisode, episodesList, episode, totalEpisodes, onSeasonChange, onEpisodeChange, nextEpisodePromptSuppressed, nextAdvanceBlocked, currentIdentity]);
  handlePlayNextRef.current = handlePlayNext;

  // Handler para dispensar o prompt e ver os créditos completos
  const handleDismissNextPrompt = useCallback(() => {
    setShowNextEpisodePrompt(false);
    setIsPromptDismissed(true);
    onNextEpisodePromptDismissed?.();
  }, [onNextEpisodePromptDismissed]);

  // Desligar o "Auto Próx." troca a situação: sai o countdown, entra o
  // card estático. Um dispensar anterior (X no estático ou cancelar a
  // conta) não pode segurar o estático depois da troca explícita de
  // toggle — limpa só na virada ligado→desligado (dispensar com o
  // toggle já desligado continua valendo até seek p/ trás).
  const prevAutoplayNextRef = useRef(autoplayNextEnabled);
  useEffect(() => {
    const wasEnabled = prevAutoplayNextRef.current;
    prevAutoplayNextRef.current = autoplayNextEnabled;
    if (wasEnabled && !autoplayNextEnabled) setIsPromptDismissed(false);
  }, [autoplayNextEnabled]);

  // Dispensado não é p/ sempre: seek p/ trás p/ longe do fim rearma o
  // card (o monitor abaixo retorna cedo com isPromptDismissed e nunca
  // rearmava — quem voltava p/ rever o fim perdia o "A seguir").
  useEffect(() => {
    if (!isPromptDismissed || !hasValidDuration) return;
    if (shouldRearmNextEpisodePrompt({
      currentTime: displayCurrentTime,
      duration,
      creditsStartSec,
      isMovieContinuation,
    })) {
      setIsPromptDismissed(false);
    }
  }, [isPromptDismissed, hasValidDuration, displayCurrentTime, duration, creditsStartSec, isMovieContinuation]);

  // Monitora o progresso para ativar o card nos créditos finais (séries ou filmes de franquia)
  // Sem avanço automático: o card fica visível aguardando o clique do usuário
  useEffect(() => {
    if (isPromptDismissed || !hasValidDuration) return;

    if (isSeries && nextEpisode) {
      // Card ESTÁTICO bem mais cedo (sem countdown): janela adaptativa
      // faltando ~2min ou no início real dos créditos (marcador). Só
      // aparece com o toggle "Auto Próx." DESLIGADO — ligado, quem
      // anuncia é só o card com barra/countdown do modal (guarda no
      // render + decideNextEpisodeInteraction). O estado continua
      // acompanhando a janela p/ o estático assumir na hora se o
      // usuário desligar o toggle já nos créditos. A fonte já está
      // preparada/renovada pelo modal, então clique, tecla N ou
      // comando de voz passam na hora.
      const isNearEnd = shouldShowNextEpisodePrompt({
        currentTime: displayCurrentTime,
        duration,
        creditsStartSec,
      }) || (remainingTime <= 5 && duration > 0);
      if (isNearEnd) {
        if (!showNextEpisodePrompt) {
          setShowNextEpisodePrompt(true);
        }
      } else if (remainingTime > nextEpisodePromptWindowSeconds(duration) + 15 && showNextEpisodePrompt) {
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
  }, [remainingTime, playedPercent, hasValidDuration, duration, displayCurrentTime, creditsStartSec, isSeries, nextEpisode, isMovieContinuation, nextMovieInfo, isPromptDismissed, showNextEpisodePrompt]);

  // Formato do título central da Netflix: S1:E1 ou Nome do Filme
  const topTitleText = isSeries
    ? `S${season}:E${episode}`
    : `"${title || "Filme"}"`;

  // Título de baixo (mobile, opção 3): acima da barra de progresso, com
  // espaço de sobra — série mostra nome + episódio (no topo só cabia o
  // S1:E1) e filme vai sem as aspas do formato central.
  const bottomTitleText = isSeries
    ? `${title || "Série"} · S${season}:E${episode}`
    : (title || "Filme");

  // Ocultar controles nativos em players externos é resolvido bloqueando eventos de ponteiro no iframe,
  // permitindo que a Skin Netflix seja a única UI interativa (z-index superior).

  // PiP nativo: controles somem, mas a legenda externa continua — só
  // a camada do cue, com fonte escalada p/ a janela pequena.
  if (isNativePiP) {
    return (
      <div ref={skinRootRef} className="absolute inset-0 z-30 pointer-events-none select-none overflow-hidden">
        {activeCue && selectedSubtitle === "on" && (
          <div style={{ position: "absolute", bottom: "8%", left: "50%", transform: "translateX(-50%)", zIndex: 30, pointerEvents: "none", textAlign: "center", maxWidth: "92%" }}>
            <span style={subtitleAppearanceStyle(subtitleAppearance, skinSize.width || 320)}>
              {activeCue}
            </span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={skinRootRef}
      data-player-open="true"
      onMouseMove={handleMouseMoveActivity}
      onFocusCapture={(e) => {
        try {
          if ((e.target as Element).matches?.(":focus-visible")) setControlsKeyboardFocused(true);
        } catch {}
        handleUserActivity();
      }}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setControlsKeyboardFocused(false);
        }
      }}
      onClick={(e) => {
        // Clique num controle reinicia o timer; clique na superfície só
        // acorda se estava escondido (quem alterna é o toque simples do
        // gesto, pelo snapshot do pointerdown — senão o mesmo toque
        // mostrava aqui e escondia 300ms depois).
        const target = e.target as Element | null;
        if (
          target?.closest?.('button, a, input, select, textarea, [role="button"], [role="slider"]') ||
          !controlsVisibleRef.current
        ) {
          handleUserActivity();
        }
      }}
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

      {/* Cobertura de retomada após pausa longa (backdrop/poster + posição
          congelada) no lugar da tela preta; spinner só após o limiar. */}
      {resumeCover && (
        <SkinResumeCover
          imageUrls={[backdropUrl, posterUrl, imageUrl]}
          title={title}
          positionLabel={formatTime(resumeCover.frozenTime)}
          showSpinner={resumeCover.showSpinner}
          elapsedMs={resumeCover.elapsedMs}
        />
      )}

      {/* Cobertura leve de seek (pular abertura/±10s/scrubber): só com
          buffering real além do limiar — backdrop/poster + posição
          destino no lugar da tela preta; seek rápido nunca cobre. */}
      {seekCover && !resumeCover && (
        <SkinResumeCover
          coverKind="seek"
          imageUrls={[backdropUrl, posterUrl, imageUrl]}
          title={title}
          positionLabel={formatTime(seekCover.targetSec)}
          showSpinner
          elapsedMs={seekCover.elapsedMs}
        />
      )}

      {/* Clique simples no fundo para Play/Pause e Gestos Touch Mobile */}
      <div
        {...(isEffectiveExternal ? {} : gestureHandlers)}
        onPointerDown={(e) => {
          controlsVisibleAtSurfaceTapRef.current = controlsVisibleRef.current;
          if (!isEffectiveExternal) gestureHandlers.onPointerDown(e);
        }}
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

      {seekHud && (
        <div key={seekHud.nonce} role="status" aria-live="polite" className={`absolute top-1/2 -translate-y-1/2 z-50 pointer-events-none ${seekHud.side === "left" ? "left-[12%]" : "right-[12%]"}`}>
          <div className="bg-black/70 rounded-full px-5 py-4 text-white font-black text-lg motion-reduce:animate-none animate-in fade-in zoom-in-95 duration-150">
            {seekHud.totalSeconds > 0 ? `+${seekHud.totalSeconds}s` : `${seekHud.totalSeconds}s`}
          </div>
        </div>
      )}

      {/* Aviso de Som Bloqueado pelo Navegador (autoplay mudo) — clique ativa o som */}
      {autoplayMutedBanner && (
        <button
          onClick={handleEnableSound}
          className="absolute bottom-36 sm:bottom-28 [@media(max-height:500px)]:bottom-36 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 px-4 py-2.5 rounded-full bg-black/90 border border-amber-400/50 text-white text-[11px] sm:text-xs font-bold shadow-2xl hover:bg-neutral-900 hover:border-amber-400 transition-all active:scale-95 cursor-pointer animate-in fade-in slide-in-from-bottom-3 duration-300 pointer-events-auto max-w-[92%]"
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
          <span style={subtitleAppearanceStyle(subtitleAppearance, skinSize.width || null)}>
            {activeCue}
          </span>
        </div>
      )}
      <SkinLockOverlay
        isLocked={isLocked}
        showUnlockPrompt={showUnlockPrompt}
        setShowUnlockPrompt={setShowUnlockPrompt}
        setIsLocked={setIsLocked}
        setControlsVisible={setControlsVisible}
        unlockPromptTimerRef={unlockPromptTimerRef}
      />

      <SkinTopBar
        controlsVisible={controlsVisible}
        isLocked={isLocked}
        isMiniPlayer={isMiniPlayer}
        isFullscreen={isFullscreen}
        isLocking={isLocking}
        topTitleText={topTitleText}
        aspectRatio={aspectRatio}
        onToggleAspectRatio={onToggleAspectRatio}
        handleTogglePiP={handleTogglePiP}
        voiceSupported={voiceSupported}
        voiceAwake={voiceAwake}
        voiceListening={voiceListening}
        voiceContinuous={voiceContinuous}
        triggerPushToTalk={triggerPushToTalk}
        toggleContinuousMode={toggleContinuousMode}
        isEffectiveExternal={isEffectiveExternal}
        needsNativeFullscreenPrompt={needsNativeFullscreenPrompt}
        onRequestNativeFullscreen={onRequestNativeFullscreen}
        onToggleFullscreen={onToggleFullscreen}
        onClose={() => { flushProgressRef.current(); onClose(); }}
        handleLockScreen={handleLockScreen}
        quality={quality}
        isCam={isCam}
        extraRight={topBarExtra}
        autoplayNextToggle={renderAutoplayNextToggle("hidden max-sm:flex [@media(max-height:500px)]:flex")}
      />

      <SkinVoiceOverlays
        voiceAwake={voiceAwake}
        voiceFeedback={voiceFeedback}
        isFullscreen={isFullscreen}
        needsNativeFullscreenPrompt={needsNativeFullscreenPrompt}
        isLocked={isLocked}
        isMiniPlayer={isMiniPlayer}
        onRequestNativeFullscreen={onRequestNativeFullscreen}
        onDismissNativeFullscreenPrompt={onDismissNativeFullscreenPrompt}
      />

      <SkinVerticalSliders
        isFullscreen={isFullscreen}
        isEffectiveExternal={isEffectiveExternal}
        controlsVisible={controlsVisible}
        isLocked={isLocked}
        brightness={brightness}
        isDraggingBrightness={isDraggingBrightness}
        isDraggingVolume={isDraggingVolume}
        brightnessBarRef={brightnessBarRef}
        brightnessTrackRef={brightnessTrackRef}
        volumeBarRef={volumeBarRef}
        volumeTrackRef={volumeTrackRef}
        handleBrightnessMouseDown={handleBrightnessMouseDown}
        handleBrightnessTouchStart={handleBrightnessTouchStart}
        handleVolumeMouseDown={handleVolumeMouseDown}
        handleVolumeTouchStart={handleVolumeTouchStart}
        updateBrightnessFromPoint={updateBrightnessFromPoint}
        updateVolumeFromPoint={updateVolumeFromPoint}
        touchHud={touchHud}
        playerStatus={playerStatus}
        setPlayerStatus={setPlayerStatus}
        sendCommand={sendCommand}
        autoplayMutedBanner={autoplayMutedBanner}
        setAutoplayMutedBanner={setAutoplayMutedBanner}
      />

      <div className={canControlTransport ? undefined : "absolute inset-0 pointer-events-none opacity-60"} aria-hidden={!canControlTransport || undefined} inert={!canControlTransport || undefined}>
      <SkinCenterControls
        controlsVisible={controlsVisible}
        showMediaLoading={showMediaLoading}
        isLocked={isLocked}
        isEffectiveExternal={isEffectiveExternal}
        isMiniPlayer={isMiniPlayer}
        playerStatus={playerStatus}
        handleSeekRelative={handleSeekRelative}
        handleTogglePlay={handleTogglePlay}
        isResuming={!!resumeCover}
        onResumeIntent={fireResumeIntent}
      />
      </div>

      {/* ========================================================
          5. PARTE INFERIOR: PROGRESS BAR + BOTÕES DA NETFLIX
          Barra vermelha + botões com espaçamento amplo (sem botão Share)
          ======================================================== */}
      {/* Barra de Progresso Fina e Contínua na Borda (quando controles completos estão ocultos) */}

      {!isMiniPlayer && (
        <div
          // Prévia do scrub mora DENTRO deste container: com z-20 fixo,
          // o z-50 do card não vencia a legenda (z-30, irmã) — a fala
          // pintava POR CIMA da prévia. Com prévia visível o container
          // sobe p/ z-40; sem prévia, legenda segue acima dos controles.
          className={`absolute bottom-0 left-0 right-0 ${(hoverTime !== null || isScrubbing) && hasValidDuration && !isEffectiveExternal ? "z-40" : "z-20"} pt-1.5 flex flex-col transition-all duration-300 ${
            controlsVisible && !isLocked ? "opacity-100 translate-y-0 pointer-events-auto" : "opacity-0 translate-y-4 pointer-events-none"
          }`}
          style={{ 
            paddingBottom: "calc(max(1.5rem, var(--pi-safe-bottom)) + var(--pi-overscan, 0px))",
            paddingLeft: "calc(max(0.75rem, var(--pi-safe-left)) + var(--pi-overscan, 0px))",
            paddingRight: "calc(max(0.75rem, var(--pi-safe-right)) + var(--pi-overscan, 0px))"
          }}
          onClick={(e) => {
            e.stopPropagation();
            handleUserActivity();
          }}
        >
        {/* TÍTULO EMBAIXO (mobile, opção 3 do Near): acima da barra de
            progresso, topo só com botões. Mesma condição que esconde o
            título central da SkinTopBar (largura <640px OU altura
            ≤500px — celular em paisagem). O espaçador replica a largura
            do tempo decorrido + gap da timeline, então o título começa
            alinhado com o início da barra. Sem badge de resolução
            (720p etc. removido a pedido do Near); CAM continua, por ser
            aviso de qualidade reduzida. Sem rolagem, uma linha truncada;
            pointer-events-none p/ não roubar toque do scrubber/gestos. */}
        <div className="hidden max-sm:flex [@media(max-height:500px)]:flex items-center gap-2.5 sm:gap-4 px-3 sm:px-6 md:px-8 w-full min-w-0 pointer-events-none mb-0.5">
          {!isEffectiveExternal && <span aria-hidden="true" className="w-[34px] shrink-0" />}
          <span className="text-white text-sm font-semibold tracking-wide drop-shadow truncate min-w-0">
            {bottomTitleText}
          </span>
          <QualityBadge quality={null} isCam={isCam} className="inline-flex shrink-0" />
          {isEffectiveExternal && (
            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 shadow-sm shrink-0">
              Controles Nativos
            </span>
          )}
        </div>

        {/* LINHA DA TIMELINE (SCRUBBER) - apenas para players integrados */}
        {!isEffectiveExternal && (
          <div className="px-3 sm:px-6 md:px-8 w-full flex items-center gap-2.5 sm:gap-4 mb-1 sm:mb-2">
            {/* Tempo Decorrido Atual à Esquerda */}
            <span className="text-white/90 text-[11px] sm:text-xs font-medium tabular-nums select-none shrink-0 drop-shadow min-w-[34px] text-right">
              {formatTime(displayCurrentTime)}
            </span>

            <div
              ref={progressBarRef}
              role="slider"
              aria-disabled={!canControlTransport || undefined}
              tabIndex={controlsVisible && !isLocked && canControlTransport ? 0 : -1}
              aria-label="Progresso do vídeo"
              aria-valuemin={0}
              aria-valuemax={Math.round(duration)}
              aria-valuenow={Math.round(displayCurrentTime)}
              aria-valuetext={`${formatTime(displayCurrentTime)} de ${formatTime(duration)}`}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); handleSeekRelative(-10); }
                else if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); handleSeekRelative(10); }
                else if (e.key === "Home") { e.preventDefault(); handleSeekRelative(-displayCurrentTime); }
                else if (e.key === "End") { e.preventDefault(); handleSeekRelative(Math.max(0, duration - displayCurrentTime - 1)); }
              }}
              onMouseMove={canControlTransport ? handleProgressBarMouseMove : undefined}
              onMouseLeave={() => setHoverTime(null)}
              onMouseDown={canControlTransport ? handleProgressBarMouseDown : undefined}
              onTouchStart={canControlTransport ? handleProgressBarTouchStart : undefined}
              className={`relative flex-1 py-3 -my-3 h-10 flex items-center group touch-none select-none ${canControlTransport ? "cursor-pointer" : "cursor-default opacity-70"}`}
            >
              {/* Pílula de buffering centrada no knob (ponto vermelho) */}
              {!resumeCover && showMediaLoading && !isLocked && (
                <div role="status" aria-label="Carregando"
                  className="absolute -top-11 z-40 -translate-x-1/2 pointer-events-none"
                  style={{ left: `${loadingPillPercent}%` }}>
                  <div className="flex items-center gap-2 px-3 py-2 rounded-full bg-black/80 shadow-2xl border border-white/10 whitespace-nowrap">
                    <Loader2 aria-hidden="true" className="w-4 h-4 text-[#E50914] animate-spin motion-reduce:animate-[spin_2.5s_linear_infinite]" />
                    <span className="text-[11px] font-semibold text-white/90">Carregando…</span>
                  </div>
                </div>
              )}

              {/* Card Flutuante de Prévia da Timeline (Miniatura 16:9 + Timestamp Estilo Netflix & Disney+) */}
              {(hoverTime !== null || isScrubbing) && hasValidDuration && (
                <div
                  className="absolute -top-28 sm:-top-36 -translate-x-1/2 z-50 pointer-events-none flex flex-col items-center animate-in fade-in zoom-in-95 duration-150 origin-bottom"
                  style={{ left: `${clampedPosPercent}%` }}
                >
                  <ScrubPreviewCard thumbnailUrl={scrubPreview.url} timeLabel={formatTime(hoverTime ?? scrubTime)} badgeLabel={scrubPreview.url ? (scrubPreview.isIllustrative ? (isSeries ? "Deste episódio" : "Do filme") : "Frame real") : undefined} isIllustrative={scrubPreview.isIllustrative} />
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
        <div className="w-full flex flex-wrap items-center justify-center gap-x-3 xs:gap-x-4 sm:gap-x-7 md:gap-x-11 gap-y-0 text-white text-xs px-2">
          {/* 1. Velocidade (Apenas em player integrado) */}
          {!isEffectiveExternal && canControlTransport && (
            <button
              onClick={() => setShowSpeedMenu(true)}
              className="flex items-center gap-1 sm:gap-1.5 min-h-[44px] min-w-[44px] justify-center px-2 text-white/90 hover:text-white transition-colors cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded-lg"
              title="Velocidade de reprodução" aria-label="Velocidade de reprodução"
            >
              <Gauge className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
              <span className="font-normal text-[11px] sm:text-xs whitespace-nowrap">
                Velocidade ({playerStatus.playbackRate}x)
              </span>
            </button>
          )}

          {/* 2. Bloquear Tela: movido para o canto superior esquerdo (header) — apenas ícone */}

          {/* 3. Pular Abertura (Apenas para séries em Tela Cheia).
              Sem marcador: genérico +40s como sempre. Dentro de
              intro/recap com marcador, o flutuante abaixo assume e este
              some p/ não duplicar ação/foco; assentado (anti-seek) ele
              volta, já com o rótulo/alvo exato do segmento. */}
          {isFullscreen && isSeries && canControlTransport && !(activeSkipSegment && !autoSkipIntroEnabled && !isLocked && !isMiniPlayer) && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleSkipIntroAction();
              }}
              className="flex items-center gap-1 sm:gap-1.5 min-h-[44px] min-w-[44px] justify-center px-2 text-white/90 hover:text-white transition-colors cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded-lg"
              title={insideSkipSegment
                ? `${skipSegmentLabel(insideSkipSegment.kind)} - Tecla S`
                : `Pular Abertura (+${skipDurationSeconds || 40}s) - Tecla S`}
              aria-label={insideSkipSegment ? skipSegmentLabel(insideSkipSegment.kind) : "Pular Abertura"}
            >
              <FastForward className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] group-hover:text-orange-400 transition-colors shrink-0" />
              <span className="font-normal text-[11px] sm:text-xs whitespace-nowrap">
                {insideSkipSegment ? skipSegmentLabel(insideSkipSegment.kind) : "Pular Abertura"}
              </span>
            </button>
          )}

          {/* 4. Episódios (Apenas para séries em Tela Cheia) */}
          {isFullscreen && isSeries && canControlTransport && (
            <button
              onClick={() => setShowEpisodeDrawer((prev) => !prev)}
              className="flex items-center gap-1 sm:gap-1.5 min-h-[44px] min-w-[44px] justify-center px-2 text-white/90 hover:text-white transition-colors cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded-lg"
              title="Lista de episódios" aria-label="Lista de episódios"
            >
              <Layers className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
              <span className="font-normal text-[11px] sm:text-xs whitespace-nowrap">Episódios</span>
            </button>
          )}

          {/* 5. Áudio + Servidor (Sempre visível: cartão e tela cheia) */}
          <button
            onClick={() => setShowAudioSubtitleModal(true)}
            className="flex items-center gap-1 sm:gap-1.5 min-h-[44px] min-w-[44px] justify-center px-2 text-white/90 hover:text-white transition-colors cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded-lg"
            title="Áudio + Servidor" aria-label="Áudio + Servidor"
          >
            <MessageSquareText className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
            <span className="font-normal text-[11px] sm:text-xs whitespace-nowrap">
              Áudio + Servidor
            </span>
          </button>

          {/* 6. Próximo Episódio (Apenas para séries em Tela Cheia quando houver próximo) */}
          {isFullscreen && isSeries && canControlTransport && Boolean(nextEpisode) && (
            <button
              onClick={handlePlayNext}
              className="flex items-center gap-1 sm:gap-1.5 min-h-[44px] min-w-[44px] justify-center px-2 text-white/90 hover:text-white transition-colors cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded-lg"
              title={nextEpisode?.isNextSeason ? `Próxima Temporada (T${nextEpisode.seasonNumber}:E${nextEpisode.episode_number})` : "Próximo Episódio (Tecla N)"}
            >
              <SkipForward className="w-3.5 h-3.5 sm:w-4 sm:h-4 stroke-[1.7] shrink-0" />
              <span className="font-normal text-[11px] sm:text-xs whitespace-nowrap">
                {nextEpisode?.isNextSeason ? "Próx. Temp." : "Próx. Ep."}
              </span>
            </button>
          )}

          {/* 7. Autoplay do próximo episódio: desktop fica aqui na barra
              inferior; no mobile quem mostra é a fileira superior, ao
              lado do AJUSTAR (classes complementares, sem duplicar). */}
          {renderAutoplayNextToggle("flex max-sm:hidden [@media(max-height:500px)]:hidden")}
        </div>
      </div>
      )}

      <SpeedMenu
        showSpeedMenu={showSpeedMenu}
        setShowSpeedMenu={setShowSpeedMenu}
        isClosing={closingSkinOverlay === "speed"}
        onRequestClose={() => requestCloseSkinOverlay("speed", () => setShowSpeedMenu(false))}
        playerStatus={playerStatus}
        handlePlaybackRate={handlePlaybackRate}
        autoSkipIntro={isSeries && canControlTransport ? autoSkipIntroEnabled : undefined}
        onAutoSkipIntroChange={isSeries && canControlTransport ? handleAutoSkipIntroChange : undefined}
      />

      <EpisodeDrawer
        showEpisodeDrawer={showEpisodeDrawer}
        setShowEpisodeDrawer={setShowEpisodeDrawer}
        isClosing={closingSkinOverlay === "episodes"}
        onRequestClose={() => requestCloseSkinOverlay("episodes", () => setShowEpisodeDrawer(false))}
        availableSeasons={availableSeasons}
        onSeasonEpisodeChange={onSeasonChange ? (s, e) => { if (!canControlTransport) return; setShowEpisodeDrawer(false); flushProgressRef.current(); onSeasonChange(s, e); } : undefined}
        tmdbId={tmdbId}
        season={season}
        episode={episode}
        episodesList={episodesList}
        totalEpisodes={totalEpisodes}
        onEpisodeChange={onEpisodeChange ? (e) => { if (!canControlTransport) return; setShowEpisodeDrawer(false); flushProgressRef.current(); onEpisodeChange(e); } : undefined}
        activeDrawerEpisodeRef={activeDrawerEpisodeRef}
        watchedSeriesId={tmdbId ?? mediaId}
      />

      <AudioSubtitleModal
        showAudioSubtitleModal={showAudioSubtitleModal}
        setShowAudioSubtitleModal={setShowAudioSubtitleModal}
        isClosing={closingSkinOverlay === "audio"}
        onRequestClose={() => requestCloseSkinOverlay("audio", () => setShowAudioSubtitleModal(false))}
        displayAudioServers={displayAudioServers}
        serversLoading={serversLoading}
        activeServerKey={activeServerKey}
        onServerChange={canControlTransport && onServerChange ? (k) => { setShowAudioSubtitleModal(false); flushProgressRef.current(); onServerChange(k); } : undefined}
        selectedServerBtnRef={selectedServerBtnRef}
        selectedSubtitle={selectedSubtitle}
        chooseSubtitle={chooseSubtitle}
        subtitleUrl={subtitleUrl}
        subtitleAlternatives={subtitleAlternatives}
        activeSubtitleIndex={activeSubtitleIndex}
        onSelectSubtitleAlternative={onSelectSubtitleAlternative}
        subtitleStatus={subtitleStatus}
        onRetrySubtitle={onRetrySubtitle}
        vttCues={vttCues}
        vttFetching={vttFetching}
        vttLoadFailed={vttLoadFailed}
        subtitleOffset={subtitleOffset}
        updateSubtitleOffset={updateSubtitleOffset}
        subtitleScaleMode={subtitleScaleMode}
        updateSubtitleScaleMode={updateSubtitleScaleMode}
        subtitleFpsMilli={subtitleAlternatives[activeSubtitleIndex]?.fpsMilli ?? null}
        handleSnapSubtitleToSpeech={handleSnapSubtitleToSpeech}
      />

      {showShortcutsHelp && (
        <div ref={shortcutsHelpRef} role="dialog" aria-modal="true" aria-label="Atalhos de teclado" className="absolute inset-0 z-[70] bg-black/85 flex items-center justify-center p-6 pointer-events-auto" onClick={() => setShowShortcutsHelp(false)}>
          <div className="bg-neutral-950 border border-white/15 rounded-2xl p-6 max-w-md w-full max-h-[85%] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-white font-bold text-base mb-4">Atalhos de teclado</h2>
            <ul className="space-y-2">
              {PLAYER_SHORTCUTS_HELP.map((h) => (
                <li key={h.keys} className="flex justify-between gap-4 text-sm"><span className="text-orange-400 font-bold whitespace-nowrap">{h.keys}</span><span className="text-neutral-300 text-right">{h.label}</span></li>
              ))}
            </ul>
            <button autoFocus onClick={() => setShowShortcutsHelp(false)} className="mt-5 min-h-[44px] w-full rounded-lg bg-orange-500 text-white font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300">Fechar</button>
          </div>
        </div>
      )}

      {/* Pular abertura/recap (modelo Netflix): retângulo de borda
          branca, fundo preto translúcido, caixa alta espaçada; hover/
          foco inverte. Só dentro do segmento real com marcador, some
          fora dele; com auto-skip ligado nem aparece (pula direto).
          Posição dentro da área real do vídeo (skipButtonLayout soma
          a barra preta pillarbox/letterbox + safe-area), nunca sobre
          a parte preta. Não rouba foco; foco TV visível. */}
      {isSeries && canControlTransport && activeSkipSegment && (!autoSkipIntroEnabled || activeSkipSegment.kind === "preview") && !isLocked && !isMiniPlayer && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            handleSkipIntroAction();
          }}
          aria-label={skipSegmentLabel(activeSkipSegment.kind)}
          title={`${skipSegmentLabel(activeSkipSegment.kind)} - Tecla S`}
          className="absolute z-40 pointer-events-auto min-h-[44px] px-6 py-3 rounded-none border-2 border-white bg-black/50 text-white text-[13px] sm:text-sm font-medium uppercase tracking-[0.18em] whitespace-nowrap hover:bg-white hover:text-black focus-visible:bg-white focus-visible:text-black transition-colors cursor-pointer animate-in fade-in slide-in-from-bottom-2 duration-200 motion-reduce:animate-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black"
          style={{
            right: progressBarInsets ? `${alignedSkipInsets.rightPx}px` : `calc(${alignedSkipInsets.rightPx}px + env(safe-area-inset-right, 0px))`,
            bottom: progressBarInsets ? `${alignedSkipInsets.bottomPx}px` : `calc(${alignedSkipInsets.bottomPx}px + env(safe-area-inset-bottom, 0px))`,
          }}
        >
          {skipSegmentLabel(activeSkipSegment.kind)}
        </button>
      )}

      <NextEpisodePrompt
        showNextEpisodePrompt={canControlTransport && showNextEpisodePrompt && !nextEpisodePromptSuppressed && !(isSeries && autoplayNextEnabled)}
        isSeries={isSeries}
        isMovieContinuation={isMovieContinuation}
        nextEpisode={nextEpisode}
        nextMovieInfo={nextMovieInfo}
        backdropUrl={backdropUrl}
        posterUrl={posterUrl}
        handleDismissNextPrompt={handleDismissNextPrompt}
        handlePlayNext={handlePlayNext}
      />
    </div>
  );
};

