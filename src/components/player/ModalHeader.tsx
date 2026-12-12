import { memo } from "react";
import { Tv, Film, X } from "lucide-react";

// Header padrão do VideoPlayerModal (não expandido, nem mini-player).
// Extraído na Fase 3 da refatoração (JSX presentacional, sem mudança de
// comportamento/visual).

interface ModalHeaderProps {
  isExpanded: boolean;
  isMiniPlayer: boolean;
  isNativePiP: boolean;
  isSeries: boolean;
  title: string;
  season: number;
  episode: number;
  handleCloseModal: () => void;
}

export const ModalHeader = memo(function ModalHeader({
  isExpanded,
  isMiniPlayer,
  isNativePiP,
  isSeries,
  title,
  season,
  episode,
  handleCloseModal,
}: ModalHeaderProps) {
  return (
    <>
      {/* Modal Header Padrão (apenas quando não expandido em tela cheia e nem mini player) */}
      {!isExpanded && !isMiniPlayer && !isNativePiP && (
        <div className="flex items-center justify-between px-3 sm:px-5 py-2.5 sm:py-3 [padding-left:max(0.75rem,env(safe-area-inset-left))] [padding-right:max(0.75rem,env(safe-area-inset-right))] border-b border-neutral-800/80 bg-[#161616] gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-full bg-orange-600/20 text-orange-500 border border-orange-500/30 flex items-center justify-center shrink-0">
              {isSeries ? <Tv className="w-4 h-4" /> : <Film className="w-4 h-4" />}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <h2 className="text-white font-bold text-sm sm:text-base leading-tight truncate max-w-[130px] xs:max-w-[200px] sm:max-w-xs md:max-w-md">
                  {title || "Reprodutor de Vídeo"}
                </h2>
                <span className="px-1.5 py-0.5 bg-orange-600/20 text-orange-400 border border-orange-500/30 rounded text-[9px] sm:text-[10px] font-bold uppercase tracking-wider hidden xs:inline">
                  {isSeries ? `T${season}:E${episode}` : "Filme"}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {/* Botão Fechar Modal */}
            <button
              onClick={handleCloseModal}
              aria-label="Fechar reprodutor"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 sm:p-2 text-neutral-400 hover:text-white rounded-full bg-white/5 hover:bg-white/10 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
              title="Fechar (Esc)"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
});
