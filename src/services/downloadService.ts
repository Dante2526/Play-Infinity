import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory, Encoding } from "@capacitor/filesystem";
import { onAuthStateChanged } from "firebase/auth";
import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { findMovieByTmdbId, findEpisode, type EncontreiResult } from "./encontreiCatalog";
import { safeLocalStorage } from "../utils/safeStorage";
import { saveBlob, getBlob, deleteBlob, clearAllBlobs, getStorageEstimate, listBlobIds } from "./offlineStorage";
import { canPlayDownloadOffline, extractTmdbCertification, offlineEpisodeIndexForSeries, PROFILE_SWITCHED_EVENT, readActiveProfileId, readActiveProfileKind } from "./profileScope";
import { normalizeSubtitleAlternative, pickPreferredSubtitleAlternativeIndex, subtitleOffsetStorageKey, subtitleVersionSuffix, type SubtitleAlternative } from "../utils/subtitleSync";
import { mapSourceEpisodeToTmdb } from "../utils/tmdbSourceSeasonMapping";
import { CLIENT_LOOKUP_DEADLINE_MS } from "./playbackRecovery";
import { getDetails } from "./tmdb";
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
  /** Áudio provado da 1ª cópia (a que baixa primeiro). */
  audio?: "dub" | "leg" | "unknown";
  /** Áudio provado por URL candidata (rotação não lava o áudio). */
  downloadCandidateAudios?: Record<string, "dub" | "leg" | "unknown">;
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
  /** Tipo do perfil dono no download (sidecar offline/kids). */
  profileKind?: "adult" | "kids";
  /** Classificação indicativa provada ("L"/"12"/"16"...); ausente =
   *  desconhecida — no kids, desconhecida NÃO libera (regra fechada).
   *  Preenchida pelo caller ou buscada no TMDB na conclusão. */
  certification?: string | null;
  adult?: boolean;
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
  /** Legenda offline: pending = busca em andamento (app fechou nela,
   *  reconciliação vira missing + busca posterior); missing = tentou
   *  e não achou (retry só do VTT, sinalizado no card). */
  subtitleState?: "ready" | "missing" | "pending";
  /** Áudio p/ o qual a legenda salva vale (troca de áudio invalida). */
  subtitleAudio?: "dub" | "leg" | "unknown";
  /** Metadados REAIS da legenda guardada (item 29): versão/lang/fps/
   *  forced/partial/offset — offline aplica igual ao online. */
  subtitleLang?: string;
  subtitleFpsMilli?: number;
  subtitleForced?: boolean;
  subtitlePartial?: boolean;
  subtitleOffsetSec?: number;
}

const DOWNLOAD_HISTORY_STORAGE_KEY = "playinfinity_download_history";
const DOWNLOAD_EXCLUSIONS_STORAGE_KEY = "playinfinity_download_exclusions";
export const MAX_CONCURRENT_DOWNLOADS = 2;
/** Conexões Range por título (app nativo). Quatro vencem o teto por
 * conexão típico de CDN sem martelar a VPS; um teto global abaixo
 * impede 2 títulos de virarem 8 fluxos simultâneos. */
export const DOWNLOAD_PARALLEL_CONNECTIONS = 4;
export const DOWNLOAD_GLOBAL_CONNECTIONS = 6;
export const DOWNLOAD_SEGMENT_BYTES = 8 * 1024 * 1024;
export const DOWNLOAD_PARALLEL_MIN_BYTES = 32 * 1024 * 1024;
const DOWNLOAD_PROVIDER_SPEED_KEY = "playinfinity_download_provider_speed_v1";
/** Sem NENHUM byte por este prazo = rede morta (não velocidade baixa:
 *  chunk chegando, por lento que seja, nunca cancela — decisão do
 *  dono 2026-12-16: sem piso de velocidade, aguarda e retoma). */
export const DOWNLOAD_STALL_TIMEOUT_MS = 45_000;
/** Headers de um segmento passam por autorização + probe do pool +
 *  resolução de token + peek no servidor saturado: 30s estourava
 *  antes do 1º byte e virava "conexão interrompida" (AbortError)
 *  com rotação de fonte. Corpo segue com o stall acima. */
export const DOWNLOAD_HEADERS_TIMEOUT_MS = 60_000;
/** Falhas seguidas SEM progresso dentro de um segmento antes de
 *  subir pro plano externo. Progresso zera o contador: reset a
 *  cada ~1MiB num segmento de 8MiB não pode matar a transferência
 *  no 4º reset (simulação reseta 1x e passa; a CDN real reseta
 *  recorrente ao longo de dezenas de segmentos). */
export const DOWNLOAD_SEGMENT_MAX_STALLED_ATTEMPTS = 4;
export const DOWNLOAD_SEGMENT_MAX_ATTEMPTS = 24;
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
  return name === "DownloadStallError" || name === "AbortError" ||
    name === "DownloadNetworkError" || name === "TypeError" && Boolean((err as any)?.authorizationNetwork) ||
    name === "DownloadHttpError" && (status === 408 || status === 425 || status === 429 || status >= 500);
}

/** Rótulo da retomada só afirma o que a evidência prova: "rede lenta"
 *  apenas após stall sem bytes; queda/servidor têm nome próprio. */
export function downloadRetryLabel(err: unknown): string {
  const name = (err as any)?.name;
  const status = Number((err as any)?.status) || 0;
  if ((err as any)?.authorizationUnavailable) return "Plano não confirmado agora — aguardando para retomar…";
  if ((err as any)?.authorizationNetwork) return "Sem conexão para confirmar o plano — aguardando…";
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
  /** Renovação de ticket (401): contador próprio, teto 2. */
  ticketRenewal?: boolean;
  /** HTTP transitório com parcial: fica na cópia p/ reusar segmentos. */
  partialHttpRetry?: boolean;
}

export function planDownloadRetry(input: {
  err: unknown;
  attempt: number;
  currentUrl: string;
  candidateUrls?: string[];
  /** Bytes já recebidos NESTA tentativa: stall com progresso mantém a
   *  cópia (parcial reusável); stall/conexão morta no 0 pode ser a
   *  fonte, não a rede do aparelho. */
  bytesReceived?: number;
  /** Renovações de ticket já feitas neste download. */
  ticketRenewals?: number;
  /** Retries HTTP já feitos segurando o parcial nesta cópia. */
  partialHttpRetries?: number;
  /** Bytes REUSÁVEIS no parcial (chave casa c/ esta cópia). Sem
   *  parcial reusável, bytesReceived da UI não segura a rotação. */
  reusableBytes?: number;
}): DownloadRetryPlan | null {
  const attempt = Number.isFinite(input.attempt) ? Math.max(0, Math.floor(input.attempt)) : 0;
  // Ticket vencido na fila/transferência longa: 401 na sonda/segmento
  // re-autoriza 1x na mesma cópia (parcial reusável); 2º 401 é terminal
  // e o próximo authorize expõe PLUS_REQUIRED se for plano.
  if ((input.err as any)?.name === "DownloadHttpError" &&
      Number((input.err as any)?.status) === 401 &&
      (Number(input.ticketRenewals) || 0) < 2) {
    return {
      url: input.currentUrl,
      delayMs: 1000,
      label: "Autorização vencida — renovando e retomando…",
      rotated: false,
      ticketRenewal: true,
    };
  }
  if (!isRetryableDownloadError(input.err)) return null;
  const listed = [...new Set((input.candidateUrls || []).filter(Boolean))];
  const candidates = listed.includes(input.currentUrl) ? listed : [input.currentUrl, ...listed];
  const name = (input.err as any)?.name;
  const status = Number((input.err as any)?.status) || 0;
  const isHttp = name === "DownloadHttpError" && !(input.err as any)?.authorizationUnavailable;
  if (!isHttp) {
    if (attempt >= DOWNLOAD_STALL_MAX_RETRIES) return null;
    // Conexão interrompida (TypeError: reset/mismatch do corpo),
    // servidor mudo (AbortError do timeout de headers) e stall no
    // byte 0 NÃO provam rede do aparelho caída: a cópia pode nascer
    // morta (Dexter S02E08 preso em "conexão interrompida" repetindo
    // a MESMA fonte 20x sem nunca tentar StreamTape/Saimo). Primeira
    // volta pelas outras cópias em ~1s; esgotadas elas, aí sim espera
    // longa na última (decisão do dono: aguardar a rede voltar).
    // Falha de AUTORIZAÇÃO (ticket) é do endpoint comum a todas as
    // fontes: rotacionar não muda nada, espera na mesma.
    const authorizationNetwork = Boolean((input.err as any)?.authorizationNetwork || (input.err as any)?.authorizationUnavailable);
    const sourceSuspect = !authorizationNetwork &&
      (name === "DownloadNetworkError" || name === "AbortError" ||
        (name === "DownloadStallError" && !(Number(input.bytesReceived) > 0)));
    // Reset COM parcial reusável não é fonte morta: ela já entregou
    // bytes desta cópia. Rotacionar aqui jogava o parcial fora e o
    // ping-pong MixDrop↔StreamTape nunca completava episódio grande
    // (Harry Potter E2 preso em "conexão interrompida" pós-v1.5.150:
    // 1 reset entre os segmentos paralelos derrubava a transferência
    // inteira). Fica na cópia reusando segmentos por até 2 retries
    // sem progresso (mesmo contador do HTTP com parcial; progresso
    // novo zera no scheduleRetry); persistindo, aí rotaciona.
    const reusable = input.reusableBytes === undefined
      ? Number(input.bytesReceived)
      : Number(input.reusableBytes);
    if (sourceSuspect && reusable > 0 && (Number(input.partialHttpRetries) || 0) < 2) {
      return {
        url: input.currentUrl,
        delayMs: Math.min(30_000, 5_000 * 2 ** (Number(input.partialHttpRetries) || 0)),
        label: "Conexão interrompida — retomando de onde parou…",
        rotated: false,
        partialHttpRetry: true,
      };
    }
    // Holds segurando o parcial consomem `attempt` sem rotacionar:
    // desconta eles da volta de rotação, senão esgotar os holds
    // prendia na mesma cópia em backoff longo sem tentar a outra.
    const rotationAttempt = attempt - (Number(input.partialHttpRetries) || 0);
    if (sourceSuspect && candidates.length > 1 && rotationAttempt < candidates.length - 1) {
      const currentIndex = Math.max(0, candidates.indexOf(input.currentUrl));
      const nextUrl = candidates[(currentIndex + 1) % candidates.length];
      if (nextUrl && nextUrl !== input.currentUrl) {
        return {
          url: nextUrl,
          delayMs: 1000,
          label: name === "AbortError"
            ? "Servidor não respondeu — tentando outra fonte…"
            : name === "DownloadStallError"
              ? "Fonte não respondeu — tentando outra fonte…"
              : "Conexão interrompida — tentando outra fonte…",
          rotated: true,
        };
      }
    }
    return {
      url: input.currentUrl,
      // Volta de rotação já feita: o backoff não recomeça do 5s a
      // cada fonte morta; cresce com a tentativa total.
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
  // Parcial grande em RAM/segmentos: rotacionar joga fora centenas
  // de MB. HTTP transitório com bytes fica na MESMA cópia (resume
  // reusa segmentos) por até 2 retries; persistindo, aí rotaciona.
  const reusable = input.reusableBytes === undefined ? Number(input.bytesReceived) : Number(input.reusableBytes);
  if (reusable > 0 && (Number(input.partialHttpRetries) || 0) < 2) {
    return {
      url: input.currentUrl,
      delayMs: Math.min(30_000, 5_000 * 2 ** (Number(input.partialHttpRetries) || 0)),
      label: `Servidor respondeu ${status || "erro"} — retomando de onde parou…`,
      rotated: false,
      partialHttpRetry: true,
    };
  }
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

export type ActiveDownloadStatus = "queued" | "retrying" | "starting" | "downloading" | "external" | "completed" | "error";

/** Transferência/fila viva: navegar, fechar aviso ou clicar de novo
 *  nunca reinicia nem apaga este estado. */
export function isDownloadInFlight(status: ActiveDownloadStatus | undefined): boolean {
  return status === "queued" || status === "retrying" || status === "starting" || status === "downloading" || status === "external";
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

/**
 * Sidecar offline (downloads/playinfinity-offline-meta.json) que a
 * página local de emergência (public/offline.html) lê p/ escopo de
 * perfil sem acesso ao localStorage da origem remota. Formato fechado
 * com a onda A: {version:1, activeProfile:{id,kind}, downloads:{id:
 * {profileId,profileKind,certification,adult,complete,fileName,
 * subtitleFileName}}}. fileName = nome COMMITADO no disco
 * (<safeId>_<arquivo da geração>), resolvido pelo chamador via
 * getBlob; sem prova de arquivo, complete=false e sem fileName —
 * parcial novo nunca esconde o válido nem finge pronto.
 */
export interface OfflineSidecarEntry {
  profileId?: string;
  profileKind?: "adult" | "kids";
  certification?: string | null;
  adult?: boolean;
  complete: boolean;
  fileName?: string;
  subtitleFileName?: string;
}

export function buildOfflineSidecar(input: {
  history: DownloadHistoryItem[];
  activeProfile: { id: string; kind: "adult" | "kids" };
  committedFileNames?: Record<string, { fileName?: string; subtitleFileName?: string }>;
}): { version: 1; activeProfile: { id: string; kind: "adult" | "kids" }; downloads: Record<string, OfflineSidecarEntry> } {
  const downloads: Record<string, OfflineSidecarEntry> = {};
  for (const item of input.history) {
    const committed = input.committedFileNames?.[item.id];
    const complete = item.hasOfflineBlob === true &&
      item.downloadState !== "incompatible" &&
      Boolean(committed?.fileName);
    downloads[item.id] = {
      ...(item.profileId ? { profileId: item.profileId } : {}),
      ...(item.profileKind ? { profileKind: item.profileKind } : {}),
      ...(item.certification ? { certification: item.certification } : {}),
      ...(item.adult === true ? { adult: true } : {}),
      complete,
      ...(complete && committed?.fileName ? { fileName: committed.fileName } : {}),
      ...(item.subtitleOffline && committed?.subtitleFileName
        ? { subtitleFileName: committed.subtitleFileName }
        : {}),
    };
  }
  return { version: 1, activeProfile: input.activeProfile, downloads };
}

/** Nome no disco (Directory.Data/downloads) de um blob commitado. */
export function offlineDiskFileName(id: string, storedFileName: string): string {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const safeName = (storedFileName || `${safeId}.mp4`).replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${safeId}_${safeName}`;
}

/**
 * Indicador de download sem engasgo (item 40): progresso monotônico
 * (retry/rotação nunca faz a barra andar p/ trás dentro da mesma
 * tentativa), publicação coalescida (no máximo 1 update por janela,
 * com flush final garantido pelo chamador) e velocidade amostrada
 * numa janela maior que a da barra (ETA sem serrilhar).
 */
export const DOWNLOAD_PROGRESS_UI_MS = 250;
export const DOWNLOAD_SPEED_SAMPLE_MS = 1000;

export interface DownloadProgressState {
  maxReceived: number;
  lastUiAt: number;
  speedSampleAt: number;
  speedSampleBytes: number;
  smoothedSpeed: number;
}

export function createDownloadProgressState(nowMs: number): DownloadProgressState {
  return {
    maxReceived: 0,
    // Primeiro update publica já (não espera a janela).
    lastUiAt: nowMs - DOWNLOAD_PROGRESS_UI_MS,
    speedSampleAt: nowMs,
    speedSampleBytes: 0,
    smoothedSpeed: 0,
  };
}

export function nextDownloadProgress(
  state: DownloadProgressState,
  input: { receivedBytes: number; totalBytes: number; nowMs: number; force?: boolean },
): {
  state: DownloadProgressState;
  publish: boolean;
  progress: number;
  progressKnown: boolean;
  bytesReceived: number;
  speedBytesPerSec: number;
} {
  const received = Math.max(state.maxReceived, Math.max(0, Number(input.receivedBytes) || 0));
  const totalBytes = Math.max(0, Number(input.totalBytes) || 0);
  const next: DownloadProgressState = { ...state, maxReceived: received };
  // Velocidade: amostra só fecha com janela suficiente; entre
  // amostras o valor exibido fica (sem piscar 0 <-> pico).
  if (input.nowMs - state.speedSampleAt >= DOWNLOAD_SPEED_SAMPLE_MS) {
    const dtSec = (input.nowMs - state.speedSampleAt) / 1000;
    const sample = dtSec > 0 ? Math.max(0, received - state.speedSampleBytes) / dtSec : 0;
    next.smoothedSpeed = smoothDownloadSpeed(state.smoothedSpeed, sample);
    next.speedSampleAt = input.nowMs;
    next.speedSampleBytes = received;
  }
  const publish = Boolean(input.force) ||
    input.nowMs - state.lastUiAt >= DOWNLOAD_PROGRESS_UI_MS;
  if (publish) next.lastUiAt = input.nowMs;
  return {
    state: next,
    publish,
    progress: totalBytes > 0 ? Math.min(99, (received / totalBytes) * 100) : 0,
    progressKnown: totalBytes > 0,
    bytesReceived: received,
    speedBytesPerSec: next.smoothedSpeed,
  };
}

/**
 * Offset que o usuário já ajustou p/ esta versão da legenda (item 29):
 * procura nas chaves do player (legado sem servidor + por servidor)
 * com o sufixo da versão. Só devolve valor quando há consenso —
 * offsets divergentes por servidor não viram chute p/ o offline.
 */
export function pickOfflineSubtitleOffsetSec(
  entries: ReadonlyArray<readonly [string, string]>,
  baseKey: string,
): number | null {
  const values = new Set<number>();
  for (const [key, raw] of entries) {
    if (key !== baseKey && !key.startsWith(`${baseKey}_srv_`)) continue;
    if (key.endsWith("_scalemode")) continue;
    const value = Number(raw);
    if (Number.isFinite(value) && Math.abs(value) <= 120) values.add(value);
  }
  return values.size === 1 ? [...values][0] : null;
}

/**
 * Download pronto merece busca (posterior) de legenda? (item 33)
 * Sem legenda sinalizada, pendente de app fechado, ou só forced/
 * partial guardada (pode existir completa depois). Dublado sem
 * legenda não é falta — legenda ali é opcional.
 */
export function downloadNeedsSubtitleSearch(
  item: Pick<DownloadHistoryItem, "hasOfflineBlob" | "downloadState" | "subtitleOffline" | "subtitleState" | "subtitleForced" | "subtitlePartial" | "audio">,
): boolean {
  if (!item.hasOfflineBlob || item.downloadState === "incompatible") return false;
  if (item.subtitleOffline) return item.subtitleForced === true || item.subtitlePartial === true;
  if (item.audio === "dub" && item.subtitleState !== "missing") return false;
  return true;
}

/**
 * Varredura de órfãos (item 34): blob registrado sem item no
 * histórico e sem download ativo/tocando é órfão (remove/clear/app
 * morto no meio). Legenda órfã idem, pelo id base.
 */
export function orphanBlobIds(input: {
  blobIds: readonly string[];
  historyIds: ReadonlySet<string>;
  activeIds: ReadonlySet<string>;
  inUseId?: string | null;
}): string[] {
  return input.blobIds.filter((blobId) => {
    const baseId = blobId.endsWith(":subtitle")
      ? blobId.slice(0, -":subtitle".length)
      : blobId;
    if (input.historyIds.has(baseId)) return false;
    if (input.activeIds.has(baseId) || input.inUseId === baseId) return false;
    return true;
  });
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


export interface DownloadSegmentRange { index: number; start: number; end: number }

export function planDownloadSegments(
  totalBytes: number,
  segmentBytes: number = DOWNLOAD_SEGMENT_BYTES,
): DownloadSegmentRange[] {
  const total = Math.floor(Number(totalBytes) || 0);
  const size = Math.max(1, Math.floor(Number(segmentBytes) || DOWNLOAD_SEGMENT_BYTES));
  if (total <= 0) return [];
  const out: DownloadSegmentRange[] = [];
  for (let start = 0, index = 0; start < total; start += size, index++) {
    out.push({ index, start, end: Math.min(total - 1, start + size - 1) });
  }
  return out;
}

/** Paralelismo só onde ele paga: arquivo pequeno/rede economizando
 * dados não ganha conexões extras; desconhecido fica sequencial. */
export function decideDownloadConnections(
  totalBytes: number,
  opts?: { effectiveType?: string; saveData?: boolean },
): number {
  const total = Number(totalBytes) || 0;
  if (opts?.saveData || opts?.effectiveType === "slow-2g" || opts?.effectiveType === "2g") return 1;
  if (total < 16 * 1024 * 1024) return 1;
  if (opts?.effectiveType === "3g") return 2;
  if (total < DOWNLOAD_PARALLEL_MIN_BYTES) return 2;
  return DOWNLOAD_PARALLEL_CONNECTIONS;
}

export function parseDownloadContentRange(
  header: string | null | undefined,
): { start: number; end: number; total: number | null } | null {
  const match = String(header || "").trim().match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start ||
      (total !== null && (!Number.isSafeInteger(total) || end >= total))) return null;
  return { start, end, total };
}

/** Velocidade exibida sem serrilhar a cada chunk: EWMA da amostra. */
export function smoothDownloadSpeed(previous: number, sample: number): number {
  const prev = Number(previous) || 0;
  const next = Number(sample) || 0;
  if (next <= 0) return prev;
  if (prev <= 0) return next;
  return prev * 0.65 + next * 0.35;
}

export function formatDownloadSpeedEta(
  receivedBytes: number,
  totalBytes: number,
  speedBytesPerSec: number,
): string {
  const speed = Number(speedBytesPerSec) || 0;
  const speedStr = speed >= 1024 * 1024
    ? `${(speed / 1024 / 1024).toFixed(1)} MB/s`
    : `${Math.max(0, Math.round(speed / 1024))} KB/s`;
  if (totalBytes > 0 && speed > 0) {
    const etaSec = Math.max(0, totalBytes - receivedBytes) / speed;
    const eta = etaSec < 60
      ? `~${Math.ceil(etaSec)}s restantes`
      : `~${(etaSec / 60).toFixed(1)}min restantes`;
    return `${speedStr} • ${eta}`;
  }
  return `${speedStr} • ${(Math.max(0, receivedBytes) / 1024 / 1024).toFixed(1)}MB`;
}

export type DownloadProvider = "mixdrop" | "streamtape" | "saimo";
export type DownloadProviderSpeeds = Partial<Record<DownloadProvider, number>>;

export function downloadProviderFromUrl(url: string): DownloadProvider {
  try {
    const target = new URL(url, "https://play-infinity.stream").searchParams.get("url") || "";
    if (target.startsWith("streamtape:")) return "streamtape";
    if (target.startsWith("saimo:")) return "saimo";
  } catch {}
  return "mixdrop";
}

/** Amostra só vira reputação se mediu transferência de verdade. */
export function updateDownloadProviderSpeed(
  previous: number | undefined,
  sampleBytes: number,
  elapsedMs: number,
): number | undefined {
  if (sampleBytes < 8 * 1024 * 1024 || elapsedMs < 2000) return previous;
  const sample = sampleBytes / (elapsedMs / 1000);
  if (!Number.isFinite(sample) || sample <= 0) return previous;
  const capped = Math.min(sample, 200 * 1024 * 1024);
  return previous && previous > 0 ? previous * 0.65 + capped * 0.35 : capped;
}

export function readDownloadProviderSpeeds(): DownloadProviderSpeeds {
  try {
    const parsed = JSON.parse(safeLocalStorage.getItem(DOWNLOAD_PROVIDER_SPEED_KEY) || "{}");
    const out: DownloadProviderSpeeds = {};
    for (const provider of ["mixdrop", "streamtape", "saimo"] as const) {
      const value = Number(parsed?.[provider]);
      if (Number.isFinite(value) && value > 0) out[provider] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function recordDownloadProviderSpeed(
  provider: DownloadProvider,
  sampleBytes: number,
  elapsedMs: number,
): void {
  try {
    const speeds = readDownloadProviderSpeeds();
    const next = updateDownloadProviderSpeed(speeds[provider], sampleBytes, elapsedMs);
    if (!next || next === speeds[provider]) return;
    speeds[provider] = next;
    safeLocalStorage.setItem(DOWNLOAD_PROVIDER_SPEED_KEY, JSON.stringify(speeds));
  } catch {}
}

export interface PartialDownloadSegment {
  chunks: Uint8Array[];
  bytes: number;
  complete: boolean;
}

/**
 * Identidade da CÓPIA p/ o parcial em RAM — nunca a URL de fetch:
 * cada tentativa pede ticket novo a authorizeDownloadUrl e a URL
 * resolvida muda (ticket efêmero), então chavear por ela descartava
 * todos os segmentos já baixados no retry. A fonte canônica é o
 * alvo cru (`url=` de /api/download: fileId MixDrop, streamtape:<id>
 * ou saimo:...:<áudio>); ticket/filename/origem não identificam
 * cópia. Áudio conhecido entra na chave (mesmo alvo relabelado
 * dublado↔legendado não reusa parcial da outra cópia); "unknown"/
 * ausente é curinga no casamento (caller sem áudio, Detalhes,
 * retoma o parcial de caller com áudio, Downloads, e vice-versa —
 * a fonte já amarra os bytes), sem lavar a chave: ver matcher.
 */
export function downloadPartialCacheKey(url: string, audio?: string | null): string {
  const audioKey = audio && audio !== "unknown" ? `|audio:${audio}` : "";
  try {
    const parsed = new URL(url, "https://play-infinity.stream");
    if (parsed.pathname.endsWith("/api/download")) {
      const raw = parsed.searchParams.get("url") || "";
      if (raw) return `download-source:${raw}${audioKey}`;
    }
    for (const param of ["ticket", "token", "sig", "signature", "exp", "expires", "expiresAt", "nonce", "filename"]) {
      parsed.searchParams.delete(param);
    }
    parsed.searchParams.sort();
    const query = parsed.searchParams.toString();
    return `download-url:${parsed.origin}${parsed.pathname}${query ? `?${query}` : ""}${audioKey}`;
  } catch {
    return `download-url:${url}${audioKey}`;
  }
}

/**
 * Casamento de chaves do parcial: fonte tem que ser a mesma; áudio
 * só veta quando os DOIS lados conhecem e divergem (dub≠leg).
 * Um lado sem áudio casa com qualquer um — mas quem chama preserva/
 * adota a chave conhecida, senão dub→unknown→leg lavaria o parcial
 * dublado p/ uma cópia legendada reusar.
 */
export function downloadPartialCacheKeysMatch(cachedKey: string, nextKey: string): boolean {
  const [cachedSource, cachedAudio] = cachedKey.split("|audio:");
  const [nextSource, nextAudio] = nextKey.split("|audio:");
  if (cachedSource !== nextSource) return false;
  return !cachedAudio || !nextAudio || cachedAudio === nextAudio;
}

/** Parcial em RAM p/ retomada da MESMA cópia após stall/retry. Não é
 * persistido: fechar o app perde (arquivo incremental nativo segue
 * deferido estrutural), mas retry na sessão não recomeça do zero. */
export interface PartialDownloadCache {
  /** downloadPartialCacheKey(fonte canônica, áudio) — sem ticket. */
  cacheKey: string;
  totalBytes: number;
  segmentBytes: number;
  segments: Map<number, PartialDownloadSegment>;
  updatedAt: number;
}

const partialDownloadCaches = new Map<string, PartialDownloadCache>();
const downloadConnectionLimiter = createDownloadLimiter(DOWNLOAD_GLOBAL_CONNECTIONS);
const PARTIAL_DOWNLOAD_TTL_MS = 30 * 60 * 1000;

export function getPartialDownloadCache(id: string): PartialDownloadCache | null {
  const cache = partialDownloadCaches.get(id) || null;
  if (cache && Date.now() - cache.updatedAt > PARTIAL_DOWNLOAD_TTL_MS) {
    partialDownloadCaches.delete(id);
    return null;
  }
  return cache;
}

export function clearPartialDownloadCache(id: string): void {
  partialDownloadCaches.delete(id);
}

function rememberPartialDownloadCache(id: string, cache: PartialDownloadCache): void {
  cache.updatedAt = Date.now();
  partialDownloadCaches.set(id, cache);
  // Até MAX_CONCURRENT_DOWNLOADS parciais: com 2 downloads vivos, o
  // 2º apagava o parcial do 1º e qualquer reset fazia o 1º
  // recomeçar do zero. Acima do teto, sai o mais antigo (RAM).
  while (partialDownloadCaches.size > MAX_CONCURRENT_DOWNLOADS) {
    let oldestKey: string | null = null;
    let oldestAt = Infinity;
    for (const [key, entry] of partialDownloadCaches) {
      if (key !== id && entry.updatedAt < oldestAt) {
        oldestAt = entry.updatedAt;
        oldestKey = key;
      }
    }
    if (!oldestKey) break;
    partialDownloadCaches.delete(oldestKey);
  }
}

export interface DownloadTransferResult {
  chunks: Uint8Array[];
  totalBytes: number;
  contentType: string | null;
  head: Uint8Array | null;
  newBytes: number;
  elapsedMs: number;
  connections: number;
  rangeSupported: boolean;
  reusedBytes: number;
  /** Áudio que o servidor declarou servir (Saimo leg fallback). */
  servedAudio?: "dub" | "leg" | "unknown";
}

function headFromChunks(chunks: Uint8Array[]): Uint8Array | null {
  let head: Uint8Array | null = null;
  for (const chunk of chunks) {
    if (head && head.length >= 16) break;
    const merged = new Uint8Array(Math.min(16, (head?.length || 0) + chunk.length));
    if (head) merged.set(head, 0);
    merged.set(chunk.slice(0, merged.length - (head?.length || 0)), head?.length || 0);
    head = merged;
  }
  return head;
}

function downloadHttpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), {
    name: "DownloadHttpError",
    status,
  });
}

function linkedAbortController(parent: AbortSignal): {
  controller: AbortController;
  dispose: () => void;
} {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (parent.aborted) controller.abort();
  else parent.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    dispose: () => parent.removeEventListener("abort", onAbort),
  };
}


/**
 * Mesmo Range via XMLHttpRequest: pilha de rede distinta do fetch
 * no WebView Android. Segmento de 8 MiB em arraybuffer é aceitável
 * como reserva (só roda quando o fetch já morreu em rede).
 */
export function fetchDownloadRangeViaXhr(input: {
  url: string;
  signal: AbortSignal;
  range?: string;
  timeoutMs?: number;
}): Promise<Response | null> {
  if (typeof XMLHttpRequest === "undefined" || input.signal.aborted) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    const done = (value: Response | null) => resolve(value);
    xhr.open("GET", input.url, true);
    xhr.responseType = "arraybuffer";
    xhr.timeout = Math.max(input.timeoutMs ?? DOWNLOAD_HEADERS_TIMEOUT_MS, 60_000);
    if (input.range) xhr.setRequestHeader("Range", input.range);
    const onAbort = () => { try { xhr.abort(); } catch {} done(null); };
    input.signal.addEventListener("abort", onAbort, { once: true });
    // Fonte ignorando Range responde 200 com o MP4 inteiro:
    // arraybuffer acumularia tudo na RAM do WebView (OOM). Nos
    // headers, 200 acima do teto de segmento aborta e devolve
    // null (caminho fetch/erro de rede decide), nunca bufferiza.
    xhr.onreadystatechange = () => {
      if (xhr.readyState !== 2) return; // HEADERS_RECEIVED
      const declared = parseInt(xhr.getResponseHeader("Content-Length") || "0", 10) || 0;
      if (xhr.status === 200 && declared > DOWNLOAD_SEGMENT_BYTES + 1024 * 1024) {
        input.signal.removeEventListener("abort", onAbort);
        try { xhr.abort(); } catch {}
        done(null);
      }
    };
    xhr.onload = () => {
      input.signal.removeEventListener("abort", onAbort);
      try {
        const headers = new Headers();
        for (const line of String(xhr.getAllResponseHeaders() || "").split(/\r?\n/)) {
          const idx = line.indexOf(":");
          if (idx > 0) headers.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
        }
        // status 0 = falha de transporte/CORS/abort: null mantém o
        // erro como rede retomável (retries curtos da sonda), não
        // 502 sintético condenando a cópia.
        if (!xhr.status) { done(null); return; }
        done(new Response(xhr.response || new ArrayBuffer(0), {
          status: xhr.status, headers,
        }));
      } catch { done(null); }
    };
    xhr.onerror = () => { input.signal.removeEventListener("abort", onAbort); done(null); };
    xhr.ontimeout = () => { input.signal.removeEventListener("abort", onAbort); done(null); };
    try { xhr.send(); } catch { input.signal.removeEventListener("abort", onAbort); done(null); }
  });
}

async function fetchDownloadRange(input: {
  fetchFn: typeof fetch;
  url: string;
  signal: AbortSignal;
  range?: string;
  timeoutMs?: number;
  prepareState?: string;
}): Promise<Response> {
  const linked = linkedAbortController(input.signal);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; linked.controller.abort(); }, input.timeoutMs ?? DOWNLOAD_HEADERS_TIMEOUT_MS);
  try {
    return await input.fetchFn(input.url, {
      signal: linked.controller.signal,
      // Sonda/segmentos reusam a mesma URL com Range diferente:
      // cache HTTP de WebView antigo não pode servir fatia errada.
      cache: "no-store",
      headers: input.range ? { Range: input.range } : undefined,
    });
  } catch (err) {
    // Só rejeição de fetch/read é "conexão interrompida" retomável;
    // TypeError de programação em outro estágio não entra aqui.
    if ((err as any)?.name === "AbortError" && !timedOut) throw err;
    // Transporte de reserva (Frisco King S23 2026-12-29): fetch do
    // WebView morria em rede na sonda com cópias provadas vivas e
    // preparo pronto no servidor — mesmo pedido via XHR (pilha de
    // rede distinta no WebView) antes de condenar a cópia. Só em
    // erro de rede/timeout de headers; HTTP nunca passa por aqui.
    const viaXhr = await fetchDownloadRangeViaXhr(input).catch(() => null);
    if (viaXhr) return viaXhr;
    throw Object.assign(new Error("download network"), {
      name: "DownloadNetworkError",
      cause: err,
      prepareState: input.prepareState ?? "none",
    });
  } finally {
    clearTimeout(timer);
    linked.dispose();
  }
}

async function readDownloadBody(input: {
  response: Response;
  signal: AbortSignal;
  expectedBytes: number | null;
  onChunk: (chunk: Uint8Array) => void;
}): Promise<number> {
  const reader = input.response.body?.getReader();
  if (!reader) {
    const blob = await input.response.blob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (input.expectedBytes !== null && bytes.length !== input.expectedBytes) {
      throw Object.assign(new Error("download truncated"), { name: "DownloadStallError" });
    }
    if (bytes.length) input.onChunk(bytes);
    return bytes.length;
  }
  let received = 0;
  while (true) {
    if (input.signal.aborted) {
      try { await reader.cancel(); } catch {}
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }
    let chunk: { done: boolean; value?: Uint8Array };
    try {
      chunk = await readChunkWithStallTimeout(reader, DOWNLOAD_STALL_TIMEOUT_MS);
    } catch (err) {
      if ((err as any)?.name === "DownloadStallError" || (err as any)?.name === "AbortError") throw err;
      throw Object.assign(new Error("download network"), {
        name: "DownloadNetworkError",
        cause: err,
      });
    }
    const { done, value } = chunk;
    if (done) break;
    if (!value?.length) continue;
    if (input.expectedBytes !== null && received + value.length > input.expectedBytes) {
      try { await reader.cancel(); } catch {}
      throw downloadHttpError(502);
    }
    received += value.length;
    input.onChunk(value);
  }
  if (input.expectedBytes !== null && received !== input.expectedBytes) {
    throw Object.assign(new Error("download truncated"), { name: "DownloadStallError" });
  }
  return received;
}

/**
 * Fase de preparo (2026-12-29): pede ao servidor aquecer a cópia
 * (pool/token/peek) em background e faz polling curto do estado;
 * só então a sonda de bytes abre, com caches quentes. Qualquer
 * falha/expiração do preparo = segue direto pro caminho atual
 * (fallback honesto, nunca pior que sem preparo). Teto total 60s
 * de polling; abort do usuário interrompe na hora.
 */
export async function prepareDownloadCopy(input: {
  fetchFn: typeof fetch;
  url: string;
  signal: AbortSignal;
}): Promise<"ready" | "failed" | "skipped"> {
  let prepareUrl: string;
  let downloadUrl: string;
  try {
    const parsed = new URL(input.url, window.location.origin);
    if (!parsed.pathname.endsWith("/api/download")) return "skipped";
    prepareUrl = `${parsed.origin}/api/download-prepare`;
    downloadUrl = `${parsed.pathname}${parsed.search}`;
  } catch { return "skipped"; }
  try {
    const resp = await input.fetchFn(prepareUrl, {
      method: "POST",
      signal: input.signal,
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ downloadUrl }),
    });
    if (!resp.ok) return "failed";
    const data = await resp.json().catch(() => null);
    const prepareId = String(data?.prepareId || "");
    if (!prepareId) return "failed";
    if (data?.state === "ready") return "ready";
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (input.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      const poll = await input.fetchFn(`${prepareUrl}/${encodeURIComponent(prepareId)}`, {
        signal: input.signal, cache: "no-store",
      }).catch(() => null);
      if (!poll) continue;
      if (poll.status === 404) return "failed";
      if (!poll.ok) continue;
      const state = await poll.json().catch(() => null);
      if (state?.state === "ready") return "ready";
      if (state?.state === "failed") return "failed";
    }
    return "failed";
  } catch (err) {
    if ((err as any)?.name === "AbortError" && input.signal.aborted) throw err;
    return "failed";
  }
}

/**
 * Transferência nativa: sonda Range de 1 byte; se a fonte prova 206 +
 * total, baixa segmentos de 8 MiB em fila dinâmica (conexão lenta não
 * segura 1/4 do filme) e cada segmento retoma do byte onde parou.
 * Sem Range, consome a resposta 200 da sonda — nenhum byte é pedido
 * duas vezes à toa. `beforeBody` roda após os headers (espaço/RAM/
 * fila pesada) e pode vetar antes de gastar a transferência.
 */
export async function fetchDownloadBody(input: {
  id: string;
  /** URL de fetch desta tentativa (com ticket efêmero). */
  url: string;
  /** URL canônica da fonte, SEM ticket: identidade do parcial entre
   *  retries. Ausente, deriva da própria url removendo o ticket. */
  cacheKeyUrl?: string;
  /** Áudio da cópia: entra na chave do parcial (ver helper). */
  audio?: "dub" | "leg" | "unknown";
  signal: AbortSignal;
  fetchFn?: typeof fetch;
  effectiveType?: string;
  saveData?: boolean;
  beforeBody?: (info: { totalBytes: number; contentType: string | null; servedAudio?: "dub" | "leg" | "unknown" }) => Promise<boolean | string>;
  onProgress?: (receivedBytes: number, totalBytes: number) => void;
}): Promise<DownloadTransferResult | null> {
  const fetchFn = input.fetchFn || fetch;
  const startedAt = Date.now();
  let newBytes = 0;
  // Sonda resetada 1x não condena a cópia: deploy/restart da VPS e
  // reset transitório no byte 0 viravam rotação imediata e, com as
  // duas cópias resetando uma vez cada, espera longa em "conexão
  // interrompida" sem nunca baixar. Um retry curto da sonda (só
  // reset de rede; servidor mudo de 30s e HTTP sobem direto).
  // Preparo em background no servidor antes da sonda (fallback
  // silencioso pro caminho direto se falhar/expirar).
  const prepareState = await prepareDownloadCopy({ fetchFn, url: input.url, signal: input.signal });
  let probe: Response;
  // Reset intermitente no caminho aparelho->nginx (Frisco King
  // 2026-12-29: cópias provadas vivas por fora, sonda resetando no
  // S23) não condena a cópia na 2ª queda: até 3 sondas curtas antes
  // de rotacionar/esperar longa. HTTP e servidor mudo sobem direto.
  for (let probeAttempt = 0; ; probeAttempt++) {
    try {
      probe = await fetchDownloadRange({
        fetchFn,
        url: input.url,
        signal: input.signal,
        range: "bytes=0-0",
        timeoutMs: 25000,
        prepareState,
      });
      break;
    } catch (err) {
      if ((err as any)?.name !== "DownloadNetworkError" ||
          input.signal.aborted || probeAttempt >= 2) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (probeAttempt + 1)));
      if (input.signal.aborted) throw err;
    }
  }
  if (!probe.ok && probe.status !== 206) {
    try { await probe.body?.cancel(); } catch {}
    throw downloadHttpError(probe.status);
  }
  const contentType = probe.headers.get("Content-Type");
  const servedAudioHeader = probe.headers.get("X-PlayInfinity-Saimo-Audio");
  const servedAudio = servedAudioHeader === "leg" ? "leg" as const
    : servedAudioHeader === "dub" ? "dub" as const : undefined;
  const encoded = Boolean(probe.headers.get("Content-Encoding"));
  let fetchUrl = input.url;
  const runBeforeBody = async (info: { totalBytes: number; contentType: string | null; servedAudio?: "dub" | "leg" | "unknown" }) => {
    if (!input.beforeBody) return true;
    const verdict = await input.beforeBody(info);
    if (typeof verdict === "string" && verdict) fetchUrl = verdict;
    return Boolean(verdict);
  };

  if (probe.status !== 206) {
    const totalBytes = encoded ? 0 : parseInt(probe.headers.get("Content-Length") || "0", 10) || 0;
    if (!(await runBeforeBody({ totalBytes, contentType, servedAudio }))) {
      try { await probe.body?.cancel(); } catch {}
      return null;
    }
    const chunks: Uint8Array[] = [];
    let received = 0;
    await readDownloadBody({
      response: probe,
      signal: input.signal,
      expectedBytes: totalBytes > 0 ? totalBytes : null,
      onChunk: (chunk) => {
        chunks.push(chunk);
        received += chunk.length;
        newBytes += chunk.length;
        input.onProgress?.(received, totalBytes);
      },
    });
    return {
      chunks,
      totalBytes: totalBytes || received,
      contentType,
      head: headFromChunks(chunks),
      newBytes,
      elapsedMs: Date.now() - startedAt,
      connections: 1,
      rangeSupported: false,
      reusedBytes: 0,
      servedAudio,
    };
  }

  const probeRange = parseDownloadContentRange(probe.headers.get("Content-Range"));
  try { await probe.body?.cancel(); } catch {}
  if (!probeRange || probeRange.start !== 0 || encoded) throw downloadHttpError(502);

  // 206 sem total: segmentos sequenciais até vir curto/416. Paralelo
  // sem saber onde o arquivo termina montaria buraco, não velocidade.
  if (probeRange.total === null) {
    if (!(await runBeforeBody({ totalBytes: 0, contentType, servedAudio }))) return null;
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (let start = 0; ; start += DOWNLOAD_SEGMENT_BYTES) {
      const end = start + DOWNLOAD_SEGMENT_BYTES - 1;
      const response = await fetchDownloadRange({
        fetchFn, url: fetchUrl, signal: input.signal, range: `bytes=${start}-${end}`, prepareState,
      });
      if (response.status === 416 && start > 0) break;
      if (response.status !== 206) {
        try { await response.body?.cancel(); } catch {}
        throw downloadHttpError(response.status || 502);
      }
      const range = parseDownloadContentRange(response.headers.get("Content-Range"));
      if (!range || range.start !== start || range.end > end) {
        try { await response.body?.cancel(); } catch {}
        throw downloadHttpError(502);
      }
      const span = range.end - range.start + 1;
      await readDownloadBody({
        response,
        signal: input.signal,
        expectedBytes: span,
        onChunk: (chunk) => {
          chunks.push(chunk);
          received += chunk.length;
          newBytes += chunk.length;
          input.onProgress?.(received, 0);
        },
      });
      if (span < DOWNLOAD_SEGMENT_BYTES) break;
    }
    return {
      chunks,
      totalBytes: received,
      contentType,
      head: headFromChunks(chunks),
      newBytes,
      elapsedMs: Date.now() - startedAt,
      connections: 1,
      rangeSupported: true,
      reusedBytes: 0,
      servedAudio,
    };
  }

  const totalBytes = probeRange.total;
  if (!(await runBeforeBody({ totalBytes, contentType, servedAudio }))) return null;
  const segments = planDownloadSegments(totalBytes);
  // Parcial só reusa com MESMA fonte+áudio (chave canônica, sem o
  // ticket que muda a cada retry), mesmo tamanho total e mesmo
  // tamanho de segmento — qualquer divergência é outra cópia e os
  // segmentos antigos são descartados, nunca misturados.
  const cacheKey = downloadPartialCacheKey(input.cacheKeyUrl || input.url, input.audio);
  let cache = getPartialDownloadCache(input.id);
  if (!cache || !downloadPartialCacheKeysMatch(cache.cacheKey, cacheKey) ||
      cache.totalBytes !== totalBytes ||
      cache.segmentBytes !== DOWNLOAD_SEGMENT_BYTES) {
    cache = {
      cacheKey,
      totalBytes,
      segmentBytes: DOWNLOAD_SEGMENT_BYTES,
      segments: new Map(),
      updatedAt: Date.now(),
    };
  } else if (!cache.cacheKey.includes("|audio:") && cacheKey.includes("|audio:")) {
    // Parcial nasceu sem áudio e agora a cópia foi identificada:
    // adota o áudio p/ um retry da outra cópia não reusar via curinga.
    cache.cacheKey = cacheKey;
  }
  rememberPartialDownloadCache(input.id, cache);
  const reusedBytes = [...cache.segments.values()].reduce((sum, s) => sum + s.bytes, 0);
  // Contador incremental: somar todos os segmentos a cada chunk de 4
  // conexões era O(segmentos) por chunk na thread da UI (engasgo do
  // indicador em filme grande).
  let receivedTotal = reusedBytes;
  input.onProgress?.(receivedTotal, totalBytes);

  const connections = Math.min(
    decideDownloadConnections(totalBytes, {
      effectiveType: input.effectiveType,
      saveData: input.saveData,
    }),
    segments.length,
  );
  let nextSegment = 0;
  let failure: unknown = null;
  const failureController = new AbortController();
  const onParentAbort = () => failureController.abort();
  if (input.signal.aborted) failureController.abort();
  else input.signal.addEventListener("abort", onParentAbort, { once: true });

  const downloadSegment = async (segment: DownloadSegmentRange): Promise<void> => {
    const span = segment.end - segment.start + 1;
    let state = cache!.segments.get(segment.index);
    if (!state) {
      state = { chunks: [], bytes: 0, complete: false };
      cache!.segments.set(segment.index, state);
    }
    if (state.complete && state.bytes === span) return;
    if (state.bytes > span) {
      receivedTotal -= state.bytes;
      state.chunks = [];
      state.bytes = 0;
      state.complete = false;
    }
    let lastError: unknown = null;
    let stalledAttempts = 0;
    for (let attempt = 0; attempt < DOWNLOAD_SEGMENT_MAX_ATTEMPTS && state.bytes < span; attempt++) {
      const bytesAtAttemptStart = state.bytes;
      if (failureController.signal.aborted) throw lastError || Object.assign(new Error("aborted"), { name: "AbortError" });
      let release: (() => void) | null = null;
      try {
        release = await downloadConnectionLimiter.acquire(failureController.signal);
        const start = segment.start + state.bytes;
        const response = await fetchDownloadRange({
          fetchFn,
          url: fetchUrl,
          signal: failureController.signal,
          range: `bytes=${start}-${segment.end}`,
          prepareState,
        });
        if (response.status !== 206) {
          try { await response.body?.cancel(); } catch {}
          throw downloadHttpError(response.status || 502);
        }
        const range = parseDownloadContentRange(response.headers.get("Content-Range"));
        const declared = parseInt(response.headers.get("Content-Length") || "0", 10) || 0;
        if (!range || range.start !== start || range.end !== segment.end ||
            range.total !== totalBytes || response.headers.get("Content-Encoding") ||
            (declared > 0 && declared !== segment.end - start + 1)) {
          try { await response.body?.cancel(); } catch {}
          throw downloadHttpError(502);
        }
        await readDownloadBody({
          response,
          signal: failureController.signal,
          expectedBytes: segment.end - start + 1,
          onChunk: (chunk) => {
            state!.chunks.push(chunk);
            state!.bytes += chunk.length;
            newBytes += chunk.length;
            receivedTotal += chunk.length;
            cache!.updatedAt = Date.now();
            input.onProgress?.(receivedTotal, totalBytes);
          },
        });
      } catch (err) {
        lastError = err;
        // Reset de UM segmento não prova fonte morta: com 4 conexões
        // paralelas pela VPS, um reset transitório é comum e matar a
        // transferência inteira (abortando os irmãos e rotacionando,
        // perdendo o parcial) fazia episódio grande nunca completar
        // — Harry Potter E2 em "conexão interrompida" pós-v1.5.150.
        // O segmento retoma do byte onde parou aqui dentro (teto de
        // 4 tentativas do loop); fonte que reseta sempre esgota o
        // teto e aí o plano externo rotaciona. Servidor MUDO
        // (AbortError = 30s sem headers) sem nenhum byte novo nesta
        // transferência continua suspeita da fonte: sobe já p/
        // rotacionar sem pagar 4 timeouts. 401 sobe p/ renovar ticket.
        const sourceSuspect =
          ((err as any)?.name === "AbortError" && newBytes === 0) ||
          ((err as any)?.name === "DownloadHttpError" && (err as any)?.status === 401);
        // Progresso nesta tentativa zera o contador de falhas: só
        // falha repetida SEM byte novo condena o segmento.
        stalledAttempts = state!.bytes > bytesAtAttemptStart ? 0 : stalledAttempts + 1;
        if (input.signal.aborted || failureController.signal.aborted ||
            sourceSuspect || !isRetryableDownloadError(err) ||
            stalledAttempts >= DOWNLOAD_SEGMENT_MAX_STALLED_ATTEMPTS) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 500 * 2 ** stalledAttempts)));
      } finally {
        release?.();
      }
    }
    if (state.bytes !== span) throw lastError || Object.assign(new Error("download truncated"), { name: "DownloadStallError" });
    state.complete = true;
    cache!.updatedAt = Date.now();
  };

  const worker = async (): Promise<void> => {
    while (!failure) {
      const segment = segments[nextSegment++];
      if (!segment) return;
      try {
        await downloadSegment(segment);
      } catch (err) {
        if (!failure) {
          failure = err;
          failureController.abort();
        }
        return;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: connections }, () => worker()));
  } finally {
    input.signal.removeEventListener("abort", onParentAbort);
  }
  if (failure) throw failure;
  const chunks = segments.flatMap((segment) => cache!.segments.get(segment.index)?.chunks || []);
  return {
    chunks,
    totalBytes,
    contentType,
    head: headFromChunks(chunks),
    newBytes,
    elapsedMs: Date.now() - startedAt,
    connections,
    rangeSupported: true,
    reusedBytes,
    servedAudio,
  };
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
      // Classificação/dono provados não somem num re-download que
      // não os traz (sidecar/kids dependem deles).
      certification: item.certification ?? previous?.certification,
      adult: item.adult ?? previous?.adult,
      profileKind: item.profileKind ?? previous?.profileKind,
      // Legenda antiga só vale p/ o mesmo episódio (id) e mesmo áudio:
      // re-download dublado não herda VTT do legendado (e vice-versa).
      subtitleOffline: item.subtitleOffline ?? (preserveSubtitle ? previous?.subtitleOffline : undefined),
      subtitleLabel: item.subtitleLabel ?? (preserveSubtitle ? previous?.subtitleLabel : undefined),
      subtitleState: item.subtitleState ?? (preserveSubtitle ? (previous?.subtitleState ?? "ready") : undefined),
      subtitleAudio: item.subtitleAudio ?? (preserveSubtitle ? (previous?.subtitleAudio ?? previous?.audio) : undefined),
      subtitleLang: item.subtitleLang ?? (preserveSubtitle ? previous?.subtitleLang : undefined),
      subtitleFpsMilli: item.subtitleFpsMilli ?? (preserveSubtitle ? previous?.subtitleFpsMilli : undefined),
      subtitleForced: item.subtitleForced ?? (preserveSubtitle ? previous?.subtitleForced : undefined),
      subtitlePartial: item.subtitlePartial ?? (preserveSubtitle ? previous?.subtitlePartial : undefined),
      subtitleOffsetSec: item.subtitleOffsetSec ?? (preserveSubtitle ? previous?.subtitleOffsetSec : undefined),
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
    clearPartialDownloadCache(id);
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
    partialDownloadCaches.clear();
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

export const OFFLINE_SIDECAR_FILE_NAME = "playinfinity-offline-meta.json";

let sidecarSyncInFlight: Promise<void> | null = null;
let sidecarSyncDirty = false;
const certificationFetchAttempted = new Set<string>();

/**
 * Classificação provada p/ o sidecar/kids: caller pode trazer; sem
 * ela, busca no TMDB (1x por título/sessão, best-effort — falha de
 * rede não grava ausência, só não libera no kids até provar).
 */
async function ensureDownloadCertification(item: DownloadHistoryItem): Promise<void> {
  if (item.certification || certificationFetchAttempted.has(item.id)) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  certificationFetchAttempted.add(item.id);
  try {
    const details = await getDetails(item.tmdbId, item.type === "series" ? "tv" : "movie");
    if (!details || details.id !== item.tmdbId) return;
    const certification = extractTmdbCertification(details);
    const history = getDownloadHistory();
    const idx = history.findIndex((h) => h.id === item.id);
    if (idx === -1) return;
    history[idx] = {
      ...history[idx],
      ...(certification ? { certification } : {}),
      ...(details.adult === true ? { adult: true } : {}),
    };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
  } catch { /* sem prova: kids segue sem liberar, adulto intacto */ }
}

/**
 * Grava o sidecar offline (só nativo: é o arquivo que a página local
 * de emergência lê). Chamado ao concluir download/legenda, remover,
 * limpar, reconciliar e trocar de perfil — coalescido p/ rajadas de
 * eventos virarem uma escrita só, sempre com o estado mais novo.
 */
export function syncOfflineSidecar(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve();
  if (sidecarSyncInFlight) {
    sidecarSyncDirty = true;
    return sidecarSyncInFlight;
  }
  sidecarSyncInFlight = (async () => {
    try {
      do {
        sidecarSyncDirty = false;
        const history = getDownloadHistory();
        // Classificação faltante de download pronto: busca antes de
        // gravar (limitado aos prontos; 1x/sessão por título).
        for (const item of history) {
          if (item.hasOfflineBlob && !item.certification) {
            await ensureDownloadCertification(item);
          }
        }
        const freshHistory = getDownloadHistory();
        const committedFileNames: Record<string, { fileName?: string; subtitleFileName?: string }> = {};
        for (const item of freshHistory) {
          if (!item.hasOfflineBlob) continue;
          const stored = await getBlob(item.id).catch(() => null);
          if (!stored?.fileName) continue;
          const entry: { fileName?: string; subtitleFileName?: string } = {
            fileName: offlineDiskFileName(item.id, stored.fileName),
          };
          if (item.subtitleOffline) {
            const storedSub = await getBlob(subtitleBlobIdFor(item.id)).catch(() => null);
            if (storedSub?.fileName) {
              entry.subtitleFileName = offlineDiskFileName(subtitleBlobIdFor(item.id), storedSub.fileName);
            }
          }
          committedFileNames[item.id] = entry;
        }
        const sidecar = buildOfflineSidecar({
          history: freshHistory,
          activeProfile: { id: readActiveProfileId(), kind: readActiveProfileKind() },
          committedFileNames,
        });
        await Filesystem.writeFile({
          path: `downloads/${OFFLINE_SIDECAR_FILE_NAME}`,
          data: JSON.stringify(sidecar),
          directory: Directory.Data,
          encoding: Encoding.UTF8,
          recursive: true,
        });
      } while (sidecarSyncDirty);
    } catch {
      // Sidecar é integração de emergência: falhar aqui nunca quebra
      // download/reprodução (offline.html pergunta adulto/criança).
    } finally {
      sidecarSyncInFlight = null;
    }
  })();
  return sidecarSyncInFlight;
}

/**
 * Varre blobs órfãos (item 34): registro no IndexedDB/Filesystem sem
 * item no histórico, sem download ativo e sem estar tocando. Arquivo
 * físico nativo sem registro e sem dono conhecido também sai — mas
 * nunca durante transferência (geração em escrita) nem o sidecar.
 */
export async function sweepOrphanDownloadBlobs(): Promise<number> {
  try {
    const activeIds = new Set(
      [...activeDownloads.values()]
        .filter((d) => isDownloadInFlight(d.status))
        .map((d) => d.id),
    );
    if (activeIds.size > 0 || subtitleSavesInFlight.size > 0) return 0;
    const history = getDownloadHistory();
    const historyIds = new Set(history.map((item) => item.id));
    const blobIds = await listBlobIds().catch(() => [] as string[]);
    const orphans = orphanBlobIds({
      blobIds,
      historyIds,
      activeIds,
      inUseId: offlinePlaybackInUseId,
    });
    let removed = 0;
    for (const orphanId of orphans) {
      await deleteBlob(orphanId).catch(() => {});
      removed++;
    }
    if (Capacitor.isNativePlatform()) {
      // Físico sem registro: só apaga o que não é arquivo commitado
      // de item do histórico (nome commitado via getBlob) nem sidecar.
      const committedNames = new Set<string>([OFFLINE_SIDECAR_FILE_NAME]);
      for (const item of history) {
        const stored = await getBlob(item.id).catch(() => null);
        if (stored?.fileName) committedNames.add(offlineDiskFileName(item.id, stored.fileName));
        const storedSub = await getBlob(subtitleBlobIdFor(item.id)).catch(() => null);
        if (storedSub?.fileName) {
          committedNames.add(offlineDiskFileName(subtitleBlobIdFor(item.id), storedSub.fileName));
        }
      }
      const listing = await Filesystem.readdir({
        path: "downloads",
        directory: Directory.Data,
      }).catch(() => null);
      for (const entry of listing?.files || []) {
        const name = typeof entry === "string" ? entry : entry?.name;
        if (!name || committedNames.has(name)) continue;
        if (offlinePlaybackInUseId &&
            name.startsWith(`${offlinePlaybackInUseId.replace(/[^a-zA-Z0-9._-]/g, "_")}_`)) continue;
        await Filesystem.deleteFile({
          path: `downloads/${name}`,
          directory: Directory.Data,
        }).catch(() => {});
        removed++;
      }
    }
    if (removed > 0) void syncOfflineSidecar();
    return removed;
  } catch {
    return 0;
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
      // Item 33: a busca da legenda começa agora e nasce sinalizada
      // como pendente — fechar o app nela não deixa "pronto" mudo
      // sem legenda (reconciliação vira missing + busca posterior).
      ...(history[idx].subtitleOffline || history[idx].audio === "dub"
        ? {}
        : { subtitleState: "pending" as const }),
    };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
    void syncOfflineSidecar();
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
const subtitleAutoRetryAttempted = new Set<string>();

export const DOWNLOAD_EXPIRY_DAYS = 30;
export const DOWNLOAD_EXPIRY_MS = DOWNLOAD_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
/** Vencimento automático: 30 dias da data do download. Sem data
 *  válida (legado) não inventa vencimento nem apaga no escuro. */
export function downloadExpiresAt(item: { timestamp?: number }): number | null {
  const ts = Number(item?.timestamp);
  return Number.isFinite(ts) && ts > 0 ? ts + DOWNLOAD_EXPIRY_MS : null;
}
export function isDownloadExpired(item: { timestamp?: number }, now = Date.now()): boolean {
  const exp = downloadExpiresAt(item);
  return exp !== null && now >= exp;
}

export function reconcileInterruptedDownloads(): DownloadHistoryItem[] {
  try {
    const history = getDownloadHistory();
    const activeIds = [...activeDownloads.values()]
      .filter((d) => d.status === "queued" || d.status === "retrying" || d.status === "starting" || d.status === "downloading")
      .map((d) => d.id);
    // Vencimento automático de 30 dias: apaga arquivo+registro dos
    // vencidos (ativo/tocando fica p/ próxima varredura).
    const expiredIds = history
      .filter((item) => !activeIds.includes(item.id) && isDownloadExpired(item))
      .map((item) => item.id);
    const removedExpired = new Set(expiredIds.filter((id) => removeDownloadFromHistory(id, { manual: false })));
    const aliveHistory = history.filter((item) => !removedExpired.has(item.id));
    let reconciled = reconcileDownloadItems(aliveHistory, activeIds, Capacitor.isNativePlatform());
    // Item 33: download pronto cuja busca de legenda foi interrompida
    // (pending de app fechado, ou legado sem estado) vira "missing"
    // sinalizado no card — nunca "pronto" mudo sem legenda.
    reconciled = reconciled.map((item) => {
      if (!item.hasOfflineBlob || item.subtitleOffline) return item;
      if (item.subtitleState === "pending" && item.audio === "dub") {
        return { ...item, subtitleState: undefined };
      }
      if (item.subtitleState === "pending" ||
          (item.subtitleState === undefined && item.audio !== "dub")) {
        return { ...item, subtitleState: "missing" as const };
      }
      return item;
    });
    const changed = removedExpired.size > 0 || reconciled.length !== history.length || reconciled.some((item, i) => item !== aliveHistory[i]);
    if (changed) {
      safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(reconciled));
      window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: reconciled }));
    }
    // Busca posterior automática (1x/sessão por item, só online):
    // sem legenda ou só forced/partial guardada tenta achar a completa
    // sem o usuário precisar caçar o botão de retry.
    if (typeof navigator === "undefined" || navigator.onLine !== false) {
      for (const item of reconciled) {
        if (subtitleAutoRetryAttempted.has(item.id)) continue;
        if (activeIds.includes(item.id)) continue;
        if (!downloadNeedsSubtitleSearch(item)) continue;
        subtitleAutoRetryAttempted.add(item.id);
        void retryOfflineSubtitle(item.id).catch(() => false);
      }
    }
    // Órfãos de sessões anteriores + sidecar com o estado reconciliado.
    void sweepOrphanDownloadBlobs();
    void syncOfflineSidecar();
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
export function downloadAudioKind(audio: string | undefined | null): "dub" | "leg" | "unknown" {
  const rank = downloadAudioRank(audio);
  return rank === 0 ? "dub" : rank === 2 ? "leg" : "unknown";
}

export interface DownloadCandidate { url: string; audio: "dub" | "leg" | "unknown" }

/** Identidade do título que viaja na URL candidata/ticket: cópia morta
 * no catálogo (fileId removido na origem) faz o servidor selecionar
 * outra cópia verificada do MESMO título/episódio pelo pool — sem
 * identidade ele só conhece o fileId morto e devolve 502 (Dexter New
 * Blood S1E1, 2026-12-27: StreamTape do lookup 404, pool tinha outra
 * cópia viva). Não é credencial: ticket continua amarrado ao alvo. */
export interface DownloadIdentity {
  tmdbId: number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name?: string;
}

export function buildDownloadCandidates(
  data: EncontreiResult | null | undefined,
  fileName: string,
  apiBase: string,
  speedByProvider?: DownloadProviderSpeeds,
  identity?: DownloadIdentity,
): DownloadCandidate[] {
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
  // Lista E campos soltos: live com download_sources só-Saimo não
  // pode esconder o MixDrop/StreamTape recém-achado (dedupe abaixo).
  if (data.download_sources?.length) {
    for (const source of data.download_sources) push(source.provider, source.fileId, source.audio);
  }
  push("mixdrop", data.mixdrop, data.server_audio?.mixdrop || data.audio);
  push("mixdrop", data.mixdrop_encontrei, data.server_audio?.mixdrop || data.audio);
  push("mixdrop", data.mixdrop_vizer, data.server_audio?.mixdrop || data.audio);
  push("streamtape", data.streamtape, data.server_audio?.streamtape || data.audio);
  const seen = new Set<string>();
  const speeds = speedByProvider ||
    (typeof readDownloadProviderSpeeds === "function" ? readDownloadProviderSpeeds() : {});
  // Desconhecido entra com prior mediano: fonte medida lenta perde p/
  // uma ainda não medida, e fonte medida rápida vence o prior.
  const speedScore = (provider: DownloadProvider) => speeds[provider] || 4 * 1024 * 1024;
  return raw
    .filter((c) => {
      const key = `${c.provider}:${c.fileId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) =>
      downloadAudioRank(a.audio) - downloadAudioRank(b.audio) ||
      // Saimo por último dentro do mesmo áudio (banda da VPS); entre
      // MixDrop/StreamTape manda a velocidade medida neste aparelho.
      Number(a.provider === "saimo") - Number(b.provider === "saimo") ||
      speedScore(b.provider) - speedScore(a.provider) ||
      ({ mixdrop: 0, streamtape: 1, saimo: 2 }[a.provider] -
        { mixdrop: 0, streamtape: 1, saimo: 2 }[b.provider]) ||
      a.order - b.order)
    .map((c) => {
      const target = c.provider === "streamtape" ? `streamtape:${c.fileId}` : c.fileId;
      const identityParams = identity && c.provider !== "saimo"
        ? `&tmdbId=${identity.tmdbId}&type=${identity.type}` +
          (identity.type === "tv" ? `&s=${identity.season || 1}&e=${identity.episode || 1}` : "") +
          (identity.name ? `&name=${encodeURIComponent(identity.name.slice(0, 160))}` : "")
        : "";
      return {
        url: `${apiBase}/api/download?url=${encodeURIComponent(target)}&filename=${encodeURIComponent(fileName)}${identityParams}`,
        audio: downloadAudioKind(c.audio),
      };
    });
}

export function buildDownloadCandidateUrls(
  data: EncontreiResult | null | undefined,
  fileName: string,
  apiBase: string,
  speedByProvider?: DownloadProviderSpeeds,
): string[] {
  return buildDownloadCandidates(data, fileName, apiBase, speedByProvider).map((c) => c.url);
}

function availabilityFromLookup(
  data: EncontreiResult | null,
  fileName: string,
  identity?: DownloadIdentity,
): DownloadAvailability {
  const apiBase = getApiBaseUrl() || ORACLE_PROXY_BASE;
  const candidates = buildDownloadCandidates(data, fileName, apiBase, undefined, identity);
  const downloadUrls = candidates.map((c) => c.url);
  if (!downloadUrls.length) return { available: false };
  return {
    available: true,
    mixdropUrl: data?.mixdrop || undefined,
    directDownloadUrl: downloadUrls[0],
    downloadUrls,
    audio: candidates[0].audio,
    downloadCandidateAudios: Object.fromEntries(candidates.map((c) => [c.url, c.audio])),
    fileName,
  };
}

/**
 * Verifica se um filme possui cópia baixável (MixDrop/StreamTape)
 */
export async function checkMovieDownloadAvailability(
  tmdbId: number,
  title: string,
  opts?: { audio?: "dub" | "leg" | "unknown"; quality?: string; refresh?: boolean },
): Promise<DownloadAvailability> {
  try {
    const data = await findMovieByTmdbId(tmdbId, opts?.refresh === true, title);
    return availabilityFromLookup(data, sanitizeDownloadFileName(title, undefined, undefined, opts),
      { tmdbId, type: "movie", name: title });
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
  opts?: { audio?: "dub" | "leg" | "unknown"; quality?: string; refresh?: boolean },
): Promise<DownloadAvailability> {
  try {
    const data = await findEpisode(tmdbId, season, episode, opts?.refresh === true, seriesTitle);
    return availabilityFromLookup(data, sanitizeDownloadFileName(seriesTitle, season, episode, opts),
      { tmdbId, type: "tv", season, episode, name: seriesTitle });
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
  /** Detalhe curto da última falha (provedor/etapa/causa) p/ o card
   *  não ser cego na próxima investigação. Sem URL/token. */
  diagnostic?: string;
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
    all.find((d) => d.status === "queued" || d.status === "retrying" || d.status === "external") ||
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
    all.find((d) => d.status === "queued" || d.status === "retrying" || d.status === "external") ||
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
  options?: { preserveDismissed?: boolean; preserveProgress?: boolean },
) {
  if (!options?.preserveDismissed) dismissedFloatingDownloads.delete(item.id);
  // Retry da MESMA cópia: barra não volta a 0 fingindo recomeço — o
  // parcial em RAM segue reusável e o onProgress confirma. Rotação
  // p/ outra fonte descarta o parcial: aí 0 é o honesto.
  const previous = options?.preserveProgress ? activeDownloads.get(item.id) : undefined;
  activeDownloads.set(item.id, {
    ...item,
    progress: previous?.progress || 0,
    progressKnown: previous?.progressKnown || false,
    bytesReceived: previous?.bytesReceived || 0,
    totalBytes: previous?.totalBytes || 0,
    speed: initialStatus === "external"
      ? "Download iniciado no navegador"
      : previous
        ? previous.speed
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
  clearPartialDownloadCache(id);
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
  | { ok: true; url: string; expiresAt?: number }
  | { ok: false; code: string; error: string };

/** Endpoint de ticket + parâmetros a partir da URL de download. */
export function downloadTicketRequestFor(url: string): {
  endpoint: string;
  origin: string;
  rawUrl: string;
  filename: string;
  identity?: DownloadIdentity;
} | null {
  try {
    const base = typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "https://play-infinity.stream";
    const parsed = new URL(url, base);
    if (!parsed.pathname.endsWith("/api/download")) return null;
    const rawUrl = parsed.searchParams.get("url") || "";
    if (!rawUrl) return null;
    const tmdbId = Number(parsed.searchParams.get("tmdbId"));
    const type = parsed.searchParams.get("type");
    const identity: DownloadIdentity | undefined =
      Number.isInteger(tmdbId) && tmdbId > 0 && (type === "movie" || type === "tv")
        ? {
            tmdbId,
            type,
            ...(type === "tv"
              ? { season: Number(parsed.searchParams.get("s")) || 1, episode: Number(parsed.searchParams.get("e")) || 1 }
              : {}),
            name: (parsed.searchParams.get("name") || "").slice(0, 160) || undefined,
          }
        : undefined;
    return {
      endpoint: `${parsed.origin}${parsed.pathname.replace(/\/download$/, "/download-ticket")}`,
      origin: parsed.origin,
      rawUrl,
      filename: parsed.searchParams.get("filename") || "video.mp4",
      ...(identity ? { identity } : {}),
    };
  } catch {
    return null;
  }
}

export async function authorizeDownloadUrl(
  url: string,
  options?: { automatic?: boolean },
): Promise<DownloadAuthorization> {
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
        body: JSON.stringify({ url: request.rawUrl, filename: request.filename, identity: request.identity }),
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
        expiresAt: Number(data.expiresAt) > 0 ? Number(data.expiresAt) : undefined,
      };
    }
    const code = typeof data?.code === "string" ? data.code : `HTTP_${response.status}`;
    const error = typeof data?.error === "string" ? data.error : "Não foi possível autorizar o download.";
    if (code === "PLUS_REQUIRED" && typeof window !== "undefined") {
      try {
        // Item 39: a origem vai no detalhe — automático (smart/viagem)
        // não abre o card do Plus sozinho; clique do usuário abre.
        window.dispatchEvent(new CustomEvent(DOWNLOAD_PLUS_REQUIRED_EVENT, {
          detail: { userInitiated: options?.automatic !== true },
        }));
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
/** Sonda web pré-clique: só clica em cópia que responde mídia. */
export function isWebDownloadProbeOk(status: number, contentType: string | null): boolean {
  if (status !== 200 && status !== 206) return false;
  return !/text\/html|application\/json/i.test(contentType || "");
}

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
    profileKind?: "adult" | "kids";
    certification?: string | null;
    adult?: boolean;
    isAnime?: boolean;
    audio?: "dub" | "leg" | "unknown";
    /** Automático (smart/viagem): negado pelo servidor fica dormente,
     *  sem abrir o card do Plus sozinho (item 39). */
    automatic?: boolean;
    /** Perfil capturado no clique: troca p/ kids/outro perfil antes
     *  de gravar cancela a intenção (dono nunca é o perfil errado). */
    intentProfileId?: string;
    intentProfileKind?: "adult" | "kids";
    /** Interno: tentativa de retomada após stall (backoff/teto). */
    stallRetryAttempt?: number;
    /** Interno: retry da mesma cópia preserva a barra (parcial reusável). */
    preserveDownloadProgress?: boolean;
    /** Cópias/servidores alternativos p/ rotacionar num 502. */
    downloadUrls?: string[];
    downloadCandidateAudios?: Record<string, "dub" | "leg" | "unknown">;
    /** Interno: renovações de ticket / retries segurando parcial. */
    ticketRenewals?: number;
    partialHttpRetries?: number;
    ticketRenewalBytes?: number;
    partialHttpBytes?: number;
    /** Interno: bytes na última retomada (progresso zera o teto) e
     *  total de retomadas (teto duro contra loop de 1 byte). */
    stallRetryBytes?: number;
    totalRetryAttempts?: number;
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
  const ownerProfileKind = meta
    ? meta.profileKind ??
      (ownerProfileId === readActiveProfileId() ? readActiveProfileKind() : undefined)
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
      // Fallback web: sonda 1 byte de cada cópia (ticket reusável,
      // amarrado ao arquivo) e só clica na que responde mídia —
      // 502 na primeira rotaciona em vez de baixar .mp4 de erro.
      const candidates = [...new Set([url, ...(meta?.downloadUrls || [])].filter(Boolean))];
      let authorized: DownloadAuthorization | null = null;
      let chosenUrl = url;
      const probeCandidates = async (list: string[]) => {
        for (const candidate of list) {
          const attempt = await authorizeDownloadUrl(candidate, { automatic: meta?.automatic });
          if (attempt.ok === false) { authorized = attempt; return; }
          try {
            const probe = await fetch(attempt.url, { headers: { Range: "bytes=0-0" } });
            const ok = isWebDownloadProbeOk(probe.status, probe.headers.get("Content-Type"));
            try { await probe.body?.cancel(); } catch {}
            if (ok) { authorized = attempt; chosenUrl = candidate; return; }
            console.warn(`[downloadService] Cópia web respondeu ${probe.status}, tentando outra fonte…`);
          } catch {
            console.warn("[downloadService] Sonda web falhou, tentando outra fonte…");
          }
        }
      };
      await probeCandidates(candidates);
      // Todas as cópias do catálogo 502: fileId pode ter morrido/
      // rotacionado desde o snapshot. Busca fresca (refresh live +
      // Saimo) 1x e sonda só o que ainda não foi tentado — antes
      // desistia com cópia viva fora da lista (2026-12-27).
      if (!authorized && meta?.tmdbId && meta?.title) {
        try {
          const fresh = meta.type === "movie"
            ? await checkMovieDownloadAvailability(meta.tmdbId, meta.title, { refresh: true })
            : await checkEpisodeDownloadAvailability(meta.tmdbId, meta.season || 1, meta.episode || 1, meta.title, { refresh: true });
          const tried = new Set(candidates);
          const freshUrls = (fresh.downloadUrls || []).filter((u) => !tried.has(u));
          if (freshUrls.length) {
            meta.downloadUrls = [...candidates, ...freshUrls];
            meta.downloadCandidateAudios = { ...(meta.downloadCandidateAudios || {}), ...(fresh.downloadCandidateAudios || {}) };
            await probeCandidates(freshUrls);
          }
        } catch { /* segue pro erro honesto abaixo */ }
      }
      if (!authorized || authorized.ok === false) {
        if (authorized?.ok === false) {
          console.warn(`[downloadService] Download não autorizado (${authorized.code}): ${authorized.error}`);
        } else {
          console.warn("[downloadService] Nenhuma cópia respondeu p/ download no navegador.");
        }
        return;
      }
      if (meta && chosenUrl !== url) {
        meta.audio = meta.downloadCandidateAudios?.[chosenUrl] ?? "unknown";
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
          directDownloadUrl: chosenUrl, // sem ticket: re-download pede outro
          fileName: resolvedFileName,
          posterUrl: meta.posterUrl,
          backdropUrl: meta.backdropUrl,
          quality: meta.quality,
          profileId: ownerProfileId,
          profileKind: ownerProfileKind,
          certification: meta.certification,
          adult: meta.adult,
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
      profileKind: ownerProfileKind,
      certification: meta.certification,
      adult: meta.adult,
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
    }, "queued", {
      preserveDismissed: (meta.stallRetryAttempt || 0) > 0,
      preserveProgress: Boolean(meta.preserveDownloadProgress),
    });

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
      const bytesNow = activeDownloadBytes.get(id) || activeDownloads.get(id)?.bytesReceived || 0;
      // Progresso desde a última retomada zera o contador: episódio
      // longo com reset recorrente da CDN/VPS estourava as 20
      // retomadas no meio e morria em "conexão interrompida" mesmo
      // avançando. Teto duro total evita loop ganhando 1 byte/volta.
      if ((meta.totalRetryAttempts || 0) >= 60) return false;
      const attempt = bytesNow > (meta.stallRetryBytes || 0)
        ? 0
        : (meta.stallRetryAttempt || 0);
      // Parcial reusável de verdade: cache cuja chave casa com ESTA
      // cópia+áudio. Bytes da UI sem parcial (sem Range) não seguram.
      const partial = getPartialDownloadCache(id);
      let reusableBytes = 0;
      if (partial && downloadPartialCacheKeysMatch(partial.cacheKey, downloadPartialCacheKey(url, meta.audio))) {
        for (const seg of partial.segments.values()) reusableBytes += seg.bytes || seg.chunks?.reduce((a,c)=>a+c.length,0) || 0;
        partial.updatedAt = Date.now(); // fila de retry não expira o parcial
      }
      // Progresso desde a última renovação/hold zera o contador:
      // download longo que avança renova ticket quantas vezes precisar.
      const ticketRenewals = bytesNow > (meta.ticketRenewalBytes || 0) ? 0 : (meta.ticketRenewals || 0);
      const partialHttpRetries = bytesNow > (meta.partialHttpBytes || 0) ? 0 : (meta.partialHttpRetries || 0);
      const plan = planDownloadRetry({
        err,
        attempt,
        currentUrl: url,
        candidateUrls: meta.downloadUrls,
        bytesReceived: bytesNow,
        reusableBytes,
        ticketRenewals,
        partialHttpRetries,
      });
      if (!plan) return false;
      console.warn(
        `[downloadService] Retomada ${attempt + 1} (${downloadProviderFromUrl(url)}, ` +
        `${(err as any)?.name || "erro"}${(err as any)?.status ? ` ${(err as any).status}` : ""}, ` +
        `rotaciona=${plan.rotated}, espera=${plan.delayMs}ms, bytes=${bytesNow}, ` +
        `causa=${String((err as any)?.cause?.message || (err as any)?.message || "").slice(0, 120)})`,
      );
      updateActiveDownload(id, {
        status: "retrying",
        speed: plan.label,
        diagnostic: `${downloadProviderFromUrl(url)} · ` +
          `${(err as any)?.name === "DownloadNetworkError" ? "rede" : (err as any)?.name || "erro"}` +
          `${(err as any)?.status ? ` ${(err as any).status}` : ""} · tent. ${attempt + 1}` +
          `${bytesNow > 0 ? ` · ${(bytesNow / 1024 / 1024).toFixed(1)}MB` : ""}` +
          `${(err as any)?.prepareState ? ` · prep:${(err as any).prepareState}` : ""}`,
      });
      setTimeout(() => {
        if (downloadGenerations.get(id) !== generation) return;
        const active = activeDownloads.get(id);
        if (!active || active.status === "completed" || active.status === "error") return;
        triggerDirectDownload(plan.url, fileName, {
          ...meta,
          // Rotação muda a cópia: áudio do destino manda, nunca o
          // da cópia anterior (dub morto -> leg sem aviso era o bug).
          audio: plan.rotated
            ? (meta.downloadCandidateAudios?.[plan.url] ?? "unknown")
            : meta.audio,
          ticketRenewals: ticketRenewals + (plan.ticketRenewal ? 1 : 0),
          ticketRenewalBytes: plan.ticketRenewal ? bytesNow : (meta.ticketRenewalBytes || 0),
          partialHttpRetries: plan.partialHttpRetry
            ? partialHttpRetries + 1
            : (plan.rotated ? 0 : partialHttpRetries),
          partialHttpBytes: plan.partialHttpRetry ? bytesNow : (meta.partialHttpBytes || 0),
          stallRetryAttempt: attempt + 1,
          stallRetryBytes: bytesNow,
          totalRetryAttempts: (meta.totalRetryAttempts || 0) + 1,
          preserveDownloadProgress: !plan.rotated,
        });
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
        // Ticket só DEPOIS do slot: emitido antes da fila, envelhecia
        // esperando (download longo na fila nascia com ticket velho).
        releaseSlot = await downloadLimiter.acquire(abortController.signal, id);
        if (!isCurrent()) return;
        updateActiveDownload(id, { status: "starting", speed: "Conectando…", progress: 0 });

        const authorized = await authorizeDownloadUrl(url, { automatic: meta.automatic });
        if (!isCurrent()) return;
        if (authorized.ok === false) {
          console.warn(`[downloadService] Download não autorizado (${authorized.code}): ${authorized.error}`);
          // Sem conexão p/ confirmar plano não é falha definitiva nem
          // "rede lenta": aguarda e retoma sozinho.
          if (authorized.code === "NETWORK" &&
              scheduleRetry({ name: "TypeError", authorizationNetwork: true })) return;
          if (authorized.code === "DOWNLOAD_AUTH_UNAVAILABLE" &&
              scheduleRetry({ name: "DownloadHttpError", status: 503, authorizationUnavailable: true })) return;
          markDownloadFailed(downloadAuthorizationErrorLabel(authorized.code));
          return;
        }

        console.log(`[downloadService] Baixando blob offline pra "${meta.title}" (id=${id})`);
        const resolvedUrl = authorized.url;
        const targetFileName = fileName || `${meta.title}.mp4`;
        let contentLength = 0;
        let contentType: string | null = null;
        let transferTooLarge = false;
        let speedRecorded = false;
        let progressBaseline: number | null = null;
        let latestReceived = 0;
        // Indicador sem engasgo (item 40): monotônico, coalescido e
        // com flush final — chunk que cai dentro da janela de UI não
        // fica invisível até o próximo chunk chegar.
        let progressState = createDownloadProgressState(Date.now());
        let progressFlushTimer: ReturnType<typeof setTimeout> | null = null;
        let lastProgressInput: { receivedBytes: number; totalBytes: number } | null = null;
        const publishProgress = (force = false) => {
          if (!lastProgressInput || !isCurrent()) return;
          const next = nextDownloadProgress(progressState, {
            ...lastProgressInput,
            nowMs: Date.now(),
            force,
          });
          progressState = next.state;
          if (!next.publish) {
            if (!progressFlushTimer) {
              progressFlushTimer = setTimeout(() => {
                progressFlushTimer = null;
                publishProgress(true);
              }, DOWNLOAD_PROGRESS_UI_MS);
            }
            return;
          }
          if (progressFlushTimer) {
            clearTimeout(progressFlushTimer);
            progressFlushTimer = null;
          }
          const receivedLength = next.bytesReceived;
          updateActiveDownload(id, {
            progress: next.progress,
            progressKnown: next.progressKnown,
            bytesReceived: receivedLength,
            totalBytes: lastProgressInput.totalBytes,
            speed: formatDownloadSpeedEta(
              receivedLength,
              lastProgressInput.totalBytes,
              next.speedBytesPerSec,
            ),
            status: "downloading",
          });
        };
        const transferStartedAt = Date.now();
        const recordSpeedOnce = () => {
          if (speedRecorded || progressBaseline === null) return;
          speedRecorded = true;
          recordDownloadProviderSpeed(
            downloadProviderFromUrl(url),
            Math.max(0, latestReceived - progressBaseline),
            Date.now() - transferStartedAt,
          );
        };

        const commitBlob = async (
          blob: Blob,
          head: Uint8Array | null,
        ): Promise<"committed" | "invalid" | "failed"> => {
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
            return "invalid";
          }
          if (!isCurrent()) return "failed";
          if ((meta.intentProfileId || meta.intentProfileKind) && !intentValidNow()) {
            markDownloadFailed("Download cancelado: o perfil trocou", "interrupted");
            return "failed";
          }
          if (decideDownloadMemory(blob.size).tooLarge) {
            markDownloadFailed("Arquivo grande demais para baixar com segurança neste aparelho", "too-large");
            return "invalid";
          }
          // Fase de salvamento visível: sem isto o indicador ficava
          // engasgado em 99% durante probe+escrita no aparelho (GBs).
          updateActiveDownload(id, {
            status: "downloading",
            progress: 99,
            progressKnown: true,
            bytesReceived: blob.size,
            totalBytes: blob.size,
            speed: "Salvando no aparelho…",
          });
          const probe = await probeDownloadPlayable(blob);
          if (!isCurrent()) return "failed";
          if (!decideDownloadPlayability(probe).ok) {
            const existing = getDownloadHistory().find(h => h.id === id);
            if (existing?.hasOfflineBlob && existing.downloadState !== "incompatible") {
              markDownloadFailed("Esta cópia não reproduz neste aparelho; mantida a anterior");
            } else {
              markDownloadFailed(
                "Este formato não reproduz neste aparelho — baixe outra fonte",
                "incompatible",
              );
            }
            return "invalid";
          }
          const committed = await saveBlob(id, blob, targetFileName, {
            generation,
            isCurrent,
          });
          if (!committed || !isCurrent()) return "failed";
          console.log(`[downloadService] Blob offline salvo: ${(blob.size / 1024 / 1024).toFixed(1)}MB pra id=${id}`);
          markOfflineBlobReady(id, blob.size, generation);
          updateActiveDownload(id, { progress: 100, progressKnown: true, bytesReceived: blob.size, totalBytes: blob.size, status: "completed", speed: "Concluído" });
          setTimeout(() => {
            if (activeDownloads.get(id)?.status === "completed") removeActiveDownload(id);
          }, 4500);
          void saveOfflineSubtitleFor(meta, id, generation, isCurrent);
          return "committed";
        };

        updateActiveDownload(id, { status: "downloading", speed: "Conectando…", progress: 0 });
        let transfer: DownloadTransferResult | null;
        try {
          const connection = (navigator as any)?.connection;
          transfer = await fetchDownloadBody({
            id,
            url: resolvedUrl,
            signal: abortController.signal,
            // Identidade do parcial é a fonte canônica (`url`, sem
            // ticket): o retry pede ticket novo e resolvedUrl muda,
            // mas os segmentos já baixados desta cópia são reusados.
            // Rotação p/ outra fonte muda `url` e descarta o parcial.
            cacheKeyUrl: url,
            audio: meta.audio,
            effectiveType: connection?.effectiveType,
            saveData: Boolean(connection?.saveData),
            beforeBody: async (info) => {
              // Servidor declarou o áudio REAL (Saimo dub morto ->
              // leg): registro/meta acompanham, legenda é buscada
              // e nada de "dublado" fingido no card.
              if (info.servedAudio && info.servedAudio !== meta.audio) {
                meta.audio = info.servedAudio;
                updateActiveDownload(id, { audio: info.servedAudio });
                const history = getDownloadHistory();
                const idx = history.findIndex((h) => h.id === id);
                if (idx >= 0 && history[idx].audio !== info.servedAudio) {
                  history[idx] = { ...history[idx], audio: info.servedAudio };
                  safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
                  window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
                }
              }
              contentLength = info.totalBytes;
              contentType = info.contentType;
              updateActiveDownload(id, {
                totalBytes: contentLength,
                progressKnown: contentLength > 0,
              });
              console.log(`[downloadService] Tamanho total: ${contentLength > 0 ? (contentLength / 1024 / 1024).toFixed(1) + "MB" : "desconhecido"}`);
              const memoryDecision = decideDownloadMemory(contentLength);
              if (memoryDecision.tooLarge) {
                markDownloadFailed("Arquivo grande demais para baixar com segurança neste aparelho", "too-large");
                return false;
              }
              if (contentLength > 0) {
                let freeBytes: number | null = null;
                try {
                  const estimate = await getStorageEstimate();
                  if (estimate.quota > 0) freeBytes = Math.max(0, estimate.quota - estimate.usage);
                } catch { /* estimativa indisponível não bloqueia */ }
                if (!isCurrent()) return false;
                if (!decideStorageFit(contentLength, freeBytes).ok) {
                  markDownloadFailed("Sem espaço livre suficiente neste aparelho", "no-space");
                  return false;
                }
              }
              if (memoryDecision.heavy) {
                updateActiveDownload(id, { status: "starting", speed: "Aguardando vez (arquivo grande)…", progress: 0 });
                releaseHeavySlot = await heavyDownloadLimiter.acquire(abortController.signal, id);
                if (!isCurrent()) return false;
                updateActiveDownload(id, { status: "downloading", speed: "Conectando…" });
                // Fila pesada envelheceu o ticket: faltando <30min,
                // re-autoriza e os segmentos usam a URL nova.
                if (authorized.expiresAt && authorized.expiresAt - Date.now() < 30 * 60 * 1000) {
                  const fresh = await authorizeDownloadUrl(url, { automatic: meta.automatic });
                  if (!isCurrent()) return false;
                  if (fresh.ok) return fresh.url;
                }
              }
              return true;
            },
            onProgress: (receivedLength, totalBytes) => {
              if (progressBaseline === null) {
                progressBaseline = receivedLength;
              }
              latestReceived = Math.max(latestReceived, receivedLength);
              activeDownloadBytes.set(id, latestReceived);
              const totalInMemory = [...activeDownloadBytes.values()].reduce((sum, n) => sum + n, 0);
              if (decideDownloadMemory(receivedLength).tooLarge || totalInMemory > 2560 * 1024 * 1024) {
                transferTooLarge = true;
                abortController.abort();
                return;
              }
              lastProgressInput = { receivedBytes: receivedLength, totalBytes };
              publishProgress();
            },
          });
        } catch (transferErr) {
          recordSpeedOnce();
          if (transferTooLarge) {
            clearPartialDownloadCache(id);
            markDownloadFailed("Arquivo grande demais para baixar com segurança neste aparelho", "too-large");
            return;
          }
          throw transferErr;
        }
        recordSpeedOnce();
        publishProgress(true);
        if (progressFlushTimer) {
          clearTimeout(progressFlushTimer);
          progressFlushTimer = null;
        }
        if (!transfer || !isCurrent()) return;
        contentLength = transfer.totalBytes;
        contentType = transfer.contentType;
        const blob = new Blob(transfer.chunks as BlobPart[], { type: "video/mp4" });
        const outcome = await commitBlob(blob, transfer.head);
        if (outcome === "committed" || outcome === "invalid") clearPartialDownloadCache(id);
      } catch (err: any) {
        if (downloadGenerations.get(id) !== generation) return;
        // Stall/rede morta NÃO cancela de vez (decisão do dono
        // 2026-12-16, sem piso de velocidade): aguarda a rede melhorar
        // e retoma sozinho com backoff, sem apagar o registro. Abort
        // com a geração vigente = timeout de headers (cancelamento do
        // usuário bumpa a geração antes e cai no return acima; cancelar
        // durante a espera também bumpa e o timer não ressuscita).
        if (scheduleRetry(err)) return;
        if (err?.name === "DownloadHttpError") {
          markDownloadFailed(
            `Servidor respondeu ${err.status || "erro"} — tente baixar novamente`,
            "interrupted",
          );
          return;
        }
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
  alternative: SubtitleAlternative,
  generation?: number,
  audio?: "dub" | "leg" | "unknown",
  offsetSec?: number | null,
): void {
  try {
    if (generation !== undefined && downloadGenerations.get(id) !== generation) return;
    const history = getDownloadHistory();
    const idx = history.findIndex((h) => h.id === id);
    if (idx === -1) return;
    history[idx] = {
      ...history[idx],
      subtitleOffline: true,
      // Versão/lang/fps/forced/partial/offset REAIS (item 29): o
      // offline aplica drift pelo fps e rotula a língua provada.
      subtitleLabel: alternative.label,
      subtitleState: "ready",
      subtitleAudio: audio ?? history[idx].audio,
      subtitleLang: alternative.lang,
      subtitleFpsMilli: alternative.fpsMilli,
      subtitleForced: alternative.forced === true ? true : undefined,
      subtitlePartial: alternative.partial === true ? true : undefined,
      subtitleOffsetSec: offsetSec ?? history[idx].subtitleOffsetSec,
    };
    safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
    void syncOfflineSidecar();
  } catch {}
}

/** Buscas de legenda em voo: varredura de órfãos não apaga o VTT
 *  que está sendo gravado (download já consta "completed"). */
const subtitleSavesInFlight = new Set<string>();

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
    } else if (existing?.subtitleState === "pending" && isCurrent()) {
      // Dublado/legenda antiga: pendente não fica eterno.
      const history = getDownloadHistory();
      const idx = history.findIndex((h) => h.id === id);
      if (idx >= 0) {
        history[idx] = {
          ...history[idx],
          subtitleState: history[idx].subtitleOffline ? "ready" : undefined,
        };
        safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
        window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
      }
    }
    return false;
  };
  subtitleSavesInFlight.add(id);
  try {
    // Pendente sinalizado desde o início da busca (item 33).
    if (meta.audio !== "dub" && isCurrent()) {
      const history = getDownloadHistory();
      const idx = history.findIndex((h) => h.id === id);
      if (idx >= 0 && !history[idx].subtitleOffline) {
        history[idx] = { ...history[idx], subtitleState: "pending" };
        safeLocalStorage.setItem(DOWNLOAD_HISTORY_STORAGE_KEY, JSON.stringify(history));
        window.dispatchEvent(new CustomEvent("playinfinity:downloads_updated", { detail: history }));
      }
    }
    const apiBase = getApiBaseUrl() || ORACLE_PROXY_BASE;
    const mappedSub = meta.type === "series"
      ? mapSourceEpisodeToTmdb(Number(meta.tmdbId), meta.season || 1, meta.episode || 1)
      : null;
    const params = new URLSearchParams({
      tmdb: String(meta.tmdbId),
      type: meta.type === "series" ? "tv" : "movie",
      lang: "pt-BR",
      ...(mappedSub
        ? { season: String(mappedSub.season), episode: String(mappedSub.episode) }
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
    // Mesmo deadline coerente do player (servidor 12s + margem).
    const lookup = await fetch(`${apiBase}/api/subtitles?${params}`, {
      signal: timeoutSignal(CLIENT_LOOKUP_DEADLINE_MS.subtitles),
    });
    if (!lookup.ok || !isCurrent()) return fail();
    const data = await lookup.json().catch(() => null);
    if (!data?.url || typeof data.url !== "string") return fail();
    // Alternativas com metadados: guarda a primeira COMPLETA (forced
    // só se for tudo o que existe, sinalizada no registro).
    const resolveUrl = (u: string) => (u.startsWith("/") ? `${apiBase}${u}` : u);
    const alternatives = (Array.isArray(data.alternatives) && data.alternatives.length > 0
      ? data.alternatives
          .map((a: any, i: number) => normalizeSubtitleAlternative(a, i, resolveUrl))
          .filter((a: SubtitleAlternative | null): a is SubtitleAlternative => a !== null)
      : [normalizeSubtitleAlternative(
          { url: data.url, lang: data.lang, source: data.source }, 0, resolveUrl,
        )].filter((a): a is SubtitleAlternative => a !== null));
    const chosen = alternatives[pickPreferredSubtitleAlternativeIndex(alternatives)];
    if (!chosen) return fail();
    const vttResponse = await fetch(chosen.url, { signal: timeoutSignal(10000) });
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
      // Offset já ajustado pelo usuário p/ esta versão (consenso
      // entre servidores) viaja junto p/ o offline aplicar.
      let offsetSec: number | null = null;
      try {
        const baseKey = subtitleOffsetStorageKey({
          isSeries: meta.type === "series",
          id: meta.tmdbId,
          season: meta.season,
          episode: meta.episode,
          versionSuffix: subtitleVersionSuffix(chosen.label),
          serverKey: null,
        });
        const entries: Array<readonly [string, string]> = [];
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith(baseKey)) {
            entries.push([key, localStorage.getItem(key) || ""] as const);
          }
        }
        offsetSec = pickOfflineSubtitleOffsetSec(entries, baseKey);
      } catch { /* sem offset guardado: offline nasce no 0 honesto */ }
      markSubtitleOfflineReady(id, chosen, generation, meta.audio, offsetSec);
      return true;
    }
    return fail();
  } catch {
    // Sem legenda junto: vídeo offline continua válido.
    return fail();
  } finally {
    subtitleSavesInFlight.delete(id);
  }
}

/** Retry só da legenda (VTT), sem re-baixar o vídeo. */
export async function retryOfflineSubtitle(id: string): Promise<boolean> {
  const item = getDownloadHistory().find((h) => h.id === id);
  if (!item?.hasOfflineBlob || item.downloadState === "incompatible") return false;
  const active = activeDownloads.get(id);
  if (active && (active.status === "queued" || active.status === "retrying" || active.status === "starting" || active.status === "downloading")) {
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
export interface OfflineSubtitle {
  url: string;
  label: string;
  lang?: string;
  fpsMilli?: number;
  forced?: boolean;
  partial?: boolean;
  offsetSec?: number;
}

export async function resolveOfflineSubtitle(input: {
  tmdbId?: number | null;
  type: "movie" | "series";
  season?: number;
  episode?: number;
}): Promise<OfflineSubtitle | null> {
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
    let url: string;
    if (stored.webviewUrl) {
      url = stored.webviewUrl;
    } else {
      if (!stored.blob || stored.blob.size <= 20) return null;
      url = URL.createObjectURL(stored.blob);
      retainBlobUrl(retainedOfflineSubtitleUrls, url);
    }
    const label = item.subtitleLabel || "Legenda PT-BR (baixada)";
    // Offset guardado no download é aplicado offline (item 29):
    // semeia a chave legada (sem servidor) que useSubtitleCues lê
    // como fallback — só se o usuário ainda não ajustou esta versão
    // neste aparelho (ajuste dele sempre vence o guardado).
    if (typeof item.subtitleOffsetSec === "number" && item.subtitleOffsetSec !== 0) {
      try {
        const key = subtitleOffsetStorageKey({
          isSeries: input.type === "series",
          id: tmdbId,
          season: input.season,
          episode: input.episode,
          versionSuffix: subtitleVersionSuffix(label),
          serverKey: null,
        });
        if (localStorage.getItem(key) === null) {
          localStorage.setItem(key, String(item.subtitleOffsetSec));
        }
      } catch { /* storage indisponível: offset só não aplica */ }
    }
    return {
      url,
      label,
      ...(item.subtitleLang ? { lang: item.subtitleLang } : {}),
      ...(item.subtitleFpsMilli ? { fpsMilli: item.subtitleFpsMilli } : {}),
      ...(item.subtitleForced ? { forced: true } : {}),
      ...(item.subtitlePartial ? { partial: true } : {}),
      ...(typeof item.subtitleOffsetSec === "number"
        ? { offsetSec: item.subtitleOffsetSec }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function resolveOfflineSubtitleUrl(input: {
  tmdbId?: number | null;
  type: "movie" | "series";
  season?: number;
  episode?: number;
}): Promise<string | null> {
  return (await resolveOfflineSubtitle(input))?.url ?? null;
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

/**
 * Logout/troca de conta (item 34): cancela transferências/fila,
 * apaga blobs + histórico + exclusões da conta anterior e avisa o
 * smartDownloads p/ limpar fila/estado dele. Download da conta
 * anterior não fica tocável nem visível p/ a conta seguinte.
 */
export function clearDownloadsForAccountChange(): void {
  // clearDownloadHistory já aborta controllers, bumpa gerações,
  // apaga blobs (adiando só o que está tocando) e publica o vazio.
  clearDownloadHistory();
  partialDownloadCaches.clear();
  activeDownloadBytes.clear();
  subtitleAutoRetryAttempted.clear();
  certificationFetchAttempted.clear();
  try {
    // Exclusões eram da conta anterior: a nova decide do zero.
    safeLocalStorage.removeItem(DOWNLOAD_EXCLUSIONS_STORAGE_KEY);
  } catch {}
  try {
    window.dispatchEvent(new CustomEvent("playinfinity:downloads_account_cleared"));
  } catch {}
  void syncOfflineSidecar();
  void sweepOrphanDownloadBlobs();
}

// Ciclo de vida dos downloads neste aparelho:
// - downloads_updated/troca de perfil: sidecar offline acompanha
//   (dono/classificação/complete + perfil ativo p/ offline.html);
// - logout/troca de conta: cancela e apaga (item 34). Só age depois
//   de ver um uid nesta sessão — o primeiro callback null do boot
//   (auth ainda resolvendo/modo avião) nunca apaga a biblioteca.
let downloadLifecycleRegistered = false;
function registerDownloadLifecycle(): void {
  if (downloadLifecycleRegistered || typeof window === "undefined") return;
  downloadLifecycleRegistered = true;
  let sidecarTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleSidecar = () => {
    if (sidecarTimer) return;
    sidecarTimer = setTimeout(() => {
      sidecarTimer = null;
      void syncOfflineSidecar();
    }, 300);
  };
  window.addEventListener("playinfinity:downloads_updated", scheduleSidecar);
  window.addEventListener(PROFILE_SWITCHED_EVENT, scheduleSidecar);
  let lastUid: string | null = null;
  try {
    onAuthStateChanged(auth, (user) => {
      const uid = user?.uid ?? null;
      if (lastUid && uid !== lastUid) {
        clearDownloadsForAccountChange();
      }
      if (uid) lastUid = uid;
      else if (lastUid && !uid) lastUid = null;
    });
  } catch { /* auth indisponível: nada a limpar */ }
}
registerDownloadLifecycle();
