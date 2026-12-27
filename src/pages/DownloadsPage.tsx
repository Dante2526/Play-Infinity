import React, { useState, useEffect, useMemo } from "react";
import { Capacitor } from "@capacitor/core";
import {
  Download,
  Film,
  Tv,
  Trash2,
  Search,
  Clock,
  ArrowDownToLine,
  Play,
  Loader2,
  HardDrive,
  Zap,
  Sparkles,
  CheckCircle2,
  Plane,
  RefreshCw,
  AlertTriangle,
  X,
  ArrowUp,
  ArrowDown,
  Subtitles
} from "lucide-react";
import {
  getDownloadHistory,
  removeDownloadFromHistory,
  removeOfflineBlob,
  clearDownloadHistory,
  getOfflineBlob,
  triggerDirectDownload,
  checkMovieDownloadAvailability,
  checkEpisodeDownloadAvailability,
  getActiveDownloads,
  reconcileInterruptedDownloads,
  cancelActiveDownload,
  reorderQueuedDownload,
  retryOfflineSubtitle,
  retainOfflineBlobUrl,
  ActiveDownload,
  DownloadHistoryItem
} from "../services/downloadService";
import { CatalogItem } from "../utils/mediaUtils";
import { OnPlayHandler } from "../types";
import { BidirectionalProgressBar } from "../components/BidirectionalProgressBar";
import { useDownloadPlanGate } from "../components/PlusDownloadGate";
import { useKidsProfile } from "../hooks/useKidsProfile";
import { isDownloadVisibleToProfile, readActiveProfileId, readActiveProfileKind } from "../services/profileScope";
import {
  addToTravelQueue,
  downloadTravelItemNow,
  getOfflinePrefs,
  getTravelQueue,
  getTravelWarnings,
  isInTravelQueue,
  OfflinePrefs,
  removeFromTravelQueue,
  renewTravelItem,
  setOfflinePrefs,
  travelItemStatus,
  TravelQueueItem
} from "../services/smartDownloads";

// Blob URL offline: retenção por geração no downloadService — a
// anterior pode seguir tocando no mini/modal irmão.

export function DownloadsPage({

  onItemClick,
  onPlay,
  onNavigate
}: {
  onItemClick?: (id: number, item?: CatalogItem) => void;
  onPlay?: OnPlayHandler;
  onNavigate?: (type: string) => void;
}) {
  const isNativeApp = Capacitor.isNativePlatform();
  // Trava por plano: re-download/renovação que baixa de novo só p/
  // Plus/vitalício; resto vê o card do Plus. Reproduzir o que já está
  // baixado continua liberado p/ todos (nada é confiscado).
  const { guardDownload, downloadGateModal } = useDownloadPlanGate();
  // Perfil criança: downloads são do aparelho, mas só aparecem/tocam
  // os baixados no próprio perfil (legado sem dono fica p/ o adulto).
  const kidsProfile = useKidsProfile();
  const activeProfileId = readActiveProfileId();
  const visibleToMe = (ownerProfileId?: string) =>
    isDownloadVisibleToProfile(ownerProfileId, activeProfileId, kidsProfile);
  const [typeFilter, setTypeFilter] = useState<"all" | "movie" | "series">("all");
  // Item saindo da lista: anima 320ms e só então remove de verdade
  // (clique responde na hora, reprodução não é afetada).
  const [removingIds, setRemovingIds] = useState<ReadonlySet<string>>(new Set());
  const handleRemoveDownload = (id: string) => {
    if (removingIds.has(id)) return;
    setRemovingIds(prev => new Set(prev).add(id));
    window.setTimeout(() => {
      removeDownloadFromHistory(id);
      setRemovingIds(prev => { const next = new Set(prev); next.delete(id); return next; });
    }, 320);
  };
  const [searchQuery, setSearchQuery] = useState("");
  const [downloadHistory, setDownloadHistory] = useState<DownloadHistoryItem[]>(() => getDownloadHistory());
  const [activeDownloads, setActiveDownloads] = useState<ActiveDownload[]>(() => getActiveDownloads());
  // (5/7/8) Preferências offline + fila de viagem
  const [offlinePrefs, setOfflinePrefsState] = useState<OfflinePrefs>(() => getOfflinePrefs());
  const [travelQueue, setTravelQueue] = useState<TravelQueueItem[]>(() => getTravelQueue());
  const [travelWarnings, setTravelWarnings] = useState(() => getTravelWarnings());

  useEffect(() => {
    const syncOffline = () => {
      setOfflinePrefsState(getOfflinePrefs());
      setTravelQueue(getTravelQueue());
      setTravelWarnings(getTravelWarnings());
    };
    window.addEventListener("playinfinity:offline_prefs_updated", syncOffline);
    window.addEventListener("playinfinity:travel_queue_updated", syncOffline);
    window.addEventListener("playinfinity:travel_expiring", syncOffline);
    window.addEventListener("playinfinity:downloads_updated", syncOffline);
    return () => {
      window.removeEventListener("playinfinity:offline_prefs_updated", syncOffline);
      window.removeEventListener("playinfinity:travel_queue_updated", syncOffline);
      window.removeEventListener("playinfinity:travel_expiring", syncOffline);
      window.removeEventListener("playinfinity:downloads_updated", syncOffline);
    };
  }, []);

  const toggleOfflinePref = (key: keyof OfflinePrefs) => {
    setOfflinePrefsState(setOfflinePrefs({ [key]: !offlinePrefs[key] } as Partial<OfflinePrefs>));
  };

  const handleToggleTravel = (item: DownloadHistoryItem) => {
    if (!visibleToMe(item.profileId)) return;
    // Fila de outro perfil com o mesmo id não é mexida daqui.
    const queued = travelQueue.find(q => q.id === item.id);
    if (queued && !visibleToMe(queued.profileId)) return;
    if (isInTravelQueue(item.id)) {
      removeFromTravelQueue(item.id);
    } else {
      addToTravelQueue({
        tmdbId: item.tmdbId,
        title: item.title,
        type: item.type,
        season: item.season,
        episode: item.episode,
        posterUrl: item.posterUrl,
        backdropUrl: item.backdropUrl,
        quality: item.quality,
        profileId: item.profileId,
        isAnime: item.isAnime,
        audio: item.audio,
        certification: item.certification,
        adult: item.adult
      });
    }
    setTravelQueue(getTravelQueue());
    setTravelWarnings(getTravelWarnings());
  };

  // Abertura: registro sem blob e sem download ativo (app morto no
  // meio) vira interrompido/externo — nunca "Preparando..." eterno.
  useEffect(() => {
    setDownloadHistory(reconcileInterruptedDownloads());
  }, []);

  const [retryingSubtitleId, setRetryingSubtitleId] = useState<string | null>(null);
  const handleRetrySubtitle = async (item: DownloadHistoryItem) => {
    if (!visibleToMe(item.profileId) || retryingSubtitleId) return;
    setRetryingSubtitleId(item.id);
    try {
      await retryOfflineSubtitle(item.id);
      setDownloadHistory(getDownloadHistory());
    } finally {
      setRetryingSubtitleId(null);
    }
  };

  // Escuta atualizações do histórico de downloads
  useEffect(() => {
    const updateHistory = (e: any) => {
      setDownloadHistory(e.detail || getDownloadHistory());
    };
    window.addEventListener("playinfinity:downloads_updated", updateHistory);
    return () => {
      window.removeEventListener("playinfinity:downloads_updated", updateHistory);
    };
  }, []);

  // Escuta progresso do download ativo em tempo real
  useEffect(() => {
    const handleActiveUpdate = () => {
      setActiveDownloads(getActiveDownloads());
    };
    window.addEventListener("playinfinity:active_download_update", handleActiveUpdate);
    return () => {
      window.removeEventListener("playinfinity:active_download_update", handleActiveUpdate);
    };
  }, []);

  // Itens do histórico filtrados por tipo e busca
  const visibleHistory = useMemo(
    () => downloadHistory.filter(item => visibleToMe(item.profileId)),
    // visibleToMe deriva de kidsProfile/activeProfileId (render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [downloadHistory, kidsProfile, activeProfileId]
  );
  const visibleTravelQueue = travelQueue.filter(item => visibleToMe(item.profileId));
  const visibleTravelWarnings = travelWarnings.filter(w => visibleToMe(w.item.profileId));
  const visibleActiveDownloads = activeDownloads.filter(d => visibleToMe(d.profileId));
  const activeDownloadLabel = (d: ActiveDownload) =>
    d.status === "completed" ? "Finalizado"
    : d.status === "queued" ? "Aguardando na fila"
    : d.status === "retrying" ? d.speed
    : d.status === "external" ? "Download iniciado no navegador"
    : d.status === "error" ? "Não foi possível baixar"
    : d.status === "starting" ? "Conectando…"
    : "Baixando";

  const filteredHistory = useMemo(() => {
    return visibleHistory.filter(item => {
      if (typeFilter !== "all" && item.type !== typeFilter) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return item.title.toLowerCase().includes(q) || item.fileName.toLowerCase().includes(q);
      }
      return true;
    });
  }, [visibleHistory, typeFilter, searchQuery]);

  // Um card só por download: ativo com item visível mora no card do
  // item; o banner do topo é só p/ ativo fora do filtro/busca atual.
  const filteredHistoryIds = new Set(filteredHistory.map(item => item.id));
  const orphanActiveDownloads = visibleActiveDownloads.filter(d => !filteredHistoryIds.has(d.id));

  // Contagens para os badges
  const movieCount = useMemo(() => visibleHistory.filter(i => i.type === "movie").length, [visibleHistory]);
  const seriesCount = useMemo(() => visibleHistory.filter(i => i.type === "series").length, [visibleHistory]);

  const handleRedownload = (historyItem: DownloadHistoryItem) => {
    if (!visibleToMe(historyItem.profileId)) return;
    const intentProfileId = readActiveProfileId();
    const intentProfileKind = readActiveProfileKind();
    guardDownload(async () => {
      // Re-download busca as cópias atuais (a URL guardada pode ser a
      // cópia morta do 502); sem lookup, cai na guardada.
      const info = historyItem.type === "movie"
        ? await checkMovieDownloadAvailability(historyItem.tmdbId, historyItem.title, { audio: historyItem.audio, quality: historyItem.quality })
        : await checkEpisodeDownloadAvailability(historyItem.tmdbId, historyItem.season || 1, historyItem.episode || 1, historyItem.title, { audio: historyItem.audio, quality: historyItem.quality });
      triggerDirectDownload(info.directDownloadUrl || historyItem.directDownloadUrl, historyItem.fileName, {
        tmdbId: historyItem.tmdbId,
        title: historyItem.title,
        type: historyItem.type,
        season: historyItem.season,
        episode: historyItem.episode,
        posterUrl: historyItem.posterUrl,
        backdropUrl: historyItem.backdropUrl,
        quality: historyItem.quality,
        profileId: historyItem.profileId,
        profileKind: historyItem.profileKind,
        certification: historyItem.certification,
        adult: historyItem.adult,
        isAnime: historyItem.isAnime,
        audio: info.audio ?? historyItem.audio,
        downloadUrls: info.downloadUrls,
        downloadCandidateAudios: info.downloadCandidateAudios,
        intentProfileId,
        intentProfileKind
      });
    });
  };

  const handleItemClick = (item: DownloadHistoryItem) => {
    if (onItemClick) {
      onItemClick(item.tmdbId, {
        id: item.tmdbId,
        tmdbId: item.tmdbId,
        title: item.title,
        type: item.type,
        posterUrl: item.posterUrl,
        imageUrl: item.posterUrl,
        backdropUrl: item.backdropUrl,
        quality: item.quality || "HD"
      } as CatalogItem);
    }
  };

  // NOVO: chama onPlay direto (sem passar pela DetailsPage) pra abrir o VideoPlayerModal
  // com o mixdrop do backend. Funciona igual ao "Play" da página de Detalhes.
  // PRIMEIRO tenta tocar do blob offline (IndexedDB) — se existir, é playback 100% offline.
  // Se não tem blob salvo, faz fallback pra streaming do mixdrop do backend.
  const [isPreparingPlay, setIsPreparingPlay] = useState<string | null>(null);
  const [offlineNotice, setOfflineNotice] = useState<string>("");

  // Sem revoke no unmount: o modal/mini-player (irmão no App) pode
  // seguir tocando este blob depois que a página desmonta — revogar
  // aqui matava o playback offline no meio. Retenção por geração
  // (downloadService): só revoga além das últimas gerações.

  const handlePlay = async (item: DownloadHistoryItem) => {
    if (!visibleToMe(item.profileId)) return;
    if (!onPlay) {
      // Fallback: se onPlay não foi passado, vai pra página de detalhes
      handleItemClick(item);
      return;
    }

    setIsPreparingPlay(item.id);
    try {
      // Cópia incompatível conhecida: streaming direto, sem erro local.
      const stored = item.downloadState === "incompatible" ? null : await getOfflineBlob(item.id);
      if (stored) {
        // Em mobile nativo: usa webviewUrl (file:// convertido) direto no <video>
        // Em web: usa URL.createObjectURL(blob) que cria blob URL no parent document
        let playUrl: string | null = null;

        if (stored.webviewUrl) {
          // Mobile nativo (Capacitor + Filesystem) — webviewUrl é acessível no <video>
          playUrl = stored.webviewUrl;
          console.log(`[DownloadsPage] Reproduzindo offline (mobile, file://): ${stored.size ? (stored.size / 1024 / 1024).toFixed(1) + 'MB' : '?'} de "${item.title}"`);
        } else if (stored.blob && stored.blob.size > 1024) {
          // Web — cria blob URL a partir do blob no IndexedDB
          playUrl = URL.createObjectURL(stored.blob);
          retainOfflineBlobUrl(playUrl);
          console.log(`[DownloadsPage] Reproduzindo offline (web, blob): ${(stored.blob.size / 1024 / 1024).toFixed(1)}MB de "${item.title}"`);
        }

        if (playUrl) {
          onPlay(
            item.title,        // title
            playUrl,            // url — blob URL (web) ou webviewUrl (mobile)
            item.type,         // mediaType
            item.tmdbId,       // tmdbId
            undefined,         // imdbId
            item.season,       // season
            item.episode,      // episode
            item.quality || "HD", // quality
            false,             // isCam
            undefined,         // initialTime
            undefined,         // autoFullscreen
            item.posterUrl,    // imageUrl
            item.backdropUrl,  // backdropUrl
            item.posterUrl,    // posterUrl
            !!item.isAnime,    // isAnime persistido no download
            "srv_download"     // fonte honesta: cópia baixada
          );
          setIsPreparingPlay(null);
          return;
        }
      }
      console.log(`[DownloadsPage] Sem blob offline pra "${item.title}" (id=${item.id}). Fazendo fallback pra streaming...`);
    } catch (err) {
      console.warn(`[DownloadsPage] Erro ao ler blob offline:`, err);
    }

    // Sem rede e sem cópia local: streaming só giraria/falharia.
    // Aviso honesto, sem abrir player condenado.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setOfflineNotice(`"${item.title}" não tem cópia offline neste aparelho. Conecte-se para assistir ou baixar de novo.`);
      setIsPreparingPlay(null);
      return;
    }

    // Fallback: streaming do mixdrop do backend (re-busca o fileId)
    onPlay(
      item.title,        // title
      undefined,         // url (deixa o VideoPlayerModal buscar o mixdrop do backend)
      item.type,         // mediaType ('movie' | 'series')
      item.tmdbId,       // tmdbId
      undefined,         // imdbId
      item.season,       // season
      item.episode,      // episode
      item.quality || "HD", // quality
      false,             // isCam
      undefined,         // initialTime
      undefined,         // autoFullscreen
      item.posterUrl,    // imageUrl
      item.backdropUrl,  // backdropUrl
      item.posterUrl,    // posterUrl
      !!item.isAnime,    // isAnime persistido no download
      undefined          // serverKey (deixa o frontend escolher)
    );
    setIsPreparingPlay(null);
  };

  const formatDate = (timestamp: number) => {
    try {
      const d = new Date(timestamp);
      return d.toLocaleDateString("pt-BR", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      return "";
    }
  };

  return (
    <div className="pi-site-page-in flex-1 w-full flex flex-col z-20 relative min-h-screen pt-28 md:pt-32 px-4 md:px-12 bg-[#0a0a0a] pb-28 sm:pb-32 text-white">
      <div className="max-w-6xl mx-auto w-full">
        {/* Cabeçalho */}
        <div className="pi-site-hero-in flex flex-col md:flex-row md:items-center justify-between gap-4 mb-8">
          <div>
            <div className="flex items-center gap-3 mb-1.5">
              <div className="p-2.5 rounded-2xl bg-orange-500/15 border border-orange-500/30 text-orange-400">
                <ArrowDownToLine className="w-6 h-6" />
              </div>
              <h1 className="text-3xl md:text-5xl font-black text-white tracking-tighter uppercase">
                Meus Downloads
              </h1>
            </div>
            <p className="text-neutral-400 text-sm md:text-base max-w-2xl">
              {isNativeApp ? "Gerencie seus filmes e episódios salvos para assistir offline dentro do aplicativo." : "Gerencie seus filmes e episódios baixados no seu dispositivo ou reproduza diretamente pelo site."}
            </p>
          </div>

          {offlineNotice && (
            <div role="status" className="w-full rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
              {offlineNotice}
            </div>
          )}

          {/* Informação de Total e Ação Limpar */}
          {visibleHistory.length > 0 && (
            <div className="flex items-center gap-3 self-start md:self-auto">
              <div className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white/5 border border-white/10 text-xs text-neutral-300">
                <HardDrive className="w-4 h-4 text-orange-400" />
                <span className="font-semibold">{visibleHistory.length}</span>
                <span className="text-neutral-500">{visibleHistory.length === 1 ? "título salvo" : "títulos salvos"}</span>
              </div>
              {!kidsProfile && (
              <button
                onClick={() => {
                  if (confirm(isNativeApp ? "Deseja realmente limpar todos os downloads e liberar o espaço offline do aplicativo?" : "Deseja realmente limpar toda a lista e os dados offline salvos no navegador?")) {
                    clearDownloadHistory();
                  }
                }}
                className="px-3.5 py-2 rounded-xl bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/20 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
                title="Limpar todos os registros"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Limpar Tudo</span>
              </button>
              )}
            </div>
          )}
        </div>

        {/* BANNER DE DOWNLOAD ATIVO COM A BARRA BIDIRECIONAL MULTISSEGMENTADA */}
        {orphanActiveDownloads.map((visibleActiveDownload) => (
          <div key={visibleActiveDownload.id} className="mb-8 p-5 sm:p-6 rounded-3xl bg-[#141414] border-2 border-orange-500/60 shadow-[0_10px_35px_rgba(249,115,22,0.2)] animate-in fade-in slide-in-from-top-4 duration-300">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-4">
              <div className="flex items-center gap-3.5">
                <div className="w-12 h-16 rounded-xl overflow-hidden bg-neutral-900 border border-white/10 shrink-0">
                  {visibleActiveDownload.posterUrl || visibleActiveDownload.backdropUrl ? (
                    <img
                      src={visibleActiveDownload.posterUrl || visibleActiveDownload.backdropUrl}
                      alt={visibleActiveDownload.title}
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-orange-400">
                      <ArrowDownToLine className="w-6 h-6" />
                    </div>
                  )}
                </div>

                <div>
                  <div className="flex items-center gap-2 mb-1">
                    <span className="px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-300 border border-orange-500/30 text-[9px] font-black uppercase">
                      {visibleActiveDownload.type === "movie"
                        ? "Filme" 
                        : `S${String(visibleActiveDownload.season || 1).padStart(2, "0")}E${String(visibleActiveDownload.episode || 1).padStart(2, "0")}`}
                    </span>
                    <span className="text-xs text-neutral-400 flex items-center gap-1">
                      <Zap className="w-3.5 h-3.5 text-emerald-400" />
                      <span>{visibleActiveDownload.speed}</span>
                    </span>
                  </div>
                  <h3 className="font-bold text-base text-white">
                    {visibleActiveDownload.title}
                  </h3>
                  <p className="text-xs text-neutral-400 font-mono">
                    {visibleActiveDownload.fileName}
                  </p>
                </div>
              </div>

              <div className="text-right shrink-0">
                <span className="text-xs font-semibold text-neutral-400 block">
                  {activeDownloadLabel(visibleActiveDownload)}
                </span>
                {(visibleActiveDownload.status === "queued" ||
                  visibleActiveDownload.status === "retrying" ||
                  visibleActiveDownload.status === "starting" ||
                  visibleActiveDownload.status === "downloading") && (
                  <span className="mt-2 flex items-center justify-end gap-1.5">
                    {visibleActiveDownload.status === "queued" && (
                      <>
                        <button
                          type="button"
                          onClick={() => reorderQueuedDownload(visibleActiveDownload.id, -1)}
                          className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 border border-white/10 cursor-pointer"
                          title="Subir na fila"
                          aria-label={`Subir ${visibleActiveDownload.title} na fila`}
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => reorderQueuedDownload(visibleActiveDownload.id, 1)}
                          className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 border border-white/10 cursor-pointer"
                          title="Descer na fila"
                          aria-label={`Descer ${visibleActiveDownload.title} na fila`}
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => cancelActiveDownload(visibleActiveDownload.id)}
                      className="px-3 py-2 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/25 text-xs font-bold flex items-center gap-1 cursor-pointer"
                      title="Cancelar download (o card fica para baixar de novo)"
                    >
                      <X className="w-3.5 h-3.5" />
                      Cancelar
                    </button>
                  </span>
                )}
                {visibleActiveDownload.status !== "external" && visibleActiveDownload.status !== "queued" && visibleActiveDownload.status !== "retrying" && (
                  <span className="font-mono font-black text-xl text-emerald-400">
                    {Math.round(visibleActiveDownload.progress)}%
                  </span>
                )}
              </div>
            </div>

            {/* A BARRA BIDIRECIONAL COM 4 PONTOS SE EXPANDE SIMULTANEAMENTE PARA OS DOIS LADOS */}
            <BidirectionalProgressBar
              progress={visibleActiveDownload.progress}
              segments={4}
              height="h-7"
              colorScheme="orange"
              showPercentage={visibleActiveDownload.progressKnown !== false}
              indeterminate={visibleActiveDownload.progressKnown === false && visibleActiveDownload.status === "downloading"}
              waiting={visibleActiveDownload.status === "queued" || visibleActiveDownload.status === "retrying" || visibleActiveDownload.status === "starting"}
              statusText={activeDownloadLabel(visibleActiveDownload)}
            />
          </div>
        ))}


        {/* (5/7/8) DOWNLOADS INTELIGENTES + MODO VIAGEM + AVISO DIRECIONADO */}
        <div className="pi-site-row-in bg-[#121212] border border-white/5 rounded-2xl p-4 md:p-5 mb-8 space-y-4">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-orange-400" />
            <h2 className="font-bold text-sm sm:text-base text-white">Downloads inteligentes</h2>
          </div>

          {visibleTravelWarnings.length > 0 && (
            <div className="bg-amber-500/10 border border-amber-500/25 rounded-xl p-3 text-amber-300 text-xs leading-relaxed flex gap-2 items-start">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                {visibleTravelWarnings.some(w => w.status === "expired")
                  ? "Um download do modo viagem expirou e foi removido do aparelho. Renove quando estiver online para baixar de novo."
                  : "Um download do modo viagem vence em até 3 dias. Ele renova sozinho quando você estiver online, ou toque em Renovar."}
              </span>
            </div>
          )}

          {!kidsProfile && ([
            {
              key: "smartNextEpisode" as const,
              label: "Próximo episódio automático",
              desc: isNativeApp
                ? "Ao terminar um episódio baixado, o próximo baixa sozinho no Wi-Fi (respeita economia de dados e espaço livre)."
                : "Disponível no aplicativo: ao terminar um episódio baixado, o próximo baixa sozinho no Wi-Fi."
            },
            {
              key: "deleteWatchedDownloads" as const,
              label: "Apagar assistidos",
              desc: "Remove o download depois que você assiste, liberando espaço. Itens do modo viagem não são apagados."
            },
            {
              key: "newEpisodePush" as const,
              label: "Aviso de episódio novo",
              desc: "Push só das séries que você assiste ou favorita. Desligue para não receber esses avisos."
            }
          ]).map(row => (
            <div key={row.key} className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <span className="font-semibold text-neutral-200 block text-sm">{row.label}</span>
                <span className="text-xs text-neutral-400 block mt-0.5">{row.desc}</span>
              </div>
              <button
                type="button"
                onClick={() => toggleOfflinePref(row.key)}
                className={`relative w-12 h-7 rounded-full transition-colors shrink-0 cursor-pointer ${offlinePrefs[row.key] ? "bg-orange-600" : "bg-neutral-700"}`}
                aria-label={`${offlinePrefs[row.key] ? "Desligar" : "Ligar"}: ${row.label}`}
                aria-pressed={!!offlinePrefs[row.key]}
              >
                <span className={`absolute top-0.5 left-0.5 w-6 h-6 bg-white rounded-full shadow transition-transform ${offlinePrefs[row.key] ? "translate-x-5" : "translate-x-0"}`} />
              </button>
            </div>
          ))}

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1 border-t border-white/5">
            <div className="flex items-center gap-2 min-w-0">
              <Plane className="w-4 h-4 text-orange-400 shrink-0" />
              <div>
                <span className="font-semibold text-neutral-200 block text-sm">Modo viagem</span>
                <span className="text-xs text-neutral-400 block mt-0.5">
                  Toque em “Viagem” num download para ele entrar na fila offline com validade. Vencendo, avisamos e renovamos quando online.
                </span>
              </div>
            </div>
            {!kidsProfile && (
            <label className="flex items-center gap-2 text-xs text-neutral-400 shrink-0">
              Validade
              <select
                value={offlinePrefs.travelValidityDays}
                onChange={(e) => setOfflinePrefsState(setOfflinePrefs({ travelValidityDays: Number(e.target.value) }))}
                className="bg-black/50 border border-white/10 rounded-xl px-2.5 py-2 text-xs text-white focus:outline-none focus:border-orange-500/60 cursor-pointer"
                aria-label="Validade padrão do modo viagem"
              >
                {[7, 15, 30, 60].map(days => (
                  <option key={days} value={days}>{days} dias</option>
                ))}
              </select>
            </label>
            )}
          </div>

          {visibleTravelQueue.length > 0 && (
            <div className="space-y-2">
              {visibleTravelQueue.map((item, idx) => {
                const downloaded = visibleHistory.find(d => d.id === item.id);
                const status = travelItemStatus(item, Date.now(), !!downloaded?.hasOfflineBlob, activeDownloads.some(d => d.id === item.id));
                const statusLabel =
                  status === "ready" ? `Offline até ${item.expiresAt ? formatDate(item.expiresAt) : ""}` :
                  status === "expiring" ? `Vence em breve (${item.expiresAt ? formatDate(item.expiresAt) : ""})` :
                  status === "expired" ? "Expirado — renove quando online" :
                  status === "downloading" ? "Baixando…" :
                  "Na fila — baixa no Wi-Fi";
                return (
                  <div key={item.id} style={{ ["--pi-delay" as any]: `${Math.min(idx, 8) * 35}ms` }} className="pi-site-card-in flex items-center justify-between gap-3 bg-black/30 border border-white/5 rounded-xl px-3 py-2.5">
                    <div className="min-w-0">
                      <span className="font-semibold text-neutral-200 block text-xs sm:text-sm truncate">
                        {item.title}
                        {item.type === "series" && item.season && item.episode ? ` · S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}` : ""}
                      </span>
                      <span className={`text-[11px] block mt-0.5 ${status === "expired" || status === "expiring" ? "text-amber-400" : "text-neutral-400"}`}>{statusLabel}</span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {(status === "expired" || status === "expiring") && (
                        <button
                          type="button"
                          onClick={() => {
                            const renew = () => { void renewTravelItem(item.id, { manual: true }); };
                            if (status === "expired") guardDownload(renew);
                            else renew();
                          }}
                          className="px-3 py-1.5 rounded-xl bg-orange-600/20 hover:bg-orange-600/30 text-orange-400 border border-orange-500/30 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          Renovar
                        </button>
                      )}
                      {status === "queued" && (
                        <button
                          type="button"
                          onClick={() => guardDownload(() => { void downloadTravelItemNow(item.id); })}
                          className="px-3 py-1.5 rounded-xl bg-orange-600/20 hover:bg-orange-600/30 text-orange-400 border border-orange-500/30 text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Baixar agora
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => { removeFromTravelQueue(item.id); setTravelQueue(getTravelQueue()); }}
                        className="p-2 rounded-xl bg-white/5 hover:bg-red-500/20 text-neutral-400 hover:text-red-400 border border-white/5 transition-all cursor-pointer"
                        title="Tirar do modo viagem (o download fica)"
                        aria-label={`Tirar ${item.title} do modo viagem`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Barra de Filtros e Busca */}
        <div className="pi-site-row-in bg-[#121212] border border-white/5 rounded-2xl p-3 md:p-4 mb-8 flex flex-col sm:flex-row items-center justify-between gap-3 shadow-lg">
          {/* Filtro por tipo */}
          <div className="flex items-center gap-1.5 w-full sm:w-auto overflow-x-auto pb-1 sm:pb-0">
            <button
              onClick={() => setTypeFilter("all")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer shrink-0 ${
                typeFilter === "all"
                  ? "pi-site-chip-pop bg-orange-500/20 text-orange-400 border border-orange-500/40"
                  : "bg-white/5 text-neutral-400 hover:text-white border border-transparent"
              }`}
            >
              Todos ({visibleHistory.length})
            </button>
            <button
              onClick={() => setTypeFilter("movie")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer shrink-0 flex items-center gap-1.5 ${
                typeFilter === "movie"
                  ? "pi-site-chip-pop bg-orange-500/20 text-orange-400 border border-orange-500/40"
                  : "bg-white/5 text-neutral-400 hover:text-white border border-transparent"
              }`}
            >
              <Film className="w-3.5 h-3.5" />
              <span>Filmes ({movieCount})</span>
            </button>
            <button
              onClick={() => setTypeFilter("series")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer shrink-0 flex items-center gap-1.5 ${
                typeFilter === "series"
                  ? "pi-site-chip-pop bg-orange-500/20 text-orange-400 border border-orange-500/40"
                  : "bg-white/5 text-neutral-400 hover:text-white border border-transparent"
              }`}
            >
              <Tv className="w-3.5 h-3.5" />
              <span>Séries ({seriesCount})</span>
            </button>
          </div>

          {/* Campo de Busca */}
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-neutral-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar em meus downloads..."
              className="w-full pl-9 pr-3 py-2 bg-black/50 border border-white/10 rounded-xl text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-orange-500/60 transition-colors"
            />
          </div>
        </div>

        {/* LISTAGEM DE DOWNLOADS */}
        {filteredHistory.length === 0 ? (
          <div className="pi-site-empty-in bg-[#111111] border border-white/5 rounded-3xl p-10 sm:p-14 text-center max-w-lg mx-auto shadow-xl">
            <div className="w-16 h-16 rounded-full bg-orange-500/10 border border-orange-500/20 text-orange-400 flex items-center justify-center mx-auto mb-4">
              <ArrowDownToLine className="w-8 h-8" />
            </div>
            
            {searchQuery.trim() || typeFilter !== "all" ? (
              <>
                <h3 className="text-white text-lg font-bold mb-2">Nenhum download encontrado</h3>
                <p className="text-neutral-400 text-xs sm:text-sm leading-relaxed mb-6">
                  Nenhum item corresponde ao filtro ou busca aplicada.
                </p>
                <button
                  onClick={() => { setSearchQuery(""); setTypeFilter("all"); }}
                  className="px-5 py-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white font-bold text-xs uppercase tracking-wider transition-all cursor-pointer"
                >
                  Limpar Filtros
                </button>
              </>
            ) : (
              <>
                <h3 className="text-white text-lg font-bold mb-2">Você ainda não realizou nenhum download</h3>
                <p className="text-neutral-400 text-xs sm:text-sm leading-relaxed mb-6">
                  Para baixar filmes e episódios, abra qualquer título do catálogo e clique no botão de <strong className="text-orange-400">Download</strong>. Seus downloads concluídos ficarão salvos aqui.
                </p>
                <button
                  onClick={() => onNavigate?.("movies")}
                  className="px-6 py-2.5 rounded-full bg-orange-600 hover:bg-orange-500 text-white font-bold text-xs uppercase tracking-wider transition-all shadow-lg shadow-orange-600/30 cursor-pointer"
                >
                  Explorar Catálogo
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {filteredHistory.map((item, idx) => {
              const itemActiveDownload = activeDownloads.find(d => d.id === item.id) || null;
              const isCurrentlyDownloading = !!itemActiveDownload &&
                itemActiveDownload.status !== "completed" && itemActiveDownload.status !== "error";

              return (
                <div
                  key={item.id}
                  style={{ ["--pi-delay" as any]: `${Math.min(idx, 8) * 35}ms` }}
                  className={`${removingIds.has(item.id) ? "pi-site-remove-exit" : "pi-site-card-in"} bg-[#111111] border ${
                    isCurrentlyDownloading 
                      ? "border-orange-500/80 shadow-[0_0_20px_rgba(249,115,22,0.25)]" 
                      : "border-white/5 hover:border-orange-500/40"
                  } rounded-2xl p-4 sm:p-5 flex flex-col gap-3 transition-all shadow-md group`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div
                      className="flex items-center gap-3.5 cursor-pointer flex-1 min-w-0"
                      onClick={() => handlePlay(item)}
                      title="Reproduzir agora"
                    >
                      {/* Thumbnail / Poster */}
                      <div className="w-14 h-20 rounded-xl overflow-hidden bg-neutral-900 border border-white/10 shrink-0 relative">
                        {item.posterUrl || item.backdropUrl ? (
                          <img
                            src={item.posterUrl || item.backdropUrl}
                            alt={item.title}
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                          />
                        ) : (
                          <div className="w-full h-full flex items-center justify-center text-neutral-600">
                            <Film className="w-6 h-6" />
                          </div>
                        )}
                        <span className="absolute bottom-1 right-1 px-1 py-0.2 rounded bg-black/80 text-[8px] font-black text-orange-400 uppercase">
                          HD
                        </span>
                        {/* NOVO: badge verde "Offline pronto" quando o blob tá salvo */}
                        {item.hasOfflineBlob && (
                          <span className="absolute top-1 left-1 px-1 py-0.2 rounded bg-emerald-500/90 text-[8px] font-black text-white uppercase flex items-center gap-0.5">
                            <CheckCircle2 className="w-2.5 h-2.5" />
                            Offline
                          </span>
                        )}
                      </div>

                      {/* Detalhes do item */}
                      <div className="flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 mb-1">
                          <span className="px-2 py-0.5 rounded-full bg-orange-500/20 text-orange-300 border border-orange-500/30 text-[9px] font-black uppercase shrink-0">
                            {item.type === "movie" ? "Filme" : `S${String(item.season || 1).padStart(2, "0")}E${String(item.episode || 1).padStart(2, "0")}`}
                          </span>
                          <span className="text-[11px] text-neutral-400 flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {formatDate(item.timestamp)}
                          </span>
                          {/* NOVO: badge de status offline (texto maior) */}
                          {item.hasOfflineBlob ? (
                            <span className="px-1.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-[9px] font-bold flex items-center gap-0.5">
                              <CheckCircle2 className="pi-site-check-pop w-2.5 h-2.5" />
                              Offline pronto
                              {item.blobSize && (
                                <span className="text-emerald-500/60 ml-0.5">
                                  {(item.blobSize / 1024 / 1024).toFixed(0)}MB
                                </span>
                              )}
                            </span>
                          ) : isCurrentlyDownloading ? (
                            <span className="px-1.5 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30 text-[9px] font-bold flex items-center gap-0.5 motion-safe:animate-pulse">
                              <Clock className="w-2.5 h-2.5" />
                              {itemActiveDownload ? activeDownloadLabel(itemActiveDownload) : "Preparando offline..."}
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded-full bg-red-500/10 text-red-300 border border-red-500/25 text-[9px] font-bold flex items-center gap-0.5">
                              <AlertTriangle className="w-2.5 h-2.5" />
                              {item.downloadState === "external"
                                ? "Baixado pelo navegador (sem offline no site)"
                                : item.downloadState === "incompatible"
                                  ? "Formato não reproduz neste aparelho"
                                  : item.downloadState === "no-space"
                                    ? "Sem espaço livre no aparelho"
                                    : item.downloadState === "too-large"
                                      ? "Arquivo grande demais p/ este aparelho"
                                      : "Download interrompido"}
                            </span>
                          )}
                          {item.hasOfflineBlob && item.subtitleState === "missing" && (
                            <span className="px-1.5 py-0.5 rounded-full bg-amber-500/10 text-amber-300 border border-amber-500/25 text-[9px] font-bold flex items-center gap-0.5">
                              <Subtitles className="w-2.5 h-2.5" />
                              Sem legenda offline
                            </span>
                          )}
                        </div>
                        <h4 className="font-bold text-sm sm:text-base text-white group-hover:text-orange-300 transition-colors truncate">
                          {item.title}
                        </h4>
                        <p className="text-[11px] text-neutral-400 font-mono mt-0.5 truncate">
                          {item.fileName}
                        </p>
                      </div>
                    </div>

                    {/* Ações */}
                    <div className="grid grid-cols-2 gap-2 w-full min-w-0 sm:flex sm:flex-wrap sm:items-center sm:w-auto sm:shrink-0">
                      {/* Reproduzir direto (abre VideoPlayerModal com mixdrop do backend) */}
                      <button
                        onClick={() => handlePlay(item)}
                        className="min-w-0 px-3 py-2.5 sm:px-4 sm:py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white border border-emerald-400/40 text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 shadow-lg shadow-emerald-600/20"
                        title={item.hasOfflineBlob ? "Reproduzir offline" : "Assistir online (a cópia offline ainda não está pronta)"}
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>{item.hasOfflineBlob ? "Reproduzir" : "Assistir online"}</span>
                      </button>

                      {/* Modo viagem (7): fila offline com validade */}
                      <button
                        onClick={() => handleToggleTravel(item)}
                        className={`min-w-0 px-3 py-2.5 sm:px-4 sm:py-2 rounded-xl border text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 ${
                          visibleTravelQueue.some(q => q.id === item.id)
                            ? "bg-sky-600/25 text-sky-300 border-sky-500/40"
                            : "bg-white/5 hover:bg-sky-600/20 text-neutral-300 hover:text-sky-300 border-white/10"
                        }`}
                        title={visibleTravelQueue.some(q => q.id === item.id) ? "Tirar do modo viagem" : "Adicionar ao modo viagem (offline com validade)"}
                        aria-pressed={visibleTravelQueue.some(q => q.id === item.id)}
                      >
                        <Plane className="w-3.5 h-3.5" />
                        <span>Viagem</span>
                      </button>

                      {item.hasOfflineBlob && item.subtitleState === "missing" && (
                        <button
                          onClick={() => void handleRetrySubtitle(item)}
                          disabled={retryingSubtitleId === item.id}
                          className="min-w-0 px-3 py-2.5 sm:px-4 sm:py-2 rounded-xl bg-amber-600/15 hover:bg-amber-600/25 text-amber-300 border border-amber-500/30 text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer active:scale-95 disabled:opacity-60"
                          title="Buscar só a legenda offline (sem re-baixar o vídeo)"
                        >
                          {retryingSubtitleId === item.id ? (
                            <Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin" />
                          ) : (
                            <Subtitles className="w-3.5 h-3.5" />
                          )}
                          <span>Legenda</span>
                        </button>
                      )}

                      {/* Baixar Novamente */}
                      <button
                        onClick={() => handleRedownload(item)}
                        disabled={isCurrentlyDownloading}
                        className="min-w-0 px-3 py-2.5 sm:px-4 sm:py-2 rounded-xl bg-orange-600/20 hover:bg-orange-600/30 text-orange-400 hover:text-orange-300 border border-orange-500/30 text-xs font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer active:scale-95"
                        title={isNativeApp ? "Baixar novamente dentro do app (offline)" : "Baixar novamente o arquivo .mp4 no seu aparelho"}
                      >
                        {isCurrentlyDownloading ? (
                          <Loader2 className="w-3.5 h-3.5 motion-safe:animate-spin text-orange-400" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                        <span>{isCurrentlyDownloading
                          ? itemActiveDownload?.status === "retrying"
                            ? "Retomando..."
                            : itemActiveDownload?.status === "queued"
                              ? "Na fila..."
                              : "Baixando..."
                          : item.downloadState === "interrupted" || item.downloadState === "no-space"
                            ? "Baixar novamente"
                            : item.downloadState === "incompatible"
                              ? "Baixar outra fonte"
                              : (isNativeApp ? "Baixar no App" : "Baixar MP4")}</span>
                      </button>

                      {/* Remover do Histórico */}
                      <button
                        onClick={() => handleRemoveDownload(item.id)}
                        className="min-w-0 px-3 py-2.5 sm:p-2 rounded-xl bg-white/5 hover:bg-red-500/20 text-neutral-400 hover:text-red-400 border border-white/5 hover:border-red-500/30 transition-all cursor-pointer flex items-center justify-center"
                        title="Remover da lista"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {/* BARRA BIDIRECIONAL DENTRO DO CARD DO ITEM SE ELE ESTIVER BAIXANDO */}
                  {itemActiveDownload && (
                    <div className="pt-2 border-t border-white/5">
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                        <span className="text-[11px] text-neutral-400 flex items-center gap-1 min-w-0">
                          <Zap className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span className="truncate">{itemActiveDownload.speed}</span>
                        </span>
                        {(itemActiveDownload.status === "queued" ||
                          itemActiveDownload.status === "retrying" ||
                          itemActiveDownload.status === "starting" ||
                          itemActiveDownload.status === "downloading") && (
                          <span className="flex items-center gap-1.5 shrink-0">
                            {itemActiveDownload.status === "queued" && (
                              <>
                                <button type="button" onClick={() => reorderQueuedDownload(itemActiveDownload.id, -1)} className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 border border-white/10 cursor-pointer" title="Subir na fila" aria-label={`Subir ${item.title} na fila`}><ArrowUp className="w-3.5 h-3.5" /></button>
                                <button type="button" onClick={() => reorderQueuedDownload(itemActiveDownload.id, 1)} className="p-2 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-300 border border-white/10 cursor-pointer" title="Descer na fila" aria-label={`Descer ${item.title} na fila`}><ArrowDown className="w-3.5 h-3.5" /></button>
                              </>
                            )}
                            <button type="button" onClick={() => cancelActiveDownload(itemActiveDownload.id)} className="px-3 py-2 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/25 text-xs font-bold flex items-center gap-1 cursor-pointer" title="Cancelar download (o card fica para baixar de novo)"><X className="w-3.5 h-3.5" />Cancelar</button>
                          </span>
                        )}
                      </div>
                      <BidirectionalProgressBar
                        progress={itemActiveDownload.progress}
                        segments={4}
                        height="h-5"
                        colorScheme="orange"
                        showPercentage={itemActiveDownload.progressKnown !== false && (itemActiveDownload.status === "downloading" || itemActiveDownload.status === "completed")}
                        indeterminate={itemActiveDownload.progressKnown === false && itemActiveDownload.status === "downloading"}
                        waiting={itemActiveDownload.status === "queued" || itemActiveDownload.status === "retrying" || itemActiveDownload.status === "starting"}
                        statusText={activeDownloadLabel(itemActiveDownload)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {downloadGateModal}
    </div>
  );
}

export default DownloadsPage;
