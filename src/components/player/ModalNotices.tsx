import { memo } from "react";
import { FastForward, SkipForward, RotateCcw } from "lucide-react";

// Notificações flutuantes do VideoPlayerModal: avanço automático de
// episódio e abertura pulada (com desfazer). Extraídas na Fase 3 da
// refatoração (JSX presentacional, sem mudança de comportamento/visual).

interface ModalNoticesProps {
  autoNextNotice: { nextEp: number } | null;
  skipNotice: string | null;
  lastSkippedSeconds: number | null;
  isMiniPlayer: boolean;
  isNativePiP: boolean;
  handleUndoSkip: () => void;
}

export const ModalNotices = memo(function ModalNotices({
  autoNextNotice,
  skipNotice,
  lastSkippedSeconds,
  isMiniPlayer,
  isNativePiP,
  handleUndoSkip,
}: ModalNoticesProps) {
  return (
    <>
      {/* Notificação Flutuante de Avanço Automático */}
      {autoNextNotice && !isMiniPlayer && !isNativePiP && (
        <div role="status" aria-live="polite" className="absolute top-[max(1.5rem,env(safe-area-inset-top))] left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 bg-gradient-to-r from-orange-600 to-amber-600 text-white text-xs sm:text-sm font-bold rounded-full shadow-2xl flex items-center gap-2.5 animate-in fade-in slide-in-from-top-4 duration-300 border border-white/25 pointer-events-none motion-reduce:animate-none">
          <FastForward className="w-4 h-4 animate-pulse motion-reduce:animate-none text-white" />
          <span>Episódio concluído! Reproduzindo Episódio {autoNextNotice.nextEp}...</span>
        </div>
      )}

      {/* Notificação Flutuante de Abertura Pulada */}
      {skipNotice && !isMiniPlayer && !isNativePiP && (
        <div role="status" aria-live="polite" className="absolute top-[max(4rem,calc(env(safe-area-inset-top)+2.5rem))] left-1/2 -translate-x-1/2 z-50 px-5 py-2.5 bg-gradient-to-r from-orange-600 to-amber-600 text-white text-xs sm:text-sm font-bold rounded-full shadow-2xl flex items-center gap-3 animate-in fade-in slide-in-from-top-4 duration-300 border border-white/25 motion-reduce:animate-none">
          <div className="flex items-center gap-2">
            <SkipForward className="w-4 h-4 fill-current text-white" />
            <span>{skipNotice}</span>
          </div>
          {lastSkippedSeconds && (
            <button
              onClick={handleUndoSkip}
              aria-label="Desfazer abertura pulada e retroceder o vídeo"
              className="flex items-center gap-1 min-h-[44px] px-3 py-1 rounded-full bg-black/40 hover:bg-black/60 text-orange-200 text-xs font-semibold border border-white/20 transition-all active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black ml-1"
              title="Desfazer e retroceder vídeo"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Desfazer</span>
            </button>
          )}
        </div>
      )}
    </>
  );
});
