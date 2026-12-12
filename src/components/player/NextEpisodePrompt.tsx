import React from "react";
import {
  Play,
  X,
} from "lucide-react";
import type { NetflixPlayerSkinProps } from "../NetflixPlayerSkin";
import type { NextEpisodeResult } from "../../utils/playerIntegration";

// Card flutuante de próximo episódio / próximo filme da saga.
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface NextEpisodePromptProps {
  showNextEpisodePrompt: boolean;
  isSeries: boolean;
  isMovieContinuation: boolean;
  nextEpisode: NextEpisodeResult | null;
  nextMovieInfo: NetflixPlayerSkinProps['nextMovieInfo'];
  backdropUrl: NetflixPlayerSkinProps['backdropUrl'];
  posterUrl: NetflixPlayerSkinProps['posterUrl'];
  handleDismissNextPrompt: () => void;
  handlePlayNext: () => void;
}

export const NextEpisodePrompt: React.FC<NextEpisodePromptProps> = ({
  showNextEpisodePrompt,
  isSeries,
  isMovieContinuation,
  nextEpisode,
  nextMovieInfo,
  backdropUrl,
  posterUrl,
  handleDismissNextPrompt,
  handlePlayNext,
}) => {
  return (
    <>
  {/* ========================================================
      CARD FLUTUANTE: PRÓXIMO EPISÓDIO OU PRÓXIMO FILME DA SAGA
      ======================================================== */}
  {showNextEpisodePrompt && ((isSeries && nextEpisode) || (isMovieContinuation && nextMovieInfo)) && (
    <div
      onClick={(e) => e.stopPropagation()}
      className="absolute bottom-16 sm:bottom-20 left-3 right-3 sm:left-auto sm:right-6 sm:w-[410px] z-40 transition-all duration-300 animate-in fade-in slide-in-from-bottom-4 pointer-events-auto"
    >
      <div className="bg-neutral-950/95 backdrop-blur-2xl border border-white/15 rounded-2xl shadow-[0_15px_50px_rgba(0,0,0,0.9)] overflow-hidden">
        {/* Cabeçalho do Card */}
        <div className="px-4 pt-3 pb-2 flex items-center justify-between border-b border-white/5">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-orange-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-orange-500"></span>
            </span>
            <span className="text-[11px] font-black uppercase tracking-wider text-neutral-300">
              {isMovieContinuation
                ? "Próximo Filme da Saga"
                : nextEpisode?.isNextSeason
                  ? `Próxima Temporada (T${nextEpisode.seasonNumber})`
                  : "Próximo Episódio"}
            </span>
          </div>
          <button
            onClick={handleDismissNextPrompt}
            className="w-7 h-7 rounded-full bg-white/5 hover:bg-white/15 flex items-center justify-center text-neutral-400 hover:text-white transition-colors cursor-pointer text-xs"
            title="Assistir aos créditos"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Corpo do Card */}
        <div className="p-3.5 flex gap-3.5 items-center">
          {/* Thumbnail 16:9 */}
          <div
            onClick={handlePlayNext}
            className="relative w-24 sm:w-28 aspect-video rounded-xl overflow-hidden bg-neutral-800 shrink-0 border border-white/10 group cursor-pointer"
          >
            <img
              src={
                isMovieContinuation && nextMovieInfo
                  ? (nextMovieInfo.backdrop_path ? `https://image.tmdb.org/t/p/w300${nextMovieInfo.backdrop_path}` : (nextMovieInfo.poster_path ? `https://image.tmdb.org/t/p/w300${nextMovieInfo.poster_path}` : (backdropUrl || posterUrl || '')))
                  : (nextEpisode?.still_path ? `https://image.tmdb.org/t/p/w300${nextEpisode.still_path}` : (backdropUrl || posterUrl || ''))
              }
              alt={isMovieContinuation ? (nextMovieInfo?.title || "Próximo Filme") : (nextEpisode?.name || `Episódio ${nextEpisode?.episode_number}`)}
              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
              loading="lazy"
            />
            <div className="absolute inset-0 bg-black/30 group-hover:bg-black/10 transition-colors flex items-center justify-center">
              <div className="w-7 h-7 rounded-full bg-orange-500 text-white flex items-center justify-center shadow-lg shadow-orange-500/40 text-xs pl-0.5">
                <Play className="w-3.5 h-3.5 fill-white" />
              </div>
            </div>
          </div>

          {/* Informações e Ação */}
          <div className="flex-1 min-w-0 flex flex-col justify-between space-y-1">
            <div onClick={handlePlayNext} className="cursor-pointer group">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[10px] font-black text-orange-400 group-hover:text-orange-300 uppercase tracking-widest block truncate transition-colors">
                  {isMovieContinuation
                    ? (nextMovieInfo?.sagaTitle || "Continuação da Franquia")
                    : `Temporada ${nextEpisode?.seasonNumber} • Episódio ${nextEpisode?.episode_number}`
                  }
                </span>
                {isMovieContinuation && nextMovieInfo?.release_date && (
                  <span className="text-[10px] font-semibold text-neutral-400 shrink-0">
                    {nextMovieInfo.release_date.slice(0, 4)}
                  </span>
                )}
              </div>
              <h4 className="text-xs sm:text-sm font-bold text-white group-hover:text-orange-200 truncate leading-tight mt-0.5 transition-colors">
                {isMovieContinuation ? nextMovieInfo?.title : (nextEpisode?.name || `Episódio ${nextEpisode?.episode_number}`)}
              </h4>
              {(isMovieContinuation ? nextMovieInfo?.overview : nextEpisode?.overview) && (
                <p className="text-[11px] text-neutral-400 line-clamp-1 sm:line-clamp-2 leading-relaxed mt-0.5">
                  {isMovieContinuation ? nextMovieInfo?.overview : nextEpisode?.overview}
                </p>
              )}
            </div>

            {/* Botão Assistir Agora */}
            <button
              onClick={handlePlayNext}
              className="w-full py-2 px-3 bg-white hover:bg-neutral-200 text-black font-extrabold text-xs rounded-xl flex items-center justify-center gap-1.5 transition-all active:scale-95 shadow-md shadow-white/10 cursor-pointer hover:shadow-orange-500/20 mt-1"
            >
              <span>{isMovieContinuation ? "Assistir Próximo Filme" : "Assistir Agora"}</span>
              <Play className="w-3 h-3 fill-black" />
            </button>
          </div>
        </div>

        {/* Linha de Destaque Laranja/Âmbar */}
        <div className="h-0.5 w-full bg-gradient-to-r from-orange-500 via-amber-500 to-orange-600 shadow-[0_0_10px_rgba(249,115,22,0.5)]" />
      </div>
    </div>
  )}
    </>
  );
};
