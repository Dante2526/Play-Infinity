import { useState, useEffect, useCallback } from "react";
import { getDetails, getCollection } from "../services/tmdb";
import { sagas } from "../data/sagas";
import { isFutureReleaseDate } from "../utils/releaseDate";
export { isFutureReleaseDate } from "../utils/releaseDate";
import type { NextMovieInfo } from "../components/NetflixPlayerSkin";
import { getApiBaseUrl } from "../utils/apiBaseUrl";

// ── Prova de fonte do próximo título/episódio (itens 17/35) ─────────
// TMDB dizer que o próximo existe NÃO é fonte pra assistir (mesma
// regra do sino: episodeSourceGate). A evidência é o
// check-playable-batch ESTRITO do episódio/filme exato — temporada
// listada ou sonda de outro episódio não anunciam o próximo.
// Veredito: true = fonte provada; false = ausência provada;
// null = inconclusivo (rede/timeout/resposta estranha) — inconclusivo
// não anuncia nem apaga, a próxima validação tenta de novo.
export const NEXT_SOURCE_PROOF_TTL_MS = 60 * 60 * 1000;
export const NEXT_SOURCE_ABSENT_TTL_MS = 10 * 60 * 1000;

export function sourceProofVerdict(
  data: any,
  tmdbId: number,
  type: "movie" | "tv",
  season?: number,
  episode?: number,
): boolean | null {
  if (!data || typeof data !== "object") return null;
  if (Array.isArray(data.items)) {
    return data.items.some((i: any) =>
      Number(i?.id) === tmdbId && i?.type === type
      && (season === undefined || i?.season === undefined || Number(i.season) === season)
      && (episode === undefined || i?.episode === undefined || Number(i.episode) === episode));
  }
  // Servidor antigo sem `items`: só o filme exato vale pelo id; série
  // sem episódio exato na resposta NÃO prova o episódio alvo.
  if (type === "movie" && Array.isArray(data.playableMovieIds)) {
    return data.playableMovieIds.map(Number).includes(tmdbId);
  }
  return null;
}

/** Validação do próximo ainda fresca? Expirada não anuncia (item 17). */
export function isNextValidationFresh(expiresAt: number | null | undefined, now: number): boolean {
  return typeof expiresAt === "number" && expiresAt > now;
}

export async function verifyExactSourceProof(input: {
  tmdbId: number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name?: string;
}): Promise<boolean | null> {
  if (!Number.isInteger(input.tmdbId) || input.tmdbId <= 0) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`${getApiBaseUrl()}/api/check-playable-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        exactEpisode: true,
        items: [{
          id: input.tmdbId,
          type: input.type,
          ...(input.name ? { name: input.name } : {}),
          ...(input.type === "tv" ? { season: input.season || 1, episode: input.episode || 1 } : {}),
        }],
      }),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return null;
    return sourceProofVerdict(
      await res.json(), input.tmdbId, input.type,
      input.type === "tv" ? (input.season || 1) : undefined,
      input.type === "tv" ? (input.episode || 1) : undefined,
    );
  } catch {
    return null;
  }
}

// ── Classificação provada do download kids (item 19) ────────────────
// O registro do download (downloadService) não guarda classificação;
// quando o gate kids prova um título (catálogo/TMDB) que é download
// do próprio perfil criança, a prova fica registrada aqui p/ o modo
// avião não depender de rede. Sem prova registrada (e sem catálogo),
// continua fora do kids — regra fechada, sem classificação não entra.
export const KIDS_DOWNLOAD_CERT_KEY = "playinfinity_kids_download_cert_v1";

export interface KidsDownloadCertEntry {
  certification: string;
  profileId: string;
  provenAt: number;
}

export function readKidsDownloadCerts(): Record<string, KidsDownloadCertEntry> {
  try {
    const parsed = JSON.parse(localStorage.getItem(KIDS_DOWNLOAD_CERT_KEY) || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function rememberKidsDownloadCert(
  downloadId: string,
  certification: string,
  profileId: string,
): void {
  if (!downloadId || !certification || !profileId) return;
  try {
    const all = readKidsDownloadCerts();
    all[downloadId] = { certification, profileId, provenAt: Date.now() };
    localStorage.setItem(KIDS_DOWNLOAD_CERT_KEY, JSON.stringify(all));
  } catch { /* storage bloqueado: prova só não persiste */ }
}

/**
 * Download próprio do kids pode tocar offline? Exige dono = perfil
 * criança ativo E classificação provada ≤12 no registro. `age` vem de
 * certificationAge (profileScope) sobre a classificação registrada.
 */
export function kidsDownloadProofAllows(input: {
  downloadProfileId?: string | null;
  activeProfileId: string;
  registeredProfileId?: string | null;
  registeredCertificationAge: number | null;
}): boolean {
  if (!input.activeProfileId) return false;
  if (input.downloadProfileId !== input.activeProfileId) return false;
  if (input.registeredProfileId !== input.activeProfileId) return false;
  return input.registeredCertificationAge !== null
    && input.registeredCertificationAge <= 12;
}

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

export function useNextMovieInfo({ isOpen, isSeries, tmdbId, resolvedId, onPlayMovie, quality }: UseNextMovieInfoOptions) {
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
              // Item 35: sequência no TMDB sem fonte provada não é
              // anunciada (card terminava em erro de reprodução).
              const proven = await verifyExactSourceProof({
                tmdbId: nextPart.id, type: 'movie',
                name: nextDetails?.title || nextPart.title,
              });
              if (proven !== true) {
                if (isMounted) setNextMovieInfo(null);
                return;
              }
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
            const proven = details
              ? await verifyExactSourceProof({ tmdbId: nextId, type: 'movie', name: details.title })
              : null;
            if (isMounted && details && proven === true) {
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
        // Item 35: sem posição explícita o openPlayer retoma de onde
        // parou na sequência (0 forçava do zero e apagava o ponto);
        // sem progresso, abre do início do mesmo jeito.
        undefined,
        false,
        movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : undefined,
        movie.backdrop_path ? `https://image.tmdb.org/t/p/w1280${movie.backdrop_path}` : undefined,
        movie.poster_path ? `https://image.tmdb.org/t/p/w500${movie.poster_path}` : undefined,
        false,
        // Servidor do filme atual pode não ter a sequência: sem
        // preferência herdada, o seletor prova a fonte do próximo.
        undefined
      );
    }
  }, [onPlayMovie, quality]);

  return { nextMovieInfo, handlePlayNextMovie };
}
