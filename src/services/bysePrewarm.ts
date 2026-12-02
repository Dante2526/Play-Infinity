import { getApiBaseUrl } from '../utils/apiBaseUrl';

let activeController: AbortController | null = null;
let activeKey: string | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
const warmedKeys = new Map<string, number>();
const PREWARM_TTL_MS = 20 * 60 * 1000;

export function triggerBysePrewarm(input: {
  id: number;
  type?: 'movie' | 'tv' | 'series';
  season?: number;
  episode?: number;
  name?: string;
  debounceMs?: number;
}) {
  const numId = Number(input.id);
  if (!Number.isInteger(numId) || numId < 1) return;

  const isTv = input.type === 'tv' || input.type === 'series';
  const s = isTv ? Math.max(1, Number(input.season) || 1) : 0;
  const e = isTv ? Math.max(1, Number(input.episode) || 1) : 0;
  const key = `${isTv ? 'tv' : 'movie'}:${numId}:${s}:${e}`;

  // Se o mesmo item já foi aquecido recentemente ou está em andamento, não aborta nem duplica!
  const warmedUntil = warmedKeys.get(key);
  if (warmedUntil && warmedUntil > Date.now()) return;
  if (activeKey === key && activeController) return;

  // 1. Limpa qualquer timer anterior pendente (se o usuário mudou de item rapidamente)
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  // 2. Aborta qualquer requisição anterior de OUTRO item (limite estrito de 1 por cliente)
  if (activeController) {
    activeController.abort();
    activeController = null;
    activeKey = null;
  }

  const delay = typeof input.debounceMs === 'number' ? Math.max(0, input.debounceMs) : 250;

  // 3. Debounce ágil (0-50ms na DetailsPage, 450ms no hover/foco de cards)
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    const controller = new AbortController();
    activeController = controller;
    activeKey = key;

    const params = new URLSearchParams({
      id: String(numId),
      name: (input.name || '').slice(0, 160),
    });
    if (isTv) {
      params.set('s', String(s));
      params.set('e', String(e));
    }

    const url = `${getApiBaseUrl()}/api/byse-resolve?${params.toString()}`;

    fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
      .then((res) => {
        if (!res.ok) return null;
        return res.json().catch(() => null);
      })
      .then((data) => {
        if (data?.success && data?.fileId) {
          if (warmedKeys.size >= 80) warmedKeys.delete(warmedKeys.keys().next().value!);
          warmedKeys.set(key, Date.now() + PREWARM_TTL_MS);
        }
      })
      .catch(() => {
        // Ignora erros de abort ou rede (aquecimento oportunista e não-bloqueante)
      })
      .finally(() => {
        if (activeController === controller) {
          activeController = null;
          activeKey = null;
        }
      });
  }, delay);
}

export function cancelBysePrewarm(abortInflight = false) {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  // Só aborta o in-flight se explicitamente solicitado (ex: desmontagem ao trocar de tela),
  // para permitir que o aquecimento termine e popule o cache caso o usuário clique em Assistir rapidamente.
  if (abortInflight && activeController) {
    activeController.abort();
    activeController = null;
    activeKey = null;
  }
}
