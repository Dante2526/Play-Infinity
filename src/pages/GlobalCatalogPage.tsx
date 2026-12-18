
import React, { useState, useEffect, useRef } from "react";
import { ChevronLeft, ChevronRight, Film, Play, SlidersHorizontal } from "lucide-react";
import { FilterChip } from '../components/FilterChip';
import { CatalogItem, checkIsCam, ensureRuntimeSnapshot, getAudioHint, getAudioHintVersion, getAvailabilitySnapshotVersion, isMediaAvailable, subscribeAudioHints, subscribeAvailabilitySnapshot } from "../utils/mediaUtils";
import { audioBadgeLabel, resolveAudioHint } from "../services/availabilityHints";
import { 
  discoverMovies,
  discoverSeries,
  getGenreNames,
  getGenreIdByName,
  formatImageUrl,
  formatResponsiveBackdropUrl,
  formatPosterUrl,
  hasTmdbArtwork,
  catalogGenreChips,
  hasGenreName,
  enrichItemsCertification,
  TMDBItem,
  FALLBACK_POSTER_IMAGE
} from "../services/tmdb";
import { getAllCatalogItems } from "../services/favorites";
import { filterForKidsProfile, useKidsProfile } from "../hooks/useKidsProfile";
import { OnPlayHandler } from "../types";
import { CatalogPager, paginationWindow } from "../services/catalogPaging";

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

  // Inicial já no recorte que abre a página (lançamentos do ano c/
  // fonte): o catálogo local cru mostrava título antigo/sem fonte
  // sob o chip de lançamentos enquanto o fetch não voltava.
  const initialVisibleItems = React.useMemo(
    () => initialLocalItems.filter(item => isMediaAvailable(item) && Number(item.year) === CURRENT_YEAR),
    [initialLocalItems],
  );
  const [items, setItems] = useState<CatalogItem[]>(initialVisibleItems);
  const kidsProfile = useKidsProfile();
  const visibleItems = React.useMemo(
    () => filterForKidsProfile<CatalogItem>(items, kidsProfile),
    [items, kidsProfile],
  );
  // Loading desde a abertura: com o estático do ano vazio, loading
  // falso mostrava "nenhum título" (flash vazio) antes do fetch.
  const [loading, setLoading] = useState<boolean>(true);
  // Snapshot/áudio como no Provider: título confirmado pelo runtime
  // entra e selo de áudio aparece sem remontar a página.
  const snapshotVersion = React.useSyncExternalStore(subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, getAvailabilitySnapshotVersion);
  React.useSyncExternalStore(subscribeAudioHints, getAudioHintVersion, getAudioHintVersion);
  useEffect(() => { void ensureRuntimeSnapshot(); }, []);
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [totalCount, setTotalCount] = useState<number>(0);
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
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
      });
    }
  };

  // Chips por tipo: séries usam compostos (10759/10765 são um id só
  // em TV) e sem Romance/Terror/Thriller, que TV não tem.
  const availableGenres = catalogGenreChips(type === 'series' ? 'series' : 'movie');

  // Anos relativos ao corrente: fixos em 2023-2025, a virada de ano
  // deixava o ano anterior sem chip e as faixas envelheciam.
  const yearRanges = [
    { label: "Todos os Anos", value: "all" },
    { label: LAUNCHES_YEAR_LABEL, year: CURRENT_YEAR },
    { label: String(CURRENT_YEAR - 1), year: CURRENT_YEAR - 1 },
    { label: String(CURRENT_YEAR - 2), year: CURRENT_YEAR - 2 },
    { label: String(CURRENT_YEAR - 3), year: CURRENT_YEAR - 3 },
    { label: `${CURRENT_YEAR - 6} - ${CURRENT_YEAR - 4}`, range: { from: CURRENT_YEAR - 6, to: CURRENT_YEAR - 4 } },
    { label: `${CURRENT_YEAR - 16} - ${CURRENT_YEAR - 7}`, range: { from: CURRENT_YEAR - 16, to: CURRENT_YEAR - 7 } },
  ];

  // Fetch from TMDB Discover API. Paginação por cursor com sobra
  // (CatalogPager): nada pula entre páginas, página vazia/429 não
  // descarta as vizinhas e o total vem da melhor página do lote.
  const pagerRef = useRef<{ key: string; pager: CatalogPager<CatalogItem> } | null>(null);
  const lastPageRef = useRef<number>(1);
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
    const genreId = effectiveGenre !== 'all' ? getGenreIdByName(effectiveGenre) : undefined;
    const selectedYearObj = yearRanges.find(r => r.label === effectiveYear);
    const targetYear = (selectedYearObj as any)?.year;
    const targetRange = (selectedYearObj as any)?.range;
    // Fallback local respeita os filtros ativos: antes, filtro sem
    // resultado no TMDB (ou erro) mostrava o catálogo inteiro sem
    // filtro como se fosse o resultado do filtro. Gênero sem
    // caixa/acento e chip composto casando com o estático.
    const localFiltered = () => initialLocalItems.filter(isMediaAvailable).filter(item => {
      if (!hasGenreName(item.genres, effectiveGenre)) return false;
      const y = Number(item.year) || 0;
      if (targetRange) return y >= targetRange.from && y <= targetRange.to;
      if (targetYear) return y === targetYear;
      return true;
    });

    const mapItem = (item: TMDBItem): CatalogItem => {
      const poster = formatPosterUrl(item);
      const isMovie = type === 'movies';
      return {
        id: item.id,
        tmdbId: item.id,
        title: (isMovie ? item.title || item.name : item.name || item.title) || "Sem título",
        imageUrl: poster,
        posterUrl: poster,
        backdropUrl: formatResponsiveBackdropUrl(item.backdrop_path || item.poster_path),
        type: isMovie ? 'movie' : 'series',
        genres: getGenreNames(item.genre_ids || []),
        synopsis: item.overview || "Sinopse não disponível no momento.",
        year: parseInt(((isMovie ? item.release_date : item.first_air_date) || '').substring(0, 4)) || undefined,
        rating: item.vote_average ? `${item.vote_average.toFixed(1)} ★` : undefined,
        duration: isMovie ? "Filme" : "Série",
        adult: item.adult === true,
        original_language: item.original_language,
        genre_ids: item.genre_ids || [],
        certification: item.certification,
        playerUrl: isMovie
          ? `https://v1.watchplay.shop/movie/${item.id}`
          : `https://v1.watchplay.shop/tvshow/${item.id}/1/1`,
      };
    };

    const fetchTmdbPage = async (pg: number) => {
      const res = type === 'movies'
        ? await discoverMovies(pg, genreId, sortBy, targetYear, targetRange)
        : await discoverSeries(pg, genreId, sortBy, targetYear, targetRange);
      let items = (res.results || [])
        .filter((m: TMDBItem) => hasTmdbArtwork(m) && isMediaAvailable({
          id: m.id, title: m.title || m.name, type: type === 'movies' ? 'movie' : 'series',
        }))
        .map(mapItem);
      // Perfil criança: classificação enriquecida e filtro antes do
      // buffer, pra página encher com título kids de verdade.
      if (kidsProfile) {
        items = filterForKidsProfile(await enrichItemsCertification(items), true);
      }
      return { items, totalPages: res.total_pages, totalResults: res.total_results, failed: !res.total_pages };
    };

    const baseKey = [type, effectiveGenre, effectiveYear, sortBy, kidsProfile ? 'kids' : 'adult'].join('|');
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
      // Troca de filtro: skeleton no lugar da grade do recorte
      // anterior. Snapshot novo no mesmo recorte mantém a grade.
      if (recorteChanged && !isInitialMount.current) setItems([]);
    }
    if (lastPageRef.current !== effectivePage) {
      lastPageRef.current = effectivePage;
      setItems([]);
    }
    isInitialMount.current = false;
    setLoading(true);

    const loadCatalog = async () => {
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
        } else if (slice.exhausted && effectivePage > slice.totalPages) {
          setTotalPages(slice.totalPages);
          setCurrentPage(slice.totalPages);
        } else if (effectivePage === 1) {
          const fallback = kidsProfile
            ? filterForKidsProfile(await enrichItemsCertification(localFiltered()), true)
            : localFiltered();
          if (!isMounted) return;
          setItems(fallback);
          setTotalPages(1);
          setTotalCount(fallback.length);
        } else {
          setItems([]);
          setTotalPages(slice.totalPages);
        }
      } catch (err) {
        console.error("Erro ao carregar catálogo completo:", err);
        if (isMounted) {
          setItems(localFiltered());
          setTotalPages(1);
        }
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    loadCatalog();

    return () => {
      isMounted = false;
    };
  }, [type, currentPage, filterGenre, filterYear, sortBy, snapshotVersion, kidsProfile]);

  const pageTitle = type === 'movies' ? 'Catálogo de Filmes' : 'Catálogo de Séries';
  const pageDescription = type === 'movies'
    ? 'Filmes com fonte confirmada no catálogo, em alta definição.'
    : 'Séries com fonte confirmada no catálogo, com temporadas e episódios.';

  return (
    <div className="pi-site-page-in flex-1 w-full flex flex-col z-20 relative min-h-screen">
      {/* Global Hero Header */}
      <div className="pi-site-hero-in relative pt-24 md:pt-32 pb-4 md:pb-8 px-4 md:px-12 bg-[#0a0a0a]">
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

      <main className="pi-site-content-in flex-1 px-4 md:px-12 py-4 md:py-6 space-y-6 md:space-y-8 bg-[#0a0a0a]">
        {/* FILTERS */}
        <div className="pi-site-row-in space-y-4 bg-neutral-950/60 p-3.5 md:p-5 rounded-2xl border border-neutral-800/80 text-center">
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
        {loading && visibleItems.length === 0 ? (
          <div ref={gridSectionRef} className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6 py-4 scroll-mt-20">
            {Array.from({ length: 20 }).map((_, i) => (
              <div key={i} className="pi-site-skeleton aspect-[2/3] rounded-xl bg-neutral-900/60 border border-neutral-800/60" />
            ))}
          </div>
        ) : visibleItems.length > 0 ? (
          <section ref={gridSectionRef} className="space-y-8 scroll-mt-20" aria-busy={loading}>
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-4 md:gap-6">
              {visibleItems.map((item, idx) => (
                <div 
                  key={`cat-${item.type}-${item.id}-${idx}`} 
                  tabIndex={0} 
                  role="button" 
                  data-tv-focusable="true"
                  onFocus={(e) => {
                    const el = e.currentTarget;
                    if (el.dataset.tvFocused !== "true" && el.matches(":focus-visible")) {
                      el.scrollIntoView({
                        block: "nearest",
                        inline: "nearest",
                        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
                      });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || (e as any).keyCode === 13) {
                      e.preventDefault();
                      onItemClick(item.id, item);
                    }
                  }}
                  onClick={() => onItemClick(item.id, item)} 
                  style={{ ["--pi-delay" as any]: `${Math.min(idx, 8) * 35}ms` }}
                  className="pi-site-card-in relative rounded-xl overflow-hidden shadow-lg border border-neutral-800 group cursor-pointer aspect-[2/3] hover:border-orange-500/50 hover:shadow-[0_0_20px_rgba(234,88,12,0.25)] transition-all duration-300"
                >
                  <img 
                    src={item.posterUrl || item.imageUrl || FALLBACK_POSTER_IMAGE} 
                    alt={item.title} 
                    className="w-full h-full object-cover motion-safe:[@media(hover:hover)]:group-hover:scale-105 transition-transform duration-500 motion-reduce:transition-none bg-neutral-900" 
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
                    {item.rating ? (
                      <span className="px-2 py-0.5 rounded bg-black/70 backdrop-blur-md text-[10px] font-bold text-orange-400 border border-white/10">
                        {item.rating}
                      </span>
                    ) : <span />}
                  </div>

                  {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) && (
                    <span className={`absolute top-10 left-2.5 z-10 px-2 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow-md ${audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt)) === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
                      {audioBadgeLabel(resolveAudioHint(getAudioHint(item.tmdbId || item.id, item.type), item.audioHint, item.audioHintAt))}
                    </span>
                  )}

                  {/* Play Overlay */}
                  <div className="absolute inset-0 flex items-center justify-center opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 group-[.tv-focused]:opacity-100 transition-opacity motion-reduce:transition-none">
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
                      className="w-12 h-12 bg-orange-600 rounded-full flex items-center justify-center backdrop-blur-sm transform scale-90 [@media(hover:hover)]:group-hover:scale-100 group-focus-within:scale-100 group-[.tv-focused]:scale-100 transition-transform motion-reduce:transition-none shadow-[0_0_20px_rgba(234,88,12,0.6)] text-white motion-safe:[@media(hover:hover)]:hover:scale-110"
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
                      {[item.year, item.genres?.[0] || (type === 'movies' ? 'Filme' : 'Série')].filter(Boolean).join(' • ')}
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
                  {paginationWindow(currentPage, totalPages, 5).map((pageNum) => {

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
                            ? "pi-site-chip-pop bg-orange-600 text-white shadow-md shadow-orange-600/30"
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
          <div className="pi-site-empty-in flex flex-col items-center justify-center py-20 text-neutral-500">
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
