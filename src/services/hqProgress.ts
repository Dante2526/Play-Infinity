export interface HqProgressEntry {
  seriesId: string;
  kind?: "comics" | "manga";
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

/**
 * Remoções do Continuar lendo: seriesId -> instante da remoção.
 * Sem tombstone, o sync com o Firestore ressuscitaria a série
 * removida a partir da cópia velha de outro aparelho (mesmo desenho
 * de favoritos/histórico).
 */
export type HqProgressTombstones = Record<string, number>;

/**
 * Tetos do progresso sincronizado: o doc do usuário tem 1 MiB e já
 * carrega histórico/favoritos/assistidos. 100 séries/perfil cobre o
 * Continuar lendo (mostra 12) com folga; o excedente mais antigo sai.
 */
export const HQ_PROGRESS_MAX_ENTRIES = 100;
export const HQ_PROGRESS_MAX_TOMBSTONES = 200;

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
  const seriesId = String(value.seriesId || "").trim().slice(0, 200);
  const chapterId = String(value.chapterId || "").trim().slice(0, 200);
  if (!seriesId || !chapterId) return null;
  const pageCount = Math.min(100_000, Math.max(0, Math.floor(Number(value.pageCount) || 0)));
  const page = Math.min(
    Math.max(0, Math.floor(Number(value.page) || 0)),
    Math.max(0, pageCount - 1),
  );
  const chapterNumber =
    typeof value.chapterNumber === "number" && Number.isFinite(value.chapterNumber)
      ? value.chapterNumber
      : typeof value.chapterNumber === "string" && value.chapterNumber.trim()
        ? value.chapterNumber.trim().slice(0, 40)
        : undefined;
  return {
    seriesId,
    kind: value.kind === "comics" || value.kind === "manga" ? value.kind : undefined,
    seriesName: String(value.seriesName || "Quadrinho").slice(0, 200),
    coverUrl:
      typeof value.coverUrl === "string" && value.coverUrl
        ? value.coverUrl.slice(0, 1000)
        : undefined,
    chapterId,
    chapterName: String(value.chapterName || "Capítulo").slice(0, 200),
    chapterNumber,
    page,
    pageCount,
    updatedAt: Math.max(0, Number(value.updatedAt) || 0),
    completed: value.completed === true || (pageCount > 0 && page >= pageCount - 1),
  };
}

/** Normaliza um mapa cru (local ou Firestore) e aplica o teto. */
export function normalizeHqProgressStore(raw: unknown): HqProgressStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const entries: HqProgressEntry[] = [];
  for (const value of Object.values(raw as Record<string, unknown>)) {
    const entry = normalizeEntry(value);
    if (entry) entries.push(entry);
  }
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  const store: HqProgressStore = {};
  for (const entry of entries.slice(0, HQ_PROGRESS_MAX_ENTRIES)) {
    // Duplicata da mesma série: fica a mais recente (primeira).
    if (!store[entry.seriesId]) store[entry.seriesId] = entry;
  }
  return store;
}

/** Normaliza tombstones crus (local ou Firestore) e aplica o teto. */
export function normalizeHqProgressTombstones(raw: unknown): HqProgressTombstones {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const pairs: Array<[string, number]> = [];
  for (const [seriesId, at] of Object.entries(raw as Record<string, unknown>)) {
    const id = String(seriesId || "").trim().slice(0, 200);
    const when = Math.max(0, Number(at) || 0);
    if (id && when > 0) pairs.push([id, when]);
  }
  pairs.sort((a, b) => b[1] - a[1]);
  const tombstones: HqProgressTombstones = {};
  for (const [id, when] of pairs.slice(0, HQ_PROGRESS_MAX_TOMBSTONES)) {
    if (!tombstones[id]) tombstones[id] = when;
  }
  return tombstones;
}

/**
 * Merge local × nuvem do Continuar lendo: por série vence o
 * `updatedAt` maior; tombstone mais novo (ou igual) que a entrada
 * remove; reler depois de remover (entrada mais nova que o
 * tombstone) volta e descarta o tombstone velho.
 */
export function mergeHqProgress(
  local: unknown,
  remote: unknown,
  localTombstones: unknown,
  remoteTombstones: unknown,
): { store: HqProgressStore; tombstones: HqProgressTombstones } {
  const tombstones = normalizeHqProgressTombstones({
    ...normalizeHqProgressTombstones(remoteTombstones),
    ...Object.fromEntries(
      Object.entries(normalizeHqProgressTombstones(localTombstones)).map(([id, at]) => [
        id,
        Math.max(at, Number((remoteTombstones as any)?.[id]) || 0),
      ]),
    ),
  });
  const merged: HqProgressStore = {};
  for (const source of [normalizeHqProgressStore(remote), normalizeHqProgressStore(local)]) {
    for (const entry of Object.values(source)) {
      const current = merged[entry.seriesId];
      if (!current || entry.updatedAt > current.updatedAt) {
        // Gravação sem capa/kind não apaga os já conhecidos.
        merged[entry.seriesId] = {
          ...entry,
          coverUrl: entry.coverUrl || current?.coverUrl,
          kind: entry.kind || current?.kind,
        };
      } else if ((!current.coverUrl && entry.coverUrl) || (!current.kind && entry.kind)) {
        merged[entry.seriesId] = {
          ...current,
          coverUrl: current.coverUrl || entry.coverUrl,
          kind: current.kind || entry.kind,
        };
      }
    }
  }
  for (const entry of Object.values(merged)) {
    const removedAt = tombstones[entry.seriesId] || 0;
    if (removedAt >= entry.updatedAt && removedAt > 0) {
      delete merged[entry.seriesId];
    } else if (removedAt > 0) {
      delete tombstones[entry.seriesId];
    }
  }
  return {
    store: normalizeHqProgressStore(merged),
    tombstones: normalizeHqProgressTombstones(tombstones),
  };
}

/** Assinatura estável p/ saber se o merge difere da nuvem/local. */
export function hqProgressSignature(
  store: HqProgressStore,
  tombstones: HqProgressTombstones,
): string {
  const entries = Object.values(normalizeHqProgressStore(store))
    .map((e) => [
      e.seriesId, e.kind || "", e.chapterId, e.page, e.pageCount,
      e.updatedAt, e.completed ? 1 : 0, e.seriesName, e.chapterName,
      e.coverUrl || "", String(e.chapterNumber ?? ""),
    ].join(":"))
    .sort()
    .join("|");
  const removed = Object.entries(normalizeHqProgressTombstones(tombstones))
    .map(([id, at]) => `${id}:${at}`)
    .sort()
    .join("|");
  return `${entries}#${removed}`;
}

export function hqProgressTombstonesStorageKey(
  uid: string | null | undefined,
  profileId: string | null | undefined,
): string {
  return `pi:hq-progress-removed:v1:${scopePart(uid, "anon")}:${scopePart(profileId, "default")}`;
}

export function readHqProgress(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
): HqProgressStore {
  try {
    return normalizeHqProgressStore(
      JSON.parse(storage.getItem(hqProgressStorageKey(uid, profileId)) || "{}"),
    );
  } catch {
    return {};
  }
}

export function readHqProgressTombstones(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
): HqProgressTombstones {
  try {
    return normalizeHqProgressTombstones(
      JSON.parse(storage.getItem(hqProgressTombstonesStorageKey(uid, profileId)) || "{}"),
    );
  } catch {
    return {};
  }
}

/** Grava store+tombstones já mesclados (sync com a nuvem). */
export function writeHqProgressStore(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
  store: HqProgressStore,
  tombstones: HqProgressTombstones,
): HqProgressStore {
  const normalizedStore = normalizeHqProgressStore(store);
  try {
    storage.setItem(hqProgressStorageKey(uid, profileId), JSON.stringify(normalizedStore));
    storage.setItem(
      hqProgressTombstonesStorageKey(uid, profileId),
      JSON.stringify(normalizeHqProgressTombstones(tombstones)),
    );
  } catch {
    // Storage cheio/indisponível não pode derrubar a leitura.
  }
  return normalizedStore;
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
  // Abrir sem capa não apaga a capa boa já salva da mesma série.
  if (!normalized.coverUrl && store[normalized.seriesId]?.coverUrl) {
    normalized.coverUrl = store[normalized.seriesId].coverUrl;
  }
  // Idem kind: gravação nova sem kind não apaga a seção já conhecida.
  if (!normalized.kind && store[normalized.seriesId]?.kind) {
    normalized.kind = store[normalized.seriesId].kind;
  }
  store[normalized.seriesId] = normalized;
  // Reler depois de remover: entrada nova aposenta o tombstone.
  const tombstones = readHqProgressTombstones(storage, uid, profileId);
  if ((tombstones[normalized.seriesId] || 0) < normalized.updatedAt) {
    delete tombstones[normalized.seriesId];
  }
  return writeHqProgressStore(storage, uid, profileId, store, tombstones);
}

export function listHqContinueReading(store: HqProgressStore, limit = 12): HqProgressEntry[] {
  return Object.values(store)
    .filter((entry) => !entry.completed && entry.pageCount > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(0, limit));
}

/** Remove uma série do Continuar lendo (só conta+perfil atuais). */
export function removeHqProgress(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
  seriesId: string,
  now: number = Date.now(),
): HqProgressStore {
  const store = readHqProgress(storage, uid, profileId);
  const id = String(seriesId);
  delete store[id];
  // Tombstone: a remoção atravessa aparelhos no sync, sem
  // ressuscitar da cópia velha da nuvem.
  const tombstones = readHqProgressTombstones(storage, uid, profileId);
  tombstones[id] = Math.max(tombstones[id] || 0, now);
  return writeHqProgressStore(storage, uid, profileId, store, tombstones);
}

/**
 * Limpa o histórico que o predicado aceitar (ex.: só a seção
 * Quadrinhos ou só Mangás), sem tocar na outra seção nem em
 * outra conta/perfil do mesmo aparelho.
 */
export function clearHqProgress(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
  shouldClear: (entry: HqProgressEntry) => boolean,
  now: number = Date.now(),
): HqProgressStore {
  const store = readHqProgress(storage, uid, profileId);
  const tombstones = readHqProgressTombstones(storage, uid, profileId);
  for (const entry of Object.values(store)) {
    if (shouldClear(entry)) {
      delete store[entry.seriesId];
      tombstones[entry.seriesId] = Math.max(tombstones[entry.seriesId] || 0, now);
    }
  }
  return writeHqProgressStore(storage, uid, profileId, store, tombstones);
}

export type HqReaderMode = "vertical" | "horizontal";

export function hqReaderModeStorageKey(
  uid: string | null | undefined,
  profileId: string | null | undefined,
): string {
  return `pi:hq-reader-mode:v1:${scopePart(uid, "anon")}:${scopePart(profileId, "default")}`;
}

export function readHqReaderMode(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
): HqReaderMode {
  try {
    return storage.getItem(hqReaderModeStorageKey(uid, profileId)) === "horizontal"
      ? "horizontal"
      : "vertical";
  } catch {
    return "vertical";
  }
}

export function writeHqReaderMode(
  storage: StorageLike,
  uid: string | null | undefined,
  profileId: string | null | undefined,
  mode: HqReaderMode,
): HqReaderMode {
  try {
    storage.setItem(hqReaderModeStorageKey(uid, profileId), mode);
  } catch {
    // Sem storage, o modo vale só nesta leitura.
  }
  return mode;
}
