/**
 * Helpers puros para busca, validação, decodificação e conversão de legendas
 * externas (SubtitleCat / SRT -> VTT), extraídos de `subtitlesRoutes.ts`
 * para serem testáveis em Node puro sem Express/cheerio.
 */

export interface SubtitleCatSearchItem {
  href: string;
  text: string;
}

export interface SubtitleCatAnchor {
  href: string;
  id?: string;
}

/** Língua REAL da faixa: "pt" = português sem variante provada (nunca
 *  anunciar como PT-BR); "pt-PT" só com prova explícita da fonte. */
export type SubtitleLang = "pt-BR" | "pt-PT" | "pt";

/**
 * Versão do cache em disco das legendas. Subir quando o critério de
 * casamento/rótulo mudar: arquivos da versão anterior (inclusive os de
 * obra errada casados pelo critério antigo, TTL 30d) deixam de ser
 * servidos em vez de seguir valendo até expirar.
 * v2 (2026-12-22): casamento por ano/região, forced/parcial sinalizado,
 * pt-PT sem rótulo PT-BR.
 */
export const SUBTITLE_CACHE_VERSION = 2;

/** Versão de conteúdo p/ URL versionada (?v=): muda quando o arquivo é
 *  regravado (refresh), então cache HTTP velho não serve conteúdo antigo. */
export function subtitleCacheContentVersion(mtimeMs: number, sizeBytes: number): string {
  return `${Math.floor(mtimeMs).toString(36)}-${sizeBytes.toString(36)}`;
}

/** URL do arquivo de legenda com versão de conteúdo (refresh = URL nova). */
export function subtitleKeyUrl(cacheKey: string, contentVersion?: string): string {
  const base = `/api/subtitle-file?key=${encodeURIComponent(cacheKey)}`;
  return contentVersion ? `${base}&v=${encodeURIComponent(contentVersion)}` : base;
}

/** ETag forte do arquivo servido (revalidação barata com no-cache). */
export function subtitleFileEtag(mtimeMs: number, sizeBytes: number): string {
  return `"sub-${subtitleCacheContentVersion(mtimeMs, sizeBytes)}"`;
}

/**
 * Legenda forçada/parcial declarada no nome ("forced", "signs & songs",
 * "songs only"): só traduz placas/músicas/falas estrangeiras — nunca pode
 * virar a principal em silêncio quando existe faixa completa.
 */
export function detectSubtitleForced(text: string): boolean {
  const raw = String(text || "");
  return /(?:^|[\s._\-(\[])forced(?:$|[\s._\-)\]])/i.test(raw) ||
    /\bsigns?[\s._-]*(?:&|and|\+)?[\s._-]*songs?\b/i.test(raw) ||
    /\bsongs?\s+only\b/i.test(raw);
}

/**
 * Decodifica bytes de `.srt` respeitando BOM: UTF-16LE (FF FE) e UTF-16BE
 * (FE FF) são decodificados como UTF-16 (sem isso, cada caractere ASCII
 * vira "X\0" e os acentos viram mojibake); UTF-8 (EF BB BF ou sem BOM) é
 * tentado de forma estrita, caindo para Windows-1252 (ISO-8859-1
 * estendido), muito comum em legendas PT-BR antigas onde acentos
 * (`é`, `ç`, `ã`) viravam `` ao decodificar direto em UTF-8.
 */
export function decodeSubtitleBuffer(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes).replace(/^\uFEFF/, "");
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes).replace(/^\uFEFF/, "");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

/**
 * Normaliza um timestamp de legenda para `HH:MM:SS.mmm`. Aceita
 * `HH:MM:SS,mmm`/`H:MM:SS.mmm` e também `MM:SS,mmm` (sem horas, comum em
 * SRT de episódios curtos/animes), inclusive minutos totais acima de 59
 * (ex.: `75:30,500` → `01:15:30.500`). Retorna null se inválido
 * (segundos/minutos fora de faixa quando há horas).
 */
export function normalizeSubtitleTimestamp(raw: string): string | null {
  const m = String(raw || "").trim().match(/^(?:(\d{1,3}):)?(\d{1,3}):(\d{2})[,.](\d{3})$/);
  if (!m) return null;
  const hasHours = m[1] !== undefined;
  const hours = hasHours ? Number(m[1]) : 0;
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  if (seconds > 59) return null;
  if (hasHours && minutes > 59) return null;
  const totalMinutes = hours * 60 + minutes;
  const hh = String(Math.floor(totalMinutes / 60)).padStart(2, "0");
  const mm = String(totalMinutes % 60).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return `${hh}:${mm}:${ss}.${m[4]}`;
}

/**
 * Conta cues num VTT/SRT convertido, aceitando timestamps com ou sem
 * horas (`HH:MM:SS.mmm -->` e `MM:SS.mmm -->`).
 */
export function countVttCues(vtt: string): number {
  return (String(vtt || "").match(/(?:\d{1,3}:)?\d{1,3}:\d{2}[,.]\d{3}\s+-->/g) || []).length;
}

export interface SubtitleTimingStats {
  cueCount: number;
  firstCueStartSec: number | null;
  /** Fim do último cue (s): proxy da duração p/ a qual a legenda foi
   *  sincronizada — o cliente compara com a duração real do stream. */
  lastCueEndSec: number | null;
}

function timestampToSeconds(raw: string): number | null {
  const normalized = normalizeSubtitleTimestamp(raw);
  if (!normalized) return null;
  const [h, m, s] = normalized.split(":");
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

/** Estatísticas de timing de um VTT/SRT convertido (metadados da alternativa). */
export function subtitleTimingStats(vtt: string): SubtitleTimingStats {
  const re = /((?:\d{1,3}:)?\d{1,3}:\d{2}[,.]\d{3})\s+-->\s+((?:\d{1,3}:)?\d{1,3}:\d{2}[,.]\d{3})/g;
  let cueCount = 0;
  let firstCueStartSec: number | null = null;
  let lastCueEndSec: number | null = null;
  for (const match of String(vtt || "").matchAll(re)) {
    const start = timestampToSeconds(match[1]);
    const end = timestampToSeconds(match[2]);
    if (start === null || end === null) continue;
    cueCount++;
    if (firstCueStartSec === null || start < firstCueStartSec) firstCueStartSec = start;
    if (lastCueEndSec === null || end > lastCueEndSec) lastCueEndSec = end;
  }
  return { cueCount, firstCueStartSec, lastCueEndSec };
}

/**
 * Assinatura de timing p/ dedupe: mesma sincronia com texto/tradução
 * diferentes colide (contagem + inícios amostrados + último fim,
 * arredondados a 0,5s); sincronia de outro fps/corte não colide.
 */
export function subtitleTimingSignature(vtt: string): string {
  const re = /((?:\d{1,3}:)?\d{1,3}:\d{2}[,.]\d{3})\s+-->\s+((?:\d{1,3}:)?\d{1,3}:\d{2}[,.]\d{3})/g;
  const starts: number[] = [];
  let lastEnd = 0;
  for (const match of String(vtt || "").matchAll(re)) {
    const start = timestampToSeconds(match[1]);
    const end = timestampToSeconds(match[2]);
    if (start === null || end === null) continue;
    starts.push(start);
    if (end > lastEnd) lastEnd = end;
  }
  if (!starts.length) return "empty";
  starts.sort((a, b) => a - b);
  const sampleIdx = [0, 0.25, 0.5, 0.75, 1].map((f) =>
    Math.min(starts.length - 1, Math.floor(f * starts.length)));
  const round = (n: number) => Math.round(n * 2) / 2;
  return [
    starts.length,
    ...sampleIdx.map((i) => round(starts[i])),
    round(lastEnd),
  ].join(":");
}

/** fps declarado no nome do release/arquivo ("25fps", "23.976", "23,976fps"). */
export function parseSubtitleFpsMilli(text: string): number | null {
  const raw = String(text || "");
  if (/\b23[.,]976\s*(?:fps)?\b/i.test(raw)) return 23976;
  if (/\b25\s*fps\b/i.test(raw) || /(?:^|[\s._-])25fps(?:$|[\s._-])/i.test(raw)) return 25000;
  if (/\b24\s*fps\b/i.test(raw) || /(?:^|[\s._-])24fps(?:$|[\s._-])/i.test(raw)) return 24000;
  if (/\b29[.,]97\s*(?:fps)?\b/i.test(raw)) return 29970;
  return null;
}

/** Release de origem reconhecível no nome ("WEB-DL", "HDTV", "BluRay"...). */
export function parseSubtitleRelease(text: string): string | null {
  const raw = String(text || "");
  if (/\bweb[\s._-]?dl\b/i.test(raw)) return "WEB-DL";
  if (/\bwebrip\b/i.test(raw)) return "WEBRip";
  if (/\b(?:bluray|bdrip|brrip)\b/i.test(raw)) return "BluRay";
  if (/\bhdtv\b/i.test(raw)) return "HDTV";
  if (/\b(?:cam|hdcam|telesync)\b/i.test(raw)) return "CAM";
  if (/\bdvdrip\b/i.test(raw)) return "DVDRip";
  if (/\bweb\b/i.test(raw)) return "WEB";
  return null;
}

/**
 * Score de release/fps compartilhado (OpenSubtitles v3 e SubtitleCat).
 * Penalidade de 25fps/HDTV ACIMA do bônus de idioma (PT-BR x PT = 500):
 * legenda PT 23.976 sincronizada vence PT-BR 25fps/HDTV com drift —
 * idioma certo na sincronia errada perde p/ idioma próximo no tempo
 * certo. A alternativa penalizada continua na lista (com correção de
 * escala no cliente), só não é a principal quando há opção melhor.
 */
export function subtitleReleaseScore(metaText: string, fpsMilli?: number | null): number {
  const meta = String(metaText || "");
  const fps = fpsMilli ?? parseSubtitleFpsMilli(meta);
  let score = 0;
  // Forced/parcial: penalidade ACIMA de idioma+release+fps somados
  // (1000+180) — faixa completa em qualquer variante de PT e qualquer
  // fps vence a forçada; ela só sobra como alternativa sinalizada.
  if (detectSubtitleForced(meta)) score -= 2000;
  if (/\b(?:web[\s._-]?dl|webrip|web)\b/i.test(meta)) score += 120;
  else if (/\b(?:bluray|bdrip|brrip)\b/i.test(meta)) score += 50;
  if (/\b(?:cam|ts|hdcam|telesync)\b/i.test(meta)) score -= 650;
  else if (/\bhdtv\b/i.test(meta)) score -= 650;
  if (/(?:^|[\s._-])(?:hi|sdh)(?:$|[\s._-])/i.test(meta)) score -= 35;
  if (fps === 23976) score += 60;
  else if (fps === 24000) score += 40;
  else if (fps === 25000) score -= 650;
  return score;
}

export interface SubtitleAlternativeMeta {
  source: string;
  /** Língua real quando conhecida ("pt" = variante não provada). */
  lang?: string | null;
  release?: string | null;
  fpsMilli?: number | null;
  /** Forçada (só placas/falas estrangeiras) declarada pela fonte. */
  forced?: boolean;
  /** Cobertura parcial detectada (último cue muito antes do fim). */
  partial?: boolean;
}

/** Rótulo real da alternativa (idioma/fonte/release/fps/forced), não
 *  "Versão N" nem "PT-BR" sem prova: pt-PT diz PT-PT, variante
 *  desconhecida diz PT, sem metadado nenhum diz só "Legenda". */
export function buildSubtitleAlternativeLabel(meta: SubtitleAlternativeMeta): string {
  const parts: string[] = [];
  if (meta.lang === "pt-BR") parts.push("PT-BR");
  else if (meta.lang === "pt-PT") parts.push("PT-PT");
  else if (meta.lang === "pt") parts.push("PT");
  if (meta.source === "opensubtitles-v3") parts.push("OpenSubtitles");
  else if (meta.source === "subtitlecat") parts.push("SubtitleCat");
  else if (meta.source) parts.push(meta.source);
  if (meta.release) parts.push(meta.release);
  if (meta.fpsMilli) parts.push(`${(meta.fpsMilli / 1000).toString().replace(".", ",")}fps`);
  if (meta.forced) parts.push("Forçada/parcial");
  else if (meta.partial) parts.push("Parcial");
  return parts.join(" • ") || "Legenda";
}

/** Nome do arquivo de cache da alternativa `idx` (0 = principal).
 *  O sufixo `_c<versão>` versiona a chave: cache gravado por critério
 *  antigo de casamento não é mais lido (ver SUBTITLE_CACHE_VERSION). */
export function subtitleAlternativeFileName(
  base: { mediaType: string; tmdbId: string; season: string; episode: string; lang: string },
  idx: number,
): string {
  const stem = `${base.mediaType}_${base.tmdbId}_s${base.season}_e${base.episode}_${base.lang}_c${SUBTITLE_CACHE_VERSION}`;
  return idx === 0 ? `${stem}.vtt` : `${stem}_v${idx + 1}.vtt`;
}

/**
 * Arquivos de alternativas obsoletas a apagar ao gravar `keepCount`
 * versões: refresh que volta com menos versões NÃO pode deixar _v2/_v3
 * antigos p/ a leitura de cache ressuscitar como alternativas atuais.
 */
export function staleSubtitleAlternativeFileNames(
  base: { mediaType: string; tmdbId: string; season: string; episode: string; lang: string },
  keepCount: number,
  maxAlternatives = 3,
): string[] {
  const stale: string[] = [];
  for (let idx = Math.max(0, keepCount); idx < maxAlternatives; idx++) {
    stale.push(subtitleAlternativeFileName(base, idx));
  }
  return stale;
}

/**
 * TTL do cache negativo de legendas: miss por falha transitória de
 * upstream expira rápido (1 min) para não esconder legenda que existe;
 * "não encontrada" após busca completa dura um pouco mais (5 min), ainda
 * curto para títulos recém-lançados ganharem legenda sem esperar 10 min.
 */
export function subtitleMissTtlMs(kind: "transient" | "not_found"): number {
  return kind === "transient" ? 60 * 1000 : 5 * 60 * 1000;
}

/**
 * Converte SRT (ou VTT já existente) em WEBVTT padronizado.
 * Aceita BOM `\uFEFF`, `\r\n`, índice numérico com espaços e timestamps
 * `HH:MM:SS,mmm` ou `MM:SS,mmm` (normalizados para `HH:MM:SS.mmm`).
 */
export function srtToVtt(srt: string): string {
  const normalized = srt.replace(/^\uFEFF/, "").replace(/\r\n|\r/g, "\n");
  if (/^\s*WEBVTT\b/i.test(normalized)) {
    return normalized.replace(/^\s*WEBVTT[^\n]*/i, "WEBVTT");
  }

  const lines = normalized.split("\n");
  const out: string[] = ["WEBVTT", ""];
  const timeRe = /^\s*((?:\d{1,3}:)?\d{1,3}:\d{2}[,.]\d{3})\s*-->\s*((?:\d{1,3}:)?\d{1,3}:\d{2}[,.]\d{3})(.*)$/;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*\d+\s*$/.test(line) || line.trim() === "") {
      i++;
      continue;
    }

    const m = line.match(timeRe);
    const start = m ? normalizeSubtitleTimestamp(m[1]) : null;
    const end = m ? normalizeSubtitleTimestamp(m[2]) : null;
    if (m && start && end) {
      const settings = m[3] ? m[3].trimEnd() : "";
      out.push(`${start} --> ${end}${settings}`);
      i++;
      while (i < lines.length && lines[i].trim() !== "") {
        out.push(lines[i]);
        i++;
      }
      out.push("");
    } else {
      i++;
    }
  }

  return out.join("\n");
}

function cleanSearchTitle(raw: string): string {
  return raw
    .replace(/['’]/g, "")
    .replace(/[:,\.\(\)\[\]\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Monta queries de busca ordenadas para o SubtitleCat a partir do TMDB (`en-US`).
 * Títulos originais em escrita não-latina (animes/doramas) priorizam o nome
 * em inglês para evitar queries em kanji/hangul que retornam 0 resultados.
 */
/** Identidade da obra p/ casamento de legenda: ano e países de origem
 *  do TMDB distinguem remake e série homônima de outro país. */
export interface SubtitleWorkIdentity {
  year: number | null;
  /** Códigos ISO de país (origin_country / production_countries). */
  regions: string[];
  /** Duração esperada (min): proxy p/ detectar legenda parcial. */
  runtimeMin: number | null;
}

export function subtitleWorkIdentity(
  tmdbData: {
    release_date?: string;
    first_air_date?: string;
    origin_country?: string[];
    production_countries?: Array<{ iso_3166_1?: string }>;
    runtime?: number;
    episode_run_time?: number[];
  },
  mediaType: "movie" | "tv",
): SubtitleWorkIdentity {
  const dateRaw = mediaType === "movie" ? tmdbData.release_date : tmdbData.first_air_date;
  const yearMatch = String(dateRaw || "").match(/^(\d{4})-/);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const regions = new Set<string>();
  for (const code of tmdbData.origin_country || []) {
    if (typeof code === "string" && code.trim()) regions.add(code.trim().toUpperCase());
  }
  for (const country of tmdbData.production_countries || []) {
    const code = country?.iso_3166_1;
    if (typeof code === "string" && code.trim()) regions.add(code.trim().toUpperCase());
  }
  const runtimeRaw = mediaType === "movie"
    ? tmdbData.runtime
    : (Array.isArray(tmdbData.episode_run_time) ? tmdbData.episode_run_time[0] : undefined);
  const runtimeMin = typeof runtimeRaw === "number" && runtimeRaw > 0 ? runtimeRaw : null;
  return { year, regions: [...regions], runtimeMin };
}

export function buildSubtitleSearchQueries(
  tmdbData: {
    original_title?: string;
    original_name?: string;
    title?: string;
    name?: string;
    release_date?: string;
    first_air_date?: string;
  },
  mediaType: "movie" | "tv",
  season: string,
  episode: string,
): string[] {
  const original = cleanSearchTitle(tmdbData.original_title || tmdbData.original_name || "");
  const english = cleanSearchTitle(tmdbData.title || tmdbData.name || "");
  const hasLatin = (s: string) => /[a-zA-Z0-9]/.test(s);

  const baseOrder = original && !hasLatin(original) && english
    ? [english, original]
    : [original, english];

  // Filme: ano na query estreita a busca p/ obra certa (remake homônimo
  // não lota os 15 primeiros resultados). Série: SxxExx já estreita; ano
  // de estreia na query esconderia releases sem ano.
  const { year } = subtitleWorkIdentity(tmdbData, mediaType);
  const suffix = mediaType === "tv"
    ? ` S${season.padStart(2, "0")}E${episode.padStart(2, "0")}`
    : year ? ` ${year}` : "";

  const seen = new Set<string>();
  const queries: string[] = [];
  for (const base of baseOrder) {
    if (!base || !hasLatin(base)) continue;
    const key = base.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(`${base}${suffix}`);
  }
  return queries;
}

function normalizeForMatch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/['’]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Filtra e ordena resultados da busca do SubtitleCat garantindo correspondência
 * real de título (e episódio exato no caso de séries), evitando baixar
 * legendas de outras séries cujo nome contém a palavra buscada (ex: "You").
 *
 * Com `identity` (ano/região do TMDB), remake e homônima de outro país não
 * empatam com a obra certa: filme com ano divergente (>1 ano) e série com
 * ano anterior à estreia ou região divergente são rejeitados; ano/região
 * certos ganham bônus e ausência de ano perde p/ quem declara o ano certo.
 */
export function rankSubtitleCatResults(
  items: readonly SubtitleCatSearchItem[],
  targetTitle: string,
  mediaType: "movie" | "tv",
  season: string,
  episode: string,
  identity?: Pick<SubtitleWorkIdentity, "year" | "regions"> | null,
): SubtitleCatSearchItem[] {
  const normTarget = normalizeForMatch(targetTitle);
  const targetWords = normTarget.split(/\s+/).filter(Boolean);
  if (targetWords.length === 0) return [];

  const sNum = Number(season);
  const eNum = Number(episode);
  const epRegex = new RegExp(`(?:^|[^a-z0-9])(?:s0*${sNum}[\\s._-]*e0*${eNum}|0*${sNum}x0*${eNum})(?!\\d)`, "i");
  const releaseTagRegex = /\b(?:(?:19|20)\d{2}|480p|720p|1080p|2160p|4k|webrip|web|bluray|bdrip|brrip|hdtv|dvdrip|hdrip|remux|x264|x265|hevc|h264|aac|dts|track\d+)\b/i;
  // Região de desambiguação vem logo após o título ("The Office UK",
  // "Shameless US"); "br" fora: em release costuma ser origem da legenda.
  const regionTokens: Record<string, string> = {
    us: "US", usa: "US", uk: "UK", gb: "UK", au: "AU", ca: "CA", nz: "NZ", ie: "IE",
  };
  const sequelMarkers = new Set([
    "part", "chapter", "volume", "book", "ii", "iii", "iv", "vi", "vii", "viii", "ix",
    "2", "3", "4", "5", "6", "7", "8", "9",
  ]);

  // Ajuste por identidade sobre o texto DEPOIS do título; null = outra obra.
  const identityAdjust = (extraText: string): number | null => {
    if (!identity) return 0;
    const tokens = extraText.split(/\s+/).filter(Boolean);
    let adjust = 0;
    const years = tokens.filter((t) => /^(?:19|20)\d{2}$/.test(t)).map(Number);
    if (identity.year) {
      if (years.includes(identity.year)) {
        adjust += mediaType === "movie" ? 150 : 100;
      } else if (years.length > 0) {
        if (mediaType === "movie") {
          // ±1 ano: festival x lançamento amplo; além disso é remake/outra obra.
          if (years.some((y) => Math.abs(y - identity.year!) <= 1)) adjust += 80;
          else return null;
        } else if (years.some((y) => y > identity.year!)) {
          adjust -= 80; // ano da temporada, plausível p/ esta obra
        } else {
          return null; // ano anterior à estreia: homônima mais antiga
        }
      } else {
        adjust -= mediaType === "movie" ? 120 : 60;
      }
    }
    const regionAt = regionTokens[tokens[0] || ""]
      || (/^(?:19|20)\d{2}$/.test(tokens[0] || "") ? regionTokens[tokens[1] || ""] : undefined);
    if (regionAt) {
      if (identity.regions.length > 0) {
        if (identity.regions.includes(regionAt) || (regionAt === "UK" && identity.regions.includes("GB"))) {
          // Região declarada e certa é prova de identidade: vence o
          // sem-região (ambíguo entre homônimas), não só empata.
          adjust += 300;
        } else {
          return null; // homônima de outro país
        }
      } else {
        adjust -= 200;
      }
    }
    return adjust;
  };

  const scored: Array<{ item: SubtitleCatSearchItem; score: number }> = [];

  for (const item of items) {
    const raw = (item.text || "").replace(/^(\s*\[[^\]]+\]\s*)+/, "");
    if (!raw) continue;
    // Mesmo critério fps/release do OpenSubtitles v3 (subtitleReleaseScore),
    // com teto p/ não vencer o match de título: dentro do mesmo título,
    // WEB 23.976 > sem metadados > HDTV/25fps. Forced perde de verdade.
    const releaseBonus = Math.max(-90, Math.min(90,
      Math.round(subtitleReleaseScore(`${raw} ${item.href || ""}`) / 8)))
      + (detectSubtitleForced(`${raw} ${item.href || ""}`) ? -250 : 0);

    let titleSegment = raw;
    if (mediaType === "tv") {
      const epMatch = raw.match(epRegex);
      if (!epMatch || epMatch.index === undefined) continue;
      titleSegment = raw.slice(0, epMatch.index);
    }

    const normSegment = normalizeForMatch(titleSegment);
    if (!normSegment) continue;

    const push = (base: number, extraText: string) => {
      const adjust = identityAdjust(extraText);
      if (adjust !== null) scored.push({ item, score: base + releaseBonus + adjust });
    };

    // Segmento idêntico ao título (ex: "Blade Runner 2099", "1917", "1899"):
    // sem ano/região declarados — identidade penaliza a ausência, não empata
    // com quem declara ano/região certos.
    if (normSegment === normTarget) {
      push(1000, "");
      continue;
    }

    let lead: string;
    let extraText: string;
    if (normSegment.startsWith(`${normTarget} `)) {
      const remainder = normSegment.slice(normTarget.length + 1);
      extraText = remainder;
      const remTag = remainder.match(releaseTagRegex);
      const cleanRem = (remTag && remTag.index !== undefined ? remainder.slice(0, remTag.index) : remainder).trim();
      lead = cleanRem ? `${normTarget} ${cleanRem}` : normTarget;
    } else {
      const tagMatch = normSegment.match(releaseTagRegex);
      lead = (tagMatch && tagMatch.index !== undefined
        ? normSegment.slice(0, tagMatch.index)
        : normSegment
      ).trim();
      extraText = normSegment.slice(lead.length).trim();
    }

    if (!lead) continue;
    if (lead === normTarget) {
      push(1000, extraText);
      continue;
    }

    if (lead.startsWith(`${normTarget} `)) {
      const extraWords = lead.slice(normTarget.length + 1).split(/\s+/).filter(Boolean);
      // Continuação numerada ("Dune Part Two", "Filme II") é outra obra.
      if (extraWords.some((w) => sequelMarkers.has(w))) continue;
      const maxAllowedExtra = targetWords.length <= 2 ? 1 : 2;
      if (extraWords.length <= maxAllowedExtra) {
        push(800 - extraWords.length * 50, extraText);
      }
      continue;
    }

    // Permite variação mínima com "the " no início apenas para títulos multi-palavra
    if (targetWords.length >= 2 && lead === `the ${normTarget}`) {
      push(850, extraText);
    }
  }

  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.item);
}

export interface SubtitleCatDownloadLink {
  href: string;
  lang: SubtitleLang;
  release: string | null;
  fpsMilli: number | null;
  forced: boolean;
  score: number;
}

/**
 * Seleciona e ordena links `.srt` na página de detalhe do SubtitleCat
 * com o MESMO score do OpenSubtitles v3: PT-BR (1000) antes de PT
 * genérico (500) e PT-PT provado (450, rotulado PT-PT — nunca PT-BR),
 * mas 25fps/HDTV (-650) perde p/ PT 23.976 sincronizada e forced
 * (-2000) perde p/ qualquer faixa completa.
 * fps/release/forced são parseados do nome do arquivo/id do link.
 */
export function rankSubtitleCatDownloadLinks(
  anchors: readonly SubtitleCatAnchor[],
): SubtitleCatDownloadLink[] {
  const scored: SubtitleCatDownloadLink[] = [];
  const seen = new Set<string>();

  for (const anchor of anchors) {
    const rawHref = (anchor.href || "").trim();
    if (!rawHref || rawHref.startsWith("javascript:")) continue;
    const cleanPath = rawHref.split(/[?#]/, 1)[0];
    if (!/\.srt$/i.test(cleanPath)) continue;

    const normalizedHref = rawHref.replace(/^\/+/, "");
    if (seen.has(normalizedHref)) continue;

    const id = (anchor.id || "").toLowerCase();
    const isPtBr =
      id === "download_pt-br" ||
      /(?:^|[-_.])pt[-_]?br\.srt$/i.test(cleanPath) ||
      /(?:brazil|brasil)/i.test(cleanPath);
    const isPtPt =
      !isPtBr &&
      (id === "download_pt-pt" ||
        /(?:^|[-_.])pt[-_]?pt\.srt$/i.test(cleanPath) ||
        /portugal/i.test(cleanPath));
    const isPtGeneric =
      !isPtBr && !isPtPt &&
      (id === "download_pt" ||
        /(?:^|[-_.])pt\.srt$/i.test(cleanPath) ||
        /portuguese/i.test(cleanPath));
    if (!isPtBr && !isPtPt && !isPtGeneric) continue;

    seen.add(normalizedHref);
    const fpsMilli = parseSubtitleFpsMilli(`${cleanPath} ${id}`);
    const forced = detectSubtitleForced(`${cleanPath} ${id}`);
    scored.push({
      href: normalizedHref,
      lang: isPtBr ? "pt-BR" : isPtPt ? "pt-PT" : "pt",
      release: parseSubtitleRelease(cleanPath),
      fpsMilli,
      forced,
      score: (isPtBr ? 1000 : isPtPt ? 450 : 500) + subtitleReleaseScore(cleanPath, fpsMilli)
        - (forced && !detectSubtitleForced(cleanPath) ? 2000 : 0),
    });
  }

  return scored.sort((a, b) => b.score - a.score);
}

/**
 * Cobertura parcial: último cue antes da metade da duração esperada
 * (runtime TMDB) = legenda truncada/forçada na prática, mesmo sem a
 * palavra "forced" no nome. Sem runtime conhecido, não afirma nada.
 */
export function isSubtitlePartialCoverage(
  lastCueEndSec: number | null | undefined,
  runtimeMin: number | null | undefined,
): boolean {
  if (!lastCueEndSec || !runtimeMin || runtimeMin < 10) return false;
  return lastCueEndSec < runtimeMin * 60 * 0.5;
}

export function pickSubtitleCatDownloadLinks(anchors: readonly SubtitleCatAnchor[]): string[] {
  return rankSubtitleCatDownloadLinks(anchors).map((link) => link.href);
}

export interface OpenSubtitlesV3Entry {
  url?: string;
  lang?: string;
  subtitleFileName?: string;
  movieReleaseName?: string;
  releaseFormat?: string;
  fpsMilli?: number;
  /** Alguns upstreams declaram forced fora do nome do arquivo. */
  forced?: boolean;
}

export interface RankedOpenSubtitlesV3Entry {
  url: string;
  lang: SubtitleLang;
  release: string | null;
  fpsMilli: number | null;
  forced: boolean;
  score: number;
}

const ALLOWED_OPENSUBTITLES_V3_HOST_RE = /(?:^|\.)(?:strem\.io|opensubtitles\.org)$/i;

/**
 * Pontua e ordena legendas PT-BR / PT do OpenSubtitles v3 (Stremio) com
 * metadados: `pob` (PT-BR, 1000) antes de `por`/`pt` (500, variante não
 * provada — rótulo PT, nunca PT-BR) e `pt-pt` provado (450, rótulo
 * PT-PT), mas 25fps/HDTV (-650, acima do bônus de idioma) perde p/ PT
 * 23.976/WEB e forced (-2000) perde p/ qualquer faixa completa.
 * fps ausente no campo é parseado do nome do arquivo/release.
 */
export function rankOpenSubtitlesV3Entries(
  entries: readonly OpenSubtitlesV3Entry[],
): RankedOpenSubtitlesV3Entry[] {
  const scored: RankedOpenSubtitlesV3Entry[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const rawUrl = typeof entry?.url === "string" ? entry.url.trim() : "";
    if (!rawUrl || seen.has(rawUrl)) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:" || !ALLOWED_OPENSUBTITLES_V3_HOST_RE.test(parsed.hostname)) {
      continue;
    }

    const lang = String(entry.lang || "").trim().toLowerCase();
    const isPob = lang === "pob" || lang === "pt-br" || lang === "pt_br" || lang === "pb";
    const isPtPt = !isPob && (lang === "pt-pt" || lang === "pt_pt");
    const isPor = !isPob && !isPtPt && (lang === "por" || lang === "pt");
    if (!isPob && !isPtPt && !isPor) continue;

    seen.add(rawUrl);
    const meta = `${entry.subtitleFileName || ""} ${entry.movieReleaseName || ""} ${entry.releaseFormat || ""}`;
    const fpsMilli = typeof entry.fpsMilli === "number" && entry.fpsMilli > 0
      ? entry.fpsMilli
      : parseSubtitleFpsMilli(meta);
    const forced = entry.forced === true || detectSubtitleForced(meta);
    scored.push({
      url: rawUrl,
      lang: isPob ? "pt-BR" : isPtPt ? "pt-PT" : "pt",
      release: parseSubtitleRelease(meta),
      fpsMilli,
      forced,
      // subtitleReleaseScore já penaliza forced pelo nome; campo
      // declarado sem nome correspondente entra aqui.
      score: (isPob ? 1000 : isPtPt ? 450 : 500) + subtitleReleaseScore(meta, fpsMilli)
        - (forced && !detectSubtitleForced(meta) ? 2000 : 0),
    });
  }

  return scored.sort((a, b) => b.score - a.score);
}

export function pickOpenSubtitlesV3Urls(entries: readonly OpenSubtitlesV3Entry[]): string[] {
  return rankOpenSubtitlesV3Entries(entries).map((entry) => entry.url);
}
