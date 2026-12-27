/**
 * Cache de documento único do Firestore (system_settings/*).
 *
 * Motivação (2026-12-26): quota diária de leituras estourada
 * (RESOURCE_EXHAUSTED) e o Sentinela pausou sem conseguir ler
 * live_channels. Leituras repetidas do MESMO doc — rota pública a cada
 * 30s/worker, Sentinela 3x por bateria, HQ a cada 15s — somavam
 * milhares/dia sem o doc mudar. Este cache, por processo:
 *  - TTL configurável por doc (valor fresco sem nova leitura);
 *  - dedupe de leituras concorrentes (1 voo por doc);
 *  - stale-if-error: erro (incl. quota) devolve o último valor bom em
 *    vez de derrubar quem chama;
 *  - backoff após erro: durante a janela, NENHUMA nova tentativa de
 *    leitura (sem martelar quota estourada a cada request/bateria);
 *    sem valor bom, o erro cacheado é relançado sem ler de novo.
 * Escrita local conhecida pode atualizar/invalidar via prime/invalidate.
 */
import { getAdminDb } from "../firebaseAdmin";

export interface CachedDoc {
  exists: boolean;
  data: Record<string, any> | null;
  /** true quando servido de cache (fresco ou stale pós-erro). */
  fromCache: boolean;
  /** true quando o valor é o último bom após falha de leitura. */
  stale: boolean;
}

interface Entry {
  value: { exists: boolean; data: Record<string, any> | null } | null;
  at: number;
  error: any;
  errorAt: number;
  inflight: Promise<CachedDoc> | null;
}

export interface FirestoreDocCacheOptions {
  ttlMs: number;
  errorBackoffMs?: number;
  now?: () => number;
  /** Loader injetável (testes); default lê via Admin SDK. */
  load?: (docId: string) => Promise<{ exists: boolean; data: Record<string, any> | null }>;
}

const DEFAULT_ERROR_BACKOFF_MS = 5 * 60 * 1000;

export function createFirestoreDocCache(options: FirestoreDocCacheOptions) {
  const ttlMs = options.ttlMs;
  const errorBackoffMs = options.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();

  function entryFor(docId: string): Entry {
    let entry = entries.get(docId);
    if (!entry) {
      entry = { value: null, at: 0, error: null, errorAt: 0, inflight: null };
      entries.set(docId, entry);
    }
    return entry;
  }

  async function defaultLoad(docId: string) {
    const db = getAdminDb();
    if (!db) throw new Error("Firebase Admin não inicializado (db = null)");
    const snap = await Promise.race([
      db.collection("system_settings").doc(docId).get(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`timeout lendo system_settings/${docId}`)), 3000),
      ),
    ]);
    return {
      exists: Boolean(snap?.exists),
      data: snap?.exists ? snap.data() || {} : null,
    };
  }

  async function get(docId: string, opts: { force?: boolean } = {}): Promise<CachedDoc> {
    const entry = entryFor(docId);
    const t = now();
    if (!opts.force && entry.value && t - entry.at < ttlMs) {
      return { ...entry.value, fromCache: true, stale: false };
    }
    if (!opts.force && entry.error && t - entry.errorAt < errorBackoffMs) {
      if (entry.value) return { ...entry.value, fromCache: true, stale: true };
      throw entry.error;
    }
    if (entry.inflight) return entry.inflight;
    entry.inflight = (async () => {
      try {
        const loaded = await (options.load ? options.load(docId) : defaultLoad(docId));
        entry.value = loaded;
        entry.at = now();
        entry.error = null;
        entry.errorAt = 0;
        return { ...loaded, fromCache: false, stale: false };
      } catch (err) {
        entry.error = err;
        entry.errorAt = now();
        if (entry.value) return { ...entry.value, fromCache: true, stale: true };
        throw err;
      } finally {
        entry.inflight = null;
      }
    })();
    return entry.inflight;
  }

  /** Atualiza o cache com escrita local conhecida (sem nova leitura). */
  function prime(docId: string, data: Record<string, any> | null): void {
    const entry = entryFor(docId);
    entry.value = { exists: data !== null, data };
    entry.at = now();
    entry.error = null;
    entry.errorAt = 0;
  }

  /** Mescla campos no valor cacheado (escrita parcial local). */
  function primeMerge(docId: string, fields: Record<string, any>): void {
    const entry = entryFor(docId);
    if (!entry.value) return; // sem base conhecida, não inventa doc
    prime(docId, { ...(entry.value.data || {}), ...fields });
  }

  function invalidate(docId: string): void {
    const entry = entries.get(docId);
    if (!entry) return;
    entry.at = 0;
    entry.error = null;
    entry.errorAt = 0;
  }

  function peek(docId: string): CachedDoc | null {
    const entry = entries.get(docId);
    if (!entry?.value) return null;
    return { ...entry.value, fromCache: true, stale: now() - entry.at >= ttlMs };
  }

  return { get, prime, primeMerge, invalidate, peek };
}

/**
 * Cache compartilhado dos docs de configuração (live_channels etc.):
 * TTL 2 min — edição do admin/Byte vale em até 2 min nas rotas do
 * servidor (o cliente já recebe na hora pelo listener dele).
 */
export const systemSettingsCache = createFirestoreDocCache({ ttlMs: 2 * 60 * 1000 });

export async function readSystemSettingsDoc(
  docId: string,
  opts: { force?: boolean } = {},
): Promise<CachedDoc> {
  return systemSettingsCache.get(docId, opts);
}
