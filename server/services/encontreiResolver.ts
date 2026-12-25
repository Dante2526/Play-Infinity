// Resolver live do encontrei.me extraído de encontreiLookup.ts (refatoração
// Fase 4, sem mudança de comportamento). Circuit breaker do cookie,
// in-flight/negative cache e estado de fresh/known-sets são singleton de
// módulo deste arquivo; índices de catálogo vêm do catalogueStore (dono
// único). A dependência cruzada ensureEncontreiFreshContent →
// ensureVizerFreshContent é import entre services, sem ciclo de volta
// (vizerResolver não importa este arquivo). encontreiLookup re-exporta as
// funções públicas para preservar imports existentes.
import {
  loadCatalogs,
  getEncontreiMovieIndex,
  getEncontreiEpisodeIndex,
  getEncontreiSeriesSeasonsIndex,
  getEncontreiCatalog,
  tmdbToSerieIdMap as _tmdbToSerieIdMap,
} from "./catalogueStore";
import { parseEpisodesListSeason, parseVideoboxSearchLinks, pickMixdrop, isEncontreiHtmlChallenge, encNormTitle, encSlugMatchesTitle } from "../utils/encontreiParsing";
import { ensureVizerFreshContent } from "./vizerResolver";
import { readTextWithCap } from "../utils/httpSecurity";

// Corpo upstream com teto: excedeu lança (transitório p/ os catch dos
// chamadores) em vez de baixar HTML gigante sem limite na VPS de 1GB.
async function readUpstreamTextWithCap(res: Response, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const { text, exceeded } = await readTextWithCap(res, maxBytes);
  if (exceeded) throw new Error("upstream_body_too_large");
  return text;
}


// ──────────────────────────────────────────────────────────────────────────
// Resolver AJAX live do encontrei.me (cookie de sessão obrigatório)
//   - Circuit breaker 10min quando cookie expira (redirect 301/302 ou non-JSON)
//   - Dedup de chamadas concorrentes via _encInflight
//   - Negative cache 3min via _encNeg (só falhas; acertos vão pro índice persistente)
//   - fetch com AbortController 4s em todas as chamadas
// ──────────────────────────────────────────────────────────────────────────
export const ENC_BASE = "https://encontrei.me";
export const ENC_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const ENC_NEG_TTL_MS = 60 * 1000;          // negative cache 60s: episódio de estreia entra a qualquer minuto
const ENC_BREAKER_MS = 10 * 60 * 1000;    // circuit breaker 10 min
const ENC_FETCH_TIMEOUT_MS = 4000;        // 4s timeout em cada fetch

let _encCookieDownUntil = 0;
const _encInflight = new Map<string, Promise<any>>();
const _encNeg = new Map<string, number>();
function setEncNeg(key: string) {
  if (_encNeg.has(key)) _encNeg.delete(key);
  while (_encNeg.size >= 2000) _encNeg.delete(_encNeg.keys().next().value!);
  _encNeg.set(key, Date.now() + ENC_NEG_TTL_MS);
}

/** fetch com timeout (AbortController) — evita requisição pendurada prender o once() */
function fetchWithTimeout(
  url: string,
  opts: RequestInit = {},
  ms: number = ENC_FETCH_TIMEOUT_MS
): Promise<Response> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  if (typeof (t as any)?.unref === "function") (t as any).unref();
  // Sem clearTimeout nos headers: o deadline cobre também a leitura do
  // corpo (.json/.text do chamador) — corpo pingando/pendurado segurava
  // o once() pra sempre e todo lookup igual nascia morto.
  return fetch(url, { ...opts, signal: ctrl.signal });
}

/** Dedup de chamadas concorrentes + negative cache 60s para falhas */
export async function once<T>(
  key: string,
  fn: () => Promise<T | null>,
): Promise<T | null> {
  // 1) negative cache?
  const negExp = _encNeg.get(key);
  if (negExp && Date.now() < negExp) return null;
  // 2) já tem chamada em voo para essa chave?
  const existing = _encInflight.get(key);
  if (existing) return existing as Promise<T | null>;
  // 3) dispara nova chamada
  const p = (async () => {
    try {
      const r = await fn();
      if (r === null) setEncNeg(key);
      return r;
    } catch (e) {
      setEncNeg(key);
      throw e;
    } finally {
      _encInflight.delete(key);
    }
  })();
  _encInflight.set(key, p);
  return p;
}

/** Leitura atual do circuit breaker do cookie (a rota /api/catalog-season
 *  consulta o valor vigente a cada request, como fazia com a variável). */
export function getEncCookieDownUntil(): number {
  return _encCookieDownUntil;
}

// ──────────────────────────────────────────────────────────────────────────
// RESOLVER AJAX LIVE DO ENCONTREI.ME (cookie de sessão obrigatório)
//
// resolveEncontreiEpisode(tmdbId, season, episode):
//   1. serie_id = _tmdbToSerieIdMap.get(tmdbId)            // catálogo já populou
//   2. AJAX episodesList(serie_id, season, "Dublado")      // descobre episode_id
//   3. AJAX playerData(episode_id)                          // pega servers_dub|leg
//   4. pickMixdrop(servers)                                 // extrai só mixdrop
//   5. grava em _encontreiEpisodeIndex com formato alinhado ao catálogo
//
// resolveEncontreiMovie(tmdbId):
//   video_id vem direto de _encontreiMovieIndex.get(tmdbId).video_id (catálogo)
//   Não tem episodesList pra filme — chama playerData direto.
// ──────────────────────────────────────────────────────────────────────────

/** Faz AJAX pro encontrei.me com cookie. Detecta cookie expirado via redirect 301/302
 *  ou content-type não-JSON, e ativa circuit breaker 10min nesses casos. */
export async function encontreiPlayerData(id: number): Promise<any | null> {
  const cookie = (process.env.ENCONTREI_COOKIE || "").trim();
  if (!cookie) {
    if (!_encCookieWarned) {
      console.warn("[encontrei-live] ENCONTREI_COOKIE não configurado — resolver live desativado");
      _encCookieWarned = true;
    }
    return null;
  }
  if (Date.now() < _encCookieDownUntil) return null;

  const url = `${ENC_BASE}/index.php?app=videobox&module=video&controller=view&do=playerData&id=${id}`;
  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": ENC_UA,
        "Cookie": cookie,
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": `${ENC_BASE}/`,
      },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      console.error("[encontrei-live] cookie expirado (redirect) — pausando 10min");
      _encCookieDownUntil = Date.now() + ENC_BREAKER_MS;
      return null;
    }
    if (!res.ok) {
      console.warn(`[encontrei-live] HTTP ${res.status} para video_id=${id}`);
      return null;
    }
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("json") && !ct.includes("javascript")) {
      console.error("[encontrei-live] resposta não-JSON — cookie inválido, pausando 10min");
      _encCookieDownUntil = Date.now() + ENC_BREAKER_MS;
      return null;
    }
    return await res.json();
  } catch (e: any) {
    if (e?.name === "AbortError") {
      console.warn(`[encontrei-live] timeout para video_id=${id}`);
    } else {
      console.error(`[encontrei-live] erro de rede para video_id=${id}:`, e?.message || e);
    }
    return null;
  }
}
let _encCookieWarned = false;

/**
 * Exporta o estado do circuit breaker do encontrei.me live resolver.
 * Usado pelo endpoint /api/admin/encontrei-status pra alertar no painel admin
 * quando o cookie expira (redirect 301/302 ou non-JSON do encontrei.me).
 */
export function getEncontreiResolverStatus() {
  const cookieConfigured = !!(process.env.ENCONTREI_COOKIE || "").trim();
  const now = Date.now();
  const breakerActive = now < _encCookieDownUntil;
  const breakerMsRemaining = breakerActive ? (_encCookieDownUntil - now) : 0;
  return {
    cookieConfigured,
    breakerActive,
    breakerUntil: _encCookieDownUntil,
    breakerMsRemaining,
    inflightCount: _encInflight.size,
    negativeCacheCount: _encNeg.size,
    cookieSource: cookieConfigured ? "ENCONTREI_COOKIE env" : "not_set",
  };
}

/** Faz AJAX episodesList no encontrei.me e devolve o episode_id da temporada/episódio.
 *  Copia o parsing do resolveVizerEpisode (ambos são IPS, mesmo formato provavel). */
export async function encontreiEpisodeId(
  serieId: number,
  season: number,
  episode: number,
  strict = false,
): Promise<number | null> {
  if (Date.now() < _encCookieDownUntil) return null;
  const cookie = (process.env.ENCONTREI_COOKIE || "").trim();
  if (!cookie) return null;

  const url = `${ENC_BASE}/index.php?app=videobox&module=video&controller=view`
            + `&do=episodesList&id=${serieId}&season=${season}&audio=Dublado`;
  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        "User-Agent": ENC_UA,
        "Cookie": cookie,
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "X-Requested-With": "XMLHttpRequest",
      },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      _encCookieDownUntil = Date.now() + ENC_BREAKER_MS;
      return null;
    }
    if (!res.ok) return null;
    const json: any = await res.json();
    const eps: any[] = Array.isArray(json?.episodes) ? json.episodes
              : Array.isArray(json) ? json
              : Array.isArray(json?.[season]) ? json[season]
              : [];
    if (!eps.length) return null;

    // Mesma lógica do resolveVizerEpisode: match por e.number, validando temporada quando informada
    // no campo ou no padrão NxM da URL (sem assumir T1 quando ausente, o que quebrava T2+).
    const matchesSeason = (e: any) => {
      const epSeason = parseEpisodesListSeason(e);
      return epSeason === null || epSeason === season;
    };
    const target = eps.find((e: any) => parseInt(e.number, 10) === episode && matchesSeason(e))
      || (strict ? undefined : (eps[episode - 1] && matchesSeason(eps[episode - 1]) ? eps[episode - 1] : undefined));

    if (!target) {
      // Mapeamento contínuo TMDB (ex.: Tokyo Revengers S1E25..E58 -> T2 E1..13, T3 E1..13, T4 E1..8):
      // quando o TMDB agrupa todas as temporadas dentro de S1 mas o encontrei.me divide
      // em temporadas reais (S1, S2, S3, S4...), caminha pelas temporadas seguintes somando
      // o maior número de episódio de cada temporada até achar o par (sNum, relEp) exato.
      if (season === 1) {
        const s1Valid = eps.filter(matchesSeason);
        const maxEpInS1 = s1Valid.reduce((acc, e) => Math.max(acc, parseInt(e.number, 10) || 0), 0);
        if (maxEpInS1 > 0 && episode > maxEpInS1) {
          let offset = maxEpInS1;
          for (let sNum = 2; sNum <= 8; sNum++) {
            if (Date.now() < _encCookieDownUntil) break;
            const nextUrl = `${ENC_BASE}/index.php?app=videobox&module=video&controller=view`
              + `&do=episodesList&id=${serieId}&season=${sNum}&audio=Dublado`;
            const nextRes = await fetchWithTimeout(nextUrl, {
              headers: {
                "User-Agent": ENC_UA,
                "Cookie": cookie,
                "Accept": "application/json, text/javascript, */*; q=0.01",
                "X-Requested-With": "XMLHttpRequest",
              },
              redirect: "manual",
            }).catch(() => null);
            if (!nextRes) break;
            if (nextRes.status >= 300 && nextRes.status < 400) {
              _encCookieDownUntil = Date.now() + ENC_BREAKER_MS;
              break;
            }
            if (!nextRes.ok) break;
            const nextJson: any = await nextRes.json().catch(() => null);
            const nextEps: any[] = Array.isArray(nextJson?.episodes) ? nextJson.episodes
              : Array.isArray(nextJson) ? nextJson
              : Array.isArray(nextJson?.[sNum]) ? nextJson[sNum]
              : [];
            const validNext = nextEps.filter((e: any) => {
              const epSeason = parseEpisodesListSeason(e);
              return epSeason === null || epSeason === sNum;
            });
            const maxInSeason = validNext.reduce((acc, e) => Math.max(acc, parseInt(e.number, 10) || 0), 0);
            if (maxInSeason <= 0) break;
            if (episode <= offset + maxInSeason) {
              const relEp = episode - offset;
              const relTarget = validNext.find((e: any) => parseInt(e.number, 10) === relEp);
              if (relTarget) {
                console.log(`[encontrei-live] Mapeamento contínuo TMDB: serie=${serieId} S1E${episode} -> S${sNum}E${relEp}`);
                const mRel = String(relTarget.url || "").match(/-(\d+)\/?$/);
                if (mRel) return parseInt(mRel[1], 10);
                if (relTarget.id) return parseInt(relTarget.id, 10);
                if (relTarget.episode_id) return parseInt(relTarget.episode_id, 10);
              }
              return null;
            }
            offset += maxInSeason;
          }
        }
      }
      const mismatch = eps.find((e: any) => parseInt(e.number, 10) === episode);
      if (mismatch) {
        const mismatchSeason = parseEpisodesListSeason(mismatch);
        if (mismatchSeason !== null && mismatchSeason !== season) {
          console.warn(`[encontrei-live] Episódio ${episode} encontrado mas pertence à temporada ${mismatchSeason}, não ${season}. Ignorando.`);
        }
      }
      return null;
    }

    // Extrai o episode_id de target.url com /-(\d+)\/?$/
    const m = String(target.url || "").match(/-(\d+)\/?$/);
    if (m) return parseInt(m[1], 10);
    if (target.id) return parseInt(target.id, 10);
    if (target.episode_id) return parseInt(target.episode_id, 10);
    return null;
  } catch (e: any) {
    if (e?.name === "AbortError") {
      console.warn(`[encontrei-live] timeout em episodesList(serie=${serieId}, s${season}e${episode})`);
    } else {
      console.error(`[encontrei-live] erro em episodesList(serie=${serieId}):`, e?.message || e);
    }
    return null;
  }
}

// ──────────────────────────────────────────────────────────────────────────
// REFRESH INCREMENTAL — conteúdo NOVO no encontrei.me (pós-snapshot do catálogo)
// ──────────────────────────────────────────────────────────────────────────

const ENC_FRESH_LISTING_TTL_MS = 2 * 60 * 1000; // estreia entra em minutos: listagem velha não pode esconder título novo por 10min
const ENC_FRESH_MAX_CANDIDATES = 12;             // proteção: no máx N páginas por scan
let _encHtmlChallengeUntil = 0;
let _encFreshListing: {
  series: Array<{ slug: string; id: number }>;
  movies: Array<{ slug: string; id: number }>;
  at: number;
} | null = null;
const _encFreshTmdbCache = new Map<string, { tmdb: number | null; expires: number }>(); // positivo permanente; null (página falhou/sem tmdb) só 60s — nunca eterno
const _encFreshInflight = new Map<string, Promise<void>>();
const _encKnownSerieIds = new Set<number>();
const _encKnownMovieIds = new Set<number>();
let _encKnownSetsLoaded = false;

/** Popula os sets de ids já conhecidos (catálogo snapshot + SQLite) — 1x por processo. */
function encKnownSetsLoad(): void {
  if (_encKnownSetsLoaded) return;
  _encKnownSetsLoaded = true;
  try {
    const cat = getEncontreiCatalog()?.value;
    for (const s of cat?.series || []) {
      const id = Number(s.serie_id);
      if (id > 0) _encKnownSerieIds.add(id);
    }
    for (const sid of _tmdbToSerieIdMap.values()) {
      if (sid > 0) _encKnownSerieIds.add(sid);
    }
    for (const mv of cat?.movies || []) {
      const id = Number(mv.video_id);
      if (id > 0) _encKnownMovieIds.add(id);
    }
  } catch { /* snapshot indisponível — segue com sets vazios */ }
}

/** HTML GET no encontrei.me com cookie + detector de challenge HTML (preserva AJAX). */
async function encontreiGetHtml(path: string): Promise<string | null> {
  const cookie = (process.env.ENCONTREI_COOKIE || "").trim();
  if (!cookie) return null;
  if (Date.now() < _encCookieDownUntil || Date.now() < _encHtmlChallengeUntil) return null;
  try {
    const res = await fetchWithTimeout(`${ENC_BASE}${path}`, {
      headers: {
        "User-Agent": ENC_UA,
        "Cookie": cookie,
        "Accept": "text/html",
        "Referer": `${ENC_BASE}/`,
      },
      redirect: "manual",
    });
    if (res.status >= 300 && res.status < 400) {
      console.error("[encontrei-fresh] cookie expirado (redirect) — pausando 10min");
      _encCookieDownUntil = Date.now() + ENC_BREAKER_MS;
      return null;
    }
    if (!res.ok) return null;
    const html = await readUpstreamTextWithCap(res);
    if (isEncontreiHtmlChallenge(html)) {
      console.warn("[encontrei-fresh] listagem HTML bloqueada por wcchallenge/Discord — usando fallback Vizer (AJAX preservado)");
      _encHtmlChallengeUntil = Date.now() + ENC_BREAKER_MS;
      return null;
    }
    return html;
  } catch {
    return null;
  }
}

/** Varrer listagens recentes de séries e filmes (cache de 2min). */
async function ensureEncontreiFreshListing(): Promise<void> {
  if (Date.now() < _encHtmlChallengeUntil) return;
  if (_encFreshListing && Date.now() - _encFreshListing.at < ENC_FRESH_LISTING_TTL_MS) return;
  const series: Array<{ slug: string; id: number }> = [];
  const movies: Array<{ slug: string; id: number }> = [];
  for (const p of ["/series/online/", "/filmes/online/"]) {
    if (Date.now() < _encHtmlChallengeUntil) break;
    const html = await encontreiGetHtml(p);
    if (!html) continue;
    for (const item of parseVideoboxSearchLinks(html, "series")) {
      if (!series.some(x => x.id === item.id)) series.push(item);
    }
    for (const item of parseVideoboxSearchLinks(html, "movies")) {
      if (!movies.some(x => x.id === item.id)) movies.push(item);
    }
  }
  if (series.length > 0 || movies.length > 0) {
    _encFreshListing = { series, movies, at: Date.now() };
  }
}

/**
 * Descobre conteúdo NOVO (pós-snapshot) e popula os índices:
 * séries → _tmdbToSerieIdMap (tmdb → serie_id);
 * filmes → _encontreiMovieIndex (entrada com video_id; servers resolvidos depois).
 * Se HTML do encontrei.me estiver bloqueado por wcchallenge ou sem match, usa o
 * espelho Vizer (do=buscarContent) para mapear o mesmo ID IPS e liberar o AJAX.
 */
export async function ensureEncontreiFreshContent(kind: "series" | "movies", title?: string): Promise<void> {
  const tag = kind === "series" ? "s" : "f";
  const normKey = `${tag}:${encNormTitle(title || "")}`;
  const inflight = _encFreshInflight.get(normKey);
  if (inflight) return inflight;

  const work = (async () => {
    let mappedCount = 0;
    try {
      encKnownSetsLoad();
      if (Date.now() >= _encHtmlChallengeUntil) {
        await ensureEncontreiFreshListing();
      }

      if (_encFreshListing && Date.now() >= _encHtmlChallengeUntil) {
        const known = kind === "series" ? _encKnownSerieIds : _encKnownMovieIds;
        const items = kind === "series" ? _encFreshListing.series : _encFreshListing.movies;

        const candidates = items.filter(it => {
          if (known.has(it.id)) return false;                           // já no snapshot
          const cachedTmdb = _encFreshTmdbCache.get(`${tag}:${it.slug}`); if (cachedTmdb && cachedTmdb.expires > Date.now()) return false; // já resolvido (null expira em 60s)
          return encSlugMatchesTitle(it.slug, title);                   // sem título: bounded
        }).slice(0, ENC_FRESH_MAX_CANDIDATES);

        for (const it of candidates) {
          const cacheKey = `${tag}:${it.slug}`;
          const pagePath = kind === "series"
            ? `/series/online/${it.slug}-${it.id}/`
            : `/filmes/online/${it.slug}-${it.id}/`;
          const html = await encontreiGetHtml(pagePath);
          if (!html) {
            _encFreshTmdbCache.set(cacheKey, { tmdb: null, expires: Date.now() + 60000 });
            continue;
          }
          const tm = html.match(/data-tmdb-id="(\d+)"/);
          const tmdb = tm ? parseInt(tm[1], 10) : 0;
          _encFreshTmdbCache.set(cacheKey, { tmdb: tmdb || null, expires: tmdb ? Infinity : Date.now() + 60000 });
          if (!tmdb) continue;
          mappedCount++;

          if (kind === "series") {
            if (!_tmdbToSerieIdMap.has(tmdb)) {
              _tmdbToSerieIdMap.set(tmdb, it.id);
              console.log(`[encontrei-fresh] Série nova mapeada: tmdb=${tmdb} → serie_id=${it.id} (${it.slug})`);
            }
          } else {
            if (!getEncontreiMovieIndex().has(tmdb)) {
              getEncontreiMovieIndex().set(tmdb, {
                video_id: it.id,
                tmdb_id: tmdb,
                title: it.slug.replace(/-/g, " "),
                servers: {},
                _fetchedAt: Date.now(),
              } as any);
              console.log(`[encontrei-fresh] Filme novo mapeado: tmdb=${tmdb} → video_id=${it.id} (${it.slug})`);
            }
          }
        }
      }

      if (mappedCount === 0 && title) {
        await ensureVizerFreshContent(kind, title);
      }
    } catch (e: any) {
      console.warn("[encontrei-fresh] Erro no scan incremental:", e?.message || e);
    } finally {
      _encFreshInflight.delete(normKey);
    }
  })();

  _encFreshInflight.set(normKey, work);
  return work;
}

/** Resolve episódio no encontrei.me live (cookie necessário). */
export async function resolveEncontreiEpisode(
  tmdbId: number,
  season: number,
  episode: number,
  name?: string,
): Promise<{
  mixdrop: string;
  mixdrop_encontrei: string;
  mixdrop_vizer: null;
  streamtape?: string | null;
  doodstream?: string | null;
  audio: string;
  server_name: string;
  season: number;
  episode: number;
  source: string;
} | null> {
  loadCatalogs();
  // CORREÇÃO: _tmdbToSerieIdMap é Map<number, number> (chave numérica, sem prefixo)
  let serieId = _tmdbToSerieIdMap.get(tmdbId);
  if (!serieId) {
    // Conteúdo NOVO (lançado após o snapshot do catálogo): descobre ao vivo
    // nas listagens recentes do site antes de desistir. Caso real: Carrie a
    // Estranha (288673, estreou 07/10/2026 — snapshot era de 22/09/2026).
    await ensureEncontreiFreshContent("series", name);
    serieId = _tmdbToSerieIdMap.get(tmdbId);
  }
  if (!serieId) return null;

  // CORREÇÃO: chave alinhada com catálogo — "${tmdbId}:${season}:${episode}" sem prefixo "enc:"
  const key = `${tmdbId}:${season}:${episode}`;
  return once(key, async () => {
    const epId = await encontreiEpisodeId(serieId, season, episode);
    if (!epId) return null;
    const data = await encontreiPlayerData(epId);
    if (!data) return null;
    const picked = pickMixdrop(data);
    if (!picked) return null;

    // CORREÇÃO: formato alinhado ao catálogo — episode_id, serie_id, season, episode,
    // tmdb_id, audio, servers:{mixdrop, streamtape}, _fetchedAt
    getEncontreiEpisodeIndex().set(key, {
      episode_id: epId,
      serie_id: serieId,
      season,
      episode,
      tmdb_id: tmdbId,
      audio: picked.audio,
      server_audio: picked.server_audio,
      servers: { mixdrop: picked.mixdrop, streamtape: picked.streamtape || "", doodstream: picked.doodstream || "", byse: picked.byse || "" },
      source_url: `${ENC_BASE}/episodios/online/`,
      _fetchedAt: Date.now(),
    });

    // Atualiza temporadas conhecidas (no índice encontrei, que é lido em /api/series-seasons-available)
    const curSeasons = getEncontreiSeriesSeasonsIndex().get(tmdbId) || [];
    if (!curSeasons.includes(season)) {
      getEncontreiSeriesSeasonsIndex().set(tmdbId, [...curSeasons, season].sort((a, b) => a - b));
    }

    return {
      mixdrop: picked.mixdrop,
      streamtape: picked.streamtape || null,
      doodstream: picked.doodstream || null,
      byse: picked.byse || null,
      mixdrop_encontrei: picked.mixdrop,
      mixdrop_vizer: null,
      audio: picked.audio,
      server_audio: picked.server_audio,
      server_name: "MixDrop",
      season,
      episode,
      source: "encontrei-live",
    };
  });
}

/** Resolve filme no encontrei.me live (cookie necessário).
 *  video_id vem direto do catálogo _encontreiMovieIndex.get(tmdbId).video_id. */
export async function resolveEncontreiMovie(tmdbId: number, name?: string): Promise<{
  mixdrop: string;
  mixdrop_encontrei: string;
  mixdrop_vizer: null;
  streamtape?: string | null;
  doodstream?: string | null;
  byse?: string | null;
  audio: string;
  server_name: string;
  source: string;
} | null> {
  loadCatalogs();
  let entry = getEncontreiMovieIndex().get(tmdbId);
  if (!entry) {
    // Filme NOVO (pós-snapshot): descobre ao vivo nas listagens recentes.
    await ensureEncontreiFreshContent("movies", name);
    entry = getEncontreiMovieIndex().get(tmdbId);
  }
  if (!entry) return null;
  const videoId = entry.video_id || entry.episode_id;
  if (!videoId) return null;

  return once(`movie:${tmdbId}`, async () => {
    const data = await encontreiPlayerData(videoId);
    if (!data) return null;
    const picked = pickMixdrop(data);
    if (!picked) return null;

    // Fresco vence stale: entrada antiga só preenche provedor que o
    // playerData novo não trouxe (antes ...(entry.servers) por último
    // ressuscitava fileId morto por cima do recém-resolvido).
    const freshServers = { mixdrop: picked.mixdrop, streamtape: picked.streamtape || "", doodstream: picked.doodstream || "", byse: picked.byse || "" };
    const mergedServers: Record<string, string> = { ...(entry.servers || {}) };
    for (const [provider, fileId] of Object.entries(freshServers)) if (fileId) mergedServers[provider] = fileId;
    getEncontreiMovieIndex().set(tmdbId, {
      ...entry,
      audio: picked.audio,
      server_audio: { ...(entry.server_audio || {}), ...picked.server_audio },
      servers: mergedServers,
      _fetchedAt: Date.now(),
    });

    return {
      mixdrop: picked.mixdrop,
      streamtape: picked.streamtape || null,
      doodstream: picked.doodstream || null,
      byse: picked.byse || null,
      mixdrop_encontrei: picked.mixdrop,
      mixdrop_vizer: null,
      audio: picked.audio,
      server_audio: picked.server_audio,
      server_name: "MixDrop",
      source: "encontrei-live",
    };
  });
}
