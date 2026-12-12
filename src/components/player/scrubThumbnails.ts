// Prévia REAL do scrub (frame daquele bucket) — lado pai, lógica pura.
//
// O frame vem do wrapper same-origin (server/services/scrubCaptureScript.ts):
// o iframe captura num <video> oculto a partir da fonte que ele mesmo
// expõe e devolve só um dataURL JPEG pequeno. Aqui ficam bucket,
// validação da resposta e a decisão de pedir (rede econômica).
// Sem frame real do bucket exato, o chamador mantém o still TMDB do
// episódio rotulado como ilustrativo — nunca fingir frame.

export const SCRUB_BUCKET_SECONDS = 10;
export const SCRUB_REQUEST_TYPE = "REQUEST_SCRUB_THUMBNAIL";
export const SCRUB_RESPONSE_TYPE = "SCRUB_THUMBNAIL";
/** Dwell antes de pedir: arrastar rápido não vira rajada de capturas. */
export const SCRUB_DWELL_MS = 250;
/** Espelha o teto do iframe; resposta maior é descartada. */
export const SCRUB_MAX_DATA_URL_LENGTH = 180000;
/** Falha (tainted/erro/timeout do iframe) só retenta depois disso. */
export const SCRUB_FAILURE_RETRY_MS = 60000;

const DATA_URL_PREFIX = "data:image/jpeg;base64,";
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Bucket de 10s do tempo apontado; null p/ tempo inválido. */
export function scrubBucketForTime(time: number | null | undefined): number | null {
  if (typeof time !== "number" || !Number.isFinite(time) || time < 0) return null;
  return Math.floor(time / SCRUB_BUCKET_SECONDS);
}

/** Centro do bucket (ponto de extração pedido ao iframe). */
export function scrubBucketCenterTime(bucket: number): number {
  return bucket * SCRUB_BUCKET_SECONDS + SCRUB_BUCKET_SECONDS / 2;
}

export function isValidScrubDataUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length <= DATA_URL_PREFIX.length + 100) return false;
  if (value.length > SCRUB_MAX_DATA_URL_LENGTH) return false;
  if (!value.startsWith(DATA_URL_PREFIX)) return false;
  return BASE64_RE.test(value.slice(DATA_URL_PREFIX.length));
}

export interface ScrubThumbnailResponse {
  bucket: number;
  requestId: string;
  ok: boolean;
  dataUrl?: string;
}

/**
 * Valida a resposta do iframe contra os pedidos emitidos
 * (requestId -> bucket). RequestId desconhecido, bucket divergente ou
 * dataUrl inválido => null (ignora; não marca falha nem cacheia).
 * ok=false válido volta sem dataUrl p/ o chamador registrar a falha.
 */
export function validateScrubThumbnailResponse(
  data: unknown,
  issued: ReadonlyMap<string, number>,
): ScrubThumbnailResponse | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as Record<string, unknown>;
  if (raw.type !== SCRUB_RESPONSE_TYPE) return null;
  if (typeof raw.requestId !== "string" || !raw.requestId) return null;
  const expectedBucket = issued.get(raw.requestId);
  if (expectedBucket === undefined) return null;
  if (raw.bucket !== expectedBucket) return null;
  if (raw.ok === true) {
    if (!isValidScrubDataUrl(raw.dataUrl)) return null;
    return { bucket: expectedBucket, requestId: raw.requestId, ok: true, dataUrl: raw.dataUrl };
  }
  if (raw.ok === false) {
    return { bucket: expectedBucket, requestId: raw.requestId, ok: false };
  }
  return null;
}

/**
 * Economia de rede: não pede frame real com saveData ou conexão
 * 2G/slow-2g detectável (navigator.connection). Sem a API, pede.
 */
export function shouldRequestScrubThumbnail(connection?: {
  saveData?: boolean;
  effectiveType?: string;
} | null): boolean {
  if (!connection) return true;
  if (connection.saveData) return false;
  const type = String(connection.effectiveType || "").toLowerCase();
  if (type === "slow-2g" || type === "2g") return false;
  return true;
}

/**
 * Prioridade da prévia: frame real do bucket exato vence e não é
 * ilustrativo; sem ele, still TMDB ilustrativo; sem nenhum, só tempo.
 */
export function resolveScrubPreview(
  realDataUrl: string | null | undefined,
  illustrativeUrl: string | null | undefined,
): { url: string | null; isIllustrative: boolean } {
  if (realDataUrl) return { url: realDataUrl, isIllustrative: false };
  if (illustrativeUrl) return { url: illustrativeUrl, isIllustrative: true };
  return { url: null, isIllustrative: true };
}
