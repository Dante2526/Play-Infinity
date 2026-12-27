import type React from "react";
import { memo } from "react";
import {
  Layers, Check, Loader2, AlertCircle, ChevronLeft, ChevronRight,
} from "lucide-react";
import {
  isEpisodeWatched,
  toggleEpisodeWatched,
  markSeasonWatched,
  isSeasonFullyWatched,
  getSeasonWatchedCount,
} from "../../services/watchedEpisodes";
import { nextAvailableEpisodeNumber } from "../../utils/playerIntegration";
import { scrollWithinContainer } from "../../utils/scrollWithinContainer";
import type { TMDBDetails } from "../../services/tmdb";

// Seletor rápido de temporada/episódio do VideoPlayerModal (apenas séries,
// não expandido e nem mini-player). Extraído na Fase 3 da refatoração
// (JSX presentacional, sem mudança de comportamento/visual): DOM, classes,
// handlers e leituras de "assistido" idênticos aos originais.

interface ModalSeasonEpisodePickerProps {
  isExpanded: boolean;
  isMiniPlayer: boolean;
  isNativePiP: boolean;
  isSeries: boolean;
  availableSeasons: number[];
  seriesDetails: TMDBDetails | null;
  season: number;
  episode: number;
  totalSeasonEpisodes: number;
  knownSeasonCounts: Record<number, number>;
  resolvedId: string;
  handleSeasonChange: (newSeason: number) => void;
  isCheckingEpisodes: boolean;
  episodeNumbers: number[];
  handleEpisodeChange: (newEpisode: number) => void;
  activeEpisodeBtnRef: React.RefObject<HTMLButtonElement | null>;
}

export const ModalSeasonEpisodePicker = memo(function ModalSeasonEpisodePicker({
  isExpanded,
  isMiniPlayer,
  isNativePiP,
  isSeries,
  availableSeasons,
  seriesDetails,
  season,
  episode,
  totalSeasonEpisodes,
  knownSeasonCounts,
  resolvedId,
  handleSeasonChange,
  isCheckingEpisodes,
  episodeNumbers,
  handleEpisodeChange,
  activeEpisodeBtnRef,
}: ModalSeasonEpisodePickerProps) {
  return (
    <>
      {/* Series Controls: Season & Episode Quick Selector (apenas para séries e quando não expandido e nem mini player) */}
      {!isExpanded && !isMiniPlayer && !isNativePiP && isSeries && (
        <div className="px-4 sm:px-6 py-2.5 bg-gradient-to-r from-[#121214] via-[#161618] to-[#121214] border-b border-white/5 flex flex-wrap items-center justify-between gap-3 shadow-inner">

          {/* Bloco de Temporadas */}
          <div className="flex items-center gap-2.5 flex-wrap min-w-0 max-w-full">
            <div className="flex items-center gap-1.5 text-xs font-bold text-neutral-300">
              <Layers className="w-3.5 h-3.5 text-orange-500" />
              <span>Temporada:</span>
            </div>

            <div role="group" aria-label="Temporadas" onWheel={(e) => { if (e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY; }} className="flex items-center gap-1 bg-black/40 p-1 pb-2 rounded-xl border border-white/5 overflow-x-auto season-scrollbar max-w-full scroll-smooth">
              {availableSeasons.map((s) => {
                const tmdbEpCount = seriesDetails?.seasons?.find(sn => sn.season_number === s)?.episode_count || 0;
                const sCount = (s === season && totalSeasonEpisodes > 0)
                  ? totalSeasonEpisodes
                  : Math.max(knownSeasonCounts[s] || 0, tmdbEpCount || 0) || 8;
                const seasonDone = isSeasonFullyWatched(resolvedId, s, sCount);
                const isCurrent = season === s;
                return (
                  <button
                    key={s}
                    onFocus={(e) => scrollWithinContainer(e.currentTarget, { inline: "nearest" })}
                    onClick={() => handleSeasonChange(s)}
                    className={`relative min-h-[44px] min-w-[44px] px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black flex items-center gap-1 shrink-0 ${isCurrent
                        ? "bg-gradient-to-r from-orange-600 to-amber-600 text-white shadow-md shadow-orange-600/30 font-extrabold"
                        : seasonDone
                          ? "bg-emerald-950/40 text-emerald-300 border border-emerald-500/30 hover:bg-emerald-900/50"
                          : "text-neutral-400 hover:text-white hover:bg-white/5"
                      }`}
                    aria-label={seasonDone ? `Temporada ${s}, assistida` : `Temporada ${s}`}
                    aria-current={isCurrent ? "true" : undefined}
                    title={seasonDone ? `Temporada ${s} (Assistida)` : `Temporada ${s}`}
                  >
                    <span>T{s}</span>
                    {seasonDone && (
                      <Check className={`w-3 h-3 ${isCurrent ? "text-white" : "text-emerald-400"} stroke-[3]`} />
                    )}
                  </button>
                );
              })}
            </div>

            {/* Botão de Marcar Temporada Inteira como Vista */}
            {(() => {
              const isCurrentSeasonDone = isSeasonFullyWatched(resolvedId, season, totalSeasonEpisodes);
              const watchedCount = getSeasonWatchedCount(resolvedId, season, totalSeasonEpisodes);
              return (
                <button
                  onClick={() => markSeasonWatched(resolvedId, season, totalSeasonEpisodes, !isCurrentSeasonDone)}
                  aria-pressed={isCurrentSeasonDone}
                  className={`min-h-[44px] px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all border cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black shrink-0 ${isCurrentSeasonDone
                      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/25 shadow-[0_0_12px_rgba(16,185,129,0.15)]"
                      : "bg-white/5 text-neutral-300 border-white/10 hover:text-white hover:bg-white/10 hover:border-white/20"
                    }`}
                  title={
                    isCurrentSeasonDone
                      ? `Desmarcar Temporada ${season} inteira como assistida`
                      : `Marcar Temporada ${season} inteira como assistida (${watchedCount}/${totalSeasonEpisodes} vistos)`
                  }
                >
                  <Check className={`w-3.5 h-3.5 ${isCurrentSeasonDone ? "text-emerald-400 stroke-[3]" : "text-neutral-400"}`} />
                  <span className="hidden sm:inline">
                    {isCurrentSeasonDone ? `T${season} Vista` : `Marcar T${season}`}
                  </span>
                  <span className="sm:hidden">
                    {isCurrentSeasonDone ? `T${season} ✓` : `Marcar T${season}`}
                  </span>
                  <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-bold ml-0.5 ${isCurrentSeasonDone ? "bg-emerald-500/20 text-emerald-300" : "bg-white/10 text-neutral-400"
                    }`}>
                    {watchedCount}/{totalSeasonEpisodes}
                  </span>
                </button>
              );
            })()}
          </div>

          {/* Bloco de Episódios */}
          {isCheckingEpisodes ? (
            <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-neutral-400 py-1.5 px-3 bg-white/5 rounded-xl border border-white/5">
              <Loader2 className="w-4 h-4 animate-spin text-orange-500" />
              <span>Verificando episódios...</span>
            </div>
          ) : episodeNumbers.length === 0 ? (
            <div role="alert" className="flex items-center gap-2 text-sm text-red-400 py-1.5 px-3 bg-red-950/30 rounded-xl border border-red-500/20">
              <AlertCircle className="w-4 h-4" />
              <span>Temporada não disponível no momento.</span>
            </div>
          ) : (
            <div className="flex items-center gap-2 flex-wrap min-w-0 max-w-full">
              <button
                onClick={() => handleEpisodeChange(episode - 1)}
                aria-label="Episódio anterior"
                disabled={episode <= 1}
                className="min-h-[44px] min-w-[44px] justify-center px-2.5 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-25 disabled:hover:bg-white/5 text-neutral-300 hover:text-white text-xs font-semibold flex items-center gap-1 border border-white/5 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black active:scale-95"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Anterior</span>
              </button>

              <div role="group" aria-label="Episódios" onWheel={(e) => { if (e.deltaY !== 0) e.currentTarget.scrollLeft += e.deltaY; }} className="flex items-center gap-1.5 overflow-x-auto season-scrollbar py-1 pb-2 px-0.5 max-w-[240px] sm:max-w-[400px] md:max-w-[500px] scroll-smooth">
                {episodeNumbers.map((ep) => {
                  const watched = isEpisodeWatched(resolvedId, season, ep);
                  const isCurrent = episode === ep;
                  return (
                    <button
                      key={ep}
                      ref={isCurrent ? activeEpisodeBtnRef : null}
                      onFocus={(e) => scrollWithinContainer(e.currentTarget, { inline: "nearest" })}
                      onClick={() => handleEpisodeChange(ep)}
                      aria-label={watched ? `Episódio ${ep}, assistido` : `Episódio ${ep}`}
                      aria-current={isCurrent ? "true" : undefined}
                      title={watched ? `Episódio ${ep} (Assistido)` : `Episódio ${ep}`}
                      className={`relative min-w-[44px] min-h-[44px] rounded-xl text-xs font-bold transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black flex items-center justify-center shrink-0 ${isCurrent
                          ? "bg-gradient-to-tr from-orange-600 to-amber-500 text-white shadow-lg shadow-orange-600/30 scale-105 border border-orange-400/40"
                          : watched
                            ? "bg-emerald-950/40 text-emerald-200 border border-emerald-500/40 hover:bg-emerald-900/60 hover:border-emerald-400/60"
                            : "bg-[#1a1a1d] text-neutral-300 hover:text-white hover:bg-[#25252a] border border-white/5"
                        }`}
                    >
                      <span>{ep}</span>
                      {watched && (
                        <span
                          className={`absolute -top-1 -right-1 w-3.5 h-3.5 rounded-full flex items-center justify-center shadow-md ${isCurrent ? "bg-emerald-400 text-black" : "bg-emerald-500 text-white"
                            }`}
                        >
                          <Check className="w-2.5 h-2.5 stroke-[3]" />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              <button
                aria-label="Próximo episódio"
                onClick={() => handleEpisodeChange(nextAvailableEpisodeNumber(episodeNumbers, episode) ?? episode + 1)}
                disabled={episode >= totalSeasonEpisodes && !availableSeasons.some(s => s > season)}
                className="min-h-[44px] min-w-[44px] justify-center px-2.5 py-1.5 rounded-xl bg-white/5 hover:bg-white/10 disabled:opacity-25 disabled:hover:bg-white/5 text-neutral-300 hover:text-white text-xs font-semibold flex items-center gap-1 border border-white/5 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black active:scale-95"
              >
                <span className="hidden sm:inline">Próximo</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>

              {/* Botão de Toggle Manual do Episódio Atual */}
              <button
                onClick={() => toggleEpisodeWatched(resolvedId, season, episode)}
                aria-pressed={isEpisodeWatched(resolvedId, season, episode)}
                className={`min-h-[44px] px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black active:scale-95 ${isEpisodeWatched(resolvedId, season, episode)
                    ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/25 shadow-[0_0_12px_rgba(16,185,129,0.15)]"
                    : "bg-white/5 text-neutral-300 border-white/10 hover:text-white hover:bg-white/10 hover:border-white/20"
                  }`}
                title={isEpisodeWatched(resolvedId, season, episode) ? "Clique para desmarcar como assistido" : "Clique para marcar como assistido"}
              >
                <Check className={`w-3.5 h-3.5 ${isEpisodeWatched(resolvedId, season, episode) ? "text-emerald-400 stroke-[3]" : "text-neutral-400"}`} />
                <span className="hidden sm:inline">
                  {isEpisodeWatched(resolvedId, season, episode) ? "Episódio Visto" : "Marcar Visto"}
                </span>
                <span className="sm:hidden">
                  {isEpisodeWatched(resolvedId, season, episode) ? "Visto" : "Marcar"}
                </span>
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
});
