/**
 * Adaptador SQLite para o catálogo MeusAnimes / MeusDoramas (Map-like).
 *
 * Espelho do anidigitalSqliteStore.ts / encontreiSqliteStore.ts — reusa
 * SqliteMovieIndex / SqliteEpisodeIndex / SqliteSeriesSeasonsIndex do
 * vizerSqliteStore.
 *
 * DB: data/meusanimes-catalog.db (gerado por scripts/build_meusanimes_sqlite.py
 * a partir do JSON de scripts/scrape_meusanimes_catalog.py). Schema idêntico
 * ao vizer/encontrei/anidigital (schema_version=1).
 *
 * Payload de cada episódio/filme (JSON):
 *   { title, slug?, dub?: { postId, siteTmdb, url }, leg?: { postId, siteTmdb, url } }
 * O resolver consulta por (tmdb_id, season, episode) e usa `url` (Blogger / MP4)
 * direto — sem buscar no site ao vivo (lookup instantâneo).
 *
 * Fallback: se node:sqlite indisponível, .db ausente ou episódio novo ainda
 * não indexado no DB, o resolver cai pro modo live (`serv01.meusdoramas.club`
 * search.php → posts/get-video.php).
 */
import path from "path";
import fs from "fs";
import { createRequire } from "node:module";
import {
  SqliteMovieIndex,
  SqliteEpisodeIndex,
  SqliteSeriesSeasonsIndex,
} from "./vizerSqliteStore";

const _moduleRequire: NodeRequire =
  typeof require !== "undefined" ? require : createRequire(import.meta.url);
let _DatabaseSync: any = null;
let _sqliteOk = false;
let _loadError: string | null = null;
try {
  const mod = _moduleRequire("node:sqlite");
  if (mod && typeof mod.DatabaseSync === "function") {
    _DatabaseSync = mod.DatabaseSync;
    _sqliteOk = true;
  } else {
    _loadError = "node:sqlite carregado sem DatabaseSync";
  }
} catch (e) {
  _loadError = `node:sqlite indisponível: ${e instanceof Error ? e.message : String(e)}`;
}

export function isMeusAnimesSqliteAvailable(): boolean {
  return _sqliteOk;
}

export function getMeusAnimesSqliteLoadError(): string | null {
  return _loadError;
}

/** Procura meusanimes-catalog.db nos mesmos dirs que os outros catálogos. */
export function findMeusAnimesDb(): string | null {
  const envPath = (process.env.MEUSANIMES_DB_PATH || "").trim();
  const cands = [
    ...(envPath ? [envPath] : []),
    path.join(process.cwd(), "public", "data", "meusanimes-catalog.db"),
    path.join(process.cwd(), "data", "meusanimes-catalog.db"),
  ];
  for (const p of cands) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      /* ignore */
    }
  }
  return null;
}

export interface MeusAnimesSqliteStore {
  movieIndex: SqliteMovieIndex;
  episodeIndex: SqliteEpisodeIndex;
  seriesSeasonsIndex: SqliteSeriesSeasonsIndex;
  meta(key: string): string | null;
  close(): void;
}

let _cached: { path: string; mtimeMs: number; store: MeusAnimesSqliteStore } | null = null;

export function openMeusAnimesSqlite(dbPath: string): MeusAnimesSqliteStore | null {
  if (!_sqliteOk) {
    console.warn("[meusanimes-sqlite] indisponível:", _loadError, "— voltando pro modo live");
    return null;
  }
  if (!dbPath) return null;
  // Cache por path+mtime: .db trocado no mesmo caminho (mv atômico) reabre
  // sem restart — sem isso, um catálogo vazio/antigo ficava pinado.
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(dbPath).mtimeMs; } catch { return null; }
  if (_cached && _cached.path === dbPath && _cached.mtimeMs === mtimeMs) return _cached.store;
  if (_cached) { _cached.store.close(); _cached = null; } // fecha sempre ao substituir (path pode mudar data/ <-> public/data/)
  try {
    const db = new _DatabaseSync(dbPath, { readOnly: true });
    const v = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get();
    if (!v || v.value !== "1") {
      _loadError = `schema_version inesperado: ${v?.value ?? "(ausente)"}`;
      console.warn("[meusanimes-sqlite] schema_version inesperado:", v?.value);
      db.close();
      return null;
    }
    const store: MeusAnimesSqliteStore = {
      movieIndex: new SqliteMovieIndex(db),
      episodeIndex: new SqliteEpisodeIndex(db),
      seriesSeasonsIndex: new SqliteSeriesSeasonsIndex(db),
      meta(key: string): string | null {
        const r = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
        return r ? r.value : null;
      },
      close() {
        try { db.close(); } catch { /* */ }
        if (_cached && _cached.path === dbPath) _cached = null;
      },
    };
    _cached = { path: dbPath, mtimeMs, store };
    console.log(
      "[meusanimes-sqlite] DB aberto:",
      dbPath,
      "| filmes:",
      db.prepare("SELECT COUNT(*) AS c FROM movies").get().c,
      "| eps:",
      db.prepare("SELECT COUNT(*) AS c FROM episodes").get().c,
      "| series:",
      db.prepare("SELECT COUNT(*) AS c FROM serie_ids").get().c
    );
    return store;
  } catch (e) {
    _loadError = e instanceof Error ? e.message : String(e);
    console.warn("[meusanimes-sqlite] falha ao abrir:", _loadError);
    return null;
  }
}

/** Helper: abre (com cache) o DB default (findMeusAnimesDb) ou retorna null. */
export function getMeusAnimesStore(): MeusAnimesSqliteStore | null {
  const p = findMeusAnimesDb();
  return p ? openMeusAnimesSqlite(p) : null;
}

let _readyCache: { path: string; mtimeMs: number; ready: boolean } | null = null;

/**
 * Trava da sonda (decisão de Near, 2026-12-30): sem o catálogo SQLite
 * presente e não-vazio, o MeusAnimes NÃO sonda — nada de lookup ao vivo
 * gastando orçamento de abertura/health na VPS. Quando o .db aparecer
 * (ou for trocado, mtime novo), a trava abre sozinha, sem restart.
 */
export function isMeusAnimesCatalogReady(): boolean {
  if (!_sqliteOk) return false;
  const p = findMeusAnimesDb();
  if (!p) return false;
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(p).mtimeMs;
  } catch {
    return false;
  }
  if (_readyCache && _readyCache.path === p && _readyCache.mtimeMs === mtimeMs) {
    return _readyCache.ready;
  }
  const store = openMeusAnimesSqlite(p);
  const ready = Boolean(store && (store.episodeIndex.size > 0 || store.movieIndex.size > 0));
  _readyCache = { path: p, mtimeMs, ready };
  return ready;
}

/**
 * Stats do catálogo local pro health check do painel admin (mesmo contrato
 * do getAnidigitalCatalogStatus / getSaimoCatalogStatus).
 */
export function getMeusAnimesCatalogStatus(): { movies: number; episodes: number; series: number } {
  const store = getMeusAnimesStore();
  if (!store) return { movies: 0, episodes: 0, series: 0 };
  return {
    movies: store.movieIndex.size,
    episodes: store.episodeIndex.size,
    series: store.seriesSeasonsIndex.size,
  };
}
