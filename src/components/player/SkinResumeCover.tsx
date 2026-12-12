import React, { useState } from "react";
import { Loader2 } from "lucide-react";
import { resumeStageLabel } from "./resumeCover";

// Cobertura de retomada após pausa longa: backdrop/poster do título no lugar
// da tela preta enquanto o iframe busca o primeiro frame novo. Não captura o
// último frame (iframe cross-origin) — é uma cobertura honesta, rotulada com
// a posição de retomada, que some assim que o playing é confirmado.
// pointer-events-none: gestos/cliques continuam chegando à camada da skin.

interface SkinResumeCoverProps {
  imageUrl?: string;
  title: string;
  /** Posição congelada exibida durante a retomada, já formatada (ex.: 42:17). */
  positionLabel: string;
  /** Spinner só após o limiar de buffering real (ver resumeCover.ts). */
  showSpinner: boolean;
  /** Ms desde o play, para o texto de estágio. */
  elapsedMs: number;
}

export const SkinResumeCover = React.memo(function SkinResumeCover({
  imageUrl,
  title,
  positionLabel,
  showSpinner,
  elapsedMs,
}: SkinResumeCoverProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const showImage = Boolean(imageUrl) && !imageFailed;

  return (
    <div
      data-resume-cover="true"
      role="status"
      aria-live="polite"
      aria-label={`Retomando ${title || "vídeo"} em ${positionLabel}`}
      className="absolute inset-0 z-[5] pointer-events-none overflow-hidden bg-neutral-950 animate-in fade-in duration-200"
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
      <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/35 to-black/55" />
      <div className="absolute inset-x-0 bottom-[18%] flex flex-col items-center gap-2 px-6 text-center">
        {showSpinner ? (
          <>
            <Loader2
              aria-hidden="true"
              className="w-8 h-8 text-[#E50914] animate-spin motion-reduce:animate-[spin_2.5s_linear_infinite] drop-shadow-md"
            />
            <p className="text-sm font-semibold text-white tracking-wide drop-shadow">
              {resumeStageLabel(elapsedMs)}
            </p>
          </>
        ) : null}
        <p className="text-xs font-medium text-white/85 tabular-nums drop-shadow">
          Retomando em {positionLabel}
        </p>
      </div>
    </div>
  );
});
