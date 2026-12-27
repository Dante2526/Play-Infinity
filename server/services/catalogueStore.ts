// Catálogos Vizer/Encontrei extraídos de encontreiLookup.ts (refatoração
// Fase 3, sem mudança de comportamento). Este módulo é o DONO ÚNICO do
// estado de catálogo: índices (Map ou adaptadores SQLite), catálogos brutos,
// mtimes, stores SQLite e o controle de reload por mtime vivem aqui como
// singleton de módulo. Resolvers/rotas em encontreiLookup acessam os índices
// pelos acessores abaixo (os índices são reatribuídos no reload SQLite/JSON,
// então nunca guardar referência fora daqui) e os mapas compartilhados
// tmdbToSerieIdMap/verifiedSeasonsCache são objetos únicos importados por
// alias. encontreiLookup re-exporta getEncontreiSeasonEpisodes para preservar
// os imports existentes.
import fs from "fs";
import path from "path";
import {
  isSqliteAvailable,
  findVizerDb,
  openVizerSqlite,
  SqliteMovieIndex,
  SqliteEpisodeIndex,
  SqliteSeriesSeasonsIndex,
  type VizerSqliteStore,
} from "./vizerSqliteStore";
import {
  isEncontreiSqliteAvailable,
  findEncontreiDb,
  openEncontreiSqlite,
  type EncontreiSqliteStore,
} from "./encontreiSqliteStore";

// Mapeamento global de TMDB ID -> Serie ID do Vizer/Encontrei
// (populado pelos loaders de catálogo e pelos resolvers; objeto único)
export const tmdbToSerieIdMap = new Map<number, number>();
const _tmdbToSerieIdMap = tmdbToSerieIdMap;

// Cache de temporadas verificadas em memória (invalidado pelos loaders
// quando o catálogo muda; objeto único compartilhado com as rotas)
export const verifiedSeasonsCache = new Map<string, { timestamp: number; seasons: number[] }>();
const _verifiedSeasonsCache = verifiedSeasonsCache;

// Catálogo encontrei (FALLBACK, mais filmes)
// Quando SQLite disponível (Node 24+), os 3 índices abaixo viram adaptadores
// que consultam encontrei-catalog.db (READ-ONLY) — ver tryLoadEncontreiSqlite().
let _encontreiCatalog: any = null;
let _encontreiMovieIndex: Map<number, any> | SqliteMovieIndex = new Map();
let _encontreiEpisodeIndex: Map<string, any> | SqliteEpisodeIndex = new Map(); // key: "tmdbId:season:episode"
let _encontreiSeriesSeasonsIndex: Map<number, number[]> | SqliteSeriesSeasonsIndex = new Map();
let _encontreiLastMtime = 0;
let _encontreiSqliteStore: EncontreiSqliteStore | null = null;

// Catálogo vizer (DESCOBERTA: estreia/episódio fundo; primário é o Encontrei)
// Quando SQLite disponível (Node 24+), os 3 índices abaixo viram adaptadores
// que consultam vizer-catalog.db (READ-ONLY) — ver tryLoadVizerSqlite().
let _vizerCatalog: any = null;
let _vizerMovieIndex: Map<number, any> | SqliteMovieIndex = new Map();
let _vizerEpisodeIndex: Map<string, any> | SqliteEpisodeIndex = new Map();
let _vizerSeriesSeasonsIndex: Map<number, number[]> | SqliteSeriesSeasonsIndex = new Map();
let _vizerLastMtime = 0;
let _vizerSqliteStore: VizerSqliteStore | null = null;

function tryLoadCatalog(
  filename: string,
  catalogRef: { value: any },
  movieIndexRef: Map<number, any>,
  episodeIndexRef: Map<string, any>,
  seasonsIndexRef: Map<number, number[]>,
  mtimeRef: { value: number },
  logName: string,
): boolean {
  const possiblePaths = [
    path.join(process.cwd(), "public", "data", filename),
    path.join(process.cwd(), "data", filename),
  ];

  let raw = "";
  let currentMtime = 0;
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      try {
        const stat = fs.statSync(p);
        currentMtime = stat.mtimeMs;
        // Se já carregado e não mudou, mantém
        if (catalogRef.value && (movieIndexRef.size > 0 || episodeIndexRef.size > 0) && currentMtime <= mtimeRef.value) {
          return true;
        }
        raw = fs.readFileSync(p, "utf-8");
        break;
      } catch (_) {}
    }
  }

  if (!raw) {
    return false;
  }

  try {
    catalogRef.value = JSON.parse(raw);
    mtimeRef.value = currentMtime;
    
    movieIndexRef.clear();
    episodeIndexRef.clear();
    seasonsIndexRef.clear();
    
    for (const movie of catalogRef.value.movies || []) {
      if (movie.tmdb_id) {
        // Se já existe (duplicado), mantém o primeiro
        if (!movieIndexRef.has(movie.tmdb_id)) {
          movieIndexRef.set(movie.tmdb_id, movie);
        }
      }
    }
    
    const seriesSeasonsMap = new Map<number, Set<number>>();
    for (const ep of catalogRef.value.episodes || []) {
      if (ep.tmdb_id && ep.serie_id && !_tmdbToSerieIdMap.has(ep.tmdb_id)) {
        _tmdbToSerieIdMap.set(ep.tmdb_id, ep.serie_id);
      }
      if (ep.tmdb_id && ep.season && ep.episode) {
        const key = `${ep.tmdb_id}:${ep.season}:${ep.episode}`;
        // Se já existe (duplicado), mantém o primeiro
        if (!episodeIndexRef.has(key)) {
          episodeIndexRef.set(key, ep);
        }
        if (!seriesSeasonsMap.has(ep.tmdb_id)) {
          seriesSeasonsMap.set(ep.tmdb_id, new Set());
        }
        seriesSeasonsMap.get(ep.tmdb_id)!.add(ep.season);
      }
    }

    for (const [id, seasonsSet] of seriesSeasonsMap.entries()) {
      seasonsIndexRef.set(id, Array.from(seasonsSet).sort((a, b) => a - b));
    }
    
    // INVALIDA cache de temporadas verificadas: o catálogo mudou, então os
    // resultados em cache (20min) podem estar desatualizados. Próxima
    // chamada do /api/series-seasons-available vai re-sondar com catálogo novo.
    // Issue real: Ghosts (126027) tinha T5 adicionado no catálogo mas o cache
    // de servidor retornava [1,2,3,4] (sem T5) por 20min após atualização.
    _verifiedSeasonsCache.clear();
    
    console.log(`[${logName}] Catálogo carregado: ${movieIndexRef.size} filmes, ${episodeIndexRef.size} episódios, ${seasonsIndexRef.size} séries (cache de temporadas invalidado)`);
    return true;
  } catch (err) {
    console.warn(`[${logName}] Erro ao processar:`, err);
    return false;
  }
}

const CATALOG_STAT_CHECK_INTERVAL_MS = 5000;
let _lastCatalogCheckMs = 0;
let _catalogsBootstrapped = false;

export function loadCatalogs(forceCheck: boolean = false) {
  const now = Date.now();
  if (!forceCheck && _catalogsBootstrapped && (now - _lastCatalogCheckMs) < CATALOG_STAT_CHECK_INTERVAL_MS) {
    return;
  }
  _lastCatalogCheckMs = now;
  // Vizer: tenta SQLite primeiro (Node 24+, sem custo de RAM); se indisponível,
  // cai no JSON existente. Se antes estava em SQLite e o .db sumiu/quebrou,
  // reseta os índices pra Map fresco antes do caminho JSON.
  const vizerSqliteOk = tryLoadVizerSqlite();
  if (!vizerSqliteOk) {
    if (!(_vizerMovieIndex instanceof Map)) {
      _vizerMovieIndex = new Map();
      _vizerEpisodeIndex = new Map();
      _vizerSeriesSeasonsIndex = new Map();
    }
    tryLoadCatalog(
      "vizer-catalog.json",
      { get value() { return _vizerCatalog; }, set value(v) { _vizerCatalog = v; } },
      _vizerMovieIndex as Map<number, any>,
      _vizerEpisodeIndex as Map<string, any>,
      _vizerSeriesSeasonsIndex as Map<number, number[]>,
      { get value() { return _vizerLastMtime; }, set value(v) { _vizerLastMtime = v; } },
      "vizer-lookup",
    );
  }
  // Encontrei: mesma mecânica — SQLite primeiro (Node 24+, sem custo de RAM),
  // fallback JSON. Se antes estava em SQLite e o .db sumiu/quebrou, reseta os
  // índices pra Map fresco antes do caminho JSON.
  const encontreiSqliteOk = tryLoadEncontreiSqlite();
  if (!encontreiSqliteOk) {
    if (!(_encontreiMovieIndex instanceof Map)) {
      _encontreiMovieIndex = new Map();
      _encontreiEpisodeIndex = new Map();
      _encontreiSeriesSeasonsIndex = new Map();
    }
    tryLoadCatalog(
      "encontrei-catalog.json",
      { get value() { return _encontreiCatalog; }, set value(v) { _encontreiCatalog = v; } },
      _encontreiMovieIndex as Map<number, any>,
      _encontreiEpisodeIndex as Map<string, any>,
      _encontreiSeriesSeasonsIndex as Map<number, number[]>,
      { get value() { return _encontreiLastMtime; }, set value(v) { _encontreiLastMtime = v; } },
      "encontrei-lookup",
    );
  }

  // Aplica patches de catálogo (conteúdo novo demais para esperar o snapshot)
  applyCatalogPatches();
  _catalogsBootstrapped = true;
}

/**
 * Carrega o catálogo Vizer via SQLite (vizer-catalog.db), aberto READ-ONLY.
 * Substitui os 3 Maps por adaptadores que consultam o DB; mutações em runtime
 * ficam em overrides/tombstones em memória (mesma semântica dos Maps: perdem-se
 * no restart). Recarrega quando o mtime do .db muda (regeneração via pipeline).
 *
 * Retorna true se o catálogo está ativo via SQLite, false se deve cair pro JSON.
 */
function tryLoadVizerSqlite(): boolean {
  if (!isSqliteAvailable()) return false;
  const dbPath = findVizerDb();
  if (!dbPath) return false;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(dbPath);
  } catch {
    return false;
  }
  const currentMtime = stat.mtimeMs;

  // Já carregado e mesmo mtime: mantém (idempotente, igual ao caminho JSON)
  if (_vizerSqliteStore && currentMtime <= _vizerLastMtime) {
    return true;
  }

  // (Re)abre: fecha o anterior, instancia novos adaptadores
  if (_vizerSqliteStore) {
    _vizerSqliteStore.close();
    _vizerSqliteStore = null;
  }

  const store = openVizerSqlite(dbPath);
  if (!store) return false;

  _vizerSqliteStore = store;
  _vizerMovieIndex = store.movieIndex;
  _vizerEpisodeIndex = store.episodeIndex;
  _vizerSeriesSeasonsIndex = store.seriesSeasonsIndex;
  _vizerLastMtime = currentMtime;
  _vizerCatalog = null; // Sem catálogo bruto em memória (RAM poupada)

  // Hidrata o _tmdbToSerieIdMap compartilhado a partir da base (igual ao loop
  // do tryLoadCatalog, que popula o map a partir dos eps)
  store.hydrateSerieIds(_tmdbToSerieIdMap);

  // Invalida cache de temporadas verificadas (catálogo mudou)
  _verifiedSeasonsCache.clear();

  const cv = store.meta("content_version") || "?";
  console.log(
    `[vizer-lookup] Catálogo via SQLite (content_version=${cv}, db=${path.basename(dbPath)}): ` +
      `${_vizerMovieIndex.size} filmes, ${_vizerEpisodeIndex.size} episódios, ${_vizerSeriesSeasonsIndex.size} séries`,
  );
  return true;
}

/**
 * Carrega o catálogo Encontrei via SQLite (encontrei-catalog.db), aberto READ-ONLY.
 * Substitui os 3 Maps por adaptadores que consultam o DB; mutações em runtime
 * ficam em overrides/tombstones em memória (mesma semântica dos Maps: perdem-se
 * no restart). Recarrega quando o mtime do .db muda (regeneração via pipeline).
 *
 * Retorna true se o catálogo está ativo via SQLite, false se deve cair pro JSON.
 */
function tryLoadEncontreiSqlite(): boolean {
  if (!isEncontreiSqliteAvailable()) return false;
  const dbPath = findEncontreiDb();
  if (!dbPath) return false;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(dbPath);
  } catch {
    return false;
  }
  const currentMtime = stat.mtimeMs;

  // Já carregado e mesmo mtime: mantém (idempotente, igual ao caminho JSON)
  if (_encontreiSqliteStore && currentMtime <= _encontreiLastMtime) {
    return true;
  }

  // (Re)abre: fecha o anterior, instancia novos adaptadores
  if (_encontreiSqliteStore) {
    _encontreiSqliteStore.close();
    _encontreiSqliteStore = null;
  }

  const store = openEncontreiSqlite(dbPath);
  if (!store) return false;

  _encontreiSqliteStore = store;
  _encontreiMovieIndex = store.movieIndex;
  _encontreiEpisodeIndex = store.episodeIndex;
  _encontreiSeriesSeasonsIndex = store.seriesSeasonsIndex;
  _encontreiLastMtime = currentMtime;
  _encontreiCatalog = null; // Sem catálogo bruto em memória (RAM poupada)

  // Hidrata o _tmdbToSerieIdMap compartilhado (NÃO sobrescreve o que vizer já
  // populou — mesma semântica do tryLoadCatalog, que faz `if (!has)` antes de setar)
  store.hydrateSerieIds(_tmdbToSerieIdMap);

  // Invalida cache de temporadas verificadas (catálogo mudou)
  _verifiedSeasonsCache.clear();

  const src = store.meta("source") || "?";
  const sa = store.meta("scraped_at") || "?";
  console.log(
    `[encontrei-lookup] Catálogo via SQLite (source=${src}, scraped_at=${sa}, db=${path.basename(dbPath)}): ` +
      `${_encontreiMovieIndex.size} filmes, ${_encontreiEpisodeIndex.size} episódios, ${_encontreiSeriesSeasonsIndex.size} séries`,
  );
  return true;
}

// ──────────────────────────────────────────────────────────────────────────
// PATCH DE CATÁLOGO — Carrie (2026) | TMDB 288673 | vizer serie_id 82940
//
// Sondado ao vivo em 2026-10-08: T1 completa (8 eps) DUBLADA no Vizer, todos
// com MixDrop ativo. Esses episódios não constam no snapshot vizer-catalog.json,
// então este patch injeta as entradas nos índices em memória após cada
// loadCatalogs (idempotente — nunca sobrescreve o que o catálogo oficial já
// tem). Se um mixdrop morrer, o parâmetro refresh=1 do /api/encontrei-lookup
// re-resolve ao vivo (o _tmdbToSerieIdMap já tem o mapeamento 288673→82940).
// ──────────────────────────────────────────────────────────────────────────
const PATCH_FETCHED_AT = Date.now();
const VIZER_CATALOG_PATCH: { movies: any[]; episodes: any[] } = {
  movies: [],
  episodes: [
    { episode_id: 82941, serie_id: 82940, season: 1, episode: 1, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "pjkr4deehg7r646" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x1-dublado-82941/", _fetchedAt: PATCH_FETCHED_AT },
    { episode_id: 82942, serie_id: 82940, season: 1, episode: 2, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "ow7v46wrber04l" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x2-dublado-82942/", _fetchedAt: PATCH_FETCHED_AT },
    { episode_id: 82943, serie_id: 82940, season: 1, episode: 3, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "4dngnomncd0rq7" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x3-dublado-82943/", _fetchedAt: PATCH_FETCHED_AT },
    { episode_id: 82944, serie_id: 82940, season: 1, episode: 4, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "elno6gn4fojqdp" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x4-dublado-82944/", _fetchedAt: PATCH_FETCHED_AT },
    { episode_id: 82945, serie_id: 82940, season: 1, episode: 5, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "wln1kqlwcg1p0" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x5-dublado-82945/", _fetchedAt: PATCH_FETCHED_AT },
    { episode_id: 82946, serie_id: 82940, season: 1, episode: 6, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "67qnpxewinn70m" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x6-dublado-82946/", _fetchedAt: PATCH_FETCHED_AT },
    { episode_id: 82947, serie_id: 82940, season: 1, episode: 7, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "elno6gp0hpwdpk" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x7-dublado-82947/", _fetchedAt: PATCH_FETCHED_AT },
    { episode_id: 82948, serie_id: 82940, season: 1, episode: 8, tmdb_id: 288673, audio: "Dublado", servers: { mixdrop: "jd9lqr0es44pj0" }, source_url: "https://www.vizer.reisen/episodios/online/carrie-a-estranha-1x8-dublado-82948/", _fetchedAt: PATCH_FETCHED_AT },
  ],
};

/** Injeta as entradas do patch nos índices em memória (sem sobrescrever o catálogo oficial) */
export function applyCatalogPatches() {
  for (const movie of VIZER_CATALOG_PATCH.movies) {
    if (movie.tmdb_id && !_vizerMovieIndex.has(movie.tmdb_id)) {
      _vizerMovieIndex.set(movie.tmdb_id, movie);
    }
    if (movie.tmdb_id && !_encontreiMovieIndex.has(movie.tmdb_id)) {
      _encontreiMovieIndex.set(movie.tmdb_id, {
        ...movie,
        source: "encontrei",
      });
    }
  }
  for (const ep of VIZER_CATALOG_PATCH.episodes) {
    if (!ep.tmdb_id || !ep.serie_id || !ep.season || !ep.episode) continue;
    if (!_tmdbToSerieIdMap.has(ep.tmdb_id)) {
      _tmdbToSerieIdMap.set(ep.tmdb_id, ep.serie_id);
    }
    const key = `${ep.tmdb_id}:${ep.season}:${ep.episode}`;
    if (!_vizerEpisodeIndex.has(key)) {
      _vizerEpisodeIndex.set(key, ep);
    }
    const curSeasons = _vizerSeriesSeasonsIndex.get(ep.tmdb_id) || [];
    if (!curSeasons.includes(ep.season)) {
      _vizerSeriesSeasonsIndex.set(ep.tmdb_id, [...curSeasons, ep.season].sort((a, b) => a - b));
    }
    // Injeta também no índice Encontrei (prioridade máxima HD dublado)
    const encEp = {
      ...ep,
      source: "encontrei",
      source_url: `https://encontrei.me/episodios/online/carrie-a-estranha-${ep.season}x${ep.episode}-dublado-${ep.episode_id}/`,
    };
    if (!_encontreiEpisodeIndex.has(key)) {
      _encontreiEpisodeIndex.set(key, encEp);
    }
    const curEncSeasons = _encontreiSeriesSeasonsIndex.get(ep.tmdb_id) || [];
    if (!curEncSeasons.includes(ep.season)) {
      _encontreiSeriesSeasonsIndex.set(ep.tmdb_id, [...curEncSeasons, ep.season].sort((a, b) => a - b));
    }
  }
}

/**
 * Números de episódios de uma temporada no catálogo encontrei, usando o índice
 * em memória (recarregado por mtime). Evita re-parsear o JSON de 14 MB a cada request.
 */
export function getEncontreiSeasonEpisodes(tmdbId: number, season: number): number[] {
  loadCatalogs();
  // Caminho SQLite: SELECT WHERE tmdb_id=? AND season=? ORDER BY episode
  // (inclui overrides desta temporada — patches Carrie, etc.)
  if (_encontreiEpisodeIndex instanceof SqliteEpisodeIndex) {
    return _encontreiEpisodeIndex.seasonEpisodes(tmdbId, season);
  }
  // Caminho JSON: itera o Map com prefix match
  const prefix = `${tmdbId}:${season}:`;
  const eps: number[] = [];
  for (const [key, ep] of _encontreiEpisodeIndex as Map<string, any>) {
    if (key.startsWith(prefix) && typeof ep.episode === "number") {
      eps.push(ep.episode);
    }
  }
  return eps;
}


// ──────────────────────────────────────────────────────────────────────────
// Acessores do estado de catálogo (dono único: este módulo). Os índices são
// reatribuídos quando o reload troca Map <-> adaptador SQLite, por isso os
// consumidores chamam o acessor a cada uso em vez de guardar a referência.
// ──────────────────────────────────────────────────────────────────────────
export function getEncontreiMovieIndex(): Map<number, any> | SqliteMovieIndex {
  return _encontreiMovieIndex;
}
export function getEncontreiEpisodeIndex(): Map<string, any> | SqliteEpisodeIndex {
  return _encontreiEpisodeIndex;
}
export function getEncontreiSeriesSeasonsIndex(): Map<number, number[]> | SqliteSeriesSeasonsIndex {
  return _encontreiSeriesSeasonsIndex;
}
export function getVizerMovieIndex(): Map<number, any> | SqliteMovieIndex {
  return _vizerMovieIndex;
}
export function getVizerEpisodeIndex(): Map<string, any> | SqliteEpisodeIndex {
  return _vizerEpisodeIndex;
}
export function getVizerSeriesSeasonsIndex(): Map<number, number[]> | SqliteSeriesSeasonsIndex {
  return _vizerSeriesSeasonsIndex;
}
export function getEncontreiCatalog(): any {
  return _encontreiCatalog;
}
export function getVizerCatalog(): any {
  return _vizerCatalog;
}
export function getVizerSqliteStore(): VizerSqliteStore | null {
  return _vizerSqliteStore;
}
