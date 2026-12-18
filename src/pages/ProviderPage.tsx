
import { FilterChip } from '../components/FilterChip';
import { providerCatalogs } from '../data';
import React, { useState, useEffect, useRef } from "react";
import { AnimatePresence } from "motion/react";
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

import { CatalogItem, checkIsCam, isMediaAvailable, WATCHPLAY_DORAMA_IDS, ensureRuntimeSnapshot, subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, getAudioHint, subscribeAudioHints, getAudioHintVersion } from "../utils/mediaUtils";
import { audioBadgeLabel, resolveAudioHint } from "../services/availabilityHints";
import { 
  searchMulti, 
  getDetails, 
  getSeasonDetails, 
  formatImageUrl,
  formatResponsiveBackdropUrl,
  formatPosterUrl,
  hasTmdbArtwork,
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
  catalogGenreChips,
  normalizeGenreForType,
  hasGenreName,
  enrichItemsCertification,
  getTrailer,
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
  getSeasonWatchedCount
} from "../services/watchedEpisodes";
import { getPlaybackHistory, PlaybackHistoryItem, removePlaybackItem } from "../services/playbackHistory";
import { filterForKidsProfile, useKidsProfile } from "../hooks/useKidsProfile";
import { CatalogPager, interleaveCatalogBlocks, paginationWindow } from "../services/catalogPaging";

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

export function ProviderPage({ 
  provider, 
  onBack, 
  onItemClick,
  onPlay 
}: { 
  provider: string, 
  onBack: () => void, 
  onItemClick: (id: number, item?: CatalogItem) => void,
  onPlay?: OnPlayHandler
}) {
  const initialCatalogs = providerCatalogs[provider] || [];
  
  // Inicial já no recorte padrão (séries c/ fonte): o catálogo cru
  // misturava filmes e títulos sem fonte enquanto o fetch não voltava.
  // Recorte de abertura é "ano corrente Lançamentos + séries": o
  // estático inicial respeita o ano, senão título antigo aparecia
  // sob o chip de lançamentos enquanto o fetch não voltava.
  const [items, setItems] = useState<CatalogItem[]>(
    () => initialCatalogs.filter(c => c.type === 'series' && isMediaAvailable(c)
      && Number(c.year) === new Date().getFullYear()));
  const [loading, setLoading] = useState<boolean>(true);
  // Abre direto nos lançamentos do ano (pedido do Near), não em Todos Gêneros.
  const [sortBy, setSortBy] = useState<'popularity.desc' | 'vote_average.desc' | 'first_air_date.desc'>('first_air_date.desc');
  const [filterType, setFilterType] = useState<'all' | 'movie' | 'series'>('series');
  const [filterGenre, setFilterGenre] = useState<string>('all');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [totalCount, setTotalCount] = useState<number>(0);
  // Snapshot runtime confirma título que o embutido ainda não tem (ex.:
  // novelas Globo via Saimo) e traz o selo de áudio: sem assinar, a grade
  // filtrava pela foto velha e nunca re-renderizava quando ele chegava.
  const snapshotVersion = React.useSyncExternalStore(subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, getAvailabilitySnapshotVersion);
  React.useSyncExternalStore(subscribeAudioHints, getAudioHintVersion, getAudioHintVersion);
  useEffect(() => { void ensureRuntimeSnapshot(); }, []);
  const kidsProfile = useKidsProfile();
  const gridSectionRef = useRef<HTMLDivElement>(null);
  const isInitialMount = useRef<boolean>(true);
  const prevProviderRef = useRef(provider);

  const scrollToGrid = () => {
    if (gridSectionRef.current) {
      const navOffset = 65;
      const elementPosition = gridSectionRef.current.getBoundingClientRect().top;
      const offsetPosition = elementPosition + window.pageYOffset - navOffset;
      window.scrollTo({
        top: Math.max(0, offsetPosition),
        behavior: 'smooth'
      });
    }
  };

  // Fetch from TMDB Discover API to get the real full catalog of this streaming.
  // Paginação por cursor com sobra (CatalogPager): nada pula entre
  // páginas e a união provider+network não duplica título entre elas.
  const pagerRef = useRef<{ key: string; pager: CatalogPager<CatalogItem> } | null>(null);
  const lastPageRef = useRef<number>(1);
  useEffect(() => {
    let isMounted = true;
    const providerChanged = prevProviderRef.current !== provider;
    prevProviderRef.current = provider;
    const effectivePage = providerChanged ? 1 : currentPage;
    const effectiveGenre = providerChanged ? 'all' : filterGenre;
    const effectiveSort = providerChanged ? 'first_air_date.desc' : sortBy;
    const effectiveType = providerChanged ? 'series' : filterType;
    if (providerChanged) {
      if (currentPage !== 1) setCurrentPage(1);
      if (filterGenre !== 'all') setFilterGenre('all');
      if (sortBy !== 'first_air_date.desc') setSortBy('first_air_date.desc');
      if (filterType !== 'series') setFilterType('series');
    }
    const today = new Date().toISOString().split('T')[0];
    const isReleases = effectiveSort === 'first_air_date.desc';
    const moviesSortBy = isReleases ? 'primary_release_date.desc' : effectiveSort;
    const genreId = effectiveGenre !== 'all' ? getGenreIdByName(effectiveGenre) : undefined;
    const releaseDateParam = isReleases ? today : undefined;
    // "2026 Lançamentos" é o ano corrente, não só ordenação por data:
    // sem o piso, páginas profundas mostravam título antigo sob o chip.
    const releaseDateGte = isReleases ? `${new Date().getFullYear()}-01-01` : undefined;
    const localFallback = (type?: 'movie' | 'series') => initialCatalogs.filter(c =>
      (!type || c.type === type) && isMediaAvailable(c) &&
      hasGenreName(c.genres, effectiveGenre) &&
      (!isReleases || Number(c.year) === new Date().getFullYear()));

    const mapProviderTmdbItem = (item: TMDBItem, itemType: 'movie' | 'series'): CatalogItem => {
      const poster = formatPosterUrl(item);
      return {
        id: item.id,
        tmdbId: item.id,
        title: (itemType === 'movie' ? item.title || item.name : item.name || item.title) || "Sem título",
        imageUrl: poster,
        posterUrl: poster,
        backdropUrl: formatResponsiveBackdropUrl(item.backdrop_path || item.poster_path),
        type: itemType,
        genres: getGenreNames(item.genre_ids || []),
        synopsis: item.overview || "Sinopse não disponível.",
        year: parseInt(((itemType === 'movie' ? item.release_date : item.first_air_date) || '').substring(0, 4)) || undefined,
        rating: item.vote_average ? `${item.vote_average.toFixed(1)} ★` : undefined,
        duration: itemType === 'movie' ? "Filme" : "Série",
        adult: item.adult === true,
        original_language: item.original_language,
        genre_ids: item.genre_ids || [],
        certification: item.certification,
        playerUrl: itemType === 'movie'
          ? `https://v1.watchplay.shop/movie/${item.id}`
          : `https://v1.watchplay.shop/tvshow/${item.id}/1/1`
      };
    };

    // Perfil criança: enriquece classificação dos candidatos e filtra
    // ANTES de entrar no buffer — a página enche com título kids de
    // verdade em vez de página adulta filtrada até esvaziar.
    const applyKidsGate = async (items: CatalogItem[]): Promise<CatalogItem[]> => {
      if (!kidsProfile) return items;
      const enriched = await enrichItemsCertification(items);
      return filterForKidsProfile(enriched, true);
    };

    const fetchTmdbPage = async (pg: number) => {
      if (effectiveType === 'movie') {
        const res = await getProviderMovies(provider, pg, moviesSortBy, releaseDateParam, genreId, releaseDateGte);
        const items = await applyKidsGate((res.results || [])
          .filter((m: TMDBItem) => hasTmdbArtwork(m) && (m.title || m.name) && isMediaAvailable({ id: m.id, title: m.title || m.name, type: 'movie' }))
          .map((m: TMDBItem) => mapProviderTmdbItem(m, 'movie')));
        return { items, totalPages: res.total_pages, totalResults: res.total_results, failed: !res.total_pages };
      }
      if (effectiveType === 'series') {
        const res = await getProviderSeries(provider, pg, effectiveSort, releaseDateParam, genreId, releaseDateGte);
        const items = await applyKidsGate((res.results || [])
          .filter((s: TMDBItem) => hasTmdbArtwork(s) && (s.name || s.title) && isMediaAvailable({ id: s.id, title: s.name || s.title, type: 'series' }))
          .map((s: TMDBItem) => mapProviderTmdbItem(s, 'series')));
        return { items, totalPages: res.total_pages, totalResults: res.total_results, failed: !res.total_pages };
      }
      // Todos: Romance não existe em TV — só filmes contribuem, em vez
      // de série filtrada por gênero impossível (grade só de filme
      // disfarçada) ou Drama rotulado de Romance.
      const romanceOnlyMovies = effectiveGenre === 'Romance';
      const [seriesRes, moviesRes] = await Promise.all([
        romanceOnlyMovies
          ? Promise.resolve(null)
          : getProviderSeries(provider, pg, effectiveSort, releaseDateParam, genreId, releaseDateGte),
        getProviderMovies(provider, pg, moviesSortBy, releaseDateParam, genreId, releaseDateGte),
      ]);
      const seriesItems = (seriesRes?.results || [])
        .filter((s: TMDBItem) => hasTmdbArtwork(s) && (s.name || s.title) && isMediaAvailable({ id: s.id, title: s.name || s.title, type: 'series' }))
        .map((s: TMDBItem) => mapProviderTmdbItem(s, 'series'));
      const movieItems = (moviesRes.results || [])
        .filter((m: TMDBItem) => hasTmdbArtwork(m) && (m.title || m.name) && isMediaAvailable({ id: m.id, title: m.title || m.name, type: 'movie' }))
        .map((m: TMDBItem) => mapProviderTmdbItem(m, 'movie'));
      const items = await applyKidsGate(interleaveCatalogBlocks(seriesItems, movieItems));
      return {
        items,
        totalPages: Math.max(seriesRes?.total_pages || 0, moviesRes.total_pages || 0),
        totalResults: (seriesRes?.total_results || 0) + (moviesRes.total_results || 0),
        failed: (!seriesRes?.total_pages && !romanceOnlyMovies) || !moviesRes.total_pages,
      };
    };

    const baseKey = [provider, effectiveType, effectiveGenre, effectiveSort, kidsProfile ? 'kids' : 'adult'].join('|');
    const queryKey = `${baseKey}|${snapshotVersion}`;
    if (!pagerRef.current || pagerRef.current.key !== queryKey) {
      const recorteChanged = !pagerRef.current || !pagerRef.current.key.startsWith(`${baseKey}|`);
      if (!recorteChanged && pagerRef.current) {
        // Só o snapshot mudou: preserva o buffer (página >1 não
        // esvazia), poda morto confirmado e revalida do início.
        pagerRef.current.pager.revalidate(fetchTmdbPage, (item) => isMediaAvailable(item));
        pagerRef.current = { key: queryKey, pager: pagerRef.current.pager };
      } else {
        pagerRef.current = {
          key: queryKey,
          pager: new CatalogPager(fetchTmdbPage, (item) => `${item.type}-${item.id}`),
        };
      }
      // Troca de filtro/plataforma: grade antiga sai e entra skeleton
      // (antes o recorte anterior ficava sob o chip novo). Snapshot
      // novo no mesmo recorte mantém a grade enquanto revalida; na
      // abertura o estático já filtrado pelo ano corrente pode ficar.
      if (recorteChanged && !isInitialMount.current) setItems([]);
    }
    if (lastPageRef.current !== effectivePage) {
      lastPageRef.current = effectivePage;
      setItems([]);
    }
    isInitialMount.current = false;
    setLoading(true);

    const loadProviderData = async () => {
      try {
        const slice = await pagerRef.current!.pager.getPage(effectivePage);
        if (!isMounted) return;
        if (slice.items.length > 0) {
          setItems(slice.items);
          setTotalPages(slice.totalPages);
          setTotalCount(slice.totalResults || slice.items.length);
        } else if (!slice.exhausted && effectivePage > 1 && slice.filledPages >= 1 && slice.filledPages < effectivePage) {
          // Salto além do varrido/falha transitória: volta pra última
          // página preenchida em vez de grade vazia; o cursor guarda
          // a posição e o próximo avanço continua a varredura.
          setTotalPages(Math.max(slice.totalPages, effectivePage));
          setCurrentPage(slice.filledPages);
        } else if (slice.exhausted && effectivePage > slice.totalPages && slice.totalPages >= 1) {
          // Estimativa de páginas passou do real: volta pra última.
          setTotalPages(slice.totalPages);
          setCurrentPage(slice.totalPages);
        } else if (effectivePage === 1) {
          // Qualquer página boa do lote já entrou no buffer; vazio aqui
          // é catálogo sem resultado mesmo — fallback local no recorte.
          const fallback = kidsProfile
            ? filterForKidsProfile(await enrichItemsCertification(localFallback(
                effectiveType === 'all' ? undefined : effectiveType)), true)
            : localFallback(effectiveType === 'all' ? undefined : effectiveType);
          if (!isMounted) return;
          setItems(fallback);
          setTotalPages(1);
          setTotalCount(fallback.length);
        } else {
          setItems([]);
          setTotalPages(slice.totalPages);
        }
      } catch (err) {
        console.error("Erro ao buscar catálogo do streaming:", err);
        if (isMounted) {
          setItems(localFallback(effectiveType === 'all' ? undefined : effectiveType));
          setTotalPages(1);
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    loadProviderData();
    if (currentPage > 1) {
      scrollToGrid();
    }

    return () => {
      isMounted = false;
    };
  }, [provider, filterType, currentPage, sortBy, filterGenre, snapshotVersion, kidsProfile]);

  const availableGenres = catalogGenreChips(filterType);
  // Gênero já filtrado no TMDB (with_genres); filtrar de novo aqui
  // esvaziava a grade e recriava os buracos.
  const filteredItems = React.useMemo(
    () => filterForKidsProfile<CatalogItem>(items, kidsProfile),
    [items, kidsProfile],
  );

  return (
    <div className="pi-site-page-in flex-1 w-full flex flex-col z-20 relative min-h-screen">
      {/* Provider Hero Header */}
      <div className="pi-site-hero-in relative pt-32 pb-12 px-6 md:px-12 bg-gradient-to-b from-orange-500/10 to-[#0a0a0a] border-b border-orange-500/10">
        <button 
          onClick={onBack}
          className="flex items-center gap-2 text-sm font-semibold text-neutral-400 hover:text-white px-4 py-2 bg-white/5 rounded-full hover:bg-white/10 transition-colors w-fit mb-8 cursor-pointer"
        >
          <ArrowLeft className="w-4 h-4" />
          Voltar para Início
        </button>
        
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div>
            <h1 className="text-4xl md:text-6xl font-black text-white tracking-tighter drop-shadow-lg leading-none uppercase">
              {provider}
            </h1>
            <p className="text-neutral-400 mt-3 max-w-2xl text-base md:text-lg">
              Séries e filmes do streaming <span className="text-white font-semibold">{provider}</span> integrados ao nosso player.
            </p>
          </div>
        </div>
      </div>

      <main className="pi-site-content-in flex-1 px-4 md:px-12 py-6 md:py-10 space-y-6 md:space-y-10 bg-[#0a0a0a]">
        {/* FILTERS */}
        <div className="pi-site-row-in space-y-4 bg-neutral-950/60 p-3.5 md:p-5 rounded-2xl border border-neutral-800/80 text-center">
          {/* Tipo de Conteúdo */}
          <div>
            <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider block mb-2 text-center">
              Tipo
            </span>
            <div className="flex flex-wrap justify-center items-center gap-1.5 md:gap-2">
              <FilterChip 
                label="Todos os Títulos" 
                active={filterType === 'all'} 
                tabIndex={0} role="button" onClick={() => {
                  setFilterType('all');
                  setFilterGenre(normalizeGenreForType(filterGenre, 'all'));
                  setCurrentPage(1);
                }} 
              />
              <FilterChip 
                label="Todas as Séries" 
                active={filterType === 'series'} 
                tabIndex={0} role="button" onClick={() => {
                  setFilterType('series');
                  setFilterGenre(normalizeGenreForType(filterGenre, 'series'));
                  setCurrentPage(1);
                }} 
              />
              <FilterChip 
                label="Filmes" 
                active={filterType === 'movie'} 
                tabIndex={0} role="button" onClick={() => {
                  setFilterType('movie');
                  setFilterGenre(normalizeGenreForType(filterGenre, 'movie'));
                  setCurrentPage(1);
                }} 
              />
            </div>
          </div>
          
          {availableGenres.length > 0 && (
            <div>
              <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider block mb-2 text-center">
                Gênero e Lançamentos
              </span>
              <div className="flex flex-wrap justify-center items-center gap-1.5 md:gap-2">
                <FilterChip 
                  label={`${new Date().getFullYear()} Lançamentos ✨`} 
                  active={sortBy === 'first_air_date.desc'} 
                  onClick={() => {
                    setSortBy('first_air_date.desc');
                    setFilterGenre('all');
                    setCurrentPage(1);
                  }} 
                />
                <FilterChip 
                  label="Todos Gêneros" 
                  active={filterGenre === 'all' && sortBy === 'popularity.desc'} 
                  onClick={() => {
                    setSortBy('popularity.desc');
                    setFilterGenre('all');
                    setCurrentPage(1);
                  }} 
                />
                {availableGenres.map(genre => (
                  <FilterChip 
                    key={genre} 
                    label={genre} 
                    active={filterGenre === genre} 
                    onClick={() => {
                      setSortBy('popularity.desc');
                      setFilterGenre(genre);
                      setCurrentPage(1);
                    }} 
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        {loading && filteredItems.length === 0 ? (
          <div ref={gridSectionRef} className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6 scroll-mt-20" aria-busy="true" aria-label={`Carregando catálogo completo do ${provider}`}>
            {Array.from({ length: 20 }).map((_, i) => (
              <div key={i} className="pi-site-skeleton aspect-[2/3] rounded-xl bg-neutral-900/60 border border-neutral-800/60" />
            ))}
          </div>
        ) : filteredItems.length > 0 ? (
          <section ref={gridSectionRef} className="space-y-6 scroll-mt-20" aria-busy={loading}>
            <div className="flex items-center justify-between gap-4 pb-2 border-b border-white/5">
              <h2 className="text-lg md:text-2xl font-bold text-white uppercase tracking-tight whitespace-nowrap overflow-hidden text-ellipsis">
                {filterType === 'series' ? 'Séries do Streaming' : filterType === 'movie' ? 'Filmes do Streaming' : 'Catálogo Disponível'}
              </h2>
              {totalPages > 1 && (
                <span className="text-xs text-neutral-400 font-medium whitespace-nowrap shrink-0">
                  Página {currentPage} de {totalPages}
                </span>
              )}
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6">
              {filteredItems.map((item, idx) => (
                <div 
                  key={`prov-${item.type}-${item.id}-${idx}`} 
                  tabIndex={0} role="button" onClick={() => onItemClick(item.id, item)} 
                  style={{ ["--pi-delay" as any]: `${Math.min(idx, 8) * 35}ms` }}
                  className="pi-site-card-in relative rounded-xl overflow-hidden shadow-lg border border-neutral-800 group cursor-pointer aspect-[2/3] hover:border-orange-500/50 hover:shadow-[0_0_20px_rgba(234,88,12,0.25)] transition-all duration-300"
                >
                  <img 
                    src={item.posterUrl || item.imageUrl} 
                    alt={item.title} 
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500" 
                    loading="lazy" 
                    decoding="async"
                    onError={(e) => handlePosterError(e, item.backdropUrl)}
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/30 to-transparent"></div>
                  
                  {/* Badge nota, CAM e Tipo */}
                  <div className="absolute top-2.5 left-2.5 right-2.5 flex items-center justify-between z-10">
                    <div className="flex items-center gap-1.5">
                      {checkIsCam(item.title, item.quality) && (
                        <span className="px-2 py-0.5 rounded bg-amber-500 text-black font-black text-[10px] tracking-wider uppercase shadow-md">
                          CAM
                        </span>
                      )}
                      <span className="px-2 py-0.5 rounded bg-neutral-900/80 backdrop-blur-md text-[10px] font-bold text-white border border-white/10 uppercase">
                        {item.type === 'series' ? 'Série' : 'Filme'}
                      </span>
                    </div>
                    {item.rating ? (
                      <span className="px-2 py-0.5 rounded bg-black/70 backdrop-blur-md text-[10px] font-bold text-orange-400 border border-white/10">
                        {item.rating}
                      </span>
                    ) : <span />}
                  </div>
                  {/* Selo de áudio só com hint confirmado (igual catálogo/busca) */}
                  {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) && (
                    <span className={`absolute top-10 left-2.5 z-10 px-2 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow-md pointer-events-none ${audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
                      {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt))}
                    </span>
                  )}

                  {/* Play Overlay */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                    <div 
                      tabIndex={0} role="button" onClick={(e) => {
                        e.stopPropagation();
                        onPlay?.(
                          item.title, 
                          item.playerUrl, 
                          item.type, 
                          item.tmdbId || item.id, 
                          item.imdbId, 
                          1, 
                          1, 
                          item.quality, 
                          checkIsCam(item.title, item.quality),
                          undefined,
                          false,
                          item.imageUrl,
                          item.backdropUrl,
                          item.posterUrl
                        );
                      }}
                      className="w-12 h-12 bg-orange-600 rounded-full flex items-center justify-center backdrop-blur-sm transform scale-90 group-hover:scale-100 transition-all shadow-[0_0_20px_rgba(234,88,12,0.6)] text-white hover:scale-110"
                      title="Assistir agora"
                    >
                      <Play className="w-5 h-5 fill-white text-white ml-0.5" />
                    </div>
                  </div>

                  <div className="absolute bottom-3 inset-x-0 mx-3">
                    <span className="block text-center font-bold text-sm md:text-base uppercase text-white drop-shadow-lg truncate">
                      {item.title}
                    </span>
                    <div className="flex items-center justify-center gap-1.5 text-xs text-neutral-400 mt-1">
                      <span>{[item.year, item.duration || item.genres?.[0]].filter(Boolean).join(' • ')}</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Subpages / Pagination Controls */}
            {totalPages > 1 && (
              <div className="pt-8 pb-4 flex flex-col sm:flex-row items-center justify-between gap-4 border-t border-neutral-800">
                <div className="text-xs text-neutral-400">
                  Página <span className="text-white font-semibold">{currentPage}</span> de <span className="text-white font-semibold">{totalPages}</span>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    tabIndex={0} role="button" onClick={() => {
                      setCurrentPage(prev => Math.max(1, prev - 1));
                      scrollToGrid();
                    }}
                    disabled={currentPage === 1}
                    className="p-2 rounded-lg bg-neutral-900 border border-white/10 text-neutral-300 hover:text-white hover:bg-neutral-800 disabled:opacity-30 disabled:hover:bg-neutral-900 disabled:hover:text-neutral-300 transition-colors cursor-pointer disabled:cursor-not-allowed"
                    title="Página Anterior"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>

                  {paginationWindow(currentPage, totalPages, 7).map((pageNum) => {
                    return (
                      <button
                        key={pageNum}
                        tabIndex={0} role="button" onClick={() => {
                          setCurrentPage(pageNum);
                          scrollToGrid();
                        }}
                        className={`w-9 h-9 rounded-lg font-bold text-xs transition-all cursor-pointer border ${
                          currentPage === pageNum
                            ? 'pi-site-chip-pop bg-orange-600 text-white border-orange-500 shadow-[0_0_12px_rgba(234,88,12,0.4)]'
                            : 'bg-neutral-900/80 text-neutral-400 border-white/5 hover:bg-neutral-800 hover:text-white hover:border-white/20'
                        }`}
                      >
                        {pageNum}
                      </button>
                    );
                  })}

                  <button
                    tabIndex={0} role="button" onClick={() => {
                      setCurrentPage(prev => Math.min(totalPages, prev + 1));
                      scrollToGrid();
                    }}
                    disabled={currentPage === totalPages}
                    className="p-2 rounded-lg bg-neutral-900 border border-white/10 text-neutral-300 hover:text-white hover:bg-neutral-800 disabled:opacity-30 disabled:hover:bg-neutral-900 disabled:hover:text-neutral-300 transition-colors cursor-pointer disabled:cursor-not-allowed"
                    title="Próxima Página"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
          </section>
        ) : (
          <div className="pi-site-empty-in flex flex-col items-center justify-center py-20 text-neutral-500">
            <Film className="w-16 h-16 mb-4 opacity-50" />
            <h3 className="text-xl font-bold text-neutral-400">Catálogo Vazio</h3>
            <p className="mt-1 text-sm">Nenhum conteúdo encontrado para este filtro.</p>
            {totalPages > 1 && (
              <div className="flex items-center gap-2 mt-6">
                <button type="button" disabled={currentPage <= 1}
                  onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-xl bg-neutral-900 border border-neutral-800 text-white text-xs font-bold disabled:opacity-30 flex items-center gap-1 cursor-pointer">
                  <ChevronLeft className="w-4 h-4" /> Anterior
                </button>
                <span className="text-xs text-neutral-400">Página {currentPage} de {totalPages}</span>
                <button type="button" disabled={currentPage >= totalPages}
                  onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                  className="px-3 py-1.5 rounded-xl bg-neutral-900 border border-neutral-800 text-white text-xs font-bold disabled:opacity-30 flex items-center gap-1 cursor-pointer">
                  Próxima <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
