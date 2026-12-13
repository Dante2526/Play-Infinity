/**
 * Parser de VTT puro (sem deps React/Firebase) — extraído de
 * NetflixPlayerSkin.tsx para ser testável em node.
 *
 * Segurança (relatório #12): o regex de strip de tags agora cobre TODAS as
 * tags HTML <...>, nao apenas timestamps VTT <00:00:01.000>. Antes,
 * <script>alert(1)</script> ou <img onerror=alert(1)> passavam intactos
 * pelo parseVtt e eram injetados no DOM via dangerouslySetInnerHTML no
 * activeCue (NetflixPlayerSkin.tsx linha 1718). Agora o texto sanitizado
 * e renderizado como texto puro (React escapa automaticamente).
 *
 * Source original: src/components/NetflixPlayerSkin.tsx linhas 112-150.
 */

/** Teto do offset de sincronia (s): além disso é erro de toque, não sync. */
export const MAX_SUBTITLE_OFFSET_SECONDS = 120;

/** Clamp + arredonda o offset; inválido => 0. Nunca devolve valor que
 *  a restauração rejeitaria (offset "sumia" ao reabrir). */
export function clampSubtitleOffset(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const clamped = Math.min(MAX_SUBTITLE_OFFSET_SECONDS, Math.max(-MAX_SUBTITLE_OFFSET_SECONDS, n));
  return Math.round(clamped * 100) / 100;
}

export interface VttCue {
  start: number;
  end: number;
  text: string;
}

function timeToSeconds(t: string): number {
  const parts = t.trim().split(":");
  let h = 0, m = 0, s = 0;
  if (parts.length === 3) {
    h = parseFloat(parts[0]);
    m = parseFloat(parts[1]);
    s = parseFloat(parts[2]);
  } else {
    m = parseFloat(parts[0]);
    s = parseFloat(parts[1]);
  }
  return h * 3600 + m * 60 + s;
}

/**
 * Parseia um VTT em cues. Stripa TODAS as tags HTML do texto do cue
 * (timestamps VTT <00:00:01.000>, <i>/<b>/<u> de formatação, <script>,
 * <img>, <iframe>, etc.). O texto resultante e seguro para renderização
 * como texto puro em React (que escapa < > automaticamente).
 *
 * Edge case: texto literal com < > (raro em legendas) pode ser parcialmente
 * comido — tradeoff aceito por segurança.
 */
export function parseVtt(vttText: string): VttCue[] {
  const cues: VttCue[] = [];
  const text = vttText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n|\r/g, "\n")
    .replace(/^WEBVTT[^\n]*\n/, "");
  const blocks = text.split(/\n\n+/);
  for (const block of blocks) {
    const lines = block.trim().split("\n");
    const arrowIdx = lines.findIndex(l => l.includes("-->"));
    if (arrowIdx === -1) continue;
    const match = lines[arrowIdx].match(/^([\d:.,]+)\s+-->\s+([\d:.,]+)/);
    if (!match) continue;
    const start = timeToSeconds(match[1].replace(",", "."));
    const end = timeToSeconds(match[2].replace(",", "."));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const textLines = lines.slice(arrowIdx + 1).filter(l => !l.startsWith("NOTE") && l.trim() !== "");
    if (textLines.length === 0) continue;
    // Stripa TODAS as tags HTML <...> (superset do regex antigo que so pegava
    // timestamps VTT <\d{2}:\d{2}[^>]*>). Preven XSS via legendas externas
    // do SubtitleCat injetadas no DOM via dangerouslySetInnerHTML.
    const rawText = textLines
      .join("\n")
      .replace(/<[^>]+>/g, "")
      .replace(/\{\\[^}]+\}/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&#(\d+);/g, (_m, code) => {
        const cp = Number(code);
        return cp >= 32 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      })
      .replace(/&amp;/gi, "&")
      .trim();
    if (!rawText) continue;
    cues.push({ start, end, text: rawText });
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues;
}

/** Escala de drift válida (25->23.976 = 0,959; 23.976->25 = 1,043);
 *  fora da faixa é erro de chamada e volta p/ 1 (sem correção). */
export function clampSubtitleScale(scale: unknown): number {
  const n = Number(scale);
  return Number.isFinite(n) && n >= 0.9 && n <= 1.1 ? n : 1;
}

/**
 * Retorna o texto das falas ativas no instante
 * `currentTime * scale + offsetSeconds`. Usa busca binária O(log n)
 * para rodar a 60fps sem overhead em celulares.
 * Offset positivo adianta a legenda (exibe mais cedo quando a voz vem antes);
 * offset negativo atrasa a legenda. `scale` corrige drift de fps
 * (legenda 25fps em stream 23.976fps: scale = 23.976/25). Cues
 * simultâneos são combinados.
 */
export function findActiveSubtitleText(
  cues: readonly VttCue[],
  currentTime: number,
  offsetSeconds = 0,
  scale = 1,
): string | null {
  if (!cues.length || !Number.isFinite(currentTime)) return null;
  const lookupTime = currentTime * clampSubtitleScale(scale)
    + (Number.isFinite(offsetSeconds) ? offsetSeconds : 0);

  // Busca binária pelo último cue com start <= lookupTime
  let lo = 0;
  let hi = cues.length - 1;
  let lastStartIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (cues[mid].start <= lookupTime) {
      lastStartIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (lastStartIdx === -1) return null;

  // Recua enquanto cues anteriores ainda puderem estar ativos. A janela é
  // por TEMPO (não por contagem): uma cue longa (placa/música, minutos)
  // sobreposta a dezenas de falas curtas sumia com o teto antigo de 20 cues.
  // Teto de contagem alto só como proteção contra arquivo patológico.
  let firstIdx = lastStartIdx;
  // Sem corte por tempo: uma cue longa (placa/música >15min) ativa
  // atrás de cues curtas já encerradas sumia com o break antigo.
  // Teto de contagem protege contra arquivo patológico.
  let scanned = 0;
  for (let i = lastStartIdx - 1; i >= 0 && scanned < 1000; i--, scanned++) {
    if (cues[i].end >= lookupTime) firstIdx = i;
  }

  const seen = new Set<string>();
  const activeLines: string[] = [];
  for (let i = firstIdx; i <= lastStartIdx; i++) {
    const cue = cues[i];
    if (lookupTime >= cue.start && lookupTime <= cue.end && !seen.has(cue.text)) {
      seen.add(cue.text);
      activeLines.push(cue.text);
    }
  }
  return activeLines.length > 0 ? activeLines.join("\n") : null;
}

/**
 * Calcula o offset exato para alinhar a fala mais próxima (dentro de ±windowSeconds)
 * ao instante atual da reprodução ("Sincronizar na Fala" em 1 toque).
 */
export function computeSnapOffsetToSpeech(
  cues: readonly VttCue[],
  currentTime: number,
  currentOffset = 0,
  windowSeconds = 12,
  scale = 1,
): number | null {
  if (!cues.length || !Number.isFinite(currentTime)) return null;
  const lookup = currentTime * clampSubtitleScale(scale)
    + (Number.isFinite(currentOffset) ? currentOffset : 0);
  let bestCue: VttCue | null = null;
  let bestDist = Infinity;

  for (const cue of cues) {
    const dist = Math.abs(cue.start - lookup);
    if (dist <= windowSeconds && dist < bestDist) {
      bestDist = dist;
      bestCue = cue;
    }
  }
  if (!bestCue) return null;
  // Novo offset faz `currentTime * scale + newOffset === bestCue.start`
  const rawOffset = bestCue.start - currentTime * clampSubtitleScale(scale);
  return clampSubtitleOffset(Math.round(rawOffset * 10) / 10);
}
