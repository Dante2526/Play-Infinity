import os from 'node:os';
import { Worker } from 'node:worker_threads';

/**
 * Resolvedor de Proof-of-Work do BYSE em worker threads.
 *
 * Diagnóstico em produção (VPS Oracle, 2 vCPU AMD EPYC): com a implementação anterior
 * (buffers alocados a cada tentativa, 1 thread) a resolução fria levava ~8,5s em média e
 * 2 de 4 tentativas estouravam o teto de 10s ("PoW não convergiu") => BYSE indisponível.
 *
 * Esta versão:
 *  1. Reutiliza todos os buffers (zero alocação por tentativa) => ~2,9x mais hashes/s
 *     com resultado bit-a-bit idêntico ao algoritmo original (validado em teste).
 *  2. Divide o espaço de busca entre N threads (lanes intercaladas: start=k, step=N);
 *     a primeira solução válida vence e as demais threads são encerradas. O custo total de
 *     CPU é o mesmo, mas a latência cai ~N vezes quando há núcleos livres.
 */
const WORKER_SOURCE = String.raw`
"use strict";
const { parentPort } = require("node:worker_threads");

const POW_BE = 512, POW_LT = POW_BE - 1, POW_DR = 2, POW_LR = 2654435761, POW_HR = 2246822519;
const E0 = new Uint32Array([1779033703, 3144134277, 1013904242, 2773480762]);
const e = new Uint32Array(4);
const r = new Uint32Array(POW_BE);
const out = new Uint32Array(8);

function mix(t) {
  let a = t[0], b = t[1], c = t[2], d = t[3];
  a = (a + b) >>> 0; d ^= a; d = ((d << 16) | (d >>> 16)) >>> 0;
  c = (c + d) >>> 0; b ^= c; b = ((b << 12) | (b >>> 20)) >>> 0;
  a = (a + b) >>> 0; d ^= a; d = ((d << 8) | (d >>> 24)) >>> 0;
  c = (c + d) >>> 0; b ^= c; b = ((b << 7) | (b >>> 25)) >>> 0;
  t[0] = a; t[1] = b; t[2] = c; t[3] = d;
}

function leadingZeros(t) {
  let z = 0;
  for (let i = 0; i < t.length; i++) {
    const n = t[i];
    if (n === 0) { z += 32; continue; }
    return z + Math.clz32(n);
  }
  return z;
}

function hashLeadingZeros(str) {
  e[0] = E0[0]; e[1] = E0[1]; e[2] = E0[2]; e[3] = E0[3];
  for (let i = 0; i < str.length; i++) {
    e[0] = (e[0] + (str.charCodeAt(i) & 255)) >>> 0;
    e[0] = ((e[0] << 7) | (e[0] >>> 25)) >>> 0;
    mix(e);
  }
  for (let i = 0; i < 8; i++) mix(e);
  for (let i = 0; i < POW_BE; i++) { mix(e); r[i] = (e[0] ^ e[2]) >>> 0; }
  for (let i = 0; i < POW_DR; i++) {
    for (let s = 0; s < POW_BE; s++) {
      const a = r[s] & POW_LT;
      let c = (r[s] + r[a]) >>> 0;
      c = ((c << 13) | (c >>> 19)) >>> 0;
      c = (c ^ Math.imul(r[(s + 1) & POW_LT], POW_LR)) >>> 0;
      r[s] = c; e[0] = (e[0] ^ c) >>> 0; mix(e);
    }
  }
  const o = POW_BE / 8;
  for (let i = 0; i < 8; i++) {
    mix(e);
    let s = e[0];
    const a = i * o;
    for (let c = 0; c < o; c++) {
      const d = r[a + c];
      s = (s + d) >>> 0; s = ((s << 5) | (s >>> 27)) >>> 0; s = (s ^ Math.imul(d, POW_HR)) >>> 0;
    }
    out[i] = (s ^ e[2]) >>> 0;
  }
  return leadingZeros(out);
}

parentPort.on("message", (m) => {
  const { nonce, difficulty, timeoutMs } = m;
  if (!(typeof nonce === "string") || !(typeof difficulty === "number")) {
    parentPort.postMessage({ id: m.id, solution: null, error: "argumentos invalidos" });
    return;
  }
  if (difficulty <= 0) { parentPort.postMessage({ id: m.id, solution: "0" }); return; }
  const step = Math.max(1, Math.floor(Number(m.step) || 1));
  let s = Math.max(0, Math.floor(Number(m.start) || 0));
  const prefix = nonce + ":";
  const start = Date.now();
  for (;;) {
    for (let c = 0; c < 256; c++) {
      if (hashLeadingZeros(prefix + s) >= difficulty) {
        parentPort.postMessage({ id: m.id, solution: String(s), ms: Date.now() - start });
        return;
      }
      s += step;
    }
    if (Date.now() - start > timeoutMs) {
      parentPort.postMessage({ id: m.id, solution: null, ms: Date.now() - start, timeout: true });
      return;
    }
  }
});
`;

type Job = { nonce: string; difficulty: number; expires: number; resolve: (value: string | null) => void };

const queue: Job[] = [];

const CORES = Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
/** Orçamento total de threads de PoW deste processo (2 a 4). */
const MAX_THREADS = Math.min(4, Math.max(2, CORES));
/** Máximo de lanes (threads) que um único job pode usar quando há núcleos livres. */
const MAX_LANES_PER_JOB = Math.min(2, MAX_THREADS);
const MAX_QUEUE_LENGTH = 8;
let activeThreads = 0;

function pump() {
  while (activeThreads < MAX_THREADS && queue.length > 0) {
    const job = queue.shift()!;
    const remaining = job.expires - Date.now();
    if (remaining <= 0) {
      job.resolve(null);
      continue;
    }

    // Job isolado usa todas as lanes livres; jobs concorrentes dividem as threads.
    const lanes = Math.max(1, Math.min(MAX_LANES_PER_JOB, MAX_THREADS - activeThreads));
    activeThreads += lanes;

    const workers: Worker[] = [];
    let settled = false;
    let pendingLanes = lanes;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const release = () => {
      activeThreads = Math.max(0, activeThreads - lanes);
    };

    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const w of workers) void w.terminate().catch(() => {});
      release();
      job.resolve(value);
      pump();
    };

    // Uma lane sem solução (timeout/erro) só encerra o job quando TODAS falharem.
    const laneFailed = () => {
      pendingLanes--;
      if (pendingLanes <= 0) finish(null);
    };

    timer = setTimeout(() => finish(null), remaining);

    try {
      for (let lane = 0; lane < lanes; lane++) {
        const worker = new Worker(WORKER_SOURCE, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 32 } });
        workers.push(worker);
        let laneDone = false;
        const markDone = () => {
          if (laneDone) return false;
          laneDone = true;
          return true;
        };
        worker.once('message', value => {
          if (!markDone()) return;
          if (typeof value?.solution === 'string') finish(value.solution);
          else laneFailed();
        });
        worker.once('error', () => { if (markDone()) laneFailed(); });
        worker.once('exit', () => { if (markDone()) laneFailed(); });
        worker.postMessage({ id: 1, nonce: job.nonce, difficulty: job.difficulty, timeoutMs: remaining, start: lane, step: lanes });
      }
    } catch {
      finish(null);
    }
  }
}

export function solveBysePowAsync(nonce: string, difficulty: number, timeoutMs = 10000): Promise<string | null> {
  if (typeof nonce !== 'string' || nonce.length > 256 || !Number.isInteger(difficulty) || difficulty < 0 || difficulty > 24 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(null);
  if (difficulty === 0) return Promise.resolve('0');
  if (queue.length >= MAX_QUEUE_LENGTH) return Promise.resolve(null);
  return new Promise(resolve => {
    queue.push({ nonce, difficulty, expires: Date.now() + Math.min(timeoutMs, 30000), resolve });
    pump();
  });
}
