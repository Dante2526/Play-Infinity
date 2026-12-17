// Marcadores de segmento do episódio (intro/recap/créditos) por CONSENSO
// de várias fontes gratuitas sem chave, consultadas em paralelo:
// - TheIntroDB (api.theintrodb.org/v4): tmdb_id ou imdb_id;
// PublicMetaDB foi removido: passou a exigir API key (401) e sem CORS,
// gerava erro vermelho no console a cada episódio sem nunca contribuir.
// - IntroDB.app (api.introdb.app/segments): imdb_id, intro/recap/outro;
// - SkipDB (api.skipdb.tv/api/segments): imdb_id, intro/recap/outro +
//   confidence por segmento.
// Créditos antecipam o card/countdown de próximo episódio
// (nextEpisodeTransition.ts) e intro/recap alimentam o botão "Pular
// abertura/recap" (introSkip.ts + NetflixPlayerSkin).
//
// Consenso por tipo de segmento: starts que concordam dentro de ±10s
// formam cluster (mediana dos concordantes; outlier descartado); vence
// o cluster com mais fontes, empate decide a maior confiança média
// (SkipDB) ou vira sem marcador. Fonte única só vale com sanidade dura;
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
// AniSkip (anime): NÃO integrado — exige MAL id e o app não tem nenhum
// mapeamento título/AniList/MAL (verificado no código: nenhuma referência
// a AniList/MAL fora deste comentário). Inventar mapeamento por título
// seria frágil (homônimos, temporadas, filmes). Anime é coberto pelo
// TheIntroDB via TMDB quando há segmento cadastrado; sem segmento, segue
// no botão genérico. Follow-up só com fonte de MAL id confiável já
// integrada ao catálogo.

export interface CreditsMarker {
  startSec: number;
  endSec: number | null;
}

/** Segmento pulável validado (intro/recap): end sempre presente e exato. */
export interface SkippableSegment {
  kind: "intro" | "recap";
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
}

export type SegmentKind = "intro" | "recap" | "credits";

/** Segmentos já validados contra a duração real desta versão/encode. */
export interface EpisodeSegments {
  intro: SkippableSegment | null;
  recap: SkippableSegment | null;
  credits: CreditsMarker | null;
  /** Fontes concordantes por tipo (0 = sem marcador daquele tipo). */
  sourcesAgreeing: Record<SegmentKind, number>;
}

export const EMPTY_EPISODE_SEGMENTS: EpisodeSegments = {
  intro: null,
  recap: null,
  credits: null,
  sourcesAgreeing: { intro: 0, recap: 0, credits: 0 },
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
const STORAGE_KEY = "playinfinity_credits_markers_v1";
const MAX_STORED_ENTRIES = 300;

export type MarkerSourceId = "theintrodb" | "introdb" | "skipdb";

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
    urls.push({
      source: "introdb",
      url: `https://api.introdb.app/segments?${new URLSearchParams(base).toString()}`,
    });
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
  const start = toMs(seg.start_ms ?? seg.startMs, seg.start_sec ?? seg.startSec, seg.start);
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
  return null; // preview/post-credits e afins: ignorados (sem uso hoje)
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
    const candidates: Record<SegmentKind, any[]> = { intro: [], recap: [], credits: [] };
    const collectTyped = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const seg of list) {
        const kind = normalizeSegmentType(seg?.type);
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

    const pick = (kind: SegmentKind): RawSegment | null => {
      let best: { startMs: number; endMs: number | null; confidence?: number } | null = null;
      for (const seg of candidates[kind]) {
        const bounds = segmentBounds(seg);
        if (!bounds) continue;
        // Créditos finais = mais tardio; intro/recap = mais cedo.
        const better = !best || (kind === "credits"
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

    const segments: RawEpisodeSegments = {
      intro: pick("intro"),
      recap: pick("recap"),
      credits: pick("credits"),
    };
    if (!segments.intro && !segments.recap && !segments.credits) return null;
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

// ── Sanidade intro/recap ──────────────────────────────────────────────────
// Limiares (justificativa):
// - start <= min(300s, 25% da duração): abertura/recap reais começam nos
//   primeiros minutos mesmo com cold open longo (séries ~45min: intro até
//   ~4-5min); o teto de 300s corta marcador de outra versão/corte e os
//   25% protegem episódio curto (anime 23min => start até 300s pelo teto,
//   sitcom 10min => 150s). Start tarde = não é abertura, é cena.
// - duração do segmento entre 5s e 300s: OP de anime ~90s, intro de série
//   30-90s, recap até ~2min; <5s é ruído (botão piscaria) e >300s é
//   divergência de versão, não abertura.
// - end estritamente dentro da duração real (o pulo mira o end exato;
//   end fora = seek p/ além do episódio) e end > start (end é
//   obrigatório: sem ele não há alvo exato, só chute +40s).
// - duration_ms da resposta divergente (>10% ou >120s da real) invalida
//   igual aos créditos: é outro corte/encode, os tempos não servem.
export const SKIPPABLE_MAX_START_SEC = 300;
export const SKIPPABLE_MAX_START_FRACTION = 0.25;
export const SKIPPABLE_MIN_LENGTH_SEC = 5;
export const SKIPPABLE_MAX_LENGTH_SEC = 300;

export function validateSkippableSegment(
  kind: "intro" | "recap",
  segment: CreditsMarker | null,
  durationSec: number,
  responseDurationMs?: number | null,
  relaxed = false,
): SkippableSegment | null {
  if (!segment || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const { startSec, endSec } = segment;
  if (!Number.isFinite(startSec) || startSec < 0) return null;
  if (endSec === null || !Number.isFinite(endSec) || endSec <= startSec) return null;
  // relaxed (consenso ≥2 fontes): cold open bem longo ainda pode ser
  // abertura real se fontes independentes concordam; teto continua.
  const maxStartSec = relaxed
    ? Math.min(600, durationSec * 0.4)
    : Math.min(SKIPPABLE_MAX_START_SEC, durationSec * SKIPPABLE_MAX_START_FRACTION);
  if (startSec > maxStartSec) return null;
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
    sourcesAgreeing: { intro: 0, recap: 0, credits: 0 },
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
  const agreeing = (kind: SegmentKind) => sourcesAgreeing?.[kind] ?? 1;
  const intro = validateSkippableSegment("intro", raw.intro, durationSec, responseDurationMs, agreeing("intro") >= 2);
  const recap = validateSkippableSegment("recap", raw.recap, durationSec, responseDurationMs, agreeing("recap") >= 2);
  const credits = validateCreditsMarker(raw.credits, durationSec, responseDurationMs, agreeing("credits") >= 2);
  if (intro) intro.sourcesAgreeing = agreeing("intro");
  if (recap) recap.sourcesAgreeing = agreeing("recap");
  return {
    intro,
    recap,
    credits: credits ? { startSec: credits.startSec, endSec: credits.endSec } : null,
    sourcesAgreeing: {
      intro: intro ? agreeing("intro") : 0,
      recap: recap ? agreeing("recap") : 0,
      credits: credits ? agreeing("credits") : 0,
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
  if (seg.endSec === null || !Number.isFinite(seg.endSec) || seg.endSec <= seg.startSec) return false;
  if (seg.endSec > durationSec) return false;
  const length = seg.endSec - seg.startSec;
  return length >= 3 && length <= 900;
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

  const maxSize = Math.max(...clusters.map((c) => c.length));
  const tied = clusters.filter((c) => c.length === maxSize);
  let winner: ConsensusCandidate[] | null = null;
  if (tied.length === 1) {
    winner = tied[0];
  } else {
    // Empate divergente: maior confiança média decide; sem confiança
    // comparável, sem marcador (não chutar entre versões divergentes).
    const scored = tied
      .map((cluster) => ({ cluster, confidence: avgConfidence(cluster) }))
      .sort((a, b) => (b.confidence ?? -1) - (a.confidence ?? -1));
    const [first, second] = scored;
    if (
      first.confidence !== null &&
      (second.confidence === null || first.confidence - second.confidence > 0.01)
    ) {
      winner = first.cluster;
    }
  }
  if (!winner) return { segment: null, sourcesAgreeing: 0 };

  const startSec = median(winner.map((c) => c.startSec));
  // End: mediana só dos ends concordantes (±tolerância da mediana);
  // end outlier não arrasta o alvo do pulo.
  const ends = winner.map((c) => c.endSec).filter((v): v is number => v !== null);
  let endSec: number | null = null;
  if (ends.length) {
    const endMedian = median(ends);
    const concordantEnds = ends.filter((v) => Math.abs(v - endMedian) <= CONSENSUS_TOLERANCE_SEC);
    // Sem end concordante: nenhum end (nunca mediana de divergentes,
    // que inventa ponto que nenhuma fonte afirmou).
    endSec = concordantEnds.length ? median(concordantEnds) : null;
  }
  const segment: RawSegment = { startSec, endSec };

  // Fonte única: sanidade dura. Cluster ≥2: sanidade relaxada-limitada.
  const relaxed = winner.length >= 2;
  const valid = kind === "credits"
    ? validateCreditsMarker(segment, durationSec, null, relaxed)
    : validateSkippableSegment(kind, segment, durationSec, null, relaxed);
  if (!valid) return { segment: null, sourcesAgreeing: 0 };
  return { segment, sourcesAgreeing: winner.length };
}

/**
 * Consenso dos resultados das fontes (já parseados). Fonte cujo
 * duration_ms diverge da duração real é outro corte: descartada inteira.
 */
export function consensusEpisodeSegments(
  results: MarkerSourceResult[],
  durationSec: number,
): ConsensusResult {
  const segments: RawEpisodeSegments = { intro: null, recap: null, credits: null };
  const sourcesAgreeing: Record<SegmentKind, number> = { intro: 0, recap: 0, credits: 0 };
  if (!Number.isFinite(durationSec) || durationSec <= 0) return { segments, sourcesAgreeing };

  const usable = results.filter((result) => {
    if (!result.responseDurationMs) return true;
    const diffSec = Math.abs(result.responseDurationMs / 1000 - durationSec);
    return diffSec <= Math.max(120, durationSec * 0.1);
  });

  for (const kind of ["intro", "recap", "credits"] as SegmentKind[]) {
    const candidates: ConsensusCandidate[] = [];
    for (const result of usable) {
      const seg = result.segments[kind];
      if (seg && physicallyPlausible(kind, seg, durationSec)) {
        candidates.push({
          source: result.source,
          startSec: seg.startSec,
          endSec: seg.endSec,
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
  return Boolean(s && (s.intro || s.recap || s.credits));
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
    marker ? { intro: null, recap: null, credits: marker } : null,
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
        return { source, segments: { intro: null, recap: null, credits: null }, responseDurationMs: null };
      }
      return { source, segments: parsed.segments, responseDurationMs: parsed.responseDurationMs };
    } catch {
      return null; // fonte fora do ar/timeout: as outras seguem
    } finally {
      clearTimeout(timer);
    }
  };

  const results = (await Promise.all(sources.map(fetchSource)))
    .filter((r): r is MarkerSourceResult => r !== null);
  const consensus = consensusEpisodeSegments(results, query.durationSec);
  const hasAny = Boolean(consensus.segments.intro || consensus.segments.recap || consensus.segments.credits);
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
    results.length < sources.length,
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
