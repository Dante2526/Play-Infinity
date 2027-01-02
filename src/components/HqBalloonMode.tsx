import React from "react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import {
  balloonCropRect,
  balloonFallbackAspect,
  capBalloonCropGrow,
  balloonDisplayMaxCssWidth,
  balloonUpscaleScale,
  balloonMaskCropTouch,
  balloonMaskFromPixels,
  balloonOutlinePad,
  balloonOutlineStrokeWidth,
  balloonTapZone,
  balloonVectorContour,
  enhanceBalloonPixels,
  initialBalloonCropGrow,
  paintBalloonOutline,
  sharpenBalloonPixels,
  smoothBalloonAlpha,
  upscaleBalloonBicubic,
  type BalloonClip,
  type BalloonCropRect,
  type BalloonShapeMask,
  type HqBalloon,
} from "../services/hqBalloonMode";

interface BalloonShapeImage {
  dataUrl: string;
  width: number;
  height: number;
  /** Largura nativa da máscara na fonte: limita a exibição à fonte útil. */
  nativeWidth: number;
}

/** Formas já extraídas (página+caixa): voltar num balão não re-segmenta. */
const balloonShapeCache = new Map<string, Promise<BalloonShapeImage | null>>();

function balloonShapeKey(src: string, balloon: HqBalloon): string {
  const box = [balloon.x, balloon.y, balloon.w, balloon.h]
    .map((value) => value.toFixed(4))
    .join(",");
  const target = balloon.clip?.target
    ? `|${balloon.clip.target.x.toFixed(4)},${balloon.clip.target.y.toFixed(4)}`
    : "";
  return `${src}|${box}${target}`;
}

/**
 * Extrai só o balão em si da página: recorta em volta da caixa,
 * segmenta a forma (interior + contorno + pontinha, isolando o lóbulo
 * por watershed geodésico 2D se parte de cluster) e devolve um PNG
 * com silhueta suavizada e texto nítido. Null = não deu pra segmentar.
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

    const grow = initialBalloonCropGrow(balloon);
    let canvas: HTMLCanvasElement | null = null;
    let mask: BalloonShapeMask | null = null;
    let rect: BalloonCropRect = balloonCropRect(balloon, grow);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      rect = balloonCropRect(balloon, grow);
      const rectW = rect.x1 - rect.x0;
      const rectH = rect.y1 - rect.y0;
      const sourceX = rect.x0 * image.naturalWidth;
      const sourceY = rect.y0 * image.naturalHeight;
      const sourceW = rectW * image.naturalWidth;
      const sourceH = rectH * image.naturalHeight;
      if (sourceW < 24 || sourceH < 16) return null;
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
      // Converte clip + sementes geodésicas 2D da página pro recorte atual.
      const mapSeed = (s: { x: number; y: number; r: number }) => ({
        x: ((s.x - rect.x0) / rectW) * width,
        y: ((s.y - rect.y0) / rectH) * height,
        r: (s.r / rectW) * width,
      });
      const expect = {
        expectW: (balloon.w / rectW) * width,
        expectH: (balloon.h / rectH) * height,
        expectCx: ((balloon.x + balloon.w / 2 - rect.x0) / rectW) * width,
        expectCy: ((balloon.y + balloon.h / 2 - rect.y0) / rectH) * height,
      };
      const clip: BalloonClip = balloon.clip
        ? {
            x0: ((balloon.clip.x0 - rect.x0) / rectW) * width,
            y0: ((balloon.clip.y0 - rect.y0) / rectH) * height,
            x1: ((balloon.clip.x1 - rect.x0) / rectW) * width,
            y1: ((balloon.clip.y1 - rect.y0) / rectH) * height,
            ...(balloon.clip.target && balloon.clip.peers
              ? {
                  target: mapSeed(balloon.clip.target),
                  peers: balloon.clip.peers.map(mapSeed),
                }
              : {}),
            ...expect,
          }
        : { x0: 0, y0: 0, x1: width - 1, y1: height - 1, ...expect };
      const attemptMask = balloonMaskFromPixels(pixels.data, width, height, clip);
      if (!attemptMask) break;
      canvas = attemptCanvas;
      mask = attemptMask;
      const touch = balloonMaskCropTouch(attemptMask, width, height, rect, balloon.clip);
      const coversCrop = attemptMask.width * attemptMask.height > width * height * 0.92;
      const touchSides = [touch.left, touch.right, touch.top, touch.bottom].filter(Boolean).length;
      if (coversCrop || touchSides >= 3 || touchSides === 0) break;
      const before = { ...grow };
      if (touch.left) grow.left = grow.left * 2.2 + 0.02;
      if (touch.right) grow.right = grow.right * 2.2 + 0.02;
      if (touch.top) grow.top = grow.top * 2.2 + 0.02;
      if (touch.bottom) grow.bottom = grow.bottom * 2.2 + 0.02;
      // Teto de expansão: sem ele o recorte crescia exponencial e
      // puxava quase a página toda atrás do vazamento pra calha.
      Object.assign(grow, capBalloonCropGrow(balloon, grow));
      if (
        grow.left === before.left && grow.right === before.right &&
        grow.top === before.top && grow.bottom === before.bottom
      ) break;
    }
    if (!canvas || !mask) return null;

    // Estima cor média do papel do balão pra preencher o RGB dos pixels
    // transparentes externos: evita halo escuro da interpolação com alfa
    // pré-multiplicado do <canvas> durante a ampliação.
    const native = document.createElement("canvas");
    native.width = mask.width;
    native.height = mask.height;
    const nativeContext = native.getContext("2d", { willReadFrequently: true });
    if (!nativeContext) return null;
    nativeContext.drawImage(canvas, mask.x, mask.y, mask.width, mask.height, 0, 0, mask.width, mask.height);
    const nativePixels = nativeContext.getImageData(0, 0, mask.width, mask.height);
    // Caminho vetorial (v218): contorno externo suavizado como curva
    // fechada recorta (clip) e contorna (stroke) no canvas — borda
    // lisa sem onda de JPEG e traço preto visível na tela. Sem forma
    // confiável ou sem Path2D, cai no caminho raster antigo.
    // Extrai+suaviza uma vez só, em coordenadas nativas; a escala pra
    // saída ampliada acontece na montagem do Path2D (antes rodava
    // duas vezes: checagem aqui e desenho depois).
    const nativeContour =
      typeof Path2D !== "undefined"
        ? balloonVectorContour(mask.shape, mask.width, mask.height, mask.cutEdges)
        : null;
    const hasVectorContour = nativeContour !== null && nativeContour.length >= 8;
    let fillR = 250;
    let fillG = 250;
    let fillB = 248;
    let fillCount = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (let i = 0; i < mask.alpha.length; i += 1) {
      if (mask.alpha[i] >= 240) {
        const r = nativePixels.data[i * 4];
        const g = nativePixels.data[i * 4 + 1];
        const b = nativePixels.data[i * 4 + 2];
        if (0.299 * r + 0.587 * g + 0.114 * b >= 165) {
          sumR += r;
          sumG += g;
          sumB += b;
          fillCount += 1;
        }
      }
    }
    if (fillCount > 0) {
      fillR = Math.round(sumR / fillCount);
      fillG = Math.round(sumG / fillCount);
      fillB = Math.round(sumB / fillCount);
    }
    if (hasVectorContour) {
      // Quem define a forma é o clip vetorial: imagem opaca inteira
      // (só pixels originais) e o contorno corta o resto. Alfa da
      // máscara aqui só criaria franja semi-transparente dentro do clip.
      for (let i = 0; i < mask.alpha.length; i += 1) nativePixels.data[i * 4 + 3] = 255;
    } else {
      for (let i = 0; i < mask.alpha.length; i += 1) {
        nativePixels.data[i * 4 + 3] = Math.round((nativePixels.data[i * 4 + 3] * mask.alpha[i]) / 255);
        if (nativePixels.data[i * 4 + 3] === 0) {
          nativePixels.data[i * 4] = fillR;
          nativePixels.data[i * 4 + 1] = fillG;
          nativePixels.data[i * 4 + 2] = fillB;
        }
      }
    }
    nativeContext.putImageData(nativePixels, 0, 0);

    // Amplia com Catmull-Rom bicúbico real em passos de até 2x (evita o
    // bilinear borrado do Android WebView e evita sharpen intermediário
    // que esburacava letras finas de 1px em páginas duplas).
    const upscale = balloonUpscaleScale(mask.width, mask.height);
    let curData = new Uint8ClampedArray(nativePixels.data);
    let curW = mask.width;
    let curH = mask.height;
    let remaining = upscale;
    while (remaining > 1.01) {
      const stepScale = Math.min(2, remaining);
      const nextW = Math.max(1, Math.round(curW * stepScale));
      const nextH = Math.max(1, Math.round(curH * stepScale));
      curData = upscaleBalloonBicubic(curData, curW, curH, nextW, nextH);
      curW = nextW;
      curH = nextH;
      remaining /= stepScale;
    }

    const strokeWidth = balloonOutlineStrokeWidth(curW, curH);
    // Pad cobre expansão da restauração de área (até 1,06x) + metade
    // do stroke: traço nunca decepa na borda do canvas.
    const outlinePad = balloonOutlinePad(curW, curH, strokeWidth);
    const output = document.createElement("canvas");
    output.width = curW + outlinePad * 2;
    output.height = curH + outlinePad * 2;
    const outputContext = output.getContext("2d", { willReadFrequently: true });
    if (!outputContext) return null;
    const shaped = outputContext.createImageData(output.width, output.height);
    for (let y = 0; y < curH; y += 1) {
      const srcOff = y * curW * 4;
      const dstOff = ((y + outlinePad) * output.width + outlinePad) * 4;
      shaped.data.set(curData.subarray(srcOff, srcOff + curW * 4), dstOff);
    }
    // Reforço assimétrico de tinta + nitidez final leve (texto só de
    // pixels originais, sem redesenho). A forma/contorno vêm do
    // caminho vetorial; smooth+paint raster só no fallback.
    const contour = hasVectorContour && nativeContour
      ? nativeContour.map((p) => ({
          x: p.x * (curW / mask.width) + outlinePad,
          y: p.y * (curH / mask.height) + outlinePad,
        }))
      : null;
    if (contour && contour.length >= 8) {
      shaped.data.set(enhanceBalloonPixels(shaped.data, output.width, output.height));
      shaped.data.set(sharpenBalloonPixels(shaped.data, output.width, output.height, 0.4, Math.max(1, Math.round(upscale * 0.75))));
      const path = new Path2D();
      path.moveTo(contour[0].x, contour[0].y);
      for (let i = 1; i < contour.length; i += 1) path.lineTo(contour[i].x, contour[i].y);
      path.closePath();
      const layer = document.createElement("canvas");
      layer.width = output.width;
      layer.height = output.height;
      const layerContext = layer.getContext("2d");
      if (!layerContext) return null;
      layerContext.putImageData(shaped, 0, 0);
      outputContext.save();
      outputContext.clip(path);
      outputContext.drawImage(layer, 0, 0);
      outputContext.restore();
      outputContext.strokeStyle = "#000000";
      outputContext.lineWidth = strokeWidth;
      outputContext.lineJoin = "round";
      outputContext.lineCap = "round";
      outputContext.stroke(path);
    } else {
      shaped.data.set(smoothBalloonAlpha(shaped.data, output.width, output.height,
        Math.min(6, Math.max(2, upscale * 1.1))));
      shaped.data.set(enhanceBalloonPixels(shaped.data, output.width, output.height));
      shaped.data.set(sharpenBalloonPixels(shaped.data, output.width, output.height, 0.4, Math.max(1, Math.round(upscale * 0.75))));
      shaped.data.set(paintBalloonOutline(shaped.data, output.width, output.height));
      outputContext.putImageData(shaped, 0, 0);
    }
    return { dataUrl: output.toDataURL("image/png"), width: output.width, height: output.height, nativeWidth: mask.width };
  })().catch(() => null);
  if (balloonShapeCache.size >= 20) {
    const oldest = balloonShapeCache.keys().next().value;
    if (oldest) balloonShapeCache.delete(oldest);
  }
  balloonShapeCache.set(key, promise);
  // Falha transitória não vira cache permanente: revisitar o balão
  // tenta de novo em vez de ficar travado no fallback oval.
  void promise.then((result) => {
    if (!result && balloonShapeCache.get(key) === promise) balloonShapeCache.delete(key);
  });
  return promise;
}

/**
 * Balão ampliado: só a forma do balão (interior, contorno liso e
 * pontinha) com fundo transparente — nunca o recorte retangular
 * da página. Balões curtos (1-2 palavras) mantêm escala proporcional
 * pra fonte ficar uniforme e nítida sem estourar a tela inteira.
 */
export function BalloonCrop({
  src,
  balloon,
  className = "",
  proportional = false,
}: {
  src: string;
  balloon: HqBalloon;
  className?: string;
  proportional?: boolean;
}) {
  const shapeKey = balloonShapeKey(src, balloon);
  const [ready, setReady] = React.useState<{ key: string; shape: BalloonShapeImage | null } | null>(null);
  React.useEffect(() => {
    let alive = true;
    void extractBalloonShape(src, balloon).then((result) => {
      if (alive) setReady({ key: shapeKey, shape: result });
    });
    return () => {
      alive = false;
    };
  }, [src, balloon, shapeKey]);

  const [pageAspect, setPageAspect] = React.useState(2 / 3);
  const shape = ready?.key === shapeKey ? ready.shape : null;
  const failed = ready?.key === shapeKey && ready.shape === null;

  // Escala proporcional no foco: balão pequeno (w ~ 0.10) amplia ~3.5x
  // até ~56% da tela em vez de esticar 90px pra 90% da tela inteira.
  const proportionalWidthPct = proportional
    ? Math.round(Math.min(92, Math.max(54, balloon.w * 300)))
    : undefined;
  const displayMaxCssWidth = shape
    ? balloonDisplayMaxCssWidth(shape.nativeWidth, typeof window !== "undefined" ? window.devicePixelRatio : 1)
    : undefined;

  if (shape) {
    return (
      <img
        src={shape.dataUrl}
        alt=""
        draggable={false}
        aria-hidden="true"
        className={`select-none object-contain drop-shadow-[0_18px_28px_rgba(0,0,0,0.55)] ${className}`}
        style={{
          aspectRatio: `${shape.width} / ${shape.height}`,
          ...(proportionalWidthPct ? { width: `${proportionalWidthPct}%` } : {}),
          ...(proportional && displayMaxCssWidth ? { maxWidth: `${displayMaxCssWidth}px` } : {}),
        }}
      />
    );
  }
  return (
    <div
      className={`relative overflow-hidden bg-white [border-radius:50%] ring-2 ring-black ${className}`}
      style={{
        aspectRatio: `${balloonFallbackAspect(balloon, pageAspect)}`,
        opacity: failed ? 1 : 0.001,
        ...(proportionalWidthPct ? { width: `${proportionalWidthPct}%` } : {}),
      }}
      aria-hidden="true"
    >
      <img
        src={src}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        onLoad={(event) => {
          const img = event.currentTarget;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            setPageAspect(img.naturalWidth / img.naturalHeight);
          }
        }}
        className="absolute max-w-none select-none"
        style={{
          width: `${100 / (balloon.w * 1.18)}%`,
          height: `${100 / (balloon.h * 1.24)}%`,
          left: `${(-(balloon.x - balloon.w * 0.09) / (balloon.w * 1.18)) * 100}%`,
          top: `${(-(balloon.y - balloon.h * 0.12) / (balloon.h * 1.24)) * 100}%`,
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
      className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-black/45 px-2 py-16"
      role="dialog"
      aria-label={balloon ? `Balão ${index + 1} de ${balloons.length}` : "Modo balão"}
      onClick={(event) => {
        const zone = balloonTapZone(event.clientX, window.innerWidth);
        if (zone === "left") onPrev();
        else if (zone === "right") onNext();
        else onClose();
      }}
    >
      {balloon ? (
        <>
          <BalloonCrop
            src={src}
            balloon={balloon}
            proportional
            className="max-h-[68dvh] w-[92%] max-w-3xl"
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
