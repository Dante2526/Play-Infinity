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

import { CatalogItem, isCamForItem, getAudioHint, isMediaConfirmedDead, WATCHPLAY_DORAMA_IDS, WATCHPLAY_ANIME_IDS, isMediaAvailable, subscribeAudioHints, getAudioHintVersion, subscribeCamEvidence, getCamEvidenceVersion, subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, ensureRuntimeSnapshot } from "../utils/mediaUtils";
import { audioBadgeLabel, resolveAudioHint } from "../services/availabilityHints";
import { searchCatalog } from "../services/catalogSearch";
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

// Sem capa real = placeholder honesto (gradiente + título do card),
// nunca foto genérica de banco de imagem fingindo ser o pôster.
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



import { OnPlayHandler } from "../types";

const SearchResultCard = React.memo(function SearchResultCard({
  item,
  onItemClick,
  onPlay,
  kidsProfile = false,
  index = 0
}: {
  item: CatalogItem;
  onItemClick: (id: number, item?: CatalogItem) => void;
  onPlay?: OnPlayHandler;
  kidsProfile?: boolean;
  index?: number;
}) {
  // Selo de áudio/CAM chega assíncrono (confirmação/evidência) e o item
  // é o mesmo objeto: sem assinar, o memo segurava o card sem selo.
  React.useSyncExternalStore(subscribeAudioHints, getAudioHintVersion, getAudioHintVersion);
  React.useSyncExternalStore(subscribeCamEvidence, getCamEvidenceVersion, getCamEvidenceVersion);
  return (
    <div 
      tabIndex={0} role="button" onClick={() => onItemClick(item.id, item)}
      onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onItemClick(item.id, item); } }}
      style={{ ["--pi-delay" as any]: `${Math.min(index, 8) * 35}ms` }}
      className="pi-site-card-in relative rounded-xl overflow-hidden shadow-lg border border-neutral-800 group cursor-pointer aspect-[2/3] hover:border-orange-500/60 hover:shadow-[0_0_25px_rgba(234,88,12,0.25)] transition-all duration-300"
    >
      {honestImage(item.posterUrl || item.imageUrl) ? (
        <img
          src={honestImage(item.posterUrl || item.imageUrl)}
          alt={item.title}
          className="w-full h-full object-cover motion-safe:[@media(hover:hover)]:group-hover:scale-105 transition-transform duration-500 motion-reduce:transition-none"
          loading="lazy"
          decoding="async"
          onError={(e) => handlePosterError(e, item.backdropUrl)}
        />
      ) : (
        <div className="w-full h-full bg-gradient-to-br from-neutral-800 via-neutral-900 to-black flex items-center justify-center" aria-hidden="true">
          <Film className="w-10 h-10 text-neutral-600" />
        </div>
      )}
      <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/20 to-transparent"></div>
      
      {/* Badge Tipo e Nota */}
      <div className="absolute top-2.5 left-2.5 right-2.5 flex items-center justify-between z-10">
        <div className="flex items-center gap-1">
          <span className="px-2 py-0.5 rounded bg-black/75 text-[10px] font-bold text-white border border-white/10 uppercase">
            {item.type === 'series' ? 'Série' : 'Filme'}
          </span>
          {isCamForItem(item) && (
            <span className="px-1.5 py-0.5 rounded bg-amber-500 text-black font-black text-[9px] tracking-wider uppercase shadow">
              CAM
            </span>
          )}
          {item.releaseDate && item.releaseDate > new Date().toISOString().slice(0, 10) && (
            <span className="px-1.5 py-0.5 rounded bg-sky-500 text-black font-black text-[9px] tracking-wider uppercase shadow">
              Em breve
            </span>
          )}
          {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) && (
            <span className={`px-1.5 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow ${audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
              {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt))}
            </span>
          )}
        </div>
        {item.rating ? (
          <span className="px-2 py-0.5 rounded bg-orange-600/90 text-[10px] font-bold text-white shadow">
            {item.rating}
          </span>
        ) : <span />}
      </div>

      {/* Play Overlay no Hover */}
      <div className="absolute inset-0 flex items-center justify-center opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 group-[.tv-focused]:opacity-100 transition-opacity motion-reduce:transition-none">
        <div 
          tabIndex={0} role="button" onClick={(e) => {
            e.stopPropagation();
            // Kids e título futuro abrem detalhes (gate/Em breve lá),
            // nunca play direto do card.
            if (kidsProfile || (item.releaseDate && item.releaseDate > new Date().toISOString().slice(0, 10))) { onItemClick(item.id, item); return; }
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
          className="w-12 h-12 bg-orange-600 rounded-full flex items-center justify-center transform scale-90 [@media(hover:hover)]:group-hover:scale-100 group-focus-within:scale-100 group-[.tv-focused]:scale-100 transition-transform motion-reduce:transition-none shadow-[0_0_20px_rgba(234,88,12,0.6)] text-white motion-safe:[@media(hover:hover)]:hover:scale-110"
          title="Assistir agora"
        >
          <Play className="w-5 h-5 fill-current ml-0.5" />
        </div>
      </div>

      <div className="absolute bottom-3 inset-x-0 px-3">
        <span className="block font-bold text-xs md:text-sm text-white drop-shadow-md truncate">
          {item.title}
        </span>
        <span className="block text-[11px] text-neutral-400 mt-0.5">
          {[item.year, item.genres?.[0] || (item.type === 'series' ? 'Série' : 'Filme')].filter(Boolean).join(' • ')}
        </span>
      </div>
    </div>
  );
});

// Busca lembrada entre remontagens: abrir detalhes e voltar remontava
// a página com termo/filtro vazios (e o termo de voz antigo da home
// ressuscitava por cima do que a pessoa digitou depois). Voz nova
// (nonce novo) sempre vence; voltar mantém o que estava na tela.
let rememberedSearch: { query: string; filter: 'all' | 'movie' | 'tv' | 'anime' } = { query: '', filter: 'all' };
let consumedVoiceNonce = 0;

export function GlobalSearchPage({
  onItemClick,
  onPlay,
  initialQuery = '',
  initialQueryNonce = 0
}: {
  onItemClick: (id: number, item?: CatalogItem) => void,
  onPlay?: OnPlayHandler,
  /** Termo vindo da busca por voz da home: preenche e dispara a busca. */
  initialQuery?: string,
  initialQueryNonce?: number
}) {
  const voiceIsNew = Boolean(initialQuery) && initialQueryNonce !== consumedVoiceNonce;
  const [searchQuery, setSearchQuery] = useState(voiceIsNew ? initialQuery : rememberedSearch.query);

  // Nova fala na home com a página já montada: atualiza o termo (dispara a busca)
  React.useEffect(() => {
    if (initialQuery && initialQueryNonce !== consumedVoiceNonce) {
      consumedVoiceNonce = initialQueryNonce;
      setSearchQuery(initialQuery);
    }
  }, [initialQuery, initialQueryNonce]);
  const [activeFilter, setActiveFilter] = useState<'all' | 'movie' | 'tv' | 'anime'>(rememberedSearch.filter);
  React.useEffect(() => {
    rememberedSearch = { query: searchQuery, filter: activeFilter };
  }, [searchQuery, activeFilter]);
  const kidsProfile = useKidsProfile();
  const deferredQuery = React.useDeferredValue(searchQuery);
  const deferredFilter = React.useDeferredValue(activeFilter);
  const [tmdbResults, setTmdbResults] = useState<CatalogItem[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  // Confirmação de fonte ainda rodando / deadline com pendente:
  // "verificando" e "não foi possível confirmar", nunca grade vazia
  // fingindo que o título não existe.
  const [isVerifying, setIsVerifying] = useState(false);
  const [searchIncomplete, setSearchIncomplete] = useState(false);

  // Hook de Busca por Voz
  const {
    isListening,
    interimTranscript,
    error: voiceError,
    isSupported: isVoiceSupported,
    toggleListening,
    clearError: clearVoiceError
  } = useVoiceSearch({
    onResult: (spokenText) => {
      setSearchQuery(spokenText);
    }
  });

  // Snapshot runtime/áudio/CAM como catálogo e provider: título morto
  // confirmado sai e selo confirmado entra sem remontar a página.
  const snapshotVersion = React.useSyncExternalStore(subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, getAvailabilitySnapshotVersion);
  React.useSyncExternalStore(subscribeAudioHints, getAudioHintVersion, getAudioHintVersion);
  React.useSyncExternalStore(subscribeCamEvidence, getCamEvidenceVersion, getCamEvidenceVersion);
  React.useEffect(() => { void ensureRuntimeSnapshot(); }, []);
  const allCatalogs = React.useMemo(() => getAllCatalogItems(), [snapshotVersion]);

  // Search metadata and confirm new sources without relying on the build snapshot.
  const lastSearchedQueryRef = useRef<string | null>(null);
  React.useEffect(() => {
    const controller = new AbortController();
    if (!searchQuery.trim()) {
      lastSearchedQueryRef.current = searchQuery;
      setTmdbResults([]);
      setIsSearching(false);
      setIsVerifying(false);
      setSearchIncomplete(false);
      return () => controller.abort();
    }
    // Troca de aba/perfil/snapshot com o mesmo termo mantém a grade
    // (já filtrada na exibição) enquanto reverifica; termo novo limpa
    // pra não rotular resultado velho com a consulta nova.
    if (lastSearchedQueryRef.current !== searchQuery) setTmdbResults([]);
    lastSearchedQueryRef.current = searchQuery;
    setIsSearching(true);
    setSearchIncomplete(false);
    const timeoutId = setTimeout(async () => {
      try {
        const outcome = await searchCatalog(searchQuery, allCatalogs, controller.signal, setTmdbResults, (item) => {
          // Tipo/anime antes do teto de candidatos (ver catalogSearch).
          // Kids vai por options: predicado aqui matava candidato sem
          // classificação antes do enriquecimento dela.
          if (activeFilter === 'movie' && item.type !== 'movie') return false;
          if (activeFilter === 'tv' && item.type !== 'series') return false;
          if (activeFilter === 'anime' && !item.isAnime) return false;
          return true;
        }, {
          kidsProfile,
          onPendingChange: (pending) => { if (!controller.signal.aborted) setIsVerifying(pending); },
        });
        if (!controller.signal.aborted) setSearchIncomplete(outcome.incomplete);
      } catch (err) {
        console.warn("Erro ao buscar no catálogo:", err);
      } finally {
        if (!controller.signal.aborted) { setIsSearching(false); setIsVerifying(false); }
      }
    }, 350);
    return () => { controller.abort(); clearTimeout(timeoutId); };
  }, [searchQuery, allCatalogs, activeFilter, kidsProfile]);

  // Filtro já aplicado na busca (antes do teto); aqui só reaplica como
  // guarda p/ troca de perfil/filtro com resultado em voo.
  const displayedResults = React.useMemo(() => {
    let list = filterForKidsProfile<CatalogItem>(tmdbResults, kidsProfile);
    if (deferredFilter === 'movie') return list.filter(i => i.type === 'movie');
    if (deferredFilter === 'tv') return list.filter(i => i.type === 'series');
    if (deferredFilter === 'anime') return list.filter(i => i.isAnime);
    return list;
  }, [tmdbResults, deferredFilter, kidsProfile]);

  return (
    <div className="pi-site-page-in flex-1 w-full flex flex-col z-20 relative min-h-screen pt-28 px-4 md:px-12 bg-[#0a0a0a]">
      <div className="max-w-6xl mx-auto w-full flex flex-col items-center">
        
        {/* Cabeçalho de Busca */}
        <div className="pi-site-hero-in text-center mb-8">
          <h1 className="text-4xl md:text-5xl font-black text-white tracking-tighter uppercase">
            Buscar no <span className="text-orange-500">Catálogo</span>
          </h1>
          <p className="text-neutral-400 mt-2 text-sm md:text-base">
            Pesquise por qualquer filme, série, anime ou dorama do catálogo
          </p>
        </div>
        
        {/* Input de Busca */}
        <div className="w-full max-w-2xl mb-8 flex flex-col gap-3">
          <div className="relative w-full group">
            <div className="absolute inset-y-0 left-5 flex items-center pointer-events-none">
              {isSearching ? (
                <Loader2 className="w-5 h-5 text-orange-500 animate-spin" />
              ) : (
                <Search className="w-5 h-5 text-neutral-500 group-focus-within:text-orange-500 transition-colors" />
              )}
            </div>
            <input
              type="text"
              aria-label="Buscar filme, série, anime ou dorama"
              placeholder={isListening ? "Ouvindo sua voz... Fale agora..." : "Digite o nome do filme ou série (ex: Avatar, Harry Potter)..."} 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className={`w-full bg-[#111111] border rounded-full py-4 pl-14 ${searchQuery ? 'pr-24' : 'pr-14'} text-base md:text-lg text-white font-medium focus:outline-none transition-all shadow-xl placeholder:text-neutral-500 ${
                isListening 
                  ? 'border-orange-500 ring-2 ring-orange-500/30 shadow-[0_0_25px_rgba(234,88,12,0.3)]' 
                  : 'border-white/10 focus:border-orange-500/60 focus:ring-2 focus:ring-orange-500/20'
              }`}
              autoFocus
            />
            
            <div className="absolute inset-y-0 right-3.5 flex items-center gap-1.5">
              {searchQuery && (
                <button 
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="p-1.5 rounded-full text-neutral-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                  title="Limpar busca"
                >
                  <X className="w-5 h-5" />
                </button>
              )}

              {/* BOTÃO DE COMANDO DE VOZ */}
              {isVoiceSupported && (
                <button
                  type="button"
                  onClick={toggleListening}
                  className={`p-2 rounded-full transition-all cursor-pointer relative flex items-center justify-center ${
                    isListening 
                      ? 'bg-gradient-to-r from-red-600 to-orange-600 text-white shadow-[0_0_15px_rgba(239,68,68,0.7)] scale-105' 
                      : 'text-neutral-400 hover:text-orange-400 hover:bg-orange-500/10'
                  }`}
                  title={isListening ? "Parar de ouvir" : "Pesquisar por voz"}
                >
                  {isListening ? (
                    <>
                      <span className="absolute inset-0 rounded-full bg-red-500/40 animate-ping pointer-events-none" />
                      <Mic className="w-5 h-5 relative z-10 animate-pulse text-white" />
                    </>
                  ) : (
                    <Mic className="w-5 h-5" />
                  )}
                </button>
              )}
            </div>
          </div>

          {/* HUD DE ESCUTA DE VOZ ATIVA */}
          {isListening && (
            <div className="p-4 rounded-2xl bg-[#161616] border border-orange-500/50 shadow-2xl flex flex-col sm:flex-row items-center justify-between gap-3 animate-in fade-in slide-in-from-top-2 duration-200">
              <div className="flex items-center gap-3 w-full sm:w-auto">
                <div className="relative flex items-center justify-center w-10 h-10 rounded-full bg-orange-600/20 text-orange-500 border border-orange-500/40 shrink-0">
                  <span className="absolute inset-0 rounded-full bg-orange-500/30 animate-ping" />
                  <Mic className="w-5 h-5 relative z-10 animate-pulse" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-white font-bold text-sm flex items-center gap-1.5">
                      Ouvindo...
                      <span className="flex gap-0.5 items-end h-3 ml-1">
                        <span className="w-1 h-2 bg-orange-500 rounded-full animate-pulse" style={{ animationDelay: '0ms' }} />
                        <span className="w-1 h-3 bg-orange-500 rounded-full animate-pulse" style={{ animationDelay: '150ms' }} />
                        <span className="w-1 h-1.5 bg-orange-500 rounded-full animate-pulse" style={{ animationDelay: '300ms' }} />
                      </span>
                    </span>
                    <span className="text-neutral-400 text-xs hidden sm:inline">• Fale o nome do conteúdo</span>
                  </div>
                  {interimTranscript ? (
                    <p className="text-orange-400 font-semibold text-xs sm:text-sm truncate mt-0.5">
                      "{interimTranscript}"
                    </p>
                  ) : (
                    <p className="text-neutral-400 text-xs truncate mt-0.5">
                      Diga algo como "Avatar", "Harry Potter", "Loki"...
                    </p>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={toggleListening}
                className="w-full sm:w-auto px-4 py-2 rounded-full bg-white/10 hover:bg-white/20 text-white text-xs font-semibold transition-colors cursor-pointer shrink-0 text-center"
              >
                Concluir / Cancelar
              </button>
            </div>
          )}

          {/* MENSAGEM DE ERRO OU AVISO DA VOZ */}
          {voiceError && (
            <div className="p-3 rounded-xl bg-red-950/80 border border-red-500/50 text-red-200 text-xs flex items-center justify-between gap-3 animate-in fade-in">
              <div className="flex items-center gap-2 min-w-0">
                <Info className="w-4 h-4 text-red-400 shrink-0" />
                <span className="truncate">{voiceError}</span>
              </div>
              <button
                type="button"
                onClick={clearVoiceError}
                className="p-1 hover:text-white shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </div>

        {/* Abas de Filtro */}
        {searchQuery.trim() !== '' && (
          <div className="flex gap-2 mb-8">
            <button 
              onClick={() => setActiveFilter('all')}
              className={`px-5 py-2 rounded-full text-xs font-bold transition-all cursor-pointer ${activeFilter === 'all' ? 'pi-site-chip-pop bg-orange-600 text-white shadow-lg shadow-orange-600/30' : 'bg-[#181818] text-neutral-400 hover:text-white border border-neutral-800'}`}
            >
              Todos
            </button>
            <button 
              onClick={() => setActiveFilter('movie')}
              className={`px-5 py-2 rounded-full text-xs font-bold transition-all cursor-pointer ${activeFilter === 'movie' ? 'pi-site-chip-pop bg-orange-600 text-white shadow-lg shadow-orange-600/30' : 'bg-[#181818] text-neutral-400 hover:text-white border border-neutral-800'}`}
            >
              Filmes
            </button>
            <button 
              onClick={() => setActiveFilter('tv')}
              className={`px-5 py-2 rounded-full text-xs font-bold transition-all cursor-pointer ${activeFilter === 'tv' ? 'pi-site-chip-pop bg-orange-600 text-white shadow-lg shadow-orange-600/30' : 'bg-[#181818] text-neutral-400 hover:text-white border border-neutral-800'}`}
            >
              Séries
            </button>
            <button
              onClick={() => setActiveFilter('anime')}
              className={`px-5 py-2 rounded-full text-xs font-bold transition-all cursor-pointer ${activeFilter === 'anime' ? 'pi-site-chip-pop bg-orange-600 text-white shadow-lg shadow-orange-600/30' : 'bg-[#181818] text-neutral-400 hover:text-white border border-neutral-800'}`}
            >
              Animes
            </button>
          </div>
        )}

        {/* Resultados ou Recomendações */}
        <div className="w-full">
          {searchQuery.trim() === '' ? (
            /* Vitrines de Conteúdo Recomendado quando a busca estiver vazia */
            <div className="pi-site-row-in space-y-12 py-6">
              <div>
                <h2 className="text-xl font-bold mb-6 text-white border-l-4 border-orange-500 pl-3 flex items-center gap-2">
                  <Sparkles className="w-5 h-5 text-orange-500" />
                  Sugestões do Catálogo
                </h2>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
                  {filterForKidsProfile<CatalogItem>(allCatalogs.filter(item => !isMediaConfirmedDead(item) && isMediaAvailable(item)), kidsProfile).slice(0, 12).map((item, idx) => (
                    <div 
                      key={`rec-${item.id}-${idx}`} 
                      tabIndex={0} role="button" onClick={() => onItemClick(item.id, item)}
                      onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onItemClick(item.id, item); } }}
                      style={{ ["--pi-delay" as any]: `${Math.min(idx, 8) * 35}ms` }}
                      className="pi-site-card-in relative rounded-xl overflow-hidden shadow-lg border border-neutral-800 group cursor-pointer aspect-[2/3] hover:border-orange-500/60 hover:shadow-[0_0_20px_rgba(234,88,12,0.25)] transition-all duration-300"
                    >
                      {honestImage(item.posterUrl || item.imageUrl) ? (
                        <img
                          src={honestImage(item.posterUrl || item.imageUrl)}
                          alt={item.title}
                          className="w-full h-full object-cover motion-safe:[@media(hover:hover)]:group-hover:scale-105 transition-transform duration-500 motion-reduce:transition-none"
                          loading="lazy"
                          decoding="async"
                          onError={(e) => handlePosterError(e, item.backdropUrl)}
                        />
                      ) : (
                        <div className="w-full h-full bg-gradient-to-br from-neutral-800 via-neutral-900 to-black flex items-center justify-center" aria-hidden="true">
                          <Film className="w-10 h-10 text-neutral-600" />
                        </div>
                      )}
                      <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/20 to-transparent"></div>
                      
                      {/* Badges: mesmos selos verdadeiros do resultado */}
                      <div className="absolute top-2.5 left-2.5 z-10 flex items-center gap-1">
                        {isCamForItem(item) && (
                          <span className="px-2 py-0.5 rounded bg-amber-500 text-black font-black text-[10px] tracking-wider uppercase shadow-md">
                            CAM
                          </span>
                        )}
                        {item.releaseDate && item.releaseDate > new Date().toISOString().slice(0, 10) && (
                          <span className="px-1.5 py-0.5 rounded bg-sky-500 text-black font-black text-[9px] tracking-wider uppercase shadow">
                            Em breve
                          </span>
                        )}
                        {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) && (
                          <span className={`px-1.5 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow ${audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
                            {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt))}
                          </span>
                        )}
                      </div>

                      {/* Play Overlay */}
                      <div className="absolute inset-0 flex items-center justify-center opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 group-[.tv-focused]:opacity-100 transition-opacity motion-reduce:transition-none">
                        <div 
                          tabIndex={0} role="button" onClick={(e) => {
                            e.stopPropagation();
                            // Kids e título futuro abrem detalhes, como no
                            // card de resultado — nunca play direto.
                            if (kidsProfile || (item.releaseDate && item.releaseDate > new Date().toISOString().slice(0, 10))) { onItemClick(item.id, item); return; }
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
                          className="w-11 h-11 bg-orange-600 rounded-full flex items-center justify-center backdrop-blur-sm transform scale-90 [@media(hover:hover)]:group-hover:scale-100 group-focus-within:scale-100 group-[.tv-focused]:scale-100 transition-transform motion-reduce:transition-none shadow-[0_0_15px_rgba(234,88,12,0.6)] text-white motion-safe:[@media(hover:hover)]:hover:scale-110"
                          title="Assistir agora"
                        >
                          <Play className="w-4 h-4 fill-current ml-0.5" />
                        </div>
                      </div>

                      <div className="absolute bottom-3 inset-x-0 px-3">
                        <span className="block font-bold text-xs md:text-sm text-white drop-shadow-md truncate">
                          {item.title}
                        </span>
                        <div className="flex items-center justify-between text-[10px] text-neutral-400 mt-0.5">
                          <span>{item.year}</span>
                          <span className="text-orange-400 font-bold">{item.rating}</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : displayedResults.length > 0 ? (
            <div>
              <div className="flex items-center justify-between mb-6">
                <h2 className="text-xl font-bold text-white border-l-4 border-orange-500 pl-3">
                  Resultados para "{deferredQuery}" ({displayedResults.length})
                </h2>
                {isVerifying ? (
                  <span className="flex items-center gap-2 text-xs text-neutral-400" role="status">
                    <Loader2 className="w-3.5 h-3.5 text-orange-500 animate-spin" />
                    Verificando mais títulos…
                  </span>
                ) : searchIncomplete && (
                  <span className="text-xs text-neutral-400" role="status">
                    Alguns títulos não puderam ser confirmados agora.
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6">
                {displayedResults.map((item, idx) => (
                  <SearchResultCard
                    key={`search-${item.type || 'media'}-${item.id}-${idx}`}
                    index={idx}
                    item={item}
                    onItemClick={onItemClick}
                    onPlay={onPlay}
                    kidsProfile={kidsProfile}
                  />
                ))}
              </div>
            </div>
          ) : isSearching || isVerifying ? (
            <div aria-busy="true">
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6" aria-hidden="true">
                {Array.from({ length: 10 }).map((_, i) => (
                  <div key={i} className="pi-site-skeleton aspect-[2/3] rounded-xl bg-neutral-900/60 border border-neutral-800/60" />
                ))}
              </div>
              <p className="text-center text-sm font-semibold text-neutral-400 mt-6" role="status">Consultando catálogo oficial e TMDB...</p>
            </div>
          ) : searchIncomplete ? (
            <div className="pi-site-empty-in flex flex-col items-center justify-center py-20 text-neutral-500" role="status">
              <p className="text-lg mb-2 text-neutral-300">Não foi possível confirmar os títulos para "{searchQuery}" agora</p>
              <p className="text-sm">A verificação demorou mais que o normal. Tente pesquisar novamente em instantes.</p>
            </div>
          ) : (
            <div className="pi-site-empty-in flex flex-col items-center justify-center py-20 text-neutral-500">
              <p className="text-lg mb-2 text-neutral-300">Nenhum título encontrado para "{searchQuery}"</p>
              <p className="text-sm">Tente pesquisar com outro nome ou palavra-chave.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
