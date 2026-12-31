import { loadHomeReleases, readHomeReleases } from "../services/homeReleaseFeed";
import { isSmartTvUserAgent } from "../utils/smartTvKeys";

import { ContentRow } from '../components/ContentRow';
import {
  ContinueWatchingRow,
  CONTINUE_WATCHING_DISPLAY_LIMIT,
  findHistoryEntry,
  formatRemainingTime,
  isResumeCompleted,
  resolveResumeTarget,
  resumeRemainingSeconds,
  shouldShowInContinueWatching,
} from '../components/ContinueWatchingRow';
import React, { useState, useEffect, useRef, useCallback } from "react";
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
  MicOff
} from "lucide-react";
import { useVoiceSearch } from "../hooks/useVoiceSearch";
import { featured, featuredCarousel, providers, releases, newest, animes, doramas, continueWatching, kidsContent, lgbtContent, providerCatalogs } from "../data";;
import { rankMostWatched } from "../services/mostWatchedLogic";
import { CatalogItem, checkIsCam, isCamForItem, WATCHPLAY_DORAMA_IDS, WATCHPLAY_ANIME_IDS, UNAVAILABLE_TITLES_OR_IDS, isMediaAvailable, isMediaConfirmedDead, isKidsSafe, checkLiveAvailability, checkLiveAvailabilityBatch, quickAvailabilityCheck, getAudioHint, ensureRuntimeSnapshot, subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, normalizeCatalogItem } from "../utils/mediaUtils";;
import {
  buildDisplayedLgbtItems,
  getLgbtItemKey,
  mapTmdbToLgbtCard,
  needsLgbtPosterHydration
} from "../utils/lgbtUtils";
import { 
  searchMulti, 
  getDetails, 
  getSeasonDetails, 
  formatImageUrl,
  formatResponsiveBackdropUrl,
  buildBackdropSrcSet,
  getGenreNames, 
  getProviderSeries,
  getProviderMovies,
  discoverMovies,
  discoverSeries,
  getGenreIdByName,
  getAnimes,
  getDoramas,
  getKidsContent,
  getKidsSeries,
  getLgbtMovies,
  getLgbtSeries,
  hasTmdbArtwork,
  FALLBACK_POSTER_IMAGE,
  FALLBACK_BACKDROP_IMAGE,
  TMDBItem, 
  TMDBDetails, 
  Season,
  getTrending,
  getPopularSeries,
  getPopularMovies,
  getTrailer,
  getSimilarRecommendations,
  getSimilarTitles,
  mergeSimilarResults,
  enrichItemsCertification,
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

const WebhookPanelModal = lazyWithRetry(() => import("../components/WebhookPanelModal"));
function releaseCards(items: TMDBItem[], type: 'movie' | 'tv') {
  return items.map(item => ({
    id: item.id, tmdbId: item.id,
    title: (item.title || item.name || '').toUpperCase(),
    imageUrl: formatImageUrl(item.poster_path, 'w500'),
    backdropUrl: formatResponsiveBackdropUrl(item.backdrop_path),
    type: type === 'movie' ? 'movie' as const : 'series' as const,
    quality: type === 'movie' && checkIsCam(item.title || item.name) ? 'CAM' as const : 'HD' as const,
    audioHint: getAudioHint(item.id, type) ?? item.audioHint ?? undefined,
    audioHintAt: getAudioHint(item.id, type) ? Date.now() : item.audioHintAt,
    // Metadados p/ filtro kids: sem gênero/adulto/idioma o card passava
    // no perfil criança mesmo sendo terror 18+ (filtro cego).
    genres: getGenreNames(item.genre_ids || []),
    genre_ids: item.genre_ids || [],
    adult: item.adult === true,
    original_language: item.original_language,
    certification: item.certification,
    rating: item.vote_average ? item.vote_average.toFixed(1) : undefined,
    year: (item.release_date || item.first_air_date || '').substring(0, 4) || undefined,
    releaseDate: item.release_date || item.first_air_date || undefined,
    playerUrl: type === 'movie'
      ? `https://v1.watchplay.shop/movie/${item.id}`
      : `https://v1.watchplay.shop/tvshow/${item.id}/${item.releaseSeason || 1}/${item.releaseEpisode || 1}`,
  }));
}

const ReleaseCalendarPage = lazyWithRetry(() => import("../components/ReleaseCalendarPage"));
const LiveTvPage = lazyWithRetry(() => import("../components/LiveTvPage"));
const NotificationModal = lazyWithRetry(() => import("../components/NotificationModal"));
import { VirtualRemote } from "../components/VirtualRemote";
import {
  getFavoriteIds,
  toggleFavorite,
  isItemFavorite,
  getAllCatalogItems,
  getCatalogByTitleMap,
  getCatalogItemByTypeAndId,
  SERIES_EPISODE_SCHEDULE,
  getScheduleForFavorites,
  fetchDynamicScheduleForFavorites
} from "../services/favorites";
import {
  getFavoriteEpisodeNotifications,
  getReadNotificationIds
} from "../services/notifications";
import {
  isEpisodeWatched,
  toggleEpisodeWatched,
  markEpisodeWatched,
  markSeasonWatched,
  isSeasonFullyWatched,
  getSeasonWatchedCount
} from "../services/watchedEpisodes";
import { getPlaybackHistory, listContinueWatching, markPlaybackEpisodeCompleted, PlaybackHistoryItem, removePlaybackItem, stripSeriesEpisodeSuffix } from "../services/playbackHistory";
import { isKidsProfileActive } from "../services/profiles";
import { isAllowedForKids, PROFILE_SWITCHED_EVENT, PROFILES_UPDATED_EVENT, readActiveProfileId } from "../services/profileScope";
import { triggerBysePrewarm, selectHomeBysePrewarmCandidates, shouldSkipHomeBysePrewarm } from "../services/bysePrewarm";
import {
  filterPersonalRecommendations,
  normalizePersonalType,
  personalTitleKey,
  personalTitleKeys,
  pickBecauseYouWatchedSeeds,
  resolveConfirmedNextEpisode,
  selectNewEpisodeCandidates,
} from "../services/personalRows";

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
import {
  verifyExactSourceProof,
  isNextValidationFresh,
  NEXT_SOURCE_PROOF_TTL_MS,
  NEXT_SOURCE_ABSENT_TTL_MS,
} from "../hooks/useNextMovieInfo";

const PROVIDER_LOGOS: Record<string, { url: string; filter?: string; customClass?: string }> = {
  "NETFLIX": { url: "https://upload.wikimedia.org/wikipedia/commons/0/08/Netflix_2015_logo.svg", customClass: "h-5 sm:h-6 md:h-7" },
  "Disney+": {
    url: "https://upload.wikimedia.org/wikipedia/commons/3/3e/Disney%2B_logo.svg",
    filter: "brightness(0) invert(1) opacity(0.9)",
    customClass: "h-8 sm:h-10 md:h-12"
  },
  "Max": {
    url: "https://upload.wikimedia.org/wikipedia/commons/c/ce/Max_logo.svg",
    filter: "brightness(0) invert(1) opacity(0.9)",
    customClass: "h-4 sm:h-4.5 md:h-5"
  },
  "Prime Video": {
    url: "https://upload.wikimedia.org/wikipedia/commons/1/11/Amazon_Prime_Video_logo.svg",
    filter: "brightness(0) invert(1) opacity(0.9)",
    customClass: "h-4.5 sm:h-5 md:h-6"
  },
  "Apple TV+": {
    url: "https://upload.wikimedia.org/wikipedia/commons/2/28/Apple_TV_Plus_Logo.svg",
    filter: "brightness(0) invert(1) opacity(0.9)",
    customClass: "h-5 sm:h-5.5 md:h-6.5"
  },
  "Paramount+": {
    url: "https://upload.wikimedia.org/wikipedia/commons/a/a5/Paramount_Plus.svg",
    filter: "brightness(0) invert(1) opacity(0.95)",
    customClass: "h-5 sm:h-5.5 md:h-6.5"
  },
  "Globoplay": {
    // Vermelho da marca já lê no fundo escuro (igual Netflix): sem filter.
    url: "https://upload.wikimedia.org/wikipedia/commons/f/f8/Globoplay2020_red.svg",
    customClass: "h-5 sm:h-5.5 md:h-6.5"
  },
};

export function HomePage({ 
  onProviderSelect, 
  onItemClick, 
  onPlay,
  onNavigateToLiveTv,
  onNavigateToSagas,
  isOverlayActive = false
}: { 
  onProviderSelect: (p: string) => void, 
  onItemClick: (id: number, item?: any) => void,
  onPlay?: OnPlayHandler,
  onNavigateToLiveTv?: () => void,
  onNavigateToSagas?: () => void,
  isOverlayActive?: boolean
}) {
  // Persistir último trending carregado no localStorage (TTL 24h).
  // Assim, ao reabrir o site, o carrossel já mostra os últimos destaques
  // (em vez de 4 itens hardcoded em data.ts) antes do fetchTopTrending completar.
  //
  // OPÇÃO 1 (implementada): removido o fallback hardcoded em featuredCarousel.
  // Agora heroItems inicializa como [] (vazio) e mostra SKELETON loading
  // enquanto fetchTopTrending não completa. UX mais limpa e profissional.
  // Segunda visita usa o cache do localStorage (instantâneo).
  // v2: cache v1 não tinha adult/genre_ids/idioma e cegava o filtro kids.
  const HERO_CACHE_KEY = "playinfinity_hero_trending_v2";
  const HERO_CACHE_TTL = 24 * 60 * 60 * 1000; // 24 horas

  const loadCachedHero = (): any[] => {
    try {
      const cached = localStorage.getItem(HERO_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (
          parsed &&
          Array.isArray(parsed.items) &&
          parsed.items.length > 0 &&
          typeof parsed.timestamp === "number" &&
          Date.now() - parsed.timestamp < HERO_CACHE_TTL
        ) {
          // Cache antigo tinha rating number/year string/description:
          // normaliza na leitura p/ o clique em detalhes não quebrar.
          return parsed.items.map((item: any) => normalizeCatalogItem(item));
        }
      }
    } catch {}
    return []; // sem cache = array vazio (mostra skeleton)
  };

  const [heroItems, setHeroItems] = useState<any[]>(loadCachedHero);
  // Snapshot runtime de disponibilidade: quando muda em background, as
  // fileiras re-buscam/re-filtram (sem spinner, sem bloquear a home).
  const [availabilitySnapshotVersion, setAvailabilitySnapshotVersion] = useState<number>(getAvailabilitySnapshotVersion);
  useEffect(() => {
    void ensureRuntimeSnapshot();
    return subscribeAvailabilitySnapshot(() => setAvailabilitySnapshotVersion(getAvailabilitySnapshotVersion()));
  }, []);
  const [heroIndex, setHeroIndex] = useState<number>(0);
  // Perfil criança: catálogo só com classificação indicativa conhecida
  // até 12 (sem classificação não entra, decisão do dono 2026-12-16) +
  // heurísticas da Área Kids.
  const [kidsProfile, setKidsProfile] = useState<boolean>(() => isKidsProfileActive());
  useEffect(() => {
    const syncKids = () => setKidsProfile(isKidsProfileActive());
    window.addEventListener(PROFILES_UPDATED_EVENT, syncKids);
    return () => window.removeEventListener(PROFILES_UPDATED_EVENT, syncKids);
  }, []);
  // Classificação enriquecida dos cards visíveis (listagem TMDB não
  // traz certification): sem isto o perfil criança esvaziava as
  // fileiras dinâmicas inteiras. O efeito de coleta fica abaixo,
  // depois das fileiras pessoais; aqui só o mapa + aplicação.
  const [kidsCertifications, setKidsCertifications] = useState<Record<string, string>>({});
  const kidsCertAttemptedRef = useRef<Map<string, number>>(new Map());
  const kidsFilter = <T,>(list: T[]): T[] => {
    if (!kidsProfile) return list;
    return (list || [])
      .map((item: any) => {
        if (!item || item.certification) return item;
        const key = `${item.mediaType === 'series' || item.type === 'series' || item.type === 'tv' ? 'tv' : 'movie'}:${item.tmdbId || item.id}`;
        const certification = kidsCertifications[key];
        return certification ? { ...item, certification } : item;
      })
      .filter((item: any) => item && isAllowedForKids(item) && isKidsSafe(item));
  };
  // Fileiras de catálogo (não pessoais): morto confirmado sai na hora,
  // inclusive do cache do hero (24h) e do fallback estático curado, que
  // não passam pelo filtro de disponibilidade do fetch.
  const catalogFilter = <T,>(list: T[]): T[] =>
    kidsFilter(list).filter((item: any) => item && !isMediaConfirmedDead(item));
  // Fileiras de catálogo puro (placeholder estático/cache): só título
  // com fonte confirmada — o estático mostrava título fora do snapshot
  // (sem fonte) até o fetch dinâmico substituir, e pra sempre se ele
  // falhasse. Hero/pessoais ficam no catalogFilter: hero confirma via
  // live-check fora do snapshot e Continue é histórico do usuário.
  const catalogRowFilter = <T,>(list: T[]): T[] =>
    kidsFilter(list).filter((item: any) => item && isMediaAvailable(item));
  const visibleHeroItems = (kidsProfile
    ? (catalogFilter(heroItems).length > 0 ? catalogFilter(heroItems) : catalogFilter(kidsContent as any[]))
    : catalogFilter(heroItems)).map((item: any) => normalizeCatalogItem(item));
  // Se heroItems está vazio (primeira visita / cache expirou), heroItem é null
  // e o render abaixo mostra o skeleton em vez de itens hardcoded.
  const heroItem = visibleHeroItems.length > 0
    ? visibleHeroItems[heroIndex % visibleHeroItems.length]
    : null;
  const isHeroLoading = visibleHeroItems.length === 0;
  // Skeleton do hero não pode pulsar pra sempre: se o fetch assentou
  // (ou estourou o watchdog) e nada sobrou visível, o hero recolhe e
  // as fileiras sobem, em vez de 85vh de placeholder eterno.
  const [heroSettled, setHeroSettled] = useState(false);
  const heroUnavailable = isHeroLoading && heroSettled;
  useEffect(() => {
    if (!isHeroLoading || heroSettled) return;
    const timer = setTimeout(() => setHeroSettled(true), 12000);
    return () => clearTimeout(timer);
  }, [isHeroLoading, heroSettled]);

  // Crossfade do backdrop: a capa anterior fica montada embaixo até a
  // nova carregar e entrar com fade. Antes o <img key> remontava e a
  // tela caía no gradiente preto até o backdrop baixar (transition-all
  // não anima troca de src).
  type HeroBackdropLayer = { key: string; src: string; srcSet?: string; alt: string };
  const [heroBackdrop, setHeroBackdrop] = useState<
    (HeroBackdropLayer & { loaded: boolean; prev: HeroBackdropLayer | null }) | null
  >(null);
  const heroBackdropKey = heroItem ? `${heroItem.id}:${heroItem.imageUrl}` : null;
  useEffect(() => {
    if (!heroItem || !heroBackdropKey) return;
    setHeroBackdrop((cur) => {
      if (cur?.key === heroBackdropKey) return cur;
      return {
        key: heroBackdropKey,
        src: heroItem.imageUrl,
        srcSet: buildBackdropSrcSet(heroItem.imageUrl),
        alt: heroItem.title || "",
        // Primeira capa entra direto (sem fade a partir do preto);
        // trocas seguintes esperam o load sobre a capa anterior.
        loaded: !cur,
        prev: cur ? { key: cur.key, src: cur.src, srcSet: cur.srcSet, alt: cur.alt } : null,
      };
    });
    // heroItem muda de identidade a cada render; a chave é o gatilho.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heroBackdropKey]);
  useEffect(() => {
    if (!heroBackdrop?.loaded || !heroBackdrop.prev) return;
    const timer = setTimeout(() => {
      setHeroBackdrop((cur) => (cur && cur.key === heroBackdrop.key ? { ...cur, prev: null } : cur));
    }, 750);
    return () => clearTimeout(timer);
  }, [heroBackdrop?.loaded, heroBackdrop?.prev, heroBackdrop?.key]);

  // Pré-carrega os vizinhos do carrossel: na rotação automática a capa
  // já está em cache e o crossfade não espera a rede.
  useEffect(() => {
    if (visibleHeroItems.length <= 1) return;
    // TV: sem rotacao automatica, pre-carregar vizinhos tela-cheia e decode a toa.
    if (document.documentElement.classList.contains("is-smart-tv")) return;
    const len = visibleHeroItems.length;
    const idx = ((heroIndex % len) + len) % len;
    for (const neighbor of [visibleHeroItems[(idx + 1) % len], visibleHeroItems[(idx - 1 + len) % len]]) {
      if (!neighbor?.imageUrl) continue;
      const img = new Image();
      const srcSet = buildBackdropSrcSet(neighbor.imageUrl);
      if (srcSet) {
        img.srcset = srcSet;
        img.sizes = "100vw";
      }
      img.src = neighbor.imageUrl;
    }
    // visibleHeroItems é derivado a cada render; índice/tamanho bastam.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heroIndex, visibleHeroItems.length]);

  const heroSectionRef = useRef<HTMLElement | null>(null);
  const heroInViewRef = useRef(true);
  useEffect(() => {
    const el = heroSectionRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => { heroInViewRef.current = entries[0]?.isIntersecting ?? true; },
      { threshold: 0.15 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [heroUnavailable]);

  // Gestos touch e drag no Banner Destaque Principal
  const heroTouchStartXRef = useRef(0);
  const heroTouchStartYRef = useRef(0);
  const heroTouchEndXRef = useRef(0);
  const heroIsSwipingRef = useRef(false);

  const handleHeroTouchStart = (e: React.TouchEvent) => {
    heroTouchStartXRef.current = e.touches[0].clientX;
    heroTouchStartYRef.current = e.touches[0].clientY;
    heroTouchEndXRef.current = e.touches[0].clientX;
    heroIsSwipingRef.current = false;
  };

  const handleHeroTouchMove = (e: React.TouchEvent) => {
    heroTouchEndXRef.current = e.touches[0].clientX;
    const dx = Math.abs(heroTouchEndXRef.current - heroTouchStartXRef.current);
    const dy = Math.abs(e.touches[0].clientY - heroTouchStartYRef.current);
    if (dx > 12 && dx > dy) {
      heroIsSwipingRef.current = true;
    }
  };

  const handleHeroTouchEnd = () => {
    if (!heroIsSwipingRef.current) return;
    const diffX = heroTouchStartXRef.current - heroTouchEndXRef.current;
    if (Math.abs(diffX) > 40) {
      if (diffX > 0) {
        // Swipe left -> Próximo destaque
        setHeroIndex(prev => (prev + 1) % Math.max(1, visibleHeroItems.length));
      } else {
        // Swipe right -> Destaque anterior
        setHeroIndex(prev => (prev - 1 + visibleHeroItems.length) % Math.max(1, visibleHeroItems.length));
      }
    }
    heroIsSwipingRef.current = false;
  };

  // Rotação suave automática do banner de destaque a cada 8 segundos.
  // Pausa com player aberto, aba oculta, hero fora da tela, foco dentro
  // do hero (CTA/setas: o título não troca sob o foco do D-pad/teclado)
  // e movimento reduzido. Depender de heroIndex reinicia o relógio a
  // cada troca manual — antes o swipe podia ser atropelado 0,5s depois
  // pela rotação automática.
  useEffect(() => {
    if (visibleHeroItems.length <= 1 || isOverlayActive) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // Navegador de TV: sem rotação automática — cada troca decodifica
    // capa em tela cheia e repinta o hero na GPU fraca da TV, bem na
    // hora em que a pessoa navega com as setas. Troca manual segue.
    if (isSmartTvUserAgent(navigator.userAgent)) return;
    const timer = setInterval(() => {
      if (document.hidden || !heroInViewRef.current) return;
      const section = heroSectionRef.current;
      if (section && document.activeElement && section.contains(document.activeElement)) return;
      setHeroIndex(prev => (prev + 1) % visibleHeroItems.length);
    }, 8000);
    return () => clearInterval(timer);
  }, [visibleHeroItems.length, isOverlayActive, heroIndex]);

  // Lançamentos: última lista válida em cache, com fallback inicial estático
  const [movieReleases, setMovieReleases] = useState<any[]>(() => {
    const cached = readHomeReleases('movie');
    return cached.length >= 4 ? releaseCards(cached, 'movie') : releases;
  });
  const [seriesReleases, setSeriesReleases] = useState<any[]>(() => {
    const cached = readHomeReleases('tv');
    return cached.length >= 4 ? releaseCards(cached, 'tv') : newest;
  });
  // Mais Assistidos: só audiência real vinda da API. Sem fallback
  // estático inventado — enquanto não há dado (ou a API falha), a
  // fileira simplesmente não aparece.
  const [mostWatchedCandidates, setMostWatchedCandidates] = useState<any[]>([]);
  // Exibição: normaliza (título sem episódio, arte real, sem duplicar),
  // exige fonte confirmada como nas outras fileiras e corta em 10.
  // Reage ao snapshot de disponibilidade: título que morre sai da fileira.
  const mostWatchedItems = React.useMemo(
    () => rankMostWatched(mostWatchedCandidates, { limit: 30 })
      .filter(item => isMediaAvailable(item))
      .slice(0, 10),
    // availabilitySnapshotVersion força re-filtro quando o snapshot muda.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mostWatchedCandidates, availabilitySnapshotVersion],
  );
  // Registro de audiência não traz gênero/classificação: no perfil
  // criança, card sem metadado que prove segurança não entra (o filtro
  // kids era cego e terror do ranking aparecia p/ criança).
  const displayedMostWatched = kidsProfile
    ? kidsFilter(mostWatchedItems.filter((item: any) =>
        item.certification || item.adult === true ||
        (Array.isArray(item.genre_ids) && item.genre_ids.length > 0) ||
        (Array.isArray(item.genres) && item.genres.length > 0)))
    : mostWatchedItems;
  // Seções especiais de Animes e Doramas
  const [animeReleases, setAnimeReleases] = useState<any[]>(animes);
  const [doramaReleases, setDoramaReleases] = useState<any[]>(doramas);
  // Área Kids (Filmes Infantis, Animações e Desenhos)
  const [kidsReleases, setKidsReleases] = useState<any[]>(kidsContent);
  const [kidsSeriesReleases, setKidsSeriesReleases] = useState<any[]>([]);

  // Itens exibidos na Área Kids (filmes e desenhos animados 100% seguros para crianças)
  const displayedKidsItems = React.useMemo(() => {
    let rawList: any[] = [];
    if (kidsSeriesReleases.length === 0) {
      rawList = kidsReleases;
    } else {
      const combined: any[] = [];
      const maxLen = Math.max(kidsReleases.length, kidsSeriesReleases.length);
      for (let i = 0; i < maxLen; i++) {
        if (kidsReleases[i]) combined.push(kidsReleases[i]);
        if (kidsSeriesReleases[i]) combined.push(kidsSeriesReleases[i]);
      }
      rawList = combined;
    }
    // Dedupe tipado: o mesmo título pode vir da lista estática e da
    // dinâmica (ou de filmes e séries) e duplicava na fileira.
    const seenKids = new Set<string>();
    return rawList.filter(item => {
      if (!item || !isKidsSafe(item)) return false;
      const key = `${item.mediaType === 'series' || item.type === 'series' ? 'series' : 'movie'}:${item.tmdbId || item.id}`;
      if (seenKids.has(key)) return false;
      seenKids.add(key);
      return true;
    });
  }, [kidsReleases, kidsSeriesReleases]);

  // Seção LGBT+ (Filmes e Séries sobre a temática LGBTQIA+)
  const [lgbtMovieReleases, setLgbtMovieReleases] = useState<CatalogItem[]>([]);
  const [lgbtSeriesReleases, setLgbtSeriesReleases] = useState<CatalogItem[]>([]);
  const [hydratedLgbtDetails, setHydratedLgbtDetails] = useState<Record<string, TMDBDetails>>({});

  // Lazy-load flags para seções abaixo da dobra (IntersectionObserver)
  const [showAnimeSection, setShowAnimeSection] = useState(false);
  const [showDoramaSection, setShowDoramaSection] = useState(false);
  const [showKidsSection, setShowKidsSection] = useState(false);
  const [showLgbtSection, setShowLgbtSection] = useState(false);
  const sectionRefs = useRef<Record<string, HTMLDivElement | null>>({
    anime: null,
    dorama: null,
    kids: null,
    lgbt: null,
  });

  // Hook para observar quando uma seção entra no viewport
  const observeSection = useCallback((key: string, setShow: (v: boolean) => void) => {
    const el = sectionRefs.current[key];
    if (!el || typeof IntersectionObserver === "undefined") {
      setShow(true); // fallback: carrega imediatamente se não suportado
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            setShow(true);
            observer.unobserve(entry.target);
          }
        });
      },
      { rootMargin: "400px" } // carrega 400px antes de entrar na tela
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const displayedLgbtItems = React.useMemo(() => {
    return buildDisplayedLgbtItems({
      tmdbMovies: lgbtMovieReleases,
      tmdbSeries: lgbtSeriesReleases,
      fallbackItems: lgbtContent,
      hydratedDetailsMap: hydratedLgbtDetails,
    });
  }, [lgbtMovieReleases, lgbtSeriesReleases, hydratedLgbtDetails]);

  // Próximo episódio validado por card concluído (chave tmdb:S:E):
  // next confirmado COM fonte provada do episódio exato, null = sem
  // próximo anunciável, ausente/expirado = ainda não validado ou
  // prova vencida (card "Concluído", revalida — item 17: validação
  // nunca expirava e TMDB sozinho anunciava episódio sem fonte).
  const validatedNextRef = useRef(new Map<string, {
    next: { season: number; episode: number } | null;
    expiresAt: number;
    /** Só "sem próximo no TMDB" tira o card; sem fonte/inconclusivo
     *  mantém "Concluído" e revalida no vencimento. */
    hideCard: boolean;
  }>());
  const validatingNextRef = useRef(new Set<string>());

  // Função auxiliar para mapear itens do histórico garantindo a capa/backdrop real
  const formatHistoryItem = (item: PlaybackHistoryItem) => {
    // Tipo do histórico manda: mapa sem tipo enriquecia série com o
    // filme homônimo (classificação/idioma errados no gate kids).
    const historyType: 'movie' | 'series' =
      item.mediaType === 'series' || item.type === 'series' ? 'series' : 'movie';
    let catalogItem =
      (item.tmdbId ? getCatalogItemByTypeAndId(Number(item.tmdbId), historyType) : undefined) ||
      (item.id ? getCatalogItemByTypeAndId(Number(item.id), historyType) : undefined);
    if (!catalogItem && item.title) {
      const byTitle = getCatalogByTitleMap().get(item.title.trim().toLowerCase());
      if (byTitle && byTitle.type === historyType) catalogItem = byTitle;
    }
    const isChair = (url?: string) => !url || url.includes("photo-1489599849927-2ee91cede3ba");
    const resolvedBackdrop = !isChair(item.backdropUrl) ? item.backdropUrl : (!isChair(catalogItem?.backdropUrl) ? catalogItem?.backdropUrl : undefined);
    const resolvedPoster = !isChair(item.imageUrl) ? item.imageUrl : (!isChair(item.posterUrl) ? item.posterUrl : (!isChair(catalogItem?.imageUrl) ? catalogItem?.imageUrl : catalogItem?.posterUrl));
    const finalImage = resolvedBackdrop || resolvedPoster || catalogItem?.backdropUrl || catalogItem?.imageUrl || FALLBACK_BACKDROP;

    const isSeriesItem = historyType === 'series';
    const cleanTitle = isSeriesItem
      ? (stripSeriesEpisodeSuffix(item.title || catalogItem?.title || '') || item.title || catalogItem?.title || '')
      : (item.title || catalogItem?.title || '');

    // Episódio concluído: o card só aponta o PRÓXIMO episódio quando
    // ele é CONFIRMADO nos dados da série (resolveConfirmedNextEpisode
    // via efeito abaixo) — o "+1" cego inventava episódio fantasma no
    // fim da temporada/série e rotulava a temporada errada. Sem
    // próximo confirmado o card sai; inconclusivo fica "Concluído"
    // no episódio atual, sem inventar o seguinte.
    const completed = isSeriesItem && isResumeCompleted(item);
    const validationKey = completed && item.season && item.episode
      ? `${item.tmdbId || item.id}:${item.season}:${item.episode}`
      : null;
    const validation = validationKey ? validatedNextRef.current.get(validationKey) : undefined;
    const freshValidation = validation && isNextValidationFresh(validation.expiresAt, Date.now())
      ? validation : undefined;
    if (completed && freshValidation?.hideCard) return null;
    const validatedNext = freshValidation?.next || null;
    const hasConfirmedNext = completed && !!validatedNext;
    const effectiveSeason = hasConfirmedNext ? validatedNext.season : item.season;
    const effectiveEpisode = hasConfirmedNext ? validatedNext.episode : item.episode;
    const resolvedPlayerUrl = isSeriesItem && (item.tmdbId || item.id) && effectiveSeason && effectiveEpisode
      ? `https://v1.watchplay.shop/tvshow/${item.tmdbId || item.id}/${effectiveSeason}/${effectiveEpisode}`
      : (item.playerUrl || catalogItem?.playerUrl);
    const remaining = completed ? null : formatRemainingTime(resumeRemainingSeconds(item));

    return {
      id: item.id,
      tmdbId: item.tmdbId || catalogItem?.tmdbId,
      imdbId: item.imdbId || catalogItem?.imdbId,
      title: cleanTitle,
      episode: isSeriesItem && effectiveSeason && effectiveEpisode
        ? hasConfirmedNext
          ? `T${effectiveSeason}:E${effectiveEpisode} - Próximo episódio`
          : completed
            ? `T${effectiveSeason}:E${effectiveEpisode} - Concluído`
            : `T${effectiveSeason}:E${effectiveEpisode} - Continuar`
        : `Continuar do min ${Math.floor(item.currentTime / 60)}`,
      episodeTitle: completed ? undefined : item.episodeTitle,
      remainingLabel: remaining ? `Restam ${remaining}` : undefined,
      isNextEpisode: hasConfirmedNext,
      isCompletedEpisode: completed,
      completedSeason: completed ? item.season : undefined,
      completedEpisode: completed ? item.episode : undefined,
      progress: hasConfirmedNext
        ? 0
        : completed
          ? 100
          : Math.min(100, Math.max(1, Math.round((item.currentTime / (item.duration || 1)) * 100))),
      imageUrl: finalImage,
      backdropUrl: resolvedBackdrop || catalogItem?.backdropUrl,
      posterUrl: resolvedPoster || catalogItem?.posterUrl,
      playerUrl: resolvedPlayerUrl,
      currentTime: completed ? 0 : item.currentTime,
      duration: item.duration,
      mediaType: historyType,
      type: historyType,
      original_language: (catalogItem as any)?.original_language,
      genre_ids: (catalogItem as any)?.genre_ids,
      isDorama: Boolean((catalogItem as any)?.isDorama),
      season: effectiveSeason,
      episodeNumber: effectiveEpisode,
      quality: item.quality || catalogItem?.quality,
      isCam: isCamForItem({ ...catalogItem, id: item.tmdbId || catalogItem?.id, tmdbId: item.tmdbId, type: historyType, title: item.title, quality: item.quality || catalogItem?.quality }),
      isAnime: Boolean(item.isAnime || (catalogItem as any)?.isAnime || (catalogItem as any)?.category === 'animes'),
      genres: (catalogItem as any)?.genres,
      certification: (catalogItem as any)?.certification,
      adult: (catalogItem as any)?.adult,
      serverKey: item.serverKey
    };
  };

  // Fileira após ~30s assistidos (ou concluído -> próximo; série já
  // estabelecida não some nos primeiros segundos do episódio novo);
  // teto de exibição = teto do store (50).
  const buildContinueWatchingList = () =>
    listContinueWatching()
      .filter(shouldShowInContinueWatching)
      .slice(0, CONTINUE_WATCHING_DISPLAY_LIMIT)
      .map(formatHistoryItem)
      .filter((item): item is NonNullable<typeof item> => item !== null);

  // Histórico real de reprodução do usuário, sem fallback mockado
  const [continueWatchingList, setContinueWatchingList] = useState<any[]>(() =>
    buildContinueWatchingList()
  );
  // Fileiras pessoais (terminar ~30min / novos episódios / porque você
  // assistiu): recalculam quando histórico, favoritos ou cronograma mudam.
  const [personalTick, setPersonalTick] = useState(0);

  const handleRemoveHistoryItem = React.useCallback((e: React.MouseEvent | React.TouchEvent, item: any) => {
    e.stopPropagation();
    if ('preventDefault' in e && typeof e.preventDefault === 'function') {
      e.preventDefault();
    }
    const targetType = (item.mediaType || item.type) === 'series' ? 'series' : 'movie';
    // Remover o card é remover o TÍTULO (sem season/episode): passar o
    // episódio removia só ele e o pointer recuava p/ o episódio anterior
    // — o card "voltava" na próxima sincronização. Sem S/E, o
    // removePlaybackItem apaga pointer+episódios com tombstone do título.
    removePlaybackItem(item.id, targetType, undefined, undefined, {
      tmdbId: item.tmdbId,
      imdbId: item.imdbId,
      title: item.title,
    });
    setContinueWatchingList(prev =>
      prev.filter(i => {
        const iType = (i.mediaType || i.type) === 'series' ? 'series' : 'movie';
        const sameId = String(i.id) === String(item.id) || (item.tmdbId && (String(i.tmdbId) === String(item.tmdbId) || String(i.id) === String(item.tmdbId)));
        return !(sameId && iType === targetType);
      })
    );
    setPersonalTick(t => t + 1);
  }, []);

  useEffect(() => {
    const syncHistory = () => {
      setContinueWatchingList(buildContinueWatchingList());
      setPersonalTick(t => t + 1);
    };
    const syncPersonal = () => setPersonalTick(t => t + 1);

    const syncScope = () => {
      validatedNextRef.current.clear();
      setBecauseRow(null);
      setHistoryScheduleState({ signature: '', episodes: [] });
      syncHistory();
    };
    window.addEventListener(PROFILE_SWITCHED_EVENT, syncScope);
    window.addEventListener('playinfinity:history_updated', syncHistory);
    window.addEventListener('playinfinity:favorites_updated', syncPersonal);
    window.addEventListener('playinfinity:notifications_updated', syncPersonal);
    return () => {
      window.removeEventListener(PROFILE_SWITCHED_EVENT, syncScope);
      window.removeEventListener('playinfinity:history_updated', syncHistory);
      window.removeEventListener('playinfinity:favorites_updated', syncPersonal);
      window.removeEventListener('playinfinity:notifications_updated', syncPersonal);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Valida o próximo episódio dos cards concluídos: TMDB diz se o
  // próximo EXISTE (rollover certo) e a prova de fonte do episódio
  // EXATO diz se dá pra assistir (item 17, igual ao sino). Só os dois
  // juntos avançam o card. Sem próximo no TMDB o card sai; sem fonte
  // ou inconclusivo mantém "Concluído". Toda validação expira
  // (provada 1h, ausente/inconclusiva 10min) e revalida com a Home
  // aberta — fonte que some não segue anunciada p/ sempre.
  useEffect(() => {
    const now = Date.now();
    const pending = continueWatchingList.filter((item: any) => {
      if (!item.isCompletedEpisode || !item.completedSeason || !item.completedEpisode) return false;
      const key = `${item.tmdbId || item.id}:${item.completedSeason}:${item.completedEpisode}`;
      if (validatingNextRef.current.has(key)) return false;
      const validation = validatedNextRef.current.get(key);
      return !validation || !isNextValidationFresh(validation.expiresAt, now);
    });
    // Timer p/ o vencimento mais próximo: expirada, a lista reconstrói
    // (card volta a "Concluído") e este efeito revalida.
    let expiryTimer: ReturnType<typeof setTimeout> | null = null;
    const nextExpiry = Math.min(
      ...[...validatedNextRef.current.values()]
        .map((v) => v.expiresAt)
        .filter((t) => t > now),
      Number.POSITIVE_INFINITY,
    );
    if (Number.isFinite(nextExpiry)) {
      expiryTimer = setTimeout(
        () => setContinueWatchingList(buildContinueWatchingList()),
        Math.max(1000, nextExpiry - now),
      );
    }
    if (pending.length === 0) {
      return () => { if (expiryTimer) clearTimeout(expiryTimer); };
    }
    let cancelled = false;
    for (const item of pending) {
      const key = `${item.tmdbId || item.id}:${item.completedSeason}:${item.completedEpisode}`;
      validatingNextRef.current.add(key);
      void (async () => {
        try {
          const details: any = await getDetails(Number(item.tmdbId || item.id), 'tv').catch(() => null);
          if (!details) return;
          const next = resolveConfirmedNextEpisode({
            tmdbId: Number(item.tmdbId || item.id),
            season: item.completedSeason,
            episode: item.completedEpisode,
            seasons: details.seasons,
            lastEpisodeToAir: details.last_episode_to_air,
            seriesStatus: details.status,
          });
          if (next === undefined) return;
          if (next === null) {
            validatedNextRef.current.set(key, {
              next: null, hideCard: true,
              expiresAt: Date.now() + NEXT_SOURCE_ABSENT_TTL_MS,
            });
          } else {
            const proven = await verifyExactSourceProof({
              tmdbId: Number(item.tmdbId || item.id), type: 'tv',
              season: next.season, episode: next.episode, name: item.title,
            });
            validatedNextRef.current.set(key, proven === true
              ? { next, hideCard: false, expiresAt: Date.now() + NEXT_SOURCE_PROOF_TTL_MS }
              : { next: null, hideCard: false, expiresAt: Date.now() + NEXT_SOURCE_ABSENT_TTL_MS });
          }
          if (!cancelled) setContinueWatchingList(buildContinueWatchingList());
        } finally {
          validatingNextRef.current.delete(key);
        }
      })();
    }
    return () => {
      cancelled = true;
      if (expiryTimer) clearTimeout(expiryTimer);
    };
    // buildContinueWatchingList lê refs/store frescos.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [continueWatchingList]);

  // Menu do card: marcar episódio como assistido (watchedEpisodes) e
  // AVANÇAR o card p/ próximo episódio sem tombstone do título:
  // markPlaybackEpisodeCompleted grava `completed` no episódio/pointer
  // e a fileira reconstrói apontando o próximo (mesmo caminho do
  // episódio terminado no player). Sem entrada no histórico (card
  // obsoleto), cai p/ remoção do episódio como antes.
  const handleMarkHistoryWatched = React.useCallback((item: any) => {
    const seriesId = item.tmdbId || item.id;
    if (seriesId && item.season && item.episodeNumber) {
      markEpisodeWatched(seriesId, item.season, item.episodeNumber, true);
    }
    const advanced = item.season && item.episodeNumber
      ? markPlaybackEpisodeCompleted(item.id, item.season, item.episodeNumber, {
          tmdbId: item.tmdbId,
          imdbId: item.imdbId,
        })
      : false;
    if (!advanced) {
      removePlaybackItem(item.id, 'series', item.season, item.episodeNumber, {
        tmdbId: item.tmdbId,
        imdbId: item.imdbId,
        title: item.title,
      });
    }
    setContinueWatchingList(buildContinueWatchingList());
    setPersonalTick(t => t + 1);
    // buildContinueWatchingList lê o store fresco; deps vazias de propósito.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ─── Fileiras pessoais ────────────────────────────────────────────────
  // Sem histórico de reprodução: nenhuma fileira nova (Home intacta).
  // Um título em UMA fileira pessoal só (ver services/personalRows.ts):
  // novos episódios e "porque você assistiu" excluem
  // histórico/favoritos/fileiras anteriores.
  const personalHistory = React.useMemo(
    () => (personalTick >= 0 ? getPlaybackHistory() : []),
    [personalTick, continueWatchingList]
  );
  const hasPersonalHistory = personalHistory.length > 0;
  const personalFavoriteIds = React.useMemo(
    () => (hasPersonalHistory ? getFavoriteIds() : []),
    [hasPersonalHistory, personalTick]
  );

  // Sem fileira "pra terminar": tudo em andamento fica no Continuar.
  const personalContinueItems = continueWatchingList;
  const displayedPersonalKeys = React.useMemo(
    () => personalTitleKeys(personalContinueItems),
    [personalContinueItems]
  );

  // Novos episódios: favoritos via notificações/cronograma existentes +
  // séries do histórico (não favoritas) via cronograma dinâmico TMDB,
  // limitado às 8 mais recentes (getDetails tem cache de 10 min).
  const historySeriesIds = React.useMemo(() => {
    if (!hasPersonalHistory) return [] as number[];
    const favSet = new Set(personalFavoriteIds.map(Number));
    const ids: number[] = [];
    for (const item of personalHistory) {
      if (normalizePersonalType(item.mediaType || item.type) !== 'series') continue;
      const id = Number(item.tmdbId || item.id);
      if (Number.isInteger(id) && id > 0 && !favSet.has(id) && !ids.includes(id)) ids.push(id);
      if (ids.length >= 8) break;
    }
    return ids;
  }, [personalHistory, personalFavoriteIds, hasPersonalHistory]);
  const historySeriesSignature = `${readActiveProfileId()}:${historySeriesIds.join(',')}`;
  // Assinatura junto do resultado: troca de conta/histórico não exibe
  // cronograma da conta anterior enquanto o fetch novo não volta.
  const [historyScheduleState, setHistoryScheduleState] = useState<{ signature: string; episodes: any[] }>({ signature: '', episodes: [] });
  const historySchedule = historyScheduleState.signature === historySeriesSignature
    ? historyScheduleState.episodes
    : [];
  useEffect(() => {
    if (!historySeriesIds.length) {
      setHistoryScheduleState({ signature: '', episodes: [] });
      return;
    }
    let cancelled = false;
    const signature = historySeriesSignature;
    fetchDynamicScheduleForFavorites(historySeriesIds)
      .then(episodes => { if (!cancelled) setHistoryScheduleState({ signature, episodes: Array.isArray(episodes) ? episodes : [] }); })
      .catch(() => { if (!cancelled) setHistoryScheduleState({ signature, episodes: [] }); });
    return () => { cancelled = true; };
    // historySeriesIds é derivado da assinatura.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [historySeriesSignature]);

  const newEpisodeItems = React.useMemo(() => {
    if (!hasPersonalHistory) return [] as any[];
    const fromFavorites = getFavoriteEpisodeNotifications(personalFavoriteIds).map(ep => ({
      seriesId: ep.seriesId,
      tmdbId: ep.tmdbId,
      title: ep.seriesTitle,
      imageUrl: ep.seriesBackdrop || ep.seriesPoster,
      posterUrl: ep.seriesPoster,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      episodeTitle: ep.episodeTitle,
      airDate: ep.airDate,
      status: ep.isToday ? 'today' : 'released',
      isWatched: ep.isWatched,
      // Notificação só existe com fonte confirmada (gate do sino).
      sourceConfirmed: true,
    }));
    const fromHistory = historySchedule.map(ep => ({
      seriesId: ep.seriesId,
      tmdbId: ep.tmdbId,
      title: ep.seriesTitle,
      imageUrl: ep.seriesBackdrop || ep.seriesPoster,
      posterUrl: ep.seriesPoster,
      seasonNumber: ep.seasonNumber,
      episodeNumber: ep.episodeNumber,
      episodeTitle: ep.episodeTitle,
      airDate: ep.airDate,
      status: ep.status,
      // Via histórico NÃO descartar a evidência: sem fonte confirmada
      // o episódio não entra na fileira (selectNewEpisodeCandidates).
      sourceConfirmed: ep.sourceConfirmed === true,
      isWatched:
        isEpisodeWatched(ep.tmdbId || ep.seriesId, ep.seasonNumber, ep.episodeNumber) ||
        isEpisodeWatched(ep.seriesId, ep.seasonNumber, ep.episodeNumber),
    }));
    const available = [...fromFavorites, ...fromHistory].filter(ep =>
      ep.imageUrl && isMediaAvailable({ id: ep.seriesId, tmdbId: ep.tmdbId, title: ep.title, type: 'series' })
    );
    return selectNewEpisodeCandidates(available, {
      history: personalHistory,
      excludeKeys: displayedPersonalKeys,
    }).map(ep => {
      const tmdbId = Number(ep.tmdbId || ep.seriesId);
      return {
        id: tmdbId,
        tmdbId,
        title: String(ep.title || '').toUpperCase(),
        type: 'series' as const,
        imageUrl: ep.imageUrl,
        backdropUrl: ep.imageUrl,
        posterUrl: ep.posterUrl,
        provider: `T${ep.seasonNumber}:E${ep.episodeNumber} • Novo`,
        season: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        playerUrl: `https://v1.watchplay.shop/tvshow/${tmdbId}/${ep.seasonNumber}/${ep.episodeNumber}`,
      };
    });
  }, [hasPersonalHistory, personalFavoriteIds, historySchedule, personalHistory, displayedPersonalKeys, personalTick]);

  // Porque você assistiu X: TMDB recommendations+similar da semente
  // realmente assistida mais recente (tenta até 3 sementes; o rótulo
  // nomeia a que rendeu a fileira). Sem spinner: a fileira só aparece
  // pronta, com pelo menos 3 títulos disponíveis e não vistos.
  const becauseSeeds = React.useMemo(
    () => (hasPersonalHistory ? pickBecauseYouWatchedSeeds(personalHistory, 3) : []),
    [personalHistory, hasPersonalHistory]
  );
  const becauseSeedSignature = `${readActiveProfileId()}:${becauseSeeds.map(seed => personalTitleKey(seed) || '').join('|')}`;
  // seedKey junto do resultado: troca de conta/semente não exibe a
  // fileira anterior enquanto o fetch novo não volta.
  const [becauseRow, setBecauseRow] = useState<{ seedKey: string; seedTitle: string; items: any[] } | null>(null);
  useEffect(() => {
    if (!becauseSeeds.length) {
      setBecauseRow(null);
      return;
    }
    let cancelled = false;
    const excludeAtFetch = new Set<string>([
      ...personalTitleKeys(personalHistory),
      ...personalFavoriteIds.flatMap(id => [`movie:${id}`, `series:${id}`]),
    ]);
    void (async () => {
      let best: { seedKey: string; seedTitle: string; items: any[] } | null = null;
      for (const seed of becauseSeeds) {
        const seedId = Number(seed.tmdbId || seed.id);
        const seedType = normalizePersonalType(seed.mediaType || seed.type);
        const tmdbType = seedType === 'series' ? 'tv' as const : 'movie' as const;
        const [recs, similar] = await Promise.all([
          getSimilarRecommendations(seedId, tmdbType).catch(() => null),
          getSimilarTitles(seedId, tmdbType).catch(() => null),
        ]);
        if (cancelled) return;
        const cards = mergeSimilarResults(recs?.results, similar?.results, seedId, 20)
          .filter(item => item.poster_path && (item.title || item.name) &&
            isMediaAvailable({ id: item.id, title: item.title || item.name, type: item.media_type === 'tv' ? 'series' : item.media_type === 'movie' ? 'movie' : seedType }))
          .map(item => {
            const isSeries = item.media_type ? item.media_type === 'tv' : seedType === 'series';
            const title = String(item.title || item.name || '');
            return {
              id: item.id,
              tmdbId: item.id,
              title: title.toUpperCase(),
              type: isSeries ? 'series' as const : 'movie' as const,
              imageUrl: formatImageUrl(item.poster_path, 'w500'),
              posterUrl: formatImageUrl(item.poster_path, 'w500'),
              backdropUrl: formatResponsiveBackdropUrl(item.backdrop_path),
              quality: checkIsCam(title) ? 'CAM' as const : 'HD' as const,
              genres: getGenreNames(item.genre_ids || []),
              genre_ids: item.genre_ids || [],
              adult: item.adult === true,
              original_language: item.original_language,
              rating: item.vote_average ? item.vote_average.toFixed(1) : undefined,
              year: (item.release_date || item.first_air_date || '').substring(0, 4) || undefined,
              releaseDate: item.release_date || item.first_air_date || undefined,
              playerUrl: isSeries
                ? `https://v1.watchplay.shop/tvshow/${item.id}/1/1`
                : `https://v1.watchplay.shop/movie/${item.id}`,
            };
          });
        const items = filterPersonalRecommendations(cards, excludeAtFetch);
        const rawSeedTitle = seedType === 'series'
          ? stripSeriesEpisodeSuffix(seed.title || '') || seed.title || ''
          : seed.title || '';
        const seedTitle = rawSeedTitle.trim().length > 42
          ? `${rawSeedTitle.trim().slice(0, 42).trimEnd()}…`
          : rawSeedTitle.trim();
        if (seedTitle && items.length >= 4) {
          if (!cancelled) setBecauseRow({ seedKey: personalTitleKey(seed) || '', seedTitle, items });
          return;
        }
        if (seedTitle && items.length >= 3 && (!best || items.length > best.items.length)) {
          best = { seedKey: personalTitleKey(seed) || '', seedTitle, items };
        }
      }
      if (!cancelled) setBecauseRow(best);
    })();
    return () => { cancelled = true; };
    // Sementes/exclusões são derivadas da assinatura; refetch só quando
    // a semente muda (o filtro final abaixo reaplica exclusões atuais).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [becauseSeedSignature]);

  const becauseItems = React.useMemo(() => {
    if (!becauseRow || !hasPersonalHistory) return [] as any[];
    if (!becauseSeeds.some(seed => personalTitleKey(seed) === becauseRow.seedKey)) return [] as any[];
    const excludeNow = new Set<string>([
      ...personalTitleKeys(personalHistory),
      ...personalFavoriteIds.flatMap(id => [`movie:${id}`, `series:${id}`]),
      ...displayedPersonalKeys,
      ...personalTitleKeys(newEpisodeItems),
    ]);
    const items = filterPersonalRecommendations(becauseRow.items, excludeNow);
    return items.length >= 3 ? items : [];
  }, [becauseRow, becauseSeeds, hasPersonalHistory, personalHistory, personalFavoriteIds, displayedPersonalKeys, newEpisodeItems]);

  // Perfil criança: enriquece a classificação dos cards visíveis de
  // todas as fileiras (Porque você assistiu, Novos episódios, Mais
  // Assistidos, Lançamentos, hero...) — mapper de listagem não traz
  // certification e o filtro kids descartava tudo sem prova. Lote
  // com cache (enrichItemsCertification); tentado uma vez por título
  // nesta sessão, sem afrouxar a regra (sem classificação = fora).
  useEffect(() => {
    if (!kidsProfile) return;
    const candidates: any[] = [];
    const seen = new Set<string>();
    const collect = (list: any[]) => {
      for (const item of list || []) {
        if (!item || item.certification) continue;
        // rating curado em formato de classificação já prova (estático)
        if (typeof item.rating === 'string' && /^(L|LIVRE|\d{1,2})$/i.test(item.rating.trim())) continue;
        const id = Number(item.tmdbId || item.id);
        if (!Number.isInteger(id) || id <= 0) continue;
        const type = item.mediaType === 'series' || item.type === 'series' || item.type === 'tv' ? 'series' : 'movie';
        const key = `${type === 'series' ? 'tv' : 'movie'}:${id}`;
        // Tentativa única prendia o título fora do kids a sessão
        // inteira por falha transitória: re-tenta após 10min.
        const attemptedAt = kidsCertAttemptedRef.current.get(key) || 0;
        if (seen.has(key) || kidsCertifications[key]) continue;
        if (attemptedAt && Date.now() - attemptedAt < 10 * 60 * 1000) continue;
        seen.add(key);
        candidates.push({ ...item, id, tmdbId: id, type });
        if (candidates.length >= 80) return;
      }
    };
    collect(heroItems);
    collect(personalContinueItems);
    collect(newEpisodeItems);
    collect(becauseItems);
    collect(displayedMostWatched);
    collect(displayedKidsItems);
    collect(movieReleases);
    collect(seriesReleases);
    collect(animeReleases);
    collect(doramaReleases);
    collect(displayedLgbtItems);
    if (!candidates.length) return;
    for (const item of candidates) {
      kidsCertAttemptedRef.current.set(`${item.type === 'series' ? 'tv' : 'movie'}:${item.id}`, Date.now());
    }
    let cancelled = false;
    void enrichItemsCertification(candidates).then((enriched) => {
      if (cancelled) return;
      const found: Record<string, string> = {};
      for (const item of enriched) {
        if (item.certification) {
          found[`${item.type === 'series' ? 'tv' : 'movie'}:${item.id}`] = item.certification;
        }
      }
      if (Object.keys(found).length) {
        setKidsCertifications((prev) => ({ ...prev, ...found }));
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [kidsProfile, heroItems, personalContinueItems, newEpisodeItems, becauseItems,
      displayedMostWatched, displayedKidsItems, movieReleases, seriesReleases,
      animeReleases, doramaReleases, displayedLgbtItems, kidsCertifications]);

  // Pré-aquece no BYSE o item #1 de "Continuar Assistindo" logo ao abrir a Home
  useEffect(() => {
    const first = continueWatchingList[0];
    if (!first || first.isAnime || first.serverKey === 'srv_anidigital' || first.serverKey === 'srv_meusanimes') return;
    const targetId = Number(first.tmdbId || first.id);
    if (!Number.isInteger(targetId) || targetId < 1) return;
    const isSeries = (first.mediaType || first.type) === 'series' || first.type === 'tv';
    triggerBysePrewarm({
      id: targetId,
      type: isSeries ? 'tv' : 'movie',
      season: isSeries ? (Number(first.season) || 1) : undefined,
      episode: isSeries ? (Number(first.episodeNumber) || 1) : undefined,
      name: String(first.title || ''),
      debounceMs: 600,
      priority: 'low',
    });
  }, [continueWatchingList]);

  // Pré-aquece no BYSE o top da Home (hero + primeiros de "10 Mais Assistidos",
  // máx. 3): especulativo, em idle, 1 por vez e prioridade 'background' — nunca
  // compete com hover/detalhes (low) nem com próximo episódio/player (high);
  // se algo mais importante estiver aquecendo, o candidato espera e tenta de
  // novo poucas vezes. SmartTV fraco / economia de dados ficam de fora, e a
  // memória de aquecido (2h) evita repetir título já quente.
  const homePrewarmCandidates = React.useMemo(
    () => selectHomeBysePrewarmCandidates({
      heroItems,
      rowItems: mostWatchedItems,
      historyItems: continueWatchingList,
      limit: 3,
    }),
    [heroItems, mostWatchedItems, continueWatchingList]
  );
  const homePrewarmSignature = homePrewarmCandidates.map((c) => c.key).join('|');
  useEffect(() => {
    if (!homePrewarmCandidates.length || isOverlayActive) return;
    if (typeof navigator !== 'undefined' && shouldSkipHomeBysePrewarm({
      userAgent: navigator.userAgent,
      saveData: Boolean((navigator as any).connection?.saveData),
    })) return;

    let cancelled = false;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let wakeWait: (() => void) | null = null;

    // Espera ocioso (requestIdleCallback com fallback) sem travar a fila:
    // o timeout garante andamento mesmo em página sempre ocupada.
    const waitIdle = (timeoutMs: number) => new Promise<void>((resolve) => {
      wakeWait = resolve;
      if (typeof window !== 'undefined' && typeof (window as any).requestIdleCallback === 'function') {
        idleId = (window as any).requestIdleCallback(() => { idleId = null; resolve(); }, { timeout: timeoutMs });
      } else {
        timerId = setTimeout(() => { timerId = null; resolve(); }, Math.min(timeoutMs, 1500));
      }
    });
    const waitDelay = (ms: number) => new Promise<void>((resolve) => {
      wakeWait = resolve;
      timerId = setTimeout(() => { timerId = null; resolve(); }, ms);
    });

    void (async () => {
      // Idle inicial generoso: hero/LCP e o Continuar Assistindo vêm antes.
      await waitIdle(5000);
      let pauses = 0;
      for (const candidate of homePrewarmCandidates) {
        while (!cancelled) {
          if (typeof document !== 'undefined' && document.hidden) {
            if (++pauses > 3) return;
            await waitDelay(5000);
            continue;
          }
          const result = await triggerBysePrewarm({
            id: candidate.id,
            type: candidate.type,
            season: candidate.season,
            episode: candidate.episode,
            name: candidate.name,
            debounceMs: 0,
            priority: 'background',
          });
          // 'discarded' = hover/detalhes/player aquecendo algo mais
          // importante: espera e tenta o mesmo candidato de novo (limitado).
          if (result !== 'discarded') break;
          if (++pauses > 3) return;
          await waitDelay(5000);
          await waitIdle(3000);
        }
        if (cancelled) return;
        await waitIdle(3000);
      }
    })();

    return () => {
      cancelled = true;
      if (idleId !== null && typeof window !== 'undefined' && typeof (window as any).cancelIdleCallback === 'function') {
        (window as any).cancelIdleCallback(idleId);
      }
      if (timerId !== null) clearTimeout(timerId);
      wakeWait?.();
    };
    // homePrewarmCandidates é derivado da assinatura; depender do array
    // reiniciaria a fila a cada troca de identidade sem mudar os títulos.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [homePrewarmSignature, isOverlayActive]);

  // Busca automática do destaque e dos lançamentos recentes via TMDB
  useEffect(() => {
    let isMounted = true;
    // Busca automática dos destaques em alta (filmes e séries mais quentes e populares das plataformas)
    const fetchTopTrending = async () => {
      try {
        const [trendingAllRes, trendingTvRes, trendingMoviesRes, popularTvRes] = await Promise.all([
          getTrending('all', 'week').catch(() => null),
          getTrending('tv', 'week').catch(() => null),
          getTrending('movie', 'week').catch(() => null),
          getPopularSeries().catch(() => null)
        ]);

        const pool = [
          ...(trendingAllRes?.results || []),
          ...(trendingTvRes?.results || []),
          ...(trendingMoviesRes?.results || []),
          ...(popularTvRes?.results || [])
        ];

        if (pool.length > 0 && isMounted) {
          const seen = new Set<string>();
          // 1. Filtra por validade básica (sem checar disponibilidade ainda)
          // Dedupe tipado: filme e série de mesmo id são títulos distintos.
          const validItems = pool.filter((item: TMDBItem) => {
            const seenKey = `${item.media_type === 'tv' || item.first_air_date ? 'tv' : 'movie'}:${item.id}`;
            if (!item.id || seen.has(seenKey)) return false;
            seen.add(seenKey);
            return (
              item.backdrop_path &&
              item.backdrop_path.trim() !== "" &&
              (item.title || item.name) &&
              item.overview &&
              item.overview.trim().length > 15
            );
          });

          // 2. Particiona usando quickAvailabilityCheck (síncrono, sem rede)
          //    - 'available': tá no snapshot → definitivamente entra
          //    - 'unavailable': tá na blacklist → definitivamente NÃO entra
          //    - 'unknown': não tá no snapshot → precisa check live
          const definitelyAvailable: TMDBItem[] = [];
          const needsLiveCheck: TMDBItem[] = [];
          for (const item of validItems) {
            const status = quickAvailabilityCheck({
              id: item.id, title: item.title || item.name,
              type: item.media_type === 'tv' || item.first_air_date ? 'tv' : 'movie',
            });
            if (status === 'available') {
              definitelyAvailable.push(item);
            } else if (status === 'unknown') {
              needsLiveCheck.push(item);
            }
            // 'unavailable' é descartado
          }

          // 3. Confirmação unificada em lote leve: até 20 fora dos snapshots,
          // qualquer servidor homologado confirma (não só hosters)
          const itemsToCheck = needsLiveCheck.slice(0, 20);
          const confirmedIds = await checkLiveAvailabilityBatch(
            itemsToCheck.map((item) => {
              const isSeries = item.media_type === 'tv' || !!item.first_air_date || !!item.name;
              return { id: item.id, type: isSeries ? 'tv' : 'movie' };
            })
          );
          const liveConfirmed = itemsToCheck.filter((item) => {
              const isSeriesItem = item.media_type === 'tv' || !!item.first_air_date || !!item.name;
              return confirmedIds.has(`${isSeriesItem ? 'tv' : 'movie'}:${item.id}`);
            });

          // 4. Junta preservando o ranking do trending: confirmado
          //    pelo snapshot não fura a fila de quem o TMDB pôs na
          //    frente e confirmou no live check (antes o hero abria
          //    com o item do snapshot, não com o #1 do trending).
          const confirmedKeys = new Set<string>([
            ...definitelyAvailable.map((item) => `${item.media_type === 'tv' || item.first_air_date ? 'tv' : 'movie'}:${item.id}`),
            ...liveConfirmed.map((item) => `${item.media_type === 'tv' || item.first_air_date ? 'tv' : 'movie'}:${item.id}`),
          ]);
          const finalItems = validItems
            .filter((item) => confirmedKeys.has(`${item.media_type === 'tv' || item.first_air_date ? 'tv' : 'movie'}:${item.id}`))
            .slice(0, 7);

          // 5. Mapeia pra formato do carrossel
          const validTrending = finalItems.map((item: TMDBItem) => {
            const rawTitle = (item.title || item.name || "").trim();
            const isSeries = item.media_type === 'tv' || !!item.first_air_date || !!item.name;
            const year = Number.parseInt((item.release_date || item.first_air_date || "").substring(0, 4), 10) || undefined;
            const genres = getGenreNames(item.genre_ids || []);

            return {
              id: item.id,
              tmdbId: item.id,
              title: rawTitle.toUpperCase(),
              type: isSeries ? ('series' as const) : ('movie' as const),
              year,
              releaseDate: item.release_date || item.first_air_date || undefined,
              duration: isSeries ? "Série" : "Filme",
              rating: item.vote_average ? `${item.vote_average.toFixed(1)} ★` : undefined,
              quality: checkIsCam(rawTitle) ? "CAM" : "HD",
              audioHint: getAudioHint(item.id, isSeries ? 'tv' : 'movie') ?? undefined,
              genres: genres.slice(0, 3),
              genre_ids: item.genre_ids || [],
              adult: item.adult === true,
              original_language: item.original_language,
              synopsis: item.overview,
              description: item.overview,
              imageUrl: formatResponsiveBackdropUrl(item.backdrop_path),
              backdropUrl: formatResponsiveBackdropUrl(item.backdrop_path),
              posterUrl: formatImageUrl(item.poster_path, 'w500'),
              logoText: rawTitle.toUpperCase(),
              playerUrl: isSeries
                ? `https://v1.watchplay.shop/tvshow/${item.id}/1/1`
                : `https://v1.watchplay.shop/movie/${item.id}`
            };
          });

          if (validTrending.length > 0) {
            setHeroItems(validTrending);
            // Salva trending no localStorage pra próxima abertura do site
            // mostrar os últimos destaques imediatamente (sem flash dos
            // 4 hardcoded em data.ts). TTL 24h.
            try {
              localStorage.setItem(
                HERO_CACHE_KEY,
                JSON.stringify({
                  timestamp: Date.now(),
                  items: validTrending,
                })
              );
            } catch {}
          }
        }
      } catch (err) {
        console.warn("[HomePage] Erro ao sincronizar destaques automáticos:", err);
      } finally {
        if (isMounted) setHeroSettled(true);
      }
    };

    // Busca do Top 10 Mais Assistidos da plataforma (decidido pelos usuários)
    const fetchMostWatched = async () => {
      try {
        const res = await fetch("/api/most-watched");
        if (res.ok) {
          const data = await res.json();
          if (isMounted && data.success && Array.isArray(data.items)) {
            setMostWatchedCandidates(data.items);
          }
        }
      } catch (err) {
        console.error("Erro ao carregar mais assistidos dos usuários:", err);
      }
    };

    // Caminho crítico (acima da dobra): Hero + Mais Assistidos rodam imediatamente.
    fetchTopTrending();
    fetchMostWatched();

    return () => {
      isMounted = false;
    };
  }, [availabilitySnapshotVersion]);

  // Fileiras abaixo da dobra (Anime/Dorama/Kids/LGBT+): fetch de
  // verdade quando a seção se aproxima da tela. Antes fetchReleases
  // era definida e NUNCA chamada — as fileiras viviam eternas no
  // catálogo estático, e os refs do observer só existiam depois de
  // a seção já estar visível (render condicional), então nem o
  // observer disparava. Agora a fileira renderiza sempre (estático
  // como placeholder) e o observer liga o fetch dinâmico.
  const fetchedSectionsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const sectionKey = (name: string) => `${name}:${availabilitySnapshotVersion}`;
    const pendingAnime = showAnimeSection && !fetchedSectionsRef.current.has(sectionKey('anime'));
    const pendingDorama = showDoramaSection && !fetchedSectionsRef.current.has(sectionKey('dorama'));
    const pendingKids = showKidsSection && !fetchedSectionsRef.current.has(sectionKey('kids'));
    const pendingLgbt = showLgbtSection && !fetchedSectionsRef.current.has(sectionKey('lgbt'));
    if (!pendingAnime && !pendingDorama && !pendingKids && !pendingLgbt) return;
    if (pendingAnime) fetchedSectionsRef.current.add(sectionKey('anime'));
    if (pendingDorama) fetchedSectionsRef.current.add(sectionKey('dorama'));
    if (pendingKids) fetchedSectionsRef.current.add(sectionKey('kids'));
    if (pendingLgbt) fetchedSectionsRef.current.add(sectionKey('lgbt'));
    let isMounted = true;
    const fetchReleases = async () => {
    try {

      // Busca apenas o que é necessário
      const promises: Promise<any>[] = [];
      if (pendingAnime) promises.push(getAnimes().catch(() => null));
      if (pendingDorama) promises.push(getDoramas().catch(() => null));
      if (pendingKids) {
        promises.push(getKidsContent().catch(() => null));
        promises.push(getKidsSeries().catch(() => null));
      }
      if (pendingLgbt) {
        promises.push(getLgbtMovies(1).catch(() => null));
        promises.push(getLgbtMovies(2).catch(() => null));
        promises.push(getLgbtSeries(1).catch(() => null));
        promises.push(getLgbtSeries(2).catch(() => null));
      }

      const results = await Promise.all(promises);

      let resultIndex = 0;
      const animesRes = pendingAnime ? results[resultIndex++] : null;
      const doramasRes = pendingDorama ? results[resultIndex++] : null;
      const kidsMoviesRes = pendingKids ? results[resultIndex++] : null;
      const kidsSeriesRes = pendingKids ? results[resultIndex++] : null;
      const lgbtMovies1 = pendingLgbt ? results[resultIndex++] : null;
      const lgbtMovies2 = pendingLgbt ? results[resultIndex++] : null;
      const lgbtSeries1 = pendingLgbt ? results[resultIndex++] : null;
      const lgbtSeries2 = pendingLgbt ? results[resultIndex++] : null;

      const lgbtMoviesRaw = [
        ...(lgbtMovies1?.results || []),
        ...(lgbtMovies2?.results || [])
      ];
      const lgbtSeriesRaw = [
        ...(lgbtSeries1?.results || []),
        ...(lgbtSeries2?.results || [])
      ];

      if (isMounted) {
        // Processamento dinâmico de Animes
        if (pendingAnime && animesRes?.results && animesRes.results.length > 0) {
          const tmdbFiltered = animesRes.results
            .filter((a: TMDBItem) => 
              a.poster_path && 
              (a.name || a.title) && 
              isMediaAvailable({ id: a.id, title: a.name || a.title, type: 'series' })
            )
            .map((a: TMDBItem) => ({
              id: a.id,
              tmdbId: a.id,
              title: (a.name || a.title || "").toUpperCase(),
              imageUrl: formatImageUrl(a.poster_path, 'w500'),
              backdropUrl: formatResponsiveBackdropUrl(a.backdrop_path),
              type: 'series' as const,
              quality: "HD" as const,
              isAnime: true,
              genres: getGenreNames(a.genre_ids || []),
              genre_ids: a.genre_ids || [],
              adult: a.adult === true,
              original_language: a.original_language,
              rating: a.vote_average ? a.vote_average.toFixed(1) : undefined,
              year: a.first_air_date ? a.first_air_date.substring(0, 4) : undefined,
              playerUrl: `https://v2.watchplay.shop/tvshow/${a.id}/1/1`
            }));

          if (tmdbFiltered.length > 0) {
            setAnimeReleases(tmdbFiltered);
          }
        }

        // Processamento dinâmico de Doramas
        if (pendingDorama && doramasRes?.results && doramasRes.results.length > 0) {
          const tmdbFiltered = doramasRes.results
            .filter((d: TMDBItem) => d.poster_path && (d.name || d.title) && isMediaAvailable({ id: d.id, title: d.name || d.title, type: 'series' }))
            .map((d: TMDBItem) => ({
              id: d.id,
              tmdbId: d.id,
              title: (d.name || d.title || "").toUpperCase(),
              imageUrl: formatImageUrl(d.poster_path, 'w500'),
              backdropUrl: formatResponsiveBackdropUrl(d.backdrop_path),
              type: 'series' as const,
              quality: "HD" as const,
              isDorama: true,
              genres: getGenreNames(d.genre_ids || []),
              genre_ids: d.genre_ids || [],
              adult: d.adult === true,
              original_language: d.original_language,
              rating: d.vote_average ? d.vote_average.toFixed(1) : undefined,
              year: d.first_air_date ? d.first_air_date.substring(0, 4) : undefined,
              playerUrl: `https://v2.watchplay.shop/tvshow/${d.id}/1/1`
            }));

          if (tmdbFiltered.length > 0) {
            setDoramaReleases(tmdbFiltered);
          }
        }

        // Processamento dinâmico de Filmes e Animações Infantis (Área Kids)
        if (pendingKids && kidsMoviesRes?.results && kidsMoviesRes.results.length > 0) {
          const tmdbKidsMovies = kidsMoviesRes.results
            .filter((m: TMDBItem) => 
              m.poster_path && 
              (m.title || m.name) && 
              isMediaAvailable({ id: m.id, title: m.title || m.name, type: 'movie' }) &&
              isKidsSafe(m)
            )
            .map((m: TMDBItem) => ({
              id: m.id,
              tmdbId: m.id,
              title: (m.title || m.name || "").toUpperCase(),
              imageUrl: formatImageUrl(m.poster_path, 'w500'),
              backdropUrl: formatResponsiveBackdropUrl(m.backdrop_path),
              type: 'movie' as const,
              quality: checkIsCam(m.title || m.name) ? "CAM" : "HD",
              genres: getGenreNames(m.genre_ids || []),
              genre_ids: m.genre_ids || [],
              adult: m.adult === true,
              original_language: m.original_language,
              rating: m.vote_average ? m.vote_average.toFixed(1) : undefined,
              year: m.release_date ? m.release_date.substring(0, 4) : undefined,
              releaseDate: m.release_date || undefined,
              playerUrl: `https://v2.watchplay.shop/movie/${m.id}`
            }));

          if (tmdbKidsMovies.length > 0) {
            // Listagem não traz classification: sem enriquecer, o
            // perfil criança descartava a fileira dinâmica inteira.
            setKidsReleases(await enrichItemsCertification(tmdbKidsMovies));
          }
        }

        // Processamento dinâmico de Séries e Desenhos Infantis (Área Kids)
        if (pendingKids && kidsSeriesRes?.results && kidsSeriesRes.results.length > 0) {
          const tmdbKidsSeries = kidsSeriesRes.results
            .filter((s: TMDBItem) => 
              s.poster_path && 
              (s.name || s.title) && 
              isMediaAvailable({ id: s.id, title: s.name || s.title, type: 'series' }) &&
              isKidsSafe(s)
            )
            .map((s: TMDBItem) => ({
              id: s.id,
              tmdbId: s.id,
              title: (s.name || s.title || "").toUpperCase(),
              imageUrl: formatImageUrl(s.poster_path, 'w500'),
              backdropUrl: formatResponsiveBackdropUrl(s.backdrop_path),
              type: 'series' as const,
              quality: "HD" as const,
              genres: getGenreNames(s.genre_ids || []),
              genre_ids: s.genre_ids || [],
              adult: s.adult === true,
              original_language: s.original_language,
              rating: s.vote_average ? s.vote_average.toFixed(1) : undefined,
              year: s.first_air_date ? s.first_air_date.substring(0, 4) : undefined,
              playerUrl: `https://v2.watchplay.shop/tvshow/${s.id}/1/1`
            }));

          if (tmdbKidsSeries.length > 0) {
            setKidsSeriesReleases(await enrichItemsCertification(tmdbKidsSeries));
          }
        }

        // Processamento dinâmico de Filmes e Séries LGBT+
        if (pendingLgbt) {
          const seenLgbtMovies = new Set<number>();
          const tmdbLgbtMovies = lgbtMoviesRaw
            .filter((m: TMDBItem) => {
              if (!m?.id || seenLgbtMovies.has(m.id)) return false;
              seenLgbtMovies.add(m.id);
              return (
                hasTmdbArtwork(m) &&
                !!(m.title || m.name) &&
                isMediaAvailable({ id: m.id, title: m.title || m.name, type: 'movie' })
              );
            })
            .map((m: TMDBItem) => mapTmdbToLgbtCard(m, 'movie'))
            .filter((x): x is CatalogItem => x !== null);

          const seenLgbtSeries = new Set<number>();
          const tmdbLgbtSeries = lgbtSeriesRaw
            .filter((s: TMDBItem) => {
              if (!s?.id || seenLgbtSeries.has(s.id)) return false;
              seenLgbtSeries.add(s.id);
              return (
                hasTmdbArtwork(s) &&
                !!(s.name || s.title) &&
                isMediaAvailable({ id: s.id, title: s.name || s.title, type: 'series' })
              );
            })
            .map((s: TMDBItem) => mapTmdbToLgbtCard(s, 'tv'))
            .filter((x): x is CatalogItem => x !== null);

          if (tmdbLgbtMovies.length > 0) {
            setLgbtMovieReleases(tmdbLgbtMovies);
          }
          if (tmdbLgbtSeries.length > 0) {
            setLgbtSeriesReleases(tmdbLgbtSeries);
          }

          // Hidrata pôsteres portrait oficiais (w500) do catálogo curado LGBT+ que não veio no Discover
          const liveLgbtKeys = new Set<string>([
            ...tmdbLgbtMovies.map((item) => getLgbtItemKey(item)),
            ...tmdbLgbtSeries.map((item) => getLgbtItemKey(item))
          ]);
          const fallbackToHydrate = lgbtContent
            .filter(
              (item) =>
                isMediaAvailable(item) &&
                !liveLgbtKeys.has(getLgbtItemKey(item)) &&
                needsLgbtPosterHydration(item)
            )
            .slice(0, 14);

          if (fallbackToHydrate.length > 0) {
            Promise.all(
              fallbackToHydrate.map(async (item) => {
                const mediaType: 'movie' | 'tv' = item.type === 'series' ? 'tv' : 'movie';
                const details = await getDetails(item.tmdbId || item.id, mediaType).catch(() => null);
                return { key: getLgbtItemKey(item), details };
              })
            )
              .then((hydratedEntries) => {
                if (!isMounted) return;
                const nextMap: Record<string, TMDBDetails> = {};
                for (const entry of hydratedEntries) {
                  if (entry.details && entry.details.id && hasTmdbArtwork(entry.details)) {
                    nextMap[entry.key] = entry.details;
                  }
                }
                if (Object.keys(nextMap).length > 0) {
                  setHydratedLgbtDetails((prev) => ({ ...prev, ...nextMap }));
                }
              })
              .catch(() => {});
          }
        }
      }
    } catch (err) {
      console.error("Erro ao sincronizar lançamentos automáticos com TMDB:", err);
    }
  };
    void fetchReleases();
    return () => { isMounted = false; };
  }, [showAnimeSection, showDoramaSection, showKidsSection, showLgbtSection, availabilitySnapshotVersion]);

  // Observer das seções: refs existem desde o primeiro render
  // (fileira sempre montada com placeholder estático).
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const [key, setter] of [
      ["anime", setShowAnimeSection],
      ["dorama", setShowDoramaSection],
      ["kids", setShowKidsSection],
      ["lgbt", setShowLgbtSection],
    ] as const) {
      const cleanup = observeSection(key, setter);
      if (cleanup) cleanups.push(cleanup);
    }
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [observeSection]);

  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    let lastAttempt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      if (running || document.hidden || controller.signal.aborted) return;
      running = true;
      lastAttempt = Date.now();
      clearTimeout(retry);
      try {
        const results = await Promise.allSettled([
          loadHomeReleases('movie', controller.signal, items => { if (items.length >= 4 || items.length === 0) setMovieReleases(releaseCards(items, 'movie')); }),
          loadHomeReleases('tv', controller.signal, items => { if (items.length >= 4 || items.length === 0) setSeriesReleases(releaseCards(items, 'tv')); }),
        ]);
        // A transient TMDB failure must not leave the static fallback all session.
        if (!controller.signal.aborted && results.some(result => result.status === 'rejected')) retry = setTimeout(() => void refresh(), 60000);
      } finally { running = false; }
    };
    const onVisible = () => { if (!document.hidden && Date.now() - lastAttempt >= 60000) void refresh(); };
    // A fila inicial de lançamentos já começa hidratada pelo cache localStorage (readHomeReleases);
    // atrasa o refresh de rede em ~300ms para priorizar o Hero LCP no cold-boot.
    let cancelInitialRefresh: (() => void) | null = null;
    if (typeof window !== 'undefined' && typeof (window as any).requestIdleCallback === 'function') {
      const idleId = (window as any).requestIdleCallback(() => void refresh(), { timeout: 400 });
      cancelInitialRefresh = () => (window as any).cancelIdleCallback(idleId);
    } else {
      const bootTimer = setTimeout(() => void refresh(), 300);
      cancelInitialRefresh = () => clearTimeout(bootTimer);
    }
    const interval = setInterval(() => void refresh(), 10 * 60 * 1000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      controller.abort(); cancelInitialRefresh?.(); clearInterval(interval); clearTimeout(retry);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
    // Snapshot runtime novo revalida lançamentos (mortos saem, novos entram)
  }, [availabilitySnapshotVersion]);

  // Hero retoma: se o destaque tem progresso, o CTA vira "Continuar T:E"
  // (ou próximo episódio, se concluiu) e o clique não força T1E1 — quem
  // resolve posição/episódio é o openPlayer consultando o histórico.
  const heroHistoryEntry = heroItem
    ? findHistoryEntry(
        getPlaybackHistory(),
        { tmdbId: heroItem.tmdbId || heroItem.id, imdbId: heroItem.imdbId },
        heroItem.type === 'series' ? 'series' : 'movie',
      )
    : null;
  const heroResumeTarget = heroHistoryEntry
    ? resolveResumeTarget(heroHistoryEntry, { mediaType: heroItem?.type })
    : null;
  const heroHasResume = Boolean(
    heroResumeTarget && (heroResumeTarget.kind === 'resume' || heroResumeTarget.kind === 'next-episode')
  );
  const heroRemaining = heroHistoryEntry && heroResumeTarget?.kind === 'resume'
    ? formatRemainingTime(resumeRemainingSeconds(heroHistoryEntry))
    : null;
  const heroRatingValue = typeof heroItem?.rating === 'string' && heroItem.rating.includes('★')
    ? Number.parseFloat(heroItem.rating)
    : Number.NaN;
  const heroCtaLabel = heroHasResume
    ? heroItem?.type === 'series' && heroResumeTarget?.season && heroResumeTarget?.episode
      ? `${heroResumeTarget.kind === 'next-episode' ? 'Próximo' : 'Continuar'} T${heroResumeTarget.season}:E${heroResumeTarget.episode}${heroRemaining ? ` • restam ${heroRemaining}` : ''}`
      : `Continuar${heroRemaining ? ` • restam ${heroRemaining}` : ''}`
    : heroItem?.type === 'series' ? 'Assistir Série' : 'Assistir Filme';

  return (
    <>
      {/* FEATURED / HERO SECTION */}
      <section
        ref={heroSectionRef}
        onTouchStart={handleHeroTouchStart}
        onTouchMove={handleHeroTouchMove}
        onTouchEnd={handleHeroTouchEnd}
        className={heroUnavailable
          ? "hidden"
          : "relative w-full min-h-[85vh] md:min-h-[88vh] lg:min-h-[92vh] flex flex-col justify-end flex-shrink-0 select-none group/hero touch-pan-y"}
      >
        {isHeroLoading ? (
          // ─── SKELETON LOADING ───
          // Mostra placeholder animado enquanto fetchTopTrending não completa
          // (primeira visita do user ou após 24h sem abrir). Substitui os 4
          // itens hardcoded em data.ts (Homem-Aranha/Deadpool/Casa Dragão/Fallout).
          <div className="absolute inset-0 bg-[#0a0a0a]">
            {/* Placeholder do backdrop */}
            <div className="absolute inset-0 bg-gradient-to-b from-neutral-900 via-neutral-950 to-[#0a0a0a]" />
            {/* Placeholder do conteúdo */}
            <div className="relative z-10 w-full flex flex-col justify-end flex-1 px-6 md:px-20 pt-28 sm:pt-32 md:pt-36 pb-8 md:pb-12">
              <div className="mt-auto flex flex-col items-center md:items-start text-center md:text-left">
                {/* Placeholder do título */}
                <div className="h-10 sm:h-12 md:h-16 w-3/4 max-w-md rounded-lg bg-white/10 pi-site-skeleton mb-3" />
                <div className="h-8 sm:h-10 md:h-12 w-1/2 max-w-sm rounded-lg bg-white/10 pi-site-skeleton mb-5" />
                {/* Placeholder dos meta details */}
                <div className="flex items-center gap-2 mb-3">
                  <div className="h-4 w-12 rounded bg-white/10 pi-site-skeleton" />
                  <div className="h-4 w-10 rounded bg-white/10 pi-site-skeleton" />
                  <div className="h-4 w-16 rounded bg-white/10 pi-site-skeleton" />
                </div>
                {/* Placeholder dos genres */}
                <div className="flex items-center gap-2 mb-5">
                  <div className="h-6 w-20 rounded-md bg-white/10 pi-site-skeleton" />
                  <div className="h-6 w-24 rounded-md bg-white/10 pi-site-skeleton" />
                  <div className="h-6 w-16 rounded-md bg-white/10 pi-site-skeleton" />
                </div>
                {/* Placeholder da descrição */}
                <div className="w-full md:max-w-2xl space-y-2 mb-6">
                  <div className="h-4 w-full rounded bg-white/10 pi-site-skeleton" />
                  <div className="h-4 w-11/12 rounded bg-white/10 pi-site-skeleton" />
                  <div className="h-4 w-9/12 rounded bg-white/10 pi-site-skeleton" />
                </div>
                {/* Placeholder dos botões */}
                <div className="flex items-center gap-3">
                  <div className="h-12 w-32 rounded-lg bg-orange-600/30 pi-site-skeleton" />
                  <div className="h-12 w-24 rounded-lg bg-white/10 pi-site-skeleton" />
                </div>
              </div>
            </div>
          </div>
        ) : (
        <>
        {/* Background em camadas (LCP com <img>, fetchPriority="high"):
            capa anterior embaixo, nova entra com fade ao carregar —
            nunca cai pra tela preta entre destaques. */}
        {heroBackdrop?.prev && (
          <img
            key={`prev-${heroBackdrop.prev.key}`}
            src={heroBackdrop.prev.src}
            srcSet={heroBackdrop.prev.srcSet}
            sizes="100vw"
            alt=""
            aria-hidden="true"
            decoding="async"
            className="absolute inset-0 w-full h-full object-cover object-top pointer-events-none select-none"
          />
        )}
        <img
          key={heroBackdrop?.key ?? heroItem!.id}
          src={heroBackdrop?.src ?? heroItem!.imageUrl}
          srcSet={heroBackdrop?.srcSet ?? buildBackdropSrcSet(heroItem!.imageUrl)}
          sizes="100vw"
          alt={heroItem!.title}
          fetchPriority="high"
          decoding="async"
          ref={(img) => {
            // Capa já em cache pode completar antes do onLoad ligar:
            // sem isto ela ficaria presa em opacity-0 sobre a anterior.
            if (img?.complete && img.naturalWidth > 0) {
              setHeroBackdrop((cur) => (cur && !cur.loaded ? { ...cur, loaded: true } : cur));
            }
          }}
          onLoad={() => setHeroBackdrop((cur) => (cur && !cur.loaded ? { ...cur, loaded: true } : cur))}
          onError={() => setHeroBackdrop((cur) => (cur ? { ...cur, loaded: true, prev: null } : cur))}
          className={`absolute inset-0 w-full h-full object-cover object-top motion-safe:transition-opacity motion-safe:duration-700 ease-out pointer-events-none select-none ${heroBackdrop && !heroBackdrop.loaded ? "opacity-0" : "opacity-100"}`}
        />
        {/* Gradients to blend with background */}
        <div className="absolute inset-0 bg-gradient-to-t from-[#0a0a0a] via-[#0a0a0a]/60 to-black/40 pointer-events-none"></div>
        {/* Topo imersivo: capa continua sob a status bar; gradiente só p/ legibilidade dos ícones */}
        <div className="absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-black/60 via-black/25 to-transparent pointer-events-none"></div>
        <div className="absolute inset-0 bg-gradient-to-r from-[#0a0a0a]/90 via-[#0a0a0a]/40 to-transparent hidden md:block pointer-events-none"></div>

        {/* Botões Laterais de Navegação do Destaque (Desktop & Tablet) */}
        {visibleHeroItems.length > 1 && (
          <>
            <button
              onClick={() => setHeroIndex(prev => (prev - 1 + visibleHeroItems.length) % visibleHeroItems.length)}
              className="hidden md:flex absolute left-4 top-1/2 -translate-y-1/2 z-30 w-11 h-11 rounded-full bg-black/60 hover:bg-orange-600 text-white items-center justify-center backdrop-blur-md border border-white/10 opacity-0 [@media(hover:hover)]:group-hover/hero:opacity-100 focus-visible:opacity-100 transition-[opacity,background-color,transform] motion-reduce:transition-none cursor-pointer motion-safe:[@media(hover:hover)]:hover:scale-110 shadow-xl"
              aria-label="Destaque anterior"
            >
              <ChevronLeft className="w-6 h-6 stroke-[2.5]" />
            </button>
            <button
              onClick={() => setHeroIndex(prev => (prev + 1) % visibleHeroItems.length)}
              className="hidden md:flex absolute right-4 top-1/2 -translate-y-1/2 z-30 w-11 h-11 rounded-full bg-black/60 hover:bg-orange-600 text-white items-center justify-center backdrop-blur-md border border-white/10 opacity-0 [@media(hover:hover)]:group-hover/hero:opacity-100 focus-visible:opacity-100 transition-[opacity,background-color,transform] motion-reduce:transition-none cursor-pointer motion-safe:[@media(hover:hover)]:hover:scale-110 shadow-xl"
              aria-label="Próximo destaque"
            >
              <ChevronRight className="w-6 h-6 stroke-[2.5]" />
            </button>
          </>
        )}

        {/* Content (Fluxo normal relativo com mt-auto para nunca ultrapassar o topo).
            Key por slide: título/meta/CTA entram com hero-in a cada troca,
            acompanhando o crossfade do backdrop (skeleton -> conteúdo idem). */}
        <div className="relative z-10 w-full flex flex-col justify-end flex-1 px-6 md:px-20 pt-28 sm:pt-32 md:pt-36 pb-8 md:pb-12">
          <div
            key={`hero-content-${heroItem?.type || 'movie'}-${heroItem?.tmdbId || heroItem?.id || heroItem?.title || 'slide'}`}
            className="pi-site-hero-in mt-auto flex flex-col items-center md:items-start text-center md:text-left"
          >
            {/* Logo / Title area for Hero */}
            <h1 className="text-3xl sm:text-4xl md:text-5xl lg:text-6xl font-black text-white tracking-tighter mb-2.5 md:mb-3 leading-[0.95] drop-shadow-[0_4px_20px_rgba(0,0,0,0.9)]">
              {(heroItem?.logoText || heroItem?.title || '').split('\n').map((line: string, i: number) => (
                <span key={i} className="block">{line}</span>
              ))}
            </h1>

            {/* Tag de Imagem de Cinema (CAM) */}
            {isCamForItem(heroItem) && (
              <div className="mb-3 flex items-center">
                <span className="px-3 py-1 bg-amber-500/25 text-amber-300 border border-amber-500/50 rounded-full text-xs font-black uppercase tracking-wider flex items-center gap-1.5 shadow-[0_0_15px_rgba(245,158,11,0.3)]">
                  <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse"></span>
                  CAM • Imagem de Cinema
                </span>
              </div>
            )}

            {/* Meta details */}
            <div className="flex items-center gap-2 sm:gap-3 text-xs sm:text-sm md:text-base font-medium text-neutral-300 mb-3 flex-wrap justify-center md:justify-start">
              {heroItem?.year && <span>{heroItem.year}</span>}
              {heroItem?.duration && (
                <div className="flex items-center gap-[2px]">
                  <Tv className="w-4 h-4 mr-1 opacity-70" />
                  <span>{heroItem.duration}</span>
                </div>
              )}
              {Number.isFinite(heroRatingValue) && heroRatingValue > 0 && (
                <span className="flex items-center gap-1 text-orange-500 font-bold">
                  <Star className="w-4 h-4 fill-orange-500" />
                  {heroRatingValue.toFixed(1).replace('.', ',')}
                </span>
              )}
            </div>

            {/* Genres */}
            <div className="flex items-center gap-2 sm:gap-2.5 mb-4 md:mb-5 flex-wrap justify-center md:justify-start">
              {(heroItem?.genres || []).map((g: string) => (
                <span key={g} className="px-2.5 sm:px-3 py-1 bg-white/10 backdrop-blur-md border border-white/10 rounded-md text-xs font-semibold text-neutral-200">
                  {g}
                </span>
              ))}
            </div>

            {/* Description */}
            <p className="text-sm md:text-base lg:text-lg text-neutral-300 max-w-[90%] md:max-w-2xl leading-relaxed mb-6 md:mb-8 line-clamp-4 md:line-clamp-none">
              {heroItem?.synopsis || (heroItem as any)?.description}
            </p>

            {/* Actions & Carousel Indicators */}
            <div className="flex flex-col md:flex-row items-center justify-between gap-4 w-full">
              <div className="flex items-center gap-2.5 sm:gap-4 w-full md:w-auto justify-center md:justify-start max-w-full min-w-0">
                <button 
                  tabIndex={0}
                  role="button"
                  data-tv-primary="true"
                  onClick={() => kidsProfile
                    ? onItemClick(heroItem?.id || 0, heroItem)
                    : onPlay?.(
                    heroItem?.title,
                    heroItem?.playerUrl || (heroItem?.type === 'series' ? `https://v1.watchplay.shop/tvshow/${heroItem?.id}/1/1` : `https://v1.watchplay.shop/movie/${heroItem?.id}`),
                    heroItem?.type || 'movie',
                    heroItem?.tmdbId || heroItem?.id,
                    heroItem?.imdbId,
                    // Sem S/E forçado: openPlayer retoma do histórico
                    // (ou estreia T1E1 se não houver progresso).
                    undefined,
                    undefined,
                    heroItem?.quality,
                    isCamForItem(heroItem),
                    undefined,
                    false,
                    heroItem?.imageUrl,
                    heroItem?.imageUrl,
                    heroItem?.posterUrl
                  )}
                  className="flex-[3] md:flex-none min-w-0 flex items-center justify-center gap-2 bg-orange-600 hover:bg-orange-500 text-white font-bold py-3 md:py-4 px-3 sm:px-8 rounded-xl transition-all shadow-[0_0_20px_rgba(234,88,12,0.4)] hover:shadow-[0_0_30px_rgba(234,88,12,0.6)] cursor-pointer text-[13px] sm:text-sm md:text-base whitespace-nowrap active:scale-95"
                >
                  <Play className="w-5 h-5 fill-current shrink-0" />
                  <span className="truncate min-w-0">{heroCtaLabel}</span>
                </button>
                <button 
                  tabIndex={0}
                  role="button"
                  onClick={() => onItemClick(heroItem?.id || 0, heroItem)}
                  className="flex-[2] md:flex-none min-w-0 flex items-center justify-center gap-2 bg-neutral-800/80 hover:bg-neutral-700 backdrop-blur-md text-white font-semibold py-3 md:py-4 px-3 sm:px-8 rounded-xl transition-all border border-neutral-700 cursor-pointer text-[13px] sm:text-sm md:text-base whitespace-nowrap active:scale-95"
                >
                  <Info className="w-5 h-5 shrink-0" />
                  <span className="truncate min-w-0">Mais Detalhes</span>
                </button>
              </div>

              {/* Indicadores de Destaques / Capas do Carrossel Hero */}
              {visibleHeroItems.length > 1 && (
                <div className="flex items-center gap-2 pt-2 md:pt-0">
                  {visibleHeroItems.map((item, idx) => (
                    <button
                      key={`hero-ind-${item.id || idx}`}
                      tabIndex={-1}
                      onClick={() => setHeroIndex(idx)}
                      className={`h-2 rounded-full transition-[width,background-color] duration-300 motion-reduce:transition-none cursor-pointer ${
                        idx === heroIndex % Math.max(1, visibleHeroItems.length)
                          ? "w-8 bg-orange-500 shadow-lg shadow-orange-500/50" 
                          : "w-2 bg-white/30 hover:bg-white/60"
                      }`}
                      aria-label={`Ir para destaque ${idx + 1}`}
                      title={item.title}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
        </>
        )}
      </section>

      {/* STRIPES / CONTENT ZONES */}
      <main className="flex-1 w-full bg-[#0a0a0a] pb-24 md:pb-12 z-20 relative px-3 sm:px-4 md:px-12 space-y-10 md:space-y-12">
        {/* Providers */}
        <section className="w-full max-w-full flex justify-center">
          <div 
            className="grid grid-cols-2 sm:grid-cols-3 md:flex md:flex-wrap md:justify-center gap-2.5 sm:gap-3 md:gap-3.5 w-full items-center"
          >
            {providers.map((p, providerIdx) => {
              const logoInfo = PROVIDER_LOGOS[p];
              // Ímpar de cards: o último ocupa a linha inteira no grid
              // (celular 2 col / sm 3 col) em vez de sobrar cortado na
              // esquerda; md+ é flex-wrap centralizado, largura normal.
              const isOddLast = providers.length % 2 === 1 && providerIdx === providers.length - 1;

              return (
                <button
                  key={p}
                  tabIndex={0} role="button" onClick={() => onProviderSelect(p)}
                  style={{ "--pi-delay": `${Math.min(280, providerIdx * 40)}ms` } as React.CSSProperties}
                  className={`pi-site-card-in group w-full md:w-[135px] lg:w-[150px] xl:w-[150px] h-14 sm:h-16 md:h-18 lg:h-20 px-3 sm:px-4 md:px-5 backdrop-blur-md border rounded-xl sm:rounded-2xl flex items-center justify-center transition-all bg-white/5 hover:bg-white/10 border-white/5 hover:border-orange-500/30 cursor-pointer shadow-sm active:scale-95 ${isOddLast ? "col-span-2 sm:col-span-3 md:col-auto" : ""}`}
                >
                  {logoInfo ? (
                    <img
                      src={logoInfo.url}
                      alt={p}
                      loading="lazy"
                      decoding="async"
                      className={`${logoInfo.customClass || "h-5 md:h-7"} max-w-full object-contain transition-transform duration-300 motion-reduce:transition-none motion-safe:[@media(hover:hover)]:group-hover:scale-110`}
                      style={{ filter: logoInfo.filter }} 
                    />
                  ) : (
                    <span className="font-black text-lg text-neutral-300 tracking-tight">{p}</span>
                  )}
                </button>
              );
            })}
          </div>
        </section>

        {/* Destaque TV Ao Vivo & Futebol e Sagas */}
        {onNavigateToLiveTv && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section
              style={{ "--pi-delay": "60ms" } as React.CSSProperties}
              className="pi-site-row-in relative rounded-3xl overflow-hidden border border-orange-500/25 bg-gradient-to-r from-neutral-950 via-neutral-900 to-orange-950/40 p-6 shadow-2xl group"
            >
              <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6 relative z-10 h-full">
                <div className="flex items-center gap-4 md:gap-5">
                  <div className="w-14 h-14 md:w-16 md:h-16 rounded-2xl bg-orange-600/20 border border-orange-500/40 flex items-center justify-center text-orange-500 shrink-0 shadow-lg shadow-orange-600/20 group-hover:scale-105 transition-transform">
                    <Radio className="w-7 h-7 text-red-500 animate-pulse" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                      <span className="flex items-center gap-1 text-[9px] font-black uppercase px-2.5 py-0.5 rounded-full bg-red-600 text-white tracking-widest shadow-md">
                        <span className="w-1.5 h-1.5 rounded-full bg-white animate-ping"></span>
                        AO VIVO
                      </span>
                      <h3 className="text-white font-black text-lg md:text-xl tracking-tight">
                        TV Ao Vivo & Esportes
                      </h3>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-400 border border-orange-500/30">
                        Premiere • SporTV
                      </span>
                    </div>
                    <p className="text-xs md:text-sm text-neutral-400 max-w-xl leading-relaxed">
                      Acompanhe partidas de futebol ao vivo, transmissões do Brasileirão, canais abertos, notícias e programação 24h.
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-3 w-full md:w-auto">
                  <button
                    onClick={onNavigateToLiveTv}
                    className="flex-1 md:flex-initial flex items-center justify-center gap-2.5 px-6 py-3.5 rounded-2xl bg-orange-600 hover:bg-orange-500 text-white font-bold text-xs md:text-sm transition-all shadow-lg shadow-orange-600/30 motion-safe:[@media(hover:hover)]:hover:scale-105 cursor-pointer"
                  >
                    <Play className="w-4 h-4 fill-white" />
                    Assistir TV Ao Vivo
                  </button>
                </div>
              </div>
            </section>

            {onNavigateToSagas && (
              <section
                style={{ "--pi-delay": "120ms" } as React.CSSProperties}
                className="pi-site-row-in relative rounded-3xl overflow-hidden border border-blue-500/25 bg-gradient-to-r from-neutral-950 via-neutral-900 to-blue-950/40 p-6 shadow-2xl group"
              >
                <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-6 relative z-10 h-full">
                  <div className="flex items-center gap-4 md:gap-5">
                    <div className="w-14 h-14 md:w-16 md:h-16 rounded-2xl bg-blue-600/20 border border-blue-500/40 flex items-center justify-center text-blue-500 shrink-0 shadow-lg shadow-blue-600/20 group-hover:scale-105 transition-transform">
                      <Film className="w-7 h-7 text-blue-500" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2 mb-1.5 flex-wrap">
                        <span className="flex items-center gap-1 text-[9px] font-black uppercase px-2.5 py-0.5 rounded-full bg-blue-600 text-white tracking-widest shadow-md">
                          NOVO
                        </span>
                        <h3 className="text-white font-black text-lg md:text-xl tracking-tight">
                          Sagas de Filmes
                        </h3>
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-400 border border-blue-500/30">
                          Harry Potter • Star Wars
                        </span>
                      </div>
                      <p className="text-xs md:text-sm text-neutral-400 max-w-xl leading-relaxed">
                        Assista as melhores franquias do cinema organizadas em ordem cronológica para maratonar sem parar.
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 w-full md:w-auto">
                    <button
                      onClick={onNavigateToSagas}
                      className="flex-1 md:flex-initial flex items-center justify-center gap-2.5 px-6 py-3.5 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs md:text-sm transition-all shadow-lg shadow-blue-600/30 motion-safe:[@media(hover:hover)]:hover:scale-105 cursor-pointer"
                    >
                      <Play className="w-4 h-4 fill-white" />
                      Assista uma saga
                    </button>
                  </div>
                </div>
              </section>
            )}
          </div>
        )}

        {/* Continue Assistindo (Redesign Padrão Netflix com Indicador Slim 2px) */}
        {catalogFilter(personalContinueItems).length > 0 && (
          <ContinueWatchingRow
            items={catalogFilter(personalContinueItems)}
            onPlay={kidsProfile ? undefined : onPlay}
            onItemClick={onItemClick}
            onRemoveItem={handleRemoveHistoryItem}
            onMarkWatched={handleMarkHistoryWatched}
            onPosterError={handlePosterError}
            entranceDelayMs={150}
          />
        )}


        {/* Novos episódios das suas séries (favoritas + do histórico) */}
        {newEpisodeItems.length > 0 && (
          <ContentRow
            title="Novos episódios das suas séries"
            items={catalogFilter(newEpisodeItems)}
            entranceDelayMs={200}
            onItemClick={onItemClick}
          />
        )}

        {/* Porque você assistiu X (TMDB recommendations + similar) */}
        {becauseRow && becauseItems.length > 0 && (
          <ContentRow
            title={kidsProfile ? "Recomendado para você" : `Porque você assistiu ${becauseRow.seedTitle}`}
            items={catalogFilter(becauseItems)}
            entranceDelayMs={250}
            aspect="portait"
            onItemClick={onItemClick}
          />
        )}


        {/* Mais Assistidos (audiência real; sem dado verdadeiro, sem fileira) */}
        {displayedMostWatched.length > 0 && (
          <ContentRow
            title={displayedMostWatched.length >= 10 ? "10 Mais Assistidos" : "Mais Assistidos"}
            items={displayedMostWatched}
            isTop10
            entranceDelayMs={300}
            startNumber={1}
            onItemClick={onItemClick}
          />
        )}

        {/* Animações & Família (ref aqui: o observer lazy da seção Kids
            observa esta fileira; havia uma segunda idêntica mais abaixo) */}
        <div ref={(el) => { sectionRefs.current.kids = el; }}>
          <ContentRow
            title="Animações & Família"
            entranceDelayMs={300}
            items={catalogRowFilter(displayedKidsItems)}
            aspect="portait"
            onItemClick={onItemClick}
          />
        </div>

        {/* Lançamentos Filmes */}
        <ContentRow title="Lançamentos Filmes" entranceDelayMs={300} items={catalogRowFilter(movieReleases)} aspect="portait" onItemClick={onItemClick} />

        {/* Lançamentos Séries */}
        <ContentRow title="Lançamentos Séries" entranceDelayMs={300} items={catalogRowFilter(seriesReleases)} aspect="portait" onItemClick={onItemClick} />

        {/* Animes: placeholder estático até o fetch dinâmico (observer) */}
        <div ref={(el) => { sectionRefs.current.anime = el; }}>
          <ContentRow title="Animes" entranceDelayMs={300} items={catalogRowFilter(animeReleases)} aspect="portait" onItemClick={onItemClick} />
        </div>

        {/* Doramas: placeholder estático até o fetch dinâmico (observer) */}
        <div ref={(el) => { sectionRefs.current.dorama = el; }}>
          <ContentRow title="Doramas" entranceDelayMs={300} items={catalogRowFilter(doramaReleases)} aspect="portait" onItemClick={onItemClick} />
        </div>

        {/* LGBT+: placeholder estático até o fetch dinâmico (observer) */}
        <div ref={(el) => { sectionRefs.current.lgbt = el; }}>
          <ContentRow title="LGBT+" entranceDelayMs={300} items={catalogRowFilter(displayedLgbtItems)} aspect="portait" onItemClick={onItemClick} />
        </div>
      </main>
    </>
  );
}
