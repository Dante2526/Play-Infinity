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
  /** Lóbulo de cluster ligado: faixa da página a que a forma fica
   *  restrita no zoom (senão o cluster inteiro volta ampliado). */
  clip?: { x0: number; y0: number; x1: number; y1: number };
}

// v4: detecção sem fatia falsa (balão largo virava 6 lóbulos e a
// página do Near listava 21) — lista salva na v3 não vale mais.
export const BALLOON_STORAGE_PREFIX = "pi:hq-balloons:v4:";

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
  const clipRaw = raw.clip;
  const clip = clipRaw && [clipRaw.x0, clipRaw.y0, clipRaw.x1, clipRaw.y1].every(Number.isFinite) &&
    clipRaw.x1 > clipRaw.x0 && clipRaw.y1 > clipRaw.y0
    ? {
        x0: clamp01(clipRaw.x0), y0: clamp01(clipRaw.y0),
        x1: clamp01(clipRaw.x1), y1: clamp01(clipRaw.y1),
      }
    : undefined;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : fallbackId,
    x, y, w, h,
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
 * Caixas de narração amarelas e rosa/vermelhas entram por máscaras
 * próprias com erosão curta (são retângulos pequenos: a erosão
 * grande dos balões apagava a caixa amarela de cima e a vermelha
 * de baixo da página do Near, 2026-12-27).
 *
 * Lóbulos ligados: erosão não separa lóbulo sobreposto (canal
 * largo, sem pescoço) — o cluster de 3 balões brancos virava 1.
 * Quem separa é o pico de distância: cada lóbulo tem um centro
 * longe da borda; cluster com 2+ picos fortes vira um balão por
 * pico, com clip na faixa do lóbulo pro zoom não trazer o cluster.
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
  const caption = new Uint8Array(total);
  const captionPink = new Uint8Array(total);
  const border = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    // Caixa de narração amarela: quente, saturada, com contorno.
    if (r >= 185 && g >= 145 && b <= 115 && r - b >= 90 && g - b >= 55) caption[i] = 1;
    // Caixa rosa/vermelha clara (narração do vilão etc.).
    if (r >= 205 && g >= 150 && b >= 150 && r - g >= 14 && r - b >= 14 && max - min <= 100) captionPink[i] = 1;
    // Branco de balão não inclui pixel de caixa: rosa claro
    // passava nos dois e a caixa duplicava na lista.
    if (min >= 198 && max - min <= 48 && !caption[i] && !captionPink[i]) light[i] = 1;
    // Contorno: preto/cinza escuro ou vermelho saturado da caixa rosa.
    if (max <= 140 || (r >= 120 && r - g >= 60 && r - b >= 60)) border[i] = 1;
  }

  const closeRadius = Math.min(6, Math.max(2, Math.round(width * 0.004)));
  const severRadius = Math.min(14, Math.max(3, Math.round(width * 0.011)));
  const captionSever = Math.min(6, Math.max(2, Math.round(severRadius * 0.4)));
  const closeMask = (mask: Uint8Array) =>
    erodeMask(dilateMask(mask, width, height, closeRadius), width, height, closeRadius);
  const closedLight = closeMask(light);

  interface Candidate { balloon: HqBalloon; areaFrac: number; kind: string }
  interface ScanOpts { minFill?: number; minRing?: number; minAspect?: number }
  const scanMask = (
    closed: Uint8Array,
    kind: "balloon" | "caption" | "caption-pink" | "small",
    sever: number,
    opts: ScanOpts = {},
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
      const boundary: number[] = [];
      stack.length = 0;
      stack.push(start);
      seen[start] = 1;
      while (stack.length > 0) {
        const index = stack.pop() as number;
        const px = index % width;
        const py = (index / width) | 0;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
        if ((px > 0 && !core[index - 1]) || (px < width - 1 && !core[index + 1]) ||
            (py > 0 && !core[index - width]) || (py < height - 1 && !core[index + width])) {
          boundary.push(index);
        }
        if (px > 0 && core[index - 1] && !seen[index - 1]) { seen[index - 1] = 1; stack.push(index - 1); }
        if (px < width - 1 && core[index + 1] && !seen[index + 1]) { seen[index + 1] = 1; stack.push(index + 1); }
        if (py > 0 && core[index - width] && !seen[index - width]) { seen[index - width] = 1; stack.push(index - width); }
        if (py < height - 1 && core[index + width] && !seen[index + width]) { seen[index + width] = 1; stack.push(index + width); }
      }
      // Devolve a erosão: a caixa volta ao tamanho do interior real.
      minX = Math.max(0, minX - sever);
      minY = Math.max(0, minY - sever);
      maxX = Math.min(width - 1, maxX + sever);
      maxY = Math.min(height - 1, maxY + sever);
      const boxW = maxX - minX + 1;
      const boxH = maxY - minY + 1;
      // Preenchimento/área medem o interior fechado, não o núcleo
      // erodido: com o núcleo, caixa pequena e fina caía no fill
      // mesmo sendo retângulo cheio.
      let closedArea = 0;
      for (let y = minY; y <= maxY; y += 1) {
        const row = y * width;
        for (let x = minX; x <= maxX; x += 1) if (closed[row + x]) closedArea += 1;
      }
      const areaFrac = closedArea / total;
      const wFrac = boxW / width;
      const hFrac = boxH / height;
      const fill = closedArea / (boxW * boxH);
      if (areaFrac < 0.00045 || areaFrac > 0.09) continue;
      if (wFrac < 0.045 || wFrac > 0.74 || hFrac < 0.018 || hFrac > 0.36) continue;
      const minFill = opts.minFill ?? (kind === "balloon" ? 0.42 : 0.75);
      if (fill < minFill) continue;
      if (boxW / boxH < (opts.minAspect ?? (kind === "caption" ? 1.1 : 0.38)) || boxW / boxH > 8.5) continue;
      // Balão/caixa de verdade tem tinta de texto no miolo. Céu
      // claro, roupa branca, pele e brilho mágico passam no claro
      // + contorno, mas não têm letra dentro — era o falso
      // "amarelo" do brilho e parte dos 21 da página do Near.
      const inkX0 = Math.round(minX + boxW * 0.18);
      const inkX1 = Math.round(maxX - boxW * 0.18);
      const inkY0 = Math.round(minY + boxH * 0.18);
      const inkY1 = Math.round(maxY - boxH * 0.18);
      let ink = 0;
      let inkTotal = 0;
      for (let y = inkY0; y <= inkY1; y += 1) {
        for (let x = inkX0; x <= inkX1; x += 1) {
          inkTotal += 1;
          const i = (y * width + x) * 4;
          if (Math.max(data[i], data[i + 1], data[i + 2]) <= 125) ink += 1;
        }
      }
      const inkFrac = inkTotal > 0 ? ink / inkTotal : 0;
      if (inkFrac < 0.006 || inkFrac > 0.45) continue;

      // Contorno em volta do núcleo (a erosão afastou a borda do
      // contorno, então a busca alcança mais longe e também nas
      // diagonais). Roupa branca/céu claro encostam em cor, não
      // em contorno.
      let ringTotal = 0;
      let ringDark = 0;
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
            if (qx >= 0 && qx < width && qy >= 0 && qy < height && border[qy * width + qx]) {
              nearBorder = true;
              break;
            }
          }
        }
        if (nearBorder) ringDark += 1;
      }
      if (ringTotal === 0 || ringDark / ringTotal < (opts.minRing ?? 0.52)) continue;

      const padX = boxW * 0.07;
      const padY = boxH * 0.12;
      const balloon = normalizeBalloon({
        id: `auto-${kind}-${found.length}-${Math.round(minX)}-${Math.round(minY)}`,
        x: (minX - padX) / width,
        y: (minY - padY) / height,
        w: (boxW + padX * 2) / width,
        h: (boxH + padY * 2) / height,
      }, `auto-${found.length}`);
      if (balloon) found.push({ balloon, areaFrac, kind });
    }
    return found;
  };

  /**
   * Divide cluster de lóbulos ligados pelos picos de distância do
   * interior: cada lóbulo tem um centro longe da borda. Balão
   * único tem 1 pico e volta intacto.
   */
  const splitLobes = (candidate: Candidate): HqBalloon[] => {
    const box = candidate.balloon;
    if (candidate.kind !== "balloon") return [box];
    // Caixa sem o pad de exibição, em pixels.
    const innerW = box.w / 1.14;
    const innerH = box.h / 1.24;
    const innerX0 = Math.round((box.x + (box.w - innerW) / 2) * width);
    const innerY0 = Math.round((box.y + (box.h - innerH) / 2) * height);
    const innerX1 = Math.round((box.x + (box.w + innerW) / 2) * width);
    const innerY1 = Math.round((box.y + (box.h + innerH) / 2) * height);
    // Região expandida pra distância enxergar fora da caixa: sem
    // isso, pixel na borda da caixa vira pico falso gigante.
    const regionPad = Math.round(width * 0.04);
    const x0 = Math.max(0, innerX0 - regionPad);
    const y0 = Math.max(0, innerY0 - regionPad);
    const x1 = Math.min(width - 1, innerX1 + regionPad);
    const y1 = Math.min(height - 1, innerY1 + regionPad);
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    if (bw < 60 || bh < 48) return [box];
    // Distância chamfer até fora do interior, só dentro da caixa.
    const dist = new Float32Array(bw * bh);
    const INF = 1e6;
    // Interior com furos de texto preenchidos: sem isso, a linha
    // de texto entre dois pontos do mesmo balão largo vira "sela"
    // de distância zero e o balão único fatia em vários lóbulos
    // (o balão da direita da página do Near virou 6).
    const region = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y += 1) {
      for (let x = 0; x < bw; x += 1) {
        region[y * bw + x] = closedLight[(y0 + y) * width + x0 + x];
      }
    }
    const filledRegion = fillMaskHoles(region, bw, bh, Infinity);
    for (let i = 0; i < bw * bh; i += 1) dist[i] = filledRegion[i] ? INF : 0;
    for (let y = 0; y < bh; y += 1) {
      for (let x = 0; x < bw; x += 1) {
        const i = y * bw + x;
        if (!dist[i]) continue;
        let best = dist[i];
        if (x > 0) best = Math.min(best, dist[i - 1] + 1);
        if (y > 0) best = Math.min(best, dist[i - bw] + 1);
        if (x > 0 && y > 0) best = Math.min(best, dist[i - bw - 1] + 1.414);
        if (x < bw - 1 && y > 0) best = Math.min(best, dist[i - bw + 1] + 1.414);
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
        if (x < bw - 1 && y < bh - 1) best = Math.min(best, dist[i + bw + 1] + 1.414);
        if (x > 0 && y < bh - 1) best = Math.min(best, dist[i + bw - 1] + 1.414);
        dist[i] = best;
      }
    }
    let maxDist = 0;
    for (let i = 0; i < dist.length; i += 1) if (dist[i] > maxDist) maxDist = dist[i];
    const peakFloor = Math.max(width * 0.016, maxDist * 0.5);
    const peaks: Array<{ x: number; y: number; d: number }> = [];
    const order = Array.from(dist.keys()).sort((a, b) => dist[b] - dist[a]);
    for (const i of order) {
      if (dist[i] < peakFloor || peaks.length >= 4) break;
      const px = i % bw;
      const py = (i / bw) | 0;
      // Pico só dentro da caixa do candidato (a região expandida
      // é só pra distância não mentir na borda).
      if (x0 + px < innerX0 || x0 + px > innerX1 || y0 + py < innerY0 || y0 + py > innerY1) continue;
      const tooClose = peaks.some((peak) => {
        const sep = Math.hypot(peak.x - px, peak.y - py);
        if (sep < Math.max(width * 0.035, Math.min(peak.d, dist[i]) * 1.6)) return true;
        // Pico falso dentro do mesmo lóbulo: o caminho entre eles
        // não desce (sem pescoço). Lóbulo de verdade tem sela.
        let saddle = Infinity;
        for (let step = 1; step < 40; step += 1) {
          const t = step / 40;
          const sx = Math.round(peak.x + (px - peak.x) * t);
          const sy = Math.round(peak.y + (py - peak.y) * t);
          saddle = Math.min(saddle, dist[sy * bw + sx]);
        }
        return saddle > Math.min(peak.d, dist[i]) * 0.9;
      });
      if (tooClose) continue;
      // Ombro do mesmo lóbulo: perto dele a distância continua
      // subindo pro centro de verdade. Pico de lóbulo é máximo
      // local num raio do tamanho do próprio raio.
      const localR = Math.round(dist[i] * 0.95);
      let shoulder = false;
      for (let dy = -localR; dy <= localR && !shoulder; dy += 2) {
        for (let dx = -localR; dx <= localR; dx += 2) {
          if (dx * dx + dy * dy > localR * localR) continue;
          const qx = px + dx;
          const qy = py + dy;
          if (qx < 0 || qy < 0 || qx >= bw || qy >= bh) continue;
          if (dist[qy * bw + qx] > dist[i] * 1.08) { shoulder = true; break; }
        }
      }
      if (shoulder) continue;
      peaks.push({ x: px, y: py, d: dist[i] });
    }
    if (peaks.length < 2) return [box];
    // Cada pixel do interior vai pro pico mais perto; a caixa de
    // cada lóbulo é o alcance dos pixels dele.
    const boxes = peaks.map(() => ({ minX: bw, maxX: -1, minY: bh, maxY: -1, count: 0 }));
    for (let y = 0; y < bh; y += 1) {
      for (let x = 0; x < bw; x += 1) {
        if (!dist[y * bw + x]) continue;
        if (x0 + x < innerX0 || x0 + x > innerX1 || y0 + y < innerY0 || y0 + y > innerY1) continue;
        let best = 0;
        let bestD = Infinity;
        peaks.forEach((peak, index) => {
          const d = (peak.x - x) ** 2 + (peak.y - y) ** 2;
          if (d < bestD) { bestD = d; best = index; }
        });
        const target = boxes[best];
        target.count += 1;
        if (x < target.minX) target.minX = x;
        if (x > target.maxX) target.maxX = x;
        if (y < target.minY) target.minY = y;
        if (y > target.maxY) target.maxY = y;
      }
    }
    const vertical = Math.max(...peaks.map((p) => p.y)) - Math.min(...peaks.map((p) => p.y)) >=
      Math.max(...peaks.map((p) => p.x)) - Math.min(...peaks.map((p) => p.x));
    const sortedPeaks = [...peaks].sort((a, b) => (vertical ? a.y - b.y : a.x - b.x));
    const lobes: HqBalloon[] = [];
    boxes.forEach((sub, index) => {
      if (sub.maxX < sub.minX || sub.count < total * 0.0008) return;
      const subW = sub.maxX - sub.minX + 1;
      const subH = sub.maxY - sub.minY + 1;
      if (subW / width < 0.04 || subH / height < 0.016) return;
      const peak = peaks[index];
      const rank = sortedPeaks.indexOf(peak);
      const before = sortedPeaks[rank - 1];
      const after = sortedPeaks[rank + 1];
      // Clip na faixa do lóbulo: fronteira no meio entre picos.
      const clip = vertical
        ? {
            x0: 0, x1: 1,
            y0: before ? (y0 + (before.y + peak.y) / 2) / height : 0,
            y1: after ? (y0 + (peak.y + after.y) / 2) / height : 1,
          }
        : {
            y0: 0, y1: 1,
            x0: before ? (x0 + (before.x + peak.x) / 2) / width : 0,
            x1: after ? (x0 + (peak.x + after.x) / 2) / width : 1,
          };
      const padX = subW * 0.07;
      const padY = subH * 0.12;
      const lobe = normalizeBalloon({
        id: `${box.id}-lobe-${index}`,
        x: (x0 + sub.minX - padX) / width,
        y: (y0 + sub.minY - padY) / height,
        w: (subW + padX * 2) / width,
        h: (subH + padY * 2) / height,
        clip,
      }, box.id);
      if (lobe) lobes.push(lobe);
    });
    return lobes.length >= 2 ? lobes : [box];
  };

  const base = [
    ...scanMask(closedLight, "balloon", severRadius),
    ...scanMask(closeMask(caption), "caption", captionSever),
    // Rosa exige retângulo cheio e largo: pele/rosto não entra.
    ...scanMask(closeMask(captionPink), "caption-pink", captionSever, { minFill: 0.72, minAspect: 1.2 }),
  ];
  // Balão pequeno que a erosão grande apagou: passada curta e
  // exigente, só entra o que ainda não foi achado.
  const small = scanMask(closedLight, "small", captionSever, { minFill: 0.6, minRing: 0.62 });
  const overlapsExisting = (balloon: HqBalloon, list: HqBalloon[]) => list.some((other) => {
    const overlapW = Math.min(balloon.x + balloon.w, other.x + other.w) - Math.max(balloon.x, other.x);
    const overlapH = Math.min(balloon.y + balloon.h, other.y + other.h) - Math.max(balloon.y, other.y);
    if (overlapW <= 0 || overlapH <= 0) return false;
    const smaller = Math.min(balloon.w * balloon.h, other.w * other.h);
    return overlapW * overlapH > smaller * 0.55;
  });
  const found: HqBalloon[] = [];
  for (const candidate of base) found.push(...splitLobes(candidate));
  for (const candidate of small) {
    if (!overlapsExisting(candidate.balloon, found)) found.push(candidate.balloon);
  }

  // Dedupe: caixa quase toda dentro de outra (reflexo interno) ou
  // duplicata da mesma forma sai; fica a maior.
  const deduped = found.filter((balloon, index) =>
    !found.some((other, otherIndex) => {
      if (otherIndex === index) return false;
      const overlapW = Math.min(balloon.x + balloon.w, other.x + other.w) - Math.max(balloon.x, other.x);
      const overlapH = Math.min(balloon.y + balloon.h, other.y + other.h) - Math.max(balloon.y, other.y);
      if (overlapW <= 0 || overlapH <= 0) return false;
      const overlap = overlapW * overlapH;
      const smaller = Math.min(balloon.w * balloon.h, other.w * other.h);
      return overlap > smaller * 0.72 && other.w * other.h > balloon.w * balloon.h;
    }),
  );
  return sortBalloonsReadingOrder(deduped.slice(0, 60), rtl);
}

/** Analisa a página em resolução alta: reduzir pra 720 quebrava o
 *  contorno fino dos balões e fundia os lóbulos. Null = não deu. */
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
    const scale = Math.min(1, 1600 / image.naturalWidth, 2400 / image.naturalHeight);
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
  clip?: { x0: number; y0: number; x1: number; y1: number } | null,
): BalloonShapeMask | null {
  if (width < 24 || height < 16 || data.length < width * height * 4) return null;
  const total = width * height;
  // Tipo por pixel (1 branco, 2 amarelo, 3 rosa): misturar tudo num
  // "claro" só fazia o vizinho branco grande vencer a caixa amarela
  // do centro e o zoom mostrar a área errada (auditoria 2026-12-27).
  const kindOf = (r: number, g: number, b: number): number => {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (r >= 185 && g >= 145 && b <= 115 && r - b >= 90 && g - b >= 55) return 2;
    if (r >= 205 && g >= 150 && b >= 150 && r - g >= 14 && r - b >= 14 && max - min <= 100) return 3;
    if (min >= 185 && max - min <= 60) return 1;
    return 0;
  };
  const light = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    light[i] = kindOf(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]);
  }

  interface Component {
    pixels: number[];
    kind: number;
    minX: number; maxX: number; minY: number; maxY: number;
    touchesEdge: boolean;
  }
  const seen = new Uint8Array(total);
  const components: Component[] = [];
  const stack: number[] = [];
  for (let start = 0; start < total; start += 1) {
    if (!light[start] || seen[start]) continue;
    const component: Component = {
      pixels: [], kind: light[start], minX: width, maxX: 0, minY: height, maxY: 0, touchesEdge: false,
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
      if (px > 0 && light[index - 1] === component.kind && !seen[index - 1]) { seen[index - 1] = 1; stack.push(index - 1); }
      if (px < width - 1 && light[index + 1] === component.kind && !seen[index + 1]) { seen[index + 1] = 1; stack.push(index + 1); }
      if (py > 0 && light[index - width] === component.kind && !seen[index - width]) { seen[index - width] = 1; stack.push(index - width); }
      if (py < height - 1 && light[index + width] === component.kind && !seen[index + width]) { seen[index + width] = 1; stack.push(index + width); }
    }
    if (component.pixels.length >= total * 0.01) components.push(component);
  }
  if (components.length === 0) return null;

  // O balão é o componente grande perto do centro do recorte;
  // vizinho cortado na borda e brilho de pele/fundo perdem.
  const centerX = width / 2;
  const centerY = height / 2;
  // Tipo dominante no miolo do recorte: o balão pedido está no
  // centro; vizinho de outro tipo (branco ao lado da caixa amarela)
  // não pode vencer só por ser maior.
  const centerKindCounts = [0, 0, 0, 0];
  for (let y = Math.floor(height * 0.35); y < height * 0.65; y += 1) {
    for (let x = Math.floor(width * 0.35); x < width * 0.65; x += 1) {
      centerKindCounts[light[y * width + x]] += 1;
    }
  }
  // Só entre os tipos de balão (1..3): texto denso no miolo (índice
  // 0) não pode anular o tipo dominante e deixar vizinho vencer.
  const centerKindMax = Math.max(centerKindCounts[1], centerKindCounts[2], centerKindCounts[3]);
  const centerKind = centerKindMax > 0 ? centerKindCounts.indexOf(centerKindMax, 1) : 0;
  const score = (component: Component) => {
    const cx = (component.minX + component.maxX) / 2;
    const cy = (component.minY + component.maxY) / 2;
    const distance = Math.hypot((cx - centerX) / width, (cy - centerY) / height);
    const containsCenter =
      centerX >= component.minX && centerX <= component.maxX &&
      centerY >= component.minY && centerY <= component.maxY;
    const kindFactor = centerKind === 0 ? 1 : component.kind === centerKind ? 4 : 0.2;
    return component.pixels.length * (component.touchesEdge ? 0.25 : 1)
      * kindFactor * (containsCenter ? 2 : 1) / (1 + distance * 6);
  };
  const primary = [...components].sort((a, b) => score(b) - score(a))[0];
  if (primary.pixels.length < total * 0.03) return null;
  // Componente que domina o recorte é calha/margem/céu conectado,
  // não balão: aceitar gerava a forma branca gigante sem texto
  // do print. Null cai na elipse, que ao menos mostra a fala.
  if (primary.pixels.length > total * 0.55) return null;
  if (primary.maxX - primary.minX > width * 0.94 && primary.maxY - primary.minY > height * 0.72) return null;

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
    if (component === primary || component.touchesEdge || component.kind !== primary.kind) continue;
    if (component.pixels.length < primary.pixels.length * 0.06) continue;
    const overlaps =
      component.minX <= primary.maxX + joinPadX && component.maxX >= primary.minX - joinPadX &&
      component.minY <= primary.maxY + joinPadY && component.maxY >= primary.minY - joinPadY;
    if (overlaps) paint(component);
  }

  // Fechamento cobre o texto e pontes finas; a dilatação final
  // inclui o contorno preto inteiro na forma.
  const closeRadius = Math.min(4, Math.max(2, Math.round(width * 0.008)));
  const outlineRadius = Math.min(5, Math.max(2, Math.round(width * 0.008)));
  const closed = erodeMask(dilateMask(seed, width, height, closeRadius), width, height, closeRadius);
  let mask = dilateMask(closed, width, height, outlineRadius);
  // A dilatação final só pode comer contorno (escuro/cinza/vermelho
  // da caixa rosa) e o próprio interior da caixa colorida, nunca
  // fundo colorido do quadro: sem franja azul em volta do branco e
  // sem cortar o amarelo/rosa saturado da narração.
  const nearClosed = dilateMask(closed, width, height, 1);
  for (let i = 0; i < total; i += 1) {
    if (!mask[i] || closed[i] || nearClosed[i]) continue;
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (primary.kind !== 1 && kindOf(r, g, b) === primary.kind) continue;
    if (r >= 120 && r - g >= 60 && r - b >= 60) continue; // contorno vermelho
    if (max > 175 && max - min > 70) mask[i] = 0;
  }

  // Furos internos pequenos (texto, arco entre lóbulos) viram
  // forma. Furo grande NÃO: calha/margem em volta do quadro
  // formava um anel e o preenchimento antigo pintava o quadro
  // inteiro de branco, apagando a arte (print do Near).
  let seedArea = 0;
  for (let i = 0; i < total; i += 1) if (mask[i]) seedArea += 1;
  mask = fillMaskHoles(mask, width, height, Math.max(400, seedArea * 0.35));
  // Lóbulo de cluster: forma restrita à faixa dele, senão o
  // cluster ligado inteiro volta no zoom de um lóbulo só.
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
  // Forma que cobre quase o recorte inteiro não é balão, é fundo.
  if (trimWidth > width * 0.98 && trimHeight > height * 0.98) return null;
  // Forma vazada (anel de calha, rede de margem): área muito
  // menor que a caixa dela não é balão cheio.
  let maskArea = 0;
  for (let i = 0; i < total; i += 1) if (mask[i]) maskArea += 1;
  if (maskArea / (trimWidth * trimHeight) < 0.32) return null;
  if (maskArea > total * 0.68) return null;
  // Borda suavizada: pixel da forma colado no exterior entra com
  // alfa parcial — ampliado, o contorno não vira escadinha serrilhada.
  const inner = erodeMask(mask, width, height, 1);
  const alpha = new Uint8ClampedArray(trimWidth * trimHeight);
  for (let y = 0; y < trimHeight; y += 1) {
    for (let x = 0; x < trimWidth; x += 1) {
      const index = (minY + y) * width + minX + x;
      alpha[y * trimWidth + x] = inner[index] ? 255 : mask[index] ? 150 : 0;
    }
  }
  return { x: minX, y: minY, width: trimWidth, height: trimHeight, alpha };
}

/**
 * Nitidez do balão ampliado: a fonte costuma ter poucos pixels pro
 * tamanho que o zoom mostra, e ampliar puro borra o texto. Máscara
 * de nitidez (unsharp) leve + contraste discreto devolvem o traço
 * sem inventar detalhe. Alfa não é tocado.
 */
export function sharpenBalloonPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  amount = 0.85,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  if (width < 3 || height < 3 || data.length < width * height * 4) return out;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = (y * width + x) * 4;
      if (data[index + 3] === 0) continue;
      for (let channel = 0; channel < 3; channel += 1) {
        const center = data[index + channel];
        const blur = (
          data[index - width * 4 + channel] + data[index + width * 4 + channel] +
          data[index - 4 + channel] + data[index + 4 + channel]
        ) / 4;
        const sharpened = center + (center - blur) * amount;
        out[index + channel] = Math.round((sharpened - 128) * 1.06 + 128);
      }
    }
  }
  return out;
}

/**
 * Realce do texto no zoom, aplicado na resolução FINAL (depois de
 * ampliar): a página da fonte tem poucos pixels por balão e o
 * realce na resolução nativa só engrossava o borrão (print do
 * Near, 2026-12-27). Interior de balão é fundo claro + tinta:
 * pixel pouco saturado passa por uma curva suave (smoothstep) na
 * luminância — fundo vira branco limpo, núcleo da letra vira
 * preto e a borda da letra ganha transição curta e nítida, como
 * tinta refeita, sem inventar traço que a fonte não tem. Pixel
 * saturado (caixa amarela/rosa, texto vermelho) mantém a cor, só
 * com contraste leve. Alfa intocado.
 */
export function enhanceBalloonPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  if (width < 3 || height < 3 || data.length < width * height * 4) return out;
  const inkLow = 82;
  const inkHigh = 198;
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] === 0) continue;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max - min <= 64) {
      const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
      let t = (luminance - inkLow) / (inkHigh - inkLow);
      t = Math.min(1, Math.max(0, t));
      t = t * t * (3 - 2 * t);
      const value = Math.round(t * 255);
      out[i] = value;
      out[i + 1] = value;
      out[i + 2] = value;
    } else {
      // Cor saturada: contraste leve em volta do meio, sem lavar
      // o amarelo/rosa da caixa nem apagar o texto colorido.
      for (let channel = 0; channel < 3; channel += 1) {
        out[i + channel] = Math.round((data[i + channel] - 128) * 1.12 + 128);
      }
    }
  }
  return out;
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

/**
 * Folga inicial generosa: a pontinha do balão costuma passar
 * bem da caixa do lóbulo (no print do Near ela descia mais de
 * uma altura de balão) e a folga antiga de 16% cortava a
 * pontinha reta. Se mesmo assim a forma encostar na borda do
 * recorte, quem extrai dobra a folga daquele lado e tenta de
 * novo (balloonMaskCropTouch), até a forma caber inteira.
 */
export function initialBalloonCropGrow(balloon: HqBalloon): BalloonCropGrow {
  return {
    left: Math.max(balloon.w * 0.3, 0.03),
    right: Math.max(balloon.w * 0.3, 0.03),
    top: Math.max(balloon.h * 0.6, 0.04),
    bottom: Math.max(balloon.h * 0.6, 0.04),
  };
}

export function balloonCropRect(balloon: HqBalloon, grow: BalloonCropGrow): BalloonCropRect {
  return {
    x0: Math.max(0, balloon.x - grow.left),
    y0: Math.max(0, balloon.y - grow.top),
    x1: Math.min(1, balloon.x + balloon.w + grow.right),
    y1: Math.min(1, balloon.y + balloon.h + grow.bottom),
  };
}

/**
 * Lados em que a forma encostou na borda do recorte e pode estar
 * cortada (pontinha fora do recorte). Não conta borda da página
 * (não há mais página pra mostrar) nem o clip do lóbulo (corte
 * intencional na faixa dele).
 */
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

/**
 * Contorno preto em volta da forma do balão (pedido do Near pra
 * melhorar o corte): anel preto seguindo o layout do balão,
 * incluindo a pontinha, sobre o alfa já aplicado. Interior e
 * texto não são tocados.
 */
export function paintBalloonOutline(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  outlineWidth?: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(data);
  if (width < 8 || height < 8 || data.length < width * height * 4) return out;
  const radius = outlineWidth ?? Math.min(4, Math.max(2, Math.round(Math.min(width, height) * 0.005)));
  const shape = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i += 1) {
    if (data[i * 4 + 3] >= 128) shape[i] = 1;
  }
  const dilated = dilateMask(shape, width, height, radius);
  const inner = erodeMask(shape, width, height, 1);
  for (let i = 0; i < width * height; i += 1) {
    const isRing = dilated[i] && !shape[i];
    const isEdge = shape[i] && !inner[i];
    if (isRing || isEdge) {
      out[i * 4] = 0;
      out[i * 4 + 1] = 0;
      out[i * 4 + 2] = 0;
      out[i * 4 + 3] = 255;
    }
  }
  return out;
}
