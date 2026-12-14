import type { Readable } from "stream";

/**
 * Pipe de corpo upstream (segmento HLS/TS, MP4/download) para a resposta:
 * - idle-timeout SÓ enquanto esperamos byte do upstream: o relógio corre
 *   durante `iterator.next()` e nunca durante a espera de drain do
 *   cliente. O arm-on-data anterior (timer rearmado em 'data' + pipe())
 *   derrubava stream saudável: com o cliente pausado/buffer cheio, o
 *   backpressure pausa a origem, os eventos 'data' param e o idle
 *   matava a conexão em 15s/30s mesmo com a CDN viva;
 * - escrita respeitando backpressure (aguarda 'drain' sem relógio);
 * - erro da origem encerra a resposta (pipe() sozinho não propaga
 *   'error' — sem listener, o erro vira uncaught e a resposta pendura);
 * - cliente que fecha destrói a origem (não baixar segmento à toa).
 *
 * `onTimeout` permite abortar o fetch subjacente além de destruir o
 * stream. `endOnError` encerra com end() em vez de destroy() no erro da
 * origem (download 200 do MixDrop: falha explícita sem bytes prometidos
 * é end; 206 mantém destroy para não fingir corpo completo).
 * Timers são injetáveis para teste determinístico.
 *
 * Retorna promessa que resolve (nunca rejeita) quando o pipe termina —
 * fim normal já com a resposta encerrada/drenada, erro, timeout ou
 * cliente que fechou. Quem não precisa, ignora.
 */
export interface PipeUpstreamOptions {
  idleMs?: number;
  onTimeout?: () => void;
  endOnError?: boolean;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface PipeTarget {
  writableEnded?: boolean;
  destroyed?: boolean;
  destroy?: () => void;
  end?: () => void;
  write?: (chunk: any) => boolean;
  once?: (event: string, fn: () => void) => unknown;
  off?: (event: string, fn: () => void) => unknown;
  on?: (event: string, fn: () => void) => unknown;
}

/**
 * Async iterator da origem; streams legados/mock só com .on('data')
 * (sem Symbol.asyncIterator) viram iterator por fila, com pause/resume
 * quando disponíveis — nunca rejeita por formato da origem.
 */
function toAsyncIterator(stream: Readable): AsyncIterator<any> {
  const anyStream = stream as any;
  if (typeof anyStream?.[Symbol.asyncIterator] === "function") {
    return anyStream[Symbol.asyncIterator]();
  }
  const queue: any[] = [];
  let ended = false;
  let failure: any = null;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };
  anyStream?.on?.("data", (chunk: any) => { queue.push(chunk); notify(); });
  anyStream?.on?.("end", () => { ended = true; notify(); });
  anyStream?.on?.("error", (err: any) => { failure = err; notify(); });
  return {
    async next(): Promise<IteratorResult<any>> {
      for (;;) {
        if (queue.length) return { done: false, value: queue.shift() };
        if (failure) throw failure;
        if (ended) return { done: true, value: undefined };
        await new Promise<void>((resolve) => { wake = resolve; });
      }
    },
    async return(): Promise<IteratorResult<any>> {
      ended = true;
      notify();
      return { done: true, value: undefined };
    },
  };
}

export function pipeUpstreamToResponse(
  stream: Readable,
  res: PipeTarget & NodeJS.WritableStream,
  options: PipeUpstreamOptions = {},
): Promise<void> {
  const idleMs = options.idleMs && options.idleMs > 0 ? options.idleMs : 15000;
  const setTimer = options.setTimer ?? ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (typeof (timer as any)?.unref === "function") (timer as any).unref();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as any));

  let settled = false;
  let clientGone = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });

  const settle = () => {
    if (settled) return;
    settled = true;
    res.off?.("close", onClientClose);
    res.off?.("error", onClientClose);
    resolveDone();
  };
  const destroyResponse = () => {
    if (!res.writableEnded && !res.destroyed) {
      try { res.destroy?.(); } catch {}
    }
  };
  const onClientClose = () => {
    if (settled) return;
    clientGone = true;
    try { stream.destroy(); } catch {}
    // O loop acorda pelo next()/drain rejeitado ou resolvido e settle().
    // Se ele estiver esperando drain, o writeChunk também ouve 'close'.
  };
  res.once?.("close", onClientClose);
  res.once?.("error", onClientClose);

  /** Próximo chunk; relógio de idle só nesta espera. */
  const nextWithIdle = (
    iterator: AsyncIterator<any>,
  ): Promise<{ kind: "chunk"; result: IteratorResult<any> } | { kind: "timeout" }> => {
    let timer: unknown;
    const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
      timer = setTimer(() => resolve({ kind: "timeout" }), idleMs);
    });
    return Promise.race([
      iterator.next().then((result) => ({ kind: "chunk" as const, result })),
      timeout,
    ]).finally(() => {
      if (timer !== undefined) clearTimer(timer);
    });
  };

  /** Escreve respeitando backpressure; false se o cliente já foi embora. */
  const writeChunk = async (chunk: any): Promise<boolean> => {
    if (clientGone || res.writableEnded || res.destroyed) return false;
    let flushed: boolean;
    try {
      flushed = res.write ? res.write(chunk) : true;
    } catch {
      return false;
    }
    if (flushed) return !clientGone && !res.destroyed;
    // Esperando drain do cliente: NENHUM relógio armado aqui — cliente
    // pausado/lento não é upstream travado.
    await new Promise<void>((resolve) => {
      const wake = () => {
        res.off?.("drain", wake);
        res.off?.("close", wake);
        res.off?.("error", wake);
        resolve();
      };
      res.once?.("drain", wake);
      res.once?.("close", wake);
      res.once?.("error", wake);
    });
    return !clientGone && !res.writableEnded && !res.destroyed;
  };

  const pump = async (): Promise<void> => {
    try {
      const iterator = toAsyncIterator(stream);
      for (;;) {
        if (clientGone) return;
        const next = await nextWithIdle(iterator);
        if (next.kind === "timeout") {
          try { options.onTimeout?.(); } catch {}
          try { stream.destroy(); } catch {}
          try { void iterator.return?.(); } catch {}
          destroyResponse();
          return;
        }
        if (next.result.done) break;
        if (clientGone) return;
        const chunk = next.result.value;
        if (chunk === undefined || chunk === null || chunk.length === 0) continue;
        if (!(await writeChunk(chunk))) {
          try { stream.destroy(); } catch {}
          return;
        }
      }
      // Fim normal: encerra e espera drenar/fechar antes de resolver,
      // para quem aguarda (ex.: pool do Byse) não liberar cedo demais.
      if (!clientGone && !res.writableEnded && !res.destroyed) {
        await new Promise<void>((resolve) => {
          const wake = () => {
            res.off?.("finish", wake);
            res.off?.("close", wake);
            res.off?.("error", wake);
            resolve();
          };
          res.once?.("finish", wake);
          res.once?.("close", wake);
          res.once?.("error", wake);
          try { res.end?.(); } catch { wake(); }
          if (res.writableEnded && !(res as any).writableFinished) {
            // end() aceito; 'finish' ainda vem. Nada a fazer.
          }
        });
      }
    } catch {
      // Erro da origem (reset da CDN) ou destroy por fechamento do
      // cliente: se o cliente já foi, só limpa; senão encerra a
      // resposta sem pendurar.
      if (!clientGone) {
        if (options.endOnError && !res.writableEnded && !res.destroyed) {
          try { res.end?.(); } catch { destroyResponse(); }
        } else {
          destroyResponse();
        }
      }
    } finally {
      settle();
    }
  };

  void pump();
  return done;
}
