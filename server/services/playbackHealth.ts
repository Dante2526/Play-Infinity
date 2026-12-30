import { hlsManifestDurationSeconds, hlsVariantUrl, isPlaceholderDuration, isPlaceholderMp4Size } from './placeholderMedia';
export type PlaybackHealthState = 'available' | 'unavailable' | 'unknown';
export type PlaybackHealthAudio = 'dub' | 'leg' | 'unknown';
export interface PlaybackHealthResult {
  mediaKind?: 'hls' | 'mp4';
  /** Áudio da fonte quando o probe sabe (dub = dublado PT-BR); ausente = não sabe. */
  audio?: PlaybackHealthAudio;
  state: PlaybackHealthState;
  checkedAt: number;
  reason: string;
}

/**
 * Falha de lookup/resolver → saúde. Só 404/410 é prova de ausência
 * (unavailable); timeout/rede (status null), 400, 403, 429 e 5xx (502 do
 * lookup incluso) são transitórios: unknown, nunca unavailable — senão um
 * soluço do upstream esconde o servidor do seletor como se não tivesse o
 * conteúdo. Lookup 200 com available=false é tratado na rota (definitivo,
 * salvo contradição com hint de catálogo).
 */
export function lookupFailureHealth(status: number | null | undefined): Omit<PlaybackHealthResult, 'checkedAt'> {
  if (status === 404 || status === 410) return { state: 'unavailable', reason: 'not_found' };
  return { state: 'unknown', reason: status ? 'upstream_' + status : 'network' };
}

/** Orçamento de probe por provedor (B3): lookup frio legítimo de
 * Vidara/Lulu leva 9-13s e MixDrop/StreamTape resolvem catálogo em até
 * ~9s — teto único de 7s transformava isso em unknown cacheado. */
export function playbackHealthBudgetMs(serverKey: string): number {
  switch (serverKey) {
    case 'srv_vidara':
    case 'srv_lulu':
      return 14000;
    case 'srv_mixdrop':
    case 'srv_streamtape':
      return 12000;
    case 'srv_vip':
    case 'srv_watchplay':
      return 10000;
    case 'srv_saimo':
    case 'srv_saimo_hls':
    case 'srv_saimo_mp4':
      // Seleção do Saimo tem deadline próprio de 12s (HLS 4s + MP4 8s
      // com reserva): orçamento de 7s cortava a sonda no meio e virava
      // unknown/timeout mesmo com a mídia a caminho (2026-12-29).
      return 14000;
    default:
      return 7000;
  }
}

/** Timeout/busy não cacheia (B3): unknown transitório não pode segurar
 * a próxima abertura por 15s; re-sonda imediata é o comportamento certo. */
export function shouldCachePlaybackHealth(result: Omit<PlaybackHealthResult, 'checkedAt'>): boolean {
  return result.reason !== 'timeout' && result.reason !== 'busy';
}

/**
 * Classifica um rótulo de áudio (lang VIP / MyPlayerAudio do Watch).
 * Tag sem prova é estado falso: "português" genérico, "pt" sozinho e
 * pt-PT NÃO provam dublagem PT-BR — viram unknown (prioridade entre
 * dublado e legendado, sem tag), nunca dub. Dub só com prova explícita
 * (dublado/dub/nacional/pt-br/português brasileiro); "PT-BR legendado"
 * é legenda PT-BR sobre áudio original = leg, e dual "dublado/legendado"
 * tem dublado disponível = dub.
 */
export function classifyAudioLabel(label: unknown): PlaybackHealthAudio {
  const value = String(label || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!value) return 'unknown';
  const dubbed = /dublad|\bdub\b/.test(value);
  const ptBr = /pt[-_ ]?br|portugues brasileiro|portugues \(brasil\)|\bbrasileiro\b|\bbrazil/.test(value);
  const portugal = /pt[-_ ]?pt|portugal|portugues europeu/.test(value);
  const leg = /legendad|\bleg\b|\bsub\b|original|ingles|english|\ben\b|espanhol|spanish|\bes\b/.test(value);
  if (dubbed && leg) return 'dub';
  if (leg) return 'leg';
  if (dubbed || /\bnacional\b/.test(value)) return portugal && !ptBr ? 'unknown' : 'dub';
  if (ptBr) return 'dub';
  return 'unknown';
}

/** Classifica o lang de uma opção VIP (A1): dub só com prova PT-BR. */
export function classifyVipLang(lang: unknown): PlaybackHealthAudio {
  return classifyAudioLabel(lang);
}

export interface PlayerflixOptionLike {
  embed?: unknown;
  lang?: unknown;
  label?: unknown;
}

/**
 * Opções do Ajax playerflix/myembed prontas pra lista e pro bestPlayer.
 * Contrato (mesmo do /api/myembed-stream): opção sem embed válido ou
 * blacklisted nunca entra — item clicável com url undefined é servidor
 * fantasma. Ordenação: idioma primeiro (dublado provado > desconhecido >
 * legendado, regra mandatória PT-BR), "sem popups" (watchplay) só
 * desempata dentro do mesmo idioma — legendado limpo nunca vence
 * dublado de outro servidor.
 */
export function selectPlayerflixOptions<T extends PlayerflixOptionLike>(
  options: readonly T[] | null | undefined,
  isBlocked: (url: string) => boolean = () => false,
): Array<T & { embed: string }> {
  const audioRank = (opt: PlayerflixOptionLike) => {
    const audio = classifyVipLang(opt.lang);
    return audio === 'dub' ? 0 : audio === 'unknown' ? 1 : 2;
  };
  return (options || [])
    .filter((opt): opt is T & { embed: string } =>
      typeof opt?.embed === 'string' && opt.embed.trim().length > 0 && !isBlocked(opt.embed))
    .sort((a, b) => {
      const byAudio = audioRank(a) - audioRank(b);
      if (byAudio !== 0) return byAudio;
      const aClean = a.embed.includes('watchplay') ? 0 : 1;
      const bClean = b.embed.includes('watchplay') ? 0 : 1;
      return aClean - bClean;
    });
}

/** Áudio provado no HTML do Watch (MyPlayerAudio); sem marcador = unknown. */
export function watchAudioFromHtml(html: string): PlaybackHealthAudio {
  const match = String(html || '').match(/MyPlayerAudio\s*=\s*["']([^"']+)["']/i);
  if (!match) return 'unknown';
  // Mesmo critério do VIP: "Português"/pt-PT genérico não vira tag
  // Dublado PT-BR sem prova.
  return classifyAudioLabel(match[1]);
}

/** Áudio provado no HTML do VIP (marcador emitido pela rota myembed). */
export function vipAudioFromHtml(html: string): PlaybackHealthAudio {
  const match = String(html || '').match(/var\s+vipAudio\s*=\s*["'](dub|leg|unknown)["']/i);
  return (match?.[1]?.toLowerCase() as PlaybackHealthAudio) || 'unknown';
}

/** HTML do Watch é legendado/inglês provado (MyPlayerAudio). Pura. */
export function isWatchLegendadoHtml(html: string): boolean {
  return watchAudioFromHtml(html) === 'leg';
}

/**
 * Escolha da tela de opções do Watch (A1, pura): dublado primeiro;
 * sem dublado, primeira opção sem marca de legendado/inglês; se TODAS
 * são legendado/inglês explícito, null — indisponível pra cascata
 * dublada em vez de descer silencioso pra legendado.
 */
export function selectWatchPlayerChoice(
  options: Array<{ href: string; text: string }>,
): string | null {
  // Dublado provado primeiro; português genérico/pt-PT é só preferência
  // de escolha (sem tag de dublado), nunca vence dublado explícito que
  // venha depois na lista.
  const dubbed = options.find(o => classifyAudioLabel(o.text) === 'dub');
  if (dubbed) return dubbed.href;
  const portuguese = options.find(o =>
    /portugu|pt[-_ ]?pt|\bpt\b/i.test(o.text) && classifyAudioLabel(o.text) !== 'leg');
  if (portuguese) return portuguese.href;
  const unmarked = options.find(o => !/legendado|ingl[eê]s|english|original|\bleg\b|\bsub\b/i.test(o.text));
  return unmarked ? unmarked.href : null;
}

/** Bounded per-worker cache and admission control; concurrent viewers share probes. */
export function createPlaybackHealthCache(options: { timeoutMs?: number; concurrency?: number; maxEntries?: number } = {}) {
  const cache = new Map<string, { result: PlaybackHealthResult; expires: number }>();
  const inflight = new Map<string, Promise<PlaybackHealthResult>>();
  let active = 0;
  return async (key: string, probe: (signal: AbortSignal) => Promise<Omit<PlaybackHealthResult, 'checkedAt'>>, timeoutOverrideMs?: number) => {
    const timeoutMs = timeoutOverrideMs && timeoutOverrideMs > 0 ? timeoutOverrideMs : (options.timeoutMs ?? 7000);
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) return cached.result;
    if (inflight.has(key)) return inflight.get(key)!;
    // Do not create a backlog of scraping tasks when the VPS is busy.
    if (active >= (options.concurrency ?? 6)) {
      return { state: 'unknown' as const, checkedAt: Date.now(), reason: 'busy' };
    }
    active++;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let released = false;
    let pending: Promise<PlaybackHealthResult>;
    const release = () => {
      if (released) return;
      released = true;
      if (graceTimer) clearTimeout(graceTimer);
      active--;
      if (inflight.get(key) === pending) inflight.delete(key);
    };
    const work = Promise.resolve().then(() => probe(controller.signal))
      .catch(() => ({ state: 'unknown' as const, reason: 'network' }));
    // Slot de admissão só volta quando o probe real termina (ou o teto do
    // órfão vence): liberar no timeout com probe ainda rodando furava o
    // teto de concorrência sob carga, igual ao pool de fontes.
    void work.then(release, release);
    const deadline = new Promise<Omit<PlaybackHealthResult, 'checkedAt'>>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        // Timeout não cacheia nem segura o inflight: próxima abertura
        // re-sonda já (o slot de admissão segue preso até o probe
        // órfão terminar ou a graça vencer, via release).
        if (inflight.get(key) === pending) inflight.delete(key);
        resolve({ state: 'unknown', reason: 'timeout' });
        if (!released) {
          graceTimer = setTimeout(release, timeoutMs);
          if (typeof (graceTimer as any)?.unref === 'function') (graceTimer as any).unref();
        }
      }, timeoutMs);
    });
    pending = Promise.race([work, deadline]).then(result => {
      const value = { ...result, checkedAt: Date.now() };
      if (shouldCachePlaybackHealth(result)) {
        if (cache.size >= (options.maxEntries ?? 2000)) cache.delete(cache.keys().next().value!);
        cache.set(key, { result: value, expires: Date.now() + (result.state === 'available' ? 60000 : 15000) });
      }
      return value;
    }).finally(() => {
      clearTimeout(timer);
      controller.abort();
    });
    inflight.set(key, pending);
    return pending;
  };
}

/** Read a tiny prefix, then cancel, even when an origin ignores Range. */
export async function readHealthPrefix(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const piece = value.subarray(0, limit - size);
      chunks.push(piece); size += piece.length;
    }
  } finally { await reader.cancel().catch(() => {}); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

export async function probeHealthMedia(url: string, signal: AbortSignal, fetchImpl = fetch): Promise<Omit<PlaybackHealthResult, 'checkedAt'>> {
  const response = await fetchImpl(url, { signal, headers: { Range: 'bytes=0-1023' } });
  const prefix = await readHealthPrefix(response, 1024);
  if (response.status === 404 || response.status === 410) return { state: 'unavailable', reason: 'not_found' };
  if (!response.ok) return { state: 'unknown', reason: 'upstream_' + response.status };
  const text = new TextDecoder().decode(prefix).trimStart();
  const type = response.headers.get('content-type') || '';
  // HTTP 200 can also be a login/error page: it is not evidence of media.
  // Placeholder anti-cópia ~60s também é ftyp, mas tem poucos MB.
  const isMp4 = prefix.length >= 12 && new TextDecoder().decode(prefix.subarray(4, 8)) === 'ftyp';
  // Placeholder MP4 provado pelo tamanho é cópia morta (unavailable),
  // não unknown: unknown + hint warm deixava o servidor no seletor
  // (MixDrop/StreamTape/Saimo, irmão do Byse HLS).
  if (isMp4 && isPlaceholderMp4Size(response.headers, response.status)) return { state: 'unavailable', reason: 'placeholder_media' };
  const mp4 = isMp4;
  // Masters HLS do FirePlayer (Saimo) têm linhas EXT-X-MEDIA gigantes (URIs
  // assinadas) — nos 1024 bytes do prefixo pode não aparecer nem #EXTINF nem
  // #EXT-X-STREAM-INF. Qualquer tag #EXT-X-* após #EXTM3U é playlist HLS
  // legítima; página de login não começa com #EXTM3U.
  const hls = text.startsWith('#EXTM3U') && /#EXT(?:INF|-X-[A-Z-]+):/.test(text);
  if (hls) {
    // Placeholder anti-cópia HLS (~60s) também começa com #EXTM3U: sem
    // duração, o health marcava media_verified e o ticket preparado
    // entregava a tela azul sem passar pelo pool. Lê o manifesto
    // inteiro (teto 512KB); master segue a variante só same-origin
    // (Byse reescrito) — variante externa não é buscada (anti-SSRF) e
    // sem prova de duração o veredito antigo fica (fail-open).
    try {
      const manifestResponse = await fetchImpl(url, { signal });
      if (manifestResponse.ok) {
        let manifest = new TextDecoder().decode(await readHealthPrefix(manifestResponse, 512 * 1024));
        let duration = hlsManifestDurationSeconds(manifest);
        if (duration === null) {
          const variant = hlsVariantUrl(manifest, url);
          if (variant && new URL(variant).origin === new URL(url).origin) {
            const variantResponse = await fetchImpl(variant, { signal });
            if (variantResponse.ok) {
              manifest = new TextDecoder().decode(await readHealthPrefix(variantResponse, 512 * 1024));
              duration = hlsManifestDurationSeconds(manifest);
            } else await variantResponse.body?.cancel().catch(() => {});
          }
        }
        if (isPlaceholderDuration(duration)) return { state: 'unavailable', reason: 'placeholder_media' };
      } else await manifestResponse.body?.cancel().catch(() => {});
    } catch { /* sem prova de duração: fail-open */ }
  }
  const transportStream = prefix.length >= 189 && prefix[0] === 0x47 && prefix[188] === 0x47;
  if (mp4 || hls || (type.includes('video/mp2t') && transportStream)) {
    // Stream que caiu pra legendado sinaliza no header (Saimo dub morto):
    // o probe não rotula cópia leg como dub.
    const audioSignal = response.headers.get('x-playinfinity-saimo-audio');
    return { state: 'available', reason: 'media_verified', ...(mp4 ? { mediaKind: 'mp4' as const } : hls ? { mediaKind: 'hls' as const } : {}), ...(audioSignal === 'leg' ? { audio: 'leg' as const } : {}) };
  }
  return { state: 'unknown', reason: 'unverified_body' };
}
