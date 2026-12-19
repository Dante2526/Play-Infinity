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

import { CatalogItem, isCamForItem, getAudioHint, isMediaConfirmedDead, WATCHPLAY_DORAMA_IDS } from "../utils/mediaUtils";;
import { audioBadgeLabel, resolveAudioHint } from "../services/availabilityHints";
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
  getStaticFavoriteItems,
  resolveFavoriteItems,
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

export function FavoritesPage({ 
  onBack, 
  onItemClick,
  onPlay,
  onNavigateToCalendar
}: { 
  onBack: () => void, 
  onItemClick: (id: number, item?: CatalogItem) => void,
  onPlay?: OnPlayHandler,
  onNavigateToCalendar?: () => void
}) {
  const [favoriteIds, setFavoriteIds] = useState<number[]>(getFavoriteIds());
  const [favoriteItems, setFavoriteItems] = useState<CatalogItem[]>(() => getStaticFavoriteItems(getFavoriteIds()));
  const [typeFilter, setTypeFilter] = useState<'all' | 'series' | 'movies'>('all');
  // Favorito dinâmico resolve via TMDB: sem isto a página piscava
  // "Nenhum favorito encontrado" (e contagem 0) com favoritos salvos.
  const [resolving, setResolving] = useState<boolean>(() => getFavoriteIds().length > 0);
  // Perfil criança: favorito de perfil convertido/adulto não aparece;
  // play passa pelos detalhes (gate de classificação), nunca direto.
  const kidsProfile = useKidsProfile();
  // Saída animada ao remover: o favorito sai dos dados na hora
  // (toggleFavorite imediato); só o card fica ~300ms como fantasma
  // com pi-site-remove-exit, sem segurar a ação nem os outros cards.
  const [exitingIds, setExitingIds] = useState<ReadonlySet<number>>(new Set());
  const exitingIdsRef = useRef<ReadonlySet<number>>(new Set());
  const exitTimersRef = useRef<number[]>([]);
  useEffect(() => () => { exitTimersRef.current.forEach(t => window.clearTimeout(t)); }, []);
  // Mantém os fantasmas na posição original quando a lista é
  // substituída (evento de favoritos / resolução TMDB) durante a saída.
  const mergeExitingItems = (prev: CatalogItem[], next: CatalogItem[]): CatalogItem[] => {
    const exiting = exitingIdsRef.current;
    if (exiting.size === 0) return next;
    const kept = prev.filter(item => exiting.has(item.id) && !next.some(n => n.id === item.id));
    if (kept.length === 0) return next;
    const merged = [...next];
    for (const item of kept) {
      merged.splice(Math.min(prev.indexOf(item), merged.length), 0, item);
    }
    return merged;
  };
  const visibleFavoriteItems = filterForKidsProfile<CatalogItem>(favoriteItems, kidsProfile);

  // Token de identidade: resolução antiga/lenta não sobrescreve a
  // lista atual (mounted sozinho não distinguia duas resoluções).
  const favoriteResolveTokenRef = React.useRef(0);
  const resolveFavoritesGuarded = (ids: number[], trackResolving = false) => {
    const token = ++favoriteResolveTokenRef.current;
    const signature = ids.join(',');
    const isCurrent = () => favoriteResolveTokenRef.current === token
      && getFavoriteIds().join(',') === signature;
    resolveFavoriteItems(ids).then(items => {
      if (isCurrent()) {
        setFavoriteItems(prev => mergeExitingItems(prev, items));
        if (trackResolving) setResolving(false);
      }
    }).catch(() => { if (trackResolving && isCurrent()) setResolving(false); });
  };

  // Resolve favoritos completos (catálogo estático + TMDB para itens fora do catálogo local)
  useEffect(() => {
    if (favoriteIds.length > 0) setResolving(true);
    resolveFavoritesGuarded(favoriteIds, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favoriteIds]);

  useEffect(() => {
    let mounted = true;
    const handleFavUpdate = (e: any) => {
      const ids = e.detail || getFavoriteIds();
      setFavoriteIds(ids);
      setFavoriteItems(prev => mergeExitingItems(prev, getStaticFavoriteItems(ids)));
      resolveFavoritesGuarded(ids);
    };
    window.addEventListener("playinfinity:favorites_updated", handleFavUpdate);
    return () => {
      mounted = false;
      window.removeEventListener("playinfinity:favorites_updated", handleFavUpdate);
    };
  }, []);

  const filteredItems = visibleFavoriteItems.filter(item => {
    if (typeFilter === 'series') return item.type === 'series';
    if (typeFilter === 'movies') return item.type === 'movie';
    return true;
  });

  const handleRemoveFavorite = (e: React.MouseEvent, id: number) => {
    e.stopPropagation();
    if (exitingIdsRef.current.has(id)) return;
    const nextExiting = new Set(exitingIdsRef.current);
    nextExiting.add(id);
    exitingIdsRef.current = nextExiting;
    setExitingIds(nextExiting);
    // Ação imediata: dados/nuvem já sem o favorito; o evento mantém
    // o fantasma via mergeExitingItems até a saída terminar.
    toggleFavorite(id);
    setFavoriteIds(getFavoriteIds());
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const timer = window.setTimeout(() => {
      const remaining = new Set(exitingIdsRef.current);
      remaining.delete(id);
      exitingIdsRef.current = remaining;
      setExitingIds(remaining);
      // Re-favoritado por outra superfície durante a saída: fica.
      if (!getFavoriteIds().includes(id)) {
        setFavoriteItems(prev => prev.filter(item => item.id !== id && item.tmdbId !== id));
      }
    }, reduced ? 0 : 320);
    exitTimersRef.current.push(timer);
  };

  const seriesCount = visibleFavoriteItems.filter(i => i.type === 'series').length;
  const movieCount = visibleFavoriteItems.filter(i => i.type === 'movie').length;

  return (
    <div className="pi-site-page-in flex-1 w-full flex flex-col z-20 relative min-h-screen pt-28 md:pt-32 px-4 md:px-12 bg-[#0a0a0a] pb-24 text-white">
      <div className="max-w-7xl mx-auto w-full">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8">
          <button 
            onClick={onBack}
            className="flex items-center gap-2 text-xs sm:text-sm font-semibold text-neutral-400 hover:text-white px-4 py-2 bg-white/5 rounded-full hover:bg-white/10 transition-colors w-fit cursor-pointer border border-white/5"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Voltar para Perfil</span>
          </button>

          {onNavigateToCalendar && (
            <button 
              onClick={onNavigateToCalendar}
              className="flex items-center gap-2 px-5 py-2 rounded-full bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold shadow-[0_0_15px_rgba(234,88,12,0.3)] transition-all cursor-pointer w-fit"
            >
              <CalendarDays className="w-3.5 h-3.5" />
              <span>Ver Calendário de Episódios ({seriesCount} séries)</span>
            </button>
          )}
        </div>

        <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-8 pb-6 border-b border-white/10">
          <div>
            <div className="flex items-center gap-2 text-orange-500 font-bold text-xs uppercase tracking-widest mb-1.5">
              <Bookmark className="w-4 h-4 fill-current" />
              <span>Minha Coleção Pessoal</span>
            </div>
            <h1 className="text-3xl md:text-5xl font-black text-white tracking-tighter uppercase">
              Favoritos
            </h1>
            <p className="text-neutral-400 text-xs sm:text-sm mt-1">
              Gerencie seus filmes e séries favoritos. Séries favoritadas alimentam seu calendário de lançamentos.
            </p>
          </div>

          {/* Filtros de Tipo */}
          <div className="flex items-center gap-2 overflow-x-auto py-2 px-1 -my-1 scrollbar-none">
            <button
              onClick={() => setTypeFilter('all')}
              className={`px-4 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer ${
                typeFilter === 'all'
                  ? 'pi-site-chip-pop bg-orange-600 text-white shadow-[0_0_12px_rgba(234,88,12,0.4)]'
                  : 'bg-white/5 hover:bg-white/10 text-neutral-300'
              }`}
            >
              Todos ({visibleFavoriteItems.length})
            </button>
            <button
              onClick={() => setTypeFilter('series')}
              className={`px-4 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer ${
                typeFilter === 'series'
                  ? 'pi-site-chip-pop bg-orange-600 text-white shadow-[0_0_12px_rgba(234,88,12,0.4)]'
                  : 'bg-white/5 hover:bg-white/10 text-neutral-300'
              }`}
            >
              Séries ({seriesCount})
            </button>
            <button
              onClick={() => setTypeFilter('movies')}
              className={`px-4 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer ${
                typeFilter === 'movies'
                  ? 'pi-site-chip-pop bg-orange-600 text-white shadow-[0_0_12px_rgba(234,88,12,0.4)]'
                  : 'bg-white/5 hover:bg-white/10 text-neutral-300'
              }`}
            >
              Filmes ({movieCount})
            </button>
          </div>
        </div>

        {filteredItems.length > 0 ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6">
            {filteredItems.map((item, itemIndex) => {
              const isExiting = exitingIds.has(item.id);
              const isDead = isMediaConfirmedDead(item);
              const audioLabel = audioBadgeLabel(resolveAudioHint(
                getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt));

              return (
                <div
                  key={item.id}
                  style={{ '--pi-delay': `${Math.min(itemIndex, 11) * 35}ms` } as React.CSSProperties}
                  tabIndex={isExiting ? -1 : 0} role="button" aria-hidden={isExiting || undefined} onClick={() => { if (!isExiting) onItemClick(item.id, item); }}
                  onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onItemClick(item.id, item); } }}
                  className={`pi-site-card-in${isExiting ? ' pi-site-remove-exit' : ''} relative rounded-2xl overflow-hidden bg-[#121212] border border-neutral-800 hover:border-orange-500/50 hover:shadow-[0_0_25px_rgba(234,88,12,0.25)] transition-all duration-300 group cursor-pointer aspect-[2/3] flex flex-col justify-between`}
                >
                  <img 
                    src={item.posterUrl || item.imageUrl} 
                    alt={item.title} 
                    className="w-full h-full object-cover motion-safe:[@media(hover:hover)]:group-hover:scale-105 transition-transform duration-500 motion-reduce:transition-none absolute inset-0" 
                    loading="lazy" 
                    onError={(e) => handlePosterError(e, item.backdropUrl)}
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/25 to-transparent"></div>
                  
                  {/* Top Badges */}
                  <div className="relative z-10 p-3 flex items-start justify-between">
                    <div className="flex flex-col gap-1">
                      <span className="px-2 py-0.5 rounded bg-black/70 backdrop-blur-md text-orange-400 font-bold text-[10px] uppercase border border-white/10">
                        {item.type === 'series' ? 'Série' : 'Filme'}
                      </span>
                      {/* CAM na capa como home/provider/catálogo: favorito
                          era a única grade sem o selo. */}
                      {isCamForItem(item) && (
                        <span className="px-2 py-0.5 rounded bg-amber-500 text-black font-black text-[9px] uppercase tracking-wider shadow">
                          CAM
                        </span>
                      )}
                      {isDead ? (
                        <span className="px-2 py-0.5 rounded bg-red-600/90 text-white font-black text-[9px] uppercase tracking-wider shadow">
                          Indisponível
                        </span>
                      ) : audioLabel ? (
                        <span className={`px-2 py-0.5 rounded font-black text-[9px] uppercase tracking-wider shadow ${audioLabel === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
                          {audioLabel}
                        </span>
                      ) : null}
                    </div>

                    {/* Botão Remover dos Favoritos */}
                    <button
                      disabled={isExiting}
                      onClick={(e) => handleRemoveFavorite(e, item.id)}
                      className="p-2 rounded-full bg-black/70 hover:bg-red-600/80 text-orange-500 hover:text-white backdrop-blur-md transition-all border border-white/10 shadow-md cursor-pointer"
                      title="Remover dos favoritos"
                    >
                      <BookmarkCheck className={`w-4 h-4 fill-current${isExiting ? ' pi-site-fav-pop' : ''}`} />
                    </button>
                  </div>

                  {/* Play Overlay */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 group-[.tv-focused]:opacity-100 transition-opacity motion-reduce:transition-none z-10 pointer-events-none">
                    <div 
                      tabIndex={isExiting ? -1 : 0} role="button" onClick={(e) => {
                        e.stopPropagation();
                        if (isExiting) return;
                        // Morto confirmado: play direto só gerava erro;
                        // abre detalhes (estado honesto + alternativas).
                        if (kidsProfile || isDead) { onItemClick(item.id, item); return; }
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
                      className="w-12 h-12 bg-orange-600 rounded-full flex items-center justify-center backdrop-blur-sm transform scale-90 [@media(hover:hover)]:group-hover:scale-100 group-focus-within:scale-100 group-[.tv-focused]:scale-100 transition-transform motion-reduce:transition-none shadow-[0_0_20px_rgba(234,88,12,0.6)] text-white motion-safe:[@media(hover:hover)]:hover:scale-110 pointer-events-auto cursor-pointer"
                      title="Assistir agora"
                    >
                      <Play className="w-5 h-5 fill-white text-white ml-0.5" />
                    </div>
                  </div>

                  {/* Informações na base */}
                  <div className="relative z-10 p-3.5 text-center">
                    <span className="block font-black text-xs sm:text-sm uppercase text-white drop-shadow-lg truncate">
                      {item.title}
                    </span>
                    <span className="block text-[11px] text-neutral-300 mt-0.5">
                      {[item.year, item.genres?.[0] || item.rating].filter(Boolean).join(' • ')}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : resolving && favoriteIds.length > 0 ? (
          <div className="text-neutral-400" role="status">
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6" aria-hidden="true">
              {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => (
                <div key={i} className="aspect-[2/3] rounded-2xl bg-white/5 pi-site-skeleton" />
              ))}
            </div>
            <p className="flex items-center justify-center gap-2 text-sm font-semibold mt-6">
              <Loader2 className="w-4 h-4 animate-spin text-orange-500" />
              Carregando seus favoritos…
            </p>
          </div>
        ) : (
          <div className="pi-site-empty-in bg-[#121212] border border-white/5 rounded-3xl p-12 text-center my-6 flex flex-col items-center">
            <Bookmark className="w-16 h-16 text-neutral-600 mb-4" />
            <h3 className="text-xl font-bold text-white mb-2">Nenhum favorito encontrado</h3>
            <p className="text-sm text-neutral-400 max-w-md mb-6 leading-relaxed">
              Você ainda não adicionou títulos {typeFilter !== 'all' ? `na categoria ${typeFilter === 'series' ? 'séries' : 'filmes'}` : ''} aos seus favoritos. Ao favoritar séries, elas aparecerão automaticamente aqui e no seu calendário de novos episódios!
            </p>
            {onNavigateToCalendar && (
              <button
                onClick={onNavigateToCalendar}
                className="px-6 py-2.5 rounded-full bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold shadow-[0_0_15px_rgba(234,88,12,0.3)] transition-all cursor-pointer"
              >
                Abrir Calendário de Episódios
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
