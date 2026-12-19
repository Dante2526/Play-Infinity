import { Capacitor } from '@capacitor/core';
import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { findMovieByTmdbId, findEpisode, type EncontreiResult } from "./encontreiCatalog";
import { safeLocalStorage } from "../utils/safeStorage";
import { saveBlob, getBlob, deleteBlob, clearAllBlobs, getStorageEstimate } from "./offlineStorage";
import { canPlayDownloadOffline, offlineEpisodeIndexForSeries, readActiveProfileId, readActiveProfileKind } from "./profileScope";
import { auth } from "./firebase";

// Base da VPS Oracle (Always Free até 10 TB de tráfego)
const ORACLE_PROXY_BASE = getApiBaseUrl();

export interface DownloadAvailability {
  available: boolean;
  mixdropUrl?: string;
  directDownloadUrl?: string;
  /** Cópias/servidores alternativos p/ rotacionar num 502 (ordem já
   * respeita áudio: dublado antes de desconhecido antes de legendado). */
  downloadUrls?: string[];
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
  /** Estado honesto quando NÃO há blob offline pronto:
   *  interrupted = app fechou/falhou no meio (baixar de novo);
   *  external = baixado pelo navegador, sem offline dentro do site;
   *  incompatible = arquivo não reproduz neste aparelho;
   *  no-space / too-large = barrado antes de gastar a transferência. */
  downloadState?: "interrupted" | "external" | "incompatible" | "no-space" | "too-large";
  /** Legenda offline: missing = tentou e não achou (retry só do VTT). */
  subtitleState?: "ready" | "missing";
  /** Áudio p/ o qual a legenda salva vale (troca de áudio invalida). */
  subtitleAudio?: "dub" | "leg" | "unknown";
}

const DOWNLOAD_HISTORY_STORAGE_KEY = "playinfinity_download_history";
const DOWNLOAD_EXCLUSIONS_STORAGE_KEY = "playinfinity_download_exclusions";
export const MAX_CONCURRENT_DOWNLOADS = 2;
/** Sem NENHUM byte por este prazo = rede morta (não velocidade baixa:
 *  chunk chegando, por lento que seja, nunca cancela — decisão do
 *  dono 2026-12-16: sem piso de velocidade, aguarda e retoma). */
export const DOWNLOAD_STALL_TIMEOUT_MS = 30_000;
export const DOWNLOAD_HISTORY_LIMIT = 100;
/** Retomadas automáticas após stall/rede morta, com backoff. */
export const DOWNLOAD_STALL_MAX_RETRIES = 20;

export function downloadRetryDelayMs(attempt: number): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return Math.min(60_000, 5_000 * 2 ** safeAttempt);
}

/** Erro de rede/stall que merece aguardar e retomar (≠ HTTP definitivo,
 *  arquivo inválido, sem espaço: esses encerram com estado honesto). */
export function isRetryableDownloadError(err: unknown): boolean {
  const name = (err as any)?.name;
  const status = Number((err as any)?.status) || 0;
  return name === "DownloadStallError" || name === "AbortError" || name === "TypeError" ||
    name === "DownloadHttpError" && (status === 408 || status === 425 || status === 429 || status >= 500);
}

/** Rótulo da retomada só afirma o que a evidência prova: "rede lenta"
 *  apenas após stall sem bytes; queda/servidor têm nome próprio. */
export function downloadRetryLabel(err: unknown): string {
  const name = (err as any)?.name;
  const status = Number((err as any)?.status) || 0;
  if (name === "DownloadStallError") return "Rede lenta — aguardando para retomar…";
  if (name === "AbortError") return "Servidor não respondeu — aguardando para retomar…";
  if (name === "DownloadHttpError") return `Servidor respondeu ${status || "erro"} — aguardando para retomar…`;
  return "Conexão interrompida — aguardando para retomar…";
}

/** HTTP transitório (502/429/5xx) NÃO é rede lenta do aparelho: repetir
 * a MESMA cópia 20x com backoff até 60s prendia o card em "fila" por
 * ~17min (Fantasmas S02E01). Rotaciona p/ outra cópia/servidor em ~1s
 * e encerra honesto em poucas tentativas; stall/queda de rede mantém
 * a espera longa (decisão do dono: aguardar a rede voltar). */
export const DOWNLOAD_HTTP_MAX_RETRIES = 4;

export interface DownloadRetryPlan {
  url: string;
  delayMs: number;
  label: string;
  rotated: boolean;
}

export function planDownloadRetry(input: {
  err: unknown;
  attempt: number;
  currentUrl: string;
  candidateUrls?: string[];
}): DownloadRetryPlan | null {
  const attempt = Number.isFinite(input.attempt) ? Math.max(0, Math.floor(input.attempt)) : 0;
  if (!isRetryableDownloadError(input.err)) return null;
  const listed = [...new Set((input.candidateUrls || []).filter(Boolean))];
  const candidates = listed.includes(input.currentUrl) ? listed : [input.currentUrl, ...listed];
  const name = (input.err as any)?.name;
  const status = Number((input.err as any)?.status) || 0;
  const isHttp = name === "DownloadHttpError";
  if (!isHttp) {
    if (attempt >= DOWNLOAD_STALL_MAX_RETRIES) return null;
    return {
      url: input.currentUrl,
      delayMs: downloadRetryDelayMs(attempt),
      label: downloadRetryLabel(input.err),
      rotated: false,
    };
  }
  // Teto curto: cada cópia 1x + 1 repetição da primeira, no máximo 5
  // tentativas no total. 429 ganha o mesmo teto (servidor pedindo
  // pausa não vira fila eterna; o card encerra e dá p/ baixar de novo).
  const maxRetries = Math.min(
    DOWNLOAD_HTTP_MAX_RETRIES,
    Math.max(2, candidates.length),
  );
  if (attempt >= maxRetries) return null;
  const currentIndex = Math.max(0, candidates.indexOf(input.currentUrl));
  const nextUrl = candidates[(currentIndex + 1) % candidates.length] || input.currentUrl;
  const rotated = nextUrl !== input.currentUrl;
  return {
    url: nextUrl,
    // Outra cópia pode estar viva agora: troca rápida. Repetir a mesma
    // (fonte única ou volta da rotação) espera o upstream respirar.
    delayMs: rotated ? 1000 : Math.min(30_000, 5_000 * 2 ** attempt),
    label: rotated
      ? `Servidor respondeu ${status || "erro"} — tentando outra fonte…`
      : downloadRetryLabel(input.err),
    rotated,
  };
}

export type ActiveDownloadStatus = "queued" | "starting" | "downloading" | "external" | "completed" | "error";

/** Transferência/fila viva: navegar, fechar aviso ou clicar de novo
 *  nunca reinicia nem apaga este estado. */
export function isDownloadInFlight(status: ActiveDownloadStatus | undefined): boolean {
  return status === "queued" || status === "starting" || status === "downloading" || status === "external";
}

export function shouldReuseActiveDownload(
  status: ActiveDownloadStatus | undefined,
  internalRetry = false,
): boolean {
  return !internalRetry && isDownloadInFlight(status);
}

/** Card flutuante é só aviso fora da página de downloads; dentro dela
 *  quem mostra o estado é o card do item (um card só). */
export function shouldShowFloatingDownload(viewType: string, dismissed: boolean): boolean {
  return !dismissed && viewType !== "downloads" && viewType !== "admin" && viewType !== "privacy";
}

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

export type DownloadRecordState = NonNullable<DownloadHistoryItem["downloadState"]>;

/**
 * Reconcilia registros sem blob e sem download ativo (app morto no
 * meio, por exemplo): nunca mais "Preparando offline..." eterno.
 * Nativo vira interrompido (baixar de novo); web vira externo
 * (arquivo do navegador, sem promessa de offline interno).
 */
export function reconcileDownloadItems(
  items: DownloadHistoryItem[],
  activeIds: Iterable<string>,
  isNative: boolean,
): DownloadHistoryItem[] {
  const active = new Set(activeIds);
  return items.map((item) => {
    if (item.hasOfflineBlob && item.downloadState !== "incompatible") {
      return item.downloadState ? { ...item, downloadState: undefined } : item;
    }
    if (item.downloadState === "incompatible") {
      return item.hasOfflineBlob ? { ...item, hasOfflineBlob: false } : item;
    }
    if (active.has(item.id)) {
      return item.downloadState === "interrupted" || item.downloadState === "no-space"
        ? { ...item, downloadState: undefined }
        : item;
    }
    if (!isNative) {
      return item.downloadState === "external" ? item : { ...item, downloadState: "external" as const };
    }
    if (item.downloadState === "external" || item.downloadState === "no-space" || item.downloadState === "too-large") {
      return item;
    }
    return item.downloadState === "interrupted" ? item : { ...item, downloadState: "interrupted" as const };
  });
}

/** Cabe no espaço livre conhecido? Desconhecido nunca bloqueia. */
export function decideStorageFit(
  contentLength: number,
  freeBytes: number | null | undefined,
): { ok: boolean; reason?: "no-space" } {
  const needed = Number(contentLength) || 0;
  if (needed <= 0) return { ok: true };
  if (typeof freeBytes !== "number" || !Number.isFinite(freeBytes) || freeBytes < 0) return { ok: true };
  // Reserva pequena p/ metadados/legenda e respiro do sistema.
  return needed + 32 * 1024 * 1024 <= freeBytes ? { ok: true } : { ok: false, reason: "no-space" };
}

/**
 * Risco de RAM do download nativo (chunks inteiros em memória até o
 * Blob): arquivo grande ou sem tamanho transfere sozinho; acima do
 * teto, erro honesto antes de estourar o WebView. O teto é generoso
 * p/ não quebrar filme grande que hoje baixa.
 */
export function decideDownloadMemory(contentLength: number): { heavy: boolean; tooLarge: boolean } {
  const size = Number(contentLength) || 0;
  return {
    heavy: size === 0 || size > 384 * 1024 * 1024,
    tooLarge: size > 2560 * 1024 * 1024,
  };
}

/** Intenção capturada no clique continua válida na gravação? */
export function downloadIntentStillValid(
  captured: { profileId?: string; profileKind?: "adult" | "kids" } | null | undefined,
  current: { profileId: string; profileKind: "adult" | "kids" },
): boolean {
  if (!captured || (!captured.profileId && !captured.profileKind)) return true;
  if (captured.profileId && captured.profileId !== current.profileId) return false;
  if (captured.profileKind && captured.profileKind !== current.profileKind) return false;
  return true;
}

/** Legenda antiga só sobrevive a re-download do mesmo áudio. */
export function shouldPreserveOfflineSubtitle(
  previousAudio: string | undefined,
  nextAudio: string | undefined,
  previousHasSubtitle: boolean | undefined,
): boolean {
  if (!previousHasSubtitle) return false;
  const known = (a: string | undefined) => a === "dub" || a === "leg";
  if (known(previousAudio) && known(nextAudio) && previousAudio !== nextAudio) return false;
  return true;
}

/** Probe de reprodução: só erro definitivo marca incompatível. */
export function decideDownloadPlayability(
  probe: "playable" | "error" | "timeout" | "unsupported",
): { ok: boolean; reason?: "incompatible" } {
  return probe === "error" ? { ok: false, reason: "incompatible" } : { ok: true };
}

/** Limitador global de transferências simultâneas (FIFO, abortável). */
export function createDownloadLimiter(maxConcurrent: number) {
  const max = Math.max(1, Math.floor(maxConcurrent) || 1);
  let active = 0;
  const waiters: Array<{
    id?: string;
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
    acquire(signal?: AbortSignal, id?: string): Promise<() => void> {
      if (signal?.aborted) {
        return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }
      if (active < max && waiters.length === 0) {
        active++;
        return Promise.resolve(makeRelease());
      }
      return new Promise<() => void>((resolve, reject) => {
        const waiter: (typeof waiters)[number] = { id, resolve, reject, signal };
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
    waitingIds: () => waiters.map((w) => w.id).filter((id): id is string => Boolean(id)),
    /** Reordena quem espera slot (fila visível); ativo não se move. */
    reorder(id: string, direction: -1 | 1): boolean {
      const idx = waiters.findIndex((w) => w.id === id);
      const target = idx + direction;
      if (idx < 0 || target < 0 || target >= waiters.length) return false;
      const [moved] = waiters.splice(idx, 1);
      waiters.splice(target, 0, moved);
      return true;
    },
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
 * Existe download com arquivo local tocável neste aparelho? É o
 * critério do boot offline (pousar em Downloads / modo local):
 * registro external/interrompido/incompatível não toca sem rede.
 */
export function hasPlayableOfflineDownloads(
  history: Array<Pick<DownloadHistoryItem, "hasOfflineBlob" | "downloadState">>,
): boolean {
  return history.some(
    (item) => item.hasOfflineBlob === true && item.downloadState !== "incompatible",
  );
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
    const preserveSubtitle = shouldPreserveOfflineSubtitle(
      previous?.subtitleAudio ?? previous?.audio,
      item.audio ?? previous?.audio,
      previous?.subtitleOffline,
    );
    const updatedItem: DownloadHistoryItem = preserveOfflineState(previous, {
      ...item,
      isAnime: item.isAnime ?? previous?.isAnime,
      audio: item.audio ?? previous?.audio,
      // Legenda antiga só vale p/ o mesmo episódio (id) e mesmo áudio:
      // re-download dublado não herda VTT do legendado (e vice-versa).
      subtitleOffline: item.subtitleOffline ?? (preserveSubtitle ? previous?.subtitleOffline : undefined),
      subtitleLabel: item.subtitleLabel ?? (preserveSubtitle ? previous?.subtitleLabel : undefined),
      subtitleState: item.subtitleState ?? (preserveSubtitle ? (previous?.subtitleState ?? "ready") : undefined),
      subtitleAudio: item.subtitleAudio ?? (preserveSubtitle ? (previous?.subtitleAudio ?? previous?.audio) : undefined),
      // Nova tentativa limpa estado de falha anterior (quem grava o
      // estado externo/interrompido passa explicitamente).
      downloadState: item.downloadState,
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
    if (previous?.subtitleOffline && !preserveSubtitle && item.subtitleOffline !== true) {
      trackPendingBlobDelete(subtitleBlobIdFor(item.id), deleteBlob(subtitleBlobIdFor(item.id)));
    }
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
    removeActiveDownload(id);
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
    dismissedFloatingDownloads.clear();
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
      downloadState: undefined,
      blobSize,
    };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
    console.log(`[DownloadService] Item "${id}" marcado como offline-ready (${(blobSize / 1024 / 1024).toFixed(1)}MB)`);
  } catch (err) {
    console.warn("[DownloadService] Erro ao marcar offline-ready:", err);
  }
}

/** Primeiro erro local / probe: marca incompatível sem fingir pronto. */
export function markDownloadIncompatible(id: string): void {
  try {
    const history = getDownloadHistory();
    const idx = history.findIndex((h) => h.id === id);
    if (idx === -1) return;
    history[idx] = { ...history[idx], hasOfflineBlob: false, downloadState: "incompatible" };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
  } catch {}
}

/**
 * Abertura da página de downloads: registro sem blob e sem download
 * ativo nesta sessão vira estado honesto (interrompido/externo),
 * nunca "Preparando offline..." eterno de um app morto no meio.
 */
export function reconcileInterruptedDownloads(): DownloadHistoryItem[] {
  try {
    const history = getDownloadHistory();
    const activeIds = [...activeDownloads.values()]
      .filter((d) => d.status === "queued" || d.status === "starting" || d.status === "downloading")
      .map((d) => d.id);
    const reconciled = reconcileDownloadItems(history, activeIds, Capacitor.isNativePlatform());
    const changed = reconciled.some((item, i) => item !== history[i]);
    if (changed) {
      safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(reconciled));
      window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: reconciled }));
    }
    return reconciled;
  } catch {
    return getDownloadHistory();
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

/** Áudio da cópia p/ ordenação: dublado 0, desconhecido 1, legendado 2. */
export function downloadAudioRank(audio: string | undefined | null): number {
  const value = String(audio || "").toLowerCase();
  if (/dublad|dub/.test(value)) return 0;
  if (/legendad|leg|sub/.test(value)) return 2;
  return 1;
}

/**
 * URLs de download de TODAS as cópias baixáveis (MixDrop Encontrei/
 * Vizer + StreamTape), ordenadas por áudio e provedor. Sem
 * download_sources (lookup live/legado), monta dos campos soltos.
 * StreamTape vai como `streamtape:<fileId>` — a rota /api/download
 * dele exige o mesmo ticket Plus (nada de stream aberto).
 */
export function buildDownloadCandidateUrls(
  data: EncontreiResult | null | undefined,
  fileName: string,
  apiBase: string,
): string[] {
  if (!data) return [];
  const raw: Array<{ provider: "mixdrop" | "streamtape" | "saimo"; fileId: string; audio: string; order: number }> = [];
  const push = (provider: "mixdrop" | "streamtape" | "saimo", fileId: string | null | undefined, audio: string | undefined) => {
    const clean = String(fileId || "").trim();
    // Saimo: fileId é o alvo namespaced inteiro (saimo:<tmdb>:...:<audio>).
    const valid = provider === "saimo"
      ? /^saimo:\d{1,10}:(?:movie:(?:dub|leg)|tv:\d{1,3}:\d{1,4}:(?:dub|leg))$/.test(clean)
      : /^[a-zA-Z0-9_-]{5,100}$/.test(clean);
    if (!valid) return;
    raw.push({ provider, fileId: clean, audio: audio || "", order: raw.length });
  };
  if (data.download_sources?.length) {
    for (const source of data.download_sources) push(source.provider, source.fileId, source.audio);
  } else {
    push("mixdrop", data.mixdrop, data.server_audio?.mixdrop || data.audio);
    push("mixdrop", data.mixdrop_encontrei, data.server_audio?.mixdrop || data.audio);
    push("mixdrop", data.mixdrop_vizer, data.server_audio?.mixdrop || data.audio);
    push("streamtape", data.streamtape, data.server_audio?.streamtape || data.audio);
  }
  const seen = new Set<string>();
  return raw
    .filter((c) => {
      const key = `${c.provider}:${c.fileId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) =>
      downloadAudioRank(a.audio) - downloadAudioRank(b.audio) ||
      // MixDrop > StreamTape > Saimo (Saimo baixa pela banda da VPS).
      ({ mixdrop: 0, streamtape: 1, saimo: 2 }[a.provider] - { mixdrop: 0, streamtape: 1, saimo: 2 }[b.provider]) ||
      a.order - b.order)
    .map((c) => {
      const target = c.provider === "streamtape" ? `streamtape:${c.fileId}` : c.fileId;
      return `${apiBase}/api/download?url=${encodeURIComponent(target)}&filename=${encodeURIComponent(fileName)}`;
    });
}

function availabilityFromLookup(
  data: EncontreiResult | null,
  fileName: string,
): DownloadAvailability {
  const apiBase = getApiBaseUrl() || ORACLE_PROXY_BASE;
  const downloadUrls = buildDownloadCandidateUrls(data, fileName, apiBase);
  if (!downloadUrls.length) return { available: false };
  return {
    available: true,
    mixdropUrl: data?.mixdrop || undefined,
    directDownloadUrl: downloadUrls[0],
    downloadUrls,
    fileName,
  };
}

/**
 * Verifica se um filme possui cópia baixável (MixDrop/StreamTape)
 */
export async function checkMovieDownloadAvailability(
  tmdbId: number,
  title: string,
  opts?: { audio?: "dub" | "leg" | "unknown"; quality?: string },
): Promise<DownloadAvailability> {
  try {
    const data = await findMovieByTmdbId(tmdbId);
    return availabilityFromLookup(data, sanitizeDownloadFileName(title, undefined, undefined, opts));
  } catch (err) {
    console.warn("[DownloadService] Erro ao verificar disponibilidade de filme:", err);
  }
  return { available: false };
}

/**
 * Verifica se um episódio possui cópia baixável (MixDrop/StreamTape)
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
    return availabilityFromLookup(data, sanitizeDownloadFileName(seriesTitle, season, episode, opts));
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
  /** false quando o servidor não declarou tamanho: barra indeterminada,
   *  nunca 0% fingido com bytes já chegando. */
  progressKnown?: boolean;
  bytesReceived?: number;
  totalBytes?: number;
  speed: string;
  /** queued = esperando slot do limitador (progresso 0, honesto);
   *  external = download do navegador/SO (sem progresso conhecido,
   *  nunca "concluído" fingido). */
  status: ActiveDownloadStatus;
}

// Vários downloads coexistem: o segundo não apaga o progresso do
// primeiro nem finge andamento enquanto espera o slot.
const activeDownloads = new Map<string, ActiveDownload>();
let currentActiveDownload: ActiveDownload | null = null;
// Fechar o aviso flutuante ≠ cancelar/apagar o download: só esconde o
// widget. O estado ativo segue vivo p/ página/reconciliação/retry.
const dismissedFloatingDownloads = new Set<string>();
const activeDownloadControllers = new Map<string, AbortController>();
// Geração por id: cada trigger/remove/clear incrementa. Só a geração
// vigente pode gravar metadados, marcar pronto ou apagar o blob — uma
// corrida remove/re-download nunca apaga o arquivo novo.
const downloadGenerations = new Map<string, number>();
const downloadLimiter = createDownloadLimiter(MAX_CONCURRENT_DOWNLOADS);
// Arquivo grande/sem tamanho transfere sozinho (chunks em RAM).
const heavyDownloadLimiter = createDownloadLimiter(1);
const activeDownloadBytes = new Map<string, number>();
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
      detail: getFloatingActiveDownload(),
    }));
  } catch {}
}

export function getActiveDownload(): ActiveDownload | null {
  return currentActiveDownload;
}

export function getActiveDownloads(): ActiveDownload[] {
  return [...activeDownloads.values()];
}

/** O que o widget flutuante pode mostrar (respeita o X do aviso). */
export function getFloatingActiveDownload(): ActiveDownload | null {
  const all = [...activeDownloads.values()].filter((d) => !dismissedFloatingDownloads.has(d.id));
  return all.find((d) => d.status === "downloading" || d.status === "starting") ||
    all.find((d) => d.status === "queued" || d.status === "external") ||
    all[0] ||
    null;
}

/** Fecha só o aviso flutuante. Download, fila, retry e card da página
 *  continuam exatamente como estavam. */
export function dismissActiveDownload(id?: string): void {
  const targetId = id || getFloatingActiveDownload()?.id;
  if (targetId) dismissedFloatingDownloads.add(targetId);
  publishActiveDownloads();
}

/** Remove o estado ativo de verdade (cancelar/remover/concluir o aviso). */
function removeActiveDownload(id: string): void {
  activeDownloads.delete(id);
  dismissedFloatingDownloads.delete(id);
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
  options?: { preserveDismissed?: boolean },
) {
  if (!options?.preserveDismissed) dismissedFloatingDownloads.delete(item.id);
  activeDownloads.set(item.id, {
    ...item,
    progress: 0,
    progressKnown: false,
    bytesReceived: 0,
    totalBytes: 0,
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
        removeActiveDownload(item.id);
      }
    }, 8000);
  }
}

/**
 * Cancelar explícito (≠ apagar): para a transferência/fila e mantém
 * o card como interrompido p/ baixar de novo. Offline válido anterior
 * continua pronto. Pausar/retomar não existe sem parcial persistido
 * (chunks vivem em RAM) — não fingimos suporte.
 */
export function cancelActiveDownload(id: string): boolean {
  const active = activeDownloads.get(id);
  if (!active || active.status === "completed" || active.status === "error" || active.status === "external") return false;
  bumpDownloadGeneration(id);
  const ctrl = activeDownloadControllers.get(id);
  if (ctrl) {
    ctrl.abort();
    activeDownloadControllers.delete(id);
  }
  activeDownloadBytes.delete(id);
  removeActiveDownload(id);
  const history = getDownloadHistory();
  const idx = history.findIndex((h) => h.id === id);
  if (idx >= 0 && !history[idx].hasOfflineBlob) {
    history[idx] = { ...history[idx], downloadState: "interrupted" };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
  }
  return true;
}

/** Move um download aguardando slot na fila (cima/baixo). */
export function reorderQueuedDownload(id: string, direction: -1 | 1): boolean {
  if (!downloadLimiter.reorder(id, direction)) return false;
  const entries = [...activeDownloads.entries()];
  const queuedIds = downloadLimiter.waitingIds();
  const queuedEntries = queuedIds
    .map((queuedId) => entries.find(([entryId]) => entryId === queuedId))
    .filter((entry): entry is [string, ActiveDownload] => Boolean(entry));
  const queuedInMap = entries.filter(([, entry]) => entry.status === "queued").length;
  if (queuedInMap !== queuedEntries.length) {
    publishActiveDownloads();
    return true;
  }
  let cursor = 0;
  const rebuilt = entries.map((entry) =>
    entry[1].status === "queued" && queuedEntries[cursor] ? queuedEntries[cursor++] : entry,
  );
  activeDownloads.clear();
  for (const [entryId, entry] of rebuilt) activeDownloads.set(entryId, entry);
  publishActiveDownloads();
  return true;
}

/** Probe real no motor de reprodução local (metadata do Blob). */
export async function probeDownloadPlayable(
  blob: Blob,
): Promise<"playable" | "error" | "timeout" | "unsupported"> {
  if (typeof document === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
    return "unsupported";
  }
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (result: "playable" | "error" | "timeout") => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(result);
      };
      const timer = window.setTimeout(() => finish("timeout"), 8000);
      video.preload = "metadata";
      video.muted = true;
      video.playsInline = true;
      video.onloadedmetadata = () => finish(video.duration > 0 || video.readyState >= 1 ? "playable" : "timeout");
      video.onerror = () => finish("error");
      video.src = url;
    });
  } finally {
    try {
      video.removeAttribute("src");
      video.load();
    } catch {}
    try { URL.revokeObjectURL(url); } catch {}
  }
}

/**
 * Trava do download NO SERVIDOR: /api/download exige ticket assinado
 * (Plus ativo/vitalício confirmado no doc do usuário) ou Bearer.
 * Antes de baixar — web (<a>, sem header) e nativo (fetch) — o
 * cliente pede o ticket com o ID token Firebase. 403 PLUS_REQUIRED
 * vira o evento que o PlusDownloadGate escuta p/ mostrar o card do
 * Plus existente (ex.: plano revogado/vencido depois do clique, ou
 * cache local desatualizado). O histórico guarda a URL SEM ticket
 * (ticket vence; re-download pede outro).
 */
export const DOWNLOAD_PLUS_REQUIRED_EVENT = "playinfinity:download_plus_required";

export type DownloadAuthorization =
  | { ok: true; url: string }
  | { ok: false; code: string; error: string };

/** Endpoint de ticket + parâmetros a partir da URL de download. */
export function downloadTicketRequestFor(url: string): {
  endpoint: string;
  origin: string;
  rawUrl: string;
  filename: string;
} | null {
  try {
    const base = typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://play-infinity.stream";
    const parsed = new URL(url, base);
    if (!parsed.pathname.endsWith("/api/download")) return null;
    const rawUrl = parsed.searchParams.get("url") || "";
    if (!rawUrl) return null;
    return {
      endpoint: `${parsed.origin}${parsed.pathname.replace(/\/download$/, "/download-ticket")}`,
      origin: parsed.origin,
      rawUrl,
      filename: parsed.searchParams.get("filename") || "video.mp4",
    };
  } catch {
    return null;
  }
}

export async function authorizeDownloadUrl(url: string): Promise<DownloadAuthorization> {
  const request = downloadTicketRequestFor(url);
  if (!request) {
    return { ok: false, code: "DOWNLOAD_TARGET_INVALID", error: "Link de download inválido." };
  }
  const user = auth.currentUser;
  if (!user) {
    return { ok: false, code: "AUTH_REQUIRED", error: "Faça login para baixar." };
  }
  try {
    const idToken = await user.getIdToken();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let response: Response;
    try {
      response = await fetch(request.endpoint, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${idToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ url: request.rawUrl, filename: request.filename }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    const data = await response.json().catch(() => null);
    if (response.ok && data?.success && typeof data.downloadUrl === "string") {
      return {
        ok: true,
        url: data.downloadUrl.startsWith("/") ? `${request.origin}${data.downloadUrl}` : data.downloadUrl,
      };
    }
    const code = typeof data?.code === "string" ? data.code : `HTTP_${response.status}`;
    const error = typeof data?.error === "string" ? data.error : "Não foi possível autorizar o download.";
    if (code === "PLUS_REQUIRED" && typeof window !== "undefined") {
      try {
        window.dispatchEvent(new CustomEvent(DOWNLOAD_PLUS_REQUIRED_EVENT));
      } catch {}
    }
    return { ok: false, code, error };
  } catch {
    return {
      ok: false,
      code: "NETWORK",
      error: "Sem conexão para confirmar seu plano. Tente de novo quando voltar a internet.",
    };
  }
}

/** Rótulo honesto do erro de autorização p/ widget/página. */
export function downloadAuthorizationErrorLabel(code: string): string {
  if (code === "PLUS_REQUIRED") return "Download exclusivo do Plano Plus";
  if (code === "AUTH_REQUIRED") return "Faça login para baixar";
  if (code === "NETWORK") return "Sem conexão para confirmar o plano";
  return "Não foi possível confirmar seu plano";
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
    /** Perfil capturado no clique: troca p/ kids/outro perfil antes
     *  de gravar cancela a intenção (dono nunca é o perfil errado). */
    intentProfileId?: string;
    intentProfileKind?: "adult" | "kids";
    /** Interno: tentativa de retomada após stall (backoff/teto). */
    stallRetryAttempt?: number;
    /** Cópias/servidores alternativos p/ rotacionar num 502. */
    downloadUrls?: string[];
  }
): boolean {
  const intentValidNow = () => downloadIntentStillValid(
    meta ? { profileId: meta.intentProfileId, profileKind: meta.intentProfileKind } : null,
    { profileId: readActiveProfileId(), profileKind: readActiveProfileKind() },
  );
  if (meta && (meta.intentProfileId || meta.intentProfileKind) && !intentValidNow()) {
    return false;
  }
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
      || meta.intentProfileId
      || readActiveProfileId()
    : undefined;

  // Clique repetido/retomar com transferência viva reaproveita o mesmo
  // download: nunca aborta a geração atual nem duplica card/estado.
  // A retomada interna pós-stall é a única exceção (ela É a continuação).
  if (meta) {
    const existingId = meta.type === "movie"
      ? `movie:${meta.tmdbId}`
      : `tv:${meta.tmdbId}:${meta.season || 1}:${meta.episode || 1}`;
    if (shouldReuseActiveDownload(activeDownloads.get(existingId)?.status, (meta.stallRetryAttempt || 0) > 0)) {
      return true;
    }
  }

  if (!isNative) {
    // 🌐 AMBIENTE WEB / NAVEGADOR (inclui TV): download real do .mp4
    // p/ o SO. O <a> não manda header, então primeiro pede o ticket
    // assinado ao servidor (Plus/vitalício confirmado lá); só com
    // ticket registra "external" e clica — sem direito, nada de
    // registro fingindo download e o card do Plus abre pelo evento.
    void (async () => {
      const authorized = await authorizeDownloadUrl(url);
      if (authorized.ok === false) {
        console.warn(`[downloadService] Download não autorizado (${authorized.code}): ${authorized.error}`);
        return;
      }
      if (meta && (meta.intentProfileId || meta.intentProfileKind) && !intentValidNow()) {
        return;
      }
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
          directDownloadUrl: url, // sem ticket: re-download pede outro
          fileName: resolvedFileName,
          posterUrl: meta.posterUrl,
          backdropUrl: meta.backdropUrl,
          quality: meta.quality,
          profileId: ownerProfileId,
          isAnime: meta.isAnime,
          audio: meta.audio,
          hasOfflineBlob: false, // web: download p/ o SO, sem blob offline provado
          downloadState: "external" // estado próprio: não promete offline no site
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
        a.href = authorized.url;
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
        window.open(authorized.url, "_blank");
      }
    })();
    return true;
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
    }, "queued", { preserveDismissed: (meta.stallRetryAttempt || 0) > 0 });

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

    const markDownloadFailed = (reasonLabel: string, keepState?: DownloadRecordState) => {
      // Só a geração importa aqui: stall aborta o controller, mas a
      // falha ainda precisa limpar o registro quebrado. Remove/novo
      // download bumpam a geração e bloqueiam este caminho.
      if (downloadGenerations.get(id) !== generation) return;
      updateActiveDownload(id, { status: "error", speed: reasonLabel, progress: 0 });
      setTimeout(() => {
        if (activeDownloads.get(id)?.status === "error") removeActiveDownload(id);
      }, 8000);
      // Remove registro quebrado que nunca concluiu blob offline para não
      // ficar preso em "Preparando offline...". Se já havia offline válido
      // (re-download que falhou), o registro fica intacto.
      const existing = getDownloadHistory().find(h => h.id === id);
      if (existing && !existing.hasOfflineBlob) {
        if (keepState) {
          const kept = getDownloadHistory().map(h =>
            h.id === id ? { ...h, downloadState: keepState } : h);
          safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(kept));
          window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: kept }));
        } else {
          const filtered = getDownloadHistory().filter(h => h.id !== id);
          safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(filtered));
          window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: filtered }));
        }
      }
    };

    // Retomada automática única p/ stall/queda/servidor transitório:
    // mantém registro+card, agenda com backoff e nunca ressuscita após
    // cancelar/remover (geração muda) nem após fechar o aviso flutuante.
    const scheduleRetry = (err: unknown): boolean => {
      const attempt = meta.stallRetryAttempt || 0;
      const plan = planDownloadRetry({
        err,
        attempt,
        currentUrl: url,
        candidateUrls: meta.downloadUrls,
      });
      if (!plan) return false;
      updateActiveDownload(id, { status: "queued", speed: plan.label });
      setTimeout(() => {
        if (downloadGenerations.get(id) !== generation) return;
        const active = activeDownloads.get(id);
        if (!active || active.status === "completed" || active.status === "error") return;
        triggerDirectDownload(plan.url, fileName, { ...meta, stallRetryAttempt: attempt + 1 });
      }, plan.delayMs);
      return true;
    };

    // fetch + save blob no IndexedDB/Filesystem pra reprodução offline
    // real, com progresso REAL, watchdog de stall, validação do corpo e
    // teto global de transferências simultâneas.
    (async () => {
      let releaseSlot: (() => void) | null = null;
      let releaseHeavySlot: (() => void) | null = null;
      try {
        // Remove/clear anterior ainda apagando o físico: espera terminar
        // para a deleção não varrer o arquivo novo.
        await awaitPendingBlobDeletes(id);
        if (!isCurrent()) return;
        releaseSlot = await downloadLimiter.acquire(abortController.signal, id);
        if (!isCurrent()) return;
        updateActiveDownload(id, { status: "starting", speed: "Conectando…", progress: 0 });

        // Ticket do servidor só agora (depois da fila): Plus/vitalício
        // confirmado no doc; sem direito, falha honesta + card do Plus
        // pelo evento — nunca fetch sem autorização.
        const authorized = await authorizeDownloadUrl(url);
        if (!isCurrent()) return;
        if (authorized.ok === false) {
          console.warn(`[downloadService] Download não autorizado (${authorized.code}): ${authorized.error}`);
          // Sem conexão p/ confirmar plano não é falha definitiva nem
          // "rede lenta": aguarda e retoma sozinho.
          if (authorized.code === "NETWORK" && scheduleRetry({ name: "TypeError" })) return;
          if (authorized.code === "DOWNLOAD_AUTH_UNAVAILABLE" &&
              scheduleRetry({ name: "DownloadHttpError", status: 503 })) return;
          markDownloadFailed(downloadAuthorizationErrorLabel(authorized.code));
          return;
        }

        console.log(`[downloadService] Baixando blob offline pra "${meta.title}" (id=${id})`);
        const resolvedUrl = authorized.url;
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
          const httpError = Object.assign(new Error(`HTTP ${response.status}`), {
            name: "DownloadHttpError",
            status: response.status,
          });
          if (scheduleRetry(httpError)) return;
          markDownloadFailed(
            `Servidor respondeu ${response.status} — tente baixar novamente`,
            "interrupted",
          );
          return;
        }

        // Com Content-Encoding o fetch descomprime e o Content-Length
        // (comprimido) não é comparável ao recebido: trata como ausente.
        const contentLength = response.headers.get("Content-Encoding")
          ? 0
          : parseInt(response.headers.get("Content-Length") || "0", 10);
        const contentType = response.headers.get("Content-Type");
        const targetFileName = fileName || `${meta.title}.mp4`;
        updateActiveDownload(id, {
          totalBytes: contentLength,
          progressKnown: contentLength > 0,
        });
        console.log(`[downloadService] Tamanho total: ${contentLength > 0 ? (contentLength / 1024 / 1024).toFixed(1) + "MB" : "desconhecido"}`);

        // Pré-checagens ANTES de ler chunks: espaço livre conhecido e
        // teto de memória. Erro específico, sem gastar transferência.
        const memoryDecision = decideDownloadMemory(contentLength);
        if (memoryDecision.tooLarge) {
          try { await response.body?.cancel(); } catch {}
          markDownloadFailed("Arquivo grande demais para baixar com segurança neste aparelho", "too-large");
          return;
        }
        if (contentLength > 0) {
          let freeBytes: number | null = null;
          try {
            const estimate = await getStorageEstimate();
            if (estimate.quota > 0) freeBytes = Math.max(0, estimate.quota - estimate.usage);
          } catch { /* estimativa indisponível não bloqueia */ }
          if (!isCurrent()) return;
          if (!decideStorageFit(contentLength, freeBytes).ok) {
            try { await response.body?.cancel(); } catch {}
            markDownloadFailed("Sem espaço livre suficiente neste aparelho", "no-space");
            return;
          }
        }
        if (memoryDecision.heavy) {
          updateActiveDownload(id, { status: "starting", speed: "Aguardando vez (arquivo grande)…", progress: 0 });
          releaseHeavySlot = await heavyDownloadLimiter.acquire(abortController.signal, id);
          if (!isCurrent()) return;
        }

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
          // Perfil trocou (ex.: p/ criança) durante a transferência:
          // intenção cancelada antes de gravar, dono nunca errado.
          if ((meta.intentProfileId || meta.intentProfileKind) && !intentValidNow()) {
            markDownloadFailed("Download cancelado: o perfil trocou", "interrupted");
            return;
          }
          if (decideDownloadMemory(blob.size).tooLarge) {
            markDownloadFailed("Arquivo grande demais para baixar com segurança neste aparelho", "too-large");
            return;
          }
          // Reproduzibilidade provada no motor local antes de virar
          // "offline pronto": contêiner conhecido com codec que o
          // aparelho não decodifica vira incompatível honesto. Probe
          // inconclusivo (timeout) não quebra formato que toca.
          const probe = await probeDownloadPlayable(blob);
          if (!isCurrent()) return;
          if (!decideDownloadPlayability(probe).ok) {
            const existing = getDownloadHistory().find(h => h.id === id);
            if (existing?.hasOfflineBlob && existing.downloadState !== "incompatible") {
              // Re-download incompatível não derruba o offline válido.
              markDownloadFailed("Esta cópia não reproduz neste aparelho; mantida a anterior");
            } else {
              markDownloadFailed(
                "Este formato não reproduz neste aparelho — baixe outra fonte",
                "incompatible",
              );
            }
            return;
          }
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
          updateActiveDownload(id, { progress: 100, progressKnown: true, bytesReceived: blob.size, totalBytes: blob.size, status: "completed", speed: "Concluído" });
          setTimeout(() => {
            if (activeDownloads.get(id)?.status === "completed") removeActiveDownload(id);
          }, 4500);
          // VTT PT-BR junto (best-effort, nunca derruba o vídeo).
          void saveOfflineSubtitleFor(meta, id, generation, isCurrent);
        };

        const reader = response.body?.getReader();
        if (!reader) {
          // Fallback sem reader: response.blob() direto (sem progress).
          // Sem prazo total: corpo lento mas fluindo não cancela por
          // velocidade (decisão do dono 2026-12-16); sem reader não há
          // como distinguir stall de lentidão, então aguarda.
          const blob = await response.blob();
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
          activeDownloadBytes.set(id, receivedLength);
          const totalInMemory = [...activeDownloadBytes.values()].reduce((sum, n) => sum + n, 0);
          if (decideDownloadMemory(receivedLength).tooLarge || totalInMemory > 2560 * 1024 * 1024) {
            try { await reader.cancel(); } catch {}
            markDownloadFailed("Arquivo grande demais para baixar com segurança neste aparelho", "too-large");
            return;
          }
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
                progressKnown: contentLength > 0,
                bytesReceived: receivedLength,
                totalBytes: contentLength,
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
        // Stall/rede morta NÃO cancela de vez (decisão do dono
        // 2026-12-16, sem piso de velocidade): aguarda a rede melhorar
        // e retoma sozinho com backoff, sem apagar o registro. Abort
        // com a geração vigente = timeout de headers (cancelamento do
        // usuário bumpa a geração antes e cai no return acima; cancelar
        // durante a espera também bumpa e o timer não ressuscita).
        if (scheduleRetry(err)) return;
        console.warn(`[downloadService] Não foi possível salvar blob offline:`, err?.message || err);
        markDownloadFailed(
          isRetryableDownloadError(err) ? "Conexão travou — tente baixar novamente" : "Erro no download",
          isRetryableDownloadError(err) ? "interrupted" : undefined,
        );
      } finally {
        activeDownloadBytes.delete(id);
        if (releaseHeavySlot) releaseHeavySlot();
        if (releaseSlot) releaseSlot();
        if (activeDownloadControllers.get(id) === abortController) {
          activeDownloadControllers.delete(id);
        }
      }
    })();
    return true;
  }
  return false;
}


/** VTT válido p/ guardar junto: cabeçalho WEBVTT e teto de tamanho. */
export function isValidSubtitleVtt(text: string): boolean {
  return typeof text === "string" && text.length > 20 && text.length <= 1024 * 1024 &&
    text.replace(/^\uFEFF/, "").trimStart().startsWith("WEBVTT");
}

function markSubtitleOfflineReady(
  id: string,
  label: string,
  generation?: number,
  audio?: "dub" | "leg" | "unknown",
): void {
  try {
    if (generation !== undefined && downloadGenerations.get(id) !== generation) return;
    const history = getDownloadHistory();
    const idx = history.findIndex((h) => h.id === id);
    if (idx === -1) return;
    history[idx] = {
      ...history[idx],
      subtitleOffline: true,
      subtitleLabel: label,
      subtitleState: "ready",
      subtitleAudio: audio ?? history[idx].audio,
    };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
  } catch {}
}

function markSubtitleOfflineMissing(id: string, generation?: number): void {
  try {
    if (generation !== undefined && downloadGenerations.get(id) !== generation) return;
    const history = getDownloadHistory();
    const idx = history.findIndex((h) => h.id === id);
    if (idx === -1 || history[idx].subtitleOffline) return;
    history[idx] = { ...history[idx], subtitleState: "missing" };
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
  meta: {
    tmdbId: number; title: string; type: "movie" | "series";
    season?: number; episode?: number; audio?: "dub" | "leg" | "unknown";
  },
  id: string,
  generation: number,
  isCurrent: () => boolean,
): Promise<boolean> {
  // Falha vira estado visível "sem legenda offline" (retry só do VTT),
  // exceto cópia dublada (legenda não é necessária) e legenda antiga
  // válida do mesmo episódio/áudio, que continua valendo.
  const fail = (): boolean => {
    const existing = getDownloadHistory().find((h) => h.id === id);
    if (meta.audio !== "dub" && !existing?.subtitleOffline && isCurrent()) {
      markSubtitleOfflineMissing(id, generation);
    }
    return false;
  };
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
    if (!lookup.ok || !isCurrent()) return fail();
    const data = await lookup.json().catch(() => null);
    const rawUrl = typeof data?.url === "string" ? data.url : null;
    if (!rawUrl) return fail();
    const vttUrl = rawUrl.startsWith("/") ? `${apiBase}${rawUrl}` : rawUrl;
    const vttResponse = await fetch(vttUrl, { signal: timeoutSignal(15000) });
    if (!vttResponse.ok || !isCurrent()) return fail();
    const text = await vttResponse.text();
    if (!isValidSubtitleVtt(text) || !isCurrent()) return fail();
    const committed = await saveBlob(
      subtitleBlobIdFor(id),
      new Blob([text], { type: "text/vtt" }),
      `${meta.title}.pt-BR.vtt`,
      { generation, isCurrent },
    );
    if (committed && isCurrent()) {
      markSubtitleOfflineReady(id, "Legenda PT-BR", generation, meta.audio);
      return true;
    }
    return fail();
  } catch {
    // Sem legenda junto: vídeo offline continua válido.
    return fail();
  }
}

/** Retry só da legenda (VTT), sem re-baixar o vídeo. */
export async function retryOfflineSubtitle(id: string): Promise<boolean> {
  const item = getDownloadHistory().find((h) => h.id === id);
  if (!item?.hasOfflineBlob || item.downloadState === "incompatible") return false;
  const active = activeDownloads.get(id);
  if (active && (active.status === "queued" || active.status === "starting" || active.status === "downloading")) {
    return false;
  }
  const generation = bumpDownloadGeneration(id);
  return saveOfflineSubtitleFor(
    {
      tmdbId: item.tmdbId,
      title: item.title,
      type: item.type,
      season: item.season,
      episode: item.episode,
      audio: item.audio,
    },
    id,
    generation,
    () => downloadGenerations.get(id) === generation,
  );
}

/**
 * Retenção por geração de blob URLs: a anterior pode estar em uso
 * (mini/player irmão, troca de episódio em andamento) — revogar na
 * criação da próxima matava o playback. Mantém as últimas 3 gerações
 * e revoga só as mais velhas que isso.
 */
export const OFFLINE_BLOB_URL_RETENTION = 3;
const retainedOfflineBlobUrls: string[] = [];
const retainedOfflineSubtitleUrls: string[] = [];
function retainBlobUrl(queue: string[], url: string): void {
  queue.push(url);
  while (queue.length > OFFLINE_BLOB_URL_RETENTION) {
    const old = queue.shift();
    if (old && old !== url) { try { URL.revokeObjectURL(old); } catch {} }
  }
}
export function retainOfflineBlobUrl(url: string): void {
  retainBlobUrl(retainedOfflineBlobUrls, url);
}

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
    retainBlobUrl(retainedOfflineSubtitleUrls, url);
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

// URL blob de resolveOfflinePlaybackFor: retenção por geração (ver
// retainOfflineBlobUrl) — nunca revoga a que pode estar tocando.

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
  if (item?.downloadState === "incompatible") return null;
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
    retainOfflineBlobUrl(url);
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
