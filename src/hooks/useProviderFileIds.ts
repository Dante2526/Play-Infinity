import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { findMovieByTmdbId, findEpisode } from "../services/encontreiCatalog";

// Lookups de fileId MixDrop/StreamTape por episódio (mapas tv:/movie:,
// in-flight e anti-reuso do fileId do episódio anterior).
// Extraído de VideoPlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

/** fileId null (não achou) só vale por este tempo: cachear null p/
 * sempre na sessão escondia o episódio quando o catálogo ganhava o
 * arquivo minutos depois. Positivo continua cacheado. */
export const FILE_ID_NULL_TTL_MS = 60_000;

/** Teto por mapa: maratona longa acumulava fileId de todo episódio já
 * aberto na sessão do modal. 48 cobre temporada inteira + próximo;
 * episódio podado re-resolve pelo cache do encontreiCatalog. */
export const FILE_ID_MAP_MAX = 48;
export function pruneFileIdRecord<T>(record: Record<string, T>, keepKey: string): Record<string, T> {
  const keys = Object.keys(record);
  if (keys.length <= FILE_ID_MAP_MAX) return record;
  const next = { ...record };
  for (const key of keys) {
    if (Object.keys(next).length <= FILE_ID_MAP_MAX) break;
    if (key !== keepKey) delete next[key];
  }
  return next;
}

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
  const nullCachedAtRef = useRef<Map<string, number>>(new Map());
  const isFreshNull = (key: string) => {
    const at = nullCachedAtRef.current.get(key);
    return at !== undefined && Date.now() - at < FILE_ID_NULL_TTL_MS;
  };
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
      if (!refresh && key in mixdropFileIdsRef.current) {
        const cached = mixdropFileIdsRef.current[key];
        if (cached || isFreshNull(key)) return cached;
        // null vencido: tenta de novo (catálogo pode ter ganhado o arquivo)
      }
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
              `%c[MixDrop Rastreio] 🔎 Origem: ${srcLabel} ${lookupMode === "tv" ? `(S${s}E${e})` : ""}`,
              "background:#0284c7;color:#fff;font-weight:bold;padding:3px 8px;border-radius:4px;"
            );
          }

          // Awaiting callers must see the exact episode IDs before React renders.
          if (result) nullCachedAtRef.current.delete(key);
          else nullCachedAtRef.current.set(key, Date.now());
          mixdropFileIdsRef.current = pruneFileIdRecord({ ...mixdropFileIdsRef.current, [key]: result }, key);
          streamtapeFileIdsRef.current = pruneFileIdRecord({ ...streamtapeFileIdsRef.current, [key]: stapeResult }, key);
          setMixdropFileIds(prev => pruneFileIdRecord({ ...prev, [key]: result }, key));
          setMixdropVizerFileIds(prev => pruneFileIdRecord({ ...prev, [key]: vizerResult }, key));
          setMixdropEncontreiFileIds(prev => pruneFileIdRecord({ ...prev, [key]: encontreiResult }, key));
          setStreamtapeFileIds(prev => pruneFileIdRecord({ ...prev, [key]: stapeResult }, key));
          if (nullCachedAtRef.current.size > FILE_ID_MAP_MAX) {
            for (const staleKey of [...nullCachedAtRef.current.keys()]) {
              if (nullCachedAtRef.current.size <= FILE_ID_MAP_MAX) break;
              if (staleKey !== key) nullCachedAtRef.current.delete(staleKey);
            }
          }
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

    // Já resolvido (positivo, ou null ainda fresco): nada a fazer.
    // Null vencido re-busca ao reabrir/voltar ao episódio.
    if (key in mixdropFileIdsRef.current && (mixdropFileIdsRef.current[key] || isFreshNull(key))) return;

    const lookupMixdrop = async () => {
      const result = await lookupMixdropFileId(season, episode);
      if (cancelled) return;
      console.log(
        result
          ? `[MixDrop] fileId HD resolvido ${lookupMode === "tv" ? `(S${season}E${episode})` : ''}`.trim()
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
