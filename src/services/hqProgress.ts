export interface HqProgressEntry {
  seriesId: string;
  seriesName: string;
  coverUrl?: string;
  chapterId: string;
  chapterName: string;
  chapterNumber?: string | number;
  page: number;
  pageCount: number;
  updatedAt: number;
  completed: boolean;
}

export type HqProgressStore = Record<string, HqProgressEntry>;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function scopePart(value: string | null | undefined, fallback: string): string {
  const clean = String(value || "").trim();
  return encodeURIComponent(clean || fallback);
}

/** Progresso de HQ nunca mistura contas nem perfis no mesmo aparelho. */
export function hqProgressStorageKey(
  uid: string | null | undefined,
  profileId: string | null | undefined,
): string {
  return `pi:hq-progress:v1:${scopePart(uid, "anon")}:${scopePart(profileId, "default")}`;
}

function normalizeEntry(raw: unknown): HqProgressEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<HqProgressEntry>;
  const seriesId = String(value.seriesId || "").trim();
  const chapterId = String(value.chapterId || "").trim();
  if (!seriesId || !chapterId) return null;
  const pageCount = Math.max(0, Math.floor(Number(value.pageCount) || 0));
  const page = Math.min(
    Math.max(0, Math.floor(Number(value.page) || 0)),
    Math.max(0, pageCount - 1),
  );
  return {
    seriesId,
    seriesName: String(value.seriesName || "Quadrinho"),
    coverUrl: typeof value.coverUrl === "string" && value.coverUrl ? value.coverUrl : undefined,
    chapterId,
    chapterName: String(value.chapterName || "Capítulo"),
    chapterNumber: value.chapterNumber,
    page,
    pageCount,
    updatedAt: Number(value.updatedAt) || 0,
    completed: value.completed === true || (pageCount > 0 && page >= pageCount - 1),
  };
}

export function readHqProgress(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
): HqProgressStore {
  try {
    const parsed = JSON.parse(storage.getItem(hqProgressStorageKey(uid, profileId)) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const store: HqProgressStore = {};
    for (const raw of Object.values(parsed)) {
      const entry = normalizeEntry(raw);
      if (entry) store[entry.seriesId] = entry;
    }
    return store;
  } catch {
    return {};
  }
}

export function upsertHqProgress(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
  entry: HqProgressEntry,
): HqProgressStore {
  const store = readHqProgress(storage, uid, profileId);
  const normalized = normalizeEntry(entry);
  if (!normalized) return store;
  store[normalized.seriesId] = normalized;
  try {
    storage.setItem(hqProgressStorageKey(uid, profileId), JSON.stringify(store));
  } catch {
    // Storage cheio/indisponível não pode derrubar a leitura.
  }
  return store;
}

export function listHqContinueReading(store: HqProgressStore, limit = 12): HqProgressEntry[] {
  return Object.values(store)
    .filter((entry) => !entry.completed && entry.pageCount > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(0, limit));
}
