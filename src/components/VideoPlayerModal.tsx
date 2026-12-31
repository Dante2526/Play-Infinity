import { preparePlaybackStartup, createStartupMediaClock, startupMediaLimit, startupNoMetadataLimit, isSoleProvenFamily, shouldReloadMixdropFrame, nextStartupKey, provenSourceRetryKey, shouldSkipInconclusiveTailToProvenRetry, isPlaybackStartedStatus, type CatalogueHint } from "../services/playbackStartup";
import { triggerBysePrewarm } from "../services/bysePrewarm";
import { buildRenewalUrl, buildResumeTelemetry, decideResumeWatchdog, isLongPause, resumeDeadlineMs, resumeProfileFor, shouldRenewWhilePaused, renewalResponseProvesSource, type ResumeOutcome } from "../services/resumeAfterPause";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { scrollWithinContainer } from "../utils/scrollWithinContainer";
import { isSmartTvUserAgent } from "../utils/smartTvKeys";
import { exitNativeFullscreen, hasNativeFullscreenSupport, isNativeFullscreenActive, requestNativeFullscreen } from "../utils/fullscreen";
import { prewarmProviderForServerKey, triggerNextEpisodePrewarm } from "../services/nextEpisodePrewarm";
import { buildTransitionTelemetry, canConsumePrepared, decideNextEpisodePreload, remainingSeconds, shouldAttemptPrepare, PREPARE_RENEW_MS, resolveTransitionResumeSeconds, shouldDiscardPrepared, shouldStartCountdown, nextSeekBackStreak, isSeekBackConfirmed, shouldFreezeCountdown, countdownSecondsForRemaining, shouldRearmDismissedCountdown, isInCredits, decideNextEpisodeInteraction, shouldAcceptEnded, shouldResendAdvanceAutoplayPlay, transitionCoverLabel, COUNTDOWN_LEAD_SECONDS, TRANSITION_TELEMETRY_EVENT, type PreparedNextStartup, type TransitionOutcome, type TransitionTrigger } from "../services/nextEpisodeTransition";
import { fetchEpisodeSegments, readEpisodeSegmentsCache, type SkippableSegment } from "../services/creditsMarker";
import { mergeSkipSegments, providerIntroSegment } from "../services/introSkip";
import { mapSourceEpisodeToTmdb } from "../utils/tmdbSourceSeasonMapping";
import { getSavedEpisodeResume, getItemPlayback, markExplicitRestartIntent, savePlaybackProgress, clearRemovedTitleSuppression } from "../services/playbackHistory";
import {
  classifyPendingSeekTick,
  coldResumePosition,
  hasLandedNearExpected,
  isCompletedPosition,
  isFiniteSec,
  isPendingSeekExpired,
  isStaleIdentityTick,
  nextPendingSeek,
  resolveResumeTarget,
  shouldBlockRegressiveSave,
  type PendingSeek,
} from "../hooks/playerProgressGuards";
import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import {
  X, Play, AlertCircle, RefreshCw, ExternalLink,
  Check, Sparkles, Radio, ShieldCheck,
  ChevronDown, Minimize2, PictureInPicture2
} from "lucide-react";
import { NetflixPlayerSkin, NextMovieInfo } from "./NetflixPlayerSkin";
import { ModalMiniHeader } from "./player/ModalMiniHeader";
import { ModalHeader } from "./player/ModalHeader";
import { ModalSeasonEpisodePicker } from "./player/ModalSeasonEpisodePicker";
import { ModalNotices } from "./player/ModalNotices";
import { ModalLoadingOverlay } from "./player/ModalLoadingOverlay";
import { CoverBackdrop } from "./player/CoverBackdrop";
import { WatchPartyPanel, WatchPartyTopButton, useWatchPartyPanelUi } from "./player/WatchPartyPanel";
import { useWatchParty } from "../hooks/useWatchParty";
import { canFollowServer, extrapolatedPosition } from "../services/watchPartyLogic";
export type { NextMovieInfo } from "./NetflixPlayerSkin";
import { CastModal } from "./CastModal";
import { checkIsCam, getCamEvidence, effectiveQualityForItem, subscribeCamEvidence, getCamEvidenceVersion } from "../utils/mediaUtils";
import { CamQualityNotice } from "./CamQualityNotice";
import { detectConnectionQuality } from "../services/networkQuality";
import { isExternalIframePlayer, preferredPlaybackServer, preferredServerStorageKey, normalizeVisibleServerKey, filterServersWithContent, selectorEvidenceProbeKeys, resolveVerifiedHints, mergeServerHintsPreservingWarm, demoteDeniedWarmHints, serverContentEvidence, extractSrcFromInput, parseMediaFromUrl } from "../utils/playerIntegration";
import { isSaimoServerKey, isAnidigitalServerKey, isSkinSupportedServerKey, urlAlreadyCarriesResumeTime, isBlockedByAdmin, isSuperflixUrl } from "../utils/playerServerKeys";
export { isSuperflixUrl } from "../utils/playerServerKeys";
import { fetchBlockedServers } from "../services/serverBlocksClient";
import { useNextMovieInfo } from "../hooks/useNextMovieInfo";
import { useProviderFileIds } from "../hooks/useProviderFileIds";
import { useSubtitleLookup, prefetchSubtitleLookup, clearSubtitlePrefetch } from "../hooks/useSubtitleLookup";
import { decideNextEpisodePrefetch, audioFromPriority, prefetchTransitionImage, clearTransitionImagePrefetch } from "../services/nextEpisodePrefetch";
import { serverProvidesOwnSubtitle, subtitleRestoreKey } from "../utils/subtitleSync";
import { useSeasonEpisodes } from "../hooks/useSeasonEpisodes";
import { useEpisodeNavigation } from "../hooks/useEpisodeNavigation";
import { buildPlayerServers, withSaimoSessionParam, type PlayerServerItem } from "../services/playerServers";
import { isCurrentPlayerMessageSource, waitForPlayerLookup } from "../utils/playerFrameMessages";
import { loadPlayerPrefs, updatePlayerPrefs, normalizePlaybackRate, resolveReconnectServerKey, createSlowConnectionState, observeSlowConnection, tickSlowConnection, introSkipSeconds, nextEpisodeTarget, AUTOPLAY_COUNTDOWN_SECONDS, type PlayerPrefs, type IntroMarker } from "../utils/playerPrefs";
import { getOfflineEpisodeIndex, markDownloadIncompatible } from "../services/downloadService";
import { animateFlipFrom, animatePlayerEntrance, animatePlayerExit, PLAYER_EXPAND_DURATION_MS, PLAYER_EXIT_DURATION_MS, prefersReducedMotion, type FlipRect } from "../utils/playerExpandAnimation";
import {
  markEpisodeWatched
} from "../services/watchedEpisodes";
import { isServerBlacklisted } from "../data/serverBlacklist";
import { getDetails, resolveCardIdentity, searchMulti, TMDBDetails, Season } from "../services/tmdb";
import { createMixdropSourceRouting } from "../services/mixdropSourceRouting";
import { buildMixdropStreamUrl } from "../services/encontreiCatalog";
import { getAvailableSeasonsState } from "../services/episodeAvailability";
import { rankPlaybackServers, playbackHealthState, isPlaybackHealthExpired, ServerHealthMap } from "../services/playbackHealth";
import { createPlayTelemetrySession, sendPlayTelemetry, sendTransitionTelemetry } from "../services/playTelemetry";
import { autoplayGestureConfirmMs, CLIENT_LOOKUP_DEADLINE_MS, GESTURE_PLAY_GRACE_MS, createDeadlineSignal, createReloadBudget, decideSameServerReload, isAutoplayBlockedMessage, isAutoplayBlockedStatus, isIntentionalPausedReady, noteSustainedPlayback, shouldHoldStartupWatchdog, isSkinStallReason, STARTUP_WATCHDOG_REARM_MS, STARTUP_WATCHDOG_RETURN_GRACE_MS } from "../services/playbackRecovery";
import type { EpisodeAvailabilityInfo } from "../services/episodeAvailability";
import { PROFILE_SWITCHED_EVENT, PROFILES_STORAGE_KEY, PROFILES_UPDATED_EVENT, extractTmdbCertification, isAllowedForKids, readActiveProfileId, readActiveProfileKind } from "../services/profileScope";
import { Capacitor } from '@capacitor/core';
import { PiP, getPipOwner, reportPlaying, clearPlayingSource } from '../utils/pipPlugin';
import { decidePipRestore, registerBackInterceptor, setPlayerShellState, shouldHandlePipEvent } from '../utils/playerShellState';
import { StatusBar } from '../utils/statusBar';
import { ScreenOrientation } from '@capacitor/screen-orientation';
import { Chromecast } from '@caprockapps/capacitor-chromecast';

interface VideoPlayerModalProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  defaultUrl?: string;
  mediaType?: 'movie' | 'series';
  tmdbId?: number;
  imdbId?: string;
  initialSeason?: number;
  initialEpisode?: number;
  quality?: string;
  isCam?: boolean;
  isAnime?: boolean;
  initialTime?: number;
  autoFullscreen?: boolean;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  initialServerKey?: string;
  /** Watch party: código da sala vindo do link ?party= (opcional;
   *  ausente = player solo, comportamento histórico). */
  initialPartyCode?: string;
  /** Offline→online dentro do player: lease novo revogado/barrado
   *  volta p/ o App (overlay de telas + takeover com retry). */
  onLeaseRevoked?: (active: any[], reason: any) => void;
  onLeaseBlocked?: (active: any[], reason: any, retry: () => Promise<void>) => void;
  onPlayMovie?: (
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
    serverKey?: string
  ) => void;
}

export function VideoPlayerModal({
  isOpen,
  onClose,
  title,
  defaultUrl,
  mediaType,
  tmdbId,
  imdbId,
  initialSeason = 1,
  initialEpisode = 1,
  quality,
  isCam,
  isAnime,
  initialTime,
  autoFullscreen = false,
  imageUrl,
  backdropUrl,
  posterUrl,
  initialServerKey,
  initialPartyCode,
  onPlayMovie,
  onLeaseRevoked,
  onLeaseBlocked,
}: VideoPlayerModalProps) {
  // Evidência manda: digital/streaming lançado apaga CAM velho vindo
  // de card/cache/histórico; sem evidência, fonte explícita conta e a
  // verificação TMDB roda em background (checkIsCam com contexto).
  React.useSyncExternalStore(subscribeCamEvidence, getCamEvidenceVersion, getCamEvidenceVersion);
  const camEvidence = getCamEvidence(mediaType === 'series' ? 'tv' : 'movie', tmdbId);
  const isCamMovie = camEvidence === 'normal'
    ? false
    : camEvidence === 'cam' || isCam || checkIsCam(title, quality, { id: tmdbId, tmdbId, type: mediaType });
  const effectiveQuality = effectiveQualityForItem({ id: tmdbId, tmdbId, type: mediaType, title, quality });
  const [showCastModal, setShowCastModal] = useState(false);
  const [seriesDetails, setSeriesDetails] = useState<TMDBDetails | null>(null);
  const isAnimeMedia = Boolean(
    isAnime ||
    (seriesDetails &&
      seriesDetails.genres?.some((g: any) => g.id === 16 || String(g.name || "").toLowerCase().includes("anima")) &&
      ((seriesDetails as any).origin_country?.includes("JP") || (seriesDetails as any).original_language === "ja")) ||
    (title && /anime|tokyo revengers|black clover|chainsaw man|spy x family|my hero academia|boku no hero|dandadan|kaiju|frieren|blue lock|haikyuu|fairy tail|fire force|dr\.? stone|sakamoto|wind breaker|mashle|vinland|overlord|sword art|fullmetal|mob psycho|gachiakuta|naruto|dragon ball|one piece|bleach|attack on titan|jujutsu|demon slayer|death note|boruto|hunter x hunter|solo leveling|re:zero|re zero/i.test(title))
  );
  const [urlInput, setUrlInput] = useState(
    defaultUrl || ""
  );
  const [activeIframeUrl, setActiveIframeUrl] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isInIframe] = useState(() => {
    try { return window.self !== window.top; } catch (e) { return true; }
  });
  const [extractedSource, setExtractedSource] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Series Season & Episode State
  const [season, setSeason] = useState<number>(initialSeason);
  const [episode, setEpisode] = useState<number>(initialEpisode);

  // === Auto-correção de identidade (filme marcado como série) ===
  // Precisam ser declarados AQUI, antes dos memos de MixDrop: esses memos já
  // precisam saber se o conteúdo foi resolvido como filme (e o id correto) para
  // montar a chave (movie:{id}) certa do lookup HD.
  const [resolvedAsMovie, setResolvedAsMovie] = useState(false);
  const [correctedMovieId, setCorrectedMovieId] = useState<number | null>(null);

  const effectiveMovieId = useMemo(
    () => (resolvedAsMovie && correctedMovieId ? correctedMovieId : tmdbId || null),
    [resolvedAsMovie, correctedMovieId, tmdbId]
  );

  // Lookups de fileId MixDrop/StreamTape por episódio (hook extraído na Fase 2)
  const { mixdropFileIdsRef, streamtapeFileIdsRef, mixdropFileId, streamtapeFileId, lookupMixdropFileId } =
    useProviderFileIds({ isOpen, tmdbId, mediaType, season, episode, effectiveMovieId, resolvedAsMovie, title });

  // Info de disponibilidade de episódios (verifiedFromCatalog === true => resposta
  // definitiva do catálogo local; false => sondagem de rede, não ocultar eps do TMDB)
  const [episodeAvailabilityInfo, setEpisodeAvailabilityInfo] = useState<EpisodeAvailabilityInfo | null>(null);
  const [isCheckingEpisodes, setIsCheckingEpisodes] = useState<boolean>(false);
  const startupClockRef=useRef(createStartupMediaClock());
  const watchdogClockRef=useRef(createStartupMediaClock());
  const noMetaClockRef=useRef(createStartupMediaClock());
  const startupExpandedRef=useRef(false);
  const startupControllerRef=useRef<AbortController|null>(null);
  const startupPlanRef=useRef<{identity:string;candidates:string[];urls:Record<string,string>;hints?:Record<string,CatalogueHint>;preferred?:string}|null>(null);
  const [selectedServerKey, setSelectedServerKey] = useState<string>(initialServerKey || "srv_byse");

  const isExternalPlayer = useMemo(
    () => isExternalIframePlayer(activeIframeUrl, urlInput),
    [activeIframeUrl, urlInput],
  );
  const [blockedAdsCount, setBlockedAdsCount] = useState<number>(0);
  const [antiAdShield, setAntiAdShield] = useState<boolean>(true);
  const [autoNextNotice, setAutoNextNotice] = useState<{ nextEp: number } | null>(null);
  // === Frente C: prefs persistentes + offline/loading/autoplay ===
  const [playerPrefs, setPlayerPrefs] = useState<PlayerPrefs>(() => loadPlayerPrefs());
  const playerPrefsRef = useRef(playerPrefs);
  const updatePrefs = useCallback((patch: Partial<PlayerPrefs>) => {
    const next = updatePlayerPrefs(patch);
    playerPrefsRef.current = next;
    setPlayerPrefs(next);
    return next;
  }, []);
  const [isOffline, setIsOffline] = useState<boolean>(() => typeof navigator !== "undefined" && !navigator.onLine);
  const [reconnectedNotice, setReconnectedNotice] = useState(false);
  const [slowConnection, setSlowConnection] = useState(false);
  const slowConnectionRef = useRef(false);
  const setSlow = useCallback((v: boolean) => { if (slowConnectionRef.current !== v) { slowConnectionRef.current = v; setSlowConnection(v); } }, []);
  const [autoplayCountdown, setAutoplayCountdown] = useState<{ season: number; episode: number; isNextSeason: boolean; secondsLeft: number; identity: string; playbackRate?: number } | null>(null);
  const [showEndScreen, setShowEndScreen] = useState(false);
  const autoplayCountdownRef = useRef<typeof autoplayCountdown>(null);
  autoplayCountdownRef.current = autoplayCountdown;
  // Transição de próximo episódio: cobertura "A seguir", plano preparado
  // (probe/ticket quentes antes do swap), marcador de créditos opcional e
  // telemetria por buckets. Refs p/ o handler de postMessage (deps enxutas)
  // enxergar sempre o estado atual sem recriar o listener.
  const [transitionCover, setTransitionCover] = useState<{ season: number; episode: number; prepared: boolean } | null>(null);
  const transitionRef = useRef<{ season: number; episode: number; startedAt: number; prepared: boolean; trigger: TransitionTrigger; markerUsed: boolean } | null>(null);
  const nextTransitionTriggerRef = useRef<TransitionTrigger>("manual");
  const preparedNextRef = useRef<PreparedNextStartup | null>(null);
  // Garantia de autoplay do avanço: episódio-alvo que TEM que tocar
  // sozinho (countdown/ended/comando explícito de próximo ou troca com
  // o anterior tocando). Tick pausado-pronto pré-confirmação reenvia
  // PLAY (shouldResendAdvanceAutoplayPlay) — o PLAY único do tick de
  // metadados se perdia quando o autoplay do wrapper morria depois
  // dele (StreamTape recorrente, relato 2026-12-27).
  const advanceAutoplayRef = useRef<{ season: number; episode: number; attempts: number; lastSentAtMs: number } | null>(null);
  // Pré-busca (legenda/foto) amarrada ao plano: identidade+servidor
  // preferido+foto. Descartar o plano (troca manual de servidor, seek
  // p/ longe, fechar) descarta a pré-busca junto.
  const nextPrefetchRef = useRef<{ identity: string; tmdbId: number; season: number; episode: number; imageUrl: string } | null>(null);
  const discardNextPrefetch = () => {
    const pre = nextPrefetchRef.current;
    if (!pre) return;
    nextPrefetchRef.current = null;
    clearSubtitlePrefetch(pre.tmdbId, pre.season, pre.episode);
    clearTransitionImagePrefetch(pre.imageUrl);
  };
  const prepareNextInFlightRef = useRef<{ key: string; controller: AbortController } | null>(null);
  const nearEndWarmKeyRef = useRef<string>("");
  // Última tentativa de prepare (alvo+servidor, quando): cooldown de
  // renovação/retry sem martelar — ver shouldAttemptPrepare.
  const nearEndPrepareAttemptRef = useRef<{ key: string; at: number }>({ key: "", at: 0 });
  const countdownDismissedForRef = useRef<string>("");
  // Card único anti-piscada: latch do episódio em que o countdown assumiu
  // (ou foi cancelado/dispensado) — suprime o card da skin de forma
  // estável, sem depender do tick; countdown congela na pausa em vez de
  // sumir e reiniciar em 10s alternando com o card da skin.
  const [nextCardLatchKey, setNextCardLatchKey] = useState<string>("");
  const [countdownFrozen, setCountdownFrozen] = useState(false);
  const countdownFrozenRef = useRef(false);
  const seekBackStreakRef = useRef(0);
  // Remaining do tick anterior (por identidade): seek p/ trás só se
  // prova por SALTO de remaining — remaining grande em créditos
  // longos é o countdown legítimo, não seek (ver nextSeekBackStreak).
  const prevRemainingRef = useRef<{ key: string; remaining: number } | null>(null);
  // Dedupe de `ended` por episódio+epoch: duplicado não pula o
  // countdown nem avança de novo; seek p/ trás recente invalida o
  // ended tardio do ponto antigo (não avança nem marca assistido).
  const handledEndedKeyRef = useRef<string>("");
  // Watch party: papel atual p/ handlers definidos antes do hook
  // (guest não avança sozinho) + última velocidade reportada pelo
  // player p/ publicar/seguir a do anfitrião.
  const watchPartyRoleRef = useRef<string | null>(null);
  // Host pausado (guest): pausa intencional da sala — fonte nova do
  // convidado não autoplaya, não vira capa de gesto nem fallback.
  const watchPartyHostPausedRef = useRef<boolean>(false);
  const kidsSwitchNoticeForRef = useRef<string>("");
  // Sequência da verificação kids da sala: só a troca mais recente
  // pode aplicar — resposta tardia de título anterior não sobrescreve.
  const kidsSwitchSeqRef = useRef(0);
  const lastPlaybackRateRef = useRef(1);
  const lastBufferingRef = useRef(false);
  const lastSeekBackRef = useRef<{ at: number; remainingSec: number } | null>(null);
  const setCountdownFrozenStable = (v: boolean) => {
    if (countdownFrozenRef.current !== v) { countdownFrozenRef.current = v; setCountdownFrozen(v); }
  };
  const creditsMarkerRef = useRef<{ key: string; startSec: number | null; requested: boolean }>({ key: "", startSec: null, requested: false });
  // Espelho em state só p/ a skin antecipar o card no marcador.
  const [creditsStartSec, setCreditsStartSec] = useState<number | null>(null);
  // Segmentos intro/recap do consenso multi-fonte (TheIntroDB/IntroDB/
  // SkipDB) + introMarker do provedor como reserva.
  const [markerSkipSegments, setMarkerSkipSegments] = useState<SkippableSegment[]>([]);
  const [providerIntro, setProviderIntro] = useState<SkippableSegment | null>(null);
  const effectiveSkipSegments = useMemo(
    () => mergeSkipSegments(markerSkipSegments, providerIntro),
    [markerSkipSegments, providerIntro],
  );
  const maybeNearEndRef = useRef<(currentTime: number, duration: number, isPaused: boolean | undefined, isBuffering?: boolean, playbackRate?: number) => void>(() => {});
  const finishTransitionRef = useRef<(outcome: TransitionOutcome) => void>(() => {});
  const episodeNavHandlersRef = useRef<{ handleEpisodeChange: (n: number) => Promise<void>; handleSeasonChange: (n: number, ep?: number) => Promise<void> } | null>(null);
  const prepareNextEpisodeRef = useRef<(target: { season: number; episode: number }) => void>(() => {});
  const nextEpisodeNavTargetRef = useRef<() => { season: number; episode: number; isNextSeason: boolean } | null>(() => null);
  const lastNearEndTickRef = useRef(0);
  const prefsAppliedForRef = useRef<string>("");
  const prefsAppliedAtRef = useRef(0);
  const lastAdvanceRef = useRef<{ time: number; at: number; playing: boolean }>({ time: 0, at: Date.now(), playing: false });
  const slowTrackerRef = useRef(createSlowConnectionState(Date.now()));
  const introMarkerRef = useRef<IntroMarker | null>(null);
  const episodeNavRef = useRef<{ episodeNumbers: number[]; availableSeasons: number[]; episodeListConfirmed?: boolean }>({ episodeNumbers: [], availableSeasons: [] });
  // Lista de server_keys bloqueados para o tmdbId atual (vindos do painel admin)
  const [blockedServerKeys, setBlockedServerKeys] = useState<Set<string>>(new Set());
  // Controle do overlay anti-flash: permanece preto até a skin estética estar pronta
  const [playerSkinReady, setPlayerSkinReady] = useState<boolean>(false);
  // Ref para confirmar que o vídeo realmente iniciou a reprodução (usado pelo watchdog e seek)
  const playbackConfirmedRef = useRef<boolean>(false);
  // Autoplay bloqueado (TV/Safari): fonte pronta e pausada aguardando
  // gesto. Não é falha do servidor — capa ganha botão de play e o
  // watchdog de startup segura em vez de punir com fallback.
  const [awaitingGesture, setAwaitingGestureState] = useState<boolean>(false);
  const awaitingGestureRef = useRef<boolean>(false);
  const setAwaitingGesture = useCallback((v: boolean) => {
    awaitingGestureRef.current = v;
    setAwaitingGestureState(v);
  }, []);
  // Pausa intencional confirmada pronta (metadados + paused, ex.:
  // troca manual de servidor com vídeo pausado): libera skin/iframe/
  // loading sem fingir playbackConfirmed. Persiste após o PLAY (só
  // some na confirmação de reprodução/troca/erro) p/ a capa não
  // voltar enquanto o play assenta.
  const [pausedReady, setPausedReadyState] = useState<boolean>(false);
  const pausedReadyRef = useRef<boolean>(false);
  const setPausedReady = useCallback((v: boolean) => {
    pausedReadyRef.current = v;
    setPausedReadyState(v);
  }, []);
  const autoplayCandidateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoplayCandidateLastMatchRef = useRef<number>(0);
  // Perfil dono desta sessão de reprodução, capturado na abertura:
  // saves/assistido vão p/ ele mesmo se o perfil ativo trocar no meio
  // (mini-player + troca rápida), e a troca fecha o player (abaixo).
  const sessionProfileIdRef = useRef<string>(readActiveProfileId());
  // Tipo do perfil da sessão: virar criança no meio (mesmo id, edição
  // local ou remota) aperta a restrição sobre um título já tocando.
  const sessionProfileKindRef = useRef<"adult" | "kids">(readActiveProfileKind());
  useEffect(() => {
    if (isOpen) {
      sessionProfileIdRef.current = readActiveProfileId();
      sessionProfileKindRef.current = readActiveProfileKind();
    }
  }, [isOpen]);
  const gestureGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearAutoplayCandidate = useCallback(() => {
    if (autoplayCandidateTimerRef.current) clearTimeout(autoplayCandidateTimerRef.current);
    autoplayCandidateTimerRef.current = null;
  }, []);
  // Orçamento de reload do mesmo servidor por janela: tocar ~1s e morrer
  // não zera mais o retry para sempre (ver playbackRecovery.ts).
  const reloadBudgetRef = useRef(createReloadBudget());
  const playbackConfirmedAtRef = useRef<number>(0);
  // Telemetria agregada do Byte (saúde do cliente): só sucesso/falha +
  // servidor + faixa de tempo até tocar. A identidade abaixo é chave
  // LOCAL de dedupe em memória — nunca é enviada nem gravada.
  const playTelemetryRef = useRef(createPlayTelemetrySession(sendPlayTelemetry));
  useEffect(() => {
    if (isOpen && activeIframeUrl) {
      playTelemetryRef.current.noteAttempt(
        `${effectiveMovieId || tmdbId || "local"}:${season}:${episode}`,
        selectedServerKey
      );
    }
  }, [isOpen, activeIframeUrl, selectedServerKey, effectiveMovieId, tmdbId, season, episode]);
  useEffect(() => {
    if (error) playTelemetryRef.current.noteTerminalFailure();
  }, [error]);
  // Stall sustentado provado (mesmo sinal do aviso "conexão lenta"):
  // telemetria agregada por servidor, sem título/usuário.
  useEffect(() => {
    if (slowConnection && isOpen) {
      playTelemetryRef.current.noteStall(selectedServerKey);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slowConnection, isOpen, selectedServerKey]);
  useEffect(() => {
    if (!isOpen) playTelemetryRef.current.noteClosed();
  }, [isOpen]);
  const metadataStartedRef = useRef(false);
  // Wrapper renovando a fonte por dentro (status renewing do BYSE):
  // janela limitada (status fresco + teto de 65s por episódio de
  // renovação) em que o watchdog de startup segura em vez de matar o
  // frame no meio do resolve fresco — ver shouldHoldStartupWatchdog.
  const renewingUntilRef = useRef(0);
  const renewingSinceRef = useRef(0);
  // Graça única MSE→nativo por frame: o wrapper MP4 (StreamTape/
  // MixDrop) avisa que desistiu do MSE e o <video> nativo acabou de
  // nascer — sem graça, o watchdog sem-metadados (8s) descartava o
  // frame no mesmo instante em que o nativo começava a carregar.
  const mseNativeGraceFrameRef = useRef("");
  // Prazo próprio da graça: NÃO reutiliza renewingUntil/renewingSince
  // (contrato do BYSE). Status sem renewing de StreamTape/MixDrop não
  // pode apagar a graça, e renewing velho de outro frame não a estica.
  const mseNativeGraceUntilRef = useRef(0);
  // Rearm registrado pelo efeito do watchdog do frame atual: se um
  // timer já venceu segurando por gesto/pausa (hold sem rearm) ANTES
  // do diagnóstico MSE→nativo limpar esse estado, ninguém rechecava
  // no fim da graça e o nativo morto pendurava pra sempre. O handler
  // do diagnóstico chama isto ao conceder a graça.
  const mseNativeGraceRearmRef = useRef<((graceFrameKey: string) => void) | null>(null);
  // PLAY que encerra pausa intencional pré-confirmação: o watchdog
  // estacionado rearma em poll e não pode cair em fallback no mesmo
  // tick do play — a fonte ganha a mesma graça de 4,5s do nativo.
  const intentionalPauseClearedAtRef = useRef(0);
  // Prazo da graça do gesto (fireGestureGrace, 8s): o watchdog segura
  // até ele vencer — a graça pós-pausa de 4,5s sozinha vencia antes e
  // o poll de rearm descartava a fonte no meio da prova do gesto.
  const gestureGraceUntilRef = useRef(0);
  // Dono da graça do gesto (url:epoch do frame onde o gesto nasceu):
  // timer/prazo de frame morto não vazam pro novo — a troca de frame
  // cancela o timer (não só zera o prazo) e return terminal só zera
  // o prazo se ainda for o dono (não apaga graça de gesto novo).
  const gestureGraceFrameRef = useRef("");
  useEffect(() => () => {
    if (gestureGraceTimerRef.current) clearTimeout(gestureGraceTimerRef.current);
    gestureGraceTimerRef.current = null;
    gestureGraceUntilRef.current = 0;
    gestureGraceFrameRef.current = "";
  }, []);
  // Fallback de startup 1x por frame (url:epoch): graça do gesto e
  // watchdog (main/fast, graça de retorno offline/oculto) vencem
  // praticamente juntos — sem guarda compartilhada os dois chamavam
  // silentFallback e queimavam dois servidores da cascata pelo
  // mesmo frame morto. Chavear só pelo epoch bloqueava frame novo
  // com epoch igual (reabertura, troca de URL sem bump, epoch 0
  // inicial): a chave inclui a URL e os resets de frame/sessão
  // zeram a guarda — frame/sessão novos liberam de novo.
  const startupFallbackFiredFrameRef = useRef("");
  const healthPlaybackStartedRef = useRef(false);
  const serverSelectionEpochRef = useRef(0);
  const mixdropRoutingRef = useRef(createMixdropSourceRouting());
  const mixdropRoutingIdentity = `${mediaType === 'series' && !resolvedAsMovie ? 'tv' : 'movie'}:${effectiveMovieId || tmdbId || imdbId || title}:${season}:${episode}`;
  mixdropRoutingRef.current.ensure(mixdropRoutingIdentity);
  const healthRef = useRef<{ identity: string; servers: ServerHealthMap }>({ identity: '', servers: {} });
  const [serverHealth, setServerHealth] = useState<{ identity: string; servers: ServerHealthMap }>({ identity: '', servers: {} });
  // Hints de catálogo do startup em state (o startupPlanRef não dispara
  // render): alimentam o seletor "só servidores com conteúdo". Guardados
  // com a identity e só usados quando ela é a atual — troca de episódio
  // não vaza evidência do anterior.
  const [startupHints, setStartupHints] = useState<{ identity: string; hints: Record<string, CatalogueHint> }>({ identity: '', hints: {} });
  // Espelho em ref: a cascata de fallback lê os hints verificados mesmo
  // depois de a troca manual zerar o startupPlanRef (Bug #13).
  const startupHintsRef = useRef(startupHints);
  startupHintsRef.current = startupHints;
  // Identity cuja verificação de conteúdo (prepareStartup) já concluiu.
  // Enquanto a identity atual não está verificada, o seletor de servidores
  // mostra skeleton — nunca a lista completa nem por instantes (pedido do
  // dono). Conclusão sem evidência também marca: libera a lista histórica,
  // sem skeleton eterno. Cancelamento/troca de episódio não marca a antiga.
  const [startupVerifiedIdentity, setStartupVerifiedIdentity] = useState<string>('');
  const startupVerifiedIdentityRef = useRef('');
  startupVerifiedIdentityRef.current = startupVerifiedIdentity;
  // Último servidor que CONFIRMOU reprodução neste conteúdo (+posição):
  // troca manual que falha volta p/ ele antes da ordem genérica.
  const lastConfirmedServerRef = useRef<{ identity: string; key: string; positionSec: number; at: number } | null>(null);
  // Troca manual em voo a partir de fonte confirmada: se a nova falhar
  // antes de confirmar, o fallback prioriza o retorno a ela (1x).
  const manualSwitchReturnRef = useRef<{ identity: string; fromKey: string; toKey: string; positionSec: number; at: number } | null>(null);
  // Preferência manual EXPLÍCITA aguardando confirmação de reprodução:
  // só persiste quando a fonte escolhida toca de verdade. Automática
  // nunca vira preferência; manual que falha não fica salva.
  const pendingManualPreferenceRef = useRef<{ identity: string; key: string } | null>(null);
  // Pausa capturada antes da troca manual: reaplicada na fonte nova
  // até tick pausado confirmar (pendingPause da skin expirava na troca).
  const pendingManualPauseRef = useRef<{ identity: string; serverKey: string; requestedAtMs: number; lastSentAtMs: number } | null>(null);
  // Outras pausas intencionais pré-confirmação: PAUSE da skin durante
  // o loading, troca de episódio pausado (identity null = alvo ainda
  // resolvendo, com expiração) e o registro que sustenta o
  // pausedReady depois que o pendingManualPause é consumido.
  const intentionalPauseRef = useRef<{ identity: string | null; serverKey: string | null; requestedAtMs: number; expiresAtMs: number | null } | null>(null);
  const lastIntentionalPauseSentAtRef = useRef<number>(0);
  const errorRef = useRef<string | null>(null);
  errorRef.current = error;
  // Controle de visibilidade do iframe: oculta o iframe nativo (com botões feios/gigantes) até o vídeo começar a rodar
  const [iframeVisible, setIframeVisible] = useState<boolean>(false);
  // Frame atual declarou morte (WATCHPLAY_ERROR interno): safety timers de
  // revelação (4s/4.5s) nunca devem expor um frame morto — a falha é tratada
  // pelo fallback silencioso e o usuário permanece no spinner de carregamento.
  const frameFatalRef = useRef<boolean>(false);
  // URL commitada do iframe atual (sincronizada por effect). Distingue o frame
  // recém-montado (playerFrameUrl do erro === URL commitada) do iframe antigo
  // em descarte (playerFrameUrl diverge) dentro da janela de transição.
  const activeIframeUrlRef = useRef<string | null>(null);
  // Controle de Picture-in-Picture nativo do Android
  const [isNativePiP, setIsNativePiP] = useState<boolean>(false);
  const wasExpandedBeforePiPRef = useRef<boolean>(false);
  const wasMiniBeforePiPRef = useRef<boolean>(false);
  // Marca o timestamp da última troca de mídia/episódio para descartar mensagens residuais
  const transitionEpochRef = useRef<number>(0);
  // Epoch também em state: bump com a MESMA URL (reload da mesma
  // fonte) precisa recriar watchdog e resetar as graças do frame —
  // só no ref, o efeito chaveado por activeIframeUrl sofria bailout
  // (URL igual) e graça/renewing do frame anterior vazavam pro novo,
  // com frameClockKey novo que o watchdog velho nem conhecia.
  const [frameEpoch, setFrameEpoch] = useState(0);
  const bumpTransitionEpoch = useCallback(() => {
    // Monotônico: dois bumps no mesmo milissegundo não colidem no
    // mesmo epoch (frameClockKey idêntico = graça do frame velho).
    const next = Math.max(Date.now(), transitionEpochRef.current + 1);
    transitionEpochRef.current = next;
    setFrameEpoch(next);
    return next;
  }, []);

  // Configuração do Salto de Abertura Manual (Tecla S ou Botão)
  const [skipDurationSeconds, setSkipDurationSeconds] = useState<number>(() => {
    try {
      localStorage.removeItem("playinfinity_autoskip_intro");
      const saved = parseInt(localStorage.getItem("playinfinity_skip_duration") || "40", 10);
      if (!saved || saved === 35) return 40;
      return saved;
    } catch {
      return 40;
    }
  });
  const [isIntroActive, setIsIntroActive] = useState<boolean>(false);
  const [skipNotice, setSkipNoticeRaw] = useState<string | null>(null);
  const [skipNoticeNonce, setSkipNoticeNonce] = useState(0);
  // Dono unico do prazo do skipNotice (4s): cada notice novo cancela o
  // timer anterior via cleanup — inclusive texto identico repetido
  // (nonce), que nao re-dispararia um efeito chaveado so pelo texto.
  // Antes cada site agendava o proprio setTimeout sem cancelar: pular
  // abertura e logo depois recap fazia o timer do primeiro apagar o
  // segundo no meio.
  const setSkipNotice = useCallback((value: React.SetStateAction<string | null>) => {
    setSkipNoticeRaw(value);
    setSkipNoticeNonce((n) => n + 1);
  }, []);
  useEffect(() => {
    if (!skipNotice) return;
    const timer = setTimeout(() => setSkipNoticeRaw(null), 4000);
    return () => clearTimeout(timer);
  }, [skipNotice, skipNoticeNonce]);
  const [lastSkippedSeconds, setLastSkippedSeconds] = useState<number | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  // Referência do <video> local (playback offline: blob:/capacitor:// baixado no app).
  // Usada pela ponte local (Local Player Bridge) pra dar à NetflixPlayerSkin
  // controle total sobre o vídeo offline, igual ao streaming.
  const localVideoRef = useRef<HTMLVideoElement>(null);
  // Indica se a mídia atual é playback offline (lido pelo handler de mensagens
  // pra desativar comportamentos pensados só pro streaming, como o reload forçado).
  const isOfflineMediaRef = useRef<boolean>(false);
  // Seek de retomada offline ainda não pousou: capa segura e play
  // audível espera o 'seeked' (sem piscar frame/áudio do 0:00).
  const offlineResumeSeekPendingRef = useRef<boolean>(false);
  const offlinePlayAfterSeekRef = useRef<boolean>(false);
  // Seek do usuário (SEEK/SEEK_RELATIVE/SKIP_INTRO) recebido ANTES do
  // loadedmetadata do <video> offline: aplicar currentTime na hora
  // calculava o relativo a partir do 0:00 e o resumeTarget do
  // loadedmetadata/status sobrescrevia o destino. Fica enfileirado
  // (absoluto, ou delta sobre o alvo de retomada) e pousa no metadata,
  // vencendo a retomada. Limpo na troca de fonte (cleanup da ponte).
  const offlinePendingSeekRef = useRef<{
    targetSec: number | null;
    deltaSec: number;
    skipIntro: boolean;
  } | null>(null);

  // Fullscreen & Widescreen state tracking (inicia já expandido em autoFullscreen p/ evitar flash de card pequeno)
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [isWidescreen, setIsWidescreen] = useState<boolean>(() => Boolean(isOpen && autoFullscreen));
  const [nativeFsPending, setNativeFsPending] = useState<boolean>(false);
  // Geração do aviso de fullscreen: dismiss/recolher invalida o
  // .then atrasado de um pedido em voo (revisão Neon 2026-12-31).
  const nativeFsPromptGenRef = useRef(0);
  const [isRotated, setIsRotated] = useState<boolean>(false);
  const isExpanded = isFullscreen || isWidescreen;
  const isExpandedRef = useRef<boolean>(false);
  const isNativePiPRef = useRef<boolean>(false);

  const isSmartTvDevice =
    typeof navigator !== "undefined" && isSmartTvUserAgent(navigator.userAgent);

  const tryRequestDocumentFullscreen = async (): Promise<boolean> => {
    // App nativo já é tela cheia (CSS+paisagem): nada a pedir.
    if (Capacitor.isNativePlatform()) return true;
    if (typeof document === "undefined") return false;
    if (isNativeFullscreenActive()) return true;
    // Sem API de fullscreen (iPhone Safari, navegador de TV velho):
    // expandido CSS é o máximo — retorna true pra não cobrar com
    // aviso que nunca resolve. Com API, Smart TV pede igual ao PC:
    // é o fullscreen nativo que some com a barra de endereço do
    // navegador da TV (Samsung/LG); pular a TV deixava a barra.
    if (!hasNativeFullscreenSupport()) return true;
    // Só true se entrou de verdade; negado/ignorado -> aviso de
    // tocar pra entrar (gesto fresco) via nativeFsPending.
    return requestNativeFullscreen();
  };

  const enterExpandedLandscape = async (): Promise<boolean> => {
    setIsMiniPlayer(false);
    setIsWidescreen(true);

    const nativeActive = await tryRequestDocumentFullscreen();
    setNativeFsPending(!nativeActive);

    const isPortrait = typeof window !== "undefined" && window.innerHeight > window.innerWidth;
    if (isPortrait) {
      setIsRotated(true);
    } else {
      setIsRotated(false);
    }

    if (Capacitor.isNativePlatform()) {
      ScreenOrientation.lock({ orientation: 'landscape' }).then(() => {
        setIsRotated(false);
      }).catch(() => { });
    } else if (screen.orientation && typeof (screen.orientation as any).lock === "function" && !isSmartTvDevice) {
      try {
        const lockPromise = (screen.orientation as any).lock("landscape");
        if (lockPromise && typeof lockPromise.then === "function") {
          lockPromise.then(() => {
            setIsRotated(false);
          }).catch(() => { });
        }
      } catch {
        // Fallback CSS já aplicado se portrait
      }
    }

    return nativeActive;
  };
  const [isMiniPlayer, setIsMiniPlayer] = useState<boolean>(false);
  const isMiniPlayerRef = useRef<boolean>(false);
  const [miniPosition, setMiniPosition] = useState<{ x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const dragOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const cardDimensionsRef = useRef<{ width: number; height: number }>({ width: 380, height: 260 });
  const miniContainerRef = useRef<HTMLDivElement>(null);

  // Animação de abrir/expandir (FLIP, só transform/opacity — ver
  // utils/playerExpandAnimation). O palco é animado, nunca o iframe.
  const stageRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const expandAnimationRef = useRef<Animation | null>(null);
  const expandStartedAtRef = useRef<number>(0);
  const entranceAnimationRef = useRef<Animation | null>(null);
  const exitAnimationRef = useRef<Animation | null>(null);
  const closeExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const skipExitAnimOnceRef = useRef<boolean>(false);
  const prevViewportLandscapeRef = useRef<boolean>(
    typeof window !== "undefined" ? window.innerWidth > window.innerHeight : true,
  );
  const [isExpandAnimating, setIsExpandAnimating] = useState<boolean>(false);
  // Layout assentado anterior (rect sem transform) pra inversão do FLIP.
  const prevStageLayoutRef = useRef<{ expanded: boolean; fullscreen: boolean; mini: boolean; pip: boolean; rect: FlipRect } | null>(null);

  const cancelExpandAnimation = useCallback(() => {
    if (expandAnimationRef.current) {
      expandAnimationRef.current.cancel();
      expandAnimationRef.current = null;
    }
    setIsExpandAnimating(false);
  }, []);

  // Expandir/recolher e Mini-Player <-> Tela Cheia/Card: layout final já
  // aplicado neste layout effect; inverte com transform a partir do rect
  // anterior e anima até a identidade no compositor (inclusive no PC/Web,
  // onde requestFullscreen no documentElement não animava a caixa do palco).
  useLayoutEffect(() => {
    if (!isOpen || !stageRef.current) return;
    const stage = stageRef.current;
    const prev = prevStageLayoutRef.current;
    const expanding = isExpanded && prev !== null && !prev.expanded;
    const collapsing = !isExpanded && prev !== null && prev.expanded;
    const miniTransition = prev !== null && prev.mini !== isMiniPlayer;
    const shouldMorph = expanding || collapsing || miniTransition;
    // Alternar de novo no meio: o First do novo FLIP e o rect VISUAL
    // atual (com transform da animacao em curso), nao o layout assentado
    // anterior — usar o assentado fazia o palco saltar p/ ele e animar
    // de la. Captura antes de cancelar (cancelar apaga o transform).
    const visualFirstRect = prev && shouldMorph && expandAnimationRef.current
      ? (() => { const r = stage.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()
      : null;
    if (prev && shouldMorph) {
      entranceAnimationRef.current?.cancel();
      entranceAnimationRef.current = null;
      expandAnimationRef.current?.cancel();
      expandAnimationRef.current = null;
    }
    // Rect do layout final, ainda sem transform da nova animação.
    const finalRect = stage.getBoundingClientRect();
    if (
      prev && shouldMorph &&
      !prev.pip && !isNativePiP
    ) {
      const animation = animateFlipFrom(stage, visualFirstRect ?? prev.rect);
      if (animation) {
        expandAnimationRef.current = animation;
        expandStartedAtRef.current = Date.now();
        setIsExpandAnimating(true);
        const settle = () => {
          if (expandAnimationRef.current === animation) {
            expandAnimationRef.current = null;
            setIsExpandAnimating(false);
          }
        };
        animation.addEventListener("finish", settle, { once: true });
        animation.addEventListener("cancel", settle, { once: true });
      }
    } else if (prev && prev.pip !== isNativePiP) {
      cancelExpandAnimation();
    }
    prevStageLayoutRef.current = {
      expanded: isExpanded,
      fullscreen: isFullscreen,
      mini: isMiniPlayer,
      pip: isNativePiP,
      rect: { left: finalRect.left, top: finalRect.top, width: finalRect.width, height: finalRect.height },
    };
  }, [isOpen, isExpanded, isFullscreen, isMiniPlayer, isNativePiP, cancelExpandAnimation]);

  // Abertura: entrada scale/opacity no card (ou no palco em autoFullscreen,
  // já marcando isWidescreen antes do 1º paint p/ eliminar piscada card->tela cheia).
  useLayoutEffect(() => {
    if (closeExitTimerRef.current) {
      clearTimeout(closeExitTimerRef.current);
      closeExitTimerRef.current = null;
    }
    exitAnimationRef.current?.cancel();
    exitAnimationRef.current = null;
    miniContainerRef.current?.classList.remove("pi-site-backdrop-out");
    if (!isOpen) {
      entranceAnimationRef.current?.cancel();
      entranceAnimationRef.current = null;
      cancelExpandAnimation();
      prevStageLayoutRef.current = null;
      return;
    }
    if (autoFullscreen && !isExpanded && !isMiniPlayer && !isNativePiP) {
      setIsWidescreen(true);
    }
    const entranceTarget = (autoFullscreen || isExpanded) ? stageRef.current : cardRef.current;
    if (entranceTarget && !isMiniPlayer && !isNativePiP) {
      if (entranceTarget === cardRef.current) {
        entranceAnimationRef.current = animatePlayerEntrance(cardRef.current);
      } else {
        entranceAnimationRef.current = animatePlayerEntrance(entranceTarget);
      }
    }
    // Só na abertura; isExpanded/mini/PiP aqui são os do primeiro render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Resize/rotação: rotação de eixo cancela e assenta; já o resize de
  // barras do navegador durante requestFullscreen/exitFullscreen faz
  // retarget suave do rect visual atual até o novo viewport final.
  useEffect(() => {
    if (!isOpen) return;
    const cancel = () => {
      cancelExpandAnimation();
      // Rect assentado anterior fica invalido apos resize/rotacao:
      // atualiza p/ o layout atual (flags preservadas) em vez de o
      // proximo expandir/recolher partir de um rect de outra geometria.
      const prevLayout = prevStageLayoutRef.current;
      const stage = stageRef.current;
      if (prevLayout && stage) {
        const r = stage.getBoundingClientRect();
        prevStageLayoutRef.current = { ...prevLayout, rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
      }
    };
    const onResize = () => {
      const nowLandscape = window.innerWidth > window.innerHeight;
      const axisFlipped = nowLandscape !== prevViewportLandscapeRef.current;
      prevViewportLandscapeRef.current = nowLandscape;
      const activeAnim = expandAnimationRef.current;
      const stage = stageRef.current;
      if (!axisFlipped && activeAnim && stage) {
        const vr = stage.getBoundingClientRect();
        const visualRect: FlipRect = { left: vr.left, top: vr.top, width: vr.width, height: vr.height };
        activeAnim.cancel();
        expandAnimationRef.current = null;
        const settled = stage.getBoundingClientRect();
        const prevLayout = prevStageLayoutRef.current;
        if (prevLayout) {
          prevStageLayoutRef.current = {
            ...prevLayout,
            rect: { left: settled.left, top: settled.top, width: settled.width, height: settled.height },
          };
        }
        const remainingMs = Math.max(90, PLAYER_EXPAND_DURATION_MS - (Date.now() - expandStartedAtRef.current));
        const retargeted = animateFlipFrom(stage, visualRect, remainingMs);
        if (retargeted) {
          expandAnimationRef.current = retargeted;
          setIsExpandAnimating(true);
          const settle = () => {
            if (expandAnimationRef.current === retargeted) {
              expandAnimationRef.current = null;
              setIsExpandAnimating(false);
            }
          };
          retargeted.addEventListener("finish", settle, { once: true });
          retargeted.addEventListener("cancel", settle, { once: true });
          return;
        }
      }
      cancel();
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", cancel);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", cancel);
    };
  }, [isOpen, cancelExpandAnimation]);

  // Desmontagem: nenhuma animação sobrevive ao componente.
  useEffect(() => () => {
    expandAnimationRef.current?.cancel();
    entranceAnimationRef.current?.cancel();
    exitAnimationRef.current?.cancel();
    if (closeExitTimerRef.current) clearTimeout(closeExitTimerRef.current);
  }, []);

  const [showStageControls, setShowStageControls] = useState<boolean>(false);
  const controlsTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const [, setWatchedUpdateTick] = useState(0);

  // Controle do Status Bar Nativo no Android
  useEffect(() => {
    let enforceInterval: NodeJS.Timeout;

    const enforceStatusBarHidden = () => {
      if (Capacitor.isNativePlatform() && isOpen && isExpanded && !isMiniPlayer) {
        StatusBar.hide().catch(() => { });
      }
    };

    if (Capacitor.isNativePlatform()) {
      if (isOpen && isExpanded && !isMiniPlayer) {
        StatusBar.hide().catch(() => { });

        // Adiciona listeners para garantir que a status bar suma se o usuário 
        // puxou a barra de notificações e ela ficou "presa"
        window.addEventListener("pointerdown", enforceStatusBarHidden);
        window.addEventListener("touchstart", enforceStatusBarHidden, { passive: true });

        // Também verifica periodicamente a cada 2 segundos se a status bar reapareceu
        // para esconder automaticamente, imitando o IMMERSIVE_STICKY nativo
        enforceInterval = setInterval(enforceStatusBarHidden, 2500);
      } else {
        StatusBar.show().catch(() => { });
        if (!isOpen) {
          reportPlaying('vod', false);
        }
      }
    }
    return () => {
      window.removeEventListener("pointerdown", enforceStatusBarHidden);
      window.removeEventListener("touchstart", enforceStatusBarHidden);
      if (enforceInterval) clearInterval(enforceInterval);

      if (Capacitor.isNativePlatform()) {
        StatusBar.show().catch(() => { });
        if (!isOpen) {
          reportPlaying('vod', false);
        }
      }
    };
  }, [isOpen, isExpanded, isMiniPlayer]);

  // Modo de Proporção / Aspect Ratio: Padrão (contain), Preencher / Zoom (cover), Esticar (stretch)
  const [aspectRatio, setAspectRatio] = useState<"contain" | "cover" | "stretch">("contain");
  const handleToggleAspectRatio = () => {
    setAspectRatio((prev) => (prev === "contain" ? "cover" : prev === "cover" ? "stretch" : "contain"));
  };
  const hasSeekedInitialTimeRef = useRef<boolean>(false);
  const lastKnownTimeRef = useRef<number>(initialTime || 0);
  const lastKnownDurationRef = useRef<number>(0);
  // Seek pendente (comando da skin ainda não confirmado por tick):
  // troca de servidor/fallback retoma da ORIGEM, nunca do destino
  // otimista; encadeados mantêm a última posição confirmada.
  const pendingSeekRef = useRef<PendingSeek | null>(null);
  // Seek do usuário (via skin) neste episódio: a gravação do modal
  // (ended) vai com explicitSeek:true p/ anti-regressão do histórico
  // não segurar posição escolhida pelo usuário.
  const userSeekedRef = useRef<boolean>(false);
  // Plano de retomada da fonte atual: posição/duração salvas + fria
  // (abertura/episódio, recua 5s) ou quente (servidor/fallback, sem
  // recuo). Duração real divergente => alvo proporcional no metadata.
  const resumePlanRef = useRef<{
    key: string;
    savedTimeSec: number;
    savedDurationSec: number | null;
    cold: boolean;
    firstTickAtMs: number | null;
    landed: boolean;
  } | null>(null);
  const sourceLoadCounterRef = useRef(0);
  // Guard anti-regressão p/ a skin (prop opcional): posição esperada
  // desta carga de fonte; key muda a cada carga.
  const [resumeGuard, setResumeGuard] = useState<{ key: string; expectedPositionSec: number } | null>(null);

  // Escuta atualizações de episódios assistidos para re-renderizar em tempo real
  useEffect(() => {
    const handleWatchedUpdate = () => setWatchedUpdateTick(t => t + 1);
    window.addEventListener("playinfinity:watched_updated", handleWatchedUpdate);
    return () => window.removeEventListener("playinfinity:watched_updated", handleWatchedUpdate);
  }, []);

  // Sincroniza estado de tela cheia do navegador
  useEffect(() => {
    const handleFullscreenStateChange = () => {
      const isCurrentlyFullscreen = !!(
        document.fullscreenElement ||
        (document as any).webkitFullscreenElement ||
        (document as any).webkitCurrentFullScreenElement ||
        (document as any).mozFullScreenElement ||
        (document as any).msFullscreenElement
      );
      setIsFullscreen(isCurrentlyFullscreen);

      if (isCurrentlyFullscreen) {
        setNativeFsPending(false);
      } else {
        setIsWidescreen(false);
        setIsRotated(false);
        setNativeFsPending(false);
        if (Capacitor.isNativePlatform()) {
          ScreenOrientation.unlock().catch(() => { });
        } else if (screen.orientation && typeof (screen.orientation as any).unlock === "function") {
          try {
            (screen.orientation as any).unlock();
          } catch (e) { console.warn("Silenced error:", e); }
        }
      }
    };

    document.addEventListener("fullscreenchange", handleFullscreenStateChange);
    document.addEventListener("webkitfullscreenchange", handleFullscreenStateChange);
    document.addEventListener("mozfullscreenchange", handleFullscreenStateChange);
    document.addEventListener("MSFullscreenChange", handleFullscreenStateChange);

    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenStateChange);
      document.removeEventListener("webkitfullscreenchange", handleFullscreenStateChange);
      document.removeEventListener("mozfullscreenchange", handleFullscreenStateChange);
      document.removeEventListener("MSFullscreenChange", handleFullscreenStateChange);
    };
  }, []);

  // Detecta se o aparelho mudou fisicamente para modo paisagem (largura > altura)
  useEffect(() => {
    const handleOrientationOrResize = () => {
      if (typeof window === "undefined") return;
      if (window.innerWidth > window.innerHeight) {
        // Se a tela já está deitada fisicamente, desativa a rotação CSS forçada
        setIsRotated(false);
      } else if (isExpandedRef.current && !isMiniPlayerRef.current && !isNativePiPRef.current) {
        // Expandido e aparelho voltou p/ retrato (lock negado/TV/tablet
        // ou rotação durante o play): gira via CSS de novo — antes só
        // desligava e o vídeo ficava letterbox minúsculo no retrato.
        setIsRotated(true);
      }
    };

    window.addEventListener("resize", handleOrientationOrResize);
    window.addEventListener("orientationchange", handleOrientationOrResize);
    if (typeof screen !== "undefined" && screen.orientation) {
      try {
        screen.orientation.addEventListener("change", handleOrientationOrResize);
      } catch (_) { console.warn("Silenced error:", _); }
    }
    return () => {
      window.removeEventListener("resize", handleOrientationOrResize);
      window.removeEventListener("orientationchange", handleOrientationOrResize);
      if (typeof screen !== "undefined" && screen.orientation) {
        try {
          screen.orientation.removeEventListener("change", handleOrientationOrResize);
        } catch (_) { console.warn("Silenced error:", _); }
      }
    };
  }, []);

  // Mostra controles internos ao mover o mouse e esconde após 3.5 segundos
  const handleStageMouseMove = () => {
    setShowStageControls(true);
    if (controlsTimeoutRef.current) {
      clearTimeout(controlsTimeoutRef.current);
    }
    controlsTimeoutRef.current = setTimeout(() => {
      setShowStageControls(false);
    }, 3500);
  };

  const handleStageMouseLeave = () => {
    if (!isFullscreen) {
      setShowStageControls(false);
    }
  };

  // Bloqueio de popups e proteção de redirecionamento nativo no nível da janela
  useEffect(() => {
    if (!isOpen) return;

    // 1. Intercepta chamadas a window.open para impedir que popups abram
    const originalWindowOpen = window.open;
    window.open = function (url) {
      console.warn("[Play Infinity - Escudo Anti-Anúncios] Tentativa de popup bloqueada:", url);
      setBlockedAdsCount((prev) => prev + 1);
      return null;
    };

    // 2. Recupera o foco da janela caso um popup/popunder tente roubar o foco
    const handleBlur = () => {
      setTimeout(() => {
        window.focus();
      }, 50);
    };

    window.addEventListener("blur", handleBlur);

    return () => {
      window.open = originalWindowOpen;
      window.removeEventListener("blur", handleBlur);
    };
  }, [isOpen]);

  // Reseta a correção quando o modal abre com outro conteúdo.
  // urlInput NÃO entra: ele muda a cada troca de servidor e resetava
  // a correção, fazendo filme corrigido de série voltar a ser série.
  useEffect(() => {
    setResolvedAsMovie(false);
    setCorrectedMovieId(null);
  }, [isOpen, tmdbId, mediaType]);

  // Determine if content is a series
  const isSeries = useMemo(() => {
    if (resolvedAsMovie) return false;
    if (mediaType === 'series') return true;
    if (mediaType === 'movie') return false;
    const parsed = parseMediaFromUrl(urlInput);
    if (parsed.isSeries) return true;
    const lowerTitle = title.toLowerCase();
    if (lowerTitle.includes("série") || lowerTitle.includes("episódio") || lowerTitle.includes("temporada") || title.includes("T1:") || title.includes("T2:") || title.includes("T3:") || title.includes("T4:")) return true;
    return false;
  }, [mediaType, urlInput, title, resolvedAsMovie]);

  // Determine ID (TMDB or IMDB or extracted)
  const resolvedId = useMemo(() => {
    if (tmdbId) return String(tmdbId);
    if (imdbId) return imdbId;
    const parsed = parseMediaFromUrl(urlInput);
    if (parsed.id) return parsed.id;
    return "";
  }, [tmdbId, imdbId, urlInput, isSeries]);

  const effectiveTmdbId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : undefined);

  useEffect(() => {
    if (isOpen && !resolvedId && !error) {
      setError("Não foi possível identificar o ID do filme ou série (TMDB/IMDB). O reprodutor requer um ID válido para funcionar.");
    }
  }, [isOpen, resolvedId, error]);

  const { nextMovieInfo, handlePlayNextMovie } = useNextMovieInfo({ isOpen, isSeries, tmdbId, resolvedId, onPlayMovie, quality, selectedServerKey });

  // Histórico salvo do alvo (exports existentes): duração salva p/
  // concluído unificado e posição proporcional em corte diferente.
  const lookupSavedPlayback = (targetSeason = season, targetEpisode = episode) => {
    try {
      const ids = [effectiveMovieId, tmdbId, resolvedId]
        .filter((id) => id !== undefined && id !== null && String(id) !== "")
        .filter((id, idx, arr) => arr.findIndex((other) => String(other) === String(id)) === idx);
      for (const id of ids) {
        const item = getItemPlayback(
          id as string | number,
          isSeries ? "series" : "movie",
          isSeries ? targetSeason : undefined,
          isSeries ? targetEpisode : undefined,
        );
        if (item && (item.currentTime > 0 || item.duration > 0)) {
          if (isSeries && item.season !== undefined && item.episode !== undefined &&
              (Number(item.season) !== targetSeason || Number(item.episode) !== targetEpisode)) {
            continue;
          }
          return item;
        }
      }
    } catch { /* histórico indisponível: retomada sem proporcional */ }
    return null;
  };
  // Arma plano de retomada + guard da skin p/ esta carga de fonte.
  // Fria (abertura/episódio): esperado já com recuo de 5s. Quente
  // (servidor/fallback/resume): posição confirmada, sem recuo.
  const armResumePlan = (input: {
    savedTimeSec: number;
    savedDurationSec?: number | null;
    cold: boolean;
    label: string;
  }) => {
    const key = `${input.label}:${++sourceLoadCounterRef.current}`;
    resumePlanRef.current = {
      key,
      savedTimeSec: isFiniteSec(input.savedTimeSec) ? Math.max(0, input.savedTimeSec) : 0,
      savedDurationSec: isFiniteSec(input.savedDurationSec) && input.savedDurationSec > 0
        ? input.savedDurationSec
        : null,
      cold: input.cold,
      firstTickAtMs: null,
      landed: false,
    };
    setResumeGuard({
      key,
      expectedPositionSec: input.cold
        ? coldResumePosition(input.savedTimeSec)
        : Math.max(0, input.savedTimeSec || 0),
    });
    return key;
  };
  // Posição confirmada p/ retomar troca de servidor/fallback: origem
  // do seek pendente, nunca o destino otimista.
  const confirmedResumePosition = () =>
    pendingSeekRef.current ? pendingSeekRef.current.originSec : lastKnownTimeRef.current;

  // O fallback de ID do VIP é resolvido no backend pelo nome (catálogo em
  // disco), sem credencial no cliente.
  // Busca de legenda PT-BR (hook extraído na Fase 2)
  const { subtitleUrl, subtitleAlternatives, activeSubtitleIdx, subtitleStatus, handleRetrySubtitle, handleSelectSubtitleAlternative, handleSubtitleDurationKnown } =
    useSubtitleLookup({ isOpen, tmdbId, effectiveMovieId, resolvedId, isSeries, season, episode });

  // Busca blocks dinâmicos (admin panel) pra esse tmdbId
  // Atualiza em até 2min (cache client-side) — admin faz mudança no painel,
  // usuário vê a mudança em até 2min sem precisar reabrir o app.
  useEffect(() => {
    if (!isOpen) return;
    const numId = tmdbId
      ? Number(tmdbId)
      : (effectiveMovieId ? Number(effectiveMovieId) : (resolvedId && /^\d+$/.test(String(resolvedId)) ? Number(resolvedId) : null));
    if (!numId || isNaN(numId)) {
      setBlockedServerKeys(new Set());
      return;
    }
    let cancelled = false;
    fetchBlockedServers(numId).then(keys => {
      if (!cancelled) setBlockedServerKeys(keys);
    });
    return () => { cancelled = true; };
  }, [isOpen, tmdbId, effectiveMovieId, resolvedId]);

  const buildBalancedMixdropUrl = useCallback((fileId?: string | null, targetSeason = season, targetEpisode = episode, exclude: string[] = []) => {
    const id = effectiveMovieId || tmdbId;
    const tv = mediaType === 'series' && !resolvedAsMovie;
    const sameEpisode = targetSeason === season && targetEpisode === episode;
    return buildMixdropStreamUrl(fileId, id ? { id,
      season: tv ? targetSeason : undefined, episode: tv ? targetEpisode : undefined,
      name: title?.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim(),
      time: sameEpisode ? confirmedResumePosition() : 0,
      paused: sameEpisode && mixdropRoutingRef.current.paused, exclude } : undefined);
  }, [effectiveMovieId, tmdbId, mediaType, resolvedAsMovie, title, season, episode]);

  useEffect(() => {
    const command = (event: MessageEvent) => {
      if (event.source !== window || selectedServerKey !== 'srv_mixdrop' || !event.data?.type) return;
      // seekTarget do roteamento é otimista: lastKnown só anda com
      // tick confirmado (handler de status), nunca com o comando.
      mixdropRoutingRef.current.command(event.data.type, event.data, lastKnownTimeRef.current);
    };
    window.addEventListener('message', command);
    return () => window.removeEventListener('message', command);
  }, [selectedServerKey]);

  // Fallback do MixDrop quando não há fileId no catálogo (versão cam)
  const buildMixdropFallbackUrl = useCallback((targetSeason = season, targetEpisode = episode) => {
    if (effectiveMovieId || tmdbId) return buildBalancedMixdropUrl(undefined, targetSeason, targetEpisode)!;
    if (defaultUrl && (defaultUrl.includes("mixdrop.") || defaultUrl.includes("mxdrop."))) {
      return defaultUrl;
    }
    return `/api/md-stream?url=${encodeURIComponent(`https://mxdrop.top/e/${imdbId || resolvedId}`)}`;
  }, [defaultUrl, imdbId, resolvedId, effectiveMovieId, tmdbId, season, episode, buildBalancedMixdropUrl]);

  // Carregamento dinâmico de temporadas e episódios reais via TMDB
  const [seasonData, setSeasonData] = useState<Season | null>(null);
  // Espelho p/ handlers de postMessage (deps enxutas) lerem a lista
  // atual da temporada — título do episódio p/ o histórico/card.
  const seasonDataRef = useRef<Season | null>(null);
  seasonDataRef.current = seasonData;
  const [, setLoadingSeason] = useState<boolean>(false);
  const activeEpisodeBtnRef = useRef<HTMLButtonElement | null>(null);

  // Busca detalhes da série no TMDB para obter as temporadas reais
  useEffect(() => {
    if (!isOpen || !isSeries) return;
    const numericId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null);

    let isMounted = true;

    const loadSeries = async () => {
      try {
        let targetId = numericId;
        if (!targetId && title) {
          const cleanTitle = title.split(/ - (?:T\d|Temporada)/i)[0].trim();
          const searchRes = await searchMulti(cleanTitle);
          // Só aceita um resultado de TV cujo título tenha similaridade com o
          // procurado: pegar o "primeiro que parecer TV" gerava IDs absurdos
          // (ex.: /api/tmdb/tv/<id inexistente> → 404) e exibia temporadas erradas.
          const wanted = cleanTitle.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
          const norm = (s: string) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
          const score = (name: string) => {
            const a = norm(name);
            if (!a) return 0;
            if (a.includes(wanted) || wanted.includes(a)) return 1;
            const tokens = wanted.split(/\s+/).filter((t) => t.length > 3);
            if (!tokens.length) return 0;
            const hit = tokens.filter((t) => a.includes(t)).length;
            return hit / tokens.length;
          };
          const foundTv = (searchRes.results || [])
            .filter((r) => r.media_type === "tv" || (r.name && !r.title))
            .map((r) => ({ r, s: score(r.name || r.title || "") }))
            .sort((x, y) => y.s - x.s)[0];
          if (foundTv && foundTv.s >= 0.5) {
            targetId = foundTv.r.id;
          }
        }

        if (targetId) {
          // Resolve a identidade real do card: o id pode existir direto como tv,
          // existir só como filme (item marcado como série com id de filme), ou
          // nem existir (id de outro filme colado num título — ex.: Harry Potter
          // marcado como série com id 1101412) → a busca por título acha o certo.
          const identityTitle = title ? title.split(/ - (?:T\d|Temporada|E\d+)/i)[0].trim() : undefined;
          const identity = await resolveCardIdentity({ id: Number(targetId), type: 'tv', title: identityTitle });
          if (!isMounted) return;

          // Filme adotado → desliga a máquina de temporadas e guarda o id correto
          // para os resolvers de filme (watchplay/mixdrop).
          if (identity.corrected && identity.type === 'movie') {
            setResolvedAsMovie(true);
            setSeriesDetails(null);
            if (identity.id !== Number(targetId)) setCorrectedMovieId(identity.id);
            return;
          }

          setSeriesDetails(identity.type === 'tv' && identity.detailsOk ? identity.details : null);
        }
      } catch (err) {
        console.warn("[VideoPlayerModal] Não foi possível carregar detalhes da série:", err);
      }
    };

    loadSeries();

    return () => {
      isMounted = false;
    };
  }, [isOpen, isSeries, tmdbId, resolvedId, title]);

  const [catalogSeasons, setCatalogSeasons] = useState<number[] | null>(null);

  // Reseta catálogo verificado ao fechar modal ou trocar de conteúdo
  useEffect(() => {
    setCatalogSeasons(null);
  }, [isOpen, tmdbId, resolvedId]);

  // Consulta se a série possui temporadas verificadas no servidor
  useEffect(() => {
    if (!isOpen || !isSeries) return;
    const numericId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null);
    if (!numericId) return;

    let isMounted = true;
    const candidates = Array.from(new Set([
      ...(seriesDetails?.seasons || []).filter(s => s.season_number > 0 && s.episode_count > 0).map(s => s.season_number),
      ...(initialSeason && initialSeason > 0 ? [initialSeason] : []),
      ...(season && season > 0 ? [season] : [])
    ]));

    // Só temporada VERIFICADA popula a gaveta: o fallback TMDB do
    // inconclusivo virava temporada fantasma clicável. Inconclusivo
    // mantém null (skeleton/só a atual) e nunca apaga já provada.
    getAvailableSeasonsState(numericId, candidates.length > 0 ? candidates : undefined).then((state) => {
      if (isMounted && state.verified && state.seasons.length > 0) {
        setCatalogSeasons(state.seasons);
      }
    });
    return () => {
      isMounted = false;
    };
  }, [isOpen, isSeries, tmdbId, resolvedId, seriesDetails, initialSeason, season]);

  // Lista de temporadas válidas da série (apenas as temporadas com episódios verificados e reproduzíveis)
  // Garante que o fundo da página inteira seja preto enquanto o modal estiver aberto (evita flashes brancos)
  useEffect(() => {
    if (isOpen) {
      document.body.style.backgroundColor = "black";
      document.documentElement.style.backgroundColor = "black";
    } else {
      document.body.style.backgroundColor = "";
      document.documentElement.style.backgroundColor = "";
    }
    return () => {
      document.body.style.backgroundColor = "";
      document.documentElement.style.backgroundColor = "";
    };
  }, [isOpen]);

  const isOpenRef = useRef<boolean>(isOpen);
  isOpenRef.current = isOpen;
  isExpandedRef.current = isExpanded;
  isMiniPlayerRef.current = isMiniPlayer;
  isNativePiPRef.current = isNativePiP;
  const enterExpandedLandscapeRef = useRef(enterExpandedLandscape);
  enterExpandedLandscapeRef.current = enterExpandedLandscape;
  const pipRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isMiniPlaybackPaused, setIsMiniPlaybackPaused] = useState<boolean>(false);

  // Escuta o evento de Picture-in-Picture nativo do Android (emitido pelo MainActivity.java via Capacitor)
  useEffect(() => {
    const handlePiPChange = (e: any) => {
      if (!isOpenRef.current) return;
      // PiP do Live não mexe no VOD (mini/rotação/status bar dele).
      if (!shouldHandlePipEvent({ self: "vod", owner: getPipOwner(), eventSource: e?.detail?.source ?? e?.source })) return;

      let isPiP = false;
      if (e?.detail?.isPiP !== undefined) {
        isPiP = Boolean(e.detail.isPiP);
      } else if (e?.isPiP !== undefined) {
        isPiP = Boolean(e.isPiP);
      }
      const isDismissed = Boolean(e?.detail?.dismissed ?? e?.dismissed);

      if (pipRestoreTimerRef.current) {
        clearTimeout(pipRestoreTimerRef.current);
        pipRestoreTimerRef.current = null;
      }

      setIsNativePiP(isPiP);

      if (isPiP) {
        // Guarda se estava expandido antes de entrar no PiP nativo (via ref atualizada, sem closure obsoleta)
        wasExpandedBeforePiPRef.current = isExpandedRef.current;
        wasMiniBeforePiPRef.current = isMiniPlayerRef.current;
        // Se entrou no PiP nativo do Android, desfaz a rotação forçada e tela cheia interna
        // Isso evita que o vídeo fique "cortado" dentro da janela 16:9 do PiP
        setIsMiniPlayer(false);
        setIsRotated(false);
        setIsWidescreen(false);
        setIsFullscreen(false);
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => { });
        }
        if (Capacitor.isNativePlatform()) {
          ScreenOrientation.unlock().catch(() => { });
        }
      } else {
        // Restaura o que era antes do PiP (antes sempre forçava
        // paisagem widescreen: card retrato/mini virava fullscreen).
        const restoreMode = decidePipRestore({
          dismissed: isDismissed,
          documentHidden: typeof document !== "undefined" && document.visibilityState === "hidden",
          wasExpanded: wasExpandedBeforePiPRef.current,
          wasMini: wasMiniBeforePiPRef.current,
        });
        if (restoreMode === "pause-dismissed") {
          // Quando o usuário fecha a janela PiP no X, pausa a reprodução sem forçar rotação em background
          window.dispatchEvent(new CustomEvent("pipControlAction", { detail: { action: "pause", source: "vod" } }));
          setIsMiniPlaybackPaused(true);
          setIsWidescreen(false);
          setIsRotated(false);
          if (Capacitor.isNativePlatform()) {
            ScreenOrientation.unlock().catch(() => { });
            StatusBar.show().catch(() => { });
          }
          return;
        }
        if (restoreMode === "mini" || restoreMode === "card") {
          setIsMiniPlayer(restoreMode === "mini");
          setIsWidescreen(false);
          setIsRotated(false);
          if (Capacitor.isNativePlatform()) {
            ScreenOrientation.unlock().catch(() => { });
            StatusBar.show().catch(() => { });
          }
          return;
        }

        // Expandir do PiP voltando de fullscreen: direto p/ widescreen
        setIsMiniPlayer(false);
        setIsWidescreen(true);
        void enterExpandedLandscapeRef.current();

        // Reafirma paisagem + ocultação da barra de status após a transição de janela do Android concluir
        pipRestoreTimerRef.current = setTimeout(() => {
          pipRestoreTimerRef.current = null;
          if (!isOpenRef.current) return;
          if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            setIsWidescreen(false);
            setIsRotated(false);
            if (Capacitor.isNativePlatform()) {
              ScreenOrientation.unlock().catch(() => { });
            }
            window.dispatchEvent(new CustomEvent("pipControlAction", { detail: { action: "pause", source: "vod" } }));
            setIsMiniPlaybackPaused(true);
            return;
          }
          setIsWidescreen(true);
          if (Capacitor.isNativePlatform()) {
            StatusBar.hide().catch(() => { });
            ScreenOrientation.lock({ orientation: "landscape" })
              .then(() => setIsRotated(false))
              .catch(() => {
                if (typeof window !== "undefined" && window.innerHeight > window.innerWidth) {
                  setIsRotated(true);
                }
              });
          } else if (typeof window !== "undefined" && window.innerHeight > window.innerWidth) {
            setIsRotated(true);
          }
        }, 180);
      }
    };

    window.addEventListener("pipModeChanged", handlePiPChange);
    return () => {
      window.removeEventListener("pipModeChanged", handlePiPChange);
      if (pipRestoreTimerRef.current) {
        clearTimeout(pipRestoreTimerRef.current);
        pipRestoreTimerRef.current = null;
      }
    };
  }, []);

  // Voltar (Android/TV): expandido colapsa p/ card primeiro; o App só
  // fecha o modal no próximo voltar. Mini publica estado p/ o App
  // navegar a view antes de fechar o mini.
  const setPlayerExpandedRef = useRef<((expand: boolean) => Promise<void>) | null>(null);
  useEffect(() => {
    setPlayerShellState({ playerMini: isOpen && isMiniPlayer && !isNativePiP });
  }, [isOpen, isMiniPlayer, isNativePiP]);
  useEffect(() => {
    if (!isOpen || !isExpanded || isMiniPlayer || isNativePiP) return;
    return registerBackInterceptor(() => {
      void setPlayerExpandedRef.current?.(false);
      return true;
    }, "expanded");
  }, [isOpen, isExpanded, isMiniPlayer, isNativePiP]);

  // Fechamento por QUALQUER caminho (X, voltar, paywall, troca de
  // conta): sem isto, fechar pelo App vazava fullscreen do documento
  // + lock de paisagem + PiP "tocando" pra home.
  useEffect(() => {
    if (isOpen) return;
    setIsWidescreen(false);
    setIsRotated(false);
    setIsNativePiP(false);
    setNativeFsPending(false);
    setPlayerShellState({ playerMini: false });
    if (typeof document !== "undefined" && document.fullscreenElement) {
      document.exitFullscreen().catch(() => { });
    }
    if (Capacitor.isNativePlatform()) {
      clearPlayingSource('vod');
      StatusBar.show().catch(() => { });
      ScreenOrientation.unlock().catch(() => { });
    } else if (typeof screen !== "undefined" && screen.orientation && typeof (screen.orientation as any).unlock === "function") {
      try { (screen.orientation as any).unlock(); } catch { /* sem lock */ }
    }
  }, [isOpen]);
  useEffect(() => () => {
    setPlayerShellState({ playerMini: false });
    if (typeof document !== "undefined" && document.fullscreenElement) {
      document.exitFullscreen().catch(() => { });
    }
    if (Capacitor.isNativePlatform()) {
      clearPlayingSource('vod');
      ScreenOrientation.unlock().catch(() => { });
    }
  }, []);

  // Temporadas/episódios: disponibilidade, lista filtrada e totais (hook extraído na Fase 2)
  const { availableSeasons, filteredSeasonEpisodes, totalSeasonEpisodes, knownSeasonCounts, episodeNumbers, episodeListConfirmed } =
    useSeasonEpisodes({
      isOpen, isSeries, resolvedAsMovie, tmdbId, resolvedId, season, episode, initialSeason,
      seriesDetails, catalogSeasons, seasonData, setSeasonData, setLoadingSeason,
      episodeAvailabilityInfo, setEpisodeAvailabilityInfo, setIsCheckingEpisodes, setSeason,
    });

  // Auto-scroll do botão do episódio ativo
  useEffect(() => {
    if (activeEpisodeBtnRef.current) {
      scrollWithinContainer(activeEpisodeBtnRef.current, {
        behavior: 'smooth',
        inline: 'center'
      });
    }
  }, [episode]);

  // Sessão Saimo por título/episódio: declarada ANTES do useMemo de
  // servidores, que lê saimoSessionRef.current.session na hora
  // (factory do useMemo executa no render) — depois dele era TDZ e
  // derrubava o modal inteiro (ReferenceError em produção).
  const saimoSessionRef = useRef<{ key: string; session: string }>({ key: "", session: "" });
  const saimoSessionKey = `${effectiveMovieId || tmdbId || resolvedId}`; // por título: pinKey separa episódio/áudio/prefer; estável entre episódios evita desencontro navegação/preparado
  if (saimoSessionRef.current.key !== saimoSessionKey) {
    saimoSessionRef.current = {
      key: saimoSessionKey,
      session: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `saimo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`,
    };
  }

  // URLs pré-resolvidas do health vêm sem session= (cache compartilhado);
  // carimba a sessão do modal ao guardar no plano — cobre abertura,
  // retry, episódio e próximo preparado num ponto só.
  const stampSaimoUrls = (urls: Record<string, string>) => {
    const out = { ...urls };
    for (const k of Object.keys(out)) if (k.startsWith('srv_saimo')) out[k] = withSaimoSessionParam(out[k], saimoSessionRef.current.session);
    return out;
  };

  // Servidores oficiais homologados (construção pura em services/playerServers.ts, Fase 4):
  // MixDrop/WatchPlayer/VIP como fallbacks, BYSE primeiro.
  const servers: PlayerServerItem[] = useMemo((): PlayerServerItem[] => buildPlayerServers({
    isSeries, isAnimeMedia, season, episode, title, tmdbId, imdbId, defaultUrl, effectiveMovieId,
    mixdropFileId, streamtapeFileId, blockedServerKeys,
    mixdropFileIdsRef, streamtapeFileIdsRef, lastKnownTimeRef,
    connection: (typeof navigator !== 'undefined' && (navigator as any).connection) || null,
    buildBalancedMixdropUrl, buildMixdropFallbackUrl,
    saimoSessionId: saimoSessionRef.current.session,
  }), [isSeries, isAnimeMedia, imdbId, defaultUrl, mixdropFileId, streamtapeFileId, tmdbId, resolvedId, season, episode, blockedServerKeys, effectiveMovieId, title, buildMixdropFallbackUrl, buildBalancedMixdropUrl]);
  const healthContentId = String(effectiveMovieId || tmdbId || resolvedId || '');
  const healthIdentity = `${isSeries ? 'tv' : 'movie'}:${healthContentId}:${isSeries ? `${season}:${episode}` : ''}`;
  // Identidade completa (título+episódio) p/ countdown/dismissed/latch/
  // plano preparado: só season:episode vazava entre títulos com o
  // mesmo S:E (countdown de outra série avançava esta, dismissed de
  // uma suprimia o card da outra, plano preparado tocava fonte alheia).
  const nextEpisodeIdentityKey = `${healthContentId}:${season}:${episode}`;
  // Identidade do TÍTULO (sem episódio): troca de título sem desmontar
  // (mini tocando + clicar outro título, anfitrião trocando na sala)
  // com o mesmo S/E não disparava a limpeza de countdown/tela de fim.
  const playerTitleKey = `${tmdbId || ""}:${imdbId || ""}:${title}`;
  const healthIdentityRef = useRef(healthIdentity);
  healthIdentityRef.current = healthIdentity;
  // Legenda externa não auto-liga sobre legenda do próprio servidor
  // (AnimesDigital legendado = hardsub PT, Saimo legendado = faixa
  // embutida, anime direto = subtitle do provedor). Áudio confirmado
  // vem do health/hints deste título; manual do usuário vence na skin.
  // Áudio CONHECIDO por servidor neste título (health > hints): a voz
  // ("coloca dublado") decide por isto, não pelo badge — BYSE/Saimo
  // têm badge sem "dublado" mesmo tocando cópia dublada e a voz
  // trocava de servidor à toa.
  const knownServerAudio = (serverKey: string): 'dub' | 'leg' | 'unknown' =>
    // Health expirado não prova áudio (M2): badge/voz caem pros hints.
    (serverHealth.identity === healthIdentity && !isPlaybackHealthExpired(serverHealth.servers[serverKey])
      ? serverHealth.servers[serverKey]?.audio
      : undefined) ??
    (startupHints.identity === healthIdentity
      ? (startupHints.hints[serverKey]?.audioPriority === 0
          ? 'dub' as const
          : startupHints.hints[serverKey]?.audioPriority === 2
            ? 'leg' as const
            : 'unknown' as const)
      : 'unknown' as const);
  const activeServerAudio = knownServerAudio(selectedServerKey);
  const serverHasOwnSubtitle = serverProvidesOwnSubtitle({
    serverKey: selectedServerKey,
    audio: activeServerAudio,
    hasEmbeddedSubtitle: (activeIframeUrl || '').includes('/api/anime-stream'),
  });
  // Ref para leitura da lista de servidores sem forçar re-execução de effects
  const serversRef = useRef(servers);
  serversRef.current = servers;
  const selectedServerKeyRef = useRef(selectedServerKey);
  selectedServerKeyRef.current = selectedServerKey;
  // Coalesce abertura x seletor: um único prewarm+fetchCandidates por
  // identity (em voo ou concluído há <30s) — sem fetch duplicado quando
  // o seletor abre durante/depois do prewarm da abertura.
  const byseWarmRefreshRef = useRef<{ identity: string; at: number; settled: boolean; success: boolean; promise: Promise<boolean> } | null>(null);
  const freshByseHealthState = (identity: string) => {
    const health = healthRef.current.identity === identity ? healthRef.current.servers.srv_byse : undefined;
    return health && !isPlaybackHealthExpired(health) ? health.state : undefined;
  };
  const freshByseHealthDecides = (identity: string) => {
    const state = freshByseHealthState(identity);
    // Health fresco já decidiu (available prova, unavailable nega):
    // prewarm não resolve de novo à toa nem ressuscita negado.
    return state === 'available' || state === 'unavailable';
  };
  // Health unavailable fresco nega a mídia de qualquer servidor: hint
  // warm vindo de fetch de outro worker (ou preservado no merge) não
  // pode ficar publicado — expirado o health (20s), ele ressuscitaria
  // servidor negado no seletor/cascata. Todos os servidores, não só BYSE.
  const demoteDeniedWarm = (identity: string, hints: Record<string, CatalogueHint>) =>
    demoteDeniedWarmHints(hints, healthRef.current.identity === identity ? healthRef.current.servers : {});
  const demoteStoredHints = (identity: string, health: Record<string, { state?: string; checkedAt?: number }>) => {
    if (startupHintsRef.current.identity !== identity) return;
    const demoted = demoteDeniedWarmHints(startupHintsRef.current.hints, health);
    if (demoted !== startupHintsRef.current.hints) {
      startupHintsRef.current = { identity, hints: demoted };
      setStartupHints(startupHintsRef.current);
    }
  };
  // BYSE unavailable fresco é decisão completa do seletor (fica fora),
  // mas warm publicado tem que rebaixar junto: sem demote, expirado o
  // health (20s) o warm ressuscitava servidor negado. Retorna se negou.
  const demoteByseWarmIfUnavailable = (identity: string) => {
    if (freshByseHealthState(identity) !== 'unavailable') return false;
    demoteStoredHints(identity, healthRef.current.identity === identity ? healthRef.current.servers : {});
    return true;
  };
  const warmByseAndRefreshHints = (identity: string, input: { id: number; type: 'movie' | 'tv'; season?: number; episode?: number; name: string }) => {
    const existing = byseWarmRefreshRef.current;
    // Em voo sempre coalesce. Sucesso assentado só vale enquanto o hint
    // publicado continua quente: warm rebaixado depois (health negou,
    // hints sobrescritos frios, troca A->B->A) invalida o cache — senão
    // o coalesce stale devolve promise resolvida e o BYSE fica fora do
    // seletor até vencerem os 30s, sem nova tentativa de prewarm.
    if (existing?.identity === identity && !existing.settled) return existing.promise;
    if (existing?.identity === identity && existing.success && Date.now() - existing.at < 30000 &&
      startupHintsRef.current.identity === identity &&
      startupHintsRef.current.hints.srv_byse?.warm === true &&
      freshByseHealthState(identity) !== 'unavailable') return existing.promise;
    // Noop síncrono não cria entry: health já decidia, nada a cachear
    // por 30s (senão o finally roda antes do ref ser atribuído e o
    // noop fica preso no coalesce).
    if (freshByseHealthDecides(identity)) { demoteByseWarmIfUnavailable(identity); return Promise.resolve(true); }
    const entry: { identity: string; at: number; settled: boolean; success: boolean; promise: Promise<boolean> } = {
      identity, at: Date.now(), settled: false, success: false, promise: Promise.resolve(false),
    };
    // Ref antes do IIFE: finally síncrono enxerga a própria entry.
    byseWarmRefreshRef.current = entry;
    entry.promise = (async () => {
      // Decisão final única (normal e catch): sucesso cacheável só
      // com hint final quente e sem negação fresca, mas health
      // fresco available/unavailable já decide mesmo sem sucesso
      // quente. Exceção depois da promoção a warm não pode perder
      // o coalesce de 30s nem declarar BYSE indeciso com health
      // decidido; identity trocada nunca decide/cacheia a antiga.
      const settleByseDecision = () => {
        if (healthIdentityRef.current !== identity) { entry.success = false; return false; }
        const denied = demoteByseWarmIfUnavailable(identity);
        entry.success = !denied && startupHintsRef.current.identity === identity &&
          startupHintsRef.current.hints.srv_byse?.warm === true &&
          freshByseHealthState(identity) !== 'unavailable';
        return entry.success || denied || freshByseHealthDecides(identity);
      };
      try {
        const warmed = await triggerBysePrewarm({ ...input, priority: 'high', debounceMs: 0 });
        if (healthIdentityRef.current !== identity) return false;
        if (warmed !== 'warmed') {
          // Resolve não provou mídia (placeholder/morta/transitório):
          // warm publicado sem prova sai do seletor — listado fica pra
          // cascata interna tentar a cópia da outra fonte. Só health
          // fresco available mantém o Byse visível.
          if (freshByseHealthState(identity) !== 'available' && startupHintsRef.current.identity === identity && startupHintsRef.current.hints.srv_byse?.warm === true) {
            const current = startupHintsRef.current.hints;
            startupHintsRef.current = { identity, hints: { ...current, srv_byse: { ...current.srv_byse, warm: false } } };
            setStartupHints(startupHintsRef.current);
          }
          return demoteByseWarmIfUnavailable(identity) || freshByseHealthDecides(identity);
        }
        // Race: health pode ter negado durante o await — unavailable
        // fresco vence o warmed e não promove hint (senão, expirado o
        // health, o warm ressuscita servidor negado).
        if (demoteByseWarmIfUnavailable(identity)) return true;
        // Resolve provou a mídia: promove o hint a warm já, sem depender
        // do fetch seguinte (que pode falhar ou voltar frio de outro
        // worker) — senão o seletor nunca mostra o BYSE aquecido.
        const beforeFetch = startupHintsRef.current.identity === identity ? startupHintsRef.current.hints : {};
        startupHintsRef.current = { identity, hints: { ...beforeFetch, srv_byse: { ...beforeFetch.srv_byse, listed: true, warm: true } } };
        setStartupHints(startupHintsRef.current);
        const params = new URLSearchParams({ id: String(input.id), type: input.type, s: String(input.season ?? 1), e: String(input.episode ?? 1), name: input.name });
        const deadline = createDeadlineSignal(CLIENT_LOOKUP_DEADLINE_MS.selectorCandidates);
        try {
          const r = await fetch(getApiBaseUrl() + '/api/playback-candidates?' + params, { cache: 'no-store', signal: deadline.signal });
          const d = await r.json().catch(() => null);
          if (r.ok && d?.identity === identity && healthIdentityRef.current === identity && freshByseHealthState(identity) !== 'unavailable') {
            const current = startupHintsRef.current.identity === identity ? startupHintsRef.current.hints : {};
            // Fetch de outro worker pode voltar frio: warm provado de
            // qualquer servidor não rebaixa por merge.
            const merged = demoteDeniedWarm(identity, mergeServerHintsPreservingWarm(current, d.servers || {}));
            startupHintsRef.current = { identity, hints: merged };
            setStartupHints(startupHintsRef.current);
          }
        } catch {} finally { deadline.clear(); }
        // Race no fetch: unavailable fresco rebaixa a promoção e o
        // sucesso não fica cacheado com hint frio/negado.
        if (freshByseHealthState(identity) === 'unavailable' && startupHintsRef.current.identity === identity) {
          const current = startupHintsRef.current.hints;
          startupHintsRef.current = { identity, hints: { ...current, srv_byse: { ...current.srv_byse, warm: false } } };
          setStartupHints(startupHintsRef.current);
        }
        // Fetch que voltou listed=false/frio (ou outro caminho
        // rebaixou) não cacheia sucesso; health fresco que decidiu
        // durante o fetch completa a decisão sem repetir skeleton.
        return settleByseDecision();
      } catch { return settleByseDecision(); } finally {
        entry.settled = true;
        // Noop (health já decidia), abort/discarded/failed não ficam
        // cacheados por 30s: próxima abertura do seletor pode tentar
        // de novo (failed já tem backoff próprio no prewarm).
        if (!entry.success && byseWarmRefreshRef.current === entry) byseWarmRefreshRef.current = null;
      }
    })();
    return entry.promise;
  };
  episodeNavRef.current = { episodeNumbers, availableSeasons, episodeListConfirmed };

  const prepareStartup = async (targetSeason:number,targetEpisode:number,epoch:number,preferred?:string,keys?:string[],refresh=false,userPreferred=false):Promise<string|null|undefined> => {
    startupControllerRef.current?.abort();const controller=new AbortController();startupControllerRef.current=controller;
    const id=String(effectiveMovieId||tmdbId||resolvedId),type=isSeries?'tv':'movie';
    const identity=`${type}:${id}:${type==='tv'?`${targetSeason}:${targetEpisode}`:''}`;
    const cleanName = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '';
    let result;
    try {
      result=await preparePlaybackStartup({id,type,season:targetSeason,episode:targetEpisode,keys:keys||serversRef.current.map(s=>s.key),preferred,userPreferred,name:cleanName,refresh},controller.signal,health=>{
        if(epoch!==serverSelectionEpochRef.current||controller.signal.aborted)return;
        // Merge, nunca sobrescrever: a expansão sondada só sonda as
        // chaves restantes e apagava a prova (available) da fonte
        // original — a cascata esquecia quem tinha o episódio.
        const mergedHealth=healthRef.current.identity===identity?{...healthRef.current.servers,...health}:health;
        healthRef.current={identity,servers:mergedHealth};setServerHealth({identity,servers:mergedHealth});
        demoteStoredHints(identity,mergedHealth);
    const plan=startupPlanRef.current;
        if(plan?.identity===identity){const url=health.srv_byse?.iframeUrl;if(url?.startsWith('/api/byse-proxy-iframe?'))plan.urls.srv_byse=url;}
      });
    } catch (err) {
      // Erro de candidates/probe (não cancelamento): verificação concluiu
      // sem evidência — libera a lista histórica, sem skeleton eterno.
      // Cancelamento/troca de episódio não marca a identity antiga.
      if(epoch===serverSelectionEpochRef.current&&!controller.signal.aborted)setStartupVerifiedIdentity(identity);
      throw err;
    }
    if(epoch!==serverSelectionEpochRef.current||controller.signal.aborted)return null;
    // Publica os hints pro seletor (merge: a expansão tardia sonda só as
    // chaves restantes e não pode apagar a evidência da primeira passada).
    const mergedHints=demoteDeniedWarm(identity,startupHintsRef.current.identity===identity?mergeServerHintsPreservingWarm(startupHintsRef.current.hints,result.hints):result.hints);
    startupHintsRef.current={identity,hints:mergedHints};setStartupHints(startupHintsRef.current);
    // mergedHints é a evidência publicada: seleção/candidatos do result
    // não podem abrir servidor que o health fresco acabou de negar
    // (demote só no hint deixava o selected negado abrindo). Próximo
    // candidato confirmado no mergedHints assume; sem ele, expansão.
    const healthNow=healthRef.current.identity===identity?healthRef.current.servers:{};
    const deniedFresh=(key:string)=>healthNow[key]?.state==='unavailable'&&!isPlaybackHealthExpired(healthNow[key]);
    const selected=result.selected&&deniedFresh(result.selected)
      ? result.candidates.find(key=>key!==result.selected&&!deniedFresh(key)&&serverContentEvidence(key,mergedHints,healthNow)==='confirmed')
      : result.selected;
    if(!selected){
      // Expansão sondada: só quem ficou fora dos candidates por falta de
      // prova (reserva não-sondada/inconclusiva), nunca ausência
      // confirmada (listed=false/unavailable não volta pela expansão).
      const expansionHealth=healthRef.current.identity===identity?healthRef.current.servers:{};
      const remaining=(keys||serversRef.current.map(s=>s.key)).filter(key=>!result.candidates.includes(key)&&serverContentEvidence(key,mergedHints,expansionHealth)!=='absent');
      // Expansão tardia: ainda verificando — skeleton continua até a
      // passada refresh concluir (ela marca a identity no fim). Se já
      // estava verificada, o refresh não volta pro skeleton.
      if(!refresh&&remaining.length){startupExpandedRef.current=true;return prepareStartup(targetSeason,targetEpisode,epoch,preferred,remaining,true,userPreferred);}
      setStartupVerifiedIdentity(identity);
      setActiveIframeUrl(null);setIsLoading(false);setError('Nenhuma fonte respondeu disponível para este conteúdo. Tente novamente.');return null;
    }
    setStartupVerifiedIdentity(identity);
    // Plano da expansão soma ao da abertura (mesma identity): candidates/
    // urls da fonte provada original não somem quando a reserva entra.
    const prevPlan=startupPlanRef.current?.identity===identity?startupPlanRef.current:null;
    startupPlanRef.current={identity,
      candidates:prevPlan?[...new Set([...prevPlan.candidates,...result.candidates])]:result.candidates,
      urls:prevPlan?{...prevPlan.urls,...stampSaimoUrls(result.urls)}:stampSaimoUrls(result.urls),
      hints:mergedHints,
      // Preferência explícita guardada no plano: a cascata
      // (nextStartupKey) lidera a cauda inconclusiva com ela.
      // Expansão sem preferência nova preserva a do plano anterior.
      preferred:userPreferred&&preferred?preferred:prevPlan?.preferred};
    // Se BYSE está listado mas frio (warm=false) e abrimos outro servidor rápido sem esperar 10.5s,
    // aquece o BYSE silenciosamente em background para troca instantânea ou reabertura.
    if (selected !== 'srv_byse' && mergedHints.srv_byse?.listed && !mergedHints.srv_byse?.warm && !isAnimeMedia && Number(id) > 0) {
      void warmByseAndRefreshHints(identity, {
        id: Number(id), type,
        season: type === 'tv' ? targetSeason : undefined,
        episode: type === 'tv' ? targetEpisode : undefined,
        name: cleanName,
      });
    }
    return selected;
  };

  // Refresh da evidência ao abrir o seletor: a abertura aborta probes
  // quando o vencedor sai e a discovery em background completa os hints
  // depois — o seletor ficava só com o ativo (Jogos Vorazes O Final).
  // Re-busca candidates e sonda quem ficou sem prova, mergeando hints/
  // health (mesma evidência da cascata). Throttle por título/episódio.
  // Refresh em voo/concluído por identity: abrir o seletor mostra
  // skeleton até a verificação de TODOS assentar (Near, 2026-12-25:
  // lista parcial com VIP/Watch aparecendo depois não serve — segura
  // o skeleton até ter confirmação de tudo). Throttle só pula quando
  // a última verificação CONCLUIU há <30s (evidência completa); em
  // voo, reabrir só mantém o skeleton, sem duplicar sondas.
  const selectorRefreshRef = useRef<{ identity: string; at: number; settled: boolean }>({ identity: '', at: 0, settled: true });
  const [selectorVerifyingIdentity, setSelectorVerifyingIdentity] = useState<string>('');
  // Seletor aberto de verdade (skin avisa abrir/fechar): identity
  // trocando com o seletor fechado — ou player fechado — não dispara
  // refresh/sondas à toa; a próxima abertura verifica sob skeleton.
  const selectorOpenRef = useRef(false);
  // Última chave identity+selected refrescada: troca de identity ou
  // de servidor com o seletor aberto re-verifica (callbacks da skin
  // estabilizados não fazem mais esse papel por churn), sem loop —
  // run incompleto assentando não re-dispara pra mesma chave.
  const selectorRefreshKeyRef = useRef('');
  const refreshSelectorEvidence = useCallback(() => {
    if (!isOpenRef.current || !selectorOpenRef.current) { setSelectorVerifyingIdentity(''); return; }
    const identity = healthIdentityRef.current;
    const id = String(effectiveMovieId || tmdbId || resolvedId || '');
    // Selected pela REF (rodada 15), igual ao resto da função:
    // closure do render ainda em srv_download logo após a ref
    // trocar saía cedo gravando a chave nova (efeito não
    // re-disparava); na direção inversa vazava candidates/sondas
    // entrando em srv_download.
    if (!id || selectedServerKeyRef.current === 'srv_download') {
      selectorRefreshKeyRef.current = `${identity}:${selectedServerKeyRef.current}`;
      setSelectorVerifyingIdentity(''); return;
    }
    const now = Date.now();
    const previous = selectorRefreshRef.current;
    if (previous.identity === identity && !previous.settled) {
      // Coalesce NÃO marca a chave do selected novo: evidência do
      // run em voo foi fechada pro selected antigo; quando o
      // verifying limpar, o efeito vê a chave diferente e
      // reavalia (throttle se completo, novo run se incompleto).
      setSelectorVerifyingIdentity(identity);
      return;
    }
    selectorRefreshKeyRef.current = `${identity}:${selectedServerKeyRef.current}`;
    // Throttle de 30s só vale com evidência AINDA completa: hint novo
    // (discovery em background) listado frio, health expirado ou BYSE
    // frio sem decisão furam o throttle — senão reabrir mostrava lista
    // parcial como final e o BYSE nunca era tentado de novo.
    const healthNow = healthRef.current.identity === identity ? healthRef.current.servers : {};
    // Warm negado por health unavailable fresco rebaixa já na abertura
    // (inclusive BYSE quente, que nem entra na decisão): expirado o
    // health, warm velho não ressuscita servidor negado no seletor.
    demoteStoredHints(identity, healthNow);
    const hintsNow = startupHintsRef.current.identity === identity ? startupHintsRef.current.hints : {};
    const byseUndecided = !isAnimeMedia && !!hintsNow.srv_byse?.listed && !hintsNow.srv_byse?.warm &&
      selectedServerKeyRef.current !== 'srv_byse' && selectedServerKeyRef.current !== 'srv_download' &&
      Number(id) > 0 && !freshByseHealthDecides(identity);
    const evidenceIncomplete = byseUndecided || selectorEvidenceProbeKeys(
      serversRef.current.map(srv => srv.key), selectedServerKeyRef.current, hintsNow, healthNow, now,
      { forceUnknown: true },
    ).length > 0;
    if (previous.identity === identity && previous.settled && now - previous.at < 30000 && !evidenceIncomplete) { setSelectorVerifyingIdentity(''); return; }
    const run = { identity, at: now, settled: false };
    selectorRefreshRef.current = run;
    setSelectorVerifyingIdentity(identity);
    const cleanName = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '';
    const params = new URLSearchParams({ id, type: isSeries ? 'tv' : 'movie', s: String(season), e: String(episode), name: cleanName });
    void (async () => {
      // Completo só se candidates + TODAS as sondas + decisão BYSE
      // assentaram NESTA identity: identity trocada no meio (e de
      // volta), erro de rede ou BYSE sem decisão não armam o throttle
      // de 30s — próxima abertura tenta de novo.
      let complete = false;
      try {
        const fetchCandidates = async (): Promise<boolean> => {
          const candidatesDeadline = createDeadlineSignal(CLIENT_LOOKUP_DEADLINE_MS.selectorCandidates);
          try {
            const r = await fetch(getApiBaseUrl() + '/api/playback-candidates?' + params, { cache: 'no-store', signal: candidatesDeadline.signal });
            const d = await r.json().catch(() => null);
            if (!r.ok || d?.identity !== identity || healthIdentityRef.current !== identity) return false;
            const current = startupHintsRef.current.identity === identity ? startupHintsRef.current.hints : {};
            const merged = demoteDeniedWarm(identity, mergeServerHintsPreservingWarm(current, d.servers || {}));
            startupHintsRef.current = { identity, hints: merged };
            setStartupHints(startupHintsRef.current);
            return true;
          } catch { return false; } finally { candidatesDeadline.clear(); }
        };
        const probeKeys = async (keys: string[]): Promise<boolean> => {
          const results = await Promise.all(keys.map(async (key) => {
            const healthDeadline = createDeadlineSignal(CLIENT_LOOKUP_DEADLINE_MS.selectorHealth);
            try {
              const r = await fetch(getApiBaseUrl() + '/api/playback-health?' + params + '&startup=1&servers=' + encodeURIComponent(key), { cache: 'no-store', signal: healthDeadline.signal });
              const d = await r.json().catch(() => null);
              const value = d?.servers?.[key];
              if (!r.ok || d?.identity !== identity || !value || healthIdentityRef.current !== identity) return false;
              const mergedHealth = { ...(healthRef.current.identity === identity ? healthRef.current.servers : {}), [key]: value };
              healthRef.current = { identity, servers: mergedHealth };
              setServerHealth({ identity, servers: mergedHealth });
              demoteStoredHints(identity, mergedHealth);
              return true;
            } catch { return false; } finally { healthDeadline.clear(); }
          }));
          return results.every(Boolean);
        };
        const keysNeedingProbe = () => selectorEvidenceProbeKeys(
          serversRef.current.map(srv => srv.key),
          selectedServerKeyRef.current,
          startupHintsRef.current.identity === identity ? startupHintsRef.current.hints : {},
          healthRef.current.identity === identity ? healthRef.current.servers : {},
          Date.now(), { forceUnknown: true },
        );
        // Candidates e sondas em PARALELO (antes candidates serial
        // segurava as sondas: até 5s + orçamento do health somados —
        // era parte da demora que o Near viu). Sonda quem já se sabe
        // sem prova; depois do candidates, só quem ficou novo.
        // BYSE listado frio não é prova (resolve pode dar 502 com fileId de
        // catálogo — Harry Potter S1E1): decide resolvendo de verdade via
        // prewarm e relê candidates; só entra no seletor se ficar warm.
        // Selected relido da ref a cada chamada: o closure capturou o
        // valor de antes do await e o usuário pode ter trocado no meio.
        // Dispara JÁ se o hint frio já é conhecido (paralelo a candidates
        // e sondas — serializar somava o resolve inteiro ao skeleton) e
        // de novo depois do candidates se o hint só apareceu nele; o
        // coalesce por identity impede duplicar. Skeleton só cai com a
        // decisão assentada, senão o BYSE aparecia depois da lista.
        let byseDecision: Promise<boolean> | null = null;
        const startByseDecision = () => {
          if (byseDecision) return byseDecision;
          const selectedNow = selectedServerKeyRef.current;
          const byseHint = startupHintsRef.current.identity === identity ? startupHintsRef.current.hints.srv_byse : undefined;
          if (!isAnimeMedia && byseHint?.listed && !byseHint.warm && selectedNow !== 'srv_byse' && selectedNow !== 'srv_download' && Number(id) > 0 && !freshByseHealthDecides(identity)) {
            byseDecision = warmByseAndRefreshHints(identity, {
              id: Number(id), type: isSeries ? 'tv' : 'movie',
              season: isSeries ? season : undefined, episode: isSeries ? episode : undefined,
              name: cleanName,
            });
          }
          return byseDecision;
        };
        const firstKeys = keysNeedingProbe();
        const probed = new Set(firstKeys);
        startByseDecision(); // em voo em paralelo; aguardado só no fim
        const [candidatesOk, firstProbesOk] = await Promise.all([fetchCandidates(), probeKeys(firstKeys)]);
        if (healthIdentityRef.current !== identity) return;
        const remainingKeys = keysNeedingProbe().filter(key => !probed.has(key));
        remainingKeys.forEach(key => probed.add(key));
        // Decisão BYSE com teto: resolve pendurado não segura o
        // skeleton pra sempre (fechar/reabrir coalescia no run
        // unsettled). Timeout = incompleto, sem matar o prewarm de
        // background compartilhado; próxima abertura tenta de novo.
        const byseDecisionBounded = () => {
          const decision = startByseDecision();
          if (!decision) return Promise.resolve(true);
          return Promise.race([
            decision,
            new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), CLIENT_LOOKUP_DEADLINE_MS.selectorHealth); }),
          ]);
        };
        const [byseOk, remainingProbesOk] = await Promise.all([
          byseDecisionBounded(), probeKeys(remainingKeys),
        ]);
        // O fetch do warm BYSE pode revelar hint novo listado frio
        // depois da rodada acima: sonda os recém-chegados antes de
        // soltar o skeleton (limitado, sem loop de discovery).
        let extraProbesOk = true;
        for (let round = 0; round < 3; round++) {
          if (healthIdentityRef.current !== identity) return;
          const extraKeys = keysNeedingProbe().filter(key => !probed.has(key));
          if (!extraKeys.length) break;
          extraKeys.forEach(key => probed.add(key));
          if (!await probeKeys(extraKeys)) extraProbesOk = false;
        }
        // Teto de rodadas não declara completo sem re-checar: hint
        // novo listado frio, BYSE que só apareceu listado depois ou
        // troca de selected no meio deixam evidência incompleta —
        // throttle não arma e a próxima abertura tenta de novo.
        const lateKeys = keysNeedingProbe().filter(key => !probed.has(key));
        const lateByseHint = startupHintsRef.current.identity === identity ? startupHintsRef.current.hints.srv_byse : undefined;
        const lateByseUndecided = !isAnimeMedia && !!lateByseHint?.listed && !lateByseHint?.warm &&
          selectedServerKeyRef.current !== 'srv_byse' && selectedServerKeyRef.current !== 'srv_download' &&
          Number(id) > 0 && !freshByseHealthDecides(identity);
        complete = candidatesOk && firstProbesOk && remainingProbesOk && extraProbesOk && byseOk &&
          lateKeys.length === 0 && !lateByseUndecided &&
          healthIdentityRef.current === identity;
      } catch {
        complete = false;
      } finally {
        run.settled = true;
        run.at = complete ? Date.now() : 0;
        // Só a corrida vigente limpa o skeleton: refresh de identity
        // antiga assentando não libera a verificação da nova.
        if (selectorRefreshRef.current === run) {
          setSelectorVerifyingIdentity(current => current === identity ? '' : current);
        }
      }
    })();
  }, [effectiveMovieId, tmdbId, resolvedId, title, isSeries, isAnimeMedia, season, episode, selectedServerKey]);
  const handleServersModalOpen = useCallback(() => {
    selectorOpenRef.current = true;
    refreshSelectorEvidence();
  }, [refreshSelectorEvidence]);
  const handleServersModalClose = useCallback(() => {
    selectorOpenRef.current = false;
    // Fechar não deixa loading preso (voz/lista) até o run assentar;
    // reabrir em voo coalesce e o skeleton volta.
    setSelectorVerifyingIdentity('');
  }, []);
  // Identity/selected trocou com o seletor aberto: a nova chave
  // também verifica sob skeleton, em vez de mostrar lista parcial
  // dela quando a corrida antiga assenta. A chave refrescada evita
  // loop quando o run assenta incompleto. Seletor fechado: nada
  // dispara, mas verifying de identity antiga não bloqueia a atual
  // (loading sem identity travava até o comando de voz) — limpa; o
  // finally do run antigo já não limpa o da nova.
  useLayoutEffect(() => {
    if (!isOpen) return;
    if (!selectorOpenRef.current) {
      if (selectorVerifyingIdentity && selectorVerifyingIdentity !== healthIdentity) {
        setSelectorVerifyingIdentity('');
      }
      return;
    }
    if (selectorRefreshKeyRef.current !== `${healthIdentity}:${selectedServerKey}`) {
      refreshSelectorEvidence();
    }
  }, [isOpen, healthIdentity, selectedServerKey, selectorVerifyingIdentity, refreshSelectorEvidence]);

  // Pré-aquecimento silencioso do PRÓXIMO episódio enquanto o usuário assiste uma série:
  // ao avançar (ex.: E7 -> E8), a fonte já chega quente sem travar na tela preta.
  // Servidor atual MixDrop/StreamTape/recente aquece NESSE provedor; os
  // demais seguem aquecendo o BYSE como antes.
  const prewarmedNextEpKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const provider = prewarmProviderForServerKey(selectedServerKey);
    if (!isOpen || !isSeries || error || !activeIframeUrl) return;
    if (isAnimeMedia && provider !== 'anidigital' && provider !== 'meusanimes') return;
    const targetId = Number(effectiveMovieId || tmdbId || resolvedId);
    if (!Number.isInteger(targetId) || targetId < 1) return;
    // Próximo DISPONÍVEL (temporada com buraco: E3 -> E5, não o E4 ausente;
    // fim de temporada -> E1 da próxima, que antes não era pré-aquecido)
    const warmTarget = episodeListConfirmed
      ? nextEpisodeTarget({ season, episode, episodeNumbers, availableSeasons })
      : null;
    if (!warmTarget) return;
    // Modo avião / próximo já baixado: prewarm de rede é gasto à toa.
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (getOfflineEpisodeIndex(targetId)[warmTarget.season]?.includes(warmTarget.episode)) return;
    const nextEp = warmTarget.episode;
    const nextKey = `${provider || 'byse'}:${targetId}:${warmTarget.season}:${nextEp}`;
    if (prewarmedNextEpKeyRef.current === nextKey) return;
    const cleanName = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '';
    const timer = setTimeout(() => {
      if (error || !isOpen) return;
      prewarmedNextEpKeyRef.current = nextKey;
      if (provider) {
        triggerNextEpisodePrewarm({
          provider,
          id: targetId,
          season: warmTarget.season,
          episode: nextEp,
          name: cleanName,
          priority: 'high',
        });
      } else {
        triggerBysePrewarm({
          id: targetId,
          type: 'tv',
          season: warmTarget.season,
          episode: nextEp,
          name: cleanName,
          priority: 'high',
        });
      }
    }, 45000); // TV: nao competir com enchimento do buffer inicial; warm dura 2h
    return () => clearTimeout(timer);
  }, [isOpen, isSeries, isAnimeMedia, error, activeIframeUrl, effectiveMovieId, tmdbId, resolvedId, season, episode, totalSeasonEpisodes, episodeNumbers, availableSeasons, episodeListConfirmed, title, selectedServerKey]);


  // ── Transição de próximo episódio (padrão Netflix) ─────────────────────
  // Sem iframe oculto pré-carregado: o ticket health→iframe é single-use
  // (TTL 90s) e seria consumido pelo frame oculto; watchdog/postMessage
  // assumem UM frame (isTrustedPlayerEvent compara com iframeRef); um
  // segundo player decodificando no mobile vaza áudio/bateria e provedores
  // com sessão/rate-limit (Vidara) contariam duas sessões. Em vez disso:
  // fonte resolvida (warm) + startup probe/ticket preparados perto do fim
  // (prepare) + cobertura "A seguir" — swap direto sem re-probe, com
  // fallback completo se a fonte preparada falhar (startupPlanRef).
  // Pausa intencional vigente p/ a fonte atual: host pausado (guest),
  // troca manual pausada ainda não confirmada (pendingManualPause) ou
  // registro da skin/troca de episódio/pausedReady. É o que separa
  // "parado porque pediram" de autoplay bloqueado/fonte morta.
  const hasIntentionalPause = useCallback((): boolean => {
    if (watchPartyRoleRef.current === "guest" && watchPartyHostPausedRef.current) return true;
    const now = Date.now();
    const pending = pendingManualPauseRef.current;
    if (pending && pending.identity === healthIdentityRef.current &&
        pending.serverKey === selectedServerKeyRef.current &&
        now - pending.requestedAtMs <= 90_000) return true;
    const record = intentionalPauseRef.current;
    if (!record) return false;
    if (record.expiresAtMs !== null && now > record.expiresAtMs) return false;
    if (record.identity !== null && record.identity !== healthIdentityRef.current) return false;
    if (record.serverKey !== null && record.serverKey !== selectedServerKeyRef.current) return false;
    return true;
  }, []);

  const finishTransition = (outcome: TransitionOutcome) => {
    const active = transitionRef.current;
    if (!active) return;
    transitionRef.current = null;
    setTransitionCover(null);
    const detail = buildTransitionTelemetry({
      serverKey: selectedServerKeyRef.current,
      transitionMs: Date.now() - active.startedAt,
      outcome,
      prepared: active.prepared,
      trigger: active.trigger,
      markerUsed: active.markerUsed,
    });
    console.info("[VideoPlayerModal] Transição de episódio", detail);
    try { window.dispatchEvent(new CustomEvent(TRANSITION_TELEMETRY_EVENT, { detail })); } catch {}
    // Coleta agregada (faixa/servidor/preparado/desfecho, sem título/
    // usuário) no mesmo canal com teto do play-telemetry; leitura no
    // Byte do admin (playHealth.transitions).
    sendTransitionTelemetry(detail);
  };
  finishTransitionRef.current = finishTransition;

  const beginEpisodeTransition = (targetSeason: number, targetEpisode: number) => {
    if (!isSeries || (targetSeason === season && targetEpisode === episode)) return;
    const active = transitionRef.current;
    if (active && active.season === targetSeason && active.episode === targetEpisode) return;
    // Troca manual p/ outro alvo: plano preparado do alvo antigo é lixo.
    if (preparedNextRef.current && preparedNextRef.current.identity !== `tv:${effectiveMovieId || tmdbId || resolvedId}:${targetSeason}:${targetEpisode}`) {
      preparedNextRef.current = null;
      discardNextPrefetch();
    }
    transitionRef.current = {
      season: targetSeason,
      episode: targetEpisode,
      startedAt: Date.now(),
      prepared: false,
      trigger: nextTransitionTriggerRef.current,
      markerUsed: creditsMarkerRef.current.startSec !== null,
    };
    // Alvo real da garantia de autoplay (finale pode virar próxima
    // temporada dentro da navegação, longe do alvo pedido).
    if (advanceAutoplayRef.current) {
      advanceAutoplayRef.current.season = targetSeason;
      advanceAutoplayRef.current.episode = targetEpisode;
    }
    nextTransitionTriggerRef.current = "manual";
    setTransitionCover({ season: targetSeason, episode: targetEpisode, prepared: false });
  };

  const consumePreparedStartup = (targetSeason: number, targetEpisode: number): PreparedNextStartup | null => {
    const plan = preparedNextRef.current;
    preparedNextRef.current = null;
    if (!canConsumePrepared(plan, { season: targetSeason, episode: targetEpisode }, Date.now())) return null;
    // Plano de outro título com mesmo S:E nunca é consumido aqui.
    if (plan.identity !== `tv:${effectiveMovieId || tmdbId || resolvedId}:${targetSeason}:${targetEpisode}`) return null;
    // Usuário trocou de servidor depois do prepare: o próximo episódio
    // segue o servidor novo (startup completo), não o plano antigo.
    if (plan.preferredServerKey !== selectedServerKeyRef.current) return null;
    // Publica hints/health do alvo: seletor só-com-conteúdo e fallback
    // enxergam a mesma evidência de um startup normal, sem re-probe.
    startupHintsRef.current = { identity: plan.identity, hints: demoteDeniedWarmHints(plan.hints, plan.health || {}) };
    setStartupHints(startupHintsRef.current);
    setStartupVerifiedIdentity(plan.identity);
    if (plan.health) {
      healthRef.current = { identity: plan.identity, servers: plan.health };
      setServerHealth({ identity: plan.identity, servers: plan.health });
    }
    if (transitionRef.current) {
      transitionRef.current.prepared = true;
      setTransitionCover({ season: targetSeason, episode: targetEpisode, prepared: true });
    }
    return plan;
  };

  const resolveEpisodeResumeTime = (targetSeason: number, targetEpisode: number): number => {
    pendingSeekRef.current = null;
    userSeekedRef.current = false;
    // Clicar no episódio atual no drawer continua reiniciando do início.
    if (targetSeason === season && targetEpisode === episode) {
      armResumePlan({ savedTimeSec: 0, cold: true, label: `episode:${targetSeason}:${targetEpisode}` });
      return 0;
    }
    try {
      const saved = getSavedEpisodeResume(
        { id: resolvedId, tmdbId: effectiveMovieId || tmdbId, imdbId },
        targetSeason,
        targetEpisode,
      );
      const savedItem = lookupSavedPlayback(targetSeason, targetEpisode);
      const savedTime = saved?.currentTime ?? savedItem?.currentTime ?? 0;
      const savedDuration = savedItem?.duration ?? null;
      // Concluído unificado (>=95% ou restam <60s): não retoma nos créditos.
      if (savedItem?.completed || isCompletedPosition(savedTime, savedDuration)) {
        armResumePlan({ savedTimeSec: 0, cold: true, label: `episode:${targetSeason}:${targetEpisode}` });
        return 0;
      }
      // Retomada fria do episódio-alvo: recua ~5s se posição >10s;
      // duração salva fica no plano p/ proporcional se o corte divergir.
      armResumePlan({
        savedTimeSec: savedTime,
        savedDurationSec: savedDuration,
        cold: true,
        label: `episode:${targetSeason}:${targetEpisode}`,
      });
      return coldResumePosition(resolveTransitionResumeSeconds(savedTime, savedDuration));
    } catch {
      armResumePlan({ savedTimeSec: 0, cold: true, label: `episode:${targetSeason}:${targetEpisode}` });
      return 0;
    }
  };

  const nextEpisodeNavTarget = () => {
    const nav = episodeNavRef.current;
    // Tocando download/sem rede: próximo é o próximo BAIXADO (virada
    // de temporada com buraco pula p/ o primeiro baixado dela, nunca
    // E1 inexistente); sem próximo baixado, sem countdown.
    const offlineId = Number(effectiveMovieId || tmdbId || resolvedId);
    const offlineIndex = Number.isInteger(offlineId) && offlineId > 0
      ? getOfflineEpisodeIndex(offlineId)
      : null;
    const useOffline = isOfflineMediaRef.current ||
      (typeof navigator !== 'undefined' && navigator.onLine === false);
    if (useOffline) {
      // Sem próximo baixado (índice vazio inclusive): sem alvo — antes
      // caía no episódio online e o countdown em modo avião avançava
      // p/ um episódio que só terminaria em erro de rede.
      return nextEpisodeTarget({
        season, episode,
        episodeNumbers: nav.episodeNumbers,
        availableSeasons: nav.availableSeasons,
        offlineIndex: offlineIndex ?? {},
      });
    }
    // Sem lista CONFIRMADA o alvo é desconhecido (null) em todas as
    // superfícies — countdown, card, voz, tecla e MediaSession. Antes
    // inventava episódio+1 (finale sem lista avançava p/ inexistente)
    // e divergia do card da skin.
    if (!nav.episodeListConfirmed) return null;
    return nextEpisodeTarget({ season, episode, episodeNumbers: nav.episodeNumbers, availableSeasons: nav.availableSeasons });
  };

  const warmNextEpisodeSource = (target: { season: number; episode: number }) => {
    const targetId = Number(effectiveMovieId || tmdbId || resolvedId);
    if (!Number.isInteger(targetId) || targetId < 1) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (getOfflineEpisodeIndex(targetId)[target.season]?.includes(target.episode)) return;
    const provider = prewarmProviderForServerKey(selectedServerKey);
    if (isAnimeMedia && provider !== 'anidigital' && provider !== 'meusanimes') return;
    const cleanName = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '';
    if (provider) {
      void triggerNextEpisodePrewarm({ provider, id: targetId, season: target.season, episode: target.episode, name: cleanName, priority: 'high' });
    } else {
      void triggerBysePrewarm({ id: targetId, type: 'tv', season: target.season, episode: target.episode, name: cleanName, priority: 'high' });
    }
  };

  // Startup probe do PRÓXIMO episódio em background, sem tocar no estado
  // do episódio atual (health/hints/verified só são publicados no swap,
  // em consumePreparedStartup). Mesmo servidor preferido e mesma ordem
  // PT-BR do prepareStartup normal.
  const prepareNextEpisodeStartup = (target: { season: number; episode: number }) => {
    const id = String(effectiveMovieId || tmdbId || resolvedId);
    if (!id || id === 'undefined' || id === 'null') return;
    // Tocando download local: probe de rede do próximo só faz sentido
    // se ele NÃO estiver baixado e houver rede. Baixado/modo avião =
    // nada de rede (a troca resolve local em tryOfflineEpisode).
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    if (getOfflineEpisodeIndex(Number(id))[target.season]?.includes(target.episode)) return;
    const identity = `tv:${id}:${target.season}:${target.episode}`;
    const key = `${identity}:${selectedServerKey}`;
    // Plano fresco (< PREPARE_RENEW_MS) não re-prepara; envelhecido na
    // janela final, renova por cima (o plano antigo fica consumível até
    // o novo chegar — ticket de 90s, consumo até 75s).
    const existingPlan = preparedNextRef.current;
    if (existingPlan && existingPlan.identity === identity &&
        existingPlan.preferredServerKey === selectedServerKey &&
        Date.now() - existingPlan.preparedAt < PREPARE_RENEW_MS) return;
    if (prepareNextInFlightRef.current?.key === key) return;
    prepareNextInFlightRef.current?.controller.abort();
    const controller = new AbortController();
    prepareNextInFlightRef.current = { key, controller };
    const cleanName = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '';
    let capturedHealth: ServerHealthMap | undefined;
    preparePlaybackStartup(
      { id, type: 'tv', season: target.season, episode: target.episode, keys: serversRef.current.map(srv => srv.key), preferred: selectedServerKey, userPreferred: false, preferenceStrength: 'continuity', name: cleanName },
      controller.signal,
      health => { capturedHealth = health; },
    ).then(result => {
      if (controller.signal.aborted) return;
      if (prepareNextInFlightRef.current?.key === key) prepareNextInFlightRef.current = null;
      if (!result.selected) {
        // Sem fonte confirmada agora: o cooldown de tentativa agenda o
        // retry (encurtado perto do fim); startup completo no swap
        // continua sendo o caminho.
        return;
      }
      preparedNextRef.current = {
        identity,
        season: target.season,
        episode: target.episode,
        selected: result.selected,
        candidates: result.candidates,
        urls: stampSaimoUrls(result.urls),
        hints: result.hints,
        health: capturedHealth,
        preferredServerKey: selectedServerKey,
        preparedAt: Date.now(),
      };
      // Fonte confirmada: pré-busca legenda externa (se o usuário usa
      // e o servidor escolhido não tem legenda própria) + foto grande
      // da cobertura, na mesma janela e com as mesmas travas da
      // preparação (saveData/2G/aba oculta não pré-buscam; baixado nem
      // chega aqui). Renovação do plano não repete: dedupe nos caches.
      {
        const connection = (typeof navigator !== 'undefined' && (navigator as any).connection) || null;
        const prefs = playerPrefsRef.current;
        const decision = decideNextEpisodePrefetch({
          sourcePrepared: true,
          online: typeof navigator === 'undefined' || navigator.onLine !== false,
          visible: typeof document === 'undefined' || document.visibilityState === 'visible',
          saveData: connection?.saveData === true,
          effectiveType: connection?.effectiveType,
          subtitleWanted: prefs.subtitleLanguage ? prefs.subtitleEnabled : isAnimeMedia,
          selectedServerKey: result.selected,
          selectedAudio: capturedHealth?.[result.selected]?.audio ??
            audioFromPriority(result.hints[result.selected]?.audioPriority),
        });
        const targetEp = seasonDataRef.current?.season_number === target.season
          ? seasonDataRef.current.episodes?.find(ep => ep.episode_number === target.episode)
          : undefined;
        const coverImageUrl = targetEp?.still_path
          ? `https://image.tmdb.org/t/p/w780${targetEp.still_path}`
          : (backdropUrl || posterUrl || imageUrl || '');
        if (decision.image && coverImageUrl) prefetchTransitionImage(coverImageUrl);
        const numericId = Number(id);
        if (decision.subtitle && Number.isInteger(numericId) && numericId > 0) {
          prefetchSubtitleLookup({ tmdbId: numericId, season: target.season, episode: target.episode });
        }
        if ((decision.image && coverImageUrl) || decision.subtitle) {
          nextPrefetchRef.current = {
            identity, tmdbId: numericId, season: target.season, episode: target.episode, imageUrl: coverImageUrl,
          };
        }
      }
    }).catch(() => {
      if (prepareNextInFlightRef.current?.key === key) prepareNextInFlightRef.current = null;
      // Falha: cooldown de tentativa agenda o retry, sem martelar.
    });
  };

  // Tick de perto-do-fim (status do player): marcador de créditos opcional,
  // warm/prepare adaptativos por tempo restante real e countdown só nos
  // últimos segundos reais (ou no início real dos créditos, com marcador).
  const maybeNearEnd = (currentTime: number, duration: number, isPaused: boolean | undefined, isBuffering?: boolean, playbackRate?: number) => {
    if (!isOpen || !isSeries || error) return;
    const tickRemaining = remainingSeconds(currentTime, duration);
    const nowMs = Date.now();
    if (tickRemaining !== null && tickRemaining > COUNTDOWN_LEAD_SECONDS + 2 && nowMs - lastNearEndTickRef.current < 1000) return;
    lastNearEndTickRef.current = nowMs;
    // Marcadores intro/recap/créditos (consenso multi-fonte): consulta
    // assíncrona por episódio quando a duração real é conhecida, mesmo
    // sem próximo episódio (abertura/recap existem no último também);
    // falha silenciosa e playback nunca espera por ela.
    // Servidor/corte entram na chave: trocar de servidor (outro corte/
    // duração) invalida intro/créditos do anterior em vez de reusar
    // marcador de outra versão. Duração em bucket de 5s anti-jitter.
    // imdbId nem sempre vem do chamador (hero/continuar assistindo):
    // os detalhes da série que o modal já busca trazem imdb_id via
    // external_ids do TMDB — sem isto as fontes por IMDb nunca eram
    // consultadas em série. Só aceita se for da MESMA obra.
    const markerImdbId = imdbId || (seriesDetails && Number(seriesDetails.id) === Number(effectiveMovieId || tmdbId) ? seriesDetails.imdb_id : undefined);
    const markerKey = `${effectiveMovieId || tmdbId || resolvedId}:${season}:${episode}:${selectedServerKey}:${markerImdbId || ""}:${Number.isFinite(duration) && duration > 0 ? Math.round(duration / 5) : 0}`;
    if (creditsMarkerRef.current.key !== markerKey) {
      creditsMarkerRef.current = { key: markerKey, startSec: null, requested: false };
      setCreditsStartSec(null);
      setMarkerSkipSegments([]);
      setProviderIntro(null);
      introMarkerRef.current = null;
    }
    if (!creditsMarkerRef.current.requested && Number.isFinite(duration) && duration >= 60) {
      creditsMarkerRef.current.requested = true;
      // Marcadores são indexados na numeração TMDB/IMDb, mas o app
      // exibe a da fonte: série por partes (Black Clover fonte T5E2 =
      // TMDB T2E2) consultava temporada inexistente nas fontes de
      // marcador e o "Pular abertura" nunca aparecia. Mapear antes;
      // a chave de cache do marcador também nasce da numeração certa
      // (negativo antigo da numeração errada fica órfão, sem uso).
      const markerEpisode = mapSourceEpisodeToTmdb(effectiveMovieId || tmdbId || null, season, episode);
      const markerQuery = {
        tmdbId: effectiveMovieId || tmdbId || null,
        imdbId: markerImdbId || null,
        season: markerEpisode.season,
        episode: markerEpisode.episode,
        durationSec: duration,
      };
      // Offline/sem rede: marcador só do cache local, sem fetch —
      // countdown/pular abertura seguem funcionando no modo avião.
      if (isOfflineMediaRef.current || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        const cached = readEpisodeSegmentsCache(markerQuery);
        if (cached && creditsMarkerRef.current.key === markerKey) {
          creditsMarkerRef.current.startSec = cached.credits?.startSec ?? null;
          setCreditsStartSec(cached.credits?.startSec ?? null);
          setMarkerSkipSegments(mergeSkipSegments([cached.recap, cached.intro, cached.preview]));
        }
      } else void fetchEpisodeSegments(markerQuery).then(segments => {
        if (creditsMarkerRef.current.key === markerKey) {
          creditsMarkerRef.current.startSec = segments.credits?.startSec ?? null;
          setCreditsStartSec(segments.credits?.startSec ?? null);
          setMarkerSkipSegments(mergeSkipSegments([segments.recap, segments.intro, segments.preview]));
        }
      }).catch(() => {});
    }
    const target = nextEpisodeNavTarget();
    if (!target) return;
    const remaining = remainingSeconds(currentTime, duration);
    if (remaining === null) return;
    // Seek p/ longe do fim: rearma countdown cancelado e descarta plano
    // preparado (ticket venceria antes do novo fim). Histerese: só com
    // salto real de remaining + ticks sustentados longe do fim — um
    // tick espúrio (tempo 0, duração oscilando, buffering) não derruba
    // o countdown nem faz o card da skin piscar no vão, e playback
    // normal em créditos longos (remaining de minutos) não é seek:
    // sem o salto, o countdown dos créditos era cancelado/reiniciado
    // a cada ~3 ticks e só avançava faltando ~12s. Enquanto não
    // confirma, congela.
    const inCredits = isInCredits(currentTime, creditsMarkerRef.current.startSec);
    const previousRemaining = prevRemainingRef.current?.key === nextEpisodeIdentityKey
      ? prevRemainingRef.current.remaining
      : null;
    seekBackStreakRef.current = nextSeekBackStreak(seekBackStreakRef.current, remaining, {
      previousRemaining,
      inCredits,
    });
    prevRemainingRef.current = { key: nextEpisodeIdentityKey, remaining };
    if (isSeekBackConfirmed(seekBackStreakRef.current)) {
      seekBackStreakRef.current = 0;
      lastSeekBackRef.current = { at: nowMs, remainingSec: remaining };
      handledEndedKeyRef.current = "";
      // Rewind curto cancela a conta, mas o "Cancelar" só rearma
      // faltando >30s e fora dos créditos (senão o countdown renascia
      // contra o usuário dentro dos créditos longos).
      const dismissedHere = countdownDismissedForRef.current === nextEpisodeIdentityKey;
      const rearmDismissed = shouldRearmDismissedCountdown(remaining, inCredits);
      if (dismissedHere && rearmDismissed) {
        countdownDismissedForRef.current = "";
      }
      if (!dismissedHere || rearmDismissed) {
        setNextCardLatchKey((prev) => (prev === nextEpisodeIdentityKey ? "" : prev));
      }
      if (autoplayCountdownRef.current) setAutoplayCountdown(null);
      setCountdownFrozenStable(false);
    }
    if (shouldDiscardPrepared({ currentTime, duration, hasPrepared: Boolean(preparedNextRef.current) })) {
      preparedNextRef.current = null;
      discardNextPrefetch();
      nearEndPrepareAttemptRef.current = { key: "", at: 0 };
      nearEndWarmKeyRef.current = "";
    }
    // Plano de outro alvo/servidor não serve p/ este tick (troca manual,
    // troca de servidor): descarta p/ preparar o alvo certo já nesta janela.
    if (preparedNextRef.current &&
        (preparedNextRef.current.identity !== `tv:${effectiveMovieId || tmdbId || resolvedId}:${target.season}:${target.episode}` ||
         preparedNextRef.current.preferredServerKey !== selectedServerKey)) {
      // Troca manual de servidor/alvo: plano e pré-busca caem juntos;
      // a nova preparação pré-busca de novo p/ o servidor novo.
      preparedNextRef.current = null;
      discardNextPrefetch();
    }
    const connection = (typeof navigator !== 'undefined' && (navigator as any).connection) || null;
    const decision = decideNextEpisodePreload({
      currentTime,
      duration,
      paused: isPaused === true,
      visible: typeof document === 'undefined' || document.visibilityState === 'visible',
      saveData: connection?.saveData === true,
      effectiveType: connection?.effectiveType,
      hasTarget: true,
      autoplayNext: playerPrefsRef.current.autoplayNext,
      creditsStartSec: creditsMarkerRef.current.startSec,
      preparedAgeMs: preparedNextRef.current ? nowMs - preparedNextRef.current.preparedAt : null,
      prepareInFlight: Boolean(prepareNextInFlightRef.current),
    });
    const targetKey = `${effectiveMovieId || tmdbId || resolvedId}:${target.season}:${target.episode}:${selectedServerKey}`;
    if (decision === 'warm' && nearEndWarmKeyRef.current !== targetKey) {
      nearEndWarmKeyRef.current = targetKey;
      warmNextEpisodeSource(target);
    }
    if (decision === 'prepare') {
      if (nearEndWarmKeyRef.current !== targetKey) {
        nearEndWarmKeyRef.current = targetKey;
        warmNextEpisodeSource(target);
      }
      if (shouldAttemptPrepare({
        nowMs,
        lastAttemptAtMs: nearEndPrepareAttemptRef.current.at,
        lastAttemptKey: nearEndPrepareAttemptRef.current.key,
        targetKey,
        remainingSeconds: remaining,
      })) {
        nearEndPrepareAttemptRef.current = { key: targetKey, at: nowMs };
        prepareNextEpisodeStartup(target);
      }
    }
    // Pausar nos últimos segundos CONGELA o countdown no lugar (card
    // continua, conta parada) — sumir aqui fazia o card da skin aparecer
    // e o tick seguinte reiniciar a conta em 10s, alternando os dois.
    if (autoplayCountdownRef.current) {
      setCountdownFrozenStable(shouldFreezeCountdown({
        paused: isPaused === true,
        buffering: isBuffering === true,
        seekBackStreak: seekBackStreakRef.current,
      }));
      // Conta deriva do restante REAL / rate: buffering congela (acima)
      // e rate<1 não corta o fim; trocar a rate recalcula na hora.
      // Nos créditos (restante > lead), só a troca de rate reescala a
      // conta em curso (recalcular absoluto resetaria p/ o lead).
      if (isPaused !== true && isBuffering !== true) {
        const rate = playbackRate && playbackRate > 0 ? playbackRate : lastPlaybackRateRef.current;
        if (remaining <= COUNTDOWN_LEAD_SECONDS) {
          const target = countdownSecondsForRemaining({ remainingSec: remaining, playbackRate: rate });
          if (autoplayCountdownRef.current.secondsLeft !== target ||
              autoplayCountdownRef.current.playbackRate !== rate) {
            setAutoplayCountdown((prev) => (prev ? { ...prev, secondsLeft: target, playbackRate: rate } : prev));
          }
        } else {
          const prevRate = autoplayCountdownRef.current.playbackRate;
          if (prevRate && rate && Math.abs(prevRate - rate) > 0.01) {
            setAutoplayCountdown((prev) => (prev ? {
              ...prev,
              secondsLeft: Math.max(1, Math.ceil(prev.secondsLeft * prevRate / rate)),
              playbackRate: rate,
            } : prev));
          }
        }
      }
    }
    if (shouldStartCountdown({
      currentTime,
      duration,
      autoplayNext: playerPrefsRef.current.autoplayNext,
      alreadyCounting: Boolean(autoplayCountdownRef.current),
      // Convidado da sala: quem avança é o anfitrião — countdown local
      // do guest avançaria o episódio dele sozinho, fora de sincronia.
      dismissed: countdownDismissedForRef.current === nextEpisodeIdentityKey || watchPartyRoleRef.current === "guest",
      paused: isPaused === true,
      buffering: isBuffering === true,
      hasTarget: true,
      creditsStartSec: creditsMarkerRef.current.startSec,
    })) {
      const rate = playbackRate && playbackRate > 0 ? playbackRate : lastPlaybackRateRef.current;
      const secondsLeft = countdownSecondsForRemaining({
        remainingSec: remaining,
        playbackRate: rate,
        inCredits: remaining > COUNTDOWN_LEAD_SECONDS,
      });
      setAutoplayCountdown({ ...target, secondsLeft, identity: nextEpisodeIdentityKey, playbackRate: rate });
      setNextCardLatchKey(nextEpisodeIdentityKey);
      setCountdownFrozenStable(false);
      setShowEndScreen(false);
      // Garante fonte preparada mesmo se a janela de prepare foi pulada
      // (seek direto p/ o fim, marcador tardio, plano vencido).
      if (shouldAttemptPrepare({
        nowMs,
        lastAttemptAtMs: nearEndPrepareAttemptRef.current.at,
        lastAttemptKey: nearEndPrepareAttemptRef.current.key,
        targetKey,
        remainingSeconds: remaining,
      })) {
        nearEndPrepareAttemptRef.current = { key: targetKey, at: nowMs };
        prepareNextEpisodeStartup(target);
      }
    }
  };
  maybeNearEndRef.current = maybeNearEnd;
  prepareNextEpisodeRef.current = prepareNextEpisodeStartup;
  nextEpisodeNavTargetRef.current = nextEpisodeNavTarget;

  // Encerramento da cobertura: só playing confirmado, erro ou fechamento
  // retiram a cobertura e fecham a telemetria. Sem teto de tempo — em
  // conexão lenta a imagem segura e o watchdog/fallback segue por baixo
  // (o teto de 25s derrubava p/ tela preta "Conectando ao servidor...").
  useEffect(() => {
    if (error && transitionRef.current) finishTransitionRef.current("error");
  }, [error]);
  useEffect(() => {
    if (!isOpen) {
      prepareNextInFlightRef.current?.controller.abort();
      prepareNextInFlightRef.current = null;
      preparedNextRef.current = null;
      discardNextPrefetch();
      if (transitionRef.current) finishTransitionRef.current("cancelled");
    }
  }, [isOpen]);
  useEffect(() => {
    if (!transitionCover || !iframeVisible || isLoading) return;
    // Espera a troca assentar: no início da transição o iframe anterior
    // ainda está visível por um tick e não pode fechar a cobertura.
    const timer = setTimeout(() => {
      // Servidor sem skin é revelado pelo onLoad (player externo visível):
      // isso também encerra a cobertura, sem esperar confirmação que
      // esse caminho nunca emite.
      if (transitionRef.current && (playbackConfirmedRef.current || pausedReadyRef.current || !isSkinSupportedServerKey(selectedServerKey))) {
        finishTransitionRef.current("playing");
      }
    }, 1500);
    return () => clearTimeout(timer);
  }, [transitionCover, iframeVisible, isLoading, selectedServerKey, pausedReady]);

  // Quando o mixdropFileId chega do catálogo (via backend lookup ~50ms),
  // se o MixDrop já estiver selecionado, recarrega o iframe com o fileId correto.
  // DEPS MÍNIMAS: só [mixdropFileId] — outras vars causam re-render em cascata e spam de console.
  useEffect(() => {
    if (!mixdropFileId || !isOpen) return;
    if (selectedServerKey !== "srv_mixdrop") return;
    if(!shouldReloadMixdropFrame(activeIframeUrl,healthPlaybackStartedRef.current))return;
    // Busca o servidor MixDrop (já recomputado pelo useMemo quando mixdropFileId mudou)
    const srv = servers.find(s => s.key === "srv_mixdrop");
    if (!srv) return;
    const newUrl = isSeries
      ? srv.buildUrl(resolvedId, season, episode)
      : srv.buildUrl(resolvedId);
    const resolvedNewUrl = resolveStreamIframeUrl(newUrl);
    // Só recarrega se a URL mudou de verdade (evita recargas desnecessárias)
    if (resolvedNewUrl && resolvedNewUrl !== activeIframeUrl) {
      console.log("[MixDrop] Recarregando iframe com fileId HD resolvido");
      bumpTransitionEpoch();
      setIsLoading(true);
      setPlayerSkinReady(true);
      setUrlInput(newUrl);
      setActiveIframeUrl(resolvedNewUrl);
      setExtractedSource(newUrl);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mixdropFileId, season, episode]); // fileId + EP atual — closure sempre fresco

  // Handler para troca de servidor de forma transparente e silenciosa
  const handleServerSwitch = useCallback(async (serverKey: string, automatic=false) => {
    // Fonte Download já é a cópia local tocando: clicar nela não
    // recarrega nem vira preferência de servidor.
    if (serverKey === "srv_download") return;
    // Validar ANTES de qualquer mutação: chave fora da lista = no-op
    // total (epoch/plano/preferência/posição intactos).
    const srv = servers.find(s => s.key === serverKey);
    if (!srv) return;
    // Clicar no servidor já selecionado (manual, sem erro) não
    // recarrega a mesma fonte; retry automático/erro explícito segue.
    if (!automatic && serverKey === selectedServerKeyRef.current && !errorRef.current &&
        playbackConfirmedRef.current) {
      // Clique manual no servidor que JÁ toca: escolha explícita já
      // confirmada pela reprodução — persiste sem recarregar.
      const persistableKey = normalizeVisibleServerKey(serverKey, servers);
      if (tmdbId && persistableKey) {
        try { localStorage.setItem(preferredServerStorageKey(tmdbId, isSeries), persistableKey); } catch {}
      }
      return;
    }
    // Troca MANUAL de servidor é intenção de assistir (Near,
    // 2026-12-25: escolheu o StreamTape e ficou esperando apertar
    // play, diferente dos outros servidores): a fonte nova dá play
    // sozinha mesmo se a anterior estava pausada. Exceção só a sala:
    // guest/host pausado não autoplaya por cima do transporte.
    // Fallback AUTOMÁTICO segue respeitando a pausa: erro com o
    // vídeo pausado não autoplaya a fonte seguinte; pausedReady
    // sozinho não conta (PLAY já pedido limpa o registro intencional
    // e a fonte seguinte deve tocar).
    const watchPartyPaused = watchPartyRoleRef.current === "guest" && watchPartyHostPausedRef.current;
    const wasPausedManual = automatic
      ? hasIntentionalPause() || (pausedAtRef.current !== null && hasPlayedRef.current)
      : watchPartyPaused;
    // Troca manual a partir de fonte confirmada: se a nova falhar
    // antes de confirmar, o fallback volta p/ ela primeiro.
    if (!automatic) {
      const confirmed = lastConfirmedServerRef.current;
      manualSwitchReturnRef.current = confirmed &&
        confirmed.identity === healthIdentityRef.current &&
        confirmed.key !== serverKey
        ? { identity: confirmed.identity, fromKey: confirmed.key, toKey: serverKey, positionSec: confirmedResumePosition(), at: Date.now() }
        : null;
    }
    const selectionEpoch = ++serverSelectionEpochRef.current;
    const startupWasPending = startupVerifiedIdentityRef.current !== healthIdentityRef.current;
    startupControllerRef.current?.abort();
    // Abortar a verificação no meio da troca não deixa o seletor em
    // skeleton p/ sempre: marca verificada com a evidência já obtida
    // (hints/health parciais seguem valendo no filtro).
    if (startupWasPending) setStartupVerifiedIdentity(healthIdentityRef.current);
    if(!automatic){
      startupPlanRef.current=null;
      // Escolha manual recomeça a cascata: sem resetar, uma expansão já
      // feita na abertura bloqueava a expansão sondada se o servidor
      // escolhido falhasse (erro fatal com fonte confirmada disponível).
      startupExpandedRef.current=false;
      fallbackAttemptsRef.current.clear();
      exhaustedDefinitiveRef.current={identity:'',keys:new Set()};
      // Escolha manual do servidor: orçamento de reload recomeça.
      reloadBudgetRef.current = createReloadBudget();
      const persistableKey = normalizeVisibleServerKey(serverKey, servers);
      // Não persiste já: manual que falha não pode ficar salva como se
      // tivesse tocado. Confirmação de reprodução persiste (abaixo).
      pendingManualPreferenceRef.current = persistableKey
        ? { identity: healthIdentityRef.current, key: persistableKey }
        : null;
    } else if (pendingManualPreferenceRef.current &&
        pendingManualPreferenceRef.current.key !== serverKey) {
      // Fallback automático p/ outra fonte: a manual falhou, descarta.
      pendingManualPreferenceRef.current = null;
    }
    if (serverKey === 'srv_mixdrop') mixdropRoutingRef.current.reset(mixdropRoutingIdentity);
    // Troca manual/fallback durante seek não confirmado retoma da
    // ORIGEM (última confirmada), sem recuo de retomada fria; duração
    // da fonte anterior fica no plano p/ proporcional se o corte mudar.
    const resumePosition = confirmedResumePosition();
    const previousDuration = lastKnownDurationRef.current;
    pendingSeekRef.current = null;
    lastKnownTimeRef.current = resumePosition;
    armResumePlan({
      savedTimeSec: resumePosition,
      savedDurationSec: previousDuration > 0 ? previousDuration : null,
      cold: false,
      label: `server:${serverKey}`,
    });
    hasSeekedInitialTimeRef.current = false; // Permite resumir do momento do erro
    setSelectedServerKey(serverKey);
    bumpTransitionEpoch();
    setIsLoading(true);
    setActiveIframeUrl(null); // Dispose previous frame before asynchronous lookup.
    // Para o MixDrop liberamos a skin imediatamente; para outros servidores aguardamos evento do stream real
    setPlayerSkinReady(serverKey === "srv_mixdrop" || serverKey === "srv_streamtape" || serverKey === "srv_byse" || serverKey === "srv_vidara" || serverKey === "srv_lulu" || isSaimoServerKey(serverKey) || isAnidigitalServerKey(serverKey));
    healthPlaybackStartedRef.current = false;
    playbackConfirmedRef.current = false;
    playbackConfirmedAtRef.current = 0;
    metadataStartedRef.current = false;
    // Fonte nova: relógio de pausa longa da anterior não vale (renew/
    // watchdog de retomada disparariam contra um play que nem começou).
    hasPlayedRef.current = wasPausedManual ? hasPlayedRef.current : false;
    pausedAtRef.current = wasPausedManual ? (pausedAtRef.current ?? Date.now()) : null;
    pendingManualPauseRef.current = wasPausedManual
      ? { identity: healthIdentityRef.current, serverKey, requestedAtMs: Date.now(), lastSentAtMs: 0 }
      : null;
    // O pending acima é o registro da fonte nova; o anterior (skin/
    // episódio/pausedReady) não vaza p/ ela nem p/ a próxima troca.
    intentionalPauseRef.current = null;
    setPausedReady(false);
    clearAutoplayCandidate();
    setAwaitingGesture(false);
    setIframeVisible(false);
    setError(null);
    setSlow(false);

    let newUrl: string;
    if (serverKey === "srv_mixdrop" && tmdbId) {
      // Resolve o fileId do episódio ATUAL antes de montar a URL,
      // para nunca tocar o embed do episódio anterior.
      const fid = await lookupMixdropFileId(season, episode);
      newUrl = fid
        ? buildBalancedMixdropUrl(fid) || buildMixdropFallbackUrl()
        : buildMixdropFallbackUrl();
    } else {
      if (serverKey === "srv_streamtape" && tmdbId && !startupPlanRef.current) await waitForPlayerLookup(lookupMixdropFileId(season, episode));
      newUrl = isSeries
        ? srv.buildUrl(resolvedId, season, episode)
        : srv.buildUrl(resolvedId);
    }
    if (selectionEpoch !== serverSelectionEpochRef.current) return;
    if (automatic && startupPlanRef.current?.urls[serverKey]) {
      newUrl = withResumeTimeParam(startupPlanRef.current.urls[serverKey], lastKnownTimeRef.current);
    } else if (lastKnownTimeRef.current > 2) {
      // Preserva posição confirmada ao trocar de servidor (manual ou
      // fallback), sem recuo; metadata corrige p/ proporcional se o
      // corte da fonte nova divergir da duração anterior.
      newUrl = withResumeTimeParam(newUrl, lastKnownTimeRef.current);
    }
    setUrlInput(newUrl);
    setActiveIframeUrl(resolveStreamIframeUrl(newUrl));
    setExtractedSource(newUrl);
    // NÃO definimos setIsLoading(false) aqui. 
    // Para servidores com skin (VIP, Watchplay, Mixdrop), o spinner só some quando houver confirmação real (WATCHPLAY_STATUS).
    // Para outros servidores, o onLoad do iframe vai limpar o isLoading.
  }, [servers, isSeries, resolvedId, season, episode, tmdbId, lookupMixdropFileId, buildMixdropFallbackUrl, buildBalancedMixdropUrl, mixdropRoutingIdentity, clearAutoplayCandidate, setAwaitingGesture, hasIntentionalPause, setPausedReady, bumpTransitionEpoch]);

  // Fallback silencioso automático: comuta para o próximo player sem intervenção ou botões na tela
  const fallbackAttemptsRef = useRef<Set<string>>(new Set());
  const retrySameServerRef = useRef<boolean>(false);
  const forceRetrySameServerRef = useRef<boolean>(false);
  // Retomada única da fonte provada por identity (ver provenSourceRetryKey).
  const provenRetryRef = useRef<{identity:string;keys:Set<string>}>({identity:'',keys:new Set()});
  // Servidores que o iframe declarou exhausted DEFINITIVO nesta identity
  // (cópias distintas esgotadas sem transitório — hoje o StreamTape
  // distingue; busy/timeout não marca). Fora da retomada provada.
  const exhaustedDefinitiveRef = useRef<{identity:string;keys:Set<string>}>({identity:'',keys:new Set()});
  const hasPlayedRef = useRef<boolean>(false);
  const pausedAtRef = useRef<number | null>(null);

  const handleSilentFallback = useCallback(async () => {
    // Download local (blob:/capacitor://) NUNCA cai p/ servidor online:
    // erro do arquivo em modo avião virava cascata de rede, apagava o
    // erro honesto do download e consumia internet/mensagem errada.
    // Todo disparador (erro da ponte local, gesto sem confirmação,
    // watchdog) encerra aqui no erro local.
    if (isOfflineMediaRef.current) {
      setIsLoading(false);
      setError("Não foi possível reproduzir o arquivo baixado. Pode estar corrompido.");
      return;
    }
    // Troca manual que falhou antes de confirmar: volta primeiro ao
    // servidor que estava tocando (posição preservada), não à ordem
    // genérica. Uma vez só — se ele também falhar, cascata normal.
    const manualReturn = manualSwitchReturnRef.current;
    const manualReturnHealth = healthRef.current.identity === healthIdentityRef.current
      ? healthRef.current.servers : {};
    if (manualReturn && manualReturn.identity === healthIdentityRef.current &&
        manualReturn.toKey === selectedServerKey && !playbackConfirmedRef.current &&
        // Fonte de origem já declarada morta (ex.: Saimo HLS com
        // segmento 403 antes da troca manual pro Byse): voltar p/
        // ela só repete o erro — cascata normal escolhe outra.
        playbackHealthState(manualReturnHealth, manualReturn.fromKey) !== "unavailable" &&
        servers.some(s => s.key === manualReturn.fromKey)) {
      manualSwitchReturnRef.current = null;
      fallbackAttemptsRef.current.add(selectedServerKey);
      fallbackAttemptsRef.current.delete(manualReturn.fromKey);
      console.warn(`[VideoPlayerModal] Troca manual falhou; voltando ao servidor que estava tocando (${manualReturn.fromKey}).`);
      void handleServerSwitch(manualReturn.fromKey, true);
      return;
    }
    // Rotação de cópia MixDrop (Encontrei x Vizer): QUALQUER falha da
    // cópia atual (MSE, watchdog, 502) tenta a cópia distinta da outra
    // fonte ANTES de sair do servidor — também no plano de startup,
    // onde antes caía direto pro próximo servidor. O routing guarda
    // as cópias já tentadas (exclude acumulado, sem repetir nem loop)
    // e o pool do servidor sonda cada candidata (placeholder incluso).
    const rotateMixdropCopy = async (): Promise<'rotated'|'exhausted'|'busy'|'cancelled'|'unavailable'> => {
      if (selectedServerKey !== 'srv_mixdrop' || forceRetrySameServerRef.current || !(effectiveMovieId || tmdbId)) return 'unavailable';
      const selectionEpoch = serverSelectionEpochRef.current;
      const next = await mixdropRoutingRef.current.next({ id: (effectiveMovieId || tmdbId)!,
        season: isSeries ? season : undefined, episode: isSeries ? episode : undefined,
        name: title?.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() });
      if (selectionEpoch !== serverSelectionEpochRef.current || next.kind === 'cancelled') return 'cancelled';
      if (next.kind === 'busy') return 'busy';
      if (next.kind !== 'selected') return 'exhausted';
      const url = buildBalancedMixdropUrl(next.fileId, season, episode, next.exclude);
      if (!url) return 'exhausted';
      // Troca de arquivo = fallback quente: origem confirmada, sem recuo.
      const resumePosition = confirmedResumePosition();
      const previousDuration = lastKnownDurationRef.current;
      pendingSeekRef.current = null;
      lastKnownTimeRef.current = resumePosition;
      armResumePlan({
        savedTimeSec: resumePosition,
        savedDurationSec: previousDuration > 0 ? previousDuration : null,
        cold: false,
        label: `server:${selectedServerKey}`,
      });
      hasSeekedInitialTimeRef.current = false; bumpTransitionEpoch();
      playbackConfirmedRef.current = false;
      metadataStartedRef.current = false;
      healthPlaybackStartedRef.current = false;
      // Troca de arquivo com pausa intencional não autoplaya o
      // arquivo novo: pending reaplica e o pausedReady relibera.
      const mixdropWasPaused = hasIntentionalPause() ||
        (pausedAtRef.current !== null && hasPlayedRef.current);
      hasPlayedRef.current = mixdropWasPaused ? hasPlayedRef.current : false;
      pausedAtRef.current = mixdropWasPaused ? (pausedAtRef.current ?? Date.now()) : null;
      pendingManualPauseRef.current = mixdropWasPaused
        ? { identity: healthIdentityRef.current, serverKey: selectedServerKey, requestedAtMs: Date.now(), lastSentAtMs: 0 }
        : null;
      intentionalPauseRef.current = null;
      setPausedReady(false);
      setIframeVisible(false);
      setIsLoading(true); setError(null); setActiveIframeUrl(url); setUrlInput(url); setExtractedSource(url);
      return 'rotated';
    };
    const plan=startupPlanRef.current;
    if(plan&&plan.identity===healthIdentityRef.current&&!healthPlaybackStartedRef.current&&!playbackConfirmedRef.current) {
      if(fallbackAttemptsRef.current.has(selectedServerKey))return;
      // Cópia MixDrop falhou na abertura: outra cópia (outra fonte)
      // antes de sair do servidor. Esgotadas as cópias, cascata normal.
      const rotation=await rotateMixdropCopy();
      if(rotation==='rotated'||rotation==='busy'||rotation==='cancelled')return;
      fallbackAttemptsRef.current.add(selectedServerKey);
      const health=healthRef.current.identity===plan.identity?healthRef.current.servers:{};
      // Causa comum (4+ distintos falharam, log Harry Potter
      // 2026-12-25): pula a cauda inconclusiva e retoma a provada já,
      // em vez de passear Vidara/Lulu/Saimo/Watch por ~60s na mesma
      // rede/VPS suspeita. Alternativa provada não tentada não é pulada.
      if(provenRetryRef.current.identity!==plan.identity)provenRetryRef.current={identity:plan.identity,keys:new Set()};
      const planCandidates=plan.candidates.filter(key=>servers.some(s=>s.key===key));
      const earlyExhaustedKeys=exhaustedDefinitiveRef.current.identity===plan.identity?exhaustedDefinitiveRef.current.keys:undefined;
      const earlyProvenKey=provenSourceRetryKey(planCandidates,fallbackAttemptsRef.current,health,provenRetryRef.current.keys,plan.hints,earlyExhaustedKeys);
      if(earlyProvenKey&&earlyProvenKey!==selectedServerKey&&shouldSkipInconclusiveTailToProvenRetry(planCandidates,fallbackAttemptsRef.current,health,earlyProvenKey,plan.hints)){
        provenRetryRef.current.keys.add(earlyProvenKey);
        fallbackAttemptsRef.current.delete(earlyProvenKey);
        console.warn(`[VideoPlayerModal] ${fallbackAttemptsRef.current.size + 1} servidores falharam nesta abertura; retomando fonte provada (${earlyProvenKey}) sem passear nas reservas inconclusivas.`);
        void handleServerSwitch(earlyProvenKey,true);return;
      }
      const nextKey=nextStartupKey(planCandidates,fallbackAttemptsRef.current,health,plan.hints,plan.preferred);
      const next=servers.find(s=>s.key===nextKey);
      if(next){void handleServerSwitch(next.key,true);return;}
      if(!startupExpandedRef.current){
        startupExpandedRef.current=true;
        // Confirmados esgotados: sonda a reserva não-sondada (Watch/VIP
        // etc.) e só entra quem o probe confirmar/inconcluir — nunca
        // ausência confirmada, nunca entrada cega sem sondagem.
        const remaining=servers.filter(s=>!fallbackAttemptsRef.current.has(s.key)&&serverContentEvidence(s.key,plan.hints||{},health)!=='absent').map(s=>s.key);
        const epoch=serverSelectionEpochRef.current;
        try{
          const recovered=remaining.length?await prepareStartup(season,episode,epoch,plan.preferred,remaining,true,Boolean(plan.preferred)):null;
          if(epoch!==serverSelectionEpochRef.current)return;
          if(recovered){void handleServerSwitch(recovered,true);return;}
        }catch{if(epoch!==serverSelectionEpochRef.current)return;}
      }
      // Cascata esgotada, mas há fonte PROVADA já tentada: uma retomada
      // fresca antes do erro (falha transitória de rede/seleção no
      // aparelho não apaga a prova — T7E25 só tinha Saimo provado).
      if(provenRetryRef.current.identity!==plan.identity)provenRetryRef.current={identity:plan.identity,keys:new Set()};
      const provenHealth=healthRef.current.identity===plan.identity?healthRef.current.servers:health;
      const exhaustedKeys=exhaustedDefinitiveRef.current.identity===plan.identity?exhaustedDefinitiveRef.current.keys:undefined;
      const provenKey=provenSourceRetryKey(plan.candidates.filter(key=>servers.some(s=>s.key===key)),fallbackAttemptsRef.current,provenHealth,provenRetryRef.current.keys,plan.hints,exhaustedKeys);
      if(provenKey){
        provenRetryRef.current.keys.add(provenKey);
        fallbackAttemptsRef.current.delete(provenKey);
        console.warn(`[VideoPlayerModal] Retomando fonte provada (${provenKey}) antes do erro final.`);
        void handleServerSwitch(provenKey,true);return;
      }
      const hadProven=plan.candidates.some(key=>provenHealth[key]?.state==='available'||plan.hints?.[key]?.listed);
      setActiveIframeUrl(null);setIsLoading(false);
      setError(hadProven
        ? 'A fonte deste episódio existe, mas não iniciou neste aparelho/rede agora. Toque em Tentar novamente.'
        : 'Nenhuma fonte confirmada respondeu para este episódio agora. Tente novamente.');
      return;
    }

    const rotation = await rotateMixdropCopy();
    if (rotation === 'rotated' || rotation === 'busy' || rotation === 'cancelled') return;
    if (rotation === 'exhausted') { retrySameServerRef.current = true; forceRetrySameServerRef.current = false; }

    // 2. Retry do mesmo servidor em caso de timeout de token (pausa longa),
    // com orçamento por janela: servidor que toca ~1s e morre em loop não
    // recarrega para sempre — estourado o orçamento, cai p/ próximo servidor
    // abaixo (fallbackAttempts + nextStartupKey), preservando a posição.
    const health = healthRef.current.identity === healthIdentityRef.current ? healthRef.current.servers : {};
    if (playbackHealthState(health, selectedServerKey) !== "unavailable" && ((!retrySameServerRef.current && lastKnownTimeRef.current > 2 && hasPlayedRef.current) || forceRetrySameServerRef.current)) {
      const decision = decideSameServerReload(reloadBudgetRef.current, {
        key: `${healthIdentityRef.current}:${selectedServerKey}`,
        nowMs: Date.now(),
      });
      reloadBudgetRef.current = decision.state;
      if (decision.allowed) {
        console.warn(`[VideoPlayerModal] Possível expiração de token pós-pausa. Recarregando ${selectedServerKey} de forma transparente...`);
        retrySameServerRef.current = true;
        forceRetrySameServerRef.current = false;
        hasSeekedInitialTimeRef.current = false;
        handleServerSwitch(selectedServerKey, true);
        return;
      }
      console.warn(`[VideoPlayerModal] Orçamento de reload de ${selectedServerKey} esgotado na janela. Trocando de servidor...`);
      retrySameServerRef.current = true;
      forceRetrySameServerRef.current = false;
    }

    fallbackAttemptsRef.current.add(selectedServerKey);
    // Identifica próximo servidor ainda não tentado
    // Hints verificados deste episódio mesmo sem plano (a troca manual
    // zera o plano, não a evidência): julgar só pelo health descartava
    // servidor listado não sondado como reserva sem prova. Sem
    // evidência nenhuma, nextStartupKey mantém o histórico.
    const verifiedHints = resolveVerifiedHints<CatalogueHint>(startupPlanRef.current, startupHintsRef.current, healthIdentityRef.current);
    const planPreferred = startupPlanRef.current?.identity === healthIdentityRef.current ? startupPlanRef.current.preferred : undefined;
    const nextKey = nextStartupKey(rankPlaybackServers<(typeof servers)[number]>(servers, health).map(s => s.key), fallbackAttemptsRef.current, health, verifiedHints, planPreferred);
    const nextServer = servers.find(s => s.key === nextKey);
    if (nextServer) {
      console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) falhou ou demorou. Comutando silenciosamente para ${nextServer.name}...`);
      hasSeekedInitialTimeRef.current = false;
      handleServerSwitch(nextServer.key, true);
      return;
    }

    // Elegíveis esgotados mas há reserva não-sondada: expansão sondada
    // (mesma do caminho de startup) em vez de entrada cega ou erro
    // direto — só entra quem o probe confirmar/inconcluir.
    if (!startupExpandedRef.current) {
      const planHints = resolveVerifiedHints<CatalogueHint>(startupPlanRef.current, startupHintsRef.current, healthIdentityRef.current);
      const remaining = servers
        .filter(s => !fallbackAttemptsRef.current.has(s.key) && serverContentEvidence(s.key, planHints, health) !== 'absent')
        .map(s => s.key);
      if (remaining.length) {
        startupExpandedRef.current = true;
        const epoch = serverSelectionEpochRef.current;
        try {
          const recovered = await prepareStartup(season, episode, epoch, planPreferred, remaining, true, Boolean(planPreferred));
          if (epoch !== serverSelectionEpochRef.current) return;
          if (recovered) {
            hasSeekedInitialTimeRef.current = false;
            handleServerSwitch(recovered, true);
            return;
          }
        } catch { if (epoch !== serverSelectionEpochRef.current) return; }
      }
    }

    console.error("[VideoPlayerModal] Conteúdo indisponível nos servidores homologados.");
    setActiveIframeUrl(null);
    setPlayerSkinReady(false);
    setError("Este conteúdo ainda não está disponível nos servidores oficiais em versão Dublado PT-BR. Nossos servidores são atualizados constantemente.");
    setIsLoading(false);
  }, [servers, selectedServerKey, handleServerSwitch, effectiveMovieId, tmdbId, isSeries, season, episode, title, buildBalancedMixdropUrl, hasIntentionalPause, setPausedReady]);

  const silentFallbackRef = useRef(handleSilentFallback);
  silentFallbackRef.current = handleSilentFallback;
  const fireStartupFallbackOnce = useCallback((frameKey: string) => {
    if (startupFallbackFiredFrameRef.current === frameKey) return false;
    startupFallbackFiredFrameRef.current = frameKey;
    void silentFallbackRef.current();
    return true;
  }, []);

  // Gesto do usuário sobre a capa (autoplay bloqueado): retoma a MESMA
  // fonte já carregada — PLAY no frame atual, sem recarregar URL nem
  // trocar de servidor. Se mesmo com gesto não confirmar no prazo de
  // graça, aí sim é falha real e o fallback age (se o bloqueio voltar,
  // o botão reaparece e o fallback não pune).
  const handleGesturePlay = useCallback(() => {
    if (hasIntentionalPause() && !playbackConfirmedRef.current) intentionalPauseClearedAtRef.current = Date.now();
    pendingManualPauseRef.current = null;
    intentionalPauseRef.current = null;
    clearAutoplayCandidate();
    setAwaitingGesture(false);
    const epoch = transitionEpochRef.current;
    const localVideo = localVideoRef.current;
    if (isOfflineMediaRef.current && localVideo) {
      localVideo.muted = false;
      const p = localVideo.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => setAwaitingGesture(true));
      }
    } else {
      try {
        iframeRef.current?.contentWindow?.postMessage({ type: "SET_MUTED", muted: false }, "*");
        iframeRef.current?.contentWindow?.postMessage({ type: "PLAY" }, "*");
      } catch { /* frame trocando */ }
    }
    if (gestureGraceTimerRef.current) clearTimeout(gestureGraceTimerRef.current);
    const gestureFrameKey = `${activeIframeUrlRef.current || ""}:${epoch}`;
    gestureGraceFrameRef.current = gestureFrameKey;
    gestureGraceUntilRef.current = Date.now() + GESTURE_PLAY_GRACE_MS;
    const fireGestureGrace = () => {
      gestureGraceTimerRef.current = null;
      // Return terminal zera o prazo: gestureGraceUntil futuro vazava
      // pro watchdog (hold pela graça de um gesto já julgado/velho,
      // inclusive em frame novo se o reset ainda não rodou). Só o
      // dono zera: timer velho não apaga a graça de um gesto novo.
      if (transitionEpochRef.current !== epoch || gestureGraceFrameRef.current !== gestureFrameKey || `${activeIframeUrlRef.current || ""}:${epoch}` !== gestureFrameKey) {
        if (gestureGraceFrameRef.current === gestureFrameKey) {
          gestureGraceUntilRef.current = 0;
          gestureGraceFrameRef.current = "";
        }
        return;
      }
      if (playbackConfirmedRef.current || healthPlaybackStartedRef.current || awaitingGestureRef.current) {
        if (gestureGraceFrameRef.current === gestureFrameKey) {
          gestureGraceUntilRef.current = 0;
          gestureGraceFrameRef.current = "";
        }
        return;
      }
      // Pausa intencional DEPOIS do gesto (ou graça pós-play dela):
      // parado porque pediram não é fonte morta — poll igual ao
      // watchdog, esticando o prazo do gesto pra ele não sair do
      // hold e julgar junto. Play que encerra a pausa ganha a graça
      // de retomada antes do julgamento.
      const pauseResumeRemainingMs = intentionalPauseClearedAtRef.current > 0
        ? 4500 - (Date.now() - intentionalPauseClearedAtRef.current)
        : 0;
      if (hasIntentionalPause() || pauseResumeRemainingMs > 0) {
        const pausePollMs = hasIntentionalPause() ? 5000 : pauseResumeRemainingMs + 50;
        gestureGraceUntilRef.current = Date.now() + pausePollMs;
        gestureGraceTimerRef.current = setTimeout(fireGestureGrace, pausePollMs);
        return;
      }
      // MSE caiu pro nativo durante a graça do gesto: quem julga é o
      // fim da graça MSE→nativo (4,5s do diagnóstico), não o relógio
      // do gesto — senão o gesto matava a fonte com o nativo ainda
      // dentro do prazo de entregar metadados. Dispara no vencimento
      // da graça MSE, antes do rearm do watchdog (graça+50ms).
      const mseGraceRemainingMs = mseNativeGraceFrameRef.current === gestureFrameKey
        ? mseNativeGraceUntilRef.current - Date.now()
        : 0;
      if (mseGraceRemainingMs > 0) {
        // Prazo do gesto acompanha o adiamento: watchdog segurando
        // pela graça do gesto não julga antes do novo vencimento.
        gestureGraceUntilRef.current = Date.now() + mseGraceRemainingMs;
        gestureGraceTimerRef.current = setTimeout(fireGestureGrace, mseGraceRemainingMs);
        return;
      }
      // Offline/oculto após o gesto não prova fonte morta: rearma
      // sondando a volta + graça de retorno, sem comutar servidor.
      const graceOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      const graceHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (graceOffline || graceHidden) {
        // Poll recursivo igual ao holdWatchdog: sonda a volta a cada
        // REARM e só agenda o julgamento com a graça de retorno
        // quando online+visível. Reagendar fireGestureGrace direto
        // (versão anterior) pulava a graça de retorno se a volta
        // caísse num ciclo par — julgamento imediato sem os
        // RETURN_GRACE_MS prometidos no prazo esticado.
        const pollGestureReturn = () => {
          gestureGraceTimerRef.current = null;
          // Frame trocou durante a espera: não ressuscita prazo nem
          // rearma julgamento de gesto de frame morto (o reset do
          // frame novo cancela este timer; se ainda não rodou, esta
          // guarda impede o vazamento até ele rodar).
          if (transitionEpochRef.current !== epoch || gestureGraceFrameRef.current !== gestureFrameKey || `${activeIframeUrlRef.current || ""}:${epoch}` !== gestureFrameKey) return;
          // Playback confirmou (inclusive só pelo health) ou voltou
          // a aguardar gesto enquanto offline/oculto: poll é zumbi —
          // encerra e limpa a graça em vez de renovar até a volta.
          if (playbackConfirmedRef.current || healthPlaybackStartedRef.current || awaitingGestureRef.current) {
            gestureGraceUntilRef.current = 0;
            gestureGraceFrameRef.current = "";
            return;
          }
          const stillOffline = typeof navigator !== "undefined" && navigator.onLine === false;
          const stillHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
          if (stillOffline || stillHidden) {
            // Graça de retorno também estica o prazo do gesto: sem
            // isso gestureGraceUntil vencia offline/oculto, o
            // watchdog saía do hold do gesto e os dois julgavam
            // juntos na volta.
            gestureGraceUntilRef.current = Date.now() + STARTUP_WATCHDOG_REARM_MS + STARTUP_WATCHDOG_RETURN_GRACE_MS;
            gestureGraceTimerRef.current = setTimeout(pollGestureReturn, STARTUP_WATCHDOG_REARM_MS);
            return;
          }
          gestureGraceUntilRef.current = Date.now() + STARTUP_WATCHDOG_RETURN_GRACE_MS;
          gestureGraceTimerRef.current = setTimeout(fireGestureGrace, STARTUP_WATCHDOG_RETURN_GRACE_MS);
        };
        gestureGraceUntilRef.current = Date.now() + STARTUP_WATCHDOG_REARM_MS + STARTUP_WATCHDOG_RETURN_GRACE_MS;
        gestureGraceTimerRef.current = setTimeout(pollGestureReturn, STARTUP_WATCHDOG_REARM_MS);
        return;
      }
      gestureGraceUntilRef.current = 0;
      gestureGraceFrameRef.current = "";
      console.warn("[VideoPlayerModal] Sem reprodução mesmo após gesto do usuário. Acionando fallback.");
      fireStartupFallbackOnce(gestureFrameKey);
    };
    gestureGraceTimerRef.current = setTimeout(fireGestureGrace, GESTURE_PLAY_GRACE_MS);
  }, [clearAutoplayCandidate, setAwaitingGesture, hasIntentionalPause, fireStartupFallbackOnce]);

  // ── Retomada após pausa longa (Frente A) ──────────────────────────────
  // Pausa intencional não é stall: enquanto pausado, renovamos/aquecemos a
  // fonte em background (endpoint leve, sem tocar áudio/vídeo e sem trocar
  // de servidor); ao dar PLAY após pausa longa, um watchdog curto confirma
  // que o relógio avançou — senão, fallback rápido preservando a posição.
  // `isResuming` é exposto à skin via evento `playinfinity:resume-state`
  // (detail: { isResuming, serverKey }); a frente da skin pode consumi-lo
  // ou declarar a prop opcional `isResuming?: boolean` — o modal passa a
  // enviá-la assim que ela existir no contrato (hoje passá-la quebraria o
  // tsc, pois NetflixPlayerSkinProps não a declara).
  const [isResuming, setIsResuming] = useState(false);
  const resumeRef = useRef<{
    lastRenewAt: number | null;
    lastRenewAttemptAt: number | null;
    renewedOk: boolean;
    renewInFlight: boolean;
    episodeRetried: boolean;
    intentAt: number | null;
    pausedMsAtIntent: number;
    positionAtIntent: number;
    serverKeyAtIntent: string;
    identityAtIntent: string;
    renewingUntil: number;
    timer: ReturnType<typeof setInterval> | null;
  }>({ lastRenewAt: null, lastRenewAttemptAt: null, renewedOk: false, renewInFlight: false, episodeRetried: false, intentAt: null, pausedMsAtIntent: 0, positionAtIntent: 0, serverKeyAtIntent: "", identityAtIntent: "", renewingUntil: 0, timer: null });
  const resumeIdentityRef = useRef({ isOpen, error, selectedServerKey, id: 0, type: "movie" as "movie" | "tv", season, episode, name: "", audio: "dub" as "dub" | "leg", session: "", fileId: "" });
  resumeIdentityRef.current = {
    isOpen,
    error,
    selectedServerKey,
    id: Number(effectiveMovieId || tmdbId || resolvedId) || 0,
    type: isSeries ? "tv" : "movie",
    season,
    episode,
    name: title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "",
    audio: knownServerAudio(selectedServerKey) === "leg" ? "leg" as const : "dub" as const,
    session: saimoSessionRef.current.session,
    fileId: (selectedServerKey === "srv_mixdrop"
      ? mixdropFileIdsRef.current[`tv:${effectiveMovieId || tmdbId || resolvedId}:${season}:${episode}`] || mixdropFileId
      : selectedServerKey === "srv_streamtape"
        ? streamtapeFileIdsRef.current[`tv:${effectiveMovieId || tmdbId || resolvedId}:${season}:${episode}`] || streamtapeFileId
        : "") || "",
  };

  const publishResumeState = useCallback((resuming: boolean, serverKey: string) => {
    setIsResuming(resuming);
    try {
      window.dispatchEvent(new CustomEvent("playinfinity:resume-state", { detail: { isResuming: resuming, serverKey } }));
    } catch { /* evento é só p/ a skin; ausência não quebra a retomada */ }
  }, []);

  const reportResumeTelemetry = useCallback((outcome: ResumeOutcome) => {
    const r = resumeRef.current;
    if (!r.intentAt) return;
    const telemetry = buildResumeTelemetry({
      serverKey: r.serverKeyAtIntent || resumeIdentityRef.current.selectedServerKey,
      pausedMs: r.pausedMsAtIntent,
      resumeMs: Date.now() - r.intentAt,
      outcome,
      renewedWhilePaused: r.renewedOk,
    });
    console.info("[resume-telemetry]", telemetry);
    try {
      window.dispatchEvent(new CustomEvent("playinfinity:resume-telemetry", { detail: telemetry }));
    } catch { /* telemetria local, sem dado sensível */ }
  }, []);

  const stopResumeWatchdog = useCallback(() => {
    const r = resumeRef.current;
    if (r.timer) { clearInterval(r.timer); r.timer = null; }
    r.intentAt = null;
    publishResumeState(false, resumeIdentityRef.current.selectedServerKey);
  }, [publishResumeState]);

  // Renovação/aquecimento em background enquanto pausado. Nunca troca de
  // servidor nem mexe no iframe: só mantém token/manifesto/resolução quentes
  // no backend p/ o PLAY não pagar a renovação fria (tela preta + spinner).
  const renewWhilePaused = useCallback(async (force = false) => {
    const r = resumeRef.current;
    const identity = resumeIdentityRef.current;
    if (!identity.isOpen || identity.error || r.renewInFlight || isOfflineMediaRef.current) return;
    // Pausa antes do primeiro play (intencional, fonte pronta) também
    // envelhece token: entra na renovação/watchdog igual à pós-play.
    if (!pausedAtRef.current || (!hasPlayedRef.current && !hasIntentionalPause())) return;
    const now = Date.now();
    // force = intenção de retomar (hover/toque/foco no play, via evento da
    // skin): pré-aquece mesmo antes do limiar de pausa longa, respeitando
    // um cooldown curto p/ não martelar o endpoint a cada hover.
    const coldSource = isLongPause(identity.selectedServerKey, now - pausedAtRef.current) && !r.renewedOk;
    const forceCooldownOk = coldSource || !r.lastRenewAttemptAt || now - r.lastRenewAttemptAt >= 60_000;
    if (force ? !forceCooldownOk : !shouldRenewWhilePaused({
      serverKey: identity.selectedServerKey,
      pausedMs: now - pausedAtRef.current,
      lastRenewAt: r.lastRenewAttemptAt,
      now,
      visible: typeof document === "undefined" || document.visibilityState === "visible",
    })) return;
    const url = buildRenewalUrl(identity.selectedServerKey, identity);
    if (!url) return;
    const renewIdentityKey = `${identity.id}:${identity.type}:${identity.season}:${identity.episode}:${identity.selectedServerKey}`;
    r.renewInFlight = true;
    r.lastRenewAttemptAt = now;
    // Tentativa nova invalida a prova anterior até provar de novo.
    r.renewedOk = false;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(`${getApiBaseUrl()}${url}`, {
        signal: controller.signal,
        cache: "no-store",
        headers: resumeProfileFor(identity.selectedServerKey).strategy === "manifest"
          ? { Range: "bytes=0-0" }
          : { Accept: "application/json" },
      });
      const strategy = resumeProfileFor(identity.selectedServerKey).strategy;
      let json: unknown = null;
      if (strategy === "resolve") {
        json = await res.json().catch(() => null);
      } else {
        // Manifesto/Range: só os headers importam; abortar o corpo
        // evita baixar mídia em background.
        try { await res.body?.cancel(); } catch { /* corpo já encerrado */ }
      }
      const cur = resumeIdentityRef.current;
      // renewedOk/lastRenewAt só com PROVA da fonte (available/manifesto
      // real) — 200 ilusório de cache morto não encurta o watchdog.
      if (renewalResponseProvesSource({
            strategy, status: res.status,
            contentType: res.headers.get("content-type"), json,
          }) &&
          `${cur.id}:${cur.type}:${cur.season}:${cur.episode}:${cur.selectedServerKey}` === renewIdentityKey) {
        r.renewedOk = true;
        r.lastRenewAt = Date.now();
      }
    } catch {
      // Falha de aquecimento não é erro do player: o watchdog de retomada
      // decide no PLAY. Não marcar servidor como indisponível por isto.
    } finally {
      clearTimeout(deadline);
      r.renewInFlight = false;
    }
  }, []);

  // Arma o watchdog quando o usuário pede PLAY após pausa longa (intenção
  // via skin ou status paused=false). Só confirma avanço real do relógio.
  const armResumeWatchdog = useCallback((pausedMs: number) => {
    // Arquivo local não expira token: watchdog de retomada só existe
    // p/ fonte online (o status da ponte local também arma por aqui).
    if (isOfflineMediaRef.current) return;
    const r = resumeRef.current;
    const serverKey = resumeIdentityRef.current.selectedServerKey;
    if (r.timer || !isLongPause(serverKey, pausedMs)) return;
    r.intentAt = Date.now();
    r.pausedMsAtIntent = pausedMs;
    r.positionAtIntent = lastKnownTimeRef.current;
    r.serverKeyAtIntent = serverKey;
    const idn = resumeIdentityRef.current;
    r.identityAtIntent = `${idn.id}:${idn.type}:${idn.season}:${idn.episode}:${serverKey}`;
    const renewedRecently = r.renewedOk && !!r.lastRenewAt && Date.now() - r.lastRenewAt < resumeProfileFor(serverKey).renewalCooldownMs;
    const deadlineMs = resumeDeadlineMs(serverKey, renewedRecently);
    publishResumeState(true, serverKey);
    let lastResumeTickAt = Date.now();
    r.timer = setInterval(() => {
      const tickNow = Date.now();
      const tickDeltaMs = tickNow - lastResumeTickAt;
      lastResumeTickAt = tickNow;
      if (!r.intentAt) return;
      // Offline/oculto não comuta servidor: congela o relógio da
      // retomada pelo delta REAL do tick (timer estrangulado em
      // background dispara 1x/min) e rearma na volta online/visível.
      const resumeOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      const resumeHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (resumeOffline || resumeHidden) {
        r.intentAt = (r.intentAt || tickNow) + tickDeltaMs;
        return;
      }
      // Troca de episódio/servidor/título durante a retomada: watchdog
      // do conteúdo anterior morre aqui, sem fallback no conteúdo novo
      // (antes ele sobrevivia e comutava o episódio recém-aberto).
      const cur = resumeIdentityRef.current;
      if (!cur.isOpen || `${cur.id}:${cur.type}:${cur.season}:${cur.episode}:${cur.selectedServerKey}` !== r.identityAtIntent) {
        stopResumeWatchdog();
        return;
      }
      // Wrapper renovando (Byse até 45s): deadline estende enquanto o
      // sinal viver — watchdog de 7-9s não preempta a renovação.
      const effectiveDeadlineMs = r.renewingUntil > Date.now()
        ? Math.max(deadlineMs, r.renewingUntil - (r.intentAt || Date.now()))
        : deadlineMs;
      const decision = decideResumeWatchdog({
        elapsedMs: Date.now() - r.intentAt,
        deadlineMs: effectiveDeadlineMs,
        advancedSec: lastKnownTimeRef.current - r.positionAtIntent,
        // Pausou de novo = intenção do usuário, nunca stall/fallback.
        userPausedAgain: !!pausedAtRef.current && pausedAtRef.current > (r.intentAt || 0),
      });
      if (decision === "wait") return;
      if (decision === "resumed") {
        reportResumeTelemetry("resumed");
        r.episodeRetried = false;
        r.renewedOk = false;
        stopResumeWatchdog();
        return;
      }
      if (decision === "cancelled") {
        reportResumeTelemetry("cancelled");
        stopResumeWatchdog();
        return;
      }
      // Fallback rápido: fonte atual não retomou no prazo. Um reload do
      // mesmo servidor (renovação completa) quando ainda não tentado neste
      // episódio de pausa; depois, alternativa preparada — posição via
      // handleSilentFallback/handleServerSwitch (?t=/seek), como já era.
      reportResumeTelemetry("fallback");
      const shouldRetrySame = !r.episodeRetried && resumeProfileFor(serverKey).strategy !== "none";
      r.episodeRetried = true;
      stopResumeWatchdog();
      if (shouldRetrySame) {
        retrySameServerRef.current = false;
        forceRetrySameServerRef.current = true;
      }
      console.warn(`[VideoPlayerModal] Retomada após pausa longa não avançou em ${deadlineMs}ms (${serverKey}). Fallback rápido preservando posição.`);
      void silentFallbackRef.current();
    }, 500);
  }, [publishResumeState, reportResumeTelemetry, stopResumeWatchdog]);
  const renewWhilePausedRef = useRef(renewWhilePaused);
  renewWhilePausedRef.current = renewWhilePaused;
  const armResumeWatchdogRef = useRef(armResumeWatchdog);
  armResumeWatchdogRef.current = armResumeWatchdog;

  // Tick de renovação enquanto pausado + pré-aquecimento ao voltar
  // aba/app visível (timers em background são estrangulados pelo SO).
  useEffect(() => {
    if (!isOpen) return;
    const tick = setInterval(() => { void renewWhilePaused(); }, 15_000);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (!pausedAtRef.current) return;
      // Fonte pode ter expirado com a aba oculta: renova já (cooldown do
      // perfil continua valendo) e pede status fresco ao iframe.
      void renewWhilePaused();
      try { iframeRef.current?.contentWindow?.postMessage({ type: "REQUEST_STATUS" }, "*"); } catch { /* iframe pode estar trocando */ }
    };
    // Intenção de retomar publicada pela skin (hover/toque/foco no play ou
    // voltar visível, pausado há >=3s): pré-aquece a fonte antes do PLAY.
    const onResumeIntent = () => { if (pausedAtRef.current) void renewWhilePaused(true); };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("pageshow", onVisible);
    window.addEventListener("playinfinity:resume-intent", onResumeIntent);
    return () => {
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.removeEventListener("playinfinity:resume-intent", onResumeIntent);
    };
  }, [isOpen, renewWhilePaused]);

  // Intenção de PLAY publicada pela skin na window (sendCommand também faz
  // window.postMessage): arma o watchdog antes mesmo do status confirmar.
  useEffect(() => {
    if (!isOpen) return;
    const onIntent = (event: MessageEvent) => {
      if (event.source !== window) return;
      const type = event.data?.type;
      // PLAY explícito da skin cancela a pausa preservada da troca
      // manual e o registro intencional (pausedReady fica até a
      // reprodução confirmar, p/ a capa não voltar no assentamento).
      if (type === "PLAY" || type === "TOGGLE_PLAY") {
        if (hasIntentionalPause() && !playbackConfirmedRef.current) intentionalPauseClearedAtRef.current = Date.now();
        pendingManualPauseRef.current = null;
        intentionalPauseRef.current = null;
      }
      // PAUSE da skin (botão/voz/PiP/background) durante o loading é
      // pausa intencional pré-confirmação: sem registro, o tick
      // pausado+pronto virava capa de gesto/autoplay bloqueado.
      if (type === "PAUSE") {
        intentionalPauseRef.current = {
          identity: healthIdentityRef.current,
          serverKey: selectedServerKeyRef.current,
          requestedAtMs: Date.now(),
          expiresAtMs: null,
        };
      }
      // Seek pela skin: pending com origem = última confirmada (encadeado
      // mantém a origem); destino otimista não vira lastKnown. Seek p/
      // trás registra já p/ ended tardio do ponto antigo ser descartado.
      // Vale TAMBÉM offline: sem o registro, o ramo de metadata do status
      // (target>2 exige !pendingSeek; target<=2 nem isso) postava a
      // retomada por cima do seek do usuário feito antes do
      // loadedmetadata. A retomada interna vai marcada
      // (piInternalResume) e não se registra como seek do usuário.
      if ((type === "SEEK_ABSOLUTE" || type === "SEEK" || type === "SEEK_RELATIVE" || type === "SKIP_INTRO")
          && !event.data.piInternalResume) {
        const rawTarget = isFiniteSec(event.data.time) ? event.data.time
          : isFiniteSec(event.data.targetTime) ? event.data.targetTime
          : isFiniteSec(event.data.seconds)
            ? (pendingSeekRef.current?.targetSec ?? lastKnownTimeRef.current) + event.data.seconds
            : null;
        // Clamp, não descarte: voltar -10s com menos de 10s tocados é
        // seek p/ 0 (sem registro, a retomada sobrescrevia o 0).
        const target = rawTarget === null ? null : Math.max(0, rawTarget);
        if (target !== null) {
          pendingSeekRef.current = nextPendingSeek(pendingSeekRef.current, {
            originSec: lastKnownTimeRef.current,
            targetSec: target,
            atMs: Date.now(),
            identity: `${season}:${episode}`,
          });
          userSeekedRef.current = true;
          const duration = lastKnownDurationRef.current;
          if (target < lastKnownTimeRef.current - 5 && duration > 0) {
            lastSeekBackRef.current = { at: Date.now(), remainingSec: Math.max(0, duration - target) };
            handledEndedKeyRef.current = "";
          }
        }
      }
      if (isOfflineMediaRef.current) return;
      if ((type === "PLAY" || type === "TOGGLE_PLAY") && pausedAtRef.current) {
        const pausedMs = Date.now() - pausedAtRef.current;
        armResumeWatchdogRef.current(pausedMs);
        // PLAY de qualquer superfície (PiP/MediaSession/teclado/voz)
        // com fonte fria força renovação já — não espera o tick.
        if (isLongPause(resumeIdentityRef.current.selectedServerKey, pausedMs) &&
            !resumeRef.current.renewedOk) {
          void renewWhilePausedRef.current(true);
        }
      }
    };
    window.addEventListener("message", onIntent);
    return () => window.removeEventListener("message", onIntent);
  }, [isOpen, season, episode, hasIntentionalPause]);

  // Fechar/trocar de conteúdo encerra o episódio de pausa sem fallback.
  useEffect(() => {
    if (!isOpen) {
      stopResumeWatchdog();
      resumeRef.current.lastRenewAt = null;
      resumeRef.current.renewedOk = false;
      resumeRef.current.episodeRetried = false;
    }
  }, [isOpen, stopResumeWatchdog]);

  // Trocar episódio/servidor com watchdog armado: cancela já (o
  // interval também confere identidade, mas não espera o tick).
  const resumeWatchdogIdentity = `${season}:${episode}:${selectedServerKey}`;
  const prevResumeWatchdogIdentityRef = useRef(resumeWatchdogIdentity);
  useEffect(() => {
    if (prevResumeWatchdogIdentityRef.current === resumeWatchdogIdentity) return;
    prevResumeWatchdogIdentityRef.current = resumeWatchdogIdentity;
    if (resumeRef.current.timer) stopResumeWatchdog();
    resumeRef.current.episodeRetried = false;
    resumeRef.current.renewedOk = false;
  }, [resumeWatchdogIdentity, stopResumeWatchdog]);

  // Troca de servidor invalida marcadores da versão anterior já no
  // render (providerIntro/créditos/segmentos), sem esperar o próximo
  // tick de status do frame novo; o consenso re-busca pela nova chave.
  const prevMarkerServerRef = useRef(selectedServerKey);
  useEffect(() => {
    if (prevMarkerServerRef.current === selectedServerKey) return;
    prevMarkerServerRef.current = selectedServerKey;
    creditsMarkerRef.current = { key: "", startSec: null, requested: false };
    setCreditsStartSec(null);
    setMarkerSkipSegments([]);
    setProviderIntro(null);
    introMarkerRef.current = null;
    setIsIntroActive(false);
  }, [selectedServerKey]);

  // Guarda reativa: se blockedServerKeys atualizar e o servidor ativo estiver bloqueado,
  // troca imediatamente para o primeiro servidor elegível válido.
  useEffect(() => {
    if (!isOpen || blockedServerKeys.size === 0) return;
    // Download local não é servidor bloqueável: nunca trocar o arquivo
    // por streaming por causa da lista de bloqueios.
    if (isOfflineMediaRef.current) return;
    if (isBlockedByAdmin(selectedServerKey, blockedServerKeys)) {
      // Mesma cascata elegível do fallback (confirmado/inconclusivo),
      // não o primeiro da lista sem prova de conteúdo.
      const guardHealth = healthRef.current.identity === healthIdentityRef.current ? healthRef.current.servers : {};
      const guardKey = nextStartupKey(
        servers.filter((s) => !isBlockedByAdmin(s.key, blockedServerKeys)).map((s) => s.key),
        new Set([selectedServerKey]),
        guardHealth,
        resolveVerifiedHints<CatalogueHint>(startupPlanRef.current, startupHintsRef.current, healthIdentityRef.current),
        startupPlanRef.current?.identity === healthIdentityRef.current ? startupPlanRef.current.preferred : undefined,
      );
      const nextValid = servers.find((s) => s.key === guardKey);
      if (nextValid && nextValid.key !== selectedServerKey) {
        console.warn(`[VideoPlayerModal] Servidor '${selectedServerKey}' bloqueado dinamicamente. Alternando para '${nextValid.key}'.`);
        void handleServerSwitch(nextValid.key, true);
      }
    }
  }, [isOpen, blockedServerKeys, selectedServerKey, servers, handleServerSwitch]);

  // Availability is checked on open/episode change, never by a heavy polling loop
  // while another player is already healthy.
  const mixdropRecoveryRef = useRef(async () => { });
  mixdropRecoveryRef.current = async () => {
    console.warn("[VideoPlayerModal] MixDrop deletado detectado. Puxando novo link ao vivo do scraper...");
    const newId = await lookupMixdropFileId(season, episode, true);
    if (newId && newId !== mixdropFileId) {
      console.log("[VideoPlayerModal] Novo link MixDrop obtido do scraper! Recarregando...");
      handleServerSwitch("srv_mixdrop");
    } else {
      console.warn("[VideoPlayerModal] Scraper não achou link novo pro MixDrop. Acionando fallback...");
      silentFallbackRef.current();
    }
  };

  // Log claro no F12 do servidor realmente aberto (substitui o rastreio enganoso do MixDrop)
  useEffect(() => {
    if (!isOpen || !activeIframeUrl || !selectedServerKey) return;
    const srv = servers.find(s => s.key === selectedServerKey);
    console.info(`[VideoPlayerModal] ▶ Abrindo servidor: ${srv?.label || selectedServerKey} (${selectedServerKey})`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, selectedServerKey, activeIframeUrl, frameEpoch]);

  // Watchdog inteligente de segurança: se o player demorar sem iniciar,
  // comuta automaticamente e silenciosamente para o próximo player disponível sem travar a experiência.
  // Tolerância: startupMediaLimit() por provedor/alternativa (BYSE frio solo
  // 45s, StreamTape solo 20s (8s MSE + nativo) / 14s com alternativa,
  // MixDrop solo 18s, demais com alternativa/preparado 12s).
  useEffect(() => {
    if (!activeIframeUrl || error) return;
    // anime-stream/srv_consumet também sob o watchdog: HLS pendurado sem
    // erro do wrapper virava carregamento infinito sem fallback. Prazo
    // padrão (10,5s/12s + graça de metadados) igual ao AniDigital.
    // URLs locais offline (blob:/capacitor:/file:/_capacitor_file_) nunca devem acionar fallback de rede
    if (
      activeIframeUrl.startsWith("blob:") ||
      activeIframeUrl.startsWith("capacitor://") ||
      activeIframeUrl.startsWith("file://") ||
      /^https?:\/\/localhost\/_capacitor_file_\//.test(activeIframeUrl)
    ) {
      return;
    }
    const isWatchplay = selectedServerKey === 'srv_watchplay' || activeIframeUrl.includes('watchplay');
    const isMixdrop = selectedServerKey === 'srv_mixdrop' || activeIframeUrl.includes('md-stream') || activeIframeUrl.includes('mixdrop') || activeIframeUrl.includes('mxdrop');
    // Allow bounded source selection, token renewal and one alternate file (and 1.3MB–3.1MB faststart moov headers on 1h episodes).
    // StreamTape/MixDrop: o iframe É a seleção fria server-side (teto
    // 18s) quando não há ticket preparado — 14s/11,5s matava a seleção
    // antes da resposta (502 num frame já descartado). 21s = seleção +
    // metadados; 502 definitivo/transitório chega antes pelo
    // postMessage e o fallback não espera o teto.
    const providerTimeout = selectedServerKey === "srv_byse" ? 14500 : (selectedServerKey === "srv_streamtape" || selectedServerKey === "srv_mixdrop") ? 21000 : (isWatchplay ? 10000 : (isMixdrop ? 11500 : 10500));
    const plan=startupPlanRef.current;
    const health=healthRef.current.identity===healthIdentityRef.current?healthRef.current.servers:{};
    // Frio = sem URL preparada e health não confirmou (ticket do probe
    // só existe com available). Com ticket, seleção já fechou no health.
    // Hint warm = resolução/mídia verificada recente: não é seleção fria,
    // mesmo sem ticket no plano (fast-path quente abre sem probe) — teto
    // frio de 21s/19s não vale, quem corta é o sem-metadados de 8s com
    // outra listada.
    const coldSelect=(selectedServerKey==="srv_streamtape"||selectedServerKey==="srv_mixdrop")&&!plan?.urls[selectedServerKey]&&health[selectedServerKey]?.state!=="available"&&plan?.hints?.[selectedServerKey]?.warm!==true;
    const alternative=plan?.candidates.some(key=>key!==selectedServerKey&&!fallbackAttemptsRef.current.has(key)&&playbackHealthState(health,key)!=='unavailable')||false;
    const isProvenRetry=!!plan&&plan.identity===healthIdentityRef.current&&
      provenRetryRef.current.identity===plan.identity&&
      provenRetryRef.current.keys.has(selectedServerKey);
    // Única provada/listada (ou retomada explícita de fonte provada): reserva
    // unknown ou listado restante não pode cortar a retomada em 8s — teto
    // maior pra seleção+primeiro frame no aparelho (T7E26 / Harry Potter S1E2).
    const soleProven=isProvenRetry||(!!plan&&plan.identity===healthIdentityRef.current&&
      isSoleProvenFamily(selectedServerKey,plan.candidates,fallbackAttemptsRef.current,health,plan.hints));
    const limit=startupMediaLimit(selectedServerKey,alternative,!!plan?.urls[selectedServerKey],soleProven,coldSelect);
    const frameClockKey=`${activeIframeUrl || ""}:${frameEpoch}`;
    const timeoutDuration=plan&&plan.identity===healthIdentityRef.current&&!healthPlaybackStartedRef.current&&!playbackConfirmedRef.current
      ? startupClockRef.current.remaining(frameClockKey,limit)
      : watchdogClockRef.current.remaining(frameClockKey,providerTimeout);
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const rearmTimers: Array<ReturnType<typeof setTimeout>> = [];
    // Timer de rearm se remove da lista ao disparar: poll de pausa/
    // offline/renovação rearma por tempo indeterminado e o push puro
    // fazia o array crescer sem teto até o cleanup do efeito.
    const scheduleRearm = (fn: () => void, delayMs: number) => {
      const timerId = setTimeout(() => {
        const idx = rearmTimers.indexOf(timerId);
        if (idx >= 0) rearmTimers.splice(idx, 1);
        fn();
      }, delayMs);
      rearmTimers.push(timerId);
    };
    // Timers que venceram segurando por gesto/pausa intencional: hold
    // sem rearm (o gesto arma a própria graça). Se o diagnóstico
    // MSE→nativo limpar gesto/pausa depois, estes precisam rechecar
    // no fim da graça — senão nenhum timer resta pra fallback.
    let mainHeldWithoutRearm = false;
    let fastHeldWithoutRearm = false;
    let lastHoldWithoutRearm = false;
    // Fallback uma vez por frame: rearm da graça pode rechecar main+
    // fast juntos, e os dois vencendo no mesmo tick não podem queimar
    // dois servidores da cascata.
    let watchdogFallbackFired = false;
    const fireWatchdogFallback = () => {
      if (watchdogFallbackFired) return;
      watchdogFallbackFired = true;
      // Guarda compartilhada com a graça do gesto (mesma chave
      // url:epoch): main/fast e gesto vencendo juntos na graça de
      // retorno não queimam dois servidores pelo mesmo frame.
      fireStartupFallbackOnce(frameClockKey);
    };
    // Segura aguardando gesto/pausa intencional (sem rearmar: o gesto
    // arma o prazo de graça) e durante renovação interna do wrapper
    // (rearmando a checagem a cada 5s: a janela renewing é limitada e
    // frame que morre renovando volta a cair no fallback, sem spinner
    // eterno nem morte no meio do resolve fresco).
    const holdWatchdog = (rearm: () => void) => {
      const nowMs = Date.now();
      lastHoldWithoutRearm = false;
      // Startup já provado (confirmado ou health-started, mesma prova
      // que barra o fallback nos callers): nenhum hold/rearm mais.
      // Sem o curto-circuito aqui, pausa intencional/renovação/
      // offline DEPOIS de tocar mantinha main/fast rearmando poll de
      // 5s pelo filme inteiro — shouldHoldStartupWatchdog já devolvia
      // false p/ confirmado, mas health-started sem confirmação
      // ainda entrava nos ramos de rearm.
      if (playbackConfirmedRef.current || healthPlaybackStartedRef.current) return true;
      // Graça é POR FRAME: prazo de frame anterior (mesma URL, epoch
      // novo) não segura o watchdog deste frame.
      const mseGraceRemainingMs = mseNativeGraceFrameRef.current === frameClockKey
        ? mseNativeGraceUntilRef.current - nowMs
        : 0;
      const renewing = nowMs < renewingUntilRef.current || mseGraceRemainingMs > 0;
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      const documentHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      // Pausa intencional estaciona mesmo SEM metadados (pausa antes
      // do loadedmetadata; pausedReady invalidado pelo load nativo
      // pós-MSE): exigir pausedReady fazia fireFastMeta/main trocar
      // de servidor por cima da pausa pedida.
      const intentionalPause = hasIntentionalPause();
      const pauseResumeGraceRemainingMs = intentionalPauseClearedAtRef.current > 0 && !playbackConfirmedRef.current
        ? 4500 - (nowMs - intentionalPauseClearedAtRef.current)
        : 0;
      // Irmão da graça MSE: prazo residual de outro frame não
      // segura o watchdog deste frame.
      const gestureGraceRemainingMs = !playbackConfirmedRef.current && gestureGraceFrameRef.current === frameClockKey
        ? gestureGraceUntilRef.current - nowMs
        : 0;
      if (!shouldHoldStartupWatchdog({ awaitingGesture: awaitingGestureRef.current, playbackConfirmed: playbackConfirmedRef.current, intentionalPause: intentionalPause || pauseResumeGraceRemainingMs > 0, gestureGrace: gestureGraceRemainingMs > 0, renewing, offline, documentHidden })) return false;
      if (gestureGraceRemainingMs > 0) {
        // Quem julga no fim da graça do gesto é o fireGestureGrace
        // (8s); o watchdog só recheca depois dele — nunca aos 4,5s
        // da graça pós-pausa, que é mais curta que a do gesto.
        scheduleRearm(rearm, gestureGraceRemainingMs + 50);
      } else if (renewing) {
        // Graça MSE→nativo é curta (4,5s): recheca logo que ela vence,
        // sem somar os 5s fixos da renovação do BYSE ao fallback.
        const rearmMs = mseGraceRemainingMs > 0
          ? Math.min(5000, mseGraceRemainingMs + 50)
          : 5000;
        scheduleRearm(rearm, rearmMs);
      } else if (offline || documentHidden) {
        // Offline/oculto não comuta servidor nem queima a cascata:
        // sonda a volta e, ao voltar online+visível, concede a graça
        // de retorno p/ o frame provar-se antes de qualquer fallback
        // (rearm recheca gesto/pausa/renovação e confirmação).
        const pollReturn = () => {
          // Irmão do pollGestureReturn: playback provou enquanto
          // offline/oculto — poll é zumbi, encerra sem rearmar nem
          // agendar graça de retorno p/ frame já tocando.
          if (playbackConfirmedRef.current || healthPlaybackStartedRef.current) return;
          const stillOffline = typeof navigator !== "undefined" && navigator.onLine === false;
          const stillHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
          if (stillOffline || stillHidden) {
            scheduleRearm(pollReturn, STARTUP_WATCHDOG_REARM_MS);
            return;
          }
          scheduleRearm(rearm, STARTUP_WATCHDOG_RETURN_GRACE_MS);
        };
        scheduleRearm(pollReturn, STARTUP_WATCHDOG_REARM_MS);
      } else if (intentionalPause || pauseResumeGraceRemainingMs > 0) {
        // Pausa intencional estaciona COM rearm (fireFastMeta/main
        // incluídos): poll de 5s julga de novo no play ou na
        // expiração do registro — hold sem rearm perdia o timer e
        // fonte morta sem metadados pendurava depois do PLAY. Na
        // graça pós-play recheca logo que ela vence.
        const rearmMs = intentionalPause
          ? 5000
          : Math.min(5000, pauseResumeGraceRemainingMs + 50);
        scheduleRearm(rearm, rearmMs);
      } else {
        // Gesto: hold sem rearm — quem chamou marca o timer como
        // segurado p/ graça MSE→nativo rearmar depois.
        lastHoldWithoutRearm = true;
      }
      return true;
    };
    const fireMainWatchdog = () => {
      if (holdWatchdog(fireMainWatchdog)) {
        mainHeldWithoutRearm = lastHoldWithoutRearm;
        return;
      }
      mainHeldWithoutRearm = false;
      if (!(healthPlaybackStartedRef.current||playbackConfirmedRef.current) && !error) {
        // Se os metadados já carregaram (ex.: moov de 1–2 MB baixado, aguardando apenas o 1º GOP),
        // concede 1 extensão única de +6s em vez de matar um player vivo e funcional.
        if (metadataStartedRef.current) {
          console.info(`[VideoPlayerModal] Metadados já carregados (${selectedServerKey}) — aguardando +6s pelo primeiro quadro antes de trocar.`);
          const fireGrace = () => {
            if (holdWatchdog(fireGrace)) {
              // Graça de metadados segurada por gesto/pausa também
              // entra no rearm da graça MSE→nativo (mainHeld).
              mainHeldWithoutRearm = lastHoldWithoutRearm;
              return;
            }
            mainHeldWithoutRearm = false;
            if (!(healthPlaybackStartedRef.current||playbackConfirmedRef.current) && !error) {
              console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) demorou mais de ${(timeoutDuration + 6000) / 1000}s sem iniciar. Tentando fallback automático.`);
              fireWatchdogFallback();
            }
          };
          if (graceTimer) clearTimeout(graceTimer);
          graceTimer = setTimeout(fireGrace, 6000);
          return;
        }
        console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) demorou mais de ${timeoutDuration / 1000}s sem iniciar. Tentando fallback automático.`);
        fireWatchdogFallback();
      }
    };
    const timer = setTimeout(fireMainWatchdog, timeoutDuration);
    // Sem metadados: prazo encurta quando há alternativa já verificada
    // (startupNoMetadataLimit) — cascata de 10,5s/servidor não se repete.
    const coldByse = selectedServerKey === 'srv_byse' && !plan?.urls[selectedServerKey] && !plan?.hints?.srv_byse?.warm;
    const noMetaLimit = (alternative || soleProven)
      ? startupNoMetadataLimit(selectedServerKey, plan?.candidates ?? [], fallbackAttemptsRef.current, health, { coldByse, coldSelect, soleProven, provenRetry: isProvenRetry, hints: plan?.hints })
      : coldByse ? 14500 : 10500;
    // Prazo sem-metadados contado do nascimento do frame (relógio por
    // frame): re-render/recriação do efeito não reinicia a conta.
    const noMetaRemaining = noMetaClockRef.current.remaining(frameClockKey, noMetaLimit);
    const fireFastMeta = () => {
      if (holdWatchdog(fireFastMeta)) {
        fastHeldWithoutRearm = lastHoldWithoutRearm;
        return;
      }
      fastHeldWithoutRearm = false;
      if (!metadataStartedRef.current && !(healthPlaybackStartedRef.current||playbackConfirmedRef.current) && !error) {
        console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) sem metadados após ${noMetaLimit / 1000}s. Acionando fallback rápido.`);
        fireWatchdogFallback();
      }
    };
    const fastMetaTimer = (alternative || soleProven) && timeoutDuration > noMetaRemaining ? setTimeout(fireFastMeta, noMetaRemaining) : undefined;
    // Graça MSE→nativo concedida DEPOIS de timer segurado sem rearm:
    // agenda a rechecagem dos timers segurados pro fim da graça.
    // Timer ainda pendente não entra (ele mesmo segura/rearma ao
    // vencer) — graça cedo não encurta o prazo sem-metadados/main.
    const rearmAfterMseGrace = (graceFrameKey: string) => {
      if (graceFrameKey !== frameClockKey) return;
      if (!mainHeldWithoutRearm && !fastHeldWithoutRearm) return;
      const delayMs = Math.max(50, mseNativeGraceUntilRef.current - Date.now() + 50);
      scheduleRearm(() => {
        const recheckFast = fastHeldWithoutRearm;
        const recheckMain = mainHeldWithoutRearm;
        fastHeldWithoutRearm = false;
        mainHeldWithoutRearm = false;
        if (recheckFast) fireFastMeta();
        if (recheckMain) fireMainWatchdog();
      }, delayMs);
    };
    mseNativeGraceRearmRef.current = rearmAfterMseGrace;
    return () => {
      if (mseNativeGraceRearmRef.current === rearmAfterMseGrace) mseNativeGraceRearmRef.current = null;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (fastMetaTimer) clearTimeout(fastMetaTimer);
      for (const rearmTimer of rearmTimers) clearTimeout(rearmTimer);
    };
  }, [activeIframeUrl, frameEpoch, selectedServerKey, error, hasIntentionalPause, fireStartupFallbackOnce]);

  // Um novo iframe commitado começa limpo: sincroniza a URL commitada (usada
  // para aceitar erros do frame NOVO mesmo dentro da janela de transição) e
  // limpa o sinal de morte — o frame anterior moribundo não contamina o novo.
  useEffect(() => {
    activeIframeUrlRef.current = activeIframeUrl;
    frameFatalRef.current = false;
    renewingSinceRef.current = 0;
    renewingUntilRef.current = 0;
    mseNativeGraceFrameRef.current = "";
    mseNativeGraceUntilRef.current = 0;
    intentionalPauseClearedAtRef.current = 0;
    // Frame novo (URL/epoch) libera o fallback de startup de novo:
    // sem reset, reabertura ou troca de URL sem bump de epoch com
    // a mesma chave bloqueava o fallback do frame novo em silêncio.
    startupFallbackFiredFrameRef.current = "";
    // Graça do gesto é do frame onde nasceu: frame novo cancela o
    // TIMER junto do prazo (só zerar o prazo deixava o timer vivo —
    // o ramo offline/oculto ressuscitava o prazo no frame novo e o
    // julgamento velho vazava pra ele). Gesto já nascido neste frame
    // (mesma chave) não é tocado.
    if (gestureGraceFrameRef.current !== `${activeIframeUrl || ""}:${frameEpoch}`) {
      if (gestureGraceTimerRef.current) clearTimeout(gestureGraceTimerRef.current);
      gestureGraceTimerRef.current = null;
      gestureGraceUntilRef.current = 0;
      gestureGraceFrameRef.current = "";
    }
  }, [activeIframeUrl, frameEpoch]);

  // Watchdog de segurança do Overlay de Carregamento e Iframe:
  // Em Smart TVs (TCL, Samsung, LG) ou navegadores com política estrita de autoplay, o navegador
  // bloqueia o início automático com som e mantém o vídeo pausado aguardando interação.
  // Após 4.5 segundos com o iframe montado, garantimos que o overlay preto ("Carregando Vídeo...")
  // saia e o iframe fique 100% visível, permitindo ao usuário iniciar via controle remoto.
  // EXCEÇÃO: frame que declarou morte (WATCHPLAY_ERROR interno) nunca é revelado —
  // o fallback silencioso cuida e o usuário permanece no spinner.
  useEffect(() => {
    if (!activeIframeUrl || error) return;
    const loadingSafetyTimer = setTimeout(() => {
      setPlayerSkinReady(true);
      if (frameFatalRef.current) return;
      const skinSupported = isSkinSupportedServerKey(selectedServerKey);
      if (!skinSupported || playbackConfirmedRef.current || healthPlaybackStartedRef.current || pausedReadyRef.current) {
        setIsLoading(false);
        setIframeVisible(true);
      }
    }, 4500);
    return () => clearTimeout(loadingSafetyTimer);
  }, [activeIframeUrl, error, selectedServerKey]);

  // Ao abrir o modal ou mudar mídia: prioriza o Player 1 (WatchPlayer) com skin Netflix
  useEffect(() => {
    if (isOpen) {
      // Nova abertura/mudança de mídia = novo frame: bump gera
      // frameClockKey novo (relógios de startup não herdam o tempo
      // de um frame anterior com URL byte-idêntica sem cb=, ex.
      // pré-resolvida do health) e reativa as guardas anti-tick/
      // erro residual de 1,5s/3s.
      bumpTransitionEpoch();
      // Abertura explícita do título: se ele tinha sido removido do
      // Continue Assistindo (supressão anti-ressurreição da sessão
      // anterior/mini-player), reassistir volta a gravar progresso.
      clearRemovedTitleSuppression({
        id: effectiveMovieId || tmdbId || resolvedId || "",
        tmdbId: effectiveMovieId || tmdbId || undefined,
        type: isSeries ? "series" : "movie",
        profileId: sessionProfileIdRef.current,
      });
      // Marcadores são do conteúdo anterior até provar o contrário:
      // sem reset na abertura, créditos/intro de um episódio vazavam
      // p/ o próximo título (filme nunca busca marcador e herdava o
      // do episódio — ao cruzar aquele ponto o save marcava o filme
      // concluído e ele sumia do Continue Assistindo). Série re-busca
      // pela chave nova no tick de perto-do-fim.
      creditsMarkerRef.current = { key: "", startSec: null, requested: false };
      setCreditsStartSec(null);
      setMarkerSkipSegments([]);
      setProviderIntro(null);
      introMarkerRef.current = null;
      setIsIntroActive(false);
      const parsed = parseMediaFromUrl(defaultUrl || "");
      const targetSeason = initialSeason || parsed.season || 1;
      const targetEpisode = initialEpisode || parsed.episode || 1;
      setSeason(targetSeason);
      setEpisode(targetEpisode);
      setBlockedAdsCount(0);
      setError(null);
      setIsLoading(true);
      setActiveIframeUrl(null);
      setPlayerSkinReady(false); // Reset overlay anti-flash ao abrir/mudar mídia
      healthPlaybackStartedRef.current = false;
      playbackConfirmedRef.current = false;
      setPausedReady(false);
      intentionalPauseRef.current = null;
      pendingManualPauseRef.current = null;
    metadataStartedRef.current = false; // Reset de reprodução real
      setIframeVisible(false); // Oculta iframe até rodar
      // fallbackAttemptsRef não é mais limpo aqui cegamente. Limpamos quando volta a conexão ou toca com sucesso
      retrySameServerRef.current = false;
      forceRetrySameServerRef.current = false;
      hasPlayedRef.current = false;
      pausedAtRef.current = null;
      hasSeekedInitialTimeRef.current = false;
      // Retomada fria: posição inicial >10s recua ~5s (troca de
      // servidor/fallback e resume de pausa não recuam). Concluído
      // unificado (>=95% ou restam <60s, conferido no histórico)
      // recomeça do zero em vez de retomar nos créditos. Duração
      // salva fica no plano p/ proporcional se o corte divergir.
      pendingSeekRef.current = null;
      userSeekedRef.current = false;
      const savedItem = lookupSavedPlayback(targetSeason, targetEpisode);
      const coldSavedTime = isFiniteSec(initialTime) && initialTime > 0 ? initialTime : 0;
      // "Reassistir do início" (Continue/Detalhes): initialTime=0
      // explícito com ponto salvo neste episódio/filme = intenção de
      // restart até o 1º save confirmado perto do início (a
      // anti-regressão do histórico não ressuscita o ponto antigo).
      if (initialTime === 0 && savedItem && !savedItem.completed &&
          savedItem.currentTime > 120 &&
          (!isSeries || (Number(savedItem.season ?? targetSeason) === targetSeason &&
            Number(savedItem.episode ?? targetEpisode) === targetEpisode))) {
        markExplicitRestartIntent({
          id: effectiveMovieId || tmdbId || resolvedId,
          tmdbId: effectiveMovieId || tmdbId || undefined,
          type: isSeries ? "series" : "movie",
          season: isSeries ? targetSeason : undefined,
          episode: isSeries ? targetEpisode : undefined,
          profileId: sessionProfileIdRef.current,
        });
      }
      const coldCompleted = coldSavedTime > 0 && !!savedItem &&
        Math.abs(savedItem.currentTime - coldSavedTime) <= 15 &&
        (savedItem.completed || isCompletedPosition(savedItem.currentTime, savedItem.duration));
      // Recuo uma vez só: quem abre (App) já pode ter recuado 5s do
      // salvo; se initialTime == salvo, o recuo é daqui. Sem evidência
      // no histórico, initialTime é a posição final de retomada.
      const savedMatchesInitial = !!savedItem && Math.abs(savedItem.currentTime - coldSavedTime) <= 2;
      const alreadyRewound = !!savedItem && coldSavedTime > 10 &&
        Math.abs(savedItem.currentTime - (coldSavedTime + 5)) <= 2;
      const planSavedTime = savedItem && (savedMatchesInitial || alreadyRewound)
        ? savedItem.currentTime
        : coldSavedTime;
      armResumePlan({
        savedTimeSec: coldCompleted ? 0 : planSavedTime,
        savedDurationSec: savedItem?.duration ?? null,
        cold: !!(savedMatchesInitial || alreadyRewound),
        label: `open:${targetSeason}:${targetEpisode}`,
      });
      lastKnownTimeRef.current = coldCompleted
        ? 0
        : (savedMatchesInitial || alreadyRewound)
          ? coldResumePosition(planSavedTime)
          : coldSavedTime;
      lastKnownDurationRef.current = 0;

      // Se solicitado abertura direta em tela cheia (ex: vindo do card "Continue Assistindo")
      if (autoFullscreen) {
        void enterExpandedLandscape();
      }

      // Inicialização do servidor: prioriza MixDrop para links dedicados, e WatchPlayer como padrão
      const initialSelectionEpoch = ++serverSelectionEpochRef.current;
      const setupInitialServer = async () => {
        // NOVO: se a URL inicial é blob: ou capacitor:// (playback offline),
        // usa ela direto — sem montar URL do mixdrop-stream.
        const isOfflineUrl = defaultUrl && (
          defaultUrl.startsWith("blob:") ||
          defaultUrl.startsWith("capacitor://") ||
          defaultUrl.startsWith("file://") ||
          defaultUrl.match(/^https?:\/\/localhost\/_capacitor_file_\//) !== null
        );
        if (isOfflineUrl && defaultUrl) {
          console.log("[VideoPlayerModal] URL offline detectada (blob/capacitor). Renderizando <video> direto.");
          // Sem prepareStartup no offline: marca verificado pra o seletor
          // não ficar em skeleton eterno (lista histórica liberada).
          setStartupVerifiedIdentity(`${isSeries ? 'tv' : 'movie'}:${String(effectiveMovieId || tmdbId || resolvedId)}:${isSeries ? `${targetSeason}:${targetEpisode}` : ''}`);
          setSelectedServerKey("srv_download");
          setUrlInput(defaultUrl);
          handleExtract(defaultUrl);
          return;
        }

        // Aguarda os bloqueios dinâmicos do painel ADM ANTES de escolher ou sondar qualquer servidor,
        // evitando que o player abra em um servidor excluído/bloqueado por race condition.
        const blockLookupId = tmdbId ? Number(tmdbId) : (effectiveMovieId ? Number(effectiveMovieId) : null);
        const activeBlockedKeys = (blockLookupId && !isNaN(blockLookupId))
          ? await fetchBlockedServers(blockLookupId, true)
          : blockedServerKeys;
        if (initialSelectionEpoch !== serverSelectionEpochRef.current) return;
        if (activeBlockedKeys.size > 0) {
          setBlockedServerKeys(activeBlockedKeys);
        }

        const eligibleServerList = serversRef.current.filter(s => !isBlockedByAdmin(s.key, activeBlockedKeys));
        const eligibleKeys = eligibleServerList.map(s => s.key);
        const safeInitialServerKey = normalizeVisibleServerKey(initialServerKey, eligibleServerList);

        const isMixdropTarget =
          (defaultUrl && (defaultUrl.includes("mixdrop.") || defaultUrl.includes("mxdrop.") || defaultUrl.includes("/api/md-stream"))) ||
          resolvedId === "969681" ||
          imdbId === "tt22084616" ||
          (title && title.toUpperCase().includes("HOMEM-ARANHA: UM NOVO DIA"));

        let prefServer: string | undefined = undefined;
        if (tmdbId) {
          try {
            prefServer = normalizeVisibleServerKey(
              localStorage.getItem(preferredServerStorageKey(tmdbId, isSeries)),
              eligibleServerList
            );
          } catch (e) { }
        }

        // BYSE is the default; an explicit or saved choice still takes priority even when BYSE cache cooled down.
        const hasExplicitUserServer = Boolean(safeInitialServerKey || prefServer);
        let targetServerKey = preferredPlaybackServer(eligibleKeys, safeInitialServerKey, prefServer);
        try {const chosen=await prepareStartup(targetSeason,targetEpisode,initialSelectionEpoch,targetServerKey,eligibleKeys,false,hasExplicitUserServer);if(!chosen)return;targetServerKey=chosen;}catch{if(initialSelectionEpoch!==serverSelectionEpochRef.current)return;}
        if(initialSelectionEpoch!==serverSelectionEpochRef.current)return;
        let targetUrl: string;
        // fileId ja resolvido neste setup: a montagem final da URL do
        // MixDrop tem que reaproveita-lo (nunca descartar e forcar o
        // backend a re-resolver o catalogo).
        let initialMixdropFid: string | null = null;
        if (!startupPlanRef.current && targetServerKey === "srv_streamtape" && tmdbId) await waitForPlayerLookup(lookupMixdropFileId(targetSeason, targetEpisode));

        // defaultUrl MixDrop NÃO força sobre a verificação: com plano
        // do prepareStartup, quem manda é a fonte provada/áudio/
        // preferência explícita já escolhida (só usa a URL dedicada se
        // o escolhido É o MixDrop). Sem plano (probe falhou) e sem
        // escolha explícita/salva, o link dedicado segue valendo.
        const mixdropDedicatedAllowed = targetServerKey === "srv_mixdrop" ||
          (!startupPlanRef.current && !hasExplicitUserServer);
        if (!isSeries && isMixdropTarget && mixdropDedicatedAllowed && !isBlockedByAdmin("srv_mixdrop", activeBlockedKeys) && defaultUrl && (defaultUrl.includes("mixdrop.") || defaultUrl.includes("mxdrop."))) {
          targetServerKey = "srv_mixdrop"; targetUrl = defaultUrl;
        } else {
          let resolvedTargetUrl = "";
          if (targetServerKey === "srv_mixdrop" && !startupPlanRef.current) {
            const fid = await lookupMixdropFileId(targetSeason, targetEpisode);
            if (fid) {
              initialMixdropFid = fid;
              resolvedTargetUrl = buildBalancedMixdropUrl(fid, targetSeason, targetEpisode) || "";
            }
          }

          if (resolvedTargetUrl) {
            targetUrl = resolvedTargetUrl;
          } else {
            const targetSrv = eligibleServerList.find(s => s.key === targetServerKey) || eligibleServerList[0] || serversRef.current[0];
            targetUrl = isSeries
              ? targetSrv.buildUrl(resolvedId, targetSeason, targetEpisode)
              : targetSrv.buildUrl(resolvedId);
          }
        }

        // ── Fim do "fallback fantasma" do MixDrop ──
        // mxdrop.top/e/{imdbId|tmdbId} NUNCA é um fileId real do MixDrop — a URL
        // fabricada sempre dá 502 ("possivelmente deletado") e queimava ~20s do
        // usuário (502 → recovery → comutação lenta). Se sobrou só ela, inicia
        // buscando o fileId real de forma transparente, ou vai pro próximo servidor.
        if (targetServerKey === "srv_mixdrop" && targetUrl && !(effectiveMovieId || tmdbId)) {
          let looksFabricated = false;
          try {
            const decoded = decodeURIComponent(targetUrl);
            looksFabricated = /mxdrop\.top\/e\/(tt\d+|\d{4,})/.test(decoded);
          } catch { /* ignora decode malformado */ }
          
          if (looksFabricated) {
            console.warn("[VideoPlayerModal] MixDrop com URL fabricada detectado. Resolvendo fileId real antes de abrir...");
            const fid = await lookupMixdropFileId(targetSeason, targetEpisode);
            if (fid) {
              initialMixdropFid = fid;
              console.log("[VideoPlayerModal] FileId resolvido com sucesso na inicialização:", fid);
              targetUrl = buildBalancedMixdropUrl(fid, targetSeason, targetEpisode) || "";
            } else {
              console.warn("[VideoPlayerModal] Scraper não encontrou fileId real. Iniciando pelo próximo servidor...");
              const nextSrv = serversRef.current.find(s => s.key !== "srv_mixdrop");
              if (nextSrv) {
                targetServerKey = nextSrv.key;
                targetUrl = isSeries
                  ? nextSrv.buildUrl(resolvedId, targetSeason, targetEpisode)
                  : nextSrv.buildUrl(resolvedId);
              }
            }
          }
        }

        if (startupPlanRef.current?.urls[targetServerKey]) {
          targetUrl = withResumeTimeParam(startupPlanRef.current.urls[targetServerKey], lastKnownTimeRef.current);
        } else if (lastKnownTimeRef.current > 2) {
          // Sem urls[key] (fast-path/falha do probe): buildUrl com closure
          // velha de season/episode omite o t= (só põe no mesmo episódio)
          // e VIP/WatchPlay nunca põem — reaplica aqui, igual ao
          // handleServerSwitch/useEpisodeNavigation. MixDrop reaplica de
          // novo abaixo (idempotente, substitui o t=).
          targetUrl = withResumeTimeParam(targetUrl, lastKnownTimeRef.current);
        }
        if (targetServerKey === 'srv_mixdrop' && (effectiveMovieId || tmdbId)) {
          // Bug #9: nunca sobrescrever com fid undefined (descartava o
          // fileId resolvido) nem perder o ?t= — com o modal ja montado
          // (mini-player/watch party trocando de episodio) a closure de
          // season/episode ainda e a antiga, sameEpisode da false e o
          // time ia 0, fazendo o MSE carregar de 0:00. Reaproveita o fid
          // do setup/cache e reaplica a retomada por cima, igual a
          // useEpisodeNavigation.
          const lookupId = effectiveMovieId || tmdbId;
          const fidKey = mediaType === 'series' && !resolvedAsMovie
            ? `tv:${lookupId}:${targetSeason}:${targetEpisode}`
            : `movie:${lookupId}`;
          const urlFid = (() => {
            try {
              const m = decodeURIComponent(targetUrl).match(/(?:mixdrop|mxdrop)\.[^/]+\/e\/([A-Za-z0-9_-]+)/);
              return m && !/^tt\d+$/.test(m[1]) && !/^\d+$/.test(m[1]) ? m[1] : null;
            } catch { return null; }
          })();
          const fid = initialMixdropFid || mixdropFileIdsRef.current[fidKey] || urlFid;
          targetUrl = withResumeTimeParam(
            buildBalancedMixdropUrl(fid, targetSeason, targetEpisode) || targetUrl,
            lastKnownTimeRef.current,
          );
        }
        if (initialSelectionEpoch !== serverSelectionEpochRef.current) return;
        setSelectedServerKey(targetServerKey);
        setIsLoading(true);
        setIframeVisible(false);
        playbackConfirmedRef.current = false;
        setPausedReady(false);
        healthPlaybackStartedRef.current = false;

        setUrlInput(targetUrl);
        handleExtract(targetUrl);
      };

      setupInitialServer();
    } else {
      setActiveIframeUrl(null);
      setError(null);
      fallbackAttemptsRef.current.clear();
    startupExpandedRef.current=false;
    }
    return () => { serverSelectionEpochRef.current++; startupControllerRef.current?.abort(); startupPlanRef.current=null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, defaultUrl, isSeries, resolvedId, initialSeason, initialEpisode, imdbId]);

  // Anexa ou substitui ?t=<segundos inteiros> sem duplicar o parâmetro (evita req.query.t virar array/NaN)
  // e respeitando URLs que ainda não possuem query string.
  const withResumeTimeParam = (url: string, seconds: number) => {
    const cleanSec = Math.max(0, Math.floor(Number(seconds) || 0));
    if (!url || cleanSec <= 0) return url;
    if (/[?&]t=[^&]*/.test(url)) {
      return url.replace(/([?&])t=[^&]*/, `$1t=${cleanSec}`);
    }
    return `${url}${url.includes("?") ? "&" : "?"}t=${cleanSec}`;
  };

  // Converte URLs do WatchPlayer e MixDrop para endpoints otimizados com autoplay instantâneo e Skin Netflix
  const resolveStreamIframeUrl = (url: string) => {
    if (!url) return "";
    // Guard: se já é um endpoint /api/, retorna direto — evita double-encoding
    // Ex: /api/md-stream?url=https%3A%2F%2Fmxdrop.top%2Fe%2F{id}
    // sem esse guard, o includes("mxdrop.") abaixo batia no query string e re-encodava
    if (url.startsWith("/api/")) return url;
    if (url.includes("watchplay.shop")) {
      // Normaliza v1 -> v2: abertura sempre na mesma origem que o probe de
      // saúde sonda (URLs salvas/catálogo ainda trazem v1).
      const normalized = url.replace("://v1.watchplay.shop", "://v2.watchplay.shop");
      return `/api/watchplayer-stream?url=${encodeURIComponent(normalized)}`;
    }
    if (url.includes("myembed.biz") || url.includes("playerflix.ink")) {
      const parsed = parseMediaFromUrl(url);
      const targetId = parsed.id || imdbId || resolvedId;
      const targetType = parsed.isSeries ? "tv" : "movie";
      return `/api/myembed-stream?id=${targetId}&type=${targetType}&s=${parsed.season || season}&e=${parsed.episode || episode}&cb=${Date.now()}`;
    }
    if (url.includes("REMOVED.stream")) {
      return url; // Removido
    }
    if (url.includes("mxdrop.") || url.includes("mixdrop.")) {
      return `/api/md-stream?url=${encodeURIComponent(url)}`;
    }
    return url;
  };

  // Origens confiáveis para recepção de eventos do player
  const isTrustedPlayerEvent = (event: MessageEvent): boolean => {
    // 1. Só aceita mensagens vindas do iframe do player ou da própria janela da aplicação
    if (!isCurrentPlayerMessageSource(event.source, iframeRef.current?.contentWindow, window, isOfflineMediaRef.current,
      event.data?.playerFrameUrl, iframeRef.current?.src)) {
      return false;
    }
    // 2. Valida origem da mensagem - estrita: apenas origem do iframe atual ou app
    if (!event.origin) return false;
    // src do iframe pode ser inválido (fonte custom/legada): origem
    // ilegível = não confiável, nunca exceção no handler de mensagens.
    let currentIframeOrigin: string | null = null;
    try {
      currentIframeOrigin = iframeRef.current?.src
        ? new URL(iframeRef.current.src, window.location.origin).origin
        : null;
    } catch { currentIframeOrigin = null; }
    const allowedOrigins = [
      window.location.origin,
      currentIframeOrigin,
    ].filter(Boolean) as string[];
    if (allowedOrigins.includes(event.origin)) return true;
    if (event.origin === "null" && iframeRef.current?.contentWindow && event.source === iframeRef.current.contentWindow) {
      return true;
    }
    return false;
  };

  // Escuta postMessages emitidos pelo WatchPlayer com validação de segurança
  useEffect(() => {
    const handlePlayerWindowMessages = (event: MessageEvent) => {
      if (!isTrustedPlayerEvent(event)) return;
      if (event.data?.type === 'WATCHPLAY_SOURCE' && event.data.provider === 'mixdrop') {
        mixdropRoutingRef.current.track(String(event.data.fileId || '')); return;
      }

      if (!event.data) return;

      // Remove overlay preto quando o player estiver pronto (duration > 0)
      const msgType = event.data.type || event.data.event;
      // Bloqueio de autoplay declarado pelo embed: aguardando gesto,
      // sem punir o servidor (botão de play sobre a capa).
      if (isAutoplayBlockedMessage(msgType)) {
        // Pausa intencional (troca manual pausada/host pausado/PAUSE da
        // skin) não é bloqueio: sem capa de gesto sobre ela.
        if (!playbackConfirmedRef.current && !pausedReadyRef.current && !hasIntentionalPause()) {
          setAwaitingGesture(true);
        }
        return;
      }
      const isStatusMessage = msgType === "WATCHPLAY_STATUS" ||
        msgType === "PLAYER_STATUS" ||
        msgType === "status" ||
        msgType === "timeupdate" ||
        msgType === "PLAYER_EVENT";

      if (isStatusMessage) {
        const data = (msgType === "PLAYER_EVENT" && event.data.data) ? event.data.data : (event.data.data || event.data);
        // Tick inválido (NaN/Infinity/negativo ou além da duração) não
        // vira posição nem alimenta near-end/lastKnown.
        const incomingDuration = isFiniteSec(data.duration) && data.duration > 0 ? data.duration : null;
        const rawIncomingTime = isFiniteSec(data.currentTime) && data.currentTime >= 0 ? data.currentTime : null;
        const hasValidIncoming = rawIncomingTime !== null &&
          !(incomingDuration !== null && rawIncomingTime > incomingDuration + 1);
        const incomingTime = hasValidIncoming ? rawIncomingTime : 0;

        // Tick residual da identidade anterior após troca rápida:
        // posição muito além do esperado do conteúdo novo é descartada
        // (retomada legítima perto do esperado passa na hora).
        const isRecentTransition = Date.now() - transitionEpochRef.current < 1500;
        const resumePlan = resumePlanRef.current;
        const expectedResumeSec = resumePlan
          ? (resumePlan.cold ? coldResumePosition(resumePlan.savedTimeSec) : resumePlan.savedTimeSec)
          : lastKnownTimeRef.current;
        if (hasValidIncoming && isStaleIdentityTick({
          incomingSec: incomingTime,
          expectedSec: expectedResumeSec,
          msSinceChange: Date.now() - transitionEpochRef.current,
          pendingTargetSec: pendingSeekRef.current?.targetSec ?? null,
        })) {
          return;
        }

        // Ignora mensagens de iframes antigos (epoch mismatch)
        if (event.data.epoch !== undefined && event.data.epoch !== serverSelectionEpochRef.current) {
          return;
        }

        // --- LÓGICA DE PAUSA BLINDADA (Triplo Check) ---
        let isPaused: boolean | undefined = undefined;

        // 1. Sinais explícitos do player
        if (data.paused === true || data.paused === "true" || data.event === "pause" || msgType === "pause") {
          isPaused = true;
        } else if (data.paused === false || data.paused === "false" || data.event === "play" || data.event === "playing" || msgType === "play" || msgType === "playing") {
          isPaused = false;
        }

        // 2. Sinais implícitos (Evolução do relógio = tocando)
        if (isPaused === undefined && incomingTime > 0) {
          const diff = incomingTime - lastKnownTimeRef.current;
          // Se o relógio andou pra frente numa fração normal, está tocando.
          // Trocamos diff > 0.05 por diff > 0 para prever players que emitem timeupdate a 60fps (diff = 0.016)
          // Se o diff for muito alto (> 1.5s), foi um Seek (usuário saltou no tempo).
          if (diff > 0 && diff < 1.5) {
            isPaused = false;
          }
        }

        // 3. Aplica o cronômetro (nunca mata um player que retomou reprodução normalmente após pausa;
        // se o token realmente tiver expirado, o próprio player/watchdog reage ao erro/travamento real)
        if (isPaused === true) {
          if (!pausedAtRef.current) {
            pausedAtRef.current = Date.now();
            // Novo episódio de pausa: um reload de renovação volta a ser
            // permitido se a retomada falhar.
            resumeRef.current.episodeRetried = false;
            resumeRef.current.renewedOk = false;
          }
        } else if (isPaused === false) {
          hasPlayedRef.current = true;
          // PLAY direto no embed (sem intenção via skin): arma o watchdog
          // de retomada com a duração da pausa antes de limpar o relógio.
          if (pausedAtRef.current) armResumeWatchdogRef.current(Date.now() - pausedAtRef.current);
          pausedAtRef.current = null;
          clearAutoplayCandidate();
          if (awaitingGestureRef.current) setAwaitingGesture(false);
          if (playbackConfirmedRef.current && !playbackConfirmedAtRef.current) {
            playbackConfirmedAtRef.current = Date.now();
          }
        }
        if (isPaused === true && playbackConfirmedRef.current) {
          // Pausa quebra a continuidade p/ fins de orçamento de reload.
          playbackConfirmedAtRef.current = 0;
        }
        // Pausa intencional vigente ANTES de consumir o pending: é ela
        // que separa este tick de autoplay bloqueado mais abaixo.
        const intentionalPause = hasIntentionalPause();
        // Pausa capturada na troca manual: reaplica na fonte nova até
        // tick pausado confirmar (TTL 90s — fonte lenta/sole-proven
        // pode passar de 30s; PLAY explícito limpa).
        {
          const pendingPause = pendingManualPauseRef.current;
          if (pendingPause) {
            if (pendingPause.identity !== healthIdentityRef.current ||
                pendingPause.serverKey !== selectedServerKey ||
                Date.now() - pendingPause.requestedAtMs > 90_000 ||
                isPaused === true) {
              pendingManualPauseRef.current = null;
            } else if (isPaused === false && Date.now() - pendingPause.lastSentAtMs >= 400) {
              pendingPause.lastSentAtMs = Date.now();
              const target = isOfflineMediaRef.current ? window : iframeRef.current?.contentWindow;
              target?.postMessage({ type: "PAUSE" }, "*");
            }
          } else if (intentionalPause && isPaused === false && !playbackConfirmedRef.current) {
            // Só pré-confirmação: depois de tocar confirmado, play
            // direto no embed (controle nativo) não é combatido.
            // Guest com host tocando: transporte é do host — registro
            // local (background) não reaplica PAUSE contra a sala.
            if (watchPartyRoleRef.current === "guest" && !watchPartyHostPausedRef.current) {
              intentionalPauseRef.current = null;
            } else if (Date.now() - lastIntentionalPauseSentAtRef.current >= 400) {
              // Host pausado/troca de episódio pausado/PAUSE da skin:
              // fonte nova que autoplayou volta a pausar até confirmar.
              lastIntentionalPauseSentAtRef.current = Date.now();
              const target = isOfflineMediaRef.current ? window : iframeRef.current?.contentWindow;
              target?.postMessage({ type: "PAUSE" }, "*");
            }
          } else if (intentionalPause && isPaused === false && playbackConfirmedRef.current) {
            // Tocando confirmado (ex.: play direto no embed após pausa
            // da skin): registro intencional ficou obsoleto.
            intentionalPauseRef.current = null;
          }
        }
        if (isFiniteSec(data.playbackRate) && data.playbackRate > 0) {
          lastPlaybackRateRef.current = data.playbackRate;
        }
        if (typeof data.buffering === "boolean") lastBufferingRef.current = data.buffering;
        if (data.renewing === true) {
          const nowMs = Date.now();
          if (!renewingSinceRef.current) renewingSinceRef.current = nowMs;
          renewingUntilRef.current = Math.min(renewingSinceRef.current + 65_000, nowMs + 10_000);
          if (resumeRef.current.intentAt) {
            resumeRef.current.renewingUntil = Math.min(
              resumeRef.current.intentAt + 50_000,
              nowMs + 10_000,
            );
          }
        } else if (renewingSinceRef.current) {
          renewingSinceRef.current = 0;
          renewingUntilRef.current = 0;
        }
        if (data.buffering === true) clearAutoplayCandidate();
        // Autoplay bloqueado: pronto (duration/readyState) e pausado antes
        // de confirmar. Persiste AUTOPLAY_GESTURE_CONFIRM_MS p/ não piscar
        // botão no tick inicial de quem ainda vai dar play sozinho.
        const autoplayBlockedStatus = isAutoplayBlockedStatus({
          paused: isPaused,
          durationSec: incomingDuration,
          readyState: isFiniteSec(data.readyState) ? data.readyState : null,
          buffering: typeof data.buffering === "boolean" ? data.buffering : null,
          playbackConfirmed: playbackConfirmedRef.current,
          // Pausado porque pediram (ou já liberado pausado-pronto, com
          // skin clicável) nunca vira capa de gesto.
          intentionalPause: intentionalPause || pausedReadyRef.current,
        });
        if (autoplayBlockedStatus) autoplayCandidateLastMatchRef.current = Date.now();
        if (!playbackConfirmedRef.current && !awaitingGestureRef.current &&
            !intentionalPause && !pausedReadyRef.current &&
            (data.autoplayBlocked === true || autoplayBlockedStatus)) {
          if (data.autoplayBlocked === true) {
            setAwaitingGesture(true);
          } else if (!autoplayCandidateTimerRef.current) {
            const candidateEpoch = transitionEpochRef.current;
            // readyState 1 (só metadados, preload sem gesto) confirma
            // mais devagar que >= 2; sem isso o watchdog punia a fonte.
            const confirmMs = autoplayGestureConfirmMs(isFiniteSec(data.readyState) ? data.readyState : null);
            autoplayCandidateTimerRef.current = setTimeout(() => {
              autoplayCandidateTimerRef.current = null;
              if (transitionEpochRef.current !== candidateEpoch) return;
              // Status parou de casar (embed morreu/mudou): não declara
              // gesto sobre sinal velho — watchdog volta a valer.
              if (Date.now() - autoplayCandidateLastMatchRef.current > confirmMs + 2500) return;
              // PAUSE intencional pode ter chegado durante a espera do
              // candidato: ele vence o gesto.
              if (!playbackConfirmedRef.current && !pausedReadyRef.current && !hasIntentionalPause()) {
                setAwaitingGesture(true);
              }
            }, confirmMs);
          }
        }
        // Reprodução sustentada prova fonte saudável: orçamento de reload
        // do mesmo servidor volta ao zero.
        if (playbackConfirmedRef.current && playbackConfirmedAtRef.current &&
            reloadBudgetRef.current.attemptsMs.length > 0) {
          reloadBudgetRef.current = noteSustainedPlayback(reloadBudgetRef.current, {
            key: `${healthIdentityRef.current}:${selectedServerKey}`,
            continuousPlayMs: Date.now() - playbackConfirmedAtRef.current,
          });
        }

        if (incomingDuration !== null) {
          lastKnownDurationRef.current = incomingDuration;
        }
        // Perto do fim (tempo restante real): warm/prepare do próximo
        // episódio + countdown nos últimos segundos. Deduplicado por alvo
        // dentro do helper; duration inválida degrada p/ nada.
        if (hasValidIncoming && incomingDuration !== null) {
          maybeNearEndRef.current(incomingTime, incomingDuration, isPaused, data.buffering === true, isFiniteSec(data.playbackRate) && data.playbackRate > 0 ? data.playbackRate : undefined);
        }
        // Frente C: avanço real do relógio alimenta o aviso de conexão
        // lenta; rate/volume só persistem DEPOIS de aplicar as prefs salvas
        // (status inicial 1x/100% não apaga a preferência do usuário).
        if (incomingTime > lastAdvanceRef.current.time + 0.25 || incomingTime < lastAdvanceRef.current.time - 2) {
          lastAdvanceRef.current = { time: incomingTime, at: Date.now(), playing: isPaused === false };
        } else if (isPaused !== undefined) {
          lastAdvanceRef.current.playing = isPaused === false;
          if (isPaused === true) lastAdvanceRef.current.at = Date.now();
        }
        // Aviso só com evidência sustentada: liso (avançando ou
        // buffering=false) nunca avisa, nem após seek p/ trás.
        if (hasValidIncoming && isPaused !== undefined && !isOfflineMediaRef.current) {
          slowTrackerRef.current = observeSlowConnection(slowTrackerRef.current, {
            nowMs: Date.now(), timeSec: incomingTime, playing: isPaused === false,
            buffering: typeof data.buffering === "boolean" ? data.buffering : null,
          });
          setSlow(slowTrackerRef.current.slow);
        }
        if (prefsAppliedForRef.current === `${healthIdentityRef.current}:${selectedServerKey}` && Date.now() - prefsAppliedAtRef.current > 3000) {
          const patch: Partial<PlayerPrefs> = {};
          // Velocidade NÃO persiste via status: reset interno da fonte
          // (load() volta p/ 1x) apagava a preferência salva. A skin
          // persiste na troca manual e reaplica se a fonte resetar.
          if (isFiniteSec(data.volume) && data.muted !== true && Math.abs(data.volume - playerPrefsRef.current.volume) > 0.01) patch.volume = data.volume;
          if (Object.keys(patch).length) updatePrefs(patch);
        }
        // Seek p/ trás cancela o countdown só com confirmação por ticks
        // consecutivos no maybeNearEnd (histerese anti-piscada) — um tick
        // espúrio aqui derrubava o card e alternava com o da skin.
        const resumeTargetBeforeUpdate = lastKnownTimeRef.current;
        // Status esparso, 2x e resume longo também provam reprodução; os
        // guards de transição/epoch acima já descartaram status stale.
        if (isPlaybackStartedStatus({
          incomingTime,
          lastKnownTime: lastKnownTimeRef.current,
          isPaused,
          duration: incomingDuration ?? undefined,
          readyState: isFiniteSec(data.readyState) ? data.readyState : undefined,
        })) {
          healthPlaybackStartedRef.current = true;
        }
        // 4. Atualiza a memória de tempo (deve ser DEPOIS do diff), só
        // com posição CONFIRMADA: seek pendente ativo mantém a origem
        // (tick intermediário/destino otimista não vira lastKnown);
        // expirado o pending (~9s), o tick real destrava. Fonte que
        // ignora a retomada e toca do zero não sobrescreve o esperado
        // nos primeiros segundos (anti-regressão).
        const pendingSeek = pendingSeekRef.current;
        const pendingVerdict = pendingSeek && hasValidIncoming
          ? classifyPendingSeekTick(pendingSeek, incomingTime, Date.now())
          : null;
        if (pendingSeek && pendingVerdict && pendingVerdict !== "pending") {
          pendingSeekRef.current = null;
          if (resumePlanRef.current) resumePlanRef.current.landed = true;
        }
        const plan = resumePlanRef.current;
        if (plan && hasValidIncoming) {
          if (plan.firstTickAtMs === null) plan.firstTickAtMs = Date.now();
          if (hasLandedNearExpected(incomingTime, expectedResumeSec)) plan.landed = true;
        }
        const pendingBlocksTick = !!pendingSeek && pendingVerdict === "pending" &&
          !isPendingSeekExpired(pendingSeek, Date.now());
        const regressiveTick = !!plan && hasValidIncoming && shouldBlockRegressiveSave({
          candidateSec: incomingTime,
          expectedSec: expectedResumeSec,
          guardFirstTickAtMs: plan.firstTickAtMs,
          nowMs: Date.now(),
          landed: plan.landed,
        });
        if (hasValidIncoming && incomingTime > 0 && !pendingBlocksTick && !regressiveTick &&
            (hasSeekedInitialTimeRef.current || resumeTargetBeforeUpdate <= 2 ||
             incomingTime >= resumeTargetBeforeUpdate - 5 || pendingVerdict === "confirmed")) {
          lastKnownTimeRef.current = incomingTime;
        }

        const metadataPlayAlreadySent = metadataStartedRef.current;
        if (incomingDuration !== null && !metadataStartedRef.current) {
          metadataStartedRef.current = true;
          // Corte diferente: duração real diverge >4% da salva =>
          // posição proporcional; clamp nunca reinicia do zero por
          // fonte curta. Fria concluída reinicia; fria recua 5s.
          const planForTarget = resumePlanRef.current;
          const { targetSec: target } = resolveResumeTarget({
            savedTimeSec: planForTarget ? planForTarget.savedTimeSec : resumeTargetBeforeUpdate,
            savedDurationSec: planForTarget?.savedDurationSec ?? null,
            actualDurationSec: incomingDuration,
            cold: planForTarget?.cold ?? false,
          });
          // Ref, não a closure: o handler não recria quando activeIframeUrl
          // muda, e a URL stale causava SEEK duplicado ou resume suprimido.
          // Só suprime o SEEK se o servidor HONRA o ?t= (wrapper lê e busca
          // sozinho) e o t está perto do alvo; longe (proporcional), um seek
          // corretivo ainda sob a cobertura. WatchPlayer/VIP ignoram t:
          // pra eles o SEEK abaixo é quem garante a posição.
          const urlAlreadyCarriesTime = urlAlreadyCarriesResumeTime(
            selectedServerKey, activeIframeUrlRef.current, target) &&
            // Perto do fim o wrapper pode ignorar/zerar o ?t=: seek
            // corretivo explícito p/ min(alvo, dur-1), nunca suprimido.
            !(incomingDuration > 10 && target >= incomingDuration - 5);
          if (target > 2 && !pendingSeekRef.current &&
              (!hasSeekedInitialTimeRef.current || Math.abs(target - resumeTargetBeforeUpdate) > 2)) {
            hasSeekedInitialTimeRef.current = true;
            lastKnownTimeRef.current = target;
            if (isOfflineMediaRef.current) {
              window.postMessage({ type: "SEEK_ABSOLUTE", time: target, piInternalResume: true }, "*");
              // Segurança: 'seeked' que nunca vem (seek p/ posição já
              // atual, arquivo estranho) não prende PLAY/TOGGLE_PLAY no
              // pending pra sempre — mesmo teto do onLoadedMetadata.
              const seekEpoch = transitionEpochRef.current;
              window.setTimeout(() => {
                if (transitionEpochRef.current !== seekEpoch) return;
                if (!offlineResumeSeekPendingRef.current) return;
                offlineResumeSeekPendingRef.current = false;
                if (offlinePlayAfterSeekRef.current) {
                  offlinePlayAfterSeekRef.current = false;
                  window.postMessage({ type: "PLAY" }, "*");
                }
              }, 3000);
            } else if (!urlAlreadyCarriesTime) {
              iframeRef.current?.contentWindow?.postMessage({ type: "SEEK", targetTime: target }, "*");
              iframeRef.current?.contentWindow?.postMessage({ type: "SEEK_ABSOLUTE", time: target }, "*");
            }
          } else if (target <= 2 && (resumeTargetBeforeUpdate > 2 || offlineResumeSeekPendingRef.current)) {
            // Alvo zerado/curto (fria concluída >=95% reassiste do zero):
            // o pending armado na ponte NÃO pode sobreviver — sem seek
            // nenhum 'seeked' vem p/ limpar, e o PLAY logo abaixo (e todo
            // PLAY/TOGGLE_PLAY da skin) ficava bloqueado pra sempre.
            // Seek p/ o alvo também desfaz o seek cru do onLoadedMetadata
            // p/ perto do fim, se ele rodou antes deste status.
            hasSeekedInitialTimeRef.current = true;
            lastKnownTimeRef.current = target;
            if (isOfflineMediaRef.current) {
              offlineResumeSeekPendingRef.current = false;
              offlinePlayAfterSeekRef.current = false;
              window.postMessage({ type: "SEEK_ABSOLUTE", time: target, piInternalResume: true }, "*");
            } else if (!urlAlreadyCarriesTime) {
              iframeRef.current?.contentWindow?.postMessage({ type: "SEEK", targetTime: target }, "*");
              iframeRef.current?.contentWindow?.postMessage({ type: "SEEK_ABSOLUTE", time: target }, "*");
            }
          }
          // Pausa intencional (troca manual/episódio pausado, host
          // pausado, PAUSE da skin): metadata da fonte nova não autoplaya.
          if (intentionalPause) {
            const target = isOfflineMediaRef.current ? window : iframeRef.current?.contentWindow;
            target?.postMessage({ type: "PAUSE" }, "*");
          } else if (isOfflineMediaRef.current) {
            window.postMessage({ type: "PLAY" }, "*");
          } else if (isPaused !== false) {
            iframeRef.current?.contentWindow?.postMessage({ type: "PLAY" }, "*");
          }
        }

        // Garantia de autoplay do avanço: episódio novo pronto e
        // pausado pré-confirmação, sem pausa intencional, reenvia PLAY
        // (throttle+teto no helper). Tocando desarma; PAUSE da skin
        // registra intencional e o helper barra — nunca briga com o
        // usuário nem com a capa de gesto já declarada.
        {
          const advance = advanceAutoplayRef.current;
          if (advance && isPaused === false &&
              advance.season === season && advance.episode === episode) {
            advanceAutoplayRef.current = null;
          } else if (advance && shouldResendAdvanceAutoplayPlay({
            armed: true,
            targetMatches: advance.season === season && advance.episode === episode,
            playbackConfirmed: playbackConfirmedRef.current,
            intentionalPause,
            pausedReady: pausedReadyRef.current,
            awaitingGesture: awaitingGestureRef.current,
            guest: watchPartyRoleRef.current === "guest",
            offline: isOfflineMediaRef.current,
            documentHidden: typeof document !== "undefined" && document.visibilityState === "hidden",
            paused: isPaused,
            durationSec: incomingDuration,
            readyState: isFiniteSec(data.readyState) ? data.readyState : null,
            metadataPlaySent: metadataPlayAlreadySent,
            attempts: advance.attempts,
            msSinceLastSend: Date.now() - advance.lastSentAtMs,
          })) {
            advance.attempts += 1;
            advance.lastSentAtMs = Date.now();
            try { iframeRef.current?.contentWindow?.postMessage({ type: "PLAY" }, "*"); } catch { /* frame trocando */ }
          }
        }

        // Pausa intencional confirmada + metadados válidos: fonte
        // pronta e parada porque pediram. Libera skin/iframe/loading
        // (controles clicáveis, sem capa de gesto) sem fingir
        // playbackConfirmed — watchdog segura, saúde/telemetria e
        // retorno da troca manual seguem exigindo reprodução real.
        if (!playbackConfirmedRef.current && hasValidIncoming && isIntentionalPausedReady({
          paused: isPaused,
          durationSec: incomingDuration,
          intentionalPause,
        })) {
          if (!intentionalPauseRef.current ||
              intentionalPauseRef.current.identity !== healthIdentityRef.current ||
              intentionalPauseRef.current.serverKey !== selectedServerKey) {
            intentionalPauseRef.current = {
              identity: healthIdentityRef.current,
              serverKey: selectedServerKey,
              requestedAtMs: intentionalPauseRef.current?.requestedAtMs ?? Date.now(),
              expiresAtMs: null,
            };
          }
          clearAutoplayCandidate();
          if (awaitingGestureRef.current) setAwaitingGesture(false);
          setPlayerSkinReady(true);
          setIsLoading(false);
          setIframeVisible(true);
          setPausedReady(true);
        }

        if (!playbackConfirmedRef.current) {
          // Posição >1s com tick PAUSADO (retomada/autoplay bloqueado
          // já seekado) não confirma playback: matava o candidato a
          // autoplay bloqueado e a capa com play nunca aparecia.
          const isPlaying =
            healthPlaybackStartedRef.current ||
            (isPaused === false && hasValidIncoming && incomingTime > 0.1) ||
            (isPaused === false && isFiniteSec(data.readyState) && data.readyState >= 3) ||
            (isPaused === false && hasValidIncoming && incomingTime > 1);

          if (isPlaying) {
            // Se for transição recente (< 800ms), aguarda estabilização do novo frame
            if (isRecentTransition && Date.now() - transitionEpochRef.current < 800) {
              return;
            }

            playbackConfirmedRef.current = true;
            playbackConfirmedAtRef.current = Date.now();
            // Reprodução confirmada vira evidência: último servidor
            // bom deste conteúdo + health available com checkedAt atual
            // (seletor/fallback não tratam quem toca como desconhecido).
            lastConfirmedServerRef.current = {
              identity: healthIdentityRef.current,
              key: selectedServerKey,
              positionSec: lastKnownTimeRef.current,
              at: Date.now(),
            };
            if (manualSwitchReturnRef.current?.toKey === selectedServerKey) {
              manualSwitchReturnRef.current = null;
            }
            {
              const prevHealth = healthRef.current.identity === healthIdentityRef.current
                ? healthRef.current.servers : {};
              const nextHealth = {
                ...prevHealth,
                [selectedServerKey]: {
                  ...prevHealth[selectedServerKey],
                  state: 'available' as const,
                  checkedAt: Date.now(),
                  reason: prevHealth[selectedServerKey]?.reason || 'playback_confirmed',
                },
              };
              healthRef.current = { identity: healthIdentityRef.current, servers: nextHealth };
              setServerHealth(healthRef.current);
            }
            clearAutoplayCandidate();
            setAwaitingGesture(false);
            if (!isOfflineMediaRef.current) {
              playTelemetryRef.current.noteSuccess(selectedServerKey);
            }
            // Frente C: restaura velocidade/volume salvos uma vez por
            // episódio+servidor. Volume 100% não é enviado (não desmuta
            // autoplay mudo); rate 1x idem.
            // Título na chave: outro título com mesmo S:E/servidor
            // também recebe volume/velocidade salvos na fonte nova.
            const prefsKey = `${healthIdentityRef.current}:${selectedServerKey}`;
            if (prefsAppliedForRef.current !== prefsKey) {
              prefsAppliedForRef.current = prefsKey;
              prefsAppliedAtRef.current = Date.now();
              const prefs = playerPrefsRef.current;
              const target = isOfflineMediaRef.current ? window : iframeRef.current?.contentWindow;
              if (prefs.playbackRate !== 1) target?.postMessage({ type: "SET_PLAYBACK_RATE", rate: prefs.playbackRate }, "*");
              // preserveMuted: restauração automática NÃO é gesto — desmutar
              // autoplay mudo faz o navegador pausar (banner some, sem
              // awaitingGesture, pois playback já confirmou). Volume
              // salvo entra mudo; som só no gesto (banner/slider/tecla).
              // Smart TV: NÃO restaurar volume salvo <100% no elemento.
              // Quem manda é o rocker da TV; elemento estrangulado
              // (ex.: 30% salvo) fazia o controle da TV "não aumentar"
              // e só o slider lateral resolvia (LG, Near 2026-12-31).
              // Elemento nasce 100%, slider mostra 100% e acompanha.
              const tvFullVolume = typeof navigator !== "undefined" && isSmartTvUserAgent(navigator.userAgent);
              if (prefs.volume < 1 && !tvFullVolume) target?.postMessage({ type: "SET_VOLUME", volume: prefs.volume, preserveMuted: true }, "*");
            }
            setPlayerSkinReady(true);
            setIsLoading(false);
            setIframeVisible(true);
            // Reprodução real assume: pausado-pronto encerra.
            setPausedReady(false);
            finishTransitionRef.current("playing");
            retrySameServerRef.current = false;
            // Keep exhausted sources for this content session. A short-lived
            // play signal must not reopen the failed fallback chain.

            // Só preferência manual explícita persiste, e só agora que
            // ela tocou: abertura automática/fallback não vira manual.
            const pendingManual = pendingManualPreferenceRef.current;
            if (pendingManual && pendingManual.identity === healthIdentityRef.current &&
                pendingManual.key === normalizeVisibleServerKey(selectedServerKey, serversRef.current)) {
              pendingManualPreferenceRef.current = null;
              if (tmdbId) {
                try {
                  localStorage.setItem(preferredServerStorageKey(tmdbId, isSeries), pendingManual.key);
                } catch (e) { }
              }
            }

            // Salto automático para o segundo exato salvo se aberto via "Continuar Assistindo"
            if (lastKnownTimeRef.current && lastKnownTimeRef.current > 2 && !hasSeekedInitialTimeRef.current) {
              hasSeekedInitialTimeRef.current = true;
              const urlAlreadyCarriesTime = urlAlreadyCarriesResumeTime(
                selectedServerKey, activeIframeUrlRef.current, lastKnownTimeRef.current);
              try {
                if (isOfflineMediaRef.current) {
                  window.postMessage({ type: "SEEK_ABSOLUTE", time: lastKnownTimeRef.current, piInternalResume: true }, "*");
                } else if (!urlAlreadyCarriesTime) {
                  iframeRef.current?.contentWindow?.postMessage({ type: "SEEK", targetTime: lastKnownTimeRef.current }, "*");
                  iframeRef.current?.contentWindow?.postMessage({ type: "SEEK_ABSOLUTE", time: lastKnownTimeRef.current }, "*");
                  iframeRef.current?.contentWindow?.postMessage({ type: "seek", time: lastKnownTimeRef.current }, "*");
                }
              } catch (err) { console.warn("Silenced error:", err); }
            }
          }
        }

        // Revela o iframe (remove opacity-0) apenas quando o vídeo começou a tocar, para esconder botões nativos gigantes
        if (
          !iframeVisible &&
          ((hasValidIncoming && incomingTime > 0.1 && isPaused === false) ||
            (isFiniteSec(data.readyState) && data.readyState >= 3 && isPaused === false) ||
            playbackConfirmedRef.current || pausedReadyRef.current)
        ) {
          setIframeVisible(true);
        }
      }

      const isEnded = event.data.type === "WATCHPLAY_VIDEO_ENDED" ||
        (event.data.type === "PLAYER_EVENT" && event.data.data?.event === "ended");

      if (isEnded) {
        // Dedupe + epoch + seek-back: duplicado não pula o countdown,
        // residual da troca não marca/avança o episódio novo e ended
        // tardio após seek p/ trás não avança nem marca assistido.
        const endedKey = `${season}:${episode}:${selectedServerKey}:${serverSelectionEpochRef.current}`;
        const endedDuration = lastKnownDurationRef.current;
        if (!shouldAcceptEnded({
          alreadyHandled: handledEndedKeyRef.current === endedKey,
          msSinceTransition: Date.now() - transitionEpochRef.current,
          playbackConfirmed: playbackConfirmedRef.current,
          seekBackRemainingSec: lastSeekBackRef.current?.remainingSec ?? null,
          msSinceSeekBack: lastSeekBackRef.current ? Date.now() - lastSeekBackRef.current.at : null,
          remainingSec: endedDuration > 0 ? Math.max(0, endedDuration - lastKnownTimeRef.current) : null,
        })) return;
        handledEndedKeyRef.current = endedKey;
        const isPartyGuest = watchPartyRoleRef.current === "guest";
        if (!isPartyGuest && isSeries && resolvedId) {
          markEpisodeWatched(resolvedId, season, episode, true, sessionProfileIdRef.current);
        }
        // Ended grava completed no histórico (duração cheia), mesmo com
        // status esparso antes do fim; pending de seek morre aqui p/
        // flush da troca de episódio não sobrescrever com a origem.
        pendingSeekRef.current = null;
        const endedExplicitSeek = userSeekedRef.current;
        userSeekedRef.current = false;
        const endedSaveDuration = endedDuration > 2
          ? endedDuration
          : (lastKnownTimeRef.current > 2 ? lastKnownTimeRef.current : 0);
        if (!isPartyGuest && endedSaveDuration > 2 && (effectiveMovieId || tmdbId || resolvedId)) {
          savePlaybackProgress({
            id: effectiveMovieId || tmdbId || resolvedId,
            tmdbId: effectiveMovieId || tmdbId,
            imdbId,
            title,
            type: isSeries ? "series" : "movie",
            season: isSeries ? season : undefined,
            episode: isSeries ? episode : undefined,
            episodeTitle: isSeries && seasonDataRef.current?.season_number === season
              ? seasonDataRef.current.episodes?.find(ep => ep.episode_number === episode)?.name
              : undefined,
            explicitSeek: endedExplicitSeek || undefined,
            currentTime: endedSaveDuration,
            duration: endedSaveDuration,
            imageUrl,
            backdropUrl,
            posterUrl,
            quality,
            isAnime: isAnimeMedia,
            serverKey: selectedServerKey,
            profileId: sessionProfileIdRef.current,
          });
          lastKnownTimeRef.current = endedSaveDuration;
        }
        // Frente C: próximo episódio com countdown cancelável (respeita a
        // preferência); sem autoplay/sem próximo ou filme => tela de fim.
        const target = isSeries ? nextEpisodeNavTargetRef.current() : null;
        if (watchPartyRoleRef.current === "guest") {
          // Fim no convidado não avança nem conta: espera o anfitrião
          // trocar de episódio (a sincronia traz o guest junto).
          setAutoplayCountdown(null);
          setShowEndScreen(false);
        } else if (target && playerPrefsRef.current.autoplayNext && autoplayCountdownRef.current?.identity === nextEpisodeIdentityKey) {
          // Countdown já estava contando nos últimos segundos reais e o
          // episódio acabou: swap imediato, sem esperar o resto da conta.
          const counting = autoplayCountdownRef.current;
          setAutoplayCountdown(null);
          nextTransitionTriggerRef.current = "autoplay";
          if (counting.isNextSeason) void episodeNavHandlersRef.current?.handleSeasonChange(counting.season, counting.episode);
          else void episodeNavHandlersRef.current?.handleEpisodeChange(counting.episode);
        } else if (target && playerPrefsRef.current.autoplayNext && countdownDismissedForRef.current !== nextEpisodeIdentityKey) {
          // Sem countdown prévio (duration desconhecida/status esparso):
          // conta a partir do ended, cancelável, como antes.
          setAutoplayCountdown({ ...target, secondsLeft: AUTOPLAY_COUNTDOWN_SECONDS, identity: nextEpisodeIdentityKey });
          setNextCardLatchKey(nextEpisodeIdentityKey);
          setCountdownFrozenStable(false);
          setShowEndScreen(false);
          prepareNextEpisodeRef.current(target);
        } else {
          setAutoplayCountdown(null);
          setShowEndScreen(true);
        }
      } else if (event.data.type === "WATCHPLAY_DIAGNOSTIC") {
        // Diagnóstico interno do iframe (ex.: mse_timeout/mse_codec/
        // mse_fatal/native_error): registro + graça única quando o
        // wrapper MP4 cai pro nativo antes de qualquer metadado. Não é
        // indisponibilidade — não aciona fallback nem esconde o servidor.
        console.info(`[VideoPlayerModal] Diagnóstico do player (${event.data.provider || selectedServerKey}): ${event.data.reason || "desconhecido"}`);
        if (event.data.nativeFallback === true &&
            event.data.provider === selectedServerKey &&
            (selectedServerKey === "srv_streamtape" || selectedServerKey === "srv_mixdrop") &&
            !playbackConfirmedRef.current && !healthPlaybackStartedRef.current) {
          const graceFrameKey = `${activeIframeUrlRef.current || ""}:${transitionEpochRef.current}`;
          if (mseNativeGraceFrameRef.current !== graceFrameKey) {
            mseNativeGraceFrameRef.current = graceFrameKey;
            // Retomado (?t=): MP4 sem faststart exige Ranges sequenciais
            // (head→moov na cauda) no mesmo nó que já provou lento no
            // MSE — 4,5s matava antes dos metadados. 9s na retomada
            // (4,5 MSE + 9 = 13,5 < main 14s com alternativa).
            const mseGraceMs = lastKnownTimeRef.current > 2 || /sourcebuffer|append_failed/.test(String(event.data.reason || '')) ? 9000 : 4500; // erro de decode/append: nativo precisa head->moov mesmo do zero
            mseNativeGraceUntilRef.current = Date.now() + mseGraceMs;
            // O load nativo invalida metadados/autoplay do elemento MSE:
            // duration antiga não pode segurar o watchdog como "vivo",
            // nem candidato de gesto velho declarar capa sobre o nativo
            // ainda carregando. Ele redeclara com os metadados novos.
            // pausedReady idem: era do elemento MSE (pausa intencional
            // + metadados dele) — velho, segurava o watchdog pra sempre
            // (hold sem rearm) e escondia a capa sobre o nativo preto
            // recarregando, mesmo se o nativo nunca entregasse metadado.
            // A intenção de pausa (intentionalPauseRef) fica: o nativo
            // redeclara pausedReady com os metadados novos; sem
            // metadados, o watchdog estaciona na pausa intencional
            // (com rearm) em vez de trocar por cima da pausa pedida.
            metadataStartedRef.current = false;
            setPausedReady(false);
            clearAutoplayCandidate();
            if (awaitingGestureRef.current) setAwaitingGesture(false);
            // Renewing é do BYSE/frame anterior: limpa p/ não apagar nem
            // esticar a graça (prazo próprio acima).
            renewingSinceRef.current = 0;
            renewingUntilRef.current = 0;
            // Timer que já venceu segurando por gesto/pausa (hold sem
            // rearm) recheca no fim da graça — sem isto, limpar
            // gesto/pausa aqui deixava o frame sem watchdog nenhum.
            mseNativeGraceRearmRef.current?.(graceFrameKey);
            console.info(`[VideoPlayerModal] MSE→nativo (${selectedServerKey}): graça de ${mseGraceMs / 1000}s pro nativo entregar metadados.`);
          }
        }
      } else if (event.data.type === "WATCHPLAY_INTRO_ACTIVE") {
        setIsIntroActive(!!event.data.active);
        const m = event.data.introMarker;
        introMarkerRef.current = m && typeof m.start === "number" && typeof m.end === "number" ? m : null;
        setProviderIntro(providerIntroSegment(introMarkerRef.current, lastKnownDurationRef.current));
      } else if (event.data.type === "WATCHPLAY_INTRO_SKIPPED") {
        const sec = Number(event.data.seconds);
        // Undo emite segundos negativos: o aviso é "Retornado", nunca
        // "Abertura pulada (+-75s)" por cima do handleUndoSkip.
        if (Number.isFinite(sec) && sec < 0) {
          setSkipNotice(`Retornado (${Math.abs(sec)}s)`);
        } else {
          setSkipNotice(`Abertura pulada (+${Number.isFinite(sec) && sec > 0 ? sec : skipDurationSeconds}s)`);
          setIsIntroActive(false);
        }
      } else if (
        event.data.type === "WATCHPLAY_UNAVAILABLE" ||
        event.data.type === "WATCHPLAY_ERROR" ||
        event.data.type === "PLAYER_ERROR" ||
        event.data.type === "VIP_UNAVAILABLE" ||
        event.data.type === "STREAM_DISCONNECTED"
      ) {
        // Stall sustentado da skin (probe+nudge já esgotados): conta
        // telemetria de stall do servidor atual antes do fallback.
        // Offline/oculto na recepção NÃO comuta nem conta: sem rede/
        // visibilidade o stall não prova servidor morto e a skin
        // rearma sozinha (reancora offline, reseta ao voltar visível,
        // congela buffering) reemitindo se seguir morto na volta.
        if (isSkinStallReason(event.data.reason)) {
          const stallOffline = typeof navigator !== "undefined" && navigator.onLine === false;
          const stallHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
          if (stallOffline || stallHidden) return;
          playTelemetryRef.current.noteStall(selectedServerKey);
        }
        // Erro do download local encerra no erro honesto do arquivo:
        // sem janela de transição engolindo, sem retry de token e sem
        // fallback p/ servidor online (modo avião não tem rede).
        if (isOfflineMediaRef.current || event.data.reason === "local_video_error") {
          frameFatalRef.current = true;
          setIsLoading(false);
          setError("Não foi possível reproduzir o arquivo baixado. Pode estar corrompido.");
          return;
        }
        // JANELA DE TRANSIÇÃO: durante um reload transparente ou troca de
        // servidor, o iframe ANTIGO continua montado por um instante e seus
        // erros de agonia (token expirado, recovery esgotada) ainda chegam
        // aqui com origem válida — passam pelo isTrustedPlayerEvent porque
        // ele ainda é o frame atual enquanto o novo não commita. Processar
        // esses erros preempta o reload transparente em andamento e comuta o
        // servidor sem necessidade (ex.: streamtape→byse com fonte viva).
        // Erros REAIS do iframe novo ficam a cargo do watchdog de startup
        // (providerTimeout/startupClock), que dispara o fallback sozinho.
        //
        // EXCEÇÃO ao guard: erros que carregam playerFrameUrl idêntico à URL
        // commitada provêm do frame recém-montado (o antigo tem URL divergente
        // — cache-buster/troca de fileId sempre muda) e são processados na
        // hora: sem isso, um StreamTape/Byse que falha < 3s após a troca só
        // seria resgatado pelo watchdog de startup (45–95s de tela parada).
        const msSinceTransition = Date.now() - transitionEpochRef.current;
        if (msSinceTransition < 3000) {
          let fromCommittedFrame = false;
          try {
            const reportedFrameUrl = typeof event.data.playerFrameUrl === "string" ? event.data.playerFrameUrl : "";
            const committedUrl = activeIframeUrlRef.current || "";
            fromCommittedFrame = !!reportedFrameUrl && !!committedUrl &&
              reportedFrameUrl === new URL(committedUrl, window.location.origin).href;
          } catch { fromCommittedFrame = false; }
          if (!(fromCommittedFrame || event.data?.byseExhausted === true || event.data?.vizerExhausted === true || event.data?.streamtapeExhausted === true || (selectedServerKey === 'srv_vip' && event.data?.vipExhausted === true) || (isSaimoServerKey(selectedServerKey) && event.data?.saimoExhausted === true))) {
            console.warn(`[VideoPlayerModal] Erro de player ignorado — iframe anterior em descarte (${msSinceTransition}ms após a troca): ${event.data.reason || event.data.type}`);
            // Erro ignorado NÃO marca o frame novo como morto: frameFatal
            // aqui impedia safety timer/onLoad de revelar o iframe novo.
            return;
          }
        }
        frameFatalRef.current = true;
        const reason = String(event.data.reason || "");
        // Fonte que declarou morte não é mais "última confirmada":
        // sem limpar, troca manual seguinte que falhasse voltava
        // p/ ela (Saimo HLS 403 -> Byse 502 -> Saimo HLS 403).
        if (lastConfirmedServerRef.current?.identity === healthIdentityRef.current &&
            lastConfirmedServerRef.current.key === selectedServerKey) {
          lastConfirmedServerRef.current = null;
        }
        {
          const prevHealth = healthRef.current.identity === healthIdentityRef.current
            ? healthRef.current.servers : {};
          healthRef.current = {
            identity: healthIdentityRef.current,
            servers: { ...prevHealth, [selectedServerKey]: {
              ...prevHealth[selectedServerKey],
              state: 'unavailable' as const,
              checkedAt: Date.now(),
              reason: reason || 'player_error',
            } },
          };
          setServerHealth(healthRef.current);
        }
        if (selectedServerKey === 'srv_mixdrop') {
          if (event.data.mixdropFileId) mixdropRoutingRef.current.track(String(event.data.mixdropFileId));
          if (event.data.mixdropExhausted) mixdropRoutingRef.current.exhaust();
        }
        if (selectedServerKey === "srv_mixdrop" && !(effectiveMovieId || tmdbId) && reason.includes("possivelmente deletado")) {
          mixdropRecoveryRef.current();
          return;
        }

        if (
          (selectedServerKey === 'srv_streamtape' && event.data.streamtapeExhausted === true) ||
          (selectedServerKey === 'srv_byse' && event.data.byseExhausted === true) ||
          (isSaimoServerKey(selectedServerKey) && event.data.saimoExhausted === true)
        ) {
          // The iframe already exhausted distinct catalogue files. Do not start
          // that same cycle again before moving to another approved provider.
          retrySameServerRef.current = true;
          forceRetrySameServerRef.current = false;
          // Exhausted DEFINITIVO (sem transitório na seleção): fora da
          // retomada da fonte provada nesta identity. Só registra com a
          // flag do servidor SELECIONADO — reenvio de frame antigo após
          // a troca não marca o servidor novo.
          if (event.data.exhaustedDefinitive === true) {
            if (exhaustedDefinitiveRef.current.identity !== healthIdentityRef.current) {
              exhaustedDefinitiveRef.current = { identity: healthIdentityRef.current, keys: new Set() };
            }
            exhaustedDefinitiveRef.current.keys.add(selectedServerKey);
          }
        }

        // Erro logo após PLAY de pausa longa: mesmo com a renovação interna
        // do iframe esgotada, um reload completo do MESMO servidor (sessão/
        // token novos, posição preservada) costuma retomar — uma vez por
        // episódio de pausa, antes de trocar de servidor.
        if (
          resumeRef.current.intentAt &&
          Date.now() - resumeRef.current.intentAt < 20_000 &&
          !resumeRef.current.episodeRetried &&
          resumeProfileFor(selectedServerKey).strategy !== "none"
        ) {
          resumeRef.current.episodeRetried = true;
          retrySameServerRef.current = false;
          forceRetrySameServerRef.current = true;
          reportResumeTelemetry("error");
          stopResumeWatchdog();
        }

        if (fallbackAttemptsRef.current.has(selectedServerKey) && !forceRetrySameServerRef.current) {
          // Erro duplicado no meio do fallback/expansão sondada NÃO é
          // terminal: a cascata já está em voo (expansão aguardando
          // probe) e decide o desfecho — erro final só dela, quando
          // esgotar de verdade. Antes virava tela de erro no meio.
          silentFallbackRef.current();
          return;
        }
        console.warn(`[VideoPlayerModal] Servidor informou erro/indisponibilidade (${event.data.reason || event.data.type}). Acionando fallback automático para próximo servidor homologado...`);
        silentFallbackRef.current();
      }
    };

    window.addEventListener("message", handlePlayerWindowMessages);
    return () => window.removeEventListener("message", handlePlayerWindowMessages);
  }, [isSeries, episode, season, resolvedId, skipDurationSeconds, selectedServerKey, effectiveMovieId, tmdbId, imdbId, title, imageUrl, backdropUrl, posterUrl, quality, isAnimeMedia, hasIntentionalPause, setPausedReady]);

  // =====================================================================
  // PONTE LOCAL (Local Player Bridge) — playback offline com skin Netflix
  // =====================================================================
  // Sem iframe (blob:/capacitor:// baixado no app), este adaptador:
  //  1. Traduz eventos do <video> local pro mesmo protocolo postMessage dos
  //     players remotos (WATCHPLAY_STATUS/ENDED/ERROR) — modal, watchdog e
  //     skin ficam indistinguíveis de um player de streaming.
  //  2. Intercepta os comandos que a NetflixPlayerSkin publica na window
  //     (PLAY/PAUSE/SEEK/SET_VOLUME/SET_MUTED) e aplica no elemento local.
  const isOfflineMediaUrl = !!activeIframeUrl && (
    activeIframeUrl.startsWith("blob:") ||
    activeIframeUrl.startsWith("capacitor://") ||
    activeIframeUrl.startsWith("file://") ||
    /^https?:\/\/localhost\/_capacitor_file_\//.test(activeIframeUrl)
  );

  // Play pós-seek offline com o mesmo fallback do onLoadedMetadata:
  // autoplay com som bloqueado vira mudo avisado; nem mudo, capa de
  // gesto. AbortError de pause/seek não muta nem pede gesto.
  const playOfflineVideo = (vid: HTMLVideoElement) => {
    vid.play().catch((err) => {
      if (err?.name !== "NotAllowedError") return;
      vid.muted = true;
      vid.play().then(() => {
        try {
          window.dispatchEvent(new MessageEvent("message", { data: { type: "WATCHPLAY_AUTOPLAY_MUTED" }, origin: window.location.origin, source: window }));
        } catch {}
      }).catch((err2) => {
        if (err2?.name === "NotAllowedError") setAwaitingGesture(true);
      });
    });
  };

  // Aplica o seek enfileirado antes do loadedmetadata (ver
  // offlinePendingSeekRef). Chamado pelos DOIS loadedmetadata (JSX e
  // ponte) — quem chegar primeiro consome a fila; o outro vê null.
  // Delta pousa sobre o alvo de retomada (fria recua/concluída zera/
  // proporcional), nunca sobre o 0:00 cru. Retorna true se consumiu:
  // o chamador não aplica resumeTarget nem autoplay por cima.
  const applyOfflinePendingSeek = (vid: HTMLVideoElement | null): boolean => {
    const queued = offlinePendingSeekRef.current;
    if (!queued || !vid) return false;
    const dur = vid.duration;
    if (!isFinite(dur) || dur <= 0) return false;
    offlinePendingSeekRef.current = null;
    const resumePlan = resumePlanRef.current;
    const { targetSec: resumeTarget } = resolveResumeTarget({
      savedTimeSec: resumePlan ? resumePlan.savedTimeSec : lastKnownTimeRef.current,
      savedDurationSec: resumePlan?.savedDurationSec ?? null,
      actualDurationSec: dur,
      cold: resumePlan?.cold ?? false,
    });
    let finalSec = queued.targetSec ?? resumeTarget + queued.deltaSec;
    finalSec = Math.min(Math.max(0, finalSec), dur);
    if (queued.skipIntro) finalSec = Math.min(finalSec, Math.max(0, dur - 5));
    // Seek do usuário vence a retomada em todas as superfícies: o
    // ramo de playback confirmado não re-seeka p/ lastKnown e o
    // pendingSeek registrado no intent aponta p/ o destino real
    // (o relativo foi estimado sem duração/alvo frio).
    hasSeekedInitialTimeRef.current = true;
    if (pendingSeekRef.current) {
      pendingSeekRef.current = { ...pendingSeekRef.current, targetSec: finalSec };
    }
    if (Math.abs((vid.currentTime || 0) - finalSec) <= 0.5) {
      // Já está no destino: sem seek, nenhum 'seeked' vem p/ liberar
      // o pending — limpa e toca (respeitando pausa intencional).
      offlineResumeSeekPendingRef.current = false;
      offlinePlayAfterSeekRef.current = false;
      if (vid.paused && !hasIntentionalPause()) playOfflineVideo(vid);
      return true;
    }
    offlineResumeSeekPendingRef.current = true;
    offlinePlayAfterSeekRef.current = !hasIntentionalPause();
    try { vid.pause(); } catch {}
    try { vid.currentTime = finalSec; } catch {}
    // Segurança: 'seeked' que nunca vem não prende na capa (mesmo
    // teto dos outros caminhos de seek offline).
    const seekEpoch = transitionEpochRef.current;
    window.setTimeout(() => {
      if (transitionEpochRef.current !== seekEpoch) return;
      if (!offlineResumeSeekPendingRef.current) return;
      offlineResumeSeekPendingRef.current = false;
      if (offlinePlayAfterSeekRef.current) {
        offlinePlayAfterSeekRef.current = false;
        playOfflineVideo(vid);
      }
    }, 3000);
    return true;
  };

  useEffect(() => {
    if (!isOfflineMediaUrl) {
      isOfflineMediaRef.current = false;
      return;
    }
    isOfflineMediaRef.current = true;
    // Erro desmonta o <video> (activeIframeUrl && !error); sem `error`
    // nas deps a ponte seguia ligada no elemento velho e o retry
    // remontava um vídeo sem listeners/comandos/status. Com error,
    // cleanup solta o velho; ao limpar, a ponte religa no novo.
    if (error) return;
    // Arma a espera do seek de retomada já na montagem da ponte, antes
    // do loadedmetadata/status dispararem PLAY no 0:00.
    if (lastKnownTimeRef.current > 2 && !hasSeekedInitialTimeRef.current) {
      offlineResumeSeekPendingRef.current = true;
      offlinePlayAfterSeekRef.current = true;
    }

    const video = localVideoRef.current;
    if (!video) return;

    const dispatchLocal = (data: Record<string, any>) => {
      try {
        window.dispatchEvent(new MessageEvent("message", { data, origin: window.location.origin, source: window }));
      } catch (e) {
        console.warn("[VideoPlayerModal] Falha no dispatch da ponte local:", e);
      }
    };

    const sendLocalStatus = () => {
      dispatchLocal({
        type: "WATCHPLAY_STATUS",
        data: {
          currentTime: video.currentTime || 0,
          duration: video.duration && isFinite(video.duration) ? video.duration : 0,
          paused: video.paused,
          muted: video.muted,
          volume: video.volume,
          buffered: video.buffered && video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1) : 0,
          playbackRate: video.playbackRate,
          readyState: video.readyState,
          videoWidth: video.videoWidth || 0,
          videoHeight: video.videoHeight || 0,
        },
      });
    };

    // Comandos auto-publicados pela skin na window (sem iframe, a skin só
    // faz window.postMessage) -> aplicados no <video> local
    const handleLocalCommand = (e: MessageEvent) => {
      if (!e.data || typeof e.data !== "object") return;
      if (e.source !== window) return; // apenas comandos auto-publicados
      const cmd = e.data;
      try {
        switch (cmd.type) {
          case "PLAY":
            if (offlineResumeSeekPendingRef.current || offlinePendingSeekRef.current) {
              offlinePlayAfterSeekRef.current = true;
              sendLocalStatus();
            } else {
              // Status só quando o play pousa/recusa: imediato
              // reportaria paused=true e a skin desfazia o otimista.
              Promise.resolve(video.play()).then(sendLocalStatus, sendLocalStatus);
            }
            break;
          case "PAUSE":
            // Pausa explícita cancela o play agendado p/ depois do seek
            // de retomada (senão 'seeked'/teto de 3s tocava por cima).
            offlinePlayAfterSeekRef.current = false;
            video.pause();
            sendLocalStatus();
            break;
          case "TOGGLE_PLAY":
            if (offlineResumeSeekPendingRef.current || offlinePendingSeekRef.current) {
              // Alterna a intenção agendada (mesmo contrato do player
              // nativo remoto): forçar true fazia o toque p/ pausar
              // durante a retomada tocar mesmo assim no 'seeked'.
              offlinePlayAfterSeekRef.current = !offlinePlayAfterSeekRef.current;
              if (!offlinePlayAfterSeekRef.current) video.pause();
              sendLocalStatus();
            } else if (video.paused) {
              Promise.resolve(video.play()).then(sendLocalStatus, sendLocalStatus);
            } else {
              video.pause();
              sendLocalStatus();
            }
            break;
          case "SEEK":
          case "SEEK_ABSOLUTE":
          case "SEEK_RELATIVE": {
            // Retomada interna não sobrescreve seek do usuário
            // (enfileirado pré-metadata ou pendente de confirmação) e
            // pré-metadata ela é redundante: o loadedmetadata aplica
            // o resumeTarget. Sem isso, o ramo target<=2 do status
            // seekava p/ 0 por cima do destino escolhido.
            if (cmd.piInternalResume && (offlinePendingSeekRef.current
                || pendingSeekRef.current || video.readyState < 1)) {
              sendLocalStatus();
              break;
            }
            const absolute = [cmd.time, cmd.targetTime].find(
              (v) => typeof v === "number" && isFinite(v),
            );
            const delta = absolute === undefined
              && typeof cmd.seconds === "number" && isFinite(cmd.seconds)
              ? cmd.seconds : null;
            if (absolute === undefined && delta === null) break;
            // Sem metadados (readyState/duração): enfileira. Aplicar
            // agora calculava o relativo do 0:00 e o resumeTarget do
            // loadedmetadata sobrescrevia o absoluto.
            if (video.readyState < 1 || !isFinite(video.duration) || video.duration <= 0) {
              const queued = offlinePendingSeekRef.current
                ?? { targetSec: null, deltaSec: 0, skipIntro: false };
              if (absolute !== undefined) {
                queued.targetSec = Math.max(0, absolute);
                queued.deltaSec = 0;
                queued.skipIntro = false;
              } else if (queued.targetSec !== null) {
                queued.targetSec = Math.max(0, queued.targetSec + (delta ?? 0));
              } else {
                queued.deltaSec += delta ?? 0;
              }
              offlinePendingSeekRef.current = queued;
              sendLocalStatus();
              break;
            }
            offlinePendingSeekRef.current = null;
            let t = absolute;
            if (t === undefined && delta !== null) {
              t = video.currentTime + delta;
            }
            if (typeof t === "number" && isFinite(t)) {
              // Clamp, não descarte: voltar -10s com menos de 10s
              // tocados vai p/ 0 (antes t<0 era ignorado e nada
              // acontecia). Teto só com duração real conhecida.
              const dur = video.duration;
              video.currentTime = Math.min(
                Math.max(0, t),
                isFinite(dur) && dur > 0 ? dur : Number.POSITIVE_INFINITY,
              );
              // Mesmo contrato dos wrappers remotos: seek que era p/
              // seguir tocando retoma se estava pausado; durante a
              // retomada, agenda p/ depois do seek pousar.
              if (cmd.resumePlay === true) {
                if (offlineResumeSeekPendingRef.current) {
                  offlinePlayAfterSeekRef.current = true;
                } else if (video.paused) {
                  Promise.resolve(video.play()).then(sendLocalStatus, sendLocalStatus);
                }
              }
              sendLocalStatus();
            }
            break;
          }
          case "SKIP_INTRO": {
            const sec = typeof cmd.seconds === "number" && isFinite(cmd.seconds) ? cmd.seconds : 40;
            if (video.readyState < 1 || !isFinite(video.duration) || video.duration <= 0) {
              const queued = offlinePendingSeekRef.current
                ?? { targetSec: null, deltaSec: 0, skipIntro: false };
              if (queued.targetSec !== null) {
                queued.targetSec = Math.max(0, queued.targetSec + sec);
              } else {
                queued.deltaSec += sec;
              }
              queued.skipIntro = true;
              offlinePendingSeekRef.current = queued;
              sendLocalStatus();
              break;
            }
            offlinePendingSeekRef.current = null;
            const dur = video.duration;
            video.currentTime = Math.max(0, Math.min(
              video.currentTime + sec,
              isFinite(dur) && dur > 0 ? dur - 5 : Number.POSITIVE_INFINITY,
            ));
            sendLocalStatus();
            break;
          }
          case "SET_PLAYBACK_RATE": {
            if (typeof cmd.rate === "number" && isFinite(cmd.rate) && cmd.rate > 0) {
              video.playbackRate = normalizePlaybackRate(cmd.rate);
              sendLocalStatus();
            }
            break;
          }
          case "SET_VOLUME":
            if (typeof cmd.volume === "number" && isFinite(cmd.volume)) {
              const clamped = Math.min(1, Math.max(0, cmd.volume));
              video.volume = clamped;
              // Volume 0 é mudo de verdade (skin já marca muted):
              // sem isto o status seguinte desmarcava e o ícone
              // voltava a "com som" com volume zerado. preserveMuted
              // (restaurar prefs) não mexe no mudo em nenhum sentido.
              if (!cmd.preserveMuted) video.muted = clamped === 0;
              sendLocalStatus();
            }
            break;
          case "SET_MUTED":
            video.muted = !!cmd.muted;
            sendLocalStatus();
            break;
          case "REQUEST_STATUS":
            sendLocalStatus();
            break;
        }
      } catch (err) {
        console.warn("[VideoPlayerModal] Erro ao aplicar comando local:", err);
      }
    };

    const onTimeUpdate = () => sendLocalStatus();
    const onPlayEv = () => sendLocalStatus();
    const onPauseEv = () => sendLocalStatus();
    const onWaiting = () => sendLocalStatus();
    const onVolumeChange = () => sendLocalStatus();
    const onRateChange = () => sendLocalStatus();
    const onEnded = () => dispatchLocal({ type: "WATCHPLAY_VIDEO_ENDED" });
    const onErrorEv = () => {
      // Erro definitivo de decode/formato do arquivo baixado: marca o
      // download incompatível (estado honesto na página) em vez de só
      // cair no fallback genérico. Erro de rede não marca.
      const code = video.error?.code;
      if ((code === 3 || code === 4) && tmdbId) {
        try { markDownloadIncompatible(isSeries ? `tv:${tmdbId}:${season}:${episode}` : `movie:${tmdbId}`); } catch {}
      }
      dispatchLocal({ type: "WATCHPLAY_ERROR", reason: "local_video_error" });
    };
    const onLoadedMetadataEv = () => {
      applyOfflinePendingSeek(video);
      sendLocalStatus();
    };

    video.addEventListener("timeupdate", onTimeUpdate);
    video.addEventListener("play", onPlayEv);
    video.addEventListener("pause", onPauseEv);
    video.addEventListener("waiting", onWaiting);
    video.addEventListener("volumechange", onVolumeChange);
    video.addEventListener("ratechange", onRateChange);
    video.addEventListener("ended", onEnded);
    video.addEventListener("error", onErrorEv);
    video.addEventListener("loadedmetadata", onLoadedMetadataEv);
    window.addEventListener("message", handleLocalCommand);

    // Ticker de status (espelha o setInterval(sendStatus, 1000) dos players remotos)
    const statusInterval = setInterval(sendLocalStatus, 1000);

    return () => {
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("play", onPlayEv);
      video.removeEventListener("pause", onPauseEv);
      video.removeEventListener("waiting", onWaiting);
      video.removeEventListener("volumechange", onVolumeChange);
      video.removeEventListener("ratechange", onRateChange);
      video.removeEventListener("ended", onEnded);
      video.removeEventListener("error", onErrorEv);
      video.removeEventListener("loadedmetadata", onLoadedMetadataEv);
      window.removeEventListener("message", handleLocalCommand);
      clearInterval(statusInterval);
      offlineResumeSeekPendingRef.current = false;
      offlinePlayAfterSeekRef.current = false;
      offlinePendingSeekRef.current = null;
    };
  }, [isOfflineMediaUrl, activeIframeUrl, error]);

  // Frente C: banner offline + reconexão no servidor ATUAL (depois o
  // preferido salvo), preservando a posição via handleServerSwitch
  // automático (resume por ?t=/seek). Sem erro/stall, voltar online não
  // reinicia um vídeo que seguiu do buffer.
  useEffect(() => {
    if (!isOpen) return;
    const handleOffline = () => setIsOffline(true);
    const handleOnline = () => {
      setIsOffline(false);
      // Vídeo local (download) não reconecta em servidor nenhum:
      // sinal voltando não pode trocar o blob por streaming.
      if (isOfflineMediaRef.current) { setSlow(false); return; }
      if (!error && !slowConnection) {
        setReconnectedNotice(true);
        setTimeout(() => setReconnectedNotice(false), 3000);
        return;
      }
      let preferred: string | null = null;
      try { preferred = normalizeVisibleServerKey(localStorage.getItem(preferredServerStorageKey(tmdbId, isSeries)), servers); } catch {}
      const key = resolveReconnectServerKey({ serverKeys: servers.map((srv) => srv.key), currentKey: selectedServerKey, preferredKey: preferred });
      if (!key) return;
      console.log(`[VideoPlayerModal] Conexão restaurada. Reconectando em ${key} na posição ${Math.floor(lastKnownTimeRef.current)}s...`);
      fallbackAttemptsRef.current.clear();
      exhaustedDefinitiveRef.current = { identity: '', keys: new Set() };
      startupExpandedRef.current = false;
      setSlow(false);
      setError(null);
      setIsLoading(true);
      void handleServerSwitch(key, true);
    };
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [isOpen, error, slowConnection, servers, selectedServerKey, tmdbId, isSeries, handleServerSwitch]);

  // Frente C: detecção de stall prolongado (o texto de estágio do
  // loading vive no ModalLoadingOverlay, sobre a imagem de fundo).
  useEffect(() => {
    if (!isOpen) return;
    const tick = setInterval(() => {
      if (!isOffline && !isOfflineMediaRef.current && playbackConfirmedRef.current) {
        slowTrackerRef.current = tickSlowConnection(slowTrackerRef.current, Date.now());
        setSlow(slowTrackerRef.current.slow);
      }
    }, 500);
    return () => clearInterval(tick);
  }, [isOpen, isLoading, iframeVisible, isOffline, season, episode, selectedServerKey]);

  // Trocar de episódio/temporada/TÍTULO ou fechar limpa countdown/tela
  // de fim. Título entra porque a troca sem desmontar (mini/sala) com o
  // mesmo S/E mantinha a tela de fim do título anterior sobre o novo.
  useEffect(() => {
    setAutoplayCountdown(null);
    setNextCardLatchKey("");
    setCountdownFrozenStable(false);
    seekBackStreakRef.current = 0;
    prevRemainingRef.current = null;
    handledEndedKeyRef.current = "";
    lastSeekBackRef.current = null;
    setShowEndScreen(false);
    setSlow(false);
    clearAutoplayCandidate();
    setAwaitingGesture(false);
    if (gestureGraceTimerRef.current) clearTimeout(gestureGraceTimerRef.current);
    gestureGraceTimerRef.current = null;
    gestureGraceUntilRef.current = 0;
    gestureGraceFrameRef.current = "";
    // Sessão nova (episódio/título/abrir/fechar) também libera o
    // fallback de startup: reabrir o mesmo título na mesma URL e
    // epoch não pode herdar a guarda da sessão anterior. Irmãos do
    // reset de frame idem: graça MSE→nativo e timestamp de pausa
    // da sessão anterior bloqueavam/vazavam na reabertura com a
    // mesma URL/epoch (efeito de frame não dispara).
    startupFallbackFiredFrameRef.current = "";
    mseNativeGraceFrameRef.current = "";
    mseNativeGraceUntilRef.current = 0;
    intentionalPauseClearedAtRef.current = 0;
    lastAdvanceRef.current = { time: 0, at: Date.now(), playing: false };
    slowTrackerRef.current = createSlowConnectionState(Date.now());
  }, [season, episode, isOpen, playerTitleKey, clearAutoplayCandidate, setAwaitingGesture]);

  // Troca de título também aposenta cobertura/plano do título anterior
  // (episódio novo do mesmo título NÃO passa por aqui: a cobertura
  // "A seguir" precisa sobreviver à troca de episódio).
  const prevPlayerTitleKeyRef = useRef(playerTitleKey);
  useEffect(() => {
    if (prevPlayerTitleKeyRef.current === playerTitleKey) return;
    prevPlayerTitleKeyRef.current = playerTitleKey;
    if (transitionRef.current) finishTransitionRef.current("cancelled");
    preparedNextRef.current = null;
    discardNextPrefetch();
    prepareNextInFlightRef.current?.controller.abort();
    prepareNextInFlightRef.current = null;
  }, [playerTitleKey]);

  // Navegação episódio/temporada + skip intro (hook extraído na Fase 4)
  const { handleSkipIntro, handleUndoSkip, handleChangeSkipDuration, handleEpisodeChange: handleEpisodeChangeRaw, handleSeasonChange: handleSeasonChangeRaw } =
    useEpisodeNavigation({
      isSeries, season, episode, tmdbId, resolvedId, selectedServerKey, isExternalPlayer,
      skipDurationSeconds, lastSkippedSeconds, seasonData, episodeAvailabilityInfo, seriesDetails,
      totalSeasonEpisodes, episodeNumbers, availableSeasons, servers,
      setSeason, setEpisode, setActiveIframeUrl, setIsLoading, setError, setIsIntroActive,
      setPlayerSkinReady, setIframeVisible, setSelectedServerKey, setUrlInput, setExtractedSource,
      setSkipDurationSeconds, setSkipNotice, setLastSkippedSeconds,
      iframeRef, serverSelectionEpochRef, bumpTransitionEpoch, lastKnownTimeRef, lastKnownDurationRef,
      hasPlayedRef, pausedAtRef, retrySameServerRef, forceRetrySameServerRef, hasSeekedInitialTimeRef,
      healthPlaybackStartedRef, playbackConfirmedRef, metadataStartedRef, fallbackAttemptsRef,
      startupExpandedRef, startupPlanRef, mixdropFileIdsRef,
      prepareStartup, lookupMixdropFileId, buildBalancedMixdropUrl, buildMixdropFallbackUrl,
      resolveStreamIframeUrl,
      beginEpisodeTransition, consumePreparedStartup, resolveEpisodeResumeTime,
      applyResumeTimeParam: withResumeTimeParam,
      onLeaseRevoked,
      onLeaseBlocked,
      suppressWatchedMarking: watchPartyRoleRef.current === "guest",
      sessionProfileIdRef,
      creditsStartSecRef: creditsMarkerRef,
      onOfflineEpisode: (targetSeason, targetEpisode) => {
        // Download local é fonte verificada: sem skeleton eterno no
        // Áudio/Servidor e sem evidência do episódio anterior.
        const identity = `tv:${effectiveMovieId || tmdbId || resolvedId}:${targetSeason}:${targetEpisode}`;
        setStartupVerifiedIdentity(identity);
        setStartupHints({ identity, hints: {} });
        startupHintsRef.current = { identity, hints: {} };
        healthRef.current = { identity, servers: {} };
        setServerHealth({ identity, servers: {} });
        preparedNextRef.current = null;
        discardNextPrefetch();
      },
    });
  // Troca de episódio/temporada com pausa intencional: o episódio
  // novo nasce pausado-pronto (sem autoplay, capa de gesto ou
  // fallback), igual à troca manual de servidor pausada. Não vale
  // p/ avanço automático (ended/countdown), tela de fim/"Assistir
  // agora" (ordem de tocar) nem guest com host tocando (transporte
  // da sala vence a pausa local).
  const captureEpisodeSwitchPause = (autoplayIntent = false) => {
    const guest = watchPartyRoleRef.current === "guest";
    // Comando explícito de próximo episódio (card da skin/tecla N/voz/
    // MediaSession) é intenção de assistir, igual à troca manual de
    // servidor: nunca carrega a pausa do episódio anterior, mesmo se
    // ele já tinha acabado/pausado quando o comando chegou.
    const carry = guest
      ? watchPartyHostPausedRef.current
      : !autoplayIntent && nextTransitionTriggerRef.current !== "autoplay" && !showEndScreen && !autoplayCountdown &&
        (hasIntentionalPause() || pausedAtRef.current !== null ||
          (hasPlayedRef.current && lastAdvanceRef.current.playing === false));
    intentionalPauseRef.current = carry
      ? { identity: null, serverKey: null, requestedAtMs: Date.now(), expiresAtMs: Date.now() + 90_000 }
      : null;
    pendingManualPauseRef.current = null;
    setPausedReady(false);
    return carry;
  };
  const handleEpisodeChange = async (newEpisode: number, opts?: { autoplayIntent?: boolean }) => {
    const carry = captureEpisodeSwitchPause(opts?.autoplayIntent === true);
    advanceAutoplayRef.current = carry
      ? null
      : { season, episode: newEpisode, attempts: 0, lastSentAtMs: 0 };
    await handleEpisodeChangeRaw(newEpisode);
  };
  const handleSeasonChange = async (newSeason: number, targetEpisode = 1, opts?: { autoplayIntent?: boolean }) => {
    const carry = captureEpisodeSwitchPause(opts?.autoplayIntent === true);
    advanceAutoplayRef.current = carry
      ? null
      : { season: newSeason, episode: targetEpisode, attempts: 0, lastSentAtMs: 0 };
    await handleSeasonChangeRaw(newSeason, targetEpisode);
  };
  episodeNavHandlersRef.current = { handleEpisodeChange, handleSeasonChange };

  // Watch party (assistir junto): sala por código/link com o anfitrião
  // controlando play/pause/seek/episódio. Só lê refs/handlers já
  // existentes e aplica comandos pelo mesmo postMessage da skin —
  // sem sala, o player solo é exatamente o histórico; com falha de
  // rede/regras, degrada p/ solo com aviso no painel (sem spinner).
  const watchParty = useWatchParty({
    isOpen,
    initialPartyCode,
    media: {
      mediaType: isSeries ? "series" : "movie",
      tmdbId: effectiveMovieId || tmdbId || undefined,
      imdbId: imdbId || undefined,
      title,
      imageUrl,
      backdropUrl,
      posterUrl,
      isAnime: isAnimeMedia || undefined,
    },
    getLocalState: () => ({
      season,
      episode,
      serverKey: selectedServerKey,
      // Convidado: posição é a CONFIRMADA (lastKnown). Reportar o alvo
      // de um seek pendente fazia o drift parecer ~0 com o player ainda
      // no 0:00 (seek perdido antes do iframe montar), consumia o
      // forceSync e travava a sincronização inicial. Anfitrião publica
      // o alvo do próprio seek (intenção dele, posição de destino).
      positionSec: watchPartyRoleRef.current === "guest"
        ? lastKnownTimeRef.current
        : pendingSeekRef.current?.targetSec ?? lastKnownTimeRef.current,
      paused: pausedAtRef.current != null || !hasPlayedRef.current,
      hasPlayed: hasPlayedRef.current,
      durationSec: lastKnownDurationRef.current,
      playbackRate: lastPlaybackRateRef.current,
      buffering: lastBufferingRef.current,
    }),
    // Comando da sala vai SÓ p/ o destino real: online, o iframe do
    // servidor; offline, a ponte local na window. Publicar também na
    // window online acionava o onIntent da skin (pendingSeek/
    // userSeeked) como se fosse seek do usuário — com o iframe ainda
    // não montado o seek se perdia, mas o pending ficava, bloqueava o
    // resume de loadedmetadata e fingia posição sincronizada.
    applySeek: (positionSec) => {
      if (isOfflineMediaRef.current) { window.postMessage({ type: "SEEK_ABSOLUTE", time: positionSec }, "*"); return; }
      try { iframeRef.current?.contentWindow?.postMessage({ type: "SEEK_ABSOLUTE", time: positionSec }, "*"); } catch { /* frame trocando */ }
    },
    applyPlay: () => {
      if (isOfflineMediaRef.current) { window.postMessage({ type: "PLAY" }, "*"); return; }
      try { iframeRef.current?.contentWindow?.postMessage({ type: "PLAY" }, "*"); } catch { /* frame trocando */ }
    },
    applyPause: () => {
      if (isOfflineMediaRef.current) { window.postMessage({ type: "PAUSE" }, "*"); return; }
      try { iframeRef.current?.contentWindow?.postMessage({ type: "PAUSE" }, "*"); } catch { /* frame trocando */ }
    },
    applyPlaybackRate: (rate) => {
      lastPlaybackRateRef.current = rate;
      if (isOfflineMediaRef.current) { window.postMessage({ type: "SET_PLAYBACK_RATE", rate }, "*"); return; }
      try { iframeRef.current?.contentWindow?.postMessage({ type: "SET_PLAYBACK_RATE", rate }, "*"); } catch { /* frame trocando */ }
    },
    switchEpisode: (targetSeason, targetEpisode) => {
      if (targetSeason !== season) void handleSeasonChange(targetSeason, targetEpisode);
      else void handleEpisodeChange(targetEpisode);
    },
    switchServer: (serverKey) => {
      // Automático: não grava preferência do convidado e preserva a
      // posição pela retomada; fallback existente protege se falhar.
      fallbackAttemptsRef.current.delete(serverKey);
      void handleServerSwitch(serverKey, true);
    },
    switchTitle: (room, receivedAtMs) => {
      // Gate kids do convidado: título da sala sem certificação/
      // gêneros — perfil criança só troca depois de provar que o
      // título é permitido; sem prova, recusa e mantém o atual.
      const kidsSession = sessionProfileKindRef.current === "kids" ||
        readActiveProfileKind() === "kids";
      // Toda troca de título da sala invalida verificação kids em voo
      // da anterior (host trocou de novo / guest saiu no meio).
      const kidsSwitchSeq = ++kidsSwitchSeqRef.current;
      if (kidsSession) {
        const roomTmdbId = Number(room.media.tmdbId) || 0;
        const noticeKey = `${room.media.mediaType}:${roomTmdbId}:${room.media.title}`;
        const refuseKidsSwitch = () => {
          if (kidsSwitchNoticeForRef.current === noticeKey) return;
          kidsSwitchNoticeForRef.current = noticeKey;
          setSkipNotice("Este título não está disponível no perfil criança.");
        };
        if (!roomTmdbId) { refuseKidsSwitch(); return; }
        void getDetails(roomTmdbId, room.media.mediaType === "series" ? "tv" : "movie")
          .then((details) => {
            // Resposta tardia: host já trocou de título ou o guest saiu
            // da sala — aplicar aqui remontava o título velho por cima.
            if (kidsSwitchSeq !== kidsSwitchSeqRef.current) return;
            if (watchPartyRoleRef.current !== "guest") return;
            const allowed = isAllowedForKids({
              certification: extractTmdbCertification(details),
              adult: (details as any)?.adult === true,
              genres: (details as any)?.genres,
              genre_ids: (details as any)?.genre_ids,
            });
            if (!allowed) { refuseKidsSwitch(); return; }
            kidsSwitchNoticeForRef.current = "";
            onPlayMovie?.(
              room.media.title,
              undefined,
              room.media.mediaType,
              room.media.tmdbId,
              room.media.imdbId,
              room.state.season,
              room.state.episode,
              undefined,
              undefined,
              extrapolatedPosition(room.state, receivedAtMs, Date.now()),
              false,
              room.media.imageUrl,
              room.media.backdropUrl,
              room.media.posterUrl,
              room.media.isAnime,
              room.state.serverKey || undefined,
            );
          })
          .catch(() => {
            if (kidsSwitchSeq === kidsSwitchSeqRef.current) refuseKidsSwitch();
          });
        return;
      }
      onPlayMovie?.(
        room.media.title,
        undefined,
        room.media.mediaType,
        room.media.tmdbId,
        room.media.imdbId,
        room.state.season,
        room.state.episode,
        undefined,
        undefined,
        extrapolatedPosition(room.state, receivedAtMs, Date.now()),
        false,
        room.media.imageUrl,
        room.media.backdropUrl,
        room.media.posterUrl,
        room.media.isAnime,
        room.state.serverKey || undefined,
      );
    },
    canFollowHostServer: (hostServerKey) => canFollowServer({
      hostServerKey,
      localServerKey: selectedServerKey,
      eligibleServerKeys: servers
        .filter((server) => !server.internalOnly && !isBlockedByAdmin(server.key, blockedServerKeys))
        .map((server) => server.key),
      hintsVerified: startupVerifiedIdentity === healthIdentity,
      hintListed: startupHints.identity === healthIdentity
        ? startupHints.hints[hostServerKey]?.listed
        : undefined,
      healthState: serverHealth.identity === healthIdentity
        ? playbackHealthState(serverHealth.servers, hostServerKey)
        : undefined,
    }),
  });
  // Estado visual da sala compartilhado: botão na fileira superior da
  // skin + painel/toast overlay abaixo da barra (sem sobrepor o X).
  watchPartyRoleRef.current = watchParty.role;
  watchPartyHostPausedRef.current = watchParty.role === "guest" && watchParty.room?.state.paused === true;
  const watchPartyUi = useWatchPartyPanelUi(watchParty);
  // Virar convidado aposenta countdown/tela de fim locais (inclusive o
  // countdown CONGELADO na pausa e a tela de fim de antes de entrar):
  // quem avança é o anfitrião, e os botões locais avançavam o guest
  // sozinho p/ fora de sincronia.
  useEffect(() => {
    if (watchParty.role !== "guest") return;
    setAutoplayCountdown(null);
    setShowEndScreen(false);
    setCountdownFrozenStable(false);
  }, [watchParty.role]);
  // Pausa pedida durante buffering/loading (voz/botão): congela o
  // countdown até o tick confirmar pausado (segue congelado) ou
  // tocando (maybeNearEnd descongela) — sem isto o countdown avançava
  // de episódio e a pausa pendente expirava na troca de identidade.
  useEffect(() => {
    const onPausePending = () => setCountdownFrozenStable(true);
    window.addEventListener("playinfinity:voice_pause_pending", onPausePending);
    return () => window.removeEventListener("playinfinity:voice_pause_pending", onPausePending);
    // setCountdownFrozenStable é estável o bastante (refs + setState).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Frente C: countdown do autoplay (cancelável nos botões do card).
  useEffect(() => {
    if (!autoplayCountdown) return;
    // Countdown de outro título/episódio (troca sem desmontar) ou de
    // convidado: descarta em vez de avançar pela conta anterior. Antes
    // do guard de congelado: countdown frozen nunca era descartado.
    if (autoplayCountdown.identity !== nextEpisodeIdentityKey || watchParty.role === "guest" || !playerPrefs.autoplayNext) {
      setAutoplayCountdown(null);
      return;
    }
    if (countdownFrozen) return;
    if (autoplayCountdown.secondsLeft <= 0) {
      const target = autoplayCountdown;
      setAutoplayCountdown(null);
      nextTransitionTriggerRef.current = "autoplay";
      if (target.isNextSeason) void handleSeasonChange(target.season, target.episode);
      else void handleEpisodeChange(target.episode);
      return;
    }
    // Tick velho não decrementa conta nova/atualizada: o timer captura
    // identidade+secondsLeft e só decrementa se o estado ainda é
    // exatamente esse (status do maybeNearEnd já recalculou a conta, ou
    // outra conta assumiu — decrementar por cima cortava 1s a mais).
    const tickIdentity = autoplayCountdown.identity;
    const tickSeconds = autoplayCountdown.secondsLeft;
    const timer = setTimeout(() => {
      setAutoplayCountdown((prev) => prev && prev.identity === tickIdentity && prev.secondsLeft === tickSeconds
        ? { ...prev, secondsLeft: prev.secondsLeft - 1 } : prev);
    }, 1000);
    return () => clearTimeout(timer);
    // handleEpisode/SeasonChange são estáveis o bastante p/ este efeito;
    // incluí-los reiniciaria o countdown a cada render do modal. Papel/
    // identidade entram p/ o descarte acima reagir à troca sem tick novo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoplayCountdown, countdownFrozen, watchParty.role, nextEpisodeIdentityKey, playerPrefs.autoplayNext]);


  // Frente C: restaura a legenda preferida (por rótulo) uma vez por
  // episódio, quando as alternativas chegam. Sem match, fica a padrão.
  const subtitleRestoredForRef = useRef<string>("");
  // Escolha manual de legenda neste episódio: restauração automática
  // (alternativas chegando/mudando rótulos) não desfaz o que o usuário
  // acabou de escolher.
  const manualSubtitleChoiceRef = useRef<string>("");
  useEffect(() => {
    // Título na chave: mesmo S:E + mesmos rótulos em outra série não
    // pode pular a restauração da versão preferida deste título.
    const key = subtitleRestoreKey({
      titleIdentity: healthIdentity,
      labels: subtitleAlternatives.map((a) => a.label),
    });
    if (!isOpen || !subtitleAlternatives.length || subtitleRestoredForRef.current === key) return;
    if (manualSubtitleChoiceRef.current === healthIdentity) return;
    subtitleRestoredForRef.current = key;
    const lang = playerPrefsRef.current.subtitleLanguage;
    if (!playerPrefsRef.current.subtitleEnabled || !lang) return;
    const idx = subtitleAlternatives.findIndex((alt) => alt.label === lang);
    if (idx >= 0 && idx !== activeSubtitleIdx) handleSelectSubtitleAlternative(idx, { manual: false });
  }, [isOpen, healthIdentity, subtitleAlternatives, activeSubtitleIdx, handleSelectSubtitleAlternative]);


  // Auto-corrige quando um episódio além do limite da temporada (ex: S1E11 em temporada de 10 eps)
  // foi solicitado antes dos metadados da temporada carregarem ou veio salvo do Continue Assistindo
  useEffect(() => {
    if (!isOpen || !isSeries || isCheckingEpisodes) return;
    const currentSeasonData = seasonData?.season_number === season ? seasonData : null;
    const hasConfirmedSeasonLimit = Boolean(
      currentSeasonData?.catalogEpisodes ||
      (currentSeasonData?.episodes && currentSeasonData.episodes.length > 0) ||
      (episodeAvailabilityInfo?.verifiedFromCatalog && episodeAvailabilityInfo.episodes?.length) ||
      seriesDetails?.seasons?.some(s => s.season_number === season && s.episode_count > 0)
    );
    if (!hasConfirmedSeasonLimit || totalSeasonEpisodes <= 0) return;
    if (episode > totalSeasonEpisodes && !episodeNumbers.includes(episode)) {
      const nextSeason = availableSeasons.find(s => s > season);
      if (nextSeason) {
        void handleSeasonChange(nextSeason);
      }
    }
  }, [isOpen, isSeries, isCheckingEpisodes, seasonData, episodeAvailabilityInfo, seriesDetails, season, episode, totalSeasonEpisodes, episodeNumbers, availableSeasons]);

  const handleExtract = async (rawInput: string) => {
    const cleanUrl = extractSrcFromInput(rawInput);
    if (!cleanUrl) return;
    // Epoch da seleção atual: se episódio/servidor trocar (ou fechar)
    // enquanto o extract está em voo, a resposta tardia é descartada em
    // vez de ressuscitar a URL do conteúdo anterior.
    const extractEpoch = serverSelectionEpochRef.current;

    setError(null);
    setIsLoading(true);

    if (isServerBlacklisted(cleanUrl) || isSuperflixUrl(cleanUrl)) {
      console.warn("[VideoPlayerModal] Tentativa de carregar servidor na blacklist bloqueada:", cleanUrl);
      handleSilentFallback();
      return;
    }

    if (
      cleanUrl.startsWith("blob:") ||
      cleanUrl.startsWith("capacitor://") ||
      cleanUrl.startsWith("file://") ||
      cleanUrl.match(/^https?:\/\/localhost\/_capacitor_file_\//) !== null ||
      cleanUrl.startsWith("/api/watchplayer-stream") ||
      cleanUrl.startsWith("/api/watchplay-proxy-iframe") ||
      cleanUrl.startsWith("/api/myembed-stream") ||
      cleanUrl.startsWith("/api/vip-proxy-iframe") ||
      cleanUrl.startsWith("/api/md-stream") ||
      cleanUrl.startsWith("/api/streamtape-proxy-iframe") ||
      cleanUrl.startsWith("/api/byse-proxy-iframe") ||
      cleanUrl.startsWith("/api/saimo-stream") ||
      cleanUrl.startsWith("/api/saimo-proxy-iframe") ||
      cleanUrl.startsWith("/api/anidigital-proxy-iframe") ||
      cleanUrl.startsWith("/api/anidigital-stream") ||
      cleanUrl.startsWith("/api/meusanimes-proxy-iframe") ||
      cleanUrl.startsWith("/api/meusanimes-stream") ||
      cleanUrl.startsWith("/api/streamberry-proxy-iframe") ||
      cleanUrl.includes("watchplay.shop") ||
      cleanUrl.includes("myembed.biz") ||
      cleanUrl.includes("playerflix.ink") ||
      cleanUrl.includes("mixdrop.") ||
      cleanUrl.includes("mxdrop.") ||
      cleanUrl.includes("streamtape") ||
      cleanUrl.startsWith("/api/native-player") ||
      cleanUrl.endsWith(".mp4")
    ) {
      // Mesmo URL do frame atual: sem bump o relógio persistente
      // herdaria o tempo do frame anterior (watchdog em 100ms).
      if (resolveStreamIframeUrl(cleanUrl) === activeIframeUrlRef.current) bumpTransitionEpoch();
      setActiveIframeUrl(resolveStreamIframeUrl(cleanUrl));
      setExtractedSource(cleanUrl);
      if (!isSkinSupportedServerKey(selectedServerKey)) {
        setIsLoading(false);
      }
      return;
    }

    // Deadline: extract pendurado segurava a capa para sempre (watchdog só
    // existe com iframe montado). Estourado o prazo, fallback como em erro.
    const deadline = createDeadlineSignal(CLIENT_LOOKUP_DEADLINE_MS.extract);
    try {
      const res = await fetch(`/api/extract-player?url=${encodeURIComponent(cleanUrl)}`, { signal: deadline.signal });
      const data = await res.json();
      if (extractEpoch !== serverSelectionEpochRef.current) return;

      if (data.success && data.playerUrl) {
        if (resolveStreamIframeUrl(data.playerUrl) === activeIframeUrlRef.current) bumpTransitionEpoch();
        setActiveIframeUrl(resolveStreamIframeUrl(data.playerUrl));
        setExtractedSource(data.playerUrl);
        if (!isSkinSupportedServerKey(selectedServerKey)) {
          setIsLoading(false);
        }
      } else {
        handleSilentFallback();
      }
    } catch {
      if (extractEpoch !== serverSelectionEpochRef.current) return;
      handleSilentFallback();
    } finally {
      deadline.clear();
    }
  };

  const copyUrl = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCloseModal = () => {
    // Invalida já qualquer troca de episódio/servidor/startup em voo:
    // resposta tardia após fechar não remonta iframe/áudio.
    serverSelectionEpochRef.current++;
    startupControllerRef.current?.abort();
    try { iframeRef.current?.contentWindow?.postMessage({ type: "PAUSE" }, "*"); } catch {}
    cancelExpandAnimation();
    entranceAnimationRef.current?.cancel();
    entranceAnimationRef.current = null;
    const immediate = skipExitAnimOnceRef.current;
    skipExitAnimOnceRef.current = false;
    const hasFS = !!(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement ||
      (document as any).msFullscreenElement
    );
    if (hasFS) {
      try {
        if (document.exitFullscreen) {
          document.exitFullscreen().catch(() => { });
        } else if ((document as any).webkitExitFullscreen) {
          (document as any).webkitExitFullscreen();
        } else if ((document as any).mozCancelFullScreen) {
          (document as any).mozCancelFullScreen();
        } else if ((document as any).msExitFullscreen) {
          (document as any).msExitFullscreen();
        }
      } catch (e) { console.warn("Silenced error:", e); }
    }
    if (Capacitor.isNativePlatform()) {
      reportPlaying('vod', false);
      StatusBar.show().catch(() => { });
      ScreenOrientation.unlock().catch(() => { });
    } else if (screen.orientation && typeof (screen.orientation as any).unlock === "function") {
      try {
        (screen.orientation as any).unlock();
      } catch (e) { console.warn("Silenced error:", e); }
    }
    const exitTarget = isExpandedRef.current ? stageRef.current : cardRef.current;
    // Para o áudio/iframe imediatamente em 0ms enquanto o container encena a saída curta.
    setActiveIframeUrl(null);
    if (localVideoRef.current) {
      try { localVideoRef.current.pause(); } catch {}
    }
    const finishClose = () => {
      setNativeFsPending(false);
      setIsWidescreen(false);
      setIsRotated(false);
      setIsMiniPlayer(false);
      setMiniPosition(null);
      setIsDragging(false);
      onClose();
    };
    if (!immediate && !isNativePiPRef.current && !prefersReducedMotion() && exitTarget) {
      if (closeExitTimerRef.current) return;
      miniContainerRef.current?.classList.add("pi-site-backdrop-out");
      exitAnimationRef.current = animatePlayerExit(exitTarget);
      closeExitTimerRef.current = setTimeout(() => {
        closeExitTimerRef.current = null;
        exitAnimationRef.current = null;
        miniContainerRef.current?.classList.remove("pi-site-backdrop-out");
        finishClose();
      }, PLAYER_EXIT_DURATION_MS);
      return;
    }
    finishClose();
  };

  // Troca de perfil durante o play (mini-player + troca rápida, outra
  // aba, perfil ativo apagado na nuvem): a sessão pertence ao perfil
  // anterior — continuar tocando vazaria título/progresso p/ o novo
  // (criança vendo título adulto) e o próximo episódio retomaria do
  // onde-parei errado. Fecha como a Netflix; o flush de unmount da
  // skin grava no perfil da sessão, não no novo.
  const handleCloseModalRef = useRef(handleCloseModal);
  handleCloseModalRef.current = handleCloseModal;
  useEffect(() => {
    if (!isOpen) return;
    const onProfileChanged = () => {
      if (readActiveProfileId() !== sessionProfileIdRef.current) {
        skipExitAnimOnceRef.current = true;
        handleCloseModalRef.current();
        return;
      }
      // Mesmo perfil virando criança (edição local/remota, sem troca de
      // id): a restrição apertou sobre o título já tocando — fecha em
      // vez de seguir exibindo conteúdo fora do perfil criança.
      // Criança -> adulto só atualiza a sessão (nada fica mais restrito).
      const kind = readActiveProfileKind();
      if (sessionProfileKindRef.current === "adult" && kind === "kids") {
        skipExitAnimOnceRef.current = true;
        handleCloseModalRef.current();
        return;
      }
      sessionProfileKindRef.current = kind;
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === PROFILES_STORAGE_KEY) onProfileChanged();
    };
    window.addEventListener(PROFILE_SWITCHED_EVENT, onProfileChanged);
    window.addEventListener(PROFILES_UPDATED_EVENT, onProfileChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(PROFILE_SWITCHED_EVENT, onProfileChanged);
      window.removeEventListener(PROFILES_UPDATED_EVENT, onProfileChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setNativeFsPending(false);
      setIsMiniPlayer(false);
      setMiniPosition(null);
      setIsDragging(false);
    }
  }, [isOpen]);

  // Mantém o mini player contido na tela se houver redimensionamento da janela
  useEffect(() => {
    if (!isMiniPlayer || !miniPosition || !miniContainerRef.current) return;

    const handleResize = () => {
      const rect = miniContainerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const maxX = Math.max(8, window.innerWidth - rect.width - 8);
      const maxY = Math.max(8, window.innerHeight - rect.height - 8);

      setMiniPosition((prev) => {
        if (!prev) return null;
        const clampedX = Math.max(8, Math.min(maxX, prev.x));
        const clampedY = Math.max(8, Math.min(maxY, prev.y));
        if (clampedX === prev.x && clampedY === prev.y) return prev;
        return { x: clampedX, y: clampedY };
      });
    };

    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [isMiniPlayer, !miniPosition]);

  const handleMiniHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Apenas botão principal (esquerdo) ou toque
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if ((e.target as HTMLElement).closest("button")) return;
    if (!miniContainerRef.current) return;

    const rect = miniContainerRef.current.getBoundingClientRect();
    dragOffsetRef.current = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    cardDimensionsRef.current = {
      width: rect.width,
      height: rect.height,
    };

    // Fixa a posição atual em pixels imediatamente para início de arraste suave sem pulos
    setMiniPosition({ x: rect.left, y: rect.top });
    setIsDragging(true);

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch (_) { console.warn("Silenced error:", _); }
  };

  const handleMiniHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;

    const { width, height } = cardDimensionsRef.current;
    const minX = 8;
    const maxX = Math.max(minX, window.innerWidth - width - 8);
    const minY = 8;
    const maxY = Math.max(minY, window.innerHeight - height - 8);

    const rawX = e.clientX - dragOffsetRef.current.x;
    const rawY = e.clientY - dragOffsetRef.current.y;

    const clampedX = Math.max(minX, Math.min(maxX, rawX));
    const clampedY = Math.max(minY, Math.min(maxY, rawY));

    setMiniPosition({ x: clampedX, y: clampedY });
  };

  const handleMiniHeaderPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (isDragging) {
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch (_) { console.warn("Silenced error:", _); }
      setIsDragging(false);
    }
  };

  const setPlayerExpanded = async (expand: boolean) => {
    if (!expand) {
      nativeFsPromptGenRef.current++;
      setNativeFsPending(false);
      setIsWidescreen(false);
      setIsRotated(false);
      void exitNativeFullscreen();
      if (Capacitor.isNativePlatform()) {
        ScreenOrientation.unlock().catch(() => { });
      } else if (screen.orientation && typeof (screen.orientation as any).unlock === "function") {
        try {
          (screen.orientation as any).unlock();
        } catch (e) { console.warn("Silenced error:", e); }
      }
      return;
    }

    await enterExpandedLandscape();
  };

  setPlayerExpandedRef.current = setPlayerExpanded;

  const handleFullScreen = () => {
    // Navegador da TV: expandido só no CSS, sem nativo, é a barra
    // de endereço aparecendo. O botão pede o nativo com gesto
    // fresco (OK do controle) em vez de recolher pra card — sair
    // continua no Voltar/fechar, e com nativo ativo o botão sai
    // dos dois. Sem API de fullscreen, toggle normal.
    if (
      isSmartTvDevice &&
      isExpanded &&
      !isNativeFullscreenActive() &&
      hasNativeFullscreenSupport() &&
      !nativeFsPending
    ) {
      void enterExpandedLandscape();
      return;
    }
    // TV com nativo bloqueado/ignorado (aviso já aceso): o botão
    // recolhe em vez de ficar preso tentando entrar pra sempre.
    const isCurrentlyFull = isExpanded || isNativeFullscreenActive();
    void setPlayerExpanded(!isCurrentlyFull);
  };

  const handleCastRequest = () => {
    setShowCastModal(true);
  };

  const setMiniPlayerEnabled = (enable: boolean) => {
    if (!enable) {
      // Ao sair do modo mini-player para crescer de novo, vai DIRETO para tela cheia
      setIsMiniPlayer(false);
      void setPlayerExpanded(true);
      return;
    }

    if (isExpanded) {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => { });
      }
      setIsWidescreen(false);
      setIsRotated(false);
    }
    if (miniPosition) {
      // Container aqui ainda e a tela cheia: offsetWidth dele clampava
      // o mini p/ (8,8). Dimensao do mini vem do ultimo arraste/default.
      const width = cardDimensionsRef.current.width || 340;
      const height = cardDimensionsRef.current.height || 220;
      const maxX = Math.max(8, window.innerWidth - width - 8);
      const maxY = Math.max(8, window.innerHeight - height - 8);
      setMiniPosition({
        x: Math.max(8, Math.min(maxX, miniPosition.x)),
        y: Math.max(8, Math.min(maxY, miniPosition.y)),
      });
    }
    setIsMiniPlayer(true);
  };

  const handleToggleMiniPlayer = () => {
    setMiniPlayerEnabled(!isMiniPlayer);
  };

  const handleToggleRotate = () => {
    setIsRotated((prev) => !prev);
  };

  // Atalhos de teclado (S/N/F/P inclusive) têm dono único: a
  // NetflixPlayerSkin, via resolvePlayerShortcut. Tratar aqui também
  // disparava a ação duas vezes.

  if (!isOpen) return null;

  // Still/título do episódio-alvo p/ countdown e cobertura de transição
  // (mesma temporada: still do TMDB; próxima temporada/sem still: backdrop).
  const transitionTargetEp = transitionCover && seasonData?.season_number === transitionCover.season
    ? seasonData.episodes?.find(ep => ep.episode_number === transitionCover.episode)
    : undefined;
  const transitionImageUrl = transitionTargetEp?.still_path
    ? `https://image.tmdb.org/t/p/w780${transitionTargetEp.still_path}`
    : (backdropUrl || posterUrl || imageUrl);
  const countdownTargetEp = autoplayCountdown && seasonData?.season_number === autoplayCountdown.season
    ? seasonData.episodes?.find(ep => ep.episode_number === autoplayCountdown.episode)
    : undefined;
  const countdownImageUrl = countdownTargetEp?.still_path
    ? `https://image.tmdb.org/t/p/w300${countdownTargetEp.still_path}`
    : (backdropUrl || posterUrl || imageUrl);
  // Card suprimido ≠ navegação explícita bloqueada (ver helper).
  const nextEpisodeInteraction = decideNextEpisodeInteraction({
    // Dois cards, um por situação: toggle ligado = só countdown com
    // barra; desligado = só card estático. Filme de saga não tem
    // toggle/countdown, então o estático dele nunca é suprimido aqui.
    autoplayNext: isSeries && playerPrefs.autoplayNext,
    countdownActive: Boolean(autoplayCountdown),
    latchKey: nextCardLatchKey,
    currentKey: nextEpisodeIdentityKey,
    endScreen: showEndScreen,
    transitioning: Boolean(transitionCover),
    guest: watchParty.role === "guest",
  });

  const isSmartTV = typeof navigator !== 'undefined' && isSmartTvUserAgent(navigator.userAgent);

  return (
    <div
      ref={miniContainerRef}
      style={
        isMiniPlayer && miniPosition
          ? {
            left: `${miniPosition.x}px`,
            top: `${miniPosition.y}px`,
            right: "auto",
            bottom: "auto",
          }
          : undefined
      }
      className={
        isNativePiP
          ? "fixed inset-0 z-[999999] w-full h-full bg-black p-0 m-0 overflow-hidden select-none"
          : isMiniPlayer
            ? `fixed z-50 pointer-events-auto select-none ${!miniPosition ? "bottom-4 right-4" : ""
            } ${isDragging ? "transition-none" : "transition-[left,top] duration-150"} animate-in slide-in-from-bottom-5`
            : `fixed inset-0 z-50 flex items-center justify-center ${isExpanded
              ? "p-0 m-0 bg-black w-full h-full overflow-hidden"
              : `p-2 sm:p-4 md:p-6 bg-black/95 ${!isSmartTV && !isExpandAnimating ? "backdrop-blur-xl" : ""}`
            }`
      }
    >
      {/* Overlay global enquanto arrasta para evitar que iframes capturem o cursor */}
      {isDragging && (
        <div
          className="fixed inset-0 z-[9999] cursor-grabbing select-none bg-transparent"
          onPointerMove={handleMiniHeaderPointerMove}
          onPointerUp={handleMiniHeaderPointerUp}
          onPointerCancel={handleMiniHeaderPointerUp}
        />
      )}

      <div
        ref={cardRef}
        className={`relative bg-[#111111] overflow-hidden flex flex-col ${isNativePiP
            ? "w-full h-full max-w-none max-h-none border-0 rounded-none bg-black p-0 m-0"
            : isMiniPlayer
              ? "w-[300px] xs:w-[340px] sm:w-[380px] rounded-2xl border border-neutral-700 shadow-2xl shadow-black/90"
              : isExpanded
                ? "w-full h-full max-w-none max-h-none border-0 rounded-none bg-black p-0 m-0"
                : "w-full max-w-5xl border border-neutral-800 rounded-2xl md:rounded-3xl shadow-[0_0_60px_rgba(0,0,0,0.9)] max-h-[96vh]"
          }`}
      >
        <ModalMiniHeader
          isMiniPlayer={isMiniPlayer}
          isNativePiP={isNativePiP}
          isDragging={isDragging}
          title={title}
          isMiniPlaybackPaused={isMiniPlaybackPaused}
          handleMiniHeaderPointerDown={handleMiniHeaderPointerDown}
          handleMiniHeaderPointerMove={handleMiniHeaderPointerMove}
          handleMiniHeaderPointerUp={handleMiniHeaderPointerUp}
          handleToggleMiniPlayer={handleToggleMiniPlayer}
          handleCloseModal={handleCloseModal}
        />

        <ModalHeader
          isExpanded={isExpanded}
          isMiniPlayer={isMiniPlayer}
          isNativePiP={isNativePiP}
          isSeries={isSeries}
          title={title}
          season={season}
          episode={episode}
          handleCloseModal={handleCloseModal}
        />

        {watchParty.role !== "guest" && <ModalSeasonEpisodePicker
          isExpanded={isExpanded}
          isMiniPlayer={isMiniPlayer}
          isNativePiP={isNativePiP}
          isSeries={isSeries}
          availableSeasons={availableSeasons}
          seriesDetails={seriesDetails}
          season={season}
          episode={episode}
          totalSeasonEpisodes={totalSeasonEpisodes}
          knownSeasonCounts={knownSeasonCounts}
          resolvedId={resolvedId}
          handleSeasonChange={handleSeasonChange}
          isCheckingEpisodes={isCheckingEpisodes}
          episodeNumbers={episodeNumbers}
          handleEpisodeChange={handleEpisodeChange}
          activeEpisodeBtnRef={activeEpisodeBtnRef}
        />}

        {/* Player Video Stage: Mantém tela cheia contínua sem interrupções entre episódios */}
        <div
          ref={stageRef}
          id="player-stage-container"
          onMouseMove={handleStageMouseMove}
          onMouseLeave={handleStageMouseLeave}
          className={`w-full bg-black flex items-center justify-center overflow-hidden group select-none ${isExpanded || isNativePiP ? "w-full h-full flex-1 fixed inset-0 z-[999999]" : "relative aspect-video"
            }`}
        >
          {/* Inner Viewport Rotacionável para modo Paisagem (Widescreen Deitado) no Celular */}
          <div
            data-resuming={isResuming || undefined}
            style={
              (isRotated && !isNativePiP)
                ? {
                  position: "absolute",
                  top: "50%",
                  left: "50%",
                  width: "100dvh",
                  height: "100dvw",
                  maxWidth: "100dvh",
                  maxHeight: "100dvw",
                  transform: "translate(-50%, -50%) rotate(90deg)",
                  zIndex: 20,
                }
                : {
                  position: "relative",
                  width: "100%",
                  height: "100%",
                  zIndex: 20,
                }
            }
            className="flex items-center justify-center bg-black overflow-hidden select-none"
          >
            <ModalNotices
              autoNextNotice={autoNextNotice}
              skipNotice={skipNotice}
              lastSkippedSeconds={lastSkippedSeconds}
              isMiniPlayer={isMiniPlayer}
              isNativePiP={isNativePiP}
              handleUndoSkip={handleUndoSkip}
            />

            {/* Watch party: botão na fileira superior da skin (topBarExtra);
                painel/toast mínimos abaixo da barra, sem spinner; somem
                no mini-player/PiP. */}
            {!isMiniPlayer && !isNativePiP && <WatchPartyPanel party={watchParty} ui={watchPartyUi} />}

            {/* Frente C: banners offline/lenta, estágio de loading,
                countdown de autoplay e tela de fim (no modal, sem tocar
                na skin nem no contrato modal↔skin). */}
            {((isOffline && !isOfflineMediaUrl) || reconnectedNotice || slowConnection) && !isMiniPlayer && (
              <div className="absolute top-3 left-1/2 -translate-x-1/2 z-[70] pointer-events-none px-3.5 py-2 rounded-full bg-black/85 border border-white/15 text-white text-xs font-semibold shadow-xl flex items-center gap-2">
                <span className={`w-2 h-2 rounded-full ${isOffline ? "bg-red-500" : slowConnection ? "bg-amber-400" : "bg-emerald-400"}`} />
                {isOffline ? "Sem conexão — o vídeo retoma quando a internet voltar" : slowConnection ? "Conexão lenta — o vídeo está carregando…" : "Conexão restaurada"}
              </div>
            )}
            {autoplayCountdown && watchParty.role !== "guest" && autoplayCountdown.identity === nextEpisodeIdentityKey && (
              <div role="region" aria-label="Próximo episódio" className="absolute bottom-20 right-4 sm:right-6 z-[70] w-[300px] max-w-[calc(100%-2rem)] bg-neutral-950/95 border border-white/15 rounded-2xl p-4 shadow-2xl text-white animate-in fade-in slide-in-from-bottom-4 motion-reduce:animate-none">
                {countdownImageUrl ? <img src={countdownImageUrl} alt="" aria-hidden="true" draggable={false} className="w-full h-28 object-cover rounded-xl mb-3 border border-white/10" /> : null}
                <p aria-live="polite" className="text-[11px] font-black uppercase tracking-wider text-neutral-300">Próximo episódio em {autoplayCountdown.secondsLeft}s</p>
                <p className="text-sm font-bold mt-1">Temporada {autoplayCountdown.season} • Episódio {autoplayCountdown.episode}{countdownTargetEp?.name ? ` — ${countdownTargetEp.name}` : ""}</p>
                <div className="h-1 bg-white/10 rounded-full mt-3 overflow-hidden"><div className="h-full bg-orange-500 transition-all duration-1000" style={{ width: `${Math.min(100, (autoplayCountdown.secondsLeft / AUTOPLAY_COUNTDOWN_SECONDS) * 100)}%` }} /></div>
                <div className="flex gap-2 mt-3">
                  <button onClick={() => { const t = autoplayCountdown; setAutoplayCountdown(null); if (t.isNextSeason) void handleSeasonChange(t.season, t.episode); else void handleEpisodeChange(t.episode); }} className="flex-1 py-2 bg-white text-black text-xs font-extrabold rounded-xl cursor-pointer active:scale-95">Assistir agora</button>
                  <button onClick={() => { countdownDismissedForRef.current = nextEpisodeIdentityKey; setNextCardLatchKey(nextEpisodeIdentityKey); setAutoplayCountdown(null); }} className="flex-1 min-h-[44px] py-2 bg-white/10 hover:bg-white/20 text-xs font-semibold rounded-xl cursor-pointer active:scale-95">Cancelar</button>
                </div>
                <button onClick={() => { updatePrefs({ autoplayNext: false }); countdownDismissedForRef.current = ""; setNextCardLatchKey(""); setAutoplayCountdown(null); }} className="mt-2 text-[11px] text-neutral-400 hover:text-white underline cursor-pointer">Não reproduzir automaticamente</button>
              </div>
            )}
            {showEndScreen && watchParty.role !== "guest" && !autoplayCountdown && (
              <div className="absolute inset-0 z-[70] bg-black/85 backdrop-blur-sm flex flex-col items-center justify-center gap-2 sm:gap-3 text-center p-3 sm:p-6 overflow-y-auto">
                <p className="text-white font-bold text-base">{isSeries ? `Fim do Episódio ${episode}` : "Fim do filme"}</p>
                <p className="text-xs text-neutral-400 max-w-sm">{title}</p>
                <div className="flex gap-2 flex-wrap justify-center mt-1">
                  <button onClick={() => { setShowEndScreen(false); const t = isOfflineMediaRef.current ? window : iframeRef.current?.contentWindow; t?.postMessage({ type: "SEEK_ABSOLUTE", time: 0 }, "*"); t?.postMessage({ type: "PLAY" }, "*"); pendingSeekRef.current = null; userSeekedRef.current = true; armResumePlan({ savedTimeSec: 0, cold: false, label: "replay" }); lastKnownTimeRef.current = 0; /* Nova exibição: sem limpar, o 2º fim era rejeitado como duplicado (filme/último episódio não passa pelo seek-back do maybeNearEnd, que retorna sem próximo) e a tela de fim nunca voltava. lastSeekBack armado barra ended tardio do fim anterior na janela de guarda. */ handledEndedKeyRef.current = ""; seekBackStreakRef.current = 0; lastSeekBackRef.current = { at: Date.now(), remainingSec: lastKnownDurationRef.current }; countdownDismissedForRef.current = ""; setNextCardLatchKey(""); setAutoplayCountdown(null); setCountdownFrozenStable(false); }} className="px-4 py-2.5 bg-white text-black text-xs font-extrabold rounded-xl cursor-pointer active:scale-95">Assistir de novo</button>
                  {isSeries && nextEpisodeNavTarget() && (
                    <button onClick={() => { const t = nextEpisodeNavTarget()!; setShowEndScreen(false); if (t.isNextSeason) void handleSeasonChange(t.season, t.episode); else void handleEpisodeChange(t.episode); }} className="px-4 py-2.5 bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold rounded-xl cursor-pointer active:scale-95">Próximo episódio</button>
                  )}
                  {!isSeries && nextMovieInfo && (
                    <button onClick={() => { setShowEndScreen(false); handlePlayNextMovie(nextMovieInfo); }} className="px-4 py-2.5 bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold rounded-xl cursor-pointer active:scale-95">Próximo filme</button>
                  )}
                  <button onClick={handleCloseModal} className="px-4 py-2.5 bg-white/10 hover:bg-white/20 text-white text-xs font-semibold rounded-xl cursor-pointer active:scale-95">Voltar ao catálogo</button>
                </div>
                {isSeries && (
                  <label className="flex items-center gap-2 text-[11px] text-neutral-300 cursor-pointer mt-1">
                    <input type="checkbox" checked={playerPrefs.autoplayNext} onChange={(e) => { const enabled = e.target.checked; updatePrefs({ autoplayNext: enabled }); if (!enabled) { setAutoplayCountdown(null); countdownDismissedForRef.current = ""; setNextCardLatchKey(""); } else { const t = nextEpisodeNavTarget(); if (t && watchParty.role !== "guest") { countdownDismissedForRef.current = ""; setAutoplayCountdown({ ...t, secondsLeft: AUTOPLAY_COUNTDOWN_SECONDS, identity: nextEpisodeIdentityKey }); setNextCardLatchKey(nextEpisodeIdentityKey); setCountdownFrozenStable(false); setShowEndScreen(false); prepareNextEpisodeRef.current(t); } } }} className="accent-orange-500" />
                    Reproduzir o próximo episódio automaticamente
                  </label>
                )}
              </div>
            )}

            {/* NetflixPlayerSkin movido para o final (z-40) */}

            {/* Overlay Anti-Flash e Carregamento Contínuo: cobre a transição inteira até a mídia estar realmente pronta */}
            <ModalLoadingOverlay
              show={Boolean(!error && (isLoading || (isSkinSupportedServerKey(selectedServerKey) ? ((!playbackConfirmedRef.current && !pausedReady) || !iframeVisible) : (activeIframeUrl && !playerSkinReady))))}
              isSeries={isSeries}
              episode={episode}
              title={title}
              handleCloseModal={handleCloseModal}
              imageUrls={transitionCover ? [transitionImageUrl, backdropUrl, posterUrl, imageUrl] : [backdropUrl, posterUrl, imageUrl]}
              verifyingServers={startupVerifiedIdentity !== healthIdentity}
              awaitingGesture={awaitingGesture}
              onGesturePlay={handleGesturePlay}
              transitionLabel={transitionCover && transitionCover.season === season && transitionCover.episode === episode ? transitionCoverLabel(transitionCover.season, transitionCover.episode, transitionTargetEp?.name) : undefined}
            />

            {activeIframeUrl && !error ? (
              activeIframeUrl.startsWith("blob:") || activeIframeUrl.startsWith("capacitor://") || activeIframeUrl.match(/^https?:\/\/localhost\/_capacitor_file_\//) || activeIframeUrl.startsWith("file://") ? (
                // NOVO: blob URL (web) ou capacitor://file URL (mobile nativo) = playback offline.
                // Renderiza <video> direto (sem iframe) porque:
                // - blob URLs são bound ao document que as criou (iframe não acessa)
                // - capacitor:// e localhost/_capacitor_file_/ são URLs do webview que só funcionam
                //   num <video> direto (não num iframe que cria novo contexto)
                // Sem controls nativos: a interface é a própria NetflixPlayerSkin, que controla
                // este elemento através da Ponte Local (localPlayerBridge) — play/pause/seek/volume.
                <video
                  key={`blob-${activeIframeUrl}-${frameEpoch}`}
                  ref={localVideoRef}
                  src={activeIframeUrl}
                  playsInline
                  className="w-full h-full bg-black"
                  style={{
                    // Mesmo aspectRatio do iframe: cover preenche,
                    // stretch estica, contain preserva.
                    objectFit: aspectRatio === "cover" ? "cover" : aspectRatio === "stretch" ? "fill" : "contain",
                    width: "100%",
                    height: "100%",
                    opacity: iframeVisible ? 1 : 0,
                    /* Sem fade de opacity: a capa some no mesmo batch em que o
                       frame revela; fade aqui era 0.5s sobre o palco preto. */
                  }}
                  onPlay={() => {
                    // Retomada ainda seekando: capa segura, sem revelar
                    // frame do 0:00 antes do seek pousar. Pausa
                    // intencional idem: play espúrio não confirma.
                    if (offlineResumeSeekPendingRef.current || hasIntentionalPause()) return;
                    setPlayerSkinReady(true);
                    setIsLoading(false);
                    setIframeVisible(true);
                    playbackConfirmedRef.current = true;
                  }}
                  onSeeked={(e) => {
                    if (!offlineResumeSeekPendingRef.current) return;
                    offlineResumeSeekPendingRef.current = false;
                    const vid = e.currentTarget;
                    if (offlinePlayAfterSeekRef.current && !hasIntentionalPause()) {
                      offlinePlayAfterSeekRef.current = false;
                      vid.play().catch((err) => {
                        if (err?.name !== "NotAllowedError") return;
                        vid.muted = true;
                        vid.play().then(() => {
                          try {
                            window.dispatchEvent(new MessageEvent("message", { data: { type: "WATCHPLAY_AUTOPLAY_MUTED" }, origin: window.location.origin, source: window }));
                          } catch {}
                        }).catch((err2) => {
                          if (err2?.name === "NotAllowedError") setAwaitingGesture(true);
                        });
                      });
                    }
                  }}
                  onError={(e: any) => {
                    console.error("[VideoPlayerModal] Erro no video offline (blob/file):", e);
                    setError("Não foi possível reproduzir o arquivo baixado. Pode estar corrompido.");
                    setIsLoading(false);
                  }}
                  onLoadedMetadata={(e) => {
                    setPlayerSkinReady(true);
                    const vid = e.currentTarget;
                    // Seek do usuário antes do metadata vence a
                    // retomada: consome a fila e não seeka/toca por
                    // cima (o 'seeked'/teto de 3s libera o play).
                    if (applyOfflinePendingSeek(vid)) return;
                    // Seek de retomada ANTES de revelar/play audível:
                    // pausa, seeka sob a capa e só toca no 'seeked'.
                    // Alvo pelo MESMO resolveResumeTarget do status (não a
                    // posição crua): download concluído >=95% reabria
                    // seekando p/ os créditos e o alvo 0 do status não
                    // desfazia — ou o pending prendia o PLAY pra sempre,
                    // conforme a ordem dos dois loadedmetadata (este e o
                    // da ponte, que dispara o status).
                    const resumePlan = resumePlanRef.current;
                    const { targetSec: resumeTarget } = resolveResumeTarget({
                      savedTimeSec: resumePlan ? resumePlan.savedTimeSec : lastKnownTimeRef.current,
                      savedDurationSec: resumePlan?.savedDurationSec ?? null,
                      actualDurationSec: vid && isFinite(vid.duration) && vid.duration > 0 ? vid.duration : null,
                      cold: resumePlan?.cold ?? false,
                    });
                    if (vid && resumeTarget <= 2 && lastKnownTimeRef.current > 2
                        && !hasSeekedInitialTimeRef.current) {
                      // Concluído/curto: sem seek de retomada, sem pending.
                      hasSeekedInitialTimeRef.current = true;
                      lastKnownTimeRef.current = resumeTarget;
                      offlineResumeSeekPendingRef.current = false;
                      offlinePlayAfterSeekRef.current = false;
                      try {
                        if (Math.abs((vid.currentTime || 0) - resumeTarget) > 2) vid.currentTime = resumeTarget;
                      } catch {}
                    } else if (vid && resumeTarget > 2 && !hasSeekedInitialTimeRef.current
                        && Math.abs((vid.currentTime || 0) - resumeTarget) > 2) {
                      offlineResumeSeekPendingRef.current = true;
                      offlinePlayAfterSeekRef.current = !hasIntentionalPause();
                      try { vid.pause(); } catch {}
                      try { vid.currentTime = Math.min(resumeTarget, vid.duration || resumeTarget); } catch {}
                      // Segurança: seeked que nunca vem não prende na capa.
                      const seekEpoch = transitionEpochRef.current;
                      window.setTimeout(() => {
                        if (transitionEpochRef.current !== seekEpoch) return;
                        if (!offlineResumeSeekPendingRef.current) return;
                        offlineResumeSeekPendingRef.current = false;
                        if (offlinePlayAfterSeekRef.current) {
                          offlinePlayAfterSeekRef.current = false;
                          // Catch vazio prendia no loading se o autoplay
                          // com som fosse bloqueado. So NotAllowedError
                          // vira mudo/aguardando gesto (AbortError de
                          // pause/seek nao muta nem pede gesto).
                          vid.play().catch((err) => {
                            if (err?.name !== "NotAllowedError") return;
                            vid.muted = true;
                            vid.play().then(() => {
                              try {
                                window.dispatchEvent(new MessageEvent("message", { data: { type: "WATCHPLAY_AUTOPLAY_MUTED" }, origin: window.location.origin, source: window }));
                              } catch {}
                            }).catch((err2) => {
                              if (err2?.name === "NotAllowedError") setAwaitingGesture(true);
                            });
                          });
                        }
                      }, 3000);
                      return;
                    }
                    // Corrida: status da ponte já decidiu/seekou e o seek
                    // ainda não pousou — não tocar do 0:00 por cima dele;
                    // o 'seeked' (ou o teto de 3s) libera o play.
                    if (offlineResumeSeekPendingRef.current) {
                      offlinePlayAfterSeekRef.current = !hasIntentionalPause();
                      return;
                    }
                    if (vid && vid.paused && !hasIntentionalPause()) {
                      const p = vid.play();
                      if (p && typeof p.catch === "function") {
                        p.catch((err) => {
                          if (err?.name !== "NotAllowedError") return;
                          vid.muted = true;
                          vid.play().then(() => {
                            try {
                              window.dispatchEvent(new MessageEvent("message", { data: { type: "WATCHPLAY_AUTOPLAY_MUTED" }, origin: window.location.origin, source: window }));
                            } catch {}
                          }).catch((err2) => {
                            // Nem mudo o navegador deixou tocar: aguardando
                            // gesto (botão sobre a capa), sem fingir que
                            // confirmou reprodução.
                            if (err2?.name === "NotAllowedError") setAwaitingGesture(true);
                          });
                        });
                      }
                    }
                  }}
                />
              ) : (
                // Sem sandbox (validado 2026-12-21): watchplayer/myembed
                // são HTML de terceiro servido same-origin e dependem
                // disso — HOME_URL/API via window.location.origin
                // (opaca viraria "null/api/..."), localStorage/
                // sessionStorage (SecurityError em origem opaca),
                // legenda recusada pelo check _subUrl.origin !==
                // location.origin e HLS via XHR sem ACAO p/ origem
                // opaca. postMessage sobreviveria (isTrustedPlayerEvent
                // e a skin aceitam origin "null" + source === iframe),
                // e autoplay/fullscreen/PiP já vão no allow abaixo
                // (presentation entraria como allow-presentation), mas
                // ligar sandbox sem allow-same-origin exige antes shim
                // de storage + origem real nos wrappers do servidor
                // (padrão do embed-player do Live) e teste em aparelho.
                <iframe
                  key={`${activeIframeUrl}-${frameEpoch}`}
                  ref={iframeRef}
                  src={activeIframeUrl}
                  title={title}
                  className="w-full h-full border-0 bg-black"
                  style={{
                    backgroundColor: "#000000",
                    opacity: iframeVisible ? 1 : 0,
                    transform:
                      aspectRatio === "cover"
                        ? "scale(1.35)"
                        : aspectRatio === "stretch"
                          ? "scale(1.0, 1.25)"
                          : "none",
                    transformOrigin: "center center",
                    transition: "transform 0.3s ease",
                  }}
                  fetchPriority="high"
                  allow="autoplay *; encrypted-media *; picture-in-picture *; fullscreen *; screen-wake-lock; accelerometer; gyroscope"
                  referrerPolicy="strict-origin-when-cross-origin"
                  onLoad={() => {
                    const skinSupported = isSkinSupportedServerKey(selectedServerKey);
                    // Timers capturam frame+epoch: onLoad do iframe antigo
                    // não revela o frame novo (flash preto) 500ms/4s depois.
                    const frameUrl = activeIframeUrl;
                    const frameEpoch = transitionEpochRef.current;
                    const stillCurrentFrame = () =>
                      activeIframeUrlRef.current === frameUrl &&
                      transitionEpochRef.current === frameEpoch;
                    if (skinSupported) {
                      setTimeout(() => { if (stillCurrentFrame()) setPlayerSkinReady(true); }, 500);
                      // Só libera o spinner e revela o iframe se a reprodução foi efetivamente confirmada
                      setTimeout(() => {
                        if (!stillCurrentFrame() || frameFatalRef.current) return;
                        if (playbackConfirmedRef.current || healthPlaybackStartedRef.current) {
                          setIsLoading(false);
                          setIframeVisible(true);
                        }
                      }, 4000);
                    } else {
                      setTimeout(() => { if (stillCurrentFrame()) setPlayerSkinReady(true); }, 500);
                      if (!frameFatalRef.current) {
                        setIsLoading(false);
                        setIframeVisible(true);
                      }
                    }
                  }}
                  onError={() => handleSilentFallback()}
                />
              )
            ) : error ? (
              <div className="absolute inset-0 overflow-y-auto flex flex-col items-center justify-center p-3 sm:p-6 text-center text-neutral-300">
                <CoverBackdrop imageUrls={[transitionImageUrl, backdropUrl, posterUrl, imageUrl]} />
                {/* Erro inteiro visível sem rolar: no celular em pé a área
                    16:9 é baixa (~220px) e o bloco antigo (ícone 56px +
                    gaps + botões) estourava com overflow-hidden, cortando
                    título e botões na base (Near, 2026-12-16). Compacto
                    no mobile, tamanho cheio em sm+; overflow-y-auto é só
                    rede de segurança pra alturas extremas. */}
                <div className="relative z-[1] flex flex-col items-center gap-1.5 sm:gap-4 my-auto max-h-full">
                <div className="w-9 h-9 sm:w-14 sm:h-14 shrink-0 rounded-full bg-orange-500/10 border border-orange-500/20 flex items-center justify-center text-orange-500">
                  <AlertCircle className="w-5 h-5 sm:w-7 sm:h-7" />
                </div>
                <h3 className="font-bold text-white text-sm sm:text-base leading-tight">Conteúdo Indisponível</h3>
                <p className="text-[11px] sm:text-xs text-neutral-200 leading-snug sm:leading-relaxed max-w-md drop-shadow">{error}</p>
                <div className="pt-1 sm:pt-2 flex gap-2 sm:gap-3 flex-wrap justify-center">
                  <button
                    onClick={() => {
                      setError(null);
                      setIsLoading(true);
                      // Erro de download local: tentar de novo é remontar
                      // o arquivo baixado, nunca cair p/ servidor online.
                      // O <video> novo nasce no 0:00 — sem rearmar o seek
                      // de retomada ele tocava do início (hasSeeked já
                      // estava true da sessão que errou).
                      if (isOfflineMediaUrl) {
                        hasSeekedInitialTimeRef.current = false;
                        playbackConfirmedRef.current = false;
                        setIframeVisible(false);
                        handleExtract(urlInput);
                        return;
                      }
                      const retryHealth = serverHealth.identity === healthIdentity ? serverHealth.servers : {};
                      const retryHints = startupHints.identity === healthIdentity ? startupHints.hints : {};
                      let preferredRetry: string | null = null;
                      try { preferredRetry = normalizeVisibleServerKey(localStorage.getItem(preferredServerStorageKey(tmdbId, isSeries)), servers); } catch {}
                      const reconnectKey = resolveReconnectServerKey({ serverKeys: servers.map((srv) => srv.key), currentKey: selectedServerKey, preferredKey: preferredRetry });
                      // Retry exclui quem já falhou nesta cascata (tentados
                      // + exhausted definitivo) e ordena por áudio provado
                      // (dublado > desconhecido > legendado) e prova
                      // (available > listado > inconclusivo); preferência
                      // salva só desempata. Antes voltava p/ o servidor
                      // que falhou se o probe dizia "available".
                      const failedKeys = new Set<string>([
                        ...fallbackAttemptsRef.current,
                        ...(exhaustedDefinitiveRef.current.identity === healthIdentity
                          ? exhaustedDefinitiveRef.current.keys : []),
                      ]);
                      const audioRank = (key: string) =>
                        knownServerAudio(key) === 'dub' ? 0 : knownServerAudio(key) === 'leg' ? 2 : 1;
                      const proofRank = (key: string) =>
                        retryHealth[key]?.state === 'available' ? 0
                          : retryHints[key]?.listed ? 1
                            : playbackHealthState(retryHealth, key) === 'unavailable' ? 3 : 2;
                      const rankRetry = (list: typeof servers) => [...list].sort((a, b) =>
                        audioRank(a.key) - audioRank(b.key) ||
                        proofRank(a.key) - proofRank(b.key) ||
                        Number(b.key === preferredRetry || b.key === reconnectKey) -
                          Number(a.key === preferredRetry || a.key === reconnectKey));
                      const notFailed = servers.filter((srv) =>
                        !failedKeys.has(srv.key) &&
                        serverContentEvidence(srv.key, retryHints, retryHealth) !== 'absent');
                      // Todos falharam: nova rodada ordenada (sem apagar a
                      // evidência de áudio/prova), nunca a ordem crua.
                      const srv = rankRetry(notFailed.length ? notFailed : servers)[0];
                      if (srv) {
                        // Cascata do retry não retorna aos que falharam:
                        // mantém tentados/exhausted; só o escolhido sai.
                        fallbackAttemptsRef.current.delete(srv.key);
                        if (!notFailed.length) {
                          fallbackAttemptsRef.current.clear();
                          exhaustedDefinitiveRef.current = { identity: '', keys: new Set() };
                        }
                        startupExpandedRef.current = false;
                        provenRetryRef.current = { identity: '', keys: new Set() };
                        handleServerSwitch(srv.key, true);
                      } else {
                        handleExtract(urlInput);
                      }
                    }}
                    className="px-3.5 py-2 sm:px-5 sm:py-2.5 bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold rounded-xl transition-all flex items-center gap-2 cursor-pointer shadow-lg shadow-orange-600/20 active:scale-95"
                  >
                    <RefreshCw className="w-4 h-4" /> Tentar novamente
                  </button>
                  <button
                    onClick={handleCloseModal}
                    className="px-3.5 py-2 sm:px-5 sm:py-2.5 bg-white/10 hover:bg-white/20 text-white text-xs font-semibold rounded-xl transition-colors flex items-center gap-2 cursor-pointer active:scale-95"
                  >
                    Voltar ao Catálogo
                  </button>
                </div>
                </div>
              </div>
            ) : (
              <div className="absolute inset-0 overflow-y-auto flex flex-col items-center justify-center text-neutral-300 space-y-2 p-3 text-center">
                <CoverBackdrop imageUrls={[backdropUrl, posterUrl, imageUrl]} />
                <Play className="relative z-[1] w-12 h-12 opacity-60" />
                <p className="relative z-[1] text-sm drop-shadow">Clique em "Reproduzir" para iniciar</p>
              </div>
            )}

            {/* Player Oficial Estilo Netflix Cinematográfico */}
            <div className={`absolute inset-0 pointer-events-none ${isNativePiP ? 'opacity-100' : !iframeVisible || (!playbackConfirmedRef.current && !pausedReady) ? 'opacity-0 pointer-events-none' : 'opacity-100 transition-opacity duration-300'}`}>
              <NetflixPlayerSkin
                mediaId={resolvedId}
                tmdbId={effectiveTmdbId}
                imdbId={imdbId}
                title={title}
                isSeries={isSeries}
                season={season}
                episode={episode}
                totalEpisodes={totalSeasonEpisodes}
                availableSeasons={availableSeasons}
                activeServerKey={isOfflineMediaUrl ? "srv_download" : selectedServerKey}
                activeServerAudio={isOfflineMediaUrl || selectedServerKey === "srv_download" ? "unknown" : activeServerAudio}
                onServerChange={handleServerSwitch}
                onServersModalOpen={handleServersModalOpen}
                onServersModalClose={handleServersModalClose}
                serversLoading={!isOfflineMediaUrl && selectedServerKey !== "srv_download" && (startupVerifiedIdentity !== healthIdentity || selectorVerifyingIdentity !== '')}
                serversList={isOfflineMediaUrl || selectedServerKey === "srv_download"
                  ? [{ key: "srv_download", label: "Download", name: "Download", badge: "Offline", audio: "unknown" as const }]
                  : startupVerifiedIdentity !== healthIdentity || selectorVerifyingIdentity !== '' ? [] : filterServersWithContent(servers, selectedServerKey, startupHints.identity === healthIdentity ? startupHints.hints : {}, serverHealth.identity === healthIdentity ? serverHealth.servers : {}).map(server => ({ ...server, audio: knownServerAudio(server.key), label: server.label + (serverHealth.identity === healthIdentity && playbackHealthState(serverHealth.servers, server.key) === 'unavailable' ? ' • Indisponível' : '') }))}
                onSeasonChange={handleSeasonChange}
                episodesList={filteredSeasonEpisodes.length > 0 ? filteredSeasonEpisodes : (seasonData?.season_number === season ? seasonData.episodes : undefined)}
                catalogVerifiedEpisodes={seasonData?.season_number === season ? seasonData.catalogVerifiedEpisodes : undefined}
                onClose={handleCloseModal}
                onCastRequest={handleCastRequest}
                onEpisodeChange={handleEpisodeChange}
                onSkipIntro={() => { const skip = introSkipSeconds({ marker: introMarkerRef.current, currentTime: lastKnownTimeRef.current, fallbackSeconds: skipDurationSeconds }); handleSkipIntro(skip.contextual ? skip.seconds : undefined); }}
                onBrightnessChange={(brightness) => updatePrefs({ brightness })}
                skipDurationSeconds={skipDurationSeconds}
                isIntroActive={isIntroActive}
                isFullscreen={isExpanded}
                onToggleFullscreen={handleFullScreen}
                onSetFullscreen={(expand) => { void setPlayerExpanded(expand); }}
                needsNativeFullscreenPrompt={nativeFsPending && isExpanded && !isFullscreen && !isMiniPlayer && !isNativePiP}
                onRequestNativeFullscreen={() => {
                  // Se o gesto fresco também não entrar, o aviso
                  // volta (antes sumia e a barra ficava sem caminho).
                  const gen = ++nativeFsPromptGenRef.current;
                  void tryRequestDocumentFullscreen().then((ok) => {
                    if (nativeFsPromptGenRef.current === gen) setNativeFsPending(!ok);
                  });
                }}
                onDismissNativeFullscreenPrompt={() => { nativeFsPromptGenRef.current++; setNativeFsPending(false); }}
                iframeRef={iframeRef}
                isRotated={isRotated}
                onToggleRotate={handleToggleRotate}
                isExternalPlayer={isExternalPlayer}
                imageUrl={imageUrl}
                backdropUrl={backdropUrl}
                posterUrl={posterUrl}
                quality={effectiveQuality}
                isCam={isCamMovie}
                topBarExtra={!isMiniPlayer && !isNativePiP ? <WatchPartyTopButton party={watchParty} ui={watchPartyUi} /> : undefined}
                isAnime={isAnimeMedia}
                aspectRatio={aspectRatio}
                onToggleAspectRatio={handleToggleAspectRatio}
                onTogglePiP={handleToggleMiniPlayer}
                onSetMiniPlayer={setMiniPlayerEnabled}
                isMiniPlayer={isMiniPlayer}
                passThroughClicks={isExternalPlayer || !playerSkinReady || !iframeVisible}
                subtitleUrl={subtitleUrl}
                subtitleAlternatives={subtitleAlternatives}
                activeSubtitleIndex={activeSubtitleIdx}
                onSelectSubtitleAlternative={(idx) => { manualSubtitleChoiceRef.current = healthIdentity; updatePrefs({ subtitleEnabled: true, subtitleLanguage: subtitleAlternatives[idx]?.label ?? null }); handleSelectSubtitleAlternative(idx); }}
                subtitleStatus={subtitleStatus}
                onRetrySubtitle={handleRetrySubtitle}
                preferredSubtitleEnabled={playerPrefs.subtitleLanguage ? playerPrefs.subtitleEnabled : undefined}
                serverHasOwnSubtitle={serverHasOwnSubtitle}
                onSubtitleDurationKnown={handleSubtitleDurationKnown}
                onSubtitleEnabledChange={(enabled) => { manualSubtitleChoiceRef.current = healthIdentity; updatePrefs({
                  subtitleEnabled: enabled,
                  // Grava o idioma também ao desligar: sem ele a pref
                  // "desligada" não era distinguível do default e o
                  // auto de anime religava na próxima abertura.
                  subtitleLanguage: subtitleAlternatives[activeSubtitleIdx]?.label ?? playerPrefs.subtitleLanguage,
                }); }}
                nextMovieInfo={nextMovieInfo}
                onPlayNextMovie={handlePlayNextMovie}
                onPlaybackPausedChange={setIsMiniPlaybackPaused}
                partyPlaybackRate={watchParty.role === "guest" ? (watchParty.room?.state.playbackRate ?? 1) : null}
                watchPartyGuest={watchParty.role === "guest"}
                offlineNextEpisode={isSeries && (isOfflineMediaUrl || selectedServerKey === "srv_download" || !episodeListConfirmed || (typeof navigator !== "undefined" && navigator.onLine === false)) ? nextEpisodeNavTarget() : undefined}
                modalOverlayOpen={Boolean(autoplayCountdown || showEndScreen || watchPartyUi.open)}
                isNativePiP={isNativePiP}
                nextEpisodePromptSuppressed={nextEpisodeInteraction.promptSuppressed}
                nextAdvanceBlocked={nextEpisodeInteraction.advanceBlocked}
                nextExplicitNavBlocked={nextEpisodeInteraction.explicitNavBlocked}
                onNextEpisodePromptDismissed={() => {
                  // Dispensar o card da skin vale p/ os dois: countdown
                  // não reabre neste episódio (rearma só seek p/ trás).
                  if (!isSeries) return;
                  countdownDismissedForRef.current = nextEpisodeIdentityKey;
                  setNextCardLatchKey(nextEpisodeIdentityKey);
                  setAutoplayCountdown(null);
                }}
                resumeGuard={resumeGuard ?? undefined}
                creditsStartSec={isSeries ? creditsStartSec : null}
                skipSegments={effectiveSkipSegments}
                autoSkipIntro={playerPrefs.autoSkipIntro}
                onAutoSkipIntroChange={(enabled) => updatePrefs({ autoSkipIntro: enabled })}
                autoplayNext={playerPrefs.autoplayNext}
                onAutoplayNextChange={(enabled) => {
                  updatePrefs({ autoplayNext: enabled });
                  if (!enabled) {
                    // Desligar cancela a conta em curso na hora e o card
                    // estático assume (limpa latch/dispensar que seguravam
                    // o estático enquanto a conta era a dona do anúncio).
                    if (autoplayCountdownRef.current) setAutoplayCountdown(null);
                    countdownDismissedForRef.current = "";
                    setNextCardLatchKey("");
                  } else if (countdownDismissedForRef.current === nextEpisodeIdentityKey) {
                    // Religar desfaz o "cancelar/dispensar" deste episódio:
                    // sem limpar, o countdown nunca renascia contra a
                    // vontade explícita de ligar de novo.
                    countdownDismissedForRef.current = "";
                    setNextCardLatchKey((prev) => (prev === nextEpisodeIdentityKey ? "" : prev));
                  }
                }}
                onSkipSegment={({ kind, fromSec, toSec }) => {
                  setLastSkippedSeconds(Math.max(1, Math.round(toSec - fromSec)));
                  setSkipNotice(kind === "recap" ? "Recap pulado" : kind === "preview" ? "Prévia pulada" : "Abertura pulada");
                  setIsIntroActive(false);
                }}
              />
            </div>
          </div>
        </div>
        {isCamMovie && !isMiniPlayer && !isNativePiP && (
          <CamQualityNotice title={title} mediaType={mediaType} tmdbId={tmdbId} />
        )}
        {/* CastModal removido do VideoPlayerModal, agora reside apenas na DetailsPage */}
      </div>
    </div>
  );
}
