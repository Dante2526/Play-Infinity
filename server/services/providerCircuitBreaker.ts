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
  now?: () => number;
}

interface BreakerState {
  failures: number;
  openUntil: number;
  halfOpenInFlight: boolean;
}

export function createProviderCircuitBreaker(options: ProviderCircuitBreakerOptions = {}) {
  const threshold = Math.max(1, options.failureThreshold ?? 5);
  const cooldownMs = Math.max(0, options.cooldownMs ?? 60000);
  const now = options.now || Date.now;
  const states = new Map<string, BreakerState>();

  function state(provider: string): BreakerState {
    let value = states.get(provider);
    if (!value) {
      if (states.size >= 64) states.delete(states.keys().next().value!);
      value = { failures: 0, openUntil: 0, halfOpenInFlight: false };
      states.set(provider, value);
    }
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
          // Venceu o cooldown: sonda única.
          if (value.halfOpenInFlight) return false;
          value.halfOpenInFlight = true;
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
    },
    /** Só falha transitória do upstream conta pro freio. */
    recordTransientFailure(provider: string): void {
      const value = state(provider);
      value.halfOpenInFlight = false;
      value.failures = Math.min(threshold, value.failures + 1);
      if (value.failures >= threshold) value.openUntil = now() + cooldownMs;
    },
    /** Falha definitiva não pune nem perdoa: só libera a sonda half-open. */
    recordDefinitive(provider: string): void {
      const value = state(provider);
      if (value.halfOpenInFlight) {
        // Upstream respondeu (não é queda): fecha o breaker.
        value.halfOpenInFlight = false;
        value.failures = 0;
        value.openUntil = 0;
      }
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
