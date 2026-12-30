// Marcadores de segmento do episódio (intro/recap/créditos) por CONSENSO
// de várias fontes gratuitas sem chave, consultadas em paralelo:
// - TheIntroDB (api.theintrodb.org/v4): tmdb_id ou imdb_id;
// - AniSkip (anime, OP/ED/recap por MAL id) e PublicMetaDB (por TMDB,
//   chave só no servidor): via rotas próprias /api/skip-markers/*
//   (skipMarkerExtraSources.ts) — sem chave/CORS no cliente, falha
//   silenciosa, sempre 200.
// - IntroHater (via servidor, imdb_id): AGREGADOR — importa Anime-Skip/
//   IntroDB e recebe contribuição própria (dados ODbL, atribuição ao
//   IntroHater). A API não expõe a origem por segmento, então o voto
//   dele NÃO conta como concordância independente no consenso (eco de
//   fonte já consultada não relaxa sanidade nem infla sourcesAgreeing);
//   vale pela cobertura única (Anime-Skip + contribuições próprias).
// - IntroDB.app (api.introdb.app/segments): imdb_id, intro/recap/outro;
// - SkipDB (api.skipdb.tv/api/segments): imdb_id, intro/recap/outro +
//   confidence por segmento.
// Créditos antecipam o card/countdown de próximo episódio
// (nextEpisodeTransition.ts) e intro/recap alimentam o botão "Pular
// abertura/recap" (introSkip.ts + NetflixPlayerSkin).
//
// Consenso por tipo de segmento: starts que concordam dentro de ±10s
// formam cluster (mediana dos concordantes; outlier descartado); vence
// o cluster com mais fontes que passa na sanidade; empate decide a
// maior confiança média (SkipDB) ou, sem confidence, plausibilidade
// (duração típica + zona do start) e prioridade de fonte — empate não
// apaga mais marcador bom. Fonte única só vale com sanidade dura;
// cluster com ≥2 fontes usa sanidade relaxada-mas-limitada (acordo de
// fontes independentes é evidência forte). Divergência total = sem
// marcador = fallback atual (tempo restante / botão genérico +40s).
//
// Desenho: playback NUNCA bloqueia nisto. Consultas assíncronas por
// episódio (quando a duração real fica conhecida, p/ enviar duration_ms e
// validar sanidade), timeout curto por fonte, falha silenciosa por
// fonte, cache longo (positivo e negativo) em memória + localStorage —
// a mesma entrada guarda o CONSENSO (segmentos finais + quantas fontes
// concordaram por tipo), não cada fonte separada.
//
// Identidade: o app tem tmdbId (sempre) e imdbId (às vezes); não tem
// tvdb_id nos metadados do player. Fontes por TMDB são consultadas
// sempre; fontes por IMDb, quando o app tem o imdb_id. O parse de cada
// fonte é tolerante a vários formatos de resposta e qualquer divergência
// de shape ignora só aquela fonte — nunca erro visível.
//
// AniSkip: MAL id resolvido no servidor pelo dataset Fribb/anime-lists
// (TMDB+temporada -> MAL, sem chute por título). PublicMetaDB: chave
// PUBLICMETADB_API_KEY só na VPS; sem chave a rota devolve vazio.

export interface CreditsMarker {
  startSec: number;
  endSec: number | null;
}

/** Segmento pulável validado (intro/recap/preview): end sempre presente e exato. */
export interface SkippableSegment {
  kind: "intro" | "recap" | "preview";
  startSec: number;
  endSec: number;
  /** Quantas fontes concordaram neste segmento (telemetria em buckets). */
  sourcesAgreeing?: number;
}

/** Segmento cru de uma fonte (confidence só o SkipDB manda, 0..1). */
export interface RawSegment extends CreditsMarker {
  confidence?: number;
}

/** Segmentos crus do parse/consenso (antes da sanidade final). */
export interface RawEpisodeSegments {
  intro: RawSegment | null;
  recap: RawSegment | null;
  credits: RawSegment | null;
  /** Opcional p/ produtores antigos de segmentos crus (sem preview). */
  preview?: RawSegment | null;
}

export type SegmentKind = "intro" | "recap" | "credits" | "preview";

/** Segmentos já validados contra a duração real desta versão/encode. */
export interface EpisodeSegments {
  intro: SkippableSegment | null;
  recap: SkippableSegment | null;
  credits: CreditsMarker | null;
  preview: SkippableSegment | null;
  /** Fontes concordantes por tipo (0 = sem marcador daquele tipo). */
  sourcesAgreeing: Record<SegmentKind, number>;
}

export const EMPTY_EPISODE_SEGMENTS: EpisodeSegments = {
  intro: null,
  recap: null,
  credits: null,
  preview: null,
  sourcesAgreeing: { intro: 0, recap: 0, credits: 0, preview: 0 },
};

export interface CreditsMarkerQuery {
  tmdbId?: number | null;
  imdbId?: string | null;
  season: number;
  episode: number;
  /** Duração real conhecida (s), p/ duration_ms e sanidade. */
  durationSec: number;
}

export const CREDITS_MARKER_TIMEOUT_MS = 2_500;
export const CREDITS_MARKER_POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CREDITS_MARKER_NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Consenso PARCIAL (alguma fonte falhou/timeout): TTL curto — a fonte
 * que faltou pode ter o segmento que falta (positivo incompleto) ou
 * desmentir o negativo; não vira verdade de 30d/7d. */
export const CREDITS_MARKER_PARTIAL_TTL_MS = 6 * 60 * 60 * 1000;
// v2 (2026-12-27): consenso v1 nasceu sem preview, sem end de recap
// inferido, com empate 1x1 apagando marcador e, em série, sem as fontes
// IMDb (imdb_id não chegava ao player) — reusá-lo esconderia as correções
// por até 30d. Entrada v1 vira miss e é repopulada na próxima consulta.
// v3 (2026-12-27): + IntroHater (agregador) no consenso — entrada v2
// esconderia a cobertura nova por até 30d.
const STORAGE_KEY = "playinfinity_credits_markers_v4"; // v4: IntroDB via servidor (v3 gravou consenso sem ele por CORS)
const MAX_STORED_ENTRIES = 300;

import { fetchExtraSkipSources } from "./skipMarkerExtraSources.ts";
import { getApiBaseUrl } from "../utils/apiBaseUrl.ts";

export type MarkerSourceId = "theintrodb" | "introdb" | "skipdb" | "aniskip" | "publicmetadb" | "introhater";

function validTmdbId(query: CreditsMarkerQuery): number | null {
  return query.tmdbId && Number.isInteger(query.tmdbId) && query.tmdbId > 0 ? query.tmdbId : null;
}

function validImdbId(query: CreditsMarkerQuery): string | null {
  const imdbId = query.imdbId?.trim();
  return imdbId && /^tt\d+$/.test(imdbId) ? imdbId : null;
}

/** URL do TheIntroDB (fonte histórica), ou null sem identidade utilizável. */
export function buildCreditsMarkerUrl(query: CreditsMarkerQuery): string | null {
  const params = new URLSearchParams();
  const tmdbId = validTmdbId(query);
  const imdbId = validImdbId(query);
  if (tmdbId) params.set("tmdb_id", String(tmdbId));
  else if (imdbId) params.set("imdb_id", imdbId);
  else return null;
  if (Number.isInteger(query.season) && query.season >= 1) params.set("season", String(query.season));
  if (Number.isInteger(query.episode) && query.episode >= 1) params.set("episode", String(query.episode));
  if (Number.isFinite(query.durationSec) && query.durationSec > 0) {
    params.set("duration_ms", String(Math.round(query.durationSec * 1000)));
  }
  return `https://api.theintrodb.org/v4/media?${params.toString()}`;
}

/**
 * Fontes consultáveis p/ esta identidade (em paralelo, timeout por
 * fonte): TMDB sempre que houver (TheIntroDB); IMDb
 * quando o app tiver (IntroDB.app + SkipDB; TheIntroDB também aceita
 * IMDb quando não há TMDB). Sem identidade = nenhuma fonte.
 */
export function buildMarkerSourceUrls(
  query: CreditsMarkerQuery,
): Array<{ source: MarkerSourceId; url: string }> {
  const urls: Array<{ source: MarkerSourceId; url: string }> = [];
  const imdbId = validImdbId(query);
  const season = Number.isInteger(query.season) && query.season >= 1 ? query.season : null;
  const episode = Number.isInteger(query.episode) && query.episode >= 1 ? query.episode : null;

  const theIntroDb = buildCreditsMarkerUrl(query);
  if (theIntroDb) urls.push({ source: "theintrodb", url: theIntroDb });

  if (imdbId && season && episode) {
    const base = { imdb_id: imdbId, season: String(season), episode: String(episode) };
    // IntroDB.app via servidor (CORS só p/ introdb.app): ver
    // skipMarkerExtraSources/fetchExtraSkipSources.
    const skipDbParams = new URLSearchParams(base);
    if (Number.isFinite(query.durationSec) && query.durationSec > 0) {
      skipDbParams.set("duration", String(Math.round(query.durationSec)));
    }
    urls.push({ source: "skipdb", url: `https://api.skipdb.tv/api/segments?${skipDbParams.toString()}` });
  }

  return urls;
}

function segmentBounds(seg: any): { startMs: number; endMs: number | null } | null {
  if (!seg || typeof seg !== "object") return null;
  if (seg.match === false) return null; // SkipDB: segmento sem match c/ a duração
  // Normaliza ms e segundos p/ ms: *_ms é ms; *_sec/*Sec é segundos;
  // `start`/`end` sem sufixo: valores < 10000 são segundos (duração de
  // episódio em ms passa disso), acima são ms.
  const toMs = (msValue: unknown, secValue: unknown, bareValue: unknown): number | null => {
    if (msValue !== undefined && msValue !== null) {
      const n = Number(msValue);
      return Number.isFinite(n) ? n : null;
    }
    if (secValue !== undefined && secValue !== null) {
      const n = Number(secValue);
      return Number.isFinite(n) ? n * 1000 : null;
    }
    if (bareValue !== undefined && bareValue !== null) {
      const n = Number(bareValue);
      if (!Number.isFinite(n)) return null;
      return n < 10_000 ? n * 1000 : n;
    }
    return null;
  };
  let start = toMs(seg.start_ms ?? seg.startMs, seg.start_sec ?? seg.startSec, seg.start);
  // TheIntroDB manda start_ms: null quando o segmento começa no início
  // do episódio (ex.: Black Clover TMDB T2E1, intro null->65030ms).
  // Null EXPLÍCITO é 0; campo ausente continua sem start (descarta).
  if (start === null && (seg.start_ms === null || seg.startMs === null || seg.start === null)) {
    start = 0;
  }
  if (start === null || start < 0) return null;
  const end = toMs(seg.end_ms ?? seg.endMs, seg.end_sec ?? seg.endSec, seg.end);
  return { startMs: start, endMs: end !== null && end > 0 ? end : null };
}

function segmentConfidence(seg: any): number | undefined {
  const n = Number(seg?.confidence);
  if (!Number.isFinite(n) || n < 0) return undefined;
  // 0..1 direto; 1..100 tratado como percentual.
  return n <= 1 ? n : n <= 100 ? n / 100 : undefined;
}

function normalizeSegmentType(raw: unknown): SegmentKind | null {
  const type = String(raw || "").toLowerCase();
  if (type === "intro" || type === "opening") return "intro";
  if (type === "recap") return "recap";
  if (type === "credits" || type === "ending" || type === "outro") return "credits";
  if (type === "preview") return "preview"; // prévia do próximo episódio (fim)
  return null; // post-credits e afins: ignorados (sem uso hoje)
}

/**
 * Recap sem end (TheIntroDB manda end_ms null em ~60% dos recaps) com
 * intro contígua: o recap termina onde a abertura começa. Inferir só
 * com comprimento típico de recap (5-300s entre recap.start e
 * intro.start) — intro longe demais = cold open no meio, não contiguidade,
 * e end chutado pularia cena. Sem intro, recap sem end continua sem alvo.
 */
export function inferRecapEndFromIntro(segments: RawEpisodeSegments): RawEpisodeSegments {
  const { recap, intro } = segments;
  if (!recap || recap.endSec !== null || !intro) return segments;
  const inferredLength = intro.startSec - recap.startSec;
  if (inferredLength < SKIPPABLE_MIN_LENGTH_SEC || inferredLength > SKIPPABLE_MAX_LENGTH_SEC) return segments;
  return { ...segments, recap: { ...recap, endSec: intro.startSec } };
}

/**
 * Parse tolerante da resposta: aceita {segments:[{type:"intro"|"recap"|
 * "credits",...}]}, {intro:[...]|{...}, recap:..., credits:...},
 * {data:{...}} e arrays soltos tipados. Intro/recap: o segmento mais
 * cedo (abertura/recap reais, não um reprise tardio); créditos: o mais
 * tardio (créditos finais, não um "credits" de abertura). Devolve null
 * sem nenhum segmento aproveitável. Nunca lança.
 */
export function parseEpisodeSegments(
  data: unknown,
): { segments: RawEpisodeSegments; responseDurationMs: number | null } | null {
  try {
    const root: any = (data as any)?.data ?? data;
    if (!root || typeof root !== "object") return null;
    const responseDurationMs = Number(root.duration_ms ?? root.durationMs);
    const candidates: Record<SegmentKind, any[]> = { intro: [], recap: [], credits: [], preview: [] };
    const collectTyped = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const seg of list) {
        const kind = normalizeSegmentType(seg?.type ?? seg?.label);
        if (kind) candidates[kind].push(seg);
      }
    };
    const collectNamed = (value: unknown, kind: SegmentKind) => {
      if (Array.isArray(value)) candidates[kind].push(...value);
      else if (value && typeof value === "object") candidates[kind].push(value);
    };
    collectTyped(root.segments);
    collectTyped(root.skips);
    collectTyped(root.results);
    if (Array.isArray(root)) collectTyped(root);
    // segments como objeto nomeado ({segments:{intro:{...},outro:{...}}})
    const namedRoot = root.segments && !Array.isArray(root.segments) && typeof root.segments === "object"
      ? root.segments
      : root;
    collectNamed(namedRoot.intro, "intro");
    collectNamed(namedRoot.recap, "recap");
    collectNamed(namedRoot.credits, "credits");
    collectNamed(namedRoot.outro, "credits"); // outro -> credits
    collectNamed(namedRoot.preview, "preview");

    const pick = (kind: SegmentKind): RawSegment | null => {
      let best: { startMs: number; endMs: number | null; confidence?: number } | null = null;
      for (const seg of candidates[kind]) {
        const bounds = segmentBounds(seg);
        if (!bounds) continue;
        // Créditos finais/prévia = mais tardio; intro/recap = mais cedo.
        const better = !best || (kind === "credits" || kind === "preview"
          ? bounds.startMs > best.startMs
          : bounds.startMs < best.startMs);
        if (better) best = { ...bounds, confidence: segmentConfidence(seg) };
      }
      return best
        ? {
            startSec: best.startMs / 1000,
            endSec: best.endMs !== null ? best.endMs / 1000 : null,
            ...(best.confidence !== undefined ? { confidence: best.confidence } : {}),
          }
        : null;
    };

    const segments = inferRecapEndFromIntro({
      intro: pick("intro"),
      recap: pick("recap"),
      credits: pick("credits"),
      preview: pick("preview"),
    });
    if (!segments.intro && !segments.recap && !segments.credits && !segments.preview) return null;
    return {
      segments,
      responseDurationMs: Number.isFinite(responseDurationMs) && responseDurationMs > 0
        ? responseDurationMs
        : null,
    };
  } catch {
    return null;
  }
}

/** Compat: só o marcador de créditos do parse acima. */
export function parseCreditsMarker(data: unknown): { marker: CreditsMarker; responseDurationMs: number | null } | null {
  const parsed = parseEpisodeSegments(data);
  if (!parsed?.segments.credits) return null;
  return { marker: parsed.segments.credits, responseDurationMs: parsed.responseDurationMs };
}

/**
 * Sanidade do marcador contra a duração REAL desta versão/encode:
 * - start dentro da duração e não antes de 70% dela (créditos no meio do
 *   episódio = outra versão/marcador errado);
 * - faltando no máximo min(600s, max(60s, 25% da duração)) a partir do
 *   start: créditos longos reais (5-10min em episódio longo) valem —
 *   descartá-los pelo teto antigo de 300s fazia o countdown esperar o
 *   crédito quase inteiro (decisão do dono 2026-12-16); a fração de
 *   25% + start ≥70% continuam barrando divergência (23min: teto 345s);
 * - end coerente (depois do start, até duração + 30s de tolerância,
 *   segmento de no máximo 600s);
 * - duration_ms da resposta, se presente, a até 10% ou 120s da real.
 * Inválido => null (fallback por tempo restante).
 */
export function validateCreditsMarker(
  marker: CreditsMarker | null,
  durationSec: number,
  responseDurationMs?: number | null,
  relaxed = false,
): CreditsMarker | null {
  if (!marker || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const { startSec, endSec } = marker;
  if (!Number.isFinite(startSec) || startSec <= 0 || startSec >= durationSec) return null;
  // relaxed = cluster de consenso (≥2 fontes): limites mais largos, mas
  // ainda na reta final — acordo de fontes não salva marcador absurdo.
  if (startSec < durationSec * (relaxed ? 0.5 : 0.7)) return null;
  const maxCreditsSec = relaxed
    ? Math.min(600, Math.max(120, durationSec * 0.4))
    : Math.min(600, Math.max(60, durationSec * 0.25));
  if (durationSec - startSec > maxCreditsSec) return null;
  if (endSec !== null) {
    if (!Number.isFinite(endSec) || endSec <= startSec) return null;
    if (endSec > durationSec + 30) return null;
    if (endSec - startSec > 600) return null;
  }
  if (responseDurationMs) {
    const diffSec = Math.abs(responseDurationMs / 1000 - durationSec);
    if (diffSec > Math.max(120, durationSec * 0.1)) return null;
  }
  return marker;
}

// ── Sanidade intro/recap/preview ──────────────────────────────────────────
// Limiares (justificativa):
// - intro: start até o MAIOR entre o teto clássico min(300s, 25% da
//   duração) e o proporcional min(600s, 20% da duração). Cold open longo
//   real põe a abertura bem depois dos 300s (Stranger Things ~505s em
//   episódio de ~55min = 15%): o teto fixo de 300s descartava fonte única
//   boa; a fração de 20% + teto de 600s continuam barrando marcador de
//   outra versão/corte (start no meio do episódio não é abertura) e
//   episódio curto não afrouxa (anime 23min segue em 300s, sitcom 10min
//   em 150s pelo ramo clássico).
// - recap: start <= min(300s, 25% da duração) — recap é do começo, sem
//   cold open antes dele; tarde = cena, não recap.
// - preview (prévia do próximo episódio): start na reta final
//   (>= 60% da duração; consenso >=2 fontes relaxa p/ 50%).
// - duração do segmento entre 5s e 300s: OP de anime ~90s, intro de série
//   30-90s, recap até ~2min, prévia até ~2min; <5s é ruído (botão
//   piscaria) e >300s é divergência de versão, não segmento pulável.
// - end estritamente dentro da duração real (o pulo mira o end exato;
//   end fora = seek p/ além do episódio) e end > start (end é
//   obrigatório: sem ele não há alvo exato, só chute +40s; recap sem end
//   só vale com end inferido da intro contígua, ver inferRecapEndFromIntro).
// - duration_ms da resposta divergente (>10% ou >120s da real) invalida
//   igual aos créditos: é outro corte/encode, os tempos não servem.
export const SKIPPABLE_MAX_START_SEC = 300;
export const SKIPPABLE_MAX_START_FRACTION = 0.25;
/** Intro tardia (cold open longo): teto proporcional à duração. */
export const INTRO_LATE_MAX_START_SEC = 600;
export const INTRO_LATE_MAX_START_FRACTION = 0.2;
export const SKIPPABLE_MIN_LENGTH_SEC = 5;
export const SKIPPABLE_MAX_LENGTH_SEC = 300;

/** Maior start de intro aceitável nesta duração (ver limiares acima). */
export function introMaxStartSec(durationSec: number, relaxed = false): number {
  const classic = Math.min(SKIPPABLE_MAX_START_SEC, durationSec * SKIPPABLE_MAX_START_FRACTION);
  const proportional = Math.min(INTRO_LATE_MAX_START_SEC, durationSec * INTRO_LATE_MAX_START_FRACTION);
  const single = Math.max(classic, proportional);
  // relaxed (consenso ≥2 fontes): cold open bem longo ainda pode ser
  // abertura real se fontes independentes concordam; teto continua.
  return relaxed ? Math.max(single, Math.min(600, durationSec * 0.4)) : single;
}

export function validateSkippableSegment(
  kind: "intro" | "recap" | "preview",
  segment: CreditsMarker | null | undefined,
  durationSec: number,
  responseDurationMs?: number | null,
  relaxed = false,
): SkippableSegment | null {
  if (!segment || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const { startSec, endSec } = segment;
  if (!Number.isFinite(startSec) || startSec < 0) return null;
  if (endSec === null || !Number.isFinite(endSec) || endSec <= startSec) return null;
  if (kind === "preview") {
    if (startSec < durationSec * (relaxed ? 0.5 : 0.6)) return null;
  } else if (kind === "intro") {
    if (startSec > introMaxStartSec(durationSec, relaxed)) return null;
  } else {
    const maxStartSec = relaxed
      ? Math.min(600, durationSec * 0.4)
      : Math.min(SKIPPABLE_MAX_START_SEC, durationSec * SKIPPABLE_MAX_START_FRACTION);
    if (startSec > maxStartSec) return null;
  }
  const lengthSec = endSec - startSec;
  const maxLengthSec = relaxed ? 600 : SKIPPABLE_MAX_LENGTH_SEC;
  if (lengthSec < SKIPPABLE_MIN_LENGTH_SEC || lengthSec > maxLengthSec) return null;
  if (endSec > durationSec) return null;
  if (responseDurationMs) {
    const diffSec = Math.abs(responseDurationMs / 1000 - durationSec);
    if (diffSec > Math.max(120, durationSec * 0.1)) return null;
  }
  return { kind, startSec, endSec };
}

function emptyEpisodeSegments(): EpisodeSegments {
  return {
    intro: null,
    recap: null,
    credits: null,
    preview: null,
    sourcesAgreeing: { intro: 0, recap: 0, credits: 0, preview: 0 },
  };
}

/**
 * Valida os três segmentos (cada um cai sozinho; um inválido não mata os
 * outros). Segmento com consenso de ≥2 fontes usa a sanidade relaxada;
 * fonte única, a dura.
 */
export function validateEpisodeSegments(
  raw: RawEpisodeSegments | null,
  durationSec: number,
  responseDurationMs?: number | null,
  sourcesAgreeing?: Partial<Record<SegmentKind, number>>,
): EpisodeSegments {
  if (!raw) return emptyEpisodeSegments();
  // Recap cacheado/cru sem end + intro contígua: infere antes de validar
  // (entrada antiga de cache também ganha o botão, sem nova consulta).
  const withInferred = inferRecapEndFromIntro({ preview: null, ...raw });
  const agreeing = (kind: SegmentKind) => sourcesAgreeing?.[kind] ?? 1;
  const intro = validateSkippableSegment("intro", withInferred.intro, durationSec, responseDurationMs, agreeing("intro") >= 2);
  const recap = validateSkippableSegment("recap", withInferred.recap, durationSec, responseDurationMs, agreeing("recap") >= 2);
  const credits = validateCreditsMarker(withInferred.credits, durationSec, responseDurationMs, agreeing("credits") >= 2);
  const preview = validateSkippableSegment("preview", withInferred.preview, durationSec, responseDurationMs, agreeing("preview") >= 2);
  if (intro) intro.sourcesAgreeing = agreeing("intro");
  if (recap) recap.sourcesAgreeing = agreeing("recap");
  if (preview) preview.sourcesAgreeing = agreeing("preview");
  return {
    intro,
    recap,
    credits: credits ? { startSec: credits.startSec, endSec: credits.endSec } : null,
    preview,
    sourcesAgreeing: {
      intro: intro ? agreeing("intro") : 0,
      recap: recap ? agreeing("recap") : 0,
      credits: credits ? agreeing("credits") : 0,
      preview: preview ? agreeing("preview") : 0,
    },
  };
}

// ── Consenso entre fontes ─────────────────────────────────────────────────
// Tolerância de ±10s no start: fontes crowdsourced divergem de poucos
// segundos por corte/encode (logo, fade, frame exato); 10s absorve isso
// sem fundir segmentos distintos (recap e intro vizinhos distam bem mais
// no start). Mediana dos concordantes resiste a um valor torto dentro do
// cluster melhor que a média.

export const CONSENSUS_TOLERANCE_SEC = 10;

export interface MarkerSourceResult {
  source: MarkerSourceId;
  segments: RawEpisodeSegments;
  responseDurationMs?: number | null;
}

export interface ConsensusResult {
  segments: RawEpisodeSegments;
  sourcesAgreeing: Record<SegmentKind, number>;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

interface ConsensusCandidate {
  source: MarkerSourceId;
  startSec: number;
  endSec: number | null;
  confidence?: number;
}

/** Impossibilidade física (vale até p/ consenso): fora disso nem cluster salva. */
function physicallyPlausible(kind: SegmentKind, seg: RawSegment, durationSec: number): boolean {
  if (!Number.isFinite(seg.startSec) || seg.startSec < 0 || seg.startSec >= durationSec) return false;
  if (kind === "credits") {
    return seg.endSec === null || (Number.isFinite(seg.endSec) && seg.endSec > seg.startSec && seg.endSec <= durationSec + 30);
  }
  // Recap sem end entra no consenso: o end pode ser inferido da intro
  // contígua (consensusEpisodeSegments); sem inferência, a sanidade
  // final o descarta como antes.
  if (kind === "recap" && seg.endSec === null) return true;
  if (seg.endSec === null || !Number.isFinite(seg.endSec) || seg.endSec <= seg.startSec) return false;
  if (seg.endSec > durationSec) return false;
  const length = seg.endSec - seg.startSec;
  return length >= 3 && length <= 900;
}

/** Prioridade de fonte no desempate (maior = mais confiável). */
const MARKER_SOURCE_PRIORITY: Record<string, number> = {
  theintrodb: 0.6, // maior base, indexada por TMDB e IMDb
  aniskip: 0.5, // OP/ED/recap de anime por MAL id (dataset Fribb)
  skipdb: 0.4, // traz confidence própria (critério anterior ao desempate)
  publicmetadb: 0.3, // mediana dos registros do episódio (servidor)
  introdb: 0.2,
  introhater: 0.25, // agregador (Anime-Skip/IntroDB/próprio): cobertura, não independência
};

/**
 * Plausibilidade de um cluster p/ desempate: duração típica do segmento
 * + start na zona esperada do tipo + prioridade da melhor fonte do
 * cluster. Empate 1x1 sem confidence NÃO apaga mais o marcador: entre
 * duas versões divergentes, a mais plausível (ex.: intro de 90s aos 60s
 * vs "intro" de 90s aos 200s; prévia na reta final vs no meio) é a
 * aposta certa na maioria dos casos, e o botão errado se corrige com
 * seek manual — já marcador apagado nunca aparece.
 */
function clusterPlausibility(
  kind: SegmentKind,
  segment: RawSegment,
  cluster: ConsensusCandidate[],
  durationSec: number,
): number {
  const length = segment.endSec !== null ? segment.endSec - segment.startSec : null;
  let lengthScore: number;
  if (length === null) {
    lengthScore = kind === "credits" ? 1 : 0.5; // end desconhecido: neutro-baixo
  } else if (kind === "credits") {
    lengthScore = length >= 20 && length <= 360 ? 2 : length >= 5 && length <= 600 ? 1 : 0;
  } else {
    lengthScore = length >= 15 && length <= 150 ? 2 : length >= 5 && length <= 300 ? 1 : 0;
  }
  let startScore: number;
  if (kind === "intro") {
    startScore = segment.startSec <= 180 ? 2 : segment.startSec <= introMaxStartSec(durationSec) ? 1 : 0;
  } else if (kind === "recap") {
    startScore = segment.startSec <= 60 ? 2 : segment.startSec <= 300 && segment.startSec <= durationSec * 0.4 ? 1 : 0;
  } else if (kind === "preview") {
    startScore = segment.startSec >= durationSec * 0.75 ? 2 : segment.startSec >= durationSec * 0.5 ? 1 : 0;
  } else {
    const remaining = durationSec - segment.startSec;
    startScore = remaining >= 15 && remaining <= 360 ? 2
      : remaining <= 600 && segment.startSec >= durationSec * 0.5 ? 1 : 0;
  }
  const sourceScore = Math.max(...cluster.map((c) => MARKER_SOURCE_PRIORITY[c.source] ?? 0.1));
  return lengthScore + startScore + sourceScore;
}

function buildClusterSegment(cluster: ConsensusCandidate[]): RawSegment {
  const startSec = median(cluster.map((c) => c.startSec));
  // End: mediana só dos ends concordantes (±tolerância da mediana);
  // end outlier não arrasta o alvo do pulo.
  const ends = cluster.map((c) => c.endSec).filter((v): v is number => v !== null);
  let endSec: number | null = null;
  if (ends.length) {
    const endMedian = median(ends);
    const concordantEnds = ends.filter((v) => Math.abs(v - endMedian) <= CONSENSUS_TOLERANCE_SEC);
    // Sem end concordante: nenhum end (nunca mediana de divergentes,
    // que inventa ponto que nenhuma fonte afirmou).
    endSec = concordantEnds.length ? median(concordantEnds) : null;
  }
  return { startSec, endSec };
}

function consensusForKind(
  kind: SegmentKind,
  candidates: ConsensusCandidate[],
  durationSec: number,
): { segment: RawSegment | null; sourcesAgreeing: number } {
  if (!candidates.length) return { segment: null, sourcesAgreeing: 0 };

  // Cluster por proximidade do start (±tolerância da mediana do cluster).
  const sorted = [...candidates].sort((a, b) => a.startSec - b.startSec);
  const clusters: ConsensusCandidate[][] = [];
  for (const candidate of sorted) {
    const cluster = clusters[clusters.length - 1];
    if (cluster && Math.abs(candidate.startSec - median(cluster.map((c) => c.startSec))) <= CONSENSUS_TOLERANCE_SEC) {
      cluster.push(candidate);
    } else {
      clusters.push([candidate]);
    }
  }

  const avgConfidence = (cluster: ConsensusCandidate[]): number | null => {
    const values = cluster.map((c) => c.confidence).filter((v): v is number => typeof v === "number");
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  };

  // Ranking: nº de fontes concordantes manda; confidence comparável e
  // alta decide antes da plausibilidade; empate sem confidence decide
  // plausibilidade + prioridade de fonte (nunca "nenhum marcador").
  // Voto de agregador (IntroHater) pode ser eco de IntroDB/AniSkip já
  // no cluster: tamanho EFETIVO conta só fontes independentes (mínimo
  // 1 — agregador sozinho ainda é uma fonte de cobertura única).
  const effectiveSize = (cluster: ConsensusCandidate[]): number =>
    Math.max(1, cluster.filter((c) => c.source !== "introhater").length);

  const ranked = clusters
    .map((cluster) => {
      const segment = buildClusterSegment(cluster);
      return {
        cluster,
        segment,
        effective: effectiveSize(cluster),
        confidence: avgConfidence(cluster),
        plausibility: clusterPlausibility(kind, segment, cluster, durationSec),
      };
    })
    .sort((a, b) => {
      if (b.effective !== a.effective) return b.effective - a.effective;
      const confA = a.confidence ?? -1;
      const confB = b.confidence ?? -1;
      if (Math.max(confA, confB) >= 0.5 && Math.abs(confA - confB) > 0.01) return confB - confA;
      if (b.plausibility !== a.plausibility) return b.plausibility - a.plausibility;
      // Determinístico: intro/recap mais cedo; credits/preview mais tarde.
      return kind === "credits" || kind === "preview"
        ? b.segment.startSec - a.segment.startSec
        : a.segment.startSec - b.segment.startSec;
    });

  // Primeiro cluster que passa na sanidade vence: cluster maior/tie
  // vencedor insano (outra versão) não apaga o marcador bom do
  // cluster seguinte. Fonte única: sanidade dura; ≥2: relaxada-limitada.
  for (const { segment, effective } of ranked) {
    const relaxed = effective >= 2;
    const valid = kind === "credits"
      ? validateCreditsMarker(segment, durationSec, null, relaxed)
      : validateSkippableSegment(kind, segment, durationSec, null, relaxed);
    if (valid) return { segment, sourcesAgreeing: effective };
  }
  return { segment: null, sourcesAgreeing: 0 };
}

/**
 * Consenso dos resultados das fontes (já parseados). Fonte cujo
 * duration_ms diverge da duração real é outro corte: descartada inteira.
 */
export function consensusEpisodeSegments(
  results: MarkerSourceResult[],
  durationSec: number,
): ConsensusResult {
  const segments: RawEpisodeSegments = { intro: null, recap: null, credits: null, preview: null };
  const sourcesAgreeing: Record<SegmentKind, number> = { intro: 0, recap: 0, credits: 0, preview: 0 };
  if (!Number.isFinite(durationSec) || durationSec <= 0) return { segments, sourcesAgreeing };

  const usable = results.filter((result) => {
    if (!result.responseDurationMs) return true;
    const diffSec = Math.abs(result.responseDurationMs / 1000 - durationSec);
    return diffSec <= Math.max(120, durationSec * 0.1);
  });

  // Intro antes do recap: recap sem end infere o end da intro contígua
  // do consenso (mesma regra do parse, agora entre fontes diferentes).
  for (const kind of ["intro", "recap", "credits", "preview"] as SegmentKind[]) {
    const candidates: ConsensusCandidate[] = [];
    for (const result of usable) {
      const seg = result.segments[kind];
      if (seg && physicallyPlausible(kind, seg, durationSec)) {
        let endSec = seg.endSec;
        if (kind === "recap" && endSec === null && segments.intro) {
          const inferredLength = segments.intro.startSec - seg.startSec;
          if (inferredLength >= SKIPPABLE_MIN_LENGTH_SEC && inferredLength <= SKIPPABLE_MAX_LENGTH_SEC) {
            endSec = segments.intro.startSec;
          }
        }
        candidates.push({
          source: result.source,
          startSec: seg.startSec,
          endSec,
          confidence: seg.confidence,
        });
      }
    }
    const consensus = consensusForKind(kind, candidates, durationSec);
    segments[kind] = consensus.segment;
    sourcesAgreeing[kind] = consensus.sourcesAgreeing;
  }
  return { segments, sourcesAgreeing };
}

// ── Cache (memória + localStorage), positivo e negativo ──────────────────
// A mesma entrada (mesma chave por episódio) guarda o CONSENSO: segmentos
// finais + quantas fontes concordaram por tipo (telemetria em buckets,
// sem ids). A sanidade é reaplicada a cada leitura contra a duração real
// da versão atual (outro servidor/corte pode validar o que este não
// validava, e vice-versa), relaxada só onde houve consenso ≥2. Entrada
// legada (só `marker`, de antes do intro/recap) conta como miss: uma
// nova consulta popula o consenso de uma vez.

interface CacheEntry {
  /** Segmentos do consenso; null = negativo (sem marcador/falha total). */
  segments: RawEpisodeSegments | null;
  sourcesAgreeing?: Record<SegmentKind, number>;
  responseDurationMs?: number | null;
  /** Duração (s) da versão/corte que originou a consulta. Marcador de
   * outro corte (duração divergente) não reaplica: é miss + nova
   * consulta com duration_ms da versão atual (positivo E negativo). */
  sourceDurationSec?: number | null;
  /** Espelho legado do crédito (leitura por versões antigas). */
  marker: CreditsMarker | null;
  /** Nem todas as fontes responderam: TTL curto (ver constante). */
  partial?: boolean;
  /** Consenso calculado COM as fontes IMDb (imdb_id presente na
   * consulta). Entrada sem isto não serve p/ query com imdb_id: ela foi
   * calculada só com o TheIntroDB e reusá-la esconderia IntroDB/SkipDB
   * por até 30d (o imdb pode chegar depois, via detalhes da série). */
  withImdb?: boolean;
  savedAt: number;
}

const memoryCache = new Map<string, CacheEntry>();
// Mesmo teto do storage: memória crescia 1 entrada/episódio na
// maratona mesmo com o localStorage podado em MAX_STORED_ENTRIES.
function setMemoryCache(key: string, entry: CacheEntry): void {
  if (memoryCache.has(key)) memoryCache.delete(key);
  while (memoryCache.size >= MAX_STORED_ENTRIES) {
    memoryCache.delete(memoryCache.keys().next().value!);
  }
  memoryCache.set(key, entry);
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function creditsMarkerCacheKey(query: CreditsMarkerQuery): string | null {
  const id = query.tmdbId && query.tmdbId > 0
    ? `tmdb:${query.tmdbId}`
    : query.imdbId
      ? `imdb:${query.imdbId.trim()}`
      : null;
  if (!id) return null;
  return `${id}:s${query.season}e${query.episode}`;
}

/** Tolerância de duração p/ reusar marcador cacheado (mesmo corte). */
export const CREDITS_MARKER_DURATION_TOLERANCE_SEC = 15;

/**
 * Cache só vale p/ a mesma versão: duração de origem conhecida e
 * |Δ| <= 15s da atual. Origem desconhecida (legado) ou corte
 * diferente = miss. Query sem duração conhecida não julga (reusa).
 */
export function isMarkerCacheDurationCompatible(
  sourceDurationSec: number | null | undefined,
  queryDurationSec: number,
): boolean {
  if (!Number.isFinite(queryDurationSec) || queryDurationSec <= 0) return true;
  if (typeof sourceDurationSec !== "number" || !Number.isFinite(sourceDurationSec) || sourceDurationSec <= 0) return false;
  return Math.abs(sourceDurationSec - queryDurationSec) <= CREDITS_MARKER_DURATION_TOLERANCE_SEC;
}

function entryHasSegment(entry: CacheEntry): boolean {
  const s = entry.segments;
  return Boolean(s && (s.intro || s.recap || s.credits || s.preview));
}

function entryFresh(entry: CacheEntry, now: number): boolean {
  const baseTtl = entryHasSegment(entry) ? CREDITS_MARKER_POSITIVE_TTL_MS : CREDITS_MARKER_NEGATIVE_TTL_MS;
  const ttl = entry.partial ? Math.min(baseTtl, CREDITS_MARKER_PARTIAL_TTL_MS) : baseTtl;
  return now - entry.savedAt >= 0 && now - entry.savedAt <= ttl;
}

/** Entrada no formato atual (com `segments`); legada/sem savedAt = miss. */
function usableEntry(entry: unknown, now: number): CacheEntry | null {
  if (!entry || typeof entry !== "object") return null;
  const e = entry as CacheEntry;
  if (typeof e.savedAt !== "number" || !("segments" in e)) return null;
  return entryFresh(e, now) ? e : null;
}

function readStored(storage: StorageLike | null): Record<string, CacheEntry> {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writeStored(storage: StorageLike | null, key: string, entry: CacheEntry, now: number) {
  if (!storage) return;
  try {
    const all = readStored(storage);
    all[key] = entry;
    // Poda: vencidos/legados primeiro, depois os mais antigos até o teto.
    for (const [k, v] of Object.entries(all)) {
      if (!usableEntry(v, now)) delete all[k];
    }
    const keys = Object.keys(all).sort((a, b) => all[a].savedAt - all[b].savedAt);
    while (keys.length > MAX_STORED_ENTRIES) delete all[keys.shift()!];
    storage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* quota/TV sem storage: cache só em memória */ }
}

/**
 * Cache hit fresco validado contra a duração desta versão (positivo,
 * negativo ou tudo inválido nesta duração), ou undefined p/ buscar.
 * Sem identidade utilizável devolve os segmentos vazios (nada a buscar).
 */
export function readEpisodeSegmentsCache(
  query: CreditsMarkerQuery,
  now: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): EpisodeSegments | undefined {
  const key = creditsMarkerCacheKey(query);
  if (!key) return emptyEpisodeSegments();
  const mem = usableEntry(memoryCache.get(key), now);
  if (!mem && memoryCache.has(key)) memoryCache.delete(key); // vencida não fica retida
  const entry = mem ?? usableEntry(readStored(storage)[key], now);
  if (!entry) return undefined;
  // Outro corte/duração: miss sem apagar a entrada (ela segue válida
  // p/ a versão de origem; a nova consulta sobrescreve se confirmar).
  if (!isMarkerCacheDurationCompatible(entry.sourceDurationSec, query.durationSec)) return undefined;
  // Query com imdb_id + entrada calculada sem fontes IMDb = miss (ver
  // withImdb); o contrário (entrada com IMDb, query sem) reusa normal.
  if (validImdbId(query) && entry.withImdb !== true) return undefined;
  if (!mem) setMemoryCache(key, entry);
  return validateEpisodeSegments(
    entry.segments,
    query.durationSec,
    entry.responseDurationMs,
    entry.sourcesAgreeing,
  );
}

export function writeEpisodeSegmentsCache(
  query: CreditsMarkerQuery,
  segments: RawEpisodeSegments | null,
  responseDurationMs: number | null = null,
  now: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
  sourcesAgreeing?: Record<SegmentKind, number>,
  partial = false,
) {
  const key = creditsMarkerCacheKey(query);
  if (!key) return;
  const entry: CacheEntry = {
    segments,
    sourcesAgreeing,
    responseDurationMs,
    sourceDurationSec: Number.isFinite(query.durationSec) && query.durationSec > 0 ? query.durationSec : null,
    marker: segments?.credits ?? null,
    ...(partial ? { partial: true } : {}),
    withImdb: Boolean(validImdbId(query)),
    savedAt: now,
  };
  setMemoryCache(key, entry);
  writeStored(storage, key, entry, now);
}

/** Compat: só os créditos do cache acima. */
export function readCreditsMarkerCache(
  query: CreditsMarkerQuery,
  now: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): CreditsMarker | null | undefined {
  const cached = readEpisodeSegmentsCache(query, now, storage);
  return cached === undefined ? undefined : cached.credits;
}

/** Compat (sem chamador de produção): grava só o crédito na entrada. */
export function writeCreditsMarkerCache(
  query: CreditsMarkerQuery,
  marker: CreditsMarker | null,
  now: number = Date.now(),
  storage: StorageLike | null = defaultStorage(),
) {
  writeEpisodeSegmentsCache(
    query,
    marker ? { intro: null, recap: null, credits: marker, preview: null } : null,
    null,
    now,
    storage,
  );
}

/** Só p/ testes: limpa a memória entre casos. */
export function clearCreditsMarkerMemoryCache() {
  memoryCache.clear();
}
export const clearEpisodeSegmentsMemoryCache = clearCreditsMarkerMemoryCache;

/**
 * Busca os segmentos do episódio: cache -> fontes em PARALELO (timeout
 * curto por fonte, falha silenciosa por fonte) -> consenso -> cache do
 * consenso. Nunca lança, nunca bloqueia playback/startup/ended. Sem
 * nenhuma fonte respondendo com segmento, grava negativo (não martela
 * as APIs a cada episódio). `fetcher` injetável p/ testes sem rede.
 */
export async function fetchEpisodeSegments(
  query: CreditsMarkerQuery,
  opts: {
    fetcher?: typeof fetch;
    storage?: StorageLike | null;
    now?: number;
    timeoutMs?: number;
  } = {},
): Promise<EpisodeSegments> {
  const now = opts.now ?? Date.now();
  const storage = opts.storage === undefined ? defaultStorage() : opts.storage;
  const cached = readEpisodeSegmentsCache(query, now, storage);
  if (cached !== undefined) return cached;
  const sources = buildMarkerSourceUrls(query);
  if (!sources.length) return emptyEpisodeSegments();
  const fetcher = opts.fetcher ?? fetch;
  const timeoutMs = opts.timeoutMs ?? CREDITS_MARKER_TIMEOUT_MS;

  const fetchSource = async ({ source, url }: { source: MarkerSourceId; url: string }): Promise<MarkerSourceResult | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetcher(url, { signal: controller.signal, headers: { Accept: "application/json" } });
      if (!res.ok) return null;
      const data = await res.json().catch(() => undefined);
      // JSON ilegível = transitório; HTTP ok + JSON válido sem segmento
      // = resposta definitiva vazia (conta p/ cache negativo).
      if (data === undefined) return null;
      const parsed = parseEpisodeSegments(data);
      if (!parsed) {
        return { source, segments: { intro: null, recap: null, credits: null, preview: null }, responseDurationMs: null };
      }
      return { source, segments: parsed.segments, responseDurationMs: parsed.responseDurationMs };
    } catch {
      return null; // fonte fora do ar/timeout: as outras seguem
    } finally {
      clearTimeout(timer);
    }
  };

  // Fontes extras via servidor (AniSkip/PublicMetaDB), em paralelo com
  // as diretas; failed = transitório (conta p/ cache parcial), 200
  // vazio = ausência definitiva daquela fonte.
  const extraPromise = fetchExtraSkipSources(
    { tmdbId: query.tmdbId, imdbId: validImdbId(query), season: query.season, episode: query.episode, durationSec: query.durationSec },
    { fetcher, timeoutMs: Math.max(timeoutMs, 3_000), baseUrl: getApiBaseUrl() },
  ).catch(() => []);
  const [directResults, extraResults] = await Promise.all([
    Promise.all(sources.map(fetchSource)),
    extraPromise,
  ]);
  const results: MarkerSourceResult[] = [
    ...directResults.filter((r): r is MarkerSourceResult => r !== null),
    ...extraResults.filter((r) => !r.failed).map((r) => ({ source: r.source, segments: r.segments })),
  ];
  const totalSources = sources.length + extraResults.length;
  const consensus = consensusEpisodeSegments(results, query.durationSec);
  const hasAny = Boolean(consensus.segments.intro || consensus.segments.recap || consensus.segments.credits || consensus.segments.preview);
  // Falha transitória (nenhuma fonte respondeu: rede/timeout/5xx) NÃO é
  // "sem marcador": gravar negativo aqui escondia intro/créditos por
  // 7 dias por um blip. Só cacheia negativo com ao menos uma fonte
  // respondendo de forma definitiva (parse ok, sem segmento).
  if (!hasAny && results.length === 0) {
    return validateEpisodeSegments(consensus.segments, query.durationSec, null, consensus.sourcesAgreeing);
  }
  writeEpisodeSegmentsCache(
    query,
    hasAny ? consensus.segments : null,
    results.find((r) => r.responseDurationMs)?.responseDurationMs ?? null,
    now,
    storage,
    consensus.sourcesAgreeing,
    // Parcial: alguma fonte não respondeu — consenso incompleto não
    // pode virar cache definitivo (positivo sem o segmento da fonte
    // caída, ou negativo que ela desmentiria).
    results.length < totalSources,
  );
  return validateEpisodeSegments(consensus.segments, query.durationSec, null, consensus.sourcesAgreeing);
}

/** Compat: só o marcador de créditos da busca acima. */
export async function fetchCreditsMarker(
  query: CreditsMarkerQuery,
  opts: {
    fetcher?: typeof fetch;
    storage?: StorageLike | null;
    now?: number;
    timeoutMs?: number;
  } = {},
): Promise<CreditsMarker | null> {
  return (await fetchEpisodeSegments(query, opts)).credits;
}
