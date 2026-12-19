import React from "react";
import {
  X,
  Maximize2,
  MicOff,
  Sparkles,
  CheckCircle2,
} from "lucide-react";
import type { NetflixPlayerSkinProps } from "../NetflixPlayerSkin";
import type { usePlayerVoiceAssistant } from "../../hooks/usePlayerVoiceAssistant";

// Aura/feedback do assistente de voz e aviso de fullscreen nativo.
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface SkinVoiceOverlaysProps {
  voiceAwake: boolean;
  voiceFeedback: ReturnType<typeof usePlayerVoiceAssistant>['feedback'];
  isFullscreen: boolean;
  needsNativeFullscreenPrompt: boolean;
  isLocked: boolean;
  isMiniPlayer: boolean;
  onRequestNativeFullscreen: NetflixPlayerSkinProps['onRequestNativeFullscreen'];
  onDismissNativeFullscreenPrompt: NetflixPlayerSkinProps['onDismissNativeFullscreenPrompt'];
}

export const SkinVoiceOverlays = React.memo(function SkinVoiceOverlays({
  voiceAwake,
  voiceFeedback,
  isFullscreen,
  needsNativeFullscreenPrompt,
  isLocked,
  isMiniPlayer,
  onRequestNativeFullscreen,
  onDismissNativeFullscreenPrompt,
}: SkinVoiceOverlaysProps) {
  return (
    <>
  {/* Aura Neon de Cinema no Perímetro do Player APENAS quando o Assistente desperta para a voz humana */}
  {(voiceAwake || (voiceFeedback.visible && voiceFeedback.type === 'listening')) && (
    <div aria-hidden="true" className="absolute inset-0 pointer-events-none z-40 transition-opacity duration-300 ring-2 ring-inset ring-orange-500/60 shadow-[inset_0_0_50px_rgba(249,115,22,0.28)] rounded-none sm:rounded-2xl" />
  )}

  {/* Aviso clicável quando o navegador bloqueia requestFullscreen automático em comando de voz */}
  {isFullscreen && needsNativeFullscreenPrompt && !isLocked && !isMiniPlayer && onRequestNativeFullscreen && (
    <div className="absolute bottom-[max(6rem,calc(env(safe-area-inset-bottom)+5rem))] sm:bottom-28 left-1/2 -translate-x-1/2 z-50 pointer-events-auto flex items-center gap-1.5 max-w-[calc(100vw-2rem)] rounded-full bg-neutral-950 border border-orange-500/50 shadow-[0_10px_35px_rgba(0,0,0,0.9),0_0_20px_rgba(249,115,22,0.3)] p-1 pl-3 animate-in fade-in zoom-in-95 motion-reduce:animate-none">
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRequestNativeFullscreen();
        }}
        aria-label="Ativar tela cheia real"
        className="flex items-center gap-2 text-xs sm:text-sm font-bold text-white hover:text-orange-300 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black min-h-[44px] pr-1 min-w-0"
      >
        <Maximize2 className="w-4 h-4 text-orange-400 shrink-0" />
        <span className="truncate">Clique aqui ou aperte F para Tela Cheia real</span>
      </button>
      {onDismissNativeFullscreenPrompt && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onDismissNativeFullscreenPrompt();
          }}
          aria-label="Fechar aviso de tela cheia"
          className="w-11 h-11 rounded-full flex items-center justify-center text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
  )}

  {/* Feedback Visual Futurista do Assistente de Voz Infinity */}
  {voiceFeedback.visible && (
    <div key={voiceFeedback.id} role="status" aria-live="polite" aria-label={`Assistente Infinity: ${voiceFeedback.text}`}
    className="absolute top-[max(4rem,calc(env(safe-area-inset-top)+3rem))] sm:top-20 left-1/2 -translate-x-1/2 z-50 pointer-events-none flex items-center gap-3 px-5 py-2.5 rounded-2xl bg-neutral-950 border border-white/20 text-white shadow-[0_12px_40px_rgba(0,0,0,0.9),0_0_25px_rgba(249,115,22,0.35)] transition-all duration-300 animate-in fade-in zoom-in-95 motion-reduce:animate-none">
      {voiceFeedback.type === "listening" ? (
        /* Equalizador Animado de Ondas Sonoras (Soundwave Visualizer) */
        <div className="flex items-center gap-1 h-5 px-1">
          <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.6s_ease-in-out_infinite] motion-reduce:animate-none h-3.5" />
          <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.4s_ease-in-out_infinite_0.15s] motion-reduce:animate-none h-5" />
          <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.7s_ease-in-out_infinite_0.3s] motion-reduce:animate-none h-2.5" />
          <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.5s_ease-in-out_infinite_0.45s] motion-reduce:animate-none h-4" />
          <span className="w-1 bg-gradient-to-t from-orange-500 to-amber-300 rounded-full animate-[pulse_0.65s_ease-in-out_infinite_0.2s] motion-reduce:animate-none h-3" />
        </div>
      ) : voiceFeedback.type === "success" ? (
        <div className="flex items-center justify-center w-6 h-6 rounded-full bg-emerald-500/20 text-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.5)]">
          <CheckCircle2 className="w-4 h-4 stroke-[2.5]" />
        </div>
      ) : voiceFeedback.type === "error" ? (
        <div className="flex items-center justify-center w-6 h-6 rounded-full bg-rose-500/20 text-rose-400 shadow-[0_0_12px_rgba(244,63,94,0.5)]">
          <MicOff className="w-4 h-4 stroke-[2.5]" />
        </div>
      ) : (
        <Sparkles className="w-5 h-5 text-amber-400 animate-spin [animation-duration:6s] motion-reduce:animate-none" />
      )}

      <div className="flex flex-col min-w-0">
        <span className="text-[10px] font-bold text-orange-400 uppercase tracking-wider flex items-center gap-1">
          <Sparkles className="w-2.5 h-2.5 inline" />
          Assistente Infinity
        </span>
        <span className="text-xs sm:text-sm font-bold text-white tracking-wide truncate max-w-[280px] sm:max-w-[400px]">
          {voiceFeedback.text}
        </span>
      </div>
    </div>
  )}
    </>
  );
});
