import React from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { balloonMaskFromPixels, balloonTapZone, sharpenBalloonPixels, type HqBalloon } from "../services/hqBalloonMode";

interface BalloonShapeImage {
  dataUrl: string;
  width: number;
  height: number;
}

/** Formas já extraídas (página+caixa): voltar num balão não re-segmenta. */
const balloonShapeCache = new Map<string, Promise<BalloonShapeImage | null>>();

function balloonShapeKey(src: string, balloon: HqBalloon): string {
  const box = [balloon.x, balloon.y, balloon.w, balloon.h]
    .map((value) => value.toFixed(4))
    .join(",");
  return `${src}|${box}`;
}

/**
 * Extrai só o balão em si da página: recorta em volta da caixa,
 * segmenta a forma (interior + contorno + pontinha) e devolve um
 * PNG transparente fora dela. Null = não deu pra segmentar.
 */
function extractBalloonShape(src: string, balloon: HqBalloon): Promise<BalloonShapeImage | null> {
  const key = balloonShapeKey(src, balloon);
  const cached = balloonShapeCache.get(key);
  if (cached) return cached;
  const promise = (async (): Promise<BalloonShapeImage | null> => {
    const image = new Image();
    image.referrerPolicy = "no-referrer";
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("page image failed"));
      image.src = src;
    });
    if (!image.naturalWidth || !image.naturalHeight) return null;
    // Folga em volta da caixa pra pontinha do balão não ficar cortada;
    // a máscara depois recorta justo na forma.
    const expandX = balloon.w * 0.1;
    const expandY = balloon.h * 0.16;
    const cropX = Math.max(0, balloon.x - expandX);
    const cropY = Math.max(0, balloon.y - expandY);
    const cropRight = Math.min(1, balloon.x + balloon.w + expandX);
    const cropBottom = Math.min(1, balloon.y + balloon.h + expandY);
    const sourceX = cropX * image.naturalWidth;
    const sourceY = cropY * image.naturalHeight;
    const sourceW = (cropRight - cropX) * image.naturalWidth;
    const sourceH = (cropBottom - cropY) * image.naturalHeight;
    if (sourceW < 24 || sourceH < 16) return null;
    const scale = Math.min(1, 2000 / sourceW, 2000 / sourceH);
    const width = Math.max(24, Math.round(sourceW * scale));
    const height = Math.max(16, Math.round(sourceH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, sourceX, sourceY, sourceW, sourceH, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height);
    const mask = balloonMaskFromPixels(pixels.data, width, height);
    if (!mask) return null;
    // Qualidade do ampliado: o balão da fonte tem poucos pixels pro
    // tamanho do zoom. Amplia com suavização de alta qualidade até
    // ~1600px de largura (teto 3x) e aplica nitidez — texto legível
    // em vez de borrão (reclamação do Near).
    const upscale = Math.min(3, Math.max(1, 1600 / mask.width));
    const output = document.createElement("canvas");
    output.width = Math.round(mask.width * upscale);
    output.height = Math.round(mask.height * upscale);
    const outputContext = output.getContext("2d");
    if (!outputContext) return null;
    outputContext.imageSmoothingEnabled = true;
    outputContext.imageSmoothingQuality = "high";
    outputContext.drawImage(canvas, mask.x, mask.y, mask.width, mask.height, 0, 0, output.width, output.height);
    const shaped = outputContext.getImageData(0, 0, output.width, output.height);
    // Alfa da máscara reamostrado no tamanho final (borda suave).
    const alphaCanvas = document.createElement("canvas");
    alphaCanvas.width = mask.width;
    alphaCanvas.height = mask.height;
    const alphaContext = alphaCanvas.getContext("2d");
    if (!alphaContext) return null;
    const alphaImage = alphaContext.createImageData(mask.width, mask.height);
    for (let i = 0; i < mask.alpha.length; i += 1) {
      alphaImage.data[i * 4] = 255;
      alphaImage.data[i * 4 + 1] = 255;
      alphaImage.data[i * 4 + 2] = 255;
      alphaImage.data[i * 4 + 3] = mask.alpha[i];
    }
    alphaContext.putImageData(alphaImage, 0, 0);
    const alphaScaled = document.createElement("canvas");
    alphaScaled.width = output.width;
    alphaScaled.height = output.height;
    const alphaScaledContext = alphaScaled.getContext("2d");
    if (!alphaScaledContext) return null;
    alphaScaledContext.imageSmoothingEnabled = true;
    alphaScaledContext.imageSmoothingQuality = "high";
    alphaScaledContext.drawImage(alphaCanvas, 0, 0, output.width, output.height);
    const alphaPixels = alphaScaledContext.getImageData(0, 0, output.width, output.height);
    for (let i = 0; i < output.width * output.height; i += 1) {
      shaped.data[i * 4 + 3] = Math.round((shaped.data[i * 4 + 3] * alphaPixels.data[i * 4 + 3]) / 255);
    }
    const sharpened = sharpenBalloonPixels(shaped.data, output.width, output.height);
    shaped.data.set(sharpened);
    outputContext.putImageData(shaped, 0, 0);
    return { dataUrl: output.toDataURL("image/png"), width: output.width, height: output.height };
  })().catch(() => null);
  if (balloonShapeCache.size >= 16) {
    const oldest = balloonShapeCache.keys().next().value;
    if (oldest) balloonShapeCache.delete(oldest);
  }
  balloonShapeCache.set(key, promise);
  return promise;
}

/**
 * Balão ampliado: só a forma do balão (branco, contorno preto e
 * pontinha) com fundo transparente — nunca o recorte retangular
 * da página (pedido do Near). Enquanto segmenta ou se falhar,
 * elipse recortada, também sem retângulo.
 */
export function BalloonCrop({
  src,
  balloon,
  className = "",
}: {
  src: string;
  balloon: HqBalloon;
  className?: string;
}) {
  const shapeKey = balloonShapeKey(src, balloon);
  const [ready, setReady] = React.useState<{ key: string; shape: BalloonShapeImage | null } | null>(null);
  React.useEffect(() => {
    let alive = true;
    void extractBalloonShape(src, balloon).then((result) => {
      if (alive) setReady({ key: shapeKey, shape: result });
    });
    return () => { alive = false; };
  }, [src, balloon, shapeKey]);
  // Forma de outro balão nunca pisca no lugar do atual.
  const shape = ready?.key === shapeKey ? ready.shape : null;
  const failed = ready?.key === shapeKey && ready.shape === null;

  if (shape) {
    return (
      <img
        src={shape.dataUrl}
        alt=""
        draggable={false}
        aria-hidden="true"
        className={`select-none object-contain drop-shadow-[0_18px_28px_rgba(0,0,0,0.55)] ${className}`}
        style={{ aspectRatio: `${shape.width} / ${shape.height}` }}
      />
    );
  }
  return (
    <div
      className={`relative overflow-hidden bg-white [border-radius:50%] ${className}`}
      style={{
        aspectRatio: `${Math.max(0.2, balloon.w)} / ${Math.max(0.08, balloon.h * 1.5)}`,
        opacity: failed ? 1 : 0.001,
      }}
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
      // Fundo da revista nítido, sem desfoque (pedido do Near): só um
      // véu leve pra o balão destacar, a página continua visível atrás.
      className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/45 px-3 py-20"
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
          {/* Só o balão em si, na forma dele, sem moldura nem fundo
              da página (Near: não é o recorte da página). */}
          {/* Um pouco menor que antes (Near): 90% da largura e teto
              de altura menor, sem perder a leitura. */}
          <BalloonCrop
            src={src}
            balloon={balloon}
            className="max-h-[56dvh] w-[90%] max-w-2xl"
          />
          <p className="text-sm font-black text-white drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)]" aria-live="polite">
            Balão {index + 1} de {balloons.length}
            <span className="font-bold text-neutral-300"> · página {page + 1} de {pageCount}</span>
          </p>
          <p className="text-xs font-bold text-neutral-200 drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)]">Esquerda volta · meio fecha · direita avança</p>
        </>
      ) : (
        <p className="max-w-sm text-center text-sm font-bold text-neutral-100 drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)]">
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
              <span className="flex h-16 w-full items-center justify-center bg-neutral-900 p-1"><BalloonCrop src={src} balloon={balloon} className="h-full w-full" /></span>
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
