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

export function ModalLoadingOverlay({
  show,
  isSeries,
  episode,
  title,
  handleCloseModal,
}: ModalLoadingOverlayProps) {
  if (!show) return null;
  return (
    <div
      className="absolute inset-0 bg-black z-50 flex flex-col items-center justify-center gap-3.5 select-none"
      style={{ transition: "opacity 0.3s ease" }}
    >
      <button
        onClick={handleCloseModal}
        className="absolute top-4 right-4 p-2 text-neutral-400 hover:text-white rounded-full bg-white/10 hover:bg-white/20 transition-colors cursor-pointer pointer-events-auto"
        title="Fechar"
      >
        <X className="w-5 h-5" />
      </button>
      <Loader2 className="w-9 h-9 text-orange-500 animate-spin" />
      <p className="text-sm font-semibold text-white tracking-wide">
        {isSeries ? `Carregando Episódio ${episode}...` : `Carregando ${title || "Vídeo"}...`}
      </p>
    </div>
  );
}
