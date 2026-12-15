import { Capacitor } from '@capacitor/core';
import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { findMovieByTmdbId, findEpisode } from "./encontreiCatalog";
import { safeLocalStorage } from "../utils/safeStorage";
import { saveBlob, getBlob, deleteBlob, clearAllBlobs } from "./offlineStorage";
import { canPlayDownloadOffline, offlineEpisodeIndexForSeries, readActiveProfileId, readActiveProfileKind } from "./profileScope";

// Base da VPS Oracle (Always Free até 10 TB de tráfego)
const ORACLE_PROXY_BASE = getApiBaseUrl();

export interface DownloadAvailability {
  available: boolean;
  mixdropUrl?: string;
  directDownloadUrl?: string;
  fileName?: string;
}

export interface DownloadHistoryItem {
  id: string; // único, ex: movie:512195 ou tv:84958:1:1
  tmdbId: number;
  title: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
  directDownloadUrl: string;
  fileName: string;
  timestamp: number;
  posterUrl?: string;
  backdropUrl?: string;
  quality?: string;
  // NOVO: indica se o blob offline terminou de salvar no IndexedDB/Filesystem.
  // Enquanto false/undefined, o "Reproduzir" faz fallback pra streaming.
  hasOfflineBlob?: boolean;
  blobSize?: number; // em bytes — pra mostrar no card quanto salvou offline
  /** Perfil que baixou (downloads moram no aparelho, sem escopo):
   *  no perfil criança só aparece o que ela mesma baixou. Legado sem
   *  carimbo = só adulto vê. */
  profileId?: string;
  /** Anime baixado continua anime ao reproduzir (legenda/servidor). */
  isAnime?: boolean;
  /** Áudio conhecido da cópia baixada; ausente = desconhecido
   *  (nome do arquivo não afirma dublado sem prova). */
  audio?: "dub" | "leg" | "unknown";
  /** Legenda PT-BR (VTT) salva junto no aparelho, quando achada. */
  subtitleOffline?: boolean;
  subtitleLabel?: string;
}

const DOWNLOAD_HISTORY_STORAGE_KEY = "playinfinity_download_history";
const DOWNLOAD_EXCLUSIONS_STORAGE_KEY = "playinfinity_download_exclusions";
export const MAX_CONCURRENT_DOWNLOADS = 2;
export const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
export const DOWNLOAD_HISTORY_LIMIT = 100;

/** Id canônico do download de um título/episódio (mesmo formato do histórico). */
export function downloadIdForPlayback(input: {
  tmdbId: number;
  type: "movie" | "series";
  season?: number;
  episode?: number;
}): string {
  return input.type === "movie"
    ? `movie:${input.tmdbId}`
    : `tv:${input.tmdbId}:${input.season || 1}:${input.episode || 1}`;
}

// Download em reprodução agora (mini/full): a limpeza automática
// (viagem expirada, apagar-assistido, despejo pelo teto) não pode
// apagar o arquivo nativo no meio do play — a varredura é disparada
// até pelo save de progresso (history_updated) e derrubava o vídeo.
// Automático adia a remoção inteira p/ a próxima varredura; manual
// remove o card na hora e só adia a deleção física até liberar.
let offlinePlaybackInUseId: string | null = null;
const deferredBlobDeletes = new Set<string>();

export function setOfflinePlaybackInUse(id: string | null): void {
  const previous = offlinePlaybackInUseId;
  offlinePlaybackInUseId = id;
  if (previous && previous !== id && deferredBlobDeletes.has(previous)) {
    deferredBlobDeletes.delete(previous);
    // Re-baixado no meio-tempo: o registro voltou e o arquivo é dele.
    if (!getDownloadHistory().some((item) => item.id === previous)) {
      trackPendingBlobDelete(previous, deleteBlob(previous));
      trackPendingBlobDelete(subtitleBlobIdFor(previous), deleteBlob(subtitleBlobIdFor(previous)));
    }
  }
}

export function getOfflinePlaybackInUse(): string | null {
  return offlinePlaybackInUseId;
}

export function isOfflinePlaybackInUse(id: string): boolean {
  return offlinePlaybackInUseId === id;
}

/** Apaga o blob agora, ou adia se ele está tocando (ver acima). */
export function subtitleBlobIdFor(id: string): string {
  return `${id}:subtitle`;
}

function deleteBlobUnlessInUse(id: string): void {
  if (isOfflinePlaybackInUse(id)) {
    deferredBlobDeletes.add(id);
    return;
  }
  trackPendingBlobDelete(id, deleteBlob(id));
  // VTT junto morre junto (sem órfão ocupando o aparelho).
  trackPendingBlobDelete(subtitleBlobIdFor(id), deleteBlob(subtitleBlobIdFor(id)));
}

/**
 * Re-download NUNCA apaga um offline já válido: enquanto o blob novo não
 * prova que salvou, o registro mantém hasOfflineBlob/blobSize antigos
 * (a falha do re-download não pode derrubar o que já tocava offline).
 */
export function preserveOfflineState(
  previous: DownloadHistoryItem | undefined,
  next: DownloadHistoryItem,
): DownloadHistoryItem {
  if (!previous?.hasOfflineBlob) return next;
  return { ...next, hasOfflineBlob: true, blobSize: previous.blobSize };
}

/**
 * Valida o corpo recebido antes de virar "offline pronto": página HTML
 * de erro (200 com text/html), truncamento (recebido != Content-Length)
 * e assinatura incompatível com o contêiner esperado são rejeitados.
 * `head` = primeiros bytes do corpo (>= 16 quando disponível).
 */
export function validateDownloadedBody(input: {
  receivedBytes: number;
  contentLength?: number | null;
  contentType?: string | null;
  fileName?: string | null;
  head?: Uint8Array | null;
}): { ok: boolean; reason?: string } {
  const received = Number(input.receivedBytes) || 0;
  if (received < 1024) return { ok: false, reason: "too-small" };
  const expected = Number(input.contentLength) || 0;
  if (expected > 0 && received !== expected) {
    return { ok: false, reason: "truncated" };
  }
  const contentType = String(input.contentType || "").toLowerCase();
  if (
    contentType.includes("text/html") ||
    contentType.includes("application/xhtml") ||
    contentType.includes("text/plain") ||
    contentType.includes("application/json")
  ) {
    return { ok: false, reason: "not-video-content-type" };
  }
  const head = input.head;
  if (head && head.length >= 4) {
    // HTML disfarçado (content-type genérico): "<!do", "<htm", "  <" etc.
    let i = 0;
    while (i < head.length && (head[i] === 0x20 || head[i] === 0x09 || head[i] === 0x0a || head[i] === 0x0d)) i++;
    if (head[i] === 0x3c) return { ok: false, reason: "html-body" }; // '<'
    const ext = String(input.fileName || "").toLowerCase().split(".").pop() || "";
    const isFtyp = head.length >= 8 &&
      head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70; // "ftyp"
    const isEbml = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    const isRiff = head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46;
    // Container de vídeo conhecido vence a extensão do nome: cópia
    // MKV renomeada .mp4 (e vice-versa) é vídeo válido, não erro.
    const knownVideoSignature = isFtyp || isEbml || isRiff;
    if (!knownVideoSignature) {
      if (ext === "mp4" || ext === "m4v" || ext === "mov") {
        return { ok: false, reason: "bad-mp4-signature" };
      }
      if (ext === "mkv" || ext === "webm") {
        return { ok: false, reason: "bad-ebml-signature" };
      }
      if (ext === "avi") return { ok: false, reason: "bad-riff-signature" };
      // JSON disfarçado com content-type genérico e nome sem extensão
      // de vídeo também não vira "pronto".
      if (head[i] === 0x7b || head[i] === 0x5b) return { ok: false, reason: "json-body" }; // { [
    }
  }
  return { ok: true };
}

/** Limitador global de transferências simultâneas (FIFO, abortável). */
export function createDownloadLimiter(maxConcurrent: number) {
  const max = Math.max(1, Math.floor(maxConcurrent) || 1);
  let active = 0;
  const waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];
  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      while (active < max && waiters.length > 0) {
        const next = waiters.shift()!;
        if (next.signal?.aborted) {
          next.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          continue;
        }
        if (next.onAbort && next.signal) next.signal.removeEventListener("abort", next.onAbort);
        active++;
        next.resolve(makeRelease());
      }
    };
  };
  return {
    acquire(signal?: AbortSignal): Promise<() => void> {
      if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }
      if (active < max && waiters.length === 0) {
        active++;
        return Promise.resolve(makeRelease());
      }
      return new Promise<() => void>((resolve, reject) => {
        const waiter: (typeof waiters)[number] = { resolve, reject, signal };
        if (signal) {
          waiter.onAbort = () => {
            const idx = waiters.indexOf(waiter);
            if (idx >= 0) waiters.splice(idx, 1);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          signal.addEventListener("abort", waiter.onAbort, { once: true });
        }
        waiters.push(waiter);
      });
    },
    activeCount: () => active,
    waitingCount: () => waiters.length,
  };
}

/**
 * Lê um chunk com watchdog de stall: sem bytes por `timeoutMs`, cancela
 * o reader e rejeita (download pendurado não segura slot nem UI).
 */
export async function readChunkWithStallTimeout(
  reader: { read: () => Promise<{ done: boolean; value?: Uint8Array }>; cancel?: () => Promise<void> | void },
  timeoutMs: number,
): Promise<{ done: boolean; value?: Uint8Array }> {
  const readPromise = reader.read();
  // Se o watchdog vencer, a rejeição tardia do read não vira unhandled.
  readPromise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      readPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          try { void reader.cancel?.(); } catch {}
          reject(Object.assign(new Error("download stall"), { name: "DownloadStallError" }));
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── Exclusões manuais: o automático não rebaixa o que o usuário apagou ──
export function getDownloadExclusions(): Record<string, number> {
  try {
    const raw = safeLocalStorage.getItem(DOWNLOAD_EXCLUSIONS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (typeof at === "number" && Number.isFinite(at)) out[id] = at;
    }
    return out;
  } catch {
    return {};
  }
}

export function isDownloadExcluded(id: string): boolean {
  return id in getDownloadExclusions();
}

export function rememberDownloadExclusion(id: string): void {
  try {
    const exclusions = getDownloadExclusions();
    exclusions[id] = Date.now();
    // Teto: mantém as 500 exclusões mais recentes.
    const entries = Object.entries(exclusions).sort((a, b) => b[1] - a[1]).slice(0, 500);
    safeLocalStorage.setItem(
      DOWNLOAD_EXCLUSIONS_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(entries)),
    );
  } catch {}
}

export function clearDownloadExclusion(id: string): void {
  try {
    const exclusions = getDownloadExclusions();
    if (!(id in exclusions)) return;
    delete exclusions[id];
    safeLocalStorage.setItem(DOWNLOAD_EXCLUSIONS_STORAGE_KEY, JSON.stringify(exclusions));
  } catch {}
}

/**
 * Retorna os itens baixados salvos localmente
 */
export function getDownloadHistory(): DownloadHistoryItem[] {
  try {
    const raw = safeLocalStorage.getItem(DOWNLOAD_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.warn("[DownloadService] Erro ao obter histórico:", err);
    return [];
  }
}

/**
 * Salva um download no histórico
 */
export function recordDownload(item: Omit<DownloadHistoryItem, "timestamp">): void {
  try {
    // Pedir o download de novo é decisão explícita: desfaz a exclusão
    // manual que impedia o automático de rebaixar este item.
    clearDownloadExclusion(item.id);
    const history = getDownloadHistory();
    const previous = history.find(h => h.id === item.id);
    // Re-download preserva o offline válido até o blob novo provar sucesso.
    const updatedItem: DownloadHistoryItem = preserveOfflineState(previous, {
      ...item,
      isAnime: item.isAnime ?? previous?.isAnime,
      audio: item.audio ?? previous?.audio,
      subtitleOffline: item.subtitleOffline ?? previous?.subtitleOffline,
      subtitleLabel: item.subtitleLabel ?? previous?.subtitleLabel,
      // Dono não muda em re-download/automático: quem baixou primeiro
      // continua dono (automático rodando no perfil criança não
      // transfere título adulto p/ ela).
      profileId: previous?.profileId || item.profileId || readActiveProfileId(),
      timestamp: Date.now()
    });
    // Remove duplicata prévia pelo ID
    const filtered = history.filter(h => h.id !== item.id);
    const combined = [updatedItem, ...filtered];
    const newHistory = combined.slice(0, DOWNLOAD_HISTORY_LIMIT);
    // Despejados pelo teto: apaga o blob físico também, senão o arquivo
    // fica órfão ocupando espaço sem card para removê-lo.
    const evicted = combined.slice(DOWNLOAD_HISTORY_LIMIT);
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(newHistory));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: newHistory }));
    for (const old of evicted) {
      bumpDownloadGeneration(old.id);
      // Rastreado igual remove/clear: re-download imediato do despejado
      // espera a deleção (a varredura de órfãos apagaria o arquivo novo).
      // Despejado tocando agora: deleção física adiada até liberar.
      deleteBlobUnlessInUse(old.id);
    }
  } catch (err) {
    console.warn("[DownloadService] Erro ao registrar download:", err);
  }
}

/**
 * Remove um item do histórico de downloads, cancela download em andamento (se houver)
 * e apaga o arquivo/blob offline correspondente para liberar espaço no dispositivo.
 */
export function removeDownloadFromHistory(
  id: string,
  options?: { manual?: boolean },
): boolean {
  // Limpeza automática nunca apaga o que está tocando: adia a remoção
  // inteira (card continua) p/ a próxima varredura, já sem playback.
  if (options?.manual === false && isOfflinePlaybackInUse(id)) return false;
  try {
    // Geração nova invalida qualquer download/save em voo deste id:
    // ele não pode ressuscitar registro nem apagar um arquivo mais novo.
    bumpDownloadGeneration(id);
    const activeCtrl = activeDownloadControllers.get(id);
    if (activeCtrl) {
      activeCtrl.abort();
      activeDownloadControllers.delete(id);
    }
    dismissActiveDownload(id);
    // Exclusão manual é lembrada: smart/viagem automáticos não rebaixam.
    // Remoção automática (assistido/expirado) passa manual:false.
    if (options?.manual !== false) rememberDownloadExclusion(id);
    const history = getDownloadHistory();
    const filtered = history.filter(h => h.id !== id);
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(filtered));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: filtered }));
    // Manual tocando agora: card sai já, arquivo só quando liberar.
    deleteBlobUnlessInUse(id);
    return true;
  } catch (err) {
    console.warn("[DownloadService] Erro ao remover do histórico:", err);
    return false;
  }
}

/**
 * Limpa todo o histórico de downloads, aborta transferências ativas e libera blobs offline.
 */
export function clearDownloadHistory(): void {
  try {
    const historyBeforeClear = getDownloadHistory();
    for (const id of activeDownloadControllers.keys()) bumpDownloadGeneration(id);
    for (const item of historyBeforeClear) {
      bumpDownloadGeneration(item.id);
      // Limpar tudo é exclusão manual de cada item: o automático não
      // pode rebaixar a biblioteca inteira no próximo scan.
      rememberDownloadExclusion(item.id);
    }
    for (const ctrl of activeDownloadControllers.values()) {
      ctrl.abort();
    }
    activeDownloadControllers.clear();
    activeDownloads.clear();
    publishActiveDownloads();
    safeLocalStorage.removeItem(DOWNLOAD_HISTORY_STORAGE_KEY);
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: [] }));
    if (offlinePlaybackInUseId) {
      // Limpar tudo tocando um download: apaga os demais já e adia só
      // o arquivo em reprodução (clearAll derrubaria o play nativo).
      for (const item of historyBeforeClear) deleteBlobUnlessInUse(item.id);
    } else {
      trackPendingBlobDelete("*", clearAllBlobs());
    }
  } catch (err) {
    console.warn("[DownloadService] Erro ao limpar histórico:", err);
  }
}

/**
 * NOVO: Marca que um item do histórico tem o blob offline pronto no IndexedDB/Filesystem.
 * Chamado depois que saveBlob() completa com sucesso no triggerDirectDownload.
 * Dispara evento playinfinity:downloads_updated pra DownloadsPage reagir e atualizar a UI.
 */
export function markOfflineBlobReady(id: string, blobSize: number, generation?: number): void {
  try {
    if (generation !== undefined && downloadGenerations.get(id) !== generation) return;
    const history = getDownloadHistory();
    const idx = history.findIndex(h => h.id === id);
    if (idx === -1) {
      // Item não existe mais no histórico (usuário removeu?) — ignora
      return;
    }
    history[idx] = {
      ...history[idx],
      hasOfflineBlob: true,
      blobSize,
    };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
    console.log(`[DownloadService] Item "${id}" marcado como offline-ready (${(blobSize / 1024 / 1024).toFixed(1)}MB)`);
  } catch (err) {
    console.warn("[DownloadService] Erro ao marcar offline-ready:", err);
  }
}

/**
 * Sanitiza o nome do arquivo para downloads locais
 */
/**
 * Nome honesto: só afirma qualidade/áudio conhecidos. Antes todo
 * arquivo nascia ".1080p.Dublado" mesmo sendo legendado/720p.
 */
export function sanitizeDownloadFileName(
  title: string,
  season?: number,
  episode?: number,
  opts?: { audio?: "dub" | "leg" | "unknown"; quality?: string },
): string {
  let cleanTitle = title.replace(/[<>:"/\\|?*]+/g, "").trim().replace(/\s+/g, ".") || "video";
  const quality = typeof opts?.quality === "string" && /^(4k|2160p|1080p|720p|480p|360p)$/i.test(opts.quality.trim())
    ? `.${opts.quality.trim()}`
    : "";
  const audio = opts?.audio === "dub" ? ".Dublado" : opts?.audio === "leg" ? ".Legendado" : "";
  if (typeof season === "number" && typeof episode === "number") {
    const s = String(season).padStart(2, "0");
    const e = String(episode).padStart(2, "0");
    return `${cleanTitle}.S${s}E${e}${quality}${audio}.mp4`;
  }
  return `${cleanTitle}${quality}${audio}.mp4`;
}

/**
 * Verifica se um filme possui link MixDrop para download
 */
export async function checkMovieDownloadAvailability(
  tmdbId: number,
  title: string,
  opts?: { audio?: "dub" | "leg" | "unknown"; quality?: string },
): Promise<DownloadAvailability> {
  try {
    const data = await findMovieByTmdbId(tmdbId);
    if (data && data.mixdrop) {
      const fileName = sanitizeDownloadFileName(title, undefined, undefined, opts);
      const apiBase = getApiBaseUrl() || ORACLE_PROXY_BASE;
      const directDownloadUrl = `${apiBase}/api/download?url=${encodeURIComponent(data.mixdrop)}&filename=${encodeURIComponent(fileName)}`;
      return {
        available: true,
        mixdropUrl: data.mixdrop,
        directDownloadUrl,
        fileName
      };
    }
  } catch (err) {
    console.warn("[DownloadService] Erro ao verificar disponibilidade de filme:", err);
  }
  return { available: false };
}

/**
 * Verifica se um episódio de série possui link MixDrop para download
 */
export async function checkEpisodeDownloadAvailability(
  tmdbId: number,
  season: number,
  episode: number,
  seriesTitle: string,
  opts?: { audio?: "dub" | "leg" | "unknown"; quality?: string },
): Promise<DownloadAvailability> {
  try {
    const data = await findEpisode(tmdbId, season, episode);
    if (data && data.mixdrop) {
      const fileName = sanitizeDownloadFileName(seriesTitle, season, episode, opts);
      const apiBase = getApiBaseUrl() || ORACLE_PROXY_BASE;
      const directDownloadUrl = `${apiBase}/api/download?url=${encodeURIComponent(data.mixdrop)}&filename=${encodeURIComponent(fileName)}`;
      return {
        available: true,
        mixdropUrl: data.mixdrop,
        directDownloadUrl,
        fileName
      };
    }
  } catch (err) {
    console.warn("[DownloadService] Erro ao verificar disponibilidade de episódio:", err);
  }
  return { available: false };
}

export interface ActiveDownload {
  id: string;
  tmdbId: number;
  title: string;
  type: "movie" | "series";
  season?: number;
  episode?: number;
  fileName: string;
  posterUrl?: string;
  backdropUrl?: string;
  quality?: string;
  profileId?: string;
  isAnime?: boolean;
  audio?: "dub" | "leg" | "unknown";
  progress: number;
  speed: string;
  /** queued = esperando slot do limitador (progresso 0, honesto);
   *  external = download do navegador/SO (sem progresso conhecido,
   *  nunca "concluído" fingido). */
  status: "queued" | "starting" | "downloading" | "external" | "completed" | "error";
}

// Vários downloads coexistem: o segundo não apaga o progresso do
// primeiro nem finge andamento enquanto espera o slot.
const activeDownloads = new Map<string, ActiveDownload>();
let currentActiveDownload: ActiveDownload | null = null;
const activeDownloadControllers = new Map<string, AbortController>();
// Geração por id: cada trigger/remove/clear incrementa. Só a geração
// vigente pode gravar metadados, marcar pronto ou apagar o blob — uma
// corrida remove/re-download nunca apaga o arquivo novo.
const downloadGenerations = new Map<string, number>();
const downloadLimiter = createDownloadLimiter(MAX_CONCURRENT_DOWNLOADS);
// Deleções físicas em voo: um re-download do mesmo id espera a deleção
// terminar antes de gravar, senão a varredura de órfãos apaga o novo.
const pendingBlobDeletes = new Map<string, Promise<void>>();

function bumpDownloadGeneration(id: string): number {
  const next = (downloadGenerations.get(id) || 0) + 1;
  downloadGenerations.set(id, next);
  return next;
}

function trackPendingBlobDelete(id: string, promise: Promise<void>): void {
  const tracked = promise.catch(() => {}).finally(() => {
    if (pendingBlobDeletes.get(id) === tracked) pendingBlobDeletes.delete(id);
  });
  pendingBlobDeletes.set(id, tracked);
}

async function awaitPendingBlobDeletes(id: string): Promise<void> {
  const pending = [pendingBlobDeletes.get(id), pendingBlobDeletes.get("*")].filter(Boolean);
  if (pending.length > 0) await Promise.all(pending);
}

function publishActiveDownloads(): void {
  const all = [...activeDownloads.values()];
  // Compat (widget/página leem um): quem está transferindo manda;
  // depois quem espera na fila; concluído/erro por último.
  currentActiveDownload =
    all.find((d) => d.status === "downloading" || d.status === "starting") ||
    all.find((d) => d.status === "queued" || d.status === "external") ||
    all[0] ||
    null;
  try {
    window.dispatchEvent(new CustomEvent("playinfinity:active_download_update", {
      detail: currentActiveDownload,
    }));
  } catch {}
}

export function getActiveDownload(): ActiveDownload | null {
  return currentActiveDownload;
}

export function getActiveDownloads(): ActiveDownload[] {
  return [...activeDownloads.values()];
}

export function dismissActiveDownload(id?: string): void {
  if (id) {
    activeDownloads.delete(id);
  } else if (currentActiveDownload) {
    activeDownloads.delete(currentActiveDownload.id);
  } else {
    activeDownloads.clear();
  }
  publishActiveDownloads();
}

function updateActiveDownload(id: string, patch: Partial<ActiveDownload>): void {
  const current = activeDownloads.get(id);
  if (!current) return;
  activeDownloads.set(id, { ...current, ...patch });
  publishActiveDownloads();
}

/**
 * Registra download ativo SEM progresso fingido: nasce "queued"
 * (esperando slot) ou "external" (navegador) com 0%; quem avança a
 * barra é só o reader real do fetch nativo.
 */
export function startActiveDownloadProgress(
  item: Omit<ActiveDownload, "progress" | "speed" | "status">,
  initialStatus: "queued" | "external" = "queued",
) {
  activeDownloads.set(item.id, {
    ...item,
    progress: 0,
    speed: initialStatus === "external"
      ? "Download iniciado no navegador"
      : "Aguardando na fila…",
    status: initialStatus,
  });
  publishActiveDownloads();
  if (initialStatus === "external") {
    // Sem sinal de conclusão do SO: o aviso some sozinho, sem nunca
    // ter afirmado 100%.
    setTimeout(() => {
      if (activeDownloads.get(item.id)?.status === "external") {
        dismissActiveDownload(item.id);
      }
    }, 8000);
  }
}

/**
 * Dispara o download 100% DENTRO da plataforma (sem salvar arquivo no SO).
 * O vídeo é baixado via fetch com progresso real e salvo no IndexedDB (web)
 * ou no Filesystem do app (mobile). Depois fica disponível pro "Reproduzir"
 * na DownloadsPage com a skin Netflix — exatamente como o streaming.
 * OBS: por decisão de produto, o navegador NÃO recebe mais o arquivo bruto.
 */
export function triggerDirectDownload(
  url: string,
  fileName?: string,
  meta?: {
    tmdbId: number;
    title: string;
    type: "movie" | "series";
    season?: number;
    episode?: number;
    posterUrl?: string;
    backdropUrl?: string;
    quality?: string;
    profileId?: string;
    isAnime?: boolean;
    audio?: "dub" | "leg" | "unknown";
  }
) {
  const isNative = Capacitor.isNativePlatform();
  const resolvedFileName = fileName || (meta ? `${meta.title}.mp4` : "video.mp4");
  // Dono resolvido UMA vez (mesma regra do recordDownload: dono
  // anterior > meta > perfil ativo). Callers de Detalhes/Downloads não
  // passam profileId: o registro ganhava dono no recordDownload, mas o
  // download ATIVO ficava sem dono e sumia do widget/página no perfil
  // criança (legado sem dono é oculto p/ ela).
  const ownerProfileId = meta
    ? getDownloadHistory().find((h) => h.id === (meta.type === "movie"
        ? `movie:${meta.tmdbId}`
        : `tv:${meta.tmdbId}:${meta.season || 1}:${meta.episode || 1}`))?.profileId
      || meta.profileId
      || readActiveProfileId()
    : undefined;

  if (!isNative) {
    // 🌐 AMBIENTE WEB / NAVEGADOR: Download real do .mp4 para a máquina do usuário
    if (meta) {
      const id = meta.type === "movie"
        ? `movie:${meta.tmdbId}`
        : `tv:${meta.tmdbId}:${meta.season || 1}:${meta.episode || 1}`;

      recordDownload({
        id,
        tmdbId: meta.tmdbId,
        title: meta.title,
        type: meta.type,
        season: meta.season,
        episode: meta.episode,
        directDownloadUrl: url,
        fileName: resolvedFileName,
        posterUrl: meta.posterUrl,
        backdropUrl: meta.backdropUrl,
        quality: meta.quality,
        profileId: ownerProfileId,
        isAnime: meta.isAnime,
        audio: meta.audio,
        hasOfflineBlob: false // web: download p/ o SO, sem blob offline provado
      });

      startActiveDownloadProgress({
        id,
        tmdbId: meta.tmdbId,
        title: meta.title,
        type: meta.type,
        season: meta.season,
        episode: meta.episode,
        fileName: resolvedFileName,
        posterUrl: meta.posterUrl,
        backdropUrl: meta.backdropUrl,
        quality: meta.quality,
        profileId: ownerProfileId,
        isAnime: meta.isAnime,
        audio: meta.audio
      }, "external");
    }

    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = resolvedFileName;
      a.rel = "noopener noreferrer";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try {
          if (document.body.contains(a)) {
            document.body.removeChild(a);
          }
        } catch {}
      }, 1500);
    } catch (linkErr) {
      console.warn("[downloadService] Falha ao disparar download no navegador:", linkErr);
      window.open(url, "_blank");
    }
    return;
  }

  // 📱 APP ANDROID NATIVO: Armazenamento privado em Directory.Data

  if (meta) {
    const id = meta.type === "movie"
      ? `movie:${meta.tmdbId}`
      : `tv:${meta.tmdbId}:${meta.season || 1}:${meta.episode || 1}`;

    recordDownload({
      id,
      tmdbId: meta.tmdbId,
      title: meta.title,
      type: meta.type,
      season: meta.season,
      episode: meta.episode,
      directDownloadUrl: url,
      fileName: fileName || `${meta.title}.mp4`,
      posterUrl: meta.posterUrl,
      backdropUrl: meta.backdropUrl,
      quality: meta.quality,
      profileId: ownerProfileId,
      isAnime: meta.isAnime,
      audio: meta.audio
    });

    // Nasce na fila: progresso só anda com bytes reais do reader.
    startActiveDownloadProgress({
      id,
      tmdbId: meta.tmdbId,
      title: meta.title,
      type: meta.type,
      season: meta.season,
      episode: meta.episode,
      fileName: fileName || `${meta.title}.mp4`,
      posterUrl: meta.posterUrl,
      backdropUrl: meta.backdropUrl,
      quality: meta.quality,
      profileId: ownerProfileId,
      isAnime: meta.isAnime,
      audio: meta.audio
    }, "queued");

    // Cancela eventual download anterior do mesmo item e abre uma
    // geração nova: só ela pode gravar/marcar/apagar este id daqui em
    // diante (o anterior, mesmo terminando depois, é ignorado).
    const prevCtrl = activeDownloadControllers.get(id);
    if (prevCtrl) prevCtrl.abort();
    const generation = bumpDownloadGeneration(id);
    const abortController = new AbortController();
    activeDownloadControllers.set(id, abortController);
    const isCurrent = () =>
      downloadGenerations.get(id) === generation && !abortController.signal.aborted;

    const markDownloadFailed = (reasonLabel: string) => {
      // Só a geração importa aqui: stall aborta o controller, mas a
      // falha ainda precisa limpar o registro quebrado. Remove/novo
      // download bumpam a geração e bloqueiam este caminho.
      if (downloadGenerations.get(id) !== generation) return;
      updateActiveDownload(id, { status: "error", speed: reasonLabel, progress: 0 });
      setTimeout(() => {
        if (activeDownloads.get(id)?.status === "error") dismissActiveDownload(id);
      }, 8000);
      // Remove registro quebrado que nunca concluiu blob offline para não
      // ficar preso em "Preparando offline...". Se já havia offline válido
      // (re-download que falhou), o registro fica intacto.
      const existing = getDownloadHistory().find(h => h.id === id);
      if (existing && !existing.hasOfflineBlob) {
        const filtered = getDownloadHistory().filter(h => h.id !== id);
        safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(filtered));
        window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: filtered }));
      }
    };

    // fetch + save blob no IndexedDB/Filesystem pra reprodução offline
    // real, com progresso REAL, watchdog de stall, validação do corpo e
    // teto global de transferências simultâneas.
    (async () => {
      let releaseSlot: (() => void) | null = null;
      try {
        // Remove/clear anterior ainda apagando o físico: espera terminar
        // para a deleção não varrer o arquivo novo.
        await awaitPendingBlobDeletes(id);
        if (!isCurrent()) return;
        releaseSlot = await downloadLimiter.acquire(abortController.signal);
        if (!isCurrent()) return;
        updateActiveDownload(id, { status: "starting", speed: "Conectando…", progress: 0 });

        console.log(`[downloadService] Baixando blob offline pra "${meta.title}" (id=${id})`);
        const resolvedUrl = (isNative && url.startsWith('/'))
          ? `${getApiBaseUrl() || 'https://play-infinity.stream'}${url}`
          : url;
        // Headers também têm prazo: servidor que aceita e nunca responde
        // não pode segurar o slot para sempre.
        const headerTimer = setTimeout(() => abortController.abort(), DOWNLOAD_STALL_TIMEOUT_MS);
        let response: Response;
        try {
          response = await fetch(resolvedUrl, { signal: abortController.signal });
        } finally {
          clearTimeout(headerTimer);
        }
        if (!isCurrent()) return;
        if (!response.ok) {
          console.warn(`[downloadService] Fetch do blob falhou: HTTP ${response.status}`);
          markDownloadFailed(`Erro HTTP ${response.status}`);
          return;
        }

        // Com Content-Encoding o fetch descomprime e o Content-Length
        // (comprimido) não é comparável ao recebido: trata como ausente.
        const contentLength = response.headers.get("Content-Encoding")
          ? 0
          : parseInt(response.headers.get("Content-Length") || "0", 10);
        const contentType = response.headers.get("Content-Type");
        const targetFileName = fileName || `${meta.title}.mp4`;
        console.log(`[downloadService] Tamanho total: ${contentLength > 0 ? (contentLength / 1024 / 1024).toFixed(1) + "MB" : "desconhecido"}`);

        const commitBlob = async (blob: Blob, head: Uint8Array | null) => {
          const verdict = validateDownloadedBody({
            receivedBytes: blob.size,
            contentLength,
            contentType,
            fileName: targetFileName,
            head,
          });
          if (!verdict.ok) {
            console.warn(`[downloadService] Corpo rejeitado (${verdict.reason}, ${blob.size}B)`);
            markDownloadFailed("Arquivo inválido");
            return;
          }
          if (!isCurrent()) return;
          // saveBlob grava em arquivo próprio da geração e só troca os
          // metadados se esta geração ainda for a vigente; supersedido/
          // removido no meio, ele limpa o próprio arquivo e devolve false
          // sem tocar no offline válido anterior nem no arquivo novo.
          const committed = await saveBlob(id, blob, targetFileName, {
            generation,
            isCurrent,
          });
          if (!committed || !isCurrent()) return;
          console.log(`[downloadService] Blob offline salvo: ${(blob.size / 1024 / 1024).toFixed(1)}MB pra id=${id}`);
          markOfflineBlobReady(id, blob.size, generation);
          updateActiveDownload(id, { progress: 100, status: "completed", speed: "Concluído" });
          setTimeout(() => {
            if (activeDownloads.get(id)?.status === "completed") dismissActiveDownload(id);
          }, 4500);
          // VTT PT-BR junto (best-effort, nunca derruba o vídeo).
          void saveOfflineSubtitleFor(meta, id, generation, isCurrent);
        };

        const reader = response.body?.getReader();
        if (!reader) {
          // Fallback: usa response.blob() direto (sem progress), com o
          // mesmo prazo de stall aplicado ao corpo inteiro.
          let blobTimer: ReturnType<typeof setTimeout> | null = null;
          const blob = await Promise.race([
            response.blob(),
            new Promise<never>((_resolve, reject) => {
              blobTimer = setTimeout(() => {
                abortController.abort();
                reject(Object.assign(new Error("download stall"), { name: "DownloadStallError" }));
              }, DOWNLOAD_STALL_TIMEOUT_MS * 4);
            }),
          ]).finally(() => {
            // Sem limpar, o timer abortava o controller durante o
            // saveBlob de um download já concluído e o commit era
            // descartado como supersedido.
            if (blobTimer) clearTimeout(blobTimer);
          });
          if (!isCurrent()) return;
          const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
          await commitBlob(blob, head);
          return;
        }

        const chunks: Uint8Array[] = [];
        let receivedLength = 0;
        let head: Uint8Array | null = null;
        let lastUpdateAt = Date.now();
        let lastReceivedAt = Date.now();
        let lastReceivedLength = 0;

        updateActiveDownload(id, { status: "downloading", speed: "Conectando…", progress: 0 });

        while (true) {
          if (!isCurrent()) {
            try { await reader.cancel(); } catch {}
            return;
          }
          const { done, value } = await readChunkWithStallTimeout(
            reader,
            DOWNLOAD_STALL_TIMEOUT_MS,
          );
          if (done) break;
          if (!isCurrent()) {
            try { await reader.cancel(); } catch {}
            return;
          }
          if (!value || value.length === 0) continue;
          // Head acumulado: primeiro chunk minúsculo (<16B) não pode
          // reprovar a assinatura de um arquivo válido.
          if (!head || head.length < 16) {
            const merged = new Uint8Array(Math.min(16, (head?.length || 0) + value.length));
            if (head) merged.set(head, 0);
            merged.set(value.slice(0, merged.length - (head?.length || 0)), head?.length || 0);
            head = merged;
          }
          chunks.push(value);
          receivedLength += value.length;
          // Content-Length mentiroso para menos: corpo maior que o
          // declarado não é o arquivo prometido.
          if (contentLength > 0 && receivedLength > contentLength) {
            try { await reader.cancel(); } catch {}
            markDownloadFailed("Arquivo inválido");
            return;
          }

          const now = Date.now();
          if (now - lastUpdateAt > 200) {
            const progress = contentLength > 0 ? Math.min(99, (receivedLength / contentLength) * 100) : 0;
            const dtSec = (now - lastReceivedAt) / 1000;
            const dBytes = receivedLength - lastReceivedLength;
            const speedBytesPerSec = dtSec > 0 ? dBytes / dtSec : 0;
            const speedMB = speedBytesPerSec / (1024 * 1024);
            const speedStr = speedMB >= 1 ? `${speedMB.toFixed(1)} MB/s` : `${(speedBytesPerSec / 1024).toFixed(0)} KB/s`;
            let eta = "";
            if (contentLength > 0 && speedBytesPerSec > 0) {
              const remainingBytes = contentLength - receivedLength;
              const etaSec = remainingBytes / speedBytesPerSec;
              if (etaSec < 60) eta = `~${etaSec.toFixed(0)}s restantes`;
              else eta = `~${(etaSec / 60).toFixed(1)}min restantes`;
            }
            if (isCurrent()) {
              updateActiveDownload(id, {
                progress,
                speed: contentLength > 0 ? `${speedStr} • ${eta}` : `${speedStr} • ${(receivedLength / 1024 / 1024).toFixed(1)}MB`,
                status: "downloading",
              });
            }
            lastUpdateAt = now;
            lastReceivedAt = now;
            lastReceivedLength = receivedLength;
          }
        }

        if (!isCurrent()) return;
        const blob = new Blob(chunks as BlobPart[], { type: "video/mp4" });
        await commitBlob(blob, head);
      } catch (err: any) {
        if (downloadGenerations.get(id) !== generation) return;
        if (err?.name === "AbortError") {
          // Abort com a geração ainda vigente = timeout de headers
          // (cancelamento do usuário bumpa a geração antes de abortar).
          markDownloadFailed("Conexão travou");
          return;
        }
        console.warn(`[downloadService] Não foi possível salvar blob offline:`, err?.message || err);
        markDownloadFailed(err?.name === "DownloadStallError" ? "Conexão travou" : "Erro no download");
      } finally {
        if (releaseSlot) releaseSlot();
        if (activeDownloadControllers.get(id) === abortController) {
          activeDownloadControllers.delete(id);
        }
      }
    })();
  }
}


/** VTT válido p/ guardar junto: cabeçalho WEBVTT e teto de tamanho. */
export function isValidSubtitleVtt(text: string): boolean {
  return typeof text === "string" && text.length > 20 && text.length <= 1024 * 1024 &&
    text.replace(/^\uFEFF/, "").trimStart().startsWith("WEBVTT");
}

function markSubtitleOfflineReady(id: string, label: string, generation?: number): void {
  try {
    if (generation !== undefined && downloadGenerations.get(id) !== generation) return;
    const history = getDownloadHistory();
    const idx = history.findIndex((h) => h.id === id);
    if (idx === -1) return;
    history[idx] = { ...history[idx], subtitleOffline: true, subtitleLabel: label };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
  } catch {}
}

/**
 * Baixa a legenda PT-BR (mesmo endpoint do player) e guarda o VTT
 * junto do vídeo no aparelho. Best-effort com timeout: sem legenda
 * disponível o download segue válido, só sem VTT offline.
 */
async function saveOfflineSubtitleFor(
  meta: { tmdbId: number; title: string; type: "movie" | "series"; season?: number; episode?: number },
  id: string,
  generation: number,
  isCurrent: () => boolean,
): Promise<void> {
  try {
    const apiBase = getApiBaseUrl() || ORACLE_PROXY_BASE;
    const params = new URLSearchParams({
      tmdb: String(meta.tmdbId),
      type: meta.type === "series" ? "tv" : "movie",
      lang: "pt-BR",
      ...(meta.type === "series"
        ? { season: String(meta.season || 1), episode: String(meta.episode || 1) }
        : {}),
    });
    const timeoutSignal = (ms: number) => {
      if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        return AbortSignal.timeout(ms);
      }
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    };
    const lookup = await fetch(`${apiBase}/api/subtitles?${params}`, {
      signal: timeoutSignal(15000),
    });
    if (!lookup.ok || !isCurrent()) return;
    const data = await lookup.json().catch(() => null);
    const rawUrl = typeof data?.url === "string" ? data.url : null;
    if (!rawUrl) return;
    const vttUrl = rawUrl.startsWith("/") ? `${apiBase}${rawUrl}` : rawUrl;
    const vttResponse = await fetch(vttUrl, { signal: timeoutSignal(15000) });
    if (!vttResponse.ok || !isCurrent()) return;
    const text = await vttResponse.text();
    if (!isValidSubtitleVtt(text) || !isCurrent()) return;
    const committed = await saveBlob(
      subtitleBlobIdFor(id),
      new Blob([text], { type: "text/vtt" }),
      `${meta.title}.pt-BR.vtt`,
      { generation, isCurrent },
    );
    if (committed && isCurrent()) markSubtitleOfflineReady(id, "Legenda PT-BR", generation);
  } catch {
    // Sem legenda junto: vídeo offline continua válido.
  }
}

let activeResolvedOfflineSubtitleUrl: string | null = null;

/**
 * URL da legenda VTT salva junto do download deste título/episódio,
 * ou null. Usada pelo lookup de legenda quando a rede não responde
 * (modo avião): anime legendado baixado toca com legenda offline.
 */
export async function resolveOfflineSubtitleUrl(input: {
  tmdbId?: number | null;
  type: "movie" | "series";
  season?: number;
  episode?: number;
}): Promise<string | null> {
  const tmdbId = Number(input.tmdbId);
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;
  const id = downloadIdForPlayback({
    tmdbId, type: input.type, season: input.season, episode: input.episode,
  });
  const item = getDownloadHistory().find((h) => h.id === id);
  if (!item?.subtitleOffline) return null;
  if (!canPlayDownloadOffline(item, readActiveProfileId(), readActiveProfileKind() === "kids")) {
    return null;
  }
  try {
    const stored = await getBlob(subtitleBlobIdFor(id));
    if (!stored) return null;
    if (stored.webviewUrl) return stored.webviewUrl;
    if (!stored.blob || stored.blob.size <= 20) return null;
    const url = URL.createObjectURL(stored.blob);
    if (activeResolvedOfflineSubtitleUrl && activeResolvedOfflineSubtitleUrl !== url) {
      try { URL.revokeObjectURL(activeResolvedOfflineSubtitleUrl); } catch {}
    }
    activeResolvedOfflineSubtitleUrl = url;
    return url;
  } catch {
    return null;
  }
}

/**
 * Episódios baixados tocáveis desta série no perfil ativo
 * (temporada -> episódios). Alimenta lista de temporadas/episódios
 * e o próximo-episódio quando a rede não responde (modo avião).
 */
export function getOfflineEpisodeIndex(
  tmdbId: number | null | undefined,
): Record<number, number[]> {
  return offlineEpisodeIndexForSeries(
    getDownloadHistory(), tmdbId, readActiveProfileId(), readActiveProfileKind() === "kids",
  );
}

/**
 * Lê o blob offline salvo pra um item (se existir).
 * Retorna null se não tiver blob salvo pra esse ID.
 */
export async function getOfflineBlob(id: string) {
  return getBlob(id);
}

// URL blob: criada por resolveOfflinePlaybackFor: retenção de 1, a
// anterior é revogada ao criar a próxima (o modal/mini pode seguir
// tocando a atual depois da página que pediu desmontar).
let activeResolvedOfflineBlobUrl: string | null = null;

/**
 * Resolve playback OFFLINE de um título/episódio-alvo, se houver
 * arquivo válido no aparelho. Usado antes de qualquer probe de rede
 * (abertura via Continuar/Detalhes e troca de episódio no player):
 * baixado toca local — sem gastar dados e sem falhar no modo avião.
 * Blob ausente/corrompido (tamanho/assinatura) devolve null e o
 * chamador segue pro streaming normalmente.
 */
export async function resolveOfflinePlaybackFor(input: {
  tmdbId?: number | null;
  type: "movie" | "series";
  season?: number;
  episode?: number;
}): Promise<{ id: string; url: string } | null> {
  const tmdbId = Number(input.tmdbId);
  if (!Number.isFinite(tmdbId) || tmdbId <= 0) return null;
  const id = downloadIdForPlayback({
    tmdbId,
    type: input.type,
    season: input.season,
    episode: input.episode,
  });
  const item = getDownloadHistory().find((h) => h.id === id);
  if (!canPlayDownloadOffline(item, readActiveProfileId(), readActiveProfileKind() === "kids")) {
    return null;
  }
  try {
    const stored = await getBlob(id);
    if (!stored) return null;
    if (stored.webviewUrl) {
      // Nativo: arquivo apagado/truncado no SO vira size pequeno/0.
      if (typeof stored.size === "number" && stored.size > 0 && stored.size <= 1024) return null;
      return { id, url: stored.webviewUrl };
    }
    if (!stored.blob || stored.blob.size <= 1024) return null;
    // Corrompido disfarçado (HTML/JSON/assinatura errada) não toca:
    // cai pra streaming em vez de erro seco no <video>.
    try {
      const head = new Uint8Array(await stored.blob.slice(0, 16).arrayBuffer());
      const verdict = validateDownloadedBody({
        receivedBytes: stored.blob.size,
        contentType: stored.blob.type || stored.type,
        fileName: stored.fileName || item?.fileName,
        head,
      });
      if (!verdict.ok) return null;
    } catch { /* sem leitura do head, o tamanho já provou algo */ }
    const url = URL.createObjectURL(stored.blob);
    if (activeResolvedOfflineBlobUrl && activeResolvedOfflineBlobUrl !== url) {
      try { URL.revokeObjectURL(activeResolvedOfflineBlobUrl); } catch {}
    }
    activeResolvedOfflineBlobUrl = url;
    return { id, url };
  } catch {
    return null;
  }
}

/**
 * Remove o blob offline de um item específico (quando remove do histórico).
 */
export async function removeOfflineBlob(id: string) {
  if (isOfflinePlaybackInUse(id)) {
    deferredBlobDeletes.add(id);
    return;
  }
  await deleteBlob(subtitleBlobIdFor(id)).catch(() => {});
  return deleteBlob(id);
}
