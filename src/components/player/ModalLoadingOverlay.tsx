import { memo, useEffect, useState } from "react";
import { X, Loader2, Play } from "lucide-react";
import {
  shouldShowTransitionSpinner,
  transitionStageLabel,
} from "../../services/nextEpisodeTransition";
import { loadingStageLabel } from "../../utils/playerPrefs";
import { CoverBackdrop } from "./CoverBackdrop";
import type { CoverImageCandidate } from "./coverBackdropHelpers";

// Overlay anti-flash/carregamento contínuo do VideoPlayerModal: cobre a
// abertura e a transição inteiras até a mídia estar realmente pronta.
// Extraído na Fase 3 da refatoração; a condição de exibição (que lê refs
// de confirmação no render) continua calculada no modal e entra como a
// prop `show`.
//
// Nunca tela preta nem spinner nu: still/backdrop/poster do conteúdo
// (cadeia de fallback no CoverBackdrop) + texto de estágio sobre a
// imagem, spinner só após o limiar de ~600ms. SEM failsafe de tempo: em
// conexão lenta a imagem segura até a reprodução ser confirmada (show
// vira false), o erro final assumir (tela de erro sobre a mesma imagem)
// ou o usuário fechar — o watchdog/fallback do modal continua agindo
// por baixo sem derrubar a cobertura. O botão de fechar (voltar) fica
// sempre acessível acima da cobertura.

interface ModalLoadingOverlayProps {
  show: boolean;
  isSeries: boolean;
  episode: number;
  title: string;
  handleCloseModal: () => void;
  /** Cadeia still/backdrop/poster do conteúdo que está carregando. */
  imageUrls?: readonly CoverImageCandidate[];
  /** Ex.: "A seguir: S1E2 — Título" na troca de episódio. */
  transitionLabel?: string;
  /** Startup ainda verificando quais servidores têm o conteúdo. */
  verifyingServers?: boolean;
  /** Autoplay bloqueado: fonte pronta aguardando gesto do usuário. */
  awaitingGesture?: boolean;
  /** Gesto sobre a capa: retoma a mesma fonte, sem recarregar. */
  onGesturePlay?: () => void;
}

export const ModalLoadingOverlay = memo(function ModalLoadingOverlay({
  show,
  isSeries,
  episode,
  title,
  handleCloseModal,
  imageUrls,
  transitionLabel,
  verifyingServers = false,
  awaitingGesture = false,
  onGesturePlay,
}: ModalLoadingOverlayProps) {
  const [elapsedMs, setElapsedMs] = useState(0);

  // Relógio da espera total: nasce quando a cobertura aparece e só zera
  // quando ela some. Troca de servidor/episódio no meio da espera NÃO
  // reinicia (era o que fazia o estágio voltar p/ "Conectando…" sobre a
  // tela preta depois que a cobertura antiga expirava). Alimenta o
  // limiar do spinner e o texto de estágio.
  useEffect(() => {
    if (!show) {
      setElapsedMs(0);
      return;
    }
    const startedAt = Date.now();
    setElapsedMs(0);
    const id = setInterval(() => setElapsedMs(Date.now() - startedAt), 200);
    return () => clearInterval(id);
  }, [show]);

  if (!show) return null;

  // Aguardando gesto não é carregamento: sem spinner, botão de play.
  const showSpinner = !awaitingGesture && shouldShowTransitionSpinner(elapsedMs, true);
  const stageLabel = transitionLabel
    ? transitionStageLabel(elapsedMs)
    : loadingStageLabel(elapsedMs, { verifyingServers });

  return (
    <div
      data-transition-cover={transitionLabel ? "true" : undefined}
      data-loading-cover="true"
      role="status"
      aria-live="polite"
      aria-label={transitionLabel || (isSeries ? `Carregando episódio ${episode}` : `Carregando ${title || "vídeo"}`)}
      className="absolute inset-0 bg-neutral-950 z-50 flex flex-col items-center justify-center gap-3.5 select-none overflow-hidden animate-in fade-in duration-200"
      style={{ transition: "opacity 0.3s ease" }}
    >
      <CoverBackdrop imageUrls={imageUrls} />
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
          <Loader2 aria-hidden="true" className="w-9 h-9 text-orange-500 animate-spin motion-reduce:animate-[spin_2.5s_linear_infinite] drop-shadow-md" />
        ) : null}
        {awaitingGesture ? (
          <>
            <button
              type="button"
              autoFocus
              onClick={onGesturePlay}
              aria-label="Reproduzir"
              className="flex h-20 w-20 items-center justify-center rounded-full bg-white/95 text-black shadow-2xl transition-transform cursor-pointer hover:scale-105 active:scale-95 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-orange-400"
            >
              <Play aria-hidden="true" className="ml-1 h-10 w-10 fill-current" />
            </button>
            <p className="text-sm font-semibold text-white tracking-wide drop-shadow">
              Toque para reproduzir
            </p>
          </>
        ) : (
          <>
            <p className="text-sm font-semibold text-white tracking-wide drop-shadow">
              {transitionLabel
                ? stageLabel
                : isSeries
                  ? `Carregando Episódio ${episode}...`
                  : `Carregando ${title || "Vídeo"}...`}
            </p>
            {!transitionLabel ? (
              <p className="text-xs font-medium text-neutral-200 drop-shadow">{stageLabel}</p>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
});
