import { useState, useEffect, useCallback } from "react";
import { getDetails, getCollection } from "../services/tmdb";
import { sagas } from "../data/sagas";
import { isFutureReleaseDate } from "../utils/releaseDate";
export { isFutureReleaseDate } from "../utils/releaseDate";
import type { NextMovieInfo } from "../components/NetflixPlayerSkin";

// Detecção de continuação de filmes (coleção oficial TMDB + catálogo local
// de sagas) e navegação para o próximo filme da franquia.
// Extraído de VideoPlayerModal.tsx (Fase 1 da refatoração, sem mudança de comportamento).

interface UseNextMovieInfoOptions {
  isOpen: boolean;
  isSeries: boolean;
  tmdbId?: number;
  resolvedId: string;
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
  quality?: string;
  selectedServerKey: string;
}

export function useNextMovieInfo({ isOpen, isSeries, tmdbId, resolvedId, onPlayMovie, quality, selectedServerKey }: UseNextMovieInfoOptions) {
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
    // Troca de filme sem desmontar: continuação do anterior sai já —
    // senão o card/tela de fim do novo oferecia ele mesmo (A->B mantinha
    // nextMovieInfo=B até a busca da continuação de B resolver).
    setNextMovieInfo(null);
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
              // Sequência anunciada e ainda não lançada não tem fonte:
              // oferecer o card só terminava em erro de reprodução.
              if (isFutureReleaseDate(nextPart.release_date)) {
                if (isMounted) setNextMovieInfo(null);
                return;
              }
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
            // Mesmo filtro da coleção oficial: saga local também pode
            // apontar pra sequência ainda não lançada (sem fonte).
            if (isMounted && details && isFutureReleaseDate(details.release_date)) {
              setNextMovieInfo(null);
              return;
            }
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
        movie.backdrop_path ? `https://image.tmdb.org/t/p/w1280${movie.backdrop_path}` : undefined,
        movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : undefined,
        false,
        selectedServerKey
      );
    }
  }, [onPlayMovie, quality, selectedServerKey]);

  return { nextMovieInfo, handlePlayNextMovie };
}
