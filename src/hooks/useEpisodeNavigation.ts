import type { Dispatch, SetStateAction } from "react";
import { isCompletedPosition } from "./playerProgressGuards";
import { markEpisodeWatched } from "../services/watchedEpisodes";
import { getSeasonDetails, type Season, type TMDBDetails } from "../services/tmdb";
import type { EpisodeAvailabilityInfo } from "../services/episodeAvailability";
import { waitForPlayerLookup } from "../utils/playerFrameMessages";
import type { PlayerServerItem } from "../services/playerServers";
import type { PreparedNextStartup } from "../services/nextEpisodeTransition";
import type { CatalogueHint } from "../services/playbackStartup";
import { resolveOfflinePlaybackFor, setOfflinePlaybackInUse } from "../services/downloadService";
import {
  acquirePlaybackLease,
  hasPlaybackLeaseSession,
  releasePlaybackLease,
  type ActiveScreenInfo,
  type PlaybackLeaseBlockReason,
} from "../services/playbackLease";

// Navegação de episódio/temporada + skip intro do player VOD.
// Extraído de VideoPlayerModal.tsx (Fase 4 da refatoração, sem mudança de
// comportamento): estado, refs e callbacks do núcleo (prepareStartup,
// resolveStreamIframeUrl) entram por opções; o núcleo de troca de
// servidor/fallback/watchdogs/postMessage permanece no modal.
// Guards preservados: episódio além do limite confirmado redireciona pra
// próxima temporada, marcação de assistido só ao avançar concluído
// (limiar unificado: >=95% ou restam <60s),
// epoch de seleção descarta respostas tardias.

interface UseEpisodeNavigationOptions {
  isSeries: boolean;
  season: number;
  episode: number;
  tmdbId?: number;
  resolvedId: string;
  selectedServerKey: string;
  isExternalPlayer: boolean;
  skipDurationSeconds: number;
  lastSkippedSeconds: number | null;
  seasonData: Season | null;
  episodeAvailabilityInfo: EpisodeAvailabilityInfo | null;
  seriesDetails: TMDBDetails | null;
  totalSeasonEpisodes: number;
  episodeNumbers: number[];
  availableSeasons: number[];
  servers: PlayerServerItem[];
  setSeason: Dispatch<SetStateAction<number>>;
  setEpisode: Dispatch<SetStateAction<number>>;
  setActiveIframeUrl: Dispatch<SetStateAction<string | null>>;
  setIsLoading: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setIsIntroActive: Dispatch<SetStateAction<boolean>>;
  setPlayerSkinReady: Dispatch<SetStateAction<boolean>>;
  setIframeVisible: Dispatch<SetStateAction<boolean>>;
  setSelectedServerKey: Dispatch<SetStateAction<string>>;
  setUrlInput: Dispatch<SetStateAction<string>>;
  setExtractedSource: Dispatch<SetStateAction<string | null>>;
  setSkipDurationSeconds: Dispatch<SetStateAction<number>>;
  setSkipNotice: Dispatch<SetStateAction<string | null>>;
  setLastSkippedSeconds: Dispatch<SetStateAction<number | null>>;
  iframeRef: { current: HTMLIFrameElement | null };
  serverSelectionEpochRef: { current: number };
  /** Bump do epoch de transição PELO helper do modal: ref e
   *  frameEpoch (state) sobem juntos. Atribuir o ref direto aqui
   *  dessincronizava os dois — watchdog/graças chaveados pelo state
   *  julgavam frame velho e a graça MSE (chave pelo ref) nunca
   *  casava com o frameClockKey (chave pelo state). */
  bumpTransitionEpoch: () => number;
  lastKnownTimeRef: { current: number };
  lastKnownDurationRef: { current: number };
  hasPlayedRef: { current: boolean };
  pausedAtRef: { current: number | null };
  retrySameServerRef: { current: boolean };
  forceRetrySameServerRef: { current: boolean };
  hasSeekedInitialTimeRef: { current: boolean };
  healthPlaybackStartedRef: { current: boolean };
  playbackConfirmedRef: { current: boolean };
  metadataStartedRef: { current: boolean };
  fallbackAttemptsRef: { current: Set<string> };
  startupExpandedRef: { current: boolean };
  startupPlanRef: { current: { identity: string; candidates: string[]; urls: Record<string, string>; hints?: Record<string, CatalogueHint> } | null };
  mixdropFileIdsRef: { current: Record<string, string | null> };
  prepareStartup: (targetSeason: number, targetEpisode: number, epoch: number, preferred?: string, keys?: string[], refresh?: boolean, userPreferred?: boolean) => Promise<string | null | undefined>;
  lookupMixdropFileId: (s: number, e: number, refresh?: boolean) => Promise<string | null>;
  buildBalancedMixdropUrl: (fileId?: string | null, targetSeason?: number, targetEpisode?: number, exclude?: string[]) => string | null;
  buildMixdropFallbackUrl: (targetSeason?: number, targetEpisode?: number) => string;
  resolveStreamIframeUrl: (url: string) => string;
  /** Transição Netflix (opcionais; ausentes = comportamento histórico):
   *  begin anuncia a troca (cobertura "A seguir"), consume devolve o
   *  plano já preparado p/ o alvo (probe/ticket quentes) ou null p/
   *  startup completo, resume devolve a posição salva do episódio-alvo
   *  (0 = do início, nunca a posição do episódio anterior). */
  beginEpisodeTransition?: (targetSeason: number, targetEpisode: number) => void;
  consumePreparedStartup?: (targetSeason: number, targetEpisode: number) => PreparedNextStartup | null;
  resolveEpisodeResumeTime?: (targetSeason: number, targetEpisode: number) => number;
  applyResumeTimeParam?: (url: string, seconds: number) => string;
  /** Alvo tocando do download local: modal marca identidade
   *  verificada/fonte Download (sem skeleton eterno nem servidor
   *  fictício no seletor). */
  onOfflineEpisode?: (targetSeason: number, targetEpisode: number) => void;
  /** Offline→online na navegação (drawer/autoplay): acquire novo pode
   *  ser revogado depois / barrado na hora — App mostra o overlay
   *  de telas (takeover repete a navegação via retry). */
  onLeaseRevoked?: (active: ActiveScreenInfo[], reason: PlaybackLeaseBlockReason | null) => void;
  onLeaseBlocked?: (
    active: ActiveScreenInfo[],
    reason: PlaybackLeaseBlockReason | null,
    retry: () => Promise<void>,
  ) => void;
  /** Guest de watch party: navegar não marca assistido no perfil
   *  dele (título/posição são do host). */
  suppressWatchedMarking?: boolean;
  /** Perfil dono da sessão do player: troca de perfil no meio não
   *  marca assistido no histórico do novo perfil. */
  sessionProfileIdRef?: { current: string };
  /** Marcador de créditos do episódio atual: avançar já nos créditos
   *  (antes de 95%/<60s) também é concluído — mesmo limiar da skin. */
  creditsStartSecRef?: { current: { startSec: number | null } };
}

export function useEpisodeNavigation({
  isSeries,
  season,
  episode,
  tmdbId,
  resolvedId,
  selectedServerKey,
  isExternalPlayer,
  skipDurationSeconds,
  lastSkippedSeconds,
  seasonData,
  episodeAvailabilityInfo,
  seriesDetails,
  totalSeasonEpisodes,
  episodeNumbers,
  availableSeasons,
  servers,
  setSeason,
  setEpisode,
  setActiveIframeUrl,
  setIsLoading,
  setError,
  setIsIntroActive,
  setPlayerSkinReady,
  setIframeVisible,
  setSelectedServerKey,
  setUrlInput,
  setExtractedSource,
  setSkipDurationSeconds,
  setSkipNotice,
  setLastSkippedSeconds,
  iframeRef,
  serverSelectionEpochRef,
  bumpTransitionEpoch,
  lastKnownTimeRef,
  lastKnownDurationRef,
  hasPlayedRef,
  pausedAtRef,
  retrySameServerRef,
  forceRetrySameServerRef,
  hasSeekedInitialTimeRef,
  healthPlaybackStartedRef,
  playbackConfirmedRef,
  metadataStartedRef,
  fallbackAttemptsRef,
  startupExpandedRef,
  startupPlanRef,
  mixdropFileIdsRef,
  prepareStartup,
  lookupMixdropFileId,
  buildBalancedMixdropUrl,
  buildMixdropFallbackUrl,
  resolveStreamIframeUrl,
  beginEpisodeTransition,
  consumePreparedStartup,
  resolveEpisodeResumeTime,
  applyResumeTimeParam,
  onOfflineEpisode,
  onLeaseRevoked,
  onLeaseBlocked,
  suppressWatchedMarking,
  sessionProfileIdRef,
  creditsStartSecRef,
}: UseEpisodeNavigationOptions) {
// Função para Pular Abertura (+75 segundos ou customizado)
const handleSkipIntro = (customSeconds?: number) => {
  const sec = customSeconds || skipDurationSeconds;
  if (iframeRef.current?.contentWindow) {
    try {
      iframeRef.current.contentWindow.postMessage({ type: "SKIP_INTRO", seconds: sec }, "*");
      if (isExternalPlayer) {
        iframeRef.current.contentWindow.postMessage({ type: "SEEK_RELATIVE", seconds: sec }, "*");
      }
    } catch (e) { console.warn("Silenced error:", e); }
  }
  window.postMessage({ type: "SKIP_INTRO", seconds: sec }, "*");

  setLastSkippedSeconds(sec);
  // Prazo do notice é do dono único no VideoPlayerModal (4s, com nonce);
  // timer local aqui apagava o notice seguinte antes da hora.
  setSkipNotice(`Abertura pulada (+${sec}s)`);
  setIsIntroActive(false);
};

// Função para desfazer o salto caso tenha passado do ponto
const handleUndoSkip = () => {
  const secToRewind = -(lastSkippedSeconds || skipDurationSeconds || 40);
  if (iframeRef.current?.contentWindow) {
    try {
      iframeRef.current.contentWindow.postMessage({ type: "SKIP_INTRO", seconds: secToRewind }, "*");
      if (isExternalPlayer) {
        iframeRef.current.contentWindow.postMessage({ type: "SEEK_RELATIVE", seconds: secToRewind }, "*");
      }
    } catch (e) { console.warn("Silenced error:", e); }
  }
  window.postMessage({ type: "SKIP_INTRO", seconds: secToRewind }, "*");
  setLastSkippedSeconds(null);
  setSkipNotice(`Retornado (${Math.abs(secToRewind)}s)`);
};

// Alterar tempo padrão do salto de abertura
const handleChangeSkipDuration = (newSec: number) => {
  setSkipDurationSeconds(newSec);
  try {
    localStorage.setItem("playinfinity_skip_duration", String(newSec));
  } catch (e) { console.warn("Silenced error:", e); }
  if (iframeRef.current?.contentWindow) {
    try {
      iframeRef.current.contentWindow.postMessage({
        type: "SET_SKIP_DURATION",
        seconds: newSec,
      }, "*");
    } catch (e) { console.warn("Silenced error:", e); }
  }
};

// Episódio-alvo já baixado toca LOCAL antes de qualquer probe de rede:
// offline não falha com "nenhum servidor", online não gasta dados, e a
// proteção contra limpeza automática acompanha o episódio atual.
// Sem blob válido, libera a proteção do anterior e segue streaming.
const tryOfflineEpisode = async (
  targetSeason: number,
  targetEpisode: number,
  selectionEpoch: number,
): Promise<boolean> => {
  // tmdbId pode vir undefined (abertura por id resolvido): sem o
  // fallback numérico o download nunca casava e a maratona offline
  // caía no probe de rede.
  const offlineTmdbId = tmdbId || (Number(resolvedId) > 0 ? Number(resolvedId) : undefined);
  const offline = await resolveOfflinePlaybackFor({
    tmdbId: offlineTmdbId, type: "series", season: targetSeason, episode: targetEpisode,
  });
  if (selectionEpoch !== serverSelectionEpochRef.current) return true;
  if (!offline) {
    setOfflinePlaybackInUse(null);
    return false;
  }
  // Online→offline: arquivo local é isento, libera a tela do VOD
  // (antes o lease seguia renovando por episódio baixado). Só após
  // o epoch conferir: navegação velha não libera lease da nova.
  releasePlaybackLease("vod");
  startupPlanRef.current = null;
  setOfflinePlaybackInUse(offline.id);
  // Fonte honesta: Download, não MixDrop fictício.
  setSelectedServerKey("srv_download");
  onOfflineEpisode?.(targetSeason, targetEpisode);
  setUrlInput(offline.url);
  setActiveIframeUrl(offline.url);
  setExtractedSource(offline.url);
  return true;
};

// Offline→online (drawer/autoplay/próxima temporada): a abertura
// offline liberou o lease no App, então episódio streaming precisa
// adquirir ANTES de montar — sem isto tocava fora do limite de
// telas. Sessão já concedida (online→online) só renova, sem fricção.
// Barrado (409): não monta stream; App oferece "Assistir aqui" e o
// retry repete a navegação já com a vaga tomada.
const acquireOnlineLease = async (
  selectionEpoch: number,
  retry: () => Promise<void>,
): Promise<boolean> => {
  // Online->online com sessão viva (granted ou fail-open registrando
  // no heartbeat): não posta acquire de novo nem atrasa a transição
  // Netflix se o servidor de lease estiver fora.
  if (hasPlaybackLeaseSession("vod")) return true;
  const lease = await acquirePlaybackLease("vod", "vod", {
    onRevoked: (active, reason) => onLeaseRevoked?.(active, reason),
  });
  if (selectionEpoch !== serverSelectionEpochRef.current) return false;
  if (lease.status === "blocked") {
    // Com overlay de telas (onLeaseBlocked), ele é a UI do bloqueio:
    // setError aqui duplicava a mensagem atrás do overlay e sobrava
    // como 2ª tela de erro ao fechar. Sem handler, erro no modal.
    if (!onLeaseBlocked) setError("Sua conta já está assistindo em outro aparelho.");
    setIsLoading(false);
    onLeaseBlocked?.(lease.active, lease.reason, retry);
    return false;
  }
  return true;
};

// Handler to switch episode
const handleEpisodeChange = async (newEpisode: number) => {
  if (newEpisode < 1) return;
  // Epoch incrementa ANTES de qualquer await: clique rápido E5->E6 (ou
  // fechar durante a consulta de limite) invalida esta navegação na
  // hora — antes o epoch só subia depois do await e a resposta tardia
  // do E5 remontava iframe/áudio por cima do E6/fechamento.
  const selectionEpoch = ++serverSelectionEpochRef.current;
  const currentSeasonData = seasonData?.season_number === season ? seasonData : null;
  const hasConfirmedSeasonLimit = Boolean(
    currentSeasonData?.catalogEpisodes ||
    (currentSeasonData?.episodes && currentSeasonData.episodes.length > 0) ||
    (episodeAvailabilityInfo?.verifiedFromCatalog && episodeAvailabilityInfo.episodes?.length) ||
    seriesDetails?.seasons?.some(s => s.season_number === season && s.episode_count > 0)
  );
  if (
    isSeries &&
    hasConfirmedSeasonLimit &&
    totalSeasonEpisodes > 0 &&
    newEpisode > totalSeasonEpisodes &&
    !episodeNumbers.includes(newEpisode)
  ) {
    const nextSeason = availableSeasons.find(s => s > season);
    if (nextSeason) {
      return handleSeasonChange(nextSeason);
    }
    return;
  }
  if (isSeries && !hasConfirmedSeasonLimit && newEpisode > 1) {
    const numericId = tmdbId || (resolvedId && !isNaN(Number(resolvedId)) ? Number(resolvedId) : null);
    if (numericId) {
      try {
        const freshSeason = await getSeasonDetails(numericId, season);
        if (selectionEpoch !== serverSelectionEpochRef.current) return;
        const freshCount = freshSeason?.episodes?.length || freshSeason?.episode_count || 0;
        if (freshCount > 0 && newEpisode > freshCount) {
          // Sem próxima temporada CONFIRMADA não inventa season+1
          // (finale: voz/tecla/MediaSession não criam temporada).
          const nextSeason = availableSeasons.find(s => s > season);
          if (nextSeason) return handleSeasonChange(nextSeason);
          return;
        }
      } catch {}
    }
  }
  // Marca como assistido só ao AVANÇAR já concluído (limiar unificado
  // >=95% ou restam <60s; ended já marca no handler próprio).
  // Navegar/espiar/voltar não marca.
  if (!suppressWatchedMarking && isSeries && resolvedId && newEpisode > episode && isCompletedPosition(
    lastKnownTimeRef.current,
    lastKnownDurationRef.current,
    { creditsStartSeconds: creditsStartSecRef?.current.startSec },
  )) {
    markEpisodeWatched(resolvedId, season, episode, true, sessionProfileIdRef?.current);
  }
  // Pausa imediatamente o áudio do player anterior para evitar ruído residual
  try {
    iframeRef.current?.contentWindow?.postMessage({ type: "PAUSE" }, "*");
  } catch (e) { console.warn("Silenced error:", e); }

  bumpTransitionEpoch();
  beginEpisodeTransition?.(season, newEpisode);
  setEpisode(newEpisode);
  setActiveIframeUrl(null);
  setIsLoading(true);
  setError(null);
  // Posição do episódio-ALVO (retomada se já assistido parcialmente);
  // nunca herda a posição do episódio anterior.
  lastKnownTimeRef.current = resolveEpisodeResumeTime?.(season, newEpisode) ?? 0;
  lastKnownDurationRef.current = 0;
  hasPlayedRef.current = false;
  pausedAtRef.current = null;
  retrySameServerRef.current = false;
  forceRetrySameServerRef.current = false;
  hasSeekedInitialTimeRef.current = false;
  setIsIntroActive(false);
  setPlayerSkinReady(false); // Reset overlay anti-flash ao trocar episódio
  healthPlaybackStartedRef.current = false;
  playbackConfirmedRef.current = false;
  metadataStartedRef.current = false;
  setIframeVisible(false);
  fallbackAttemptsRef.current.clear();
  startupExpandedRef.current=false;

  if (await tryOfflineEpisode(season, newEpisode, selectionEpoch)) return;
  if (!(await acquireOnlineLease(selectionEpoch, () => handleEpisodeChange(newEpisode)))) return;
  let targetKey=selectedServerKey === "srv_download" ? "srv_mixdrop" : selectedServerKey;
  // Continuidade é preferência fraca (userPreferred=false, M5): servidor
  // do episódio anterior ordena dentro do grupo de áudio, mas dublado
  // confirmado vence legendado automático; manual/salva segue explícita
  // na abertura. Fonte já preparada perto do fim (probe/ticket quentes): swap direto,
  // sem re-probe. Plano ausente/vencido => startup completo, com o
  // fallback inteiro preservado via startupPlanRef abaixo.
  const preparedEp=consumePreparedStartup?.(season,newEpisode) ?? null;
  if(preparedEp){startupPlanRef.current={identity:preparedEp.identity,candidates:preparedEp.candidates,urls:preparedEp.urls,hints:preparedEp.hints};targetKey=preparedEp.selected;}
  else{startupPlanRef.current=null;try{const chosen=await prepareStartup(season,newEpisode,selectionEpoch,targetKey,undefined,false,false);if(!chosen){if(selectionEpoch!==serverSelectionEpochRef.current)return;setError('Nenhum servidor com este episódio no momento.');setIsLoading(false);return;}targetKey=chosen;}catch{if(selectionEpoch!==serverSelectionEpochRef.current)return;startupPlanRef.current=null;}}
  if(selectionEpoch!==serverSelectionEpochRef.current)return;setSelectedServerKey(targetKey);
  // Resolve o fileId do novo episódio para alimentar o cache de todos os servidores
  let fid: string | null = null;
  if (tmdbId && !startupPlanRef.current) {
    if (targetKey === "srv_mixdrop") fid = await lookupMixdropFileId(season, newEpisode);
    else if (targetKey === "srv_streamtape") await waitForPlayerLookup(lookupMixdropFileId(season, newEpisode));
    else void lookupMixdropFileId(season, newEpisode);
    if (selectionEpoch !== serverSelectionEpochRef.current) return;
  }

  const activeServer = servers.find(s => s.key === targetKey) || servers[0];
  let newUrl: string;
  if (targetKey === "srv_mixdrop" && tmdbId) {
    const targetFid = fid || mixdropFileIdsRef.current[`tv:${tmdbId}:${season}:${newEpisode}`];
    newUrl = targetFid
      ? buildBalancedMixdropUrl(targetFid, season, newEpisode) || buildMixdropFallbackUrl(season, newEpisode)
      : buildMixdropFallbackUrl(season, newEpisode);
  } else {
    newUrl = activeServer.buildUrl(resolvedId, season, newEpisode);
  }
  if (selectionEpoch !== serverSelectionEpochRef.current) return;
  if(startupPlanRef.current?.urls[targetKey])newUrl=startupPlanRef.current.urls[targetKey];
  if(applyResumeTimeParam&&lastKnownTimeRef.current>2)newUrl=applyResumeTimeParam(newUrl,lastKnownTimeRef.current);
  setUrlInput(newUrl);
  setActiveIframeUrl(resolveStreamIframeUrl(newUrl));
  setExtractedSource(newUrl);
};

// Handler to switch season
const handleSeasonChange = async (newSeason: number, targetEpisode = 1) => {
  const selectionEpoch = ++serverSelectionEpochRef.current;
  // Idem: só marca ao avançar de temporada já concluído (limiar unificado).
  if (!suppressWatchedMarking && isSeries && resolvedId && newSeason > season && isCompletedPosition(
    lastKnownTimeRef.current,
    lastKnownDurationRef.current,
    { creditsStartSeconds: creditsStartSecRef?.current.startSec },
  )) {
    markEpisodeWatched(resolvedId, season, episode, true, sessionProfileIdRef?.current);
  }
  try {
    iframeRef.current?.contentWindow?.postMessage({ type: "PAUSE" }, "*");
  } catch (e) { console.warn("Silenced error:", e); }

  bumpTransitionEpoch();
  beginEpisodeTransition?.(newSeason, targetEpisode);
  setSeason(newSeason);
  setEpisode(targetEpisode);
  setActiveIframeUrl(null);
  setIsLoading(true);
  setError(null);
  lastKnownTimeRef.current = resolveEpisodeResumeTime?.(newSeason, targetEpisode) ?? 0;
  lastKnownDurationRef.current = 0;
  hasPlayedRef.current = false;
  pausedAtRef.current = null;
  retrySameServerRef.current = false;
  forceRetrySameServerRef.current = false;
  hasSeekedInitialTimeRef.current = false;
  setIsIntroActive(false);
  setPlayerSkinReady(false);
  healthPlaybackStartedRef.current = false;
  playbackConfirmedRef.current = false;
  metadataStartedRef.current = false;
  setIframeVisible(false);
  fallbackAttemptsRef.current.clear();
  startupExpandedRef.current=false;

  if (await tryOfflineEpisode(newSeason, targetEpisode, selectionEpoch)) return;
  if (!(await acquireOnlineLease(selectionEpoch, () => handleSeasonChange(newSeason, targetEpisode)))) return;
  let targetKey=selectedServerKey === "srv_download" ? "srv_mixdrop" : selectedServerKey;
  const preparedSeason=consumePreparedStartup?.(newSeason,targetEpisode) ?? null;
  if(preparedSeason){startupPlanRef.current={identity:preparedSeason.identity,candidates:preparedSeason.candidates,urls:preparedSeason.urls,hints:preparedSeason.hints};targetKey=preparedSeason.selected;}
  else{startupPlanRef.current=null;try{const chosen=await prepareStartup(newSeason,targetEpisode,selectionEpoch,targetKey,undefined,false,false);if(!chosen){if(selectionEpoch!==serverSelectionEpochRef.current)return;setError('Nenhum servidor com este episódio no momento.');setIsLoading(false);return;}targetKey=chosen;}catch{if(selectionEpoch!==serverSelectionEpochRef.current)return;startupPlanRef.current=null;}}
  if(selectionEpoch!==serverSelectionEpochRef.current)return;setSelectedServerKey(targetKey);
  if (!startupPlanRef.current && targetKey === "srv_streamtape" && tmdbId) await waitForPlayerLookup(lookupMixdropFileId(newSeason, targetEpisode));
  if (selectionEpoch !== serverSelectionEpochRef.current) return;

  const activeServer = servers.find(s => s.key === targetKey) || servers[0];
  let newUrl: string;
  if (targetKey === "srv_mixdrop" && tmdbId && !startupPlanRef.current) {
    const fid = await lookupMixdropFileId(newSeason, targetEpisode);
    if (selectionEpoch !== serverSelectionEpochRef.current) return;
    newUrl = fid
      ? buildBalancedMixdropUrl(fid, newSeason, targetEpisode) || buildMixdropFallbackUrl(newSeason, targetEpisode)
      : buildMixdropFallbackUrl(newSeason, targetEpisode);
  } else {
    newUrl = activeServer.buildUrl(resolvedId, newSeason, targetEpisode);
  }
  if (selectionEpoch !== serverSelectionEpochRef.current) return;
  if(startupPlanRef.current?.urls[targetKey])newUrl=startupPlanRef.current.urls[targetKey];
  if(applyResumeTimeParam&&lastKnownTimeRef.current>2)newUrl=applyResumeTimeParam(newUrl,lastKnownTimeRef.current);
  setUrlInput(newUrl);
  setActiveIframeUrl(resolveStreamIframeUrl(newUrl));
  setExtractedSource(newUrl);
};

  return {
    handleSkipIntro,
    handleUndoSkip,
    handleChangeSkipDuration,
    handleEpisodeChange,
    handleSeasonChange,
  };
}
