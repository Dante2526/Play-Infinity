import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { cancelBysePrewarm, triggerBysePrewarm } from './bysePrewarm';
import {
  cancelNextEpisodePrewarm,
  triggerNextEpisodePrewarm,
  type NextEpisodePrewarmProvider,
} from './nextEpisodePrewarm';
import { startupOrder, type CatalogueHint } from './playbackStartup';

/**
 * Pré-aquecimento dos Detalhes, candidates-first (item 3): substitui o
 * Byse cego (aquecia o BYSE sem saber se o título estava lá, mesmo
 * quando o primário era outro servidor já quente). Agora consulta
 * /api/playback-candidates do alvo exato do CTA (ou do episódio em
 * hover/foco), escolhe UM prewarm — o primário provável da abertura —
 * e descarta o resto:
 *
 * - primário BYSE frio → aquece o BYSE;
 * - primário MixDrop/StreamTape/Vidara/Lulu/AniDigital frio → aquece
 *   esse provedor (nextEpisodePrewarm, estendido pra filme);
 * - primário Saimo/Watch/VIP (sem rota de prewarm) + BYSE frio
 *   dublado listado → aquece o BYSE (fallback dublado pronto);
 * - primário já warm → nada (warm é mídia verificada recente);
 * - sem primário listado → nada: sem prova de catálogo não se aquece
 *   no escuro (a própria chamada de candidates dispara a discovery
 *   em background no servidor pra próxima abertura).
 *
 * Anime entra pelo AniDigital quando ele é o primário listado (antes
 * os Detalhes pulavam anime inteiro). Hints NÃO são cacheados no
 * cliente: cada disparo consulta candidates de novo — warm velho não
 * decide nada. Só há dedupe do disparo em andamento (mesmo alvo
 * junta-se a ele), backoff por alvo após falha e abort do anterior
 * quando um alvo novo chega (1 por vez, prioridade baixa: nunca
 * compete com o prewarm high do próximo episódio).
 */

export type DetailsPrewarmResult =
  | 'warmed'
  | 'none'
  | 'discarded'
  | 'aborted'
  | 'failed';

export interface DetailsPrewarmTarget {
  id: number;
  type: 'movie' | 'tv';
  season?: number;
  episode?: number;
  name?: string;
  isAnime?: boolean;
  debounceMs?: number;
  /** Reavaliado no disparo e antes de aquecer (online/oculto/kids...). */
  canRun?: () => boolean;
}

export interface DetailsPrewarmGateInput {
  online?: boolean;
  saveData?: boolean;
  effectiveType?: string;
  hidden?: boolean;
  /** Gate kids novo dos Detalhes: só aquece com reprodução liberada. */
  kidsAllowed?: boolean;
}

/**
 * Gates do prewarm especulativo dos Detalhes: offline, economia de
 * dados, rede 2G (slow-2g/2g), aba oculta ou kids sem liberação não
 * gastam rede/CPU aquecendo o que talvez nem possa tocar.
 */
export function shouldSkipDetailsPrewarm(input: DetailsPrewarmGateInput): boolean {
  if (input.online === false) return true;
  if (input.saveData) return true;
  const effectiveType = String(input.effectiveType || '').toLowerCase();
  if (effectiveType === 'slow-2g' || effectiveType === '2g') return true;
  if (input.hidden) return true;
  if (input.kidsAllowed !== true) return true;
  return false;
}

/** Ordem canônica do player (playerServers) p/ desempatar o primário. */
const CANONICAL_KEYS = [
  'srv_byse',
  'srv_anidigital',
  'srv_meusanimes',
  'srv_saimo_hls',
  'srv_saimo_mp4',
  'srv_saimo',
  'srv_mixdrop',
  'srv_vip',
  'srv_streamtape',
  'srv_vidara',
  'srv_lulu',
  'srv_watchplay',
];

const PROVIDER_BY_KEY: Record<string, NextEpisodePrewarmProvider> = {
  srv_mixdrop: 'mixdrop',
  srv_streamtape: 'streamtape',
  srv_vidara: 'vidara',
  srv_lulu: 'lulu',
  srv_anidigital: 'anidigital',
  srv_meusanimes: 'meusanimes',
};

export type DetailsPrewarmAction =
  | { kind: 'byse'; serverKey: string; primaryKey: string }
  | { kind: 'provider'; provider: NextEpisodePrewarmProvider; serverKey: string; primaryKey: string };

/**
 * Um único prewarm a partir dos hints (puro/testável): primário é o
 * primeiro LISTADO na mesma ordem da abertura (startupOrder: áudio
 * dublado primeiro, BYSE frio atrás de alternativa dublada rápida,
 * Watch reserva por último). Reserva sem listagem nunca é primário
 * aqui — aquecer sem prova era o Byse cego.
 */
export function chooseDetailsPrewarmAction(
  hints: Record<string, CatalogueHint>,
  opts: { isAnime?: boolean } = {},
): DetailsPrewarmAction | null {
  const keys = CANONICAL_KEYS.filter(
    (key) => opts.isAnime || (key !== 'srv_anidigital' && key !== 'srv_meusanimes'),
  );
  const ordered = startupOrder(keys, hints);
  const primaryKey = ordered.find((key) => hints[key]?.listed === true);
  if (!primaryKey) return null;

  const byseColdDubbed =
    hints.srv_byse?.listed === true &&
    hints.srv_byse?.warm !== true &&
    hints.srv_byse?.audioPriority === 0;

  if (primaryKey === 'srv_byse') {
    return hints.srv_byse?.warm === true
      ? null
      : { kind: 'byse', serverKey: 'srv_byse', primaryKey };
  }

  const provider = PROVIDER_BY_KEY[primaryKey];
  if (provider) {
    // Primário com rota própria já quente: nada a aquecer (nem o
    // fallback — um prewarm só, o do primário).
    return hints[primaryKey]?.warm === true
      ? null
      : { kind: 'provider', provider, serverKey: primaryKey, primaryKey };
  }

  // Saimo/Watch/VIP: sem rota de prewarm própria. O gasto útil é o
  // fallback dublado: BYSE frio dublado listado aquece; BYSE quente,
  // legendado ou sem listagem, nada.
  return byseColdDubbed
    ? { kind: 'byse', serverKey: 'srv_byse', primaryKey }
    : null;
}

const FAILURE_BACKOFF_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];
const failedTargets = new Map<string, { until: number; count: number }>();

function recordFailure(key: string) {
  const prev = failedTargets.get(key);
  const count = Math.min((prev?.count ?? 0) + 1, FAILURE_BACKOFF_MS.length);
  if (failedTargets.size >= 80 && !failedTargets.has(key)) {
    failedTargets.delete(failedTargets.keys().next().value!);
  }
  failedTargets.set(key, { until: Date.now() + FAILURE_BACKOFF_MS[count - 1], count });
}

function targetKey(target: DetailsPrewarmTarget): string {
  return target.type === 'tv'
    ? `tv:${target.id}:${target.season}:${target.episode}`
    : `movie:${target.id}`;
}

interface PendingDetailsPrewarm {
  key: string;
  timer: ReturnType<typeof setTimeout> | null;
  controller: AbortController | null;
  dispatched: 'byse' | 'provider' | null;
  resolve: (result: DetailsPrewarmResult) => void;
  promise: Promise<DetailsPrewarmResult>;
}

let pending: PendingDetailsPrewarm | null = null;

function abortPending() {
  if (!pending) return;
  const entry = pending;
  pending = null;
  if (entry.timer) clearTimeout(entry.timer);
  entry.controller?.abort();
  // Prewarm já despachado (prioridade baixa): aborta o inflight dele.
  // Os módulos protegem o 'high' do próximo episódio — cancelar aqui
  // nunca mata aquecimento high, mesmo se ele juntou-se ao mesmo alvo.
  if (entry.dispatched === 'byse') cancelBysePrewarm(true);
  if (entry.dispatched === 'provider') cancelNextEpisodePrewarm(true);
  entry.resolve('aborted');
}

/** Cleanup dos Detalhes (desmontar/trocar de título/gate fechou). */
export function cancelDetailsPrewarm() {
  abortPending();
}

export function triggerDetailsPrewarm(
  target: DetailsPrewarmTarget,
): Promise<DetailsPrewarmResult> {
  const id = Number(target.id);
  if (!Number.isInteger(id) || id < 1) return Promise.resolve('discarded');
  if (target.type === 'tv') {
    if (!Number.isInteger(target.season) || (target.season as number) < 1) {
      return Promise.resolve('discarded');
    }
    if (!Number.isInteger(target.episode) || (target.episode as number) < 1) {
      return Promise.resolve('discarded');
    }
  }
  if (target.canRun && !target.canRun()) return Promise.resolve('discarded');

  const key = targetKey(target);
  const failed = failedTargets.get(key);
  if (failed && failed.until > Date.now()) return Promise.resolve('failed');

  // Dedupe: mesmo alvo já pendente/em andamento junta-se a ele.
  if (pending?.key === key) return pending.promise;
  // Alvo novo preempta o anterior (debounce, candidates ou prewarm).
  abortPending();

  let resolvePromise!: (result: DetailsPrewarmResult) => void;
  const promise = new Promise<DetailsPrewarmResult>((resolve) => {
    resolvePromise = resolve;
  });
  const entry: PendingDetailsPrewarm = {
    key,
    timer: null,
    controller: null,
    dispatched: null,
    resolve: resolvePromise,
    promise,
  };
  pending = entry;

  const finish = (result: DetailsPrewarmResult) => {
    if (pending === entry) pending = null;
    if (result === 'failed') recordFailure(key);
    resolvePromise(result);
  };

  const delay =
    typeof target.debounceMs === 'number' ? Math.max(0, target.debounceMs) : 250;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (pending !== entry) return;
    if (target.canRun && !target.canRun()) {
      finish('discarded');
      return;
    }
    void runDetailsPrewarm(target, entry, finish);
  }, delay);

  return promise;
}

async function runDetailsPrewarm(
  target: DetailsPrewarmTarget,
  entry: PendingDetailsPrewarm,
  finish: (result: DetailsPrewarmResult) => void,
) {
  const identity =
    target.type === 'tv'
      ? `tv:${target.id}:${target.season}:${target.episode}`
      : `movie:${target.id}:`;
  const params = new URLSearchParams({
    id: String(target.id),
    type: target.type,
    s: String(target.type === 'tv' ? target.season : 0),
    e: String(target.type === 'tv' ? target.episode : 0),
    name: (target.name || '').slice(0, 160),
    refresh: '0',
  });

  const controller = new AbortController();
  entry.controller = controller;
  const capTimer = setTimeout(() => controller.abort(), 5000);

  let hints: Record<string, CatalogueHint> | null = null;
  try {
    const response = await fetch(
      `${getApiBaseUrl()}/api/playback-candidates?${params.toString()}`,
      { signal: controller.signal, cache: 'no-store' },
    );
    const data = response.ok ? await response.json().catch(() => null) : null;
    if (data && data.identity === identity && data.servers && typeof data.servers === 'object') {
      hints = data.servers as Record<string, CatalogueHint>;
    }
  } catch {
    hints = null;
  } finally {
    clearTimeout(capTimer);
    entry.controller = null;
  }

  // Preemptado/cancelado enquanto consultava: quem abortou já resolveu.
  if (pending !== entry) return;
  if (!hints) {
    finish('failed');
    return;
  }
  // Gate pode ter fechado durante a consulta (ocultou, caiu a rede,
  // trocou pra kids): não aquece.
  if (target.canRun && !target.canRun()) {
    finish('discarded');
    return;
  }

  const action = chooseDetailsPrewarmAction(hints, { isAnime: target.isAnime });
  if (!action) {
    finish('none');
    return;
  }

  entry.dispatched = action.kind;
  const result =
    action.kind === 'byse'
      ? await triggerBysePrewarm({
          id: target.id,
          type: target.type,
          season: target.season,
          episode: target.episode,
          name: target.name,
          debounceMs: 0,
          priority: 'low',
        })
      : await triggerNextEpisodePrewarm({
          provider: action.provider,
          id: target.id,
          type: target.type,
          season: target.season,
          episode: target.episode,
          name: target.name,
          debounceMs: 0,
          priority: 'low',
        });

  if (pending !== entry) return;
  finish(
    result === 'warmed'
      ? 'warmed'
      : result === 'aborted'
        ? 'aborted'
        : result === 'discarded'
          ? 'discarded'
          : 'failed',
  );
}
