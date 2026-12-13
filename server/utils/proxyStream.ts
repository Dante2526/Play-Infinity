import type { Readable } from "stream";

/**
 * Pipe de corpo upstream (segmento HLS/TS) para a resposta com:
 * - idle-timeout: upstream que para de mandar bytes sem fechar não
 *   segura socket/resposta para sempre (slow-drip abaixo do timeout
 *   de socket do servidor idem);
 * - erro da origem encerra a resposta (pipe() sozinho não propaga
 *   'error' — sem listener, o erro vira uncaught e a resposta pendura);
 * - cliente que fecha destrói a origem (não baixar segmento à toa).
 *
 * `onTimeout` permite abortar o fetch subjacente além de destruir o
 * stream. Timers são injetáveis para teste determinístico.
 */
export interface PipeUpstreamOptions {
  idleMs?: number;
  onTimeout?: () => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface PipeTarget {
  writableEnded?: boolean;
  destroyed?: boolean;
  destroy?: () => void;
  end?: () => void;
  once?: (event: string, fn: () => void) => unknown;
  off?: (event: string, fn: () => void) => unknown;
  on?: (event: string, fn: () => void) => unknown;
}

export function pipeUpstreamToResponse(
  stream: Readable,
  res: PipeTarget & NodeJS.WritableStream,
  options: PipeUpstreamOptions = {},
): void {
  const idleMs = options.idleMs && options.idleMs > 0 ? options.idleMs : 15000;
  const setTimer = options.setTimer ?? ((fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (typeof (timer as any)?.unref === "function") (timer as any).unref();
    return timer;
  });
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as any));

  let timer: unknown;
  let settled = false;
  const clearIdle = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };
  const cleanup = () => {
    clearIdle();
    stream.off?.("data", armIdle);
    stream.off?.("end", cleanup);
    stream.off?.("error", onStreamError);
    res.off?.("close", onClientClose);
  };
  const finish = () => {
    if (settled) return;
    settled = true;
    cleanup();
  };
  const armIdle = () => {
    if (settled) return;
    clearIdle();
    timer = setTimer(() => {
      if (settled) return;
      settled = true;
      cleanup();
      try { options.onTimeout?.(); } catch {}
      try { stream.destroy(); } catch {}
      if (!res.writableEnded && !res.destroyed) {
        try { res.destroy?.(); } catch {}
      }
    }, idleMs);
  };
  const onStreamError = () => {
    if (settled) return;
    settled = true;
    cleanup();
    if (!res.writableEnded && !res.destroyed) {
      try { res.destroy?.(); } catch {}
    }
  };
  const onClientClose = () => {
    if (settled) return;
    settled = true;
    cleanup();
    try { stream.destroy(); } catch {}
  };

  stream.on("data", armIdle);
  stream.once("end", finish);
  stream.once("error", onStreamError);
  res.once?.("close", onClientClose);
  armIdle();
  stream.pipe(res as any);
}
