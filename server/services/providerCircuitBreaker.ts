/**
 * Circuit-breaker por provedor (freio automático, NÃO confundir com os
 * server-blocks manuais do admin): após N falhas TRANSITÓRIAS consecutivas
 * (429/5xx/rede/timeout do upstream), o provedor "abre" por um cooldown e
 * as resoluções falham rápido sem martelar o upstream nem segurar o
 * startup do player. Passado o cooldown, uma única sonda half-open decide:
 * sucesso fecha, falha reabre.
 *
 * Falha definitiva (título fora do catálogo, 404 de página) NÃO conta:
 * provedor saudável respondendo "não tenho" não é provedor caído.
 * Sucesso zera o contador. `force` do usuário pode furar o breaker via
 * `allow(..., { force: true })` nos chamadores que quiserem.
 */
export interface ProviderCircuitBreakerOptions {
  /** Falhas transitórias consecutivas pra abrir. Padrão 5. */
  failureThreshold?: number;
  /** Cooldown aberto antes da sonda half-open. Padrão 60s. */
  cooldownMs?: number;
  /** Teto da sonda half-open sem registro: passado ele, a sonda é
   * considerada vazada (chamador retornou sem record*) e outra pode
   * sondar — sem isso um caminho sem registro mata o provedor no
   * worker até restart. Padrão 30s (acima dos deadlines de resolução). */
  halfOpenLeaseMs?: number;
  now?: () => number;
}

interface BreakerState {
  failures: number;
  openUntil: number;
  halfOpenInFlight: boolean;
  halfOpenSince: number;
}

export function createProviderCircuitBreaker(options: ProviderCircuitBreakerOptions = {}) {
  const threshold = Math.max(1, options.failureThreshold ?? 5);
  const cooldownMs = Math.max(0, options.cooldownMs ?? 60000);
  const halfOpenLeaseMs = Math.max(1000, options.halfOpenLeaseMs ?? 30000);
  const now = options.now || Date.now;
  const states = new Map<string, BreakerState>();

  function state(provider: string): BreakerState {
    let value = states.get(provider);
    if (value) {
      // LRU: uso recente vai p/ o fim da fila de despejo.
      states.delete(provider);
      states.set(provider, value);
      return value;
    }
    if (states.size >= 64) {
      // Despeja o ocioso/fechado mais antigo — nunca um host ATIVO
      // aberto (despejar resetava o freio e o upstream caído voltava a
      // ser martelado). Se todos estão abertos/em sonda, sai o que
      // expira primeiro (menor openUntil).
      const nowMs = now();
      let victim: string | null = null;
      let victimOpenUntil = Number.POSITIVE_INFINITY;
      for (const [key, candidate] of states) {
        const active = candidate.openUntil > nowMs || candidate.halfOpenInFlight;
        if (!active) { victim = key; break; }
        if (candidate.openUntil < victimOpenUntil) {
          victimOpenUntil = candidate.openUntil;
          victim = key;
        }
      }
      if (victim !== null) states.delete(victim);
    }
    value = { failures: 0, openUntil: 0, halfOpenInFlight: false, halfOpenSince: 0 };
    states.set(provider, value);
    return value;
  }

  return {
    /**
     * true = pode tentar o upstream. Aberto e dentro do cooldown = false.
     * Cooldown vencido = half-open: só a primeira chamada sonda, as demais
     * continuam falhando rápido até a sonda reportar sucesso/falha.
     */
    allow(provider: string, opts: { force?: boolean } = {}): boolean {
      if (opts.force) return true;
      const value = state(provider);
      if (value.openUntil <= now()) {
        if (value.openUntil > 0) {
          // Venceu o cooldown: sonda única. Sonda sem registro além do
          // lease vazou (retorno sem record*): libera pra nova sonda em
          // vez de matar o provedor no worker até restart.
          if (value.halfOpenInFlight && now() - value.halfOpenSince < halfOpenLeaseMs) return false;
          value.halfOpenInFlight = true;
          value.halfOpenSince = now();
        }
        return true;
      }
      return false;
    },
    recordSuccess(provider: string): void {
      const value = state(provider);
      value.failures = 0;
      value.openUntil = 0;
      value.halfOpenInFlight = false;
      value.halfOpenSince = 0;
    },
    /** Só falha transitória do upstream conta pro freio. */
    recordTransientFailure(provider: string): void {
      const value = state(provider);
      value.halfOpenInFlight = false;
      value.halfOpenSince = 0;
      value.failures = Math.min(threshold, value.failures + 1);
      if (value.failures >= threshold) value.openUntil = now() + cooldownMs;
    },
    /** Falha definitiva não pune nem perdoa: só libera a sonda half-open. */
    recordDefinitive(provider: string): void {
      const value = state(provider);
      if (value.halfOpenInFlight) {
        // Upstream respondeu (não é queda): fecha o breaker.
        value.halfOpenInFlight = false;
        value.halfOpenSince = 0;
        value.failures = 0;
        value.openUntil = 0;
      }
    },
    /** Libera a sonda half-open sem sucesso/falha (caminho sem upstream:
     * sem candidatos, cache, desistência). Sem isto a sonda vaza. */
    releaseHalfOpen(provider: string): void {
      const value = states.get(provider);
      if (!value) return;
      value.halfOpenInFlight = false;
      value.halfOpenSince = 0;
    },
    isOpen(provider: string): boolean {
      return state(provider).openUntil > now();
    },
    reset(provider?: string): void {
      if (provider) states.delete(provider);
      else states.clear();
    },
  };
}

export type ProviderCircuitBreaker = ReturnType<typeof createProviderCircuitBreaker>;
