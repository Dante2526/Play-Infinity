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
  /**
   * Bytes prometidos ao cliente (Content-Length já validado). Com isto o
   * pipe nunca escreve além do prometido (excedente é cortado e a
   * resposta encerra limpa) e corpo que termina antes destrói a
   * resposta + chama onIncomplete, em vez de end() fingindo corpo
   * completo — end()/destroy() com CL maior que o entregue é o
   * ERR_CONTENT_LENGTH_MISMATCH do navegador.
   */
  expectedBytes?: number | null;
  onIncomplete?: (sentBytes: number, expectedBytes: number) => void;
}

export type ProxyMediaFraming =
  | {
      ok: true;
      status: 200 | 206;
      /** Content-Length seguro pra repassar; null = chunked. */
      contentLength: number | null;
      /** Content-Range seguro pra repassar; null = não repassar. */
      contentRange: string | null;
      /** Total de bytes que o corpo DEVE entregar; null = desconhecido. */
      expectedBytes: number | null;
    }
  | { ok: false; reason: string };

/**
 * Valida o enquadramento (status/CL/CR/CE) de um MP4 upstream ANTES de
 * comprometer os headers com o cliente. Repassar CL/CR crus é a origem
 * clássica do ERR_CONTENT_LENGTH_MISMATCH:
 * - 206 com Content-Length = tamanho TOTAL (CDN quebrada) e corpo só do
 *   range: navegador espera o total, recebe o pedaço;
 * - Content-Encoding gzip/br: o fetch (undici) DESCOMPRIME o corpo mas
 *   mantém CL/CE/CR da representação comprimida — repassar o CL promete
 *   menos bytes do que os escritos (provado com servidor local);
 * - 206 sem Content-Range, ou começando em offset diferente do pedido:
 *   o <video> monta metadados/seek sobre offset errado.
 * Quem chama deve pedir `Accept-Encoding: identity` ao upstream; se
 * mesmo assim vier codificado, 206 é rejeitado (range é sobre a
 * representação codificada, offsets do corpo descomprimido são
 * desconhecidos) e 200 segue chunked sem CL/CR. Mesmo contrato que o
 * proxy do MixDrop já aplicava (metadata() em mixdropProxy.ts).
 */
export function proxyMediaFraming(input: {
  status: number;
  contentLength?: string | null;
  contentRange?: string | null;
  contentEncoding?: string | null;
  requestedRange?: string | null;
  /** Download: CDN que responde 206 com CL = total (bug clássico na
   *  sonda de 1 byte) não precisa virar 502 — o CL servido é
   *  sintetizado do span do CR e o pipe corta o excedente. Só quem
   *  corta por expectedBytes pode ligar (download MixDrop/StreamTape);
   *  streaming segue rejeitando, como antes. */
  tolerateFullContentLength?: boolean;
}): ProxyMediaFraming {
  const { status } = input;
  if (status !== 200 && status !== 206) {
    return { ok: false, reason: `status ${status} não é mídia progressiva` };
  }
  const encoding = String(input.contentEncoding || "").trim().toLowerCase();
  const encoded = encoding !== "" && encoding !== "identity";
  if (encoded && status === 206) {
    return { ok: false, reason: `206 com content-encoding ${encoding}` };
  }
  const rawLength = String(input.contentLength ?? "").trim();
  const parsedLength = /^\d+$/.test(rawLength) ? Number(rawLength) : null;
  const contentLength =
    parsedLength !== null && Number.isSafeInteger(parsedLength) ? parsedLength : null;

  if (status === 200) {
    if (contentLength === 0) return { ok: false, reason: "200 com corpo vazio" };
    // CR em 200 é lixo de CDN: descartar, nunca repassar. Codificado ou
    // CL inválido/ausente: chunked (expectedBytes desconhecido).
    const safeLength = encoded ? null : contentLength;
    return { ok: true, status, contentLength: safeLength, contentRange: null, expectedBytes: safeLength };
  }

  const match = String(input.contentRange || "").trim()
    .match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);
  if (!match) return { ok: false, reason: "206 sem content-range válido" };
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = match[3] === "*" ? null : Number(match[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      (total !== null && !Number.isSafeInteger(total)) ||
      end < start || (total !== null && end >= total)) {
    return { ok: false, reason: "content-range fora do arquivo" };
  }
  const span = end - start + 1;
  if (contentLength !== null && contentLength !== span &&
      !(input.tolerateFullContentLength && total !== null && contentLength === total)) {
    return { ok: false, reason: `content-length ${contentLength} != span do range ${span}` };
  }
  const requested = String(input.requestedRange || "").trim();
  const explicit = requested.match(/^bytes=(\d+)-(\d*)$/);
  const suffix = requested.match(/^bytes=-(\d+)$/);
  if (explicit) {
    if (start !== Number(explicit[1])) {
      return { ok: false, reason: "206 começa em offset diferente do pedido" };
    }
    if (explicit[2] && end > Number(explicit[2])) {
      return { ok: false, reason: "206 termina além do pedido" };
    }
  } else if (suffix) {
    const suffixLen = Number(suffix[1]);
    if (total === null || end !== total - 1 ||
        start !== Math.max(0, total - suffixLen)) {
      return { ok: false, reason: "206 não é o suffix-range pedido" };
    }
  } else if (start !== 0) {
    // Sem Range pedido (ou multi-range, que o <video> não usa), 206 do
    // meio do arquivo não tem como virar metadado/seek coerente.
    return { ok: false, reason: "206 parcial sem range correspondente" };
  }
  return {
    ok: true,
    status,
    contentLength: span,
    contentRange: `bytes ${start}-${end}/${total === null ? "*" : total}`,
    expectedBytes: span,
  };
}

/**
 * Cache de mídia proxied: 206 é fatia de Range — cache compartilhado
 * sem Vary serviria a fatia errada pra outro Range da mesma URL
 * (BYTERANGE/fMP4). Fatia = private + Vary: Origin, Range; 200 inteiro
 * mantém o TTL público do chamador. Erro nunca passa por aqui.
 */
export function proxyMediaCacheHeaders(input: {
  status: number;
  requestedRange?: string | null;
  publicMaxAge: number;
  privateOnly?: boolean;
}): { cacheControl: string; vary: string | null } {
  const isSlice = input.status === 206 || Boolean(String(input.requestedRange || "").trim());
  if (isSlice) {
    return { cacheControl: `private, max-age=${input.publicMaxAge}`, vary: "Origin, Range" };
  }
  return {
    cacheControl: `${input.privateOnly ? "private" : "public"}, max-age=${input.publicMaxAge}`,
    vary: null,
  };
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

  const expectedBytes =
    options.expectedBytes !== null && options.expectedBytes !== undefined &&
    Number.isSafeInteger(options.expectedBytes) && options.expectedBytes >= 0
      ? options.expectedBytes
      : null;
  let sentBytes = 0;
  const noteIncomplete = () => {
    if (expectedBytes !== null && sentBytes < expectedBytes) {
      try { options.onIncomplete?.(sentBytes, expectedBytes); } catch {}
    }
  };

  const pump = async (): Promise<void> => {
    const iterator = toAsyncIterator(stream);
    // Cortar no prometido (sonda/segmento) TEM que fechar a origem:
    // break sem destroy deixava o upstream baixando o arquivo
    // inteiro pro vazio (CDN ignorando Range) e segurando socket.
    const closeSource = () => {
      try { stream.destroy(); } catch {}
      try { void iterator.return?.(); } catch {}
    };
    try {
      for (;;) {
        if (clientGone) return;
        const next = await nextWithIdle(iterator);
        if (next.kind === "timeout") {
          try { options.onTimeout?.(); } catch {}
          noteIncomplete();
          closeSource();
          destroyResponse();
          return;
        }
        if (next.result.done) break;
        if (clientGone) return;
        let chunk = next.result.value;
        if (chunk === undefined || chunk === null || chunk.length === 0) continue;
        if (expectedBytes !== null) {
          const remaining = expectedBytes - sentBytes;
          if (remaining <= 0) { closeSource(); break; }
          // Excedente além do Content-Length prometido derruba a
          // resposta no Node/navegador: corta no prometido e encerra.
          if (chunk.length > remaining) {
            chunk = typeof chunk.subarray === "function"
              ? chunk.subarray(0, remaining)
              : Buffer.from(chunk).subarray(0, remaining);
          }
        }
        sentBytes += chunk.length;
        if (!(await writeChunk(chunk))) {
          closeSource();
          return;
        }
        if (expectedBytes !== null && sentBytes >= expectedBytes) {
          closeSource();
          break;
        }
      }
      if (expectedBytes !== null && sentBytes < expectedBytes && !clientGone) {
        // Corpo truncado: destroy (não end) + aviso — quem chamou marca
        // a fonte falha pra próxima tentativa não repetir o mesmo pin.
        noteIncomplete();
        destroyResponse();
        return;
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
        noteIncomplete();
        const incompletePromised =
          expectedBytes !== null && sentBytes < expectedBytes;
        if (options.endOnError && !incompletePromised &&
            !res.writableEnded && !res.destroyed) {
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
