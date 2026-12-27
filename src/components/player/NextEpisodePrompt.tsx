import React from "react";
import {
  Play,
  X,
} from "lucide-react";
import type { NetflixPlayerSkinProps } from "../NetflixPlayerSkin";
import type { NextEpisodeResult } from "../../utils/playerIntegration";
import { NextEpisodeCountdown } from "./NextEpisodeCountdown";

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
  /** Opcional: countdown de autoplay (segundos). Ausente/0 = sem
   *  countdown, comportamento atual. Ao zerar chama
   *  onCountdownComplete (padrão: handlePlayNext). */
  countdownSeconds?: number;
  onCountdownComplete?: () => void;
  onCountdownCancel?: () => void;
  countdownPaused?: boolean;
}

export const NextEpisodePrompt = React.memo(function NextEpisodePrompt({
  showNextEpisodePrompt,
  isSeries,
  isMovieContinuation,
  nextEpisode,
  nextMovieInfo,
  backdropUrl,
  posterUrl,
  handleDismissNextPrompt,
  handlePlayNext,
  countdownSeconds,
  onCountdownComplete,
  onCountdownCancel,
  countdownPaused,
}: NextEpisodePromptProps) {
  return (
    <>
  {/* ========================================================
      CARD FLUTUANTE: PRÓXIMO EPISÓDIO OU PRÓXIMO FILME DA SAGA
      ======================================================== */}
  {/* Posição (pedido do Near 2026-12-27): PC acima da timeline
      (bottom-28, controles terminam ~92px) sem subir até o slider de
      volume (centrado em 44% da altura) e card menor (360px).
      Mobile desce (antes flutuava alto com safe-area grande) e em
      tela baixa/paisagem encolhe e recua da coluna do volume. */}
  {showNextEpisodePrompt && ((isSeries && nextEpisode) || (isMovieContinuation && nextMovieInfo)) && (
    <div
      role="region"
      aria-label={isMovieContinuation ? "Próximo filme da saga" : "Próximo episódio"}
      onClick={(e) => e.stopPropagation()}
      className={`absolute bottom-[max(4.25rem,calc(var(--pi-safe-bottom,0px)+3rem))] sm:bottom-28 [@media(max-height:500px)]:bottom-[max(4.25rem,calc(var(--pi-safe-bottom,0px)+3rem))] left-3 right-3 sm:left-auto sm:right-[max(1.5rem,env(safe-area-inset-right))] [@media(max-height:500px)]:right-20 sm:w-[360px] [@media(max-height:500px)]:w-[min(340px,calc(100vw-6.5rem))] z-40 pointer-events-auto pi-site-drawer-in`}
    >
      <div className="bg-neutral-950 border border-white/15 rounded-2xl shadow-[0_15px_50px_rgba(0,0,0,0.9)] overflow-hidden">
        {/* Cabeçalho do Card */}
        <div className="px-3.5 pt-2 pb-1.5 flex items-center justify-between border-b border-white/5">
          <div className="flex items-center gap-2">
            <span className="relative flex h-2.5 w-2.5">
              <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-full w-full rounded-full bg-orange-400 opacity-75"></span>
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
            aria-label="Assistir aos créditos e fechar sugestão"
            className="min-w-[44px] min-h-[44px] rounded-full bg-white/5 hover:bg-white/15 flex items-center justify-center text-neutral-400 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black text-xs"
            title="Assistir aos créditos"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Corpo do Card */}
        <div className="p-3 flex gap-3 items-center">
          {/* Thumbnail 16:9 */}
          <button
            type="button"
            onClick={handlePlayNext}
            aria-label={isMovieContinuation ? `Assistir próximo filme: ${nextMovieInfo?.title || ""}` : `Assistir episódio ${nextEpisode?.episode_number}${nextEpisode?.name ? `: ${nextEpisode.name}` : ""}`}
            className="relative w-20 sm:w-24 min-h-[44px] aspect-video rounded-xl overflow-hidden bg-neutral-800 shrink-0 border border-white/10 group cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
          >
            <img
              src={
                isMovieContinuation && nextMovieInfo
                  ? (nextMovieInfo.backdrop_path ? `https://image.tmdb.org/t/p/w300${nextMovieInfo.backdrop_path}` : (nextMovieInfo.poster_path ? `https://image.tmdb.org/t/p/w300${nextMovieInfo.poster_path}` : (backdropUrl || posterUrl || '')))
                  : (nextEpisode?.still_path ? `https://image.tmdb.org/t/p/w300${nextEpisode.still_path}` : (backdropUrl || posterUrl || ''))
              }
              alt=""
              aria-hidden="true"
              className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300 motion-reduce:transition-none motion-reduce:group-hover:scale-100"
              loading="lazy"
              decoding="async"
            />
            <div className="absolute inset-0 bg-black/30 group-hover:bg-black/10 transition-colors flex items-center justify-center">
              <div className="w-7 h-7 rounded-full bg-orange-500 text-white flex items-center justify-center shadow-lg shadow-orange-500/40 text-xs pl-0.5">
                <Play className="w-3.5 h-3.5 fill-white" />
              </div>
            </div>
          </button>

          {/* Informações e Ação */}
          <div className="flex-1 min-w-0 flex flex-col justify-between space-y-1">
            <button type="button" onClick={handlePlayNext} aria-label={isMovieContinuation ? "Assistir próximo filme" : "Assistir próximo episódio"} className="text-left min-h-[44px] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black group">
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
              <h4 className="text-xs sm:text-[13px] font-bold text-white group-hover:text-orange-200 truncate leading-tight mt-0.5 transition-colors">
                {isMovieContinuation ? nextMovieInfo?.title : (nextEpisode?.name || `Episódio ${nextEpisode?.episode_number}`)}
              </h4>
              {(isMovieContinuation ? nextMovieInfo?.overview : nextEpisode?.overview) && (
                <p className="text-[11px] text-neutral-400 line-clamp-1 leading-relaxed mt-0.5">
                  {isMovieContinuation ? nextMovieInfo?.overview : nextEpisode?.overview}
                </p>
              )}
            </button>

            {/* Botão Assistir Agora */}
            <button
              onClick={handlePlayNext}
              className="w-full min-h-[40px] py-1.5 px-3 bg-white hover:bg-neutral-200 text-black font-extrabold text-xs rounded-xl flex items-center justify-center gap-1.5 transition-all active:scale-95 shadow-md shadow-white/10 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black hover:shadow-orange-500/20 mt-1"
            >
              <span>{isMovieContinuation ? "Assistir Próximo Filme" : "Assistir Agora"}</span>
              <Play className="w-3 h-3 fill-black" />
            </button>
          </div>
        </div>

        {countdownSeconds && countdownSeconds > 0 ? (
          <div className="px-3 pb-2.5">
            <NextEpisodeCountdown
              // Identidade do alvo na key: episódio/filme novo com o
              // mesmo total (ex.: 10s de novo) remonta a conta do zero
              // — sem key, cancelled/done/restante da conta velha
              // vazavam pra nova (reset por total não enxerga isso).
              key={isMovieContinuation
                ? `movie:${nextMovieInfo?.id ?? nextMovieInfo?.title ?? ""}`
                : `ep:${nextEpisode?.seasonNumber ?? ""}:${nextEpisode?.episode_number ?? ""}`}
              durationSeconds={countdownSeconds}
              paused={countdownPaused}
              onComplete={onCountdownComplete ?? handlePlayNext}
              onCancel={onCountdownCancel}
              label={isMovieContinuation ? "Próximo filme em" : "Próximo episódio em"}
            />
          </div>
        ) : null}

        {/* Linha de Destaque Laranja/Âmbar */}
        <div className="h-0.5 w-full bg-gradient-to-r from-orange-500 via-amber-500 to-orange-600 shadow-[0_0_10px_rgba(249,115,22,0.5)]" />
      </div>
    </div>
  )}
    </>
  );
});
