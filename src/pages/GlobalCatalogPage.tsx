
import React, { useState, useEffect, useRef } from "react";
import { ChevronLeft, ChevronRight, Film, Play, SlidersHorizontal } from "lucide-react";
import { FilterChip } from '../components/FilterChip';
import { CatalogItem, checkIsCam, getAudioHint, isMediaAvailable } from "../utils/mediaUtils";
import { audioBadgeLabel } from "../services/availabilityHints";
import { 
  discoverMovies,
  discoverSeries,
  getGenreNames,
  getGenreIdByName,
  formatImageUrl,
  formatResponsiveBackdropUrl,
  formatPosterUrl,
  hasTmdbArtwork,
  TMDBItem,
  FALLBACK_POSTER_IMAGE
} from "../services/tmdb";
import { getAllCatalogItems } from "../services/favorites";
import { filterForKidsProfile, useKidsProfile } from "../hooks/useKidsProfile";
import { OnPlayHandler } from "../types";
import { catalogTotalPages, mergeCatalogPage, tmdbPagesForCatalogPage } from "../services/catalogPaging";

const CURRENT_YEAR = new Date().getFullYear();
export const LAUNCHES_YEAR_LABEL = `${CURRENT_YEAR} (Lançamentos)`;

const FALLBACK_POSTER = "https://images.unsplash.com/photo-1536440136628-849c177e76a1?auto=format&fit=crop&w=500&q=80";

const handlePosterError = (e: React.SyntheticEvent<HTMLImageElement, Event>, backdropUrl?: string) => {
  const target = e.currentTarget;
  if (backdropUrl && target.src !== backdropUrl) {
    target.src = backdropUrl;
  } else {
    target.onerror = null;
    target.src = FALLBACK_POSTER;
  }
};

export function GlobalCatalogPage({ 
  type, 
  onItemClick,
  onPlay 
}: { 
  type: 'movies' | 'series', 
  onItemClick: (id: number, item?: CatalogItem) => void,
  onPlay?: OnPlayHandler
}) {
  // Combine curated items from data.ts
  const allCatalogs = React.useMemo(() => getAllCatalogItems(), []);
  const typeFilter = type === 'movies' ? 'movie' : 'series';
  const initialLocalItems = React.useMemo(
    () => allCatalogs.filter(item => item.type === typeFilter),
    [allCatalogs, typeFilter]
  );

  const [items, setItems] = useState<CatalogItem[]>(initialLocalItems);
  const kidsProfile = useKidsProfile();
  const visibleItems = React.useMemo(
    () => filterForKidsProfile<CatalogItem>(items, kidsProfile),
    [items, kidsProfile],
  );
  const [loading, setLoading] = useState<boolean>(initialLocalItems.length === 0);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [totalPages, setTotalPages] = useState<number>(500);
  const [totalCount, setTotalCount] = useState<number>(10000);
  const [filterGenre, setFilterGenre] = useState<string>('all');
  // Abre direto nos lançamentos do ano (pedido do Near), não em todos os anos/gêneros.
  const [filterYear, setFilterYear] = useState<string>(LAUNCHES_YEAR_LABEL);
  const [sortBy, setSortBy] = useState<string>('popularity.desc');
  const gridSectionRef = useRef<HTMLDivElement>(null);
  const isInitialMount = useRef<boolean>(true);
  const prevTypeRef = useRef(type);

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

  const availableGenres = [
    "Ação", "Aventura", "Animação", "Comédia", "Crime",
    "Documentário", "Drama", "Família", "Fantasia",
    "Ficção científica", "Mistério", "Romance", "Terror", "Thriller"
  ];

  const yearRanges = [
    { label: "Todos os Anos", value: "all" },
    { label: LAUNCHES_YEAR_LABEL, year: CURRENT_YEAR },
    { label: "2025", year: 2025 },
    { label: "2024", year: 2024 },
    { label: "2023", year: 2023 },
    // Faixa de verdade: antes "2020-2022" filtrava só 2022 e
    // "2010-2019" só 2015.
    { label: "2020 - 2022", range: { from: 2020, to: 2022 } },
    { label: "2010 - 2019", range: { from: 2010, to: 2019 } },
  ];

  // Fetch from TMDB Discover API
  useEffect(() => {
    let isMounted = true;
    const typeChanged = prevTypeRef.current !== type;
    prevTypeRef.current = type;
    const effectivePage = typeChanged ? 1 : currentPage;
    const effectiveGenre = typeChanged ? 'all' : filterGenre;
    const effectiveYear = typeChanged ? LAUNCHES_YEAR_LABEL : filterYear;
    if (typeChanged) {
      if (currentPage !== 1) setCurrentPage(1);
      if (filterGenre !== 'all') setFilterGenre('all');
      if (filterYear !== LAUNCHES_YEAR_LABEL) setFilterYear(LAUNCHES_YEAR_LABEL);
    }
    setLoading(true);

    const loadCatalog = async () => {
      try {
        const genreId = effectiveGenre !== 'all' ? getGenreIdByName(effectiveGenre) : undefined;
        const selectedYearObj = yearRanges.find(r => r.label === effectiveYear);
        const targetYear = (selectedYearObj as any)?.year;
        const targetRange = (selectedYearObj as any)?.range;

        if (type === 'movies') {
          const pages = await Promise.all(tmdbPagesForCatalogPage(effectivePage).map(pg => discoverMovies(pg, genreId, sortBy, targetYear, targetRange)));
          if (!isMounted) return;
          const res = pages[0];

          if (res && res.results && res.results.length > 0) {
            const formatted: CatalogItem[] = mergeCatalogPage(pages.map(pg => (pg.results || [])
              .filter((m: TMDBItem) => hasTmdbArtwork(m) && isMediaAvailable({ id: m.id, title: m.title || m.name, type: 'movie' }))
              .map((m: TMDBItem) => {
                const poster = formatPosterUrl(m);
                return {
                  id: m.id,
                  tmdbId: m.id,
                  title: m.title || m.name || "Sem título",
                  imageUrl: poster,
                  posterUrl: poster,
                  backdropUrl: formatResponsiveBackdropUrl(m.backdrop_path || m.poster_path),
                  type: 'movie',
                  genres: getGenreNames(m.genre_ids || []),
                  synopsis: m.overview || "Sinopse não disponível no momento.",
                  year: parseInt(m.release_date?.substring(0, 4) || '2024'),
                  rating: `${m.vote_average ? m.vote_average.toFixed(1) : '8.0'} ★`,
                  duration: "Filme",
                  match: Math.min(99, Math.round((m.vote_average || 7.5) * 10) + 5),
                  playerUrl: `https://v1.watchplay.shop/movie/${m.id}`,
                };
              })), item => `movie-${item.id}`);
            setItems(formatted);
            setTotalPages(catalogTotalPages(res.total_pages || 1));
            setTotalCount(res.total_results || 10000);
          } else {
            setItems(initialLocalItems.filter(isMediaAvailable));
            setTotalPages(1);
          }
        } else {
          // Séries
          const pages = await Promise.all(tmdbPagesForCatalogPage(effectivePage).map(pg => discoverSeries(pg, genreId, sortBy, targetYear, targetRange)));
          if (!isMounted) return;
          const res = pages[0];

          if (res && res.results && res.results.length > 0) {
            const formatted: CatalogItem[] = mergeCatalogPage(pages.map(pg => (pg.results || [])
              .filter((s: TMDBItem) => hasTmdbArtwork(s) && isMediaAvailable({ id: s.id, title: s.name || s.title, type: 'series' }))
              .map((s: TMDBItem) => {
                const poster = formatPosterUrl(s);
                return {
                  id: s.id,
                  tmdbId: s.id,
                  title: s.name || s.title || "Sem título",
                  imageUrl: poster,
                  posterUrl: poster,
                  backdropUrl: formatResponsiveBackdropUrl(s.backdrop_path || s.poster_path),
                  type: 'series',
                  genres: getGenreNames(s.genre_ids || []),
                  synopsis: s.overview || "Sinopse não disponível no momento.",
                  year: parseInt(s.first_air_date?.substring(0, 4) || '2024'),
                  rating: `${s.vote_average ? s.vote_average.toFixed(1) : '8.0'} ★`,
                  duration: "Série",
                  match: Math.min(99, Math.round((s.vote_average || 7.5) * 10) + 5),
                  playerUrl: `https://v1.watchplay.shop/tvshow/${s.id}/1/1`,
                };
              })), item => `series-${item.id}`);
            setItems(formatted);
            setTotalPages(catalogTotalPages(res.total_pages || 1));
            setTotalCount(res.total_results || 10000);
          } else {
            setItems(initialLocalItems.filter(isMediaAvailable));
            setTotalPages(1);
          }
        }
      } catch (err) {
        console.error("Erro ao carregar catálogo completo:", err);
        if (isMounted) {
          setItems(initialLocalItems);
          setTotalPages(1);
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    loadCatalog();
    if (currentPage > 1) {
      scrollToGrid();
    }

    return () => {
      isMounted = false;
    };
  }, [type, currentPage, filterGenre, filterYear, sortBy]);

  const pageTitle = type === 'movies' ? 'Catálogo de Filmes' : 'Catálogo de Séries';
  const pageDescription = type === 'movies' 
    ? 'Acesso direto a mais de 500.000 filmes em alta definição.' 
    : 'Acesso completo a dezenas de milhares de séries, temporadas e episódios com multi-servidores.';

  return (
    <div className="flex-1 w-full flex flex-col z-20 relative min-h-screen">
      {/* Global Hero Header */}
      <div className="relative pt-24 md:pt-32 pb-4 md:pb-8 px-4 md:px-12 bg-[#0a0a0a]">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-3 md:gap-4">
          <div>
            <h1 className="text-3xl md:text-5xl lg:text-6xl font-black text-white tracking-tighter drop-shadow-lg leading-tight uppercase">
              {pageTitle}
            </h1>
            <p className="text-neutral-400 mt-1 md:mt-2 max-w-2xl text-xs md:text-base">
              {pageDescription}
            </p>
          </div>

          {/* Seletor de Ordenação */}
          <div className="flex items-center gap-2 bg-neutral-900 border border-neutral-800 rounded-xl px-3 py-1.5 self-start md:self-auto shrink-0">
            <span className="text-xs text-neutral-400">Ordenar por:</span>
            <select
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value);
                setCurrentPage(1);
              }}
              className="bg-transparent text-white text-xs font-bold focus:outline-none cursor-pointer"
            >
              <option value="popularity.desc" className="bg-neutral-900 text-white">Mais Populares</option>
              <option value="vote_average.desc" className="bg-neutral-900 text-white">Melhor Avaliados</option>
              <option value="primary_release_date.desc" className="bg-neutral-900 text-white">Lançamentos Recentes</option>
            </select>
          </div>
        </div>
      </div>

      <main className="flex-1 px-4 md:px-12 py-4 md:py-6 space-y-6 md:space-y-8 bg-[#0a0a0a] animate-in fade-in duration-500">
        {/* FILTERS */}
        <div className="space-y-4 bg-neutral-950/60 p-3.5 md:p-5 rounded-2xl border border-neutral-800/80 text-center">
          {/* Gêneros */}
          <div>
            <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider block mb-2 text-center">
              Gênero
            </span>
            <div className="flex flex-wrap justify-center items-center gap-1.5 md:gap-2">
              <FilterChip 
                label="Todos Gêneros" 
                active={filterGenre === 'all'} 
                tabIndex={0} role="button" onClick={() => { setFilterGenre('all'); setCurrentPage(1); }} 
              />
              {availableGenres.map(genre => (
                <FilterChip 
                  key={genre} 
                  label={genre} 
                  active={filterGenre === genre} 
                  tabIndex={0} role="button" onClick={() => { setFilterGenre(genre); setCurrentPage(1); }} 
                />
              ))}
            </div>
          </div>
          
          {/* Anos */}
          <div>
            <span className="text-[11px] font-semibold text-neutral-400 uppercase tracking-wider block mb-2 text-center">
              Ano de Lançamento
            </span>
            <div className="flex flex-wrap justify-center items-center gap-1.5 md:gap-2">
              {yearRanges.map(range => (
                <FilterChip 
                  key={range.label} 
                  label={range.label} 
                  active={filterYear === range.label || (filterYear === 'all' && range.value === 'all')} 
                  tabIndex={0} role="button" onClick={() => { setFilterYear(range.value === 'all' ? 'all' : range.label); setCurrentPage(1); }} 
                />
              ))}
            </div>
          </div>
        </div>

        {/* LOADING STATE */}
        {loading ? (
          <div ref={gridSectionRef} className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6 py-4 scroll-mt-20">
            {Array.from({ length: 20 }).map((_, i) => (
              <div key={i} className="aspect-[2/3] rounded-xl bg-neutral-900/60 animate-pulse border border-neutral-800/60" />
            ))}
          </div>
        ) : visibleItems.length > 0 ? (
          <section ref={gridSectionRef} className="space-y-8 scroll-mt-20">
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6">
              {visibleItems.map((item, idx) => (
                <div 
                  key={`cat-${item.type}-${item.id}-${idx}`} 
                  tabIndex={0} 
                  role="button" 
                  data-tv-focusable="true"
                  onFocus={(e) => {
                    e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || (e as any).keyCode === 13) {
                      e.preventDefault();
                      onItemClick(item.id, item);
                    }
                  }}
                  onClick={() => onItemClick(item.id, item)} 
                  className="relative rounded-xl overflow-hidden shadow-lg border border-neutral-800 group cursor-pointer aspect-[2/3] hover:border-orange-500/50 hover:shadow-[0_0_20px_rgba(234,88,12,0.25)] transition-all duration-300"
                >
                  <img 
                    src={item.posterUrl || item.imageUrl || FALLBACK_POSTER_IMAGE} 
                    alt={item.title} 
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500 bg-neutral-900" 
                    loading="lazy" 
                    decoding="async"
                    onError={(e) => handlePosterError(e, item.backdropUrl)}
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/20 to-transparent"></div>
                  
                  {/* Badge de nota e CAM */}
                  <div className="absolute top-2.5 left-2.5 right-2.5 flex items-center justify-between z-10">
                    {checkIsCam(item.title, item.quality) ? (
                      <span className="px-2 py-0.5 rounded bg-amber-500 text-black font-black text-[10px] tracking-wider uppercase shadow-md">
                        CAM
                      </span>
                    ) : <span />}
                    <span className="px-2 py-0.5 rounded bg-black/70 backdrop-blur-md text-[10px] font-bold text-orange-400 border border-white/10">
                      {item.rating || "8.5 ★"}
                    </span>
                  </div>

                  {audioBadgeLabel(item.audioHint ?? getAudioHint(item.tmdbId || item.id, item.type)) && (
                    <span className={`absolute top-10 left-2.5 z-10 px-2 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow-md ${audioBadgeLabel(item.audioHint ?? getAudioHint(item.tmdbId || item.id, item.type)) === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
                      {audioBadgeLabel(item.audioHint ?? getAudioHint(item.tmdbId || item.id, item.type))}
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

                  <div className="absolute bottom-4 inset-x-0 mx-3">
                    <span className="block text-center font-bold text-sm md:text-base uppercase text-white drop-shadow-lg truncate">
                      {item.title}
                    </span>
                    <span className="block text-center text-xs text-neutral-400 mt-0.5">
                      {item.year || 2024} • {item.genres?.[0] || (type === 'movies' ? 'Filme' : 'Série')}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            {/* PAGINATION CONTROLS */}
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-6 border-t border-neutral-800">
              <span className="text-xs text-neutral-400">
                Página <strong className="text-white">{currentPage}</strong> de <strong className="text-white">{totalPages}</strong>
              </span>

              <div className="flex items-center gap-2">
                <button
                  tabIndex={0} 
                  role="button" 
                  data-tv-focusable="true"
                  onClick={() => {
                    setCurrentPage(p => Math.max(1, p - 1));
                    scrollToGrid();
                  }}
                  disabled={currentPage <= 1}
                  className="px-3 py-1.5 rounded-xl bg-neutral-900 border border-neutral-800 text-white text-xs font-bold hover:bg-neutral-800 disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-1 cursor-pointer"
                >
                  <ChevronLeft className="w-4 h-4" /> Anterior
                </button>

                <div className="flex items-center gap-1">
                  {[...Array(Math.min(5, totalPages))].map((_, i) => {
                    let pageNum = currentPage;
                    if (currentPage <= 3) pageNum = i + 1;
                    else if (currentPage >= totalPages - 2) pageNum = totalPages - 4 + i;
                    else pageNum = currentPage - 2 + i;

                    if (pageNum < 1 || pageNum > totalPages) return null;

                    return (
                      <button
                        key={pageNum}
                        tabIndex={0} 
                        role="button" 
                        data-tv-focusable="true"
                        onClick={() => {
                          setCurrentPage(pageNum);
                          scrollToGrid();
                        }}
                        className={`w-8 h-8 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                          currentPage === pageNum
                            ? "bg-orange-600 text-white shadow-md shadow-orange-600/30"
                            : "bg-neutral-900 text-neutral-400 hover:text-white border border-neutral-800"
                        }`}
                      >
                        {pageNum}
                      </button>
                    );
                  })}
                </div>

                <button
                  tabIndex={0} 
                  role="button" 
                  data-tv-focusable="true"
                  onClick={() => {
                    setCurrentPage(p => Math.min(totalPages, p + 1));
                    scrollToGrid();
                  }}
                  disabled={currentPage >= totalPages}
                  className="px-3 py-1.5 rounded-xl bg-neutral-900 border border-neutral-800 text-white text-xs font-bold hover:bg-neutral-800 disabled:opacity-30 disabled:cursor-not-allowed flex items-center gap-1 cursor-pointer"
                >
                  Próxima <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          </section>
        ) : (
          <div className="flex flex-col items-center justify-center py-20 text-neutral-500">
            <Film className="w-16 h-16 mb-4 opacity-50" />
            <h3 className="text-xl font-bold text-neutral-400">Nenhum título encontrado</h3>
            <p className="text-sm mt-1">Tente trocar os filtros ou a ordenação selecionada.</p>
            {/* Página do TMDB toda sem fonte confirmada não pode prender o
                usuário: sem isto a paginação sumia junto com a grade. */}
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
