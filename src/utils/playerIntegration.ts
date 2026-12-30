// Shared by the modal and browser regressions: integrated wrappers use our controls.
export function isExternalIframePlayer(activeIframeUrl: string, urlInput = ""): boolean {
    const activeLower = (activeIframeUrl || "").toLowerCase();
    const inputLower = (urlInput || "").toLowerCase();
    if (
      activeLower.includes("upns.xyz") || activeLower.includes("embedplayapiupn") || activeLower.includes("upns") ||
      inputLower.includes("upns.xyz") || inputLower.includes("embedplayapiupn") || inputLower.includes("upns")
    ) {
      return true;
    }
    const isIntegrated =
      activeLower.includes("watchplay") ||
      activeLower.includes("myembed") ||
      activeLower.includes("playerflix") ||
      activeLower.includes("mixdrop") ||
      activeLower.includes("mxdrop") ||
      activeLower.includes("/api/native-player") ||
      activeLower.includes("/api/md-stream") ||
      activeLower.includes("/api/watchplayer-stream") ||
      activeLower.includes("/api/myembed-stream") ||
      // Série VIP abre por /api/vip-proxy-iframe (redirect same-origin
      // pro myembed-stream): sem isto era "externo", a skin Netflix
      // sumia e o pular abertura mandava SKIP_INTRO + SEEK_RELATIVE
      // pro wrapper que trata os dois — pulo em dobro. Filme já era
      // integrado via myembed-stream.
      activeLower.includes("/api/vip-proxy-iframe") ||
      activeLower.includes("/api/anime-stream") ||
      activeLower.includes("/api/vixsrc-stream") ||
      activeLower.includes("/api/live-stream-proxy") ||
      activeLower.includes("/api/byse-proxy-iframe") ||
      activeLower.includes("/api/saimo-proxy-iframe") ||
      activeLower.includes("/api/saimo-stream") ||
      activeLower.includes("/api/anidigital-proxy-iframe") ||
      activeLower.includes("/api/anidigital-stream") ||
      activeLower.includes("/api/meusanimes-proxy-iframe") ||
      activeLower.includes("/api/meusanimes-stream") ||
      activeLower.includes("/api/streamtape-proxy-iframe") ||
      activeLower.includes("/api/streamtape-stream") ||
      activeLower.includes("/api/streamberry-proxy-iframe");

    return !isIntegrated;
}

export function preferredPlaybackServer(keys: string[], explicit?: string | null, saved?: string | null): string {
  return [explicit,saved,'srv_byse',...keys].find(key=>!!key&&keys.includes(key)) || 'srv_byse';
}

/**
 * Chave da preferência manual de servidor por título. Série mantém a
 * chave legada; filme ganha namespace próprio — ids TMDB de filme e
 * série colidem, e antes filme nem salvava/lia a preferência (reabrir
 * o filme ignorava a troca manual feita nele).
 */
export function preferredServerStorageKey(tmdbId: string | number, isSeries: boolean): string {
  return isSeries ? `preferred_server_${tmdbId}` : `preferred_server_movie_${tmdbId}`;
}

export interface SelectableServerItem {
  key: string;
  internalOnly?: boolean;
  badge?: string;
  /** Evidência de conteúdo anotada pelo seletor (filterServersWithContent). */
  contentEvidence?: ServerContentEvidence;
}

/**
 * Normaliza chave de servidor vinda de preferências salvas / Continuar Assistindo,
 * convertendo chave legada (`srv_saimo`) para variante visível e ignorando
 * servidores marcados como `internalOnly` (ex: fallback interno StreamTape).
 */
export function normalizeVisibleServerKey<T extends SelectableServerItem>(
  key: string | null | undefined,
  servers: readonly T[],
): string | undefined {
  if (!key) return undefined;
  const candidate =
    key === 'srv_saimo'
      ? (servers.find((s) => s.key === 'srv_saimo_hls')?.key
        ?? servers.find((s) => s.key === 'srv_saimo_mp4')?.key
        ?? key)
      : key;
  const match = servers.find((s) => s.key === candidate);
  if (!match || match.internalOnly) return undefined;
  return candidate;
}

/**
 * Mantém servidores `internalOnly` ocultos no seletor, exceto quando um deles
 * está ativamente em reprodução, evitando seletor sem nenhum item destacado.
 */
export function filterVisibleServers<T extends SelectableServerItem>(
  servers: readonly T[],
  activeKey?: string | null,
): T[] {
  return servers.filter((server) => !server.internalOnly || server.key === activeKey);
}

export interface ServerContentHint {
  listed?: boolean;
  warm?: boolean;
}

export interface ServerContentHealth {
  state?: string;
  checkedAt?: number;
}

/**
 * Merge de hints de candidates sem rebaixar prova: fetch pode cair em
 * outro worker e voltar frio (warm=false) pra QUALQUER servidor —
 * warm=true já provado (resolve/probe) não volta a frio por merge.
 * Só preserva com listed=true: ausência confirmada não ressuscita.
 */
export function mergeServerHintsPreservingWarm<H extends ServerContentHint>(
  current: Record<string, H>,
  incoming: Record<string, H>,
): Record<string, H> {
  const merged: Record<string, H> = { ...current, ...incoming };
  for (const key of Object.keys(merged)) {
    if (current[key]?.warm === true && merged[key]?.listed === true && merged[key].warm !== true) {
      merged[key] = { ...merged[key], warm: true };
    }
  }
  return merged;
}

/**
 * Health `unavailable` fresco nega a mídia de QUALQUER servidor: hint
 * warm (preservado no merge ou vindo de outro worker) não pode ficar
 * publicado, senão expirado o health (20s) ele ressuscita servidor
 * negado no seletor/cascata/retomada. Vale pra todos, não só BYSE.
 * Health expirado não rebaixa: negação velha não apaga prova quente.
 */
export function demoteDeniedWarmHints<H extends ServerContentHint>(
  hints: Record<string, H>,
  health: Record<string, ServerContentHealth> = {},
  now = Date.now(),
): Record<string, H> {
  let demoted: Record<string, H> | null = null;
  for (const key of Object.keys(hints)) {
    const value = health[key];
    if (hints[key]?.warm === true && value?.state === 'unavailable' && !isServerHealthExpired(value, now)) {
      demoted ??= { ...hints };
      demoted[key] = { ...hints[key], warm: false };
    }
  }
  return demoted ?? hints;
}

/**
 * Health expirado (mesmos TTLs de playbackHealth: available 75s, demais
 * 20s) não é prova atual — nem available confirmado, nem absent eterno.
 * Sem checkedAt finito não expira (legado/fixtures; produção grava sempre).
 */
export function isServerHealthExpired(
  value: ServerContentHealth | undefined,
  now = Date.now(),
): boolean {
  if (!value || !Number.isFinite(value.checkedAt)) return false;
  return now - (value.checkedAt as number) > (value.state === 'available' ? 75000 : 20000);
}

/**
 * Evidência de conteúdo de UM servidor neste título/episódio — fonte
 * única de verdade do seletor E da cascata de fallback (antes cada um
 * interpretava hints/health do seu jeito: o seletor exigia prova e a
 * cascata aceitava reserva sem hint nenhum, então Watch/VIP apareciam
 * no fallback sem nunca terem aparecido na lista).
 * - confirmed: hint de catálogo `listed=true` ou probe `available`
 *   (probe available vence listed=false: mídia provada agora).
 *   Listado frio (`warm=false`/ausente) confirma EXISTÊNCIA no catálogo pra
 *   cascata tentar (iframe/resolver decidem), mas NÃO é prova de
 *   mídia pro seletor — Harry Potter S1E1: BYSE listado dublado com
 *   resolve 502 aparecia como se tivesse; filterServersWithContent
 *   exige quente/provado;
 * - inconclusive: probe `unknown` sem catálogo negando — não é prova
 *   de ausência;
 * - absent: probe `unavailable` confirmado ou catálogo `listed=false`
 *   sem probe available — não entra em lista nem em cascata;
 * - unprobed: sem hint e sem probe (reserva que não coube no orçamento
 *   de sondagem ou cujo probe foi abortado quando outro servidor
 *   venceu a corrida) — sem prova, não entra; só entra depois de
 *   sondado na expansão, se o probe confirmar ou ficar inconclusivo.
 */
export type ServerContentEvidence = 'confirmed' | 'inconclusive' | 'absent' | 'unprobed';

export function serverContentEvidence(
  key: string,
  hints: Record<string, ServerContentHint> = {},
  health: Record<string, ServerContentHealth> = {},
  now = Date.now(),
): ServerContentEvidence {
  const expired = isServerHealthExpired(health[key], now);
  const state = expired ? undefined : health[key]?.state;
  if (state === 'available') return 'confirmed';
  if (state === 'unavailable') return 'absent';
  if (hints[key]?.listed === true) return 'confirmed';
  if (hints[key]?.listed === false) return 'absent';
  // Expirado = inconclusivo re-sondável (expansão sonda de novo), nunca
  // absent eterno nem confirmed velho mandando no seletor/cascata.
  if (state === 'unknown' || expired) return 'inconclusive';
  return 'unprobed';
}

/**
 * Há evidência alguma (positiva ou negativa) pra julgar a lista?
 * Sem nenhuma (candidates/probes falharam por rede), seletor e cascata
 * mantêm o comportamento histórico em vez de esconder/travar tudo por
 * falta de informação. `unknown` sozinho não conta: é inconclusivo.
 */
export function hasAnyServerContentEvidence(
  hints: Record<string, ServerContentHint> = {},
  health: Record<string, ServerContentHealth> = {},
): boolean {
  // Health expirado ainda é evidência de que houve verificação: conta
  // pra existência (não volta à lista cega), mas serverContentEvidence
  // o trata como inconclusivo re-sondável, não como prova atual.
  return (
    Object.values(hints).some((h) => typeof h?.listed === 'boolean') ||
    Object.values(health).some((h) => h?.state === 'available' || h?.state === 'unavailable')
  );
}

/**
 * Quem pode entrar na cascata normal: só confirmado (catálogo listado
 * ou probe available); listado frio tenta e o iframe decide. Inconclusivo NÃO é servidor confirmado: não entra no
 * seletor nem compete com confirmado. Ele só vira tentativa interna de
 * último recurso quando nenhum confirmado resta (ver
 * inconclusiveFallbackServerKeys / nextStartupKey), porque abrir o iframe
 * é a única forma de decidir alguns provedores (Watch requires_player).
 * Sem evidência nenhuma, a cascata mantém a tentativa histórica cega —
 * mas o seletor continua vazio/skeleton, nunca lista fantasma.
 */
export function fallbackEligibleServerKeys(
  keys: readonly string[],
  hints: Record<string, ServerContentHint> = {},
  health: Record<string, ServerContentHealth> = {},
): string[] {
  if (!hasAnyServerContentEvidence(hints, health)) return [...keys];
  return keys.filter((key) => serverContentEvidence(key, hints, health) === 'confirmed');
}

/** Tentativa interna de último recurso: probe inconclusivo, nunca seletor. */
export function inconclusiveFallbackServerKeys(
  keys: readonly string[],
  hints: Record<string, ServerContentHint> = {},
  health: Record<string, ServerContentHealth> = {},
): string[] {
  if (!hasAnyServerContentEvidence(hints, health)) return [];
  return keys.filter((key) => serverContentEvidence(key, hints, health) === 'inconclusive');
}

/**
 * Hints verificados do título/episódio ATUAL para a cascata de fallback.
 *
 * A troca manual de servidor zera o plano de startup (URLs/candidates),
 * mas os hints de catálogo já carregados continuam valendo para este
 * episódio — descartá-los fazia a cascata julgar só pelo health (1
 * servidor sondado já conta como evidência) e tratar servidor LISTADO
 * mas não sondado (Byse frio, Saimo MP4) como reserva sem prova,
 * bloqueando o fallback para fonte confirmada. Plano e hints guardados
 * só entram se a identity for a atual (troca de episódio não vaza
 * evidência do anterior); o guardado é merge acumulado (expansão
 * incluída), então vence em caso de divergência. Reserva sem hint
 * continua fora: só entra provando, via expansão sondada.
 */
export function resolveVerifiedHints<H extends ServerContentHint>(
  plan: { identity: string; hints?: Record<string, H> } | null | undefined,
  stored: { identity: string; hints: Record<string, H> } | null | undefined,
  identity: string,
): Record<string, H> {
  const fromPlan = plan && plan.identity === identity ? plan.hints : undefined;
  const fromStored = stored && stored.identity === identity ? stored.hints : undefined;
  if (!fromPlan && !fromStored) return {};
  return { ...fromPlan, ...fromStored };
}

/**
 * Seletor de servidores: só prova real de mídia. Listado quente (`warm=true`) ou
 * probe available entra; listado frio/sem warm (fileId de catálogo sem mídia
 * resolvida) não entra até resolver/sondar; ativo entra (está
 * tocando = prova). Inconclusivo,
 * não-sondado e ausente NÃO aparecem — "ou tem ou não tem" (Near,
 * 2026-12-25): reserva sem decisão é verificada em background e só
 * entra na lista quando confirmar. Sem evidência nenhuma também não
 * volta lista cega: a UI mostra skeleton/"nenhum confirmado" enquanto
 * a verificação roda. Ordem preservada.
 */
export function filterServersWithContent<T extends SelectableServerItem>(
  servers: readonly T[],
  activeKey?: string | null,
  hints: Record<string, ServerContentHint> = {},
  health: Record<string, ServerContentHealth> = {},
): T[] {
  return servers
    .filter((server) => {
      // Negado fresco (placeholder/morta provada) não aparece nem como
      // ativo: "ou tem ou não tem" — ativo tocando a tela azul não é
      // prova de conteúdo (Reacher T1E6, Byse placeholder).
      if (!isServerHealthExpired(health[server.key]) && health[server.key]?.state === 'unavailable') return false;
      return server.key === activeKey ||
        (serverContentEvidence(server.key, hints, health) === 'confirmed' &&
          (hints[server.key]?.warm === true ||
            (!isServerHealthExpired(health[server.key]) && health[server.key]?.state === 'available')));
    })
    .map((server) => ({
      ...server,
      badge: server.badge?.replace(/\s*•\s*Não confirmado/i, '').replace(/^Não confirmado$/i, '') || undefined,
      contentEvidence: 'confirmed' as const,
    }));
}

/**
 * Quem o seletor deve sondar ao abrir (refresh de evidência): a abertura
 * aborta probes quando o vencedor sai e hints de discovery em background
 * chegam depois — sem isto o seletor ficava congelado só com o ativo
 * (Jogos Vorazes O Final: só Saimo Turbo, MixDrop/StreamTape/Watch
 * verificados fora). Confirmado e unavailable fresco não re-sondam.
 * Unknown fresco respeita o TTL (20s) por padrão — chamada repetida não
 * vira loop de probe; só o refresh explícito ao abrir o seletor
 * (`forceUnknown`, com throttle do modal) re-sonda pra decidir.
 */
export function selectorEvidenceProbeKeys(
  keys: readonly string[],
  activeKey: string | null | undefined,
  hints: Record<string, ServerContentHint> = {},
  health: Record<string, ServerContentHealth> = {},
  now = Date.now(),
  options: { forceUnknown?: boolean } = {},
): string[] {
  return keys.filter((key) => {
    if (key === activeKey) return false;
    // BYSE frio não se decide por health (cold_resolution sem resolver):
    // quem decide é o prewarm/resolve do refresh do seletor no modal.
    // BYSE quente SEM decisão fresca sonda: warm é só URL resolvida em
    // cache, não prova de duração — cópia placeholder quente aparecia
    // no seletor sem ninguém conferir (Reacher T1E6). O health tenta
    // cada cópia quente (Encontrei/Vizer): placeholder vira
    // unavailable e sai; cópia boa da outra fonte vira available e fica.
    if (key === 'srv_byse' && hints[key]?.warm !== true) return false;
    const evidence = serverContentEvidence(key, hints, health, now);
    const fresh = health[key] && !isServerHealthExpired(health[key], now);
    // Prova fresca decide sem nova sonda, mesmo se o hint ainda está
    // frio/sem warm: available entra no seletor e unavailable fica fora.
    if (fresh && (health[key].state === 'available' || health[key].state === 'unavailable')) return false;
    // Listado confirmado no catálogo ainda precisa de prova de mídia
    // fresca pro seletor: warm sozinho não dispensa a sonda (warm pode
    // ser cópia placeholder/morta cacheada antes da prova de duração).
    // Prova fresca available/unavailable já retornou acima.
    if (fresh && health[key].state === 'unknown' && !options.forceUnknown) return false;
    return true;
  });
}

export interface EpisodeItem {
  episode_number: number;
  name?: string;
  overview?: string;
  still_path?: string;
  air_date?: string;
}

export interface NextEpisodeResult {
  episode_number: number;
  name: string;
  overview?: string;
  seasonNumber: number;
  isNextSeason: boolean;
  still_path?: string;
}

export interface ComputeNextEpisodeOptions {
  isSeries: boolean;
  episode?: number | null;
  season?: number | null;
  episodesList?: EpisodeItem[] | null;
  availableSeasons?: number[] | null;
  totalEpisodes?: number | null;
  catalogVerifiedEpisodes?: readonly number[] | null;
}

/**
 * Calcula determinísticamente o próximo episódio de uma série.
 * Retorna null se for o último episódio da temporada e não houver temporada seguinte disponível,
 * ou se não for uma série.
 */
export function computeNextEpisode(options: ComputeNextEpisodeOptions): NextEpisodeResult | null {
  const { isSeries, episode, season, episodesList, availableSeasons, totalEpisodes, catalogVerifiedEpisodes } = options;
  if (!isSeries || !episode) return null;

  const currentEpNum = Number(episode);
  const curSeasonNum = Number(season || 1);

  // 1. Procura próximo episódio dentro da mesma temporada: o MENOR número
  // maior que o atual. Catálogo com buraco (ex.: [1,2,3,5], E4 indisponível)
  // não pode pular o resto da temporada direto para a próxima.
  if (episodesList && episodesList.length > 0) {
    const nextInSameSeason = episodesList
      .filter((e) => Number(e.episode_number) > currentEpNum)
      .sort((a, b) => Number(a.episode_number) - Number(b.episode_number))[0];
    if (nextInSameSeason) {
      if (
        nextInSameSeason.air_date &&
        !isSeasonEpisodeReleased(nextInSameSeason.air_date, nextInSameSeason.episode_number, catalogVerifiedEpisodes)
      ) {
        return null;
      }
      return {
        ...nextInSameSeason,
        seasonNumber: curSeasonNum,
        isNextSeason: false,
        name: nextInSameSeason.name || ('Episódio ' + Number(nextInSameSeason.episode_number)),
      };
    }
  } else {
    // Quando não temos episodesList detalhado, usamos totalEpisodes seguro
    const effectiveTotal = typeof totalEpisodes === 'number' && totalEpisodes > 0 ? totalEpisodes : 0;
    if (effectiveTotal > 0 && currentEpNum < effectiveTotal) {
      const nextEpNum = currentEpNum + 1;
      return {
        episode_number: nextEpNum,
        name: 'Episódio ' + nextEpNum,
        overview: '',
        seasonNumber: curSeasonNum,
        isNextSeason: false,
        still_path: undefined,
      };
    }
  }

  // 2. Transição para a próxima temporada DISPONÍVEL (menor número maior que
  // a atual; numeração pode ter buraco, ex.: temporadas [1,3]).
  const availList = (availableSeasons || []).map(Number).filter((s) => Number.isFinite(s) && s > curSeasonNum);
  const nextSeasonNum = availList.length > 0 ? Math.min(...availList) : NaN;
  if (Number.isFinite(nextSeasonNum)) {
    return {
      episode_number: 1,
      name: 'Temporada ' + nextSeasonNum + ' • Episódio 1',
      overview: '',
      seasonNumber: nextSeasonNum,
      isNextSeason: true,
      still_path: undefined,
    };
  }

  return null;
}

/**
 * Maior número de episódio de uma lista (não a contagem): temporada com
 * buraco [1,2,3,5] tem total/limite 5, não 4 — senão o botão Próximo
 * desabilita antes do E5 e o prewarm nunca mira o episódio certo.
 * Aceita itens {episode_number} ou números crus. Retorna 0 se vazio.
 */
export function maxEpisodeNumber(
  episodes?: readonly (EpisodeItem | number)[] | null,
): number {
  if (!episodes || episodes.length === 0) return 0;
  let max = 0;
  for (const ep of episodes) {
    const n = typeof ep === 'number' ? ep : Number(ep?.episode_number);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

/** Próximo número de episódio disponível depois do atual, ou null. */
export function nextAvailableEpisodeNumber(
  episodeNumbers: readonly number[] | null | undefined,
  currentEpisode: number,
): number | null {
  if (!episodeNumbers || episodeNumbers.length === 0) return null;
  const greater = episodeNumbers
    .map(Number)
    .filter((n) => Number.isFinite(n) && n > currentEpisode)
    .sort((a, b) => a - b);
  return greater.length > 0 ? greater[0] : null;
}

/** Número de episódio disponível imediatamente anterior ao atual, ou null. */
export function previousAvailableEpisodeNumber(
  episodeNumbers: readonly number[] | null | undefined,
  currentEpisode: number,
): number | null {
  if (!episodeNumbers || episodeNumbers.length === 0) return null;
  const smaller = episodeNumbers
    .map(Number)
    .filter((n) => Number.isFinite(n) && n < currentEpisode)
    .sort((a, b) => b - a);
  return smaller.length > 0 ? smaller[0] : null;
}

/**
 * Marcar episódio como assistido ao navegar?
 * Só quando o vídeo terminou (ended) ou o usuário está AVANÇANDO já tendo
 * assistido ~90%+. Abrir e espiar outro episódio/temporada, ou voltar,
 * nunca marca — isso contaminava grade e "temporada completa".
 */
export function shouldMarkWatchedOnAdvance(options: {
  advancing: boolean;
  ended?: boolean;
  currentTime?: number | null;
  duration?: number | null;
}): boolean {
  if (options.ended) return true;
  if (!options.advancing) return false;
  const { currentTime, duration } = options;
  if (!currentTime || !duration || duration <= 0) return false;
  return currentTime / duration >= 0.9;
}

/**
 * Retorna a data de hoje no formato YYYY-MM-DD considerando o fuso horário local.
 */
export function getLocalTodayDateString(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Determina se uma data de exibição (airDate: "YYYY-MM-DD") é futura em relação a hoje.
 */
export function isEpisodeUpcoming(airDate?: string | null, referenceDate = new Date()): boolean {
  if (!airDate || typeof airDate !== 'string') return false;
  const cleanDate = airDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) return false;
  const todayStr = getLocalTodayDateString(referenceDate);
  return cleanDate > todayStr;
}

/**
 * Determina se um episódio da temporada já está liberado para exibição/reprodução.
 * Episódios confirmados no catálogo local (ou o episódio atualmente ativo no player)
 * permanecem acessíveis mesmo quando o TMDB ainda informa data futura.
 */
export function isSeasonEpisodeReleased(
  airDate?: string | null,
  episodeNumber?: number | null,
  catalogVerifiedEpisodes?: readonly number[] | null,
  currentEpisode?: number | null,
  referenceDate = new Date()
): boolean {
  if (
    typeof episodeNumber === 'number' &&
    typeof currentEpisode === 'number' &&
    episodeNumber === currentEpisode
  ) {
    return true;
  }
  if (
    typeof episodeNumber === 'number' &&
    Array.isArray(catalogVerifiedEpisodes) &&
    catalogVerifiedEpisodes.includes(episodeNumber)
  ) {
    return true;
  }
  return !isEpisodeUpcoming(airDate, referenceDate);
}

/**
 * Formata uma data "YYYY-MM-DD" para exibição brasileira curta
 * (ex: "10/11/26"). Ano com 2 dígitos a pedido do Near: cabe na
 * coluna esquerda da grade sem perder de quando o episódio é.
 */
export function formatEpisodeAirDate(airDate?: string | null): string | null {
  if (!airDate || typeof airDate !== 'string') return null;
  const match = airDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const [, year, month, day] = match;
  return `${day}/${month}/${year.slice(2)}`;
}

export function formatTime(sec: number): string {
  if (isNaN(sec) || sec < 0) return "00:00";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) {
    return `${h}:${m < 10 ? "0" : ""}${m}:${s < 10 ? "0" : ""}${s}`;
  }
  return `${m < 10 ? "0" : ""}${m}:${s < 10 ? "0" : ""}${s}`;
}

// Extrai o link src caso o usuário ou sistema tenha passado um <iframe> completo
export function extractSrcFromInput(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("<iframe") || trimmed.includes("<iframe")) {
    const match = trimmed.match(/src=["']([^"']+)["']/i);
    if (match && match[1]) {
      return match[1];
    }
  }
  return trimmed;
}

export function parseMediaFromUrl(url: string) {
  if (url.includes("/api/anime-stream")) {
    try {
      const parsed = new URL(url, "http://localhost");
      const type = parsed.searchParams.get("type");
      const id = parsed.searchParams.get("id") || "";
      const season = parseInt(parsed.searchParams.get("s") || "1", 10);
      const episode = parseInt(parsed.searchParams.get("e") || "1", 10);
      return {
        isSeries: type !== "movie",
        id,
        season: isNaN(season) ? 1 : season,
        episode: isNaN(episode) ? 1 : episode,
      };
    } catch (e) { console.warn("Silenced error:", e); }
  }

  const isSeries = url.includes("/tv/") || url.includes("/tvshow/") || url.includes("/serie") || url.includes("/series");

  const tvPattern = /\/(?:tv|tvshow|serie|series)\/([a-zA-Z0-9_-]+)(?:\/(\d+)\/(\d+))?/i;
  const tvMatch = url.match(tvPattern);

  const moviePattern = /\/(?:movie|filme)\/([a-zA-Z0-9_-]+)/i;
  const movieMatch = url.match(moviePattern);

  if (tvMatch) {
    return {
      isSeries: true,
      id: tvMatch[1],
      season: tvMatch[2] ? parseInt(tvMatch[2], 10) : 1,
      episode: tvMatch[3] ? parseInt(tvMatch[3], 10) : 1,
    };
  }

  if (movieMatch) {
    return {
      isSeries: false,
      id: movieMatch[1],
      season: 1,
      episode: 1,
    };
  }

  return {
    isSeries,
    id: "",
    season: 1,
    episode: 1,
  };
}

/**
 * Alvo de seek seguro: nunca exatamente `duration` (dispara ended e
 * avança de episódio ao arrastar até o fim da barra) nem além dela.
 * Sem duração conhecida, só garante >= 0.
 */
export function clampSeekTargetSec(targetSec: number, durationSec: number): number {
  if (!Number.isFinite(targetSec)) return 0;
  const floored = Math.max(0, targetSec);
  if (!Number.isFinite(durationSec) || durationSec <= 0) return floored;
  return Math.min(floored, Math.max(0, durationSec - 0.5));
}
