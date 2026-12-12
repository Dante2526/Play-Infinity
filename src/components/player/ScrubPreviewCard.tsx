import React from "react";
import { Film } from "lucide-react";
import { PLAYER_REDUCED_MOTION } from "./playerUi";
import type { StoryboardCue } from "./storyboard";

// Card de prévia do scrub (timeline). Honesto por padrão: os stills do
// TMDB são do episódio específico (série) ou backdrops do filme, mas
// NÃO são o frame exato daquele segundo (sem timestamp). Por isso o
// rótulo "Imagem ilustrativa", o badge de origem ("Deste episódio" /
// "Do filme") e alt vazio (decorativo). Só passe isIllustrative={false}
// com thumbnail real do frame (storyboard do próprio arquivo, ver
// storyboard.ts), aí o rótulo vira "Prévia".
// Sem backdrop-blur sobre o vídeo (custo de GPU); fundo sólido.

interface ScrubPreviewCardProps {
  thumbnailUrl?: string | null;
  /**
   * Cue de storyboard real (frame daquele segundo). Com recorte sprite
   * (x/y/w/h + sheetWidth/sheetHeight) recorta a folha via CSS; sem
   * recorte, a URL é a imagem do frame. Sprite sem dimensões da folha
   * não é exibido (mostraria a folha inteira) — cai p/ thumbnailUrl.
   */
  sprite?: StoryboardCue | null;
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
  sprite,
  timeLabel,
  badgeLabel,
  isIllustrative = true,
  className = "",
  style,
}: ScrubPreviewCardProps) {
  const spriteCrop =
    sprite &&
    sprite.x !== undefined && sprite.y !== undefined &&
    sprite.w !== undefined && sprite.h !== undefined &&
    sprite.sheetWidth !== undefined && sprite.sheetHeight !== undefined
      ? sprite
      : null;
  const plainThumbnailUrl = sprite && !spriteCrop && sprite.x === undefined ? sprite.url : thumbnailUrl;
  return (
    <div
      aria-hidden="true"
      style={style}
      className={`pointer-events-none flex flex-col items-center animate-in fade-in zoom-in-95 duration-150 origin-bottom ${PLAYER_REDUCED_MOTION} ${className}`}
    >
      <div className="w-32 sm:w-44 bg-neutral-950 border border-white/20 rounded-xl overflow-hidden shadow-[0_15px_40px_rgba(0,0,0,0.95)] ring-1 ring-orange-500/30">
        <div className="relative w-full aspect-video bg-neutral-900 overflow-hidden">
          {spriteCrop ? (
            <div
              className="w-full h-full bg-no-repeat"
              style={{
                backgroundImage: `url(${spriteCrop.url})`,
                backgroundSize: `${((spriteCrop.sheetWidth as number) / (spriteCrop.w as number)) * 100}% ${((spriteCrop.sheetHeight as number) / (spriteCrop.h as number)) * 100}%`,
                backgroundPosition: `${(spriteCrop.sheetWidth as number) > (spriteCrop.w as number) ? ((spriteCrop.x as number) / ((spriteCrop.sheetWidth as number) - (spriteCrop.w as number))) * 100 : 0}% ${(spriteCrop.sheetHeight as number) > (spriteCrop.h as number) ? ((spriteCrop.y as number) / ((spriteCrop.sheetHeight as number) - (spriteCrop.h as number))) * 100 : 0}%`,
              }}
            />
          ) : plainThumbnailUrl ? (
            <img
              src={plainThumbnailUrl}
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
