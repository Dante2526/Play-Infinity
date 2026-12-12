import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { findMovieByTmdbId, findEpisode } from "../services/encontreiCatalog";

// Lookups de fileId MixDrop/StreamTape por episódio (mapas tv:/movie:,
// in-flight e anti-reuso do fileId do episódio anterior).
// Extraído de VideoPlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

interface UseProviderFileIdsOptions {
  isOpen: boolean;
  tmdbId?: number;
  mediaType?: 'movie' | 'series';
  season: number;
  episode: number;
  effectiveMovieId: number | null;
  resolvedAsMovie: boolean;
  title: string;
}

export function useProviderFileIds({ isOpen, tmdbId, mediaType, season, episode, effectiveMovieId, resolvedAsMovie, title }: UseProviderFileIdsOptions) {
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
  return { mixdropFileIdsRef, streamtapeFileIdsRef, mixdropFileId, mixdropVizerFileId, mixdropEncontreiFileId, streamtapeFileId, lookupMixdropFileId };
}
