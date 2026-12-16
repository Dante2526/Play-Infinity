import React, { useEffect, useRef, useState } from 'react';
import { useBackInterceptor } from '../../hooks/useBackInterceptor';
import { Gauge } from 'lucide-react';
import type { LiveQualityOption } from '../../services/liveQuality';

// Seletor manual de qualidade do player ao vivo (presentacional).
// Só aparece com 2+ alturas reais no manifesto HLS: qualidade
// indisponível nunca é oferecida. A troca em si (hls.nextLevel, sem
// flush) e a memória da preferência vivem no LivePlayerModal.

export interface LiveQualityMenuProps {
  options: LiveQualityOption[];
  /** Altura preferida salva; null = Auto (ABR). */
  preferredHeight: number | null;
  /** Altura efetiva quando a preferida não existe neste canal. */
  effectiveHeight: number | null;
  label: string;
  onSelectQuality: (height: number | null) => void;
  /** Pai segura o auto-hide dos controles enquanto o menu esta aberto. */
  onOpenChange?: (open: boolean) => void;
}

export const LiveQualityMenu: React.FC<LiveQualityMenuProps> = ({
  options,
  preferredHeight,
  effectiveHeight,
  label,
  onSelectQuality,
  onOpenChange,
}) => {
  const [open, setOpenState] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const setOpen = (next: boolean | ((v: boolean) => boolean)) => {
    const value = typeof next === 'function' ? (next as (v: boolean) => boolean)(open) : next;
    setOpenState(value);
    if (value !== open) onOpenChange?.(value);
  };
  // Clique/toque fora fecha (antes so fechava escolhendo ou no voltar).
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
    // setOpen estavel o bastante p/ este efeito (onOpenChange do pai).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  // Voltar fecha só o menu de qualidade, não o player ao vivo.
  useBackInterceptor(open, () => setOpen(false));
  useEffect(() => {
    if (open && options.length < 2) setOpen(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options.length]);
  if (options.length < 2) return null;
  const preferredUnavailable =
    preferredHeight !== null && !options.some((o) => o.height === preferredHeight);
  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={`flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer border shrink-0 ${
          open ? 'bg-orange-600 text-white border-orange-500' : 'bg-white/5 hover:bg-white/10 text-neutral-300 border-white/5'
        }`}
        title="Qualidade da transmissão"
      >
        <Gauge className="w-3.5 h-3.5 text-orange-400 shrink-0" />
        <span className="tabular-nums">{label}</span>
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Qualidade da transmissão"
          className="absolute bottom-11 right-0 z-50 w-52 bg-black/95 border border-white/10 rounded-2xl p-1.5 shadow-2xl flex flex-col gap-1 animate-in fade-in slide-in-from-bottom-2 duration-150"
        >
          <div className="text-[10px] font-bold text-neutral-400 uppercase tracking-wider px-2 py-1 border-b border-white/10">
            Qualidade
          </div>
          {preferredUnavailable && (
            <p className="text-[10px] leading-snug text-amber-300 px-2 py-1">
              {preferredHeight}p indisponível neste canal
              {effectiveHeight ? ` — usando ${effectiveHeight}p` : ''}.
            </p>
          )}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={preferredHeight === null}
            onClick={() => { onSelectQuality(null); setOpen(false); }}
            className={`px-2.5 py-2 rounded-xl text-xs font-semibold text-left transition-all cursor-pointer ${
              preferredHeight === null
                ? 'bg-orange-600 text-white'
                : 'hover:bg-white/10 text-neutral-300 hover:text-white'
            }`}
          >
            Auto (recomendado)
          </button>
          {options.map((option) => (
            <button
              key={option.height}
              type="button"
              role="menuitemradio"
              aria-checked={preferredHeight === option.height}
              onClick={() => { onSelectQuality(option.height); setOpen(false); }}
              className={`flex items-center justify-between px-2.5 py-2 rounded-xl text-xs font-semibold text-left transition-all cursor-pointer ${
                preferredHeight === option.height
                  ? 'bg-orange-600 text-white'
                  : 'hover:bg-white/10 text-neutral-300 hover:text-white'
              }`}
            >
              <span className="tabular-nums">{option.height}p</span>
              {option.bitrate > 0 && (
                <span className="text-[10px] opacity-70 tabular-nums">
                  {(option.bitrate / 1_000_000).toFixed(1)} Mbps
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
