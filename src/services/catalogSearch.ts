import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { searchMultiOutcome, formatImageUrl, formatResponsiveBackdropUrl, getGenreNames, type TMDBItem } from './tmdb';
import {
  classifyAnimeDorama, getAudioHint, isKidsSafe, isMediaConfirmedDead,
  rememberAudioHint, WATCHPLAY_ANIME_IDS, WATCHPLAY_DORAMA_IDS, type CatalogItem,
} from '../utils/mediaUtils';
import { extractTmdbCertification, isAllowedForKids, knownKidsCertificationAge } from './profileScope';
import { lookupResponseHasSource, normalizeAudioHint, parsePlayableBatch, recentSeasonTarget } from './availabilityHints';
import { mapTmdbEpisodeToSource } from '../utils/tmdbSourceSeasonMapping.ts';

const confirmed = new Map<string, number>();
/** Classificação conhecida por título (kids): positivo e negativo com
 *  TTL — sem isso toda busca kids re-sondava os mesmos detalhes. */
const certificationCache = new Map<string, { certification: string | null; expiresAt: number }>();
export const catalogSearchKey = (item: Pick<CatalogItem, 'id' | 'type'>) => `${item.type === 'movie' ? 'movie' : 'tv'}:${item.id}`;
export const normalizeCatalogSearch = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const apiBase = getApiBaseUrl;

/** Palavras de ligação: "em nome DO outro" tem que achar "Em Nome DE
 *  Outro" — uma letra trocada numa preposição zerava a busca inteira
 *  (local exigia prefixo exato de cada token e o TMDB também não
 *  devolvia nada). Com palavra de conteúdo na consulta, a de ligação
 *  não veta o match; ela só desempata (match exato ranqueia acima). */
const CATALOG_STOPWORDS = new Set([
  'a', 'o', 'as', 'os', 'e', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na',
  'nos', 'nas', 'um', 'uma', 'uns', 'umas', 'ao', 'aos', 'the', 'of', 'and',
]);

/** Distância de edição (Damerau: troca de letras vizinhas conta 1, o
 *  erro de digitação mais comum) até o teto; acima dele, false sem
 *  terminar a matriz. */
export function editDistanceWithin(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev2: number[] | null = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, prev2[j - 2] + 1);
      }
      row.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > max) return false;
    prev2 = prev;
    prev = row;
  }
  return prev[b.length] <= max;
}

/** Token digitado casa a palavra do título com erro de digitação?
 *  1 letra errada/faltando/sobrando/trocada (2 em palavra longa).
 *  Número nunca é fuzzy: "2048" não pode virar "2049" nem o 8 de
 *  "Missão Impossível 8" virar o 7. */
export function fuzzyTokenMatches(token: string, word: string): boolean {
  if (/\d/.test(token) || /\d/.test(word)) return false;
  const max = token.length >= 7 ? 2 : token.length >= 2 ? 1 : 0;
  if (!max) return false;
  // Token curto só casa palavra do mesmo tamanho ("do"→"de", "tor"→"tho"
  // não): sem isso "de" casava qualquer palavra de 3 letras vizinha.
  if (token.length <= 3 && word.length !== token.length) return false;
  // Pré-filtro barato (snapshot tem milhares de títulos e o fuzzy roda
  // por palavra): com 1 edição, o começo das duas palavras sempre se
  // encosta — sem isso nem monta a matriz de distância.
  if (max === 1 && token[0] !== word[0] && token[1] !== word[0]
    && token[0] !== word[1] && token[1] !== word[1]) return false;
  return editDistanceWithin(token, word, max);
}

/** Consultas reserva pro TMDB quando a original não acha obra nenhuma
 *  (título fora do snapshot local + erro de digitação = TMDB vazio):
 *  sem as palavras de ligação e sem um token por vez (o token errado
 *  some da consulta). Teto de 4, só página 1 de cada. */
export function catalogSearchFallbackQueries(query: string): string[] {
  const tokens = normalizeCatalogSearch(query).split(' ').filter(Boolean);
  if (tokens.length < 2) return [];
  const variants: string[] = [];
  const push = (parts: string[]) => {
    const variant = parts.join(' ');
    if (variant && variant !== tokens.join(' ') && !variants.includes(variant)) variants.push(variant);
  };
  const meaningful = tokens.filter(token => !CATALOG_STOPWORDS.has(token));
  if (meaningful.length) push(meaningful);
  // Derrubar palavra de ligação/curta primeiro: é onde o erro de uma
  // letra mora ("do" por "de") e a consulta restante segue específica.
  const dropOrder = tokens.map((token, index) => ({ token, index }))
    .sort((a, b) => Number(CATALOG_STOPWORDS.has(b.token)) - Number(CATALOG_STOPWORDS.has(a.token))
      || a.token.length - b.token.length);
  for (const { index } of dropOrder) {
    const rest = tokens.filter((_, i) => i !== index);
    if (rest.some(token => !CATALOG_STOPWORDS.has(token))) push(rest);
    if (variants.length >= 4) break;
  }
  return variants.slice(0, 4);
}

const isGenericStockImage = (url?: string | null) =>
  !url || url.includes('images.unsplash.com');

function formatResult(item: TMDBItem): CatalogItem {
  const tv = item.media_type === 'tv' || (!item.media_type && !!(item.name && !item.title));
  // Sem capa no TMDB = sem capa (placeholder honesto na UI), nunca foto
  // genérica de banco de imagem fingindo ser o pôster do título.
  const poster = item.poster_path
    ? formatImageUrl(item.poster_path, 'w500')
    : item.backdrop_path
      ? formatImageUrl(item.backdrop_path, 'w780')
      : '';
  const releaseDate = item.release_date || item.first_air_date || undefined;
  const flags = classifyAnimeDorama({
    type: tv ? 'series' : 'movie',
    genre_ids: item.genre_ids || [],
    original_language: item.original_language,
    origin_country: item.origin_country,
  });
  return {
    id: item.id, tmdbId: item.id, title: item.title || item.name || 'Sem título',
    originalTitle: item.original_title || item.original_name || undefined,
    imageUrl: poster, posterUrl: poster,
    backdropUrl: item.backdrop_path || item.poster_path
      ? formatResponsiveBackdropUrl(item.backdrop_path || item.poster_path)
      : '',
    type: tv ? 'series' : 'movie', genres: getGenreNames(item.genre_ids || []),
    synopsis: item.overview || '',
    year: parseInt((releaseDate || '').slice(0, 4)) || undefined,
    releaseDate,
    // Sem voto no TMDB = sem nota. Antes virava '14' (classificação
    // inventada exibida como nota) e match 70-99 inventado.
    rating: item.vote_average ? `${item.vote_average.toFixed(1)} ★` : undefined,
    duration: tv ? 'Série' : 'Filme',
    adult: item.adult === true,
    original_language: item.original_language,
    genre_ids: item.genre_ids || [],
    isAnime: flags.isAnime || WATCHPLAY_ANIME_IDS.includes(item.id),
    isDorama: flags.isDorama || WATCHPLAY_DORAMA_IDS.includes(item.id),
    playerUrl: tv ? `https://v1.watchplay.shop/tvshow/${item.id}/1/1` : `https://v1.watchplay.shop/movie/${item.id}`,
  };
}

/** Completa o item local com metadados do TMDB que faltam nele (capa
 *  real no lugar de foto genérica, idioma/gêneros p/ gate kids, flags). */
function fillMissingMetadata(target: CatalogItem, incoming: CatalogItem): void {
  if (isGenericStockImage(target.posterUrl || target.imageUrl) && incoming.posterUrl) {
    target.posterUrl = incoming.posterUrl;
    target.imageUrl = incoming.imageUrl;
  }
  if (isGenericStockImage(target.backdropUrl) && incoming.backdropUrl) target.backdropUrl = incoming.backdropUrl;
  if (!target.synopsis && incoming.synopsis) target.synopsis = incoming.synopsis;
  if (!target.year && incoming.year) target.year = incoming.year;
  if (!target.releaseDate && incoming.releaseDate) target.releaseDate = incoming.releaseDate;
  if (!target.originalTitle && incoming.originalTitle) target.originalTitle = incoming.originalTitle;
  if (!target.rating && incoming.rating) target.rating = incoming.rating;
  if ((!target.genres || target.genres.length === 0) && incoming.genres?.length) target.genres = incoming.genres;
  if ((!target.genre_ids || target.genre_ids.length === 0) && incoming.genre_ids?.length) target.genre_ids = incoming.genre_ids;
  if (!target.original_language && incoming.original_language) target.original_language = incoming.original_language;
  if (target.adult === undefined && incoming.adult !== undefined) target.adult = incoming.adult;
  if (!target.isAnime && incoming.isAnime) target.isAnime = true;
  if (!target.isDorama && incoming.isDorama) target.isDorama = true;
}

export interface CatalogSearchOptions {
  /** Perfil criança: só publica com classificação conhecida ≤12;
   *  candidato confirmado sem classificação é enriquecido (detalhes
   *  TMDB em lote/cache) em vez de sumir — a regra não afrouxa. */
  kidsProfile?: boolean;
  /** true enquanto confirmação/enriquecimento roda; false ao assentar. */
  onPendingChange?: (pending: boolean) => void;
}

export interface CatalogSearchOutcome {
  /** Deadline estourou com candidato ainda não confirmado: a UI mostra
   *  "verificando/não foi possível confirmar", não "nenhum título". */
  incomplete: boolean;
}

/** Batch probes only cover part of the catalogue. Their negative result must
 * not hide a new title that the named Encontrei/Vizer lookup can already play. */
export async function searchCatalog(
  query: string, local: CatalogItem[], signal: AbortSignal,
  onUpdate: (items: CatalogItem[]) => void,
  // Filtro da UI (tipo/anime) aplicado ANTES do teto de 60: cortar
  // primeiro e filtrar depois esvaziava a aba Séries/Animes quando os 60
  // mais relevantes eram todos filmes. Kids NÃO entra aqui: sem
  // classificação o predicado matava o candidato antes do enriquecimento.
  predicate?: (item: CatalogItem) => boolean,
  options?: CatalogSearchOptions,
): Promise<CatalogSearchOutcome> {
  const kidsProfile = options?.kidsProfile === true;
  const normalized = normalizeCatalogSearch(query);
  if (!normalized || signal.aborted) return { incomplete: false };
  const queryTokens = normalized.split(' ').filter(Boolean);
  // Ano no fim ("Avatar 2009", "Avatar (2009)"): é filtro de ano, não
  // palavra do título — sem isso o match local morria (nenhuma palavra
  // "2009" no título) e o TMDB recebia o ano colado na consulta. Título
  // que contém o ano ("Blade Runner 2049", ano 2017) continua casando
  // pelo caminho completo e ganha o desempate de ano abaixo. Ano
  // sozinho ("1917") é título, não filtro.
  const lastToken = queryTokens[queryTokens.length - 1];
  const queryYear = queryTokens.length > 1 && /^(19|20)\d{2}$/.test(lastToken)
    ? Number(lastToken) : null;
  const titleQuery = queryYear ? queryTokens.slice(0, -1).join(' ') : normalized;
  const titleTokens = queryYear ? queryTokens.slice(0, -1) : queryTokens;
  const itemYear = (item: CatalogItem) => {
    const year = Number((item as any).year) || Number(String(item.releaseDate || '').slice(0, 4));
    return Number.isInteger(year) && year > 0 ? year : null;
  };
  // 0 = ano bate (ou título contém o ano); 1 = ano desconhecido;
  // 2 = ano diferente (homônimo/remake fica, só atrás).
  const yearRank = (item: CatalogItem) => {
    if (!queryYear) return 0;
    if (itemYear(item) === queryYear) return 0;
    const titles = [item.title, item.originalTitle]
      .map(value => normalizeCatalogSearch(value || ''));
    if (titles.some(title => title.split(' ').includes(String(queryYear)))) return 0;
    return itemYear(item) === null ? 1 : 2;
  };

  // Match por prefixo de palavra (título e título original): substring
  // crua casava "arte" dentro de "Quarteto" e escondia o título pelo
  // nome original ("Spirited Away"). Erro de digitação de uma letra e
  // palavra de ligação trocada ("do" por "de") também casam, atrás do
  // match exato: 0 título igual, 1 prefixo da frase, 2 cada token é
  // prefixo de uma palavra, 2.6 aproximado (fuzzy/ligação ignorada),
  // 3 sem match.
  const tokenScore = (tokens: string[], words: string[]): number => {
    if (tokens.every(token => words.some(word => word.startsWith(token)))) return 2;
    const meaningful = tokens.filter(token => !CATALOG_STOPWORDS.has(token));
    const use = meaningful.length ? meaningful : tokens;
    let exact = 0;
    let fuzzy = 0;
    for (const token of use) {
      if (words.some(word => word.startsWith(token))) exact++;
      else if (words.some(word => fuzzyTokenMatches(token, word))) fuzzy++;
      else return 3;
    }
    // Aproximado sem nenhuma palavra certa é chute ("homen arana" não
    // vira Homem-Aranha); token único longo pode ser só o erro.
    if (fuzzy > 0 && use.length > 1 && exact === 0) return 3;
    if (fuzzy > 2) return 3;
    return 2.6;
  };
  const matchScore = (value: string | null | undefined, wanted: string, tokens: string[]) => {
    if (!value) return 3;
    const title = normalizeCatalogSearch(value);
    if (!title) return 3;
    if (title === wanted) return 0;
    if (title.startsWith(wanted)) return 1;
    return tokenScore(tokens, title.split(' '));
  };
  const matchesQuery = (value: string | null | undefined, wanted: string, tokens: string[]) =>
    matchScore(value, wanted, tokens) < 3;
  const titleMatches = (item: CatalogItem) =>
    matchesQuery(item.title, normalized, queryTokens)
    || matchesQuery(item.originalTitle, normalized, queryTokens)
    // Homônimo de outro ano entra atrás (yearRank), igual ao candidato
    // TMDB — filtrar só o local escondia o remake do snapshot.
    || (queryYear !== null
      && (matchesQuery(item.title, titleQuery, titleTokens)
        || matchesQuery(item.originalTitle, titleQuery, titleTokens)));
  const relevanceOf = (title?: string | null) => {
    const score = matchScore(title, normalized, queryTokens);
    // Sem o ano: "Avatar" exato p/ "Avatar 2009" é match de título
    // cheio; o ano desempata via yearRank, não rebaixa a relevância.
    if (!queryYear) return score;
    return Math.min(score, matchScore(title, titleQuery, titleTokens));
  };
  const relevance = (item: CatalogItem) =>
    Math.min(relevanceOf(item.title), relevanceOf(item.originalTitle));

  const localMatches = local.filter(item =>
    !isMediaConfirmedDead(item) &&
    titleMatches(item) &&
    (!predicate || predicate(item)),
  );

  // Estado mutável da busca: itens correntes + chaves confirmadas.
  // Dedupe tipado já na publicação local: duplicata do snapshot comia
  // vaga do teto e aparecia duas vezes até o TMDB responder.
  const seenLocalKeys = new Set<string>();
  let items: CatalogItem[] = [...localMatches]
    .map((item, index) => ({ item, index, score: relevance(item), year: yearRank(item) }))
    .sort((a, b) => a.score - b.score || a.year - b.year || a.index - b.index)
    .map(entry => entry.item)
    .filter(item => {
      const key = catalogSearchKey(item);
      if (seenLocalKeys.has(key)) return false;
      seenLocalKeys.add(key);
      return true;
    })
    .slice(0, 60);
  const available = new Set(localMatches.map(catalogSearchKey));

  const kidsVisible = (item: CatalogItem) =>
    !kidsProfile || (isAllowedForKids(item as any) && isKidsSafe(item as any));
  const publish = () => {
    if (!signal.aborted) {
      onUpdate(items.filter(item =>
        available.has(catalogSearchKey(item)) && !isMediaConfirmedDead(item) && kidsVisible(item)));
    }
  };
  // Local já publica, sem esperar o TMDB: título do snapshot aparecia
  // só depois das 3 páginas + confirmação.
  publish();

  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) controller.abort();
  // This deadline also bounds the worker queue; late results never update the UI.
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; cancel(); }, 15000);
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

  // Falha transitória de confirmação/enriquecimento por chave: candidato
  // que segue sem fonte/classificação por causa dela é inconclusivo
  // (incomplete), nunca "nenhum título". Resposta 200 negativa não entra.
  const confirmationFailedKeys = new Set<string>();
  const enrichFailedKeys = new Set<string>();

  // Enriquecimento kids: classificação dos detalhes TMDB (release_dates
  // p/ filme, content_ratings p/ série), só de candidato já confirmado,
  // concorrência 2 e cache com TTL. Falha de rede não cacheia negativo.
  const enrichCertifications = async (targets: CatalogItem[]) => {
    if (!kidsProfile) return;
    const pending = targets.filter(item =>
      available.has(catalogSearchKey(item)) && knownKidsCertificationAge(item as any) === null);
    if (!pending.length) return;
    let cursor = 0;
    await Promise.all([0, 1].map(async () => {
      while (!controller.signal.aborted && cursor < pending.length) {
        const item = pending[cursor++];
        const key = catalogSearchKey(item);
        const cached = certificationCache.get(key);
        if (cached && cached.expiresAt > Date.now()) {
          if (cached.certification) item.certification = cached.certification;
          continue;
        }
        const type = item.type === 'movie' ? 'movie' : 'tv';
        const append = type === 'movie' ? 'release_dates' : 'content_ratings';
        const details = await request(`/api/tmdb/${type}/${item.id}?language=pt-BR&append_to_response=${append}`);
        if (!details) {
          // Sem resposta não é "sem classificação": marca inconclusivo
          // (abort do usuário/deadline também cai aqui, mas aí a UI já
          // trocou de busca ou o timedOut marca incomplete).
          if (!signal.aborted) enrichFailedKeys.add(key);
          continue;
        }
        enrichFailedKeys.delete(key);
        if (controller.signal.aborted) continue;
        const certification = extractTmdbCertification(details);
        if (certification) item.certification = certification;
        if (!item.original_language && details.original_language) item.original_language = details.original_language;
        if ((!item.genre_ids || item.genre_ids.length === 0) && Array.isArray(details.genres)) {
          item.genre_ids = details.genres.map((g: any) => g?.id).filter((id: any) => Number.isInteger(id));
        }
        if (certificationCache.size >= 1000) certificationCache.delete(certificationCache.keys().next().value!);
        certificationCache.set(key, { certification, expiresAt: Date.now() + 30 * 60 * 1000 });
      }
    }));
    publish();
  };

  let incomplete = false;
  try {
    // Kids local sem classificação enriquece em paralelo com o TMDB.
    const localEnrichment = enrichCertifications([...items]);

    // Metadata failure must not discard matching entries already in our catalogue.
    let metadata: TMDBItem[] = [];
    let metadataFailed = false;
    try {
      // Três páginas do TMDB: só a primeira escondia título confirmado
      // em busca genérica (20 resultados crus, parte pessoa/sem fonte).
      const pages = await Promise.all([1, 2, 3].map(page =>
        searchMultiOutcome(queryYear ? titleQuery : query, page)));
      metadata = pages.flatMap(page => page.response.results || []);
      // Falha TMDB não é "nenhum título": incomplete avisa a UI.
      metadataFailed = pages.some(page => !page.ok);
      // Busca funda: termo genérico enche as 3 páginas de pessoa/sem
      // fonte e o título confirmado fica na 4-6. Só aprofunda quando
      // há mais páginas E poucos candidatos de obra casando o título —
      // busca precisa não paga o custo.
      const totalPages = Math.max(0, ...pages.map(page => page.response.total_pages || 0));
      const countTitleCandidates = () => metadata.filter(item =>
        (item.media_type === 'movie' || item.media_type === 'tv') &&
        relevance({ title: item.title || item.name, originalTitle: item.original_title || item.original_name } as CatalogItem) < 3
      ).length;
      if (!controller.signal.aborted && totalPages > 3 && countTitleCandidates() < 20) {
        const deep = await Promise.all([4, 5, 6]
          .filter(page => page <= totalPages)
          .map(page => searchMultiOutcome(queryYear ? titleQuery : query, page)));
        metadata = [...metadata, ...deep.flatMap(page => page.response.results || [])];
        if (deep.some(page => !page.ok)) metadataFailed = true;
      }
      // Erro de digitação com título fora do snapshot: TMDB devolve
      // vazio e o match fuzzy local não tem o que casar. Consultas
      // reserva (sem palavra de ligação / sem um token) acham a obra;
      // só entra candidato que casa o título (aproximado incluso) ou
      // pessoa — variante especulativa não despeja lixo confirmado.
      if (!controller.signal.aborted && !localMatches.length && countTitleCandidates() === 0) {
        const variants = catalogSearchFallbackQueries(queryYear ? titleQuery : query);
        if (variants.length) {
          const fallback = await Promise.all(variants.map(variant => searchMultiOutcome(variant, 1)));
          const found = fallback.flatMap(page => page.response.results || []).filter(item =>
            item.media_type === 'person'
            || relevance({ title: item.title || item.name, originalTitle: item.original_title || item.original_name } as CatalogItem) < 3);
          metadata = [...metadata, ...found];
          if (fallback.every(page => !page.ok)) metadataFailed = true;
        }
      }
    } catch { metadataFailed = true; /* Keep local matches. */ }
    if (signal.aborted) { await localEnrichment.catch(() => {}); return { incomplete: false }; }

    // Pessoa no resultado não vira card, mas as obras dela (known_for)
    // entram pelo mesmo funil de confirmação de fonte — buscar pelo
    // ator achava a pessoa e descartava os filmes dela.
    const knownForKeys = new Set<string>();
    const expanded: TMDBItem[] = [];
    for (const item of metadata) {
      if (item.media_type === 'person') {
        for (const work of item.known_for || []) {
          if (work && (work.media_type === 'movie' || work.media_type === 'tv') && work.id) {
            knownForKeys.add(`${work.media_type}:${work.id}`);
            expanded.push(work);
          }
        }
      } else {
        expanded.push(item);
      }
    }

    const candidates = new Map<string, CatalogItem>();
    for (const item of [...localMatches, ...expanded.filter(item =>
      (item.media_type === 'movie' || item.media_type === 'tv' || (!item.media_type && (item.title || item.name))) &&
      Number.isInteger(item.id) && item.id > 0 && (item.title || item.name)
    ).map(formatResult)]) {
      // Morto confirmado não ressuscita nem pelo cache de confirmação
      // positivo (10 min) nem pelo snapshot local.
      if (isMediaConfirmedDead(item)) continue;
      if (predicate && !predicate(item)) continue;
      const key = catalogSearchKey(item);
      const existing = candidates.get(key);
      if (existing) fillMissingMetadata(existing, item);
      else candidates.set(key, item);
    }
    // Relevância antes da origem: título exato do TMDB não fica atrás de
    // substring qualquer do snapshot local. Título original conta igual;
    // obra de pessoa buscada entra logo depois dos matches de título.
    // Empate mantém a ordem original (local primeiro, depois TMDB).
    items = [...candidates.values()]
      .map((item, index) => ({
        item, index, year: yearRank(item),
        score: knownForKeys.has(catalogSearchKey(item)) && relevance(item) === 3 ? 2.5 : relevance(item),
      }))
      .sort((a, b) => a.score - b.score || a.year - b.year || a.index - b.index)
      .map(entry => entry.item)
      // Teto de grade/confirmação: termo de 1-2 letras casava centenas de
      // locais e renderizava a grade inteira de uma vez.
      .slice(0, 60);
    for (const item of items) {
      const freshHint = getAudioHint(item.id, item.type); if (freshHint) { item.audioHint = freshHint; item.audioHintAt = Date.now(); }
      if ((confirmed.get(catalogSearchKey(item)) || 0) > Date.now()) available.add(catalogSearchKey(item));
    }
    publish();
    await localEnrichment.catch(() => {});
    publish();

    const confirm = (item: CatalogItem, audio?: unknown) => {
      if (controller.signal.aborted) return;
      const hint = normalizeAudioHint(audio);
      if (hint) {
        item.audioHint = hint; item.audioHintAt = Date.now();
        rememberAudioHint(item.type === 'movie' ? 'movie' : 'tv', item.id, hint);
      }
      const key = catalogSearchKey(item); available.add(key);
      if (confirmed.size >= 1000) confirmed.delete(confirmed.keys().next().value!);
      confirmed.set(key, Date.now() + 10 * 60 * 1000);
    };

    const unknown = items.filter(item => !available.has(catalogSearchKey(item)));
    const kidsPending = kidsProfile && items.some(item =>
      available.has(catalogSearchKey(item)) && knownKidsCertificationAge(item as any) === null);
    if (!unknown.length && !kidsPending) return { incomplete: metadataFailed };
    options?.onPendingChange?.(true);
    try {
      if (unknown.length) {
        // Fatia em 25: teto de sonda do servidor — o resto nem era
        // sondado e caía no lookup unitário à toa (ou sumia).
        const newlyConfirmed: CatalogItem[] = [];
        for (let start = 0; start < unknown.length && !controller.signal.aborted; start += 25) {
          const chunk = unknown.slice(start, start + 25);
          const batch = await request('/api/check-playable-batch', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: chunk.map(item => ({ id: item.id, type: item.type === 'movie' ? 'movie' : 'tv' })) }),
          });
          // Batch fora do ar (null) não é negativo: quem não confirmar
          // pelo lookup fica inconclusivo, não "não existe".
          if (!batch && !signal.aborted) {
            for (const item of chunk) confirmationFailedKeys.add(catalogSearchKey(item));
          }
          const parsed = parsePlayableBatch(batch, chunk.map(item => ({
            id: item.id, type: item.type === 'movie' ? 'movie' as const : 'tv' as const,
          })));
          for (const item of chunk) {
            const result = parsed.get(catalogSearchKey(item));
            if (result?.playable) { confirm(item, result.audio); newlyConfirmed.push(item); }
          }
          publish();
        }
        publish();
        await enrichCertifications(newlyConfirmed);
        const remaining = unknown.filter(item => !available.has(catalogSearchKey(item)));
        let cursor = 0;
        // Listing/search never downloads media. At most two catalogue lookups run
        // together; only positive answers are cached, so outages cannot hide titles.
        await Promise.all([0, 1].map(async () => {
          while (!controller.signal.aborted && cursor < remaining.length) {
            const item = remaining[cursor++];
            const params = new URLSearchParams({ tmdb_id: String(item.id), type: item.type === 'movie' ? 'movie' : 'tv', name: item.title });
            if (item.type === 'series') {
              // S1E1 fora do catálogo escondia série com temporada
              // nova disponível: sonda o episódio recente conhecido.
              let season = 1;
              let episode = 1;
              const details = await request(`/api/tmdb/tv/${item.id}?language=pt-BR`);
              // Detalhes fora: sondar S1E1 pode perder a série cuja
              // fonte é a temporada recente — inconclusivo se não achar.
              if (!details && !signal.aborted) confirmationFailedKeys.add(catalogSearchKey(item));
              const target = recentSeasonTarget(details, Date.now())
                || (details?.last_episode_to_air?.season_number
                  ? mapTmdbEpisodeToSource(item.id, details.last_episode_to_air.season_number, details.last_episode_to_air.episode_number || 1)
                  : null);
              if (target) { season = target.season; episode = target.episode; }
              params.set('season', String(season));
              params.set('episode', String(episode));
            }
            const data = await request('/api/encontrei-lookup?' + params);
            if (!data && !signal.aborted) confirmationFailedKeys.add(catalogSearchKey(item));
            // Qualquer servidor homologado confirma (Saimo/Vidara/VIP/Watch/
            // AniDigital incluídos) — a lista curta anterior escondia título
            // que só existia fora dos hosters de arquivo.
            if (lookupResponseHasSource(data)) {
              confirm(item, data.audio ?? data.audioHint);
              publish();
              await enrichCertifications([item]);
            }
          }
        }));
        // Deadline/falha transitória com pendente: inconclusivo, não
        // "não existe". Negativo 200 do batch+lookup segue definitivo.
        incomplete = metadataFailed || remaining.some(item =>
          !available.has(catalogSearchKey(item))
          && (timedOut || confirmationFailedKeys.has(catalogSearchKey(item))));
      } else {
        incomplete = metadataFailed;
      }
      // Confirmados de cache/local que ainda esperam classificação.
      await enrichCertifications(items);
      if (kidsProfile && items.some(item =>
        available.has(catalogSearchKey(item))
        && knownKidsCertificationAge(item as any) === null
        && (timedOut || enrichFailedKeys.has(catalogSearchKey(item))))) {
        incomplete = true;
      }
      publish();
    } finally {
      options?.onPendingChange?.(false);
    }
    return { incomplete };
  } finally {
    clearTimeout(timer); signal.removeEventListener('abort', cancel);
  }
}
