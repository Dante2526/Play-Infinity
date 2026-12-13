import type React from "react";
import { memo } from "react";
import { Play, Pause, Maximize2, X } from "lucide-react";

// Header arrastável do mini-player flutuante do VideoPlayerModal.
// Extraído na Fase 3 da refatoração (JSX presentacional, sem mudança de
// comportamento/visual): DOM, classes e handlers idênticos aos originais.

interface ModalMiniHeaderProps {
  isMiniPlayer: boolean;
  isNativePiP: boolean;
  isDragging: boolean;
  title: string;
  isMiniPlaybackPaused: boolean;
  handleMiniHeaderPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  handleMiniHeaderPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  handleMiniHeaderPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
  handleToggleMiniPlayer: () => void;
  handleCloseModal: () => void;
}

export const ModalMiniHeader = memo(function ModalMiniHeader({
  isMiniPlayer,
  isNativePiP,
  isDragging,
  title,
  isMiniPlaybackPaused,
  handleMiniHeaderPointerDown,
  handleMiniHeaderPointerMove,
  handleMiniHeaderPointerUp,
  handleToggleMiniPlayer,
  handleCloseModal,
}: ModalMiniHeaderProps) {
  return (
    <>
      {/* Header do Mini-Player Flutuante (Arrastável) */}
      {isMiniPlayer && !isNativePiP && (
        <div
          onPointerDown={handleMiniHeaderPointerDown}
          onPointerMove={handleMiniHeaderPointerMove}
          onPointerUp={handleMiniHeaderPointerUp}
          onPointerCancel={handleMiniHeaderPointerUp}
          className={`flex items-center justify-between px-3 py-2 bg-[#161616] border-b border-neutral-800 text-xs select-none gap-2 touch-none ${isDragging ? "cursor-grabbing bg-[#1c1c1c]" : "cursor-grab hover:bg-[#1a1a1a]"
            } transition-colors`}
        >
          <div className="flex items-center gap-2 min-w-0 pointer-events-none">
            <div className="w-5 h-5 rounded-full bg-orange-600/20 text-orange-500 flex items-center justify-center shrink-0">
              <Play className="w-2.5 h-2.5 fill-current" />
            </div>
            <span className="text-white font-medium truncate text-xs">
              {title || "Reproduzindo..."}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onPointerDown={(e) => e.stopPropagation()}
              onClick={() => {
                window.dispatchEvent(new CustomEvent("pipControlAction", { detail: { action: "toggle", source: "vod" } }));
              }}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
              title={isMiniPlaybackPaused ? "Reproduzir" : "Pausar"}
              aria-label={isMiniPlaybackPaused ? "Reproduzir" : "Pausar"}
            >
              {isMiniPlaybackPaused ? (
                <Play className="w-3.5 h-3.5 fill-current" />
              ) : (
                <Pause className="w-3.5 h-3.5 fill-current" />
              )}
            </button>
            <button
              onPointerDown={(e) => e.stopPropagation()}
              onClick={handleToggleMiniPlayer}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
              title="Restaurar em Tela Cheia"
              aria-label="Restaurar em tela cheia"
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>
            <button
              onPointerDown={(e) => e.stopPropagation()}
              onClick={handleCloseModal}
              className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 text-neutral-400 hover:text-white rounded-lg hover:bg-white/10 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
              title="Fechar Vídeo"
              aria-label="Fechar vídeo"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
});
