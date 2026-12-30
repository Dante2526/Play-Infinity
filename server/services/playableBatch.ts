/**
 * Núcleo puro do POST /api/check-playable-batch unificado.
 *
 * Confirmação leve por qualquer servidor: índices locais (Vizer/Encontrei/
 * Saimo/AniDigital) + hints de presença já pagos (Byse/MixDrop/StreamTape/
 * Saimo/Vidara/Lulu/VIP/Watch/AniDigital via getPlaybackCataloguePresence,
 * que só lê caches/stores — sem rede). A única sonda de rede continua sendo
 * a que já existia (VIP/Watch), com teto por requisição, concorrência
 * limitada, dedupe inflight entre requisições e cache positivo/negativo.
 * Nunca baixa stream/mídia.
 *
 * Áudio honesto: 'dub' só com evidência dublado PT-BR, 'sub' só com
 * evidência legendado, null quando desconhecido — nunca inventado.
 *
 * Temporada nova: item de série pode trazer season/episode alvo (ex.: última
 * temporada no ar de série antiga); presença/índices/sonda avaliam AQUELE
 * episódio/temporada em vez do 1x1. Ausente ou 1x1 = comportamento legado.
 * Dedupe e chave de cache de sonda incluem o alvo (S/E distintos não se
 * envenenam: negativo do 1x1 não esconde a temporada nova e vice-versa).
 */

export type BatchAudio = "dub" | "sub" | null;
export type BatchType = "movie" | "tv";

export interface BatchItemInput {
  id: number;
  type?: BatchType;
  name?: string;
  /** Alvo de episódio (só TV; ausente = 1x1 legado). Já validado/clampado. */
  season?: number;
  episode?: number;
}

/** Tetos sãos de S/E (mesmos limites da rota /api/catalog-season). */
export const BATCH_MAX_SEASON = 999;
export const BATCH_MAX_EPISODE = 9999;

function sanitizeSeasonEpisodePart(value: unknown, max: number): number | undefined {
  let num: number;
  if (typeof value === "number") num = value;
  else if (typeof value === "string" && value.trim()) num = Number(value);
  else return undefined;
  if (!Number.isFinite(num)) return undefined;
  return Math.min(max, Math.max(1, Math.trunc(num)));
}

/**
 * Normaliza o alvo S/E opcional: inteiros (número ou string numérica),
 * truncados e clampados p/ [1, teto]; parte inválida/ausente vira 1.
 * Retorna undefined quando o alvo é o 1x1 (canônico = ausente, p/ dedupe e
 * cache não separarem quem pede 1x1 explícito de quem não pede nada).
 */
export function normalizeEpisodeTarget(
  season: unknown,
  episode: unknown,
): { season: number; episode: number } | undefined {
  const s = sanitizeSeasonEpisodePart(season, BATCH_MAX_SEASON) ?? 1;
  const e = sanitizeSeasonEpisodePart(episode, BATCH_MAX_EPISODE) ?? 1;
  return s === 1 && e === 1 ? undefined : { season: s, episode: e };
}

export interface BatchConfirmedItem {
  id: number;
  type: BatchType;
  audio: BatchAudio;
  servers: string[];
}

/** Servidores conhecidos do seletor (mesmas chaves dos hints de presença). */
export const BATCH_SERVER_KEYS = [
  "srv_byse", "srv_mixdrop", "srv_streamtape", "srv_saimo", "srv_saimo_hls",
  "srv_saimo_mp4", "srv_vidara", "srv_vip", "srv_watchplay",
  "srv_anidigital", "srv_meusanimes",
] as const;

const ENTRY_SERVER_MAP: Record<string, string> = {
  byse: "srv_byse",
  mixdrop: "srv_mixdrop",
  streamtape: "srv_streamtape",
};

/** audioPriority dos hints: 0 dublado, 1 desconhecido, 2 legendado. */
export function audioFromPriority(priority: number | undefined): BatchAudio {
  return priority === 0 ? "dub" : priority === 2 ? "sub" : null;
}

/** Rótulo de áudio do catálogo ("Dublado"/"Legendado"/...) -> dub/sub/null. */
export function audioFromLabel(label: unknown): BatchAudio {
  const text = String(label || "");
  if (/dublad/i.test(text)) return "dub"; // português/pt-br/nacional genérico não prova dublagem
  // Sub só com evidência explícita de legenda: "original"/"inglês"
  // descreve a faixa, não prova legenda PT — virar Legendado era selo inventado.
  if (/legendad|^leg$|^sub$/i.test(text.trim())) return "sub";
  return null;
}

/** Melhor áudio entre evidências: dub vence, sub só sem dub, senão null. */
export function bestAudio(evidences: BatchAudio[]): BatchAudio {
  if (evidences.includes("dub")) return "dub";
  if (evidences.includes("sub")) return "sub";
  return null;
}

export interface PresenceEvidence {
  servers: string[];
  audio: BatchAudio;
}

/** Extrai servidores listados + áudio dos hints de presença (sem rede). */
export function evidenceFromPresence(presence: Record<string, any> | null | undefined): PresenceEvidence {
  const servers: string[] = [];
  const audios: BatchAudio[] = [];
  for (const key of BATCH_SERVER_KEYS) {
    const hint = presence?.[key];
    if (hint?.listed) {
      servers.push(key);
      audios.push(audioFromPriority(hint.audioPriority));
    }
  }
  return { servers, audio: bestAudio(audios) };
}

/** Evidência de uma entrada de índice de catálogo (servers{byse,mixdrop,...}). */
export function evidenceFromCatalogEntry(entry: any): PresenceEvidence {
  const servers: string[] = [];
  const audios: BatchAudio[] = [];
  for (const [provider, serverKey] of Object.entries(ENTRY_SERVER_MAP)) {
    const fileId = entry?.servers?.[provider];
    if (typeof fileId === "string" && fileId.trim()) {
      servers.push(serverKey);
      audios.push(audioFromLabel(entry?.server_audio?.[provider] || entry?.audio));
    }
  }
  // Entrada sem servidor mapeado (ex.: só doodstream/placeholder descoberto
  // no sync) ainda confirma pelo índice, mas sem inventar servidor/áudio.
  return { servers, audio: bestAudio(audios) };
}

/** Evidência Saimo: listas dub/leg do store local. */
export function evidenceFromSaimoEntry(entry: any): PresenceEvidence & { listed: boolean } {
  const dub = Array.isArray(entry?.servers?.saimo_dub) ? entry.servers.saimo_dub.filter(Boolean) : [];
  const leg = Array.isArray(entry?.servers?.saimo_leg) ? entry.servers.saimo_leg.filter(Boolean) : [];
  const listed = dub.length > 0 || leg.length > 0;
  return {
    listed,
    servers: listed ? ["srv_saimo"] : [],
    audio: dub.length ? "dub" : leg.length ? "sub" : null,
  };
}

export function mergeEvidence(...parts: PresenceEvidence[]): PresenceEvidence {
  return {
    servers: [...new Set(parts.flatMap((p) => p.servers))],
    audio: bestAudio(parts.map((p) => p.audio)),
  };
}

/**
 * Normaliza/deduplica itens do request (tipo preservado; nome opcional).
 * Dedupe tipado inclui o alvo S/E: mesma série em temporadas distintas são
 * perguntas distintas; filme ignora S/E; sem tipo, o alvo vale p/ o lado TV.
 */
export function normalizeBatchItems(rawItems: unknown, rawIds: unknown, maxItems = 500): BatchItemInput[] {
  const items: BatchItemInput[] = [];
  const seen = new Set<string>();
  const push = (id: unknown, type: unknown, name: unknown, season?: unknown, episode?: unknown) => {
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return;
    const normalizedType: BatchType | undefined =
      type === "movie" ? "movie" : type === "tv" || type === "series" ? "tv" : undefined;
    const cleanName = typeof name === "string" && name.trim() ? name.trim().slice(0, 160) : undefined;
    const target = normalizedType === "movie" ? undefined : normalizeEpisodeTarget(season, episode);
    const key = `${normalizedType || "any"}:${numId}${target ? `:${target.season}:${target.episode}` : ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ id: numId, type: normalizedType, name: cleanName, ...(target ?? {}) });
  };
  if (Array.isArray(rawItems)) {
    for (const item of rawItems) {
      if (item && typeof item === "object") {
        push((item as any).id, (item as any).type, (item as any).name ?? (item as any).title,
          (item as any).season, (item as any).episode);
      } else push(item, undefined, undefined);
      if (items.length >= maxItems) return items;
    }
  }
  if (items.length === 0 && Array.isArray(rawIds)) {
    for (const id of rawIds) {
      push(id, undefined, undefined);
      if (items.length >= maxItems) break;
    }
  }
  return items;
}

// ---------------------------------------------------------------------------
// Cache de sonda (positivo/negativo) + dedupe inflight
// ---------------------------------------------------------------------------

export interface ProbeOutcome {
  playable: boolean;
  /** Sonda inconclusiva (403/timeout): não confirma nem cacheia ausência. */
  inconclusive?: boolean;
  type: BatchType;
  servers: string[];
  audio: BatchAudio;
}

export const PROBE_POSITIVE_TTL_MS = 30 * 60 * 1000;
export const PROBE_NEGATIVE_TTL_MS = 2 * 60 * 1000; // estreia: negativo longo escondia título que acabou de entrar
const PROBE_CACHE_CAP = 2000;

export function getProbeCacheKey(id: number, type?: string, season?: unknown, episode?: unknown): string {
  if (type === "movie") return `movie:${id}`;
  const base = type === "tv" || type === "series" ? "tv" : "any";
  // Alvo S/E entra na chave (validado/clampado; 1x1 = chave legada): sonda
  // negativa do 1x1 não pode esconder a temporada nova, nem o contrário.
  const target = normalizeEpisodeTarget(season, episode);
  return target ? `${base}:${id}:${target.season}:${target.episode}` : `${base}:${id}`;
}

export class PlayableProbeCache {
  private cache = new Map<string, { outcome: ProbeOutcome; expires: number }>();
  private inflight = new Map<string, Promise<ProbeOutcome>>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  get(key: string): ProbeOutcome | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.outcome;
  }

  set(key: string, outcome: ProbeOutcome): void {
    if (this.cache.size >= PROBE_CACHE_CAP && !this.cache.has(key)) {
      this.cache.delete(this.cache.keys().next().value!);
    }
    if (outcome.inconclusive && !outcome.playable) return; // 403/timeout não vira ausência cacheada
    const ttl = outcome.playable ? PROBE_POSITIVE_TTL_MS : PROBE_NEGATIVE_TTL_MS;
    this.cache.set(key, { outcome, expires: this.now() + ttl });
  }

  /** Dedupe inflight: chamadas concorrentes p/ mesma chave dividem a sonda. */
  async run(key: string, probe: () => Promise<ProbeOutcome>): Promise<ProbeOutcome> {
    const cached = this.get(key);
    if (cached) return cached;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const promise = probe()
      .then((outcome) => {
        this.set(key, outcome);
        return outcome;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }
}

/** Executa com concorrência limitada, preservando a ordem dos resultados. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index]);
      }
    }),
  );
  return results;
}
