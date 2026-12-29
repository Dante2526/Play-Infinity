// Resolver live do Vizer extraído de encontreiLookup.ts (refatoração Fase 4,
// sem mudança de comportamento). Estado de fresh/known-sets/caches é
// singleton de módulo deste arquivo; índices de catálogo vêm do
// catalogueStore (dono único). encontreiLookup re-exporta as funções
// públicas para preservar imports existentes.
import fs from "fs";
import path from "path";
import { getVizerDomainOrder, rememberVizerDomain, resolveVizerRedirect, adoptVizerDomain, isVizerCandidateOrigin } from "./vizerDomains";
import { setBoundedMapEntry } from "../utils/boundedCache";
import {
  loadCatalogs,
  getEncontreiMovieIndex,
  getVizerMovieIndex,
  getVizerEpisodeIndex,
  getVizerSeriesSeasonsIndex,
  getVizerCatalog,
  tmdbToSerieIdMap as _tmdbToSerieIdMap,
} from "./catalogueStore";
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { parseEpisodesListSeason, parseVideoboxSearchLinks, pickMixdrop, encNormTitle, encSlugMatchesTitle } from "../utils/encontreiParsing";
import { readTextWithCap } from "../utils/httpSecurity";

// Corpo upstream com teto: excedeu lança (transitório p/ os catch dos
// chamadores) em vez de baixar HTML gigante sem limite na VPS de 1GB.
async function readUpstreamTextWithCap(res: Response, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const { text, exceeded } = await readTextWithCap(res, maxBytes);
  if (exceeded) throw new Error("upstream_body_too_large");
  return text;
}


// Mesmo TTL do negative cache do encontrei (ENC_NEG_TTL_MS): o fresh do
// Vizer reutilizava essa constante para o negative cache de títulos.
const ENC_NEG_TTL_MS = 60 * 1000; // estreia: negativo curto

// Mapeamento global de TMDB ID -> Movie Video ID do Vizer (pra resolveVizerMovie)
// Carregado de public/data/vizer-movie-ids.json
export const _tmdbToVizerMovieIdMap = new Map<number, number>();
let _vizerMovieIdsLoaded = false;
let _vizerMovieIdsMtime = 0;
let _vizerMovieIdsSize = -1;
let _vizerMovieIdsPath = "";

/** Carrega o arquivo de mapeamento TMDB → vizer_movie_id (uma vez, em memória) */
export function loadVizerMovieIds() {
  const possiblePaths = [
    path.join(process.cwd(), "public", "data", "vizer-movie-ids.json"),
    path.join(process.cwd(), "data", "vizer-movie-ids.json"),
  ];
  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      try {
        const stat = fs.statSync(p);
        const mtime = stat.mtimeMs;
        // mtime+size+path: troca com mesmo mtime (rewrite no mesmo ms
        // ou restore preservando mtime) e tamanho diferente é versão
        // nova; mtime menor também (≠, não ≤).
        if (_vizerMovieIdsLoaded && p === _vizerMovieIdsPath &&
            mtime === _vizerMovieIdsMtime && stat.size === _vizerMovieIdsSize) return;
        const raw = fs.readFileSync(p, "utf-8");
        const map: Record<string, number> = JSON.parse(raw);
        _tmdbToVizerMovieIdMap.clear();
        for (const [k, v] of Object.entries(map)) {
          const tmdb = parseInt(k, 10);
          const vid = parseInt(String(v), 10);
          if (!isNaN(tmdb) && !isNaN(vid)) {
            _tmdbToVizerMovieIdMap.set(tmdb, vid);
          }
        }
        _vizerMovieIdsLoaded = true;
        _vizerMovieIdsMtime = mtime;
        _vizerMovieIdsSize = stat.size;
        _vizerMovieIdsPath = p;
        console.log(`[vizer-movie-ids] ${_tmdbToVizerMovieIdMap.size} mapeamentos TMDB→vizer_movie_id carregados`);
        return;
      } catch (err) {
        console.warn("[vizer-movie-ids] Erro ao carregar:", err);
        return;
      }
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────
// DOMÍNIOS DO VIZER (histórico: beauty → website → reisen → host →
// center → dog → golf → city em 17/12/2026; lista em vizerDomains.ts)
//
// Domínio antigo responde os endpoints AJAX com HTTP 200 + JSON
// {"redirect": "https://www.vizer.futbol/..."} (redirect em nível de aplicação)
// e a listagem com redirect HTTP. O vizerFetchJson persegue esse redirect,
// memoriza o domínio que funcionou no serviço compartilhado e cai para o próximo
// domínio da lista em caso de timeout/erro — blindando o resolver contra a
// migração silenciosa de domínio.
// ──────────────────────────────────────────────────────────────────────────
/**
 * Faz um request AJAX no endpoint videobox do Vizer com fallback duplo de
 * domínio. Retorna o JSON parseado do primeiro domínio que responder com
 * dados reais, ou null se todos falharem.
 * @param doQuery     Querystring após o prefixo (ex: "do=episodesList&id=123&season=1&audio=Dublado")
 * @param timeoutMs   Timeout por tentativa
 * @param refererPath Referer opcional (caminho relativo ao domínio base)
 */
export async function vizerFetchJson(
  doQuery: string,
  timeoutMs: number,
  refererPath?: string
): Promise<any | null> {
  const order = getVizerDomainOrder();

  for (const base of order) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(`${base}/index.php?app=videobox&module=video&controller=view&${doQuery}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          "X-Requested-With": "XMLHttpRequest",
          "Accept": "application/json",
          ...(refererPath ? { "Referer": `${base}${refererPath}` } : {}),
        },
        signal: controller.signal,
        redirect: "manual",
      });
      // clearTimeout só depois de ler o corpo: headers rápidos + corpo
      // pendurado não podem escapar do deadline do lookup.
      if (res.status >= 300 && res.status < 400) {
        clearTimeout(timer);
        // Redirect HTTP só dentro dos domínios Vizer configurados.
        const location = res.headers.get("location") || "";
        try { await res.body?.cancel(); } catch {}
        let target: URL;
        try { target = new URL(location, base); } catch { continue; }
        // Migração: candidato vizer.<tld> novo é validado e adotado
        // (listagem+busca) antes de seguir; fora do padrão, nunca.
        const resolvedRedirect = await resolveVizerRedirect(location, base, { timeoutMs });
        if (!resolvedRedirect) continue;
        target = new URL(resolvedRedirect);
        const r2Controller = new AbortController();
        const r2Timer = setTimeout(() => r2Controller.abort(), timeoutMs);
        try {
          const r2 = await fetch(target.toString(), {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              "X-Requested-With": "XMLHttpRequest",
              "Accept": "application/json",
            },
            signal: r2Controller.signal,
            redirect: "manual",
          });
          if (!r2.ok) { clearTimeout(r2Timer); try { await r2.body?.cancel(); } catch {} continue; }
          const data2 = await r2.json().catch(() => null);
          clearTimeout(r2Timer);
          if (!data2) continue;
          rememberVizerDomain(target.origin);
          return data2;
        } catch { clearTimeout(r2Timer); continue; }
      }
      if (!res.ok) { clearTimeout(timer); try { await res.body?.cancel(); } catch {} continue; }
      const data = await res.json().catch(() => null);
      clearTimeout(timer);
      if (!data) continue;

      // Domínio velho: HTTP 200 + redirect em nível de aplicação — persegue.
      if (typeof data.redirect === "string" && data.redirect && !data.episodes && !data.servers_dub) {
        // Redirect de aplicação só pra domínio Vizer conhecido (https,
        // sem credenciais, fora da blacklist) — qualquer host = SSRF.
        let redirUrl: URL;
        try { redirUrl = new URL(data.redirect); } catch { continue; }
        if (!isVizerCandidateOrigin(redirUrl.href)) continue;
        const redirBase = redirUrl.origin;
        const r2Controller = new AbortController();
        const r2Timer = setTimeout(() => r2Controller.abort(), timeoutMs);
        try {
          const r2 = await fetch(data.redirect, {
            headers: {
              "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              "X-Requested-With": "XMLHttpRequest",
              "Accept": "application/json",
            },
            signal: r2Controller.signal,
            redirect: "manual",
          });
          if (!r2.ok) { try { await r2.body?.cancel(); } catch {} }
          else {
            const data2 = await r2.json().catch(() => null);
            if (data2 && (data2.episodes || data2.servers_dub)) {
              // Dados reais vindos do domínio novo provam a migração:
              // adota pra ordem/persistência acompanhar sem deploy.
              adoptVizerDomain(redirBase, 'ajax-dados-reais');
              return data2;
            }
          }
        } catch {} finally { clearTimeout(r2Timer); }
        continue; // redirect falhou → tenta o próximo domínio da lista
      }

      rememberVizerDomain(res.url || base);
      return data;
    } catch {
      continue; // timeout/erro de rede → próximo domínio
    }
  }
  return null;
}

// Cache de temporadas verificadas no Vizer Live (TTL 30 min)
const vizerSeasonCache = new Map<string, { ok: boolean; timestamp: number }>();
const vizerSeasonInFlight = new Map<string, Promise<boolean>>();
const VIZER_SEASON_TTL = 30 * 60 * 1000;
const VIZER_SEASON_NEGATIVE_TTL = 5 * 60 * 1000;

export async function checkVizerSeason(
  tmdb: string | number,
  season: string | number
): Promise<boolean> {
  const numericTmdb = typeof tmdb === "number" ? tmdb : parseInt(String(tmdb), 10);
  const numericSeason = typeof season === "number" ? season : parseInt(String(season), 10);
  if (!numericTmdb || isNaN(numericTmdb)) return false;

  loadCatalogs();
  const serieId = _tmdbToSerieIdMap.get(numericTmdb);
  if (!serieId) return false;

  const key = `${numericTmdb}:${numericSeason}`;
  const cached = vizerSeasonCache.get(key);
  const cachedTtl = cached?.ok ? VIZER_SEASON_TTL : VIZER_SEASON_NEGATIVE_TTL;
  if (cached && Date.now() - cached.timestamp < cachedTtl) {
    return cached.ok;
  }
  const existing = vizerSeasonInFlight.get(key);
  if (existing) return existing;
  const job = checkVizerSeasonUncached(key, numericTmdb, numericSeason, serieId);
  vizerSeasonInFlight.set(key, job);
  try { return await job; }
  finally { if (vizerSeasonInFlight.get(key) === job) vizerSeasonInFlight.delete(key); }
}

async function checkVizerSeasonUncached(
  key: string,
  numericTmdb: number,
  numericSeason: number,
  serieId: number
): Promise<boolean> {
  const data = await vizerFetchJson(
    `do=episodesList&id=${serieId}&season=${numericSeason}&audio=Dublado`,
    3000
  );
  // Valida que os episódios retornados pertencem à temporada solicitada (via campo ou padrão NxM na URL).
  // Se o item não trouxer temporada em nenhum campo nem na URL, confia no filtro ?season= da API.
  let ok = false;
  if (data && Array.isArray(data.episodes) && data.episodes.length > 0) {
    ok = data.episodes.some((e: any) => {
      const epSeason = parseEpisodesListSeason(e);
      return epSeason === null || epSeason === numericSeason;
    });
    if (!ok) {
      console.warn(`[checkVizerSeason] TMDB ${numericTmdb} S${numericSeason}: episódios retornados mas nenhum pertence à temporada ${numericSeason}.`);
    }
  }
  // data null = falha transitória de rede/domínio: NÃO cachear como
  // ausência por 30min (escondia a temporada). Só resposta definitiva
  // do upstream entra no cache (negativo com TTL curto).
  if (data && typeof data === "object") {
    setBoundedMapEntry(vizerSeasonCache, key, { ok, timestamp: Date.now() }, 1000);
  }
  return ok;
}

const _vizerEpisodesListCache = new Map<string, { data: any; expiresAt: number }>();
const VIZER_EPISODES_LIST_TTL_MS = 5 * 60 * 1000;
const VIZER_FRESH_MAP_FILE = path.join(process.cwd(), "data", "vizer-fresh-map.json");
let _vizerFreshMapMtimeMs = 0;
let _vizerFreshMapSize = -1;
const _vizerIsTestEnv = process.env.NODE_ENV === "test" || process.argv.some(a => a.includes("test"));

export function syncSharedVizerFreshMap(): void {
  if (_vizerIsTestEnv) return;
  try {
    if (!fs.existsSync(VIZER_FRESH_MAP_FILE)) return;
    const stat = fs.statSync(VIZER_FRESH_MAP_FILE);
    // mtime+size: mesmo mtime com tamanho diferente (rewrite no
    // mesmo ms/restore) é versão nova; mtime menor também (≠).
    if (stat.mtimeMs === _vizerFreshMapMtimeMs && stat.size === _vizerFreshMapSize) return;
    const raw = JSON.parse(fs.readFileSync(VIZER_FRESH_MAP_FILE, "utf8"));
    // mtime+size só assentam depois do parse: arquivo parcial não
    // marca a versão como vista pra nunca mais ser relida.
    _vizerFreshMapMtimeMs = stat.mtimeMs;
    _vizerFreshMapSize = stat.size;
    if (raw?.series && typeof raw.series === "object") {
      for (const [k, v] of Object.entries(raw.series)) {
        const tmdb = Number(k), sid = Number(v);
        if (tmdb > 0 && sid > 0 && !_tmdbToSerieIdMap.has(tmdb)) _tmdbToSerieIdMap.set(tmdb, sid);
      }
    }
    if (raw?.movies && typeof raw.movies === "object") {
      for (const [k, v] of Object.entries(raw.movies)) {
        const tmdb = Number(k), mid = Number(v);
        if (tmdb > 0 && mid > 0 && !_tmdbToVizerMovieIdMap.has(tmdb)) _tmdbToVizerMovieIdMap.set(tmdb, mid);
      }
    }
  } catch { /* ignora erro transitório */ }
}

function persistSharedVizerFreshMap(kind: "series" | "movies", tmdb: number, targetId: number): void {
  if (_vizerIsTestEnv || !(tmdb > 0) || !(targetId > 0)) return;
  try {
    let data: { series: Record<string, number>; movies: Record<string, number> } = { series: {}, movies: {} };
    if (fs.existsSync(VIZER_FRESH_MAP_FILE)) {
      try {
        const prev = JSON.parse(fs.readFileSync(VIZER_FRESH_MAP_FILE, "utf8"));
        if (prev?.series && typeof prev.series === "object") data.series = prev.series;
        if (prev?.movies && typeof prev.movies === "object") data.movies = prev.movies;
      } catch {}
    }
    data[kind][String(tmdb)] = targetId;
    // Limita tamanho para evitar crescimento infinito
    for (const bucket of ["series", "movies"] as const) {
      const keys = Object.keys(data[bucket]);
      if (keys.length > 2000) {
        for (const oldKey of keys.slice(0, keys.length - 2000)) delete data[bucket][oldKey];
      }
    }
    fs.mkdirSync(path.dirname(VIZER_FRESH_MAP_FILE), { recursive: true });
    const tmp = `${VIZER_FRESH_MAP_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, VIZER_FRESH_MAP_FILE);
    const persistedStat = fs.statSync(VIZER_FRESH_MAP_FILE);
    _vizerFreshMapMtimeMs = persistedStat.mtimeMs;
    _vizerFreshMapSize = persistedStat.size;
  } catch { /* ignora erro de IO */ }
}

export async function vizerFetchEpisodesList(serieId: number, season: number): Promise<any | null> {
  const key = `${serieId}:${season}`;
  const cached = _vizerEpisodesListCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const data = await vizerFetchJson(`do=episodesList&id=${serieId}&season=${season}&audio=Dublado`, 5000);
  if (data && Array.isArray(data.episodes) && data.episodes.length > 0) {
    if (_vizerEpisodesListCache.size >= 200) _vizerEpisodesListCache.delete(_vizerEpisodesListCache.keys().next().value!);
    _vizerEpisodesListCache.set(key, { data, expiresAt: Date.now() + VIZER_EPISODES_LIST_TTL_MS });
  }
  return data;
}

export async function resolveVizerEpisode(
  tmdbId: number,
  season: number,
  episode: number,
  name?: string
) {
  loadCatalogs();
  syncSharedVizerFreshMap();
  let serieId = _tmdbToSerieIdMap.get(tmdbId);
  if (!serieId) {
    // Conteúdo NOVO (pós-snapshot): descobre ao vivo nas listagens recentes do
    // Vizer antes de desistir (mesmo modelo do scan do encontrei.me).
    await ensureVizerFreshContent("series", name);
    serieId = _tmdbToSerieIdMap.get(tmdbId);
  }
  if (!serieId) return null;

  const data = await vizerFetchEpisodesList(serieId, season);
  if (!data) return null;
  const eps = data.episodes || [];
  if (!eps.length) return null;

  // Match por número E temporada (quando informada); posicional só se o
  // item não tem número parseável — eps[episode-1] cego tocava episódio
  // de outra temporada/índice quando a lista vinha filtrada/deslocada.
  const seasonOk = (e: any) => {
    const epSeason = parseEpisodesListSeason(e);
    return epSeason === null || epSeason === season;
  };
  const positional = eps[episode - 1];
  const target = eps.find((e: any) => parseInt(e.number, 10) === episode && seasonOk(e)) ||
    (positional && !Number.isInteger(parseInt(positional.number, 10)) && seasonOk(positional) ? positional : undefined);
  if (!target) return null;

  const vidMatch = String(target.url || "").match(/-(\d+)\/?$/);
  if (!vidMatch) return null;
  const vid = vidMatch[1];

  const pData = await vizerFetchJson(`do=playerData&id=${vid}`, 3500);
  if (!pData) return null;
  const picked = pickMixdrop(pData);
  if (!picked) return null;
  const { mixdrop, streamtape = null, doodstream = null, byse = null, audio, server_audio } = picked;

  const epObj = {
    episode_id: parseInt(vid, 10),
    serie_id: serieId,
    season,
    episode,
    tmdb_id: tmdbId,
    audio,
    server_audio,
    servers: { mixdrop: mixdrop || "", streamtape: streamtape || "", doodstream: doodstream || "", byse: byse || "" },
    source_url: target.url,
    _fetchedAt: Date.now()
  };

  // CORREÇÃO DE BUG: gravar no _vizerEpisodeIndex (não no _encontreiEpisodeIndex)
  const key = `${tmdbId}:${season}:${episode}`;
  getVizerEpisodeIndex().set(key, epObj);

  // Atualiza temporadas conhecidas
  const curSeasons = getVizerSeriesSeasonsIndex().get(tmdbId) || [];
  if (!curSeasons.includes(season)) {
    getVizerSeriesSeasonsIndex().set(tmdbId, [...curSeasons, season].sort((a, b) => a - b));
  }

  return {
    mixdrop,
    streamtape,
    doodstream,
    byse,
    audio: epObj.audio,
    server_audio,
    server_name: "MixDrop",
    season,
    episode,
    source: "vizer-live",
    mixdrop_vizer: mixdrop,
    mixdrop_encontrei: null,
  };
}

/**
 * Resolve um FILME on-demand no Vizer (espelho de resolveVizerEpisode
 * mas pra filmes em vez de episódios).
 *
 * Fluxo:
 * 1. Carrega mapeamento TMDB → vizer_movie_id (de public/data/vizer-movie-ids.json)
 * 2. AJAX em /do=playerData?id={vizer_movie_id} (fallback duplo de domínio via vizerFetchJson)
 * 3. Extrai apenas mixdrop de servers_dub + servers_leg
 * 4. Salva no _vizerMovieIndex em memória (próxima busca é instantânea)
 *
 * Use case: filme existe no encontrei-catalog mas mixdrop fileId morreu
 * (Mixdrop apagou o arquivo). Esse resolver re-busca o fileId atual do Vizer.
 *
 * @returns { mixdrop, audio, server_name, source: "vizer-live" } ou null.
 */
export async function resolveVizerMovie(tmdbId: number, name?: string) {
  loadVizerMovieIds();
  syncSharedVizerFreshMap();
  let vizerMovieId = _tmdbToVizerMovieIdMap.get(tmdbId);
  if (!vizerMovieId) {
    // Filme NOVO (pós-snapshot): descobre ao vivo nas listagens recentes do Vizer.
    loadCatalogs();
    await ensureVizerFreshContent("movies", name);
    vizerMovieId = _tmdbToVizerMovieIdMap.get(tmdbId);
  }
  if (!vizerMovieId) return null;

  const pData = await vizerFetchJson(
    `do=playerData&id=${vizerMovieId}`,
    5000,
    `/filmes/online/x-${vizerMovieId}/`
  );
  if (!pData) return null;
  const picked = pickMixdrop(pData);
  if (!picked) return null;
  const { mixdrop, streamtape = null, doodstream = null, byse = null, audio, server_audio } = picked;

  const movieObj = {
    video_id: vizerMovieId,
    tmdb_id: tmdbId,
    audio,
    server_audio,
    servers: { mixdrop: mixdrop || "", streamtape: streamtape || "", doodstream: doodstream || "", byse: byse || "" },
    _fetchedAt: Date.now()
  };

  // Cache no índice em memória (próxima busca = instantânea)
  getVizerMovieIndex().set(tmdbId, movieObj);

  return {
    mixdrop,
    streamtape,
    doodstream,
    byse,
    audio: movieObj.audio,
    server_audio,
    server_name: "MixDrop",
    source: "vizer-live",
    mixdrop_vizer: mixdrop,
    mixdrop_encontrei: null,
  };
}

// ──────────────────────────────────────────────────────────────────────────
// REFRESH INCREMENTAL — conteúdo NOVO no Vizer (pós-snapshot do catálogo)
//
// Mesmo modelo do scan do encontrei.me (ambos são espelhos IPS — os ids de
// série/vídeo são os mesmos nos dois sites):
//   1. Varrer as primeiras páginas de listagem (/series/online/, /filmes/online/ e pg/2)
//   2. Item com id NOVO (ausente dos snapshots) = candidato
//   3. A página do item expõe data-tmdb-id="<tmdb>" (série e filme — validado ao vivo)
//   4. Mapeia tmdb → serie_id / vizer_movie_id e segue o fluxo normal
// Diferenças pro encontrei: Vizer não exige cookie de sessão e usa vizerFetchHtml
// com o fallback duplo de domínio (VIZER_DOMAINS) — o scan sobrevive à migração
// .website → .reisen. Valores validados ao vivo em 2026-10-08:
// série Carrie 288673; filme "Sobrenatural: Agora Entre Nós" 1291595 (id 78472).
// ──────────────────────────────────────────────────────────────────────────

const VIZER_FRESH_LISTING_TTL_MS = 2 * 60 * 1000; // estreia entra em minutos: listagem velha não pode esconder título novo por 10min
const VIZER_FRESH_MAX_CANDIDATES = 12;             // proteção: no máx N páginas por scan
let _vizerFreshListing: {
  series: Array<{ slug: string; id: number }>;
  movies: Array<{ slug: string; id: number }>;
  at: number;
} | null = null;
const _vizerFreshTmdbCache = new Map<string, { tmdb: number | null; expires: number }>(); // positivo permanente; null (página falhou/sem tmdb) só 60s — nunca eterno
const _vizerFreshInflight = new Map<string, Promise<void>>();
const _vizerFreshTitleNeg = new Map<string, number>(); // "s:title"/"f:title" → expiresAt
const _vizerKnownSerieIds = new Set<number>();
const _vizerKnownMovieIds = new Set<number>();
let _vizerKnownSetsLoaded = false;

/** Popula os sets de ids já conhecidos (snapshots vizer + SQLite) — 1x por processo. */
function vizerKnownSetsLoad(): void {
  if (_vizerKnownSetsLoaded) return;
  _vizerKnownSetsLoaded = true;
  try {
    loadVizerMovieIds();
    // séries: serie_ids dos episódios do snapshot JSON ou já hidratados via SQLite
    for (const ep of getVizerCatalog()?.episodes || []) {
      const id = Number((ep as any).serie_id);
      if (id > 0) _vizerKnownSerieIds.add(id);
    }
    for (const sid of _tmdbToSerieIdMap.values()) {
      if (sid > 0) _vizerKnownSerieIds.add(sid);
    }
    // filmes: vizer_movie_ids do mapeamento TMDB→vizer (vizer-movie-ids.json)
    for (const vid of _tmdbToVizerMovieIdMap.values()) {
      if (vid > 0) _vizerKnownMovieIds.add(vid);
    }
  } catch { /* snapshot indisponível — segue com sets vazios */ }
}

/** Redirect de aplicação do Vizer (HTTP 200 + {"redirect": ...}):
 *  configurado/adotado segue direto; candidato vizer.<tld> novo só
 *  depois de validar (listagem+busca) e adotar — host fora do padrão
 *  nunca é contactado (anti-SSRF). */
async function configuredVizerRedirect(raw: unknown, base: string): Promise<string | null> {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const target = new URL(raw, base);
    if (target.origin === base) return null;
  } catch { return null; }
  return resolveVizerRedirect(raw, base, { timeoutMs: 8000 });
}

/** Busca textual direta no Vizer (do=buscarContent) para encontrar lançamentos além da página 1. */
/** GET JSON da busca com redirect MANUAL: salto HTTP passa pelo
 *  resolveVizerRedirect (anti-SSRF + adoção de domínio migrado),
 *  igual vizerFetchHtml/checkVizerHealth. Follow automático aqui
 *  seguia pra qualquer host e nunca adotava a migração. */
async function fetchVizerSearchJson(startUrl: string): Promise<{ res: Response; finalUrl: string } | null> {
  let url = startUrl;
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "X-Requested-With": "XMLHttpRequest",
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "Referer": `${new URL(url).origin}/buscar/`,
      },
      signal: AbortSignal.timeout(5000),
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location") || "";
      try { await res.body?.cancel(); } catch {}
      const resolved = await resolveVizerRedirect(location, url, { timeoutMs: 5000 });
      if (!resolved || resolved === url) return null;
      url = resolved;
      continue;
    }
    if (!res.ok) { try { await res.body?.cancel(); } catch {} return null; }
    return { res, finalUrl: url };
  }
  return null;
}

async function vizerSearchLive(
  kind: "series" | "movies",
  title: string
): Promise<Array<{ slug: string; id: number }>> {
  const cleanTitle = title.split(/\s*-\s*(?:T\d|Temporada|\d+ª\s*Temp)/i)[0].trim();
  if (!cleanTitle || cleanTitle.length < 2) return [];

  const searchType = kind === "series" ? "series" : "filmes";
  const queries = [cleanTitle];
  const spacedCamel = cleanTitle.replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
  if (spacedCamel && spacedCamel !== cleanTitle) queries.push(spacedCamel);
  const compact = cleanTitle.replace(/\s+/g, "").trim();
  if (compact && compact !== cleanTitle && !queries.includes(compact)) queries.push(compact);

  const order = getVizerDomainOrder();
  for (const q of queries) {
    for (const base of order) {
      try {
        const url = `${base}/index.php?app=videobox&module=video&controller=index&do=buscarContent&q=${encodeURIComponent(q)}&type=${searchType}`;
        const fetched = await fetchVizerSearchJson(url);
        if (!fetched) continue;
        const res = fetched.res;
        let json = await res.json().catch(() => null);
        let finalUrl = fetched.finalUrl || base;
        const appRedirect = await configuredVizerRedirect(json?.redirect, base);
        if (appRedirect) {
          const fetched2 = await fetchVizerSearchJson(appRedirect);
          if (!fetched2) continue;
          json = await fetched2.res.json().catch(() => null);
          finalUrl = fetched2.finalUrl || appRedirect;
        }
        const html = String(json?.html || "");
        if (!html) continue;
        rememberVizerDomain(finalUrl);
        const links = parseVideoboxSearchLinks(html, kind).filter((it) => encSlugMatchesTitle(it.slug, title));
        if (links.length > 0) return links;
        break; // domínio respondeu JSON válido sem match para essa query -> tenta próxima variação de query
      } catch {
        continue;
      }
    }
  }
  return [];
}

/** HTML GET no Vizer (listagens/páginas de item) com fallback duplo de domínio.
 *  Redirect HTTP nunca é seguido no automático: cada salto passa pelo
 *  resolveVizerRedirect (configurado/adotado direto; candidato novo só
 *  validado+adotado; fora do padrão nunca contactado). */
async function vizerFetchHtml(pagePath: string, timeoutMs: number = 8000): Promise<string | null> {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept": "text/html",
  };
  for (const base of getVizerDomainOrder()) {
    try {
      let url = `${base}${pagePath}`;
      let html: string | null = null;
      let finalUrl = url;
      for (let hop = 0; hop < 4; hop++) {
        const res = await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location") || "";
          try { await res.body?.cancel(); } catch {}
          const resolved = await resolveVizerRedirect(location, url, { timeoutMs });
          if (!resolved || resolved === url) { html = null; break; }
          url = resolved; continue;
        }
        if (!res.ok) { html = null; break; }
        html = await readUpstreamTextWithCap(res).catch(() => null);
        finalUrl = url;
        if (html && html.length < 500 && html.trimStart().startsWith("{")) {
          let redirectRaw: unknown = null;
          try { redirectRaw = JSON.parse(html)?.redirect; } catch { /* não é JSON */ }
          const appRedirect = await configuredVizerRedirect(redirectRaw, new URL(url).origin);
          if (appRedirect && appRedirect !== url) { url = appRedirect; html = null; continue; }
        }
        break;
      }
      if (!html || html.length < 500) continue;
      rememberVizerDomain(finalUrl);
      return html;
    } catch {
      continue; // timeout/erro de rede → próximo domínio
    }
  }
  return null;
}

/** Varrer listagens recentes de séries e filmes do Vizer (cache de 2min). */
async function ensureVizerFreshListing(): Promise<void> {
  if (_vizerFreshListing && Date.now() - _vizerFreshListing.at < VIZER_FRESH_LISTING_TTL_MS) return;
  const series: Array<{ slug: string; id: number }> = [];
  const movies: Array<{ slug: string; id: number }> = [];
  for (const p of ["/series/online/", "/filmes/online/"]) {
    const html = await vizerFetchHtml(p);
    if (!html) continue;
    for (const item of parseVideoboxSearchLinks(html, "series")) {
      if (!series.some(x => x.id === item.id)) series.push(item);
    }
    for (const item of parseVideoboxSearchLinks(html, "movies")) {
      if (!movies.some(x => x.id === item.id)) movies.push(item);
    }
  }
  _vizerFreshListing = { series, movies, at: Date.now() };
}

/**
 * Descobre conteúdo NOVO (pós-snapshot) no Vizer e popula os índices:
 * séries → _tmdbToSerieIdMap (tmdb → serie_id);
 * filmes → _tmdbToVizerMovieIdMap (tmdb → vizer_movie_id) + entrada placeholder
 * em _vizerMovieIndex / _encontreiMovieIndex (espelho IPS).
 */
export async function ensureVizerFreshContent(kind: "series" | "movies", title?: string): Promise<void> {
  const tag = kind === "series" ? "s" : "f";
  const normKey = `${tag}:${encNormTitle(title || "")}`;
  const negExp = _vizerFreshTitleNeg.get(normKey);
  if (title && negExp && Date.now() < negExp) return;
  const inflight = _vizerFreshInflight.get(normKey);
  if (inflight) return inflight;

  const work = (async () => {
    try {
      loadCatalogs();
      vizerKnownSetsLoad();
      const known = kind === "series" ? _vizerKnownSerieIds : _vizerKnownMovieIds;

      let rawItems: Array<{ slug: string; id: number }> = [];
      if (title && title.trim().length >= 2) {
        rawItems = await vizerSearchLive(kind, title);
      }
      if (rawItems.length === 0) {
        await ensureVizerFreshListing();
        rawItems = _vizerFreshListing
          ? (kind === "series" ? _vizerFreshListing.series : _vizerFreshListing.movies)
          : [];
      }

      const candidates = rawItems.filter(it => {
        if (known.has(it.id)) return false;                               // já no snapshot
        const cachedTmdb = _vizerFreshTmdbCache.get(`${tag}:${it.slug}`); if (cachedTmdb && cachedTmdb.expires > Date.now()) return false; // já resolvido (null expira em 60s)
        return encSlugMatchesTitle(it.slug, title);                       // sem título: bounded
      }).slice(0, VIZER_FRESH_MAX_CANDIDATES);

      let mappedCount = 0;
      for (const it of candidates) {
        const cacheKey = `${tag}:${it.slug}`;
        const pagePath = kind === "series"
          ? `/series/online/${it.slug}-${it.id}/`
          : `/filmes/online/${it.slug}-${it.id}/`;
        const html = await vizerFetchHtml(pagePath);
        if (!html) {
          _vizerFreshTmdbCache.set(cacheKey, { tmdb: null, expires: Date.now() + 60000 });
          continue;
        }
        const tm = html.match(/data-tmdb-id="(\d+)"/);
        const tmdb = tm ? parseInt(tm[1], 10) : 0;
        _vizerFreshTmdbCache.set(cacheKey, { tmdb: tmdb || null, expires: tmdb ? Infinity : Date.now() + 60000 });
        if (!tmdb) continue;
        mappedCount++;

        if (kind === "series") {
          if (!_tmdbToSerieIdMap.has(tmdb)) {
            _tmdbToSerieIdMap.set(tmdb, it.id);
            persistSharedVizerFreshMap("series", tmdb, it.id);
            console.log(`[vizer-fresh] Série nova mapeada: tmdb=${tmdb} → serie_id=${it.id} (${it.slug})`);
          }
        } else {
          if (!_tmdbToVizerMovieIdMap.has(tmdb)) {
            _tmdbToVizerMovieIdMap.set(tmdb, it.id);
            persistSharedVizerFreshMap("movies", tmdb, it.id);
            console.log(`[vizer-fresh] Filme novo mapeado: tmdb=${tmdb} → vizer_movie_id=${it.id} (${it.slug})`);
          }
          if (!getVizerMovieIndex().has(tmdb)) {
            getVizerMovieIndex().set(tmdb, {
              video_id: it.id,
              tmdb_id: tmdb,
              title: it.slug.replace(/-/g, " "),
              servers: {},
              _fetchedAt: Date.now(),
            } as any);
          }
          if (!getEncontreiMovieIndex().has(tmdb)) {
            getEncontreiMovieIndex().set(tmdb, {
              video_id: it.id,
              tmdb_id: tmdb,
              title: it.slug.replace(/-/g, " "),
              servers: {},
              _fetchedAt: Date.now(),
            } as any);
          }
        }
      }

      if (title && mappedCount === 0 && rawItems.length === 0) {
        _vizerFreshTitleNeg.set(normKey, Date.now() + ENC_NEG_TTL_MS);
      }
    } catch (e: any) {
      console.warn("[vizer-fresh] Erro no scan incremental:", e?.message || e);
    } finally {
      _vizerFreshInflight.delete(normKey);
    }
  })();

  _vizerFreshInflight.set(normKey, work);
  return work;
}
