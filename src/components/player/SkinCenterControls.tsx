import React from "react";
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Loader2,
} from "lucide-react";
import type { NetflixPlayerStatus } from "../NetflixPlayerSkin";
import type { ResumeIntentReason } from "./resumeCover";

// Controles centrais (retroceder/play/avançar) + indicador discreto de
// buffering. Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração).
// Presentacional: estado e lógica (playerStatus/sendCommand/handleMessage)
// continuam na skin.
//
// Seek (pular abertura, ±10s, scrubber) NUNCA pinta spinner grande nem
// substitui o botão central: a transição de seek é estado interno da
// skin, e buffering real além do limiar (showMediaLoading, já com delay
// na skin) mostra só uma pílula pequena no canto. Cobertura leve de
// seek com buffering prolongado é do SkinResumeCover (coverKind="seek").

interface SkinCenterControlsProps {
  controlsVisible: boolean;
  /** Buffering real além do limiar (delay aplicado na skin): indicador
   * discreto no canto, nunca spinner central gigante. */
  showMediaLoading: boolean;
  isLocked: boolean;
  isEffectiveExternal: boolean;
  isMiniPlayer: boolean;
  playerStatus: NetflixPlayerStatus;
  handleSeekRelative: (seconds: number) => void;
  handleTogglePlay: () => void;
  /** Retomada após pausa longa em curso: a cobertura (SkinResumeCover) é
   * quem mostra spinner/estágio; aqui o botão mantém o ícone otimista
   * (Pause, tocável p/ cancelar) em vez de piscar para spinner. */
  isResuming?: boolean;
  /** Pré-aquecimento ao hover/toque/foco no play durante a pausa. */
  onResumeIntent?: (reason: ResumeIntentReason) => void;
}

export const SkinCenterControls = React.memo(function SkinCenterControls({
  controlsVisible,
  showMediaLoading,
  isLocked,
  isEffectiveExternal,
  isMiniPlayer,
  playerStatus,
  handleSeekRelative,
  handleTogglePlay,
  isResuming = false,
  onResumeIntent,
}: SkinCenterControlsProps) {
  return (
    <>
  {/* ========================================================
      3. CONTROLES CENTRAIS (RETROCEDER 10s, PLAY/PAUSE, AVANÇAR 10s)
      Espaçamento responsivo e confortável
      ======================================================== */}
  {/* Indicador discreto de buffering (só após o limiar, aplicado na
      skin): pílula pequena no canto inferior, sem cobrir a tela nem o
      centro. Seek rápido não mostra nada; seek com buffering longo tem
      a cobertura leve própria (SkinResumeCover coverKind="seek"). */}
  {!isResuming && showMediaLoading && !isLocked && !isMiniPlayer && (
    <div role="status" aria-label="Carregando"
      className="absolute bottom-20 sm:bottom-24 left-4 sm:left-6 z-25 pointer-events-none transition-opacity duration-200">
      <div className="flex items-center gap-2 px-3 py-2 rounded-full bg-black/80 shadow-2xl border border-white/10">
        <Loader2 aria-hidden="true" className="w-4 h-4 text-[#E50914] animate-spin motion-reduce:animate-[spin_2.5s_linear_infinite]" />
        <span className="text-[11px] font-semibold text-white/90">Carregando…</span>
      </div>
    </div>
  )}

  {!isEffectiveExternal && (
    <div
      className={`absolute inset-0 flex items-center justify-center gap-5 xs:gap-8 sm:gap-16 md:gap-24 z-20 pointer-events-none transition-all duration-300 ${
        controlsVisible && !isLocked
          ? "opacity-100 scale-100"
          : "opacity-0 scale-95 pointer-events-none"
      }`}
    >
      {/* Retroceder 10 Segundos (oculto no modo mini-player) */}
      {!isMiniPlayer && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            handleSeekRelative(-10);
          }}
          className={`relative min-h-[44px] min-w-[44px] p-2 sm:p-3 text-white/90 hover:text-white hover:scale-110 active:scale-95 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black group ${
            controlsVisible && !isLocked && !isEffectiveExternal ? "pointer-events-auto" : "pointer-events-none"
          }`}
          title="Voltar 10s"
          aria-label="Voltar 10 segundos"
        >
          <RotateCcw className="w-8 h-8 sm:w-11 sm:h-11 md:w-13 md:h-13 stroke-[1.6]" />
          <span className="absolute inset-0 flex items-center justify-center text-[9px] sm:text-[11px] md:text-xs font-black pt-0.5 sm:pt-1 pointer-events-none">
            10
          </span>
        </button>
      )}

      {/* Play / Pause Central (nunca vira spinner: seek/buffering têm
          indicador discreto próprio, sem trocar o botão) */}
      <button
        onClick={(e) => {
          e.stopPropagation();
          handleTogglePlay();
        }}
        onMouseEnter={playerStatus.paused ? () => onResumeIntent?.("hover") : undefined}
        onTouchStart={playerStatus.paused ? () => onResumeIntent?.("touch") : undefined}
        onFocus={playerStatus.paused ? () => onResumeIntent?.("focus") : undefined}
        data-tv-primary="true"
        data-tv-focusable="true"
        className={`p-2 sm:p-4 text-white hover:scale-110 active:scale-95 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black bg-transparent border-0 shadow-none rounded-full min-h-[44px] min-w-[44px] ${
          controlsVisible && !isLocked && !isEffectiveExternal ? "pointer-events-auto" : "pointer-events-none"
        }`}
        title={playerStatus.paused ? "Reproduzir" : "Pausar"}
        aria-label={playerStatus.paused ? "Reproduzir" : "Pausar"}
        aria-pressed={!playerStatus.paused}
      >
        {playerStatus.paused ? (
          <Play className={`${isMiniPlayer ? "w-10 h-10" : "w-11 h-11 sm:w-16 sm:h-16 md:w-20 md:h-20"} fill-white text-white translate-x-0.5 sm:translate-x-1 drop-shadow-[0_4px_16px_rgba(0,0,0,0.8)]`} />
        ) : (
          <Pause className={`${isMiniPlayer ? "w-10 h-10" : "w-11 h-11 sm:w-16 sm:h-16 md:w-20 md:h-20"} fill-white text-white drop-shadow-[0_4px_16px_rgba(0,0,0,0.8)]`} />
        )}
      </button>

      {/* Avançar 10 Segundos (oculto no modo mini-player) */}
      {!isMiniPlayer && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            handleSeekRelative(10);
          }}
          className={`relative min-h-[44px] min-w-[44px] p-2 sm:p-3 text-white/90 hover:text-white hover:scale-110 active:scale-95 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black group ${
            controlsVisible && !isLocked && !isEffectiveExternal ? "pointer-events-auto" : "pointer-events-none"
          }`}
          title="Avançar 10s"
          aria-label="Avançar 10 segundos"
        >
          <RotateCw className="w-8 h-8 sm:w-11 sm:h-11 md:w-13 md:h-13 stroke-[1.6]" />
          <span className="absolute inset-0 flex items-center justify-center text-[9px] sm:text-[11px] md:text-xs font-black pt-0.5 sm:pt-1 pointer-events-none">
            10
          </span>
        </button>
      )}
    </div>
  )}
    </>
  );
});
