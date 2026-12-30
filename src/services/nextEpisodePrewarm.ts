import { getApiBaseUrl } from '../utils/apiBaseUrl';

/**
 * Pré-aquecimento do PRÓXIMO episódio quando o servidor atual é MixDrop,
 * StreamTape ou um dos recentes (Vidara/Lulu/AnimesDigital) —
 * equivalente ao bysePrewarm pra esses provedores: enquanto o usuário
 * assiste o episódio atual, resolve o próximo no servidor (cache de
 * resolução compartilhado + ticket preparado health→iframe), pra troca de
 * episódio não pagar scrape/probe frio.
 *
 * Limites iguais aos do Byse: 1 inflight por cliente, prioridades
 * background < low < high (menor não perturba maior; igual/maior preempta)
 * e memória de aquecido pra não repetir dentro do TTL do provedor.
 */
export type NextEpisodePrewarmProvider =
  | 'mixdrop'
  | 'streamtape'
  | 'vidara'
  | 'lulu'
  | 'anidigital'
  | 'meusanimes';

export type NextEpisodePrewarmPriority = 'background' | 'low' | 'high';
export type NextEpisodePrewarmResult = 'warmed' | 'discarded' | 'aborted' | 'failed';

export interface NextEpisodePrewarmInput {
  provider: NextEpisodePrewarmProvider;
  id: number;
  /** Ausente = 'tv' (próximo episódio, uso histórico). Filme não tem S/E. */
  type?: 'movie' | 'tv';
  season?: number;
  episode?: number;
  name?: string;
  debounceMs?: number;
  priority?: NextEpisodePrewarmPriority;
}

/** Server key do modal → provedor prewarmável (Byse tem módulo próprio). */
export function prewarmProviderForServerKey(
  serverKey: string
): NextEpisodePrewarmProvider | null {
  switch (serverKey) {
    case 'srv_mixdrop': return 'mixdrop';
    case 'srv_streamtape': return 'streamtape';
    case 'srv_vidara': return 'vidara';
    case 'srv_lulu': return 'lulu';
    case 'srv_anidigital': return 'anidigital';
    case 'srv_meusanimes': return 'meusanimes';
    default: return null;
  }
}

// Memória de aquecido por provedor, abaixo do TTL de resolução do servidor
// (MixDrop 10min é o mais curto; StreamTape 20min; recentes 2-6h).
const WARMED_TTL_MS: Record<NextEpisodePrewarmProvider, number> = {
  mixdrop: 8 * 60 * 1000,
  streamtape: 15 * 60 * 1000,
  vidara: 60 * 60 * 1000,
  lulu: 60 * 60 * 1000,
  anidigital: 60 * 60 * 1000,
  meusanimes: 60 * 60 * 1000,
};

const PRIORITY_RANK: Record<NextEpisodePrewarmPriority, number> = {
  background: 0,
  low: 1,
  high: 2,
};

interface PendingPrewarm {
  key: string;
  priority: NextEpisodePrewarmPriority;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: NextEpisodePrewarmResult) => void;
  promise: Promise<NextEpisodePrewarmResult>;
}

interface ActivePrewarm {
  key: string;
  priority: NextEpisodePrewarmPriority;
  controller: AbortController;
  resolve: (result: NextEpisodePrewarmResult) => void;
  promise: Promise<NextEpisodePrewarmResult>;
}

let pending: PendingPrewarm | null = null;
let active: ActivePrewarm | null = null;
const warmedKeys = new Map<string, number>();
// Cache negativo com backoff (irmão do bysePrewarm): provedor que
// falha p/ este episódio não re-dispara a cada ciclo de prepare —
// 30s -> 2min -> 10min por falha consecutiva. Prewarm é oportunista;
// a troca real de episódio resolve pela abertura normal.
export const NEXT_EPISODE_PREWARM_FAILURE_BACKOFF_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];
const failedKeys = new Map<string, { until: number; count: number }>();

function recordPrewarmFailure(key: string) {
  const prev = failedKeys.get(key);
  const count = Math.min((prev?.count ?? 0) + 1, NEXT_EPISODE_PREWARM_FAILURE_BACKOFF_MS.length);
  if (failedKeys.size >= 80 && !failedKeys.has(key)) failedKeys.delete(failedKeys.keys().next().value!);
  failedKeys.set(key, { until: Date.now() + NEXT_EPISODE_PREWARM_FAILURE_BACKOFF_MS[count - 1], count });
}

function prewarmKey(input: NextEpisodePrewarmInput): string {
  return input.type === 'movie'
    ? `${input.provider}:movie:${input.id}`
    : `${input.provider}:${input.id}:${input.season}:${input.episode}`;
}

/** URL de resolução (lookup/resolve) que aquece o cache do provedor. */
export function buildNextEpisodePrewarmUrl(input: NextEpisodePrewarmInput): string {
  const name = (input.name || '').slice(0, 160);
  const isMovie = input.type === 'movie';
  const params = new URLSearchParams({
    id: String(input.id),
    name,
  });
  if (!isMovie) {
    params.set('s', String(input.season));
    params.set('e', String(input.episode));
  }
  switch (input.provider) {
    case 'mixdrop':
      params.set('format', 'json');
      return `/api/md-stream?${params.toString()}`;
    case 'streamtape':
      return `/api/streamtape-resolve?${params.toString()}`;
    case 'vidara':
    case 'lulu':
      params.set('provider', input.provider);
      params.set('type', isMovie ? 'movie' : 'tv');
      return `/api/streamberry-lookup?${params.toString()}`;
    case 'anidigital': {
      const aniParams = new URLSearchParams({
        name,
        type: isMovie ? 'movie' : 'tv',
        tmdb_id: String(input.id),
        audio: 'dub',
      });
      if (!isMovie) {
        aniParams.set('s', String(input.season));
        aniParams.set('e', String(input.episode));
      }
      return `/api/anidigital-lookup?${aniParams.toString()}`;
    }
    case 'meusanimes': {
      const maParams = new URLSearchParams({
        name,
        type: isMovie ? 'movie' : 'tv',
        tmdb_id: String(input.id),
        audio: 'dub',
      });
      if (!isMovie) {
        maParams.set('s', String(input.season));
        maParams.set('e', String(input.episode));
      }
      return `/api/meusanimes-lookup?${maParams.toString()}`;
    }
  }
}

function isWarmedResponse(provider: NextEpisodePrewarmProvider, data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  // MixDrop/StreamTape respondem {success, fileId}; lookups, {available}.
  if (provider === 'mixdrop' || provider === 'streamtape') {
    return data.success === true && typeof data.fileId === 'string' && data.fileId.length > 0;
  }
  return data.available === true;
}

function cancelPending(result: NextEpisodePrewarmResult) {
  if (!pending) return;
  clearTimeout(pending.timer);
  const { resolve } = pending;
  pending = null;
  resolve(result);
}

function abortActive(result: NextEpisodePrewarmResult) {
  if (!active) return;
  const { controller, resolve } = active;
  active = null;
  controller.abort();
  resolve(result);
}

export function triggerNextEpisodePrewarm(
  input: NextEpisodePrewarmInput
): Promise<NextEpisodePrewarmResult> {
  const numId = Number(input.id);
  if (!Number.isInteger(numId) || numId < 1) return Promise.resolve('discarded');
  if (input.type !== 'movie') {
    if (!Number.isInteger(input.season) || (input.season as number) < 1) return Promise.resolve('discarded');
    if (!Number.isInteger(input.episode) || (input.episode as number) < 1) return Promise.resolve('discarded');
  }

  const key = prewarmKey(input);
  const priority: NextEpisodePrewarmPriority = input.priority ?? 'high';
  const rank = PRIORITY_RANK[priority];

  const warmedUntil = warmedKeys.get(key);
  if (warmedUntil && warmedUntil > Date.now()) return Promise.resolve('warmed');
  if (warmedUntil) warmedKeys.delete(key);
  const failed = failedKeys.get(key);
  if (failed && failed.until > Date.now()) return Promise.resolve('failed');

  if (pending?.key === key) {
    if (rank > PRIORITY_RANK[pending.priority]) pending.priority = priority;
    return pending.promise;
  }
  if (active?.key === key) {
    if (rank > PRIORITY_RANK[active.priority]) active.priority = priority;
    return active.promise;
  }
  if (pending && rank < PRIORITY_RANK[pending.priority]) return Promise.resolve('discarded');
  if (active && rank < PRIORITY_RANK[active.priority]) return Promise.resolve('discarded');

  cancelPending('aborted');
  abortActive('aborted');

  const delay = typeof input.debounceMs === 'number' ? Math.max(0, input.debounceMs) : 250;
  let resolvePromise!: (result: NextEpisodePrewarmResult) => void;
  const promise = new Promise<NextEpisodePrewarmResult>((resolve) => {
    resolvePromise = resolve;
  });

  const timer = setTimeout(() => {
    if (pending?.timer !== timer) return;
    const effectivePriority = pending.priority;
    pending = null;

    const controller = new AbortController();
    const entry: ActivePrewarm = {
      key, priority: effectivePriority, controller, resolve: resolvePromise, promise,
    };
    active = entry;
    // Teto do prewarm: resolução fria de recente pode levar ~10s no
    // servidor; além disso não vale segurar o slot único do cliente.
    let capFired = false;
    const capTimer = setTimeout(() => { capFired = true; controller.abort(); }, 15000);

    fetch(`${getApiBaseUrl()}${buildNextEpisodePrewarmUrl(input)}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .then((data) => {
        let result: NextEpisodePrewarmResult;
        if (isWarmedResponse(input.provider, data)) {
          if (warmedKeys.size >= 80) warmedKeys.delete(warmedKeys.keys().next().value!);
          warmedKeys.set(key, Date.now() + WARMED_TTL_MS[input.provider]);
          failedKeys.delete(key);
          result = 'warmed';
        } else if (capFired) {
          // Teto de 15s estourado é falha do provedor, não preempção.
          recordPrewarmFailure(key);
          result = 'failed';
        } else {
          result = controller.signal.aborted ? 'aborted' : 'failed';
          if (result === 'failed') recordPrewarmFailure(key);
        }
        clearTimeout(capTimer);
        if (active === entry) active = null;
        resolvePromise(result);
      })
      .catch(() => {
        clearTimeout(capTimer);
        if (capFired || !controller.signal.aborted) recordPrewarmFailure(key);
        if (active === entry) active = null;
        resolvePromise(capFired ? 'failed' : controller.signal.aborted ? 'aborted' : 'failed');
      });
  }, delay);

  pending = { key, priority, timer, resolve: resolvePromise, promise };
  return promise;
}

export function cancelNextEpisodePrewarm(abortInflight = false) {
  if (pending && pending.priority !== 'high') cancelPending('aborted');
  if (abortInflight && active && active.priority !== 'high') abortActive('aborted');
}
