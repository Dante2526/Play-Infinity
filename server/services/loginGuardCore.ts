// Limite de login pedido pelo dono (2027-01-01): 5 erros -> espera
// 15 minutos. Lógica pura (sem imports/tipos) p/ teste executar direto.
//
// Chave principal é conta+IP: atacante em outro IP não tranca a vítima,
// e cliente legítimo que acerta zera o contador dele. Teto por IP
// (20) segura varredura de várias contas do mesmo endereço sem punir
// casa/NAT com poucas contas. Bloqueio não se estende com novos erros
// durante a espera (senão vira trava perpétua).
export const LOGIN_GUARD_MAX_FAILURES = 5;
export const LOGIN_GUARD_IP_MAX_FAILURES = 20;
export const LOGIN_GUARD_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_GUARD_BLOCK_MS = 15 * 60 * 1000;

/** Estado: {count, windowStart, blockedUntil} | null */
export function guardDecision(state, now, maxFailures) {
  const max = maxFailures || LOGIN_GUARD_MAX_FAILURES;
  if (!state) return { blocked: false, retryAfterSec: 0, remaining: max };
  if (state.blockedUntil && state.blockedUntil > now) {
    return {
      blocked: true,
      retryAfterSec: Math.ceil((state.blockedUntil - now) / 1000),
      remaining: 0,
    };
  }
  if (!state.windowStart || now - state.windowStart >= LOGIN_GUARD_WINDOW_MS) {
    return { blocked: false, retryAfterSec: 0, remaining: max };
  }
  return {
    blocked: false,
    retryAfterSec: 0,
    remaining: Math.max(0, max - (state.count || 0)),
  };
}

export function guardRegisterFailure(state, now, maxFailures) {
  const max = maxFailures || LOGIN_GUARD_MAX_FAILURES;
  const current = guardDecision(state, now, max);
  if (current.blocked) return state; // não estende o bloqueio
  const inWindow = state && state.windowStart &&
    now - state.windowStart < LOGIN_GUARD_WINDOW_MS;
  const count = (inWindow ? (state.count || 0) : 0) + 1;
  const next = {
    count,
    windowStart: inWindow ? state.windowStart : now,
    blockedUntil: count >= max ? now + LOGIN_GUARD_BLOCK_MS : 0,
  };
  return next;
}

export function guardMessage(retryAfterSec) {
  const minutes = Math.max(1, Math.ceil((retryAfterSec || 0) / 60));
  return "Muitas tentativas sem sucesso. Aguarde " + minutes +
    (minutes === 1 ? " minuto" : " minutos") + " e tente novamente.";
}
