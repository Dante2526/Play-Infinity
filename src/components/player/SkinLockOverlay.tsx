import React from "react";
import {
  Lock,
  Unlock,
} from "lucide-react";

// Overlay do modo bloqueado (lock) da skin.
// Extraído de NetflixPlayerSkin.tsx (Fase 3 da refatoração, JSX verbatim,
// sem mudança de comportamento/visual). Presentacional: estado e lógica
// (playerStatus/sendCommand/handleMessage) continuam na skin.

interface SkinLockOverlayProps {
  isLocked: boolean;
  showUnlockPrompt: boolean;
  setShowUnlockPrompt: React.Dispatch<React.SetStateAction<boolean>>;
  setIsLocked: React.Dispatch<React.SetStateAction<boolean>>;
  setControlsVisible: React.Dispatch<React.SetStateAction<boolean>>;
  unlockPromptTimerRef: React.MutableRefObject<NodeJS.Timeout | null>;
}

export const SkinLockOverlay = React.memo(function SkinLockOverlay({
  isLocked,
  showUnlockPrompt,
  setShowUnlockPrompt,
  setIsLocked,
  setControlsVisible,
  unlockPromptTimerRef,
}: SkinLockOverlayProps) {
  return (
    <>
  {/* ========================================================
      MODO BLOQUEADO (LOCK MODE DA NETFLIX)
      ======================================================== */}
  {isLocked && (
    <div
      onClick={(e) => {
        e.stopPropagation();
        setShowUnlockPrompt(true);
        if (unlockPromptTimerRef.current) clearTimeout(unlockPromptTimerRef.current);
        unlockPromptTimerRef.current = setTimeout(() => {
          setShowUnlockPrompt(false);
        }, 3500);
      }}
      className="absolute inset-0 z-40 flex items-end justify-center pb-[max(4rem,env(safe-area-inset-bottom))] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black pointer-events-auto"
    >
      {showUnlockPrompt && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            setIsLocked(false);
            setShowUnlockPrompt(false);
            setControlsVisible(true);
          }}
          aria-label="Desbloquear controles da tela"
          className="flex items-center gap-2.5 min-h-[44px] px-6 py-3.5 rounded-full bg-black/95 border border-white/30 text-white font-bold text-sm shadow-2xl hover:bg-neutral-900 transition-all active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 focus-visible:ring-offset-2 focus-visible:ring-offset-black animate-in fade-in zoom-in duration-200 group motion-reduce:animate-none"
        >
          <Lock className="w-5 h-5 text-orange-500 group-hover:hidden transition-all animate-pulse motion-reduce:animate-none" />
          <Unlock className="w-5 h-5 text-emerald-400 hidden group-hover:inline transition-all" />
          <span>Tela Bloqueada. Toque para Desbloquear</span>
        </button>
      )}
    </div>
  )}
    </>
  );
});
