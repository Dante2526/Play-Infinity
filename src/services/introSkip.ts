// "Pular abertura/recap" padrão Netflix: lógica pura (sem React/DOM/rede)
// da decisão de mostrar o botão, pular pro end exato do segmento e não
// brigar com seek manual. Os segmentos validados vêm de creditsMarker.ts
// (TheIntroDB) ou, como reserva, do introMarker do provedor; o wiring
// (estado, seek via postMessage, telemetria) vive na NetflixPlayerSkin.
//
// Regra anti-seek (por episódio): segmento "assentado" (settled) nunca
// rearma nesta passagem — quem já pulou, assistiu além do end ou voltou
// manualmente pra dentro depois de ter passado dele não vê o botão de
// novo nem sofre auto-skip. Comando manual explícito (voz/tecla/botão
// genérico) dentro do segmento continua pulando pro end exato: anti-seek
// suprime oferta/auto, não a ordem do usuário. Troca de episódio (key
// nova) reseta tudo.

import {
  validateSkippableSegment,
  type SkippableSegment,
} from "./creditsMarker";

export type { SkippableSegment };
export type SkipSegmentKind = SkippableSegment["kind"];

/** Botão some neste trecho final do segmento (pular 1s não ajuda e pisca). */
export const SKIP_SEGMENT_END_GRACE_SEC = 1;
/**
 * Abertura/recap mais curto que isto não ganha botão flutuante nem
 * auto-skip: título de poucos segundos (Supernatural, You) acaba antes
 * de o usuário ler/clicar, e pular sozinho só gera seek à toa — a
 * Netflix também esconde o botão em aberturas curtas. 20s cobre esses
 * title cards com folga sem esconder abertura de verdade (a mais curta
 * comum, ~30s, continua oferecida). Comando manual explícito (voz/
 * tecla/botão genérico) dentro do segmento curto continua pulando pro
 * end exato: o limiar suprime oferta/auto, não a ordem do usuário.
 */
export const MIN_SKIP_OFFER_SEGMENT_SEC = 20;

/** Segmento longo o bastante p/ oferecer botão/auto-skip (ver limiar). */
export function isSkipSegmentOfferable(segment: SkippableSegment): boolean {
  return segment.endSec - segment.startSec >= MIN_SKIP_OFFER_SEGMENT_SEC;
}
/** Auto-skip encadeia recap->intro contíguos com esta folga entre eles. */
export const SKIP_CHAIN_GAP_SEC = 2;

export const INTRO_SKIP_TELEMETRY_EVENT = "playinfinity:intro-skip";

export type IntroSkipOutcome = "skipped" | "auto" | "dismissed";

/** Buckets apenas — sem título/id/posição exata (padrão do repo). */
export interface IntroSkipTelemetry {
  segment: SkipSegmentKind;
  outcome: IntroSkipOutcome;
  markerUsed: boolean;
  /** Fontes de marcador que concordaram neste segmento (bucket). */
  sourcesAgreeing: number;
}

export function buildIntroSkipTelemetry(
  segment: SkipSegmentKind,
  outcome: IntroSkipOutcome,
  sourcesAgreeing = 1,
): IntroSkipTelemetry {
  return { segment, outcome, markerUsed: true, sourcesAgreeing };
}

export function emitIntroSkipTelemetry(
  segment: SkipSegmentKind,
  outcome: IntroSkipOutcome,
  sourcesAgreeing = 1,
): void {
  try {
    const detail = buildIntroSkipTelemetry(segment, outcome, sourcesAgreeing);
    console.info("[IntroSkip]", detail);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(INTRO_SKIP_TELEMETRY_EVENT, { detail }));
    }
  } catch { /* telemetria nunca quebra playback */ }
}

export function skipSegmentLabel(kind: SkipSegmentKind): string {
  if (kind === "recap") return "Pular recap";
  if (kind === "preview") return "Pular prévia";
  return "Pular abertura";
}

/**
 * IntroMarker do provedor (postMessage) como segmento, com a mesma
 * sanidade do TheIntroDB quando a duração é conhecida; sem duração, só
 * os limites absolutos (start <= 600s — teto da intro tardia de cold
 * open longo —, 5-300s de segmento).
 */
export function providerIntroSegment(
  marker: { start: number; end: number } | null | undefined,
  durationSec: number,
): SkippableSegment | null {
  if (!marker) return null;
  const raw = { startSec: marker.start, endSec: marker.end };
  if (Number.isFinite(durationSec) && durationSec > 0) {
    return validateSkippableSegment("intro", raw, durationSec);
  }
  if (!Number.isFinite(raw.startSec) || !Number.isFinite(raw.endSec)) return null;
  if (raw.startSec < 0 || raw.startSec > 600) return null;
  const length = raw.endSec - raw.startSec;
  if (length < 5 || length > 300) return null;
  return { kind: "intro", startSec: raw.startSec, endSec: raw.endSec };
}

/**
 * Lista final p/ a skin: TheIntroDB tem prioridade por tipo; o marcador
 * do provedor só entra se não há intro do TheIntroDB. Ordenado por start.
 */
export function mergeSkipSegments(
  fromMarkerService: Array<SkippableSegment | null | undefined>,
  providerIntro?: SkippableSegment | null,
): SkippableSegment[] {
  const byKind = new Map<SkipSegmentKind, SkippableSegment>();
  for (const segment of fromMarkerService) {
    if (segment && !byKind.has(segment.kind)) byKind.set(segment.kind, segment);
  }
  if (providerIntro && !byKind.has("intro")) byKind.set("intro", providerIntro);
  return [...byKind.values()].sort((a, b) => a.startSec - b.startSec);
}

// ── Tracker por episódio (mutável, vive num ref da skin) ─────────────────

export interface IntroSkipTracker {
  key: string;
  settled: Record<SkipSegmentKind, boolean>;
  offered: Record<SkipSegmentKind, boolean>;
  /** Maior posição já vista neste episódio (anti-seek mesmo se o
   *  marcador só chegar depois de o usuário já ter passado do segmento). */
  maxTimeSec: number;
}

export function createIntroSkipTracker(key = ""): IntroSkipTracker {
  return {
    key,
    settled: { intro: false, recap: false, preview: false },
    offered: { intro: false, recap: false, preview: false },
    maxTimeSec: -1,
  };
}

function resetTracker(tracker: IntroSkipTracker, key: string) {
  tracker.key = key;
  tracker.settled = { intro: false, recap: false, preview: false };
  tracker.offered = { intro: false, recap: false, preview: false };
  tracker.maxTimeSec = -1;
}

/** Marca segmentos como pulados (manual/auto): não rearmam neste episódio. */
export function markIntroSkipSettled(
  tracker: IntroSkipTracker,
  kinds: SkipSegmentKind[],
): void {
  for (const kind of kinds) tracker.settled[kind] = true;
}

export interface IntroSkipObservation {
  /** Segmento em que o botão deve aparecer (dentro, não assentado). */
  activeSegment: SkippableSegment | null;
  /** Segmento que contém a posição, mesmo assentado (comando manual). */
  insideSegment: SkippableSegment | null;
  /** Auto-skip ligado e dentro de segmento não assentado. */
  shouldAutoSkip: boolean;
  /** Alvo do auto-skip (encadeia recap->intro contíguos), se houver. */
  autoSkipTarget: { targetEndSec: number; kinds: SkipSegmentKind[] } | null;
  /** Segmentos oferecidos e assistidos/seekados além sem pular (telemetria). */
  dismissedSegments: SkipSegmentKind[];
}

const INACTIVE: IntroSkipObservation = {
  activeSegment: null,
  insideSegment: null,
  shouldAutoSkip: false,
  autoSkipTarget: null,
  dismissedSegments: [],
};

function earliestEnding(segments: SkippableSegment[]): SkippableSegment | null {
  if (!segments.length) return null;
  return [...segments].sort((a, b) => a.endSec - b.endSec || a.startSec - b.startSec)[0];
}

/**
 * Observa um tick de posição. Atualiza o tracker (settled/offered/
 * maxTime) e devolve o que a skin deve fazer neste tick. Chamar a cada
 * status do player, mesmo sem segmentos (p/ o maxTime anti-seek valer
 * quando o marcador chegar atrasado).
 */
export function observeIntroSkip(
  tracker: IntroSkipTracker,
  input: {
    /** Identidade do episódio (troca reseta o tracker). */
    key: string;
    /** Identidade a que a POSIÇÃO pertence (status do player). Divergente
     *  da key = tick residual do episódio anterior na maratona: não
     *  reseta, não assenta e não alimenta o maxTime do episódio novo —
     *  era o tracker nascendo assentado e a abertura nunca era oferecida. */
    positionKey?: string;
    segments: SkippableSegment[];
    currentTime: number;
    autoSkipEnabled: boolean;
    /** Pausa intencional: auto-skip nunca seeka por cima dela. */
    paused?: boolean;
  },
): IntroSkipObservation {
  if (input.positionKey !== undefined && input.positionKey !== input.key) return INACTIVE;
  if (tracker.key !== input.key) resetTracker(tracker, input.key);
  const t = input.currentTime;
  if (!Number.isFinite(t) || t < 0) return INACTIVE;

  const dismissedSegments: SkipSegmentKind[] = [];
  const active: SkippableSegment[] = [];
  const inside: SkippableSegment[] = [];

  for (const segment of input.segments) {
    const passedBeyond = t >= segment.endSec || tracker.maxTimeSec >= segment.endSec;
    if (passedBeyond) {
      // Assistiu além, seekou além ou voltou depois de passar: assenta.
      // Se o botão chegou a ser oferecido e não foi pulado, é dismissed.
      if (tracker.offered[segment.kind] && !tracker.settled[segment.kind]) {
        dismissedSegments.push(segment.kind);
      }
      tracker.settled[segment.kind] = true;
    }
    if (t >= segment.startSec && t < segment.endSec) {
      // inside sempre (comando manual exato, mesmo em segmento curto);
      // active (botão/auto) só se longo o bastante p/ valer a oferta.
      inside.push(segment);
      if (
        isSkipSegmentOfferable(segment) &&
        !tracker.settled[segment.kind] &&
        t < segment.endSec - SKIP_SEGMENT_END_GRACE_SEC
      ) {
        active.push(segment);
        // Com auto-skip ligado o botão de intro/recap nem aparece (pula
        // direto), então não conta como oferta p/ telemetria de
        // dismissed. Preview nunca auto-pula (a pref é "pular
        // abertura"): o botão aparece mesmo com auto-skip ligado.
        if (!input.autoSkipEnabled || segment.kind === "preview") tracker.offered[segment.kind] = true;
      }
    }
  }

  tracker.maxTimeSec = Math.max(tracker.maxTimeSec, t);

  const activeSegment = earliestEnding(active);
  const insideSegment = earliestEnding(inside);

  let autoSkipTarget: IntroSkipObservation["autoSkipTarget"] = null;
  // Preview é só botão: auto-skip é a pref de pular abertura/recap, e
  // pular a prévia sozinho jogaria pro fim do episódio sem o usuário
  // pedir (quem quer, toca em "Pular prévia").
  if (input.autoSkipEnabled && !input.paused && activeSegment && activeSegment.kind !== "preview") {
    // Encadeia segmentos contíguos (recap colado na intro = um seek só).
    let targetEndSec = activeSegment.endSec;
    const kinds: SkipSegmentKind[] = [activeSegment.kind];
    let chained = true;
    while (chained) {
      chained = false;
      for (const segment of input.segments) {
        if (kinds.includes(segment.kind) || segment.kind === "preview") continue;
        // Segmento curto contíguo não é arrastado pelo auto-skip: ele
        // toca (acaba em segundos) em vez de virar seek automático.
        if (!isSkipSegmentOfferable(segment)) continue;
        if (segment.startSec <= targetEndSec + SKIP_CHAIN_GAP_SEC && segment.endSec > targetEndSec) {
          targetEndSec = segment.endSec;
          kinds.push(segment.kind);
          chained = true;
        }
      }
    }
    autoSkipTarget = { targetEndSec, kinds };
  }

  return {
    activeSegment,
    insideSegment,
    shouldAutoSkip: autoSkipTarget !== null,
    autoSkipTarget,
    dismissedSegments,
  };
}

/**
 * Ação do comando "pular abertura" (botão/voz/tecla): dentro de um
 * segmento, alvo é o end exato dele; sem segmento (ou fora dele), o
 * salto genérico configurado de hoje — comportamento preservado.
 */
export function resolveSkipIntroAction(input: {
  segments: SkippableSegment[];
  currentTime: number;
  fallbackSeconds: number;
}):
  | { type: "segment"; segment: SkippableSegment; targetEndSec: number }
  | { type: "generic"; seconds: number } {
  const t = input.currentTime;
  const inside = Number.isFinite(t)
    ? earliestEnding(input.segments.filter((s) => t >= s.startSec && t < s.endSec))
    : null;
  if (inside) return { type: "segment", segment: inside, targetEndSec: inside.endSec };
  return { type: "generic", seconds: input.fallbackSeconds };
}
