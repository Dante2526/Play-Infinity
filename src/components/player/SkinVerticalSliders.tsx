import React from "react";
import {
  Sun,
  Volume2,
  VolumeX,
  Volume1,
} from "lucide-react";
import type { NetflixPlayerStatus } from "../NetflixPlayerSkin";
import type { useVerticalSlider } from "../../hooks/useVerticalSlider";
import type { usePlayerGestures } from "../../hooks/usePlayerGestures";

// Controles verticais de brilho (esquerda) e som (direita) em tela cheia.
// Mouse (PC) e toque (celular) arrastam igual: sem gate de touch —
// PC sem tela touch ficava sem brilho/volume em qualquer servidor.
// Externo sem controle real segue escondido (isEffectiveExternal).
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface SkinVerticalSlidersProps {
  isFullscreen: boolean;
  isEffectiveExternal: boolean;
  controlsVisible: boolean;
  isLocked: boolean;
  brightness: number;
  isDraggingBrightness: boolean;
  isDraggingVolume: boolean;
  brightnessBarRef: React.RefObject<HTMLDivElement | null>;
  brightnessTrackRef: React.RefObject<HTMLDivElement | null>;
  volumeBarRef: React.RefObject<HTMLDivElement | null>;
  volumeTrackRef: React.RefObject<HTMLDivElement | null>;
  handleBrightnessMouseDown: ReturnType<typeof useVerticalSlider>['handleMouseDown'];
  handleBrightnessTouchStart: ReturnType<typeof useVerticalSlider>['handleTouchStart'];
  handleVolumeMouseDown: ReturnType<typeof useVerticalSlider>['handleMouseDown'];
  handleVolumeTouchStart: ReturnType<typeof useVerticalSlider>['handleTouchStart'];
  updateBrightnessFromPoint: ReturnType<typeof useVerticalSlider>['updateFromPoint'];
  updateVolumeFromPoint: ReturnType<typeof useVerticalSlider>['updateFromPoint'];
  touchHud: ReturnType<typeof usePlayerGestures>['touchHud'];
  playerStatus: NetflixPlayerStatus;
  setPlayerStatus: React.Dispatch<React.SetStateAction<NetflixPlayerStatus>>;
  sendCommand: (command: Record<string, any>) => void;
  autoplayMutedBanner?: boolean;
  setAutoplayMutedBanner?: (v: boolean) => void;
}

export const SkinVerticalSliders = React.memo(function SkinVerticalSliders({
  isFullscreen,
  isEffectiveExternal,
  controlsVisible,
  isLocked,
  brightness,
  isDraggingBrightness,
  isDraggingVolume,
  brightnessBarRef,
  brightnessTrackRef,
  volumeBarRef,
  volumeTrackRef,
  handleBrightnessMouseDown,
  handleBrightnessTouchStart,
  handleVolumeMouseDown,
  handleVolumeTouchStart,
  updateBrightnessFromPoint,
  updateVolumeFromPoint,
  touchHud,
  playerStatus,
  setPlayerStatus,
  sendCommand,
  autoplayMutedBanner = false,
  setAutoplayMutedBanner,
}: SkinVerticalSlidersProps) {
  // Unico controle/feedback de brilho e volume: sem HUD central duplicado.
  // Gesto vertical (touchHud) revela os proprios sliders mesmo com os
  // demais componentes ocultos; nesse caso sem capturar o toque em curso.
  const slidersVisible = (controlsVisible || Boolean(touchHud)) && !isLocked;
  const sliderVisibilityClass = (hiddenShift: string) =>
    slidersVisible
      ? `opacity-100 translate-x-0 ${controlsVisible ? "pointer-events-auto" : "pointer-events-none"}`
      : `opacity-0 ${hiddenShift} pointer-events-none`;
  return (
    <>
  {/* ========================================================
      2. CONTROLE VERTICAL DE BRILHO DA NETFLIX (SOL À ESQUERDA)
      Exibido apenas quando estiver em TELA CHEIA (isFullscreen)
      ======================================================== */}
  {isFullscreen && !isEffectiveExternal && (
    <div
      ref={brightnessBarRef}
      onMouseDown={handleBrightnessMouseDown}
      onTouchStart={handleBrightnessTouchStart}
      onTouchMove={(e) => {
        if (e.touches[0]) {
          if (e.cancelable) e.preventDefault();
          updateBrightnessFromPoint(e.touches[0].clientX, e.touches[0].clientY);
        }
      }}
      role="slider"
      aria-label="Brilho"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100)}
      aria-valuetext={`${Math.round(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100)}%`}
      className={`flex absolute left-[max(0.75rem,env(safe-area-inset-left))] sm:left-6 md:left-8 top-[44%] -translate-y-1/2 z-30 flex-col items-center gap-2.5 p-2 rounded-2xl transition-[opacity,transform] duration-300 touch-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black w-12 sm:w-14 select-none ${sliderVisibilityClass("-translate-x-4")}`}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Indicador Numérico de Porcentagem */}
      <div
        className={`w-10 sm:w-11 h-5 sm:h-6 flex items-center justify-center rounded-full bg-black/85 border text-white font-mono font-bold text-[10px] sm:text-xs shadow-xl transition-colors duration-150 select-none tabular-nums shrink-0 ${
          isDraggingBrightness ? "opacity-100 border-white/60 bg-black/95 text-white" : "opacity-85 border-white/25 text-white/90"
        }`}
      >
        {Math.round(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100)}%
      </div>

      <span className="h-11 w-11 flex items-center justify-center shrink-0" aria-hidden="true"><Sun className="w-4 h-4 sm:w-5 sm:h-5 text-white drop-shadow stroke-[2] select-none" /></span>

      {/* Barra Vertical de Brilho da Netflix em Branco Sólido */}
      <div
        ref={brightnessTrackRef}
        className="relative w-3 sm:w-3.5 h-32 sm:h-40 landscape:h-20 landscape:sm:h-24 bg-black/80 border border-white/25 rounded-full overflow-hidden flex flex-col justify-end group/slider shadow-2xl shrink-0"
        title={`Brilho: ${Math.round(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100)}%`}
      >
        <div
          className={`w-full bg-white rounded-full shadow-md ${
            isDraggingBrightness || touchHud?.type === "brightness" ? "transition-none" : "transition-all duration-75"
          }`}
          style={{
            height: `${(Math.max(0, Math.min(1, (brightness - 0.2) / 1.0)) * 100).toFixed(1)}%`,
          }}
        />
      </div>
    </div>
  )}

  {/* ========================================================
      2.1 CONTROLE VERTICAL DE SOM DA NETFLIX (LADO OPOSTO - DIREITA)
      Exibido apenas quando estiver em TELA CHEIA (isFullscreen), idêntico ao Brilho
      ======================================================== */}
  {isFullscreen && !isEffectiveExternal && (
    <div
      ref={volumeBarRef}
      onMouseDown={handleVolumeMouseDown}
      onTouchStart={handleVolumeTouchStart}
      onTouchMove={(e) => {
        if (e.touches[0]) {
          if (e.cancelable) e.preventDefault();
          updateVolumeFromPoint(e.touches[0].clientX, e.touches[0].clientY);
        }
      }}
      role="slider"
      aria-label="Volume"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={playerStatus.muted ? 0 : Math.round(playerStatus.volume * 100)}
      aria-valuetext={playerStatus.muted ? "Mudo" : `${Math.round(playerStatus.volume * 100)}%`}
      className={`flex absolute right-[max(0.75rem,env(safe-area-inset-right))] sm:right-6 md:right-8 top-[44%] -translate-y-1/2 z-30 flex-col items-center gap-2.5 p-2 rounded-2xl transition-[opacity,transform] duration-300 touch-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black w-12 sm:w-14 select-none ${sliderVisibilityClass("translate-x-4")}`}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Indicador Numérico de Porcentagem */}
      <div
        className={`w-10 sm:w-11 h-5 sm:h-6 flex items-center justify-center rounded-full bg-black/85 border text-white font-mono font-bold text-[10px] sm:text-xs shadow-xl transition-colors duration-150 select-none tabular-nums shrink-0 ${
          isDraggingVolume ? "opacity-100 border-white/60 bg-black/95 text-white" : "opacity-85 border-white/25 text-white/90"
        }`}
      >
        {playerStatus.muted ? 0 : Math.round(playerStatus.volume * 100)}%
      </div>

      {/* Ícone de Som com Toggle Rápido de Mudo */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          // Banner de autoplay mudo é mudo real mesmo se muted local ainda
          // não sincronizou: toggle desmuta e limpa o banner (item 5).
          const newMuted = !(playerStatus.muted || autoplayMutedBanner);
          sendCommand({ type: "SET_MUTED", muted: newMuted });
          if (!newMuted) setAutoplayMutedBanner?.(false);
          setPlayerStatus((p) => ({ ...p, muted: newMuted }));
        }}
        aria-label={playerStatus.muted ? "Desmutar áudio" : "Mutar áudio"}
        aria-pressed={playerStatus.muted}
        className="h-11 w-11 shrink-0 flex items-center justify-center text-white hover:scale-110 active:scale-95 transition-transform cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black p-0.5"
        title={playerStatus.muted ? "Desmutar áudio" : "Mutar áudio"}
      >
        {playerStatus.muted || playerStatus.volume === 0 ? (
          <VolumeX className="w-4 h-4 sm:w-5 sm:h-5 text-red-400 drop-shadow stroke-[2] select-none shrink-0" />
        ) : playerStatus.volume < 0.5 ? (
          <Volume1 className="w-4 h-4 sm:w-5 sm:h-5 text-white drop-shadow stroke-[2] select-none shrink-0" />
        ) : (
          <Volume2 className="w-4 h-4 sm:w-5 sm:h-5 text-white drop-shadow stroke-[2] select-none shrink-0" />
        )}
      </button>

      {/* Barra Vertical de Som da Netflix em Branco Sólido */}
      <div
        ref={volumeTrackRef}
        className="relative w-3 sm:w-3.5 h-32 sm:h-40 landscape:h-20 landscape:sm:h-24 bg-black/80 border border-white/25 rounded-full overflow-hidden flex flex-col justify-end group/slider shadow-2xl shrink-0"
        title={`Volume: ${playerStatus.muted ? 0 : Math.round(playerStatus.volume * 100)}%`}
      >
        <div
          className={`w-full bg-white rounded-full shadow-md ${
            isDraggingVolume || touchHud?.type === "volume" ? "transition-none" : "transition-all duration-75"
          }`}
          style={{
            height: `${(playerStatus.muted ? 0 : Math.min(100, Math.max(0, playerStatus.volume * 100))).toFixed(1)}%`,
          }}
        />
      </div>
    </div>
  )}
    </>
  );
});
