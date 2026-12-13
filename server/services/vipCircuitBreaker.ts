/**
 * Circuit-breakers do VIP Player (playerflix/myembed) — estado SOMENTE em
 * memória, com expiração e half-open.
 *
 * Antes, uma falha do fallback HTML gravava um bloqueio PERMANENTE em
 * data/server-blocks.json (arquivo de bloqueio MANUAL do admin) e o caminho
 * Ajax passava a ser pulado para sempre — mesmo com o Ajax saudável. Agora:
 *  - cada caminho tem o seu breaker (Ajax, HTML playerflix, HTML myembed):
 *    falha de um nunca bloqueia o outro;
 *  - nada é escrito em server-blocks.json (bloqueio manual do admin é
 *    lido à parte e continua valendo — ver isManualPlayerflixBlock);
 *  - aberto, o breaker expira após o cooldown e entra em half-open: UMA
 *    requisição de sonda passa; sucesso fecha, falha reabre com cooldown
 *    dobrado (teto), sem travar o provedor para sempre.
 */

export type BreakerGate = "closed" | "half-open" | "open";

export interface CircuitBreakerOptions {
  /** Falhas consecutivas para abrir. */
  failureThreshold: number;
  /** Cooldown inicial ao abrir (ms). */
  cooldownMs: number;
  /** Teto do cooldown com backoff exponencial (ms). */
  maxCooldownMs: number;
}

export class CircuitBreaker {
  private failures = 0;
  private openedUntil = 0;
  private currentCooldownMs: number;
  private halfOpenProbeInFlight = false;
  private halfOpenSince = 0;

  private readonly options: CircuitBreakerOptions;

  constructor(options: CircuitBreakerOptions) {
    this.options = options;
    this.currentCooldownMs = options.cooldownMs;
  }

  /**
   * Pode tentar agora? "closed" = fluxo normal; "half-open" = esta chamada
   * é a sonda única pós-cooldown (as demais recebem "open" até ela resolver);
   * "open" = pular sem bater no upstream.
   */
  tryAcquire(now: number = Date.now()): BreakerGate {
    if (this.openedUntil === 0) return "closed";
    if (now < this.openedUntil) return "open";
    // Sonda sem registro além do lease vazou: libera nova sonda.
    if (this.halfOpenProbeInFlight && now - this.halfOpenSince < 30000) return "open";
    this.halfOpenProbeInFlight = true;
    this.halfOpenSince = now;
    return "half-open";
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedUntil = 0;
    this.currentCooldownMs = this.options.cooldownMs;
    this.halfOpenProbeInFlight = false;
    this.halfOpenSince = 0;
  }

  recordFailure(now: number = Date.now()): void {
    const wasHalfOpenProbe = this.halfOpenProbeInFlight;
    this.halfOpenProbeInFlight = false;
    this.halfOpenSince = 0;
    this.failures += 1;
    if (wasHalfOpenProbe) {
      // Sonda falhou: reabre já com cooldown dobrado (teto).
      this.currentCooldownMs = Math.min(this.currentCooldownMs * 2, this.options.maxCooldownMs);
      this.openedUntil = now + this.currentCooldownMs;
      return;
    }
    if (this.failures >= this.options.failureThreshold) {
      this.openedUntil = now + this.currentCooldownMs;
    }
  }

  /** Libera a sonda half-open sem contar sucesso/falha (ex.: cliente desistiu). */
  releaseProbe(): void {
    this.halfOpenProbeInFlight = false;
    this.halfOpenSince = 0;
  }

  snapshot(now: number = Date.now()): { state: BreakerGate; failures: number; retryInMs: number } {
    const state: BreakerGate =
      this.openedUntil === 0 ? "closed" : now < this.openedUntil || this.halfOpenProbeInFlight ? "open" : "half-open";
    return { state, failures: this.failures, retryInMs: Math.max(0, this.openedUntil - now) };
  }
}

/**
 * Breakers independentes por caminho do VIP. O Ajax é o caminho principal
 * (extração direta); os HTML são fallback — a falha de um fallback jamais
 * pode derrubar o Ajax, e vice-versa.
 */
export const vipAjaxBreaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 2 * 60 * 1000, maxCooldownMs: 30 * 60 * 1000 });
export const vipPlayerflixHtmlBreaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 5 * 60 * 1000, maxCooldownMs: 30 * 60 * 1000 });
export const vipMyembedHtmlBreaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 5 * 60 * 1000, maxCooldownMs: 30 * 60 * 1000 });

/**
 * Bloqueio MANUAL do admin (data/server-blocks.json) para o playerflix:
 * continua sendo respeitado. Entradas gravadas pelo antigo auto-circuit-
 * breaker (blockedBy "auto-circuit-breaker") são ignoradas de propósito —
 * eram o bloqueio permanente que aposentamos; o breaker em memória com
 * half-open cuida disso agora, sem tocar no arquivo do admin.
 */
export function isManualPlayerflixBlock(blocks: unknown): boolean {
  if (!Array.isArray(blocks)) return false;
  return blocks.some((b: any) => {
    if (!b || b.blockedBy === "auto-circuit-breaker") return false;
    return b.serverKey === "playerflix.ink" || (typeof b.id === "string" && b.id.includes("playerflix"));
  });
}

// ──────────────────────────────────────────────────────────────────────────
// getVideo: cache curto + dedup de inflight.
//
// A mesma opção (host+hash) é resolvida repetidamente: probe de saúde,
// abertura, retry do watchdog, outro cliente no mesmo episódio. O link
// assinado devolvido tem validade desconhecida, então o cache é curto
// (5 min) e só guarda sucesso; chamadas concorrentes idênticas compartilham
// uma única requisição upstream.
// ──────────────────────────────────────────────────────────────────────────

export const VIP_GET_VIDEO_CACHE_TTL_MS = 5 * 60 * 1000;

interface GetVideoCacheEntry {
  streamUrl: string;
  expiresAt: number;
}

const getVideoCache = new Map<string, GetVideoCacheEntry>();
const getVideoInflight = new Map<string, Promise<string | null>>();

export type VipGetVideoFetch = (host: string, hash: string, timeoutMs: number) => Promise<string | null>;

/**
 * Resolve o stream de uma opção VIP com cache/dedup. `fetchImpl` faz o POST
 * getVideo de fato e retorna a URL do stream ou null. O deadline é do
 * chamador: timeoutMs é o orçamento restante dele.
 */
export async function resolveVipGetVideo(
  host: string,
  hash: string,
  timeoutMs: number,
  fetchImpl: VipGetVideoFetch,
  now: number = Date.now()
): Promise<string | null> {
  const key = `${host}/${hash}`;
  const cached = getVideoCache.get(key);
  if (cached && cached.expiresAt > now) return cached.streamUrl;
  if (cached) getVideoCache.delete(key);

  const inflight = getVideoInflight.get(key);
  if (inflight) return inflight;

  const promise = (async (): Promise<string | null> => {
    try {
      const streamUrl = await fetchImpl(host, hash, timeoutMs);
      if (streamUrl) {
        getVideoCache.set(key, { streamUrl, expiresAt: Date.now() + VIP_GET_VIDEO_CACHE_TTL_MS });
        // Poda oportunista: o mapa é pequeno (opções recentes), mas não
        // pode crescer sem limite num processo longevo.
        if (getVideoCache.size > 500) {
          const cutoff = Date.now();
          for (const [k, v] of getVideoCache) {
            if (v.expiresAt <= cutoff) getVideoCache.delete(k);
          }
        }
      }
      return streamUrl;
    } finally {
      getVideoInflight.delete(key);
    }
  })();
  getVideoInflight.set(key, promise);
  return promise;
}
