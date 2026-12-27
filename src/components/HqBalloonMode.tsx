import React from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { balloonTapZone, type HqBalloon } from "../services/hqBalloonMode";

/** Recorte ampliado do balão: a página inteira deslocada/escalada
 *  dentro de uma caixa com a proporção do balão (zoom de verdade no
 *  balão, sem OCR nem imagem nova). */
export function BalloonCrop({
  src,
  balloon,
  className = "",
}: {
  src: string;
  balloon: HqBalloon;
  className?: string;
}) {
  return (
    <div
      className={`relative overflow-hidden bg-white ${className}`}
      style={{ aspectRatio: `${Math.max(0.2, balloon.w)} / ${Math.max(0.08, balloon.h * 1.5)}` }}
      aria-hidden="true"
    >
      <img
        src={src}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        className="absolute max-w-none select-none"
        style={{
          width: `${100 / balloon.w}%`,
          height: `${100 / balloon.h}%`,
          left: `${(-balloon.x / balloon.w) * 100}%`,
          top: `${(-balloon.y / balloon.h) * 100}%`,
          objectFit: "fill",
        }}
      />
    </div>
  );
}

export function HqBalloonFocus({
  src,
  balloons,
  index,
  page,
  pageCount,
  scanning,
  onPrev,
  onNext,
  onClose,
}: {
  src: string;
  balloons: HqBalloon[];
  index: number;
  page: number;
  pageCount: number;
  scanning: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  const balloon = balloons[index];
  return (
    <div
      className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/78 px-3 py-20 backdrop-blur-[2px]"
      role="dialog"
      aria-label={balloon ? `Balão ${index + 1} de ${balloons.length}` : "Modo balão"}
      onClick={(event) => {
        // Sem botões no zoom (pedido do Near): esquerda volta,
        // meio fecha o balão e direita avança.
        const zone = balloonTapZone(event.clientX, window.innerWidth);
        if (zone === "left") onPrev();
        else if (zone === "right") onNext();
        else onClose();
      }}
    >
      {balloon ? (
        <>
          {/* Balão original branco com contorno preto, sem moldura
              laranja (Near corrigiu: não botar borda laranja). */}
          <div className="w-full max-w-3xl overflow-hidden rounded-2xl shadow-2xl">
            <BalloonCrop src={src} balloon={balloon} className="max-h-[62dvh] w-full" />
          </div>
          <p className="text-sm font-black text-white" aria-live="polite">
            Balão {index + 1} de {balloons.length}
            <span className="font-bold text-neutral-400"> · página {page + 1} de {pageCount}</span>
          </p>
          <p className="text-xs font-bold text-neutral-300">Esquerda volta · meio fecha · direita avança</p>
        </>
      ) : (
        <p className="max-w-sm text-center text-sm font-bold text-neutral-200">
          {scanning
            ? "Procurando os balões desta página…"
            : "Nenhum balão achado nesta página. Toque na direita pra próxima, na esquerda pra voltar ou no meio pra fechar."}
        </p>
      )}
    </div>
  );
}

export function HqBalloonReorder({
  src,
  balloons,
  index,
  onSelect,
  onMove,
  onRemove,
  onClose,
}: {
  src: string;
  balloons: HqBalloon[];
  index: number;
  onSelect: (index: number) => void;
  onMove: (from: number, to: number) => void;
  onRemove: (index: number) => void;
  onClose: () => void;
}) {
  return (
    <section
      aria-label="Reorganizar ordem dos balões"
      className="absolute inset-x-0 bottom-0 z-40 border-t border-white/12 bg-neutral-950/97 px-3 pb-[calc(var(--pi-safe-bottom,0px)+0.75rem)] pt-3 backdrop-blur"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-sm font-black text-white">
          Ordem dos balões
          <span className="ml-2 text-xs font-bold text-neutral-400">
            toque num balão pra ajustar · X apaga
          </span>
        </p>
        <button
          type="button"
          onClick={onClose}
          className="rounded-full bg-orange-600 px-4 py-2 text-sm font-black text-white hover:bg-orange-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 cursor-pointer"
        >
          Salvar
        </button>
      </div>
      <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {balloons.map((balloon, itemIndex) => (
          <div
            key={balloon.id}
            className={`relative w-28 shrink-0 overflow-hidden rounded-xl ring-2 ${itemIndex === index ? "ring-orange-500" : "ring-white/15"}`}
          >
            <button
              type="button"
              onClick={() => onSelect(itemIndex)}
              aria-label={`Balão ${itemIndex + 1}`}
              className="block w-full cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300"
            >
              <BalloonCrop src={src} balloon={balloon} className="h-16 w-full" />
            </button>
            <span className="absolute left-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-red-600 text-xs font-black text-white shadow">
              {itemIndex + 1}
            </span>
            <button
              type="button"
              onClick={() => onRemove(itemIndex)}
              aria-label={`Apagar balão ${itemIndex + 1}`}
              className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-black/80 text-white hover:bg-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
            <div className="flex items-center justify-between bg-black/85 px-1 py-0.5">
              <button
                type="button"
                disabled={itemIndex === 0}
                onClick={() => onMove(itemIndex, itemIndex - 1)}
                aria-label={`Mover balão ${itemIndex + 1} pra antes`}
                className="rounded-full p-1 text-white enabled:hover:bg-white/20 disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-[10px] font-black text-neutral-300">{itemIndex + 1}</span>
              <button
                type="button"
                disabled={itemIndex === balloons.length - 1}
                onClick={() => onMove(itemIndex, itemIndex + 1)}
                aria-label={`Mover balão ${itemIndex + 1} pra depois`}
                className="rounded-full p-1 text-white enabled:hover:bg-white/20 disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300 cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          </div>
        ))}
        {balloons.length === 0 && (
          <p className="py-3 text-sm font-bold text-neutral-400">
            Nenhum balão nesta página ainda — toque num balão da página pra adicionar.
          </p>
        )}
      </div>
    </section>
  );
}
