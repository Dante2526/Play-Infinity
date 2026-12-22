import { useState, useEffect, useMemo, type Dispatch, type SetStateAction } from "react";
import { getSeasonDetails, type TMDBDetails, type Season } from "../services/tmdb";
import { getAvailableEpisodes, type EpisodeAvailabilityInfo } from "../services/episodeAvailability";
import { isSeasonEpisodeReleased, maxEpisodeNumber } from "../utils/playerIntegration";
import { getApiBaseUrl } from "../utils/apiBaseUrl";
import { getOfflineEpisodeIndex } from "../services/downloadService";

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
}

export function useSeasonEpisodes({
  isOpen, isSeries, resolvedAsMovie, tmdbId, resolvedId, season, episode, initialSeason,
  seriesDetails, catalogSeasons, seasonData, setSeasonData, setLoadingSeason,
  episodeAvailabilityInfo, setEpisodeAvailabilityInfo, setIsCheckingEpisodes, setSeason,
}: UseSeasonEpisodesOptions) {
  const numericId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null);

  // Episódios baixados tocáveis neste perfil (temporada -> episódios).
  // Em modo avião getSeasonDetails/catálogo falham e, sem isto,
  // episodeNumbers=[]/availableSeasons=[season]: o fim do Ep.1 caía na
  // tela final em vez de avançar pro Ep.2 baixado e a gaveta ficava
  // vazia. Atualiza se um download conclui/remove com o player aberto.
  const [offlineIndex, setOfflineIndex] = useState<Record<number, number[]>>({});
  useEffect(() => {
    if (!isOpen || !isSeries || !numericId) { setOfflineIndex({}); return; }
    const refresh = () => setOfflineIndex(getOfflineEpisodeIndex(numericId));
    refresh();
    window.addEventListener("playinfinity:downloads_updated", refresh);
    return () => window.removeEventListener("playinfinity:downloads_updated", refresh);
  }, [isOpen, isSeries, numericId]);
  const offlineSeasons = useMemo(
    () => Object.keys(offlineIndex).map(Number).filter(n => n > 0),
    [offlineIndex],
  );
  const offlineEpisodesThisSeason = offlineIndex[season] || [];

  const availableSeasons = useMemo(() => {
    // Se o usuário abriu uma temporada específica (ex: T4 do Continue Assistindo ou da DetailsPage),
    // ela deve ser mantida como candidata legítima para evitar reset prematuro para T1
    const requestedSeasons = [
      ...(initialSeason && initialSeason > 0 ? [initialSeason] : []),
      ...(season && season > 0 ? [season] : [])
    ];

    if (catalogSeasons && catalogSeasons.length > 0) {
      // Verificado manda: só temporadas provadas + baixadas. A união com
      // a solicitada valia só enquanto o catálogo não respondia — depois
      // ela mantinha temporada fantasma (aberta por link/continuar sem
      // fonte) na gaveta para sempre.
      const combined = Array.from(new Set([...catalogSeasons, ...offlineSeasons])).sort((a, b) => a - b);
      return combined.length > 0 ? combined : [1];
    }

    // Catálogo ainda sincronizando: só a temporada aberta/baixadas —
    // nunca a lista do TMDB, que mostrava temporada sem fonte e ela
    // sumia segundos depois (bug Sweetpea T2).
    const baseList = Array.from(new Set([...requestedSeasons, ...offlineSeasons])).sort((a, b) => a - b);
    return baseList.length > 0 ? baseList : [1];
  }, [catalogSeasons, initialSeason, season, offlineSeasons]);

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
    if (!isOpen) return;
    if (!isSeries || resolvedAsMovie) {
      // Virou filme: encerra o estado de busca de episódios em vez de
      // deixar loading/checking presos da tentativa como série.
      setLoadingSeason(false);
      setIsCheckingEpisodes(false);
      return;
    }
    if (!tmdbId && !seriesDetails) return;
    if (!numericId) {
      setLoadingSeason(false);
      setIsCheckingEpisodes(false);
      return;
    }

    let isMounted = true;
    setLoadingSeason(true);
    // Temporada anterior sai já: lista/total dela vazavam p/ a nova
    // enquanto a busca não voltava (drawer e prewarm miravam errado).
    setSeasonData((prev) => (prev?.season_number === season ? prev : null));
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
  }, [isOpen, isSeries, resolvedAsMovie, seriesDetails, tmdbId, resolvedId, season]);

  // Lista filtrada de episódios do TMDB contendo apenas os que realmente estão no servidor.
  // Só filtra quando a resposta é DEFINITIVA (catálogo local). Sondagens de rede
  // (verifiedFromCatalog === false) não devem esconder episódios declarados pelo TMDB.
  const currentSeasonData = seasonData?.season_number === season ? seasonData : null;
  const currentAvailability =
    episodeAvailabilityInfo?.season === season &&
    (episodeAvailabilityInfo.tmdbId === undefined || episodeAvailabilityInfo.tmdbId === numericId)
      ? episodeAvailabilityInfo : null;

  const filteredSeasonEpisodes = useMemo(() => {
    // Baixado tocável entra na lista mesmo sem TMDB/catálogo (modo
    // avião) e mesmo se o filtro de catálogo o esconderia: ele toca
    // local, é verdade na gaveta. Sem metadado, nome honesto genérico.
    const offlineOnly = (known: Set<number>) => offlineEpisodesThisSeason
      .filter(n => !known.has(n))
      .map(n => ({
        id: -(season * 1000 + n),
        name: `Episódio ${n}`,
        overview: "",
        episode_number: n,
        season_number: season,
        still_path: "",
        air_date: "",
      }));
    if (!currentSeasonData?.episodes) return offlineOnly(new Set());
    const seasonData = { ...currentSeasonData, episodes: currentSeasonData.episodes };
    const eav = currentAvailability;
    const base = (eav && eav.verifiedFromCatalog && Array.isArray(eav.episodes))
      ? seasonData.episodes.filter(
          e =>
            e.episode_number === episode ||
            eav.episodes.includes(e.episode_number) ||
            Boolean(seasonData.catalogVerifiedEpisodes?.includes(e.episode_number)) ||
            offlineEpisodesThisSeason.includes(e.episode_number)
        )
      : seasonData.episodes.filter(e =>
          // Sem air_date e sem verificado NÃO é lançado: episódio
          // futuro sem data no TMDB nascia clicável na gaveta.
          (Boolean(e?.air_date) &&
            isSeasonEpisodeReleased(e?.air_date, e.episode_number, seasonData.catalogVerifiedEpisodes, episode)) ||
          Boolean(seasonData.catalogVerifiedEpisodes?.includes(e.episode_number)) ||
          e.episode_number === episode ||
          offlineEpisodesThisSeason.includes(e.episode_number)
        );
    const merged = [...base, ...offlineOnly(new Set(base.map(e => e.episode_number)))];
    return merged.sort((a, b) => a.episode_number - b.episode_number);
  }, [currentSeasonData, currentAvailability, episode, offlineEpisodesThisSeason, season]);

  // Maior NÚMERO de episódio da temporada (não a contagem): temporada com
  // buraco [1,2,3,5] tem limite 5 — com contagem (4), o botão Próximo
  // desabilitava antes do E5 e o prewarm mirava o episódio errado.
  const totalSeasonEpisodes = useMemo(() => {
    const offlineMax = offlineEpisodesThisSeason.length
      ? Math.max(...offlineEpisodesThisSeason) : 0;
    const withOffline = (value: number) => Math.max(value, offlineMax);
    if (currentSeasonData?.catalogEpisodes) return withOffline(maxEpisodeNumber(currentSeasonData.episodes));
    if (filteredSeasonEpisodes.length > 0) {
      return withOffline(maxEpisodeNumber(filteredSeasonEpisodes));
    }
    if (currentAvailability?.verifiedFromCatalog && currentAvailability.episodes && currentAvailability.episodes.length > 0) {
      return withOffline(maxEpisodeNumber(currentAvailability.episodes));
    }
    if (currentSeasonData?.episodes && currentSeasonData.episodes.length > 0) {
      return withOffline(maxEpisodeNumber(currentSeasonData.episodes));
    }
    const sInfo = seriesDetails?.seasons?.find(s => s.season_number === season);
    if (sInfo?.episode_count && sInfo.episode_count > 0) {
      return withOffline(sInfo.episode_count);
    }
    if (currentAvailability?.episodes && currentAvailability.episodes.length > 0) {
      return withOffline(maxEpisodeNumber(currentAvailability.episodes));
    }
    // Desconhecido = 0, NUNCA um chute (o antigo 8 fazia E7 mirar
    // E8/próxima temporada em temporada de 6, e escondia E9+).
    return offlineMax;
  }, [filteredSeasonEpisodes, currentAvailability, currentSeasonData, seriesDetails, season, offlineEpisodesThisSeason]);

  // Memoriza contagens reais de episódios por temporada descobertas no catálogo/detalhes
  const [knownSeasonCounts, setKnownSeasonCounts] = useState<Record<number, number>>({});

  // Contagem conhecida é do título: sem reset, a T1 de 24 eps da série
  // anterior vazava (via Math.max) pra série nova de 8. Os efeitos
  // abaixo (offline/total/catálogo) repovoam com o título atual.
  useEffect(() => {
    setKnownSeasonCounts({});
  }, [numericId]);

  useEffect(() => {
    const offlineCounts = (Object.entries(offlineIndex) as Array<[string, number[]]>)
      .filter(([, eps]) => eps.length > 0)
      .map(([s, eps]) => [Number(s), Math.max(...eps)] as const);
    if (!offlineCounts.length) return;
    setKnownSeasonCounts(prev => {
      let next = prev;
      for (const [s, count] of offlineCounts) {
        if ((next[s] || 0) < count) next = { ...next, [s]: count };
      }
      return next;
    });
  }, [offlineIndex]);

  useEffect(() => {
    if (season && totalSeasonEpisodes > 0) {
      setKnownSeasonCounts(prev => {
        if (prev[season] === totalSeasonEpisodes) return prev;
        return { ...prev, [season]: totalSeasonEpisodes };
      });
    }
  }, [season, totalSeasonEpisodes]);

  useEffect(() => {
    // numericId (não resolvedId): resolvedId pode ser tt… (IMDb) e o
    // endpoint espera tmdb_id numérico — tt só gerava requisição inútil.
    // Filme/resolvedAsMovie não tem temporada pra contar.
    if (!isSeries || resolvedAsMovie || !numericId || !availableSeasons.length) return;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    availableSeasons.forEach(s => {
      const tmdbCount = seriesDetails?.seasons?.find(sn => sn.season_number === s)?.episode_count || 0;
      if (tmdbCount <= 1) {
        fetch(`${getApiBaseUrl()}/api/catalog-season?tmdb_id=${numericId}&season=${s}`, {
          signal: controller?.signal,
        })
          .then(r => r.ok ? r.json() : null)
          .then(data => {
            if (!controller?.signal.aborted && data && Array.isArray(data.episodes) && data.episodes.length > 0) {
              setKnownSeasonCounts(prev => ({
                ...prev,
                [s]: Math.max(prev[s] || 0, maxEpisodeNumber(data.episodes))
              }));
            }
          })
          .catch(() => {});
      }
    });
    return () => { controller?.abort(); };
  }, [isSeries, resolvedAsMovie, numericId, availableSeasons, seriesDetails]);

  // Array numérico de episódios para o seletor (apenas episódios disponíveis no servidor)
  const episodeNumbers = useMemo(() => {
    let base: number[];
    if (currentSeasonData?.catalogEpisodes) base = currentSeasonData.episodes?.map(e => e.episode_number) || [];
    else if (filteredSeasonEpisodes.length > 0) base = filteredSeasonEpisodes.map(e => e.episode_number);
    else if (currentAvailability?.episodes && currentAvailability.episodes.length > 0) base = currentAvailability.episodes;
    else if (currentSeasonData?.episodes && currentSeasonData.episodes.length > 0) base = currentSeasonData.episodes.map(e => e.episode_number);
    // Sem lista real, contagem não inventa grade de episódios (incluía
    // futuro/sem fonte): só o episódio atual, que está tocando.
    else base = episode > 0 ? [episode] : [];
    // União com baixados: nextEpisodeTarget enxerga o Ep.2 local mesmo
    // sem rede (era [] -> null -> tela final no modo avião).
    return Array.from(new Set([...base, ...offlineEpisodesThisSeason])).sort((a, b) => a - b);
  }, [filteredSeasonEpisodes, currentAvailability, currentSeasonData, episode, offlineEpisodesThisSeason]);
  // Lista de episódios CONFIRMADA (catálogo/TMDB/disponibilidade/baixados)
  // vs. sintética [episódio atual] enquanto carrega: sem confirmação o
  // alvo do próximo é desconhecido — nunca inventar E+1 nem próxima
  // temporada (finale sem lista virava episódio inexistente).
  const episodeListConfirmed = Boolean(
    currentSeasonData?.catalogEpisodes ||
    filteredSeasonEpisodes.length > 0 ||
    (currentAvailability?.episodes && currentAvailability.episodes.length > 0) ||
    (currentSeasonData?.episodes && currentSeasonData.episodes.length > 0) ||
    offlineEpisodesThisSeason.length > 0,
  );
  return { availableSeasons, filteredSeasonEpisodes, totalSeasonEpisodes, knownSeasonCounts, episodeNumbers, episodeListConfirmed };
}
