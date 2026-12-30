import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { isSmartTvUserAgent } from '../utils/smartTvKeys';

/**
 * Pré-aquecimento oportunista do BYSE (1 requisição por cliente, no máximo).
 *
 * Prioridades (item 7 das melhorias Byse):
 * - 'high':       próximo episódio e Byse frio preterido durante a reprodução
 *                 (VideoPlayerModal). Nunca é abortado por hover/detalhes/home.
 * - 'low':        intenção explícita do usuário — hover/foco em card, abrir
 *                 DetailsPage/hover de episódio, item #1 de Continuar Assistindo.
 * - 'background': especulativo da Home (hero/top da fileira principal, item 5).
 *                 Não compete com hover/detalhes nem com a abertura do player.
 *
 * Regras: quem chega com prioridade MENOR que a pendente/em andamento é
 * descartado sem perturbar quem está aquecendo; prioridade igual ou maior
 * preempta (preserva o comportamento histórico de hover abortar hover mais
 * antigo e o limite estrito de 1 inflight por cliente).
 */
export type BysePrewarmPriority = 'background' | 'low' | 'high';

/** 'warmed' inclui "já estava aquecido na memória" (sem nova requisição). */
export type BysePrewarmResult = 'warmed' | 'discarded' | 'aborted' | 'failed';

export interface BysePrewarmInput {
  id: number;
  type?: 'movie' | 'tv' | 'series';
  season?: number;
  episode?: number;
  name?: string;
  debounceMs?: number;
  priority?: BysePrewarmPriority;
}

// Memória de aquecido no cliente: o cache do servidor dura ~2h30, então 2h
// deixa margem sem re-aquecer à toa dentro da mesma sessão longa.
export const BYSE_PREWARM_TTL_MS = 2 * 60 * 60 * 1000;

const PRIORITY_RANK: Record<BysePrewarmPriority, number> = {
  background: 0,
  low: 1,
  high: 2,
};

interface PendingPrewarm {
  key: string;
  priority: BysePrewarmPriority;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: BysePrewarmResult) => void;
  promise: Promise<BysePrewarmResult>;
}

interface ActivePrewarm {
  key: string;
  priority: BysePrewarmPriority;
  controller: AbortController;
  resolve: (result: BysePrewarmResult) => void;
  promise: Promise<BysePrewarmResult>;
}

let pending: PendingPrewarm | null = null;
let active: ActivePrewarm | null = null;
const warmedKeys = new Map<string, number>();
// Cache negativo com backoff: título que falha no Byse não re-dispara
// a cada hover/foco/efeito — era a fileira de byse-resolve 502 no
// console (T7E25; Jogos Vorazes id=131631 dezenas de vezes em
// 2026-12-23, porque só o 404 entrava no cache e o 502, não).
// 404 definitivo: 10min direto. 502/429/rede: backoff exponencial
// 30s -> 2min -> 10min por falha consecutiva do MESMO título.
// Prewarm é oportunista: a abertura real do player não passa por aqui,
// então segurar o prewarm nunca bloqueia reprodução — só para o loop.
export const BYSE_PREWARM_NEGATIVE_TTL_MS = 10 * 60 * 1000;
export const BYSE_PREWARM_FAILURE_BACKOFF_MS = [30 * 1000, 2 * 60 * 1000, BYSE_PREWARM_NEGATIVE_TTL_MS];
const failedKeys = new Map<string, { until: number; count: number }>();

function recordPrewarmFailure(key: string, definitive: boolean) {
  const prev = failedKeys.get(key);
  const count = definitive
    ? BYSE_PREWARM_FAILURE_BACKOFF_MS.length
    : Math.min((prev?.count ?? 0) + 1, BYSE_PREWARM_FAILURE_BACKOFF_MS.length);
  if (failedKeys.size >= 80 && !failedKeys.has(key)) failedKeys.delete(failedKeys.keys().next().value!);
  failedKeys.set(key, { until: Date.now() + BYSE_PREWARM_FAILURE_BACKOFF_MS[count - 1], count });
}

function prewarmKey(isTv: boolean, id: number, season: number, episode: number): string {
  return `${isTv ? 'tv' : 'movie'}:${id}:${season}:${episode}`;
}

function cancelPending(result: BysePrewarmResult) {
  if (!pending) return;
  clearTimeout(pending.timer);
  const { resolve } = pending;
  pending = null;
  resolve(result);
}

function abortActive(result: BysePrewarmResult) {
  if (!active) return;
  const { controller, resolve } = active;
  active = null;
  controller.abort();
  resolve(result);
}

export function triggerBysePrewarm(input: BysePrewarmInput): Promise<BysePrewarmResult> {
  const numId = Number(input.id);
  if (!Number.isInteger(numId) || numId < 1) return Promise.resolve('discarded');

  const isTv = input.type === 'tv' || input.type === 'series';
  const s = isTv ? Math.max(1, Number(input.season) || 1) : 0;
  const e = isTv ? Math.max(1, Number(input.episode) || 1) : 0;
  const key = prewarmKey(isTv, numId, s, e);
  const priority: BysePrewarmPriority = input.priority ?? 'low';
  const rank = PRIORITY_RANK[priority];

  // Se o mesmo item já foi aquecido recentemente, não duplica nem perturba o atual.
  const warmedUntil = warmedKeys.get(key);
  if (warmedUntil && warmedUntil > Date.now()) return Promise.resolve('warmed');
  if (warmedUntil) warmedKeys.delete(key);
  const failed = failedKeys.get(key);
  if (failed && failed.until > Date.now()) return Promise.resolve('failed');
  // Expirado mantém o count: a próxima falha sobe o degrau do backoff.

  // Mesmo item já pendente/em andamento: junta-se a ele (sem duplicar) e
  // eleva a prioridade se quem chegou agora é mais importante — assim um
  // próximo-episódio (high) que coincide com um hover (low) fica protegido.
  if (pending?.key === key) {
    if (rank > PRIORITY_RANK[pending.priority]) pending.priority = priority;
    return pending.promise;
  }
  if (active?.key === key) {
    if (rank > PRIORITY_RANK[active.priority]) active.priority = priority;
    return active.promise;
  }

  // Prioridade menor que a de quem está pendente/em andamento: descarta sem
  // abortar. É isto que impede hover/home de matar o prewarm do próximo
  // episódio (high) e a Home (background) de competir com hover/detalhes.
  if (pending && rank < PRIORITY_RANK[pending.priority]) return Promise.resolve('discarded');
  if (active && rank < PRIORITY_RANK[active.priority]) return Promise.resolve('discarded');

  // Prioridade igual ou maior preempta: limpa o debounce pendente e aborta o
  // inflight de OUTRO item (limite estrito de 1 por cliente).
  cancelPending('aborted');
  abortActive('aborted');

  const delay = typeof input.debounceMs === 'number' ? Math.max(0, input.debounceMs) : 250;

  let resolvePromise!: (result: BysePrewarmResult) => void;
  const promise = new Promise<BysePrewarmResult>((resolve) => {
    resolvePromise = resolve;
  });

  // Debounce ágil (0-50ms na DetailsPage, 450ms no hover/foco de cards).
  const timer = setTimeout(() => {
    if (pending?.timer !== timer) return;
    // Prioridade pode ter sido elevada por um join de mesmo item no debounce.
    const effectivePriority = pending.priority;
    pending = null;

    const controller = new AbortController();
    const entry: ActivePrewarm = { key, priority: effectivePriority, controller, resolve: resolvePromise, promise };
    active = entry;

    const params = new URLSearchParams({
      id: String(numId),
      name: (input.name || '').slice(0, 160),
      prewarm: '1',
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
      .then(async (res) => {
        if (!res.ok) return { data: null, status: res.status };
        return { data: await res.json().catch(() => null), status: res.status };
      })
      .then(({ data, status }) => {
        let result: BysePrewarmResult;
        if (data?.success && data?.fileId) {
          if (warmedKeys.size >= 80) warmedKeys.delete(warmedKeys.keys().next().value!);
          warmedKeys.set(key, Date.now() + BYSE_PREWARM_TTL_MS);
          failedKeys.delete(key);
          result = 'warmed';
        } else {
          result = controller.signal.aborted ? 'aborted' : 'failed';
          // 404 definitivo (ou HTTP 200 prewarm com noSource=true) e
          // falha transitória (502/429/200 unavailable) entram no cache
          // negativo com backoff por título; abort por preempção, não.
          if (result === 'failed') recordPrewarmFailure(key, status === 404 || Boolean(data?.noSource));
        }
        // Limpa o ativo ANTES de resolver: quem aguarda a promise (fila da
        // Home) precisa enxergar o slot livre ao disparar o próximo item.
        if (active === entry) active = null;
        resolvePromise(result);
      })
      .catch(() => {
        // Erro de rede também entra no backoff (sem rede, cada hover
        // re-disparava); abort por preempção não pune o título.
        if (!controller.signal.aborted) recordPrewarmFailure(key, false);
        if (active === entry) active = null;
        resolvePromise(controller.signal.aborted ? 'aborted' : 'failed');
      });
  }, delay);

  pending = { key, priority, timer, resolve: resolvePromise, promise };
  return promise;
}

export function cancelBysePrewarm(abortInflight = false) {
  // Hover saindo do card / cleanup da DetailsPage só cancelam o que é
  // descartável: um prewarm 'high' (próximo episódio) pendente ou em
  // andamento nunca é cancelado por aqui.
  if (pending && pending.priority !== 'high') cancelPending('aborted');
  // Só aborta o in-flight se explicitamente solicitado (ex: desmontagem ao trocar de tela),
  // para permitir que o aquecimento termine e popule o cache caso o usuário clique em Assistir rapidamente.
  if (abortInflight && active && active.priority !== 'high') abortActive('aborted');
}

/* ------------------------------------------------------------------ */
/* Item 5 — seleção de candidatos da Home (hero + fileira principal)   */
/* ------------------------------------------------------------------ */

export interface BysePrewarmCandidate {
  id: number;
  type: 'movie' | 'tv';
  season?: number;
  episode?: number;
  name: string;
  key: string;
}

type LooseItem = Record<string, any> | null | undefined;

function candidateFromItem(item: LooseItem, historyItems: LooseItem[]): BysePrewarmCandidate | null {
  if (!item) return null;
  // Só títulos com chance real de Byse: filme/série (nunca live/anime) com tmdbId.
  if (item.type === 'live' || item.isLive || item.type === 'anime' || item.isAnime) return null;
  if (item.category === 'animes' || item.serverKey === 'srv_anidigital' || item.serverKey === 'srv_meusanimes') return null;
  const rawType = item.mediaType || item.type;
  const isSeries = rawType === 'series' || rawType === 'tv';
  if (!isSeries && rawType !== 'movie') return null;
  const tmdbId = Number(item.tmdbId);
  if (!Number.isInteger(tmdbId) || tmdbId < 1) return null;

  const name = String(item.title || item.name || '');
  if (!isSeries) {
    return { id: tmdbId, type: 'movie', name, key: prewarmKey(false, tmdbId, 0, 0) };
  }

  // Série: episódio do histórico quando houver, senão S1E1.
  const saved = historyItems.find(
    (h) => h && Number(h.tmdbId || h.id) === tmdbId && ((h.mediaType || h.type) === 'series' || h.type === 'tv'),
  );
  if (saved?.isAnime || saved?.serverKey === 'srv_anidigital' || saved?.serverKey === 'srv_meusanimes') return null;
  const season = Math.max(1, Number(saved?.season) || 1);
  const episode = Math.max(1, Number(saved?.episodeNumber ?? saved?.episode) || 1);
  return { id: tmdbId, type: 'tv', season, episode, name, key: prewarmKey(true, tmdbId, season, episode) };
}

/**
 * Top ~3 da Home: o hero atual (primeiro do carrossel) + os primeiros da
 * fileira principal ("10 Mais Assistidos"), deduplicados. Puro/testável;
 * quem agenda (idle, 1 por vez, prioridade background) é a HomePage.
 */
export function selectHomeBysePrewarmCandidates(input: {
  heroItems?: LooseItem[];
  rowItems?: LooseItem[];
  historyItems?: LooseItem[];
  limit?: number;
}): BysePrewarmCandidate[] {
  const limit = Math.max(0, input.limit ?? 3);
  const historyItems = input.historyItems || [];
  const ordered: LooseItem[] = [
    ...(input.heroItems?.slice(0, 1) || []),
    ...(input.rowItems || []),
  ];
  const seen = new Set<string>();
  const candidates: BysePrewarmCandidate[] = [];
  for (const item of ordered) {
    if (candidates.length >= limit) break;
    const candidate = candidateFromItem(item, historyItems);
    if (!candidate || seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    candidates.push(candidate);
  }
  return candidates;
}

/**
 * SmartTV fraco (UA de TV — mesmo sinal usado no modal/App; o hook
 * useSmartTV também marca desktop grande sem touch como TV, por isso aqui
 * é só UA) ou economia de dados: não gastar rede/CPU com prewarm
 * especulativo da Home. Hover/foco e próximo episódio seguem normais.
 */
export function shouldSkipHomeBysePrewarm(input: { userAgent?: string; saveData?: boolean }): boolean {
  if (input.saveData) return true;
  return isSmartTvUserAgent(input.userAgent || '');
}
