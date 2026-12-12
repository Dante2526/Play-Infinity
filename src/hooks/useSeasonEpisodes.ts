import { useState, useEffect, useMemo, type Dispatch, type SetStateAction } from "react";
import { getSeasonDetails, type TMDBDetails, type Season } from "../services/tmdb";
import { getAvailableEpisodes, type EpisodeAvailabilityInfo } from "../services/episodeAvailability";
import { isSeasonEpisodeReleased, maxEpisodeNumber } from "../utils/playerIntegration";
import { getApiBaseUrl } from "../utils/apiBaseUrl";

// Temporadas/episódios: lista de temporadas válidas, busca/validação de
// episódios da temporada ativa, lista filtrada, total (maior número) e
// contagens conhecidas por temporada.
// Extraído de VideoPlayerModal.tsx (Fase 2 da refatoração, sem mudança de comportamento).

interface UseSeasonEpisodesOptions {
  isOpen: boolean;
  isSeries: boolean;
  resolvedAsMovie: boolean;
  tmdbId?: number;
  resolvedId: string;
  season: number;
  episode: number;
  initialSeason: number;
  seriesDetails: TMDBDetails | null;
  catalogSeasons: number[] | null;
  seasonData: Season | null;
  setSeasonData: Dispatch<SetStateAction<Season | null>>;
  setLoadingSeason: Dispatch<SetStateAction<boolean>>;
  episodeAvailabilityInfo: EpisodeAvailabilityInfo | null;
  setEpisodeAvailabilityInfo: Dispatch<SetStateAction<EpisodeAvailabilityInfo | null>>;
  setIsCheckingEpisodes: Dispatch<SetStateAction<boolean>>;
  setSeason: Dispatch<SetStateAction<number>>;
  nixplayAvailable: boolean;
  nixplayTotalEpisodes: number | null;
}

export function useSeasonEpisodes({
  isOpen, isSeries, resolvedAsMovie, tmdbId, resolvedId, season, episode, initialSeason,
  seriesDetails, catalogSeasons, seasonData, setSeasonData, setLoadingSeason,
  episodeAvailabilityInfo, setEpisodeAvailabilityInfo, setIsCheckingEpisodes, setSeason,
  nixplayAvailable, nixplayTotalEpisodes,
}: UseSeasonEpisodesOptions) {
  const availableSeasons = useMemo(() => {
    const tmdbList = (seriesDetails?.seasons || [])
      .filter(s => s.season_number > 0 && s.episode_count > 0)
      .map(s => s.season_number);

    // Se o usuário abriu uma temporada específica (ex: T4 do Continue Assistindo ou da DetailsPage),
    // ela deve ser mantida como candidata legítima para evitar reset prematuro para T1
    const requestedSeasons = [
      ...(initialSeason && initialSeason > 0 ? [initialSeason] : []),
      ...(season && season > 0 ? [season] : [])
    ];

    if (catalogSeasons && catalogSeasons.length > 0) {
      // Mostra APENAS temporadas verificadas no catálogo (não combina com TMDB)
      // Mas mantém as solicitadas pelo usuário (initialSeason/season) caso o catálogo ainda não tenha carregado
      const verifiedOnly = catalogSeasons.length > 0 ? catalogSeasons : [1];
      const combined = Array.from(new Set([...verifiedOnly, ...requestedSeasons])).sort((a, b) => a - b);
      return combined.length > 0 ? combined : [1];
    }

    const baseList = Array.from(new Set([...tmdbList, ...requestedSeasons])).sort((a, b) => a - b);
    return baseList.length > 0 ? baseList : [1];
  }, [catalogSeasons, seriesDetails, initialSeason, season]);

  // Ajusta a temporada selecionada caso não exista na lista de temporadas reais
  useEffect(() => {
    // Não força downgrade enquanto o catálogo ainda estiver consultando (catalogSeasons === null)
    // para evitar reset falso de temporadas (como T4) que existem no catálogo mas não no TMDB
    if (!isOpen || !isSeries || catalogSeasons === null) return;

    if (availableSeasons.length > 0 && !availableSeasons.includes(season)) {
      if (initialSeason && availableSeasons.includes(initialSeason)) {
        setSeason(initialSeason);
      } else {
        setSeason(availableSeasons[0]);
      }
    }
  }, [availableSeasons, isSeries, initialSeason, season, catalogSeasons, isOpen]);

  // Busca episódios da temporada ativa e valida disponibilidade real nos servidores homologados
  useEffect(() => {
    // Só busca depois que loadSeries confirmou a identidade: evita /tv/<id>/season
    // → 404 quando o item está catalogado como série mas o id é de um filme.
    if (!isOpen || !isSeries || resolvedAsMovie || (!tmdbId && !seriesDetails)) return;
    const numericId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null);
    if (!numericId) return;

    let isMounted = true;
    setLoadingSeason(true);
    setEpisodeAvailabilityInfo(null);
    setIsCheckingEpisodes(true);

    getSeasonDetails(numericId, season)
      .then(data => {
        if (isMounted && data) {
          setSeasonData(data);
          if (data.catalogEpisodes) {
            setIsCheckingEpisodes(false);
            return;
          }
          const sInfo = seriesDetails?.seasons?.find(s => s.season_number === season);
          const totalEpCount = data.episodes?.length || sInfo?.episode_count || 24;

          // Consulta em tempo real quais episódios realmente possuem stream ativo no servidor
          getAvailableEpisodes(numericId, season, totalEpCount)
            .then(info => {
              if (isMounted && info && Array.isArray(info.episodes) && info.episodes.length > 0) {
                setEpisodeAvailabilityInfo(info);
              }
            })
            .catch(e => {
              console.warn("[VideoPlayerModal] Erro na verificação de stream:", e);
            })
            .finally(() => {
              if (isMounted) setIsCheckingEpisodes(false);
            });
        } else {
          if (isMounted) setIsCheckingEpisodes(false);
        }
      })
      .catch(err => {
        console.warn("[VideoPlayerModal] Não foi possível carregar episódios da temporada:", err);
      })
      .finally(() => {
        if (isMounted) setLoadingSeason(false);
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen, isSeries, seriesDetails, tmdbId, resolvedId, season]);

  // Lista filtrada de episódios do TMDB contendo apenas os que realmente estão no servidor.
  // Só filtra quando a resposta é DEFINITIVA (catálogo local). Sondagens de rede
  // (verifiedFromCatalog === false) não devem esconder episódios declarados pelo TMDB.
  const filteredSeasonEpisodes = useMemo(() => {
    if (!seasonData?.episodes) return [];
    const eav = episodeAvailabilityInfo;
    if (eav && eav.verifiedFromCatalog && Array.isArray(eav.episodes)) {
      return seasonData.episodes.filter(
        e =>
          e.episode_number === episode ||
          eav.episodes.includes(e.episode_number) ||
          Boolean(seasonData.catalogVerifiedEpisodes?.includes(e.episode_number))
      );
    }
    return seasonData.episodes.filter(e =>
      isSeasonEpisodeReleased(e?.air_date, e.episode_number, seasonData.catalogVerifiedEpisodes, episode)
    );
  }, [seasonData, episodeAvailabilityInfo, episode]);

  // Maior NÚMERO de episódio da temporada (não a contagem): temporada com
  // buraco [1,2,3,5] tem limite 5 — com contagem (4), o botão Próximo
  // desabilitava antes do E5 e o prewarm mirava o episódio errado.
  const totalSeasonEpisodes = useMemo(() => {
    if (seasonData?.catalogEpisodes) return maxEpisodeNumber(seasonData.episodes);
    if (filteredSeasonEpisodes.length > 0) {
      return maxEpisodeNumber(filteredSeasonEpisodes);
    }
    if (episodeAvailabilityInfo?.verifiedFromCatalog && episodeAvailabilityInfo.episodes && episodeAvailabilityInfo.episodes.length > 0) {
      return maxEpisodeNumber(episodeAvailabilityInfo.episodes);
    }
    if (seasonData?.episodes && seasonData.episodes.length > 0) {
      return maxEpisodeNumber(seasonData.episodes);
    }
    const sInfo = seriesDetails?.seasons?.find(s => s.season_number === season);
    if (sInfo?.episode_count && sInfo.episode_count > 0) {
      return sInfo.episode_count;
    }
    if (episodeAvailabilityInfo?.episodes && episodeAvailabilityInfo.episodes.length > 0) {
      return maxEpisodeNumber(episodeAvailabilityInfo.episodes);
    }
    return 8;
  }, [filteredSeasonEpisodes, episodeAvailabilityInfo, seasonData, seriesDetails, season]);

  // Memoriza contagens reais de episódios por temporada descobertas no catálogo/detalhes
  const [knownSeasonCounts, setKnownSeasonCounts] = useState<Record<number, number>>({});

  useEffect(() => {
    if (season && totalSeasonEpisodes > 0) {
      setKnownSeasonCounts(prev => {
        if (prev[season] === totalSeasonEpisodes) return prev;
        return { ...prev, [season]: totalSeasonEpisodes };
      });
    }
  }, [season, totalSeasonEpisodes]);

  useEffect(() => {
    if (!resolvedId || !availableSeasons.length) return;
    let isMounted = true;
    availableSeasons.forEach(s => {
      const tmdbCount = seriesDetails?.seasons?.find(sn => sn.season_number === s)?.episode_count || 0;
      if (tmdbCount <= 1) {
        fetch(`${getApiBaseUrl()}/api/catalog-season?tmdb_id=${resolvedId}&season=${s}`)
          .then(r => r.ok ? r.json() : null)
          .then(data => {
            if (isMounted && data && Array.isArray(data.episodes) && data.episodes.length > 0) {
              setKnownSeasonCounts(prev => ({
                ...prev,
                [s]: Math.max(prev[s] || 0, maxEpisodeNumber(data.episodes))
              }));
            }
          })
          .catch(() => {});
      }
    });
    return () => { isMounted = false; };
  }, [resolvedId, availableSeasons, seriesDetails]);

  // Array numérico de episódios para o seletor (apenas episódios disponíveis no servidor)
  const episodeNumbers = useMemo(() => {
    if (seasonData?.catalogEpisodes) return seasonData.episodes?.map(e => e.episode_number) || [];
    // NOVO: PRIORIDADE MÁXIMA — se Nixplay tem mais episódios que qualquer outra fonte,
    // mostra todos do Nixplay. Isso precisa vir ANTES do filteredSeasonEpisodes porque
    // a verificação do catálogo (verifiedFromCatalog) só conhece eps do TMDB (62),
    // mas o Nixplay tem 148. Sem esse check primeiro, a verificação sobrescreve pra 62.
    if (nixplayAvailable && nixplayTotalEpisodes && nixplayTotalEpisodes > 0) {
      const allSources = [
        filteredSeasonEpisodes.length,
        episodeAvailabilityInfo?.episodes?.length || 0,
        seasonData?.episodes?.length || 0,
        totalSeasonEpisodes,
      ];
      const maxOther = Math.max(...allSources);
      if (nixplayTotalEpisodes > maxOther) {
        return Array.from({ length: nixplayTotalEpisodes }, (_, i) => i + 1);
      }
    }

    if (filteredSeasonEpisodes.length > 0) {
      return filteredSeasonEpisodes.map(e => e.episode_number);
    }
    if (episodeAvailabilityInfo?.episodes && episodeAvailabilityInfo.episodes.length > 0) {
      return episodeAvailabilityInfo.episodes;
    }
    if (seasonData?.episodes && seasonData.episodes.length > 0) {
      return seasonData.episodes.map(e => e.episode_number);
    }
    return Array.from({ length: totalSeasonEpisodes }, (_, i) => i + 1);
  }, [filteredSeasonEpisodes, episodeAvailabilityInfo, seasonData, totalSeasonEpisodes, nixplayAvailable, nixplayTotalEpisodes]);
  return { availableSeasons, filteredSeasonEpisodes, totalSeasonEpisodes, knownSeasonCounts, episodeNumbers };
}
