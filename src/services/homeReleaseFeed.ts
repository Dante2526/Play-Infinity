import { getApiBaseUrl } from '../utils/apiBaseUrl';
import {
  getDetails,
  getMovieReleases,
  getMovieReleasesByDate,
  getSeriesRecentEpisodes,
  getSeriesReleases,
  getSeriesReleasesByDate,
  TMDBItem,
} from './tmdb';
import {
  getAudioHint,
  isMediaAvailable,
  isMediaConfirmedDead,
  rememberAudioHint,
  UNAVAILABLE_TITLES_OR_IDS,
} from '../utils/mediaUtils';
import {
  CandidateEntry,
  RELEASE_CHECK_LIMIT,
  RELEASE_NEGATIVE_TTL_MS,
  RELEASE_POSITIVE_TTL_MS,
  SeasonTarget,
  hintKey,
  lookupResponseHasSource,
  mergeCandidates,
  normalizeAudioHint,
  parsePlayableBatch,
  pickCheckQueue,
  recentSeasonTarget,
} from './availabilityHints';

type ReleaseType = 'movie' | 'tv';

// Cache de confirmação por título: positivo 10min, negativo 10min (antes 60s
// fazia a fila re-checar os mesmos mortos a cada ciclo e famintar o resto).
const availability = new Map<string, { available: boolean; expires: number }>();
const lastAttempt = new Map<string, number>();
// Temporada recente conhecida por série (evita refetch de detalhes no ciclo).
const seasonTargets = new Map<number, { target: SeasonTarget | null; expires: number }>();
const storageKey = (type: ReleaseType) => `playinfinity:home-releases:v1:${type}`;

function allowed(item: TMDBItem) {
  return Number.isInteger(item.id) && item.id > 0 && item.poster_path && (item.title || item.name) &&
    !UNAVAILABLE_TITLES_OR_IDS.includes(item.id) && !/doraemon/i.test(item.title || item.name || '');
}

export function readHomeReleases(type: ReleaseType): TMDBItem[] {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey(type)) || 'null');
    if (data && Date.now() - data.savedAt < 24 * 60 * 60 * 1000 && Array.isArray(data.items)) {
      // Morto confirmado (dead*Ids) não volta nem pelo cache local.
      return data.items
        .filter((item: TMDBItem) => allowed(item)
          && !isMediaConfirmedDead({ id: item.id, title: item.title || item.name, type }))
        .slice(0, 20);
    }
  } catch { /* Storage can be disabled in private browsing. */ }
  return [];
}

/** Data efetiva de lançamento p/ ordenação da fileira. */
export function homeReleaseDateValue(
  item: TMDBItem,
  type: ReleaseType,
  source: number | undefined,
  recentEpisodesSource: number,
  now: number,
): number {
  const raw = Date.parse((type === 'movie' ? item.release_date : item.first_air_date) || '');
  const date = Number.isFinite(raw) ? raw : 0;
  // Temporada nova de série antiga: a estreia original é velha, mas o
  // episódio recente (janela de 90 dias da fonte) é o lançamento.
  if (type === 'tv' && source !== undefined && source >= recentEpisodesSource && recentEpisodesSource >= 0) {
    return Math.max(date, now - 90 * 24 * 60 * 60 * 1000);
  }
  return date;
}

/**
 * Ordem da fileira "Lançamentos": data de estreia primeiro,
 * popularidade só desempata. Antes valia a ordem dos candidatos
 * (fontes de popularidade primeiro) e lançamento de ontem ficava
 * atrás de popular de meses atrás.
 */
export function sortHomeReleases(
  items: TMDBItem[],
  type: ReleaseType,
  sourceById: Map<number, number> = new Map(),
  recentEpisodesSource = -1,
  now = Date.now(),
): TMDBItem[] {
  return [...items].sort((a, b) =>
    homeReleaseDateValue(b, type, sourceById.get(b.id), recentEpisodesSource, now)
    - homeReleaseDateValue(a, type, sourceById.get(a.id), recentEpisodesSource, now)
    || (b.popularity || 0) - (a.popularity || 0));
}

export function saveHomeReleases(type: ReleaseType, items: TMDBItem[]) {
  if (!items.length) return;
  try { localStorage.setItem(storageKey(type), JSON.stringify({ savedAt: Date.now(), items })); } catch { /* Keep the in-memory list. */ }
}

function rememberResult(type: ReleaseType, id: number, available: boolean) {
  if (availability.size >= 500) availability.delete(availability.keys().next().value!);
  availability.set(hintKey(type, id), {
    available,
    expires: Date.now() + (available ? RELEASE_POSITIVE_TTL_MS : RELEASE_NEGATIVE_TTL_MS),
  });
}

/**
 * Temporada/episódio recente de uma série candidata (temporada nova de série
 * antiga). Só busca detalhes de quem veio da fonte de episódios recentes ou
 * estreou há mais de 1 ano; série nova confirma no S1E1 mesmo.
 */
async function resolveSeasonTarget(
  entry: CandidateEntry<TMDBItem>,
  recentEpisodesSource: number,
): Promise<SeasonTarget | null> {
  const item = entry.item;
  const firstAir = Date.parse(item.first_air_date || '');
  const oldSeries = Number.isFinite(firstAir) && Date.now() - firstAir > 365 * 24 * 60 * 60 * 1000;
  if (entry.source !== recentEpisodesSource && !oldSeries) return null;
  const cached = seasonTargets.get(item.id);
  if (cached && cached.expires > Date.now()) return cached.target;
  let target: SeasonTarget | null = null;
  try {
    const details = await getDetails(item.id, 'tv');
    target = recentSeasonTarget(details, Date.now());
  } catch { target = null; }
  if (seasonTargets.size >= 300) seasonTargets.delete(seasonTargets.keys().next().value!);
  seasonTargets.set(item.id, { target, expires: Date.now() + 30 * 60 * 1000 });
  return target;
}

/** Fallback unitário quando o batch falha: qualquer servidor confirma. */
async function confirmViaLookup(item: TMDBItem, type: ReleaseType, target: SeasonTarget | null): Promise<boolean | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const params = new URLSearchParams({ tmdb_id: String(item.id), type, name: item.title || item.name || '' });
    if (type === 'tv') {
      params.set('season', String(target?.season || 1));
      params.set('episode', String(target?.episode || 1));
    }
    const response = await fetch(`${getApiBaseUrl()}/api/encontrei-lookup?${params}`, { signal: controller.signal });
    if (!response.ok) return null; // sem veredito: não cacheia negativo
    const data = await response.json();
    if (data?.error) return null;
    const available = lookupResponseHasSource(data);
    if (available) {
      const hint = normalizeAudioHint(data?.audio ?? data?.audioHint);
      if (hint) { item.audioHint = hint; item.audioHintAt = Date.now(); rememberAudioHint(type, item.id, hint); }
    }
    return available;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

/**
 * Lançamentos da Home: candidatos por popularidade/provider BR E por data de
 * estreia recente (série: também episódios recentes = temporada nova), dedupe
 * entre fontes, confirmação unificada em batch leve — qualquer servidor
 * homologado confirma (Saimo/Vidara/Lulu/VIP/Watch/Ani incluídos). Até 20
 * desconhecidos por fileira/ciclo, round-robin entre fontes; publicação
 * progressiva, sem spinner e sem esconder o que já estava confirmado.
 */
export async function loadHomeReleases(type: ReleaseType, signal: AbortSignal, onUpdate: (items: TMDBItem[]) => void): Promise<void> {
  const sourceFns = type === 'movie'
    ? [() => getMovieReleases(1), () => getMovieReleases(2), () => getMovieReleases(3),
       () => getMovieReleasesByDate(1), () => getMovieReleasesByDate(2)]
    : [() => getSeriesReleases(1), () => getSeriesReleases(2), () => getSeriesReleases(3),
       () => getSeriesReleasesByDate(1), () => getSeriesRecentEpisodes(1), () => getSeriesRecentEpisodes(2)];
  const recentEpisodesSource = type === 'tv' ? 4 : -1;
  const pages = await Promise.allSettled(sourceFns.map((fn) => fn()));
  if (signal.aborted) return;
  const entries = mergeCandidates(
    pages.map((page) => (page.status === 'fulfilled' ? (page.value.results || []).filter(allowed) : [])),
  );
  if (!entries.length) throw new Error('No release metadata available');
  const candidates = entries.map((entry) => entry.item);
  const sourceById = new Map(entries.map((entry) => [entry.item.id, entry.source]));

  const now = Date.now();
  const confirmed = new Set<number>();
  const negativeUntil = new Map<number, number>();
  const attempts = new Map<number, number>();
  for (const item of candidates) {
    const key = hintKey(type, item.id);
    const cached = availability.get(key);
    const dead = isMediaConfirmedDead({ id: item.id, title: item.title || item.name, type });
    if (!dead && (isMediaAvailable({ ...item, type }) || (cached?.available && cached.expires > now))) {
      confirmed.add(item.id);
      // Selo só de hint confirmado conhecido (snapshot/batch anterior).
      const freshHint = getAudioHint(item.id, type); if (freshHint) { item.audioHint = freshHint; item.audioHintAt = Date.now(); }
    }
    if (cached && !cached.available && cached.expires > now) negativeUntil.set(item.id, cached.expires);
    const attempt = lastAttempt.get(key);
    if (attempt) attempts.set(item.id, attempt);
  }

  const publish = (force = false) => {
    if (signal.aborted) return;
    const items = sortHomeReleases(
      candidates.filter((item) => confirmed.has(item.id)
        && !isMediaConfirmedDead({ id: item.id, title: item.title || item.name, type })),
      type, sourceById, recentEpisodesSource,
    ).slice(0, 20);
    if (items.length) { saveHomeReleases(type, items); onUpdate(items); }
    // Fim do ciclo com confirmados que morreram: avisa vazio pra fileira
    // sair. Nada confirmado (falha transitória) NÃO esvazia a fileira boa.
    else if (force && confirmed.size > 0) onUpdate([]);
  };
  publish();

  const queue = pickCheckQueue(entries, {
    limit: RELEASE_CHECK_LIMIT,
    confirmedIds: confirmed,
    negativeUntil,
    lastAttempt: attempts,
    now,
  });
  if (!queue.length) { publish(true); return; }
  for (const entry of queue) {
    if (lastAttempt.size >= 500) lastAttempt.delete(lastAttempt.keys().next().value!);
    lastAttempt.set(hintKey(type, entry.item.id), Date.now());
  }

  // Temporada recente das séries da fila (concorrência 2, só quem precisa).
  const targets = new Map<number, SeasonTarget | null>();
  if (type === 'tv') {
    let cursor = 0;
    await Promise.all([0, 1].map(async () => {
      while (!signal.aborted && cursor < queue.length) {
        const entry = queue[cursor++];
        targets.set(entry.item.id, await resolveSeasonTarget(entry, recentEpisodesSource));
      }
    }));
    if (signal.aborted) return;
  }

  const applyResult = (item: TMDBItem, available: boolean, audio?: 'dub' | 'sub' | null) => {
    rememberResult(type, item.id, available);
    if (!available) return;
    const target = targets.get(item.id);
    if (target && target.season > 1) {
      item.releaseSeason = target.season;
      item.releaseEpisode = target.episode;
    }
    if (audio) { item.audioHint = audio; item.audioHintAt = Date.now(); rememberAudioHint(type, item.id, audio); }
    confirmed.add(item.id);
  };

  // Batch leve em blocos de 10 (publica entre blocos); falha do batch cai
  // para lookup unitário com concorrência 2, sem cachear negativo de rede.
  for (let start = 0; start < queue.length && !signal.aborted; start += 10) {
    const chunk = queue.slice(start, start + 10);
    const requestItems = chunk.map((entry) => {
      const target = targets.get(entry.item.id);
      return {
        id: entry.item.id,
        type,
        name: entry.item.title || entry.item.name || '',
        ...(type === 'tv'
          ? { season: target?.season || 1, episode: target?.episode || 1 }
          : {}),
      };
    });
    let batchOk = false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      const response = await fetch(`${getApiBaseUrl()}/api/check-playable-batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: requestItems }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      if (response.ok) {
        const parsed = parsePlayableBatch(await response.json(), requestItems);
        for (const entry of chunk) {
          const result = parsed.get(hintKey(type, entry.item.id));
          applyResult(entry.item, !!result?.playable, result?.audio);
        }
        batchOk = true;
      }
    } catch { batchOk = false; }
    if (!batchOk && !signal.aborted) {
      let cursor = 0;
      await Promise.all([0, 1].map(async () => {
        while (!signal.aborted && cursor < chunk.length) {
          const entry = chunk[cursor++];
          const verdict = await confirmViaLookup(entry.item, type, targets.get(entry.item.id) || null);
          if (verdict !== null) applyResult(entry.item, verdict);
        }
      }));
    }
    publish();
  }
  publish(true);
}
