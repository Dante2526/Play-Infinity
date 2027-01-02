/**
 * Modo balão do leitor HQ/mangá: detecta balões de fala (regiões
 * claras/coloridas fechadas por contorno, com glifos reais dentro)
 * direto nos pixels da página, separa clusters 2D por watershed
 * geodésico (sem guilhotinar texto), ordena respeitando os quadros
 * (gutters) da página e permite reorganizar/remover/adicionar
 * manualmente. Sem OCR e sem servidor: a página já vem pelo nosso
 * proxy (mesma origem), então o canvas não é contaminado.
 *
 * Coordenadas sempre normalizadas 0..1 sobre a página.
 */

export interface BalloonLobeSeed {
  x: number;
  y: number;
  r: number;
}

export interface BalloonClip {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Semente geodésica 2D deste lóbulo e dos irmãos do cluster:
   *  separa pelo arco interno / pescoço real sem corte reto no texto. */
  target?: BalloonLobeSeed;
  peers?: BalloonLobeSeed[];
  /** Tamanho/centro esperados do balão NO RECORTE (pixels), só na
   *  extração do zoom: contém vazamento da máscara pra rede branca
   *  de calhas/arte ligada ao balão (print 2027-01-02 p.14: recorte
   *  branco gigante). Não é gravado no storage. */
  expectW?: number;
  expectH?: number;
  expectCx?: number;
  expectCy?: number;
}

export interface HqBalloon {
  id: string;
  /** Caixa do balão (fração da página). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** true = criado/ajustado pelo toque do leitor. */
  manual?: boolean;
  /** Lóbulo de cluster ligado: envelope + sementes geodésicas 2D
   *  para isolar só este lóbulo no zoom sem cortar letras. */
  clip?: BalloonClip;
}

// v7: falso grande (rede branca de calhas/arte) fora da contagem e
// máscara contida no tamanho do balão (prints 2027-01-02 p.13/14).
export const BALLOON_STORAGE_PREFIX = "pi:hq-balloons:v8:";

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

function normalizeSeed(raw: Partial<BalloonLobeSeed> | null | undefined): BalloonLobeSeed | undefined {
  if (!raw) return undefined;
  const x = Number(raw.x);
  const y = Number(raw.y);
  const r = Number(raw.r);
  if (![x, y, r].every(Number.isFinite) || r <= 0) return undefined;
  return { x: clamp01(x), y: clamp01(y), r: Math.min(1, Math.max(0.002, r)) };
}

export function normalizeBalloon(raw: Partial<HqBalloon> | null | undefined, fallbackId: string): HqBalloon | null {
  if (!raw) return null;
  const w = clamp01(Number(raw.w));
  const h = clamp01(Number(raw.h));
  if (!(w >= 0.03) || !(h >= 0.018)) return null;
  const x = Math.min(clamp01(Number(raw.x)), 1 - w);
  const y = Math.min(clamp01(Number(raw.y)), 1 - h);
  if (![x, y].every(Number.isFinite)) return null;
  const clipRaw = raw.clip;
  let clip: BalloonClip | undefined;
  if (
    clipRaw &&
    [clipRaw.x0, clipRaw.y0, clipRaw.x1, clipRaw.y1].every(Number.isFinite) &&
    clipRaw.x1 > clipRaw.x0 &&
    clipRaw.y1 > clipRaw.y0
  ) {
    const target = normalizeSeed(clipRaw.target);
    const peers = Array.isArray(clipRaw.peers)
      ? clipRaw.peers.map((p) => normalizeSeed(p)).filter((p): p is BalloonLobeSeed => Boolean(p)).slice(0, 8)
      : undefined;
    clip = {
      x0: clamp01(clipRaw.x0),
      y0: clamp01(clipRaw.y0),
      x1: clamp01(clipRaw.x1),
      y1: clamp01(clipRaw.y1),
      ...(target && peers && peers.length > 0 ? { target, peers } : {}),
    };
  }
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : fallbackId,
    x,
    y,
    w,
    h,
    manual: raw.manual === true || undefined,
    clip,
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
 * Ordem de leitura dentro de um quadro/página: agrupa por faixa vertical
 * (balões cujos centros estão próximos na vertical leem na mesma linha)
 * e ordena da esquerda pra direita (quadrinhos) ou direita pra esquerda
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

interface PanelRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Segmenta a página nos quadros (panels) por XY-cut recursivo sobre as
 * calhas pretas ou brancas da revista, para que todos os balões do
 * quadro esquerdo sejam lidos antes de pular pro quadro direito ao lado.
 */
function detectPagePanels(
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
  rtl: boolean,
): PanelRect[] {
  const isDark = (i: number) => Math.max(data[i], data[i + 1], data[i + 2]) <= 52;
  const isWhite = (i: number) => {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    return Math.min(r, g, b) >= 218 && Math.max(r, g, b) - Math.min(r, g, b) <= 28;
  };

  // Encontra a área útil interna à margem externa da página.
  const marginX = Math.round(width * 0.035);
  const marginY = Math.round(height * 0.025);
  const root: PanelRect = {
    x0: marginX,
    y0: marginY,
    x1: width - 1 - marginX,
    y1: height - 1 - marginY,
  };

  const rowIsGutter = (y: number, x0: number, x1: number): boolean => {
    const span = x1 - x0 + 1;
    if (span < 40) return false;
    const step = Math.max(1, Math.floor(span / 160));
    let total = 0;
    let dark = 0;
    let white = 0;
    for (let x = x0; x <= x1; x += step) {
      total += 1;
      const i = (y * width + x) * 4;
      if (isDark(i)) dark += 1;
      else if (isWhite(i)) white += 1;
    }
    return dark / total >= 0.82 || white / total >= 0.84;
  };

  const colIsGutter = (x: number, y0: number, y1: number): boolean => {
    const span = y1 - y0 + 1;
    if (span < 40) return false;
    const step = Math.max(1, Math.floor(span / 160));
    let total = 0;
    let dark = 0;
    let white = 0;
    for (let y = y0; y <= y1; y += step) {
      total += 1;
      const i = (y * width + x) * 4;
      if (isDark(i)) dark += 1;
      else if (isWhite(i)) white += 1;
    }
    return dark / total >= 0.82 || white / total >= 0.84;
  };

  const minPanelW = Math.round(width * 0.16);
  const minPanelH = Math.round(height * 0.12);
  const minGutterThick = Math.max(3, Math.round(Math.min(width, height) * 0.004));

  const splitRect = (rect: PanelRect, depth: number): PanelRect[] => {
    if (depth >= 4) return [rect];
    const rw = rect.x1 - rect.x0 + 1;
    const rh = rect.y1 - rect.y0 + 1;

    // 1. Tenta cortes horizontais (faixas de cima pra baixo).
    const hCuts: Array<[number, number]> = [];
    let runStart = -1;
    for (let y = rect.y0 + minPanelH; y <= rect.y1 - minPanelH; y += 1) {
      if (rowIsGutter(y, rect.x0 + 6, rect.x1 - 6)) {
        if (runStart < 0) runStart = y;
      } else if (runStart >= 0) {
        if (y - runStart >= minGutterThick) hCuts.push([runStart, y - 1]);
        runStart = -1;
      }
    }
    if (runStart >= 0 && rect.y1 - minPanelH - runStart + 1 >= minGutterThick) {
      hCuts.push([runStart, rect.y1 - minPanelH]);
    }
    if (hCuts.length > 0 && rh >= minPanelH * 2) {
      const sub: PanelRect[] = [];
      let prevY = rect.y0;
      for (const [g0, g1] of hCuts) {
        if (g0 - prevY >= minPanelH) {
          sub.push(...splitRect({ x0: rect.x0, y0: prevY, x1: rect.x1, y1: g0 - 1 }, depth + 1));
          prevY = g1 + 1;
        }
      }
      if (rect.y1 - prevY >= minPanelH) {
        sub.push(...splitRect({ x0: rect.x0, y0: prevY, x1: rect.x1, y1: rect.y1 }, depth + 1));
      }
      if (sub.length >= 2) return sub;
    }

    // 2. Tenta cortes verticais (colunas na ordem de leitura).
    const vCuts: Array<[number, number]> = [];
    runStart = -1;
    for (let x = rect.x0 + minPanelW; x <= rect.x1 - minPanelW; x += 1) {
      if (colIsGutter(x, rect.y0 + 6, rect.y1 - 6)) {
        if (runStart < 0) runStart = x;
      } else if (runStart >= 0) {
        if (x - runStart >= minGutterThick) vCuts.push([runStart, x - 1]);
        runStart = -1;
      }
    }
    if (runStart >= 0 && rect.x1 - minPanelW - runStart + 1 >= minGutterThick) {
      vCuts.push([runStart, rect.x1 - minPanelW]);
    }
    if (vCuts.length > 0 && rw >= minPanelW * 2) {
      const cols: PanelRect[] = [];
      let prevX = rect.x0;
      for (const [g0, g1] of vCuts) {
        if (g0 - prevX >= minPanelW) {
          cols.push({ x0: prevX, y0: rect.y0, x1: g0 - 1, y1: rect.y1 });
          prevX = g1 + 1;
        }
      }
      if (rect.x1 - prevX >= minPanelW) {
        cols.push({ x0: prevX, y0: rect.y0, x1: rect.x1, y1: rect.y1 });
      }
      if (cols.length >= 2) {
        const orderedCols = rtl ? [...cols].reverse() : cols;
        return orderedCols.flatMap((col) => splitRect(col, depth + 1));
      }
    }

    return [rect];
  };

  return splitRect(root, 0);
}

function sortBalloonsByPanels(
  balloons: HqBalloon[],
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
  rtl: boolean,
): HqBalloon[] {
  if (balloons.length <= 1) return balloons;
  const panels = detectPagePanels(data, width, height, rtl);
  if (panels.length <= 1) return sortBalloonsReadingOrder(balloons, rtl);

  const buckets: HqBalloon[][] = panels.map(() => []);
  for (const balloon of balloons) {
    const cx = (balloon.x + balloon.w / 2) * width;
    const cy = (balloon.y + balloon.h / 2) * height;
    let bestPanel = 0;
    let bestDist = Infinity;
    panels.forEach((panel, idx) => {
      const dx = cx < panel.x0 ? panel.x0 - cx : cx > panel.x1 ? cx - panel.x1 : 0;
      const dy = cy < panel.y0 ? panel.y0 - cy : cy > panel.y1 ? cy - panel.y1 : 0;
      const d = dx * dx + dy * dy;
      if (d < bestDist) {
        bestDist = d;
        bestPanel = idx;
      }
    });
    buckets[bestPanel].push(balloon);
  }
  return buckets.flatMap((bucket) => sortBalloonsReadingOrder(bucket, rtl));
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
 * Verifica se o candidato contém glifos reais de texto (letras = ilhas
 * de tinta totalmente cercadas pelo papel do balão, seja tinta preta,
 * vermelha, marrom ou azul). Elimina 100% de janelas/céu, reflexo de
 * rosto, pele, pelos brancos e brilhos mágicos sem texto.
 */
function hasEnclosedTextGlyphs(
  data: Uint8ClampedArray | number[],
  pageWidth: number,
  pageHeight: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  paperPred: (r: number, g: number, b: number) => boolean,
  invertDark = false,
): boolean {
  const bw = x1 - x0 + 1;
  const bh = y1 - y0 + 1;
  const total = bw * bh;
  if (bw < 14 || bh < 10) return false;

  const paper = new Uint8Array(total);
  let paperCount = 0;
  let lumSum = 0;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  for (let y = 0; y < bh; y += 1) {
    const rowOff = (y0 + y) * pageWidth + x0;
    for (let x = 0; x < bw; x += 1) {
      const pi = (rowOff + x) * 4;
      const r = data[pi];
      const g = data[pi + 1];
      const b = data[pi + 2];
      if (paperPred(r, g, b)) {
        paper[y * bw + x] = 1;
        paperCount += 1;
        lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
        rSum += r;
        gSum += g;
        bSum += b;
      }
    }
  }
  if (paperCount < total * (invertDark ? 0.52 : 0.3)) return false;
  const bgLum = lumSum / paperCount;
  const bgR = rSum / paperCount;
  const bgG = gSum / paperCount;
  const bgB = bSum / paperCount;

  const exterior = new Uint8Array(total);
  const queue = new Int32Array(total);
  let qHead = 0;
  let qTail = 0;
  const pushExt = (idx: number) => {
    if (!paper[idx] && !exterior[idx]) {
      exterior[idx] = 1;
      queue[qTail] = idx;
      qTail += 1;
    }
  };
  for (let x = 0; x < bw; x += 1) {
    pushExt(x);
    pushExt((bh - 1) * bw + x);
  }
  for (let y = 0; y < bh; y += 1) {
    pushExt(y * bw);
    pushExt(y * bw + bw - 1);
  }
  while (qHead < qTail) {
    const idx = queue[qHead];
    qHead += 1;
    const px = idx % bw;
    const py = (idx / bw) | 0;
    if (px > 0) pushExt(idx - 1);
    if (px < bw - 1) pushExt(idx + 1);
    if (py > 0) pushExt(idx - bw);
    if (py < bh - 1) pushExt(idx + bw);
  }

  const seen = new Uint8Array(total);
  let glyphUnits = 0;
  let charSizedUnits = 0;
  let inkPixels = 0;
  let wideLineGlyphs = 0;
  const wideLineRows: number[] = [];
  const glyphRows: Array<{ cy: number; gh: number; weight: number }> = [];
  // Altura mínima proporcional à resolução da página: elimina retícula
  // Ben-Day (2-5px em páginas de 1500px) mantendo fontes pequenas em 650-1050px.
  const minCharH = Math.max(4, Math.round(pageHeight * 0.0044));
  const maxCharH = invertDark
    ? Math.max(10, Math.min(26, Math.round(pageHeight * 0.024)))
    : Math.max(10, Math.min(40, Math.round(bh * 0.54)));
  const maxCharW = Math.max(18, Math.round(bw * 0.78));

  for (let start = 0; start < total; start += 1) {
    if (paper[start] || exterior[start] || seen[start]) continue;
    qHead = 0;
    qTail = 0;
    queue[qTail] = start;
    qTail += 1;
    seen[start] = 1;
    let count = 0;
    let maxContrast = 0;
    let gx0 = bw;
    let gx1 = 0;
    let gy0 = bh;
    let gy1 = 0;
    while (qHead < qTail) {
      const idx = queue[qHead];
      qHead += 1;
      count += 1;
      const cx = idx % bw;
      const cy = (idx / bw) | 0;
      if (cx < gx0) gx0 = cx;
      if (cx > gx1) gx1 = cx;
      if (cy < gy0) gy0 = cy;
      if (cy > gy1) gy1 = cy;
      const pi = ((y0 + cy) * pageWidth + (x0 + cx)) * 4;
      const r = data[pi];
      const g = data[pi + 1];
      const b = data[pi + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const contrast = invertDark
        ? lum - bgLum
        : Math.max(
            bgLum - lum,
            (bgR - r) * 0.75,
            (bgG - g) * 0.85,
            (bgB - b) * 0.75,
          );
      if (contrast > maxContrast) maxContrast = contrast;
      if (cx > 0 && !paper[idx - 1] && !exterior[idx - 1] && !seen[idx - 1]) {
        seen[idx - 1] = 1; queue[qTail] = idx - 1; qTail += 1;
      }
      if (cx < bw - 1 && !paper[idx + 1] && !exterior[idx + 1] && !seen[idx + 1]) {
        seen[idx + 1] = 1; queue[qTail] = idx + 1; qTail += 1;
      }
      if (cy > 0 && !paper[idx - bw] && !exterior[idx - bw] && !seen[idx - bw]) {
        seen[idx - bw] = 1; queue[qTail] = idx - bw; qTail += 1;
      }
      if (cy < bh - 1 && !paper[idx + bw] && !exterior[idx + bw] && !seen[idx + bw]) {
        seen[idx + bw] = 1; queue[qTail] = idx + bw; qTail += 1;
      }
    }
    const gw = gx1 - gx0 + 1;
    const gh = gy1 - gy0 + 1;
    if (count >= 2 && maxContrast >= (invertDark ? 70 : 48) && gh <= Math.max(8, bh * 0.65)) {
      if (gw >= bw * 0.28 && gh <= 4) {
        // Risco largo só conta como linha de texto fundida se estiver
        // DENTRO da caixa (borda de quadro encosta nas laterais),
        // não atravessar a caixa inteira e tiver densidade de tinta
        // compatível com letras fundidas — 2 riscos finos de arte/
        // calha não provam texto (auditoria v214, item 1).
        const interior = gx0 >= 2 && gx1 <= bw - 3;
        const density = count / (gw * gh);
        if (interior && gw <= bw * 0.94 && density >= 0.35) {
          wideLineGlyphs += 1;
          wideLineRows.push((gy0 + gy1) / 2);
          inkPixels += count;
        }
        continue;
      }
      if (count >= Math.max(4, minCharH) && gh >= minCharH - 1 && gh <= maxCharH && gw <= maxCharW) {
        if (gh >= 22 && gw >= 16 && count / (gw * gh) < 0.24) continue;
        // Em scans 650-700px, letras vizinhas da mesma palavra se fundem
        // horizontalmente (gw >> gh): conta o peso aproximado de letras na palavra.
        const wordChars = gw >= gh * 2.3 && gh <= 18
          ? Math.min(5, Math.max(2, Math.round(gw / Math.max(3.5, gh * 0.85))))
          : 1;
        glyphUnits += wordChars;
        inkPixels += count;
        if ((gh >= minCharH && gw >= 2) || (gh >= minCharH + 1 && count >= 5)) {
          charSizedUnits += wordChars;
          glyphRows.push({ cy: (gy0 + gy1) / 2, gh, weight: wordChars });
        }
      }
    }
  }

  // Atalho das linhas fundidas exige 3 linhas espaçadas como texto
  // (ou 2 linhas + glifos de verdade): 2 riscos sozinhos não bastam.
  if (inkPixels >= 16 && wideLineGlyphs >= 2) {
    const rows = [...wideLineRows].sort((a, b) => a - b);
    let spaced = rows.length > 0 ? 1 : 0;
    for (let i = 1; i < rows.length; i += 1) {
      if (rows[i] - rows[i - 1] >= 3) spaced += 1;
    }
    if (spaced >= 3 || (spaced >= 2 && glyphUnits >= 2)) return true;
  }
  if (glyphUnits < (invertDark ? 6 : 3) || charSizedUnits < (invertDark ? 5 : 3)) return false;

  let maxAligned = 0;
  for (let i = 0; i < glyphRows.length; i += 1) {
    let aligned = 0;
    const base = glyphRows[i];
    for (let j = 0; j < glyphRows.length; j += 1) {
      const tol = Math.max(4.5, Math.max(base.gh, glyphRows[j].gh) * 0.68);
      if (Math.abs(base.cy - glyphRows[j].cy) <= tol) aligned += glyphRows[j].weight;
    }
    if (aligned > maxAligned) maxAligned = aligned;
  }
  if (maxAligned < (invertDark ? 4 : 3)) return false;

  const inkRatio = inkPixels / paperCount;
  return invertDark
    ? inkRatio >= 0.03 && inkRatio <= 0.34 && inkPixels >= Math.max(36, total * 0.02)
    : inkRatio >= 0.012 && inkRatio <= 0.55 && inkPixels >= Math.max(16, total * 0.009);
}

/**
 * Gargalo do caminho mais largo (minimax path) em `dist` entre dois
 * picos. Dentro de um mesmo balão largo o caminho permanece largo; entre
 * dois lóbulos distintos ele obrigatoriamente passa pelo pescoço/sela.
 */
function widestPathBottleneck(
  dist: Float32Array,
  bw: number,
  bh: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const sw = Math.max(4, Math.ceil(bw / 2));
  const sh = Math.max(4, Math.ceil(bh / 2));
  const grid = new Float32Array(sw * sh);
  let maxVal = 0;
  for (let sy = 0; sy < sh; sy += 1) {
    const y0 = sy * 2;
    const y1 = Math.min(bh - 1, y0 + 1);
    for (let sx = 0; sx < sw; sx += 1) {
      const x0 = sx * 2;
      const x1 = Math.min(bw - 1, x0 + 1);
      const v = Math.max(
        dist[y0 * bw + x0],
        dist[y0 * bw + x1],
        dist[y1 * bw + x0],
        dist[y1 * bw + x1],
      );
      grid[sy * sw + sx] = v;
      if (v > maxVal) maxVal = v;
    }
  }
  if (maxVal <= 0) return 0;
  const startIdx = Math.min(sh - 1, Math.max(0, Math.floor(ay / 2))) * sw +
    Math.min(sw - 1, Math.max(0, Math.floor(ax / 2)));
  const endIdx = Math.min(sh - 1, Math.max(0, Math.floor(by / 2))) * sw +
    Math.min(sw - 1, Math.max(0, Math.floor(bx / 2)));
  if (startIdx === endIdx) return grid[startIdx];

  const BUCKETS = 64;
  const best = new Float32Array(sw * sh);
  best.fill(-1);
  const buckets: number[][] = Array.from({ length: BUCKETS + 1 }, () => []);
  const toBucket = (val: number) => Math.min(BUCKETS, Math.max(0, Math.round((val / maxVal) * BUCKETS)));

  best[startIdx] = grid[startIdx];
  buckets[toBucket(best[startIdx])].push(startIdx);

  for (let b = BUCKETS; b >= 0; b -= 1) {
    const bucket = buckets[b];
    while (bucket.length > 0) {
      const idx = bucket.pop() as number;
      const cur = best[idx];
      if (idx === endIdx) return cur;
      if (toBucket(cur) < b) continue;
      const sx = idx % sw;
      const sy = (idx / sw) | 0;
      const neighbors = [
        sx > 0 ? idx - 1 : -1,
        sx < sw - 1 ? idx + 1 : -1,
        sy > 0 ? idx - sw : -1,
        sy < sh - 1 ? idx + sw : -1,
        sx > 0 && sy > 0 ? idx - sw - 1 : -1,
        sx < sw - 1 && sy > 0 ? idx - sw + 1 : -1,
        sx > 0 && sy < sh - 1 ? idx + sw - 1 : -1,
        sx < sw - 1 && sy < sh - 1 ? idx + sw + 1 : -1,
      ];
      for (const next of neighbors) {
        if (next < 0 || grid[next] <= 0) continue;
        const cand = Math.min(cur, grid[next]);
        if (cand > best[next] + 1e-4) {
          best[next] = cand;
          buckets[toBucket(cand)].push(next);
        }
      }
    }
  }
  return Math.max(0, best[endIdx]);
}

/**
 * Meyer's Priority Watershed (96 baldes em ordem decrescente de `dist`):
 * preenche primeiro o interior largo de cada balão e só entra nos
 * pescoços estreitos no final, fazendo as frentes se encontrarem
 * EXATAMENTE no ponto mais estreito entre dois balões (nunca no ponto
 * médio nem invadindo o balão vizinho ou calha diagonal).
 */
function geodesicWatershedLabels(
  domain: Uint8Array,
  bw: number,
  bh: number,
  seeds: Array<{ x: number; y: number; r: number; barrier?: boolean }>,
): Int16Array {
  const total = bw * bh;
  const labels = new Int16Array(total);
  labels.fill(-1);
  if (seeds.length === 0) return labels;

  const dist = chamferDistance(domain, bw, bh);
  let maxD = 0;
  for (let i = 0; i < total; i += 1) if (dist[i] > maxD) maxD = dist[i];
  if (maxD <= 0) return labels;

  const BUCKETS = 96;
  const buckets: number[][] = Array.from({ length: BUCKETS + 1 }, () => []);
  const toBucket = (val: number) => Math.min(BUCKETS, Math.max(0, Math.round((val / maxD) * BUCKETS)));

  seeds.forEach((seed, sIdx) => {
    // Peer fora do recorte já está separado: clampear na borda e
    // plantar a label dele dentro do balão alvo arrancava uma
    // "mordida" semicircular na lateral (prints p.13, balões 4/5).
    if (sIdx > 0 && (seed.x < 0 || seed.x >= bw || seed.y < 0 || seed.y >= bh)) return;
    const sx = Math.min(bw - 1, Math.max(0, Math.round(seed.x)));
    const sy = Math.min(bh - 1, Math.max(0, Math.round(seed.y)));
    // Peer/barreira só planta se cair (quase) dentro do domínio:
    // peer separado por contorno preto não precisa de watershed, e
    // procurar longe achava a borda do alvo e inundava pra dentro.
    // Barreira tem folga um pouco maior (rede de calhas estreita),
    // mas nunca alcança a borda do balão esperado.
    const sr = sIdx === 0
      ? Math.max(4, Math.round(seed.r * 0.45))
      : seed.barrier
        ? 8
        : 3;
    let bestIdx = -1;
    let bestD = -1;
    for (let y = Math.max(0, sy - sr); y <= Math.min(bh - 1, sy + sr); y += 1) {
      for (let x = Math.max(0, sx - sr); x <= Math.min(bw - 1, sx + sr); x += 1) {
        const idx = y * bw + x;
        if (!domain[idx] || labels[idx] >= 0) continue;
        if (dist[idx] > bestD) {
          bestD = dist[idx];
          bestIdx = idx;
        }
      }
    }
    if (bestIdx < 0 && sIdx === 0) {
      const wr = Math.max(12, Math.round(seed.r * 1.4));
      let bestDist2 = Infinity;
      for (let y = Math.max(0, sy - wr); y <= Math.min(bh - 1, sy + wr); y += 1) {
        for (let x = Math.max(0, sx - wr); x <= Math.min(bw - 1, sx + wr); x += 1) {
          const idx = y * bw + x;
          if (!domain[idx] || labels[idx] >= 0) continue;
          const d2 = (x - seed.x) ** 2 + (y - seed.y) ** 2;
          if (d2 < bestDist2) {
            bestDist2 = d2;
            bestIdx = idx;
          }
        }
      }
    }
    if (bestIdx >= 0 && labels[bestIdx] < 0) {
      labels[bestIdx] = sIdx;
      buckets[toBucket(dist[bestIdx])].push(bestIdx);
    }
  });

  for (let b = BUCKETS; b >= 0; b -= 1) {
    const queue = buckets[b];
    let head = 0;
    while (head < queue.length) {
      const idx = queue[head];
      head += 1;
      const lbl = labels[idx];
      const px = idx % bw;
      const py = (idx / bw) | 0;
      if (px > 0 && domain[idx - 1] && labels[idx - 1] < 0) {
        labels[idx - 1] = lbl;
        buckets[Math.min(b, toBucket(dist[idx - 1]))].push(idx - 1);
      }
      if (px < bw - 1 && domain[idx + 1] && labels[idx + 1] < 0) {
        labels[idx + 1] = lbl;
        buckets[Math.min(b, toBucket(dist[idx + 1]))].push(idx + 1);
      }
      if (py > 0 && domain[idx - bw] && labels[idx - bw] < 0) {
        labels[idx - bw] = lbl;
        buckets[Math.min(b, toBucket(dist[idx - bw]))].push(idx - bw);
      }
      if (py < bh - 1 && domain[idx + bw] && labels[idx + bw] < 0) {
        labels[idx + bw] = lbl;
        buckets[Math.min(b, toBucket(dist[idx + bw]))].push(idx + bw);
      }
    }
  }
  return labels;
}

function chamferDistance(mask: Uint8Array, bw: number, bh: number): Float32Array {
  const total = bw * bh;
  const dist = new Float32Array(total);
  const INF = 1e6;
  for (let i = 0; i < total; i += 1) dist[i] = mask[i] ? INF : 0;
  for (let y = 0; y < bh; y += 1) {
    for (let x = 0; x < bw; x += 1) {
      const i = y * bw + x;
      if (!dist[i]) continue;
      let best = dist[i];
      if (x > 0) best = Math.min(best, dist[i - 1] + 1);
      if (y > 0) best = Math.min(best, dist[i - bw] + 1);
      if (x > 0 && y > 0) best = Math.min(best, dist[i - bw - 1] + 1.4142);
      if (x < bw - 1 && y > 0) best = Math.min(best, dist[i - bw + 1] + 1.4142);
      dist[i] = best;
    }
  }
  for (let y = bh - 1; y >= 0; y -= 1) {
    for (let x = bw - 1; x >= 0; x -= 1) {
      const i = y * bw + x;
      if (!dist[i]) continue;
      let best = dist[i];
      if (x < bw - 1) best = Math.min(best, dist[i + 1] + 1);
      if (y < bh - 1) best = Math.min(best, dist[i + bw] + 1);
      if (x < bw - 1 && y < bh - 1) best = Math.min(best, dist[i + bw + 1] + 1.4142);
      if (x > 0 && y < bh - 1) best = Math.min(best, dist[i + bw - 1] + 1.4142);
      dist[i] = best;
    }
  }
  return dist;
}

export function detectBalloonsFromPixels(
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
  rtl = false,
): HqBalloon[] {
  if (width < 40 || height < 40 || data.length < width * height * 4) return [];
  const total = width * height;
  const light = new Uint8Array(total);
  const caption = new Uint8Array(total);
  const captionPink = new Uint8Array(total);
  const captionDark = new Uint8Array(total);
  const border = new Uint8Array(total);
  const lightBorder = new Uint8Array(total);

  const isYellowFill = (r: number, g: number, b: number) =>
    (r >= 180 && g >= 135 && b <= 98 && r - b >= 102 && g - b >= 50) ||
    (r >= 205 && g >= 195 && b <= 162 && r - b >= 68 && g - b >= 58 && Math.abs(r - g) <= 36);
  const isPinkFill = (r: number, g: number, b: number) => {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return r >= 205 && g >= 145 && b >= 145 && r - g >= 14 && r - b >= 14 && max - min <= 105;
  };
  const isWhiteFill = (r: number, g: number, b: number) => {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return (min >= 200 && max - min <= 44) || (r >= 224 && g >= 216 && b >= 186 && r >= g && g >= b && r - b <= 48);
  };
  // Caixa/balão preto neutro (evita pegar quadros inteiros escuros esverdeados/azulados).
  const isDarkBoxFill = (r: number, g: number, b: number) => {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    return max <= 54 && max - min <= 22;
  };

  for (let i = 0; i < total; i += 1) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const max = Math.max(r, g, b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    if (isYellowFill(r, g, b)) caption[i] = 1;
    if (isPinkFill(r, g, b)) captionPink[i] = 1;
    if (isDarkBoxFill(r, g, b)) captionDark[i] = 1;
    if (isWhiteFill(r, g, b) && !caption[i]) light[i] = 1;
    if (
      max <= 140 ||
      (r >= 115 && r - g >= 55 && r - b >= 55) ||
      (r >= 135 && g >= 70 && b <= 50 && r - b >= 90 && lum <= 155)
    ) {
      border[i] = 1;
    }
    if (lum >= 115) lightBorder[i] = 1;
  }

  const severRadius = Math.min(14, Math.max(3, Math.round(width * 0.011)));
  const captionSever = Math.min(5, Math.max(2, Math.round(severRadius * 0.34)));

  const safeClose = (mask: Uint8Array, blockMask?: Uint8Array): Uint8Array => {
    const filled = fillMaskHoles(mask, width, height, Math.round(total * 0.035));
    const tinyClosed = erodeMask(dilateMask(filled, width, height, 2), width, height, 2);
    if (blockMask) {
      for (let i = 0; i < total; i += 1) {
        if (blockMask[i] && !mask[i]) tinyClosed[i] = 0;
      }
    }
    return fillMaskHoles(tinyClosed, width, height, Math.round(total * 0.035));
  };
  const closedLight = safeClose(light, border);

  interface Candidate {
    balloon: HqBalloon;
    areaFrac: number;
    paperFrac: number;
    kind: "balloon" | "caption" | "caption-pink" | "caption-dark" | "small";
  }
  interface ScanOpts {
    minFill?: number;
    minRing?: number;
    minAspect?: number;
    maxAreaFrac?: number;
    maxWFrac?: number;
    maxHFrac?: number;
    invertDark?: boolean;
    paperPred: (r: number, g: number, b: number) => boolean;
  }

  const scanMask = (
    closed: Uint8Array,
    kind: Candidate["kind"],
    sever: number,
    opts: ScanOpts,
  ): Candidate[] => {
    const found: Candidate[] = [];
    const core = erodeMask(closed, width, height, sever);
    const seen = new Uint8Array(total);
    const stack: number[] = [];
    for (let start = 0; start < total; start += 1) {
      if (!core[start] || seen[start]) continue;
      let minX = width;
      let maxX = 0;
      let minY = height;
      let maxY = 0;
      let coreCount = 0;
      const boundary: number[] = [];
      stack.length = 0;
      stack.push(start);
      seen[start] = 1;
      while (stack.length > 0) {
        const index = stack.pop() as number;
        coreCount += 1;
        const px = index % width;
        const py = (index / width) | 0;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        if (
          (px > 0 && !core[index - 1]) ||
          (px < width - 1 && !core[index + 1]) ||
          (py > 0 && !core[index - width]) ||
          (py < height - 1 && !core[index + width])
        ) {
          boundary.push(index);
        }
        if (px > 0 && core[index - 1] && !seen[index - 1]) { seen[index - 1] = 1; stack.push(index - 1); }
        if (px < width - 1 && core[index + 1] && !seen[index + 1]) { seen[index + 1] = 1; stack.push(index + 1); }
        if (py > 0 && core[index - width] && !seen[index - width]) { seen[index - width] = 1; stack.push(index - width); }
        if (py < height - 1 && core[index + width] && !seen[index + width]) { seen[index + width] = 1; stack.push(index + width); }
      }
      if (coreCount < 10) continue;
      minX = Math.max(0, minX - sever);
      minY = Math.max(0, minY - sever);
      maxX = Math.min(width - 1, maxX + sever);
      maxY = Math.min(height - 1, maxY + sever);
      const boxW = maxX - minX + 1;
      const boxH = maxY - minY + 1;
      let closedArea = 0;
      let paperArea = 0;
      for (let y = minY; y <= maxY; y += 1) {
        const row = y * width;
        for (let x = minX; x <= maxX; x += 1) {
          if (closed[row + x]) closedArea += 1;
          const pi = (row + x) * 4;
          if (opts.paperPred(data[pi], data[pi + 1], data[pi + 2])) paperArea += 1;
        }
      }
      const areaFrac = closedArea / total;
      const wFrac = boxW / width;
      const hFrac = boxH / height;
      const fill = closedArea / (boxW * boxH);
      if (areaFrac < 0.00035 || areaFrac > (opts.maxAreaFrac ?? 0.16)) continue;
      if (wFrac < 0.036 || wFrac > (opts.maxWFrac ?? 0.78) || hFrac < 0.015 || hFrac > (opts.maxHFrac ?? 0.46)) continue;
      const minFill = opts.minFill ?? (kind === "balloon" ? 0.48 : 0.72);
      if (fill < minFill) continue;
      // Papel de verdade dentro da caixa: balão/caixa é região cheia
      // (elipse ~0,65 da caixa, caixa ~0,85). Área branca de arte
      // (janela/fundo do quadro com cacos escuros) e onomatopeia
      // (traços de letra soltos) têm papel cru baixo — o fechamento
      // morfológico enchia os buracos e elas viravam balão fantasma
      // na contagem (print 2027-01-02: fundo branco 0,49 vs balões
      // reais 0,65+). Candidato grande exige papel de balão mesmo.
      const paperFrac = paperArea / (boxW * boxH);
      const defaultMinAspect = kind === "caption" ? 1.05 : (rtl ? 0.32 : 0.48);
      if (boxW / boxH < (opts.minAspect ?? defaultMinAspect) || boxW / boxH > 9.5) continue;

      if (!hasEnclosedTextGlyphs(data, width, height, minX, minY, maxX, maxY, opts.paperPred, opts.invertDark === true)) {
        continue;
      }

      let ringTotal = 0;
      let ringHit = 0;
      const ringMask = opts.invertDark ? lightBorder : border;
      const reach = sever + Math.max(3, Math.round(width * 0.006));
      const step = Math.max(1, Math.floor(boundary.length / 260));
      for (let i = 0; i < boundary.length; i += step) {
        const index = boundary[i];
        const px = index % width;
        const py = (index / width) | 0;
        ringTotal += 1;
        let nearBorder = false;
        for (let d = 1; d <= reach && !nearBorder; d += 1) {
          const probes: Array<[number, number]> = [
            [px - d, py], [px + d, py], [px, py - d], [px, py + d],
            [px - d, py - d], [px + d, py - d], [px - d, py + d], [px + d, py + d],
          ];
          for (const [qx, qy] of probes) {
            if (qx >= 0 && qx < width && qy >= 0 && qy < height && ringMask[qy * width + qx]) {
              nearBorder = true;
              break;
            }
          }
        }
        if (nearBorder) ringHit += 1;
      }
      const effectiveMinRing = (kind === "caption" || kind === "caption-pink") && fill >= 0.78
        ? 0.2
        : (opts.minRing ?? 0.54);
      if (ringTotal === 0 || ringHit / ringTotal < effectiveMinRing) continue;

      const padX = boxW * 0.07;
      const padY = boxH * 0.12;
      const balloon = normalizeBalloon({
        id: `auto-${kind}-${found.length}-${Math.round(minX)}-${Math.round(minY)}`,
        x: (minX - padX) / width,
        y: (minY - padY) / height,
        w: (boxW + padX * 2) / width,
        h: (boxH + padY * 2) / height,
      }, `auto-${found.length}`);
      if (balloon) found.push({ balloon, areaFrac, paperFrac, kind });
    }
    return found;
  };

  const splitLobes = (candidate: Candidate): HqBalloon[] | null => {
    const box = candidate.balloon;
    if (candidate.kind !== "balloon") return [box];
    const innerW = box.w / 1.14;
    const innerH = box.h / 1.24;
    const innerX0 = Math.round((box.x + (box.w - innerW) / 2) * width);
    const innerY0 = Math.round((box.y + (box.h - innerH) / 2) * height);
    const innerX1 = Math.round((box.x + (box.w + innerW) / 2) * width);
    const innerY1 = Math.round((box.y + (box.h + innerH) / 2) * height);
    const regionPad = Math.round(width * 0.04);
    const x0 = Math.max(0, innerX0 - regionPad);
    const y0 = Math.max(0, innerY0 - regionPad);
    const x1 = Math.min(width - 1, innerX1 + regionPad);
    const y1 = Math.min(height - 1, innerY1 + regionPad);
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (bw < 60 || bh < 48) return [box];

    const rawRegion = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y += 1) {
      for (let x = 0; x < bw; x += 1) {
        rawRegion[y * bw + x] = light[(y0 + y) * width + x0 + x];
      }
    }
    const filledRegion = fillMaskHoles(rawRegion, bw, bh, Math.round(bw * bh * 0.28));
    const dist = chamferDistance(filledRegion, bw, bh);

    let maxDist = 0;
    for (let i = 0; i < dist.length; i += 1) {
      const px = i % bw;
      const py = (i / bw) | 0;
      if (x0 + px < innerX0 || x0 + px > innerX1 || y0 + py < innerY0 || y0 + py > innerY1) continue;
      if (dist[i] > maxDist) maxDist = dist[i];
    }
    const peakFloor = Math.max(width * 0.015, Math.min(width * 0.023, maxDist * 0.36));
    const peaks: Array<{ x: number; y: number; d: number }> = [];
    const order = Array.from(dist.keys()).sort((a, b) => dist[b] - dist[a]);

    for (const i of order) {
      if (dist[i] < peakFloor || peaks.length >= 6) break;
      const px = i % bw;
      const py = (i / bw) | 0;
      if (x0 + px < innerX0 || x0 + px > innerX1 || y0 + py < innerY0 || y0 + py > innerY1) continue;

      const localR = Math.max(6, Math.round(dist[i] * 0.85));
      let shoulder = false;
      for (let dy = -localR; dy <= localR && !shoulder; dy += 2) {
        for (let dx = -localR; dx <= localR; dx += 2) {
          if (dx * dx + dy * dy > localR * localR) continue;
          const qx = px + dx;
          const qy = py + dy;
          if (qx < 0 || qy < 0 || qx >= bw || qy >= bh) continue;
          if (dist[qy * bw + qx] > dist[i] * 1.05) {
            shoulder = true;
            break;
          }
        }
      }
      if (shoulder) continue;

      const sameLobe = peaks.some((peak) => {
        const dx = Math.abs(peak.x - px);
        const dy = Math.abs(peak.y - py);
        const sep = Math.hypot(dx, dy);
        const minR = Math.min(peak.d, dist[i]);
        if (sep < Math.max(width * 0.03, minR * 1.25)) return true;
        const bottleneck = widestPathBottleneck(dist, bw, bh, peak.x, peak.y, px, py);
        const maxRatio = dy > dx * 0.72 ? 0.78 : 0.56;
        return bottleneck > minR * maxRatio;
      });
      if (sameLobe) continue;
      peaks.push({ x: px, y: py, d: dist[i] });
    }
    if (peaks.length < 2) return [box];

    const seeds = peaks.map((p) => ({ x: p.x, y: p.y, r: p.d }));
    const labels = geodesicWatershedLabels(filledRegion, bw, bh, seeds);
    const boxes = peaks.map(() => ({ minX: bw, maxX: -1, minY: bh, maxY: -1, count: 0 }));
    for (let y = 0; y < bh; y += 1) {
      if (y0 + y < innerY0 || y0 + y > innerY1) continue;
      for (let x = 0; x < bw; x += 1) {
        if (x0 + x < innerX0 || x0 + x > innerX1) continue;
        const lbl = labels[y * bw + x];
        if (lbl < 0) continue;
        const target = boxes[lbl];
        target.count += 1;
        if (x < target.minX) target.minX = x;
        if (x > target.maxX) target.maxX = x;
        if (y < target.minY) target.minY = y;
        if (y > target.maxY) target.maxY = y;
      }
    }

    const validIndices: number[] = [];
    boxes.forEach((sub, idx) => {
      if (sub.maxX < sub.minX || sub.count < total * 0.0005) return;
      const subW = sub.maxX - sub.minX + 1;
      const subH = sub.maxY - sub.minY + 1;
      if (subW / width < 0.036 || subH / height < 0.015) return;
      // Lóbulo de verdade é forma cheia (elipse/caixa ~0,55+ da caixa);
      // pedaço de rede branca de calhas/arte é ramificado e vazio.
      if (sub.count / (subW * subH) < 0.4) return;
      // Papel cru por lóbulo (não só no candidato inteiro): lóbulo
      // de rede/arte com glifos emprestados do vizinho tem papel
      // baixo na própria caixa e não vira balão.
      let lobePaper = 0;
      for (let yy = sub.minY; yy <= sub.maxY; yy += 1) {
        for (let xx = sub.minX; xx <= sub.maxX; xx += 1) {
          if (rawRegion[yy * bw + xx]) lobePaper += 1;
        }
      }
      if (lobePaper / (subW * subH) < 0.38) return;
      if (!hasEnclosedTextGlyphs(
        data,
        width,
        height,
        Math.max(0, x0 + sub.minX - 2),
        Math.max(0, y0 + sub.minY - 2),
        Math.min(width - 1, x0 + sub.maxX + 2),
        Math.min(height - 1, y0 + sub.maxY + 2),
        isWhiteFill,
      )) {
        return;
      }
      validIndices.push(idx);
    });
    if (validIndices.length < 2) return candidate.paperFrac < 0.54 ? null : [box];

    const finalSeeds = validIndices.map((idx) => ({ x: peaks[idx].x, y: peaks[idx].y, r: peaks[idx].d }));
    const finalLabels = validIndices.length === peaks.length
      ? labels
      : geodesicWatershedLabels(filledRegion, bw, bh, finalSeeds);
    const finalBoxes = finalSeeds.map(() => ({ minX: bw, maxX: -1, minY: bh, maxY: -1, count: 0 }));
    for (let y = 0; y < bh; y += 1) {
      if (y0 + y < innerY0 || y0 + y > innerY1) continue;
      for (let x = 0; x < bw; x += 1) {
        if (x0 + x < innerX0 || x0 + x > innerX1) continue;
        const lbl = finalLabels[y * bw + x];
        if (lbl < 0) continue;
        const target = finalBoxes[lbl];
        target.count += 1;
        if (x < target.minX) target.minX = x;
        if (x > target.maxX) target.maxX = x;
        if (y < target.minY) target.minY = y;
        if (y > target.maxY) target.maxY = y;
      }
    }

    const pageSeeds: BalloonLobeSeed[] = finalSeeds.map((s) => ({
      x: clamp01((x0 + s.x) / width),
      y: clamp01((y0 + s.y) / height),
      r: Math.max(0.004, s.r / width),
    }));

    const lobes: HqBalloon[] = [];
    finalBoxes.forEach((sub, idx) => {
      if (sub.maxX < sub.minX) return;
      const subW = sub.maxX - sub.minX + 1;
      const subH = sub.maxY - sub.minY + 1;
      const padX = Math.max(4, subW * 0.08);
      const padY = Math.max(4, subH * 0.13);
      const lx = (x0 + sub.minX - padX) / width;
      const ly = (y0 + sub.minY - padY) / height;
      const lw = (subW + padX * 2) / width;
      const lh = (subH + padY * 2) / height;
      const clip: BalloonClip = {
        x0: 0,
        y0: 0,
        x1: 1,
        y1: 1,
        target: pageSeeds[idx],
        peers: pageSeeds.filter((_, pIdx) => pIdx !== idx),
      };
      const lobe = normalizeBalloon({
        id: `${box.id}-lobe-${idx}`,
        x: lx,
        y: ly,
        w: lw,
        h: lh,
        clip,
      }, box.id);
      if (lobe) lobes.push(lobe);
    });
    return lobes.length >= 2 ? lobes : candidate.paperFrac < 0.54 ? null : [box];
  };

  const base = [
    ...scanMask(closedLight, "balloon", severRadius, { paperPred: (r, g, b) => isWhiteFill(r, g, b) || isPinkFill(r, g, b) }),
    ...scanMask(safeClose(caption), "caption", captionSever, { paperPred: isYellowFill }),
    ...scanMask(safeClose(captionPink), "caption-pink", captionSever, { minFill: 0.72, minAspect: 1.15, paperPred: isPinkFill }),
    ...scanMask(safeClose(captionDark, lightBorder), "caption-dark", captionSever, {
      minFill: 0.72,
      minRing: 0.56,
      minAspect: 0.85,
      maxAreaFrac: 0.055,
      maxWFrac: 0.44,
      maxHFrac: 0.19,
      invertDark: true,
      paperPred: isDarkBoxFill,
    }),
  ];
  const small = scanMask(closedLight, "small", captionSever, {
    minFill: 0.58,
    minRing: 0.58,
    paperPred: (r, g, b) => isWhiteFill(r, g, b) || isPinkFill(r, g, b),
  });

  const overlapsExisting = (balloon: HqBalloon, list: HqBalloon[]) =>
    list.some((other) => {
      const overlapW = Math.min(balloon.x + balloon.w, other.x + other.w) - Math.max(balloon.x, other.x);
      const overlapH = Math.min(balloon.y + balloon.h, other.y + other.h) - Math.max(balloon.y, other.y);
      if (overlapW <= 0 || overlapH <= 0) return false;
      const smaller = Math.min(balloon.w * balloon.h, other.w * other.h);
      return overlapW * overlapH > smaller * 0.52;
    });

  const found: HqBalloon[] = [];
  for (const candidate of base) {
    // Falso grande: candidato enorme sem papel de balão é rede de
    // calhas/fundo de arte, mesmo que separe em "lóbulos" com glifos
    // dos balões reais vizinhos dentro da caixa.
    if (
      candidate.areaFrac > 0.045 &&
      (candidate.balloon.w > 0.62 || candidate.balloon.h > 0.34) &&
      candidate.paperFrac < 0.6
    ) {
      continue;
    }
    const lobes = splitLobes(candidate);
    if (!lobes) continue;
    // Cluster ligado de balões reais tem papel baixo na caixa do
    // conjunto (vãos de arte entre lóbulos), mas cada lóbulo é balão
    // de verdade: a trava de papel só barra candidato que NÃO se
    // separou em lóbulos (fundo branco de arte, onomatopeia).
    if (lobes.length < 2) {
      const minPaperFrac = candidate.kind === "balloon" || candidate.kind === "small"
        ? (candidate.areaFrac > 0.01 ? 0.54 : 0.46)
        : 0.55;
      if (candidate.paperFrac < minPaperFrac) continue;
    }
    found.push(...lobes);
  }
  for (const candidate of small) {
    if (candidate.paperFrac < 0.46) continue;
    if (!overlapsExisting(candidate.balloon, found)) found.push(candidate.balloon);
  }

  const deduped = found.filter((balloon, index) =>
    !found.some((other, otherIndex) => {
      if (otherIndex === index) return false;
      const overlapW = Math.min(balloon.x + balloon.w, other.x + other.w) - Math.max(balloon.x, other.x);
      const overlapH = Math.min(balloon.y + balloon.h, other.y + other.h) - Math.max(balloon.y, other.y);
      if (overlapW <= 0 || overlapH <= 0) return false;
      const overlap = overlapW * overlapH;
      const areaA = balloon.w * balloon.h;
      const areaB = other.w * other.h;
      const smaller = Math.min(areaA, areaB);
      // Duplicado grande sobre balão real (rede branca em volta dele,
      // print p.14): sobreposição alta + área bem maior = fica o menor.
      return (
        (overlap > smaller * 0.72 && (areaB > areaA || (areaB === areaA && otherIndex < index))) ||
        (overlap > smaller * 0.55 && areaA > areaB * 1.6)
      );
    }),
  );

  // Registra balões vizinhos próximos como `peers` geodésicos mesmo quando
  // a cauda fina que os ligava foi rompida pela erosão: impede que o zoom
  // siga uma cauda longa e engula os balões de baixo (ex. p.5 #4 -> #5..#7).
  const ordered = sortBalloonsByPanels(deduped.slice(0, 60), data, width, height, rtl);
  return ordered.map((b, idx) => {
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    const mySeed: BalloonLobeSeed = b.clip?.target ?? {
      x: clamp01(cx),
      y: clamp01(cy),
      r: Math.max(0.006, Math.min(b.w, b.h * (height / width)) * 0.36),
    };
    const existingPeers = b.clip?.peers ?? [];
    const nearbyPeers: BalloonLobeSeed[] = [...existingPeers];
    ordered.forEach((other, oIdx) => {
      if (oIdx === idx) return;
      const gapX = Math.max(0, Math.max(b.x - (other.x + other.w), other.x - (b.x + b.w)));
      const gapY = Math.max(0, Math.max(b.y - (other.y + other.h), other.y - (b.y + b.h)));
      if (gapX > 0.14 || gapY > 0.16) return;
      const ocx = other.x + other.w / 2;
      const ocy = other.y + other.h / 2;
      const oSeed: BalloonLobeSeed = other.clip?.target ?? {
        x: clamp01(ocx),
        y: clamp01(ocy),
        r: Math.max(0.006, Math.min(other.w, other.h * (height / width)) * 0.36),
      };
      if (!nearbyPeers.some((p) => Math.hypot(p.x - oSeed.x, p.y - oSeed.y) < 0.015)) {
        nearbyPeers.push(oSeed);
      }
    });
    if (nearbyPeers.length === 0) return b;
    const baseClip = b.clip ?? { x0: 0, y0: 0, x1: 1, y1: 1 };
    return {
      ...b,
      clip: {
        ...baseClip,
        target: mySeed,
        peers: nearbyPeers.slice(0, 8),
      },
    };
  });
}

/** Analisa a página em resolução alta: Webtoons/mangás altos mantêm
 *  teto generoso de altura pra não afinar contornos. Null = não deu. */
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
    const scale = Math.min(1, 1600 / image.naturalWidth, 3600 / image.naturalHeight);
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
  /** Alfa por pixel do recorte justo (255 dentro, parcial na borda). */
  alpha: Uint8ClampedArray;
  /**
   * Máscara cheia (1 dentro, incluindo o pixel de borda) pro contorno
   * vetorial: o alfa raster é erodido (165 na borda) pro fallback, e
   * depender dele no threshold deixava a forma a um ajuste de distância
   * de perder o pixel externo e achatar trecho fino.
   */
  shape: Uint8Array;
  /**
   * 1 onde a borda da máscara encosta em outro lóbulo do watershed
   * (splitLabels > 0): é corte entre balões colados, não forma natural
   * — a suavização arredonda ali sem trava de pontinha.
   */
  cutEdges: Uint8Array;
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
 * Dilatação/erosão CIRCULARES por campo de distância (chamfer):
 * o kernel quadrado de dilateMask/erodeMask transformava curvas e
 * junções da máscara final em segmentos retos e quinas de 90°
 * (prints 2027-01-02 p.17/21). dist <= r é disco de verdade.
 */
function dilateMaskCircular(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return new Uint8Array(mask);
  const outside = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) outside[i] = mask[i] ? 0 : 1;
  const dist = chamferDistance(outside, width, height);
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i += 1) out[i] = mask[i] || dist[i] <= radius ? 1 : 0;
  return out;
}

function erodeMaskCircular(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  if (radius <= 0) return new Uint8Array(mask);
  const dist = chamferDistance(mask, width, height);
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      const nearEdge = x < radius || y < radius || x >= width - radius || y >= height - radius;
      out[index] = mask[index] && (nearEdge || dist[index] > radius) ? 1 : 0;
    }
  }
  return out;
}

/**
 * Preenche furos internos da máscara até maxHoleArea pixels.
 * Furo = região fora da máscara que não alcança a borda.
 */
function fillMaskHoles(mask: Uint8Array, width: number, height: number, maxHoleArea: number): Uint8Array {
  const total = width * height;
  const exterior = new Uint8Array(total);
  const stack: number[] = [];
  const push = (index: number) => {
    if (!mask[index] && !exterior[index]) { exterior[index] = 1; stack.push(index); }
  };
  for (let x = 0; x < width; x += 1) { push(x); push((height - 1) * width + x); }
  for (let y = 0; y < height; y += 1) { push(y * width); push(y * width + width - 1); }
  while (stack.length > 0) {
    const index = stack.pop() as number;
    const px = index % width;
    const py = (index / width) | 0;
    if (px > 0) push(index - 1);
    if (px < width - 1) push(index + 1);
    if (py > 0) push(index - width);
    if (py < height - 1) push(index + width);
  }
  const out = new Uint8Array(mask);
  const seen = new Uint8Array(total);
  for (let start = 0; start < total; start += 1) {
    if (mask[start] || exterior[start] || seen[start]) continue;
    const hole: number[] = [];
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length > 0) {
      const index = stack.pop() as number;
      hole.push(index);
      const px = index % width;
      const py = (index / width) | 0;
      const visit = (next: number) => {
        if (!mask[next] && !exterior[next] && !seen[next]) { seen[next] = 1; stack.push(next); }
      };
      if (px > 0) visit(index - 1);
      if (px < width - 1) visit(index + 1);
      if (py > 0) visit(index - width);
      if (py < height - 1) visit(index + width);
    }
    if (hole.length <= maxHoleArea) for (const index of hole) out[index] = 1;
  }
  return out;
}

/**
 * Extrai a forma do balão dos pixels de um recorte em volta dele:
 * interior conectado, separação geodésica 2D de lóbulos irmãos (quando
 * parte de um cluster, sem corte reto em cima das letras!), fechamento
 * morfológico pra cobrir texto e recorte justo.
 */
export function balloonMaskFromPixels(
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
  clip?: BalloonClip | null,
): BalloonShapeMask | null {
  if (width < 24 || height < 16 || data.length < width * height * 4) return null;
  const total = width * height;
  // Tipo por pixel (1 branco/creme, 2 amarelo, 3 rosa/pastel): preserva a
  // guarda `Math.max(centerKindCounts[1], centerKindCounts[2], centerKindCounts[3])`.
  const kindOf = (r: number, g: number, b: number): number => {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (
      (r >= 180 && g >= 135 && b <= 98 && r - b >= 102 && g - b >= 50) ||
      (r >= 205 && g >= 195 && b <= 162 && r - b >= 68 && g - b >= 58 && Math.abs(r - g) <= 36)
    ) {
      return 2;
    }
    if (r >= 205 && g >= 145 && b >= 145 && r - g >= 18 && r - b >= 18 && max - min >= 28 && max - min <= 105) return 3;
    if ((min >= 200 && max - min <= 44) || (r >= 224 && g >= 216 && b >= 186 && r >= g && g >= b && r - b <= 48)) return 1;
    return 0;
  };
  // Checa se o centro do recorte é uma caixa/balão escuro com letras claras
  // (ex. Venom/Batman) antes de segmentar; senão usa apenas tipos claros 1..3.
  const sampleY0 = Math.max(0, Math.floor((clip?.target ? clip.target.y : height / 2) - height * 0.16));
  const sampleY1 = Math.min(height, Math.ceil((clip?.target ? clip.target.y : height / 2) + height * 0.16));
  const sampleX0 = Math.max(0, Math.floor((clip?.target ? clip.target.x : width / 2) - width * 0.16));
  const sampleX1 = Math.min(width, Math.ceil((clip?.target ? clip.target.x : width / 2) + width * 0.16));
  let sampleLightCount = 0;
  let sampleDarkCount = 0;
  for (let y = sampleY0; y < sampleY1; y += 1) {
    for (let x = sampleX0; x < sampleX1; x += 1) {
      const pi = (y * width + x) * 4;
      if (kindOf(data[pi], data[pi + 1], data[pi + 2]) > 0) sampleLightCount += 1;
      else if (Math.max(data[pi], data[pi + 1], data[pi + 2]) <= 64) sampleDarkCount += 1;
    }
  }
  const isDarkModeCrop = sampleDarkCount > sampleLightCount * 1.8 &&
    hasEnclosedTextGlyphs(
      data,
      width,
      height * 6,
      Math.max(0, Math.floor(width * 0.12)),
      Math.max(0, Math.floor(height * 0.12)),
      Math.min(width - 1, Math.ceil(width * 0.88)),
      Math.min(height - 1, Math.ceil(height * 0.88)),
      (r, g, b) => Math.max(r, g, b) <= 58 && Math.max(r, g, b) - Math.min(r, g, b) <= 24,
      true,
    );

  const light = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    light[i] = isDarkModeCrop ? (Math.max(r, g, b) <= 64 ? 4 : 0) : kindOf(r, g, b);
  }

  interface Component {
    id: number;
    pixels: number[];
    kind: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    touchesEdge: boolean;
  }
  const compMap = new Int32Array(total);
  compMap.fill(-1);
  const components: Component[] = [];
  // Id monotônico: componente descartado (<0,8%) mantém os pixels marcados
  // no compMap; reusar components.length fazia o próximo aceito herdar o
  // mesmo id e receber o focusFactor 30x do pixel descartado.
  let nextCompId = 0;
  const stack: number[] = [];
  for (let start = 0; start < total; start += 1) {
    if (!light[start] || compMap[start] >= 0) continue;
    const baseKind = light[start];
    const compId = nextCompId++;
    const component: Component = {
      id: compId,
      pixels: [],
      kind: baseKind,
      minX: width,
      maxX: 0,
      minY: height,
      maxY: 0,
      touchesEdge: false,
    };
    stack.length = 0;
    stack.push(start);
    compMap[start] = compId;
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
      const sameFamily = (k: number) => k === baseKind || ((baseKind === 1 || baseKind === 3) && (k === 1 || k === 3));
      if (px > 0 && sameFamily(light[index - 1]) && compMap[index - 1] < 0) { compMap[index - 1] = compId; stack.push(index - 1); }
      if (px < width - 1 && sameFamily(light[index + 1]) && compMap[index + 1] < 0) { compMap[index + 1] = compId; stack.push(index + 1); }
      if (py > 0 && sameFamily(light[index - width]) && compMap[index - width] < 0) { compMap[index - width] = compId; stack.push(index - width); }
      if (py < height - 1 && sameFamily(light[index + width]) && compMap[index + width] < 0) { compMap[index + width] = compId; stack.push(index + width); }
    }
    if (component.pixels.length >= total * 0.008) components.push(component);
  }
  if (components.length === 0) return null;

  const focusX = clip?.target ? clip.target.x : width / 2;
  const focusY = clip?.target ? clip.target.y : height / 2;
  const centerKindCounts = [0, 0, 0, 0, 0];
  for (let y = sampleY0; y < sampleY1; y += 1) {
    for (let x = sampleX0; x < sampleX1; x += 1) {
      centerKindCounts[light[y * width + x]] += 1;
    }
  }
  const centerKindMax = isDarkModeCrop
    ? centerKindCounts[4]
    : Math.max(centerKindCounts[1], centerKindCounts[2], centerKindCounts[3]);
  const centerKind = centerKindMax > 0 ? centerKindCounts.indexOf(centerKindMax, 1) : 0;

  // Verifica qual componente realmente toca o disco central do foco
  // (impede que a margem branca externa da revista vença um balão na borda!).
  const nearFocusComps = new Set<number>();
  const probeR = Math.max(6, Math.round(Math.min(width, height) * 0.08));
  for (let dy = -probeR; dy <= probeR; dy += 2) {
    for (let dx = -probeR; dx <= probeR; dx += 2) {
      const qx = Math.round(focusX + dx);
      const qy = Math.round(focusY + dy);
      if (qx >= 0 && qx < width && qy >= 0 && qy < height) {
        const cid = compMap[qy * width + qx];
        if (cid >= 0) nearFocusComps.add(cid);
      }
    }
  }

  const score = (component: Component) => {
    const cx = (component.minX + component.maxX) / 2;
    const cy = (component.minY + component.maxY) / 2;
    const distance = Math.hypot((cx - focusX) / width, (cy - focusY) / height);
    const containsFocus =
      focusX >= component.minX && focusX <= component.maxX &&
      focusY >= component.minY && focusY <= component.maxY;
    const hitsProbe = nearFocusComps.has(component.id);
    const matchesKind =
      centerKind === 0 ||
      component.kind === centerKind ||
      ((centerKind === 1 || centerKind === 3) && (component.kind === 1 || component.kind === 3));
    const kindFactor = centerKind === 0 ? 1 : matchesKind ? 4 : 0.2;
    const edgeFactor = component.touchesEdge ? (clip?.target && containsFocus ? 0.85 : 0.25) : 1;
    const focusFactor = hitsProbe ? 30 : containsFocus ? 4 : 0.15;
    return component.pixels.length * edgeFactor * kindFactor * focusFactor / (1 + distance * 6);
  };

  const primary = [...components].sort((a, b) => score(b) - score(a))[0];
  if (primary.pixels.length < total * 0.025) return null;
  // Guardas anti-vazamento valem também com clip.target quando não
  // há tamanho esperado pra conter via barreira + trava final.
  const hasExpect = Boolean(clip?.expectW && clip.expectW > 0 && clip?.expectH && clip.expectH > 0);
  if (!hasExpect && primary.pixels.length > total * 0.62) return null;
  if (!hasExpect && primary.maxX - primary.minX > width * 0.95 && primary.maxY - primary.minY > height * 0.76) {
    return null;
  }

  let seed = new Uint8Array(total);
  const paint = (component: Component) => {
    for (const index of component.pixels) seed[index] = 1;
  };
  paint(primary);

  // Só junta sub-lóbulo solto (separado por arco completo, ex. "MMM.") se
  // NÃO estivermos isolando um lóbulo específico de cluster (`clip.target`)
  // ou se esse componente secundário não pertencer a um `peer`.
  const joinPadX = width * 0.08;
  const joinPadY = height * 0.12;
  for (const component of components) {
    if (component === primary || component.touchesEdge) continue;
    const sameFamily =
      component.kind === primary.kind ||
      ((primary.kind === 1 || primary.kind === 3) && (component.kind === 1 || component.kind === 3));
    if (!sameFamily) continue;
    if (component.pixels.length < primary.pixels.length * 0.05) continue;
    if (clip?.peers?.some((peer) =>
      peer.x >= component.minX - 4 && peer.x <= component.maxX + 4 &&
      peer.y >= component.minY - 4 && peer.y <= component.maxY + 4
    )) {
      continue;
    }
    const overlaps =
      component.minX <= primary.maxX + joinPadX && component.maxX >= primary.minX - joinPadX &&
      component.minY <= primary.maxY + joinPadY && component.maxY >= primary.minY - joinPadY;
    if (overlaps) paint(component);
  }

  // Vazamento: o componente primário é muito maior que o balão
  // esperado = interior ligado (contorno aberto) à rede branca de
  // calhas/fundo de arte. Sementes-barreira em volta do tamanho
  // esperado reivindicam a rede no watershed e o balão fica contido.
  const expectW = clip?.expectW && clip.expectW > 0 ? clip.expectW : 0;
  const expectH = clip?.expectH && clip.expectH > 0 ? clip.expectH : 0;
  const leaked =
    expectW > 0 &&
    expectH > 0 &&
    (primary.maxX - primary.minX + 1 > expectW * 1.55 ||
      primary.maxY - primary.minY + 1 > expectH * 1.65);
  const barrierSeeds: Array<{ x: number; y: number; r: number; barrier: boolean }> = [];
  if (leaked) {
    const bcx = clip?.expectCx ?? clip?.target?.x ?? focusX;
    const bcy = clip?.expectCy ?? clip?.target?.y ?? focusY;
    for (let k = 0; k < 16; k += 1) {
      const angle = (k / 16) * Math.PI * 2;
      barrierSeeds.push({
        x: bcx + Math.cos(angle) * expectW * 0.74,
        y: bcy + Math.sin(angle) * expectH * 0.82,
        r: 18,
        barrier: true,
      });
    }
  }

  // Separação geodésica 2D de cluster: isola só o lóbulo `clip.target`
  // respeitando os arcos pretos internos, sem corte reto de guilhotina!
  // Os labels sobrevivem até a máscara final: pixel de outro lóbulo
  // (labels > 0) nunca entra, senão o fechamento invade o vizinho e
  // nasce o sanduíche traço/faixa branca/segundo traço (p.21).
  let splitLabels: Int16Array | null = null;
  if ((clip?.target && clip.peers && clip.peers.length > 0) || leaked) {
    const filledForSplit = fillMaskHoles(
      seed,
      width,
      height,
      expectW > 0 && expectH > 0
        ? Math.max(400, Math.round(expectW * expectH * 0.5))
        : Math.max(400, Math.round(total * 0.25)),
    );
    const targetSeed = clip?.target ?? {
      x: clip?.expectCx ?? focusX,
      y: clip?.expectCy ?? focusY,
      r: Math.max(8, Math.min(expectW, expectH) * 0.4),
    };
    const allSeeds = [targetSeed, ...(clip?.peers ?? []), ...barrierSeeds];
    const labels = geodesicWatershedLabels(filledForSplit, width, height, allSeeds);
    splitLabels = labels;
    const isolated = new Uint8Array(total);
    for (let i = 0; i < total; i += 1) {
      if (filledForSplit[i] && labels[i] === 0) isolated[i] = 1;
    }
    // Mantém só o componente conexo de `isolated` mais próximo de `clip.target`.
    const compSeen = new Uint8Array(total);
    let bestComp: number[] | null = null;
    let bestScore = -1;
    const tx = targetSeed.x;
    const ty = targetSeed.y;
    for (let start = 0; start < total; start += 1) {
      if (!isolated[start] || compSeen[start]) continue;
      const comp: number[] = [];
      stack.length = 0;
      stack.push(start);
      compSeen[start] = 1;
      let minD2 = Infinity;
      while (stack.length > 0) {
        const cur = stack.pop() as number;
        comp.push(cur);
        const cx = cur % width;
        const cy = (cur / width) | 0;
        const d2 = (cx - tx) ** 2 + (cy - ty) ** 2;
        if (d2 < minD2) minD2 = d2;
        if (cx > 0 && isolated[cur - 1] && !compSeen[cur - 1]) { compSeen[cur - 1] = 1; stack.push(cur - 1); }
        if (cx < width - 1 && isolated[cur + 1] && !compSeen[cur + 1]) { compSeen[cur + 1] = 1; stack.push(cur + 1); }
        if (cy > 0 && isolated[cur - width] && !compSeen[cur - width]) { compSeen[cur - width] = 1; stack.push(cur - width); }
        if (cy < height - 1 && isolated[cur + width] && !compSeen[cur + width]) { compSeen[cur + width] = 1; stack.push(cur + width); }
      }
      const compScore = comp.length / (1 + Math.sqrt(minD2) * 0.25);
      if (compScore > bestScore) {
        bestScore = compScore;
        bestComp = comp;
      }
    }
    if (bestComp && bestComp.length >= total * 0.012) {
      const cleanIsolated = new Uint8Array(total);
      for (const idx of bestComp) cleanIsolated[idx] = 1;
      seed = cleanIsolated;
    }
  }

  // Máscara justa ao interior, fechamento CIRCULAR (sem quina de
  // 90°) e SEM dilatar por cima do traço preto original: a dilatação
  // antiga pulava o traço de 1-2px, pegava branco do vizinho/fundo e
  // o contorno sintético desenhado por fora criava o sanduíche
  // [traço original]→[faixa branca]→[segundo traço] (p.21 "BRUNCH.").
  // Quem desenha o contorno é só o paintBalloonOutline, em alta
  // resolução, um traço limpo e único.
  const closeRadius = Math.min(4, Math.max(2, Math.round(width * 0.008)));
  const closed = erodeMaskCircular(
    dilateMaskCircular(seed, width, height, closeRadius),
    width,
    height,
    closeRadius,
  );
  let mask = closed;
  for (let i = 0; i < total; i += 1) {
    if (!mask[i]) continue;
    // Pixel de outro lóbulo/barreira do watershed nunca entra.
    if (splitLabels && splitLabels[i] > 0) { mask[i] = 0; continue; }
    if (seed[i]) continue;
    // Adição do fechamento só preenche tinta/glifo e concavidade
    // escura: papel (branco/amarelo/rosa/caixa escura) fora do seed
    // é vizinho, calha ou fundo do outro lado do traço — fora.
    if (light[i] !== 0) { mask[i] = 0; continue; }
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max > 135 && max - min > 42 && !(r >= 115 && r - g >= 55 && r - b >= 55)) mask[i] = 0;
  }

  let seedArea = 0;
  for (let i = 0; i < total; i += 1) if (mask[i]) seedArea += 1;
  mask = fillMaskHoles(
    mask,
    width,
    height,
    Math.max(400, Math.min(seedArea * 0.35, expectW > 0 && expectH > 0 ? expectW * expectH * 0.35 : Infinity)),
  );
  // Preencher furo não pode ressuscitar pixel de outro lóbulo.
  if (splitLabels) {
    for (let i = 0; i < total; i += 1) if (splitLabels[i] > 0) mask[i] = 0;
  }

  if (clip) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (x < clip.x0 || x > clip.x1 || y < clip.y0 || y > clip.y1) {
          mask[y * width + x] = 0;
        }
      }
    }
  }

  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = y * width + x;
      if (mask[index]) {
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
  if (trimWidth < 16 || trimHeight < 12) return null;
  if (trimWidth > width * 0.98 && trimHeight > height * 0.98) return null;

  let maskArea = 0;
  for (let i = 0; i < total; i += 1) if (mask[i]) maskArea += 1;
  if (maskArea / (trimWidth * trimHeight) < 0.28) return null;
  if (maskArea > total * (clip?.target ? 0.82 : 0.72)) return null;
  // Última trava do vazamento: forma muito maior que o balão esperado
  // é recorte errado — melhor o fallback oval do que o gigante branco.
  if (
    expectW > 0 &&
    expectH > 0 &&
    (trimWidth > expectW * 1.8 || trimHeight > expectH * 1.95 || maskArea > expectW * expectH * 1.5)
  ) {
    return null;
  }

  const inner = erodeMaskCircular(mask, width, height, 1);
  const alpha = new Uint8ClampedArray(trimWidth * trimHeight);
  const shape = new Uint8Array(trimWidth * trimHeight);
  const cutEdges = new Uint8Array(trimWidth * trimHeight);
  for (let y = 0; y < trimHeight; y += 1) {
    for (let x = 0; x < trimWidth; x += 1) {
      const index = (minY + y) * width + minX + x;
      const out = y * trimWidth + x;
      alpha[out] = inner[index] ? 255 : mask[index] ? 165 : 0;
      shape[out] = mask[index] ? 1 : 0;
      if (mask[index] && splitLabels) {
        const gx = minX + x;
        const gy = minY + y;
        for (let dy = -1; dy <= 1 && !cutEdges[out]; dy += 1) {
          for (let dx = -1; dx <= 1; dx += 1) {
            const nx = gx + dx;
            const ny = gy + dy;
            if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
            if (splitLabels[ny * width + nx] > 0) { cutEdges[out] = 1; break; }
          }
        }
      }
    }
  }
  return { x: minX, y: minY, width: trimWidth, height: trimHeight, alpha, shape, cutEdges };
}

/**
 * Suaviza apenas o canal alfa em alta resolução (2 passadas separáveis
 * O(N)), transformando a escadinha da resolução nativa da página numa
 * silhueta vetorial lisa antes de desenhar o contorno preto.
 */
export function smoothBalloonAlpha(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  const r = Math.max(0, Math.min(8, Math.round(radius)));
  if (r <= 0 || width < r * 2 + 3 || height < r * 2 + 3) return out;
  const total = width * height;
  let src = new Float32Array(total);
  let tmp = new Float32Array(total);
  for (let i = 0; i < total; i += 1) src[i] = data[i * 4 + 3];
  const prefix = new Float64Array(Math.max(width, height) + 1);

  for (let pass = 0; pass < 2; pass += 1) {
    for (let y = 0; y < height; y += 1) {
      prefix[0] = 0;
      const row = y * width;
      for (let x = 0; x < width; x += 1) prefix[x + 1] = prefix[x] + src[row + x];
      for (let x = 0; x < width; x += 1) {
        const from = Math.max(0, x - r);
        const to = Math.min(width, x + r + 1);
        tmp[row + x] = (prefix[to] - prefix[from]) / (to - from);
      }
    }
    for (let x = 0; x < width; x += 1) {
      prefix[0] = 0;
      for (let y = 0; y < height; y += 1) prefix[y + 1] = prefix[y] + tmp[y * width + x];
      for (let y = 0; y < height; y += 1) {
        const from = Math.max(0, y - r);
        const to = Math.min(height, y + r + 1);
        src[y * width + x] = (prefix[to] - prefix[from]) / (to - from);
      }
    }
  }
  for (let i = 0; i < total; i += 1) out[i * 4 + 3] = Math.round(src[i]);
  return out;
}

/**
 * Nitidez do balão ampliado (unsharp leve + contraste discreto).
 * Alfa não é tocado.
 */
export function sharpenBalloonPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  amount = 0.85,
  radius = 1,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  // Raio proporcional ao upscale: kernel de 1px numa imagem ampliada
  // 4x não recupera nada (o borrão tem raio 3-5px).
  const step = Math.max(1, Math.min(6, Math.round(radius)));
  if (width < step * 2 + 1 || height < step * 2 + 1 || data.length < width * height * 4) return out;
  for (let y = step; y < height - step; y += 1) {
    for (let x = step; x < width - step; x += 1) {
      const index = (y * width + x) * 4;
      if (data[index + 3] === 0) continue;
      for (let channel = 0; channel < 3; channel += 1) {
        const center = data[index + channel];
        const blur = (
          data[index - step * width * 4 + channel] + data[index + step * width * 4 + channel] +
          data[index - step * 4 + channel] + data[index + step * 4 + channel]
        ) / 4;
        const sharpened = center + (center - blur) * amount;
        out[index + channel] = Math.round((sharpened - 128) * 1.06 + 128);
      }
    }
  }
  return out;
}

/**
 * Realce do texto na resolução final: combina contraste local de raio 2
 * (mantém abertos os miolos brancos de letras pequenas como A, P, R, O, B
 * em vez de entupi-los!) com limpeza do papel e reforço de tinta preta
 * e colorida (vermelho/marrom em caixas de narração). Alfa intocado.
 */
/**
 * Ampliação bicúbica Catmull-Rom real em 2 passadas separáveis O(W·H):
 * no Android WebView, `canvas.drawImage` usa bilinear ao ampliar e borra
 * letras pequenas; Catmull-Rom preserva as hastes finas de 1px nítidas
 * sem criar anéis fortes nem depender da implementação do navegador.
 */
export function upscaleBalloonBicubic(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8ClampedArray {
  if (srcW <= 1 || srcH <= 1 || dstW <= 0 || dstH <= 0 || (srcW === dstW && srcH === dstH)) {
    return new Uint8ClampedArray(src);
  }
  const tmp = new Float32Array(dstW * srcH * 4);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const clampI = (v: number, hi: number) => (v < 0 ? 0 : v > hi ? hi : v);

  // Pré-calcula índices e pesos Catmull-Rom horizontais (4 taps).
  const ix0 = new Int32Array(dstW);
  const ix1 = new Int32Array(dstW);
  const ix2 = new Int32Array(dstW);
  const ix3 = new Int32Array(dstW);
  const wx0 = new Float32Array(dstW);
  const wx1 = new Float32Array(dstW);
  const wx2 = new Float32Array(dstW);
  const wx3 = new Float32Array(dstW);
  for (let x = 0; x < dstW; x += 1) {
    const fx = (x + 0.5) * scaleX - 0.5;
    const xi = Math.floor(fx);
    const t = fx - xi;
    const t2 = t * t;
    const t3 = t2 * t;
    ix0[x] = clampI(xi - 1, srcW - 1) * 4;
    ix1[x] = clampI(xi, srcW - 1) * 4;
    ix2[x] = clampI(xi + 1, srcW - 1) * 4;
    ix3[x] = clampI(xi + 2, srcW - 1) * 4;
    wx0[x] = -0.5 * t3 + t2 - 0.5 * t;
    wx1[x] = 1.5 * t3 - 2.5 * t2 + 1;
    wx2[x] = -1.5 * t3 + 2 * t2 + 0.5 * t;
    wx3[x] = 0.5 * t3 - 0.5 * t2;
  }

  for (let y = 0; y < srcH; y += 1) {
    const sRow = y * srcW * 4;
    const tRow = y * dstW * 4;
    for (let x = 0; x < dstW; x += 1) {
      const p0 = sRow + ix0[x];
      const p1 = sRow + ix1[x];
      const p2 = sRow + ix2[x];
      const p3 = sRow + ix3[x];
      const w0 = wx0[x];
      const w1 = wx1[x];
      const w2 = wx2[x];
      const w3 = wx3[x];
      const di = tRow + x * 4;
      tmp[di] = src[p0] * w0 + src[p1] * w1 + src[p2] * w2 + src[p3] * w3;
      tmp[di + 1] = src[p0 + 1] * w0 + src[p1 + 1] * w1 + src[p2 + 1] * w2 + src[p3 + 1] * w3;
      tmp[di + 2] = src[p0 + 2] * w0 + src[p1 + 2] * w1 + src[p2 + 2] * w2 + src[p3 + 2] * w3;
      tmp[di + 3] = src[p0 + 3] * w0 + src[p1 + 3] * w1 + src[p2 + 3] * w2 + src[p3 + 3] * w3;
    }
  }

  const out = new Uint8ClampedArray(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const yi = Math.floor(fy);
    const t = fy - yi;
    const t2 = t * t;
    const t3 = t2 * t;
    const r0 = clampI(yi - 1, srcH - 1) * dstW * 4;
    const r1 = clampI(yi, srcH - 1) * dstW * 4;
    const r2 = clampI(yi + 1, srcH - 1) * dstW * 4;
    const r3 = clampI(yi + 2, srcH - 1) * dstW * 4;
    const w0 = -0.5 * t3 + t2 - 0.5 * t;
    const w1 = 1.5 * t3 - 2.5 * t2 + 1;
    const w2 = -1.5 * t3 + 2 * t2 + 0.5 * t;
    const w3 = 0.5 * t3 - 0.5 * t2;
    const oRow = y * dstW * 4;
    for (let x = 0; x < dstW; x += 1) {
      const x4 = x * 4;
      const p0 = r0 + x4;
      const p1 = r1 + x4;
      const p2 = r2 + x4;
      const p3 = r3 + x4;
      const di = oRow + x4;
      out[di] = Math.round(tmp[p0] * w0 + tmp[p1] * w1 + tmp[p2] * w2 + tmp[p3] * w3);
      out[di + 1] = Math.round(tmp[p0 + 1] * w0 + tmp[p1 + 1] * w1 + tmp[p2 + 1] * w2 + tmp[p3 + 1] * w3);
      out[di + 2] = Math.round(tmp[p0 + 2] * w0 + tmp[p1 + 2] * w1 + tmp[p2 + 2] * w2 + tmp[p3 + 2] * w3);
      out[di + 3] = Math.round(tmp[p0 + 3] * w0 + tmp[p1 + 3] * w1 + tmp[p2 + 3] * w2 + tmp[p3 + 3] * w3);
    }
  }
  return out;
}

/**
 * Realce do texto na resolução final: curva assimétrica de reforço de
 * tinta (`pow(t, 1.25)` entre black=45 e white=232). Limpa o papel para
 * branco puro e ESCURECE os traços finos cinzas de 1px (como em páginas
 * duplas) sem esburacar ou quebrar letras — e preserva caixas amarelas,
 * rosas, texto colorido e caixas pretas com letras brancas. Alfa intocado.
 */
export function enhanceBalloonPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  if (width < 3 || height < 3 || data.length < width * height * 4) return out;
  const total = width * height;

  let opaqueCount = 0;
  let darkBgCount = 0;
  for (let p = 0; p < total; p += 1) {
    const i = p * 4;
    if (data[i + 3] >= 128) {
      opaqueCount += 1;
      if (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2] < 85) darkBgCount += 1;
    }
  }
  const isDarkBox = opaqueCount > 20 && darkBgCount > opaqueCount * 0.55;
  const inkLow = isDarkBox ? 22 : 45;
  const inkHigh = isDarkBox ? 185 : 232;
  const span = inkHigh - inkLow;

  for (let p = 0; p < total; p += 1) {
    const i = p * 4;
    if (out[i + 3] === 0) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max - min <= 58) {
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      let t = (lum - inkLow) / span;
      t = Math.min(1, Math.max(0, t));
      if (isDarkBox) {
        t = Math.pow(t, 0.72);
        const value = Math.round(12 + t * 243);
        out[i] = value;
        out[i + 1] = value;
        out[i + 2] = value;
      } else {
        // Gamma 1.25: escurece a haste cinza sem inchar o halo
        // anti-aliased ampliado (1.55-1.9 fechava miolo de A/R/O/E
        // e engrossava a letra, prints p.13) e fundo >=232 branco.
        t = Math.pow(t, 1.25);
        const value = Math.round(t * 255);
        out[i] = value;
        out[i + 1] = value;
        out[i + 2] = value;
      }
    } else {
      for (let channel = 0; channel < 3; channel += 1) {
        out[i + channel] = Math.round((data[i + channel] - 128) * 1.12 + 128);
      }
    }
  }
  return out;
}

/**
 * Escala de ampliação do balão: teto de 4x sobre a fonte e saída de
 * no máximo ~1800px no lado maior. Ampliar além disso (v214: 5x até
 * 2600px e exibição em 96% da tela) só espalha o borrão da fonte.
 */
export function balloonUpscaleScale(maskWidth: number, maskHeight: number): number {
  const longest = Math.max(maskWidth, maskHeight);
  if (!(longest > 0)) return 1;
  return Math.min(4, Math.max(1, 1800 / longest));
}

/**
 * Largura máxima de exibição (px CSS) sem passar da fonte útil:
 * no máximo ~3,4px físicos de tela por pixel da fonte. Balão de
 * fonte pequena fica menor e nítido em vez de gigante e borrado.
 */
export function balloonDisplayMaxCssWidth(nativeWidth: number, devicePixelRatio: number): number {
  if (!(nativeWidth > 0)) return 0;
  const dpr = devicePixelRatio > 0 && Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1;
  return Math.round((nativeWidth * 3.4) / dpr);
}

/** Recorte da página em volta do balão (frações 0..1). */
export interface BalloonCropRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Folga inicial do recorte por lado (frações da página). */
export interface BalloonCropGrow {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export function initialBalloonCropGrow(balloon: HqBalloon): BalloonCropGrow {
  let left = Math.max(balloon.w * 0.3, 0.03);
  let right = Math.max(balloon.w * 0.3, 0.03);
  let top = Math.max(balloon.h * 0.6, 0.04);
  let bottom = Math.max(balloon.h * 0.6, 0.04);
  // Inclui o centro dos balões vizinhos imediatos (`peers`) no recorte
  // inicial pra o Meyer Watershed sempre enxergar ambos os centros e cortar
  // milimetricamente no gargalo entre eles (sem invadir o vizinho).
  const peers = balloon.clip?.peers;
  if (peers && peers.length > 0) {
    const cx = balloon.x + balloon.w / 2;
    const cy = balloon.y + balloon.h / 2;
    for (const peer of peers) {
      if (Math.hypot(peer.x - cx, peer.y - cy) > 0.2) continue;
      if (peer.x < balloon.x) left = Math.max(left, balloon.x - peer.x + 0.025);
      if (peer.x > balloon.x + balloon.w) right = Math.max(right, peer.x - (balloon.x + balloon.w) + 0.025);
      if (peer.y < balloon.y) top = Math.max(top, balloon.y - peer.y + 0.025);
      if (peer.y > balloon.y + balloon.h) bottom = Math.max(bottom, peer.y - (balloon.y + balloon.h) + 0.025);
    }
  }
  return { left, right, top, bottom };
}

/**
 * Teto de expansão do recorte: crescer exponencial sem teto puxava
 * quase a página toda quando a máscara tocava a borda vazando pra
 * calha. Além do teto, a trava final devolve fallback oval.
 */
export function capBalloonCropGrow(balloon: HqBalloon, grow: BalloonCropGrow): BalloonCropGrow {
  const capX = balloon.w * 1.05 + 0.04;
  const capY = balloon.h * 1.8 + 0.05;
  return {
    left: Math.min(grow.left, capX),
    right: Math.min(grow.right, capX),
    top: Math.min(grow.top, capY),
    bottom: Math.min(grow.bottom, capY),
  };
}

/**
 * Aspecto físico do fallback oval: w/h são frações de largura e
 * altura da página — sem multiplicar pela proporção da página o
 * texto distorce em página alta (webtoon/tira).
 */
export function balloonFallbackAspect(balloon: HqBalloon, pageAspect: number): number {
  const aspect = pageAspect > 0 && Number.isFinite(pageAspect) ? pageAspect : 2 / 3;
  return (Math.max(0.12, balloon.w) / Math.max(0.06, balloon.h * 1.35)) * aspect;
}

export function balloonCropRect(balloon: HqBalloon, grow: BalloonCropGrow): BalloonCropRect {
  return {
    x0: Math.max(0, balloon.x - grow.left),
    y0: Math.max(0, balloon.y - grow.top),
    x1: Math.min(1, balloon.x + balloon.w + grow.right),
    y1: Math.min(1, balloon.y + balloon.h + grow.bottom),
  };
}

export function balloonMaskCropTouch(
  mask: BalloonShapeMask,
  cropWidth: number,
  cropHeight: number,
  rect: BalloonCropRect,
  clip?: { x0: number; y0: number; x1: number; y1: number } | null,
): { left: boolean; right: boolean; top: boolean; bottom: boolean } {
  const edge = 2;
  return {
    left: mask.x <= edge && rect.x0 > 0.001 && !(clip && clip.x0 >= rect.x0 - 0.001),
    right: mask.x + mask.width >= cropWidth - edge && rect.x1 < 0.999 && !(clip && clip.x1 <= rect.x1 + 0.001),
    top: mask.y <= edge && rect.y0 > 0.001 && !(clip && clip.y0 >= rect.y0 - 0.001),
    bottom: mask.y + mask.height >= cropHeight - edge && rect.y1 < 0.999 && !(clip && clip.y1 <= rect.y1 + 0.001),
  };
}

export interface BalloonContourPoint {
  x: number;
  y: number;
}

/**
 * Espessura do contorno vetorial na resolução de saída: proporcional
 * ao menor lado (~1,2%), pra render ~2px nítidos quando o celular
 * reduz a saída (até 1800px) pra ~350px CSS. O raio antigo de
 * 1,3–2px na saída virava ~0,3px na tela e o contorno sumia
 * (auditoria v217, prints "BRUNCH."/"CAVALHEIRO").
 */
export function balloonOutlineStrokeWidth(width: number, height: number): number {
  const min = Math.min(width, height);
  if (!(min > 0) || !Number.isFinite(min)) return 4;
  return Math.max(4, Math.round(min * 0.012));
}

/**
 * Folga em volta da imagem ampliada pro stroke vetorial nunca sair
 * decepado na borda do canvas: cobre a restauração de área da
 * suavização (escala até 1,06 em volta do centroide expande cada
 * lado até ~3% do maior lado) + metade do traço + respiro. O pad
 * antigo (10–18px fixos) era menor que a expansão num balão largo
 * encostado na borda da máscara — base/lateral cortadas retas.
 */
export function balloonOutlinePad(width: number, height: number, strokeWidth: number): number {
  const max = Math.max(width, height);
  if (!(max > 0) || !Number.isFinite(max)) return 16;
  return Math.max(12, Math.ceil(max * 0.032 + Math.max(0, strokeWidth) / 2 + 2));
}

/**
 * Contorno externo da máscara (Moore-Neighbor, O(perímetro)) sobre o
 * maior componente conexo: componente solto menor (ruído/vizinho
 * encostado na diagonal) fica fora e furo interno não vira borda.
 * Null = máscara vazia/pequena demais — quem chama cai no caminho
 * raster antigo ou no fallback oval, nunca num recorte inventado.
 */
export function extractBalloonContour(
  alpha: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 128,
): BalloonContourPoint[] | null {
  if (width < 8 || height < 8 || alpha.length < width * height) return null;
  const total = width * height;
  const labels = new Int32Array(total).fill(-1);
  let bestLabel = -1;
  let bestSize = 0;
  let labelCount = 0;
  const stack: number[] = [];
  for (let start = 0; start < total; start += 1) {
    if (alpha[start] < threshold || labels[start] !== -1) continue;
    const label = labelCount;
    labelCount += 1;
    let size = 0;
    stack.length = 0;
    stack.push(start);
    labels[start] = label;
    while (stack.length > 0) {
      const i = stack.pop() as number;
      size += 1;
      const x = i % width;
      const y = (i / width) | 0;
      if (x > 0 && alpha[i - 1] >= threshold && labels[i - 1] === -1) { labels[i - 1] = label; stack.push(i - 1); }
      if (x < width - 1 && alpha[i + 1] >= threshold && labels[i + 1] === -1) { labels[i + 1] = label; stack.push(i + 1); }
      if (y > 0 && alpha[i - width] >= threshold && labels[i - width] === -1) { labels[i - width] = label; stack.push(i - width); }
      if (y < height - 1 && alpha[i + width] >= threshold && labels[i + width] === -1) { labels[i + width] = label; stack.push(i + width); }
    }
    if (size > bestSize) {
      bestSize = size;
      bestLabel = label;
    }
  }
  if (bestLabel < 0 || bestSize < 64) return null;
  const inside = (x: number, y: number) =>
    x >= 0 && x < width && y >= 0 && y < height && labels[y * width + x] === bestLabel;

  // Ponto inicial: mais alto, depois mais à esquerda (oeste e norte
  // são fundo garantido).
  let sx = -1;
  let sy = -1;
  outer: for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (inside(x, y)) { sx = x; sy = y; break outer; }
    }
  }
  if (sx < 0) return null;

  // 8 vizinhos em sentido horário (y pra baixo): N, NE, E, SE, S, SW, W, NW.
  const dirs = [
    [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1],
  ] as const;
  const points: BalloonContourPoint[] = [];
  let cx = sx;
  let cy = sy;
  let backtrack = 6; // direção do último fundo examinado (W)
  const seenStates = new Set<number>();
  const maxSteps = bestSize * 4 + 64;
  for (let step = 0; step < maxSteps; step += 1) {
    const state = (cy * width + cx) * 8 + backtrack;
    if (seenStates.has(state)) break;
    seenStates.add(state);
    const last = points[points.length - 1];
    if (!last || last.x !== cx || last.y !== cy) points.push({ x: cx, y: cy });
    let advanced = false;
    for (let k = 1; k <= 8; k += 1) {
      const dir = (backtrack + k) % 8;
      const nx = cx + dirs[dir][0];
      const ny = cy + dirs[dir][1];
      if (!inside(nx, ny)) continue;
      // Novo backtrack: do próximo ponto pro último fundo examinado
      // (o vizinho imediatamente anterior ao achado, no sentido horário).
      const prevDir = (dir + 7) % 8;
      const bgX = cx + dirs[prevDir][0];
      const bgY = cy + dirs[prevDir][1];
      backtrack = dirs.findIndex(([dx, dy]) => nx + dx === bgX && ny + dy === bgY);
      if (backtrack < 0) backtrack = (dir + 4) % 8;
      cx = nx;
      cy = ny;
      advanced = true;
      break;
    }
    if (!advanced) break;
    if (cx === sx && cy === sy && points.length > 2) break;
  }
  if (points.length < 8) return null;
  return points;
}

function balloonContourSignedArea(points: BalloonContourPoint[]): number {
  let sum = 0;
  for (let i = 0; i < points.length; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum / 2;
}

/** Vértices do convex hull (monotone chain), pra reconhecer pontinha que projeta. */
function balloonContourHullKeys(points: BalloonContourPoint[]): Set<string> {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const unique: BalloonContourPoint[] = [];
  for (const p of sorted) {
    const last = unique[unique.length - 1];
    if (!last || last.x !== p.x || last.y !== p.y) unique.push(p);
  }
  if (unique.length < 3) return new Set(unique.map((p) => `${p.x},${p.y}`));
  const cross = (o: BalloonContourPoint, a: BalloonContourPoint, b: BalloonContourPoint) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: BalloonContourPoint[] = [];
  for (const p of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper: BalloonContourPoint[] = [];
  for (let i = unique.length - 1; i >= 0; i -= 1) {
    const p = unique[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return new Set([...lower, ...upper].map((p) => `${p.x},${p.y}`));
}

/**
 * Suaviza a curva fechada do contorno com Gaussiano circular de
 * janela ~7,5% do perímetro: apaga as mordidas de bloco JPEG 8x8 da
 * borda (que o blur de alfa só arredondava) e transforma a reta longa
 * do corte de watershed entre balões colados em curva oval (a janela
 * de 5% só arredondava os dois cantos da reta — achatamento p.21).
 * Proteção de pontinha só pra vértice realmente agudo (<=80°) que
 * projeta pra fora do convex hull com folga clara (cauda); perto de
 * borda de corte (`cutFlags`, splitLabels > 0) não há proteção — a
 * interseção com o vizinho arredonda livre. Área restaurada por
 * escala em volta do centroide, sem passar do bbox original (não
 * invade vizinho nem texto).
 */
export function smoothBalloonContour(
  points: BalloonContourPoint[],
  cutFlags?: boolean[] | null,
): BalloonContourPoint[] {
  const n = points.length;
  if (n < 8) return points.map((p) => ({ ...p }));
  let window = Math.max(7, Math.min(91, Math.round(n * 0.075)));
  if (window % 2 === 0) window += 1;
  if (window >= n) window = n % 2 === 0 ? n - 1 : n;
  const half = (window - 1) / 2;
  const sigma = Math.max(1, window / 4);
  const kernel: number[] = [];
  let kernelSum = 0;
  for (let k = -half; k <= half; k += 1) {
    const w = Math.exp(-(k * k) / (2 * sigma * sigma));
    kernel.push(w);
    kernelSum += w;
  }

  // Peso de suavização por ponto: 1 no trecho comum, ~0,12 na ponta.
  const look = Math.max(3, Math.min(24, Math.round(n * 0.02)));
  const blend = new Float64Array(n).fill(1);
  let centroidX = 0;
  let centroidY = 0;
  for (const p of points) { centroidX += p.x; centroidY += p.y; }
  centroidX /= n;
  centroidY /= n;
  const hullKeys = balloonContourHullKeys(points);
  // Corte de watershed por perto (dentro da janela) desliga a trava
  // de pontinha: interseção com vizinho não é cauda, é junção pra
  // arredondar — era ela que segurava a quina do achatamento p.21.
  const cutNear = new Uint8Array(n);
  if (cutFlags && cutFlags.length === n) {
    for (let i = 0; i < n; i += 1) {
      if (!cutFlags[i]) continue;
      for (let d = -half; d <= half; d += 1) cutNear[(i + d + n) % n] = 1;
    }
  }
  for (let i = 0; i < n; i += 1) {
    if (cutNear[i]) continue;
    const p = points[i];
    const a = points[(i - look + n) % n];
    const b = points[(i + look) % n];
    const v1x = a.x - p.x;
    const v1y = a.y - p.y;
    const v2x = b.x - p.x;
    const v2y = b.y - p.y;
    const m1 = Math.hypot(v1x, v1y);
    const m2 = Math.hypot(v2x, v2y);
    if (m1 < 1e-6 || m2 < 1e-6) continue;
    const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (m1 * m2)));
    const angleDeg = (Math.acos(cos) * 180) / Math.PI;
    // Só protege ponta realmente aguda (<=80°) que projeta pra fora
    // do convex hull com folga clara sobre os vizinhos do lookahead
    // (cauda do "MEXIDO"): canto de junção/corte, mesmo agudo, não
    // projeta assim — esse arredonda. A trava antiga (<130°) segurava
    // quina de interseção achando que era pontinha.
    const distP = Math.hypot(p.x - centroidX, p.y - centroidY);
    const protruding =
      hullKeys.has(`${p.x},${p.y}`) &&
      distP > Math.hypot(a.x - centroidX, a.y - centroidY) + 2 &&
      distP > Math.hypot(b.x - centroidX, b.y - centroidY) + 2;
    if (angleDeg <= 80 && protruding) {
      const own = angleDeg <= 50 ? 0.12 : 0.12 + (0.3 * (angleDeg - 50)) / 30;
      // Proteção com decaimento pros vizinhos da ponta.
      for (let d = -half; d <= half; d += 1) {
        const j = (i + d + n) % n;
        const ramp = own + (1 - own) * (Math.abs(d) / (half + 1));
        if (ramp < blend[j]) blend[j] = ramp;
      }
    }
  }

  const smoothed = points.map((p, i) => {
    let gx = 0;
    let gy = 0;
    for (let k = -half; k <= half; k += 1) {
      const q = points[(i + k + n) % n];
      const w = kernel[k + half] / kernelSum;
      gx += q.x * w;
      gy += q.y * w;
    }
    const t = blend[i];
    return { x: p.x * (1 - t) + gx * t, y: p.y * (1 - t) + gy * t };
  });

  const areaBefore = Math.abs(balloonContourSignedArea(points));
  const areaAfter = Math.abs(balloonContourSignedArea(smoothed));
  if (areaBefore > 0 && areaAfter > 0 && areaAfter < areaBefore) {
    let cx = 0;
    let cy = 0;
    for (const p of smoothed) { cx += p.x; cy += p.y; }
    cx /= n;
    cy /= n;
    // Teto pelo bbox original (+0,5px): restaurar área não pode
    // empurrar a curva pra dentro do balão vizinho/texto nem além
    // da máscara — lado que já encosta no bbox limita a escala.
    let bboxScale = 1.06;
    const rawMinX = Math.min(...points.map((p) => p.x));
    const rawMaxX = Math.max(...points.map((p) => p.x));
    const rawMinY = Math.min(...points.map((p) => p.y));
    const rawMaxY = Math.max(...points.map((p) => p.y));
    const smMinX = Math.min(...smoothed.map((p) => p.x));
    const smMaxX = Math.max(...smoothed.map((p) => p.x));
    const smMinY = Math.min(...smoothed.map((p) => p.y));
    const smMaxY = Math.max(...smoothed.map((p) => p.y));
    if (cx - smMinX > 1e-6) bboxScale = Math.min(bboxScale, (cx - rawMinX + 0.5) / (cx - smMinX));
    if (smMaxX - cx > 1e-6) bboxScale = Math.min(bboxScale, (rawMaxX + 0.5 - cx) / (smMaxX - cx));
    if (cy - smMinY > 1e-6) bboxScale = Math.min(bboxScale, (cy - rawMinY + 0.5) / (cy - smMinY));
    if (smMaxY - cy > 1e-6) bboxScale = Math.min(bboxScale, (rawMaxY + 0.5 - cy) / (smMaxY - cy));
    const scale = Math.min(1.06, Math.sqrt(areaBefore / areaAfter), Math.max(1, bboxScale));
    if (scale > 1.001) {
      for (const p of smoothed) {
        p.x = cx + (p.x - cx) * scale;
        p.y = cy + (p.y - cy) * scale;
      }
    }
  }
  return smoothed;
}

/**
 * Contorno vetorial em coordenadas NATIVAS da máscara (centro do
 * pixel): extrai + suaviza UMA vez sobre a máscara cheia (`shape`,
 * threshold 1 — pixel de borda entra, sem depender do alfa erodido
 * do fallback raster) e quem desenha só escala + desloca na hora de
 * montar o Path2D. Antes rodava duas vezes por balão (checagem +
 * desenho). `cutEdges` marca borda de corte do watershed pra
 * suavização arredondar a junção sem trava de pontinha. Null = sem
 * forma confiável — fallback raster/oval decide.
 */
export function balloonVectorContour(
  shape: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  cutEdges?: Uint8Array | null,
): BalloonContourPoint[] | null {
  const alpha = shape instanceof Uint8ClampedArray ? shape : new Uint8ClampedArray(shape);
  const raw = extractBalloonContour(alpha, width, height, 1);
  if (!raw) return null;
  let filled = 0;
  for (let i = 0; i < width * height; i += 1) if (alpha[i] > 0) filled += 1;
  const area = Math.abs(balloonContourSignedArea(raw));
  // Polígono pelos centros dos pixels de borda: área um pouco menor
  // que a contagem de pixels é normal; muito menor/maior é forma
  // incoerente (ex.: maior componente é só um pedaço do balão).
  if (filled <= 0 || area < filled * 0.35 || area > filled * 1.6) return null;
  let cutFlags: boolean[] | null = null;
  if (cutEdges && cutEdges.length === width * height) {
    cutFlags = raw.map((p) => {
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const nx = p.x + dx;
          const ny = p.y + dy;
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          if (cutEdges[ny * width + nx]) return true;
        }
      }
      return false;
    });
  }
  return smoothBalloonContour(raw, cutFlags).map((p) => ({ x: p.x + 0.5, y: p.y + 0.5 }));
}

/**
 * Contorno preto por campo de distância (FALLBACK raster, quando o
 * caminho vetorial não tem forma confiável ou Path2D indisponível):
 * anel externo + franja interna, sem segundo traço empilhado.
 */
export function paintBalloonOutline(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  outlineWidth?: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  if (width < 8 || height < 8 || data.length < width * height * 4) return out;
  const total = width * height;
  // Metade da espessura vetorial pra fora (a outra metade é a franja
  // interna): raio antigo de 1,3–2px sumia ao reduzir no celular.
  const radius = outlineWidth ?? Math.max(2, Math.round(balloonOutlineStrokeWidth(width, height) / 2));

  const shape = new Uint8Array(total);
  const outside = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    if (data[i * 4 + 3] >= 128) shape[i] = 1;
    else outside[i] = 1;
  }

  const distOut = chamferDistance(outside, width, height);
  const distIn = chamferDistance(shape, width, height);

  for (let i = 0; i < total; i += 1) {
    const p = i * 4;
    if (!shape[i]) {
      // Cobertura contínua pela distância (sem binarizar seco em
      // alpha>=128): degrau restante da máscara nativa vira gradiente
      // suave em vez de borda preta tremida/serrilhada.
      const d = distOut[i];
      const coverage = Math.max(0, Math.min(1, (radius + 1.15 - d) / 1.6));
      if (coverage > 0) {
        const keep = 1 - coverage;
        out[p] = Math.round(data[p] * keep);
        out[p + 1] = Math.round(data[p + 1] * keep);
        out[p + 2] = Math.round(data[p + 2] * keep);
        out[p + 3] = Math.max(data[p + 3], Math.round(coverage * 255));
      } else {
        out[p + 3] = 0;
      }
    } else {
      // A máscara é justa ao interior (sem o traço original): este é
      // o único contorno. Dentro, só a franja sub-pixel é reforçada
      // pra fechar a transição com o anel externo sem engrossar.
      const d = distIn[i];
      // chamferDistance dentro da forma retorna >= 1,0: a condição
      // antiga d <= 0.6 era código morto e a borda interna nunca
      // pintava preto sólido (auditoria v217).
      if (d <= 1.01) {
        out[p] = 0;
        out[p + 1] = 0;
        out[p + 2] = 0;
        out[p + 3] = 255;
      } else if (d < 2.4) {
        const t = (d - 1.01) / 1.39;
        out[p] = Math.round(data[p] * t);
        out[p + 1] = Math.round(data[p + 1] * t);
        out[p + 2] = Math.round(data[p + 2] * t);
        out[p + 3] = 255;
      }
    }
  }
  return out;
}
