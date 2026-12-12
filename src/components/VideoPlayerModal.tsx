import { preparePlaybackStartup, createStartupMediaClock, startupMediaLimit, shouldReloadMixdropFrame, nextStartupKey, isPlaybackStartedStatus, type CatalogueHint } from "../services/playbackStartup";
import { triggerBysePrewarm } from "../services/bysePrewarm";
export const __NIXPLAY_TOTAL_EPISODES_VERSION__ = "2.1.0";
import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import Hls from "hls.js";
import {
  X, Play, Loader2, AlertCircle, RefreshCw, ExternalLink,
  Check, Sparkles, Radio, ShieldCheck,
  Tv, Film, ChevronLeft, ChevronRight, ChevronDown, Layers, Maximize2, Minimize2, FastForward,
  SkipForward, RotateCcw, PictureInPicture2, Pause
} from "lucide-react";
import { NetflixPlayerSkin, NextMovieInfo } from "./NetflixPlayerSkin";
export type { NextMovieInfo } from "./NetflixPlayerSkin";
import { CastModal } from "./CastModal";
import { checkIsCam } from "../utils/mediaUtils";
import { detectConnectionQuality } from "../services/networkQuality";
import { isExternalIframePlayer, preferredPlaybackServer, isSeasonEpisodeReleased, normalizeVisibleServerKey, filterVisibleServers, maxEpisodeNumber, nextAvailableEpisodeNumber, shouldMarkWatchedOnAdvance } from "../utils/playerIntegration";
import { isCurrentPlayerMessageSource, waitForPlayerLookup } from "../utils/playerFrameMessages";
import {
  isEpisodeWatched,
  markEpisodeWatched,
  toggleEpisodeWatched,
  markSeasonWatched,
  isSeasonFullyWatched,
  getSeasonWatchedCount
} from "../services/watchedEpisodes";
import { isServerBlacklisted } from "../data/serverBlacklist";
import { getSeasonDetails, getDetails, getCollection, resolveCardIdentity, searchMulti, TMDBDetails, Season } from "../services/tmdb";
import { sagas } from "../data/sagas";
import { createMixdropSourceRouting } from "../services/mixdropSourceRouting";
import { findMovieByTmdbId, findEpisode, buildMixdropStreamUrl } from "../services/encontreiCatalog";
import { getAvailableEpisodes, getAvailableSeasonsForSeries } from "../services/episodeAvailability";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { rankPlaybackServers, playbackHealthState, ServerHealthMap } from "../services/playbackHealth";
import type { EpisodeAvailabilityInfo } from "../services/episodeAvailability";
import { Capacitor } from '@capacitor/core';
import { PiP } from '../utils/pipPlugin';
import { StatusBar } from '../utils/statusBar';
import { ScreenOrientation } from '@capacitor/screen-orientation';
import { Chromecast } from '@caprockapps/capacitor-chromecast';

// Saimo TV VOD tem duas variantes de servidor (srv_saimo_hls = ABR +
// multi-áudio, srv_saimo_mp4 = início rápido). A chave legada srv_saimo
// (APKs antigos / URLs salvas) é tratada por todas as verificações.
const isSaimoServerKey = (key: string | null | undefined): boolean =>
  key === 'srv_saimo' || key === 'srv_saimo_hls' || key === 'srv_saimo_mp4';

// AnimesDigital: catálogo de anime FHD por HLS direto da CDN
// (SRV que sempre usa a skin Netflix — wrapper próprio com protocolo WATCHPLAY).
const isAnidigitalServerKey = (key: string | null | undefined): boolean => key === 'srv_anidigital';
const isSkinSupportedServerKey = (key: string | null | undefined): boolean =>
  key === 'srv_watchplay' || key === 'srv_vip' || key === 'srv_mixdrop' ||
  key === 'srv_streamtape' || key === 'srv_byse' || key === 'srv_vidsrc' || key === 'srv_vidmoly' || key === 'srv_vidara' || key === 'srv_lulu' || isSaimoServerKey(key) || isAnidigitalServerKey(key);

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

// Extrai o link src caso o usuário ou sistema tenha passado um <iframe> completo
function extractSrcFromInput(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("<iframe") || trimmed.includes("<iframe")) {
    const match = trimmed.match(/src=["']([^"']+)["']/i);
    if (match && match[1]) {
      return match[1];
    }
  }
  return trimmed;
}

const SUPERFLIX_REGEX = /superflix[a-z0-9-]*\.(top|net|org|com|shop|site|app|api|online|link|xyz|cc|to|vip|pro)/i;

// Cache em memória dos server blocks por tmdbId (TTL curto + invalidação instantânea)
const _serverBlocksCache = new Map<number, { timestamp: number; keys: Set<string> }>();
const SERVER_BLOCKS_CACHE_TTL = 15 * 1000;

if (typeof window !== "undefined") {
  window.addEventListener("playinfinity:server_blocks_changed", () => {
    _serverBlocksCache.clear();
  });
}

function isBlockedByAdmin(key: string | null | undefined, blockedSet: Set<string>): boolean {
  if (!key || blockedSet.size === 0) return false;
  if (blockedSet.has(key)) return true;
  if (blockedSet.has("srv_saimo") && isSaimoServerKey(key)) return true;
  return false;
}

/**
 * Busca lista de server_keys bloqueados para um tmdbId.
 * Retorna Set vazio se não há blocks ou se fetch falha.
 */
async function fetchBlockedServers(tmdbId: number | string | undefined, forceRefresh = false): Promise<Set<string>> {
  if (!tmdbId) return new Set();
  const id = Number(tmdbId);
  if (isNaN(id)) return new Set();

  const cached = _serverBlocksCache.get(id);
  if (!forceRefresh && cached && Date.now() - cached.timestamp < SERVER_BLOCKS_CACHE_TTL) {
    return cached.keys;
  }

  // Timeout curto fail-open: a escolha do servidor aguarda esta lista, e
  // um /api/server-blocks pendurado (VPS reiniciando) travava a abertura
  // para sempre, sem watchdog (ele só existe com iframe montado).
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`/api/server-blocks?tmdb_id=${id}&_t=${Date.now()}`, { cache: "no-store", signal: controller.signal });
    if (!res.ok) return cached?.keys || new Set();
    const data = await res.json();
    const keys = new Set<string>(data.blockedServerKeys || []);
    _serverBlocksCache.set(id, { timestamp: Date.now(), keys });
    return keys;
  } catch {
    return cached?.keys || new Set();
  } finally {
    clearTimeout(timeoutId);
  }
}

export function isSuperflixUrl(url: string): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return SUPERFLIX_REGEX.test(url) || lower.includes("superflix") || lower.includes("sfapi");
}

function parseMediaFromUrl(url: string) {
  if (url.includes("/api/anime-stream")) {
    try {
      const parsed = new URL(url, "http://localhost");
      const type = parsed.searchParams.get("type");
      const id = parsed.searchParams.get("id") || "";
      const season = parseInt(parsed.searchParams.get("s") || "1", 10);
      const episode = parseInt(parsed.searchParams.get("e") || "1", 10);
      return {
        isSeries: type !== "movie",
        id,
        season: isNaN(season) ? 1 : season,
        episode: isNaN(episode) ? 1 : episode,
      };
    } catch (e) { console.warn("Silenced error:", e); }
  }

  const isSeries = url.includes("/tv/") || url.includes("/tvshow/") || url.includes("/serie") || url.includes("/series");

  const tvPattern = /\/(?:tv|tvshow|serie|series)\/([a-zA-Z0-9_-]+)(?:\/(\d+)\/(\d+))?/i;
  const tvMatch = url.match(tvPattern);

  const moviePattern = /\/(?:movie|filme)\/([a-zA-Z0-9_-]+)/i;
  const movieMatch = url.match(moviePattern);

  if (tvMatch) {
    return {
      isSeries: true,
      id: tvMatch[1],
      season: tvMatch[2] ? parseInt(tvMatch[2], 10) : 1,
      episode: tvMatch[3] ? parseInt(tvMatch[3], 10) : 1,
    };
  }

  if (movieMatch) {
    return {
      isSeries: false,
      id: movieMatch[1],
      season: 1,
      episode: 1,
    };
  }

  return {
    isSeries,
    id: "",
    season: 1,
    episode: 1,
  };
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
  onPlayMovie,
}: VideoPlayerModalProps) {
  const isCamMovie = isCam || checkIsCam(title, quality);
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

  // === MixDrop: fileId por episódio ===
  // Mapa (tv:{tmdbId}:{season}:{episode} | movie:{tmdbId}) → fileId.
  // Evita reutilizar o fileId do episódio ANTERIOR na troca de EPs —
  // causa raiz do oscilação E6/E5 no console e do EP não avançar.
  const [mixdropFileIds, setMixdropFileIds] = useState<Record<string, string | null>>({});
  const mixdropFileIdsRef = useRef(mixdropFileIds);
  mixdropFileIdsRef.current = mixdropFileIds;
  const [mixdropVizerFileIds, setMixdropVizerFileIds] = useState<Record<string, string | null>>({});
  const mixdropVizerFileIdsRef = useRef(mixdropVizerFileIds);
  mixdropVizerFileIdsRef.current = mixdropVizerFileIds;
  const [mixdropEncontreiFileIds, setMixdropEncontreiFileIds] = useState<Record<string, string | null>>({});
  const [streamtapeFileIds, setStreamtapeFileIds] = useState<Record<string, string | null>>({});
  const streamtapeFileIdsRef = useRef(streamtapeFileIds);
  streamtapeFileIdsRef.current = streamtapeFileIds;
  const mixdropLookupInflightRef = useRef<Map<string, Promise<string | null>>>(new Map());
  const mixdropFileId = useMemo(() => {
    const lookupId = effectiveMovieId || tmdbId;
    if (!lookupId) return null;
    const key = mediaType === "series" && !resolvedAsMovie ? `tv:${lookupId}:${season}:${episode}` : `movie:${lookupId}`;
    return key in mixdropFileIds ? mixdropFileIds[key] : null;
  }, [mixdropFileIds, tmdbId, mediaType, season, episode, effectiveMovieId, resolvedAsMovie]);

  const mixdropVizerFileId = useMemo(() => {
    const lookupId = effectiveMovieId || tmdbId;
    if (!lookupId) return null;
    const key = mediaType === "series" && !resolvedAsMovie ? `tv:${lookupId}:${season}:${episode}` : `movie:${lookupId}`;
    return key in mixdropVizerFileIds ? mixdropVizerFileIds[key] : null;
  }, [mixdropVizerFileIds, tmdbId, mediaType, season, episode, effectiveMovieId, resolvedAsMovie]);

  const mixdropEncontreiFileId = useMemo(() => {
    const lookupId = effectiveMovieId || tmdbId;
    if (!lookupId) return null;
    const key = mediaType === "series" && !resolvedAsMovie ? `tv:${lookupId}:${season}:${episode}` : `movie:${lookupId}`;
    return key in mixdropEncontreiFileIds ? mixdropEncontreiFileIds[key] : null;
  }, [mixdropEncontreiFileIds, tmdbId, mediaType, season, episode, effectiveMovieId, resolvedAsMovie]);

  const streamtapeFileId = useMemo(() => {
    const lookupId = effectiveMovieId || tmdbId;
    if (!lookupId) return null;
    const key = mediaType === "series" && !resolvedAsMovie ? `tv:${lookupId}:${season}:${episode}` : `movie:${lookupId}`;
    return key in streamtapeFileIds ? streamtapeFileIds[key] : null;
  }, [streamtapeFileIds, tmdbId, mediaType, season, episode, effectiveMovieId, resolvedAsMovie]);

  // Resolve (e cacheia no mapa) o fileId do MixDrop de um episódio específico.
  // Quando o card chegou marcado como série mas é um filme (resolvedAsMovie),
  // consulta o catálogo como filme usando o id correto (effectiveMovieId).
  const lookupMixdropFileId = useCallback(
    async (s: number, e: number, refresh: boolean = false): Promise<string | null> => {
      const lookupId = effectiveMovieId || tmdbId;
      if (!lookupId) return null;
      const lookupMode = mediaType === "series" && !resolvedAsMovie ? "tv" : "movie";
      const key = lookupMode === "tv" ? `tv:${lookupId}:${s}:${e}` : `movie:${lookupId}`;
      if (!refresh && key in mixdropFileIdsRef.current) return mixdropFileIdsRef.current[key];
      if (mixdropLookupInflightRef.current.has(key)) {
        return await mixdropLookupInflightRef.current.get(key)!;
      }
      const inflightPromise = (async () => {
        try {
          const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : undefined;
          const res = lookupMode === "tv"
            ? await findEpisode(lookupId, s, e, refresh, cleanTitle || undefined)
            : await findMovieByTmdbId(lookupId, refresh, cleanTitle || undefined);
          const result = res?.mixdrop ?? null;
          const vizerResult = res?.mixdrop_vizer ?? null;
          const encontreiResult = res?.mixdrop_encontrei ?? null;
          const stapeResult = res?.streamtape ?? null;
          const srcLabel = (res?.source || "catálogo local").toUpperCase();

          if (result) {
            console.log(
              `%c[MixDrop Rastreio] 🔎 Origem: ${srcLabel} | fileId: ${result} ${lookupMode === "tv" ? `(S${s}E${e})` : ""}`,
              "background:#0284c7;color:#fff;font-weight:bold;padding:3px 8px;border-radius:4px;"
            );
          }

          // Awaiting callers must see the exact episode IDs before React renders.
          mixdropFileIdsRef.current = { ...mixdropFileIdsRef.current, [key]: result };
          streamtapeFileIdsRef.current = { ...streamtapeFileIdsRef.current, [key]: stapeResult };
          setMixdropFileIds(prev => ({ ...prev, [key]: result }));
          setMixdropVizerFileIds(prev => ({ ...prev, [key]: vizerResult }));
          setMixdropEncontreiFileIds(prev => ({ ...prev, [key]: encontreiResult }));
          setStreamtapeFileIds(prev => ({ ...prev, [key]: stapeResult }));
          return result;
        } catch {
          return null;
        } finally {
          mixdropLookupInflightRef.current.delete(key);
        }
      })();
      mixdropLookupInflightRef.current.set(key, inflightPromise);
      return await inflightPromise;
    },
    [tmdbId, mediaType, effectiveMovieId, resolvedAsMovie, title]
  );

  // Busca o fileId do MixDrop do episódio atual no catálogo encontrei.me (HD, sem marca d'água)
  useEffect(() => {
    const lookupId = effectiveMovieId || tmdbId;
    if (!isOpen || !lookupId) return;
    let cancelled = false;

    const lookupMode = mediaType === "series" && !resolvedAsMovie ? "tv" : "movie";
    const key = lookupMode === "tv" ? `tv:${lookupId}:${season}:${episode}` : `movie:${lookupId}`;

    // Se o fileId deste episódio já foi resolvido, nada a fazer (evita refetch/spam)
    if (key in mixdropFileIdsRef.current) return;

    const lookupMixdrop = async () => {
      const result = await lookupMixdropFileId(season, episode);
      if (cancelled) return;
      console.log(
        result
          ? `[MixDrop] fileId HD: ${result} ${lookupMode === "tv" ? `(S${season}E${episode})` : ''}`.trim()
          : `[MixDrop] Sem fileId ${lookupMode === "tv" ? `(S${season}E${episode})` : ''}`.trim()
      );
    };

    lookupMixdrop();
    // CLEANUP: React chama quando deps mudam → cancela este lookup
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, tmdbId, mediaType, season, episode, effectiveMovieId, resolvedAsMovie, lookupMixdropFileId]);

  // Info de disponibilidade de episódios (verifiedFromCatalog === true => resposta
  // definitiva do catálogo local; false => sondagem de rede, não ocultar eps do TMDB)
  const [episodeAvailabilityInfo, setEpisodeAvailabilityInfo] = useState<EpisodeAvailabilityInfo | null>(null);
  const [isCheckingEpisodes, setIsCheckingEpisodes] = useState<boolean>(false);
  const startupClockRef=useRef(createStartupMediaClock());
  const startupExpandedRef=useRef(false);
  const startupControllerRef=useRef<AbortController|null>(null);
  const startupPlanRef=useRef<{identity:string;candidates:string[];urls:Record<string,string>;hints?:Record<string,CatalogueHint>}|null>(null);
  const [selectedServerKey, setSelectedServerKey] = useState<string>(initialServerKey || "srv_byse");

  // Wrap de URLs MP4 nativos (como Nixplay) via bridge page para garantir postMessage
  const toNativeBridgeUrl = (mp4Url: string) =>
    `/api/native-player?url=${encodeURIComponent(mp4Url)}`;

  const isExternalPlayer = useMemo(
    () => isExternalIframePlayer(activeIframeUrl, urlInput),
    [activeIframeUrl, urlInput],
  );
  const [blockedAdsCount, setBlockedAdsCount] = useState<number>(0);
  const [antiAdShield, setAntiAdShield] = useState<boolean>(true);
  const [autoNextNotice, setAutoNextNotice] = useState<{ nextEp: number } | null>(null);
  // Lista de server_keys bloqueados para o tmdbId atual (vindos do painel admin)
  const [blockedServerKeys, setBlockedServerKeys] = useState<Set<string>>(new Set());
  // Controle do overlay anti-flash: permanece preto até a skin estética estar pronta
  const [playerSkinReady, setPlayerSkinReady] = useState<boolean>(false);
  // Ref para confirmar que o vídeo realmente iniciou a reprodução (usado pelo watchdog e seek)
  const playbackConfirmedRef = useRef<boolean>(false);
  const metadataStartedRef = useRef(false);
  const healthPlaybackStartedRef = useRef(false);
  const serverSelectionEpochRef = useRef(0);
  const mixdropRoutingRef = useRef(createMixdropSourceRouting());
  const mixdropRoutingIdentity = `${mediaType === 'series' && !resolvedAsMovie ? 'tv' : 'movie'}:${effectiveMovieId || tmdbId || imdbId || title}:${season}:${episode}`;
  mixdropRoutingRef.current.ensure(mixdropRoutingIdentity);
  const healthRef = useRef<{ identity: string; servers: ServerHealthMap }>({ identity: '', servers: {} });
  const [serverHealth, setServerHealth] = useState<{ identity: string; servers: ServerHealthMap }>({ identity: '', servers: {} });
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
  // Marca o timestamp da última troca de mídia/episódio para descartar mensagens residuais
  const transitionEpochRef = useRef<number>(0);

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
  const [skipNotice, setSkipNotice] = useState<string | null>(null);
  const [lastSkippedSeconds, setLastSkippedSeconds] = useState<number | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  // Referência do <video> local (playback offline: blob:/capacitor:// baixado no app).
  // Usada pela ponte local (Local Player Bridge) pra dar à NetflixPlayerSkin
  // controle total sobre o vídeo offline, igual ao streaming.
  const localVideoRef = useRef<HTMLVideoElement>(null);
  // Indica se a mídia atual é playback offline (lido pelo handler de mensagens
  // pra desativar comportamentos pensados só pro streaming, como o reload forçado).
  const isOfflineMediaRef = useRef<boolean>(false);

  // Fullscreen & Widescreen state tracking
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
  const [isWidescreen, setIsWidescreen] = useState<boolean>(false);
  const [nativeFsPending, setNativeFsPending] = useState<boolean>(false);
  const [isRotated, setIsRotated] = useState<boolean>(false);
  const isExpanded = isFullscreen || isWidescreen;

  const isSmartTvDevice =
    typeof navigator !== "undefined" &&
    /Tizen|Web0S|WebOS|SmartTV|SMART-TV|Roku|AOSP|BRAVIA|Vizio|NetCast|TCL|BrowseHere|Android TV|GoogleTV|AppleTV|Vidaa|Hisense|Philips/i.test(navigator.userAgent);

  const tryRequestDocumentFullscreen = async (): Promise<boolean> => {
    if (Capacitor.isNativePlatform() || isSmartTvDevice) return true;
    if (typeof document === "undefined") return false;
    if (document.fullscreenElement) return true;
    if ((document as any).fullscreenEnabled === false) return true;
    const elem = document.documentElement;
    const requestFS =
      elem.requestFullscreen ||
      (elem as any).webkitRequestFullscreen ||
      (elem as any).mozRequestFullScreen ||
      (elem as any).msRequestFullscreen;
    if (!requestFS) return true;
    try {
      await requestFS.call(elem, { navigationUI: "hide" });
      return true;
    } catch {
      try {
        await requestFS.call(elem);
        return true;
      } catch (err) {
        console.warn("Fullscreen request fallback:", err);
        return Boolean(document.fullscreenElement);
      }
    }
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
  const [miniPosition, setMiniPosition] = useState<{ x: number; y: number } | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const dragOffsetRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const cardDimensionsRef = useRef<{ width: number; height: number }>({ width: 380, height: 260 });
  const miniContainerRef = useRef<HTMLDivElement>(null);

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
          PiP.setPlayingStatus({ isPlaying: false }).catch(() => { });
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
          PiP.setPlayingStatus({ isPlaying: false }).catch(() => { });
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
      if (typeof window !== "undefined" && window.innerWidth > window.innerHeight) {
        // Se a tela já está deitada fisicamente, desativa a rotação CSS forçada
        setIsRotated(false);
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

  // Reseta a correção quando o modal abre com outro conteúdo
  useEffect(() => {
    setResolvedAsMovie(false);
    setCorrectedMovieId(null);
  }, [isOpen, tmdbId, mediaType, urlInput]);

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

  // ========================================================
  // RECURSO: DETECÇÃO DE CONTINUAÇÃO DE FILMES (SAGAS / SEQUEL)
  // ========================================================
  const [nextMovieInfo, setNextMovieInfo] = useState<NextMovieInfo | null>(null);

  useEffect(() => {
    if (!isOpen || isSeries) {
      setNextMovieInfo(null);
      return;
    }

    const currentMovieId = tmdbId || (resolvedId && !resolvedId.startsWith('tt') ? Number(resolvedId) : null);
    if (!currentMovieId) return;

    let isMounted = true;
    const resolveSequel = async () => {
      try {
        // 1º Nível (Oficial TMDB): Coleção oficial da franquia diretamente dos estúdios
        const movieData = await getDetails(Number(currentMovieId), 'movie');
        if (movieData && (movieData as any).belongs_to_collection) {
          const colId = (movieData as any).belongs_to_collection.id;
          const colData = await getCollection(colId);
          if (colData && colData.parts) {
            const parts = (colData.parts || []).sort((a: any, b: any) =>
              (a.release_date || '').localeCompare(b.release_date || '')
            );
            const cIdx = parts.findIndex((p: any) => p.id === Number(currentMovieId));
            if (cIdx !== -1 && cIdx < parts.length - 1) {
              const nextPart = parts[cIdx + 1];
              const nextDetails = await getDetails(nextPart.id, 'movie').catch(() => null);
              if (isMounted) {
                setNextMovieInfo({
                  id: nextPart.id,
                  title: nextDetails?.title || nextPart.title,
                  backdrop_path: nextDetails?.backdrop_path || nextPart.backdrop_path || undefined,
                  poster_path: nextDetails?.poster_path || nextPart.poster_path || undefined,
                  overview: nextDetails?.overview || nextPart.overview,
                  release_date: nextDetails?.release_date || nextPart.release_date,
                  sagaTitle: colData.name || "Coleção da Franquia",
                  imdb_id: nextDetails?.imdb_id,
                });
                return;
              }
            }
          }
        }



        // 2º Nível: Catálogo local de sagas.ts como retaguarda
        const sagaMatch = sagas.find(s => s.movies.includes(Number(currentMovieId)));
        if (sagaMatch) {
          const idx = sagaMatch.movies.indexOf(Number(currentMovieId));
          if (idx !== -1 && idx < sagaMatch.movies.length - 1) {
            const nextId = sagaMatch.movies[idx + 1];
            const details = await getDetails(nextId, 'movie');
            if (isMounted && details) {
              setNextMovieInfo({
                id: nextId,
                title: details.title || `Parte ${idx + 2}`,
                backdrop_path: details.backdrop_path,
                poster_path: details.poster_path,
                overview: details.overview,
                release_date: details.release_date,
                sagaTitle: sagaMatch.title,
              });
              return;
            }
          }
        }
      } catch (e) {
        console.warn("[VideoPlayerModal] Erro ao resolver sequência de filme:", e);
      }
      if (isMounted) setNextMovieInfo(null);
    };

    resolveSequel();
    return () => { isMounted = false; };
  }, [isOpen, isSeries, tmdbId, resolvedId]);

  const handlePlayNextMovie = useCallback((movie: NextMovieInfo) => {
    if (onPlayMovie) {
      onPlayMovie(
        movie.title,
        `https://v1.watchplay.shop/movie/${movie.id}`,
        'movie',
        movie.id,
        movie.imdb_id,
        undefined,
        undefined,
        quality,
        false,
        0,
        false,
        movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : undefined,
        movie.backdrop_path ? `https://image.tmdb.org/t/p/original${movie.backdrop_path}` : undefined,
        movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : undefined,
        false,
        selectedServerKey
      );
    }
  }, [onPlayMovie, quality, selectedServerKey]);

  const [nixplayAvailable, setNixplayAvailable] = useState<boolean>(false);
  // NOVO: guarda o series_id do Nixplay retornado pelo /api/nixplay-check
  // Necessário porque para algumas séries (ex: HxH), series_id != tmdb_id
  // O buildUrl do srv_nixplay usa esse ID em vez do tmdbId pra montar a URL
  const [nixplaySeriesId, setNixplaySeriesId] = useState<string | null>(null);
  // NOVO: total de episódios do Nixplay (pra override do TMDB quando Nixplay tem mais)
  const [nixplayTotalEpisodes, setNixplayTotalEpisodes] = useState<number | null>(null);

  // Legenda PT-BR: URL do arquivo VTT gerado pelo backend, versões alternativas e status para feedback da UI
  const [subtitleUrl, setSubtitleUrl] = useState<string | null>(null);
  const [subtitleAlternatives, setSubtitleAlternatives] = useState<Array<{ url: string; label: string }>>([]);
  const [activeSubtitleIdx, setActiveSubtitleIdx] = useState(0);
  const [subtitleStatus, setSubtitleStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('idle');
  const [subtitleRetrySeq, setSubtitleRetrySeq] = useState(0);
  const subtitleRefreshRef = useRef(false);

  const handleRetrySubtitle = useCallback(() => {
    subtitleRefreshRef.current = true;
    setSubtitleRetrySeq((n) => n + 1);
  }, []);

  const handleSelectSubtitleAlternative = useCallback((idx: number) => {
    const picked = subtitleAlternatives[idx];
    if (!picked) return;
    setActiveSubtitleIdx(idx);
    setSubtitleUrl(picked.url);
    setSubtitleStatus('ready');
  }, [subtitleAlternatives]);

  // Busca legenda PT-BR do backend sempre que o modal abre, o episódio muda ou há retry manual
  useEffect(() => {
    const targetTmdbId = effectiveMovieId || tmdbId || (resolvedId && /^\d+$/.test(String(resolvedId)) ? Number(resolvedId) : null);
    if (!isOpen || !targetTmdbId) {
      setSubtitleUrl(null);
      setSubtitleAlternatives([]);
      setActiveSubtitleIdx(0);
      setSubtitleStatus('idle');
      return;
    }

    const forceRefresh = subtitleRefreshRef.current;
    subtitleRefreshRef.current = false;
    const controller = new AbortController();
    let cancelled = false;

    const apiBase = getApiBaseUrl();
    const type = isSeries ? "tv" : "movie";
    const params = new URLSearchParams({
      tmdb: String(targetTmdbId),
      type,
      lang: "pt-BR",
      ...(isSeries ? { season: String(season), episode: String(episode) } : {}),
      ...(forceRefresh ? { refresh: "1" } : {})
    });

    setSubtitleUrl(null);
    setSubtitleAlternatives([]);
    setActiveSubtitleIdx(0);
    setSubtitleStatus('loading');

    fetch(`${apiBase}/api/subtitles?${params}`, { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled) return;
        if (data?.url && typeof data.url === 'string') {
          const resolveUrl = (u: string) => (u.startsWith('/') ? `${apiBase}${u}` : u);
          const fullUrl = resolveUrl(data.url);
          const alts: Array<{ url: string; label: string }> = Array.isArray(data.alternatives) && data.alternatives.length > 0
            ? data.alternatives
                .filter((a: any) => a && typeof a.url === 'string')
                .map((a: any, i: number) => ({ url: resolveUrl(a.url), label: String(a.label || `Versão ${i + 1}`) }))
            : [{ url: fullUrl, label: 'Versão 1' }];
          setSubtitleAlternatives(alts);
          setActiveSubtitleIdx(0);
          setSubtitleUrl(alts[0]?.url || fullUrl);
          setSubtitleStatus('ready');
        } else {
          setSubtitleUrl(null);
          setSubtitleAlternatives([]);
          setActiveSubtitleIdx(0);
          setSubtitleStatus('unavailable');
        }
      })
      .catch((err) => {
        if (cancelled || err?.name === 'AbortError') return;
        setSubtitleUrl(null);
        setSubtitleAlternatives([]);
        setActiveSubtitleIdx(0);
        setSubtitleStatus('unavailable');
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [isOpen, tmdbId, effectiveMovieId, resolvedId, isSeries, season, episode, subtitleRetrySeq]);

  useEffect(() => {
    if (!isOpen) return;

    const numId = resolvedAsMovie && effectiveMovieId
      ? effectiveMovieId
      : (tmdbId ? Number(tmdbId) : (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null));
    if (!numId) return;

    // Check Nixplay availability
    // NOVO: passa o nome da série no check pra resolver series_id quando tmdb_id != series_id
    const checkName = isSeries && title ? `&name=${encodeURIComponent(title)}` : '';
    const checkUrl = `/api/nixplay-check?tmdb_id=${numId}&type=${isSeries ? 'series' : 'movie'}${checkName}`;

    let cancelled = false;
    let retryTimer: any = null;

    const runCheck = (isRetry: boolean) => {
      fetch(checkUrl)
        .then(res => res.json())
        .then(data => {
          if (cancelled) return;
          if (data && typeof data.available === 'boolean') {
            setNixplayAvailable(data.available);
            // NOVO: salva o seriesId retornado (pra usar na URL do Nixplay)
            if (data.seriesId) {
              setNixplaySeriesId(data.seriesId);
            }
            // NOVO: salva o total de episódios do Nixplay (pra override do TMDB)
            if (data.totalEpisodes && data.totalEpisodes > 0) {
              setNixplayTotalEpisodes(data.totalEpisodes);
            }
          }
        })
        .catch(() => {
          if (cancelled) return;
          // Falha transitória (rede/restart do servidor): 1 retry após 2s
          // antes de esconder o Nixplay do seletor — evita o servidor sumir
          // por um blip do nixplay.lat ou de um deploy reiniciando a VPS.
          if (!isRetry) {
            retryTimer = setTimeout(() => runCheck(true), 2000);
          } else {
            setNixplayAvailable(false);
          }
        });
    };

    runCheck(false);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [isOpen, isSeries, tmdbId, resolvedId, title, effectiveMovieId, resolvedAsMovie]);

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
      time: sameEpisode ? (exclude.length ? mixdropRoutingRef.current.seekTarget ?? lastKnownTimeRef.current : lastKnownTimeRef.current) : 0,
      paused: sameEpisode && mixdropRoutingRef.current.paused, exclude } : undefined);
  }, [effectiveMovieId, tmdbId, mediaType, resolvedAsMovie, title, season, episode]);

  useEffect(() => {
    const command = (event: MessageEvent) => {
      if (event.source !== window || selectedServerKey !== 'srv_mixdrop' || !event.data?.type) return;
      mixdropRoutingRef.current.command(event.data.type, event.data, lastKnownTimeRef.current);
      if (mixdropRoutingRef.current.seekTarget !== undefined) lastKnownTimeRef.current = mixdropRoutingRef.current.seekTarget;
    };
    window.addEventListener('message', command);
    return () => window.removeEventListener('message', command);
  }, [selectedServerKey]);

  // Fallback do MixDrop quando não há fileId no catálogo (versão cam)
  const buildMixdropFallbackUrl = useCallback(() => {
    if (effectiveMovieId || tmdbId) return buildBalancedMixdropUrl()!;
    if (defaultUrl && (defaultUrl.includes("mixdrop.") || defaultUrl.includes("mxdrop."))) {
      return defaultUrl;
    }
    return `/api/md-stream?url=${encodeURIComponent(`https://mxdrop.top/e/${imdbId || resolvedId}`)}`;
  }, [defaultUrl, imdbId, resolvedId, effectiveMovieId, tmdbId, buildBalancedMixdropUrl]);

  // Carregamento dinâmico de temporadas e episódios reais via TMDB
  const [seasonData, setSeasonData] = useState<Season | null>(null);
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
          // para os resolvers de filme (watchplay/nixplay/mixdrop).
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

    getAvailableSeasonsForSeries(numericId, candidates.length > 0 ? candidates : undefined).then((seasons) => {
      if (isMounted && seasons && seasons.length > 0) {
        setCatalogSeasons(seasons);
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
  const isExpandedRef = useRef<boolean>(isExpanded);
  isExpandedRef.current = isExpanded;
  const enterExpandedLandscapeRef = useRef(enterExpandedLandscape);
  enterExpandedLandscapeRef.current = enterExpandedLandscape;
  const pipRestoreTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isMiniPlaybackPaused, setIsMiniPlaybackPaused] = useState<boolean>(false);

  // Escuta o evento de Picture-in-Picture nativo do Android (emitido pelo MainActivity.java via Capacitor)
  useEffect(() => {
    const handlePiPChange = (e: any) => {
      if (!isOpenRef.current) return;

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
        if (isDismissed || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
          // Quando o usuário fecha a janela PiP no X, pausa a reprodução sem forçar rotação em background
          window.dispatchEvent(new CustomEvent("pipControlAction", { detail: { action: "pause" } }));
          setIsMiniPlaybackPaused(true);
          return;
        }

        // Ao clicar no botão de Tela Cheia (Expandir) do PiP, volta direto para Tela Cheia Widescreen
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
            window.dispatchEvent(new CustomEvent("pipControlAction", { detail: { action: "pause" } }));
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

  const availableSeasons = useMemo(() => {
    const tmdbList = (seriesDetails?.seasons || [])
      .filter(s => s.season_number > 0 && s.episode_count > 0)
      .map(s => s.season_number);

    // Se o usuário abriu uma temporada específica (ex: T4 do Continue Assistindo ou da DetailsPage),
    // ela deve ser mantida como candidata legítima para evitar reset prematuro para T1
    const requestedSeasons = [
      ...(initialSeason && initialSeason > 0 ? [initialSeason] : []),
      ...(season && season > 0 ? [season] : [])
    ];

    if (catalogSeasons && catalogSeasons.length > 0) {
      // Mostra APENAS temporadas verificadas no catálogo (não combina com TMDB)
      // Mas mantém as solicitadas pelo usuário (initialSeason/season) caso o catálogo ainda não tenha carregado
      const verifiedOnly = catalogSeasons.length > 0 ? catalogSeasons : [1];
      const combined = Array.from(new Set([...verifiedOnly, ...requestedSeasons])).sort((a, b) => a - b);
      return combined.length > 0 ? combined : [1];
    }

    const baseList = Array.from(new Set([...tmdbList, ...requestedSeasons])).sort((a, b) => a - b);
    return baseList.length > 0 ? baseList : [1];
  }, [catalogSeasons, seriesDetails, initialSeason, season]);

  // Ajusta a temporada selecionada caso não exista na lista de temporadas reais
  useEffect(() => {
    // Não força downgrade enquanto o catálogo ainda estiver consultando (catalogSeasons === null)
    // para evitar reset falso de temporadas (como T4) que existem no catálogo mas não no TMDB
    if (!isOpen || !isSeries || catalogSeasons === null) return;

    if (availableSeasons.length > 0 && !availableSeasons.includes(season)) {
      if (initialSeason && availableSeasons.includes(initialSeason)) {
        setSeason(initialSeason);
      } else {
        setSeason(availableSeasons[0]);
      }
    }
  }, [availableSeasons, isSeries, initialSeason, season, catalogSeasons, isOpen]);

  // Busca episódios da temporada ativa e valida disponibilidade real nos servidores homologados
  useEffect(() => {
    // Só busca depois que loadSeries confirmou a identidade: evita /tv/<id>/season
    // → 404 quando o item está catalogado como série mas o id é de um filme.
    if (!isOpen || !isSeries || resolvedAsMovie || (!tmdbId && !seriesDetails)) return;
    const numericId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null);
    if (!numericId) return;

    let isMounted = true;
    setLoadingSeason(true);
    setEpisodeAvailabilityInfo(null);
    setIsCheckingEpisodes(true);

    getSeasonDetails(numericId, season)
      .then(data => {
        if (isMounted && data) {
          setSeasonData(data);
          if (data.catalogEpisodes) {
            setIsCheckingEpisodes(false);
            return;
          }
          const sInfo = seriesDetails?.seasons?.find(s => s.season_number === season);
          const totalEpCount = data.episodes?.length || sInfo?.episode_count || 24;

          // Consulta em tempo real quais episódios realmente possuem stream ativo no servidor
          getAvailableEpisodes(numericId, season, totalEpCount)
            .then(info => {
              if (isMounted && info && Array.isArray(info.episodes) && info.episodes.length > 0) {
                setEpisodeAvailabilityInfo(info);
              }
            })
            .catch(e => {
              console.warn("[VideoPlayerModal] Erro na verificação de stream:", e);
            })
            .finally(() => {
              if (isMounted) setIsCheckingEpisodes(false);
            });
        } else {
          if (isMounted) setIsCheckingEpisodes(false);
        }
      })
      .catch(err => {
        console.warn("[VideoPlayerModal] Não foi possível carregar episódios da temporada:", err);
      })
      .finally(() => {
        if (isMounted) setLoadingSeason(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen, isSeries, seriesDetails, tmdbId, resolvedId, season]);

  // Lista filtrada de episódios do TMDB contendo apenas os que realmente estão no servidor.
  // Só filtra quando a resposta é DEFINITIVA (catálogo local). Sondagens de rede
  // (verifiedFromCatalog === false) não devem esconder episódios declarados pelo TMDB.
  const filteredSeasonEpisodes = useMemo(() => {
    if (!seasonData?.episodes) return [];
    const eav = episodeAvailabilityInfo;
    if (eav && eav.verifiedFromCatalog && Array.isArray(eav.episodes)) {
      return seasonData.episodes.filter(
        e =>
          e.episode_number === episode ||
          eav.episodes.includes(e.episode_number) ||
          Boolean(seasonData.catalogVerifiedEpisodes?.includes(e.episode_number))
      );
    }
    return seasonData.episodes.filter(e =>
      isSeasonEpisodeReleased(e?.air_date, e.episode_number, seasonData.catalogVerifiedEpisodes, episode)
    );
  }, [seasonData, episodeAvailabilityInfo, episode]);

  // Maior NÚMERO de episódio da temporada (não a contagem): temporada com
  // buraco [1,2,3,5] tem limite 5 — com contagem (4), o botão Próximo
  // desabilitava antes do E5 e o prewarm mirava o episódio errado.
  const totalSeasonEpisodes = useMemo(() => {
    if (seasonData?.catalogEpisodes) return maxEpisodeNumber(seasonData.episodes);
    if (filteredSeasonEpisodes.length > 0) {
      return maxEpisodeNumber(filteredSeasonEpisodes);
    }
    if (episodeAvailabilityInfo?.verifiedFromCatalog && episodeAvailabilityInfo.episodes && episodeAvailabilityInfo.episodes.length > 0) {
      return maxEpisodeNumber(episodeAvailabilityInfo.episodes);
    }
    if (seasonData?.episodes && seasonData.episodes.length > 0) {
      return maxEpisodeNumber(seasonData.episodes);
    }
    const sInfo = seriesDetails?.seasons?.find(s => s.season_number === season);
    if (sInfo?.episode_count && sInfo.episode_count > 0) {
      return sInfo.episode_count;
    }
    if (episodeAvailabilityInfo?.episodes && episodeAvailabilityInfo.episodes.length > 0) {
      return maxEpisodeNumber(episodeAvailabilityInfo.episodes);
    }
    return 8;
  }, [filteredSeasonEpisodes, episodeAvailabilityInfo, seasonData, seriesDetails, season]);

  // Memoriza contagens reais de episódios por temporada descobertas no catálogo/detalhes
  const [knownSeasonCounts, setKnownSeasonCounts] = useState<Record<number, number>>({});

  useEffect(() => {
    if (season && totalSeasonEpisodes > 0) {
      setKnownSeasonCounts(prev => {
        if (prev[season] === totalSeasonEpisodes) return prev;
        return { ...prev, [season]: totalSeasonEpisodes };
      });
    }
  }, [season, totalSeasonEpisodes]);

  useEffect(() => {
    if (!resolvedId || !availableSeasons.length) return;
    let isMounted = true;
    availableSeasons.forEach(s => {
      const tmdbCount = seriesDetails?.seasons?.find(sn => sn.season_number === s)?.episode_count || 0;
      if (tmdbCount <= 1) {
        fetch(`${getApiBaseUrl()}/api/catalog-season?tmdb_id=${resolvedId}&season=${s}`)
          .then(r => r.ok ? r.json() : null)
          .then(data => {
            if (isMounted && data && Array.isArray(data.episodes) && data.episodes.length > 0) {
              setKnownSeasonCounts(prev => ({
                ...prev,
                [s]: Math.max(prev[s] || 0, maxEpisodeNumber(data.episodes))
              }));
            }
          })
          .catch(() => {});
      }
    });
    return () => { isMounted = false; };
  }, [resolvedId, availableSeasons, seriesDetails]);

  // Array numérico de episódios para o seletor (apenas episódios disponíveis no servidor)
  const episodeNumbers = useMemo(() => {
    if (seasonData?.catalogEpisodes) return seasonData.episodes?.map(e => e.episode_number) || [];
    // NOVO: PRIORIDADE MÁXIMA — se Nixplay tem mais episódios que qualquer outra fonte,
    // mostra todos do Nixplay. Isso precisa vir ANTES do filteredSeasonEpisodes porque
    // a verificação do catálogo (verifiedFromCatalog) só conhece eps do TMDB (62),
    // mas o Nixplay tem 148. Sem esse check primeiro, a verificação sobrescreve pra 62.
    if (nixplayAvailable && nixplayTotalEpisodes && nixplayTotalEpisodes > 0) {
      const allSources = [
        filteredSeasonEpisodes.length,
        episodeAvailabilityInfo?.episodes?.length || 0,
        seasonData?.episodes?.length || 0,
        totalSeasonEpisodes,
      ];
      const maxOther = Math.max(...allSources);
      if (nixplayTotalEpisodes > maxOther) {
        return Array.from({ length: nixplayTotalEpisodes }, (_, i) => i + 1);
      }
    }

    if (filteredSeasonEpisodes.length > 0) {
      return filteredSeasonEpisodes.map(e => e.episode_number);
    }
    if (episodeAvailabilityInfo?.episodes && episodeAvailabilityInfo.episodes.length > 0) {
      return episodeAvailabilityInfo.episodes;
    }
    if (seasonData?.episodes && seasonData.episodes.length > 0) {
      return seasonData.episodes.map(e => e.episode_number);
    }
    return Array.from({ length: totalSeasonEpisodes }, (_, i) => i + 1);
  }, [filteredSeasonEpisodes, episodeAvailabilityInfo, seasonData, totalSeasonEpisodes, nixplayAvailable, nixplayTotalEpisodes]);

  // Auto-scroll do botão do episódio ativo
  useEffect(() => {
    if (activeEpisodeBtnRef.current) {
      activeEpisodeBtnRef.current.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'center'
      });
    }
  }, [episode]);

  // Servidores oficiais homologados: MixDrop PRIMÁRIO (MP4 direto, mais robusto contra A/V desync)
  // seguido por WatchPlayer/VIP Player/Nixplay como fallbacks.
  // v2: trocou ordem — antes era WatchPlayer primeiro (HLS propenso a freeze), agora MixDrop primeiro.
  type PlayerServerItem = {
    key: string;
    label: string;
    badge?: string;
    buildUrl: (id: string, s?: number, e?: number) => string;
    isMatch: (u: string) => boolean;
    name: string;
    internalOnly?: boolean;
  };
  const servers: PlayerServerItem[] = useMemo((): PlayerServerItem[] => {
    let list: PlayerServerItem[] = [];

    if (isSeries) {
      list = [
        {
          key: "srv_mixdrop",
          label: "MixDrop",
          badge: "MixDrop VIP HD • Áudio Dublado PT-BR • Skin Netflix",
          buildUrl: (id: string, s?: number, e?: number) => {
            const epS = s ?? season ?? 1;
            const epE = e ?? episode ?? 1;
            const lookupId = effectiveMovieId || tmdbId || id;
            const targetKey = `tv:${lookupId}:${epS}:${epE}`;
            const targetFid = mixdropFileIdsRef.current[targetKey] || (epS === season && epE === episode ? mixdropFileId : null);
            if (effectiveMovieId || tmdbId) return buildBalancedMixdropUrl(targetFid, epS, epE)!;
            if (targetFid) {
              return buildBalancedMixdropUrl(targetFid, epS, epE) || `/api/md-stream?url=${encodeURIComponent(`https://mxdrop.top/e/${imdbId || id}`)}`;
            }
            if (epS === season && epE === episode && defaultUrl && (defaultUrl.includes("mixdrop") || defaultUrl.includes("mxdrop"))) {
              return defaultUrl;
            }
            return `/api/md-stream?url=${encodeURIComponent(`https://mxdrop.top/e/${imdbId || id}`)}&cb=${Date.now()}`;
          },
          isMatch: (u: string) => u.includes('/api/md-stream') || u.includes("mixdrop") || u.includes("mxdrop"),
          name: "MixDrop"
        },
        {
          key: "srv_watchplay",
          label: "WatchPlayer",
          badge: "WatchPlayer Oficial • Dublado em Português (Brasil)",
          buildUrl: (id: string, s?: number, e?: number) =>
            `/api/watchplay-proxy-iframe?id=${id}&s=${s || 1}&e=${e || 1}`,
          isMatch: (u: string) => u.includes("/api/watchplay-proxy-iframe") || (u.includes("watchplay.shop") && !u.includes("/api/watchplayer-stream")),
          name: "WatchPlayer"
        },
        {
          key: "srv_vip",
          label: "VIP Player",
          badge: "VIP Player HD • Áudio Dublado PT-BR • Sem Anúncios",
          buildUrl: (id: string, s?: number, e?: number) => {
            // Passa o series_id do Nixplay pro backend: quando o Ajax com tmdb_id só
            // devolve fontes blacklisted, ele retenta com esse series_id (ou resolve
            // pelo nome via resolveNixplaySeriesId). Evita VIP_UNAVAILABLE indevido.
            const nixId = nixplaySeriesId ? encodeURIComponent(String(nixplaySeriesId)) : "";
            const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "";
            const nameParam = cleanTitle ? `&name=${encodeURIComponent(cleanTitle)}` : "";
            return `/api/vip-proxy-iframe?id=${id}&s=${s || 1}&e=${e || 1}${nixId ? `&nixId=${nixId}` : ""}${nameParam}`;
          },
          isMatch: (u: string) => u.includes("/api/vip-proxy-iframe") || u.includes("myembed.biz") || u.includes("playerflix") || u.includes("/api/myembed-stream"),
          name: "VIP Player"
        },
        {
          key: "srv_nixplay",
          label: "Nixplay",
          badge: "Nixplay Premium • Áudio Dublado PT-BR • Skin Netflix",
          buildUrl: (id: string, s?: number, e?: number) => {
            let tmdb = tmdbId || id;
            if (String(tmdb).startsWith('tt')) {
              tmdb = !String(id).startsWith('tt') ? id : tmdb;
            }
            // NOVO: usa endpoint /api/nixplay-episode-id que resolve o ID correto
            // fazendo o flatten das temporadas do Nixplay (que podem diferir do TMDB)
            const nixId = nixplaySeriesId || tmdb;
            return toNativeBridgeUrl(`https://nixplay.lat/series/testelogado-vods/GwXanZ3Dj/${nixId}${String(s || 1).padStart(3, '0')}${String(e || 1).padStart(3, '0')}.mp4`);
          },
          isMatch: (u: string) => u.includes("nixplay.lat"),
          name: "Nixplay"
        },
        {
          key: "srv_streamtape",
          label: "StreamTape HD",
          badge: "StreamTape • MP4 direto • Skin Netflix 100%",
          buildUrl: (id: string, s?: number, e?: number) => {
            const epS = s ?? season ?? 1;
            const epE = e ?? episode ?? 1;
            const lookupId = effectiveMovieId || tmdbId || id;
            const targetKey = `tv:${lookupId}:${epS}:${epE}`;
            const fidVal = streamtapeFileIdsRef.current[targetKey];
            const isSameEp = epS === season && epE === episode;
            const fid = (fidVal || (isSameEp ? streamtapeFileId : null)) ? `&fileId=${encodeURIComponent(fidVal || streamtapeFileId || "")}` : "";
            const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "";
            const nameParam = cleanTitle ? `&name=${encodeURIComponent(cleanTitle)}` : "";
            const tParam = (isSameEp && lastKnownTimeRef.current && lastKnownTimeRef.current > 2) ? `&t=${Math.floor(lastKnownTimeRef.current)}` : "";
            return `/api/streamtape-proxy-iframe?id=${id}&s=${epS}&e=${epE}${fid}${nameParam}${tParam}&cb=${Date.now()}`;
          },
          isMatch: (u: string) => u.includes("/api/streamtape-proxy-iframe") || u.includes("streamtape"),
          name: "StreamTape HD",
          // Servidor de fallback interno: nunca aparece na UI do usuário
          // (acionado automaticamente quando o servidor primário falha).
          internalOnly: true
        }
      ];
    } else {
      list = [
        {
          key: "srv_mixdrop",
          label: "MixDrop",
          badge: "MixDrop VIP HD • Áudio Dublado PT-BR • Skin Netflix",
          buildUrl: () => {
            if (effectiveMovieId || tmdbId) return buildBalancedMixdropUrl(mixdropFileId)!;
            // Prioridade 1: fileId do catálogo encontrei.me (HD, sem marca d'água)
            if (mixdropFileId) {
              return buildBalancedMixdropUrl(mixdropFileId) || buildMixdropFallbackUrl();
            }
            // Prioridade 2: defaultUrl se já é uma URL do MixDrop
            if (defaultUrl && (defaultUrl.includes("mixdrop") || defaultUrl.includes("mxdrop"))) {
              return defaultUrl;
            }
            // Prioridade 3: fallback (pode ser versão cam)
            return buildMixdropFallbackUrl();
          },
          isMatch: (u: string) => u.includes('/api/md-stream') || u.includes("mixdrop") || u.includes("mxdrop"),
          name: "MixDrop"
        },
        {
          key: "srv_watchplay",
          label: "WatchPlayer",
          badge: "WatchPlayer Oficial • Dublado em Português (Brasil)",
          buildUrl: (id: string) => `https://v1.watchplay.shop/movie/${imdbId || effectiveMovieId || id}?cb=${Date.now()}`,
          isMatch: (u: string) => u.includes("/api/watchplay-proxy-iframe") || (u.includes("watchplay.shop") && !u.includes("/api/watchplayer-stream")),
          name: "WatchPlayer"
        },
        {
          key: "srv_vip",
          label: "VIP Player",
          badge: "VIP Player HD • Áudio Dublado PT-BR • Sem Anúncios",
          buildUrl: (id: string) =>
            `/api/myembed-stream?id=${imdbId || effectiveMovieId || id}&type=movie&cb=${Date.now()}`,
          isMatch: (u: string) => u.includes("/api/vip-proxy-iframe") || u.includes("myembed.biz") || u.includes("playerflix") || u.includes("/api/myembed-stream"),
          name: "VIP Player"
        },
        {
          key: "srv_nixplay",
          label: "Nixplay",
          badge: "Nixplay Premium • Áudio Dublado PT-BR • Skin Netflix",
          buildUrl: (id: string) => {
            let tmdb = effectiveMovieId || tmdbId || id;
            if (String(tmdb).startsWith('tt')) {
              tmdb = !String(id).startsWith('tt') ? id : tmdb;
            }
            return toNativeBridgeUrl(`https://nixplay.lat/movie/testelogado-vods/GwXanZ3Dj/${tmdb}.mp4`);
          },
          isMatch: (u: string) => u.includes("nixplay.lat"),
          name: "Nixplay"
        },
        {
          key: "srv_streamtape",
          label: "StreamTape HD",
          badge: "StreamTape • MP4 direto • Skin Netflix 100%",
          buildUrl: (id: string) => {
            const fid = streamtapeFileId ? `&fileId=${encodeURIComponent(streamtapeFileId)}` : "";
            const cleanTitle = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : "";
            const nameParam = cleanTitle ? `&name=${encodeURIComponent(cleanTitle)}` : "";
            const tParam = (lastKnownTimeRef.current && lastKnownTimeRef.current > 2) ? `&t=${Math.floor(lastKnownTimeRef.current)}` : "";
            return `/api/streamtape-proxy-iframe?id=${effectiveMovieId || tmdbId || id}${fid}${nameParam}${tParam}&cb=${Date.now()}`;
          },
          isMatch: (u: string) => u.includes("/api/streamtape-proxy-iframe") || u.includes("streamtape"),
          name: "StreamTape HD",
          // Servidor de fallback interno: nunca aparece na UI do usuário
          // (acionado automaticamente quando o servidor primário falha).
          internalOnly: true
        }
      ];
    }

    // Adiciona Seriesflix HD (vidsrc.sh decrypt + proxy) — usa hls.js + Netflix skin 100%
    if (isSeries && tmdbId) {
      list.push({
        key: "srv_vidsrc",
        label: "Seriesflix HD (Dublado)",
        badge: "Seriesflix HD • Stream decifrado • Skin Netflix 100%",
        buildUrl: (id: string, s?: number, e?: number) => {
          const epS = s ?? season ?? 1;
          const epE = e ?? episode ?? 1;
          const tParam = (epS === season && epE === episode && lastKnownTimeRef.current > 2) ? `&t=${Math.floor(lastKnownTimeRef.current)}` : "";
          return `/api/vidsrc-player?tmdb=${tmdbId}&season=${epS}&episode=${epE}${tParam}`;
        },
        isMatch: (u: string) => u.includes("/api/vidsrc-player") || u.includes("/api/vidsrc-stream") || u.includes("/api/vidsrc-proxy"),
        name: "Seriesflix HD (Dublado)"
      });
    }


    // ── Saimo TV VOD: duas variantes de servidor ──
    // (a) HLS é o padrão do backend: os manifestos FirePlayer do Saimo têm
    //     ABR (360p/720p trocam sozinhos quando a rede oscila), faixas de
    //     áudio por idioma e legendas embutidas — nada disso existe no MP4.
    // (b) MP4 fica como botão separado "Turbo": início rápido e seek
    //     instantâneo (Range direto no arquivo).
    // (c) A ordem AUTO segue a rede do aparelho (Network Information API):
    //     4G estável (≥5Mbps, sem saveData) → MP4 primeiro; fraca, com
    //     saveData ou API ausente (iOS/Safari/Firefox) → HLS, porque o ABR
    //     segura o playback quando a banda oscila.
    const saimoBuildUrl = (id: string, s?: number, e?: number, prefer: 'hls' | 'mp4' = 'hls') => {
      const params = new URLSearchParams({
        id: String(effectiveMovieId || tmdbId || id),
        type: isSeries ? 'tv' : 'movie',
        prefer,
        cb: String(Date.now()),
      });
      if (isSeries) {
        params.set('s', String(s ?? season));
        params.set('e', String(e ?? episode));
      }
      if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 0) {
        params.set('t', String(lastKnownTimeRef.current));
      }
      return `/api/saimo-proxy-iframe?${params}`;
    };
    const saimoHlsEntry = {
      key: 'srv_saimo_hls', label: 'Saimo Play HD', name: 'Saimo Play', badge: 'Auto-qualidade • Multi-áudio',
      buildUrl: (id: string, s?: number, e?: number) => saimoBuildUrl(id, s, e, 'hls'),
      isMatch: (u: string) => u.includes('/api/saimo-proxy-iframe') && /prefer=hls/.test(u),
    };
    const saimoMp4Entry = {
      key: 'srv_saimo_mp4', label: 'Saimo Turbo', name: 'Saimo MP4', badge: 'Início rápido • MP4',
      buildUrl: (id: string, s?: number, e?: number) => saimoBuildUrl(id, s, e, 'mp4'),
      isMatch: (u: string) => u.includes('/api/saimo-proxy-iframe') && /prefer=mp4/.test(u),
    };
    const navConn = (typeof navigator !== 'undefined' && (navigator as any).connection) || null;
    const saimoStrongNet = !!navConn && navConn.saveData !== true &&
      String(navConn.effectiveType || '') === '4g' &&
      (typeof navConn.downlink !== 'number' || navConn.downlink >= 5);
    if (saimoStrongNet) {
      list.unshift(saimoHlsEntry);
      list.unshift(saimoMp4Entry);
    } else {
      list.unshift(saimoMp4Entry);
      list.unshift(saimoHlsEntry);
    }

    list.unshift({
      key: 'srv_byse', label: 'BYSE HD', name: 'BYSE', badge: 'HLS • Player integrado',
      buildUrl: (id: string, s?: number, e?: number) => {
        const identity = new URLSearchParams({id:String(effectiveMovieId || tmdbId || id),name:title?.split(/\s*-\s*(?:T\d|Temporada)/i)[0].trim()||''});
        if(isSeries){identity.set('s',String(s??season));identity.set('e',String(e??episode));}
        if((s===undefined||s===season)&&(e===undefined||e===episode)&&lastKnownTimeRef.current>0)identity.set('t',String(lastKnownTimeRef.current));
        return '/api/byse-proxy-iframe?'+identity;
      },
      isMatch: (url: string) => url.includes('/api/byse-'),
    });

    // ── AnimesDigital: anime FHD via HLS direto da CDN ──
    // Catálogo focado em anime (~19k itens): legendado FHD (hardsub PT) e
    // dublado. O health-probe (/api/anidigital-lookup) só libera o botão
    // quando a busca por nome acha o título — para conteúdo não-anime o
    // servidor nunca fica disponível (state: unavailable no startup).
    // Posição: logo após o BYSE; a skin Netflix cobre 100% (wrapper com
    // protocolo WATCHPLAY próprio — ADR-0004).
    const anidigitalName = title?.split(/\s*-\s*(?:T\d|Temporada)/i)[0].trim() || '';
    if (anidigitalName.length >= 2 && isAnimeMedia) {
      list.splice(1, 0, {
        key: 'srv_anidigital',
        label: 'Anime Digital',
        name: 'AnimesDigital',
        badge: 'Anime FHD • Legendado/Dublado',
        buildUrl: (id: string, s?: number, e?: number) => {
          const params = new URLSearchParams({
            name: anidigitalName,
            type: isSeries ? 'tv' : 'movie',
            // Prioridade PT-BR (AGENTS.md): pede dub; o resolver cai pra leg
            // se o dub não estiver no catálogo SQLite.
            audio: 'dub',
            cb: String(Date.now()),
          });
          // tmdb_id ativa o lookup SQLite-first (instantâneo) no resolver;
          // sem ele, cai pro live search em /func/listanime.
          const tid = Number(id);
          if (Number.isFinite(tid) && tid > 0) params.set('tmdb_id', String(tid));
          if (isSeries) {
            params.set('s', String(s ?? season));
            params.set('e', String(e ?? episode));
          }
          if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 0) {
            params.set('t', String(lastKnownTimeRef.current));
          }
          return '/api/anidigital-proxy-iframe?' + params;
        },
        isMatch: (u: string) => u.includes('/api/anidigital-proxy-iframe'),
      });
    }

    // ── VidMoly HD (FilmeFlix): HLS direto da CDN (CORS *, zero banda na VPS) ──
    const vidmolyTitle = title?.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() || '';
    if (vidmolyTitle.length >= 2 && !isAnimeMedia) {
      list.push({
        key: 'srv_vidmoly',
        label: 'VidMoly HD',
        name: 'VidMoly',
        badge: 'VidMoly HD • Áudio Dublado PT-BR • Sem Anúncios',
        buildUrl: (id: string, s?: number, e?: number) => {
          const epS = s ?? season ?? 1;
          const epE = e ?? episode ?? 1;
          const params = new URLSearchParams({
            id: String(effectiveMovieId || tmdbId || id),
            type: isSeries ? 'tv' : 'movie',
            name: vidmolyTitle,
            cb: String(Date.now()),
          });
          if (isSeries) {
            params.set('s', String(epS));
            params.set('e', String(epE));
          }
          if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 2) {
            params.set('t', String(Math.floor(lastKnownTimeRef.current)));
          }
          return `/api/filmeflix-proxy-iframe?${params}`;
        },
        isMatch: (u: string) => u.includes('/api/filmeflix-proxy-iframe'),
      });
    }

    // ── Streamberry: Vidara HD & Lulu HD (HLS 1080p Dublado PT-BR • Skin Netflix • Sem Anúncios) ──
    if (vidmolyTitle.length >= 2 && !isAnimeMedia) {
      const makeStreamberryBuilder = (provider: 'vidara' | 'lulu') => (id: string, s?: number, e?: number) => {
        const epS = s ?? season ?? 1;
        const epE = e ?? episode ?? 1;
        const params = new URLSearchParams({
          provider,
          id: String(effectiveMovieId || tmdbId || id),
          type: isSeries ? 'tv' : 'movie',
          name: vidmolyTitle,
          cb: String(Date.now()),
        });
        if (isSeries) {
          params.set('s', String(epS));
          params.set('e', String(epE));
        }
        if ((s === undefined || s === season) && (e === undefined || e === episode) && lastKnownTimeRef.current > 2) {
          params.set('t', String(Math.floor(lastKnownTimeRef.current)));
        }
        return `/api/streamberry-proxy-iframe?${params}`;
      };
      list.push(
        {
          key: 'srv_vidara',
          label: 'Vidara HD',
          name: 'Vidara',
          badge: 'Vidara 1080p • Áudio Dublado PT-BR • Sem Anúncios',
          buildUrl: makeStreamberryBuilder('vidara'),
          isMatch: (u: string) => u.includes('/api/streamberry-proxy-iframe') && u.includes('provider=vidara'),
        },
        {
          key: 'srv_lulu',
          label: 'Lulu HD',
          name: 'Lulu',
          badge: 'Lulu 1080p • Áudio Dublado PT-BR • Sem Anúncios',
          buildUrl: makeStreamberryBuilder('lulu'),
          isMatch: (u: string) => u.includes('/api/streamberry-proxy-iframe') && u.includes('provider=lulu'),
        }
      );
    }

    if (!nixplayAvailable) {
      list = list.filter(s => s.key !== "srv_nixplay");
    }

    // Aplica blocks dinâmicos vindos do painel admin (Firestore/painel via /api/server-blocks)
    // O admin pode bloquear qualquer server_key pra esse tmdbId (ex: srv_watchplay pra F1).
    if (blockedServerKeys.size > 0) {
      list = list.filter(s => !isBlockedByAdmin(s.key, blockedServerKeys));
    }

    // Aplica a lista negra permanente (hardcoded em src/data/serverBlacklist.ts)
    list = list.filter(s => !isServerBlacklisted(s.key));

    return list;
  }, [isSeries, isAnimeMedia, imdbId, defaultUrl, mixdropFileId, streamtapeFileId, tmdbId, resolvedId, season, episode, nixplayAvailable, nixplaySeriesId, blockedServerKeys, effectiveMovieId, title, buildMixdropFallbackUrl, buildBalancedMixdropUrl]);
  const healthContentId = String(effectiveMovieId || tmdbId || resolvedId || '');
  const healthIdentity = `${isSeries ? 'tv' : 'movie'}:${healthContentId}:${isSeries ? `${season}:${episode}` : ''}`;
  const healthIdentityRef = useRef(healthIdentity);
  healthIdentityRef.current = healthIdentity;
  // Ref para leitura da lista de servidores sem forçar re-execução de effects
  const serversRef = useRef(servers);
  serversRef.current = servers;

  const prepareStartup = async (targetSeason:number,targetEpisode:number,epoch:number,preferred?:string,keys?:string[],refresh=false,userPreferred=false):Promise<string|null|undefined> => {
    startupControllerRef.current?.abort();const controller=new AbortController();startupControllerRef.current=controller;
    const id=String(effectiveMovieId||tmdbId||resolvedId),type=isSeries?'tv':'movie';
    const identity=`${type}:${id}:${type==='tv'?`${targetSeason}:${targetEpisode}`:''}`;
    const cleanName = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '';
    const result=await preparePlaybackStartup({id,type,season:targetSeason,episode:targetEpisode,keys:keys||serversRef.current.map(s=>s.key),preferred,userPreferred,name:cleanName,nixId:nixplaySeriesId?String(nixplaySeriesId):undefined,refresh},controller.signal,health=>{
      if(epoch!==serverSelectionEpochRef.current||controller.signal.aborted)return;
      healthRef.current={identity,servers:health};setServerHealth({identity,servers:health});
      const plan=startupPlanRef.current;
      if(plan?.identity===identity){const url=health.srv_byse?.iframeUrl;if(url?.startsWith('/api/byse-proxy-iframe?'))plan.urls.srv_byse=url;}
    });
    if(epoch!==serverSelectionEpochRef.current||controller.signal.aborted)return null;
    if(!result.selected){
      const remaining=(keys||serversRef.current.map(s=>s.key)).filter(key=>!result.candidates.includes(key));
      if(!refresh&&remaining.length){startupExpandedRef.current=true;return prepareStartup(targetSeason,targetEpisode,epoch,undefined,remaining,true);}
      setActiveIframeUrl(null);setIsLoading(false);setError('Nenhuma fonte respondeu disponível para este conteúdo. Tente novamente.');return null;
    }
    startupPlanRef.current={identity,candidates:result.candidates,urls:result.urls,hints:result.hints};
    // Se BYSE está listado mas frio (warm=false) e abrimos outro servidor rápido sem esperar 10.5s,
    // aquece o BYSE silenciosamente em background para troca instantânea ou reabertura.
    if (result.selected !== 'srv_byse' && result.hints?.srv_byse?.listed && !result.hints?.srv_byse?.warm && !isAnimeMedia && Number(id) > 0) {
      triggerBysePrewarm({
        id: Number(id),
        type,
        season: type === 'tv' ? targetSeason : undefined,
        episode: type === 'tv' ? targetEpisode : undefined,
        name: cleanName,
      });
    }
    return result.selected;
  };

  // Pré-aquecimento silencioso do PRÓXIMO episódio no BYSE enquanto o usuário assiste uma série:
  // ao avançar (ex.: E7 -> E8), o BYSE já chega warm=true (<1s) sem nunca travar na tela preta.
  const prewarmedNextEpKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isOpen || !isSeries || isAnimeMedia || error || !activeIframeUrl) return;
    const targetId = Number(effectiveMovieId || tmdbId || resolvedId);
    if (!Number.isInteger(targetId) || targetId < 1) return;
    if (totalSeasonEpisodes <= 0 || episode >= totalSeasonEpisodes) return;
    // Próximo DISPONÍVEL (temporada com buraco: E3 -> E5, não o E4 ausente)
    const nextEp = nextAvailableEpisodeNumber(episodeNumbers, episode) ?? episode + 1;
    const nextKey = `${targetId}:${season}:${nextEp}`;
    if (prewarmedNextEpKeyRef.current === nextKey) return;
    const cleanName = title ? title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() : '';
    const timer = setTimeout(() => {
      if (error || !isOpen) return;
      prewarmedNextEpKeyRef.current = nextKey;
      triggerBysePrewarm({
        id: targetId,
        type: 'tv',
        season,
        episode: nextEp,
        name: cleanName,
      });
    }, 8000);
    return () => clearTimeout(timer);
  }, [isOpen, isSeries, isAnimeMedia, error, activeIframeUrl, effectiveMovieId, tmdbId, resolvedId, season, episode, totalSeasonEpisodes, episodeNumbers, title]);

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
      console.log(`[MixDrop] Recarregando iframe com fileId HD: ${mixdropFileId}`);
      transitionEpochRef.current = Date.now();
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
    const selectionEpoch = ++serverSelectionEpochRef.current;
    startupControllerRef.current?.abort();
    if(!automatic){
      startupPlanRef.current=null;
      fallbackAttemptsRef.current.clear();
      const persistableKey = normalizeVisibleServerKey(serverKey, servers);
      if (isSeries && tmdbId && persistableKey) {
        try {
          localStorage.setItem(`preferred_server_${tmdbId}`, persistableKey);
        } catch {}
      }
    }
    if (serverKey === 'srv_mixdrop') mixdropRoutingRef.current.reset(mixdropRoutingIdentity);
    hasSeekedInitialTimeRef.current = false; // Permite resumir do momento do erro
    setSelectedServerKey(serverKey);
    const srv = servers.find(s => s.key === serverKey);
    if (!srv) return;
    transitionEpochRef.current = Date.now();
    setIsLoading(true);
    setActiveIframeUrl(null); // Dispose previous frame before asynchronous lookup.
    // Para o MixDrop liberamos a skin imediatamente; para outros servidores aguardamos evento do stream real
    setPlayerSkinReady(serverKey === "srv_mixdrop" || serverKey === "srv_streamtape" || serverKey === "srv_byse" || serverKey === "srv_vidsrc" || serverKey === "srv_vidmoly" || serverKey === "srv_vidara" || serverKey === "srv_lulu" || isSaimoServerKey(serverKey) || isAnidigitalServerKey(serverKey));
    healthPlaybackStartedRef.current = false;
    playbackConfirmedRef.current = false;
    metadataStartedRef.current = false;
    setIframeVisible(false);
    setError(null);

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
    } else if (automatic && lastKnownTimeRef.current > 0) {
      // Preserva posição ao trocar servidor automaticamente (fallback)
      newUrl = withResumeTimeParam(newUrl, lastKnownTimeRef.current);
    }
    setUrlInput(newUrl);
    setActiveIframeUrl(resolveStreamIframeUrl(newUrl));
    setExtractedSource(newUrl);
    // NÃO definimos setIsLoading(false) aqui. 
    // Para servidores com skin (VIP, Watchplay, Mixdrop), o spinner só some quando houver confirmação real (WATCHPLAY_STATUS).
    // Para outros servidores, o onLoad do iframe vai limpar o isLoading.
  }, [servers, isSeries, resolvedId, season, episode, tmdbId, lookupMixdropFileId, buildMixdropFallbackUrl, buildBalancedMixdropUrl, mixdropRoutingIdentity]);

  // Fallback silencioso automático: comuta para o próximo player sem intervenção ou botões na tela
  const fallbackAttemptsRef = useRef<Set<string>>(new Set());
  const retrySameServerRef = useRef<boolean>(false);
  const forceRetrySameServerRef = useRef<boolean>(false);
  const hasPlayedRef = useRef<boolean>(false);
  const pausedAtRef = useRef<number | null>(null);

  const handleSilentFallback = useCallback(async () => {
    const plan=startupPlanRef.current;
    if(plan&&plan.identity===healthIdentityRef.current&&!healthPlaybackStartedRef.current&&!playbackConfirmedRef.current) {
      if(fallbackAttemptsRef.current.has(selectedServerKey))return;
      fallbackAttemptsRef.current.add(selectedServerKey);
      const health=healthRef.current.identity===plan.identity?healthRef.current.servers:{};
      const nextKey=nextStartupKey(plan.candidates.filter(key=>servers.some(s=>s.key===key)),fallbackAttemptsRef.current,health,plan.hints);
      const next=servers.find(s=>s.key===nextKey);
      if(next){void handleServerSwitch(next.key,true);return;}
      if(!startupExpandedRef.current){
        startupExpandedRef.current=true;
        const remaining=servers.filter(s=>!fallbackAttemptsRef.current.has(s.key)).map(s=>s.key);
        const epoch=serverSelectionEpochRef.current;
        try{
          const recovered=remaining.length?await prepareStartup(season,episode,epoch,undefined,remaining,true):null;
          if(epoch!==serverSelectionEpochRef.current)return;
          if(recovered){void handleServerSwitch(recovered,true);return;}
        }catch{if(epoch!==serverSelectionEpochRef.current)return;}
      }
      setActiveIframeUrl(null);setIsLoading(false);setError('Não foi possível iniciar nas fontes disponíveis. Tente novamente.');return;
    }

    // The iframe reports its actual selected file; do not infer it from the
    // catalogue's old preference after adaptive routing selected another copy.
    if (selectedServerKey === 'srv_mixdrop' && !forceRetrySameServerRef.current && (effectiveMovieId || tmdbId)) {
      const selectionEpoch = serverSelectionEpochRef.current;
      const next = await mixdropRoutingRef.current.next({ id: (effectiveMovieId || tmdbId)!,
        season: isSeries ? season : undefined, episode: isSeries ? episode : undefined,
        name: title?.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim() });
      if (selectionEpoch !== serverSelectionEpochRef.current || next.kind === 'cancelled' || next.kind === 'busy') return;
      if (next.kind === 'selected') {
        const url = buildBalancedMixdropUrl(next.fileId, season, episode, next.exclude);
        if (url) {
          hasSeekedInitialTimeRef.current = false; transitionEpochRef.current = Date.now();
          playbackConfirmedRef.current = false;
          healthPlaybackStartedRef.current = false;
          setIframeVisible(false);
          setIsLoading(true); setError(null); setActiveIframeUrl(url); setUrlInput(url); setExtractedSource(url);
          return;
        }
      }
      retrySameServerRef.current = true; forceRetrySameServerRef.current = false;
    }

    // 2. Retry do mesmo servidor em caso de timeout de token (pausa longa)
    const health = healthRef.current.identity === healthIdentityRef.current ? healthRef.current.servers : {};
    if (playbackHealthState(health, selectedServerKey) !== "unavailable" && ((!retrySameServerRef.current && lastKnownTimeRef.current > 2 && hasPlayedRef.current) || forceRetrySameServerRef.current)) {
      console.warn(`[VideoPlayerModal] Possível expiração de token pós-pausa. Recarregando ${selectedServerKey} de forma transparente...`);
      retrySameServerRef.current = true;
      forceRetrySameServerRef.current = false;
      hasSeekedInitialTimeRef.current = false;
      handleServerSwitch(selectedServerKey, true);
      return;
    }

    fallbackAttemptsRef.current.add(selectedServerKey);
    // Identifica próximo servidor ainda não tentado
    const nextKey = nextStartupKey(rankPlaybackServers<(typeof servers)[number]>(servers, health).map(s => s.key), fallbackAttemptsRef.current, health, startupPlanRef.current?.hints);
    const nextServer = servers.find(s => s.key === nextKey);
    if (nextServer) {
      console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) falhou ou demorou. Comutando silenciosamente para ${nextServer.name}...`);
      hasSeekedInitialTimeRef.current = false;
      handleServerSwitch(nextServer.key, true);
      return;
    }


    console.error("[VideoPlayerModal] Conteúdo indisponível nos servidores homologados.");
    setActiveIframeUrl(null);
    setPlayerSkinReady(false);
    setError("Este conteúdo ainda não está disponível nos servidores oficiais em versão Dublado PT-BR. Nossos servidores são atualizados constantemente.");
    setIsLoading(false);
  }, [servers, selectedServerKey, handleServerSwitch, effectiveMovieId, tmdbId, isSeries, season, episode, title, buildBalancedMixdropUrl]);

  const silentFallbackRef = useRef(handleSilentFallback);
  silentFallbackRef.current = handleSilentFallback;

  // Guarda reativa: se blockedServerKeys atualizar e o servidor ativo estiver bloqueado,
  // troca imediatamente para o primeiro servidor elegível válido.
  useEffect(() => {
    if (!isOpen || blockedServerKeys.size === 0) return;
    if (isBlockedByAdmin(selectedServerKey, blockedServerKeys)) {
      const nextValid = servers.find((s) => !isBlockedByAdmin(s.key, blockedServerKeys));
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

  // Watchdog inteligente de segurança: se o player demorar sem iniciar,
  // comuta automaticamente e silenciosamente para o próximo player disponível sem travar a experiência.
  // Tolerância: startupMediaLimit() por provedor/alternativa (BYSE frio solo
  // 45s, StreamTape/MixDrop solo 18s, com alternativa/preparado 12s).
  useEffect(() => {
    if (!activeIframeUrl || error) return;
    if (selectedServerKey === 'srv_consumet' || activeIframeUrl.includes('anime-stream')) return;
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
    const providerTimeout = selectedServerKey === "srv_byse" ? 14500 : selectedServerKey === "srv_streamtape" ? 11000 : (isWatchplay ? 10000 : (isMixdrop ? 11500 : 10500));
    const plan=startupPlanRef.current;
    const health=healthRef.current.identity===healthIdentityRef.current?healthRef.current.servers:{};
    const alternative=plan?.candidates.some(key=>key!==selectedServerKey&&!fallbackAttemptsRef.current.has(key)&&playbackHealthState(health,key)!=='unavailable')||false;
    const limit=startupMediaLimit(selectedServerKey,alternative,!!plan?.urls[selectedServerKey]);
    const timeoutDuration=plan&&plan.identity===healthIdentityRef.current&&!healthPlaybackStartedRef.current&&!playbackConfirmedRef.current
      ? startupClockRef.current.remaining(`${activeIframeUrl}:${transitionEpochRef.current}`,limit):providerTimeout;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (!(healthPlaybackStartedRef.current||playbackConfirmedRef.current) && !error) {
        // Se os metadados já carregaram (ex.: moov de 1–2 MB baixado, aguardando apenas o 1º GOP),
        // concede 1 extensão única de +6s em vez de matar um player vivo e funcional.
        if (metadataStartedRef.current) {
          console.info(`[VideoPlayerModal] Metadados já carregados (${selectedServerKey}) — aguardando +6s pelo primeiro quadro antes de trocar.`);
          graceTimer = setTimeout(() => {
            if (!(healthPlaybackStartedRef.current||playbackConfirmedRef.current) && !error) {
              console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) demorou mais de ${(timeoutDuration + 6000) / 1000}s sem iniciar. Tentando fallback automático.`);
              handleSilentFallback();
            }
          }, 6000);
          return;
        }
        console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) demorou mais de ${timeoutDuration / 1000}s sem iniciar. Tentando fallback automático.`);
        handleSilentFallback();
      }
    }, timeoutDuration);
    const fastMetaTimer = alternative && timeoutDuration > 10500 ? setTimeout(() => {
      if (!metadataStartedRef.current && !(healthPlaybackStartedRef.current||playbackConfirmedRef.current) && !error) {
        console.warn(`[VideoPlayerModal] Player atual (${selectedServerKey}) sem metadados após 10.5s. Acionando fallback rápido.`);
        handleSilentFallback();
      }
    }, 10500) : undefined;
    return () => {
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (fastMetaTimer) clearTimeout(fastMetaTimer);
    };
  }, [activeIframeUrl, selectedServerKey, error, isAnimeMedia, handleSilentFallback]);

  // Um novo iframe commitado começa limpo: sincroniza a URL commitada (usada
  // para aceitar erros do frame NOVO mesmo dentro da janela de transição) e
  // limpa o sinal de morte — o frame anterior moribundo não contamina o novo.
  useEffect(() => {
    activeIframeUrlRef.current = activeIframeUrl;
    frameFatalRef.current = false;
  }, [activeIframeUrl]);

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
      if (!skinSupported || playbackConfirmedRef.current || healthPlaybackStartedRef.current) {
        setIsLoading(false);
        setIframeVisible(true);
      }
    }, 4500);
    return () => clearTimeout(loadingSafetyTimer);
  }, [activeIframeUrl, error, selectedServerKey]);

  // Ao abrir o modal ou mudar mídia: prioriza o Player 1 (WatchPlayer) com skin Netflix
  useEffect(() => {
    if (isOpen) {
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
    metadataStartedRef.current = false; // Reset de reprodução real
      setIframeVisible(false); // Oculta iframe até rodar
      // fallbackAttemptsRef não é mais limpo aqui cegamente. Limpamos quando volta a conexão ou toca com sucesso
      retrySameServerRef.current = false;
      forceRetrySameServerRef.current = false;
      hasPlayedRef.current = false;
      pausedAtRef.current = null;
      hasSeekedInitialTimeRef.current = false;
      lastKnownTimeRef.current = initialTime || 0;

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
          setSelectedServerKey("srv_mixdrop");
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
        if (isSeries && tmdbId) {
          try {
            prefServer = normalizeVisibleServerKey(
              localStorage.getItem(`preferred_server_${tmdbId}`),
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
        if (!startupPlanRef.current && targetServerKey === "srv_streamtape" && tmdbId) await waitForPlayerLookup(lookupMixdropFileId(targetSeason, targetEpisode));

        if (!isSeries && isMixdropTarget && !isBlockedByAdmin("srv_mixdrop", activeBlockedKeys) && defaultUrl && (defaultUrl.includes("mixdrop.") || defaultUrl.includes("mxdrop."))) {
          targetServerKey = "srv_mixdrop"; targetUrl = defaultUrl;
        } else {
          let resolvedTargetUrl = "";
          if (targetServerKey === "srv_mixdrop" && !startupPlanRef.current) {
            const fid = await lookupMixdropFileId(targetSeason, targetEpisode);
            if (fid) {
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
        }
        if (targetServerKey === 'srv_mixdrop' && (effectiveMovieId || tmdbId)) targetUrl = buildBalancedMixdropUrl(undefined, targetSeason, targetEpisode) || targetUrl;
        if (initialSelectionEpoch !== serverSelectionEpochRef.current) return;
        setSelectedServerKey(targetServerKey);
        setIsLoading(true);
        setIframeVisible(false);
        playbackConfirmedRef.current = false;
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
      return `/api/watchplayer-stream?url=${encodeURIComponent(url)}`;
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
    const currentIframeOrigin = iframeRef.current?.src
      ? new URL(iframeRef.current.src, window.location.origin).origin
      : null;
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
      const isStatusMessage = msgType === "WATCHPLAY_STATUS" ||
        msgType === "PLAYER_STATUS" ||
        msgType === "status" ||
        msgType === "timeupdate" ||
        msgType === "PLAYER_EVENT";

      if (isStatusMessage) {
        const data = (msgType === "PLAYER_EVENT" && event.data.data) ? event.data.data : (event.data.data || event.data);
        const incomingTime = typeof data.currentTime === "number" ? data.currentTime : 0;

        // Se acabamos de trocar de episódio/temporada, descarta mensagens residuais
        // do vídeo anterior que ainda estavam na fila com posição adiantada (> 4s)
        const isRecentTransition = Date.now() - transitionEpochRef.current < 1500;
        if (isRecentTransition && incomingTime > 4) {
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
          if (!pausedAtRef.current) pausedAtRef.current = Date.now();
        } else if (isPaused === false) {
          hasPlayedRef.current = true;
          pausedAtRef.current = null;
        }

        if (typeof data.duration === "number" && data.duration > 0) {
          lastKnownDurationRef.current = data.duration;
        }
        const resumeTargetBeforeUpdate = lastKnownTimeRef.current;
        // Status esparso, 2x e resume longo também provam reprodução; os
        // guards de transição/epoch acima já descartaram status stale.
        if (isPlaybackStartedStatus({
          incomingTime,
          lastKnownTime: lastKnownTimeRef.current,
          isPaused,
          duration: typeof data.duration === "number" ? data.duration : undefined,
          readyState: typeof data.readyState === "number" ? data.readyState : undefined,
        })) {
          healthPlaybackStartedRef.current = true;
        }
        // 4. Atualiza a memória de tempo (deve ser DEPOIS do diff)
        // Evita sobrescrever a posição salva do "Continue Assistindo" com 0.x antes do primeiro seek
        if (incomingTime > 0 && (hasSeekedInitialTimeRef.current || resumeTargetBeforeUpdate <= 2 || incomingTime >= resumeTargetBeforeUpdate - 5)) {
          lastKnownTimeRef.current = incomingTime;
        }

        if (data.duration > 0 && !metadataStartedRef.current) {
          metadataStartedRef.current = true;
          const target = data.duration > 10 && resumeTargetBeforeUpdate >= data.duration - 5 ? 0 : resumeTargetBeforeUpdate;
          // Ref, não a closure: o handler não recria quando activeIframeUrl
          // muda, e a URL stale causava SEEK duplicado ou resume suprimido.
          const urlAlreadyCarriesTime = isSkinSupportedServerKey(selectedServerKey) && /[?&]t=[1-9]/.test(activeIframeUrlRef.current || "");
          if (target > 2 && !hasSeekedInitialTimeRef.current) {
            hasSeekedInitialTimeRef.current = true;
            if (isOfflineMediaRef.current) {
              window.postMessage({ type: "SEEK_ABSOLUTE", time: target }, "*");
            } else if (!urlAlreadyCarriesTime) {
              iframeRef.current?.contentWindow?.postMessage({ type: "SEEK", targetTime: target }, "*");
              iframeRef.current?.contentWindow?.postMessage({ type: "SEEK_ABSOLUTE", time: target }, "*");
            }
          } else if (resumeTargetBeforeUpdate > 2 && target === 0) {
            hasSeekedInitialTimeRef.current = true;
            lastKnownTimeRef.current = 0;
          }
          if (isOfflineMediaRef.current) {
            window.postMessage({ type: "PLAY" }, "*");
          } else if (isPaused !== false) {
            iframeRef.current?.contentWindow?.postMessage({ type: "PLAY" }, "*");
          }
        }

        if (!playbackConfirmedRef.current) {
          const isPlaying =
            healthPlaybackStartedRef.current ||
            (isPaused === false && typeof data.currentTime === "number" && data.currentTime > 0.1) ||
            (isPaused === false && typeof data.readyState === "number" && data.readyState >= 3) ||
            (typeof data.currentTime === "number" && data.currentTime > 1);

          if (isPlaying) {
            // Se for transição recente (< 800ms), aguarda estabilização do novo frame
            if (isRecentTransition && Date.now() - transitionEpochRef.current < 800) {
              return;
            }

            playbackConfirmedRef.current = true;
            setPlayerSkinReady(true);
            setIsLoading(false);
            setIframeVisible(true);
            retrySameServerRef.current = false;
            const wasFallback = fallbackAttemptsRef.current.size > 0;
            // Keep exhausted sources for this content session. A short-lived
            // play signal must not reopen the failed fallback chain.

            const persistableServerKey = normalizeVisibleServerKey(selectedServerKey, serversRef.current);
            if (isSeries && tmdbId && !wasFallback && persistableServerKey) {
              try {
                localStorage.setItem(`preferred_server_${tmdbId}`, persistableServerKey);
              } catch (e) { }
            }

            // Salto automático para o segundo exato salvo se aberto via "Continuar Assistindo"
            if (lastKnownTimeRef.current && lastKnownTimeRef.current > 2 && !hasSeekedInitialTimeRef.current) {
              hasSeekedInitialTimeRef.current = true;
              const urlAlreadyCarriesTime = isSkinSupportedServerKey(selectedServerKey) && /[?&]t=[1-9]/.test(activeIframeUrlRef.current || "");
              try {
                if (isOfflineMediaRef.current) {
                  window.postMessage({ type: "SEEK_ABSOLUTE", time: lastKnownTimeRef.current }, "*");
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
          ((typeof data.currentTime === "number" && data.currentTime > 0.1 && isPaused === false) ||
            (typeof data.readyState === "number" && data.readyState >= 3 && isPaused === false) ||
            playbackConfirmedRef.current)
        ) {
          setIframeVisible(true);
        }
      }

      const isEnded = event.data.type === "WATCHPLAY_VIDEO_ENDED" ||
        (event.data.type === "PLAYER_EVENT" && event.data.data?.event === "ended");

      if (isEnded) {
        // Ao encerrar o vídeo, apenas marca o episódio atual como assistido e mantém a tela aguardando o clique do usuário
        if (isSeries && resolvedId) {
          markEpisodeWatched(resolvedId, season, episode, true);
          console.log(`[Player Video Ended] Episódio ${episode} finalizado. Marcado como assistido. Aguardando ação do usuário.`);
        }
      } else if (event.data.type === "WATCHPLAY_INTRO_ACTIVE") {
        setIsIntroActive(!!event.data.active);
      } else if (event.data.type === "WATCHPLAY_INTRO_SKIPPED") {
        const sec = event.data.seconds || skipDurationSeconds;
        setSkipNotice(`Abertura pulada (+${sec}s)`);
        setIsIntroActive(false);
        setTimeout(() => {
          setSkipNotice(null);
        }, 3200);
      } else if (
        event.data.type === "WATCHPLAY_UNAVAILABLE" ||
        event.data.type === "WATCHPLAY_ERROR" ||
        event.data.type === "PLAYER_ERROR" ||
        event.data.type === "VIP_UNAVAILABLE" ||
        event.data.type === "STREAM_DISCONNECTED"
      ) {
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
        }

        if (fallbackAttemptsRef.current.has(selectedServerKey)) {
          // Beco sem saída silencioso vira tela de erro com retry: sem
          // isso, nada acontecia — sem fallback e sem mensagem.
          setActiveIframeUrl(null);
          setIsLoading(false);
          setError('Não foi possível iniciar nas fontes disponíveis. Tente novamente.');
          return;
        }
        console.warn(`[VideoPlayerModal] Servidor informou erro/indisponibilidade (${event.data.reason || event.data.type}). Acionando fallback automático para próximo servidor homologado...`);
        silentFallbackRef.current();
      }
    };

    window.addEventListener("message", handlePlayerWindowMessages);
    return () => window.removeEventListener("message", handlePlayerWindowMessages);
  }, [isSeries, episode, season, resolvedId, skipDurationSeconds, selectedServerKey]);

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

  useEffect(() => {
    if (!isOfflineMediaUrl) {
      isOfflineMediaRef.current = false;
      return;
    }
    isOfflineMediaRef.current = true;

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
            video.play().catch(() => {});
            break;
          case "PAUSE":
            video.pause();
            break;
          case "TOGGLE_PLAY":
            if (video.paused) {
              video.play().catch(() => {});
            } else {
              video.pause();
            }
            break;
          case "SEEK":
          case "SEEK_ABSOLUTE":
          case "SEEK_RELATIVE": {
            let t = typeof cmd.time === "number" ? cmd.time : cmd.targetTime;
            if (typeof t !== "number" && typeof cmd.seconds === "number") {
              t = video.currentTime + cmd.seconds;
            }
            if (typeof t === "number" && isFinite(t) && t >= 0) {
              video.currentTime = Math.min(t, (video.duration || 99999));
              sendLocalStatus();
            }
            break;
          }
          case "SKIP_INTRO": {
            const sec = typeof cmd.seconds === "number" ? cmd.seconds : 40;
            video.currentTime = Math.max(0, Math.min(video.currentTime + sec, (video.duration || 99999) - 5));
            sendLocalStatus();
            break;
          }
          case "SET_PLAYBACK_RATE": {
            if (typeof cmd.rate === "number" && cmd.rate > 0) {
              video.playbackRate = cmd.rate;
              sendLocalStatus();
            }
            break;
          }
          case "SET_VOLUME":
            if (typeof cmd.volume === "number") {
              video.volume = Math.min(1, Math.max(0, cmd.volume));
              if (cmd.volume > 0) video.muted = false;
            }
            break;
          case "SET_MUTED":
            video.muted = !!cmd.muted;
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
    const onErrorEv = () => dispatchLocal({ type: "WATCHPLAY_ERROR", reason: "local_video_error" });
    const onLoadedMetadataEv = () => sendLocalStatus();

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
    };
  }, [isOfflineMediaUrl, activeIframeUrl]);

  // Recuperação automática em caso de queda e retorno de conexão com a internet
  useEffect(() => {
    const handleOnline = () => {
      if (error) {
        console.log("[VideoPlayerModal] Conexão restaurada. Tentando reconectar servidor automaticamente...");
        fallbackAttemptsRef.current.clear();
    startupExpandedRef.current=false;
        setError(null);
        setIsLoading(true);
        const srv = servers[0];
        if (srv) {
          handleServerSwitch(srv.key);
        }
      }
    };

    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [error, servers, handleServerSwitch]);

  // Função para Pular Abertura (+75 segundos ou customizado)
  const handleSkipIntro = (customSeconds?: number) => {
    const sec = customSeconds || skipDurationSeconds;
    if (iframeRef.current?.contentWindow) {
      try {
        iframeRef.current.contentWindow.postMessage({ type: "SKIP_INTRO", seconds: sec }, "*");
        if (isExternalPlayer) {
          iframeRef.current.contentWindow.postMessage({ type: "SEEK_RELATIVE", seconds: sec }, "*");
        }
      } catch (e) { console.warn("Silenced error:", e); }
    }
    window.postMessage({ type: "SKIP_INTRO", seconds: sec }, "*");

    setLastSkippedSeconds(sec);
    setSkipNotice(`Abertura pulada (+${sec}s)`);
    setIsIntroActive(false);
    setTimeout(() => {
      setSkipNotice(null);
    }, 4000);
  };

  // Função para desfazer o salto caso tenha passado do ponto
  const handleUndoSkip = () => {
    const secToRewind = -(lastSkippedSeconds || skipDurationSeconds || 40);
    if (iframeRef.current?.contentWindow) {
      try {
        iframeRef.current.contentWindow.postMessage({ type: "SKIP_INTRO", seconds: secToRewind }, "*");
        if (isExternalPlayer) {
          iframeRef.current.contentWindow.postMessage({ type: "SEEK_RELATIVE", seconds: secToRewind }, "*");
        }
      } catch (e) { console.warn("Silenced error:", e); }
    }
    window.postMessage({ type: "SKIP_INTRO", seconds: secToRewind }, "*");
    setLastSkippedSeconds(null);
    setSkipNotice(`Retornado (${Math.abs(secToRewind)}s)`);
    setTimeout(() => {
      setSkipNotice(null);
    }, 3000);
  };

  // Alterar tempo padrão do salto de abertura
  const handleChangeSkipDuration = (newSec: number) => {
    setSkipDurationSeconds(newSec);
    try {
      localStorage.setItem("playinfinity_skip_duration", String(newSec));
    } catch (e) { console.warn("Silenced error:", e); }
    if (iframeRef.current?.contentWindow) {
      try {
        iframeRef.current.contentWindow.postMessage({
          type: "SET_SKIP_DURATION",
          seconds: newSec,
        }, "*");
      } catch (e) { console.warn("Silenced error:", e); }
    }
  };

  // Handler to switch episode
  const handleEpisodeChange = async (newEpisode: number) => {
    if (newEpisode < 1) return;
    const currentSeasonData = seasonData?.season_number === season ? seasonData : null;
    const hasConfirmedSeasonLimit = Boolean(
      currentSeasonData?.catalogEpisodes ||
      (currentSeasonData?.episodes && currentSeasonData.episodes.length > 0) ||
      (episodeAvailabilityInfo?.verifiedFromCatalog && episodeAvailabilityInfo.episodes?.length) ||
      seriesDetails?.seasons?.some(s => s.season_number === season && s.episode_count > 0)
    );
    if (
      isSeries &&
      hasConfirmedSeasonLimit &&
      totalSeasonEpisodes > 0 &&
      newEpisode > totalSeasonEpisodes &&
      !episodeNumbers.includes(newEpisode)
    ) {
      const nextSeason = availableSeasons.find(s => s > season);
      if (nextSeason) {
        return handleSeasonChange(nextSeason);
      }
      return;
    }
    if (isSeries && !hasConfirmedSeasonLimit && newEpisode > 1) {
      const numericId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null);
      if (numericId) {
        try {
          const freshSeason = await getSeasonDetails(numericId, season);
          const freshCount = freshSeason?.episodes?.length || freshSeason?.episode_count || 0;
          if (freshCount > 0 && newEpisode > freshCount) {
            const nextSeason = availableSeasons.find(s => s > season) || (season + 1);
            return handleSeasonChange(nextSeason);
          }
        } catch {}
      }
    }
    const selectionEpoch = ++serverSelectionEpochRef.current;
    // Marca como assistido só ao AVANÇAR já tendo visto ~90%+ (ended já
    // marca no handler próprio). Navegar/espiar/voltar não marca.
    if (isSeries && resolvedId && shouldMarkWatchedOnAdvance({
      advancing: newEpisode > episode,
      currentTime: lastKnownTimeRef.current,
      duration: lastKnownDurationRef.current,
    })) {
      markEpisodeWatched(resolvedId, season, episode, true);
    }
    // Pausa imediatamente o áudio do player anterior para evitar ruído residual
    try {
      iframeRef.current?.contentWindow?.postMessage({ type: "PAUSE" }, "*");
    } catch (e) { console.warn("Silenced error:", e); }

    transitionEpochRef.current = Date.now();
    setEpisode(newEpisode);
    setActiveIframeUrl(null);
    setIsLoading(true);
    setError(null);
    lastKnownTimeRef.current = 0;
    lastKnownDurationRef.current = 0;
    hasPlayedRef.current = false;
    pausedAtRef.current = null;
    retrySameServerRef.current = false;
    forceRetrySameServerRef.current = false;
    hasSeekedInitialTimeRef.current = false;
    setIsIntroActive(false);
    setPlayerSkinReady(false); // Reset overlay anti-flash ao trocar episódio
    healthPlaybackStartedRef.current = false;
    playbackConfirmedRef.current = false;
    metadataStartedRef.current = false;
    setIframeVisible(false);
    fallbackAttemptsRef.current.clear();
    startupExpandedRef.current=false;

    let targetKey=selectedServerKey;
    try{const chosen=await prepareStartup(season,newEpisode,selectionEpoch,selectedServerKey,undefined,false,true);if(!chosen)return;targetKey=chosen;}catch{if(selectionEpoch!==serverSelectionEpochRef.current)return;}
    if(selectionEpoch!==serverSelectionEpochRef.current)return;setSelectedServerKey(targetKey);
    // Resolve o fileId do novo episódio para alimentar o cache de todos os servidores
    let fid: string | null = null;
    if (tmdbId && !startupPlanRef.current) {
      if (targetKey === "srv_mixdrop") fid = await lookupMixdropFileId(season, newEpisode);
      else if (targetKey === "srv_streamtape") await waitForPlayerLookup(lookupMixdropFileId(season, newEpisode));
      else void lookupMixdropFileId(season, newEpisode);
    }

    const activeServer = servers.find(s => s.key === targetKey) || servers[0];
    let newUrl: string;
    if (targetKey === "srv_mixdrop" && tmdbId) {
      const targetFid = fid || mixdropFileIdsRef.current[`tv:${tmdbId}:${season}:${newEpisode}`];
      newUrl = targetFid
        ? buildBalancedMixdropUrl(targetFid, season, newEpisode) || buildMixdropFallbackUrl()
        : buildMixdropFallbackUrl();
    } else {
      newUrl = activeServer.buildUrl(resolvedId, season, newEpisode);
    }
    if (selectionEpoch !== serverSelectionEpochRef.current) return;
    if(startupPlanRef.current?.urls[targetKey])newUrl=startupPlanRef.current.urls[targetKey];
    setUrlInput(newUrl);
    setActiveIframeUrl(resolveStreamIframeUrl(newUrl));
    setExtractedSource(newUrl);
  };

  // Handler to switch season
  const handleSeasonChange = async (newSeason: number) => {
    const selectionEpoch = ++serverSelectionEpochRef.current;
    // Idem: só marca ao avançar de temporada com ~90%+ assistido.
    if (isSeries && resolvedId && shouldMarkWatchedOnAdvance({
      advancing: newSeason > season,
      currentTime: lastKnownTimeRef.current,
      duration: lastKnownDurationRef.current,
    })) {
      markEpisodeWatched(resolvedId, season, episode, true);
    }
    try {
      iframeRef.current?.contentWindow?.postMessage({ type: "PAUSE" }, "*");
    } catch (e) { console.warn("Silenced error:", e); }

    transitionEpochRef.current = Date.now();
    setSeason(newSeason);
    setEpisode(1);
    setActiveIframeUrl(null);
    setIsLoading(true);
    setError(null);
    lastKnownTimeRef.current = 0;
    lastKnownDurationRef.current = 0;
    hasPlayedRef.current = false;
    pausedAtRef.current = null;
    retrySameServerRef.current = false;
    forceRetrySameServerRef.current = false;
    hasSeekedInitialTimeRef.current = false;
    setIsIntroActive(false);
    setPlayerSkinReady(false);
    healthPlaybackStartedRef.current = false;
    playbackConfirmedRef.current = false;
    metadataStartedRef.current = false;
    setIframeVisible(false);
    fallbackAttemptsRef.current.clear();
    startupExpandedRef.current=false;

    let targetKey=selectedServerKey;
    try{const chosen=await prepareStartup(newSeason,1,selectionEpoch,selectedServerKey,undefined,false,true);if(!chosen)return;targetKey=chosen;}catch{if(selectionEpoch!==serverSelectionEpochRef.current)return;}
    if(selectionEpoch!==serverSelectionEpochRef.current)return;setSelectedServerKey(targetKey);
    if (!startupPlanRef.current && targetKey === "srv_streamtape" && tmdbId) await waitForPlayerLookup(lookupMixdropFileId(newSeason, 1));

    const activeServer = servers.find(s => s.key === targetKey) || servers[0];
    let newUrl: string;
    if (targetKey === "srv_mixdrop" && tmdbId && !startupPlanRef.current) {
      const fid = await lookupMixdropFileId(newSeason, 1);
      newUrl = fid
        ? buildBalancedMixdropUrl(fid, newSeason, 1) || buildMixdropFallbackUrl()
        : buildMixdropFallbackUrl();
    } else {
      newUrl = activeServer.buildUrl(resolvedId, newSeason, 1);
    }
    if (selectionEpoch !== serverSelectionEpochRef.current) return;
    if(startupPlanRef.current?.urls[targetKey])newUrl=startupPlanRef.current.urls[targetKey];
    setUrlInput(newUrl);
    setActiveIframeUrl(resolveStreamIframeUrl(newUrl));
    setExtractedSource(newUrl);
  };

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
      cleanUrl.startsWith("/api/filmeflix-proxy-iframe") ||
      cleanUrl.startsWith("/api/streamberry-proxy-iframe") ||
      cleanUrl.startsWith("/api/vidsrc-player") ||
      cleanUrl.startsWith("/api/vidsrc-stream") ||
      cleanUrl.includes("watchplay.shop") ||
      cleanUrl.includes("myembed.biz") ||
      cleanUrl.includes("playerflix.ink") ||
      cleanUrl.includes("mixdrop.") ||
      cleanUrl.includes("mxdrop.") ||
      cleanUrl.includes("streamtape") ||
      cleanUrl.startsWith("/api/native-player") ||
      cleanUrl.includes("nixplay.lat") ||
      cleanUrl.endsWith(".mp4")
    ) {
      setActiveIframeUrl(resolveStreamIframeUrl(cleanUrl));
      setExtractedSource(cleanUrl);
      if (!isSkinSupportedServerKey(selectedServerKey)) {
        setIsLoading(false);
      }
      return;
    }

    try {
      const res = await fetch(`/api/extract-player?url=${encodeURIComponent(cleanUrl)}`);
      const data = await res.json();
      if (extractEpoch !== serverSelectionEpochRef.current) return;

      if (data.success && data.playerUrl) {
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
    }
  };

  const copyUrl = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCloseModal = () => {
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
      PiP.setPlayingStatus({ isPlaying: false }).catch(() => { });
      StatusBar.show().catch(() => { });
      ScreenOrientation.unlock().catch(() => { });
    } else if (screen.orientation && typeof (screen.orientation as any).unlock === "function") {
      try {
        (screen.orientation as any).unlock();
      } catch (e) { console.warn("Silenced error:", e); }
    }
    setNativeFsPending(false);
    setIsWidescreen(false);
    setIsRotated(false);
    setIsMiniPlayer(false);
    setMiniPosition(null);
    setIsDragging(false);
    onClose();
  };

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
      setNativeFsPending(false);
      setIsWidescreen(false);
      setIsRotated(false);
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => { });
      }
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

  const handleFullScreen = () => {
    const isCurrentlyFull = isExpanded || !!document.fullscreenElement;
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
      const width = miniContainerRef.current?.offsetWidth || 340;
      const height = miniContainerRef.current?.offsetHeight || 220;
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

  // Atalhos de teclado para navegar pelos episódios sem sair da tela cheia
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      // Nunca sequestra atalhos do navegador/sistema (Ctrl+F, Cmd+S, Alt+...)
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Não intercepta se estiver digitando em campo de texto
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

      // S/N/F pertencem exclusivamente à NetflixPlayerSkin, que está sempre
      // montada com o modal aberto (inclusive offline/externo). Tratar aqui
      // também fazia S pular a abertura 2x, F alternar fullscreen 2x e N
      // disparar duas trocas de episódio. Aqui fica só o P (anterior), que a
      // skin não trata.
      if (e.key === "p" || e.key === "P") {
        if (isSeries && episode > 1) {
          e.preventDefault();
          handleEpisodeChange(episode - 1);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, isSeries, episode, season, resolvedId, skipDurationSeconds]);

  if (!isOpen) return null;

  const isSmartTV = typeof navigator !== 'undefined' && /Tizen|Web0S|WebOS|SmartTV|SMART-TV|Roku|AOSP|BRAVIA|Vizio|NetCast|TCL|BrowseHere|Android TV|GoogleTV|AppleTV|Vidaa|Hisense|Philips/i.test(navigator.userAgent);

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
            : `fixed inset-0 z-50 flex items-center justify-center animate-in fade-in duration-200 ${isExpanded
              ? "p-0 m-0 bg-black w-full h-full overflow-hidden"
              : `p-2 sm:p-4 md:p-6 bg-black/95 ${!isSmartTV ? "backdrop-blur-xl" : ""}`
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
        className={`relative bg-[#111111] overflow-hidden flex flex-col transition-all duration-300 ${isNativePiP
            ? "w-full h-full max-w-none max-h-none border-0 rounded-none bg-black p-0 m-0"
            : isMiniPlayer
              ? "w-[300px] xs:w-[340px] sm:w-[380px] rounded-2xl border border-neutral-700 shadow-2xl shadow-black/90"
              : isExpanded
                ? "w-full h-full max-w-none max-h-none border-0 rounded-none bg-black p-0 m-0"
                : "w-full max-w-5xl border border-neutral-800 rounded-2xl md:rounded-3xl shadow-[0_0_60px_rgba(0,0,0,0.9)] max-h-[96vh]"
          }`}
      >
        {/* Header do Mini-Player Flutuante (Arrastável) */}
        {isMiniPlayer && !isNativePiP && (
          <div
            onPointerDown={handleMiniHeaderPointerDown}
            onPointerMove={handleMiniHeaderPointerMove}
            onPointerUp={handleMiniHeaderPointerUp}
            onPointerCancel={handleMiniHeaderPointerUp}
            className={`flex items-center justify-between px-3 py-2 bg-[#161616] border-b border-neutral-800 text-xs select-none gap-2 touch-none ${isDragging ? "cursor-grabbing bg-[#1c1c1c]" : "cursor-grab hover:bg-[#1a1a1a]"
              } transition-colors`}
          >
            <div className="flex items-center gap-2 min-w-0 pointer-events-none">
              <div className="w-5 h-5 rounded-full bg-orange-600/20 text-orange-500 flex items-center justify-center shrink-0">
                <Play className="w-2.5 h-2.5 fill-current" />
              </div>
              <span className="text-white font-medium truncate text-xs">
                {title || "Reproduzindo..."}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => {
                  window.dispatchEvent(new CustomEvent("pipControlAction", { detail: { action: "toggle" } }));
                }}
                className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
                title={isMiniPlaybackPaused ? "Reproduzir" : "Pausar"}
              >
                {isMiniPlaybackPaused ? (
                  <Play className="w-3.5 h-3.5 fill-current" />
                ) : (
                  <Pause className="w-3.5 h-3.5 fill-current" />
                )}
              </button>
              <button
                onPointerDown={(e) => e.stopPropagation()}
                onClick={handleToggleMiniPlayer}
                className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
                title="Restaurar em Tela Cheia"
              >
                <Maximize2 className="w-3.5 h-3.5" />
              </button>
              <button
                onPointerDown={(e) => e.stopPropagation()}
                onClick={handleCloseModal}
                className="p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer"
                title="Fechar Vídeo"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Modal Header Padrão (apenas quando não expandido em tela cheia e nem mini player) */}
        {!isExpanded && !isMiniPlayer && !isNativePiP && (
          <div className="flex items-center justify-between px-3 sm:px-5 py-2.5 sm:py-3 border-b border-neutral-800/80 bg-[#161616] gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-full bg-orange-600/20 text-orange-500 border border-orange-500/30 flex items-center justify-center shrink-0">
                {isSeries ? <Tv className="w-4 h-4" /> : <Film className="w-4 h-4" />}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <h2 className="text-white font-bold text-sm sm:text-base leading-tight truncate max-w-[130px] xs:max-w-[200px] sm:max-w-xs md:max-w-md">
                    {title || "Reprodutor de Vídeo"}
                  </h2>
                  <span className="px-1.5 py-0.5 bg-orange-600/20 text-orange-400 border border-orange-500/30 rounded text-[9px] sm:text-[10px] font-bold uppercase tracking-wider hidden xs:inline">
                    {isSeries ? `T${season}:E${episode}` : "Filme"}
                  </span>
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              {/* Botão Fechar Modal */}
              <button
                onClick={handleCloseModal}
                className="p-1.5 sm:p-2 text-neutral-400 hover:text-white rounded-full bg-white/5 hover:bg-white/10 transition-colors cursor-pointer"
                title="Fechar (Esc)"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>
        )}

        {/* Series Controls: Season & Episode Quick Selector (apenas para séries e quando não expandido e nem mini player) */}
        {!isExpanded && !isMiniPlayer && !isNativePiP && isSeries && (
          <div className="px-4 sm:px-6 py-2.5 bg-gradient-to-r from-[#121214] via-[#161618] to-[#121214] border-b border-white/5 flex flex-wrap items-center justify-between gap-3 shadow-inner">

            {/* Bloco de Temporadas */}
            <div className="flex items-center gap-2.5 flex-wrap">
              <div className="flex items-center gap-1.5 text-xs font-bold text-neutral-300">
                <Layers className="w-3.5 h-3.5 text-orange-500" />
                <span>Temporada:</span>
              </div>

              <div onWheel={(e) => { if (e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY; }} className="flex items-center gap-1 bg-black/40 p-1 pb-2 rounded-xl border border-white/5 overflow-x-auto season-scrollbar max-w-full scroll-smooth">
                {availableSeasons.map((s) => {
                  const tmdbEpCount = seriesDetails?.seasons?.find(sn => sn.season_number === s)?.episode_count || 0;
                  const sCount = (s === season && totalSeasonEpisodes > 0)
                    ? totalSeasonEpisodes
                    : Math.max(knownSeasonCounts[s] || 0, tmdbEpCount || 0) || 8;
                  const seasonDone = isSeasonFullyWatched(resolvedId, s, sCount);
                  const isCurrent = season === s;
                  return (
                    <button
                      key={s}
                      onClick={() => handleSeasonChange(s)}
                      className={`relative px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1 shrink-0 ${isCurrent
                          ? "bg-gradient-to-r from-orange-600 to-amber-600 text-white shadow-md shadow-orange-600/30 font-extrabold"
                          : seasonDone
                            ? "bg-emerald-950/40 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-900/50"
                            : "text-neutral-400 hover:text-white hover:bg-white/5"
                        }`}
                      title={seasonDone ? `Temporada ${s} (Assistida)` : `Temporada ${s}`}
                    >
                      <span>T{s}</span>
                      {seasonDone && (
                        <Check className={`w-3 h-3 ${isCurrent ? "text-white" : "text-emerald-400"} stroke-[3]`} />
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Botão de Marcar Temporada Inteira como Vista */}
              {(() => {
                const isCurrentSeasonDone = isSeasonFullyWatched(resolvedId, season, totalSeasonEpisodes);
                const watchedCount = getSeasonWatchedCount(resolvedId, season, totalSeasonEpisodes);
                return (
                  <button
                    onClick={() => markSeasonWatched(resolvedId, season, totalSeasonEpisodes, !isCurrentSeasonDone)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all border cursor-pointer shrink-0 ${isCurrentSeasonDone
                        ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/25 shadow-[0_0_12px_rgba(16,185,129,0.15)]"
                        : "bg-white/5 text-neutral-300 border-white/10 hover:text-white hover:bg-white/10 hover:border-white/20"
                      }`}
                    title={
                      isCurrentSeasonDone
                        ? `Desmarcar Temporada ${season} inteira como assistida`
                        : `Marcar Temporada ${season} inteira como assistida (${watchedCount}/${totalSeasonEpisodes} vistos)`
                    }
                  >
                    <Check className={`w-3.5 h-3.5 ${isCurrentSeasonDone ? "text-emerald-400 stroke-[3]" : "text-neutral-400"}`} />
                    <span className="hidden sm:inline">
                      {isCurrentSeasonDone ? `T${season} Vista` : `Marcar T${season}`}
                    </span>
                    <span className="sm:hidden">
                      {isCurrentSeasonDone ? `T${season} ✓` : `Marcar T${season}`}
                    </span>
                    <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-bold ml-0.5 ${isCurrentSeasonDone ? "bg-emerald-500/20 text-emerald-300" : "bg-white/10 text-neutral-400"
                      }`}>
                      {watchedCount}/{totalSeasonEpisodes}
                    </span>
                  </button>
                );
              })()}
            </div>

            {/* Bloco de Episódios */}
            {isCheckingEpisodes ? (
              <div className="flex items-center gap-2 text-sm text-neutral-400 py-1.5 px-3 bg-white/5 rounded-xl border border-white/5">
                <Loader2 className="w-4 h-4 animate-spin text-orange-500" />
                <span>Verificando episódios...</span>
              </div>
            ) : episodeNumbers.length === 0 ? (
              <div className="flex items-center gap-2 text-sm text-red-400 py-1.5 px-3 bg-red-950/30 rounded-xl border border-red-500/20">
                <AlertCircle className="w-4 h-4" />
                <span>Temporada não disponível no momento.</span>
              </div>
            ) : (
              <div className="flex items-center gap-2 flex-wrap">
                <button
                  onClick={() => handleEpisodeChange(episode - 1)}
                  disabled={episode <= 1}
                  className="px-2.5 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-25 disabled:hover:bg-white/5 text-neutral-300 hover:text-white text-xs font-semibold flex items-center gap-1 border border-white/5 transition-all cursor-pointer active:scale-95"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Anterior</span>
                </button>

                <div onWheel={(e) => { if (e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY; }} className="flex items-center gap-1.5 overflow-x-auto season-scrollbar py-1 pb-2 px-0.5 max-w-[240px] sm:max-w-[400px] md:max-w-[500px] scroll-smooth">
                  {episodeNumbers.map((ep) => {
                    const watched = isEpisodeWatched(resolvedId, season, ep);
                    const isCurrent = episode === ep;
                    return (
                      <button
                        key={ep}
                        ref={isCurrent ? activeEpisodeBtnRef : null}
                        onClick={() => handleEpisodeChange(ep)}
                        title={watched ? `Episódio ${ep} (Assistido)` : `Episódio ${ep}`}
                        className={`relative w-8 h-8 rounded-xl text-xs font-bold transition-all cursor-pointer flex items-center justify-center shrink-0 ${isCurrent
                            ? "bg-gradient-to-tr from-orange-600 to-amber-500 text-white shadow-lg shadow-orange-600/30 scale-105 border border-orange-400/40"
                            : watched
                              ? "bg-emerald-950/40 text-emerald-200 border border-emerald-500/40 hover:bg-emerald-900/60 hover:border-emerald-400/60"
                              : "bg-[#1a1a1d] text-neutral-300 hover:text-white hover:bg-[#25252a] border border-white/5"
                          }`}
                      >
                        <span>{ep}</span>
                        {watched && (
                          <span
                            className={`absolute -top-1 -right-1 w-3.5 h-3.5 rounded-full flex items-center justify-center shadow-md ${isCurrent ? "bg-emerald-400 text-black" : "bg-emerald-500 text-white"
                              }`}
                          >
                            <Check className="w-2.5 h-2.5 stroke-[3]" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>

                <button
                  onClick={() => handleEpisodeChange(nextAvailableEpisodeNumber(episodeNumbers, episode) ?? episode + 1)}
                  disabled={episode >= totalSeasonEpisodes && !availableSeasons.some(s => s > season)}
                  className="px-2.5 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-25 disabled:hover:bg-white/5 text-neutral-300 hover:text-white text-xs font-semibold flex items-center gap-1 border border-white/5 transition-all cursor-pointer active:scale-95"
                >
                  <span className="hidden sm:inline">Próximo</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>

                {/* Botão de Toggle Manual do Episódio Atual */}
                <button
                  onClick={() => toggleEpisodeWatched(resolvedId, season, episode)}
                  className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition-all cursor-pointer backdrop-blur-sm active:scale-95 ${isEpisodeWatched(resolvedId, season, episode)
                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/25 shadow-[0_0_12px_rgba(16,185,129,0.15)]"
                      : "bg-white/5 text-neutral-300 border-white/10 hover:text-white hover:bg-white/10 hover:border-white/20"
                    }`}
                  title={isEpisodeWatched(resolvedId, season, episode) ? "Clique para desmarcar como assistido" : "Clique para marcar como assistido"}
                >
                  <Check className={`w-3.5 h-3.5 ${isEpisodeWatched(resolvedId, season, episode) ? "text-emerald-400 stroke-[3]" : "text-neutral-400"}`} />
                  <span className="hidden sm:inline">
                    {isEpisodeWatched(resolvedId, season, episode) ? "Episódio Visto" : "Marcar Visto"}
                  </span>
                  <span className="sm:hidden">
                    {isEpisodeWatched(resolvedId, season, episode) ? "Visto" : "Marcar"}
                  </span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Player Video Stage: Mantém tela cheia contínua sem interrupções entre episódios */}
        <div
          id="player-stage-container"
          onMouseMove={handleStageMouseMove}
          onMouseLeave={handleStageMouseLeave}
          className={`relative w-full bg-black flex items-center justify-center overflow-hidden group select-none ${isExpanded || isNativePiP ? "w-full h-full flex-1 fixed inset-0 z-[999999]" : "aspect-video"
            }`}
        >
          {/* Inner Viewport Rotacionável para modo Paisagem (Widescreen Deitado) no Celular */}
          <div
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
            {/* Notificação Flutuante de Avanço Automático */}
            {autoNextNotice && !isMiniPlayer && !isNativePiP && (
              <div className="absolute top-6 left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 bg-gradient-to-r from-orange-600 to-amber-600 text-white text-xs sm:text-sm font-bold rounded-full shadow-2xl backdrop-blur-md flex items-center gap-2.5 animate-in fade-in slide-in-from-top-4 duration-300 border border-white/25 pointer-events-none">
                <FastForward className="w-4 h-4 animate-pulse text-white" />
                <span>Episódio concluído! Reproduzindo Episódio {autoNextNotice.nextEp}...</span>
              </div>
            )}

            {/* Notificação Flutuante de Abertura Pulada */}
            {skipNotice && !isMiniPlayer && !isNativePiP && (
              <div className="absolute top-16 left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 bg-gradient-to-r from-orange-600 to-amber-600 text-white text-xs sm:text-sm font-bold rounded-full shadow-2xl backdrop-blur-md flex items-center gap-3 animate-in fade-in slide-in-from-top-4 duration-300 border border-white/25">
                <div className="flex items-center gap-2">
                  <SkipForward className="w-4 h-4 fill-current text-white" />
                  <span>{skipNotice}</span>
                </div>
                {lastSkippedSeconds && (
                  <button
                    onClick={handleUndoSkip}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-black/40 hover:bg-black/60 text-orange-200 text-xs font-semibold border border-white/20 transition-all active:scale-95 cursor-pointer ml-1"
                    title="Desfazer e retroceder vídeo"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>Desfazer</span>
                  </button>
                )}
              </div>
            )}

            {/* NetflixPlayerSkin movido para o final (z-40) */}

            {/* Overlay Anti-Flash e Carregamento Contínuo: cobre a transição inteira até a mídia estar realmente pronta */}
            {!error && (isLoading || (isSkinSupportedServerKey(selectedServerKey) ? (!playbackConfirmedRef.current || !iframeVisible) : (activeIframeUrl && !playerSkinReady))) && (
              <div
                className="absolute inset-0 bg-black z-50 flex flex-col items-center justify-center gap-3.5 select-none"
                style={{ transition: "opacity 0.3s ease" }}
              >
                <button
                  onClick={handleCloseModal}
                  className="absolute top-4 right-4 p-2 text-neutral-400 hover:text-white rounded-full bg-white/10 hover:bg-white/20 transition-colors cursor-pointer pointer-events-auto"
                  title="Fechar"
                >
                  <X className="w-5 h-5" />
                </button>
                <Loader2 className="w-9 h-9 text-orange-500 animate-spin" />
                <p className="text-sm font-semibold text-white tracking-wide">
                  {isSeries ? `Carregando Episódio ${episode}...` : `Carregando ${title || "Vídeo"}...`}
                </p>
              </div>
            )}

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
                  key={`blob-${activeIframeUrl}-${transitionEpochRef.current}`}
                  ref={localVideoRef}
                  src={activeIframeUrl}
                  autoPlay
                  playsInline
                  className="w-full h-full bg-black"
                  style={{
                    objectFit: "contain",
                    width: "100%",
                    height: "100%",
                  }}
                  onPlay={() => {
                    setPlayerSkinReady(true);
                    setIsLoading(false);
                    setIframeVisible(true);
                    playbackConfirmedRef.current = true;
                  }}
                  onError={(e: any) => {
                    console.error("[VideoPlayerModal] Erro no video offline (blob/file):", e);
                    setError("Não foi possível reproduzir o arquivo baixado. Pode estar corrompido.");
                    setIsLoading(false);
                  }}
                  onLoadedMetadata={(e) => {
                    setPlayerSkinReady(true);
                    const vid = e.currentTarget;
                    if (vid && vid.paused) {
                      const p = vid.play();
                      if (p && typeof p.catch === "function") {
                        p.catch(() => {
                          vid.muted = true;
                          vid.play().then(() => {
                            try {
                              window.dispatchEvent(new MessageEvent("message", { data: { type: "WATCHPLAY_AUTOPLAY_MUTED" }, origin: window.location.origin, source: window }));
                            } catch {}
                          }).catch(() => {
                            setIsLoading(false);
                            setIframeVisible(true);
                            playbackConfirmedRef.current = true;
                          });
                        });
                      }
                    }
                  }}
                />
              ) : (
                <iframe
                  key={`${activeIframeUrl}-${transitionEpochRef.current}`}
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
                    transition: "transform 0.3s ease, opacity 0.5s ease",
                  }}
                  fetchPriority="high"
                  allow="autoplay *; encrypted-media *; picture-in-picture *; fullscreen *; screen-wake-lock; accelerometer; gyroscope"
                  referrerPolicy="strict-origin-when-cross-origin"
                  onLoad={() => {
                    const skinSupported = isSkinSupportedServerKey(selectedServerKey);

                    if (skinSupported) {
                      setTimeout(() => setPlayerSkinReady(true), 500);
                      // Só libera o spinner e revela o iframe se a reprodução foi efetivamente confirmada
                      setTimeout(() => {
                        if (frameFatalRef.current) return;
                        if (playbackConfirmedRef.current || healthPlaybackStartedRef.current) {
                          setIsLoading(false);
                          setIframeVisible(true);
                        }
                      }, 4000);
                    } else {
                      setTimeout(() => setPlayerSkinReady(true), 500);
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
              <div className="flex flex-col items-center max-w-lg p-6 text-center text-neutral-300 space-y-4">
                <div className="w-14 h-14 rounded-full bg-orange-500/10 border border-orange-500/20 flex items-center justify-center text-orange-500">
                  <AlertCircle className="w-7 h-7" />
                </div>
                <h3 className="font-bold text-white text-base">Conteúdo Indisponível</h3>
                <p className="text-xs text-neutral-400 leading-relaxed max-w-md">{error}</p>
                <div className="pt-2 flex gap-3 flex-wrap justify-center">
                  <button
                    onClick={() => {
                      fallbackAttemptsRef.current.clear();
                      startupExpandedRef.current = false;
                      setError(null);
                      setIsLoading(true);
                      const retryHealth = serverHealth.identity === healthIdentity ? serverHealth.servers : {};
                      const srv = servers.find((s) => playbackHealthState(retryHealth, s.key) !== 'unavailable') || servers[0];
                      if (srv) {
                        handleServerSwitch(srv.key);
                      } else {
                        handleExtract(urlInput);
                      }
                    }}
                    className="px-5 py-2.5 bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold rounded-xl transition-all flex items-center gap-2 cursor-pointer shadow-lg shadow-orange-600/20 active:scale-95"
                  >
                    <RefreshCw className="w-4 h-4" /> Tentar novamente
                  </button>
                  <button
                    onClick={handleCloseModal}
                    className="px-5 py-2.5 bg-white/10 hover:bg-white/20 text-white text-xs font-semibold rounded-xl transition-colors flex items-center gap-2 cursor-pointer active:scale-95"
                  >
                    Voltar ao Catálogo
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center text-neutral-500 space-y-2">
                <Play className="w-12 h-12 opacity-30" />
                <p className="text-sm">Clique em "Reproduzir" para iniciar</p>
              </div>
            )}

            {/* Player Oficial Estilo Netflix Cinematográfico */}
            <div className={`absolute inset-0 pointer-events-none ${isNativePiP ? 'hidden' : ''} ${!iframeVisible || !playbackConfirmedRef.current ? 'opacity-0 pointer-events-none' : 'opacity-100 transition-opacity duration-300'}`}>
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
                activeServerKey={selectedServerKey}
                onServerChange={handleServerSwitch}
                serversList={filterVisibleServers(servers, selectedServerKey).map(server => ({ ...server, label: server.label + (serverHealth.identity === healthIdentity && playbackHealthState(serverHealth.servers, server.key) === 'unavailable' ? ' • Indisponível' : '') }))}
                onSeasonChange={handleSeasonChange}
                episodesList={filteredSeasonEpisodes.length > 0 ? filteredSeasonEpisodes : seasonData?.episodes}
                catalogVerifiedEpisodes={seasonData?.catalogVerifiedEpisodes}
                onClose={handleCloseModal}
                onCastRequest={handleCastRequest}
                onEpisodeChange={handleEpisodeChange}
                onSkipIntro={() => handleSkipIntro()}
                skipDurationSeconds={skipDurationSeconds}
                isIntroActive={isIntroActive}
                isFullscreen={isExpanded}
                onToggleFullscreen={handleFullScreen}
                onSetFullscreen={(expand) => { void setPlayerExpanded(expand); }}
                needsNativeFullscreenPrompt={nativeFsPending && isExpanded && !isFullscreen && !isMiniPlayer && !isNativePiP}
                onRequestNativeFullscreen={() => {
                  setNativeFsPending(false);
                  void tryRequestDocumentFullscreen();
                }}
                onDismissNativeFullscreenPrompt={() => setNativeFsPending(false)}
                iframeRef={iframeRef}
                isRotated={isRotated}
                onToggleRotate={handleToggleRotate}
                isExternalPlayer={isExternalPlayer}
                imageUrl={imageUrl}
                backdropUrl={backdropUrl}
                posterUrl={posterUrl}
                quality={quality}
                isCam={isCamMovie}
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
                onSelectSubtitleAlternative={handleSelectSubtitleAlternative}
                subtitleStatus={subtitleStatus}
                onRetrySubtitle={handleRetrySubtitle}
                nextMovieInfo={nextMovieInfo}
                onPlayNextMovie={handlePlayNextMovie}
                onPlaybackPausedChange={setIsMiniPlaybackPaused}
              />
            </div>
          </div>
        </div>
        {/* CastModal removido do VideoPlayerModal, agora reside apenas na DetailsPage */}
      </div>
    </div>
  );
}
