// Fontes/status dos catálogos Vizer/Encontrei extraídos de
// encontreiLookup.ts (refatoração Fase 4, sem mudança de comportamento).
// Caches de fontes e de servidores descobertos ao vivo são singleton de
// módulo deste arquivo; resolvers live vêm de vizerResolver/
// encontreiResolver e os índices do catalogueStore (dono único).
// encontreiLookup re-exporta as funções públicas para preservar imports
// existentes.
import { isServerBlacklisted } from "../../src/data/serverBlacklist";
import { extractStreamberryCatalogIds, fetchStreamberryPlayers, isLuluEmbedUrl, isVidaraEmbedUrl, peekStreamberryPlayers, peekStreamberryStream, type StreamberryPlayerEntry } from "./streamberryResolver";
import { peekVipMovieCheck, peekVipSeasonCheck, peekWatchPlayerMovieCheck } from "./playbackChecks";
import { getAnidigitalStore } from "./anidigitalSqliteStore";
import { getMeusAnimesStore } from "./meusanimesSqliteStore";
import { peekMeusAnimesCache } from "./meusanimesResolver";
import {
  loadCatalogs,
  getEncontreiMovieIndex,
  getEncontreiEpisodeIndex,
  getEncontreiSeriesSeasonsIndex,
  getVizerMovieIndex,
  getVizerEpisodeIndex,
  getVizerSeriesSeasonsIndex,
  tmdbToSerieIdMap as _tmdbToSerieIdMap,
} from "./catalogueStore";
import { getSaimoStore } from "./saimoSqliteStore";
import { cleanCatalogFileId } from "../utils/encontreiParsing";
import { createSharedFileCache } from "./sharedFileCache";
import { resolveEncontreiEpisode, resolveEncontreiMovie, ensureEncontreiFreshContent, encontreiPlayerData, encontreiEpisodeId } from "./encontreiResolver";
import { resolveVizerEpisode, resolveVizerMovie, ensureVizerFreshContent, _tmdbToVizerMovieIdMap, loadVizerMovieIds, vizerFetchJson, syncSharedVizerFreshMap, vizerFetchEpisodesList } from "./vizerResolver";

/** Cached catalogue remains useful even when live domain checks fail. */
export function getVizerCatalogStatus() {
  loadCatalogs();
  return { movies: getVizerMovieIndex().size, episodes: getVizerEpisodeIndex().size, series: getVizerSeriesSeasonsIndex().size };
}

/** Catálogo primário (Encontrei: domínio estável, mais filmes). */
export function getEncontreiCatalogStatus() {
  loadCatalogs();
  return { movies: getEncontreiMovieIndex().size, episodes: getEncontreiEpisodeIndex().size, series: getEncontreiSeriesSeasonsIndex().size };
}

/**
 * Hierarquia de catálogo (decisão do dono, 2026-12-26): Encontrei é a
 * fonte primária live (domínio estável, mais filmes); Vizer é só
 * descoberta (estreia/episódio fundo) — o domínio dele troca a cada
 * poucos dias e não pode segurar lookup nem pintar o painel de erro.
 * Vizer live só é consultado quando o primário não resolveu, quando só
 * há áudio não-dublado provado (busca de dublado PT-BR continua) ou em
 * refresh explícito. Cópia local do Vizer já indexada entra sem rede.
 */
export function shouldConsultVizerLive(
  primary: { audio?: string } | null | undefined,
  hasVizerIndexSource: boolean,
  refresh = false,
): boolean {
  if (refresh) return true;
  if (hasVizerIndexSource) return false;
  if (!primary) return true;
  return !/dublad/i.test(primary.audio || '');
}

/**
 * Cópias do mesmo provedor vindas de fontes distintas (Encontrei x
 * Vizer) são candidatas DISTINTAS: fileId diferente = arquivo
 * diferente, e um pode ser placeholder/morto enquanto o outro tem o
 * episódio (Reacher T1E6). Dedup só por fileId idêntico (mesma cópia
 * nas duas fontes), mantendo o melhor áudio provado; ordem estável
 * com dublado primeiro. Nenhuma fonte esconde a outra.
 */
export function mergeCatalogueCopies<T extends { fileId: string; source: string; audio: string }>(
  candidates: Array<T | null | undefined>,
): T[] {
  const audioRank = (audio: string) => /dublad/i.test(audio || '') ? 0 : /legendad/i.test(audio || '') ? 2 : 1;
  const byFileId = new Map<string, T>();
  for (const candidate of candidates) {
    if (!candidate?.fileId) continue;
    const previous = byFileId.get(candidate.fileId);
    if (!previous || audioRank(candidate.audio) < audioRank(previous.audio)) byFileId.set(candidate.fileId, candidate);
  }
  return [...byFileId.values()].sort((a, b) => audioRank(a.audio) - audioRank(b.audio));
}

/** Read both catalogue copies independently, including StreamTape-only entries.
 * A shared lookup avoids duplicate live scans when viewers start together. */
const catalogueMediaSourcePending = new Map<string, Promise<Array<{ fileId: string; source: 'encontrei' | 'vizer'; audio: string }>>>();
const catalogueMediaSourceCache = new Map<string, { expires: number; sources: Array<{ fileId: string; source: 'encontrei' | 'vizer'; audio: string }> }>();
// Admissão dos lookups live: fila cheia é busy transitório, não "sem
// fontes" — [] imediato era indistinguível de ausência e derrubava o
// provedor sob carga. Espera curta por slot (mesmo espírito do pool);
// o slot é transferido ao próximo da fila, sem estourar o teto.
let catalogueLookupSlots = 0;
const catalogueLookupWaiters: Array<() => void> = [];
function acquireCatalogueLookupSlot(): Promise<boolean> {
  if (catalogueLookupSlots < 6) { catalogueLookupSlots++; return Promise.resolve(true); }
  // Fila com teto: rajada além dele falha rápido em vez de acumular
  // waiters (e os closures deles) sem limite.
  if (catalogueLookupWaiters.length >= 32) return Promise.resolve(false);
  return new Promise<boolean>(resolve => {
    let settled = false;
    const waiter = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true); // slot transferido por quem liberou
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const idx = catalogueLookupWaiters.indexOf(waiter);
      if (idx >= 0) catalogueLookupWaiters.splice(idx, 1);
      resolve(false);
    }, 2500);
    catalogueLookupWaiters.push(waiter);
  });
}
/** Busy de discovery: transitório explícito, nunca [] (ausência). */
export function catalogueDiscoveryBusyError(): Error & { busy: boolean; code: string; status: number } {
  return Object.assign(new Error('Catalogue discovery busy'), {
    busy: true, code: 'DISCOVERY_BUSY', status: 429,
  });
}
export function isCatalogueDiscoveryBusy(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' &&
    ((err as any).busy === true || (err as any).code === 'DISCOVERY_BUSY'));
}
function releaseCatalogueLookupSlot() {
  const next = catalogueLookupWaiters.shift();
  if (next) next();
  else catalogueLookupSlots = Math.max(0, catalogueLookupSlots - 1);
}
async function getCatalogueMediaSources(provider: 'streamtape' | 'mixdrop', id: number, season?: number, episode?: number, name?: string, refresh = false) {
  loadCatalogs();
  const tv = season !== undefined && episode !== undefined;
  const epKey = `${id}:${season}:${episode}`;
  const key = `${provider}:${ !tv ? 'movie' : 'tv'}:${id}:${season || 0}:${episode || 0}:${name || ''}`;
  const cached = catalogueMediaSourceCache.get(key);
  const liveKey = tv ? `tv:${id}:${season}:${episode}` : `movie:${id}`;
  // liveDiscovered compartilhado (discovery já paga por outro worker ou
  // pelo getByseSources): MixDrop/StreamTape consultam antes de raspar
  // de novo. refresh=1 fura (force preservado) e re-descobre. Só fileId
  // de catálogo + áudio — nenhum segredo/URL assinada.
  if (!refresh) {
    const live = getLiveDiscoveredProvider(liveKey, provider);
    if (live) {
      const indexSources = (['encontrei', 'vizer'] as const).map(source => {
        const entry = source === 'encontrei'
          ? (tv ? getEncontreiEpisodeIndex().get(epKey) : getEncontreiMovieIndex().get(id))
          : (tv ? getVizerEpisodeIndex().get(epKey) : getVizerMovieIndex().get(id));
        const fileId = cleanCatalogFileId(entry?.servers?.[provider]);
        return fileId ? { fileId, source, audio: entry.server_audio?.[provider] || entry.audio || '' } : null;
      });
      return mergeCatalogueCopies([
        { fileId: live.fileId, source: 'encontrei' as const, audio: live.audio },
        ...indexSources,
        ...(cached && cached.expires > Date.now() ? cached.sources : []),
      ]);
    }
  }
  if (!refresh && cached && cached.expires > Date.now()) {
    const encId = (tv ? getEncontreiEpisodeIndex().get(epKey) : getEncontreiMovieIndex().get(id))?.servers?.[provider];
    const vizId = (tv ? getVizerEpisodeIndex().get(epKey) : getVizerMovieIndex().get(id))?.servers?.[provider];
    const hasNew = (encId && !cached.sources.some(s => s.fileId === encId)) || (vizId && !cached.sources.some(s => s.fileId === vizId));
    if (!hasNew) return cached.sources;
  }
  if (catalogueMediaSourcePending.has(key)) return catalogueMediaSourcePending.get(key)!;
  // Fila cheia/timeout de slot: busy transitório. Retornar [] fazia
  // byse/mixdrop/streamtape tratarem como ausência definitiva
  // (404/negativo) sob carga — quem chama decide como transitório.
  if (!(await acquireCatalogueLookupSlot())) throw catalogueDiscoveryBusyError();
  // Enquanto esperava o slot, outro viewer pode ter iniciado o mesmo lookup.
  if (catalogueMediaSourcePending.has(key)) {
    releaseCatalogueLookupSlot();
    return catalogueMediaSourcePending.get(key)!;
  }
  const pending = (async () => {
    const lookups = [
      { source: 'encontrei' as const, entry: tv ? getEncontreiEpisodeIndex().get(epKey) : getEncontreiMovieIndex().get(id),
        live: () => tv ? resolveEncontreiEpisode(id, season!, episode!, name) : resolveEncontreiMovie(id, name) },
      { source: 'vizer' as const, entry: tv ? getVizerEpisodeIndex().get(epKey) : getVizerMovieIndex().get(id),
        live: () => tv ? resolveVizerEpisode(id, season!, episode!, name) : resolveVizerMovie(id, name) },
    ];
    const runLookup = async (lookup: typeof lookups[number], consultLive = true) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const entry = refresh ? null : lookup.entry;
        const entryId = cleanCatalogFileId(entry?.servers?.[provider]);
        const live = entryId || !consultLive ? null : await Promise.race([
          lookup.live(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 9000); }),
        ]);
        const liveFileId = entryId ? null : cleanCatalogFileId(live?.[provider]);
        const fileId = entryId || liveFileId || cleanCatalogFileId(lookup.entry?.servers?.[provider]);
        return fileId ? { fileId, source: lookup.source, discovered: Boolean(liveFileId), audio: (live as any)?.server_audio?.[provider] || entry?.server_audio?.[provider] || entry?.audio || live?.audio || lookup.entry?.audio || '' } : null;
      } catch { return null; }
      finally { clearTimeout(timer); }
    };
    // Encontrei primário primeiro; Vizer (descoberta) só entra live se o
    // primário não resolveu dublado — domínio trocado/lento do Vizer não
    // segura mais lookup que o Encontrei já resolveu. Cópia local do
    // Vizer segue entrando sem rede como fallback de rotação.
    const primary = await runLookup(lookups[0]);
    const vizerIndexId = cleanCatalogFileId(lookups[1].entry?.servers?.[provider]);
    const vizer = await runLookup(lookups[1], shouldConsultVizerLive(primary, Boolean(vizerIndexId), refresh));
    const found = [primary, vizer].filter((value): value is NonNullable<typeof value> => !!value);
    // Evidência live nova alimenta o liveDiscovered compartilhado (melhor
    // áudio primeiro, PT-BR); fileId só de índice não é pinado por 6h.
    const bestDiscovered = found.filter(value => value.discovered)
      .sort((a, b) => (/dublad/i.test(a.audio) ? 0 : /legendad/i.test(a.audio) ? 2 : 1) - (/dublad/i.test(b.audio) ? 0 : /legendad/i.test(b.audio) ? 2 : 1))[0];
    if (bestDiscovered) {
      setLiveDiscovered(liveKey, { [provider]: bestDiscovered.fileId }, { [provider]: bestDiscovered.audio });
    }
    const sources = mergeCatalogueCopies(found.map(({ fileId, source, audio }) => ({ fileId, source, audio })));
    if (sources.length) {
      if (catalogueMediaSourceCache.size >= 500) catalogueMediaSourceCache.delete(catalogueMediaSourceCache.keys().next().value!);
      catalogueMediaSourceCache.set(key, { expires: Date.now() + 30000, sources });
    }
    return sources;
  })().finally(() => { catalogueMediaSourcePending.delete(key); releaseCatalogueLookupSlot(); });
  catalogueMediaSourcePending.set(key, pending);
  return pending;
}

export const getStreamtapeSources = (id: number, season?: number, episode?: number, name?: string, refresh = false) => getCatalogueMediaSources('streamtape', id, season, episode, name, refresh);
export const getMixdropSources = (id: number, season?: number, episode?: number, name?: string, refresh = false) => getCatalogueMediaSources('mixdrop', id, season, episode, name, refresh);

/**
 * fileIds descobertos via playerData/discovery em runtime, achatados por
 * título:provider (`movie:<id>:mixdrop`, `tv:<id>:<s>:<e>:byse`) e
 * compartilhados entre workers (sobrevive ao reload de 30m dos catálogos
 * .db/.json e ao restart, dentro do TTL). Valor sem segredo: só fileId de
 * catálogo validado + áudio normalizado — nunca URL assinada/cookie/HTML.
 * Achatado pra um provider não sobrescrever o outro na mescla entre
 * workers (last-writer-wins por chave).
 */
const LIVE_DISCOVERED_TTL_MS = 6 * 60 * 60 * 1000;
const LIVE_DISCOVERED_PROVIDERS = ['byse', 'mixdrop', 'streamtape'] as const;
type LiveDiscoveredProvider = typeof LIVE_DISCOVERED_PROVIDERS[number];
interface LiveDiscoveredEntry { fileId: string; audio: string; expiresAt: number }
const liveDiscoveredShared = createSharedFileCache<LiveDiscoveredEntry>({
  name: "live-discovered-cache.json",
  maxEntries: 6000,
  validate: (value): value is LiveDiscoveredEntry => {
    const v = value as LiveDiscoveredEntry | null;
    return !!v && typeof v === "object" && cleanCatalogFileId(v.fileId) === v.fileId &&
      (v.audio === "Dublado" || v.audio === "Legendado" || v.audio === "") &&
      Number.isFinite(v.expiresAt);
  },
});
function getLiveDiscoveredProvider(key: string, provider: LiveDiscoveredProvider): LiveDiscoveredEntry | undefined {
  const entry = liveDiscoveredShared.get(`${key}:${provider}`);
  return entry && entry.expiresAt > Date.now() ? entry : undefined;
}
function getLiveDiscovered(key: string) {
  const servers: Record<string, string> = {};
  const server_audio: Record<string, string> = {};
  for (const provider of LIVE_DISCOVERED_PROVIDERS) {
    const entry = getLiveDiscoveredProvider(key, provider);
    if (entry) { servers[provider] = entry.fileId; server_audio[provider] = entry.audio; }
  }
  return Object.keys(servers).length ? { servers, server_audio } : undefined;
}
function setLiveDiscovered(key: string, servers: Record<string,string>, serverAudio: Record<string,string>) {
  const expiresAt = Date.now() + LIVE_DISCOVERED_TTL_MS;
  for (const provider of LIVE_DISCOVERED_PROVIDERS) {
    const fileId = cleanCatalogFileId(servers[provider]);
    if (!fileId) continue;
    // Áudio normalizado: desconhecido nunca vira Dublado.
    const rawAudio = String(serverAudio[provider] || '');
    const audio = /dublad/i.test(rawAudio) ? "Dublado" : /legendad/i.test(rawAudio) ? "Legendado" : "";
    const prev = getLiveDiscoveredProvider(key, provider);
    // Dedup de escrita: mesma evidência ainda fresca não regrava o arquivo
    // a cada discovery repetida (renova no máximo de hora em hora). Áudio
    // desconhecido/legendado não rebaixa dublado já provado pro mesmo fileId.
    const audioRank = (value: string) => value === "Dublado" ? 0 : value === "Legendado" ? 2 : 1;
    if (prev && prev.fileId === fileId && audioRank(prev.audio) <= audioRank(audio) &&
        prev.expiresAt > expiresAt - 60 * 60 * 1000) continue;
    liveDiscoveredShared.set(`${key}:${provider}`, { fileId, audio, expiresAt }, expiresAt);
  }
}

/**
 * Presença registrada sem rede nova: evidência de conteúdo que o backend já
 * obteve em outro caminho (discovery Streamberry já consultada no
 * getByseSources, lookup/health-probe já executado na rota de playback) e
 * que antes era descartada — Vidara/Lulu da discovery, Watch/VIP
 * confirmados por probe. getPlaybackCataloguePresence só LÊ este cache
 * (candidates nunca dispara fetch por causa dele); quem já pagou a consulta
 * registra aqui pra próxima abertura/seletor enxergarem o servidor.
 *
 * Peeks somente-leitura (integração): streamberryResolver
 * e playbackChecks expõem peek* que só leem os caches já pagos (resolução
 * compartilhada entre workers / catálogo / checks VIP-Watch) — nunca fetch.
 * getPlaybackCataloguePresence(id, s, e, name) usa os peeks quando o título
 * é informado (chaves Streamberry incluem o nome), então
 * Vidara/Lulu/Watch/VIP já listam na 1ª abertura se algum caminho
 * anterior resolveu/verificou o título. Negativo/expirado = sem hint
 * (ausência de hint nunca é prova de ausência de conteúdo).
 */
const PRESENCE_SERVER_KEYS = new Set(['srv_byse', 'srv_streamtape', 'srv_mixdrop', 'srv_watchplay', 'srv_vip', 'srv_saimo', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_anidigital', 'srv_meusanimes', 'srv_vidara']);
interface RecordedPresence { audioPriority: number; warmUntil: number; expires: number; at: number }
// Achatado título:servidor (`movie:<id>:srv_vip`) e compartilhado entre
// workers: evidência paga num worker lista no outro sem probe novo. Valor
// sem segredo (prioridade de áudio + timestamps). Tombstone de clear vive
// 2h — mais que o TTL da presença (30min) — pra worker atrasado não
// ressuscitar evidência apagada por indisponibilidade definitiva.
const recordedPresenceShared = createSharedFileCache<RecordedPresence>({
  name: "recorded-presence-cache.json",
  maxEntries: 8000,
  tombstoneTtlMs: 2 * 60 * 60 * 1000,
  validate: (value): value is RecordedPresence => {
    const v = value as RecordedPresence | null;
    return !!v && typeof v === "object" &&
      Number.isInteger(v.audioPriority) && v.audioPriority >= 0 && v.audioPriority <= 2 &&
      Number.isFinite(v.warmUntil) && v.warmUntil >= 0 &&
      Number.isFinite(v.expires) && Number.isFinite(v.at);
  },
});
const presenceLiveKey = (id: number, season?: number, episode?: number) =>
  season !== undefined && episode !== undefined ? `tv:${id}:${season}:${episode}` : `movie:${id}`;
const presenceSharedKey = (id: number, season: number | undefined, episode: number | undefined, serverKey: string) =>
  `${presenceLiveKey(id, season, episode)}:${serverKey}`;

/** Registra evidência já obtida (sem fetch). audioPriority: 0 dublado PT-BR, 1 desconhecido, 2 legendado/original. */
export function recordPlaybackPresence(
  id: number, season: number | undefined, episode: number | undefined, serverKey: string,
  opts: { audioPriority: number; warm?: boolean; ttlMs?: number; warmTtlMs?: number; verifiedAt?: number },
) {
  if (!Number.isInteger(id) || id < 1 || !PRESENCE_SERVER_KEYS.has(serverKey) || isServerBlacklisted(serverKey)) return;
  const now = Date.now();
  const verifiedAt = opts.verifiedAt && Number.isFinite(opts.verifiedAt) ? Math.min(opts.verifiedAt, now) : now;
  const expires = verifiedAt + (opts.ttlMs ?? 30 * 60 * 1000);
  if (expires <= now) return;
  const warmUntil = opts.warm ? verifiedAt + (opts.warmTtlMs ?? 5 * 60 * 1000) : 0;
  const audioPriority = Math.min(2, Math.max(0, Math.round(opts.audioPriority)));
  const sharedKey = presenceSharedKey(id, season, episode, serverKey);
  const previous = recordedPresenceShared.get(sharedKey);
  const previousFresh = previous && previous.expires > now ? previous : undefined;
  // Evidência nova definitiva (legendado=2) rebaixa dub antigo; desconhecido (1) não apaga prova.
  const finalAudioPriority = previousFresh && audioPriority === 1 ? previousFresh.audioPriority : audioPriority;
  const finalWarmUntil = Math.max(previousFresh?.warmUntil || 0, warmUntil);
  const finalExpires = Math.max(previousFresh?.expires || 0, expires);
  // Dedup de escrita: probe repetido com a mesma evidência já registrada
  // (e escrita há <2min) não regrava o arquivo compartilhado inteiro.
  if (previousFresh && previousFresh.audioPriority === finalAudioPriority &&
      previousFresh.warmUntil >= finalWarmUntil && previousFresh.expires >= finalExpires - 60 * 1000 &&
      now - previousFresh.at < 2 * 60 * 1000) return;
  recordedPresenceShared.set(sharedKey, {
    audioPriority: finalAudioPriority,
    warmUntil: finalWarmUntil,
    expires: finalExpires,
    at: now,
  }, finalExpires);
}

/** Indisponibilidade definitiva confirmada apaga a evidência registrada (transitório NÃO chama isto). */
export function clearPlaybackPresence(id: number, season: number | undefined, episode: number | undefined, serverKey: string) {
  if (!Number.isInteger(id) || id < 1 || !PRESENCE_SERVER_KEYS.has(serverKey)) return;
  // Tombstone compartilhado: o outro worker não re-publica a presença
  // apagada no próximo persist dele. Delete repetido é dedupado no cache.
  recordedPresenceShared.delete(presenceSharedKey(id, season, episode, serverKey));
}

/** Vidara/Lulu presentes nos players da discovery Streamberry já consultada (antes descartados). Pura/testável. */
export function streamberryPresenceHints(players: StreamberryPlayerEntry[]): Record<string, { audioPriority: number }> {
  const hints: Record<string, { audioPriority: number }> = {};
  for (const player of players || []) {
    const key = isVidaraEmbedUrl(player.embedUrl) ? 'srv_vidara' : null; // Lulu removido
    if (!key || isServerBlacklisted(player.embedUrl)) continue;
    // PT-BR primeiro: dublado 0, desconhecido 1 (nunca rotulado dublado), legendado 2.
    const audioPriority = player.audio === 'dub' ? 0 : player.audio === 'leg' ? 2 : 1;
    if (!hints[key] || audioPriority < hints[key].audioPriority) hints[key] = { audioPriority };
  }
  return hints;
}

/** Hint do payload AnimesDigital (SQLite): dub/leg por episódio, só com streamUrl https não-blacklisted. Pura/testável. */
export function anidigitalPresenceHint(payload: any): { audioPriority: number; warm: boolean } | null {
  const valid = (choice: any) => Boolean(choice?.streamUrl && /^https:\/\//i.test(String(choice.streamUrl)) && !isServerBlacklisted(String(choice.streamUrl)));
  const hasDub = valid(payload?.dub);
  const hasLeg = valid(payload?.leg);
  if (!hasDub && !hasLeg) return null;
  // warm: a resolução sai do SQLite local (streamUrl já no payload), sem scrape.
  return { audioPriority: hasDub ? 0 : 2, warm: true };
}

/** Hint do payload MeusAnimes (SQLite): dub/leg por episódio/filme, só com URL https não-blacklisted. Pura/testável. */
export function meusanimesPresenceHint(payload: any): { audioPriority: number; warm: boolean } | null {
  const valid = (choice: any) => Boolean(choice?.url && /^https:\/\//i.test(String(choice.url)) && !isServerBlacklisted(String(choice.url)));
  const hasDub = valid(payload?.dub);
  const hasLeg = valid(payload?.leg);
  if (!hasDub && !hasLeg) return null;
  return { audioPriority: hasDub ? 0 : 2, warm: true };
}

/** BYSE discovery keeps audio and exact episode identity independent of MixDrop. */
export async function getByseSources(id: number, season?: number, episode?: number, name?: string, refresh = false) {
  loadCatalogs();
  const tv = season !== undefined && episode !== undefined;
  const key = `${id}:${season}:${episode}`;
  const liveKey = tv ? `tv:${key}` : `movie:${id}`;
  const cachedLive = !refresh ? getLiveDiscovered(liveKey) : undefined;
  const cachedByse = cleanCatalogFileId(cachedLive?.servers?.byse);
  if (cachedByse) {
    // A cópia pinada no liveDiscovered NÃO esconde a cópia da outra
    // fonte: placeholder/morta de um lado cai pra cópia distinta do
    // outro lado ainda dentro do Byse (pool sonda duração de cada
    // fileId). Antes retornava só a pinada e o Vizer nem entrava.
    const indexSources = (['encontrei', 'vizer'] as const).map(source => {
      const entry = source === 'encontrei'
        ? (tv ? getEncontreiEpisodeIndex().get(key) : getEncontreiMovieIndex().get(id))
        : (tv ? getVizerEpisodeIndex().get(key) : getVizerMovieIndex().get(id));
      const fileId = cleanCatalogFileId(entry?.servers?.byse);
      return fileId ? { fileId, source, audio: entry.server_audio?.byse || entry.audio || '' } : null;
    });
    return mergeCatalogueCopies([
      { fileId: cachedByse, audio: cachedLive?.server_audio?.byse || '', source: 'encontrei' as const },
      ...indexSources,
    ]);
  }
  const runSource = async (source: 'encontrei' | 'vizer', consultLive = true) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = async () => {
      const entry = source === 'encontrei' ? (tv ? getEncontreiEpisodeIndex().get(key) : getEncontreiMovieIndex().get(id)) : (tv ? getVizerEpisodeIndex().get(key) : getVizerMovieIndex().get(id));
      const entryByse = cleanCatalogFileId(entry?.servers?.byse);
      if (!refresh && entryByse) return { fileId: entryByse, audio: entry.server_audio?.byse || entry.audio || '', source };
      // Vizer demovido a descoberta: sem consulta live, só a cópia local.
      if (!consultLive) return entryByse ? { fileId: entryByse, audio: entry.server_audio?.byse || entry.audio || '', source } : null;
      let raw: any;
      if (source === 'encontrei') {
        if (tv) {
          if (!_tmdbToSerieIdMap.has(id)) await ensureEncontreiFreshContent('series', name);
          const series = _tmdbToSerieIdMap.get(id); if (!series) return null;
          const video = await encontreiEpisodeId(series, season!, episode!, true); if (!video) return null;
          raw = await encontreiPlayerData(video);
        } else {
          if (!entry) await ensureEncontreiFreshContent('movies', name);
          const movie = getEncontreiMovieIndex().get(id); if (!movie?.video_id) return null;
          raw = await encontreiPlayerData(movie.video_id);
        }
      } else if (tv) {
        syncSharedVizerFreshMap();
        if (!_tmdbToSerieIdMap.has(id)) await ensureVizerFreshContent('series', name);
        const series = _tmdbToSerieIdMap.get(id); if (!series) return null;
        const list = await vizerFetchEpisodesList(series, season!);
        const ep = list?.episodes?.find((x: any) => Number(x.number) === episode);
        const video = String(ep?.url || '').match(/-(\d+)\/?$/)?.[1]; if (!video) return null;
        raw = await vizerFetchJson(`do=playerData&id=${video}`, 5000);
      } else {
        loadVizerMovieIds();
        syncSharedVizerFreshMap();
        if (!_tmdbToVizerMovieIdMap.has(id)) await ensureVizerFreshContent('movies', name);
        const video = _tmdbToVizerMovieIdMap.get(id); if (!video) return null;
        raw = await vizerFetchJson(`do=playerData&id=${video}`, 5000);
      }
      // One playerData discovery supplies hints for all three hosters. Do not
      // perform three independent live scrapes for the same content.
      const liveServers:Record<string,string>={},serverAudio:Record<string,string>={};
      for(const [field,audio] of [['servers_dub','Dublado'],['servers_leg','Legendado']]){
        const value=String(raw?.[field]||'').replace(/&amp;/g,'&');
        for(const provider of ['byse','mixdrop','streamtape']){
          const fileId=cleanCatalogFileId(value.match(new RegExp('(?:^|&)'+provider+'=([a-zA-Z0-9_-]+)','i'))?.[1]);
          if(fileId&&!liveServers[provider]){liveServers[provider]=fileId;serverAudio[provider]=audio;}
        }
      }
      if(Object.keys(liveServers).length){
        const index=source==='encontrei'?(tv?getEncontreiEpisodeIndex():getEncontreiMovieIndex()):(tv?getVizerEpisodeIndex():getVizerMovieIndex());
        const target=index as Map<any,any>,identity=tv?key:id,previous=target.get(identity)||{};
        target.set(identity,{...previous,tmdb_id:id,season,episode,servers:{...previous.servers,...liveServers},server_audio:{...previous.server_audio,...serverAudio}});
        setLiveDiscovered(liveKey, liveServers, serverAudio);
      }
      for (const [field, audio] of [['servers_dub', 'Dublado'], ['servers_leg', 'Legendado']]) {
        const fileId = cleanCatalogFileId(String(raw?.[field] || '').replace(/&amp;/g, '&').match(/(?:^|&)byse=([a-zA-Z0-9_-]+)/i)?.[1]);
        if (fileId) return { fileId, audio, source };
      }
      if (entryByse) return { fileId: entryByse, audio: entry.server_audio?.byse || entry.audio || '', source };
      return null;
    };
    try { return await Promise.race([work(), new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 12000); })]); }
    catch { return null; } finally { clearTimeout(timer); }
  };
  const primaryByse = await runSource('encontrei');
  const vizerEntryByse = cleanCatalogFileId((tv ? getVizerEpisodeIndex().get(key) : getVizerMovieIndex().get(id))?.servers?.byse);
  const vizerByse = await runSource('vizer', shouldConsultVizerLive(primaryByse, Boolean(vizerEntryByse), refresh));
  const found = mergeCatalogueCopies([primaryByse, vizerByse]);

  // 3ª fonte live de catálogo (Streamberry, sem cookie, 0.38s da VPS):
  // acionada apenas quando encontrei + vizer não retornaram BYSE e há título informado.
  if (found.length === 0 && name && name.trim().length >= 2) {
    try {
      const sbCat = await fetchStreamberryPlayers({
        id,
        type: tv ? "tv" : "movie",
        season,
        episode,
        name,
        force: refresh,
      });
      // Vidara/Lulu da mesma discovery (sem rede nova): registra presença
      // pros hints/seletor em vez de descartar. Presença longa só com
      // mídia verificada (B1): player em catálogo sem stream provado vale
      // 30min, não 6h; warm=false — presença ≠ stream resolvido.
      for (const [serverKey, hint] of Object.entries(streamberryPresenceHints(sbCat.players))) {
        recordPlaybackPresence(id, season, episode, serverKey, { audioPriority: hint.audioPriority, ttlMs: 30 * 60 * 1000 });
      }
      const sbIds = extractStreamberryCatalogIds(sbCat.players);
      if (sbIds) {
        const liveServers: Record<string, string> = {};
        const serverAudio: Record<string, string> = {};
        if (sbIds.byse) { liveServers.byse = sbIds.byse; serverAudio.byse = sbIds.audio; }
        if (sbIds.mixdrop) { liveServers.mixdrop = sbIds.mixdrop; serverAudio.mixdrop = sbIds.audio; }
        if (sbIds.streamtape) { liveServers.streamtape = sbIds.streamtape; serverAudio.streamtape = sbIds.audio; }
        if (Object.keys(liveServers).length) {
          setLiveDiscovered(liveKey, liveServers, serverAudio);
        }
        if (sbIds.byse) {
          return [{ fileId: sbIds.byse, audio: sbIds.audio, source: 'encontrei' as const }];
        }
      }
    } catch {
      /* fallback silencioso */
    }
  }
  return found;
}

/**
 * Áudio Saimo POR VARIANTE (HLS/MP4): prioridade 0 dublado / 2 legendado
 * / null variante ausente, derivada só das URLs daquela variante.
 * Dublado só em MP4 não rotula o HLS de dublado. Pura/testável.
 */
export function saimoVariantAudioPriorities(
  dubUrls: string[],
  legUrls: string[],
): { hls: number | null; mp4: number | null } {
  const isHlsUrl = (u: string) => /(\.m3u8|\.txt)(\?|$)/i.test(u) || u.includes('embedplayer2.xyz');
  const variant = (isHls: boolean): number | null => {
    if ((dubUrls || []).some((u) => isHlsUrl(u) === isHls)) return 0;
    if ((legUrls || []).some((u) => isHlsUrl(u) === isHls)) return 2;
    return null;
  };
  return { hls: variant(true), mp4: variant(false) };
}

// Snapshot hints only: absent entries are NOT proof that a provider lacks content.
export function getPlaybackCataloguePresence(id: number, season?: number, episode?: number, name?: string) {
  loadCatalogs();
  const tv=season!==undefined&&episode!==undefined,key=`${id}:${season}:${episode}`;
  const liveEntry=getLiveDiscovered(tv?`tv:${key}`:`movie:${id}`);
  const entries=[tv?getEncontreiEpisodeIndex().get(key):getEncontreiMovieIndex().get(id),tv?getVizerEpisodeIndex().get(key):getVizerMovieIndex().get(id),liveEntry].filter(Boolean);
  // warm honesto por servidor: fileId de catálogo (mix/streamtape) ainda
  // exige resolução no resolver → warm=false; Byse é calculado na rota via
  // hasWarmByseStream(fileIds); store local (Saimo/AnimesDigital) e mídia já
  // verificada por probe são warm de verdade.
  const result: Record<string, any> = Object.fromEntries(['byse','streamtape','mixdrop'].map(provider=>{const validEntries=entries.filter(e=>!!cleanCatalogFileId(e.servers?.[provider]));return ['srv_'+provider,{audioPriority:validEntries.length?Math.min(2,...validEntries.map(e=>/dublad/i.test(e.server_audio?.[provider]||e.audio||'')?0:/legendad/i.test(e.server_audio?.[provider]||e.audio||'')?2:1)):1,listed:validEntries.length>0,warm:false,fileIds:[...new Set(validEntries.map(e=>cleanCatalogFileId(e.servers?.[provider])!).filter(Boolean))]}];}));
  const saimoStore = getSaimoStore();
  const saimoItem = saimoStore ? (tv ? saimoStore.findEpisode(id, season, episode) : saimoStore.findMovie(id)) : null;
  if (saimoItem) {
    const isValidSaimoUrl = (u: string) => Boolean(u && !u.includes('desativado.invalid') && !isServerBlacklisted(u));
    const dubUrls = Array.isArray(saimoItem.servers?.saimo_dub) ? saimoItem.servers.saimo_dub.filter(isValidSaimoUrl) : [];
    const legUrls = Array.isArray(saimoItem.servers?.saimo_leg) ? saimoItem.servers.saimo_leg.filter(isValidSaimoUrl) : [];
    const hasDub = dubUrls.length > 0;
    const hasLeg = legUrls.length > 0;
    if (hasDub || hasLeg) {
      // Saimo em duas variantes de servidor: HLS (ABR + multi-áudio, default
      // do /api/saimo-stream) e MP4 (início rápido). Áudio é POR VARIANTE:
      // dublado só em MP4 não rotula o HLS de dublado (e vice-versa) —
      // antes o hasDub do título pintava as duas variantes. Variante só
      // fica "listed" com fonte válida dela; só-legendado é prioridade 2.
      // warm é mídia verificada recente, não presença em catálogo:
      // listado com cópias mortas (T7E26) nascia warm=true e o cliente
      // tratava seleção fria/morta como quente (corte de 8s, seletor
      // quente sem prova). Sem prova de mídia, warm=false.
      result.srv_saimo = {
        audioPriority: hasDub ? 0 : 2,
        listed: true,
        warm: false,
        fileIds: []
      };
      const variantAudio = saimoVariantAudioPriorities(dubUrls, legUrls);
      if (variantAudio.hls !== null) {
        result.srv_saimo_hls = { audioPriority: variantAudio.hls, listed: true, warm: false, fileIds: [] };
      }
      if (variantAudio.mp4 !== null) {
        result.srv_saimo_mp4 = { audioPriority: variantAudio.mp4, listed: true, warm: false, fileIds: [] };
      }
    }
  }
  // AnimesDigital via SQLite local (dub/leg por episódio), mesma identidade
  // do resolver: episódio exato e, na S1 com numeração contínua do TMDB, o
  // mapeamento por tamanhos reais de temporada do catálogo. Só leitura de
  // store local — sem fetch no caminho de candidates.
  try {
    const anidigitalStore = getAnidigitalStore();
    if (anidigitalStore) {
      let payload: any;
      if (tv) {
        payload = anidigitalStore.episodeIndex.get(key);
        if (!payload && season === 1 && episode! > 1) {
          const seasons = [...(anidigitalStore.seriesSeasonsIndex.get(id) || [])]
            .filter((n: number) => Number.isInteger(n) && n >= 1)
            .sort((a: number, b: number) => a - b);
          if (seasons.length > 1) {
            let offset = 0;
            for (const seasonNum of seasons) {
              const epsInSeason = anidigitalStore.episodeIndex.seasonEpisodes(id, seasonNum);
              if (epsInSeason.length > 0 && episode! <= offset + epsInSeason.length) {
                payload = anidigitalStore.episodeIndex.get(`${id}:${seasonNum}:${epsInSeason[episode! - offset - 1] ?? (episode! - offset)}`);
                break;
              }
              offset += epsInSeason.length;
            }
          }
        }
      } else {
        payload = anidigitalStore.movieIndex.get(id);
      }
      const hint = anidigitalPresenceHint(payload);
      if (hint) result.srv_anidigital = { audioPriority: hint.audioPriority, listed: true, warm: hint.warm, fileIds: [] };
    }
  } catch { /* store indisponível não derruba os demais hints */ }
  // MeusAnimes / MeusDoramas via SQLite local (dub/leg por episódio ou filme).
  // Só leitura de store local — sem fetch no caminho de candidates.
  try {
    const meusanimesStore = getMeusAnimesStore();
    if (meusanimesStore) {
      let payload: any;
      if (tv) {
        payload = meusanimesStore.episodeIndex.get(key);
        if (!payload && season === 1 && episode! > 1) {
          const seasons = [...(meusanimesStore.seriesSeasonsIndex.get(id) || [])]
            .filter((n: number) => Number.isInteger(n) && n >= 1)
            .sort((a: number, b: number) => a - b);
          if (seasons.length > 1) {
            let offset = 0;
            for (const seasonNum of seasons) {
              const epsInSeason = meusanimesStore.episodeIndex.seasonEpisodes(id, seasonNum);
              if (epsInSeason.length > 0 && episode! <= offset + epsInSeason.length) {
                payload = meusanimesStore.episodeIndex.get(`${id}:${seasonNum}:${epsInSeason[episode! - offset - 1] ?? (episode! - offset)}`);
                break;
              }
              offset += epsInSeason.length;
            }
          }
        }
      } else {
        payload = meusanimesStore.movieIndex.get(id) || meusanimesStore.episodeIndex.get(`${id}:1:1`);
      }
      const hint = meusanimesPresenceHint(payload);
      if (hint) result.srv_meusanimes = { audioPriority: hint.audioPriority, listed: true, warm: hint.warm, fileIds: [] };
    }
  } catch { /* store indisponível não derruba os demais hints */ }
  // Peeks somente-leitura dos caches dos resolvers/checks (sem rede nova):
  // só evidência positiva fresca lista; stream já resolvido = warm, player/
  // check de presença = listed sem warm. Áudio: dub 0, desconhecido 1, leg 2.
  try {
    const mergePeek = (serverKey: string, audioPriority: number, warm: boolean) => {
      if (isServerBlacklisted(serverKey)) return;
      const existing = result[serverKey];
      if (existing?.listed) {
        existing.audioPriority = Math.min(existing.audioPriority, audioPriority);
        existing.warm = Boolean(existing.warm || warm);
      } else {
        result[serverKey] = { audioPriority, listed: true, warm, fileIds: existing?.fileIds || [] };
      }
    };
    const type = tv ? "tv" as const : "movie" as const;
    const cleanName = String(name || "").trim();
    const maPeek = peekMeusAnimesCache({ tmdbId: id, name: cleanName, type, season, episode });
    if (maPeek) mergePeek("srv_meusanimes", maPeek.audioPriority, maPeek.warm);
    if (cleanName) {
      const sbPlayers = peekStreamberryPlayers({ id, type, season, episode, name: cleanName });
      if (sbPlayers) {
        for (const [serverKey, hint] of Object.entries(streamberryPresenceHints(sbPlayers.players))) {
          mergePeek(serverKey, hint.audioPriority, false);
        }
      }
      for (const [provider, serverKey] of [["vidara", "srv_vidara"]] as const) {
        const sbStream = peekStreamberryStream({ id, type, season, episode, name: cleanName, provider });
        if (sbStream) mergePeek(serverKey, sbStream.audio === "dub" ? 0 : sbStream.audio === "leg" && !sbStream.audioUnknown ? 2 : 1, true);
      }
    }
    // Check de temporada VIP sonda o episódio 1: só lista o E1 (B1).
    // Hint de temporada ≠ listed do episódio — episódio sem VIP não
    // aparece no seletor; demais episódios entram por probe/presença.
    // Áudio também não é afirmado pelo check (só presença): prioridade
    // desconhecida até o health provar o lang da opção.
    const vipOk = tv ? (episode === 1 ? peekVipSeasonCheck(id, season!) : null) : peekVipMovieCheck(id);
    if (vipOk === true) mergePeek("srv_vip", 1, false);
    if (!tv && peekWatchPlayerMovieCheck(id) === true) mergePeek("srv_watchplay", 1, false);
  } catch { /* peek é oportunista: nunca derruba os demais hints */ }
  // Presença registrada (discovery/probes já pagos): completa quem o
  // catálogo não lista (Vidara/Lulu/Watch/VIP...) sem sobrescrever
  // fileIds de catálogo; áudio melhor (PT-BR) e warm de mídia verificada
  // só melhoram o hint existente.
  {
    const now = Date.now();
    for (const serverKey of PRESENCE_SERVER_KEYS) {
      const presence = recordedPresenceShared.get(presenceSharedKey(id, season, episode, serverKey));
      if (!presence || presence.expires <= now) continue;
      const existing = result[serverKey];
      if (existing?.listed) {
        existing.audioPriority = Math.min(existing.audioPriority, presence.audioPriority);
        existing.warm = Boolean(existing.warm || presence.warmUntil > now);
      } else {
        result[serverKey] = { audioPriority: presence.audioPriority, listed: true, warm: presence.warmUntil > now, fileIds: existing?.fileIds || [] };
      }
    }
  }
  return result;
}
