import * as fs from "node:fs";
import * as path from "node:path";
import {
  loadCatalogs,
  getEncontreiMovieIndex,
  getEncontreiSeriesSeasonsIndex,
  getVizerMovieIndex,
  getVizerSeriesSeasonsIndex,
} from "./catalogueStore";
import { getPlaybackCataloguePresence, getEncontreiCatalogStatus } from "./catalogueSources";
import { checkVipMovieState, checkVipSeasonState, checkWatchPlayerMovieState } from "./playbackChecks";
import { getSaimoStore } from "./saimoSqliteStore";
import { getAnidigitalStore } from "./anidigitalSqliteStore";
import { getEncontreiResolverStatus } from "./encontreiResolver";
import {
  applyProbeOutcome,
  buildDeadLists,
  countSuspects,
  deadEntryKey,
  evaluateCycleCatastrophe,
  parseDeadEntryKey,
  selectCycleBatch,
  DEAD_MAX_NEW_PER_CYCLE,
  DEAD_MIN_STRIKE_GAP_MS,
  DEAD_STRIKES_TO_CONFIRM,
  type DeadEntryState,
  type DeadSourceType,
  type ProbeOutcome,
} from "./deadSourceShared";

/**
 * Revalidação de fonte morta da home (Byte, letra J).
 *
 * Problema: o snapshot data/available-tmdb-ids.json (9107 IDs) nunca
 * revalida — título cuja fonte morreu continua na fileira da home.
 *
 * Como funciona (só instância primária, lotes pequenos, jitter):
 * - Universo = snapshot + arquivo runtime se existir
 *   (data/available-tmdb-ids.runtime.json, formato tolerante).
 * - A cada ciclo (30 min, lote 60 → varredura completa em ~3 dias),
 *   amostra suspeitos/mortos devidos + round-robin do universo.
 * - Sondagem LEVE, sem mídia pesada: presença nos catálogos locais
 *   (Encontrei/Vizer/Saimo/AnimesDigital) e hints de presença já pagos
 *   (getPlaybackCataloguePresence); só quem está ausente de tudo passa
 *   pelos checks leves existentes (VIP/Watch). Presença em catálogo =
 *   fonte listada pelo provedor; fileId morto DENTRO do catálogo é
 *   domínio do sync de catálogo/playback, não desta revalidação.
 * - 2 falhas definitivas em ciclos distintos (>= 6h) = dead list;
 *   transitório (timeout/403/429/5xx/breaker/catálogo fora) nunca
 *   conta; fonte que reaparece sai da dead list automaticamente.
 * - Guarda anti-catástrofe: fração enorme da amostra falhando de uma
 *   vez (ou catálogo Encontrei colapsado vs snapshot) = provável
 *   outage upstream — ciclo não conta strikes, só alerta o Byte.
 * - Contrato: escreve data/dead-source-ids.json (atômico)
 *   { movie: number[], series: number[], updatedAt: string };
 *   a rota GET /api/available-tmdb-ids expõe deadMovieIds/deadSeriesIds
 *   e o frontend exclui da fileira. Estado (strikes/cursor) persiste em
 *   data/dead-source-state.json (atômico) entre restarts.
 */

export interface DeadSourceSummary {
  deadMovie: number;
  deadSeries: number;
  deadTotal: number;
  suspects: number;
  universe: number;
  lastCycleAt: number | null;
  lastChecked: number;
  lastNewDead: number;
  lastResurrected: number;
  degradation: boolean;
  degradationReason?: string;
}

interface DeadSourceState {
  version: 1;
  cursor: number;
  entries: Record<string, DeadEntryState>;
  universe: number;
  lastCycleAt: number | null;
  lastCycle: {
    checked: number;
    alive: number;
    dead: number;
    inconclusive: number;
    newDead: number;
    resurrected: number;
    catastrophe: boolean;
  } | null;
  degradation: { since: number; reason: string } | null;
}

// Mesmo diretório runtime do sync de catálogo (frente B): a dead list
// precisa cair onde GET /api/available-tmdb-ids lê.
const DATA_DIR =
  process.env.CATALOG_RUNTIME_DIR?.trim() || path.join(process.cwd(), "data");
const DEAD_LIST_PATH = path.join(DATA_DIR, "dead-source-ids.json");
const STATE_PATH = path.join(DATA_DIR, "dead-source-state.json");
const SNAPSHOT_PATHS = [
  path.join(process.cwd(), "data", "available-tmdb-ids.json"),
  path.join(process.cwd(), "public", "data", "available-tmdb-ids.json"),
];
const RUNTIME_IDS_PATH = path.join(DATA_DIR, "available-tmdb-ids.runtime.json");

const CYCLE_INTERVAL_MS = Math.max(
  5 * 60 * 1000,
  Number(process.env.DEAD_SOURCE_INTERVAL_MS) || 30 * 60 * 1000
);
const BATCH_SIZE = Math.min(200, Math.max(5, Number(process.env.DEAD_SOURCE_BATCH) || 60));
const PROBE_CONCURRENCY = 2;
const LIVE_CHECK_TIMEOUT_MS = 6000;
/** Catálogo Encontrei abaixo desta fração do snapshot = colapso/outage. */
const CATALOG_COLLAPSE_RATIO = 0.4;

function isPrimaryInstance(): boolean {
  // Mesma convenção PM2 do Sentinela (adminSentinel.isPrimaryInstance);
  // replicada aqui para não criar ciclo de import (o Sentinela lê o
  // resumo deste serviço).
  const instance = process.env.NODE_APP_INSTANCE;
  return instance === undefined || instance === "0";
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonFile(filePath: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function collectIds(raw: any, into: Set<number>): void {
  const push = (value: any) => {
    const id = Number(value);
    if (Number.isInteger(id) && id > 0) into.add(id);
  };
  if (Array.isArray(raw)) raw.forEach(push);
  else if (raw && typeof raw === "object") {
    for (const key of ["ids", "movieIds", "seriesIds", "movie", "series", "deadMovieIds", "deadSeriesIds"]) {
      if (Array.isArray(raw[key])) raw[key].forEach(push);
    }
  }
}

/** Universo da home: snapshot + runtime (se existir). */
function loadUniverse(): {
  ids: number[];
  snapshotCatalogSize: number;
  /** Tipos conhecidos pelo snapshot runtime tipado (movieIds/seriesIds). */
  runtimeTypes: Map<number, Set<DeadSourceType>>;
} {
  const ids = new Set<number>();
  let snapshotCatalogSize = 0;
  for (const snapshotPath of SNAPSHOT_PATHS) {
    const raw = readJsonFile(snapshotPath);
    if (!raw) continue;
    collectIds(raw, ids);
    const stats = raw.stats || {};
    snapshotCatalogSize =
      (Number(stats.movies) || 0) + (Number(stats.series) || 0) || ids.size;
    break;
  }
  const runtimeTypes = new Map<number, Set<DeadSourceType>>();
  const runtime = readJsonFile(RUNTIME_IDS_PATH);
  if (runtime) {
    collectIds(runtime, ids);
    const typed: Array<[DeadSourceType, any]> = [
      ["movie", runtime.movieIds ?? runtime.movie],
      ["series", runtime.seriesIds ?? runtime.series],
    ];
    for (const [type, list] of typed) {
      if (!Array.isArray(list)) continue;
      for (const value of list) {
        const id = Number(value);
        if (!Number.isInteger(id) || id <= 0) continue;
        const set = runtimeTypes.get(id) || new Set<DeadSourceType>();
        set.add(type);
        runtimeTypes.set(id, set);
      }
    }
  }
  return { ids: Array.from(ids).sort((a, b) => a - b), snapshotCatalogSize, runtimeTypes };
}

function loadState(): DeadSourceState {
  const raw = readJsonFile(STATE_PATH);
  if (raw && raw.version === 1 && raw.entries && typeof raw.entries === "object") {
    return {
      version: 1,
      cursor: Number(raw.cursor) || 0,
      entries: raw.entries,
      universe: Number(raw.universe) || 0,
      lastCycleAt: typeof raw.lastCycleAt === "number" ? raw.lastCycleAt : null,
      lastCycle: raw.lastCycle || null,
      degradation: raw.degradation || null,
    };
  }
  return {
    version: 1,
    cursor: 0,
    entries: {},
    universe: 0,
    lastCycleAt: null,
    lastCycle: null,
    degradation: null,
  };
}

function summaryFromState(state: DeadSourceState): DeadSourceSummary {
  const lists = buildDeadLists(state.entries);
  return {
    deadMovie: lists.movie.length,
    deadSeries: lists.series.length,
    deadTotal: lists.movie.length + lists.series.length,
    suspects: countSuspects(state.entries),
    universe: state.universe,
    lastCycleAt: state.lastCycleAt,
    lastChecked: state.lastCycle?.checked || 0,
    lastNewDead: state.lastCycle?.newDead || 0,
    lastResurrected: state.lastCycle?.resurrected || 0,
    degradation: Boolean(state.degradation),
    ...(state.degradation ? { degradationReason: state.degradation.reason } : {}),
  };
}

// Resumo lido do arquivo de estado (cache por mtime+size): a instância
// secundária enxerga o mesmo número da primária sem Firestore.
let summaryCache: { mtimeMs: number; size: number; summary: DeadSourceSummary } | null = null;

export function getDeadSourceSummary(): DeadSourceSummary | null {
  try {
    const stat = fs.statSync(STATE_PATH);
    if (summaryCache && summaryCache.mtimeMs === stat.mtimeMs && summaryCache.size === stat.size) {
      return summaryCache.summary;
    }
    const summary = summaryFromState(loadState());
    summaryCache = { mtimeMs: stat.mtimeMs, size: stat.size, summary };
    return summary;
  } catch {
    return null; // nenhum ciclo rodou ainda — sem número inventado
  }
}

/** Classificação de tipo + presença em catálogo local (zero rede). */
function catalogPresence(id: number): { movie: boolean; series: boolean; channelError: boolean } {
  let movie = false;
  let series = false;
  let channelError = false;
  const attempt = (fn: () => boolean): boolean => {
    try {
      return fn();
    } catch {
      channelError = true;
      return false;
    }
  };
  movie =
    attempt(() => getEncontreiMovieIndex().has(id)) ||
    attempt(() => getVizerMovieIndex().has(id)) ||
    attempt(() => Boolean(getSaimoStore()?.findMovie(id))) ||
    attempt(() => Boolean(getAnidigitalStore()?.movieIndex.has(id)));
  series =
    attempt(() => getEncontreiSeriesSeasonsIndex().has(id)) ||
    attempt(() => getVizerSeriesSeasonsIndex().has(id)) ||
    attempt(() => Boolean(getSaimoStore()?.seriesSeasonsIndex.has(id))) ||
    attempt(() => Boolean(getAnidigitalStore()?.seriesSeasonsIndex.has(id)));
  return { movie, series, channelError };
}

function presenceHintListed(id: number, type: DeadSourceType): boolean {
  try {
    const presence =
      type === "movie"
        ? getPlaybackCataloguePresence(id)
        : getPlaybackCataloguePresence(id, 1, 1);
    return Object.values(presence || {}).some((hint: any) => hint?.listed);
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const jitter = (min: number, max: number) => min + Math.random() * (max - min);

async function liveCheckWithTimeout(fn: () => Promise<boolean>): Promise<boolean | null> {
  // null = timeout/erro nosso: transitório, nunca prova de ausência.
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LIVE_CHECK_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Sondagem leve de um título: catálogo/hints primeiro (sem rede); só
 * ausente de tudo passa pelos checks VIP/Watch existentes. Qualquer
 * canal indisponível (erro de store, breaker do Encontrei, timeout do
 * check) rebaixa "sem fonte" para inconclusivo.
 */
async function probeTitle(
  id: number,
  type: DeadSourceType,
  presence: { movie: boolean; series: boolean; channelError: boolean }
): Promise<ProbeOutcome> {
  if (type === "movie" ? presence.movie : presence.series) return "alive";
  if (presenceHintListed(id, type)) return "alive";

  // Ausente dos catálogos: checks leves ao vivo (com jitter entre eles
  // para não martelar upstream; caches dos checks absorvem repetição).
  await sleep(jitter(250, 750));
  let sawTransient = presence.channelError;
  if (type === "movie") {
    const vip = await liveCheckWithTimeout(() => checkVipMovieState(id));
    if (vip === true) return "alive";
    if (vip === null) sawTransient = true;
    await sleep(jitter(250, 750));
    const watch = await liveCheckWithTimeout(() => checkWatchPlayerMovieState(id));
    if (watch === true) return "alive";
    if (watch === null) sawTransient = true;
  } else {
    const vip = await liveCheckWithTimeout(() => checkVipSeasonState(id, 1));
    if (vip === true) return "alive";
    if (vip === null) sawTransient = true;
  }

  if (sawTransient) return "inconclusive";
  try {
    // Breaker do Encontrei ativo: sync/lookup degradado, ausência não é prova.
    if (getEncontreiResolverStatus().breakerActive) return "inconclusive";
  } catch {
    return "inconclusive";
  }
  return "dead";
}

export type DeadSourceDegradationHandler = (
  summary: DeadSourceSummary
) => void | Promise<void>;

let cycleRunning = false;
let degradationHandler: DeadSourceDegradationHandler | null = null;

async function notifyDegradation(summary: DeadSourceSummary): Promise<void> {
  if (!degradationHandler) return;
  try {
    await degradationHandler(summary);
  } catch (err) {
    console.warn("[DeadSource] Falha ao reportar degradação ao Byte:", err);
  }
}

/** Um ciclo de revalidação. Exportado para teste manual; sem rota/UI. */
export async function runDeadSourceCycle(now = Date.now()): Promise<DeadSourceSummary | null> {
  if (!isPrimaryInstance() || cycleRunning) return getDeadSourceSummary();
  cycleRunning = true;
  try {
    const state = loadState();
    const { ids, snapshotCatalogSize, runtimeTypes } = loadUniverse();
    state.universe = ids.length;

    const finish = async (
      degradationReason: string | null,
      cycle: DeadSourceState["lastCycle"]
    ): Promise<DeadSourceSummary> => {
      state.lastCycleAt = now;
      state.lastCycle = cycle;
      state.degradation = degradationReason
        ? { since: state.degradation?.since || now, reason: degradationReason }
        : null;
      atomicWriteJson(STATE_PATH, state);
      summaryCache = null;
      const summary = summaryFromState(state);
      await notifyDegradation(summary);
      return summary;
    };

    if (ids.length === 0) {
      console.warn("[DeadSource] Snapshot de IDs ilegível/vazio — ciclo inconclusivo.");
      return finish("snapshot de IDs da home ilegível ou vazio", {
        checked: 0, alive: 0, dead: 0, inconclusive: 1, newDead: 0, resurrected: 0, catastrophe: false,
      });
    }

    loadCatalogs();
    const encStatus = getEncontreiCatalogStatus();
    const encSize = encStatus.movies + encStatus.series;
    if (snapshotCatalogSize > 0 && encSize < snapshotCatalogSize * CATALOG_COLLAPSE_RATIO) {
      console.warn(
        `[DeadSource] Catálogo Encontrei colapsado (${encSize} vs snapshot ${snapshotCatalogSize}) — ciclo inconclusivo, sem strikes.`
      );
      return finish(
        `catálogo Encontrei colapsado (${encSize} títulos vs ${snapshotCatalogSize} do snapshot)`,
        { checked: 0, alive: 0, dead: 0, inconclusive: 1, newDead: 0, resurrected: 0, catastrophe: true }
      );
    }

    const batch = selectCycleBatch(ids, state.entries, state.cursor, BATCH_SIZE, now);
    state.cursor = batch.nextCursor;

    // Tarefas: prioritárias (suspeito/morto devido) + varredura. Na
    // varredura, os tipos vêm dos catálogos e de entradas rastreadas;
    // tipo desconhecido (sumiu de tudo) sonda filme E série — cada
    // lista só recebe o título se aquele tipo falhar de forma definitiva.
    const tasks = new Map<string, { type: DeadSourceType; id: number }>();
    for (const key of batch.priorityKeys) {
      const parsed = parseDeadEntryKey(key);
      if (parsed) tasks.set(key, parsed);
    }
    const presenceById = new Map<number, ReturnType<typeof catalogPresence>>();
    const presenceOf = (id: number) => {
      let presence = presenceById.get(id);
      if (!presence) {
        presence = catalogPresence(id);
        presenceById.set(id, presence);
      }
      return presence;
    };
    for (const id of batch.sweepIds) {
      const presence = presenceOf(id);
      const types = new Set<DeadSourceType>();
      if (presence.movie) types.add("movie");
      if (presence.series) types.add("series");
      if (state.entries[deadEntryKey("movie", id)]) types.add("movie");
      if (state.entries[deadEntryKey("series", id)]) types.add("series");
      runtimeTypes.get(id)?.forEach((type) => types.add(type));
      if (types.size === 0) {
        types.add("movie");
        types.add("series");
      }
      types.forEach((type) => tasks.set(deadEntryKey(type, id), { type, id }));
    }

    const taskList = Array.from(tasks.entries());
    const outcomes = new Map<string, ProbeOutcome>();
    let nextTask = 0;
    const worker = async () => {
      while (nextTask < taskList.length) {
        const [key, task] = taskList[nextTask++];
        outcomes.set(key, await probeTitle(task.id, task.type, presenceOf(task.id)));
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(PROBE_CONCURRENCY, taskList.length) }, worker)
    );

    const counts = { checked: outcomes.size, alive: 0, dead: 0, inconclusive: 0 };
    outcomes.forEach((outcome) => counts[outcome]++);
    const verdict = evaluateCycleCatastrophe(counts);

    let newDead = 0;
    let resurrected = 0;
    const applyOne = (key: string, outcome: ProbeOutcome, admit: boolean) => {
      const result = applyProbeOutcome(state.entries[key], outcome, now, {
        admitToDeadList: admit,
      });
      if (result.entry) state.entries[key] = result.entry;
      else delete state.entries[key];
      if (result.becameDead) newDead++;
      if (result.resurrected) resurrected++;
    };

    // Evidência de fonte viva sempre vale (ressurreição), mesmo em
    // ciclo catastrófico; strikes do ciclo catastrófico são descartados.
    outcomes.forEach((outcome, key) => {
      if (outcome === "alive") applyOne(key, outcome, true);
      else if (outcome === "inconclusive" && !verdict.catastrophe) applyOne(key, outcome, true);
    });
    if (!verdict.catastrophe) {
      // Mortos definitivos: suspeitos mais antigos entram primeiro,
      // respeitando o teto de novos mortos do ciclo.
      const deadKeys = taskList
        .map(([key]) => key)
        .filter((key) => outcomes.get(key) === "dead")
        .sort(
          (a, b) =>
            (state.entries[a]?.firstStrikeAt || now) - (state.entries[b]?.firstStrikeAt || now)
        );
      for (const key of deadKeys) {
        const prev = state.entries[key];
        const wouldBecomeDead =
          !prev?.deadSince && (prev?.strikes || 0) + 1 >= DEAD_STRIKES_TO_CONFIRM &&
          (!prev || now - prev.lastStrikeAt >= DEAD_MIN_STRIKE_GAP_MS);
        applyOne(key, "dead", !wouldBecomeDead || newDead < DEAD_MAX_NEW_PER_CYCLE);
      }
    }

    // Contrato: dead list atômica, só regrava se mudou (ou não existe).
    const lists = buildDeadLists(state.entries);
    const previous = readJsonFile(DEAD_LIST_PATH);
    const unchanged =
      previous &&
      JSON.stringify(previous.movie || []) === JSON.stringify(lists.movie) &&
      JSON.stringify(previous.series || []) === JSON.stringify(lists.series);
    if (!unchanged) {
      atomicWriteJson(DEAD_LIST_PATH, {
        movie: lists.movie,
        series: lists.series,
        updatedAt: new Date(now).toISOString(),
      });
    }

    if (verdict.catastrophe) {
      console.warn(
        `[DeadSource] Guarda anti-catástrofe: ${counts.dead}/${verdict.conclusive} falhas definitivas na amostra — provável outage upstream, strikes descartados.`
      );
    } else if (newDead > 0 || resurrected > 0) {
      console.log(
        `[DeadSource] Ciclo: ${counts.checked} sondados, ${newDead} fonte(s) morta(s) removida(s) da home, ${resurrected} ressuscitada(s); dead list: ${lists.movie.length} filmes + ${lists.series.length} séries.`
      );
    }

    return finish(
      verdict.catastrophe
        ? `falhas definitivas em ${Math.round(verdict.deadRatio * 100)}% da amostra (${counts.dead}/${verdict.conclusive}) — provável outage upstream`
        : null,
      { ...counts, newDead, resurrected, catastrophe: verdict.catastrophe }
    );
  } catch (err) {
    console.warn("[DeadSource] Falha no ciclo de revalidação:", err);
    return getDeadSourceSummary();
  } finally {
    cycleRunning = false;
  }
}

/**
 * Liga a revalidação periódica (só primária). O handler de degradação
 * é injetado pelo server.ts (Byte/Sentinela) para não criar ciclo de
 * import; ele é chamado a cada ciclo com o resumo — degradação ativa
 * mantém o alerta vivo, ciclo limpo limpa o episódio.
 */
export function startDeadSourceRevalidation(
  onDegradation?: DeadSourceDegradationHandler
): void {
  if (process.env.DEAD_SOURCE_DISABLE === "1") {
    console.log("[DeadSource] Revalidação de fonte morta desligada (DEAD_SOURCE_DISABLE=1).");
    return;
  }
  if (!isPrimaryInstance()) {
    console.log("[DeadSource] Instância secundária — revalidação só na primária.");
    return;
  }
  degradationHandler = onDegradation || null;
  console.log(
    `[DeadSource] Revalidação de fonte morta da home: lote ${BATCH_SIZE} a cada ${Math.round(CYCLE_INTERVAL_MS / 60000)} min (só primária).`
  );
  const schedule = (delayMs: number) => {
    const timer = setTimeout(() => {
      runDeadSourceCycle()
        .catch((err) => console.warn("[DeadSource] Falha no ciclo:", err))
        .finally(() => schedule(CYCLE_INTERVAL_MS * jitter(0.85, 1.15)));
    }, delayMs);
    timer.unref?.();
  };
  // Primeiro ciclo após o boot assentar (catálogos/caches quentes).
  schedule(3 * 60 * 1000 + jitter(0, 60 * 1000));
}
