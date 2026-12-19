import React, { useState, useEffect } from 'react';
import { Play, Loader2, Film } from 'lucide-react';
import { sagas, Saga } from '../data/sagas';
import { getDetails, formatImageUrl, formatResponsiveBackdropUrl, buildBackdropSrcSet, FALLBACK_POSTER_IMAGE, type TMDBDetails } from '../services/tmdb';
import { isCamForItem, ensureRuntimeSnapshot, getAudioHint, getAudioHintVersion, getAvailabilitySnapshotVersion, isMediaAvailable, subscribeAudioHints, subscribeAvailabilitySnapshot } from '../utils/mediaUtils';
import { audioBadgeLabel } from '../services/availabilityHints';
import { OnPlayHandler } from '../types';
import { filterForKidsProfile, useKidsProfile } from '../hooks/useKidsProfile';
import { extractTmdbCertification } from '../services/profileScope';

interface SagasPageProps {
  onItemClick: (id: number, item?: any) => void;
  onPlay?: OnPlayHandler;
}

export default function SagasPage({ onItemClick, onPlay }: SagasPageProps) {
  const [activeSaga, setActiveSaga] = useState<Saga>(sagas[0]);
  const [sagaMovies, setSagaMovies] = useState<TMDBDetails[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const kidsProfile = useKidsProfile();
  // Snapshot/áudio como no Provider: filme confirmado/morto pelo
  // runtime e selo de áudio reagem sem remontar a página.
  React.useSyncExternalStore(subscribeAvailabilitySnapshot, getAvailabilitySnapshotVersion, getAvailabilitySnapshotVersion);
  React.useSyncExternalStore(subscribeAudioHints, getAudioHintVersion, getAudioHintVersion);
  useEffect(() => { void ensureRuntimeSnapshot(); }, []);
  // Índice original preservado: filtrar (kids/fonte morta) não renumera
  // a saga — "Parte 2" continua Parte 2 mesmo se a Parte 1 sair da grade.
  const visibleSagaMovies = filterForKidsProfile<TMDBDetails & { certification: string | null; sagaIndex: number }>(
    sagaMovies
      .map((movie, sagaIndex) => ({ ...movie, sagaIndex, certification: extractTmdbCertification(movie) }))
      .filter((movie) => movie.id > 0 && isMediaAvailable({ id: movie.id, title: movie.title || movie.name, type: 'movie' })),
    kidsProfile,
  );
  const firstVisibleMovie = visibleSagaMovies[0];

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [activeSaga]);

  useEffect(() => {
    let cancelled = false;
    async function fetchSagaMovies() {
      setIsLoading(true);
      try {
        const promises = activeSaga.movies.map(id => getDetails(id, 'movie'));
        const results = await Promise.all(promises);
        // Troca rápida de saga: resposta da anterior não pode
        // sobrescrever a grade (nem liberar o spinner) da nova.
        if (!cancelled) setSagaMovies(results.filter((movie) => movie && movie.id > 0));
      } catch (error) {
        console.error("Erro ao buscar filmes da saga:", error);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    }

    fetchSagaMovies();
    return () => { cancelled = true; };
  }, [activeSaga]);

  return (
    <div className="flex-1 w-full bg-[#0a0a0a] min-h-screen text-white pb-24">
      {/* Banner Principal da Saga Ativa */}
      <div className="relative w-full min-h-[480px] sm:min-h-[540px] md:h-[65vh] lg:h-[75vh] flex flex-col justify-end pt-20 sm:pt-24">
        <div className="absolute inset-0">
          <img 
            src={formatResponsiveBackdropUrl(activeSaga.backdrop_path)}
            srcSet={buildBackdropSrcSet(activeSaga.backdrop_path)}
            sizes="100vw"
            decoding="async"
            alt={activeSaga.title}
            className="w-full h-full object-cover opacity-50"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#0a0a0a] via-[#0a0a0a]/80 to-transparent" />
          <div className="absolute inset-0 bg-gradient-to-r from-[#0a0a0a] via-[#0a0a0a]/60 to-transparent" />
          <div className="absolute inset-x-0 top-0 h-44 bg-gradient-to-b from-black/60 via-black/25 to-transparent" />
        </div>

        <div className="relative w-full p-4 sm:p-8 lg:p-12 pb-16 sm:pb-20 lg:pb-24 z-10 flex flex-col md:flex-row gap-6 sm:gap-8 items-start md:items-end">
          <div className="flex-1 max-w-3xl space-y-3 sm:space-y-4">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-500/20 border border-blue-500/30 text-blue-400 text-[10px] sm:text-xs font-black tracking-widest uppercase mb-1 sm:mb-2">
              <Film className="w-3.5 h-3.5" />
              Saga Completa
            </div>
            <h1 className="text-3xl sm:text-4xl md:text-5xl lg:text-7xl font-black text-white tracking-tighter drop-shadow-2xl">
              {activeSaga.title}
            </h1>
            <p className="text-xs sm:text-sm md:text-base lg:text-lg text-neutral-300 max-w-2xl leading-relaxed drop-shadow-md line-clamp-3 sm:line-clamp-none">
              {activeSaga.description}
            </p>
            <div className="flex flex-wrap gap-3 pt-2 sm:pt-4">
              <button
                onClick={() => {
                  if (!firstVisibleMovie) return;
                  // Perfil criança passa pelos detalhes (gate), nunca play direto.
                  if (kidsProfile) { onItemClick(firstVisibleMovie.id, firstVisibleMovie); return; }
                  onPlay?.(firstVisibleMovie.title, `https://v1.watchplay.shop/movie/${firstVisibleMovie.id}`, 'movie', firstVisibleMovie.id, firstVisibleMovie.imdb_id);
                }}
                disabled={isLoading || !firstVisibleMovie}
                className="px-6 sm:px-8 py-3.5 bg-white hover:bg-neutral-200 text-black font-bold rounded-2xl flex items-center justify-center gap-2 transition-[background-color,transform] motion-reduce:transition-none motion-safe:[@media(hover:hover)]:hover:scale-105 motion-safe:active:scale-95 shadow-xl shadow-white/10 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Play className="w-5 h-5 fill-black" />
                {firstVisibleMovie ? `Assistir Parte ${firstVisibleMovie.sagaIndex + 1}` : 'Assistir'}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-[2000px] mx-auto px-4 sm:px-8 lg:px-12 -mt-8 relative z-20 space-y-12">
        
        {/* Seletor de Sagas */}
        <div className="bg-neutral-900/80 backdrop-blur-xl border border-white/10 p-2 sm:p-3 rounded-2xl flex gap-2 overflow-x-auto scrollbar-hide shadow-2xl">
          {sagas.map(saga => (
            <button
              key={saga.id}
              onClick={() => setActiveSaga(saga)}
              className={`whitespace-nowrap px-4 sm:px-6 py-2.5 sm:py-3 rounded-xl font-bold text-xs sm:text-sm transition-all flex items-center gap-2 shrink-0 ${
                activeSaga.id === saga.id
                  ? 'bg-blue-600 text-white shadow-lg shadow-blue-500/30 scale-[1.02]'
                  : 'bg-transparent text-neutral-400 hover:bg-white/5 hover:text-white'
              }`}
            >
              {saga.title}
            </button>
          ))}
        </div>

        {/* Lista de Filmes da Saga */}
        <div>
          <div className="flex items-center justify-between mb-6">
            <h2 className="text-2xl font-bold text-white flex items-center gap-3">
              <span className="w-1.5 h-6 bg-blue-500 rounded-full"></span>
              Ordem Cronológica
            </h2>
            <span className="text-sm font-bold text-neutral-500">
              {visibleSagaMovies.length === activeSaga.movies.length
                ? `${visibleSagaMovies.length} Filmes`
                : `${visibleSagaMovies.length} de ${activeSaga.movies.length} Filmes`}
            </span>
          </div>

          {isLoading ? (
            <div className="flex items-center justify-center min-h-[300px]">
              <Loader2 className="w-10 h-10 text-blue-500 animate-spin" />
            </div>
          ) : visibleSagaMovies.length === 0 ? (
            <p className="py-16 text-center text-sm text-neutral-400" role="status">
              Nenhum filme desta saga está disponível neste perfil no momento.
            </p>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4 md:gap-6">
              {visibleSagaMovies.map((movie, idx) => (
                <div key={movie.id} className="relative group flex flex-col pi-site-card-in" style={{ ["--pi-delay" as any]: `${Math.min(idx, 8) * 35}ms` }}>
                  {/* Badge numérico para ordem */}
                  <div className="absolute -left-2 -top-2 w-8 h-8 rounded-full bg-blue-600 text-white font-black flex items-center justify-center text-sm shadow-lg shadow-blue-900/50 z-20 border-[3px] border-[#0a0a0a]">
                    {movie.sagaIndex + 1}
                  </div>
                  
                  <div 
                    onClick={() => onItemClick(movie.id, movie)} 
                    className="relative rounded-xl overflow-hidden shadow-lg border border-neutral-800 group cursor-pointer aspect-[2/3] hover:border-blue-500/50 hover:shadow-[0_0_20px_rgba(59,130,246,0.25)] transition-all duration-300 w-full"
                  >
                    <img 
                      src={formatImageUrl(movie.poster_path, 'w500') || FALLBACK_POSTER_IMAGE} 
                      alt={movie.title || movie.name || ''}
                      className="w-full h-full object-cover motion-safe:[@media(hover:hover)]:group-hover:scale-105 transition-transform duration-500 motion-reduce:transition-none bg-neutral-900" 
                      loading="lazy" 
                    />
                    <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/20 to-transparent"></div>
                    
                    {/* Badge de nota e CAM */}
                    <div className="absolute top-2.5 left-2.5 right-2.5 flex items-center justify-between z-10">
                      {isCamForItem({ ...movie, type: 'movie', releaseDate: movie.release_date }) ? (
                        <span className="px-2 py-0.5 rounded bg-amber-500 text-black font-black text-[10px] tracking-wider uppercase shadow-md">
                          CAM
                        </span>
                      ) : <span />}
                      {movie.vote_average ? (
                        <span className="px-2 py-0.5 rounded bg-black/70 backdrop-blur-md text-[10px] font-bold text-blue-400 border border-white/10">
                          {movie.vote_average.toFixed(1)} ★
                        </span>
                      ) : <span />}
                    </div>
                    {audioBadgeLabel(getAudioHint(movie.id, 'movie')) && (
                      <span className={`absolute top-10 left-2.5 z-10 px-2 py-0.5 rounded font-black text-[9px] tracking-wider uppercase shadow-md pointer-events-none ${audioBadgeLabel(getAudioHint(movie.id, 'movie')) === 'Dublado' ? 'bg-emerald-500/95 text-black' : 'bg-black/85 text-neutral-200 border border-white/10'}`}>
                        {audioBadgeLabel(getAudioHint(movie.id, 'movie'))}
                      </span>
                    )}

                    {/* Play Overlay */}
                    <div className="absolute inset-0 flex items-center justify-center opacity-0 [@media(hover:hover)]:group-hover:opacity-100 group-focus-within:opacity-100 group-[.tv-focused]:opacity-100 transition-opacity motion-reduce:transition-none">
                      <div 
                        onClick={(e) => {
                          e.stopPropagation();
                          if (kidsProfile) { onItemClick(movie.id, movie); return; }
                          onPlay?.(movie.title || movie.name || '', `https://v1.watchplay.shop/movie/${movie.id}`, 'movie', movie.id, movie.imdb_id);
                        }}
                        className="w-12 h-12 bg-blue-600 rounded-full flex items-center justify-center backdrop-blur-sm transform scale-90 [@media(hover:hover)]:group-hover:scale-100 group-focus-within:scale-100 group-[.tv-focused]:scale-100 transition-transform motion-reduce:transition-none shadow-[0_0_20px_rgba(59,130,246,0.6)] text-white motion-safe:[@media(hover:hover)]:hover:scale-110"
                        title="Assistir agora"
                      >
                        <Play className="w-5 h-5 fill-white text-white ml-0.5" />
                      </div>
                    </div>

                    <div className="absolute bottom-4 inset-x-0 mx-3">
                      <span className="block text-center font-bold text-sm md:text-base uppercase text-white drop-shadow-lg truncate">
                        {movie.title}
                      </span>
                      <span className="block text-center text-xs text-neutral-400 mt-0.5">
                        {[movie.release_date?.substring(0, 4), 'Filme'].filter(Boolean).join(' • ')}
                      </span>
                    </div>
                  </div>
                  
                  <div className="mt-3 pl-1">
                    <h3 className="text-xs sm:text-sm font-bold text-neutral-200 line-clamp-2 group-hover:text-blue-400 transition-colors">
                      {movie.title}
                    </h3>
                    <p className="text-[10px] sm:text-xs text-neutral-500 mt-1 font-semibold uppercase tracking-wider">Parte {movie.sagaIndex + 1}</p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
