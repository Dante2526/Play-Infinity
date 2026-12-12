import { getMostWatched, type WatchedItem } from "../mostWatched";
import { getByseSources } from "../catalogueSources";
import { isBysePrimaryInstance, prewarmByseStreams } from "./core";

/**
 * Prewarm server-side dos mais assistidos (item 1 das melhorias BYSE).
 *
 * O loop antigo em server.ts coletava `item.byseFileId`, mas ninguém popula
 * esse campo (o registro de views em catalog.ts não o preenche), então o
 * prewarm nunca rodava. Aqui os fileIds são resolvidos de verdade via
 * getByseSources a partir do shape real do mostWatched (tmdbId/title/type,
 * sem season/episode):
 *  - filme: lookup direto pelo tmdbId;
 *  - série: sem episódio registrado, aquece S1E1 (porta de entrada do
 *    título; episódios seguintes dependem do prewarm do cliente/sessão).
 * Só a primeira fonte (getByseSources já ordena Dublado PT-BR primeiro) é
 * aquecida, para não multiplicar PoW por título.
 *
 * Cluster PM2: só a instância primária roda (padrão do adminSentinel); a
 * secundária recebe os tokens pelo cache compartilhado. Limites do
 * prewarmByseStreams preservados (máx. 3 concorrentes, pula cache >30min).
 */

export const BYSE_PREWARM_INTERVAL_MS = 10 * 60 * 1000;
export const BYSE_PREWARM_INITIAL_DELAY_MS = 60 * 1000;
export const BYSE_PREWARM_TOP_LIMIT = 50;
const BYSE_PREWARM_LOOKUP_CONCURRENCY = 3;
// fileId de catálogo é estável: cache longo evita martelar encontrei/vizer
// a cada ciclo (lookup sem hit no índice cai pra descoberta live).
const LOOKUP_HIT_TTL_MS = 6 * 60 * 60 * 1000;
const LOOKUP_MISS_TTL_MS = 60 * 60 * 1000;
const FILE_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;

export type BysePrewarmLookup = (
  id: number,
  season?: number,
  episode?: number,
  name?: string,
) => Promise<Array<{ fileId: string; audio?: string }>>;

export interface BysePrewarmDeps {
  items: () => WatchedItem[];
  lookup: BysePrewarmLookup;
  prewarm: (fileIds: string[]) => Promise<void>;
  now?: () => number;
}

const defaultDeps: BysePrewarmDeps = {
  items: () => getMostWatched(BYSE_PREWARM_TOP_LIMIT),
  lookup: (id, season, episode, name) => getByseSources(id, season, episode, name),
  prewarm: (fileIds) => prewarmByseStreams(fileIds),
};

const lookupCache = new Map<string, { fileId: string | null; expiresAt: number }>();
const lookupInflight = new Map<string, Promise<string | null>>();

export function clearBysePrewarmLookupCache(): void {
  lookupCache.clear();
}

async function resolveItemFileId(
  item: WatchedItem,
  lookup: BysePrewarmLookup,
  now: () => number,
): Promise<string | null> {
  // Compatibilidade: se um dia o registro de views popular byseFileId, usa direto.
  if (item.byseFileId && FILE_ID_RE.test(item.byseFileId)) return item.byseFileId;

  const tmdbId = Number(item.tmdbId ?? item.id);
  if (!Number.isInteger(tmdbId) || tmdbId < 1) return null;
  const season = item.type === "series" ? 1 : undefined;
  const episode = item.type === "series" ? 1 : undefined;

  const key = `${item.type}:${tmdbId}:${season ?? 0}:${episode ?? 0}`;
  const cached = lookupCache.get(key);
  if (cached && cached.expiresAt > now()) return cached.fileId;
  // Mesmo título repetido no top: um lookup só, compartilhado.
  const inflight = lookupInflight.get(key);
  if (inflight) return inflight;

  const pending = (async (): Promise<string | null> => {
    let sources: Array<{ fileId: string; audio?: string }>;
    try {
      sources = await lookup(tmdbId, season, episode, item.title);
    } catch {
      // Falha de lookup não vira cache negativo: tenta de novo no próximo ciclo.
      return null;
    }
    const fileId = sources.map((s) => s?.fileId).find((id) => typeof id === "string" && FILE_ID_RE.test(id)) ?? null;
    if (lookupCache.size >= 500) lookupCache.delete(lookupCache.keys().next().value!);
    lookupCache.set(key, { fileId, expiresAt: now() + (fileId ? LOOKUP_HIT_TTL_MS : LOOKUP_MISS_TTL_MS) });
    return fileId;
  })().finally(() => lookupInflight.delete(key));
  lookupInflight.set(key, pending);
  return pending;
}

/**
 * Resolve os fileIds dos itens (ordem de audiência preservada, dedup,
 * lookup com concorrência limitada).
 */
export async function collectBysePrewarmFileIds(
  items: WatchedItem[],
  lookup: BysePrewarmLookup,
  now: () => number = Date.now,
): Promise<string[]> {
  const resolved: Array<string | null> = new Array(items.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      resolved[index] = await resolveItemFileId(items[index], lookup, now);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BYSE_PREWARM_LOOKUP_CONCURRENCY, items.length) }, worker),
  );
  const seen = new Set<string>();
  const fileIds: string[] = [];
  for (const fileId of resolved) {
    if (fileId && !seen.has(fileId)) {
      seen.add(fileId);
      fileIds.push(fileId);
    }
  }
  return fileIds;
}

/** Um ciclo de prewarm: resolve fileIds do top e aquece os que faltam. */
export async function runByseTopWatchedPrewarmOnce(
  deps: BysePrewarmDeps = defaultDeps,
): Promise<{ items: number; fileIds: string[] }> {
  const items = deps.items().slice(0, BYSE_PREWARM_TOP_LIMIT);
  const fileIds = await collectBysePrewarmFileIds(items, deps.lookup, deps.now ?? Date.now);
  if (fileIds.length) await deps.prewarm(fileIds);
  return { items: items.length, fileIds };
}

let started = false;
let cycleRunning = false;

/**
 * Agenda o prewarm (primeiro ciclo ~60s após o boot, depois a cada 10min).
 * Só a instância primária do cluster agenda; fora do PM2 roda normal.
 * Retorna true se agendou.
 */
export function startByseTopWatchedPrewarm(
  deps: BysePrewarmDeps = defaultDeps,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (started) return false;
  if (!isBysePrimaryInstance(env)) {
    console.log(`[BysePrewarm] Instância de cluster secundária (#${env.NODE_APP_INSTANCE}). Prewarm em segundo plano desativado.`);
    return false;
  }
  started = true;
  const cycle = async () => {
    if (cycleRunning) return; // ciclo anterior ainda resolvendo: não empilha
    cycleRunning = true;
    try {
      await runByseTopWatchedPrewarmOnce(deps);
    } catch {
      /* prewarm é best-effort: falha nunca derruba o servidor */
    } finally {
      cycleRunning = false;
    }
  };
  setTimeout(() => void cycle(), BYSE_PREWARM_INITIAL_DELAY_MS).unref?.();
  setInterval(() => void cycle(), BYSE_PREWARM_INTERVAL_MS).unref?.();
  return true;
}
