export type CatalogueMediaSource = { fileId: string; source: 'encontrei' | 'vizer' | 'direct'; audio: string };
type Measurement = { valid: boolean; latencyMs: number; directUrl: string | null; checkedAt: number;
  /** Admissão cheia: NÃO é fonte inválida — não penaliza, não cacheia
   * como negativo e não autoriza trocar de camada de áudio. */
  busy?: boolean };
type Stats = { active: number; failures: number; cooldown: number; latencyMs: number; touched: number };
const audioPriority = (audio: string) => /dublad|nacional|portugu|pt[-_ ]?br/i.test(audio) ? 0 : audio ? 2 : 1;

/** Measurements and active proxied requests belong to THIS PM2 worker. They
 * estimate our path to a file, never the provider's private/global server load. */
export function createMediaSourcePool(options: {
  resolve: (fileId: string, refresh?: boolean) => Promise<string | null>;
  probe: (url: string, signal: AbortSignal) => Promise<boolean>;
  timeoutMs?: number;
  ttlMs?: number;
  now?: () => number;
  /** Hedged selection (MixDrop/StreamTape): depois da PRIMEIRA cópia
   * válida, espera só esta janela de graça por uma cópia melhor em vez de
   * esperar a mais lenta (timeout de 8s). Dentro da janela vale a cópia
   * mais rápida/melhor score; fora dela, quem chegou primeiro. */
  graceMs?: number;
  /** Máximo de candidatos medidos por camada de áudio (melhor score
   * prévio primeiro). Não se aplica ao caminho serial-cold do Byse. */
  maxCandidates?: number;
  /** TTL do ticket preparado (health/resolve → iframe) via prepare(). */
  preparedTtlMs?: number;
  /** Resolving a cold fileId is expensive (Byse PoW): never resolve cold
   * candidates in parallel. Providers without that cost (MixDrop,
   * StreamTape) leave this off and keep the full parallel measurement —
   * racing copies and picking the fastest verified one is correct there. */
  expensiveColdResolution?: boolean;
  /** Espera curta por slot de admissão antes de declarar busy. Padrão 2,5s. */
  admissionWaitMs?: number;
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
    if (!waitMs) return false;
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
    const request = (async (): Promise<Measurement> => {
      if (!(await acquireAdmission())) {
        return { valid: false, busy: true, directUrl: null, latencyMs: 0, checkedAt: now() };
      }
      return measureAdmitted(id);
    })();
    pending.set(id, request);
    try { return await request; } finally {
      if (pending.get(id) === request) pending.delete(id);
    }
  }
  async function measureAdmitted(id: string): Promise<Measurement> {
    const started = now(), controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const work = (async () => {
      let directUrl = await options.resolve(id);
      if (!directUrl || controller.signal.aborted) return { valid: false, directUrl: null, latencyMs: now() - started, checkedAt: now() };
      let valid = await probe(directUrl, controller.signal);
      // A cached signed URL may have expired since the last successful probe.
      if (!valid && !controller.signal.aborted) {
        directUrl = await options.resolve(id, true);
        if (directUrl && !controller.signal.aborted) valid = await probe(directUrl, controller.signal);
      }
      return { valid, directUrl: valid ? directUrl : null, latencyMs: now() - started, checkedAt: now() };
    })();
    const request = Promise.race([work, new Promise<Measurement>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve({ valid: false, directUrl: null, latencyMs: now() - started, checkedAt: now() }); }, options.timeoutMs ?? 8000);
    })]).catch(() => ({ valid: false, directUrl: null, latencyMs: now() - started, checkedAt: now() })).then(result => {
      report(id, result.valid, result.latencyMs);
      if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
      cache.set(id, result); return result;
    }).finally(() => { clearTimeout(timer); controller.abort(); releaseAdmission(); });
    return request;
  }
  async function select(sources: CatalogueMediaSource[], exclude: string[] = []): Promise<Selected | null> {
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
    for (const priority of [0, 1, 2]) {
      const candidates = [...unique.values()].filter(source => audioPriority(source.audio) === priority);
      if (!candidates.length) continue;
      if (!options.expensiveColdResolution) {
        // Hedged: mede em paralelo, mas não espera a cópia mais lenta.
        // A primeira válida abre uma janela de graça curta; dentro dela
        // uma cópia mais rápida/melhor score ainda vence. Sem nenhuma
        // válida, espera todas (falha rápida só quando todas falham).
        const capped = [...candidates]
          .sort((a, b) => score(a.fileId) - score(b.fileId))
          .slice(0, Math.max(1, options.maxCandidates ?? 6));
        let sawBusy = false;
        const working = await new Promise<Array<{ source: CatalogueMediaSource; measurement: Measurement }>>(resolve => {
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
          for (const source of capped) {
            measure(source.fileId).then(measurement => {
              settled++;
              if (measurement.busy) sawBusy = true;
              if (measurement.valid && measurement.directUrl) {
                valid.push({ source, measurement });
                if (valid.length === 1 && settled < capped.length) {
                  graceTimer = setTimeout(finish, Math.max(0, options.graceMs ?? 350));
                }
              }
              if (settled >= capped.length) finish();
            }, () => {
              settled++;
              if (settled >= capped.length) finish();
            });
          }
          if (!capped.length) finish();
        });
        // Admissão cheia nesta camada ≠ camada inválida: erro transitório
        // (null → 502/retry do chamador), nunca descer pra áudio errado.
        if (!working.length) { if (sawBusy) return null; continue; }
        // Rotate close scores to distribute simultaneous starts rather than
        // routing every viewer to the first catalogue in an array.
        const offset = sequence++ % working.length;
        const rotated = [...working.slice(offset), ...working.slice(0, offset)];
        rotated.sort((a, b) => score(a.source.fileId) - score(b.source.fileId));
        const selected = rotated[0];
        return { ...selected.source, directUrl: selected.measurement.directUrl! };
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
        return { ...bestWarm.source, directUrl: bestWarm.measurement.directUrl! };
      }
      // Serial cold resolution: one PoW at a time, stop at first valid.
      for (const source of cold) {
        const measurement = await measure(source.fileId);
        if (measurement.busy) { sawBusy = true; break; }
        if (!measurement.valid || !measurement.directUrl) continue;
        if (bestWarm && score(bestWarm.source.fileId) <= score(source.fileId)) {
          return { ...bestWarm.source, directUrl: bestWarm.measurement.directUrl! };
        }
        return { ...source, directUrl: measurement.directUrl };
      }
      if (bestWarm) return { ...bestWarm.source, directUrl: bestWarm.measurement.directUrl! };
      if (sawBusy) return null; // transitório: não troca de camada de áudio
    }
    return null;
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
    /**
     * Ticket preparado health/resolve → iframe: seleciona (hedged) e guarda
     * o resultado sob `key` (identidade do conteúdo) por TTL curto. A rota
     * do iframe consome com takePrepared() e não resolve/proba de novo.
     * Sem ticket (outro worker, TTL vencido), o iframe cai no select()
     * normal — que por sua vez reusa o cache de resolução compartilhado
     * entre workers, então também não paga scrape novo.
     */
    async prepare(key: string, sources: CatalogueMediaSource[], exclude: string[] = []) {
      const selected = await select(sources, exclude);
      if (selected && key) {
        if (prepared.size >= 500) prepared.delete(prepared.keys().next().value!);
        prepared.set(key, { selected, expiresAt: now() + (options.preparedTtlMs ?? 90000) });
      }
      return selected;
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
