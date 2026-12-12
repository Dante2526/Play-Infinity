import React, { useState } from "react";
import { Loader2 } from "lucide-react";
import { resumeStageLabel } from "./resumeCover";
import { seekStageLabel } from "./optimisticSeek";

// Cobertura leve sobre o iframe enquanto o primeiro frame novo não chega:
// backdrop/poster do título no lugar da tela preta. Não captura o último
// frame (iframe cross-origin) — é uma cobertura honesta, rotulada com a
// posição, que some assim que o playing é confirmado. Dois usos, mesmo
// visual: retomada após pausa longa (resumeCover.ts) e seek otimista com
// buffering real além do limiar (optimisticSeek.ts — pular abertura, ±10s,
// scrubber). Spinner pequeno junto ao rótulo, nunca gigante central.
// pointer-events-none: gestos/cliques continuam chegando à camada da skin.

interface SkinResumeCoverProps {
  imageUrl?: string;
  title: string;
  /** Posição exibida durante a cobertura, já formatada (ex.: 42:17). */
  positionLabel: string;
  /** Spinner só após o limiar de buffering real (ver resumeCover.ts). */
  showSpinner: boolean;
  /** Ms desde o play/seek, para o texto de estágio. */
  elapsedMs: number;
  /** "resume" (padrão histórico) ou "seek" (destino do pulo/seek). */
  coverKind?: "resume" | "seek";
}

export const SkinResumeCover = React.memo(function SkinResumeCover({
  imageUrl,
  title,
  positionLabel,
  showSpinner,
  elapsedMs,
  coverKind = "resume",
}: SkinResumeCoverProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const showImage = Boolean(imageUrl) && !imageFailed;
  const isSeek = coverKind === "seek";

  return (
    <div
      data-resume-cover={isSeek ? undefined : "true"}
      data-seek-cover={isSeek ? "true" : undefined}
      role="status"
      aria-live="polite"
      aria-label={
        isSeek
          ? `Indo para ${positionLabel} em ${title || "vídeo"}`
          : `Retomando ${title || "vídeo"} em ${positionLabel}`
      }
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
              {isSeek ? seekStageLabel(elapsedMs) : resumeStageLabel(elapsedMs)}
            </p>
          </>
        ) : null}
        <p className="text-xs font-medium text-white/85 tabular-nums drop-shadow">
          {isSeek ? <>Indo para {positionLabel}</> : <>Retomando em {positionLabel}</>}
        </p>
      </div>
    </div>
  );
});
