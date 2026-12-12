import React from "react";
import {
  X,
  Check,
} from "lucide-react";
import { formatEpisodeAirDate } from "../../utils/playerIntegration";
import type { NetflixPlayerSkinProps } from "../NetflixPlayerSkin";

// Drawer de episódios (lista da temporada).
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface EpisodeDrawerProps {
  showEpisodeDrawer: boolean;
  setShowEpisodeDrawer: React.Dispatch<React.SetStateAction<boolean>>;
  availableSeasons: NetflixPlayerSkinProps['availableSeasons'];
  onSeasonChange: NetflixPlayerSkinProps['onSeasonChange'];
  season: number;
  episode: number;
  episodesList: NetflixPlayerSkinProps['episodesList'];
  totalEpisodes: NetflixPlayerSkinProps['totalEpisodes'];
  onEpisodeChange: NetflixPlayerSkinProps['onEpisodeChange'];
  activeDrawerEpisodeRef: React.RefObject<HTMLButtonElement | null>;
}

export const EpisodeDrawer: React.FC<EpisodeDrawerProps> = ({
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
}) => {
  return (
    <>
  {/* ========================================================
      DRAWER / MODAL: EPISODES (NETFLIX STYLE)
      ======================================================== */}
  {showEpisodeDrawer && (
    <div
      onClick={(e) => {
        e.stopPropagation();
        setShowEpisodeDrawer(false);
      }}
      className="absolute inset-0 z-50 bg-black/80 backdrop-blur-sm flex justify-end p-2.5 sm:p-4 md:p-6 animate-in fade-in duration-200 pointer-events-auto"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:w-96 h-full bg-[#141414]/95 border border-neutral-800/90 rounded-2xl sm:rounded-3xl flex flex-col shadow-2xl overflow-hidden animate-in slide-in-from-right duration-250 pointer-events-auto"
      >
        {/* Cabeçalho do Drawer */}
        <div className="p-4 sm:p-5 border-b border-neutral-800 flex items-start justify-between gap-2">
          <div className="flex-1 min-w-0">
            <h3 className="text-white font-bold text-base sm:text-lg">Episódios</h3>
            {availableSeasons && availableSeasons.length > 1 && onSeasonChange ? (
              <div className="mt-2 flex items-center gap-1.5 flex-wrap">
                <span className="text-xs text-neutral-400 mr-1">Temporada:</span>
                {availableSeasons.map((s) => (
                  <button
                    key={s}
                    onClick={() => onSeasonChange(s)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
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
            className="p-2 text-neutral-400 hover:text-white rounded-full hover:bg-neutral-800 transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Lista de Episódios com Scrollbar Ultrafina e Elegante */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2 custom-scrollbar">
          {episodesList && episodesList.length > 0 ? (
            episodesList.map((ep) => {
              const epNum = ep.episode_number;
              const isCurrent = episode === epNum;
              return (
                <button
                  key={epNum}
                  ref={isCurrent ? activeDrawerEpisodeRef : null}
                  onClick={() => {
                    if (onEpisodeChange) onEpisodeChange(epNum);
                    setShowEpisodeDrawer(false);
                  }}
                  className={`w-full text-left p-2.5 sm:p-3 rounded-xl sm:rounded-2xl transition-all flex items-center justify-between cursor-pointer border ${
                    isCurrent
                      ? "bg-white/10 border-white/30 text-white shadow-md shadow-black/40"
                      : "bg-neutral-900/60 hover:bg-neutral-800 border-neutral-800/80 text-neutral-300"
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1 mr-2">
                    {ep.still_path ? (
                      <div className="relative w-16 h-10 rounded-lg overflow-hidden bg-neutral-800 shrink-0 border border-white/5">
                        <img
                          src={`https://image.tmdb.org/t/p/w185${ep.still_path}`}
                          alt={ep.name || `Episódio ${epNum}`}
                          className="w-full h-full object-cover"
                          loading="lazy"
                        />
                        <div className="absolute bottom-0.5 right-0.5 bg-black/80 px-1 rounded text-[9px] font-bold text-white">
                          {epNum}
                        </div>
                      </div>
                    ) : (
                      <span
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
                    </div>
                  </div>
                  {isCurrent && <Check className="w-4 h-4 text-[#E50914] shrink-0" />}
                </button>
              );
            })
          ) : (
            Array.from({ length: totalEpisodes }, (_, i) => i + 1).map((epNum) => (
              <button
                key={epNum}
                ref={episode === epNum ? activeDrawerEpisodeRef : null}
                onClick={() => {
                  if (onEpisodeChange) onEpisodeChange(epNum);
                  setShowEpisodeDrawer(false);
                }}
                className={`w-full text-left p-3 rounded-xl sm:rounded-2xl transition-all flex items-center justify-between cursor-pointer border ${
                  episode === epNum
                    ? "bg-white/10 border-white/30 text-white"
                    : "bg-neutral-900/60 hover:bg-neutral-800 border-neutral-800/80 text-neutral-300"
                }`}
              >
                <div className="flex items-center gap-3">
                  <span
                    className={`w-8 h-8 rounded-lg flex items-center justify-center font-bold text-xs ${
                      episode === epNum ? "bg-white text-black font-bold" : "bg-neutral-800 text-neutral-400"
                    }`}
                  >
                    {epNum}
                  </span>
                  <span className="font-medium text-sm">
                    Episódio {epNum}
                  </span>
                </div>
                {episode === epNum && <Check className="w-4 h-4 text-[#E50914]" />}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )}
    </>
  );
};
