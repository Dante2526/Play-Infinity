import fs from "node:fs";
import path from "node:path";

/**
 * Episódios recebidos pelo webhook /api/novo-episodio.
 *
 * Produção é VPS Oracle com PM2 cluster de 2 workers: um array só em
 * memória fazia o episódio existir num worker e sumir no outro (webhook
 * cai num, a leitura cai no outro) e evaporar a cada restart/deploy.
 * O estado vive em data/custom-streams.json (data/ é symlink
 * compartilhado entre releases — scripts/deploy-release.sh), com sync
 * por mtime+size antes de ler/escrever e escrita atômica tmp+rename,
 * mesmo padrão de sharedFileCache/byse.
 *
 * Limite e deduplicação: teto de MAX_CUSTOM_STREAMS (mais recentes
 * primeiro) e upsert por chave de dedup — reenvio do mesmo episódio
 * atualiza a entrada em vez de duplicar.
 */

export interface CustomStreamItem {
  id: string;
  title: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
  playerUrl: string;
  imageUrl?: string;
  createdAt: string;
}

export const MAX_CUSTOM_STREAMS = 200;

function normalizeTitle(title: string): string {
  return String(title || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function normalizePlayerUrl(playerUrl: string): string {
  const raw = String(playerUrl || "").trim();
  try {
    const url = new URL(raw);
    url.hash = "";
    return url.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return raw.replace(/\/$/, "").toLowerCase();
  }
}

/**
 * Identidade do item pra deduplicação: episódio de série é
 * título+temporada+episódio (URL nova do mesmo episódio atualiza a
 * entrada); sem temporada/episódio, a URL do player identifica.
 */
export function customStreamDedupeKey(item: Pick<CustomStreamItem, "title" | "type" | "season" | "episode" | "playerUrl">): string {
  if (item.type === "series" && Number.isFinite(item.season) && Number.isFinite(item.episode)) {
    return `series|${normalizeTitle(item.title)}|${item.season}|${item.episode}`;
  }
  return `${item.type}|${normalizePlayerUrl(item.playerUrl)}`;
}

function byNewestFirst(a: CustomStreamItem, b: CustomStreamItem): number {
  return String(b.createdAt || "").localeCompare(String(a.createdAt || ""));
}

/** Upsert puro: devolve lista nova (mais recentes primeiro, com teto). */
export function upsertCustomStream(
  list: CustomStreamItem[],
  item: CustomStreamItem,
  max: number = MAX_CUSTOM_STREAMS,
): { list: CustomStreamItem[]; inserted: boolean; item: CustomStreamItem } {
  const key = customStreamDedupeKey(item);
  const existing = list.find((entry) => customStreamDedupeKey(entry) === key);
  // Reenvio preserva o id original (identidade estável pro cliente) e
  // atualiza URL/arte/data.
  const stored: CustomStreamItem = existing ? { ...item, id: existing.id } : item;
  const next = [stored, ...list.filter((entry) => customStreamDedupeKey(entry) !== key)]
    .sort(byNewestFirst)
    .slice(0, Math.max(1, max));
  return { list: next, inserted: !existing, item: stored };
}

/** Mescla disco+memória por chave de dedup; vence o createdAt mais novo. */
export function mergeCustomStreams(
  disk: CustomStreamItem[],
  memory: CustomStreamItem[],
  max: number = MAX_CUSTOM_STREAMS,
): CustomStreamItem[] {
  const byKey = new Map<string, CustomStreamItem>();
  for (const item of [...disk, ...memory]) {
    if (!item || typeof item !== "object" || !item.title || !item.playerUrl) continue;
    const key = customStreamDedupeKey(item);
    const current = byKey.get(key);
    if (!current || byNewestFirst(item, current) < 0) byKey.set(key, item);
  }
  return [...byKey.values()].sort(byNewestFirst).slice(0, Math.max(1, max));
}

export interface CustomStreamStore {
  list(): CustomStreamItem[];
  add(item: CustomStreamItem): { inserted: boolean; item: CustomStreamItem; total: number };
}

export function createCustomStreamStore(options: {
  filePath?: string;
  enabled?: boolean;
  max?: number;
} = {}): CustomStreamStore {
  const file = options.filePath || path.join(process.cwd(), "data", "custom-streams.json");
  const max = options.max ?? MAX_CUSTOM_STREAMS;
  const enabled = options.enabled ?? !(
    (process.env.NODE_ENV === "test" || process.argv.some((a) => a.includes("test"))) &&
    !process.env.TEST_SHARED_CACHE
  );
  let items: CustomStreamItem[] = [];
  let lastMtimeMs = 0;
  let lastSize = -1;

  function readDisk(): CustomStreamItem[] | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  function sync(force = false): void {
    if (!enabled) return;
    try {
      const stat = fs.statSync(file);
      if (!force && stat.mtimeMs === lastMtimeMs && stat.size === lastSize) return; // !==: mtime menor (restore/skew) mesmo tamanho é versão nova
      const disk = readDisk();
      if (!disk) return;
      lastMtimeMs = stat.mtimeMs;
      lastSize = stat.size;
      items = mergeCustomStreams(disk, items, max);
    } catch {
      /* arquivo ausente: memória segue sendo a verdade local */
    }
  }

  function persist(): void {
    if (!enabled) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmpFile = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify(items, null, 2), "utf8");
      fs.renameSync(tmpFile, file);
      const stat = fs.statSync(file);
      lastMtimeMs = stat.mtimeMs;
      lastSize = stat.size;
    } catch (err) {
      console.error("[CustomStreams] Falha ao persistir episódios do webhook:", err);
    }
  }

  sync(true);

  return {
    list() {
      sync();
      return [...items];
    },
    add(item) {
      // Relê o que o outro worker gravou antes de escrever, pra não
      // apagar o episódio dele com a nossa cópia velha.
      sync(true);
      const result = upsertCustomStream(items, item, max);
      items = result.list;
      persist();
      return { inserted: result.inserted, item: result.item, total: items.length };
    },
  };
}

export const customStreamStore = createCustomStreamStore();
