import React from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { balloonCropRect, balloonMaskCropTouch, balloonMaskFromPixels, balloonTapZone, enhanceBalloonPixels, initialBalloonCropGrow, paintBalloonOutline, sharpenBalloonPixels, type BalloonCropRect, type BalloonShapeMask, type HqBalloon } from "../services/hqBalloonMode";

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
    // Recorte em volta da caixa que CRESCE até a forma caber
    // inteira: a pontinha passa bem da caixa do lóbulo e a folga
    // fixa antiga cortava a pontinha reta (print do Near). Se a
    // máscara encostar na borda do recorte, dobra a folga daquele
    // lado e segmenta de novo, até caber ou acabar a página.
    const grow = initialBalloonCropGrow(balloon);
    let canvas: HTMLCanvasElement | null = null;
    let mask: BalloonShapeMask | null = null;
    let rect: BalloonCropRect = balloonCropRect(balloon, grow);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      rect = balloonCropRect(balloon, grow);
      const sourceX = rect.x0 * image.naturalWidth;
      const sourceY = rect.y0 * image.naturalHeight;
      const sourceW = (rect.x1 - rect.x0) * image.naturalWidth;
      const sourceH = (rect.y1 - rect.y0) * image.naturalHeight;
      if (sourceW < 24 || sourceH < 16) return null;
      // Resolução nativa da fonte, sem reduzir: reduzir aqui é
      // jogar fora pixel que o zoom precisa pra ler.
      const scale = Math.min(1, 2600 / sourceW, 2600 / sourceH);
      const width = Math.max(24, Math.round(sourceW * scale));
      const height = Math.max(16, Math.round(sourceH * scale));
      const attemptCanvas = document.createElement("canvas");
      attemptCanvas.width = width;
      attemptCanvas.height = height;
      const context = attemptCanvas.getContext("2d", { willReadFrequently: true });
      if (!context) return null;
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      context.drawImage(image, sourceX, sourceY, sourceW, sourceH, 0, 0, width, height);
      const pixels = context.getImageData(0, 0, width, height);
      // Lóbulo de cluster: clip da página vira clip do recorte.
      const clip = balloon.clip
        ? {
            x0: ((balloon.clip.x0 - rect.x0) / (rect.x1 - rect.x0)) * width,
            y0: ((balloon.clip.y0 - rect.y0) / (rect.y1 - rect.y0)) * height,
            x1: ((balloon.clip.x1 - rect.x0) / (rect.x1 - rect.x0)) * width,
            y1: ((balloon.clip.y1 - rect.y0) / (rect.y1 - rect.y0)) * height,
          }
        : null;
      const attemptMask = balloonMaskFromPixels(pixels.data, width, height, clip);
      // Recorte maior pode perder a forma (fundo conectado):
      // fica com a última forma boa em vez de desistir.
      if (!attemptMask) break;
      canvas = attemptCanvas;
      mask = attemptMask;
      const touch = balloonMaskCropTouch(attemptMask, width, height, rect, balloon.clip);
      // Forma cobrindo quase o recorte todo é fundo, não pontinha:
      // crescer mais só traria mais fundo.
      const coversCrop = attemptMask.width * attemptMask.height > width * height * 0.92;
      const touchSides = [touch.left, touch.right, touch.top, touch.bottom].filter(Boolean).length;
      // Encostar em 3+ lados é rede de calha/margem, não pontinha:
      // crescer só traz mais fundo e a forma vira o quadro.
      if (coversCrop || touchSides >= 3 || touchSides === 0) break;
      if (touch.left) grow.left = grow.left * 2.2 + 0.02;
      if (touch.right) grow.right = grow.right * 2.2 + 0.02;
      if (touch.top) grow.top = grow.top * 2.2 + 0.02;
      if (touch.bottom) grow.bottom = grow.bottom * 2.2 + 0.02;
    }
    if (!canvas || !mask) return null;
    // Forma na resolução nativa com alfa aplicado, sem realce
    // ainda: realce na nativa engrossa o borrão da fonte.
    const native = document.createElement("canvas");
    native.width = mask.width;
    native.height = mask.height;
    const nativeContext = native.getContext("2d", { willReadFrequently: true });
    if (!nativeContext) return null;
    nativeContext.drawImage(canvas, mask.x, mask.y, mask.width, mask.height, 0, 0, mask.width, mask.height);
    const nativePixels = nativeContext.getImageData(0, 0, mask.width, mask.height);
    for (let i = 0; i < mask.alpha.length; i += 1) {
      nativePixels.data[i * 4 + 3] = Math.round((nativePixels.data[i * 4 + 3] * mask.alpha[i]) / 255);
    }
    nativeContext.putImageData(nativePixels, 0, 0);
    // Amplia em passos de até 2x com suavização de alta qualidade
    // até ~2200px de largura (teto 6x e de altura, pra pontinha
    // longa não virar canvas gigante): um salto só borra o texto.
    const upscale = Math.min(6, Math.max(1, 2200 / mask.width, 1), Math.max(1, 2600 / mask.height));
    let current: HTMLCanvasElement = native;
    let remaining = upscale;
    while (remaining > 1.01) {
      const stepScale = Math.min(2, remaining);
      const next = document.createElement("canvas");
      next.width = Math.round(current.width * stepScale);
      next.height = Math.round(current.height * stepScale);
      const nextContext = next.getContext("2d");
      if (!nextContext) return null;
      nextContext.imageSmoothingEnabled = true;
      nextContext.imageSmoothingQuality = "high";
      nextContext.drawImage(current, 0, 0, next.width, next.height);
      current = next;
      remaining /= stepScale;
    }
    // Respiro em volta pro contorno preto não cortar na borda.
    const outlinePad = Math.min(10, Math.max(4, Math.round(Math.min(current.width, current.height) * 0.012)));
    const output = document.createElement("canvas");
    output.width = current.width + outlinePad * 2;
    output.height = current.height + outlinePad * 2;
    const outputContext = output.getContext("2d", { willReadFrequently: true });
    if (!outputContext) return null;
    outputContext.drawImage(current, outlinePad, outlinePad);
    const shaped = outputContext.getImageData(0, 0, output.width, output.height);
    // Tinta refeita na resolução final: fundo limpo, letra preta
    // com borda curta e nítida. É aqui que a leitura ganha —
    // realce na nativa só engrossava o borrão da fonte.
    shaped.data.set(enhanceBalloonPixels(shaped.data, output.width, output.height));
    shaped.data.set(sharpenBalloonPixels(shaped.data, output.width, output.height, 0.3));
    // Contorno preto seguindo o layout do balão (pedido do Near).
    shaped.data.set(paintBalloonOutline(shaped.data, output.width, output.height));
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
