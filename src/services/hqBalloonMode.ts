/**
 * Modo balão do leitor HQ/mangá: detecta balões de fala (regiões
 * claras, fechadas por contorno escuro) direto nos pixels da página,
 * ordena na sequência de leitura e permite reorganizar/remover/
 * adicionar manualmente. Sem OCR e sem servidor: a página já vem
 * pelo nosso proxy (mesma origem), então o canvas não é contaminado;
 * se a análise falhar, o toque manual cria o balão.
 *
 * Coordenadas sempre normalizadas 0..1 sobre a página.
 */

export interface HqBalloon {
  id: string;
  /** Caixa do balão (fração da página). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** true = criado/ajustado pelo toque do leitor. */
  manual?: boolean;
}

export const BALLOON_STORAGE_PREFIX = "pi:hq-balloons:v1:";

export function balloonStorageKey(
  uid: string | null,
  profileId: string,
  chapterId: string | number,
  page: number,
): string {
  return `${BALLOON_STORAGE_PREFIX}${uid || "anon"}:${profileId || "default"}:${String(chapterId)}:${page}`;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export type BalloonTapZone = "left" | "center" | "right";

/** Zonas do toque no modo balão: esquerda volta, meio fecha o zoom,
 *  direita avança. O meio é um pouco mais largo que um terço pra
 *  fechar sem mirar; as laterais continuam fáceis de acertar. */
export function balloonTapZone(clientX: number, viewportWidth: number): BalloonTapZone {
  if (!(viewportWidth > 0) || !Number.isFinite(clientX)) return "center";
  const ratio = clientX / viewportWidth;
  if (ratio < 0.35) return "left";
  if (ratio > 0.65) return "right";
  return "center";
}

export function normalizeBalloon(raw: Partial<HqBalloon> | null | undefined, fallbackId: string): HqBalloon | null {
  if (!raw) return null;
  const w = clamp01(Number(raw.w));
  const h = clamp01(Number(raw.h));
  if (!(w >= 0.03) || !(h >= 0.02)) return null;
  const x = Math.min(clamp01(Number(raw.x)), 1 - w);
  const y = Math.min(clamp01(Number(raw.y)), 1 - h);
  if (![x, y].every(Number.isFinite)) return null;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : fallbackId,
    x, y, w, h,
    manual: raw.manual === true || undefined,
  };
}

export function parseStoredBalloons(text: string | null): HqBalloon[] | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((item, index) => normalizeBalloon(item as Partial<HqBalloon>, `stored-${index}`))
      .filter((item): item is HqBalloon => item !== null)
      .slice(0, 60);
  } catch {
    return null;
  }
}

/**
 * Ordem de leitura: agrupa por faixa vertical (balões cujos centros
 * estão próximos na vertical leem na mesma linha) e ordena dentro da
 * faixa da esquerda pra direita (quadrinhos) ou direita pra esquerda
 * (mangá). Balão bem abaixo nunca pula na frente por estar à esquerda.
 */
export function sortBalloonsReadingOrder(balloons: HqBalloon[], rtl = false): HqBalloon[] {
  const sorted = [...balloons].sort((a, b) => (a.y + a.h / 2) - (b.y + b.h / 2));
  const rows: HqBalloon[][] = [];
  for (const balloon of sorted) {
    const cy = balloon.y + balloon.h / 2;
    const row = rows.find((candidate) => {
      const anchor = candidate[0];
      const anchorCy = anchor.y + anchor.h / 2;
      return Math.abs(cy - anchorCy) < Math.max(anchor.h, balloon.h) * 0.55;
    });
    if (row) row.push(balloon);
    else rows.push([balloon]);
  }
  return rows.flatMap((row) =>
    row.sort((a, b) => (rtl ? b.x - a.x : a.x - b.x)),
  );
}

/** Move um balão de posição na ordem (reorganizar). Fora da faixa = igual. */
export function moveBalloon(balloons: HqBalloon[], from: number, to: number): HqBalloon[] {
  if (from < 0 || from >= balloons.length || to < 0 || to >= balloons.length || from === to) {
    return balloons;
  }
  const next = [...balloons];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/** Balão manual centrado no toque, com tamanho de fala típico. */
export function manualBalloonAt(fx: number, fy: number, id: string): HqBalloon {
  const w = 0.46;
  const h = 0.17;
  return {
    id,
    x: Math.min(Math.max(0, fx - w / 2), 1 - w),
    y: Math.min(Math.max(0, fy - h / 2), 1 - h),
    w,
    h,
    manual: true,
  };
}

/** Índice do balão sob o ponto (o menor, se sobrepostos); -1 = nenhum. */
export function balloonIndexAt(balloons: HqBalloon[], fx: number, fy: number): number {
  let best = -1;
  let bestArea = Infinity;
  balloons.forEach((balloon, index) => {
    // Margem de toque: balão pequeno continua acertável com o dedo.
    const padX = 0.02;
    const padY = 0.015;
    if (
      fx >= balloon.x - padX && fx <= balloon.x + balloon.w + padX &&
      fy >= balloon.y - padY && fy <= balloon.y + balloon.h + padY
    ) {
      const area = balloon.w * balloon.h;
      if (area < bestArea) {
        bestArea = area;
        best = index;
      }
    }
  });
  return best;
}

/**
 * Detecção por pixels: componente conexo de pixels claros e pouco
 * saturados (interior do balão), cercado por contorno escuro.
 * Exclui o que encosta na borda da página (calhas/margens brancas),
 * regiões enormes (fundo) e faixas finas (calha entre quadros).
 * Texto dentro do balão fura o interior, mas não desconecta a volta.
 */
export function detectBalloonsFromPixels(
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
  rtl = false,
): HqBalloon[] {
  if (width < 40 || height < 40 || data.length < width * height * 4) return [];
  const total = width * height;
  const light = new Uint8Array(total);
  const dark = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (min >= 205 && max - min <= 42) light[i] = 1;
    if (max <= 110) dark[i] = 1;
  }

  const seen = new Uint8Array(total);
  const found: HqBalloon[] = [];
  const stack: number[] = [];

  for (let start = 0; start < total; start += 1) {
    if (!light[start] || seen[start]) continue;
    // Flood fill iterativo do componente claro.
    let area = 0;
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    let touchesEdge = false;
    const boundary: number[] = [];
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length > 0) {
      const index = stack.pop() as number;
      const px = index % width;
      const py = (index / width) | 0;
      area += 1;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      if (px <= 1 || py <= 1 || px >= width - 2 || py >= height - 2) touchesEdge = true;
      if ((px > 0 && !light[index - 1]) || (px < width - 1 && !light[index + 1]) ||
          (py > 0 && !light[index - width]) || (py < height - 1 && !light[index + width])) {
        boundary.push(index);
      }
      if (px > 0 && light[index - 1] && !seen[index - 1]) { seen[index - 1] = 1; stack.push(index - 1); }
      if (px < width - 1 && light[index + 1] && !seen[index + 1]) { seen[index + 1] = 1; stack.push(index + 1); }
      if (py > 0 && light[index - width] && !seen[index - width]) { seen[index - width] = 1; stack.push(index - width); }
      if (py < height - 1 && light[index + width] && !seen[index + width]) { seen[index + width] = 1; stack.push(index + width); }
    }

    if (touchesEdge) continue;
    const boxW = maxX - minX + 1;
    const boxH = maxY - minY + 1;
    const areaFrac = area / total;
    const wFrac = boxW / width;
    const hFrac = boxH / height;
    const fill = area / (boxW * boxH);
    // Balão de fala: nem migalha, nem fundo; caixa com corpo (calha
    // entre quadros é faixa fina) e interior majoritariamente claro.
    if (areaFrac < 0.0012 || areaFrac > 0.09) continue;
    if (wFrac < 0.07 || wFrac > 0.72 || hFrac < 0.028 || hFrac > 0.34) continue;
    if (fill < 0.42) continue;
    if (boxW / boxH < 0.55 || boxW / boxH > 7.5) continue;

    // Contorno escuro colado na borda do componente (o anel do
    // retângulo não serve: balão é oval, os cantos são fundo).
    // Roupa branca/céu claro encostam em cor, não em contorno.
    let ringTotal = 0;
    let ringDark = 0;
    const step = Math.max(1, Math.floor(boundary.length / 220));
    for (let i = 0; i < boundary.length; i += step) {
      const index = boundary[i];
      const px = index % width;
      const py = (index / width) | 0;
      ringTotal += 1;
      let nearDark = false;
      for (let d = 1; d <= 3 && !nearDark; d += 1) {
        if ((px - d >= 0 && dark[index - d]) || (px + d < width && dark[index + d]) ||
            (py - d >= 0 && dark[index - d * width]) || (py + d < height && dark[index + d * width])) {
          nearDark = true;
        }
      }
      if (nearDark) ringDark += 1;
    }
    if (ringTotal === 0 || ringDark / ringTotal < 0.7) continue;

    // Folga pra incluir o contorno e a pontinha do balão no zoom.
    const padX = boxW * 0.06;
    const padY = boxH * 0.1;
    const balloon = normalizeBalloon({
      id: `auto-${found.length}-${Math.round(minX)}-${Math.round(minY)}`,
      x: (minX - padX) / width,
      y: (minY - padY) / height,
      w: (boxW + padX * 2) / width,
      h: (boxH + padY * 2) / height,
    }, `auto-${found.length}`);
    if (balloon) found.push(balloon);
    if (found.length >= 40) break;
  }

  // Dedupe: caixa quase toda dentro de outra (reflexo interno) sai.
  const deduped = found.filter((balloon, index) =>
    !found.some((other, otherIndex) => {
      if (otherIndex === index) return false;
      const inside =
        balloon.x >= other.x - 0.01 && balloon.y >= other.y - 0.01 &&
        balloon.x + balloon.w <= other.x + other.w + 0.01 &&
        balloon.y + balloon.h <= other.y + other.h + 0.01;
      return inside && other.w * other.h > balloon.w * balloon.h;
    }),
  );
  return sortBalloonsReadingOrder(deduped, rtl);
}

/** Analisa a imagem da página num canvas reduzido. Null = não deu. */
export async function detectBalloonsInImage(
  src: string,
  rtl = false,
): Promise<HqBalloon[] | null> {
  try {
    const image = new Image();
    image.referrerPolicy = "no-referrer";
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("page image failed"));
      image.src = src;
    });
    if (!image.naturalWidth || !image.naturalHeight) return null;
    const scale = Math.min(1, 720 / image.naturalWidth);
    const width = Math.max(40, Math.round(image.naturalWidth * scale));
    const height = Math.max(40, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height);
    return detectBalloonsFromPixels(pixels.data, width, height, rtl);
  } catch {
    return null;
  }
}

/** Máscara alfa do balão em si (não do retângulo da página). */
export interface BalloonShapeMask {
  /** Recorte justo da máscara, em pixels do recorte analisado. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Alfa 0/255 por pixel do recorte justo (linha a linha). */
  alpha: Uint8ClampedArray;
}

function dilateMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return mask;
  const horizontal = new Uint8Array(mask.length);
  const prefix = new Int32Array(Math.max(width, height) + 1);
  for (let y = 0; y < height; y += 1) {
    prefix[0] = 0;
    for (let x = 0; x < width; x += 1) prefix[x + 1] = prefix[x] + mask[y * width + x];
    for (let x = 0; x < width; x += 1) {
      const from = Math.max(0, x - radius);
      const to = Math.min(width, x + radius + 1);
      horizontal[y * width + x] = prefix[to] - prefix[from] > 0 ? 1 : 0;
    }
  }
  const out = new Uint8Array(mask.length);
  for (let x = 0; x < width; x += 1) {
    prefix[0] = 0;
    for (let y = 0; y < height; y += 1) prefix[y + 1] = prefix[y] + horizontal[y * width + x];
    for (let y = 0; y < height; y += 1) {
      const from = Math.max(0, y - radius);
      const to = Math.min(height, y + radius + 1);
      out[y * width + x] = prefix[to] - prefix[from] > 0 ? 1 : 0;
    }
  }
  return out;
}

function erodeMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return mask;
  // Erosão = dilatar o complemento; fora do recorte conta como dentro
  // pra pontinha cortada na borda não encolher.
  const complement = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) complement[i] = mask[i] ? 0 : 1;
  const dilated = dilateMask(complement, width, height, radius);
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const nearEdge = x < radius || y < radius || x >= width - radius || y >= height - radius;
      out[index] = nearEdge && mask[index] ? 1 : dilated[index] ? 0 : 1;
    }
  }
  return out;
}

/**
 * Extrai a forma do balão dos pixels de um recorte em volta dele:
 * interior claro conectado (lóbulos vizinhos entram, balão vizinho
 * cortado na borda não), fechamento morfológico pra cobrir texto e
 * o contorno preto, preenchimento de furos e recorte justo.
 * Fora do balão = alfa 0: nada de fundo da página no zoom.
 * Null = nenhum interior claro convincente (quem chama usa elipse).
 */
export function balloonMaskFromPixels(
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
): BalloonShapeMask | null {
  if (width < 24 || height < 16 || data.length < width * height * 4) return null;
  const total = width * height;
  const light = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (min >= 185 && max - min <= 60) light[i] = 1;
  }

  interface Component {
    pixels: number[];
    minX: number; maxX: number; minY: number; maxY: number;
    touchesEdge: boolean;
  }
  const seen = new Uint8Array(total);
  const components: Component[] = [];
  const stack: number[] = [];
  for (let start = 0; start < total; start += 1) {
    if (!light[start] || seen[start]) continue;
    const component: Component = {
      pixels: [], minX: width, maxX: 0, minY: height, maxY: 0, touchesEdge: false,
    };
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length > 0) {
      const index = stack.pop() as number;
      const px = index % width;
      const py = (index / width) | 0;
      component.pixels.push(index);
      if (px < component.minX) component.minX = px;
      if (px > component.maxX) component.maxX = px;
      if (py < component.minY) component.minY = py;
      if (py > component.maxY) component.maxY = py;
      if (px <= 1 || py <= 1 || px >= width - 2 || py >= height - 2) component.touchesEdge = true;
      if (px > 0 && light[index - 1] && !seen[index - 1]) { seen[index - 1] = 1; stack.push(index - 1); }
      if (px < width - 1 && light[index + 1] && !seen[index + 1]) { seen[index + 1] = 1; stack.push(index + 1); }
      if (py > 0 && light[index - width] && !seen[index - width]) { seen[index - width] = 1; stack.push(index - width); }
      if (py < height - 1 && light[index + width] && !seen[index + width]) { seen[index + width] = 1; stack.push(index + width); }
    }
    if (component.pixels.length >= total * 0.01) components.push(component);
  }
  if (components.length === 0) return null;

  // O balão é o componente grande perto do centro do recorte;
  // vizinho cortado na borda e brilho de pele/fundo perdem.
  const centerX = width / 2;
  const centerY = height / 2;
  const score = (component: Component) => {
    const cx = (component.minX + component.maxX) / 2;
    const cy = (component.minY + component.maxY) / 2;
    const distance = Math.hypot((cx - centerX) / width, (cy - centerY) / height);
    return component.pixels.length * (component.touchesEdge ? 0.25 : 1) / (1 + distance * 6);
  };
  const primary = [...components].sort((a, b) => score(b) - score(a))[0];
  if (primary.pixels.length < total * 0.03) return null;

  const seed = new Uint8Array(total);
  const paint = (component: Component) => {
    for (const index of component.pixels) seed[index] = 1;
  };
  paint(primary);
  // Lóbulo irmão (o "MMM." colado no balão principal, separado só
  // pelo arco do contorno): grande, sem encostar na borda e com a
  // caixa encostando na do principal entra na mesma forma.
  const joinPadX = width * 0.08;
  const joinPadY = height * 0.12;
  for (const component of components) {
    if (component === primary || component.touchesEdge) continue;
    if (component.pixels.length < primary.pixels.length * 0.06) continue;
    const overlaps =
      component.minX <= primary.maxX + joinPadX && component.maxX >= primary.minX - joinPadX &&
      component.minY <= primary.maxY + joinPadY && component.maxY >= primary.minY - joinPadY;
    if (overlaps) paint(component);
  }

  // Fechamento cobre o texto e pontes finas; a dilatação final
  // inclui o contorno preto inteiro na forma.
  const closeRadius = Math.min(7, Math.max(2, Math.round(width * 0.012)));
  const outlineRadius = Math.min(5, Math.max(2, Math.round(width * 0.008)));
  const closed = erodeMask(dilateMask(seed, width, height, closeRadius), width, height, closeRadius);
  let mask = dilateMask(closed, width, height, outlineRadius);
  // A dilatação final só pode comer contorno (escuro/cinza), nunca
  // fundo colorido do quadro: sem franja azul/amarela em volta.
  const nearClosed = dilateMask(closed, width, height, 1);
  for (let i = 0; i < total; i += 1) {
    if (!mask[i] || closed[i] || nearClosed[i]) continue;
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max > 175 && max - min > 70) mask[i] = 0;
  }

  // Furos internos (texto grosso, arco entre lóbulos) viram forma:
  // só o exterior alcançável a partir das bordas fica transparente.
  const exterior = new Uint8Array(total);
  stack.length = 0;
  const pushExterior = (index: number) => {
    if (!mask[index] && !exterior[index]) { exterior[index] = 1; stack.push(index); }
  };
  for (let x = 0; x < width; x += 1) { pushExterior(x); pushExterior((height - 1) * width + x); }
  for (let y = 0; y < height; y += 1) { pushExterior(y * width); pushExterior(y * width + width - 1); }
  while (stack.length > 0) {
    const index = stack.pop() as number;
    const px = index % width;
    const py = (index / width) | 0;
    if (px > 0) pushExterior(index - 1);
    if (px < width - 1) pushExterior(index + 1);
    if (py > 0) pushExterior(index - width);
    if (py < height - 1) pushExterior(index + width);
  }
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (!exterior[index]) {
        mask[index] = 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  const trimWidth = maxX - minX + 1;
  const trimHeight = maxY - minY + 1;
  // Forma que cobre quase o recorte inteiro não é balão, é fundo.
  if (trimWidth > width * 0.98 && trimHeight > height * 0.98) return null;
  const alpha = new Uint8ClampedArray(trimWidth * trimHeight);
  for (let y = 0; y < trimHeight; y += 1) {
    for (let x = 0; x < trimWidth; x += 1) {
      alpha[y * trimWidth + x] = mask[(minY + y) * width + minX + x] ? 255 : 0;
    }
  }
  return { x: minX, y: minY, width: trimWidth, height: trimHeight, alpha };
}
