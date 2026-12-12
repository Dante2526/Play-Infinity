import { memo } from "react";
import { X, Loader2 } from "lucide-react";

// Overlay anti-flash/carregamento contínuo do VideoPlayerModal: cobre a
// transição inteira até a mídia estar realmente pronta. Extraído na Fase 3
// da refatoração (JSX presentacional, sem mudança de comportamento/visual).
// A condição de exibição (que lê refs de confirmação no render) continua
// calculada no modal e entra como a prop `show`, idêntica à original.

interface ModalLoadingOverlayProps {
  show: boolean;
  isSeries: boolean;
  episode: number;
  title: string;
  handleCloseModal: () => void;
}

export const ModalLoadingOverlay = memo(function ModalLoadingOverlay({
  show,
  isSeries,
  episode,
  title,
  handleCloseModal,
}: ModalLoadingOverlayProps) {
  if (!show) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={isSeries ? `Carregando episódio ${episode}` : `Carregando ${title || "vídeo"}`}
      className="absolute inset-0 bg-black z-50 flex flex-col items-center justify-center gap-3.5 select-none"
      style={{ transition: "opacity 0.3s ease" }}
    >
      <button
        onClick={handleCloseModal}
        className="absolute top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] min-h-[44px] min-w-[44px] flex items-center justify-center p-2 text-neutral-400 hover:text-white rounded-full bg-white/10 hover:bg-white/20 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black pointer-events-auto"
        title="Fechar"
        aria-label="Fechar reprodutor"
      >
        <X className="w-5 h-5" />
      </button>
      <Loader2 aria-hidden="true" className="w-9 h-9 text-orange-500 animate-spin motion-reduce:animate-[spin_2.5s_linear_infinite]" />
      <p className="text-sm font-semibold text-white tracking-wide">
        {isSeries ? `Carregando Episódio ${episode}...` : `Carregando ${title || "Vídeo"}...`}
      </p>
    </div>
  );
});
