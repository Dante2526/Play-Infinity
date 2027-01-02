import { getApiBaseUrl } from '../utils/apiBaseUrl';
import { fallbackEligibleServerKeys, inconclusiveFallbackServerKeys, resolveVerifiedHints, serverContentEvidence } from '../utils/playerIntegration';
import { normalizePlaybackHealth, type ServerHealthMap } from './playbackHealth';

export { fallbackEligibleServerKeys, inconclusiveFallbackServerKeys, resolveVerifiedHints, serverContentEvidence };

export type StartupInput = {
  id: string;
  type: 'movie' | 'tv';
  season: number;
  episode: number;
  name?: string;
  keys: string[];
  preferred?: string;
  userPreferred?: boolean;
  /**
   * Força da preferência (M5): 'explicit' = troca manual/salva (vence
   * inclusive grupo de áudio — manual legendado é respeitado);
   * 'continuity' = servidor do episódio anterior, preferência FRACA
   * dentro do mesmo grupo de áudio (dublado confirmado vence legendado
   * de continuidade). Ausente = explicit quando userPreferred.
   */
  preferenceStrength?: 'explicit' | 'continuity';
  refresh?: boolean;
};

export type CatalogueHint = { listed: boolean; warm: boolean; audioPriority?: number };

function computeStartupOrder(
  keys: string[],
  hints: Record<string, CatalogueHint>,
  preferred?: string,
  userPreferred = false
) {
  // An explicit protocol hint supersedes the legacy Saimo alias. If the
  // catalogue knows this title has only MP4, never manufacture an HLS retry.
  if (hints.srv_saimo?.listed) {
    const protocols = ['srv_saimo_hls', 'srv_saimo_mp4'].filter(k => hints[k]?.listed);
    if (protocols.length) keys = keys.filter(k => k === 'srv_saimo' ? !protocols.some(p => keys.includes(p)) : !k.startsWith('srv_saimo_') || protocols.includes(k));
  }
  // Preferência (servidor atual na troca de episódio / escolha salva) nunca
  // ressuscita ausência confirmada: hint listed=false é prova de que este
  // episódio não está lá — virar primário só queimava slot de probe e
  // tempo de cascata (Hora de Aventura T7E25: MixDrop/Byse sem o episódio).
  const isUserTarget = (k: string) =>
    Boolean(userPreferred && preferred && k === preferred && hints[k]?.listed !== false);
  const listed = keys.filter(k => hints[k]?.listed || isUserTarget(k));
  // Sem nenhum listado, todos são candidatos primários (comportamento
  // histórico, sem reserva). Com listado, os não-listados presentes em
  // keys entram depois como reserva, na ordem original de keys: são os
  // servidores sem hint de catálogo (Vidara/Lulu/AnimesDigital/
  // WatchPlay/VIP), sondados já na abertura dentro do orçamento de
  // probes. Reserva é só ordem de sondagem, NÃO elegibilidade: quem
  // não foi sondado (fora do orçamento ou probe abortado quando outro
  // venceu a corrida) não entra nos candidates nem na cascata — igual
  // ao seletor, que só mostra confirmado. Esgotados os confirmados, a
  // expansão do modal sonda a reserva e aí ela entra com prova (ou
  // inconclusiva). Reserva nunca passa na frente de listado.
  const primary = listed.length ? listed : keys;
  const reserve = listed.length ? keys.filter(k => !listed.includes(k)) : [];
  const effectiveAudioPriority = (k: string) =>
    isUserTarget(k) && !hints[k]?.listed ? 0 : (hints[k]?.audioPriority ?? 1);
  const hasDubbed = [...primary, ...reserve].some(k => effectiveAudioPriority(k) === 0);
  // Manual legendado explícito é respeitado (M5): não é filtrado do
  // grupo mesmo com dublado disponível. Continuidade chega aqui com
  // userPreferred=false e continua perdendo pro dublado.
  const keepExplicitPreferred = (k: string) => Boolean(userPreferred && preferred && k === preferred);
  const usablePrimary = hasDubbed
    ? primary.filter(k => effectiveAudioPriority(k) !== 2 || keepExplicitPreferred(k))
    : primary;
  const usableReserve = (hasDubbed
    ? reserve.filter(k => effectiveAudioPriority(k) !== 2 || keepExplicitPreferred(k))
    : reserve
  // Reserva também rebaixa o WatchPlay pro fim do grupo de áudio dele.
  ).sort((a, b) =>
    effectiveAudioPriority(a) - effectiveAudioPriority(b) ||
    Number(a === 'srv_watchplay') - Number(b === 'srv_watchplay'));
  const byseWarm = !!hints.srv_byse?.warm;
  const hasFastDubbedAlternative = usablePrimary.some(
    other => other !== 'srv_byse' && hints[other]?.listed && effectiveAudioPriority(other) === 0
  );
  const orderedPrimary = [...usablePrimary].sort((a, b) => {
    // BYSE frio (warm=false) nunca deve travar a abertura por 10.5s quando já existe
    // outro servidor dublado listado e rápido (Saimo / MixDrop / StreamTape) — mesmo
    // quando srv_byse veio salvo como preferência. BYSE continua no fallback e é
    // pré-aquecido em background; quando já está warm=true, abre direto como #1.
    const providerWeight = (k: string) => {
      if (k === 'srv_byse') {
        if (byseWarm) return 0;
        if (hasFastDubbedAlternative) return 3;
        return isUserTarget(k) ? 0 : 3;
      }
      if (isUserTarget(k)) return 0;
      // WatchPlay é reserva (Near, 15/12/2026): atrás dos provados
      // dentro do MESMO grupo de áudio (o score multiplica áudio por
      // 100, então Watch dublado confirmado continua na frente de
      // legendado — rebaixamento nunca desce dublado→legendado).
      // Troca manual (userPreferred) já retornou 0 acima.
      if (k === 'srv_watchplay') return 4;
      return k === preferred ? 1 : 2;
    };
    const score = (k: string) => effectiveAudioPriority(k) * 100 + providerWeight(k);
    return score(a) - score(b);
  });
  // Legendado listado com dublado no catálogo: fora da abertura/probe
  // (dublado manda), mas NÃO some da cascata — entra como último
  // recurso, só alcançado quando todo dublado/desconhecido falhou ou
  // foi confirmado indisponível (decisão do dono 2026-12-16: dublado
  // comprovadamente morto pode cair pra legendado sinalizado; nunca
  // descer com dublado vivo/inconclusivo em outro servidor). Reserva
  // legendada sem listagem não entra: sem prova de conteúdo.
  const legFallback = hasDubbed
    ? primary.filter(k =>
        effectiveAudioPriority(k) === 2 && !keepExplicitPreferred(k) && hints[k]?.listed)
    : [];
  return {
    primary: orderedPrimary,
    reserve: usableReserve,
    legFallback,
    ordered: [...orderedPrimary, ...usableReserve],
  };
}

export function startupOrder(
  keys: string[],
  hints: Record<string, CatalogueHint>,
  preferred?: string,
  userPreferred = false
) {
  return computeStartupOrder(keys, hints, preferred, userPreferred).ordered;
}

/**
 * Ordena candidatos sondados por (prioridade de áudio, saúde):
 * dublado PT-BR (audioPriority 0) com saúde "unknown" (probe estourou o
 * prazo) NÃO perde para legendado/original (1/2) "available" — a regra do
 * projeto é PT-BR primeiro, com fallback se a fonte falhar de verdade.
 * Só "unavailable" confirmado demove o candidato para o fim, qualquer que
 * seja o áudio. Empates preservam a ordem de startupOrder (sort estável).
 */
export function orderStartupCandidates(
  candidates: string[],
  rawHealth: ServerHealthMap,
  hints: Record<string, CatalogueHint> = {},
) {
  const health = normalizePlaybackHealth(rawHealth);
  const healthRank = (k: string) =>
    health[k]?.state === 'available' ? 0 : health[k]?.state === 'unavailable' ? 2 : 1;
  // Sem hint de catálogo, o áudio que o probe confirmou conta: dublado
  // verificado (0) não perde pra legendado listado, e vice-versa.
  const audioPriorityOf = (k: string) =>
    hints[k]?.audioPriority ?? (health[k]?.audio === 'dub' ? 0 : health[k]?.audio === 'leg' ? 2 : 1);
  return [...candidates].sort((a, b) => {
    const unavailableA = health[a]?.state === 'unavailable' ? 1 : 0;
    const unavailableB = health[b]?.state === 'unavailable' ? 1 : 0;
    if (unavailableA !== unavailableB) return unavailableA - unavailableB;
    const audioA = audioPriorityOf(a);
    const audioB = audioPriorityOf(b);
    if (audioA !== audioB) return audioA - audioB;
    // Reserva nunca passa na frente de listado no mesmo áudio: primário
    // listado "unknown" (inconclusivo, pode tocar) fica acima de reserva
    // "available" — era o furo em que Watch rápido vencia primário
    // listado ainda sondando e a abertura caía na reserva. Áudio já
    // decidiu acima, então dublado reserva continua na frente de
    // legendado listado (não desce dublado→legendado). Sem hint de
    // listado dos dois lados, saúde manda como antes.
    // Listado vence reserva mesmo com warm=false: em produção
    // MixDrop/StreamTape/Vidara/Lulu/VIP/Watch listados chegam
    // warm=false (presença/catálogo, stream ainda não resolvido) —
    // exigir warm anulava a regra e reserva available passava na
    // frente de primário listado inconclusivo. Única exceção é o
    // BYSE frio (warm=false/ausente = resolução PoW lenta), que
    // continua rebaixado atrás de reserva available de propósito.
    // listed=false (ausência confirmada) nunca é primário: fantasma
    // não ressuscita por esta regra.
    const listedPrimary = (k: string) =>
      !!hints[k]?.listed && !(k === 'srv_byse' && hints[k]?.warm !== true);
    const listedDiff =
      Number(listedPrimary(b) && !hints[a]?.listed) -
      Number(listedPrimary(a) && !hints[b]?.listed);
    if (listedDiff !== 0) return listedDiff;
    // WatchPlay reserva: dentro do mesmo áudio E do mesmo tier de
    // saúde, atrás dos provados. Saúde continua mandando: Watch
    // "available" não perde pra desconhecido (título que só ele
    // provou abre nele sem espera), e Watch "unknown" não passa na
    // frente de provado disponível.
    const rankDiff = healthRank(a) - healthRank(b);
    if (rankDiff !== 0) return rankDiff;
    // Mesmo áudio e mesmo tier de saúde: listado QUENTE (mídia
    // resolvida/verificada recente) na frente de listado frio
    // inconclusivo. O orçamento de probes (2 primários) pode não
    // sondar MixDrop/StreamTape warm atrás de Byse/Saimo na ordem
    // crua — sem isto o Saimo frio unknown (upstream_502) abria
    // antes das alternativas quentes não-sondadas (log 2027-01-01:
    // Byse placeholder -> Saimo Turbo 502 -> Byse de novo).
    const warmDiff =
      Number(hints[b]?.listed === true && hints[b]?.warm === true) -
      Number(hints[a]?.listed === true && hints[a]?.warm === true);
    if (warmDiff !== 0) return warmDiff;
    return Number(a === 'srv_watchplay') - Number(b === 'srv_watchplay');
  });
}

const PROBEABLE_SERVERS = ['srv_byse', 'srv_streamtape', 'srv_mixdrop', 'srv_watchplay', 'srv_vip', 'srv_saimo', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_anidigital', 'srv_meusanimes', 'srv_vidara'];
// Recentes/sem catálogo clássico: quem os hints novos listam e que antes só
// entravam como reserva — precisam de slot de probe garantido na abertura.
// WatchPlay fora dos recentes: reserva não tem slot garantido de probe
// na abertura (entra pela ordem da reserva, por último, se sobrar vaga
// — ou pela expansão sondada do modal quando os elegíveis esgotam).
const RECENT_SERVERS = new Set(['srv_anidigital', 'srv_meusanimes', 'srv_vidara', 'srv_vip']);

/**
 * Quem é sondado na abertura (máx. 4 em paralelo, mesmo deadline):
 * 2 primários + até 2 extras. Escolha (a mais segura das duas do plano):
 * slot garantido na abertura, SEM probe background pós-seleção — health
 * tardio mutando estado depois da escolha já rotulou servidor em reprodução
 * como indisponível (guard `settled`), e background não atrasa menos que
 * isto: os 4 probes já rodam em paralelo dentro do mesmo prazo.
 *
 * A família Saimo conta como UM slot: HLS+MP4 são o mesmo catálogo/fonte,
 * sondar os dois como primárias desperdiçava metade do orçamento e deixava
 * os recentes de fora (agora que têm hint e viram primários, perderiam o
 * slot de reserva). Sonda a variante que a ordem colocou primeiro
 * (preferência do usuário respeitada); a outra continua nos candidates pro
 * fallback. Extras: áudio possível primeiro (dublado/desconhecido
 * antes de legendado conhecido — recente legendado listado não rouba
 * slot de reserva com possível dublado), empate mantém recentes
 * primários antes da reserva, na ordem original.
 */
export function startupProbeKeys(
  primary: string[],
  reserve: string[],
  hints: Record<string, CatalogueHint> = {},
) {
  const isProbeable = (k: string) =>
    PROBEABLE_SERVERS.includes(k) && (k !== 'srv_byse' || hints[k]?.warm);
  const family = (k: string) => (k.startsWith('srv_saimo') ? 'srv_saimo' : k);
  const seen = new Set<string>();
  const take = (keys: string[], limit: number) => {
    const picked: string[] = [];
    for (const key of keys) {
      if (picked.length >= limit) break;
      if (!isProbeable(key) || seen.has(family(key))) continue;
      seen.add(family(key));
      picked.push(key);
    }
    return picked;
  };
  const primaryProbe = take(primary, 2);
  const audioOf = (k: string) => hints[k]?.audioPriority ?? 1;
  const extraPool = [...primary.filter(k => RECENT_SERVERS.has(k)), ...reserve]
    .map((key, index) => ({ key, index }))
    .sort((a, b) => audioOf(a.key) - audioOf(b.key) || a.index - b.index)
    .map(entry => entry.key);
  const extras = take(extraPool, 2);
  return [...primaryProbe, ...extras].slice(0, 4);
}

export const STARTUP_PROBE_ROUND_SIZE = 4;
/** Teto total explícito de probes por prepare (rodadas de até 4). */
export const MAX_STARTUP_PROBES = 12;

/**
 * Próxima rodada de sondagem da expansão (M1, pura): quem ainda não foi
 * sondado, é sondável (BYSE frio fora, como na abertura) e não tem
 * ausência confirmada, na ordem da cascata, até 4 por rodada e dentro
 * do orçamento total restante. Sem isto a expansão única de 4 probes
 * podia nunca sondar a reserva (Watch) atrás de 4 indisponíveis.
 */
export function nextStartupProbeRound(
  orderedKeys: string[],
  probed: ReadonlySet<string>,
  hints: Record<string, CatalogueHint> = {},
  health: ServerHealthMap = {},
  remainingBudget = MAX_STARTUP_PROBES,
): string[] {
  const limit = Math.min(STARTUP_PROBE_ROUND_SIZE, Math.max(0, remainingBudget));
  if (!limit) return [];
  const fresh = normalizePlaybackHealth(health);
  const family = (k: string) => (k.startsWith('srv_saimo') ? 'srv_saimo' : k);
  const seen = new Set<string>();
  const round: string[] = [];
  for (const key of orderedKeys) {
    if (round.length >= limit) break;
    if (probed.has(key) || seen.has(family(key))) continue;
    if (!PROBEABLE_SERVERS.includes(key)) continue;
    if (key === 'srv_byse' && !hints[key]?.warm) continue;
    if (serverContentEvidence(key, hints, fresh) === 'absent') continue;
    seen.add(family(key));
    round.push(key);
  }
  return round;
}

/** Prioridade de áudio efetiva (hint de catálogo manda, health completa). */
export function startupAudioPriority(
  key: string,
  hints: Record<string, CatalogueHint> = {},
  health: ServerHealthMap = {},
): number {
  return hints[key]?.audioPriority ??
    (health[key]?.audio === 'dub' ? 0 : health[key]?.audio === 'leg' ? 2 : 1);
}

/**
 * Reserva com possível dublado ainda sem health que impede o legendado
 * de abrir (item 9): selecionado legendado provado (prioridade 2) não
 * abre enquanto reserva sondável de áudio dublado/desconhecido, sem
 * ausência confirmada e sem health, não foi sondada — era o furo em
 * que o orçamento de probes acabava nos primários/recentes legendados
 * e a reserva real ficava fora da abertura E do seletor (não-sondada
 * não aparece, e mostrar sem prova seria servidor fantasma). Sondada,
 * ela entra com prova/inconclusiva no seletor e na cascata, ou some
 * com ausência confirmada. Reserva legendada conhecida, ausente
 * confirmada, já com health ou já tentada na rodada extra não bloqueia.
 */
export function unprobedPossibleDubbedReserveKeys(
  selected: string | undefined,
  reserve: string[],
  hints: Record<string, CatalogueHint> = {},
  health: ServerHealthMap = {},
  attempted: ReadonlySet<string> = new Set(),
): string[] {
  if (!selected || startupAudioPriority(selected, hints, health) !== 2) return [];
  return reserve.filter(key =>
    key !== selected &&
    !attempted.has(key) &&
    !health[key] &&
    startupAudioPriority(key, hints, health) < 2 &&
    PROBEABLE_SERVERS.includes(key) &&
    (key !== 'srv_byse' || !!hints[key]?.warm) &&
    serverContentEvidence(key, hints, health) !== 'absent');
}

const apiOrigin = getApiBaseUrl;

// Prefetch de candidates em paralelo ao lease de telas: candidates é
// consulta pura de catálogo (não depende do lease), então o clique não
// paga lease -> candidates em série. O modal consome a mesma promise
// (em voo ou resolvida há <30s); refresh explícito ignora o prefetch.
// A chave inclui nome (discovery do servidor depende dele) e o flag
// preferred=byse (único preferred com efeito no servidor: dispara
// discovery do trio). Prefetch sem byse NÃO serve p/ abertura que pede
// byse; prefetch com byse serve p/ qualquer abertura (superconjunto).
const candidatesPrefetchKey = (identity: string, name?: string, preferred?: string) =>
  `${identity}|${(name || '').trim().toLowerCase()}|${preferred === 'srv_byse' ? 'byse' : ''}`;
let candidatesPrefetch: { key: string; identity: string; at: number; ctrl: AbortController; promise: Promise<Record<string, CatalogueHint> | null> } | null = null;
function discardCandidatesPrefetch() {
  // Abort do órfão: prefetch substituído/descartado não segue gastando
  // rede nem discovery no servidor depois que ninguém vai consumi-lo.
  candidatesPrefetch?.ctrl.abort();
  candidatesPrefetch = null;
}
export function prefetchPlaybackCandidates(input: { id: string; type: 'movie' | 'tv'; season: number; episode: number; name?: string; preferred?: string }, fetcher: typeof fetch = fetch) {
  const identity = `${input.type}:${input.id}:${input.type === 'tv' ? `${input.season}:${input.episode}` : ''}`;
  const key = candidatesPrefetchKey(identity, input.name, input.preferred);
  if (candidatesPrefetch && Date.now() - candidatesPrefetch.at < 30000 &&
      (candidatesPrefetch.key === key ||
       // Já há prefetch com byse do mesmo título/nome: superconjunto.
       candidatesPrefetch.key === candidatesPrefetchKey(identity, input.name, 'srv_byse'))) return;
  discardCandidatesPrefetch();
  const params = new URLSearchParams({ id: input.id, type: input.type, s: String(input.season), e: String(input.episode), name: input.name || '', refresh: '0', ...(input.preferred ? { preferred: input.preferred } : {}) });
  const ctrl = new AbortController();
  const promise = (async (): Promise<Record<string, CatalogueHint> | null> => {
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
      const r = await fetcher(apiOrigin() + '/api/playback-candidates?' + params, { signal: ctrl.signal });
      const d = await r.json();
      return r.ok && d.identity === identity ? (d.servers || {}) : null;
    } catch { return null; }
    finally { clearTimeout(t); }
  })();
  candidatesPrefetch = { key, identity, at: Date.now(), ctrl, promise };
  // Falha não fica cacheada: próximo clique tenta de novo.
  void promise.then(v => { if (!v && candidatesPrefetch?.promise === promise) candidatesPrefetch = null; });
}

/**
 * Probe Saimo pode provar a mídia oposta (HLS caiu, MP4 vivo): a URL
 * sai com prefer=mp4 sob srv_saimo_hls. Re-key pra chave da mídia
 * provada alinha rótulo/isMatch/perfil de retomada/prefer da renovação.
 */
export function rekeySaimoSelection(
  selected: string | undefined,
  candidates: string[],
  urls: Record<string, string>,
  health: ServerHealthMap,
): { selected: string | undefined; candidates: string[]; urls: Record<string, string> } {
  if (selected !== 'srv_saimo_hls' && selected !== 'srv_saimo_mp4') return { selected, candidates, urls };
  const kind = health[selected]?.mediaKind;
  const opposite = selected === 'srv_saimo_hls' ? 'srv_saimo_mp4' : 'srv_saimo_hls';
  const wantKind = opposite === 'srv_saimo_mp4' ? 'mp4' : 'hls';
  if (kind !== wantKind) return { selected, candidates, urls };
  const nextUrls = { ...urls };
  if (nextUrls[selected] && !nextUrls[opposite]) nextUrls[opposite] = nextUrls[selected];
  return {
    selected: opposite,
    candidates: candidates.map(k => k === selected ? opposite : k),
    urls: nextUrls,
  };
}

export async function preparePlaybackStartup(
  input: StartupInput,
  signal: AbortSignal,
  onHealth: (value: ServerHealthMap) => void,
  fetcher: typeof fetch = fetch
) {
  const identity = `${input.type}:${input.id}:${input.type === 'tv' ? `${input.season}:${input.episode}` : ''}`;
  const effectivePreferred = input.userPreferred && input.preferenceStrength !== 'continuity' ? input.preferred : undefined;
  const params = new URLSearchParams({
    id: input.id,
    type: input.type,
    s: String(input.season),
    e: String(input.episode),
    name: input.name || '',
    refresh: input.refresh ? '1' : '0',
    ...(effectivePreferred ? { preferred: effectivePreferred } : {})
  });

  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  let hints: Record<string, CatalogueHint> = {};
  const fetchCandidates = async (timeoutMs = 5000): Promise<Record<string, CatalogueHint> | null> => {
    const meta = new AbortController();
    const stop = () => meta.abort();
    signal.addEventListener('abort', stop, { once: true });
    const mt = setTimeout(stop, Math.max(0, timeoutMs));
    try {
      const r = await fetcher(apiOrigin() + '/api/playback-candidates?' + params, { signal: meta.signal });
      const d = await r.json();
      return r.ok && d.identity === identity ? (d.servers || {}) : null;
    } catch { return null; }
    finally {
      clearTimeout(mt);
      signal.removeEventListener('abort', stop);
    }
  };
  const wantedKey = candidatesPrefetchKey(identity, input.name, effectivePreferred);
  const byseKey = candidatesPrefetchKey(identity, input.name, 'srv_byse');
  const prefetched = !input.refresh && candidatesPrefetch && Date.now() - candidatesPrefetch.at < 30000 &&
    (candidatesPrefetch.key === wantedKey || candidatesPrefetch.key === byseKey)
    ? candidatesPrefetch.promise : null;
  // Prefetch incompatível (outro título/nome, sem byse quando a
  // abertura pede byse), expirado ou invalidado por refresh: descarta
  // COM abort — sem isso o órfão seguia gastando rede/discovery no
  // servidor depois que esta abertura já decidiu não consumi-lo.
  if (candidatesPrefetch && !prefetched) discardCandidatesPrefetch();
  if (prefetched) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const waitStartedAt = Date.now();
    const got = await Promise.race([prefetched, new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), 5000);
      onAbort = () => resolve(null);
      signal.addEventListener('abort', onAbort, { once: true });
    })]).finally(() => {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    });
    // Descarte+abort ANTES do throw de cancelamento: abertura
    // cancelada não deixa prefetch órfão gastando rede/discovery.
    if (candidatesPrefetch?.promise === prefetched) discardCandidatesPrefetch();
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    if (got) {
      hints = got;
    } else {
      // Falha transitória do prefetch não degrada p/ hints vazios:
      // uma requisição fresca decide — mas dentro do MESMO orçamento
      // de 5s da espera. Prefetch que já consumiu o teto (race
      // estourou) não ganha outros 5s em série (timeout dobrado
      // segurava a abertura por até 10s); falha rápida refaz com o
      // tempo que sobrou. Piso de 500ms: remaining positivo mas
      // ínfimo (prefetch falhou a 4,99s) lançava um fetch condenado
      // a abortar antes do JSON — gasto de rede/discovery no
      // servidor sem chance de hints. Abaixo do piso, segue sem
      // hints como no estouro do teto.
      const remainingMs = 5000 - (Date.now() - waitStartedAt);
      hints = remainingMs >= 500 ? (await fetchCandidates(remainingMs)) || {} : {};
      if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    }
  } else {
    hints = (await fetchCandidates()) || {};
  }

  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');

  // Continuidade (episódio anterior) é preferência fraca: preferred
  // continua ordenando dentro do grupo de áudio, mas não vira alvo
  // explícito nem vence dublado confirmado (M5).
  const explicitPreferred = !!input.userPreferred && input.preferenceStrength !== 'continuity';
  const { primary, reserve, legFallback, ordered: candidates } =
    computeStartupOrder(input.keys, hints, input.preferred, explicitPreferred);

  // Fast-Path: se BYSE já está quente (warm=true) ou é o único candidato, inicia direto nele sem sondar outros.
  // Ausência CONFIRMADA (listed=false) nunca abre pelo fast-path: BYSE
  // único ausente abria direto e segurava a capa no watchdog solo de
  // 45s antes do erro. Sem fast-path, a seleção abaixo devolve
  // selected=undefined (ausente fora dos elegíveis) e o modal erra
  // rápido/expande sem ausência. listed ausente (inconclusivo, sem
  // prova de ausência) mantém o fast-path — inconclusivo não vira
  // ausência. Warm+listed=false contraditório cai no probe (BYSE
  // quente é sondável): probe available vence listed=false com prova.
  // BYSE quente legendado (ou desconhecido com reserva dublada conhecida)
  // também não abre pelo fast-path sem sondar a reserva com possível
  // dublado (item 9); troca manual explícita pro BYSE continua direta.
  // Fast-path quente (item 1): candidates[0] listado + warm + dublado
  // confirmado abre sem probes — warm é mídia verificada recente, sondar
  // de novo só atrasava a abertura. Só MixDrop/StreamTape/Vidara/Lulu/
  // VIP: Saimo (variantes/sessão), AniDigital e Watch (reserva) fora,
  // BYSE mantém o fast-path histórico abaixo, inalterado. Preferência
  // explícita por OUTRO servidor bloqueia (manual legendado é escolha
  // do usuário, M5 — probe decide); continuidade é fraca e não bloqueia
  // dublado quente (dublado confirmado vence legendado de continuidade,
  // e no mesmo áudio a ordem já pôs a continuidade na frente).
  const FAST_WARM_DUBBED_KEYS = new Set([
    'srv_mixdrop', 'srv_streamtape', 'srv_vidara', 'srv_vip',
  ]);
  const fastWarmKey = candidates[0];
  if (
    fastWarmKey &&
    FAST_WARM_DUBBED_KEYS.has(fastWarmKey) &&
    hints[fastWarmKey]?.listed === true &&
    hints[fastWarmKey]?.warm === true &&
    hints[fastWarmKey]?.audioPriority === 0 &&
    !(explicitPreferred && input.preferred && input.preferred !== fastWarmKey)
  ) {
    const eligible = fallbackEligibleServerKeys(candidates, hints, {});
    const withLegTail = [...eligible, ...legFallback.filter(k => !eligible.includes(k))];
    return {
      selected: fastWarmKey,
      candidates: withLegTail.includes(fastWarmKey) ? withLegTail : [fastWarmKey, ...withLegTail],
      hints,
      urls: {},
    };
  }
  const byseFastPathBlockedByReserve =
    !(explicitPreferred && input.preferred === 'srv_byse') &&
    reserve.some(key =>
      startupAudioPriority(key, hints) < startupAudioPriority('srv_byse', hints) &&
      PROBEABLE_SERVERS.includes(key) &&
      (key !== 'srv_byse' || !!hints[key]?.warm) &&
      serverContentEvidence(key, hints, {}) !== 'absent');
  // Warm do Byse é só manifesto resolvido em cache — a CDN pode estar
  // entregando placeholder/morto atrás dele (log 2027-01-01: Byse
  // warm+listed, health unavailable/placeholder_media, e o fast-path
  // abria nele sem sondar, 8s de watchdog por episódio, com MixDrop/
  // StreamTape warm dublados disponíveis). Com alternativa quente
  // dublada listada, sonda: Byse quente é sondável e o unavailable
  // confirmado rebaixa ele na abertura. Sem alternativa quente, o
  // fast-path segue (sondar só atrasaria quem provavelmente toca).
  // Troca manual explícita pro Byse continua direta.
  const byseFastPathBlockedByWarmAlternative =
    !(explicitPreferred && input.preferred === 'srv_byse') &&
    candidates.some(key =>
      key !== 'srv_byse' &&
      hints[key]?.listed === true &&
      hints[key]?.warm === true &&
      startupAudioPriority(key, hints) === 0 &&
      startupAudioPriority('srv_byse', hints) === 0);
  if (
    candidates[0] === 'srv_byse' &&
    hints.srv_byse?.listed !== false &&
    !byseFastPathBlockedByReserve &&
    !byseFastPathBlockedByWarmAlternative &&
    (hints.srv_byse?.warm === true || candidates.length === 1)
  ) {
    // Candidates da cascata = só elegíveis (confirmado/inconclusivo);
    // reserva não-sondada fica pra expansão sondada do modal.
    const eligible = fallbackEligibleServerKeys(candidates, hints, {});
    const withLegTail = [...eligible, ...legFallback.filter(k => !eligible.includes(k))];
    return {
      selected: 'srv_byse',
      candidates: withLegTail.includes('srv_byse') ? withLegTail : ['srv_byse', ...withLegTail],
      hints,
      urls: {},
    };
  }

  // Cold BYSE resolves directly inside its iframe (12s budget) without spawning a duplicate PoW in health probe.
  // Sonda até 4 chaves em paralelo no mesmo deadline (startupProbeKeys:
  // família Saimo = 1 slot, recentes com slot garantido). A seleção
  // continua sendo orderStartupCandidates sobre todos os candidatos:
  // listado dublado "unknown" vence reserva "available" (PT-BR primeiro);
  // listado "unavailable" confirmado perde pra reserva "available", que é
  // selecionada já na abertura.
  const health: ServerHealthMap = {};
  const urls: Record<string, string> = {};
  const probed = new Set<string>();

  const runProbeRound = async (probeKeys: string[]): Promise<string | undefined> => {
    if (!probeKeys.length) return undefined;
    for (const key of probeKeys) probed.add(key);
    const ctrl = new AbortController();
    const abort = () => ctrl.abort();
    signal.addEventListener('abort', abort, { once: true });
    // Única fonte listada (ex.: Saimo no T7E25/E26): a seleção já é ela
    // mesmo com probe inconclusivo — esperar os 7,5s inteiros pelo probe
    // só atrasava a abertura no celular e o health chegava unknown,
    // fazendo a cascata tratar fonte provada por catálogo como cascata
    // cega. Teto de espera 4s: prova rápida entra, senão abre já.
    const listedKeys = candidates.filter(k => hints[k]?.listed);
    const soleListed = listedKeys.length > 0 && new Set(listedKeys.map(startupServerFamily)).size === 1 && probeKeys.some(k => listedKeys.includes(k));
    // Única listada legendada com reserva de possível dublado sondando:
    // o teto curto de 4s não corta a sondagem da reserva (item 9).
    const soleListedLegWithReserve =
      soleListed &&
      startupAudioPriority(listedKeys[0], hints, health) === 2 &&
      unprobedPossibleDubbedReserveKeys(listedKeys[0], reserve, hints, health)
        .some(key => probeKeys.includes(key));
    const pending = new Set(probeKeys);
    const waiters = new Set<() => void>();
    const notifyWaiters = () => {
      for (const resolve of waiters) resolve();
      waiters.clear();
    };
    let deadlineExpired = false;
    let pendingAtDeadline: string[] = [];
    const timer = setTimeout(() => {
      deadlineExpired = true;
      pendingAtDeadline = [...pending];
      abort();
    }, soleListed && !soleListedLegWithReserve ? 4000 : 7500);
    // settled: depois que a seleção fecha, probe tardio não pode mais mutar
    // health/onHealth (rotulava o servidor em reprodução como indisponível).
    let settled = false;
    const jobs = probeKeys.map(async key => {
      try {
        const r = await fetcher(apiOrigin() + '/api/playback-health?' + params + '&startup=1&servers=' + encodeURIComponent(key), { signal: ctrl.signal });
        const d = await r.json();
        const value = d.servers?.[key];
        if (!settled && !signal.aborted && !ctrl.signal.aborted && r.ok && d.identity === identity && value && ['available', 'unknown', 'unavailable'].includes(value.state) && Number.isFinite(value.checkedAt)) {
          health[key] = value;
          onHealth({ ...health });
          notifyWaiters();
          if (value.state === 'available') return key;
        }
      } catch {}
      finally {
        pending.delete(key);
        notifyWaiters();
      }
      throw Error('Not verified');
    });
    const waitWhile = async (condition: () => boolean) => {
      while (condition() && pending.size > 0 && !ctrl.signal.aborted) {
        await Promise.race([
          Promise.allSettled(jobs),
          new Promise<void>(resolve => {
            waiters.add(resolve);
            ctrl.signal.addEventListener('abort', () => resolve(), { once: true });
          }),
        ]);
      }
    };
    let selected: string | undefined;
    try {
      selected = await Promise.any(jobs);
      // Reserva rápida NÃO aborta primário listado ainda sondando: era o
      // furo em que Watch "available" vencia primário "unknown" só porque
      // o probe do primário foi abortado antes de responder. Espera os
      // primários sondados assentarem (o deadline de 7,5s continua
      // valendo via ctrl) e só então fecha a seleção — primário
      // disponível/inconclusivo fica acima da reserva na ordenação, e
      // primário "unavailable" confirmado entrega pra reserva.
      if (selected && reserve.includes(selected) &&
          !(explicitPreferred && selected === input.preferred)) {
        await waitWhile(() => probeKeys.some(key => primary.includes(key) && pending.has(key)));
      }
      // Vencedor legendado NÃO aborta reserva com possível dublado ainda
      // sondando (item 9): espera ela assentar (deadline continua
      // valendo) ou provar que vence o legendado (available/unknown de
      // áudio dublado/desconhecido). Reserva ausente/legendada libera o
      // legendado; manual explícito legendado não espera (escolha do
      // usuário, M5).
      if (selected &&
          startupAudioPriority(selected, hints, health) === 2 &&
          !(explicitPreferred && selected === input.preferred)) {
        const reserveBeatsLeg = () => reserve.some(key =>
          health[key] && health[key].state !== 'unavailable' &&
          startupAudioPriority(key, hints, health) < 2);
        await waitWhile(() =>
          !reserveBeatsLeg() &&
          unprobedPossibleDubbedReserveKeys(selected, reserve, hints, health)
            .some(key => pending.has(key)));
      }
    } catch {}
    finally {
      settled = true;
      ctrl.abort();
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      // Probe que teve o deadline inteiro e não respondeu é inconclusivo
      // de verdade (unknown "Não confirmado" no seletor/cascata), não
      // não-sondado escondido. Probe abortado cedo porque outro venceu
      // NÃO ganha health inventado: continua fora até ser sondado.
      if (deadlineExpired && !signal.aborted) {
        let published = false;
        for (const key of pendingAtDeadline) {
          if (!health[key]) {
            health[key] = { state: 'unknown', checkedAt: Date.now(), reason: 'probe_timeout' };
            published = true;
          }
        }
        if (published) onHealth({ ...health });
      }
    }
    return selected;
  };

  const computeSelection = (raceSelected: string | undefined) => {
    // Ordena por (áudio PT-BR, saúde): dublado "unknown" fica na frente de
    // legendado "available" e é o selecionado — se falhar, o fallback do
    // modal desce para o próximo da lista ordenada.
    const ordered = orderStartupCandidates(candidates, health, hints);
    // Elegibilidade da cascata = mesma evidência do seletor: confirmado
    // (listed/probe available) ou inconclusivo (probe unknown). Reserva
    // não-sondada NÃO entra nos candidates; só entra sondada (rodadas
    // abaixo / expansão do modal), com prova. Escolha explícita do
    // usuário é a exceção do ativo: entra mesmo sem hint, salvo ausência
    // confirmada. Continuidade não ganha essa exceção.
    const eligibleSet = new Set(fallbackEligibleServerKeys(ordered, hints, health));
    if (
      explicitPreferred && input.preferred && ordered.includes(input.preferred) &&
      serverContentEvidence(input.preferred, hints, health) !== 'absent'
    ) {
      eligibleSet.add(input.preferred);
    }
    const eligible = [
      ...ordered.filter(k => eligibleSet.has(k)),
      // Último recurso legendado (ver legFallback): a seleção abaixo
      // pega o primeiro não-indisponível da ordem por áudio — dublado
      // vivo/inconclusivo sempre antes; legendado só vence quando todo
      // dublado/desconhecido está confirmado indisponível ou já falhou
      // na cascata (nextStartupKey usa a mesma ordem).
      ...legFallback.filter(k => !eligibleSet.has(k) && health[k]?.state !== 'unavailable'),
    ];
    // Troca manual respeitada: preferência explícita vence a ordem da
    // cascata (inclusive rebaixamento do WatchPlay e grupo de áudio —
    // manual legendado é escolha do usuário), salvo ausência confirmada
    // e salvo BYSE frio com alternativa dublada rápida.
    const coldByseWithFastAlternative =
      input.preferred === 'srv_byse' && !hints.srv_byse?.warm &&
      eligible.some(k => k !== 'srv_byse' && hints[k]?.listed &&
        (hints[k]?.audioPriority ?? 1) !== 2);
    // Preferência só vence com prova própria ou sem alternativa provada
    // NO MESMO grupo de áudio ou melhor: preferido inconclusivo NÃO
    // passa na frente de fonte available verificada de áudio igual/
    // melhor (Saimo T7E25), mas legendado available não é oposição a
    // preferido com possível dublado — contá-lo derrubava a escolha
    // manual pra trás de confirmado só-listado (health unknown) e a
    // abertura descia de áudio sem decidir o preferido.
    const preferredProvenOrUnopposed =
      input.preferred &&
      (health[input.preferred]?.state === 'available' ||
        !eligible.some(k => k !== input.preferred && health[k]?.state === 'available' &&
          startupAudioPriority(k, hints, health) <=
            startupAudioPriority(input.preferred as string, hints, health)));
    const confirmedSelected = (
      explicitPreferred && input.preferred && eligibleSet.has(input.preferred) &&
      health[input.preferred]?.state !== 'unavailable' && !coldByseWithFastAlternative &&
      preferredProvenOrUnopposed
        ? input.preferred
        : undefined
    ) || eligible.find(k => health[k]?.state !== 'unavailable') ||
      (raceSelected && eligibleSet.has(raceSelected) ? raceSelected : undefined);
    // Inconclusivo/possível dublado: escolha manual explícita manda na
    // ordem da tentativa interna — preferido inconclusivo tenta antes
    // dos outros inconclusivos (possibleDubbed[0], cauda da cascata e
    // último recurso sem confirmado), nunca um reserva qualquer.
    const preferredFirst = (keys: string[]) =>
      explicitPreferred && input.preferred && keys.includes(input.preferred)
        ? [input.preferred, ...keys.filter(k => k !== input.preferred)]
        : keys;
    const inconclusive = preferredFirst(orderStartupCandidates(
      inconclusiveFallbackServerKeys(candidates, hints, health), health, hints,
    ).filter(k => health[k]?.state !== 'unavailable'));
    if (confirmedSelected) {
      // Confirmado dublado/desconhecido manda na abertura; inconclusivo
      // fica preservado no fim dos candidates como último recurso da
      // cascata (nextStartupKey decide a ordem real: possível dublado
      // antes de legendado confirmado, nunca antes de dublado vivo).
      // Confirmado só legendado: inconclusivo com possível dublado
      // tenta ANTES (interno, nunca seletor) pra não descer de áudio
      // sem decidir a reserva — item 9 preservado.
      const possibleDubbed = inconclusive.filter(
        k => startupAudioPriority(k, hints, health) < 2);
      const withInconclusiveTail = (front: string[]) =>
        [...new Set([...front, ...inconclusive])];
      if (startupAudioPriority(confirmedSelected, hints, health) === 2 && possibleDubbed.length &&
          !(explicitPreferred && confirmedSelected === input.preferred)) {
        return {
          selected: possibleDubbed[0],
          candidates: withInconclusiveTail([...possibleDubbed, ...eligible]),
        };
      }
      return {
        selected: confirmedSelected,
        candidates: withInconclusiveTail(
          explicitPreferred && confirmedSelected === input.preferred
            ? preferredFirst(eligible)
            : eligible),
      };
    }
    // Nenhum confirmado: inconclusivo vira tentativa INTERNA de último
    // recurso (nunca seletor); se tocar, vira ativo=confirmado.
    return { selected: inconclusive[0], candidates: inconclusive };
  };

  // Rodadas de até 4 probes até selecionar, esgotar os sondáveis ou o
  // teto total (M1): sem seleção, a rodada seguinte sonda quem faltou.
  // Com seleção legendada, a rodada seguinte sonda a reserva com
  // possível dublado que ficou fora do orçamento (item 9) antes de o
  // legendado abrir — cada chave ganha uma rodada extra; esgotado o
  // teto total de probes, o legendado abre como último recurso.
  // Manual explícito legendado abre direto (escolha do usuário, M5).
  let roundKeys = startupProbeKeys(primary, reserve, hints);
  let selection = computeSelection(undefined);
  let probeAttempts = 0;
  const legProbeAttempted = new Set<string>();
  while (true) {
    probeAttempts += roundKeys.length;
    const raceSelected = await runProbeRound(roundKeys);
    if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
    selection = computeSelection(raceSelected);
    if (selection.selected) {
      if (explicitPreferred && selection.selected === input.preferred) break;
      const remainingReserve = unprobedPossibleDubbedReserveKeys(
        selection.selected, reserve, hints, health, legProbeAttempted,
      );
      if (!remainingReserve.length) break;
      roundKeys = nextStartupProbeRound(
        remainingReserve, new Set(Object.keys(health)), hints, health,
        MAX_STARTUP_PROBES - probeAttempts,
      );
      if (!roundKeys.length) break;
      for (const key of roundKeys) legProbeAttempted.add(key);
      continue;
    }
    roundKeys = nextStartupProbeRound(
      candidates, probed, hints, health, MAX_STARTUP_PROBES - probeAttempts,
    );
    if (!roundKeys.length) break;
  }

  // Mapeia URLs prontas retornadas por qualquer probe
  for (const [key, value] of Object.entries(health)) {
    if (key === 'srv_byse' && value.iframeUrl) {
      try {
        const url = new URL(value.iframeUrl, 'https://local');
        if (url.origin === 'https://local' && url.pathname === '/api/byse-proxy-iframe') urls[key] = url.pathname + url.search;
      } catch {}
    }
    if (key.startsWith('srv_saimo') && value.iframeUrl) {
      try {
        const url = new URL(value.iframeUrl, 'https://local');
        if (url.origin === 'https://local' && url.pathname === '/api/saimo-proxy-iframe') urls[key] = url.pathname + url.search;
      } catch {}
    }
    if (key === 'srv_anidigital' && value.iframeUrl) {
      try {
        const url = new URL(value.iframeUrl, 'https://local');
        if (url.origin === 'https://local' && url.pathname === '/api/anidigital-proxy-iframe') urls[key] = url.pathname + url.search;
      } catch {}
    }
    if (key === 'srv_meusanimes' && value.iframeUrl) {
      try {
        const url = new URL(value.iframeUrl, 'https://local');
        if (url.origin === 'https://local' && url.pathname === '/api/meusanimes-proxy-iframe') urls[key] = url.pathname + url.search;
      } catch {}
    }
    if ((key === 'srv_vidara' || key === 'srv_lulu') && value.iframeUrl) {
      try {
        const url = new URL(value.iframeUrl, 'https://local');
        if (url.origin === 'https://local' && url.pathname === '/api/streamberry-proxy-iframe') urls[key] = url.pathname + url.search;
      } catch {}
    }
  }


  const rekeyed = rekeySaimoSelection(selection.selected, selection.candidates, urls, health);
  return { selected: rekeyed.selected, candidates: rekeyed.candidates, hints, urls: rekeyed.urls };
}

export function nextStartupKey(keys: string[], attempted: Set<string>, rawHealth: ServerHealthMap, hints?: Record<string, CatalogueHint>, preferred?: string) {
  const health = normalizePlaybackHealth(rawHealth);
  // Mesma evidência do seletor: com hints, só confirmado/inconclusivo
  // entra na cascata — hint AUSENTE (Watch/VIP sem presença registrada)
  // não é passe livre, era o bug: `listed !== false` deixava reserva
  // não-sondada entrar no fallback sem aparecer na lista. Sem hints
  // (chamada legada sem informação), mantém o histórico. Pool vazio é
  // resposta honesta (undefined → expansão sondada/erro), nunca volta
  // pra lista completa cega.
  const confirmedPool = hints ? fallbackEligibleServerKeys(keys, hints, health) : keys;
  // A decisão de pool usa só quem ainda pode ser tentado de verdade:
  // unavailable confirmado e variante Saimo da MESMA mídia já tentada
  // não contam como dublado vivo — contá-los escondia o inconclusivo
  // com possível dublado e a cascata descia direto pro legendado.
  const isUsableUntried = (key: string) =>
    !attempted.has(key) &&
    health[key]?.state !== 'unavailable' &&
    !(key.startsWith('srv_saimo') && health[key]?.mediaKind &&
      [...attempted].some(previous =>
        previous.startsWith('srv_saimo') &&
        health[previous]?.mediaKind === health[key].mediaKind));
  const untriedConfirmed = confirmedPool.filter(isUsableUntried);
  // Inconclusivo só depois dos confirmados — exceto possível dublado
  // antes de confirmado só legendado (não descer de áudio sem decidir).
  // Tentativa interna de último recurso, nunca item de seletor.
  const inconclusivePool = hints ? inconclusiveFallbackServerKeys(keys, hints, health) : [];
  const possibleDubbed = inconclusivePool.filter(
    key => isUsableUntried(key) && startupAudioPriority(key, hints, health) < 2);
  const pool = !hints || untriedConfirmed.some(
      key => startupAudioPriority(key, hints, health) < 2)
    ? confirmedPool
    : untriedConfirmed.length && possibleDubbed.length
      ? [...possibleDubbed, ...confirmedPool]
      : untriedConfirmed.length
        ? confirmedPool
        : inconclusivePool;
  // Escolha manual explícita lidera a cauda inconclusiva: o prepare já
  // ordena candidates assim, mas orderStartupCandidates reordenava por
  // áudio/saúde e outro inconclusivo (Watch dublado no probe) passava
  // na frente do preferido quando o confirmado abridor falhava. Só
  // dentro do pool inconclusivo já liberado — confirmado dublado vivo
  // continua mandando (pool=confirmedPool não contém o preferido
  // inconclusivo), e ausência confirmada nunca entra (fora do pool).
  if (
    preferred && pool !== confirmedPool && pool.includes(preferred) &&
    inconclusivePool.includes(preferred) && isUsableUntried(preferred)
  ) {
    return preferred;
  }
  return orderStartupCandidates(
    pool.filter(isUsableUntried),
    health,
    hints || {},
  )[0];
}

// Start the media budget when its iframe is attached, never during metadata probes.
// Re-renders keep the same deadline; a genuinely new frame gets its own window.
export function createStartupMediaClock() {
  let frame = '',
    started = 0;
  return {
    remaining(identity: string, limit: number, now = Date.now()) {
      if (frame !== identity) {
        frame = identity;
        started = now;
      }
      return Math.max(100, limit - (now - started));
    }
  };
}

/**
 * Prazo para a fonte selecionada começar a reproduzir, contado da conexão do
 * iframe (ver VOD_ARCHITECTURE.md):
 * - BYSE frio, sem ticket preparado e sem alternativa restante: 45s, pois a
 *   seleção da rota (PoW + sondagem) pode legitimamente levar esse tempo.
 * - MixDrop sem alternativa: 18s, o prazo de seleção entre cópias.
 * - StreamTape/MixDrop: o iframe dá 4,5s pro MSE entregar o primeiro
 *   frame e então força o nativo (com graça única de 4,5s no modal);
 *   o orçamento precisa cobrir os dois caminhos. StreamTape sozinho:
 *   20s. Com alternativa ou preparado: 14s — fallback continua rápido,
 *   sem matar o nativo
 *   recém-acionado; o fallback rápido do modal (10,5s sem metadados)
 *   continua valendo com alternativa.
 * - Com alternativa restante ou fonte já preparada (ticket/URL pronta), os
 *   demais voltam a 12s.
 * - Demais provedores: 12s.
 */
/**
 * Orçamento de seleção fria das rotas StreamTape/MixDrop no servidor
 * (selectIdentitySource / md-stream: ondas de medição do pool + refresh
 * de catálogo, teto de 18s antes do 502). O HTML do iframe só existe
 * DEPOIS dessa seleção — metadados antes disso são impossíveis, igual
 * ao BYSE frio. Cliente que corta em 10,5–15s abandona a seleção no
 * meio (o 502 chega com o frame já descartado) e a cascata revisita o
 * mesmo servidor depois. Sem alternativa VERIFICADA, o prazo cobre a
 * seleção inteira + metadados; com alternativa verificada quem corta
 * rápido é o prazo sem-metadados (6s/8s), não este teto.
 */
export const COLD_POOL_SELECT_BUDGET_MS = 18000;
export const isColdPoolSelectKey = (key: string) =>
  key === 'srv_streamtape' || key === 'srv_mixdrop';

export const startupServerFamily = (key: string) => key.startsWith('srv_saimo') ? 'srv_saimo' : key;

/**
 * Única fonte provada/listada contando por FAMÍLIA: srv_saimo_hls e
 * srv_saimo_mp4 são o mesmo catálogo (Hora de Aventura T7E25 lista os
 * dois + legado) — contar variante como "outra listada" desligava o
 * soleProven e o corte sem-metadados caía pra 8s contra seleção fria
 * de ~10,5s, matando a única fonte antes do 1º frame.
 */
export function isSoleProvenFamily(
  selectedKey: string,
  candidates: string[],
  attempted: ReadonlySet<string>,
  health: ServerHealthMap,
  hints: Record<string, CatalogueHint> = {},
): boolean {
  const proven = (k: string) => health[k]?.state === 'available' || (hints[k]?.listed === true && health[k]?.state !== 'unavailable');
  return proven(selectedKey) && !candidates.some(k =>
    k !== selectedKey && startupServerFamily(k) !== startupServerFamily(selectedKey) &&
    !attempted.has(k) && proven(k));
}

export function startupMediaLimit(key: string, hasAlternative: boolean, prepared: boolean, soleProven = false, coldSelect = false) {
  // Seleção fria StreamTape/MixDrop sem ticket preparado: 18s de
  // seleção server-side + margem p/ HTML/metadados/1º frame. Vale
  // também com alternativa unknown por tentar (trocar um desconhecido
  // por outro no meio da seleção não acelera nada) e como única
  // listada restante (era o corte de 15s contra seleção de 18s).
  if (coldSelect && !prepared && isColdPoolSelectKey(key)) {
    return COLD_POOL_SELECT_BUDGET_MS + 3000;
  }
  // Única fonte provada/listada: seleção upstream + TTFB + moov no 4G
  // passa dos 12s genéricos (T7E25/E26: TTFB ~1,7s daqui, seleção no
  // servidor tem deadline próprio de 12s) — matar aos 12s e cair em
  // reserva sem prova terminava em erro com a fonte boa. 20s cobre a
  // seleção inteira + primeiro frame; BYSE/MixDrop solo já têm tetos
  // próprios maiores abaixo.
  if (soleProven && key !== 'srv_byse' && key !== 'srv_mixdrop') return key.startsWith('srv_saimo') ? 28000 : 20000;
  if (key === 'srv_streamtape') return !hasAlternative && !prepared ? 20000 : 14000;
  // WatchPlay é reserva: teto alinhado ao providerTimeout histórico do
  // modal (10s), não os 12s genéricos — inconclusivo sem fonte não
  // segura a tela 12s antes do fallback/erro.
  if (key === 'srv_watchplay') return 10000;
  if (!hasAlternative && !prepared) {
    if (key === 'srv_byse') return 45000;
    if (key === 'srv_mixdrop') return 18000;
  }
  // BYSE frio com alternativa: a resolução (catálogo + PoW + ticket) roda
  // ANTES do HTML do wrapper — metadados são impossíveis até ela fechar.
  // 12s matava a tentativa fria e a cascata voltava pro mesmo BYSE já
  // aquecido pelo cache da primeira (log Near 2026-12-14: 7,5s → MixDrop
  // 502 → BYSE 10,5s → tocou no BYSE). 14,5s = providerTimeout do modal:
  // uma chance justa fria, sem virar os 45s do solo. Quem corta rápido
  // quando há alternativa VERIFICADA é o prazo sem-metadados (6s/8s).
  if (key === 'srv_byse' && !prepared) return 14500;
  return 12000;
}

/**
 * Prazo sem metadados antes do fallback rápido quando há alternativa:
 * cascata cega de 10,5s por servidor (Percy Jackson S3E3: 6 servidores
 * ≈ 60s até o que tocava) é o defeito — probe server-side não prova a
 * conexão do cliente, então quem não entrega metadados rápido perde a
 * vez pra alternativa já verificada. Sem alternativa verificada, mantém
 * 10,5s (não trocar um desconhecido por outro às pressas demais).
 * - atual não verificado + alternativa verificada: 6s
 * - atual verificado + alternativa verificada: 8s
 * - nenhuma verificada mas ≥2 alternativas por tentar (cascata cega,
 *   probes todos unknown): 7,5s — metadados normais chegam bem antes;
 *   esperar 10,5s em cada um de 6 servidores é o que somava ~60s
 * - atual é a ÚNICA verificada e as alternativas são unknown: 10,5s —
 *   abandonar em 7,5s a única fonte provada (Hora de Aventura T7E25,
 *   só Saimo MP4) pra tentar reserva sem prova terminava em
 *   "Indisponível" com a fonte boa nunca retomada
 * - resto (última alternativa): 10,5s (histórico)
 */
export function startupNoMetadataLimit(
  selectedKey: string,
  candidates: string[],
  attempted: ReadonlySet<string>,
  health: ServerHealthMap,
  opts: { coldByse?: boolean; coldSelect?: boolean; soleProven?: boolean; provenRetry?: boolean; hints?: Record<string, CatalogueHint> } = {},
) {
  // Retomada explícita de fonte provada (após outras falharem na mesma
  // abertura): nunca repete o corte rápido de 6s/8s por causa de outro
  // candidato listado/available na fila — concede o teto cheio (18s/20s)
  // para concluir o 1º segmento / chave AES / moov (caso Harry Potter S1E2).
  if (opts.provenRetry && !(selectedKey === 'srv_byse' && opts.coldByse)) {
    return selectedKey === 'srv_mixdrop' ? 18000 : 20000;
  }
  const freshHealth = normalizePlaybackHealth(health);
  const verified = (k: string) => freshHealth[k]?.state === 'available';
  // Alternativa verificada é outra FAMÍLIA: variante Saimo available
  // (mesmo catálogo/seleção) não é alternativa — contá-la cortava a
  // única fonte em 8s antes do soleProven abaixo (T7E25/E26, health
  // da variante provado e seleção fria de ~11s).
  const alternativeVerified = candidates.some(
    k => k !== selectedKey && startupServerFamily(k) !== startupServerFamily(selectedKey) && !attempted.has(k) && verified(k),
  );
  if (alternativeVerified) return verified(selectedKey) ? 8000 : 6000;
  // Irmã da mesma família verificada e atual não: variante ruim não
  // segura os 20s do soleProven — corta em 6s e cai na irmã provada
  // (revisão Carbon 2026-12-29: MP4 provado, HLS/legado na frente).
  const siblingVerified = !verified(selectedKey) && candidates.some(
    k => k !== selectedKey && startupServerFamily(k) === startupServerFamily(selectedKey) && !attempted.has(k) && verified(k),
  );
  if (siblingVerified) return 6000;
  // Única provada/listada restante (incl. retomada provada, log Harry
  // Potter 2026-12-25): o teto de mídia dela é 20s (startupMediaLimit),
  // mas o sem-metadados cortava em 10,5s — resume em t=1845 + MSE→nativo
  // não entrega metadados nesse prazo numa rede lenta, e a cascata ia
  // passear nas reservas inconclusivas. Sem alternativa provada, quem
  // julga é o teto de mídia: sem-metadados acompanha (MixDrop solo 18s,
  // BYSE frio mantém o orçamento frio abaixo).
  if (opts.soleProven && !(selectedKey === 'srv_byse' && opts.coldByse)) {
    return selectedKey === 'srv_mixdrop' ? 18000 : selectedKey.startsWith('srv_saimo') ? 28000 : 20000;
  }
  // Atual warm (mídia verificada recente nos hints) com outra listada
  // por tentar: sem metadados em 8s perde a vez — warm não é seleção
  // fria, esperar 10,5s/19s só segurava a capa com alternativa provada
  // no catálogo esperando.
  if (
    opts.hints?.[selectedKey]?.warm === true &&
    freshHealth[selectedKey]?.state !== 'unavailable' &&
    candidates.some(k =>
      k !== selectedKey && !attempted.has(k) &&
      opts.hints?.[k]?.listed === true &&
      startupServerFamily(k) !== startupServerFamily(selectedKey) &&
      freshHealth[k]?.state !== 'unavailable')
  ) return 8000;
  // StreamTape/MixDrop frios (sem ticket do health): o iframe é a
  // própria seleção server-side (teto 18s) — sem metadados até ela
  // fechar ou devolver o 502 exhausted, que dispara o fallback na
  // hora pelo postMessage. Cortar em 10,5s (listado com outra listada)
  // ou 15s (única listada restante) matava a seleção antes da resposta
  // e o 502 chegava num frame já descartado. 19s = seleção + 1s de
  // metadados; alternativa verificada continua cortando em 6s/8s.
  if (opts.coldSelect && isColdPoolSelectKey(selectedKey) &&
      opts.hints?.[selectedKey]?.warm !== true) {
    return COLD_POOL_SELECT_BUDGET_MS + 1000;
  }
  // BYSE frio sem alternativa verificada: sem metadados até a resolução
  // server-side fechar (PoW/ticket) — 7,5s/10,5s abandonava a tentativa
  // que estava aquecendo o cache e a cascata voltava pra ele depois.
  // Prazo = orçamento de mídia frio (14,5s); com alternativa verificada
  // o corte rápido acima continua valendo.
  if (selectedKey === 'srv_byse' && opts.coldByse) return 14500;
  const untriedAlternatives = candidates.filter(
    k => k !== selectedKey && !attempted.has(k) && freshHealth[k]?.state !== 'unavailable',
  ).length;
  // Única fonte verificada não perde a vez pra alternativa sem prova:
  // o corte de 7,5s é pra cascata cega (ninguém verificado), não pra
  // abandonar quem o probe provou em favor de unknown.
  if (verified(selectedKey)) {
    // Verificada e única família listada: 15s (seleção fria ~11s no
    // T7E25/E26); com outra família listada, mantém 10,5s.
    const otherListed = candidates.some(
      k => k !== selectedKey && startupServerFamily(k) !== startupServerFamily(selectedKey) && !attempted.has(k) && opts.hints?.[k]?.listed && freshHealth[k]?.state !== 'unavailable',
    );
    return opts.hints?.[selectedKey]?.listed && !otherListed ? 15000 : 10500;
  }
  // Listado no catálogo é prova de existência mesmo quando o probe não
  // confirmou a tempo no aparelho (health unknown): abandonar em 7,5s
  // a única fonte listada pra tentar reserva sem prova era o defeito
  // residual do T7E26 no celular. Única listada ganha 15s sem
  // metadados; listada com outra listada por tentar mantém 10,5s.
  if (opts.hints?.[selectedKey]?.listed) {
    const otherListed = candidates.some(
      k => k !== selectedKey && startupServerFamily(k) !== startupServerFamily(selectedKey) && !attempted.has(k) && opts.hints?.[k]?.listed && freshHealth[k]?.state !== 'unavailable',
    );
    return otherListed ? 10500 : 15000;
  }
  // VIP Player (/api/myembed-stream) executa extração upstream + manifesto HLS
  // ao vivo antes de emitir loadedmetadata: 7,5s matava stream funcional sob
  // carga. Com alternativa já verificada, o corte rápido de 6s/8s acima segue.
  if (selectedKey === 'srv_vip') return 12000;
  return untriedAlternatives >= 2 ? 7500 : 10500;
}

/**
 * Fonte provada (health available) já tentada que merece UMA retomada
 * antes do erro final: falha de watchdog/sem-metadados no aparelho é
 * transitória (rede/seleção lenta), e a cascata esgotar nas reservas
 * unknown não apaga a prova de que esta fonte existe e responde.
 * Retorna undefined quando nenhuma provada foi tentada ou a retomada
 * já foi gasta — erro final só depois disso.
 */
export function provenSourceRetryKey(
  candidates: string[],
  attempted: ReadonlySet<string>,
  rawHealth: ServerHealthMap,
  alreadyRetried: ReadonlySet<string>,
  hints?: Record<string, CatalogueHint>,
  exhaustedDefinitive?: ReadonlySet<string>,
): string | undefined {
  // UMA retomada TOTAL por identity, não uma por servidor: com 4
  // listados falhando a frio, o conjunto por-chave revisitava cada um
  // em sequência (2ª cascata inteira, ~45s a mais de spinner — log
  // 2026-12-18: byse/saimo/mixdrop/streamtape e depois byse/saimo de
  // novo). A retomada é pra fonte única provada (T7E25); com várias, a
  // melhor da ordem da cascata ganha a única chance.
  if (alreadyRetried.size > 0) return undefined;
  // Sem normalizar por expiração: available da abertura continua sendo
  // prova de existência pra UMA retomada, mesmo que a cascata pelas
  // reservas tenha passado do TTL de ordenação (75s). Listado quente no
  // catálogo também é prova (frio não: fileId sem mídia resolvida); probe que não confirmou a tempo no
  // aparelho (unknown) não apaga o episódio do catálogo do provedor.
  // Fora da retomada: quem o probe confirmou indisponível e quem o
  // iframe declarou exhausted DEFINITIVO (cópias distintas esgotadas
  // sem transitório) — retomar esse ciclo só repete a seleção morta e
  // rouba a única retomada de outra fonte provada.
  // Única família listada (T7E25: só Saimo MP4, warm=false e health
  // unknown porque o probe da abertura corta em 4s contra seleção de
  // ~9,5s): listado frio não é prova de mídia, mas é a ÚNICA fonte do
  // catálogo — sem retomada, um erro transitório do stream no aparelho
  // terminava em "Indisponível" sem segunda seleção. Com outra família
  // listada/available, mantém a exigência de prova (available/warm).
  const soleListedFamily = (k: string) => hints?.[k]?.listed === true &&
    !candidates.some(other => other !== k &&
      startupServerFamily(other) !== startupServerFamily(k) &&
      ((hints?.[other]?.listed === true && rawHealth[other]?.state !== 'unavailable' && !exhaustedDefinitive?.has(other)) || rawHealth[other]?.state === 'available'));
  return candidates.find(k =>
    attempted.has(k) && !alreadyRetried.has(k) &&
    rawHealth[k]?.state !== 'unavailable' &&
    !exhaustedDefinitive?.has(k) &&
    (rawHealth[k]?.state === 'available' ||
      (hints?.[k]?.listed === true && hints[k].warm === true) ||
      soleListedFamily(k)));
}

/**
 * Causa comum: 4+ servidores distintos falharam nesta abertura (log
 * Harry Potter 2026-12-25: StreamTape/MixDrop/VIP sem metadados, BYSE
 * 502 — e a cascata ainda passeou Vidara/Lulu/Saimo/Watch por ~60s,
 * todos falhando, antes de retomar a provada). Com esse placar, a
 * suspeita é rede/aparelho/VPS, não cada fonte: reserva inconclusiva
 * (sem prova de mídia) não ganha a vez antes da retomada provada, e
 * cada tentativa a menos é carga a menos na mesma VPS. Alternativa
 * provada ainda não tentada (available fresco ou listado quente)
 * continua na frente — pular só vale pra cauda sem prova.
 */
export function shouldSkipInconclusiveTailToProvenRetry(
  candidates: string[],
  attempted: ReadonlySet<string>,
  rawHealth: ServerHealthMap,
  provenKey: string | undefined,
  hints?: Record<string, CatalogueHint>,
): boolean {
  if (!provenKey || attempted.size < 4) return false;
  const freshHealth = normalizePlaybackHealth(rawHealth);
  return !candidates.some(k =>
    k !== provenKey && !attempted.has(k) &&
    (freshHealth[k]?.state === 'available' ||
      (hints?.[k]?.listed === true && freshHealth[k]?.state !== 'unavailable')));
}

export type PlaybackStartedStatus = {
  incomingTime: number;
  lastKnownTime: number;
  isPaused?: boolean;
  duration?: number;
  readyState?: number;
};

/**
 * O status prova que a reprodução começou?
 *
 * O critério antigo exigia avanço de 0<diff<1,5s entre status consecutivos e
 * readyState>=2. Isso nunca é satisfeito por player que reporta status a cada
 * ~2s, por reprodução em 2x (diff=2/s) ou logo após um resume longo — e o
 * watchdog derrubava um player que já estava tocando.
 *
 * Aceita como iniciado:
 * - avanço do relógio para a frente sem sinal de pausa (qualquer diff
 *   positivo; seek também prova que há mídia carregada e respondendo), ou
 * - sinal explícito de "tocando" (isPaused===false) com duração conhecida e
 *   posição > 0,1s, mesmo com readyState baixo/ausente.
 *
 * Status pausado, sem duração e sem avanço continua não contando. Quem chama
 * deve aplicar antes os guards de transição/epoch que descartam status stale
 * do iframe anterior.
 */
export function isPlaybackStartedStatus(status: PlaybackStartedStatus) {
  const { incomingTime, lastKnownTime, isPaused, duration, readyState } = status;
  if (!Number.isFinite(incomingTime) || incomingTime <= 0) return false;
  if (isPaused === true) return false;
  if (incomingTime > lastKnownTime) return true;
  return isPaused === false &&
    typeof duration === 'number' && duration > 0 &&
    incomingTime > 0.1 &&
    (readyState === undefined || readyState >= 1);
}

export type LiveFailureClearEvidence = {
  /** Um fragmento foi efetivamente bufferizado (FRAG_BUFFERED ou equivalente). */
  fragBuffered: boolean;
  /** Tempo de parede, em ms, desde o primeiro sinal de reprodução estável. */
  stablePlaybackMs: number;
  /** Quanto o currentTime avançou, em segundos, nesse período. */
  currentTimeAdvancedSec: number;
  paused: boolean;
  muted: boolean;
};

/**
 * Já dá para esquecer os servidores que falharam neste canal (live)?
 *
 * Manifesto carregado/loadedmetadata NÃO basta: servidor que entrega o
 * manifesto mas falha nos segmentos (ou tem áudio AC-3 não decodificável)
 * apagava o histórico de falhas e o player alternava entre servidores
 * mortos para sempre, sem nunca atingir "todos falharam".
 *
 * Só limpa após reprodução estável comprovada: fragmento bufferizado,
 * currentTime avançando por pelo menos ~10s de parede e 5s de mídia. A
 * janela também cobre a guarda de AC-3 (que decide por volta de 1,5s): se o
 * áudio for o problema, a troca acontece antes de as falhas serem esquecidas.
 * Com o player mudo a guarda de AC-3 não roda, então não limpa — ao
 * desmutar, a troca por áudio ainda precisa do histórico para não ciclar.
 */
export function shouldClearLiveServerFailures(evidence: LiveFailureClearEvidence) {
  return evidence.fragBuffered &&
    !evidence.paused &&
    !evidence.muted &&
    evidence.stablePlaybackMs >= 10000 &&
    evidence.currentTimeAdvancedSec >= 5;
}

export function shouldReloadMixdropFrame(activeUrl: string | null | undefined, started: boolean) {
  if (!activeUrl || started) return false;
  try {
    const u = new URL(activeUrl, 'https://local');
    if (u.pathname === '/api/md-stream' && /^[1-9]\d*$/.test(u.searchParams.get('id') || '')) return false;
  } catch {}
  return true;
}
