import React from "react";
import { Film } from "lucide-react";
import { PLAYER_REDUCED_MOTION } from "./playerUi";

// Card de prévia do scrub (timeline). Honesto por padrão: os stills do
// TMDB são imagens do episódio/temporada/backdrops — NÃO são o frame
// exato daquele segundo, e podem ser de outro episódio. Por isso o
// rótulo "Imagem ilustrativa" e alt vazio (decorativo). Só passe
// isIllustrative={false} com thumbnail real do frame (ex.: storyboard
// do próprio arquivo), aí o rótulo vira "Prévia".
// Sem backdrop-blur sobre o vídeo (custo de GPU); fundo sólido.

interface ScrubPreviewCardProps {
  thumbnailUrl?: string | null;
  /** Timestamp formatado do ponto da timeline, ex.: "42:10". */
  timeLabel: string;
  /** Ex.: "E5" ou "Cena". */
  badgeLabel?: string;
  isIllustrative?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

export const ScrubPreviewCard = React.memo(function ScrubPreviewCard({
  thumbnailUrl,
  timeLabel,
  badgeLabel,
  isIllustrative = true,
  className = "",
  style,
}: ScrubPreviewCardProps) {
  return (
    <div
      aria-hidden="true"
      style={style}
      className={`pointer-events-none flex flex-col items-center animate-in fade-in zoom-in-95 duration-150 origin-bottom ${PLAYER_REDUCED_MOTION} ${className}`}
    >
      <div className="w-32 sm:w-44 bg-neutral-950 border border-white/20 rounded-xl overflow-hidden shadow-[0_15px_40px_rgba(0,0,0,0.95)] ring-1 ring-orange-500/30">
        <div className="relative w-full aspect-video bg-neutral-900 overflow-hidden">
          {thumbnailUrl ? (
            <img
              src={thumbnailUrl}
              alt=""
              className="w-full h-full object-cover"
              loading="lazy"
              decoding="async"
            />
          ) : (
            <div className="w-full h-full flex items-center justify-center bg-neutral-800 text-neutral-500">
              <Film className="w-6 h-6 opacity-40 text-orange-400" />
            </div>
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent pointer-events-none" />
          {badgeLabel && (
            <div className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-black/85 border border-white/10 text-[8px] font-black text-orange-400 uppercase tracking-wider">
              {badgeLabel}
            </div>
          )}
        </div>
        <div className="py-1 px-2 bg-neutral-950 flex items-center justify-between gap-2 border-t border-white/10">
          <span className="text-[11px] sm:text-xs font-extrabold text-white tabular-nums tracking-wide">
            {timeLabel}
          </span>
          <span className="text-[8px] sm:text-[9px] font-bold text-neutral-400 uppercase tracking-wider text-right">
            {isIllustrative ? "Imagem ilustrativa" : "Prévia"}
          </span>
        </div>
      </div>
      <div className="w-2 h-2 bg-neutral-950 border-r border-b border-white/20 rotate-45 -mt-1 shadow-md" />
    </div>
  );
});
