import React, { useRef } from "react";
import { useFocusTrap } from "../../hooks/useFocusTrap";
import {
  Gauge,
  X,
} from "lucide-react";
import type { NetflixPlayerStatus } from "../NetflixPlayerSkin";

// Modal de velocidade de reprodução.
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface SpeedMenuProps {
  showSpeedMenu: boolean;
  setShowSpeedMenu: React.Dispatch<React.SetStateAction<boolean>>;
  isClosing?: boolean;
  onRequestClose?: () => void;
  playerStatus: NetflixPlayerStatus;
  handlePlaybackRate: (rate: number) => void;
  /** Pref "pular abertura/recap automaticamente" (só séries; ausente
   * esconde o toggle — filme/standalone sem a pref). */
  autoSkipIntro?: boolean;
  onAutoSkipIntroChange?: (enabled: boolean) => void;
}

export const SpeedMenu = React.memo(function SpeedMenu({
  showSpeedMenu,
  setShowSpeedMenu,
  isClosing = false,
  onRequestClose,
  playerStatus,
  handlePlaybackRate,
  autoSkipIntro,
  onAutoSkipIntroChange,
}: SpeedMenuProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeMenu = onRequestClose ?? (() => setShowSpeedMenu(false));
  useFocusTrap(dialogRef, {
    active: showSpeedMenu,
    onEscape: closeMenu,
  });
  return (
    <>
  {/* ========================================================
      MODAL: VELOCIDADE DE REPRODUÇÃO (ESTÉTICA OFICIAL NETFLIX)
      ======================================================== */}
  {showSpeedMenu && (
    <div
      onClick={(e) => {
        e.stopPropagation();
        closeMenu();
      }}
      className={`absolute inset-0 z-50 bg-black/90 flex items-center justify-center p-4 [padding-bottom:max(1rem,env(safe-area-inset-bottom))] [padding-top:max(1rem,env(safe-area-inset-top))] ${isClosing ? "pi-site-backdrop-out" : "animate-in fade-in duration-200"} pointer-events-auto motion-reduce:animate-none`}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Velocidade de reprodução"
        onClick={(e) => e.stopPropagation()}
        className={`w-full max-w-sm sm:max-w-md bg-[#161616] border border-neutral-800 rounded-2xl p-5 sm:p-6 shadow-2xl text-white space-y-5 ${isClosing ? "pi-site-modal-out" : "animate-in zoom-in-95 duration-200"} motion-reduce:animate-none`}
      >
        {/* Cabeçalho */}
        <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-white">
              <Gauge className="w-4 h-4 stroke-[2]" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white leading-tight">Velocidade de Reprodução</h3>
              <p className="text-xs text-neutral-400">Ajuste o ritmo do filme ou episódio</p>
            </div>
          </div>
          <button
            onClick={closeMenu}
            aria-label="Fechar velocidade de reprodução"
            className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 rounded-full hover:bg-neutral-800 text-neutral-400 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
            title="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Seletor de Velocidade Estilo Régua Netflix */}
        <div className="space-y-4">
          <div role="radiogroup" aria-label="Velocidade" className="grid grid-cols-5 gap-2">
            {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((rate) => {
              const isSelected = playerStatus.playbackRate === rate;
              return (
                <button
                  key={rate}
                  role="radio"
                  aria-checked={isSelected}
                  aria-label={`Velocidade ${rate}x${rate === 1 ? " (padrão)" : ""}`}
                  onClick={() => handlePlaybackRate(rate)}
                  className={`flex flex-col items-center justify-center min-h-[44px] py-3 px-1 rounded-xl transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black border ${
                    isSelected
                      ? "bg-white text-black border-white font-bold shadow-lg shadow-white/20 scale-[1.03]"
                      : "bg-white/5 hover:bg-white/10 text-neutral-300 border-white/10 hover:border-white/20"
                  }`}
                >
                  <span className="text-sm sm:text-base font-bold tabular-nums">
                    {rate}x
                  </span>
                  <span className={`text-[10px] mt-0.5 ${isSelected ? "text-neutral-700 font-semibold" : "text-neutral-500"}`}>
                    {rate === 1 ? "Padrão" : rate < 1 ? "Lento" : "Rápido"}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Status e Descrição */}
          <div aria-live="polite" className="px-3.5 py-2.5 rounded-xl bg-neutral-900 border border-neutral-800 flex items-center justify-between text-xs">
            <span className="text-neutral-400 font-medium">Velocidade Selecionada:</span>
            <span className="font-bold text-white flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
              {playerStatus.playbackRate === 1 ? "1x (Velocidade Normal)" : `${playerStatus.playbackRate}x (${playerStatus.playbackRate < 1 ? "Câmera Lenta" : "Aceleração"})`}
            </span>
          </div>
        </div>

        {/* Pref: pular abertura/recap automaticamente (desligada por
            padrão — o normal é o botão "Pular abertura" aparecer). */}
        {autoSkipIntro !== undefined && onAutoSkipIntroChange && (
          <label className="flex items-center justify-between gap-3 px-3.5 py-3 rounded-xl bg-neutral-900 border border-neutral-800 cursor-pointer min-h-[44px]">
            <span className="text-xs sm:text-sm text-neutral-200 font-medium">
              Pular abertura/recap automaticamente
              <span className="block text-[11px] text-neutral-500 font-normal mt-0.5">
                Quando houver marcador do episódio; desligado, só mostra o botão
              </span>
            </span>
            <input
              type="checkbox"
              checked={autoSkipIntro}
              onChange={(e) => onAutoSkipIntroChange(e.target.checked)}
              aria-label="Pular abertura/recap automaticamente"
              className="accent-orange-500 w-5 h-5 shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 rounded"
            />
          </label>
        )}

        {/* Botão de Fechar / Aplicar */}
        <button
          onClick={() => setShowSpeedMenu(false)}
          className="w-full min-h-[44px] py-2.5 bg-neutral-800 hover:bg-neutral-700 text-white text-xs sm:text-sm font-semibold rounded-xl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black"
        >
          Concluir
        </button>
      </div>
    </div>
  )}
    </>
  );
});
