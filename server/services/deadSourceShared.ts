/**
 * Lógica pura da revalidação de fonte morta da home (Byte, letra J):
 * decisão morto/transitório, dupla confirmação em ciclos distintos,
 * ressurreição, seleção de amostra e guarda anti-catástrofe.
 * Sem I/O — testável isolado. Estado/efeitos vivem em
 * deadSourceRevalidation.ts.
 *
 * Verdade na interface: transitório (timeout/403/429/5xx, breaker,
 * catálogo indisponível) NUNCA conta como morto. Um título só entra na
 * dead list após 2 falhas definitivas ("sem fonte confirmada" em todos
 * os canais leves consultados, ou 404/410) separadas no tempo; se a
 * fonte reaparecer, sai da lista automaticamente (ressurreição).
 */

export type DeadSourceType = "movie" | "series";

/** Resultado de uma sondagem leve de um título. */
export type ProbeOutcome = "alive" | "dead" | "inconclusive";

/**
 * Estado persistido de um título suspeito/morto. Título vivo sem strike
 * não tem entrada (a varredura round-robin cobre a re-checagem).
 */
export interface DeadEntryState {
  /** Falhas definitivas contadas (ciclos distintos). */
  strikes: number;
  firstStrikeAt: number;
  lastStrikeAt: number;
  /** Última sondagem (qualquer resultado conclusivo ou não). */
  lastCheckedAt: number;
  /** Presente = está na dead list desde este instante. */
  deadSince?: number;
}

export const DEAD_STRIKES_TO_CONFIRM = 2;
/** Strikes precisam estar separados por pelo menos isto (ciclos distintos de verdade). */
export const DEAD_MIN_STRIKE_GAP_MS = 6 * 60 * 60 * 1000;
/** Suspeito inconclusivo pode ser re-sondado após este intervalo. */
export const DEAD_INCONCLUSIVE_RECHECK_MS = 60 * 60 * 1000;
/** Morto é re-checado neste ritmo para ressurreição automática. */
export const DEAD_RESURRECT_RECHECK_MS = 24 * 60 * 60 * 1000;
/** Teto de entradas novas na dead list por ciclo (anti-remoção em massa). */
export const DEAD_MAX_NEW_PER_CYCLE = 25;
/**
 * Guarda anti-catástrofe: se uma fração enorme da amostra conclusiva
 * falhar de uma vez, é provável outage upstream (catálogo/checks fora),
 * não dezenas de títulos morrendo juntos — o ciclo não conta strikes,
 * só alerta (degradação). Amostra conclusiva mínima evita trip por ruído.
 */
export const DEAD_CATASTROPHE_MIN_SAMPLE = 10;
export const DEAD_CATASTROPHE_DEAD_RATIO = 0.35;

export function deadEntryKey(type: DeadSourceType, id: number): string {
  return `${type}:${id}`;
}

export function parseDeadEntryKey(key: string): { type: DeadSourceType; id: number } | null {
  const sep = key.indexOf(":");
  if (sep <= 0) return null;
  const type = key.slice(0, sep);
  const id = Number(key.slice(sep + 1));
  if ((type !== "movie" && type !== "series") || !Number.isInteger(id) || id <= 0) return null;
  return { type, id };
}

/**
 * Classifica um status HTTP de sondagem leve: 404/410 = fonte sumiu
 * (definitivo); 403/429/5xx/sem resposta (0 = timeout/rede) =
 * transitório, nunca conta; 2xx/3xx = respondeu (vivo/inconclusivo a
 * critério do chamador — aqui, vivo).
 */
export function classifyHttpStatus(status: number): ProbeOutcome {
  if (status === 404 || status === 410) return "dead";
  if (status >= 200 && status < 400) return "alive";
  return "inconclusive"; // 0, 401, 403, 408, 429, 5xx e qualquer outro
}

export interface ApplyOutcomeResult {
  /** Nova entrada, ou null se o título não precisa mais ser rastreado. */
  entry: DeadEntryState | null;
  /** Strike definitivo foi contado neste resultado. */
  counted: boolean;
  /** Entrou na dead list agora. */
  becameDead: boolean;
  /** Estava morto e a fonte reapareceu. */
  resurrected: boolean;
}

export interface ApplyOutcomeOptions {
  strikesToConfirm?: number;
  minStrikeGapMs?: number;
  /**
   * false = teto de novos mortos do ciclo atingido: o strike conta, mas
   * a entrada na dead list espera o próximo ciclo (nunca remove em massa).
   */
  admitToDeadList?: boolean;
}

/**
 * Aplica o resultado de uma sondagem ao estado do título.
 * - alive: limpa strikes; se estava morto, ressuscita.
 * - inconclusive: não conta, não limpa — só registra a checagem.
 * - dead: conta strike se separado do anterior pelo gap mínimo (dupla
 *   confirmação em ciclos distintos); ao atingir o limiar, entra na
 *   dead list (respeitando o teto do ciclo).
 */
export function applyProbeOutcome(
  prev: DeadEntryState | undefined | null,
  outcome: ProbeOutcome,
  now: number,
  opts: ApplyOutcomeOptions = {}
): ApplyOutcomeResult {
  const strikesToConfirm = opts.strikesToConfirm ?? DEAD_STRIKES_TO_CONFIRM;
  const minStrikeGapMs = opts.minStrikeGapMs ?? DEAD_MIN_STRIKE_GAP_MS;

  if (outcome === "alive") {
    return {
      entry: null,
      counted: false,
      becameDead: false,
      resurrected: Boolean(prev?.deadSince),
    };
  }

  if (outcome === "inconclusive") {
    if (!prev) return { entry: null, counted: false, becameDead: false, resurrected: false };
    return {
      entry: { ...prev, lastCheckedAt: now },
      counted: false,
      becameDead: false,
      resurrected: false,
    };
  }

  // outcome === "dead" (falha definitiva)
  if (prev?.deadSince) {
    // Já morto e continua sem fonte: só atualiza a checagem.
    return {
      entry: { ...prev, lastCheckedAt: now },
      counted: false,
      becameDead: false,
      resurrected: false,
    };
  }
  if (prev && now - prev.lastStrikeAt < minStrikeGapMs) {
    // Mesmo episódio/janela do strike anterior: não é confirmação
    // independente, não conta (transitório longo não vira morto).
    return {
      entry: { ...prev, lastCheckedAt: now },
      counted: false,
      becameDead: false,
      resurrected: false,
    };
  }
  const strikes = (prev?.strikes || 0) + 1;
  const entry: DeadEntryState = {
    strikes,
    firstStrikeAt: prev?.firstStrikeAt || now,
    lastStrikeAt: now,
    lastCheckedAt: now,
  };
  const becameDead = strikes >= strikesToConfirm && opts.admitToDeadList !== false;
  if (becameDead) entry.deadSince = now;
  return { entry, counted: true, becameDead, resurrected: false };
}

/** Suspeito/morto está devido para re-sondagem neste ciclo? */
export function isEntryDue(entry: DeadEntryState, now: number): boolean {
  if (entry.deadSince) return now - entry.lastCheckedAt >= DEAD_RESURRECT_RECHECK_MS;
  // Suspeito: confirmação só após o gap entre strikes e, se a última
  // checagem foi inconclusiva recente, espera o recheck curto.
  return (
    now - entry.lastStrikeAt >= DEAD_MIN_STRIKE_GAP_MS &&
    now - entry.lastCheckedAt >= DEAD_INCONCLUSIVE_RECHECK_MS
  );
}

export interface CycleOutcomeCounts {
  checked: number;
  alive: number;
  dead: number;
  inconclusive: number;
}

export interface CatastropheVerdict {
  catastrophe: boolean;
  /** Fração de falhas definitivas entre os resultados conclusivos. */
  deadRatio: number;
  conclusive: number;
}

/**
 * Guarda anti-catástrofe do ciclo: fração enorme de falhas definitivas
 * na amostra = provável outage upstream. Nesse caso o chamador descarta
 * os strikes do ciclo (ressurreições continuam valendo: evidência de
 * fonte viva é sempre verdade) e só alerta a degradação.
 */
export function evaluateCycleCatastrophe(counts: CycleOutcomeCounts): CatastropheVerdict {
  const conclusive = counts.alive + counts.dead;
  const deadRatio = conclusive > 0 ? counts.dead / conclusive : 0;
  return {
    catastrophe:
      conclusive >= DEAD_CATASTROPHE_MIN_SAMPLE && deadRatio > DEAD_CATASTROPHE_DEAD_RATIO,
    deadRatio,
    conclusive,
  };
}

export interface BatchSelection {
  /** Chaves "movie:id"/"series:id" prioritárias devidas (suspeito/morto). */
  priorityKeys: string[];
  /** IDs da varredura round-robin deste ciclo. */
  sweepIds: number[];
  /** Cursor para o próximo ciclo (índice em ids ordenados). */
  nextCursor: number;
}

/**
 * Seleciona a amostra do ciclo: primeiro suspeitos/mortos devidos
 * (mais antigos primeiro, teto de metade do lote para a varredura nunca
 * travar), depois IDs da varredura round-robin a partir do cursor
 * persistido, pulando quem já entrou como prioritário.
 */
export function selectCycleBatch(
  ids: number[],
  entries: Record<string, DeadEntryState>,
  cursor: number,
  batchSize: number,
  now: number
): BatchSelection {
  const size = Math.max(1, Math.floor(batchSize) || 1);
  const due: Array<{ key: string; since: number }> = [];
  for (const key of Object.keys(entries)) {
    const entry = entries[key];
    if (entry && isEntryDue(entry, now)) {
      due.push({ key, since: entry.deadSince || entry.lastStrikeAt });
    }
  }
  due.sort((a, b) => a.since - b.since);
  const priorityKeys = due.slice(0, Math.ceil(size / 2)).map((d) => d.key);
  const priorityIds = new Set<number>();
  for (const key of priorityKeys) {
    const parsed = parseDeadEntryKey(key);
    if (parsed) priorityIds.add(parsed.id);
  }

  const sweepIds: number[] = [];
  let nextCursor = ids.length > 0 ? ((cursor % ids.length) + ids.length) % ids.length : 0;
  let scanned = 0;
  while (sweepIds.length + priorityKeys.length < size && scanned < ids.length) {
    const id = ids[nextCursor];
    nextCursor = (nextCursor + 1) % ids.length;
    scanned++;
    if (priorityIds.has(id)) continue;
    sweepIds.push(id);
  }
  return { priorityKeys, sweepIds, nextCursor };
}

/** Dead list do contrato a partir das entradas confirmadas. */
export function buildDeadLists(entries: Record<string, DeadEntryState>): {
  movie: number[];
  series: number[];
} {
  const movie: number[] = [];
  const series: number[] = [];
  for (const key of Object.keys(entries)) {
    const entry = entries[key];
    if (!entry?.deadSince) continue;
    const parsed = parseDeadEntryKey(key);
    if (!parsed) continue;
    (parsed.type === "movie" ? movie : series).push(parsed.id);
  }
  movie.sort((a, b) => a - b);
  series.sort((a, b) => a - b);
  return { movie, series };
}

export function countSuspects(entries: Record<string, DeadEntryState>): number {
  let count = 0;
  for (const key of Object.keys(entries)) {
    const entry = entries[key];
    if (entry && !entry.deadSince && entry.strikes > 0) count++;
  }
  return count;
}
