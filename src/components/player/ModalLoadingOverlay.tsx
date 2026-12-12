import { memo, useEffect, useState } from "react";
import { X, Loader2 } from "lucide-react";
import {
  shouldShowTransitionSpinner,
  transitionCoverExpired,
  transitionStageLabel,
} from "../../services/nextEpisodeTransition";

// Overlay anti-flash/carregamento contínuo do VideoPlayerModal: cobre a
// transição inteira até a mídia estar realmente pronta. Extraído na Fase 3
// da refatoração; a condição de exibição (que lê refs de confirmação no
// render) continua calculada no modal e entra como a prop `show`.
//
// Transição de próximo episódio (padrão Netflix): nunca tela preta nem
// spinner nu — backdrop/still do episódio-alvo + "A seguir: SxEy" durante
// qualquer espera, spinner só após o limiar de ~600ms (mesmo padrão da
// cobertura de retomada) e failsafe que retira a cobertura se ela passar
// do teto, p/ nunca prender vídeo/erro/controles atrás dela. O botão de
// fechar (voltar) fica sempre acessível acima da cobertura.

interface ModalLoadingOverlayProps {
  show: boolean;
  isSeries: boolean;
  episode: number;
  title: string;
  handleCloseModal: () => void;
  /** Still/backdrop/poster do conteúdo que está carregando (nunca preto nu). */
  imageUrl?: string;
  /** Ex.: "A seguir: S1E2 — Título" na troca de episódio. */
  transitionLabel?: string;
}

export const ModalLoadingOverlay = memo(function ModalLoadingOverlay({
  show,
  isSeries,
  episode,
  title,
  handleCloseModal,
  imageUrl,
  transitionLabel,
}: ModalLoadingOverlayProps) {
  const [elapsedMs, setElapsedMs] = useState(0);
  const [imageFailed, setImageFailed] = useState(false);

  // Relógio da espera: nasce com a cobertura, morre com ela. Alimenta o
  // limiar do spinner, o texto de estágio e o failsafe.
  useEffect(() => {
    if (!show) {
      setElapsedMs(0);
      setImageFailed(false);
      return;
    }
    const startedAt = Date.now();
    setElapsedMs(0);
    const id = setInterval(() => setElapsedMs(Date.now() - startedAt), 200);
    return () => clearInterval(id);
  }, [show, transitionLabel]);

  if (!show) return null;
  // Failsafe: cobertura vencida sai da frente (watchdog/fallback do modal
  // continuam; o que estiver embaixo — vídeo, skin ou erro — aparece).
  if (transitionCoverExpired(elapsedMs)) return null;

  const showImage = Boolean(imageUrl) && !imageFailed;
  const showSpinner = shouldShowTransitionSpinner(elapsedMs, true);

  return (
    <div
      data-transition-cover={transitionLabel ? "true" : undefined}
      role="status"
      aria-live="polite"
      aria-label={transitionLabel || (isSeries ? `Carregando episódio ${episode}` : `Carregando ${title || "vídeo"}`)}
      className="absolute inset-0 bg-neutral-950 z-50 flex flex-col items-center justify-center gap-3.5 select-none overflow-hidden animate-in fade-in duration-200"
      style={{ transition: "opacity 0.3s ease" }}
    >
      {showImage ? (
        <img
          src={imageUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          onError={() => setImageFailed(true)}
          className="absolute inset-0 w-full h-full object-cover opacity-70"
        />
      ) : null}
      <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/35 to-black/55" aria-hidden="true" />
      <button
        onClick={handleCloseModal}
        className="absolute top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] min-h-[44px] min-w-[44px] flex items-center justify-center p-2 text-neutral-300 hover:text-white rounded-full bg-black/50 hover:bg-black/70 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black pointer-events-auto z-10"
        title="Fechar"
        aria-label="Fechar reprodutor"
      >
        <X className="w-5 h-5" />
      </button>
      <div className="relative z-[1] flex flex-col items-center gap-3 px-6 text-center">
        {transitionLabel ? (
          <p className="text-base sm:text-lg font-extrabold text-white tracking-wide drop-shadow-md">
            {transitionLabel}
          </p>
        ) : null}
        {showSpinner ? (
          <>
            <Loader2 aria-hidden="true" className="w-9 h-9 text-orange-500 animate-spin motion-reduce:animate-[spin_2.5s_linear_infinite] drop-shadow-md" />
            <p className="text-sm font-semibold text-white tracking-wide drop-shadow">
              {transitionLabel ? transitionStageLabel(elapsedMs) : (isSeries ? `Carregando Episódio ${episode}...` : `Carregando ${title || "Vídeo"}...`)}
            </p>
          </>
        ) : !transitionLabel ? (
          <p className="text-sm font-semibold text-white tracking-wide drop-shadow">
            {isSeries ? `Carregando Episódio ${episode}...` : `Carregando ${title || "Vídeo"}...`}
          </p>
        ) : null}
      </div>
    </div>
  );
});
