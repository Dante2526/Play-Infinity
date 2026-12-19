export type CatalogueMediaSource = { fileId: string; source: 'encontrei' | 'vizer' | 'direct'; audio: string };
/** Sinal explícito de transitório das camadas de baixo (breaker aberto,
 * rate-limit, fila cheia): busy ≠ ausência — nunca autoriza descer de
 * camada de áudio (dublado → legendado) em silêncio. */
export type PoolBusy = { busy: true };
export type PoolResolveResult = string | null | PoolBusy;
export type PoolProbeResult = boolean | PoolBusy;
/** Resultado detalhado da seleção: `transient=true` = busy/orçamento/
 * teto com cópia ainda desconhecida (não prova ausência — retry mede
 * o resto, pois as inválidas são penalizadas na ordenação);
 * `selected=null, transient=false` = todas as cópias medidas ou já
 * conhecidas inválidas, ou nenhuma cópia no catálogo (definitivo). */
export type PoolSelectOutcome<T> = { selected: T | null; transient: boolean };
export const isPoolBusy = (value: unknown): value is PoolBusy =>
  !!value && typeof value === 'object' && (value as PoolBusy).busy === true;

/**
 * Erro de resolve/probe é transitório (busy) ou definitivo (fonte morta)?
 * Transitório: fila/breaker/rate-limit (429), 5xx, timeout/abort e rede —
 * nenhum prova ausência da fonte. Definitivo: 401/403/404/410 e erros de
 * conteúdo (arquivo removido, sem fonte HLS) seguem inválidos.
 */
export function isPoolTransientFailure(err: unknown): boolean {
  const e = err as { busy?: unknown; transient?: unknown; status?: unknown; code?: unknown;
    name?: unknown; message?: unknown; cause?: { code?: unknown } } | null;
  if (!e || typeof e !== 'object') return false;
  if (e.busy === true || e.transient === true) return true;
  const status = typeof e.status === 'number' ? e.status : null;
  if (status !== null) return status === 408 || status === 425 || status === 429 ||
    (status >= 500 && status <= 599);
  const code = String(e.cause?.code || e.code || '');
  if (code === 'circuit_open' || code === 'busy' || code === 'rate_limited') return true;
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_)/.test(code)) return true;
  const name = String(e.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  const message = String(e.message || '');
  if (/ocupado|\bbusy\b|circuit[_ ]open|rate.?limit|PoW não convergiu/i.test(message)) return true;
  const embedded = message.match(/\((\d{3})\)/) || message.match(/HTTP (\d{3})\b/);
  if (embedded) {
    const embeddedStatus = Number(embedded[1]);
    return embeddedStatus === 408 || embeddedStatus === 425 || embeddedStatus === 429 ||
      (embeddedStatus >= 500 && embeddedStatus <= 599);
  }
  return err instanceof TypeError && /fetch failed|network/i.test(message);
}

type Measurement = { valid: boolean; latencyMs: number; directUrl: string | null; checkedAt: number;
  /** Transitório (admissão/breaker/429/5xx/timeout/rede): NÃO é fonte
   * inválida — não penaliza, não cacheia como negativo e não autoriza
   * trocar de camada de áudio. */
  busy?: boolean };
type Stats = { active: number; failures: number; cooldown: number; latencyMs: number; touched: number };
const audioPriority = (audio: string) => /dublad|nacional|portugu|pt[-_ ]?br/i.test(audio) ? 0 : audio ? 2 : 1;

/** Measurements and active proxied requests belong to THIS PM2 worker. They
 * estimate our path to a file, never the provider's private/global server load. */
export function createMediaSourcePool(options: {
  resolve: (fileId: string, refresh?: boolean) => Promise<PoolResolveResult>;
  probe: (url: string, signal: AbortSignal) => Promise<PoolProbeResult>;
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
  /** Hedged selection (MixDrop/StreamTape): depois da PRIMEIRA cópia
   * válida, espera só esta janela de graça por uma cópia melhor em vez de
   * esperar a mais lenta (timeout de 8s). Dentro da janela vale a cópia
   * mais rápida/melhor score; fora dela, quem chegou primeiro. */
  graceMs?: number;
  /** Candidatos medidos em paralelo por onda numa camada de áudio
   * (melhor score prévio primeiro). Não se aplica ao caminho
   * serial-cold do Byse. */
  maxCandidates?: number;
  /** Teto de cópias medidas por chamada numa camada (ondas de
   * maxCandidates). Atingido com cópia desconhecida restante, a
   * seleção é transitória (não desce de áudio); o retry mede o resto
   * e só desce com todas medidas/conhecidas inválidas. Padrão 24. */
  maxCandidatesTotal?: number;
  /** Orçamento de tempo p/ iniciar novas ondas na mesma camada.
   * Estourado com cópias ainda não medidas = transitório (null/retry),
   * nunca descer de camada sem medir. Padrão 10s. */
  tierBudgetMs?: number;
  /** TTL do ticket preparado (health/resolve → iframe) via prepare(). */
  preparedTtlMs?: number;
  /** Resolving a cold fileId is expensive (Byse PoW): never resolve cold
   * candidates in parallel. Providers without that cost (MixDrop,
   * StreamTape) leave this off and keep the full parallel measurement —
   * racing copies and picking the fastest verified one is correct there. */
  expensiveColdResolution?: boolean;
  /** Espera curta por slot de admissão antes de declarar busy. Padrão 2,5s. */
  admissionWaitMs?: number;
  /** Após o timeout da medição, o slot de admissão continua ocupado até o
   * trabalho órfão (resolve/probe que ignorou o abort) terminar — senão o
   * teto de concorrência vaza sob carga. Este é o teto dessa espera extra
   * (trabalho pendurado pra sempre não pode travar a admissão). Padrão:
   * min(timeoutMs, 15s). */
  orphanGraceMs?: number;
}) {
  const now = options.now || Date.now;
  const stats = new Map<string, Stats>();
  const cache = new Map<string, Measurement>();
  const pending = new Map<string, Promise<Measurement>>();
  type Selected = CatalogueMediaSource & { directUrl: string };
  const prepared = new Map<string, { selected: Selected; expiresAt: number }>();
  let probing = 0, sequence = 0;
  const admissionWaiters: Array<() => void> = [];
  function releaseAdmission() {
    probing--;
    const next = admissionWaiters.shift();
    if (next) next();
  }
  async function acquireAdmission(): Promise<boolean> {
    if (probing < 6) { probing++; return true; }
    const waitMs = Math.max(0, options.admissionWaitMs ?? 2500);
    // Fila com teto: além dele é busy imediato, não memória/fila
    // crescendo sem limite sob rajada de seleções simultâneas.
    if (!waitMs || admissionWaiters.length >= 64) return false;
    return new Promise<boolean>(resolve => {
      let settled = false;
      const waiter = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        probing++;
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = admissionWaiters.indexOf(waiter);
        if (idx >= 0) admissionWaiters.splice(idx, 1);
        resolve(false);
      }, waitMs);
      admissionWaiters.push(waiter);
    });
  }
  function entry(id: string) {
    let value = stats.get(id);
    if (!value) {
      if (stats.size >= 1000) {
        const evict = [...stats].find(([, value]) => value.active === 0)?.[0];
        if (evict) { stats.delete(evict); cache.delete(evict); }
      }
      value = { active: 0, failures: 0, cooldown: 0, latencyMs: 1000, touched: now() };
      if (stats.size < 1000) stats.set(id, value);
    }
    value.touched = now(); return value;
  }
  function report(id: string, ok: boolean, latencyMs?: number) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return;
    const value = entry(id);
    if (ok) {
      value.failures = Math.max(0, value.failures - 1); value.cooldown = 0;
      if (latencyMs !== undefined) value.latencyMs = value.latencyMs * .6 + Math.max(1, latencyMs) * .4;
    } else {
      value.failures = Math.min(5, value.failures + 1); value.cooldown = now() + 15000;
      cache.delete(id);
      // Ticket preparado apontando pra cópia que acabou de falhar não pode
      // ser entregue ao iframe.
      for (const [key, ticket] of prepared) if (ticket.selected.fileId === id) prepared.delete(key);
    }
  }
  const probe = options.probe;
  async function measure(id: string): Promise<Measurement> {
    const cached = cache.get(id);
    if (cached && now() - cached.checkedAt < (cached.valid ? (options.ttlMs ?? 30000) : 5000)) return cached;
    if (pending.has(id)) return pending.get(id)!;
    // Admission control: fila curta por slot; cheia de verdade = busy
    // (transitório), nunca "fonte inválida" — antes isso penalizava a
    // cópia, cacheava negativo e derrubava a seleção pra camada de
    // áudio errada/502 mesmo com fonte boa na camada certa.
    let orphanDone: Promise<void> | undefined;
    const request = (async (): Promise<Measurement> => {
      if (!(await acquireAdmission())) {
        return { valid: false, busy: true, directUrl: null, latencyMs: 0, checkedAt: now() };
      }
      const admitted = measureAdmitted(id);
      orphanDone = admitted.done;
      return admitted.request;
    })();
    pending.set(id, request);
    try { return await request; } finally {
      // Timeout da medição não apaga o pending enquanto o trabalho órfão
      // ainda roda: uma nova medição do mesmo id junta-se a este resultado
      // (busy) em vez de disparar resolve/probe duplicado por cima.
      const clearPending = () => { if (pending.get(id) === request) pending.delete(id); };
      if (orphanDone) void orphanDone.then(clearPending, clearPending);
      else clearPending();
    }
  }
  function measureAdmitted(id: string): { request: Promise<Measurement>; done: Promise<void> } {
    const started = now(), controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 8000;
    const busyMeasurement = (): Measurement =>
      ({ valid: false, busy: true, directUrl: null, latencyMs: now() - started, checkedAt: now() });
    const work = (async (): Promise<Measurement> => {
      let resolved = await options.resolve(id);
      if (isPoolBusy(resolved)) return busyMeasurement();
      let directUrl = resolved;
      if (!directUrl) return { valid: false, directUrl: null, latencyMs: now() - started, checkedAt: now() };
      if (controller.signal.aborted) return busyMeasurement();
      let probed = await probe(directUrl, controller.signal);
      if (isPoolBusy(probed)) return busyMeasurement();
      let valid = probed;
      // A cached signed URL may have expired since the last successful probe.
      // Probe busy/transitório não renova: martelar o upstream em rate-limit
      // só piora, e busy não prova que o token morreu.
      if (!valid && !controller.signal.aborted) {
        resolved = await options.resolve(id, true);
        if (isPoolBusy(resolved)) return busyMeasurement();
        directUrl = resolved;
        if (directUrl && !controller.signal.aborted) {
          probed = await probe(directUrl, controller.signal);
          if (isPoolBusy(probed)) return busyMeasurement();
          valid = probed;
        } else if (controller.signal.aborted) return busyMeasurement();
      }
      return { valid, directUrl: valid ? directUrl : null, latencyMs: now() - started, checkedAt: now() };
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let released = false;
    let finishDone!: () => void;
    const done = new Promise<void>(resolve => { finishDone = resolve; });
    const releaseOnce = () => {
      if (released) return;
      released = true;
      if (graceTimer) clearTimeout(graceTimer);
      releaseAdmission();
      finishDone();
    };
    // O slot só volta quando o trabalho REAL termina (ou o teto do órfão
    // vence): liberar no timeout com resolve/probe ainda rodando furava o
    // teto de concorrência exatamente sob carga.
    void work.then(releaseOnce, releaseOnce);
    const request = Promise.race([work, new Promise<Measurement>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        // Timeout é transitório: busy, nunca fonte inválida — não pode
        // penalizar/cachear negativo nem descer de camada de áudio.
        resolve(busyMeasurement());
        if (!released) {
          const graceMs = Math.max(0, options.orphanGraceMs ?? Math.min(timeoutMs, 15000));
          graceTimer = setTimeout(releaseOnce, graceMs);
          if (typeof (graceTimer as any)?.unref === 'function') (graceTimer as any).unref();
        }
      }, timeoutMs);
    })]).catch((err): Measurement =>
      isPoolTransientFailure(err) || controller.signal.aborted
        ? busyMeasurement()
        : { valid: false, directUrl: null, latencyMs: now() - started, checkedAt: now() },
    ).then(result => {
      // Busy não penaliza nem cacheia: a próxima seleção re-mede de verdade.
      if (!result.busy) {
        report(id, result.valid, result.latencyMs);
        if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
        cache.set(id, result);
      }
      return result;
    }).finally(() => { clearTimeout(timer); controller.abort(); });
    return { request, done };
  }
  async function selectDetailed(sources: CatalogueMediaSource[], exclude: string[] = []): Promise<PoolSelectOutcome<Selected>> {
    const unique = new Map<string, CatalogueMediaSource>();
    for (const source of sources) {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(source.fileId) || exclude.includes(source.fileId)) continue;
      const previous = unique.get(source.fileId);
      if (!previous || audioPriority(source.audio) < audioPriority(previous.audio)) unique.set(source.fileId, source);
    }
    const score = (id: string) => {
      const value = entry(id);
      return value.latencyMs + value.active * 1500 + value.failures * 2000 + (value.cooldown > now() ? 10000 : 0);
    };
    // Measurement order (per audio-priority tier, PT-BR first as before).
    // Default (MixDrop/StreamTape): candidates in the tier are measured
    // in parallel (capped), hedged — first valid copy plus a short grace
    // window for a better one, never waiting for the slowest.
    // Only with expensiveColdResolution (Byse) does the warm/cold split
    // below apply: resolving a cold fileId means a CPU-heavy PoW, so cold
    // candidates are NEVER resolved in parallel. Candidates already warm (fresh
    // measurement cache, or a measurement already in flight that we can
    // join for free) are measured/probed in parallel — that path is cheap
    // (cache hit or playlist probe of an already-resolved URL) and keeps
    // the latency/load comparison among warm sources. Cold candidates are
    // resolved strictly one at a time, best prior score first, stopping at
    // the first valid one; they are only touched when no warm candidate
    // works, or when the best warm source is loaded/failing (active
    // requests or recent failures) and a cold candidate's prior score is
    // better — otherwise a healthy idle warm source would pay a PoW just
    // to re-confirm itself (its latency stat includes the original PoW
    // resolve time, so latency alone must not trigger exploration), and a
    // loaded warm source would monopolize every viewer. Trade-off: a
    // cold source no longer competes on measured latency against warm
    // ones (nor against other cold ones beyond prior score); the first
    // valid cold source wins its tier and becomes warm for the next call,
    // where the full comparison applies again. The 6-probe admission cap
    // inside measure() is unchanged.
    const isWarm = (id: string) => {
      if (pending.has(id)) return true;
      const cached = cache.get(id);
      return !!cached && now() - cached.checkedAt < (cached.valid ? (options.ttlMs ?? 30000) : 5000);
    };
    // Negativo fresco em cache é cópia já medida inválida (mesma
    // evidência de um cache hit dentro da onda), não desconhecida.
    const isKnownInvalid = (id: string) => {
      const cached = cache.get(id);
      return !!cached && !cached.valid && !cached.busy && now() - cached.checkedAt < 5000;
    };
    for (const priority of [0, 1, 2]) {
      const candidates = [...unique.values()].filter(source => audioPriority(source.audio) === priority);
      if (!candidates.length) continue;
      if (!options.expensiveColdResolution) {
        // Hedged: mede em paralelo, mas não espera a cópia mais lenta.
        // A primeira válida abre uma janela de graça curta; dentro dela
        // uma cópia mais rápida/melhor score ainda vence. Sem nenhuma
        // válida, espera todas (falha rápida só quando todas falham).
        // Ondas na MESMA camada: o teto de 6 descartava cópias dubladas
        // sem medir e descia p/ legendado com cópia boa na 7ª posição.
        // Mede em ondas até achar válida, busy (transitório) ou o teto
        // por chamada; orçamento/teto com cópia desconhecida é
        // transitório (null), não autorização p/ descer de áudio.
        const batchSize = Math.max(1, options.maxCandidates ?? 6);
        const maxMeasured = Math.max(batchSize, options.maxCandidatesTotal ?? 24);
        const tierBudgetMs = Math.max(0, options.tierBudgetMs ?? 10000);
        const sortedCandidates = [...candidates]
          .sort((a, b) => score(a.fileId) - score(b.fileId));
        const tierStartedAt = now();
        let sawBusy = false;
        let measuredCount = 0;
        let working: Array<{ source: CatalogueMediaSource; measurement: Measurement }> = [];
        while (measuredCount < Math.min(sortedCandidates.length, maxMeasured)) {
          // Orçamento estourado: para de abrir ondas; o veredito
          // (transitório vs descer) sai do hasUnknown abaixo.
          if (measuredCount > 0 && now() - tierStartedAt > tierBudgetMs) break;
          const batch = sortedCandidates.slice(measuredCount, measuredCount + batchSize);
          measuredCount += batch.length;
          working = await new Promise<Array<{ source: CatalogueMediaSource; measurement: Measurement }>>(resolve => {
            const valid: Array<{ source: CatalogueMediaSource; measurement: Measurement }> = [];
            let settled = 0;
            let graceTimer: ReturnType<typeof setTimeout> | undefined;
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              if (graceTimer) clearTimeout(graceTimer);
              resolve(valid);
            };
            for (const source of batch) {
              measure(source.fileId).then(measurement => {
                settled++;
                if (measurement.busy) sawBusy = true;
                if (measurement.valid && measurement.directUrl) {
                  valid.push({ source, measurement });
                  if (valid.length === 1 && settled < batch.length) {
                    graceTimer = setTimeout(finish, Math.max(0, options.graceMs ?? 350));
                  }
                }
                if (settled >= batch.length) finish();
              }, () => {
                settled++;
                if (settled >= batch.length) finish();
              });
            }
            if (!batch.length) finish();
          });
          if (working.length || sawBusy) break;
        }
        // Admissão cheia/orçamento/teto nesta camada ≠ camada inválida:
        // erro transitório (null → 502/retry do chamador), nunca descer
        // pra áudio errado com cópia da camada certa ainda desconhecida.
        // Cópia fora da onda mas já conhecida inválida (negativo fresco
        // de chamada anterior) conta como medida: sem isso, camada com
        // mais cópias que o teto ficava transitória pra sempre — nunca
        // descia p/ legendado nem virava exhausted definitivo, mesmo
        // depois de o retry medir todas as restantes.
        if (!working.length) {
          const hasUnknown = sortedCandidates.slice(measuredCount)
            .some(source => !isKnownInvalid(source.fileId));
          if (sawBusy || hasUnknown) return { selected: null, transient: true };
          continue;
        }
        // Rotate close scores to distribute simultaneous starts rather than
        // routing every viewer to the first catalogue in an array.
        const offset = sequence++ % working.length;
        const rotated = [...working.slice(offset), ...working.slice(0, offset)];
        rotated.sort((a, b) => score(a.source.fileId) - score(b.source.fileId));
        const selected = rotated[0];
        return { selected: { ...selected.source, directUrl: selected.measurement.directUrl! }, transient: false };
      }
      const warm = candidates.filter(source => isWarm(source.fileId));
      const cold = candidates.filter(source => !isWarm(source.fileId))
        .sort((a, b) => score(a.fileId) - score(b.fileId));
      const results = await Promise.all(warm.map(async source => ({ source, measurement: await measure(source.fileId) })));
      let sawBusy = results.some(result => result.measurement.busy);
      const working = results.filter(result => result.measurement.valid && result.measurement.directUrl);
      // Rotate close scores to distribute simultaneous starts rather than
      // routing every viewer to the first catalogue in an array.
      const offset = working.length ? sequence++ % working.length : 0;
      const rotated = [...working.slice(offset), ...working.slice(0, offset)];
      rotated.sort((a, b) => score(a.source.fileId) - score(b.source.fileId));
      const bestWarm = rotated[0];
      const warmStats = bestWarm ? entry(bestWarm.source.fileId) : null;
      const exploreCold = cold.length > 0 && (!bestWarm ||
        ((warmStats!.active > 0 || warmStats!.failures > 0) && score(cold[0].fileId) < score(bestWarm.source.fileId)));
      if (bestWarm && !exploreCold) {
        return { selected: { ...bestWarm.source, directUrl: bestWarm.measurement.directUrl! }, transient: false };
      }
      // Serial cold resolution: one PoW at a time, stop at first valid.
      for (const source of cold) {
        const measurement = await measure(source.fileId);
        if (measurement.busy) { sawBusy = true; break; }
        if (!measurement.valid || !measurement.directUrl) continue;
        if (bestWarm && score(bestWarm.source.fileId) <= score(source.fileId)) {
          return { selected: { ...bestWarm.source, directUrl: bestWarm.measurement.directUrl! }, transient: false };
        }
        return { selected: { ...source, directUrl: measurement.directUrl }, transient: false };
      }
      if (bestWarm) return { selected: { ...bestWarm.source, directUrl: bestWarm.measurement.directUrl! }, transient: false };
      if (sawBusy) return { selected: null, transient: true }; // transitório: não troca de camada de áudio
    }
    return { selected: null, transient: false };
  }
  async function select(sources: CatalogueMediaSource[], exclude: string[] = []): Promise<Selected | null> {
    return (await selectDetailed(sources, exclude)).selected;
  }
  async function prepareDetailed(key: string, sources: CatalogueMediaSource[], exclude: string[] = []) {
    const outcome = await selectDetailed(sources, exclude);
    const selected = outcome.selected;
    if (selected && key) {
      if (prepared.size >= 500) prepared.delete(prepared.keys().next().value!);
      prepared.set(key, { selected, expiresAt: now() + (options.preparedTtlMs ?? 90000) });
    }
    return outcome;
  }
  async function prepare(key: string, sources: CatalogueMediaSource[], exclude: string[] = []) {
    return (await prepareDetailed(key, sources, exclude)).selected;
  }
  return {
    report,
    begin(id: string) {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return () => {};
      const value = entry(id); value.active++;
      let done = false;
      return () => { if (!done) { done = true; value.active = Math.max(0, value.active - 1); } };
    },
    select,
    selectDetailed,
    /**
     * Ticket preparado health/resolve → iframe: seleciona (hedged) e guarda
     * o resultado sob `key` (identidade do conteúdo) por TTL curto. A rota
     * do iframe consome com takePrepared() e não resolve/proba de novo.
     * Sem ticket (outro worker, TTL vencido), o iframe cai no select()
     * normal — que por sua vez reusa o cache de resolução compartilhado
     * entre workers, então também não paga scrape novo.
     */
    prepare,
    prepareDetailed,
    /** Espia o ticket sem consumir (conferir antes de gastar o uso único). */
    peekPrepared(key: string): Selected | null {
      const ticket = prepared.get(key);
      if (!ticket || ticket.expiresAt <= now()) return null;
      return ticket.selected;
    },
    /** Consome o ticket (uso único); exclude/falha reportada invalidam. */
    takePrepared(key: string, exclude: string[] = []): Selected | null {
      const ticket = prepared.get(key);
      if (!ticket) return null;
      prepared.delete(key);
      if (ticket.expiresAt <= now() || exclude.includes(ticket.selected.fileId)) return null;
      return ticket.selected;
    },
  };
}
