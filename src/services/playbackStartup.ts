import { getApiBaseUrl } from '../utils/apiBaseUrl';
import type { ServerHealthMap } from './playbackHealth';

export type StartupInput = {
  id: string;
  type: 'movie' | 'tv';
  season: number;
  episode: number;
  name?: string;
  keys: string[];
  preferred?: string;
  userPreferred?: boolean;
  nixId?: string;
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
  const isUserTarget = (k: string) => Boolean(userPreferred && preferred && k === preferred);
  const listed = keys.filter(k => hints[k]?.listed || isUserTarget(k));
  // Sem nenhum listado, todos são candidatos primários (comportamento
  // histórico, sem reserva). Com listado, os não-listados presentes em
  // keys entram depois como reserva, na ordem original de keys: são os
  // servidores sem hint de catálogo (VidMoly/Vidara/Lulu/AnimesDigital/
  // WatchPlay/VIP/Nixplay), que passam a ser sondados já na abertura em
  // vez de só aparecerem após o ciclo de falha/watchdog. Reserva nunca
  // passa na frente de listado na ordem inicial.
  const primary = listed.length ? listed : keys;
  const reserve = listed.length ? keys.filter(k => !listed.includes(k)) : [];
  const effectiveAudioPriority = (k: string) =>
    isUserTarget(k) && !hints[k]?.listed ? 0 : (hints[k]?.audioPriority ?? 1);
  const hasDubbed = [...primary, ...reserve].some(k => effectiveAudioPriority(k) === 0);
  const usablePrimary = hasDubbed
    ? primary.filter(k => effectiveAudioPriority(k) !== 2)
    : primary;
  const usableReserve = hasDubbed
    ? reserve.filter(k => effectiveAudioPriority(k) !== 2)
    : reserve;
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
      return k === preferred ? 1 : 2;
    };
    const score = (k: string) => effectiveAudioPriority(k) * 100 + providerWeight(k);
    return score(a) - score(b);
  });
  return {
    primary: orderedPrimary,
    reserve: usableReserve,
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
  health: ServerHealthMap,
  hints: Record<string, CatalogueHint> = {},
) {
  const healthRank = (k: string) =>
    health[k]?.state === 'available' ? 0 : health[k]?.state === 'unavailable' ? 2 : 1;
  return [...candidates].sort((a, b) => {
    const unavailableA = health[a]?.state === 'unavailable' ? 1 : 0;
    const unavailableB = health[b]?.state === 'unavailable' ? 1 : 0;
    if (unavailableA !== unavailableB) return unavailableA - unavailableB;
    const audioA = hints[a]?.audioPriority ?? 1;
    const audioB = hints[b]?.audioPriority ?? 1;
    if (audioA !== audioB) return audioA - audioB;
    return healthRank(a) - healthRank(b);
  });
}

const apiOrigin = getApiBaseUrl;

export async function preparePlaybackStartup(
  input: StartupInput,
  signal: AbortSignal,
  onHealth: (value: ServerHealthMap) => void,
  fetcher: typeof fetch = fetch
) {
  const identity = `${input.type}:${input.id}:${input.type === 'tv' ? `${input.season}:${input.episode}` : ''}`;
  const params = new URLSearchParams({
    id: input.id,
    type: input.type,
    s: String(input.season),
    e: String(input.episode),
    name: input.name || '',
    nixId: input.nixId || '',
    refresh: input.refresh ? '1' : '0',
    ...(input.userPreferred && input.preferred ? { preferred: input.preferred } : {})
  });

  let hints: Record<string, CatalogueHint> = {};
  const meta = new AbortController();
  const stop = () => meta.abort();
  signal.addEventListener('abort', stop, { once: true });
  const mt = setTimeout(stop, 5000);

  try {
    const r = await fetcher(apiOrigin() + '/api/playback-candidates?' + params, { signal: meta.signal });
    const d = await r.json();
    if (r.ok && d.identity === identity) hints = d.servers || {};
  } catch {}
  finally {
    clearTimeout(mt);
    signal.removeEventListener('abort', stop);
  }

  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');

  const { primary, reserve, ordered: candidates } =
    computeStartupOrder(input.keys, hints, input.preferred, !!input.userPreferred);

  // Fast-Path: se BYSE já está quente (warm=true) ou é o único candidato, inicia direto nele sem sondar outros
  if (
    candidates[0] === 'srv_byse' &&
    (hints.srv_byse?.warm === true || candidates.length === 1)
  ) {
    return { selected: 'srv_byse', candidates, hints, urls: {} };
  }

  // Cold BYSE resolves directly inside its iframe (12s budget) without spawning a duplicate PoW in health probe.
  // Sonda até 4 chaves em paralelo no mesmo deadline: os 2 primeiros
  // primários sondáveis (como antes) + até 2 reservas sondáveis. Sem
  // reserva, o conjunto sondado é idêntico ao comportamento anterior.
  // A seleção continua sendo orderStartupCandidates sobre todos os
  // candidatos: listado dublado "unknown" vence reserva "available"
  // (PT-BR primeiro); listado "unavailable" confirmado perde pra reserva
  // "available", que é selecionada já na abertura.
  const isProbeable = (k: string) =>
    ['srv_byse', 'srv_streamtape', 'srv_mixdrop', 'srv_watchplay', 'srv_vip', 'srv_nixplay', 'srv_saimo', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_anidigital', 'srv_vidmoly', 'srv_vidara', 'srv_lulu'].includes(k) &&
    (k !== 'srv_byse' || hints[k]?.warm);
  const probeKeys = [
    ...primary.filter(isProbeable).slice(0, 2),
    ...reserve.filter(isProbeable).slice(0, 2),
  ].slice(0, 4);

  const health: ServerHealthMap = {};
  const urls: Record<string, string> = {};
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 7500);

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
        if (value.state === 'available') return key;
      }
    } catch {}
    throw Error('Not verified');
  });

  let selected: string | undefined;
  try {
    selected = await Promise.any(jobs);
  } catch {}
  finally {
    // Aborta o probe perdedor em vez de deixá-lo completar e atualizar
    // estado depois da escolha.
    settled = true;
    ctrl.abort();
  }

  if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
  clearTimeout(timer);
  signal.removeEventListener('abort', abort);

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
    if (key === 'srv_vidmoly' && value.iframeUrl) {
      try {
        const url = new URL(value.iframeUrl, 'https://local');
        if (url.origin === 'https://local' && url.pathname === '/api/filmeflix-proxy-iframe') urls[key] = url.pathname + url.search;
      } catch {}
    }
    if ((key === 'srv_vidara' || key === 'srv_lulu') && value.iframeUrl) {
      try {
        const url = new URL(value.iframeUrl, 'https://local');
        if (url.origin === 'https://local' && url.pathname === '/api/streamberry-proxy-iframe') urls[key] = url.pathname + url.search;
      } catch {}
    }
  }

  // Ordena por (áudio PT-BR, saúde): dublado "unknown" fica na frente de
  // legendado "available" e é o selecionado — se falhar, o fallback do
  // modal desce para o próximo da lista ordenada.
  const ordered = orderStartupCandidates(candidates, health, hints);

  const finalSelected = ordered.find(k => health[k]?.state !== 'unavailable') || selected;

  return { selected: finalSelected, candidates: ordered, hints, urls };
}

export function nextStartupKey(keys: string[], attempted: Set<string>, health: ServerHealthMap, hints?: Record<string, CatalogueHint>) {
  const eligible = hints
    ? keys.filter(key => hints[key]?.listed !== false)
    : keys;
  const pool = eligible.length ? eligible : keys;
  return orderStartupCandidates(
    pool.filter(key => !attempted.has(key) && health[key]?.state !== 'unavailable' &&
      !(key.startsWith('srv_saimo') && health[key]?.mediaKind && [...attempted].some(previous =>
        previous.startsWith('srv_saimo') && health[previous]?.mediaKind === health[key].mediaKind))),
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
 * - StreamTape/MixDrop sem alternativa: 18s, o prazo de seleção entre cópias
 *   dos catálogos.
 * - Com alternativa restante ou fonte já preparada (ticket/URL pronta), o
 *   teto volta a 12s: não faz sentido segurar o spinner pelo prazo cheio de
 *   seleção quando outro servidor pode abrir antes — o fallback rápido do
 *   modal (10,5s sem metadados) continua valendo nesses casos.
 * - Demais provedores: 12s.
 */
export function startupMediaLimit(key: string, hasAlternative: boolean, prepared: boolean) {
  if (!hasAlternative && !prepared) {
    if (key === 'srv_byse') return 45000;
    if (key === 'srv_streamtape' || key === 'srv_mixdrop') return 18000;
  }
  return 12000;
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
