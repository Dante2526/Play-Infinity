import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Cache compartilhado entre workers PM2 via arquivo JSON atômico — mesmo
 * padrão do cache Byse (server/services/byse/core.ts): sync por mtime+size
 * antes de ler, escrita em tmp por pid + renameSync.
 *
 * Diferenças necessárias pros resolvers MixDrop/StreamTape/recentes e pro
 * pin MP4 do Saimo:
 * - Cada entrada carrega `at` (escrita) e `exp` (expiração absoluta); na
 *   mescla entre workers vence a escrita mais nova por chave.
 * - `delete()` grava um tombstone (`del`) em vez de só remover: sem isso, o
 *   outro worker re-publicaria a entrada morta (token invalidado) no
 *   próximo persist dele. Tombstones são expurgados após `tombstoneTtlMs`
 *   (padrão 10min; presença registrada usa TTL maior que o da entrada,
 *   pra worker atrasado não ressuscitar evidência apagada).
 * - Persist mescla o arquivo atual antes de escrever, pra um worker não
 *   apagar o que o outro acabou de gravar (last-writer-wins por chave,
 *   não pelo arquivo inteiro).
 * - Arquivo sempre 0600: alguns caches guardam URL assinada como chave
 *   (identity-by-url) — nunca legível por outro usuário da VPS, e os
 *   arquivos ficam fora do git (.gitignore data/*-cache.json e identity).
 * - Sync de leitura é throttled (`syncThrottleMs`, padrão 250ms): get()
 *   em caminho quente (hints/candidates leem dezenas de chaves) não faz
 *   statSync por chave. `sync(true)` e o persist sempre furam o throttle;
 *   a visibilidade cross-worker atrasa no máximo o throttle.
 *
 * Em teste (NODE_ENV=test ou argv com "test", sem TEST_SHARED_CACHE) o
 * arquivo é desligado e vira um Map em memória — mesmo guard do Byse.
 * Testes do próprio compartilhamento passam `filePath` + `enabled: true`.
 *
 * Nunca compartilhar segredo aqui: nada de HTML upstream, cookie/sessão,
 * inflight (Promise) nem ticket assinado — só evidência achatada e
 * validável na leitura (fileId/áudio, presença, booleano de check).
 */

interface SharedEntry<T> {
  v?: T;
  at: number;
  exp: number;
  del?: number;
}

export interface SharedFileCacheOptions<T> {
  /** Nome do arquivo em data/ (ex.: "mixdrop-resolve-cache.json"). */
  name: string;
  /** Caminho explícito (testes); padrão data/<name> no cwd. */
  filePath?: string;
  /** Força liga/desliga o arquivo; padrão: ligado fora de teste. */
  enabled?: boolean;
  maxEntries?: number;
  /** TTL padrão da entrada quando set() não informa expiresAt. */
  defaultTtlMs?: number;
  /** Quanto um tombstone de delete() vive (padrão 10min). */
  tombstoneTtlMs?: number;
  /** Intervalo mínimo entre syncs de leitura (padrão 250ms; 0 desliga). */
  syncThrottleMs?: number;
  /** Valida o valor vindo do disco antes de aceitar (forma esperada). */
  validate?: (value: unknown) => value is T;
  now?: () => number;
}

const DEFAULT_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SYNC_THROTTLE_MS = 250;

function isTestEnv(): boolean {
  return (
    (process.env.NODE_ENV === "test" || process.argv.some((a) => a.includes("test"))) &&
    !process.env.TEST_SHARED_CACHE
  );
}

export interface SharedFileCache<T> {
  get(key: string): T | undefined;
  set(key: string, value: T, expiresAt?: number): void;
  delete(key: string): boolean;
  clear(): void;
  readonly size: number;
  keys(): IterableIterator<string>;
  /** Força reler o arquivo (boot / antes de decisão cara). */
  sync(force?: boolean): void;
}

export function createSharedFileCache<T>(options: SharedFileCacheOptions<T>): SharedFileCache<T> {
  const now = options.now || Date.now;
  const enabled = options.enabled ?? !isTestEnv();
  const file = options.filePath || path.join(process.cwd(), "data", options.name);
  const maxEntries = options.maxEntries ?? 1000;
  const tombstoneTtlMs =
    options.tombstoneTtlMs !== undefined && Number.isFinite(options.tombstoneTtlMs) && options.tombstoneTtlMs >= 0
      ? options.tombstoneTtlMs
      : DEFAULT_TOMBSTONE_TTL_MS;
  const syncThrottleMs =
    options.syncThrottleMs !== undefined && Number.isFinite(options.syncThrottleMs) && options.syncThrottleMs >= 0
      ? options.syncThrottleMs
      : DEFAULT_SYNC_THROTTLE_MS;
  const entries = new Map<string, SharedEntry<T>>();
  let lastMtimeMs = 0;
  let lastSize = -1;
  let lastSyncAt = Number.NEGATIVE_INFINITY;

  function prune(): void {
    const t = now();
    for (const [key, entry] of entries) {
      if (entry.del !== undefined) {
        if (t - entry.del >= tombstoneTtlMs) entries.delete(key);
      } else if (entry.exp <= t) {
        entries.delete(key);
      }
    }
    if (entries.size > maxEntries) {
      // Expurga os mais antigos primeiro (tombstones e expirados já saíram).
      const sorted = [...entries].sort((a, b) => a[1].at - b[1].at);
      for (const [key] of sorted.slice(0, entries.size - maxEntries)) entries.delete(key);
    }
  }

  function merge(raw: unknown): void {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const t = now();
    for (const [key, value] of Object.entries(raw as Record<string, SharedEntry<T>>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const incoming = value as SharedEntry<T>;
      // Validação de leitura: timestamps finitos e forma esperada do valor.
      // Entrada corrompida/adulterada no disco nunca vira evidência.
      if (!Number.isFinite(incoming.at) || !Number.isFinite(incoming.exp)) continue;
      if (incoming.del !== undefined) {
        if (!Number.isFinite(incoming.del) || t - incoming.del >= tombstoneTtlMs) continue;
      } else {
        if (incoming.exp <= t) continue;
        if (options.validate && !options.validate(incoming.v)) continue;
      }
      const existing = entries.get(key);
      // Vence a escrita mais nova; empate fica com quem já está em memória.
      // Empate de ms: tombstone vence (delete no mesmo ms do set propaga).
      if (!existing || incoming.at > existing.at || (incoming.at === existing.at && incoming.del !== undefined)) entries.set(key, incoming);
    }
    // Import não fura o teto: arquivo grande/adulterado não deixa a
    // memória acima de maxEntries até o próximo persist.
    prune();
  }

  function sync(force = false): void {
    if (!enabled) return;
    const t = now();
    if (!force && syncThrottleMs > 0 && t - lastSyncAt < syncThrottleMs) return;
    lastSyncAt = t;
    try {
      const stat = fs.statSync(file);
      // !== (não <=): arquivo substituído com mtime MENOR (restore,
      // skew de relógio entre workers) e mesmo tamanho é versão nova —
      // <= pulava pra sempre e o worker nunca via a escrita alheia.
      if (!force && stat.mtimeMs === lastMtimeMs && stat.size === lastSize) return;
      // mtime/size só assentam DEPOIS do parse: arquivo parcial em
      // escrita concorrente marcava a versão como vista e ela nunca
      // era relida (sync seguinte pulava pelo mtime igual).
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      merge(parsed);
      lastMtimeMs = stat.mtimeMs;
      lastSize = stat.size;
    } catch {
      /* arquivo ausente ou leitura concorrente: mantém memória */
    }
  }

  function persist(): void {
    if (!enabled) return;
    try {
      // Mescla o que o outro worker gravou antes de sobrescrever o arquivo.
      sync(true);
      prune();
      const serializable: Record<string, SharedEntry<T>> = {};
      for (const [key, entry] of entries) serializable[key] = entry;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmpFile = `${file}.${process.pid}.tmp`;
      // 0600 sempre: tmp pré-existente com modo largo é apertado antes do
      // rename (o mode do writeFileSync só vale na criação).
      fs.writeFileSync(tmpFile, JSON.stringify(serializable), { mode: 0o600 });
      fs.chmodSync(tmpFile, 0o600);
      fs.renameSync(tmpFile, file);
      const stat = fs.statSync(file);
      lastMtimeMs = stat.mtimeMs;
      lastSize = stat.size;
      lastSyncAt = now();
    } catch {
      /* IO transitório: memória continua válida neste worker */
    }
  }

  return {
    get(key) {
      sync();
      const entry = entries.get(key);
      if (!entry || entry.del !== undefined) return undefined;
      if (entry.exp <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.v;
    },
    set(key, value, expiresAt) {
      const t = now();
      entries.set(key, {
        v: value,
        at: t,
        exp: expiresAt ?? t + (options.defaultTtlMs ?? 60 * 60 * 1000),
      });
      persist();
    },
    delete(key) {
      sync();
      const existing = entries.get(key);
      const existed = existing !== undefined && existing.del === undefined;
      // Dedup de escrita: tombstone fresco já propagado não regrava o
      // arquivo a cada probe indisponível repetido.
      if (existing?.del !== undefined && now() - existing.del < tombstoneTtlMs) return false;
      const t = now();
      entries.set(key, { at: t, exp: t, del: t });
      persist();
      return existed;
    },
    clear() {
      // Limpeza local (testes/force): tombstone de tudo que este worker
      // conhece, pra não ressuscitar do arquivo no próximo sync.
      sync(true);
      const t = now();
      for (const key of [...entries.keys()]) entries.set(key, { at: t, exp: t, del: t });
      persist();
    },
    get size() {
      sync();
      prune();
      let count = 0;
      for (const entry of entries.values()) if (entry.del === undefined) count++;
      return count;
    },
    keys() {
      sync();
      prune();
      const live: string[] = [];
      for (const [key, entry] of entries) if (entry.del === undefined) live.push(key);
      return live[Symbol.iterator]();
    },
    sync,
  };
}
