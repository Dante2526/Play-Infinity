// Storyboard REAL do arquivo (miniaturas com timestamp) — infra cliente.
//
// Hoje a prévia do scrub usa stills/backdrops do TMDB, que NÃO têm
// timestamp (ver getTimelinePreviewImages em services/tmdb.ts): são
// ilustrativos e rotulados como tal. Prévia de verdade — o frame daquele
// segundo — só existe se o backend/provedor entregar um storyboard do
// próprio arquivo. Este módulo deixa o cliente pronto para isso, sem
// inventar endpoint:
//
// Contrato futuro (um dos dois, a definir com o backend):
//   A) WebVTT de thumbnails (padrão Video.js/JW/Plyr): cues com payload
//      "sprite.jpg#xywh=x,y,w,h" ou uma imagem por cue. Parse com
//      parseStoryboardVtt(texto, urlDoVtt) — URLs relativas resolvem
//      contra a URL do .vtt.
//   B) JSON: lista de cues {start,end,url,x,y,w,h,sheetWidth,sheetHeight}
//      (segundos; x/y/w/h opcionais p/ imagem inteira). Valide com
//      normalizeStoryboardCues(json).
//
// Integração quando houver fonte: buscar preguiçosamente no primeiro
// scrub/hover (mesma demanda de useProgressScrubber), selecionar com
// selectStoryboardCue(cues, hoverTime) e renderizar no ScrubPreviewCard
// com sprite={cue} isIllustrative={false}. Sem cue para o tempo (gap),
// cair para a prévia ilustrativa TMDB ou só o tempo — nunca fingir frame.
// Sprite exige sheetWidth/sheetHeight para o recorte CSS responsivo do
// card; sem as dimensões da folha, prefira imagem por cue.

export interface StoryboardCue {
  /** Início do intervalo, em segundos (inclusivo). */
  start: number;
  /** Fim do intervalo, em segundos (exclusivo; ver selectStoryboardCue). */
  end: number;
  /** URL da imagem ou da folha sprite (sem o fragmento #xywh). */
  url: string;
  /** Recorte na folha sprite, em px. Ausentes = imagem inteira é o frame. */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** Dimensões da folha sprite, em px (p/ recorte CSS em %). */
  sheetWidth?: number;
  sheetHeight?: number;
}

const XYWH_FRAGMENT = /#xywh=(?:pixel:)?(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/;

function isValidCrop(x: number, y: number, w: number, h: number): boolean {
  return [x, y, w, h].every(Number.isFinite) && x >= 0 && y >= 0 && w > 0 && h > 0;
}

/** Separa "sprite.jpg#xywh=0,0,160,90" em url + recorte. null = inválido. */
function splitXywh(rawUrl: string): { url: string; crop?: { x: number; y: number; w: number; h: number } } | null {
  if (!rawUrl.includes('#xywh=')) return { url: rawUrl };
  const match = rawUrl.match(XYWH_FRAGMENT);
  // #xywh presente mas ilegível (ex.: percentuais): descartar a cue em vez
  // de mostrar a folha inteira como se fosse o frame.
  if (!match) return null;
  const [, xs, ys, ws, hs] = match;
  const crop = { x: Number(xs), y: Number(ys), w: Number(ws), h: Number(hs) };
  if (!isValidCrop(crop.x, crop.y, crop.w, crop.h)) return null;
  return { url: rawUrl.slice(0, match.index), crop };
}

function resolveUrl(url: string, baseUrl?: string): string {
  if (!baseUrl) return url;
  try {
    return new URL(url, baseUrl).toString();
  } catch {
    return url;
  }
}

function sortCues(cues: StoryboardCue[]): StoryboardCue[] {
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** "HH:MM:SS.mmm" ou "MM:SS.mmm" → segundos. NaN se inválido. */
function parseVttTimestamp(value: string): number {
  const trimmed = value.trim();
  // HH:MM:SS.mmm (MM/SS < 60) ou MM:SS.mmm (MM pode passar de 59).
  const match =
    trimmed.match(/^(\d+):([0-5]\d):([0-5]\d)[.,](\d{1,3})$/) ??
    trimmed.match(/^()(\d+):([0-5]\d)[.,](\d{1,3})$/);
  if (!match) return NaN;
  const [, hours, minutes, seconds, millis] = match;
  const totalMinutes = (hours ? Number(hours) * 60 : 0) + Number(minutes);
  return totalMinutes * 60 + Number(seconds) + Number(millis.padEnd(3, '0')) / 1000;
}

/**
 * Parse de WebVTT de thumbnails. Aceita cue com ou sem identificador,
 * blocos NOTE/STYLE/REGION (ignorados), settings após o fim do cue e
 * payload sprite (#xywh) ou imagem única. Cues inválidas são puladas.
 * Retorna cues ordenadas por start.
 */
export function parseStoryboardVtt(text: string, baseUrl?: string): StoryboardCue[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/);
  const cues: StoryboardCue[] = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    if (/^WEBVTT\b/.test(lines[0]) || /^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;

    const timingIndex = lines.findIndex((line) => line.includes('-->'));
    if (timingIndex === -1) continue;
    const [startRaw, endAndSettings] = lines[timingIndex].split('-->');
    const start = parseVttTimestamp(startRaw ?? '');
    const end = parseVttTimestamp((endAndSettings ?? '').trim().split(/\s+/)[0] ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;

    const payload = lines.slice(timingIndex + 1)[0]?.split(/\s+/)[0];
    if (!payload) continue;
    const split = splitXywh(payload);
    if (!split || !split.url) continue;

    cues.push({
      start,
      end,
      url: resolveUrl(split.url, baseUrl),
      ...(split.crop ? { x: split.crop.x, y: split.crop.y, w: split.crop.w, h: split.crop.h } : {}),
    });
  }
  return sortCues(cues);
}

/**
 * Valida/normaliza a lista JSON de cues vinda de um futuro backend.
 * Itens inválidos são descartados; #xywh na URL é extraído se x/y/w/h
 * não vierem separados. Retorna cues ordenadas por start.
 */
export function normalizeStoryboardCues(input: unknown, baseUrl?: string): StoryboardCue[] {
  if (!Array.isArray(input)) return [];
  const cues: StoryboardCue[] = [];

  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const start = Number(raw.start);
    const end = Number(raw.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    if (typeof raw.url !== 'string' || !raw.url.trim()) continue;

    const split = splitXywh(raw.url.trim());
    if (!split || !split.url) continue;

    const hasCropFields = ['x', 'y', 'w', 'h'].some((key) => raw[key] !== undefined);
    let crop = split.crop;
    if (hasCropFields) {
      const x = Number(raw.x);
      const y = Number(raw.y);
      const w = Number(raw.w);
      const h = Number(raw.h);
      if (!isValidCrop(x, y, w, h)) continue;
      crop = { x, y, w, h };
    }

    const sheetWidth = Number(raw.sheetWidth);
    const sheetHeight = Number(raw.sheetHeight);
    cues.push({
      start,
      end,
      url: resolveUrl(split.url, baseUrl),
      ...(crop ? { x: crop.x, y: crop.y, w: crop.w, h: crop.h } : {}),
      ...(Number.isFinite(sheetWidth) && sheetWidth > 0 ? { sheetWidth } : {}),
      ...(Number.isFinite(sheetHeight) && sheetHeight > 0 ? { sheetHeight } : {}),
    });
  }
  return sortCues(cues);
}

/**
 * Cue exata do tempo pedido: intervalo [start, end) — start inclusivo,
 * end exclusivo (o boundary pertence à próxima cue). Exceção: o fim da
 * última cue é inclusivo, para o hover em 100% (tempo == duração) ainda
 * mostrar o último frame. Antes da primeira, em gap ou depois do fim:
 * null (o chamador decide o fallback honesto). Cues devem vir ordenadas
 * (parse/normalize já ordenam).
 */
export function selectStoryboardCue(cues: StoryboardCue[], time: number): StoryboardCue | null {
  if (!Array.isArray(cues) || cues.length === 0 || !Number.isFinite(time) || time < 0) return null;

  // Última cue com start <= time (busca binária); depois volta enquanto
  // uma cue anterior mais longa ainda cobrir o tempo (overlap raro).
  let lo = 0;
  let hi = cues.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= time) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate === -1) return null;

  for (let i = candidate; i >= 0; i -= 1) {
    const cue = cues[i];
    if (time < cue.end) return cue;
    if (i === cues.length - 1 && time === cue.end) return cue;
  }
  return null;
}
