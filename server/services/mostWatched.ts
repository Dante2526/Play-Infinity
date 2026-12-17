
import fs from "fs";
import path from "path";
import {
  mostWatchedKey,
  rankMostWatched,
  trimMostWatchedItems,
  type MostWatchedCard,
} from "../../src/services/mostWatchedLogic";
// Fallback safe for cjs and esm
const _dirname = typeof __dirname !== 'undefined' ? __dirname : process.cwd();

interface WatchedItem {
  id: number | string;
  tmdbId?: number;
  imdbId?: string;
  title: string;
  type: "movie" | "series";
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  quality?: string;
  playerUrl?: string;
  views: number;
  lastWatched: string;
  byseFileId?: string;
}

// Seed histórico: título/arte canônicos + baseline de views INVENTADA
// da época em que a fileira era estática. Não é audiência: o ranking
// desconta essa baseline (rankMostWatched) e título do seed só entra
// com reprodução real acima dela.
const INITIAL_MOST_WATCHED: WatchedItem[] = [
  {
    id: 299534,
    tmdbId: 299534,
    title: "VINGADORES: ULTIMATO",
    type: "movie",
    imageUrl: "https://image.tmdb.org/t/p/w500/9fRX8UKlIW7Lb9GqNsJVakWWFCi.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/7RyHsO4yDXtBv1zUU3mTpHeQ0d5.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/movie/299534",
    views: 185,
    lastWatched: new Date().toISOString()
  },
  {
    id: 66732,
    tmdbId: 66732,
    imdbId: "tt4574334",
    title: "STRANGER THINGS",
    type: "series",
    imageUrl: "https://image.tmdb.org/t/p/w500/twfKp60THrcOIep9sjHODOOfO8d.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/56v2KjBlU4XaOv9rVYEQypROD7P.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/tvshow/66732/1/1",
    views: 172,
    lastWatched: new Date().toISOString()
  },
  {
    id: 533535,
    tmdbId: 533535,
    title: "DEADPOOL & WOLVERINE",
    type: "movie",
    imageUrl: "https://image.tmdb.org/t/p/w500/cJFqqiDYprqExaXatu4AaoMzDG2.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/yDHYTfA3R0jFYba16jBB1ef8oIt.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/movie/533535",
    views: 164,
    lastWatched: new Date().toISOString()
  },
  {
    id: 93405,
    tmdbId: 93405,
    title: "ROUND 6 (SQUID GAME)",
    type: "series",
    imageUrl: "https://image.tmdb.org/t/p/w500/6gcHdboppvplmBWxvROc96NJnmm.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/2meX1nMdScFOoV4370rqHWKmXhY.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/tvshow/93405/1/1",
    views: 153,
    lastWatched: new Date().toISOString()
  },
  {
    id: 969681,
    tmdbId: 969681,
    imdbId: "tt22084616",
    title: "HOMEM-ARANHA: UM NOVO DIA",
    type: "movie",
    imageUrl: "https://image.tmdb.org/t/p/w500/x0nvYzQpyJc5pdT9lMnkMuYAg0O.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/qeQJx07rK2xm8SD2sJxFKhE7gs0.jpg",
    quality: "CAM",
    playerUrl: "https://v1.watchplay.shop/movie/tt22084616",
    views: 147,
    lastWatched: new Date().toISOString()
  },
  {
    id: 119051,
    tmdbId: 119051,
    title: "WANDINHA",
    type: "series",
    imageUrl: "https://image.tmdb.org/t/p/w500/7rxiQrZjrer0RB9qNA8rHYFo53R.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/iHSwvRVsRyxpX7FE7GbviaDvgGZ.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/tvshow/119051/1/1",
    views: 138,
    lastWatched: new Date().toISOString()
  },
  {
    id: 157336,
    tmdbId: 157336,
    title: "INTERESTELAR",
    type: "movie",
    imageUrl: "https://image.tmdb.org/t/p/w500/6ricSDD83BClJsFdGB6x7cM0MFQ.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/5XNQBqnBwPA9yT0jZ0p3s8bbLh0.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/movie/157336",
    views: 129,
    lastWatched: new Date().toISOString()
  },
  {
    id: 100088,
    tmdbId: 100088,
    title: "THE LAST OF US",
    type: "series",
    imageUrl: "https://image.tmdb.org/t/p/w500/ieMLFFCwdep90d67kOT0oFtv2yX.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/lY2DhbA7Hy44fAKddr06UrXWWaQ.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/tvshow/100088/1/1",
    views: 118,
    lastWatched: new Date().toISOString()
  },
  {
    id: 1022789,
    tmdbId: 1022789,
    title: "DIVERTIDA MENTE 2",
    type: "movie",
    imageUrl: "https://image.tmdb.org/t/p/w500/lHKNS35r4RTa9GO72vdadMLxoiV.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/p5ozvmdgsmbWe0H8Xk7Rc8SCwAB.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/movie/1022789",
    views: 105,
    lastWatched: new Date().toISOString()
  },
  {
    id: 94997,
    tmdbId: 94997,
    title: "A CASA DO DRAGÃO",
    type: "series",
    imageUrl: "https://image.tmdb.org/t/p/w500/oKJDm4QCKbp6mR4FnxXrFlPJP8Y.jpg",
    backdropUrl: "https://image.tmdb.org/t/p/original/577eXC8wFQT0eUrJcgznSiFPRmk.jpg",
    quality: "HD",
    playerUrl: "https://v1.watchplay.shop/tvshow/94997/1/1",
    views: 95,
    lastWatched: new Date().toISOString()
  }
];

function getMostWatchedFilePath(): string {
  return path.join(process.cwd(), "data", "most-watched.json");
}

function loadMostWatchedFromDisk(): WatchedItem[] {
  // Sem arquivo = nenhuma reprodução registrada ainda. Não semear o
  // cache com o ranking inventado: a fileira some até haver audiência.
  try {
    const filePath = getMostWatchedFilePath();
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf-8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (err) {
    console.error("[MostWatched] Erro ao carregar arquivo na inicialização:", err);
  }
  return [];
}

// Cache em RAM carregado no boot. Produção é PM2 cluster com 2 workers:
// cada um tem a SUA cópia em memória e o arquivo em disco é o ponto de
// encontro. Sem mescla, o worker que salvava por último sobrescrevia os
// incrementos do outro (views perdidas, ranking diferente por worker).
const mostWatchedMemoryCache: WatchedItem[] = loadMostWatchedFromDisk();

/**
 * Views que este worker já sabe estarem no disco, por chave. O delta
 * local ainda não persistido é memory.views - baseline; a mescla soma
 * esse delta ao valor atual do disco em vez de sobrescrevê-lo.
 */
let mostWatchedBaselineViews = new Map<string, number>(
  mostWatchedMemoryCache.map((item) => [mostWatchedKey(item), Number(item.views) || 0]),
);
let mostWatchedDiskMtimeMs = 0;
let mostWatchedDiskSize = -1;
let mostWatchedDiskIno = -1;
let mostWatchedDiskCtimeMs = 0;
let saveDebounceTimer: NodeJS.Timeout | null = null;
let isSavingMostWatched = false;
let hasPendingMostWatchedSave = false;

export const MAX_MOST_WATCHED_ITEMS = 100;

/**
 * Mescla pura disco+memória entre workers.
 * views = disco + delta local não persistido (nunca max, que perderia
 * incremento, nem soma crua, que contaria a baseline duas vezes).
 * A baseline devolvida é o valor do disco: o delta continua pendente
 * até um save bem-sucedido adotar o valor mesclado como baseline.
 */
export function mergeMostWatchedItems(
  disk: WatchedItem[],
  memory: WatchedItem[],
  baselineViews: Map<string, number>,
): { items: WatchedItem[]; baselineViews: Map<string, number> } {
  // Duplicados da mesma chave dentro de um lado (arquivo legado) somam
  // as views em vez de o último sobrescrever e apagar a contagem.
  const collapse = (list: WatchedItem[]) => {
    const byKey = new Map<string, WatchedItem>();
    for (const item of list || []) {
      const key = item ? mostWatchedKey(item) : "";
      if (!key) continue;
      const prev = byKey.get(key);
      if (!prev) { byKey.set(key, item); continue; }
      const newer = String(item.lastWatched || "") >= String(prev.lastWatched || "") ? item : prev;
      const older = newer === item ? prev : item;
      const mergedDup: WatchedItem = { ...older, ...newer };
      for (const field of ["title", "imageUrl", "backdropUrl", "posterUrl", "playerUrl", "imdbId", "quality"] as const) {
        if (!mergedDup[field] && older[field]) (mergedDup as any)[field] = older[field];
      }
      mergedDup.views = (Number(prev.views) || 0) + (Number(item.views) || 0);
      mergedDup.lastWatched = [prev.lastWatched, item.lastWatched].filter(Boolean).sort().pop()
        || newer.lastWatched;
      byKey.set(key, mergedDup);
    }
    return byKey;
  };
  const diskByKey = collapse(disk);
  const memoryByKey = collapse(memory);

  const nextBaseline = new Map<string, number>();
  const items: WatchedItem[] = [];
  for (const key of new Set([...diskByKey.keys(), ...memoryByKey.keys()])) {
    const diskItem = diskByKey.get(key);
    const memoryItem = memoryByKey.get(key);
    const diskViews = Number(diskItem?.views) || 0;
    const memoryViews = Number(memoryItem?.views) || 0;
    const baseline = baselineViews.get(key) ?? (diskItem ? diskViews : 0);
    const localDelta = Math.max(0, memoryViews - baseline);
    // Metadados: vence quem foi assistido por último; campo vazio de um
    // lado é preenchido pelo outro (cura de arte/título não se perde).
    const newer = String(memoryItem?.lastWatched || "") >= String(diskItem?.lastWatched || "")
      ? memoryItem : diskItem;
    const older = newer === memoryItem ? diskItem : memoryItem;
    const merged: WatchedItem = { ...(older || {}), ...(newer || {}) } as WatchedItem;
    for (const field of ["title", "imageUrl", "backdropUrl", "posterUrl", "playerUrl", "imdbId", "quality"] as const) {
      if (!merged[field] && older?.[field]) (merged as any)[field] = older[field];
    }
    merged.views = diskViews + localDelta;
    merged.lastWatched = [diskItem?.lastWatched, memoryItem?.lastWatched]
      .filter(Boolean).sort().pop() || new Date().toISOString();
    items.push(merged);
    nextBaseline.set(key, diskViews);
  }

  // Teto sem congelar: quem tem delta local (acabou de ser assistido
  // neste worker) e o mais recente sobrevivem ao corte; sai o menor
  // views/mais antigo. Slice puro removia o título novo de 1 view.
  const protectedKeys = new Set(
    items
      .filter((item) => (Number(item.views) || 0) > (nextBaseline.get(mostWatchedKey(item)) ?? 0))
      .map((item) => mostWatchedKey(item)),
  );
  const kept = trimMostWatchedItems(items, MAX_MOST_WATCHED_ITEMS, protectedKeys);
  const keptKeys = new Set(kept.map((item) => mostWatchedKey(item)));
  for (const key of [...nextBaseline.keys()]) {
    if (!keptKeys.has(key)) nextBaseline.delete(key);
  }
  return { items: kept, baselineViews: nextBaseline };
}

function replaceMostWatchedCache(items: WatchedItem[]): void {
  // No lugar: referências já importadas (catalog/server) seguem válidas.
  mostWatchedMemoryCache.splice(0, mostWatchedMemoryCache.length, ...items);
}

function readMostWatchedDisk(): WatchedItem[] | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(getMostWatchedFilePath(), "utf-8"));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Adota o que o outro worker persistiu (sync por mtime+size). Chamado
 * antes de ler o ranking e antes de incrementar uma view.
 */
export function syncMostWatchedFromDisk(force = false): void {
  try {
    const stat = fs.statSync(getMostWatchedFilePath());
    // Fingerprint completo: mtime+size sozinhos perdiam update do outro
    // worker no mesmo ms com mesmo tamanho (views 100->101 não muda o
    // tamanho) e restore com mtime antigo. Rename atômico troca o ino;
    // escrita in-place troca o ctime. Só pula se TUDO é idêntico.
    if (!force && stat.mtimeMs === mostWatchedDiskMtimeMs && stat.size === mostWatchedDiskSize
      && stat.ino === mostWatchedDiskIno && stat.ctimeMs === mostWatchedDiskCtimeMs) return;
    const disk = readMostWatchedDisk();
    if (!disk) return;
    mostWatchedDiskMtimeMs = stat.mtimeMs;
    mostWatchedDiskSize = stat.size;
    mostWatchedDiskIno = stat.ino;
    mostWatchedDiskCtimeMs = stat.ctimeMs;
    const merged = mergeMostWatchedItems(disk, mostWatchedMemoryCache, mostWatchedBaselineViews);
    replaceMostWatchedCache(merged.items);
    mostWatchedBaselineViews = merged.baselineViews;
    // Delta local pendente precisa pousar no disco, senão o próximo
    // save do outro worker parte de um arquivo sem ele.
    const hasPendingDelta = merged.items.some(
      (item) => (Number(item.views) || 0) > (mostWatchedBaselineViews.get(mostWatchedKey(item)) ?? 0),
    );
    if (hasPendingDelta) scheduleAsyncSaveMostWatched();
  } catch {
    /* arquivo ausente: memória segue sendo a verdade local */
  }
}

// Executa gravação atômica com trava sequencial (mutex) para eliminar condições de corrida
async function executeAtomicSaveMostWatched(): Promise<void> {
  if (isSavingMostWatched) {
    hasPendingMostWatchedSave = true;
    return;
  }
  isSavingMostWatched = true;

  try {
    const dir = path.join(process.cwd(), "data");
    await fs.promises.mkdir(dir, { recursive: true });
    const filePath = getMostWatchedFilePath();
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;

    // Mescla com o disco atual antes de escrever: sobrescrever com a
    // cópia local apagaria os incrementos do outro worker.
    const disk = readMostWatchedDisk() || [];
    const merged = mergeMostWatchedItems(disk, mostWatchedMemoryCache, mostWatchedBaselineViews);
    replaceMostWatchedCache(merged.items);

    const payload = JSON.stringify(merged.items, null, 2);

    // 1. Grava primeiro no arquivo temporário
    await fs.promises.writeFile(tempPath, payload, "utf-8");

    // 2. Substitui o arquivo de destino de forma atômica
    try {
      await fs.promises.rename(tempPath, filePath);
    } catch {
      // Fallback para plataformas em que rename sobre arquivo existente requer cópia explícita
      await fs.promises.copyFile(tempPath, filePath);
      await fs.promises.unlink(tempPath).catch(() => {});
    }
    // Só depois de pousar no disco o delta deixa de estar pendente.
    mostWatchedBaselineViews = new Map(
      merged.items.map((item) => [mostWatchedKey(item), Number(item.views) || 0]),
    );
    try {
      const stat = fs.statSync(filePath);
      mostWatchedDiskMtimeMs = stat.mtimeMs;
      mostWatchedDiskSize = stat.size;
      mostWatchedDiskIno = stat.ino;
      mostWatchedDiskCtimeMs = stat.ctimeMs;
    } catch { /* próximo sync relê */ }
  } catch (err) {
    console.error("[MostWatched] Falha na persistência atômica da audiência:", err);
  } finally {
    isSavingMostWatched = false;
    // Se novas atualizações chegaram enquanto gravava no disco, processa a fila em sequência
    if (hasPendingMostWatchedSave) {
      hasPendingMostWatchedSave = false;
      executeAtomicSaveMostWatched();
    }
  }
}

// Escrita assíncrona com Debounce de 1.5s
function scheduleAsyncSaveMostWatched(): void {
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    executeAtomicSaveMostWatched();
  }, 1500);
}


const MOST_WATCHED_SEED_BY_KEY = new Map(
  INITIAL_MOST_WATCHED.map((item) => [mostWatchedKey(item), item]),
);

export type { WatchedItem };
export { INITIAL_MOST_WATCHED, mostWatchedMemoryCache, scheduleAsyncSaveMostWatched };

/**
 * Ranking verdadeiro: só reprodução real (baseline do seed descontada),
 * título de filme/série sem sufixo de episódio, arte real do título,
 * sem duplicados. Usado pela home e pelo pré-aquecimento BYSE.
 */
export function getMostWatched(limit = 50): MostWatchedCard[] {
  syncMostWatchedFromDisk();
  return rankMostWatched(mostWatchedMemoryCache, {
    seedByKey: MOST_WATCHED_SEED_BY_KEY,
    limit,
  });
}
