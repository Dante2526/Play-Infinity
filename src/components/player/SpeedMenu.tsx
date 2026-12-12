import React from "react";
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
  playerStatus: NetflixPlayerStatus;
  handlePlaybackRate: (rate: number) => void;
}

export const SpeedMenu: React.FC<SpeedMenuProps> = ({
  showSpeedMenu,
  setShowSpeedMenu,
  playerStatus,
  handlePlaybackRate,
}) => {
  return (
    <>
  {/* ========================================================
      MODAL: VELOCIDADE DE REPRODUÇÃO (ESTÉTICA OFICIAL NETFLIX)
      ======================================================== */}
  {showSpeedMenu && (
    <div
      onClick={(e) => {
        e.stopPropagation();
        setShowSpeedMenu(false);
      }}
      className="absolute inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-200 pointer-events-auto"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm sm:max-w-md bg-[#161616]/95 border border-neutral-800 rounded-2xl p-5 sm:p-6 shadow-2xl text-white space-y-5 animate-in zoom-in-95 duration-200"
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
            onClick={() => setShowSpeedMenu(false)}
            className="p-1.5 rounded-full hover:bg-neutral-800 text-neutral-400 hover:text-white transition-colors cursor-pointer"
            title="Fechar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Seletor de Velocidade Estilo Régua Netflix */}
        <div className="space-y-4">
          <div className="grid grid-cols-5 gap-2">
            {[0.5, 0.75, 1, 1.25, 1.5].map((rate) => {
              const isSelected = playerStatus.playbackRate === rate;
              return (
                <button
                  key={rate}
                  onClick={() => handlePlaybackRate(rate)}
                  className={`flex flex-col items-center justify-center py-3 px-1 rounded-xl transition-all cursor-pointer border ${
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
          <div className="px-3.5 py-2.5 rounded-xl bg-neutral-900/90 border border-neutral-800 flex items-center justify-between text-xs">
            <span className="text-neutral-400 font-medium">Velocidade Selecionada:</span>
            <span className="font-bold text-white flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
              {playerStatus.playbackRate === 1 ? "1x (Velocidade Normal)" : `${playerStatus.playbackRate}x (${playerStatus.playbackRate < 1 ? "Câmera Lenta" : "Aceleração"})`}
            </span>
          </div>
        </div>

        {/* Botão de Fechar / Aplicar */}
        <button
          onClick={() => setShowSpeedMenu(false)}
          className="w-full py-2.5 bg-neutral-800 hover:bg-neutral-700 text-white text-xs sm:text-sm font-semibold rounded-xl transition-colors cursor-pointer"
        >
          Concluir
        </button>
      </div>
    </div>
  )}
    </>
  );
};
