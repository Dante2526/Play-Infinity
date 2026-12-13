import React, { useRef } from "react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import { X, Check } from "lucide-react";
import { formatEpisodeAirDate } from "../../utils/playerIntegration";
import { isEpisodeWatched } from "../../services/watchedEpisodes";
import { getEpisodeResume, getPlaybackHistory } from "../../services/playbackHistory";
import { findHistoryEntry, isResumeCompleted } from "../ContinueWatchingRow";
import type { NetflixPlayerSkinProps } from "../NetflixPlayerSkin";

// Drawer de episódios (lista da temporada). Presentacional: estado e
// lógica continuam na skin. Duração/progresso/assistido entram por
// props OPCIONAIS (episodeMeta/watchedSeriesId) — sem elas, o drawer
// se comporta como antes. Sem backdrop-blur sobre o vídeo.

export interface EpisodeDrawerMeta {
  /** Duração em minutos (TMDB runtime) ou segundos; um dos dois. */
  runtimeMinutes?: number;
  durationSeconds?: number;
  /** 0–100: quanto já foi assistido (resume). */
  progressPercent?: number;
  watched?: boolean;
}

interface EpisodeDrawerProps {
  showEpisodeDrawer: boolean;
  setShowEpisodeDrawer: React.Dispatch<React.SetStateAction<boolean>>;
  availableSeasons: NetflixPlayerSkinProps["availableSeasons"];
  onSeasonChange: NetflixPlayerSkinProps["onSeasonChange"];
  season: number;
  episode: number;
  episodesList: NetflixPlayerSkinProps["episodesList"];
  totalEpisodes: NetflixPlayerSkinProps["totalEpisodes"];
  onEpisodeChange: NetflixPlayerSkinProps["onEpisodeChange"];
  activeDrawerEpisodeRef: React.RefObject<HTMLButtonElement | null>;
  /** Opcional: metadados por número de episódio (temporada atual). */
  episodeMeta?: Record<number, EpisodeDrawerMeta>;
  /** Opcional: id da série p/ ler "assistido" do watchedEpisodes. */
  watchedSeriesId?: string | number;
}

const FOCUS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black";

function formatRuntime(meta?: EpisodeDrawerMeta): string | null {
  const minutes =
    meta?.runtimeMinutes ?? (meta?.durationSeconds ? Math.round(meta.durationSeconds / 60) : undefined);
  if (!minutes || minutes <= 0) return null;
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}min` : `${h}h`;
}

export const EpisodeDrawer = React.memo(function EpisodeDrawer({
  showEpisodeDrawer,
  setShowEpisodeDrawer,
  availableSeasons,
  onSeasonChange,
  season,
  episode,
  episodesList,
  totalEpisodes,
  onEpisodeChange,
  activeDrawerEpisodeRef,
  episodeMeta,
  watchedSeriesId,
}: EpisodeDrawerProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, {
    active: showEpisodeDrawer,
    initialFocus: activeDrawerEpisodeRef.current ?? undefined,
    onEscape: () => setShowEpisodeDrawer(false),
  });
  if (!showEpisodeDrawer) return null;

  // Progresso na grade do drawer por EPISÓDIO (getEpisodeResume: cada
  // episódio com progresso próprio, não só o mais recente do pointer).
  // Com episodeMeta explícito, ele manda. Fallback pelo pointer cobre
  // casamento só por imdbId/id divergente do watchedSeriesId.
  const historyEntry = !episodeMeta && watchedSeriesId
    ? findHistoryEntry(getPlaybackHistory(), { tmdbId: watchedSeriesId }, "series")
    : null;
  const metaFor = (epNum: number): EpisodeDrawerMeta | undefined => {
    if (episodeMeta?.[epNum]) return episodeMeta[epNum];
    const epEntry = watchedSeriesId
      ? getEpisodeResume(watchedSeriesId, "series", season, epNum)
      : null;
    const entry = epEntry || (
      historyEntry && Number(historyEntry.season) === season &&
      Number(historyEntry.episode) === epNum && !isResumeCompleted(historyEntry)
        ? historyEntry
        : null
    );
    if (entry) {
      const percent = Number(entry.progressPercent) ||
        (entry.duration ? (entry.currentTime / entry.duration) * 100 : 0);
      if (percent > 0) {
        return { progressPercent: percent, durationSeconds: entry.duration || undefined };
      }
    }
    return undefined;
  };
  const watchedFor = (epNum: number): boolean =>
    metaFor(epNum)?.watched ??
    (watchedSeriesId ? isEpisodeWatched(watchedSeriesId, season, epNum) : false);
  const progressFor = (epNum: number): number | null => {
    const p = metaFor(epNum)?.progressPercent;
    return typeof p === "number" && p > 0 ? Math.min(100, p) : null;
  };
  const ariaFor = (epNum: number, name?: string): string => {
    const parts = [`Episódio ${epNum}${name ? `: ${name}` : ""}`];
    if (episode === epNum) parts.push("reproduzindo agora");
    const runtime = formatRuntime(metaFor(epNum));
    if (runtime) parts.push(runtime);
    const progress = progressFor(epNum);
    if (watchedFor(epNum)) parts.push("assistido");
    else if (progress) parts.push(`${Math.round(progress)}% assistido`);
    return parts.join(", ");
  };

  const renderMetaLine = (epNum: number) => {
    const runtime = formatRuntime(metaFor(epNum));
    const progress = progressFor(epNum);
    const watched = watchedFor(epNum);
    if (!runtime && !progress && !watched) return null;
    return (
      <div className="mt-1 space-y-1">
        <div className="flex items-center gap-2 text-[10px] font-semibold">
          {runtime && <span className="text-neutral-400 tabular-nums">{runtime}</span>}
          {watched ? (
            <span className="inline-flex items-center gap-0.5 text-emerald-400">
              <Check className="w-3 h-3 stroke-[3]" aria-hidden="true" /> Assistido
            </span>
          ) : progress ? (
            <span className="text-orange-300 tabular-nums">{Math.round(progress)}% assistido</span>
          ) : null}
        </div>
        {progress && !watched && (
          <div
            role="progressbar"
            aria-label={`Progresso do episódio ${epNum}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress)}
            className="h-1 w-full max-w-[180px] rounded-full bg-white/15 overflow-hidden"
          >
            <div className="h-full bg-[#E50914] rounded-full" style={{ width: `${progress}%` }} />
          </div>
        )}
      </div>
    );
  };

  const itemClass = (isCurrent: boolean) =>
    `w-full min-h-[44px] text-left p-2.5 sm:p-3 rounded-xl sm:rounded-2xl transition-all motion-reduce:transition-none flex items-center justify-between cursor-pointer ${FOCUS} border ${
      isCurrent
        ? "bg-white/10 border-white/30 text-white shadow-md shadow-black/40"
        : "bg-neutral-900 hover:bg-neutral-800 border-neutral-800/80 text-neutral-300"
    }`;

  const choose = (epNum: number) => {
    if (onEpisodeChange) onEpisodeChange(epNum);
    setShowEpisodeDrawer(false);
  };

  return (
    <div
      onClick={(e) => {
        e.stopPropagation();
        setShowEpisodeDrawer(false);
      }}
      className="absolute inset-0 z-50 bg-black/90 flex justify-end p-2.5 sm:p-4 md:p-6 [padding-top:max(0.625rem,env(safe-area-inset-top))] [padding-bottom:max(0.625rem,env(safe-area-inset-bottom))] [padding-right:max(0.625rem,env(safe-area-inset-right))] animate-in fade-in duration-200 pointer-events-auto motion-reduce:animate-none"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`Episódios da temporada ${season}`}
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:w-96 h-full bg-[#141414] border border-neutral-800/90 rounded-2xl sm:rounded-3xl flex flex-col shadow-2xl overflow-hidden animate-in slide-in-from-right duration-250 pointer-events-auto motion-reduce:animate-none"
      >
        {/* Cabeçalho do Drawer */}
        <div className="p-4 sm:p-5 border-b border-neutral-800 flex items-start justify-between gap-2">
          <div className="flex-1 min-w-0">
            <h3 className="text-white font-bold text-base sm:text-lg">Episódios</h3>
            {availableSeasons && availableSeasons.length > 1 && onSeasonChange ? (
              <div role="group" aria-label="Temporadas" className="mt-2 flex items-center gap-1.5 flex-wrap">
                <span className="text-xs text-neutral-400 mr-1">Temporada:</span>
                {availableSeasons.map((s) => (
                  <button
                    key={s}
                    onClick={() => onSeasonChange(s)}
                    aria-label={`Temporada ${s}`}
                    aria-current={season === s ? "true" : undefined}
                    className={`min-h-[44px] min-w-[44px] px-2.5 py-1 rounded-lg text-xs font-bold transition-all motion-reduce:transition-none cursor-pointer ${FOCUS} ${
                      season === s
                        ? "bg-red-600 text-white shadow-sm font-extrabold"
                        : "bg-neutral-800 text-neutral-400 hover:text-white hover:bg-neutral-700"
                    }`}
                  >
                    T{s}
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-xs text-neutral-400 mt-0.5">Temporada {season}</p>
            )}
          </div>
          <button
            onClick={() => setShowEpisodeDrawer(false)}
            aria-label="Fechar episódios"
            className={`min-h-[44px] min-w-[44px] flex items-center justify-center p-2 text-neutral-400 hover:text-white rounded-full hover:bg-neutral-800 transition-colors cursor-pointer ${FOCUS} shrink-0`}
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Lista de Episódios */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2 custom-scrollbar">
          {episodesList && episodesList.length > 0
            ? episodesList.map((ep) => {
                const epNum = ep.episode_number;
                const isCurrent = episode === epNum;
                return (
                  <button
                    key={epNum}
                    ref={isCurrent ? activeDrawerEpisodeRef : null}
                    onClick={() => choose(epNum)}
                    aria-label={ariaFor(epNum, ep.name)}
                    aria-current={isCurrent ? "true" : undefined}
                    className={itemClass(isCurrent)}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1 mr-2">
                      {ep.still_path ? (
                        <div className="relative w-16 h-10 rounded-lg overflow-hidden bg-neutral-800 shrink-0 border border-white/5">
                          <img
                            src={`https://image.tmdb.org/t/p/w185${ep.still_path}`}
                            alt=""
                            aria-hidden="true"
                            className="w-full h-full object-cover"
                            loading="lazy"
                            decoding="async"
                          />
                          <div className="absolute bottom-0.5 right-0.5 bg-black/85 px-1 rounded text-[9px] font-bold text-white">
                            {epNum}
                          </div>
                        </div>
                      ) : (
                        <span
                          aria-hidden="true"
                          className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-xs shrink-0 ${
                            isCurrent ? "bg-white text-black font-bold" : "bg-neutral-800 text-neutral-400"
                          }`}
                        >
                          {epNum}
                        </span>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="font-semibold text-sm truncate text-neutral-200">
                            {ep.name ? `${epNum}. ${ep.name}` : `Episódio ${epNum}`}
                          </span>
                          {formatEpisodeAirDate(ep.air_date) && (
                            <span className="text-[10px] text-neutral-400 font-medium whitespace-nowrap shrink-0">
                              • {formatEpisodeAirDate(ep.air_date)}
                            </span>
                          )}
                        </div>
                        {ep.overview && (
                          <p className="text-[11px] text-neutral-400 line-clamp-1 mt-0.5 font-normal">
                            {ep.overview}
                          </p>
                        )}
                        {renderMetaLine(epNum)}
                      </div>
                    </div>
                    {isCurrent && <Check className="w-4 h-4 text-[#E50914] shrink-0" aria-hidden="true" />}
                  </button>
                );
              })
            : Array.from({ length: totalEpisodes || 0 }, (_, i) => i + 1).map((epNum) => {
                const isCurrent = episode === epNum;
                return (
                  <button
                    key={epNum}
                    ref={isCurrent ? activeDrawerEpisodeRef : null}
                    onClick={() => choose(epNum)}
                    aria-label={ariaFor(epNum)}
                    aria-current={isCurrent ? "true" : undefined}
                    className={itemClass(isCurrent)}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span
                        aria-hidden="true"
                        className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-xs shrink-0 ${
                          isCurrent ? "bg-white text-black font-bold" : "bg-neutral-800 text-neutral-400"
                        }`}
                      >
                        {epNum}
                      </span>
                      <div className="min-w-0">
                        <span className="font-medium text-sm">Episódio {epNum}</span>
                        {renderMetaLine(epNum)}
                      </div>
                    </div>
                    {isCurrent && <Check className="w-4 h-4 text-[#E50914]" aria-hidden="true" />}
                  </button>
                );
              })}
        </div>
      </div>
    </div>
  );
});
