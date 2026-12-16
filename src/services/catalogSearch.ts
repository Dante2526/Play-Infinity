import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { searchMulti, formatImageUrl, formatResponsiveBackdropUrl, getGenreNames, type TMDBItem } from './tmdb';
import { getAudioHint, isMediaConfirmedDead, rememberAudioHint, type CatalogItem } from '../utils/mediaUtils';
import { lookupResponseHasSource, normalizeAudioHint, parsePlayableBatch } from './availabilityHints';

const confirmed = new Map<string, number>();
export const catalogSearchKey = (item: Pick<CatalogItem, 'id' | 'type'>) => `${item.type === 'movie' ? 'movie' : 'tv'}:${item.id}`;
export const normalizeCatalogSearch = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const apiBase = getApiBaseUrl;

function formatResult(item: TMDBItem): CatalogItem {
  const tv = item.media_type === 'tv' || (!item.media_type && !!(item.name && !item.title));
  const poster = item.poster_path
    ? formatImageUrl(item.poster_path, 'w500')
    : formatImageUrl(item.backdrop_path, 'w780');
  return {
    id: item.id, tmdbId: item.id, title: item.title || item.name || 'Sem título',
    imageUrl: poster, posterUrl: poster,
    backdropUrl: formatResponsiveBackdropUrl(item.backdrop_path || item.poster_path),
    type: tv ? 'series' : 'movie', genres: getGenreNames(item.genre_ids || []),
    synopsis: item.overview || 'Sem sinopse disponível em português.',
    year: parseInt((item.release_date || item.first_air_date || '').slice(0, 4)) || undefined,
    // Sem voto no TMDB = sem nota. Antes virava '14' (classificação
    // inventada exibida como nota) e match 70-99 inventado.
    rating: item.vote_average ? `${item.vote_average.toFixed(1)} ★` : undefined,
    duration: tv ? 'Série' : 'Filme',
    adult: item.adult === true,
    original_language: (item as any).original_language,
    genre_ids: item.genre_ids || [],
    isAnime: (item.genre_ids || []).includes(16) && (item as any).original_language === 'ja',
    playerUrl: tv ? `https://v1.watchplay.shop/tvshow/${item.id}/1/1` : `https://v1.watchplay.shop/movie/${item.id}`,
  };
}

/** Batch probes only cover part of the catalogue. Their negative result must
 * not hide a new title that the named Encontrei/Vizer lookup can already play. */
export async function searchCatalog(
  query: string, local: CatalogItem[], signal: AbortSignal,
  onUpdate: (items: CatalogItem[]) => void,
  // Filtro da UI (tipo/anime/kids) aplicado ANTES do teto de 60: cortar
  // primeiro e filtrar depois esvaziava a aba Séries/Animes quando os 60
  // mais relevantes eram todos filmes (e o kids idem).
  predicate?: (item: CatalogItem) => boolean,
): Promise<void> {
  const normalized = normalizeCatalogSearch(query);
  if (!normalized || signal.aborted) return;
  const queryTokens = normalized.split(' ').filter(Boolean);
  const localMatches = local.filter(item => {
    if (isMediaConfirmedDead(item)) return false;
    const title = normalizeCatalogSearch(item.title);
    // Tokens fora de ordem também casam ("aranha homem"); antes só a
    // frase contígua casava no snapshot local.
    return title.includes(normalized) || queryTokens.every(token => title.includes(token));
  });
  // Metadata failure must not discard matching entries already in our catalogue.
  let metadata: TMDBItem[] = [];
  try { metadata = (await searchMulti(query)).results || []; } catch { /* Keep local matches. */ }
  if (signal.aborted) return;
  const candidates = new Map<string, CatalogItem>();
  for (const item of [...localMatches, ...metadata.filter(item =>
    (item.media_type === 'movie' || item.media_type === 'tv' || (!item.media_type && (item.title || item.name))) &&
    Number.isInteger(item.id) && item.id > 0 && (item.title || item.name)
  ).map(formatResult)]) {
    // Morto confirmado não ressuscita nem pelo cache de confirmação
    // positivo (10 min) nem pelo snapshot local.
    if (isMediaConfirmedDead(item)) continue;
    if (predicate && !predicate(item)) continue;
    const key = catalogSearchKey(item);
    if (!candidates.has(key)) candidates.set(key, item);
  }
  // Relevância antes da origem: título exato do TMDB não fica atrás de
  // substring qualquer do snapshot local. Empate mantém a ordem original
  // (local primeiro, depois a ordem de popularidade do TMDB).
  const relevance = (item: CatalogItem) => {
    const title = normalizeCatalogSearch(item.title);
    if (title === normalized) return 0;
    if (title.startsWith(normalized)) return 1;
    const words = title.split(' ');
    // Consulta com espaço nunca é prefixo de uma palavra só: exige cada
    // token como prefixo de alguma palavra do título.
    if (queryTokens.every(token => words.some(word => word.startsWith(token)))) return 2;
    return 3;
  };
  const items = [...candidates.values()]
    .map((item, index) => ({ item, index, score: relevance(item) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(entry => entry.item)
    // Teto de grade/confirmação: termo de 1-2 letras casava centenas de
    // locais e renderizava a grade inteira de uma vez.
    .slice(0, 60);
  for (const item of items) {
    if (!item.audioHint) item.audioHint = getAudioHint(item.id, item.type) ?? undefined;
  }
  if (!items.length) { onUpdate([]); return; }
  const available = new Set(localMatches.map(catalogSearchKey));
  for (const item of items) if ((confirmed.get(catalogSearchKey(item)) || 0) > Date.now()) available.add(catalogSearchKey(item));
  const publish = () => { if (!signal.aborted) onUpdate(items.filter(item => available.has(catalogSearchKey(item)) && !isMediaConfirmedDead(item))); };
  publish();

  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) controller.abort();
  // This deadline also bounds the worker queue; late results never update the UI.
  const timer = setTimeout(cancel, 15000);
  const request = async (url: string, init?: RequestInit) => {
    const phase = new AbortController();
    const stop = () => phase.abort();
    controller.signal.addEventListener('abort', stop, { once: true });
    if (controller.signal.aborted) phase.abort();
    const phaseTimer = setTimeout(stop, 8000);
    try {
      const response = await fetch(apiBase() + url, { ...init, signal: phase.signal, cache: 'no-store' });
      if (!response.ok) return null;
      return await response.json();
    } catch { return null; }
    finally { clearTimeout(phaseTimer); controller.signal.removeEventListener('abort', stop); }
  };
  const confirm = (item: CatalogItem, audio?: unknown) => {
    if (controller.signal.aborted) return;
    const hint = normalizeAudioHint(audio);
    if (hint) {
      item.audioHint = hint;
      rememberAudioHint(item.type === 'movie' ? 'movie' : 'tv', item.id, hint);
    }
    const key = catalogSearchKey(item); available.add(key);
    if (confirmed.size >= 1000) confirmed.delete(confirmed.keys().next().value!);
    confirmed.set(key, Date.now() + 10 * 60 * 1000);
  };
  try {
    // Preserve type: a movie and a series can legitimately share a TMDB number.
    const unknown = items.filter(item => !available.has(catalogSearchKey(item)));
    if (!unknown.length) return;
    const batch = await request('/api/check-playable-batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: unknown.map(item => ({ id: item.id, type: item.type === 'movie' ? 'movie' : 'tv' })) }),
    });
    const parsed = parsePlayableBatch(batch, unknown.map(item => ({
      id: item.id, type: item.type === 'movie' ? 'movie' as const : 'tv' as const,
    })));
    for (const item of unknown) {
      const result = parsed.get(catalogSearchKey(item));
      if (result?.playable) confirm(item, result.audio);
    }
    publish();
    const remaining = unknown.filter(item => !available.has(catalogSearchKey(item)));
    let cursor = 0;
    // Listing/search never downloads media. At most two catalogue lookups run
    // together; only positive answers are cached, so outages cannot hide titles.
    await Promise.all([0, 1].map(async () => {
      while (!controller.signal.aborted && cursor < remaining.length) {
        const item = remaining[cursor++];
        const params = new URLSearchParams({ tmdb_id: String(item.id), type: item.type === 'movie' ? 'movie' : 'tv', name: item.title });
        if (item.type === 'series') { params.set('season', '1'); params.set('episode', '1'); }
        const data = await request('/api/encontrei-lookup?' + params);
        // Qualquer servidor homologado confirma (Saimo/Vidara/VIP/Watch/
        // AniDigital incluídos) — a lista curta anterior escondia título
        // que só existia fora dos hosters de arquivo.
        if (lookupResponseHasSource(data)) {
          confirm(item, data.audio ?? data.audioHint); publish();
        }
      }
    }));
  } finally {
    clearTimeout(timer); signal.removeEventListener('abort', cancel);
  }
}
