import { getAllCatalogItems } from "./favorites";
import { getDetails } from "./tmdb";
import { db, auth } from "./firebase";
import { fetchUserDocShared } from "./userDocCloudFetch";
import { doc, getDoc, setDoc, updateDoc, runTransaction, serverTimestamp, deleteField, FieldPath } from "firebase/firestore";
// Regra única de concluído: fonte pura em playerProgressGuards (sem
// ciclo — guards não importa nada daqui); reexportada p/ quem já
// importava isCompletedPosition/CompletedPositionOptions deste módulo.
import { isCompletedPosition } from "../hooks/playerProgressGuards";
import { DEFAULT_PROFILE_ID, readActiveProfileId, sanitizeProfileId, scopedStorageKey } from "./profileScope";
import { firestoreQuotaBackoffRemainingMs, isFirestoreQuotaError, noteFirestoreError, noteFirestoreSuccess } from "./firestoreQuotaBackoff";
export { isCompletedPosition };
export type { CompletedPositionOptions } from "../hooks/playerProgressGuards";
const CHAIR_PHOTO_ID = "photo-1489599849927-2ee91cede3ba";

/**
 * Modelo do histórico (Frente A — retrocompatível local + Firestore):
 *
 * O mapa gravado (localStorage `playinfinity_playback_history` e campo
 * `historicoReproducao` em `usuarios/{uid}`) continua sendo um mapa
 * chave -> PlaybackHistoryItem, mas agora com DUAS famílias de chaves:
 *
 *   - Pointer do título:  `movie:{id}` / `series:{id}`
 *     É o item mais recente do título (o que a fileira "Continue
 *     Assistindo" mostra). Cliente antigo lê só isso e continua
 *     funcionando: o `getPlaybackHistory()` antigo deduplica por
 *     tipo+id e colapsa as chaves de episódio no pointer.
 *   - Por episódio:       `series:{id}:s{season}e{episode}`
 *     Progresso de CADA episódio, para retomar o episódio exato mesmo
 *     depois de assistir outro episódio da mesma série.
 *
 * Migração: formato antigo (só pointer, com season/episode dentro do
 * item) é lido por `migratePlaybackHistoryStore()` e ganha a entrada
 * de episódio correspondente sem perder nada. Cliente antigo que
 * voltar a escrever o mapa só com pointers não quebra o novo: o merge
 * por item (updatedAt/tombstone) preserva as entradas de episódio que
 * só existem de um lado.
 *
 * Tombstones (`playinfinity_deleted_history` / `historicoRemovido`):
 *   - `movie:{id}` / `series:{id}`            remoção do título inteiro
 *   - `series:{id}:s{season}e{episode}`       remoção de um episódio
 *   - `{id}`                                  legado (pré-prefixo de tipo)
 *
 * Nuvem: escrita por transação read-merge-write (`runTransaction`),
 * nunca mais updateDoc do mapa inteiro por cima do outro dispositivo.
 * Throttle com max-wait de 30s (save a cada ~4s NÃO reseta o timer:
 * a nuvem acompanha o play com no máximo ~30s de atraso), flush
 * explícito exportado e flag "sujo" persistida + retry com backoff
 * para offline (reenvia no evento `online` e no próximo fetch/login).
 */

/**
 * Remove sufixos de episódios/temporadas que tenham sido concatenados acidentalmente ao título da série.
 * Exemplo: "Lupin - T4:E1 Capítulo 1" -> "Lupin"
 */
export function stripSeriesEpisodeSuffix(title?: string): string {
  if (!title || typeof title !== "string") return "";
  return title
    .replace(/\s*-\s*(?:T\d+|S\d+|Temporada\s*\d+|Season\s*\d+|\d+ª\s*Temp(?:orada)?|Epis[óo]dio\s*\d+|Ep\.?\s*\d+).*$/i, "")
    .trim();
}

export function isInvalidOrChairPhoto(url?: string): boolean {
  if (!url || typeof url !== "string") return true;
  return url.includes(CHAIR_PHOTO_ID);
}

function normalizeTitle(t?: string): string {
  if (!t) return "";
  return t
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function resolveMediaCovers(item: {
  id: string | number;
  tmdbId?: number;
  title?: string;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
}): { imageUrl?: string; backdropUrl?: string; posterUrl?: string } {
  let img = !isInvalidOrChairPhoto(item.imageUrl) ? item.imageUrl : undefined;
  let backdrop = !isInvalidOrChairPhoto(item.backdropUrl) ? item.backdropUrl : undefined;
  let poster = !isInvalidOrChairPhoto(item.posterUrl) ? item.posterUrl : undefined;

  // Se estiver faltando backdrop ou imagem de capa, resolve via catálogo global
  if (!img || !backdrop || !poster) {
    try {
      const catalog = getAllCatalogItems();
      const numId = Number(item.id);
      const numTmdb = item.tmdbId ? Number(item.tmdbId) : undefined;
      const normalizedItemTitle = normalizeTitle(item.title);

      // 1. Prioridade máxima: correspondência exata por ID numérico ou TMDB ID
      let found = catalog.find(c =>
        (numId && c.id === numId) ||
        (numTmdb && (c.tmdbId === numTmdb || c.id === numTmdb))
      );

      // 2. Segunda prioridade: correspondência exata de título normalizado
      if (!found && normalizedItemTitle) {
        found = catalog.find(c => normalizeTitle(c.title) === normalizedItemTitle);
      }

      // 3. Terceira prioridade: se houver sufixos de áudio ("Dublado", "Legendado"),
      // compara apenas se o título base for estritamente idêntico (evita colisões como "Alien" vs "Aliens")
      if (!found && normalizedItemTitle) {
        const cleanBase = normalizedItemTitle.replace(/\b(dublado|legendado|dual|audio|completo)\b/g, "").trim();
        if (cleanBase.length >= 3) {
          found = catalog.find(c => {
            const cBase = normalizeTitle(c.title).replace(/\b(dublado|legendado|dual|audio|completo)\b/g, "").trim();
            return cBase === cleanBase;
          });
        }
      }

      if (found) {
        if (!backdrop && !isInvalidOrChairPhoto(found.backdropUrl)) {
          backdrop = found.backdropUrl;
        }
        if (!poster && !isInvalidOrChairPhoto(found.posterUrl)) {
          poster = found.posterUrl;
        }
        if (!img) {
          img = backdrop || poster || found.imageUrl;
        }
      }
    } catch(e){console.warn("Silenced error:", e);}
  }

  if (!img) {
    img = backdrop || poster;
  }
  if (!backdrop && img) {
    backdrop = img;
  }
  if (!poster && img) {
    poster = img;
  }

  return { imageUrl: img, backdropUrl: backdrop, posterUrl: poster };
}

export interface PlaybackHistoryItem {
  id: string | number;
  tmdbId?: number;
  imdbId?: string;
  title: string;
  type: 'movie' | 'series';
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  /** Título do episódio (quando o player conhece, via lista TMDB da
   *  temporada): card "Continue Assistindo" exibe junto do T:E.
   *  Opcional/retrocompatível — item antigo sem ele segue válido. */
  episodeTitle?: string;
  currentTime: number;
  duration: number;
  progressPercent: number;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  playerUrl?: string;
  quality?: string;
  isCam?: boolean;
  isAnime?: boolean;
  serverKey?: string;
  /** Episódio finalizado (regra única `isCompletedPosition`): marcador de
   *  concluído, sem resume nos créditos. */
  completed?: boolean;
  /** Derivado só na leitura da fileira (`listContinueWatching`), nunca
   *  persistido/sincronizado: a série já tinha episódio concluído ou
   *  >=30s assistidos, então o episódio atual nos primeiros segundos
   *  (autoplay p/ o próximo + pausa/fechar) não some do Continue
   *  Assistindo pelo filtro de ~30s do título novo. */
  continueWatchingEstablished?: boolean;
  /** Conta que gravou o item (guarda anti-vazamento entre contas no mesmo
   *  aparelho). Itens legados não têm uid e são aceitos na migração. */
  uid?: string;
  /** Perfil de visualização dono do item (ausente = legado/principal). */
  profileId?: string;
  updatedAt: number;
}

/** Identidade do conteúdo em reprodução, para não salvar progresso de um
 *  episódio/título no registro de outro após troca rápida. */
export function playbackIdentityKey(
  mediaId: string | number | null | undefined,
  season?: number | null,
  episode?: number | null,
): string {
  return `${mediaId ?? ''}:${season ?? ''}:${episode ?? ''}`;
}

export function shouldSaveProgressForIdentity(
  statusIdentity: string | null | undefined,
  currentIdentity: string,
): boolean {
  return !!statusIdentity && statusIdentity === currentIdentity;
}

/** Sync agendado só pode escrever na conta que o agendou. */
export function shouldSyncForUid(
  capturedUid: string | null | undefined,
  currentUid: string | null | undefined,
): boolean {
  return !!capturedUid && capturedUid === currentUid;
}

function normalizeHistoryMediaType(type?: string): 'movie' | 'series' {
  const normalized = typeof type === 'string' ? type.trim().toLowerCase() : '';
  return normalized === 'series' || normalized === 'tv' ? 'series' : 'movie';
}

function isValidSeasonEpisode(season?: number | null, episode?: number | null): boolean {
  return (
    Number.isInteger(Number(season)) && Number(season) > 0 &&
    Number.isInteger(Number(episode)) && Number(episode) > 0
  );
}

/** Chave do pointer do título no mapa: `movie:{id}` / `series:{id}`. */
export function playbackTitleKey(
  mediaId: string | number,
  type: 'movie' | 'series' = 'movie',
): string {
  return `${normalizeHistoryMediaType(type)}:${String(mediaId)}`;
}

/** Chave por episódio no mapa: `series:{id}:s{season}e{episode}`.
 *  Filme (ou S/E inválido) cai na chave do título. */
export function playbackEpisodeKey(
  mediaId: string | number,
  type: 'movie' | 'series',
  season?: number | null,
  episode?: number | null,
): string {
  const normalized = normalizeHistoryMediaType(type);
  if (normalized !== 'series' || !isValidSeasonEpisode(season, episode)) {
    return playbackTitleKey(mediaId, normalized);
  }
  return `${normalized}:${String(mediaId)}:s${Number(season)}e${Number(episode)}`;
}

function makeHistoryKey(id: string | number, type: 'movie' | 'series' = 'movie', _season?: number, _episode?: number): string {
  return playbackTitleKey(id, type);
}

/**
 * Regressão brusca de posição: o player abriu e está salvando muito
 * antes do ponto salvo (resume que não aplicou / servidor trocou e
 * zerou), sem seek explícito. Só bloqueia logo após a abertura (ver
 * guarda em savePlaybackProgress): quem reassiste de propósito e
 * continua assistindo da posição baixa por ~30s volta a salvar
 * normalmente; seek explícito (`explicitSeek: true`) nunca bloqueia.
 */
export function isAbruptProgressRegression(
  existingCurrentTime: number,
  newCurrentTime: number,
): boolean {
  const existing = Number(existingCurrentTime);
  const next = Number(newCurrentTime);
  if (!Number.isFinite(existing) || !Number.isFinite(next) || existing <= 0) return false;
  return next < existing - 120 && next < existing * 0.75;
}

/** Backoff de retry da nuvem: 5s, 10s, 20s, 40s, teto 60s. */
export function playbackCloudRetryDelayMs(attempt: number): number {
  const a = Math.max(1, Math.floor(Number(attempt)) || 1);
  return Math.min(60000, 5000 * 2 ** (a - 1));
}

/** Merge de tombstones: por chave vale o MAIOR timestamp (remoção mais
 *  recente vence), nunca o spread que deixava a nuvem sobrescrever uma
 *  remoção local mais nova com um valor antigo. */
export function mergeDeletedStores(
  local: Record<string, number>,
  remote: Record<string, number>,
): Record<string, number> {
  const merged: Record<string, number> = { ...local };
  for (const [key, ts] of Object.entries(remote || {})) {
    const value = Number(ts) || 0;
    if (value > (merged[key] || 0)) merged[key] = value;
  }
  return merged;
}

const STORAGE_KEY = "playinfinity_playback_history";
const DELETED_STORAGE_KEY = "playinfinity_deleted_history";
const DIRTY_STORAGE_KEY = "playinfinity_history_dirty";
/** Teto da fileira: pointers (títulos) mais recentes. 50 = mesmo teto
 *  de exibição das superfícies (CONTINUE_WATCHING_DISPLAY_LIMIT);
 *  poda (com tombstone) só além disso. */
export const MAX_CONTINUE_WATCHING_ITEMS = 50;
const MAX_HISTORY_ITEMS = MAX_CONTINUE_WATCHING_ITEMS;
/** Teto de entradas por episódio (todas as séries somadas). */
export const MAX_PLAYBACK_EPISODE_ENTRIES = 300;
/** Teto de bytes (estimado, JSON) do mapa de UM perfil na nuvem.
 *  O documento do usuário soma histórico de até 5 perfis +
 *  episodiosAssistidos (3000) + favoritos/notificações: sem teto de
 *  bytes, o doc encosta no limite de 1 MiB do Firestore e TODO
 *  commit do histórico volta 400 failed-precondition (log do Near
 *  2026-12-15). Item típico ~700B JSON; teto de contagem sozinho
 *  (50 pointers + 300 episódios) já é ~240KiB por perfil. */
export const MAX_HISTORY_CLOUD_BYTES = 150_000;
/** Teto GLOBAL do histórico (todos os perfis somados) no documento:
 *  5 perfis no teto individual seriam 750KB e, com assistidos/
 *  favoritos/notificações, estouravam o 1 MiB do Firestore. A poda
 *  oportunista no fetch encolhe perfis INATIVOS primeiro (mais
 *  antigos primeiro); o ativo/recente só entra se os inativos já
 *  estão no piso. */
export const MAX_HISTORY_GLOBAL_CLOUD_BYTES = 450_000;
/** Piso por perfil inativo na poda global: nunca apaga o onde-parei
 *  recente de um perfil só porque outro perfil encheu o documento. */
export const MIN_HISTORY_PROFILE_CLOUD_BYTES = 30_000;
const MAX_DELETED_ENTRIES = 300;
/** Max-wait do throttle de nuvem durante o play. */
// 120s (era 30s): sync durante o play = leitura da transação +
// escrita + entrega aos listeners do doc em cada aba/aparelho
// (~4 leituras/sync). Pausa/fechar/pagehide flusham na hora, então
// trocar de aparelho após parar segue exato; só o "assistindo nos
// dois ao mesmo tempo" pode ficar até 2min atrás na nuvem (local
// sempre exato). Auditoria de quota 2026-12-27.
export const PLAYBACK_CLOUD_SYNC_MAX_WAIT_MS = 120000;
const REGRESSION_GUARD_WINDOW_MS = 30000;
const GHOST_HISTORY_IDS = new Set(['1101412']);

/** Teto de string do item: título/URL gigante (cliente bugado ou
 *  catálogo envenenado) não pode comer o orçamento de bytes inteiro
 *  nem travar a escrita do documento p/ sempre. */
export function capHistoryString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function sanitizeHistoryItem(raw: any): PlaybackHistoryItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const canonicalId = raw.tmdbId || raw.id;
  if (!canonicalId) return null;
  if (GHOST_HISTORY_IDS.has(String(canonicalId)) || GHOST_HISTORY_IDS.has(String(raw.id)) || GHOST_HISTORY_IDS.has(String(raw.tmdbId))) {
    return null;
  }
  const type = normalizeHistoryMediaType(raw.type || raw.mediaType);
  const hasSeasonEpisode = type === 'series' && isValidSeasonEpisode(raw.season, raw.episode);
  const currentTime = Number.isFinite(Number(raw.currentTime)) ? Math.max(0, Math.round(Number(raw.currentTime))) : 0;
  const duration = Number.isFinite(Number(raw.duration)) ? Math.max(0, Math.round(Number(raw.duration))) : 0;
  const progressPercent = duration > 0
    ? Math.min(100, Math.max(0, Math.round((currentTime / duration) * 100)))
    : (Number.isFinite(Number(raw.progressPercent)) ? Math.min(100, Math.max(0, Math.round(Number(raw.progressPercent)))) : 0);
  // Whitelist: campo desconhecido gravado por cliente antigo/bug NÃO
  // é perpetuado (spread de raw fazia o item só crescer a cada merge).
  const item: PlaybackHistoryItem = {
    id: canonicalId,
    tmdbId: raw.tmdbId !== undefined && raw.tmdbId !== null ? raw.tmdbId : undefined,
    imdbId: capHistoryString(raw.imdbId, 32),
    imageUrl: capHistoryString(raw.imageUrl, 2048),
    backdropUrl: capHistoryString(raw.backdropUrl, 2048),
    posterUrl: capHistoryString(raw.posterUrl, 2048),
    playerUrl: capHistoryString(raw.playerUrl, 2048),
    quality: capHistoryString(raw.quality, 64),
    isCam: raw.isCam === true ? true : undefined,
    isAnime: raw.isAnime === true ? true : undefined,
    serverKey: capHistoryString(raw.serverKey, 64),
    title: capHistoryString(raw.title, 300) || '',
    type,
    mediaType: type,
    season: hasSeasonEpisode ? Number(raw.season) : undefined,
    episode: hasSeasonEpisode ? Number(raw.episode) : undefined,
    episodeTitle: hasSeasonEpisode && typeof raw.episodeTitle === 'string' && raw.episodeTitle.trim()
      ? raw.episodeTitle.trim().slice(0, 300)
      : undefined,
    currentTime,
    duration,
    progressPercent,
    completed: raw.completed === true || (type === 'series' && isCompletedPosition(currentTime, duration)),
    uid: capHistoryString(raw.uid, 128),
    profileId: typeof raw.profileId === 'string' && raw.profileId ? sanitizeProfileId(raw.profileId) : undefined,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
  };
  return item;
}

function isNewerItem(a: PlaybackHistoryItem, b: PlaybackHistoryItem, now: number = Date.now()): boolean {
  // Suspeito (relógio adiantado além do skew) perde p/ qualquer carimbo
  // real: clampado p/ "agora" ele ainda vencia o pointer real de outro
  // episódio (E1 envenenado @100 retomava no lugar do E5 real @900) e a
  // poda pós-save recolocava o episódio velho como pointer. Entre dois
  // suspeitos, vale o carimbo maior (mesmo relógio torto, save depois).
  const aSuspect = (a.updatedAt || 0) > now + MAX_CLOCK_SKEW_MS;
  const bSuspect = (b.updatedAt || 0) > now + MAX_CLOCK_SKEW_MS;
  if (aSuspect !== bSuspect) return bSuspect;
  if ((a.updatedAt || 0) !== (b.updatedAt || 0)) return (a.updatedAt || 0) > (b.updatedAt || 0);
  return (a.currentTime || 0) > (b.currentTime || 0);
}

/**
 * Relógio adiantado: aparelho com clock no futuro (ex.: +1 dia) grava
 * updatedAt/tombstone futuros e envenena o merge — o progresso real de
 * outro aparelho, mais novo no tempo real, perde para a posição velha
 * "do futuro" até o relógio real alcançar o carimbo; tombstone futuro
 * apaga rewatch; item futuro nunca sai da poda e expulsa os reais.
 * Carimbo além da tolerância de skew é tratado como "agora" no merge/
 * poda (não como futuro): quem gravou por último no tempo real volta
 * a vencer, e o item/tombstone em si não é descartado.
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export function clampFutureTimestamp(ts: unknown, now: number): number {
  const value = Number(ts) || 0;
  if (value <= 0) return 0;
  return value > now + MAX_CLOCK_SKEW_MS ? now : value;
}

/**
 * Próximo updatedAt monotônico por título sem perpetuar veneno: se o
 * carimbo anterior está no futuro além do skew, o save novo (tempo
 * real) carimba now+skew+1 — vence o item envenenado clampado p/
 * "agora" no merge e, ao subir p/ nuvem, substitui o carimbo futuro
 * em vez de empurrá-lo +1 a cada save (o max(now, anterior+1) antigo
 * mantinha o futuro vivo mesmo depois de corrigir o relógio).
 */
export function nextUpdatedAt(previousUpdatedAt: unknown, now: number): number {
  const prev = Number(previousUpdatedAt) || 0;
  if (prev > now + MAX_CLOCK_SKEW_MS) return now + MAX_CLOCK_SKEW_MS + 1;
  return Math.max(now, prev + 1);
}

/**
 * Migra qualquer formato conhecido (mapa antigo só-pointer, array
 * legado, mapa novo pointer+episódios) para o mapa canônico
 * pointer+episódios, sem perder item: pointer antigo de série com
 * S/E ganha a entrada do episódio; duplicatas colapsam no mais
 * recente por chave; o pointer de cada título é o item mais recente
 * daquele título.
 */
export function migratePlaybackHistoryStore(
  raw: unknown,
  now: number = Date.now(),
): Record<string, PlaybackHistoryItem> {
  const list: any[] = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === 'object' ? Object.values(raw as Record<string, any>) : []);
  const episodes = new Map<string, PlaybackHistoryItem>();
  const pointers = new Map<string, PlaybackHistoryItem>();
  for (const rawItem of list) {
    const item = sanitizeHistoryItem(rawItem);
    if (!item) continue;
    const titleKey = playbackTitleKey(item.id, item.type);
    const currentPointer = pointers.get(titleKey);
    if (!currentPointer || isNewerItem(item, currentPointer, now)) pointers.set(titleKey, item);
    if (item.type === 'series' && isValidSeasonEpisode(item.season, item.episode)) {
      const epKey = playbackEpisodeKey(item.id, item.type, item.season, item.episode);
      const currentEpisode = episodes.get(epKey);
      if (!currentEpisode || isNewerItem(item, currentEpisode, now)) episodes.set(epKey, item);
    }
  }
  const store: Record<string, PlaybackHistoryItem> = {};
  for (const [key, item] of pointers) store[key] = item;
  for (const [key, item] of episodes) store[key] = item;
  return store;
}

/** Bytes UTF-8 reais (acentos/emoji contam 2-4 bytes, não 1 char):
 *  estimar por .length subestimava título pt-BR e o documento
 *  estourava mesmo "dentro" do teto calculado. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Overhead por entrada no Firestore (nome do campo + mapa + tipos):
 *  sem ele a estimativa ficava ~10% abaixo do documento real. */
export const HISTORY_ENTRY_OVERHEAD_BYTES = 64;

export function estimateHistoryEntryBytes(key: string, item: PlaybackHistoryItem): number {
  try {
    // Payload enxuto que realmente sobe (historyCloudItem), não o
    // item local completo com URLs duplicadas.
    return utf8ByteLength(key) + utf8ByteLength(JSON.stringify(historyCloudItem(item))) +
      HISTORY_ENTRY_OVERHEAD_BYTES;
  } catch {
    return 1024;
  }
}

export function estimateDeletedStoreBytes(deleted: Record<string, number>): number {
  let total = 0;
  for (const key of Object.keys(deleted || {})) total += utf8ByteLength(key) + 32;
  return total;
}

/**
 * Orçamento global entre perfis: devolve o teto-alvo de bytes de cada
 * perfil p/ a soma caber em `globalBytes`. Inativos encolhem primeiro
 * (proporcional ao excesso, nunca abaixo do piso); o ativo só encolhe
 * se todos os inativos já estão no piso e ainda estoura. Perfil já
 * dentro do alvo não aparece no resultado (nada a podar).
 */
export function planGlobalHistoryByteTargets(
  bytesByProfile: Record<string, number>,
  activeProfileId: string,
  globalBytes: number = MAX_HISTORY_GLOBAL_CLOUD_BYTES,
  floorBytes: number = MIN_HISTORY_PROFILE_CLOUD_BYTES,
): Record<string, number> {
  const entries = Object.entries(bytesByProfile || {})
    .map(([pid, bytes]) => [pid, Math.max(0, Number(bytes) || 0)] as [string, number]);
  const total = entries.reduce((sum, [, bytes]) => sum + bytes, 0);
  if (total <= globalBytes) return {};
  let excess = total - globalBytes;
  const targets: Record<string, number> = {};
  const shrink = (pid: string, bytes: number, floor: number) => {
    if (excess <= 0) return;
    const room = Math.max(0, bytes - floor);
    const cut = Math.min(room, excess);
    if (cut <= 0) return;
    targets[pid] = bytes - cut;
    excess -= cut;
  };
  // Inativos maiores primeiro: quem mais ocupa, mais cede.
  const inactive = entries
    .filter(([pid]) => sanitizeProfileId(pid) !== sanitizeProfileId(activeProfileId))
    .sort((a, b) => b[1] - a[1]);
  for (const [pid, bytes] of inactive) shrink(pid, bytes, floorBytes);
  if (excess > 0) {
    for (const [pid, bytes] of inactive) shrink(pid, targets[pid] ?? bytes, 0);
  }
  if (excess > 0) {
    const active = entries.find(([pid]) => sanitizeProfileId(pid) === sanitizeProfileId(activeProfileId));
    if (active) shrink(active[0], active[1], floorBytes);
  }
  return targets;
}

export function estimateHistoryStoreBytes(store: Record<string, PlaybackHistoryItem>): number {
  let total = 0;
  for (const [key, item] of Object.entries(store || {})) {
    total += estimateHistoryEntryBytes(key, item);
  }
  return total;
}

/**
 * Poda o store: no máximo `maxItems` títulos (pointers mais recentes)
 * e `MAX_PLAYBACK_EPISODE_ENTRIES` entradas de episódio. Devolve os
 * podados para o chamador registrar tombstone (senão o merge com a
 * nuvem ressuscita item podado) e quais títulos inteiros saíram
 * (tombstone de título) vs. só episódio (tombstone de episódio).
 */
export function pruneHistoryStore(
  store: Record<string, PlaybackHistoryItem>,
  maxItems: number,
  now: number = Date.now(),
  maxBytes: number = MAX_HISTORY_CLOUD_BYTES,
): { store: Record<string, PlaybackHistoryItem>; pruned: PlaybackHistoryItem[]; prunedTitleKeys: string[] } {
  const canonical = migratePlaybackHistoryStore(store, now);
  for (const item of Object.values(canonical)) {
    item.updatedAt = clampFutureTimestamp(item.updatedAt, now);
  }
  const pointerEntries = Object.entries(canonical).filter(([key, item]) => key === playbackTitleKey(item.id, item.type));
  const episodeEntries = Object.entries(canonical).filter(([key, item]) => key !== playbackTitleKey(item.id, item.type));
  // Item com relógio adiantado não fica eternamente no topo expulsando
  // títulos reais da poda: ordena pelo carimbo clampado.
  pointerEntries.sort((a, b) => clampFutureTimestamp(b[1].updatedAt, now) - clampFutureTimestamp(a[1].updatedAt, now));
  const keptTitleKeys = new Set<string>();
  const prunedTitleKeys: string[] = [];
  const pruned: PlaybackHistoryItem[] = [];
  pointerEntries.forEach(([key, item], index) => {
    if (index < maxItems) keptTitleKeys.add(key);
    else {
      prunedTitleKeys.push(key);
      pruned.push(item);
    }
  });
  const keptEpisodes = episodeEntries
    .filter(([, item]) => keptTitleKeys.has(playbackTitleKey(item.id, item.type)))
    .sort((a, b) => clampFutureTimestamp(b[1].updatedAt, now) - clampFutureTimestamp(a[1].updatedAt, now));
  const result: Record<string, PlaybackHistoryItem> = {};
  for (const [key, item] of pointerEntries) {
    if (keptTitleKeys.has(key)) result[key] = item;
  }
  keptEpisodes.forEach(([key, item], index) => {
    if (index < MAX_PLAYBACK_EPISODE_ENTRIES) result[key] = item;
    else pruned.push(item);
  });
  // Teto de BYTES além do teto de contagem: item com título/URLs
  // longas estoura o orçamento mesmo dentro da contagem. Cai primeiro
  // episódio mais antigo (pointer do título preserva o onde-parei),
  // depois título mais antigo inteiro; o título mais recente nunca
  // cai. Podado entra em `pruned` p/ ganhar tombstone no chamador.
  let totalBytes = estimateHistoryStoreBytes(result);
  if (totalBytes > maxBytes) {
    const episodeKeysOldestFirst = Object.entries(result)
      .filter(([key, item]) => key !== playbackTitleKey(item.id, item.type))
      .sort((a, b) => clampFutureTimestamp(a[1].updatedAt, now) - clampFutureTimestamp(b[1].updatedAt, now));
    for (const [key, item] of episodeKeysOldestFirst) {
      if (totalBytes <= maxBytes) break;
      delete result[key];
      pruned.push(item);
      totalBytes -= estimateHistoryEntryBytes(key, item);
    }
  }
  if (totalBytes > maxBytes) {
    const titleKeysOldestFirst = Object.entries(result)
      .filter(([key, item]) => key === playbackTitleKey(item.id, item.type))
      .sort((a, b) => clampFutureTimestamp(a[1].updatedAt, now) - clampFutureTimestamp(b[1].updatedAt, now));
    // Nunca poda o título mais recente (progresso em andamento).
    for (const [titleKey, item] of titleKeysOldestFirst.slice(0, -1)) {
      if (totalBytes <= maxBytes) break;
      for (const key of Object.keys(result)) {
        if (playbackTitleKey(result[key].id, result[key].type) !== titleKey) continue;
        totalBytes -= estimateHistoryEntryBytes(key, result[key]);
        delete result[key];
      }
      pruned.push(item);
      prunedTitleKeys.push(titleKey);
    }
  }
  return { store: result, pruned, prunedTitleKeys };
}

function deletedAtForItem(
  deleted: Record<string, number>,
  item: PlaybackHistoryItem,
  includeEpisode: boolean,
): number {
  const type = normalizeHistoryMediaType(item.type || item.mediaType);
  const otherType = type === 'series' ? 'movie' : 'series';
  const candidates = [
    deleted[playbackTitleKey(item.id, type)] || 0,
    deleted[String(item.id)] || 0,
    deleted[playbackTitleKey(item.id, otherType)] || 0,
  ];
  if (item.tmdbId !== undefined && item.tmdbId !== null) {
    candidates.push(
      deleted[playbackTitleKey(item.tmdbId, type)] || 0,
      deleted[String(item.tmdbId)] || 0,
      deleted[playbackTitleKey(item.tmdbId, otherType)] || 0,
    );
  }
  if (includeEpisode && type === 'series' && isValidSeasonEpisode(item.season, item.episode)) {
    candidates.push(deleted[playbackEpisodeKey(item.id, type, item.season, item.episode)] || 0);
    if (item.tmdbId !== undefined && item.tmdbId !== null) {
      candidates.push(deleted[playbackEpisodeKey(item.tmdbId, type, item.season, item.episode)] || 0);
    }
  }
  return Math.max(...candidates);
}

/**
 * Timestamp de tombstone na TRANSIÇÃO, nunca renovado por repetição:
 * merge/poda/save repetido com o mesmo item preserva o primeiro
 * carimbo — renovar a cada merge empurrava o tombstone p/ depois de
 * um rewatch começado em outro aparelho e apagava esse rewatch.
 * Só carimba de novo quando o item é mais novo que o tombstone
 * existente (rewatch que foi removido/concluído outra vez).
 */
export function preserveTombstoneTimestamp(
  existing: number | undefined,
  itemUpdatedAt: number | undefined,
  now: number,
): number {
  const prev = Number(existing) || 0;
  const itemAt = Math.min(Number(itemUpdatedAt) || 0, now);
  if (prev > 0 && prev >= itemAt) return prev;
  return now;
}

function capDeletedStore(store: Record<string, number>): Record<string, number> {
  const entries = Object.entries(store).filter(([, ts]) => Number(ts) > 0);
  if (entries.length <= MAX_DELETED_ENTRIES) return Object.fromEntries(entries);
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, MAX_DELETED_ENTRIES));
}

export interface PlaybackHistoryMergeResult {
  store: Record<string, PlaybackHistoryItem>;
  deleted: Record<string, number>;
  pruned: PlaybackHistoryItem[];
  prunedTitleKeys: string[];
  filteredRemoteByTombstone: boolean;
  purgedGhostFromCloud: boolean;
}

/**
 * Merge local x nuvem por ITEM (pointer e cada episódio), não pelo
 * mapa inteiro: por chave vale o maior `updatedAt`; tombstone de
 * título/episódio mais novo que o item remove só o que ele cobre
 * (tombstone de episódio não apaga os outros episódios; pointer é
 * reconstruído do episódio sobrevivente mais recente). Itens locais
 * com uid de outra conta são descartados (legado sem uid é aceito).
 */
export function mergePlaybackHistoryStores(
  localRaw: unknown,
  remoteRaw: unknown,
  deletedInput: Record<string, number>,
  options?: { currentUid?: string | null; maxTitles?: number; now?: number; profileId?: string },
): PlaybackHistoryMergeResult {
  const now = options?.now ?? Date.now();
  // Tombstone do futuro (relógio adiantado) vale como "agora": remove o
  // que existia até aqui, mas não apaga rewatch/progresso real posterior.
  const clampedDeleted: Record<string, number> = {};
  const realDeleted: Record<string, number> = {};
  for (const [key, ts] of Object.entries(deletedInput || {})) {
    clampedDeleted[key] = clampFutureTimestamp(ts, now);
    // Tombstone suspeito (relógio adiantado) não apaga item com
    // carimbo real: clampado p/ "agora" ele empataria/venceria
    // qualquer save real anterior ao merge.
    if ((Number(ts) || 0) <= now + MAX_CLOCK_SKEW_MS) realDeleted[key] = clampedDeleted[key];
  }
  let deleted = capDeletedStore(clampedDeleted);
  let purgedGhostFromCloud = false;
  const scanGhost = (raw: unknown, fromRemote: boolean) => {
    const list: any[] = Array.isArray(raw)
      ? raw
      : (raw && typeof raw === 'object' ? Object.values(raw as Record<string, any>) : []);
    for (const it of list) {
      if (it && (GHOST_HISTORY_IDS.has(String(it.id)) || GHOST_HISTORY_IDS.has(String(it.tmdbId)))) {
        deleted[String(it.id ?? it.tmdbId)] = preserveTombstoneTimestamp(deleted[String(it.id ?? it.tmdbId)], Number(it.updatedAt) || 0, now);
        if (fromRemote) purgedGhostFromCloud = true;
      }
    }
  };
  scanGhost(localRaw, false);
  scanGhost(remoteRaw, true);

  const currentUid = options?.currentUid || null;
  // Item com updatedAt futuro além do skew entra no merge como "agora"
  // (posição preservada, carimbo saneado no resultado que volta p/
  // nuvem/local): progresso real posterior de outro aparelho vence.
  const suspectItems = new WeakSet<PlaybackHistoryItem>();
  const clampStore = (store: Record<string, PlaybackHistoryItem>) => {
    for (const item of Object.values(store)) {
      if ((item.updatedAt || 0) > now + MAX_CLOCK_SKEW_MS) suspectItems.add(item);
      // NÃO clampa aqui: carimbo futuro preservado até a poda final é o
      // que faz migrate/prune reconhecerem o suspeito e não o elegerem
      // pointer sobre episódio real. A poda clampa o resultado.
    }
    return store;
  };
  const localStore = clampStore(migratePlaybackHistoryStore(localRaw, now));
  const remoteStore = clampStore(migratePlaybackHistoryStore(remoteRaw, now));

  // Candidatos por chave canônica (pointer e episódio), com origem
  // para saber se um tombstone filtrou algo que veio da nuvem.
  const candidates = new Map<string, { item: PlaybackHistoryItem; fromRemote: boolean; suspect: boolean }>();
  const targetProfileId = sanitizeProfileId(options?.profileId);
  const consider = (store: Record<string, PlaybackHistoryItem>, fromRemote: boolean) => {
    for (const item of Object.values(store)) {
      if (!fromRemote && currentUid && item.uid && item.uid !== currentUid) continue;
      // Item carimbado com outro perfil nunca entra neste escopo
      // (legado sem carimbo só existe no perfil principal).
      if (item.profileId && sanitizeProfileId(item.profileId) !== targetProfileId) continue;
      if (!item.profileId && fromRemote && targetProfileId !== DEFAULT_PROFILE_ID) {
        // Mapa por-perfil gravado por cliente novo sempre carimba;
        // sem carimbo num mapa não-principal é resíduo — ignora.
        continue;
      }
      const keys = [playbackTitleKey(item.id, item.type)];
      if (item.type === 'series' && isValidSeasonEpisode(item.season, item.episode)) {
        keys.push(playbackEpisodeKey(item.id, item.type, item.season, item.episode));
      }
      const suspect = suspectItems.has(item);
      for (const key of keys) {
        const current = candidates.get(key);
        // Suspeito (relógio adiantado) perde p/ qualquer carimbo real
        // da mesma chave; sozinho, sobrevive com o carimbo saneado.
        const wins = !current ||
          (current.suspect && !suspect) ||
          (current.suspect === suspect && isNewerItem(item, current.item, now));
        if (wins) {
          candidates.set(key, { item, fromRemote, suspect });
        }
      }
    }
  };
  consider(localStore, false);
  consider(remoteStore, true);

  let filteredRemoteByTombstone = false;
  const survivors: PlaybackHistoryItem[] = [];
  const seenSurvivor = new Set<string>();
  for (const [key, { item, fromRemote, suspect }] of candidates) {
    const isEpisodeKey = key !== playbackTitleKey(item.id, item.type);
    const deletedAt = suspect
      ? deletedAtForItem(deleted, item, isEpisodeKey)
      : deletedAtForItem(realDeleted, item, isEpisodeKey);
    if (deletedAt > 0 && deletedAt >= clampFutureTimestamp(item.updatedAt, now)) {
      if (fromRemote) filteredRemoteByTombstone = true;
      continue;
    }
    // Pointer de série com S/E é derivado: quem representa o item é o
    // candidato da chave de episódio. Se esse episódio foi
    // tombstonado, o pointer cai junto e a reconstrução abaixo
    // recua o pointer para o episódio sobrevivente mais recente
    // (ou remove o título, se não sobrar nenhum).
    if (!isEpisodeKey && item.type === 'series' && isValidSeasonEpisode(item.season, item.episode)) {
      continue;
    }
    const survivorKey = `${playbackTitleKey(item.id, item.type)}|${item.season ?? ''}|${item.episode ?? ''}|${item.updatedAt}`;
    if (seenSurvivor.has(survivorKey)) continue;
    seenSurvivor.add(survivorKey);
    survivors.push(item);
  }

  const rebuilt = migratePlaybackHistoryStore(survivors, now);
  const { store, pruned, prunedTitleKeys } = pruneHistoryStore(
    rebuilt,
    options?.maxTitles ?? MAX_HISTORY_ITEMS,
    now,
  );
  const prunedTitleKeySet = new Set(prunedTitleKeys);
  for (const item of pruned) {
    const type = normalizeHistoryMediaType(item.type || item.mediaType);
    if (prunedTitleKeySet.has(playbackTitleKey(item.id, type))) {
      const key = playbackTitleKey(item.id, type);
      deleted[key] = preserveTombstoneTimestamp(deleted[key], item.updatedAt, now);
      if (item.tmdbId !== undefined && item.tmdbId !== null) {
        const tmdbKey = playbackTitleKey(item.tmdbId, type);
        deleted[tmdbKey] = preserveTombstoneTimestamp(deleted[tmdbKey], item.updatedAt, now);
      }
    } else if (type === 'series' && isValidSeasonEpisode(item.season, item.episode)) {
      const key = playbackEpisodeKey(item.id, type, item.season, item.episode);
      deleted[key] = preserveTombstoneTimestamp(deleted[key], item.updatedAt, now);
    }
  }
  deleted = capDeletedStore(deleted);
  return { store, deleted, pruned, prunedTitleKeys, filteredRemoteByTombstone, purgedGhostFromCloud };
}

// ---------------------------------------------------------------------------
// Storage local (resiliente: localStorage falhando NÃO bloqueia a nuvem;
// o cache em memória vira a fonte durante a sessão)
// ---------------------------------------------------------------------------

// Caches por perfil: perfil principal usa as chaves legadas; os demais
// usam chaves sufixadas (scopedStorageKey). Trocar de perfil não mistura
// histórico/onde-parei nem tombstones entre perfis.
interface HistoryCacheEntry {
  raw: string | null | undefined;
  store: Record<string, PlaybackHistoryItem>;
  authoritative: boolean;
}
interface DeletedCacheEntry {
  raw: string | null | undefined;
  store: Record<string, number>;
  authoritative: boolean;
}
const historyCaches = new Map<string, HistoryCacheEntry>();
const deletedCaches = new Map<string, DeletedCacheEntry>();

function historyCache(profileId: string): HistoryCacheEntry {
  let entry = historyCaches.get(profileId);
  if (!entry) {
    entry = { raw: undefined, store: {}, authoritative: false };
    historyCaches.set(profileId, entry);
  }
  return entry;
}
function deletedCache(profileId: string): DeletedCacheEntry {
  let entry = deletedCaches.get(profileId);
  if (!entry) {
    entry = { raw: undefined, store: {}, authoritative: false };
    deletedCaches.set(profileId, entry);
  }
  return entry;
}

function getDeletedStore(profileId: string = readActiveProfileId()): Record<string, number> {
  const pid = sanitizeProfileId(profileId);
  const cache = deletedCache(pid);
  if (cache.authoritative) return cache.store;
  try {
    const raw = localStorage.getItem(scopedStorageKey(DELETED_STORAGE_KEY, pid));
    if (raw === cache.raw) return cache.store;
    const parsed = raw ? JSON.parse(raw) : {};
    cache.raw = raw;
    cache.store = parsed && typeof parsed === 'object' ? capDeletedStore(parsed) : {};
    return cache.store;
  } catch {
    return cache.store;
  }
}

function saveDeletedStore(store: Record<string, number>, profileId: string = readActiveProfileId()): boolean {
  const pid = sanitizeProfileId(profileId);
  const cache = deletedCache(pid);
  const capped = capDeletedStore(store);
  cache.store = capped;
  try {
    const serialized = JSON.stringify(capped);
    localStorage.setItem(scopedStorageKey(DELETED_STORAGE_KEY, pid), serialized);
    cache.raw = serialized;
    cache.authoritative = false;
    return true;
  } catch (e) {
    cache.authoritative = true;
    console.warn("Erro ao salvar itens removidos do historico (segue em memória + nuvem):", e);
    return false;
  }
}

function makeDeletedKey(
  id: string | number,
  type?: 'movie' | 'series',
  season?: number | null,
  episode?: number | null,
): string {
  if (!type) return String(id);
  return playbackEpisodeKey(id, type, season, episode);
}

function markAsDeletedLocally(
  id: string | number,
  type?: 'movie' | 'series',
  season?: number | null,
  episode?: number | null,
  profileId: string = readActiveProfileId(),
  itemUpdatedAt?: number,
) {
  const store = { ...getDeletedStore(profileId) };
  const key = makeDeletedKey(id, type, season, episode);
  // Primeiro timestamp manda (ver preserveTombstoneTimestamp): sem
  // itemUpdatedAt é repetição da mesma remoção/conclusão.
  store[key] = preserveTombstoneTimestamp(store[key], itemUpdatedAt, Date.now());
  saveDeletedStore(store, profileId);
  return getDeletedStore(profileId);
}

/**
 * Tombstone só na TRANSIÇÃO p/ removido/concluído: se a chave já está
 * tombstonada, preserva o timestamp original. Renovar a cada save nos
 * créditos empurrava o tombstone p/ depois de um rewatch começado em
 * outro aparelho (updatedAt entre o 1º save e o último), e o merge
 * apagava esse rewatch novo. Retorna true se registrou tombstone novo.
 */
function markAsDeletedIfAbsent(
  id: string | number,
  type?: 'movie' | 'series',
  season?: number | null,
  episode?: number | null,
  profileId: string = readActiveProfileId(),
): boolean {
  if (getDeletedStore(profileId)[makeDeletedKey(id, type, season, episode)]) return false;
  markAsDeletedLocally(id, type, season, episode, profileId);
  return true;
}

/** Maior tombstone de título entre os ids candidatos (canônico/legado). */
function titleTombstoneAt(
  ids: Array<string | number>,
  type: 'movie' | 'series',
  profileId: string,
): number {
  const deleted = getDeletedStore(profileId);
  let latest = 0;
  for (const id of ids) {
    latest = Math.max(latest, deleted[makeDeletedKey(id, type)] || 0, deleted[String(id)] || 0);
  }
  return latest;
}

function unmarkAsDeletedLocally(
  id: string | number,
  type?: 'movie' | 'series',
  season?: number | null,
  episode?: number | null,
  profileId: string = readActiveProfileId(),
) {
  const current = getDeletedStore(profileId);
  const keys = [makeDeletedKey(id, type), String(id)];
  if (type && isValidSeasonEpisode(season, episode)) {
    keys.push(makeDeletedKey(id, type, season, episode));
  }
  if (keys.some((k) => current[k])) {
    const store = { ...current };
    for (const k of keys) delete store[k];
    saveDeletedStore(store, profileId);
  }
}

function persistHistoryStore(
  store: Record<string, PlaybackHistoryItem>,
  profileId: string = readActiveProfileId(),
): boolean {
  const pid = sanitizeProfileId(profileId);
  const cache = historyCache(pid);
  cache.store = store;
  try {
    const serialized = JSON.stringify(store);
    localStorage.setItem(scopedStorageKey(STORAGE_KEY, pid), serialized);
    cache.raw = serialized;
    cache.authoritative = false;
    return true;
  } catch (e) {
    cache.authoritative = true;
    console.warn("Erro ao salvar histórico local (segue em memória + nuvem):", e);
    return false;
  }
}

function getStore(profileId: string = readActiveProfileId()): Record<string, PlaybackHistoryItem> {
  const pid = sanitizeProfileId(profileId);
  const cache = historyCache(pid);
  if (cache.authoritative) return cache.store;
  try {
    const raw = localStorage.getItem(scopedStorageKey(STORAGE_KEY, pid));
    if (!raw) {
      cache.raw = raw;
      cache.store = {};
      return cache.store;
    }
    if (raw === cache.raw) return cache.store;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      cache.raw = raw;
      cache.store = {};
      return cache.store;
    }
    // Purgar IDs fantasmas conhecidos (ex: 1101412) do store local
    let hasGhost = false;
    for (const key of Object.keys(parsed)) {
      const it = parsed[key];
      if (it && (GHOST_HISTORY_IDS.has(String(it.id)) || GHOST_HISTORY_IDS.has(String(it.tmdbId)))) {
        delete parsed[key];
        hasGhost = true;
      }
    }
    // Migração de formato na leitura: mapa antigo (só pointer) ganha
    // as entradas por episódio e é regravado canônico (só local; a
    // nuvem recebe na próxima sincronização/fetch).
    const migrated = migratePlaybackHistoryStore(parsed);
    const serialized = JSON.stringify(migrated);
    if (hasGhost || serialized !== raw) {
      persistHistoryStore(migrated, pid);
      return cache.store;
    }
    cache.raw = raw;
    cache.store = migrated;
    return cache.store;
  } catch {
    return cache.store;
  }
}

function stableStringify(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value) ?? '';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

// ---------------------------------------------------------------------------
// Sincronização com a nuvem: throttle max-wait + dirty/retry + transação
// ---------------------------------------------------------------------------

let syncTimer: any = null;
let syncInFlight: Promise<void> | null = null;
let flushQueuedImmediate = false;
let dirtyUid: string | null = null;
let dirtyProfileId: string = DEFAULT_PROFILE_ID;
let dirtySince = 0;
let mutationGen = 0;
let syncedGen = 0;
let retryAttempt = 0;
/** Bloqueio por erro permanente, por assinatura do payload: save de
 *  play a cada ~30s NÃO rearma (antes cada mutação nova tentava de
 *  novo e o 400 voltava o play inteiro). Rearma só se o payload
 *  ENCOLHER (remoção/poda) ou em flush manual explícito. */
export interface PermanentHistoryBlock {
  profileId: string;
  codeClass: string;
  bytes: number;
  hash: string;
}
let permanentBlock: PermanentHistoryBlock | null = null;

// Recupera a flag "sujo" de uma sessão anterior (fechou offline, por
// exemplo). A flag carrega o uid: nunca envia para outra conta.
try {
  const bootProfileId = readActiveProfileId();
  const rawDirty = typeof localStorage !== 'undefined'
    ? (localStorage.getItem(scopedStorageKey(DIRTY_STORAGE_KEY, bootProfileId)) ||
       localStorage.getItem(DIRTY_STORAGE_KEY))
    : null;
  if (rawDirty) {
    const parsedDirty = JSON.parse(rawDirty);
    if (parsedDirty && typeof parsedDirty.uid === 'string' && parsedDirty.uid) {
      dirtyUid = parsedDirty.uid;
      dirtyProfileId = sanitizeProfileId(parsedDirty.profileId || bootProfileId);
      dirtySince = Number(parsedDirty.at) || Date.now();
      mutationGen = 1;
      syncedGen = 0;
    }
  }
} catch {}

function persistDirtyFlag() {
  try {
    const key = scopedStorageKey(DIRTY_STORAGE_KEY, dirtyProfileId);
    if (dirtyUid && mutationGen > syncedGen) {
      localStorage.setItem(key, JSON.stringify({ uid: dirtyUid, profileId: dirtyProfileId, at: dirtySince || Date.now() }));
    } else {
      localStorage.removeItem(key);
    }
  } catch {}
}

function scheduleHistoryCloudSync(delayMs?: number) {
  if (syncTimer || syncInFlight || !dirtyUid) return;
  // Quota estourada: agenda só pra depois da janela do disjuntor.
  const quotaWait = firestoreQuotaBackoffRemainingMs();
  const delay = Math.max(delayMs ?? Math.max(0, dirtySince + PLAYBACK_CLOUD_SYNC_MAX_WAIT_MS - Date.now()), quotaWait);
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void flushHistoryCloud(false);
  }, delay);
}

function markHistoryDirty(
  uid: string | null | undefined,
  mode: 'throttle' | 'immediate' | 'none' = 'throttle',
  profileId: string = readActiveProfileId(),
) {
  if (!uid) return;
  const pid = sanitizeProfileId(profileId);
  // Sujo pendente de OUTRO perfil: tenta enviar o dele antes de trocar
  // o dono da flag (a flag escopada dele continua persistida de todo
  // jeito e é recuperada no fetch/troca de volta).
  if (dirtyUid && mutationGen > syncedGen && dirtyProfileId !== pid && !syncInFlight) {
    void flushHistoryCloud(true);
  }
  if (!dirtyUid || dirtyUid !== uid || dirtyProfileId !== pid || mutationGen <= syncedGen) {
    dirtySince = Date.now();
  }
  dirtyUid = uid;
  dirtyProfileId = pid;
  mutationGen++;
  persistDirtyFlag();
  if (mode === 'immediate') {
    void flushHistoryCloud(true);
  } else if (mode === 'throttle') {
    // Throttle, NÃO debounce: o timer nasce no primeiro save sujo e
    // os saves seguintes (a cada ~4s de play) não o resetam. A nuvem
    // acompanha o play com no máximo ~2min de atraso.
    scheduleHistoryCloudSync();
  }
}

/** Remove campos undefined/null recursivamente — Firestore rejeita undefined */
function sanitizeForFirestore(obj: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeForFirestore(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Payload enxuto de UM item p/ a nuvem: cai duplicata derivável
 * (mediaType=type, imageUrl/poster iguais ao backdrop, playerUrl de
 * série no padrão derivável de tmdb+S/E). Leitura reconstrói
 * (sanitizeHistoryItem/resolveMediaCovers); local segue completo.
 * Era ~700B/item com 3 URLs de capa + playerUrl repetidos em pointer
 * E episódio — o mapa inteiro regravado a cada sync encostava o doc
 * no limite de 1 MiB (400 failed-precondition, 2026-12-15).
 */
export function historyCloudItem(item: PlaybackHistoryItem): Record<string, any> {
  const out: Record<string, any> = { ...item };
  // Última defesa do orçamento: nenhum campo de string gigante sobe,
  // mesmo se o item local nasceu fora do sanitize (save direto).
  out.title = capHistoryString(out.title, 300) || '';
  if (out.episodeTitle) out.episodeTitle = capHistoryString(out.episodeTitle, 300);
  for (const field of ['imageUrl', 'backdropUrl', 'posterUrl', 'playerUrl'] as const) {
    if (out[field]) out[field] = capHistoryString(out[field], 2048);
  }
  if (out.quality) out.quality = capHistoryString(out.quality, 64);
  if (out.serverKey) out.serverKey = capHistoryString(out.serverKey, 64);
  if (out.imdbId) out.imdbId = capHistoryString(out.imdbId, 32);
  if (out.mediaType === out.type) delete out.mediaType;
  if (out.completed === false) delete out.completed;
  if (out.isCam === false) delete out.isCam;
  if (out.isAnime === false) delete out.isAnime;
  if (out.imageUrl && (out.imageUrl === out.backdropUrl || out.imageUrl === out.posterUrl)) delete out.imageUrl;
  if (out.posterUrl && out.posterUrl === out.backdropUrl) delete out.posterUrl;
  const tmdb = item.tmdbId || item.id;
  if (item.type === 'series' && item.season && item.episode &&
      out.playerUrl === `https://v1.watchplay.shop/tvshow/${tmdb}/${item.season}/${item.episode}`) {
    delete out.playerUrl;
  }
  return sanitizeForFirestore(out);
}

export function historyCloudPayload(
  store: Record<string, PlaybackHistoryItem>,
): Record<string, Record<string, any>> {
  const out: Record<string, Record<string, any>> = {};
  for (const [key, item] of Object.entries(store || {})) out[key] = historyCloudItem(item);
  return out;
}

/** Diff por chave entre o mapa que está na nuvem e o próximo:
 *  só entra no commit o que mudou; chave que saiu vira deleteField. */
export function diffHistoryCloudMaps(
  remote: Record<string, any>,
  next: Record<string, any>,
): { set: Record<string, any>; deleteKeys: string[] } {
  const set: Record<string, any> = {};
  const deleteKeys: string[] = [];
  for (const [key, value] of Object.entries(next || {})) {
    if (stableStringify(remote?.[key]) !== stableStringify(value)) set[key] = value;
  }
  for (const key of Object.keys(remote || {})) {
    if (!(key in (next || {}))) deleteKeys.push(key);
  }
  return { set, deleteKeys };
}

/** Erro permanente de escrita: repetir o MESMO payload nunca passa
 *  (doc grande demais, regra, payload inválido). Retry só com
 *  mutação nova — martelar a cada 60s era loop infinito no console. */
export function isPermanentHistorySyncError(error: any): boolean {
  const code = String(error?.code || '');
  return code === 'failed-precondition' || code === 'invalid-argument' ||
    code === 'permission-denied' || code.endsWith('/failed-precondition') ||
    code.endsWith('/invalid-argument') || code.endsWith('/permission-denied');
}

export function historyPayloadSignature(
  store: Record<string, PlaybackHistoryItem>,
  deleted: Record<string, number>,
): { bytes: number; hash: string } {
  const serialized = stableStringify({
    history: historyCloudPayload(store || {}),
    deleted: deleted || {},
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < serialized.length; i++) {
    hash ^= serialized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return {
    bytes: estimateHistoryStoreBytes(store || {}) + estimateDeletedStoreBytes(deleted || {}),
    hash: (hash >>> 0).toString(16),
  };
}

export function permanentHistoryCodeClass(error: any): string {
  const code = String(error?.code || '');
  if (code.endsWith('failed-precondition')) return 'failed-precondition';
  if (code.endsWith('invalid-argument')) return 'invalid-argument';
  if (code.endsWith('permission-denied')) return 'permission-denied';
  return code || 'permanent';
}

/** Rearme do bloqueio permanente: só payload menor ou pedido manual.
 *  Hash igual/maior (save de play mexendo currentTime) continua
 *  bloqueado — era o erro voltando a cada ~30s de reprodução. */
export function shouldRetryAfterPermanentBlock(
  block: PermanentHistoryBlock | null,
  current: { bytes: number; hash: string },
  manual: boolean = false,
): boolean {
  if (!block || manual) return true;
  return current.bytes < block.bytes;
}

function isPlainMap(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function incrementalAvailable(): boolean {
  return typeof deleteField === 'function' && typeof FieldPath === 'function';
}

/** Argumentos FieldPath/valor p/ update incremental de um mapa
 *  (histórico ou tombstones) dentro do doc do usuário. */
function incrementalArgs(
  basePath: string[],
  remote: Record<string, any>,
  next: Record<string, any>,
): any[] {
  const { set, deleteKeys } = diffHistoryCloudMaps(remote, next);
  const args: any[] = [];
  for (const [key, value] of Object.entries(set)) {
    args.push(new FieldPath(...basePath, key), value);
  }
  for (const key of deleteKeys) {
    args.push(new FieldPath(...basePath, key), deleteField());
  }
  return args;
}

function serverTimestampValue(): any {
  // serverTimestamp no campo irmão (nunca dentro do mapa: o merge por
  // item usa o updatedAt numérico do cliente e não pode quebrar).
  return typeof serverTimestamp === 'function' ? serverTimestamp() : Date.now();
}

/**
 * Escrita na nuvem por transação read-merge-write INCREMENTAL: lê o
 * documento, mescla por item (updatedAt/tombstone) e grava SÓ as
 * chaves que mudaram (FieldPath + deleteField), nunca o mapa inteiro.
 * Regravar o mapa todo a cada sync (centenas de itens x ~700B) foi o
 * que encostou o doc no limite e gerou o 400 failed-precondition.
 * Sem loop: diff vazio = nenhuma escrita de mapa.
 */
async function pushHistoryToCloud(
  capturedUid: string,
  localStore: Record<string, PlaybackHistoryItem>,
  localDeleted: Record<string, number>,
  legacyMirror: boolean,
  profileId: string = DEFAULT_PROFILE_ID,
): Promise<PlaybackHistoryMergeResult> {
  const pid = sanitizeProfileId(profileId);
  const isDefault = pid === DEFAULT_PROFILE_ID;
  const historyPath = isDefault ? ["historicoReproducao"] : ["historicoReproducaoPorPerfil", pid];
  const deletedPath = isDefault ? ["historicoRemovido"] : ["historicoRemovidoPorPerfil", pid];
  const remoteFromData = (data: any) => isDefault
    ? {
        history: data.historicoReproducao || data.playbackHistory || {},
        deleted: data.historicoRemovido || {},
        // Campo legado presente: migração apaga ele uma vez (senão o
        // array antigo segue ocupando o documento p/ sempre).
        hasLegacyField: 'playbackHistory' in data,
      }
    : {
        history: data.historicoReproducaoPorPerfil?.[pid] || {},
        deleted: data.historicoRemovidoPorPerfil?.[pid] || {},
        hasLegacyField: false,
      };
  const fullFields = (result: PlaybackHistoryMergeResult, deleteLegacyField = false) => isDefault
    ? {
        historicoReproducao: historyCloudPayload(result.store),
        historicoRemovido: result.deleted,
        historicoAtualizadoEm: serverTimestampValue(),
        ...(deleteLegacyField && incrementalAvailable()
          ? { playbackHistory: deleteField() }
          : {}),
      }
    : {
        historicoReproducaoPorPerfil: { [pid]: historyCloudPayload(result.store) },
        historicoRemovidoPorPerfil: { [pid]: result.deleted },
        historicoAtualizadoEm: serverTimestampValue(),
      };
  // Diff contra o mapa COMO ESTÁ na nuvem (cru), comparado já no
  // formato enxuto: item antigo "gordo" difere uma vez, é regravado
  // enxuto e depois estabiliza (sem loop).
  const writeIncremental = (
    write: (args: any[]) => void,
    remoteHistory: unknown,
    remoteDeleted: Record<string, number>,
    result: PlaybackHistoryMergeResult,
    deleteLegacyField = false,
  ) => {
    const remoteMap = isPlainMap(remoteHistory) ? remoteHistory : {};
    const diffArgs = [
      ...incrementalArgs(historyPath, remoteMap, historyCloudPayload(result.store)),
      ...incrementalArgs(deletedPath, isPlainMap(remoteDeleted) ? remoteDeleted : {}, result.deleted),
    ];
    // Diff vazio: NÃO escrever nem o timestamp. Commit só-de-timestamp
    // (updateMask vazio no log 2026-12-29) forçava precondição de
    // updateTime e perdia a corrida p/ outro sync/aba à toa.
    if (!diffArgs.length && !(deleteLegacyField && isDefault)) return false;
    const args = [
      ...diffArgs,
      new FieldPath("historicoAtualizadoEm"), serverTimestampValue(),
      ...(deleteLegacyField && isDefault
        ? [new FieldPath("playbackHistory"), deleteField()]
        : []),
    ];
    write(args);
    return true;
  };
  // Campo remoto NÃO-mapa (array legado/primo): FieldPath dentro dele
  // é invalid-argument p/ sempre. Migração grava fullFields uma vez
  // (substitui o campo) + deleteField do legado; depois incremental.
  const needsFullMigration = (remoteHistory: unknown, remoteDeleted: unknown) =>
    !isPlainMap(remoteHistory) || !isPlainMap(remoteDeleted);
  if (typeof runTransaction === 'function') {
    let txWrote = false;
    let txResult: PlaybackHistoryMergeResult | null = null;
    // Contenção (failed-precondition/aborted) ganha até 2 novas
    // tentativas de transação com leitura fresca antes da escrita
    // direta: o doc é escrito por presença/assistidos/outra aba e a
    // precondição de updateTime perde a corrida (log 2027-01-01,
    // remoção da Hilda). Re-ler e re-mesclar preserva o merge
    // atômico; escrita direta fica só pro caso persistente.
    for (let txAttempt = 0; ; txAttempt++) {
    try {
      const merged = await runTransaction(db, async (tx) => {
        txWrote = false;
        const userRef = doc(db, "usuarios", capturedUid);
        const snap = await tx.get(userRef);
        let remoteHistory: unknown = {};
        let remoteDeleted: Record<string, number> = {};
        let legacyExists = false;
        let legacyHistory: unknown = {};
        let legacyDeleted: Record<string, number> = {};
        let hasLegacyField = false;
        let legacyDocHasLegacyField = false;
        if (snap.exists()) {
          const remote = remoteFromData(snap.data() || {});
          remoteHistory = remote.history;
          remoteDeleted = remote.deleted;
          hasLegacyField = remote.hasLegacyField;
        } else {
          const legacySnap = await tx.get(doc(db, "users", capturedUid));
          if (legacySnap.exists()) {
            legacyExists = true;
            const remote = remoteFromData(legacySnap.data() || {});
            remoteHistory = remote.history;
            remoteDeleted = remote.deleted;
            legacyHistory = remote.history;
            legacyDeleted = remote.deleted;
            legacyDocHasLegacyField = remote.hasLegacyField;
          }
        }
        const result = txResult = mergePlaybackHistoryStores(
          localStore,
          remoteHistory,
          mergeDeletedStores(localDeleted, remoteDeleted),
          { currentUid: capturedUid, profileId: pid },
        );
        // Conta legada (só users/): grava SÓ no doc legado — setDoc em
        // usuarios/ criava doc sombra que escondia assinatura/perfis.
        // Nenhum doc: não escreve (não ressuscita conta removida).
        if (!snap.exists() && !legacyExists) return result;
        const targetRef = snap.exists() ? userRef : doc(db, "users", capturedUid);
        const targetHistory = snap.exists() ? remoteHistory : legacyHistory;
        const targetDeleted = snap.exists() ? remoteDeleted : legacyDeleted;
        const targetLegacyField = snap.exists() ? hasLegacyField : legacyDocHasLegacyField;
        if (incrementalAvailable() && typeof (tx as any).update === 'function' &&
            !needsFullMigration(targetHistory, targetDeleted)) {
          txWrote = writeIncremental((args) => (tx as any).update(targetRef, ...args), targetHistory, targetDeleted, result, targetLegacyField) || txWrote;
        } else {
          txWrote = true;
          tx.set(targetRef, fullFields(result, targetLegacyField), {
            mergeFields: isDefault
              ? ["historicoReproducao", "historicoRemovido", "historicoAtualizadoEm",
                 ...(targetLegacyField && incrementalAvailable() ? ["playbackHistory"] : [])]
              : [`historicoReproducaoPorPerfil.${pid}`, `historicoRemovidoPorPerfil.${pid}`, "historicoAtualizadoEm"],
          });
        }
        if (snap.exists() && legacyExists && isDefault) {
          const legacyRef = doc(db, "users", capturedUid);
          if (incrementalAvailable() && typeof (tx as any).update === 'function' &&
              !needsFullMigration(legacyHistory, legacyDeleted)) {
            txWrote = writeIncremental((args) => (tx as any).update(legacyRef, ...args), legacyHistory, legacyDeleted, result, legacyDocHasLegacyField) || txWrote;
          } else {
            txWrote = true;
            tx.set(legacyRef, {
              historicoReproducao: historyCloudPayload(result.store),
              historicoRemovido: result.deleted,
              ...(legacyDocHasLegacyField && incrementalAvailable()
                ? { playbackHistory: deleteField() }
                : {}),
            }, {
              mergeFields: ["historicoReproducao", "historicoRemovido",
                ...(legacyDocHasLegacyField && incrementalAvailable() ? ["playbackHistory"] : [])],
            });
          }
        }
        return result;
      });
      if (legacyMirror && isDefault) {
        // Espelho legado fora da transação: sem leitura prévia não há
        // diff; updateDoc do mapa enxuto (falha sem criar doc).
        updateDoc(doc(db, "users", capturedUid), {
          historicoReproducao: historyCloudPayload(merged.store),
          historicoRemovido: merged.deleted,
        }).catch(() => {});
      }
      return merged;
    } catch (e: any) {
      // Irmão do watchedEpisodes: failed-precondition/aborted da
      // transação é contenção (precondição de updateTime perde pra
      // outro sync/aba escrevendo no mesmo doc), não payload morto.
      // Escrita direta incremental sem precondição resolve; doc
      // grande demais falha nela igual e o bloqueio permanente vale.
      const code = String(e?.code || '');
      if (code !== 'unimplemented' && !code.endsWith('failed-precondition') && !code.endsWith('aborted')) throw e;
      // Transação SEM escrita (diff vazio) vira commit só-verify: a
      // precondição de updateTime perde p/ qualquer outro sync e o
      // 400 no console (2026-12-30) não é perda — nada havia p/
      // gravar; o remoto mais novo entra pelo listener/próximo sync.
      if (!txWrote && txResult && code !== 'unimplemented') return txResult;
      if (code !== 'unimplemented' && txAttempt < 2) continue;
      console.warn("[Firestore Sync] Transação do histórico perdeu a corrida/indisponível, escrita direta incremental:", e);
    }
    break;
    }
  }
  // Último recurso (SDK/WebView sem transação): lê, mescla e grava só
  // o diff; sem leitura possível, mapa enxuto com mergeFields (chave
  // removida não ressuscita).
  let remoteHistory: unknown = {};
  let remoteDeleted: Record<string, number> = {};
  let docExists = false;
  let hasLegacyField = false;
  let targetCollection: "usuarios" | "users" | null = null;
  try {
    let snap = await getDoc(doc(db, "usuarios", capturedUid));
    if (snap.exists()) targetCollection = "usuarios";
    else {
      snap = await getDoc(doc(db, "users", capturedUid));
      if (snap.exists()) targetCollection = "users";
    }
    if (snap.exists()) {
      docExists = true;
      const remote = remoteFromData(snap.data() || {});
      remoteHistory = remote.history;
      remoteDeleted = remote.deleted;
      hasLegacyField = remote.hasLegacyField;
    }
  } catch {}
  const merged = mergePlaybackHistoryStores(
    localStore,
    remoteHistory,
    mergeDeletedStores(localDeleted, remoteDeleted),
    { currentUid: capturedUid, profileId: pid },
  );
  if (!targetCollection) return merged; // nenhum doc: não cria sombra
  const targetRef = doc(db, targetCollection, capturedUid);
  if (docExists && incrementalAvailable() && !needsFullMigration(remoteHistory, remoteDeleted)) {
    const args: any[] = [];
    writeIncremental((a) => args.push(...a), remoteHistory, remoteDeleted, merged, hasLegacyField);
    if (args.length) await (updateDoc as any)(targetRef, ...args);
  } else if (isDefault) {
    await setDoc(targetRef, fullFields(merged, hasLegacyField), {
      mergeFields: ["historicoReproducao", "historicoRemovido", "historicoAtualizadoEm",
        ...(hasLegacyField && incrementalAvailable() ? ["playbackHistory"] : [])],
    });
  } else {
    await setDoc(targetRef, fullFields(merged), {
      mergeFields: [`historicoReproducaoPorPerfil.${pid}`, `historicoRemovidoPorPerfil.${pid}`, "historicoAtualizadoEm"],
    });
  }
  if (legacyMirror && isDefault && targetCollection === "usuarios") {
    updateDoc(doc(db, "users", capturedUid), {
      historicoReproducao: historyCloudPayload(merged.store),
      historicoRemovido: merged.deleted,
    }).catch(() => {});
  }
  return merged;
}

function applyMergedHistoryLocally(
  merged: PlaybackHistoryMergeResult,
  capturedUid: string,
  profileId: string = DEFAULT_PROFILE_ID,
) {
  const pid = sanitizeProfileId(profileId);
  // Mescla de novo com o local atual DO MESMO PERFIL: save que entrou
  // durante a transação não pode regredir ao aplicar o resultado dela,
  // e troca de perfil no meio não recebe o histórico do outro.
  const final = mergePlaybackHistoryStores(
    getStore(pid),
    merged.store,
    mergeDeletedStores(getDeletedStore(pid), merged.deleted),
    { currentUid: capturedUid, profileId: pid },
  );
  saveDeletedStore(final.deleted, pid);
  if (stableStringify(final.store) !== stableStringify(getStore(pid))) {
    persistHistoryStore(final.store, pid);
    if (pid === readActiveProfileId()) {
      try {
        window.dispatchEvent(new CustomEvent("playinfinity:history_updated", { detail: final.store }));
      } catch {}
    }
  }
  return final;
}

async function flushHistoryCloud(immediate: boolean, manual: boolean = false): Promise<void> {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const user = auth?.currentUser;
  // Só envia para a conta que sujou o histórico; sem usuário ou conta
  // trocada, a flag suja fica persistida para o fetch/flush certo.
  if (!user || !dirtyUid || !shouldSyncForUid(dirtyUid, user.uid)) return;
  // Disjuntor de quota: flush imediato (pagehide/fechar player) NÃO
  // fura a janela — era o BatchGet a cada ~1s no log de 2026-12-27.
  // Flag suja persiste e o timer reenvia quando a janela fechar.
  if (!manual && firestoreQuotaBackoffRemainingMs() > 0) { scheduleHistoryCloudSync(); return; }
  if (permanentBlock && permanentBlock.profileId === dirtyProfileId &&
      !shouldRetryAfterPermanentBlock(
        permanentBlock,
        historyPayloadSignature(getStore(dirtyProfileId), getDeletedStore(dirtyProfileId)),
        manual,
      )) return;
  if (syncInFlight) {
    if (immediate) flushQueuedImmediate = true;
    return syncInFlight;
  }
  const capturedUid = user.uid;
  const capturedProfileId = dirtyProfileId;
  const genAtStart = mutationGen;
  const cycleStartedAt = Date.now();
  const signatureAtStart = historyPayloadSignature(
    getStore(capturedProfileId), getDeletedStore(capturedProfileId));
  syncInFlight = (async () => {
    try {
      const merged = await pushHistoryToCloud(capturedUid, getStore(capturedProfileId), getDeletedStore(capturedProfileId), immediate, capturedProfileId);
      noteFirestoreSuccess();
      retryAttempt = 0;
      permanentBlock = null;
      if (shouldSyncForUid(capturedUid, auth?.currentUser?.uid)) {
        const final = applyMergedHistoryLocally(merged, capturedUid, capturedProfileId);
        if (mutationGen === genAtStart && stableStringify(final.store) === stableStringify(merged.store)) {
          syncedGen = genAtStart;
          if (dirtyProfileId === capturedProfileId) {
            dirtyUid = null;
            dirtySince = 0;
          }
          persistDirtyFlag();
        } else if (dirtyProfileId === capturedProfileId) {
          // Entrou save durante a transação (ou o merge local gerou
          // algo novo): próximo ciclo conta do início deste flush,
          // mantendo o teto de ~30s de atraso sem virar loop.
          if (mutationGen === genAtStart) mutationGen++;
          dirtyUid = capturedUid;
          dirtyProfileId = capturedProfileId;
          dirtySince = cycleStartedAt;
          persistDirtyFlag();
          scheduleHistoryCloudSync();
        } else {
          // Sujo agora é de outro perfil: agenda o envio dele.
          scheduleHistoryCloudSync();
        }
      }
    } catch (e) {
      if (isPermanentHistorySyncError(e)) {
        // Permanente (ex.: 400 failed-precondition): bloqueia por
        // classe+assinatura. Save de play NÃO rearma; só payload
        // menor (remoção/poda) ou flush manual tenta de novo.
        permanentBlock = {
          profileId: capturedProfileId,
          codeClass: permanentHistoryCodeClass(e),
          bytes: signatureAtStart.bytes,
          hash: signatureAtStart.hash,
        };
        console.warn("[Firestore Sync] Escrita do histórico recusada (sem retry até encolher/manual):", e);
      } else if (isFirestoreQuotaError(e)) {
        // Quota diária: janela longa compartilhada, sem martelar.
        const wait = noteFirestoreError(e);
        retryAttempt++;
        console.warn(`[Firestore Sync] Quota do Firestore estourada — histórico aguarda ${Math.ceil(wait / 60000)}min sem tentar.`);
        if (dirtyUid === capturedUid && dirtyProfileId === capturedProfileId) {
          scheduleHistoryCloudSync(wait);
        }
      } else {
        // Offline/erro transitório: continua sujo e tenta de novo com
        // backoff; o evento `online` também força o reenvio.
        retryAttempt++;
        console.warn("[Firestore Sync] Falha ao sincronizar histórico (retry agendado):", e);
        if (dirtyUid === capturedUid && dirtyProfileId === capturedProfileId) {
          scheduleHistoryCloudSync(playbackCloudRetryDelayMs(retryAttempt));
        }
      }
    } finally {
      syncInFlight = null;
      if (flushQueuedImmediate) {
        flushQueuedImmediate = false;
        if (dirtyUid) void flushHistoryCloud(true);
      }
    }
  })();
  return syncInFlight;
}

/**
 * Flush explícito para pagehide/visibilitychange/fechar o player:
 * envia agora o que estiver sujo (transação read-merge-write).
 * Sem keepalive de propósito: a alternativa seria REST com o ID
 * token no header e sem transação — exporia credencial e perderia o
 * merge. Se a página fechar no meio, a flag suja + o localStorage
 * garantem o reenvio no próximo login/fetch/online.
 */
export function flushPlaybackHistoryCloud(options?: { manual?: boolean }): Promise<void> {
  return flushHistoryCloud(true, options?.manual === true);
}

/** Há histórico local ainda não confirmado na nuvem? */
export function isPlaybackHistoryCloudDirty(): boolean {
  return !!dirtyUid && mutationGen > syncedGen;
}

/**
 * Zera o estado em memória do histórico (caches, timers, flag suja,
 * guarda anti-regressão). NÃO apaga o localStorage — quem chama é o
 * fluxo de troca de conta/cadastro, junto de clearLocalUserData().
 * Sem isso, o cache em memória ressuscitaria o histórico da conta
 * anterior depois da limpeza do storage.
 */
export function clearLocalPlaybackHistoryState(): void {
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  flushQueuedImmediate = false;
  dirtyUid = null;
  dirtyProfileId = DEFAULT_PROFILE_ID;
  dirtySince = 0;
  mutationGen = 0;
  syncedGen = 0;
  retryAttempt = 0;
  permanentBlock = null;
  historyCaches.clear();
  deletedCaches.clear();
  regressionGuards.clear();
  removedTitleSuppressions.clear();
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key && key.startsWith(DIRTY_STORAGE_KEY)) localStorage.removeItem(key);
    }
  } catch {}
  // Troca de conta: Continue/fileiras pessoais relêem o escopo novo.
  try { window.dispatchEvent(new CustomEvent("playinfinity:history_updated")); } catch {}
}

// Garante que o progresso final chegue ao Firebase mesmo se o usuário
// fechar o app/tab dentro da janela do throttle, e que o que ficou
// sujo offline seja reenviado quando a conexão voltar.
if (typeof window !== "undefined") {
  const doFlush = () => { void flushPlaybackHistoryCloud(); };
  window.addEventListener("pagehide", doFlush);
  window.addEventListener("beforeunload", doFlush);
  window.addEventListener("online", doFlush);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") doFlush();
  });
  // Outra aba do mesmo navegador/conta (ex.: admin + filme no Chrome)
  // salvou progresso: o evento `storage` só dispara nas OUTRAS abas.
  // Sem isto, o Continue desta aba seguia com o card velho (30min) e
  // o clique retomava nele mesmo com o store já em 50min. getStore()
  // relê o raw mudado; aqui só avisamos as superfícies p/ reconstruir.
  window.addEventListener("storage", (e) => {
    if (!e.key) return;
    if (e.key === STORAGE_KEY || e.key.startsWith(`${STORAGE_KEY}__p_`) ||
        e.key === DELETED_STORAGE_KEY || e.key.startsWith(`${DELETED_STORAGE_KEY}__p_`)) {
      try { window.dispatchEvent(new CustomEvent("playinfinity:history_updated")); } catch {}
    }
  });
}

/**
 * Aplica histórico remoto já em mãos (snapshot do onSnapshot do doc do
 * usuário) direto no merge local, SEM getDoc extra. Mesmo merge do
 * fetch: por item (updatedAt/tombstone), pointer reconstruído, poda
 * com tombstone. Sem loop: só empurra de volta se o merge difere da
 * nuvem (progresso offline mais novo/tombstone local/poda/ghost);
 * depois do push o documento fica idêntico ao merge e a próxima
 * aplicação não marca sujo. `capturedUid` = conta dona do snapshot;
 * se a conta trocou no meio, nada é aplicado.
 */
export function applyRemoteHistory(
  remoteHistory: unknown,
  remoteDeletedInput?: Record<string, number> | null,
  capturedUid?: string | null,
  profileId: string = readActiveProfileId(),
  options?: { pushBack?: boolean },
): boolean {
  const pid = sanitizeProfileId(profileId);
  const uid = capturedUid ?? auth?.currentUser?.uid ?? null;
  if (capturedUid && auth?.currentUser?.uid && !shouldSyncForUid(capturedUid, auth.currentUser.uid)) {
    return false;
  }
  const remoteDeleted: Record<string, number> =
    remoteDeletedInput && typeof remoteDeletedInput === 'object' ? remoteDeletedInput : {};
  const merged = mergePlaybackHistoryStores(
    getStore(pid),
    remoteHistory || {},
    mergeDeletedStores(getDeletedStore(pid), remoteDeleted),
    { currentUid: uid, profileId: pid },
  );
  const finalMerged = merged.store;
  const pruned = merged.pruned;
  let purgedGhostFromCloud = false;
  if (merged.purgedGhostFromCloud) purgedGhostFromCloud = true;
  const filteredRemoteByTombstone = merged.filteredRemoteByTombstone;

  if (capturedUid && auth?.currentUser?.uid && !shouldSyncForUid(capturedUid, auth.currentUser.uid)) {
    return false;
  }
  saveDeletedStore(merged.deleted, pid);
  persistHistoryStore(finalMerged, pid);
  if (pid === readActiveProfileId()) {
    try {
      window.dispatchEvent(new CustomEvent("playinfinity:history_updated", { detail: finalMerged }));
    } catch {}
  }

  if (!uid || options?.pushBack === false) return true;
  // Se o merge difere da nuvem (progresso offline mais novo, formato
  // legado migrado, tombstone local), empurra de volta pela
  // transação — é assim que o progresso feito offline/fechado
  // chega à nuvem no próximo login/snapshot, sem loop (depois do
  // push, o merge passa a ser idêntico ao documento).
  const remoteCanonical = migratePlaybackHistoryStore(remoteHistory || {});
  const differsFromCloud =
    stableStringify(historyCloudPayload(finalMerged)) !== stableStringify(historyCloudPayload(remoteCanonical)) ||
    stableStringify(merged.deleted) !== stableStringify(capDeletedStore(remoteDeleted));
  if (purgedGhostFromCloud || filteredRemoteByTombstone || pruned.length > 0) {
    markHistoryDirty(uid, 'immediate', pid);
  } else if (differsFromCloud) {
    markHistoryDirty(uid, 'immediate', pid);
  } else if (dirtyUid === uid && dirtyProfileId === pid) {
    // Nuvem já tem tudo: a flag suja era de algo já sincronizado.
    syncedGen = mutationGen;
    dirtyUid = null;
    dirtySince = 0;
    persistDirtyFlag();
  }
  return true;
}

export async function fetchHistoryFromCloud(): Promise<void> {
  const user = auth?.currentUser;
  if (!user) return;
  if (firestoreQuotaBackoffRemainingMs() > 0) return; // quota: local vale
  const capturedUid = user.uid;
  // Fetch lento + troca de conta: o histórico da conta anterior não pode
  // entrar no localStorage (nem ser re-sincronizado na conta nova).
  const stillSameUser = () => shouldSyncForUid(capturedUid, auth?.currentUser?.uid);

  try {
    const snap = await fetchUserDocShared(user.uid);
    if (!stillSameUser()) return;
    if (!snap.exists) {
      // Sem documento ainda: só cria a partir de progresso sujo DESTA
      // conta (nunca empurra resíduo local de outra conta/legado).
      if (dirtyUid === capturedUid) void flushHistoryCloud(true);
      return;
    }
    const data = snap.data || {};
    const activeProfileId = readActiveProfileId();
    const byProfile = data.historicoReproducaoPorPerfil || {};
    const deletedByProfile = data.historicoRemovidoPorPerfil || {};
    // Bytes remotos ANTES do merge local (que já poda p/ o teto
    // individual): é o tamanho real no documento que manda na poda
    // oportunista de inativos + orçamento global.
    const remoteBytesByProfile: Record<string, number> = {};
    const measureRemote = (pid: string, history: unknown, deleted: unknown) => {
      remoteBytesByProfile[pid] =
        estimateHistoryStoreBytes(migratePlaybackHistoryStore(history || {})) +
        estimateDeletedStoreBytes(isPlainMap(deleted) ? deleted : {});
    };
    measureRemote(DEFAULT_PROFILE_ID,
      data.historicoReproducao || data.playbackHistory || {}, data.historicoRemovido || {});
    for (const pid of Object.keys(byProfile)) {
      measureRemote(sanitizeProfileId(pid), byProfile[pid] || {}, deletedByProfile[pid] || {});
    }
    applyRemoteHistory(
      data.historicoReproducao || data.playbackHistory || {},
      data.historicoRemovido || {},
      capturedUid,
      DEFAULT_PROFILE_ID,
      { pushBack: activeProfileId === DEFAULT_PROFILE_ID },
    );
    // Outros perfis: mescla no escopo local deles (troca rápida já
    // encontra o onde-parei), sem empurrar de volta por eles — exceto
    // a poda oportunista abaixo.
    for (const pid of Object.keys(byProfile)) {
      if (!stillSameUser()) return;
      applyRemoteHistory(
        byProfile[pid] || {},
        deletedByProfile[pid] || {},
        capturedUid,
        pid,
        { pushBack: activeProfileId === sanitizeProfileId(pid) },
      );
    }
    // Poda oportunista: perfil INATIVO acima do teto individual ou
    // empurrando a soma além do orçamento global encolhe agora (mais
    // antigos primeiro, tombstone preservando o 1º carimbo) e sobe
    // direto — sem isso o documento só encolhia quando aquele perfil
    // virasse ativo, e o ativo pagava o 400 do documento cheio.
    const globalTargets = planGlobalHistoryByteTargets(remoteBytesByProfile, activeProfileId);
    for (const [pid, remoteBytes] of Object.entries(remoteBytesByProfile)) {
      if (!stillSameUser()) return;
      if (pid === activeProfileId) continue;
      const target = globalTargets[pid];
      if (target === undefined && remoteBytes <= MAX_HISTORY_CLOUD_BYTES) continue;
      const targetBytes = Math.min(target ?? MAX_HISTORY_CLOUD_BYTES, MAX_HISTORY_CLOUD_BYTES);
      const { store: prunedStore, pruned, prunedTitleKeys } =
        pruneHistoryStore(getStore(pid), MAX_HISTORY_ITEMS, Date.now(), targetBytes);
      const deleted = { ...getDeletedStore(pid) };
      const prunedTitleKeySet = new Set(prunedTitleKeys);
      for (const item of pruned) {
        const type = normalizeHistoryMediaType(item.type || item.mediaType);
        if (prunedTitleKeySet.has(playbackTitleKey(item.id, type))) {
          const key = playbackTitleKey(item.id, type);
          deleted[key] = preserveTombstoneTimestamp(deleted[key], item.updatedAt, Date.now());
        } else if (type === 'series' && isValidSeasonEpisode(item.season, item.episode)) {
          const key = playbackEpisodeKey(item.id, type, item.season, item.episode);
          deleted[key] = preserveTombstoneTimestamp(deleted[key], item.updatedAt, Date.now());
        }
      }
      saveDeletedStore(deleted, pid);
      persistHistoryStore(prunedStore, pid);
      try {
        const merged = await pushHistoryToCloud(capturedUid, prunedStore, deleted, false, pid);
        if (stillSameUser()) applyMergedHistoryLocally(merged, capturedUid, pid);
      } catch (e) {
        if (isPermanentHistorySyncError(e)) {
          const signature = historyPayloadSignature(prunedStore, deleted);
          permanentBlock = {
            profileId: pid,
            codeClass: permanentHistoryCodeClass(e),
            bytes: signature.bytes,
            hash: signature.hash,
          };
        }
        console.warn("[Firestore Fetch] Poda oportunista de perfil inativo falhou:", e);
      }
    }
  } catch (e) {
    noteFirestoreError(e);
    // Offline no fetch: mantém local + flag suja; `online` reenvia.
    console.warn("[Firestore Fetch] Erro ao baixar histórico:", e);
  }
}

function saveStore(
  store: Record<string, PlaybackHistoryItem>,
  options?: { immediate?: boolean },
  profileId: string = readActiveProfileId(),
) {
  const pid = sanitizeProfileId(profileId);
  // Persistência local falhando não bloqueia despacho nem nuvem.
  persistHistoryStore(store, pid);
  if (pid === readActiveProfileId()) {
    try {
      window.dispatchEvent(new CustomEvent("playinfinity:history_updated", { detail: store }));
    } catch {}
  }
  markHistoryDirty(auth?.currentUser?.uid, options?.immediate ? 'immediate' : 'throttle', pid);
}

// Cache por temporada: "última temporada da série" não muda com frequência.
const seriesLastSeasonCache = new Map<number, Promise<{ season: number; episodeCount: number } | null>>();
const SERIES_LAST_SEASON_CACHE_MAX = 100;

/** Descobre (via TMDB) se o episódio atual é o último da série — única situação
 *  em que uma série deve sair do "Continue Assistindo" ao ser finalizada. */
function fetchSeriesFinale(tmdbId: number): Promise<{ season: number; episodeCount: number } | null> {
  if (GHOST_HISTORY_IDS.has(String(tmdbId))) return Promise.resolve(null);
  const cached = seriesLastSeasonCache.get(tmdbId);
  if (cached) return cached;

  const promise = (async (): Promise<{ season: number; episodeCount: number } | null> => {
    try {
      const data: any = await getDetails(tmdbId, 'tv');
      if (!data || !data.id) return null;
      const seasons: any[] = (data.seasons || []).filter((s: any) => Number(s.season_number) > 0);
      if (seasons.length === 0) return null;
      seasons.sort((a: any, b: any) => Number(a.season_number) - Number(b.season_number));
      const lastSeason = seasons[seasons.length - 1];
      return {
        season: Number(lastSeason.season_number),
        episodeCount: Math.max(1, Number(lastSeason.episode_count) || 1),
      };
    } catch {
      return null;
    }
  })();

  if (seriesLastSeasonCache.size >= SERIES_LAST_SEASON_CACHE_MAX) {
    seriesLastSeasonCache.delete(seriesLastSeasonCache.keys().next().value!);
  }
  seriesLastSeasonCache.set(tmdbId, promise);
  return promise;
}

/** Remove a série do histórico/Continue Assistindo somente se o episódio finalizado
 *  for o último da última temporada (séries com várias temporadas continuam lá). */
function maybeRemoveFinishedSeries(item: { id: string | number; tmdbId?: number; season?: number; episode?: number; triggerUpdatedAt?: number }, key: string, profileId: string = readActiveProfileId()): void {
  const tmdbId = Number(item.tmdbId || item.id);
  const season = Number(item.season);
  const episode = Number(item.episode);
  if (!tmdbId || !season || !episode) return;
  // Instante do save concluído que disparou a checagem: a resposta do
  // TMDB é assíncrona e, até ela voltar, o usuário pode começar um
  // rewatch (neste ou noutro aparelho, via merge). Entrada mais nova
  // que o gatilho e que não seja o próprio finale concluído é rewatch
  // — a remoção da série finalizada NÃO pode apagá-lo.
  const triggerUpdatedAt = Number(item.triggerUpdatedAt) || Date.now();

  fetchSeriesFinale(tmdbId)
    .then(finale => {
      if (!finale) return;
      if (season === finale.season && episode >= finale.episodeCount) {
        const store = { ...getStore(profileId) };
        const matchesTitle = (entry: PlaybackHistoryItem) =>
          normalizeHistoryMediaType(entry.type || entry.mediaType) === 'series' &&
          (String(entry.id) === String(item.id) || (!!item.tmdbId && String(entry.tmdbId) === String(item.tmdbId)));
        const hasNewerRewatch = Object.values(store).some(entry => {
          if (!entry || !matchesTitle(entry)) return false;
          if ((entry.updatedAt || 0) <= triggerUpdatedAt) return false;
          const isSameCompletedFinale = !!entry.completed &&
            Number(entry.season) === season && Number(entry.episode) === episode;
          return !isSameCompletedFinale;
        });
        if (hasNewerRewatch) return;
        let removed = false;
        for (const entryKey of Object.keys(store)) {
          const entry = store[entryKey];
          if (!entry) continue;
          if (matchesTitle(entry)) {
            delete store[entryKey];
            removed = true;
          }
        }
        if (removed) {
          // Tombstone: sem ele, o merge com a nuvem ressuscita a série
          // finalizada no próximo fetch.
          markAsDeletedLocally(item.id, 'series', null, null, profileId, triggerUpdatedAt);
          if (item.tmdbId) markAsDeletedLocally(item.tmdbId, 'series', null, null, profileId, triggerUpdatedAt);
          saveStore(store, { immediate: true }, profileId);
        }
      }
    })
    .catch(() => {});
}

// Guarda anti-regressão: por episódio/título, quando os saves logo
// após a abertura estão muito atrás do ponto salvo (resume não
// aplicou), segura a sobrescrita por até ~30s de tentativas. Se a
// posição baixa persistir (rewind intencional), libera; se o resume
// aplicar (posição volta perto do salvo), a guarda some.
const regressionGuards = new Map<string, { startedAt: number; attempts: number; storedTime: number }>();

// Remoção manual do título ("Remover do Continue Assistindo" / X do
// histórico) com o título AINDA tocando no mini-player: o save
// contínuo da sessão em andamento desfazia o tombstone
// (unmarkAsDeletedLocally) e o card voltava em segundos. A remoção
// registra supressão em memória por perfil+tipo+id; saves da sessão
// já aberta são ignorados até o usuário abrir o título de novo de
// propósito (clearRemovedTitleSuppression na abertura do player),
// quando o progresso volta a gravar normalmente. Só memória: fechar
// o app limpa, e o tombstone persistido segue valendo no merge.
const removedTitleSuppressions = new Set<string>();

function removedTitleKey(profileId: string, type: 'movie' | 'series', id: string | number): string {
  return `${profileId}:${type}:${String(id)}`;
}

function suppressRemovedTitle(profileId: string, type: 'movie' | 'series', ids: Array<string | number | null | undefined>): void {
  for (const id of ids) {
    if (id === null || id === undefined || String(id) === "") continue;
    removedTitleSuppressions.add(removedTitleKey(profileId, type, id));
  }
}

/** Abertura explícita do player p/ o título: reassistir recria o
 *  progresso (limpa a supressão da remoção manual anterior). */
export function clearRemovedTitleSuppression(input: {
  id: string | number;
  tmdbId?: number;
  type?: 'movie' | 'series';
  mediaType?: 'movie' | 'series';
  profileId?: string;
}): void {
  const type = normalizeHistoryMediaType(input.type || input.mediaType);
  const profileId = sanitizeProfileId(input.profileId ?? readActiveProfileId());
  for (const id of [input.id, input.tmdbId]) {
    if (id === null || id === undefined || String(id) === "") continue;
    removedTitleSuppressions.delete(removedTitleKey(profileId, type, id));
  }
}

// Intenção explícita de "reassistir do início" (Continue/Detalhes via
// initialTime=0 com ponto salvo): vale até o 1º save CONFIRMADO perto
// do início — esse save é explicitSeek e a anti-regressão não segura
// nem ressuscita o ponto antigo. Fonte que ignora o seek e toca do
// ponto antigo NÃO consome a intenção nem enfraquece a guarda: save
// perto do ponto antigo segue o fluxo normal e a intenção expira.
export const EXPLICIT_RESTART_INTENT_TTL_MS = 10 * 60 * 1000;
const explicitRestartIntents = new Map<string, number>();

function explicitRestartKey(profileId: string, episodeKeyOrTitleKey: string): string {
  return `${profileId}:${episodeKeyOrTitleKey}`;
}

export function markExplicitRestartIntent(input: {
  id: string | number;
  tmdbId?: number;
  type?: 'movie' | 'series';
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  profileId?: string;
  nowMs?: number;
}): void {
  const canonicalId = input.tmdbId || input.id;
  if (!canonicalId) return;
  const type = normalizeHistoryMediaType(input.type || input.mediaType);
  const profileId = sanitizeProfileId(input.profileId ?? readActiveProfileId());
  const key = playbackEpisodeKey(canonicalId, type, input.season, input.episode);
  explicitRestartIntents.set(
    explicitRestartKey(profileId, key),
    (input.nowMs ?? Date.now()) + EXPLICIT_RESTART_INTENT_TTL_MS,
  );
}

/** Save perto do início confirma o restart (consome); longe, não. */
export function isConfirmedRestartSave(existingCurrentTime: number, newCurrentTime: number): boolean {
  const existing = Number(existingCurrentTime);
  const next = Number(newCurrentTime);
  if (!Number.isFinite(existing) || !Number.isFinite(next)) return false;
  return isAbruptProgressRegression(existing, next) && next <= 180;
}

/**
 * Salva ou atualiza o progresso de reprodução atual de um título.
 * Grava a entrada do episódio (séries) E o pointer do título.
 * `explicitSeek: true` = posição veio de seek do usuário (nunca é
 * bloqueada pela guarda anti-regressão). `creditsStartSeconds` =
 * marcador de créditos para a regra única de concluído.
 */
export function savePlaybackProgress(item: {
  id: string | number;
  tmdbId?: number;
  imdbId?: string;
  title: string;
  type?: 'movie' | 'series';
  mediaType?: 'movie' | 'series';
  season?: number;
  episode?: number;
  episodeTitle?: string;
  currentTime: number;
  duration: number;
  imageUrl?: string;
  backdropUrl?: string;
  posterUrl?: string;
  playerUrl?: string;
  quality?: string;
  isCam?: boolean;
  isAnime?: boolean;
  serverKey?: string;
  explicitSeek?: boolean;
  creditsStartSeconds?: number | null;
  /** Perfil dono da sessão de reprodução (capturado na abertura do
   * player). Sem ele, vale o perfil ativo no instante do save. */
  profileId?: string;
}): void {
  const canonicalId = item.tmdbId || item.id;
  if (!canonicalId) return;
  if (GHOST_HISTORY_IDS.has(String(canonicalId)) || GHOST_HISTORY_IDS.has(String(item.id))) return;
  const currentTime = Number(item.currentTime);
  const duration = Number(item.duration);
  // Guards: NaN/Infinity, duração inválida, posição além da duração
  // (status de outro conteúdo/servidor) nunca entram no histórico.
  if (!Number.isFinite(currentTime) || !Number.isFinite(duration)) return;
  if (duration <= 0 || currentTime < 2 || currentTime > duration) return;

  const effectiveType = normalizeHistoryMediaType(item.type || item.mediaType);
  const hasSeasonEpisode = effectiveType === 'series' && isValidSeasonEpisode(item.season, item.episode);
  const season = hasSeasonEpisode ? Number(item.season) : undefined;
  const episode = hasSeasonEpisode ? Number(item.episode) : undefined;
  // Perfil da SESSÃO (capturado na abertura), não o ativo no save:
  // troca de perfil no meio do play (mini-player) gravava o título do
  // perfil anterior no histórico/onde-parei do novo (ex.: criança).
  const profileId = sanitizeProfileId(item.profileId ?? readActiveProfileId());
  // Título removido manualmente com a sessão ainda tocando
  // (mini-player): save contínuo não ressuscita o card. Abrir o
  // título de novo limpa a supressão (clearRemovedTitleSuppression).
  if (
    removedTitleSuppressions.has(removedTitleKey(profileId, effectiveType, canonicalId)) ||
    removedTitleSuppressions.has(removedTitleKey(profileId, effectiveType, item.id))
  ) return;
  const store = { ...getStore(profileId) };
  const key = makeHistoryKey(canonicalId, effectiveType);
  const episodeKey = hasSeasonEpisode
    ? playbackEpisodeKey(canonicalId, effectiveType, season, episode)
    : null;
  const progressPercent = Math.min(100, Math.max(0, Math.round((currentTime / duration) * 100)));
  const isCompleted = isCompletedPosition(currentTime, duration, {
    creditsStartSeconds: item.creditsStartSeconds,
  });

  // Conteúdo finalizado (regra única):
  // - Filmes: sai do "Continue Assistindo" com tombstone (sem ele o
  //   merge com a nuvem ressuscita o filme concluído).
  // - Séries: grava marcador de concluído (completed) no episódio e
  //   no pointer — descartar mantinha o progresso antigo e o resume
  //   voltava nos créditos. Só sai da fileira se for o ÚLTIMO
  //   episódio da ÚLTIMA temporada (maybeRemoveFinishedSeries).
  if (isCompleted && effectiveType !== 'series') {
    // Rewatch mais novo que o tombstone (começado noutro aparelho e já
    // mesclado aqui) não é apagado por save atrasado nos créditos
    // deste aparelho: a conclusão é anterior ao rewatch.
    const tombstoneAt = titleTombstoneAt([canonicalId, item.id], effectiveType, profileId);
    const hasNewerRewatch = tombstoneAt > 0 && Object.values(store).some(entry =>
      entry &&
      normalizeHistoryMediaType(entry.type || entry.mediaType) === effectiveType &&
      (String(entry.id) === String(canonicalId) || String(entry.id) === String(item.id)) &&
      !entry.completed &&
      (entry.updatedAt || 0) > tombstoneAt);
    if (hasNewerRewatch) return;
    let removed = false;
    let removedUpdatedAt = 0;
    for (const entryKey of Object.keys(store)) {
      const entry = store[entryKey];
      if (!entry) continue;
      if (normalizeHistoryMediaType(entry.type || entry.mediaType) !== effectiveType) continue;
      if (String(entry.id) === String(canonicalId) || String(entry.id) === String(item.id)) {
        removedUpdatedAt = Math.max(removedUpdatedAt, entry.updatedAt || 0);
        delete store[entryKey];
        removed = true;
      }
    }
    // Tombstone só na transição: save repetido nos créditos NÃO renova
    // o timestamp (renovar apagava rewatch começado depois da 1ª
    // conclusão) nem marca a nuvem como suja de novo.
    let tombstoneChanged = false;
    if (removed) {
      markAsDeletedLocally(canonicalId, effectiveType, null, null, profileId, removedUpdatedAt);
      if (String(item.id) !== String(canonicalId)) {
        markAsDeletedLocally(item.id, effectiveType, null, null, profileId, removedUpdatedAt);
      }
      tombstoneChanged = true;
    } else {
      tombstoneChanged = markAsDeletedIfAbsent(canonicalId, effectiveType, null, null, profileId);
      if (String(item.id) !== String(canonicalId)) {
        tombstoneChanged = markAsDeletedIfAbsent(item.id, effectiveType, null, null, profileId) || tombstoneChanged;
      }
    }
    if (removed || tombstoneChanged) {
      saveStore(store, { immediate: true }, profileId);
    }
    // Já concluído/tombstonado: nada mudou — sem escrita local, sem
    // dirty na nuvem, timestamp do tombstone preservado.
    return;
  }

  if (isCompleted && effectiveType === 'series') {
    // Série já removida (finale concluído -> maybeRemoveFinishedSeries
    // tombstonou o título): save repetido nos créditos NÃO recria a
    // entrada, NÃO desfaz o tombstone (unmark abaixo) e NÃO renova o
    // timestamp — era isso que apagava rewatch começado depois da
    // conclusão noutro aparelho. Entrada mais nova que o tombstone
    // (rewatch já mesclado aqui) segue o fluxo normal e também não é
    // sobrescrita por este save atrasado se o pointer já é o rewatch.
    const tombstoneAt = titleTombstoneAt([canonicalId, item.id], effectiveType, profileId);
    if (tombstoneAt > 0) {
      const pointer = store[key];
      const episodeEntry = episodeKey ? store[episodeKey] : undefined;
      const newestEntryAt = Math.max(pointer?.updatedAt || 0, episodeEntry?.updatedAt || 0);
      if (newestEntryAt <= tombstoneAt) return;
      const pointerIsThisCompleted = !!pointer && !!pointer.completed &&
        Number(pointer.season) === season && Number(pointer.episode) === episode;
      if (pointer && !pointerIsThisCompleted && (pointer.updatedAt || 0) > tombstoneAt) return;
    }
  }

  const pointerEntry = store[key];
  const existingEpisode = episodeKey ? store[episodeKey] : undefined;
  const existing = existingEpisode || (
    pointerEntry &&
    (effectiveType !== 'series' || !hasSeasonEpisode ||
      (Number(pointerEntry.season) === season && Number(pointerEntry.episode) === episode))
      ? pointerEntry
      : undefined
  );

  // Save atrasado nos créditos de episódio JÁ concluído não sobrescreve
  // pointer mais novo de outro episódio/rewatch (mesclado da nuvem
  // enquanto este aparelho ainda estava nos créditos).
  if (
    isCompleted && effectiveType === 'series' && existingEpisode?.completed &&
    pointerEntry && (pointerEntry.updatedAt || 0) > (existingEpisode.updatedAt || 0) &&
    !(pointerEntry.completed &&
      Number(pointerEntry.season) === season && Number(pointerEntry.episode) === episode)
  ) {
    return;
  }

  // Anti-regressão: posição nova muito atrás da salva, sem seek
  // explícito e episódio não concluído, logo após a abertura. Não
  // sobrescreve o ponto bom; rewind intencional que persiste por
  // ~30s de saves é liberado (reassistir continua funcionando).
  const guardKey = `${profileId}:${episodeKey || key}`;
  // Restart explícito confirmado perto do início: explicitSeek de
  // fato (consome a intenção). Save longe do início não consome.
  const restartIntentKey = explicitRestartKey(profileId, episodeKey || key);
  const restartExpiresAt = explicitRestartIntents.get(restartIntentKey);
  if (restartExpiresAt !== undefined && Date.now() > restartExpiresAt) {
    explicitRestartIntents.delete(restartIntentKey);
  }
  const confirmedRestart = Boolean(
    restartExpiresAt !== undefined && Date.now() <= restartExpiresAt &&
    existing && !existing.completed && !isCompleted &&
    isConfirmedRestartSave(existing.currentTime, currentTime),
  );
  if (confirmedRestart) explicitRestartIntents.delete(restartIntentKey);
  if (
    existing && !item.explicitSeek && !confirmedRestart && !existing.completed && !isCompleted &&
    isAbruptProgressRegression(existing.currentTime, currentTime)
  ) {
    const now = Date.now();
    let guard = regressionGuards.get(guardKey);
    if (!guard || guard.storedTime !== Math.round(existing.currentTime)) {
      guard = { startedAt: now, attempts: 0, storedTime: Math.round(existing.currentTime) };
      regressionGuards.set(guardKey, guard);
    }
    guard.attempts++;
    if (now - guard.startedAt < REGRESSION_GUARD_WINDOW_MS || guard.attempts < 6) {
      return;
    }
    regressionGuards.delete(guardKey);
  } else if (existing && currentTime >= existing.currentTime - 120) {
    regressionGuards.delete(guardKey);
  }

  unmarkAsDeletedLocally(canonicalId, effectiveType, season, episode, profileId);
  if (String(item.id) !== String(canonicalId)) {
    unmarkAsDeletedLocally(item.id, effectiveType, season, episode, profileId);
  }
  // Remove cópias irmãs (ex.: salvas antes com imdbId "tt..." ou id
  // interno diferente do tmdbId), migrando as entradas de episódio
  // delas para a chave canônica em vez de descartar o progresso.
  for (const existingKey of Object.keys(store)) {
    if (existingKey === key || existingKey === episodeKey) continue;
    const entry = store[existingKey];
    if (!entry) continue;
    const entryType = normalizeHistoryMediaType(entry.type || entry.mediaType);
    if (entryType !== effectiveType) continue;
    const sameCanonical =
      (item.tmdbId && (String(entry.tmdbId) === String(item.tmdbId) || String(entry.id) === String(item.tmdbId))) ||
      (item.imdbId && entry.imdbId === item.imdbId) ||
      String(entry.id) === String(canonicalId);
    if (!sameCanonical) continue;
    if (entryType === 'series' && isValidSeasonEpisode(entry.season, entry.episode)) {
      const canonicalEpisodeKey = playbackEpisodeKey(canonicalId, entryType, entry.season, entry.episode);
      if (canonicalEpisodeKey === existingKey) continue; // já é a entrada canônica do episódio
      const current = store[canonicalEpisodeKey];
      if (!current || isNewerItem(entry, current)) {
        store[canonicalEpisodeKey] = { ...entry, id: canonicalId };
      }
    }
    delete store[existingKey];
  }
  const cleanTitle = effectiveType === 'series' ? (stripSeriesEpisodeSuffix(item.title) || item.title) : item.title;
  const resolvedCovers = resolveMediaCovers({
    id: canonicalId,
    tmdbId: item.tmdbId ?? existing?.tmdbId ?? pointerEntry?.tmdbId,
    title: cleanTitle,
    imageUrl: item.imageUrl || existing?.imageUrl || pointerEntry?.imageUrl,
    backdropUrl: item.backdropUrl || existing?.backdropUrl || pointerEntry?.backdropUrl,
    posterUrl: item.posterUrl || existing?.posterUrl || pointerEntry?.posterUrl,
  });

  const newItem: PlaybackHistoryItem = {
    id: canonicalId,
    tmdbId: item.tmdbId ?? existing?.tmdbId ?? pointerEntry?.tmdbId,
    imdbId: item.imdbId ?? existing?.imdbId ?? pointerEntry?.imdbId,
    title: cleanTitle,
    type: effectiveType,
    mediaType: effectiveType,
    season,
    episode,
    // Título do episódio: o novo manda; sem ele, preserva o do mesmo
    // episódio já salvo (nunca o de outro episódio do pointer).
    episodeTitle: hasSeasonEpisode
      ? ((typeof item.episodeTitle === 'string' && item.episodeTitle.trim())
        ? item.episodeTitle.trim()
        : existing?.episodeTitle)
      : undefined,
    currentTime: Math.round(currentTime),
    duration: Math.round(duration),
    progressPercent,
    imageUrl: resolvedCovers.imageUrl || existing?.imageUrl || pointerEntry?.imageUrl,
    backdropUrl: resolvedCovers.backdropUrl || existing?.backdropUrl || pointerEntry?.backdropUrl,
    posterUrl: resolvedCovers.posterUrl || existing?.posterUrl || pointerEntry?.posterUrl,
    playerUrl: (effectiveType === 'series' && (item.tmdbId || canonicalId) && season && episode)
      ? `https://v1.watchplay.shop/tvshow/${item.tmdbId || canonicalId}/${season}/${episode}`
      : (item.playerUrl || existing?.playerUrl || pointerEntry?.playerUrl),
    quality: item.quality || existing?.quality || pointerEntry?.quality,
    isCam: item.isCam ?? existing?.isCam ?? pointerEntry?.isCam,
    isAnime: item.isAnime ?? existing?.isAnime ?? pointerEntry?.isAnime,
    serverKey: item.serverKey || existing?.serverKey || pointerEntry?.serverKey,
    completed: isCompleted,
    uid: auth?.currentUser?.uid || existing?.uid || pointerEntry?.uid,
    profileId,
    // Monotônico por título: saves de episódios diferentes no mesmo ms
    // não podem empatar no updatedAt (o desempate por currentTime da
    // migração ressuscitaria o episódio anterior como pointer).
    updatedAt: nextUpdatedAt(pointerEntry?.updatedAt, Date.now()),
  };
  store[key] = newItem;
  if (episodeKey) store[episodeKey] = newItem;

  // Mantém apenas os títulos mais recentes (+ teto de episódios);
  // podado ganha tombstone para o merge com a nuvem não ressuscitar.
  const { store: prunedStore, pruned, prunedTitleKeys } = pruneHistoryStore(store, MAX_HISTORY_ITEMS);
  const prunedTitleKeySet = new Set(prunedTitleKeys);
  for (const prunedItem of pruned) {
    const prunedType = normalizeHistoryMediaType(prunedItem.type || prunedItem.mediaType);
    if (prunedTitleKeySet.has(playbackTitleKey(prunedItem.id, prunedType))) {
      markAsDeletedLocally(prunedItem.id, prunedType, null, null, profileId, prunedItem.updatedAt);
      if (prunedItem.tmdbId) markAsDeletedLocally(prunedItem.tmdbId, prunedType, null, null, profileId, prunedItem.updatedAt);
    } else if (prunedType === 'series' && isValidSeasonEpisode(prunedItem.season, prunedItem.episode)) {
      markAsDeletedLocally(prunedItem.id, prunedType, prunedItem.season, prunedItem.episode, profileId, prunedItem.updatedAt);
    }
  }
  // Transição para concluído sobe na hora (outro aparelho não pode
  // retomar nos créditos); saves comuns vão pelo throttle de 30s.
  saveStore(prunedStore, { immediate: isCompleted && !existing?.completed }, profileId);

  if (isCompleted && effectiveType === 'series') {
    maybeRemoveFinishedSeries({ ...item, id: canonicalId, season, episode, triggerUpdatedAt: newItem.updatedAt }, key, profileId);
  }
}

/**
 * Retorna os pointers (um por título, o mais recente de cada) em
 * ordem decrescente de atualização — é a lista da fileira "Continue
 * Assistindo". Compatível com o comportamento anterior.
 */
/** Pointers de UM perfil (sem cosmética/persistência): p/ plano por
 *  dono do download inteligente e união de séries entre perfis. */
export function getPlaybackHistoryForProfile(profileId: string): PlaybackHistoryItem[] {
  const store = getStore(sanitizeProfileId(profileId));
  return Object.entries(store)
    .filter(([key, item]) => item && key === playbackTitleKey(item.id, normalizeHistoryMediaType(item.type || item.mediaType)))
    .map(([, item]) => item)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Tombstones de um perfil (cópia): filme concluído sai do histórico
 *  com tombstone `movie:{id}` — é daqui que o apagar-assistido deriva
 *  a conclusão de filme (pointer concluído de filme não existe). */
export function getDeletedHistoryForProfile(profileId: string): Record<string, number> {
  return { ...getDeletedStore(sanitizeProfileId(profileId)) };
}

/** Conclusão de filme derivada de tombstone: `movie:{tmdb}` -> quando.
 *  Tombstone legado só-número entra como movie (formato pré-prefixo). */
export function completedMovieTombstones(
  deleted: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, ts] of Object.entries(deleted || {})) {
    const at = Number(ts) || 0;
    if (at <= 0) continue;
    if (/^movie:\d+$/.test(key)) out[key] = Math.max(out[key] || 0, at);
    else if (/^\d+$/.test(key)) {
      const movieKey = `movie:${key}`;
      out[movieKey] = Math.max(out[movieKey] || 0, at);
    }
  }
  return out;
}

export function getPlaybackHistory(): PlaybackHistoryItem[] {
  const store = getStore();
  let updated = false;
  const nextStore = { ...store };

  const pointers = Object.entries(store)
    .filter(([key, item]) => item && key === playbackTitleKey(item.id, normalizeHistoryMediaType(item.type || item.mediaType)))
    .map(([, item]) => item);

  const items = pointers.map(item => {
    const effectiveType = normalizeHistoryMediaType(item.type || item.mediaType);
    let next = item;
    if (effectiveType === 'series') {
      const cleaned = stripSeriesEpisodeSuffix(item.title);
      if (cleaned && cleaned !== item.title) {
        next = { ...next, title: cleaned };
        updated = true;
      }
    }
    if (isInvalidOrChairPhoto(next.imageUrl) || isInvalidOrChairPhoto(next.backdropUrl) || !next.imageUrl) {
      const fixed = resolveMediaCovers(next);
      if (fixed.imageUrl && fixed.imageUrl !== next.imageUrl) {
        next = {
          ...next,
          imageUrl: fixed.imageUrl,
          backdropUrl: fixed.backdropUrl || next.backdropUrl,
          posterUrl: fixed.posterUrl || next.posterUrl,
        };
        updated = true;
      }
    }
    if (next !== item) {
      nextStore[playbackTitleKey(next.id, effectiveType)] = next;
      if (effectiveType === 'series' && isValidSeasonEpisode(next.season, next.episode)) {
        nextStore[playbackEpisodeKey(next.id, effectiveType, next.season, next.episode)] = next;
      }
    }
    return next;
  });

  if (updated) {
    // Correção cosmética (título/capa): só local, sem marcar sujo —
    // sobe junto na próxima sincronização de progresso.
    persistHistoryStore(nextStore);
  }

  return items.sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Lista da fileira "Continue Assistindo": um pointer por título
 * (episódio mais recente de cada série), mais recentes primeiro.
 * Inclui série cujo último episódio está `completed` (a fileira
 * decide o próximo episódio); filme concluído não aparece.
 */
export function listContinueWatching(): PlaybackHistoryItem[] {
  const pointers = getPlaybackHistory();
  // Série estabelecida: algum episódio dela já foi concluído ou
  // assistido por >=30s (mesmo limiar da fileira em
  // ContinueWatchingRow.CONTINUE_WATCHING_MIN_SECONDS). Sem isso, o
  // autoplay p/ o próximo episódio sobrescrevia o pointer concluído
  // com ~5-10s do episódio novo e o filtro de 30s escondia a série
  // inteira ao pausar/fechar (relato do dono, 2026-12-28). Derivado
  // das entradas de episódio já salvas/sincronizadas: recupera até
  // quem já caiu no bug, sem campo novo no store/nuvem.
  const establishedTitleKeys = new Set<string>();
  for (const [key, entry] of Object.entries(getStore())) {
    if (!entry) continue;
    const type = normalizeHistoryMediaType(entry.type || entry.mediaType);
    if (type !== 'series') continue;
    const titleKey = playbackTitleKey(entry.id, type);
    if (key === titleKey) continue; // só entrada de episódio prova histórico
    if (
      entry.completed ||
      isCompletedPosition(entry.currentTime, entry.duration) ||
      (Number(entry.currentTime) || 0) >= 30
    ) {
      establishedTitleKeys.add(titleKey);
      if (entry.tmdbId !== undefined && entry.tmdbId !== null) {
        establishedTitleKeys.add(playbackTitleKey(entry.tmdbId, type));
      }
    }
  }
  if (!establishedTitleKeys.size) return pointers;
  return pointers.map((item) => {
    const type = normalizeHistoryMediaType(item.type || item.mediaType);
    const established = type === 'series' && (
      establishedTitleKeys.has(playbackTitleKey(item.id, type)) ||
      (item.tmdbId !== undefined && item.tmdbId !== null &&
        establishedTitleKeys.has(playbackTitleKey(item.tmdbId, type)))
    );
    return established ? { ...item, continueWatchingEstablished: true } : item;
  });
}

function asResumeItem(item: PlaybackHistoryItem | null | undefined): PlaybackHistoryItem | null {
  if (!item) return null;
  if (item.completed) return null;
  if (!Number.isFinite(item.currentTime) || item.currentTime <= 5) return null;
  if (isCompletedPosition(item.currentTime, item.duration)) return null;
  return item;
}

/**
 * Resume do episódio EXATO: item salvo daquele S/E, ou null se não há
 * progresso retomável (nunca assistido, <= 5s ou já concluído).
 * Para filme, season/episode são ignorados.
 */
export function getEpisodeResume(
  mediaId: string | number,
  type: 'movie' | 'series',
  season?: number | null,
  episode?: number | null,
): PlaybackHistoryItem | null {
  if (!mediaId) return null;
  const normalizedType = normalizeHistoryMediaType(type);
  const store = getStore();
  if (normalizedType === 'series' && isValidSeasonEpisode(season, episode)) {
    const exact = store[playbackEpisodeKey(mediaId, normalizedType, season, episode)];
    if (exact) return asResumeItem(exact);
    const pointer = store[playbackTitleKey(mediaId, normalizedType)];
    if (pointer && Number(pointer.season) === Number(season) && Number(pointer.episode) === Number(episode)) {
      return asResumeItem(pointer);
    }
    return null;
  }
  return asResumeItem(store[playbackTitleKey(mediaId, normalizedType)]);
}

/**
 * Resume do pointer do título (episódio mais recente da série), ou
 * null se não há progresso retomável (<= 5s ou concluído). Para o
 * pointer cru (incl. concluído, p/ fileira/próximo episódio), use
 * `listContinueWatching()` ou `getItemPlayback()`.
 */
export function getLatestResume(
  mediaId: string | number,
  type: 'movie' | 'series',
): PlaybackHistoryItem | null {
  if (!mediaId) return null;
  const normalizedType = normalizeHistoryMediaType(type);
  return asResumeItem(getStore()[playbackTitleKey(mediaId, normalizedType)]);
}

/**
 * Retorna o progresso salvo de um item específico (cru, sem filtro
 * de concluído). Com season/episode, prefere a entrada exata do
 * episódio e cai para o pointer do título (compatibilidade).
 */
export function getItemPlayback(id: string | number, type: 'movie' | 'series', season?: number, episode?: number): PlaybackHistoryItem | null {
  if (!id) return null;
  const store = getStore();
  const normalizedType = normalizeHistoryMediaType(type);
  if (normalizedType === 'series' && isValidSeasonEpisode(season, episode)) {
    const exact = store[playbackEpisodeKey(id, normalizedType, season, episode)];
    if (exact) return exact;
  }
  const key = makeHistoryKey(id, normalizedType, season, episode);
  if (store[key]) return store[key];
  const legacy = store[String(id)];
  if (legacy && normalizeHistoryMediaType(legacy.type || legacy.mediaType) === normalizedType) {
    return legacy;
  }
  return null;
}

/**
 * Remove um item do histórico de forma permanente, registrando
 * tombstone e sincronizando com Firestore imediatamente.
 * Com season+episode (série), remove SÓ aquele episódio: o pointer
 * recua para o episódio sobrevivente mais recente (ou o título sai
 * da fileira, se não sobrar nenhum). Sem S/E, remove o título
 * inteiro (pointer + todos os episódios), como antes.
 */
export function removePlaybackItem(
  id: string | number,
  type?: 'movie' | 'series',
  season?: number,
  episode?: number,
  extra?: { tmdbId?: string | number; imdbId?: string; title?: string }
): void {
  if (!id && !extra?.tmdbId) return;
  const targetIdStr = id ? String(id) : String(extra?.tmdbId);
  const extraTmdbStr = extra?.tmdbId !== undefined && extra?.tmdbId !== null ? String(extra.tmdbId) : null;
  const extraImdb = extra?.imdbId ? String(extra.imdbId).trim() : null;
  const extraNormTitle = extra?.title ? normalizeTitle(stripSeriesEpisodeSuffix(extra.title) || extra.title) : "";
  const normalizedType = type ? normalizeHistoryMediaType(type) : undefined;
  const targetKey = normalizedType ? makeHistoryKey(targetIdStr, normalizedType) : null;
  const episodeOnly = isValidSeasonEpisode(season, episode) && normalizedType !== 'movie';
  const profileId = readActiveProfileId();
  const store = { ...getStore(profileId) };
  const removedEntryIds: Array<{ id: string; type: 'movie' | 'series' }> = [];
  let removedUpdatedAt = 0;

  for (const key of Object.keys(store)) {
    const entry = store[key];
    if (!entry) continue;
    const entryType = normalizeHistoryMediaType(entry.type || entry.mediaType);
    const entryIdStr = entry?.id !== undefined && entry?.id !== null ? String(entry.id) : "";
    const entryTmdbStr = entry?.tmdbId !== undefined && entry?.tmdbId !== null ? String(entry.tmdbId) : "";
    const entryNormTitle = entry?.title ? normalizeTitle(stripSeriesEpisodeSuffix(entry.title) || entry.title) : "";

    const idMatches =
      key === targetIdStr ||
      key === targetKey ||
      entryIdStr === targetIdStr ||
      (extraTmdbStr !== null && (entryIdStr === extraTmdbStr || entryTmdbStr === extraTmdbStr || key === makeHistoryKey(extraTmdbStr, entryType || 'movie'))) ||
      (entryTmdbStr !== "" && entryTmdbStr === targetIdStr) ||
      (extraImdb !== null && entry?.imdbId === extraImdb);
    if (!idMatches) continue;

    // Permite remover registros legados que foram salvos com tipo divergente ("movie" vs "series")
    // desde que o título normalizado coincida (ou nenhum título foi informado para diferenciar colisão de ID TMDB)
    const sameType = !normalizedType || !entryType || entryType === normalizedType;
    const sameTitleLegacy = Boolean(extraNormTitle && entryNormTitle && extraNormTitle === entryNormTitle);
    if (!sameType && !sameTitleLegacy) continue;

    if (episodeOnly) {
      // Só aquele episódio (entrada + pointer, se o pointer for ele);
      // o pointer novo é reconstruído dos episódios sobreviventes.
      if (entryType !== 'series') continue;
      if (Number(entry.season) !== Number(season) || Number(entry.episode) !== Number(episode)) continue;
      removedUpdatedAt = Math.max(removedUpdatedAt, entry.updatedAt || 0);
      delete store[key];
      continue;
    }

    removedUpdatedAt = Math.max(removedUpdatedAt, entry.updatedAt || 0);
    if (entryIdStr) removedEntryIds.push({ id: entryIdStr, type: entryType });
    if (entryTmdbStr) removedEntryIds.push({ id: entryTmdbStr, type: entryType });
    delete store[key];
  }

  if (episodeOnly) {
    markAsDeletedLocally(targetIdStr, 'series', season, episode, profileId, removedUpdatedAt);
    if (extraTmdbStr && extraTmdbStr !== targetIdStr) {
      markAsDeletedLocally(extraTmdbStr, 'series', season, episode, profileId, removedUpdatedAt);
    }
    // Reconstrói pointers a partir dos episódios sobreviventes.
    const rebuilt = migratePlaybackHistoryStore(Object.values(store));
    saveStore(rebuilt, { immediate: true }, profileId);
    return;
  }

  markAsDeletedLocally(targetIdStr, normalizedType, null, null, profileId, removedUpdatedAt);
  if (extraTmdbStr && extraTmdbStr !== targetIdStr) {
    markAsDeletedLocally(extraTmdbStr, normalizedType, null, null, profileId, removedUpdatedAt);
  }
  // Tombstone por id/tmdb de cada entrada removida (cópias irmãs com
  // id interno/imdb não podem ressuscitar pelo merge).
  for (const removed of removedEntryIds) {
    markAsDeletedLocally(removed.id, removed.type, null, null, profileId, removedUpdatedAt);
  }
  // Sessão ainda tocando (mini-player) não pode desfazer a remoção
  // no próximo save contínuo — supressão até reabrir o título.
  if (normalizedType) {
    suppressRemovedTitle(profileId, normalizedType, [
      targetIdStr,
      extraTmdbStr,
      ...removedEntryIds.filter((r) => r.type === normalizedType).map((r) => r.id),
    ]);
  }
  saveStore(store, { immediate: true }, profileId);
}

/**
 * Marca um episódio como concluído NO histórico sem tombstone (menu
 * "Marcar como assistido" do card): grava `completed` na entrada do
 * episódio e no pointer (se o pointer é esse episódio ou não há
 * pointer mais novo), então a fileira avança p/ o próximo episódio
 * pelo mesmo caminho do episódio terminado no player — em vez de
 * remover o episódio/título com tombstone. Último episódio da última
 * temporada continua saindo da fileira (maybeRemoveFinishedSeries).
 * Retorna false se não há entrada desse episódio (card obsoleto).
 */
export function markPlaybackEpisodeCompleted(
  id: string | number,
  season: number,
  episode: number,
  extra?: { tmdbId?: string | number; imdbId?: string },
): boolean {
  if (!isValidSeasonEpisode(season, episode)) return false;
  const candidateIds = new Set<string>();
  for (const v of [id, extra?.tmdbId]) {
    if (v !== undefined && v !== null && String(v).trim() !== "") candidateIds.add(String(v));
  }
  if (!candidateIds.size && !extra?.imdbId) return false;
  const profileId = readActiveProfileId();
  const store = { ...getStore(profileId) };
  let entry: PlaybackHistoryItem | undefined;
  for (const candidate of Object.values(store)) {
    if (!candidate) continue;
    if (normalizeHistoryMediaType(candidate.type || candidate.mediaType) !== 'series') continue;
    if (Number(candidate.season) !== Number(season) || Number(candidate.episode) !== Number(episode)) continue;
    const idMatches =
      candidateIds.has(String(candidate.id)) ||
      (candidate.tmdbId !== undefined && candidateIds.has(String(candidate.tmdbId))) ||
      (!!extra?.imdbId && candidate.imdbId === extra.imdbId);
    if (!idMatches) continue;
    if (!entry || isNewerItem(candidate, entry)) entry = candidate;
  }
  if (!entry) return false;
  const canonicalId = entry.tmdbId || entry.id;
  const duration = Number(entry.duration) || 0;
  const completedItem: PlaybackHistoryItem = {
    ...entry,
    id: canonicalId,
    season: Number(season),
    episode: Number(episode),
    completed: true,
    currentTime: duration > 0 ? duration : entry.currentTime,
    progressPercent: duration > 0 ? 100 : entry.progressPercent,
    uid: auth?.currentUser?.uid || entry.uid,
    profileId,
    updatedAt: nextUpdatedAt(entry.updatedAt, Date.now()),
  };
  store[playbackEpisodeKey(canonicalId, 'series', season, episode)] = completedItem;
  const titleKey = playbackTitleKey(canonicalId, 'series');
  const pointer = store[titleKey];
  const pointerIsThisEpisode = !!pointer &&
    Number(pointer.season) === Number(season) && Number(pointer.episode) === Number(episode);
  if (!pointer || pointerIsThisEpisode || (pointer.updatedAt || 0) <= (entry.updatedAt || 0)) {
    store[titleKey] = completedItem;
  }
  // Sem tombstone: só desfaz um tombstone antigo deste episódio, p/ o
  // merge com a nuvem não apagar o marcador recém-gravado.
  unmarkAsDeletedLocally(canonicalId, 'series', season, episode, profileId);
  saveStore(store, { immediate: true }, profileId);
  maybeRemoveFinishedSeries(
    { id: canonicalId, tmdbId: entry.tmdbId, season: Number(season), episode: Number(episode), triggerUpdatedAt: completedItem.updatedAt },
    titleKey,
    profileId,
  );
  return true;
}

/**
 * Procura no histórico ("Continue Assistindo") se o episódio exato clicado na grade
 * já tem tempo salvo em andamento (> 5s e não finalizado) para retomar de onde parou.
 */
export function findSavedEpisodeResume(
  history: PlaybackHistoryItem[],
  identifiers: { id?: string | number; tmdbId?: string | number; imdbId?: string },
  season: number,
  episode: number
): { currentTime: number; serverKey?: string } | null {
  if (!Array.isArray(history) || history.length === 0) return null;
  const targetSeason = Number(season);
  const targetEpisode = Number(episode);
  if (!Number.isFinite(targetSeason) || !Number.isFinite(targetEpisode)) return null;

  const candidateIds = new Set<string>();
  if (identifiers.tmdbId !== undefined && identifiers.tmdbId !== null && String(identifiers.tmdbId).trim() !== "") {
    candidateIds.add(String(identifiers.tmdbId).trim());
  }
  if (identifiers.id !== undefined && identifiers.id !== null && String(identifiers.id).trim() !== "") {
    candidateIds.add(String(identifiers.id).trim());
  }
  const cleanImdb = identifiers.imdbId ? String(identifiers.imdbId).trim() : "";

  const match = history.find((h) => {
    if (!h) return false;
    const isSeriesEntry = normalizeHistoryMediaType(h.mediaType || h.type) === "series";
    if (!isSeriesEntry) return false;
    const idMatches =
      (h.tmdbId !== undefined && h.tmdbId !== null && candidateIds.has(String(h.tmdbId).trim())) ||
      (h.id !== undefined && h.id !== null && candidateIds.has(String(h.id).trim())) ||
      (Boolean(cleanImdb) && h.imdbId === cleanImdb);
    if (!idMatches) return false;
    return Number(h.season) === targetSeason && Number(h.episode) === targetEpisode;
  });

  if (!match) return null;
  const savedTime = Number(match.currentTime) || 0;
  const duration = Number(match.duration) || 0;
  if (savedTime <= 5) return null;
  if (match.completed) return null;
  if (isCompletedPosition(savedTime, duration)) return null;

  return {
    currentTime: Math.floor(savedTime),
    serverKey: match.serverKey,
  };
}

export function getSavedEpisodeResume(
  identifiers: { id?: string | number; tmdbId?: string | number; imdbId?: string },
  season: number,
  episode: number
): { currentTime: number; serverKey?: string } | null {
  // Primeiro a entrada exata do episódio no mapa (não depende de o
  // pointer ser esse episódio); depois o caminho antigo pela lista
  // (cobre casamento só por imdbId).
  const mediaId = identifiers.tmdbId ?? identifiers.id;
  if (mediaId !== undefined && mediaId !== null && String(mediaId).trim() !== "") {
    const exact = getEpisodeResume(mediaId, 'series', season, episode);
    if (exact) {
      return { currentTime: Math.floor(exact.currentTime), serverKey: exact.serverKey };
    }
    // Episódio exato existe mas está concluído/<=5s: não retoma, e
    // não deixa o fallback pela lista ressuscitar o pointer.
    const rawExact = getItemPlayback(mediaId, 'series', season, episode);
    if (rawExact && Number(rawExact.season) === Number(season) && Number(rawExact.episode) === Number(episode)) {
      return null;
    }
  }
  return findSavedEpisodeResume(getPlaybackHistory(), identifiers, season, episode);
}
