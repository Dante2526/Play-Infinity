/**
 * Captura de voz ONE-SHOT compartilhada (busca por voz da home/TV e comandos
 * do player ao vivo).
 *
 * Dois motores, mesmo contrato — devolve as hipóteses (alternatives) do STT:
 *  1. Web Speech nativa (SpeechRecognition), com maxAlternatives > 1;
 *  2. WebAudio + POST /api/voice-stt (PCM16 16kHz), o mesmo padrão do motor
 *     contínuo do player (usePlayerVoiceAssistant): getUserMedia com
 *     constraints seguras p/ mobile, AudioWorklet `/voice-capture-worklet.js`
 *     (fallback ScriptProcessor), VAD adaptativo com pre-roll e envio da
 *     frase ao detectar silêncio.
 *
 * Estratégia: no mobile (Android/iOS/Samsung) o WebAudio vem primeiro —
 * SpeechRecognition disputa AudioFocus com o <video> no Android; no desktop
 * a Web Speech vem primeiro e erros de rede/serviço caem para o WebAudio.
 * Onde a Web Speech não existe, o WebAudio é o único caminho (antes a busca
 * por voz simplesmente sumia nesses aparelhos).
 *
 * NOTA DE INTEGRAÇÃO: o motor contínuo do player (usePlayerVoiceAssistant)
 * mantém a própria cópia de downsample/VAD; quando aquela frente puder ser
 * tocada, ela pode importar `downsampleTo16kPcm` daqui e apagar a duplicata.
 */
import { syncMicrophonePermission } from '../services/voicePermissionService';
import { getVoiceIdToken } from '../services/voiceAuthToken';
import { getApiBaseUrl } from './apiBaseUrl';

export type VoiceCaptureErrorCode =
  | 'not-allowed'
  | 'no-speech'
  | 'network'
  | 'unsupported'
  | 'aborted'
  | 'unknown';

export class VoiceCaptureError extends Error {
  code: VoiceCaptureErrorCode;
  constructor(code: VoiceCaptureErrorCode, message?: string) {
    super(message || code);
    this.name = 'VoiceCaptureError';
    this.code = code;
  }
}

export interface VoiceCaptureOptions {
  lang?: string;
  maxAlternatives?: number;
  /** Tempo máximo esperando a pessoa começar a falar. */
  timeoutMs?: number;
  onInterim?: (text: string) => void;
  /** Força o motor WebAudio/STT (ex.: dentro do player ao vivo no mobile). */
  preferWebAudio?: boolean;
  /**
   * Permite cair para a Web Speech nativa se o STT falhar por rede mesmo
   * no mobile. Só para one-shot SEM vídeo tocando (busca da home/global):
   * dentro do player a disputa de AudioFocus continua proibida.
   */
  allowNativeFallback?: boolean;
  /**
   * Web Speech nativa PRIMEIRO mesmo no mobile (busca one-shot sem player
   * aberto): é o caminho rápido do PC (streaming, sem worklet/PCM/POST).
   * Se a nativa falhar por rede/indisponível, cai para o WebAudio/STT.
   * Dentro do player/Live continua proibido (disputa de AudioFocus).
   */
  preferNative?: boolean;
}

export interface VoiceCaptureHandle {
  promise: Promise<string[]>;
  /** Encerra a escuta: aproveita a fala já capturada ou cancela. */
  stop: () => void;
}

// ─────────────────────────────────────────────────────────────────────────────
// Funções puras (testáveis sem navegador)
// ─────────────────────────────────────────────────────────────────────────────

/** Downsample Float32 → PCM16 16kHz (mesmo algoritmo do motor do player). */
export function downsampleTo16kPcm(input: Float32Array, inputRate: number): Int16Array {
  const targetRate = 16000;
  if (!input || input.length === 0) return new Int16Array(0);
  if (inputRate <= targetRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = inputRate / targetRate;
  const newLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(newLen);
  let offsetResult = 0;
  let offsetBuffer = 0;
  while (offsetResult < newLen) {
    const nextOffsetBuffer = Math.min(input.length, Math.round((offsetResult + 1) * ratio));
    let accum = 0;
    let count = 0;
    for (let i = offsetBuffer; i < nextOffsetBuffer; i++) {
      accum += input[i];
      count++;
    }
    const sample = count > 0 ? accum / count : input[Math.min(offsetBuffer, input.length - 1)] || 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[offsetResult] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    offsetResult++;
    offsetBuffer = nextOffsetBuffer;
  }
  return out;
}

/** Base da API de STT: no app Capacitor (capacitor:/file:) não há same-origin. */
export function voiceSttApiBase(protocol: string): string {
  // Fonte única getApiBaseUrl (nativo/capacitor:/file: → produção);
  // o parâmetro cobre ambientes sem window (testes) com o mesmo mapa.
  return getApiBaseUrl() || (protocol === 'capacitor:' || protocol === 'file:' ? 'https://play-infinity.stream' : '');
}

export const VOICE_STT_TIMEOUT_MS = 15_000;

/**
 * Executa a requisição STT (token + fetch) com prazo duro: aborta o
 * fetch e rejeita mesmo se o token/fetch pendurar para sempre. Sem
 * isso, inFlight/sending nunca liberavam e a escuta travava de vez.
 * O servidor aborta o upstream em 5s; 15s cobre rede móvel lenta.
 */
export async function runVoiceSttRequest<T>(
  factory: (signal: AbortSignal | undefined) => Promise<T>,
  timeoutMs: number = VOICE_STT_TIMEOUT_MS,
): Promise<T> {
  // TV/WebView antiga pode não ter AbortController: o prazo continua
  // valendo pela corrida, só sem cancelar o fetch por baixo.
  const controller: { signal?: AbortSignal; abort: () => void } =
    typeof AbortController !== 'undefined'
      ? new AbortController()
      : { signal: undefined, abort: () => {} };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const work = Promise.resolve().then(() => factory(controller.signal));
  work.catch(() => {}); // rejeição tardia pós-timeout não é unhandled
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error('STT timeout'), { name: 'VoiceSttTimeoutError' }));
        }, Math.max(1, timeoutMs));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface VoiceSttPostOptions {
  apiBase: string;
  lang: string;
  body: Uint8Array;
  fetchFn?: typeof fetch;
  getToken?: () => Promise<string>;
  attempts?: number;
  /** Prazo por tentativa (token+fetch). Padrão VOICE_STT_TIMEOUT_MS. */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * POST /api/voice-stt com retry em falha transitória (conexão derrubada,
 * 502/503/504). Provado em produção em 2026-12-28: a VPS saturada fechava
 * ~1/4 das conexões sem resposta e a tentativa única virava o toast
 * "Erro de conexão ao processar voz" mesmo com microfone e chave ok.
 * Transcrição é idempotente: reenviar o mesmo PCM é seguro. 401/429 e
 * timeout duro NÃO repetem (cooldown/prazo já são a resposta certa).
 */
export async function postVoiceSttWithRetry(opts: VoiceSttPostOptions): Promise<Response> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const fetchFn = opts.fetchFn ?? fetch;
  const getToken = opts.getToken ?? getVoiceIdToken;
  let lastError: any = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await runVoiceSttRequest(async (signal) => {
        const idToken = await getToken();
        if (!idToken) {
          const err: any = new Error('STT sem autenticação');
          err.sttNoRetry = true;
          err.sttCooldown = true;
          throw err;
        }
        return fetchFn(`${opts.apiBase}/api/voice-stt?lang=${encodeURIComponent(opts.lang)}&rate=16000`, {
          method: 'POST',
          headers: { 'Content-Type': 'audio/l16; rate=16000', Authorization: `Bearer ${idToken}` },
          body: opts.body,
          signal
        });
      }, opts.timeoutMs ?? VOICE_STT_TIMEOUT_MS);
      if ((response.status === 502 || response.status === 503 || response.status === 504) && attempt < attempts) {
        await sleep(attempt === 1 ? 400 : 900);
        continue;
      }
      return response;
    } catch (err: any) {
      lastError = err;
      if (err?.sttNoRetry || err?.name === 'VoiceSttTimeoutError' || attempt >= attempts) throw err;
      await sleep(attempt === 1 ? 400 : 900);
    }
  }
  throw lastError || new Error('STT fetch error');
}


/**
 * Fonte do AudioWorklet inline (Blob): addModule('/voice-capture-worklet.js')
 * custava uma ida à VPS a CADA captura (no-cache/must-revalidate; medido
 * 0,71–0,97s em 2026-12-28 com a VPS saturada) com o microfone já aberto
 * esperando. Blob elimina a rede; o arquivo público segue como fallback
 * se a CSP/WebView recusar blob:, e o ScriptProcessor é o último recurso.
 * Manter em sincronia com public/voice-capture-worklet.js.
 */
export const VOICE_WORKLET_SOURCE = `
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = Number(options?.processorOptions?.bufferSize) || 4096;
    this.targetSize = Math.max(256, Math.min(8192, requested));
    this.buffer = new Float32Array(this.targetSize);
    this.offset = 0;
    this.active = true;
    this.port.onmessage = (event) => {
      if (event?.data?.type === 'stop') this.active = false;
    };
  }
  process(inputs) {
    if (!this.active) return false;
    const input = inputs?.[0]?.[0];
    if (!input || input.length === 0) return true;
    let readOffset = 0;
    while (readOffset < input.length) {
      const remaining = this.targetSize - this.offset;
      const toCopy = Math.min(remaining, input.length - readOffset);
      this.buffer.set(input.subarray(readOffset, readOffset + toCopy), this.offset);
      this.offset += toCopy;
      readOffset += toCopy;
      if (this.offset >= this.targetSize) {
        const chunk = this.buffer;
        this.port.postMessage(chunk, [chunk.buffer]);
        this.buffer = new Float32Array(this.targetSize);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('voice-capture-processor', VoiceCaptureProcessor);
`;

/** Cria o AudioWorkletNode de captura sem rede (Blob) ou via arquivo público. */
export async function createVoiceWorkletNode(
  ctx: AudioContext,
  bufferSize: number,
  onFrame: (frame: Float32Array) => void
): Promise<any | null> {
  const WorkletCtor = (window as any).AudioWorkletNode;
  if (!WorkletCtor || !(ctx as any).audioWorklet?.addModule) return null;
  const build = () => {
    const node = new WorkletCtor(ctx, 'voice-capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { bufferSize }
    });
    node.port.onmessage = (ev: MessageEvent) => {
      if (ev.data instanceof Float32Array) onFrame(ev.data);
    };
    return node;
  };
  try {
    const blobUrl = URL.createObjectURL(new Blob([VOICE_WORKLET_SOURCE], { type: 'application/javascript' }));
    try {
      await (ctx as any).audioWorklet.addModule(blobUrl);
    } finally {
      try { URL.revokeObjectURL(blobUrl); } catch {}
    }
    return build();
  } catch {
    try {
      await (ctx as any).audioWorklet.addModule('/voice-capture-worklet.js');
      return build();
    } catch {
      return null;
    }
  }
}

const SEARCH_PREFIX_REGEX =
  /^(?:infinity[,!]?\s+)?(?:ei[,!]?\s+)?(?:buscar|busca|pesquisar|pesquisa|procurar|procura|quero assistir|quero ver|assistir|coloca|colocar|bota|botar|abre|abrir|mostra|mostrar)(?:\s+(?:por|o|a|os|as|no|na|nos|nas|um|uma|filme|serie|série|canal))*\s+/i;

/**
 * Limpa a frase falada para virar termo de busca: tira verbos de comando
 * ("buscar por Avatar" → "Avatar", "coloca no SporTV" → "SporTV") sem
 * mutilar títulos que começam com essas palavras quando não há resto
 * ("Busca Implacável" continua "Busca Implacável" — só remove se sobrar
 * texto e o verbo vier seguido de preposição/artigo ou for imperativo claro).
 */
export function cleanVoiceSearchQuery(raw: string): string {
  const text = (raw || '').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').trim();
  if (!text) return '';
  const stripped = text.replace(SEARCH_PREFIX_REGEX, '').trim();
  // "busca implacável": o regex consumiria "busca " — só aceita a limpeza se
  // houve preposição/artigo consumido ou o verbo é inequívoco de comando.
  if (stripped && stripped !== text) {
    const consumed = text.slice(0, text.length - stripped.length).toLowerCase();
    if (/\b(por|no|na|nos|nas|o|a|os|as|um|uma|filme|serie|série|canal)\b/.test(consumed) ||
        /^(buscar|pesquisar|procurar|assistir|coloca|colocar|bota|botar|abre|abrir|mostra|mostrar|quero|infinity|ei)\b/.test(consumed)) {
      return stripped;
    }
  }
  return text;
}

/** Escolhe a melhor hipótese para busca: primeira que limpa para algo útil. */
export function pickVoiceSearchQuery(alternatives: string[]): string {
  for (const alt of alternatives || []) {
    const cleaned = cleanVoiceSearchQuery(alt || '');
    if (cleaned) return cleaned;
  }
  return '';
}

// ─────────────────────────────────────────────────────────────────────────────
// Detecção de suporte
// ─────────────────────────────────────────────────────────────────────────────

export function hasWebSpeech(): boolean {
  if (typeof window === 'undefined') return false;
  return !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

export function hasWebAudioStt(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
  return !!AudioCtx && !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function';
}

export function isVoiceCaptureSupported(): boolean {
  return hasWebSpeech() || hasWebAudioStt();
}

function isMobileAudioFocusSensitive(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /SamsungBrowser|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
}

// ─────────────────────────────────────────────────────────────────────────────
// Motor 1: Web Speech nativa
// ─────────────────────────────────────────────────────────────────────────────

function startWebSpeechCapture(
  opts: Required<Pick<VoiceCaptureOptions, 'lang' | 'maxAlternatives' | 'timeoutMs'>> & VoiceCaptureOptions,
  registerStop: (stop: () => void) => void
): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    const SpeechClass = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechClass) {
      reject(new VoiceCaptureError('unsupported'));
      return;
    }
    let settled = false;
    let finalAlternatives: string[] = [];
    let failure: VoiceCaptureError | null = null;
    const recognition = new SpeechClass();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = opts.lang;
    recognition.maxAlternatives = Math.max(1, opts.maxAlternatives);

    const timer = setTimeout(() => {
      if (!settled && finalAlternatives.length === 0) {
        failure = new VoiceCaptureError('no-speech');
        try { recognition.abort(); } catch {}
      }
    }, opts.timeoutMs);

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (finalAlternatives.length > 0) resolve(finalAlternatives);
      else reject(failure || new VoiceCaptureError('no-speech'));
    };

    recognition.onresult = (event: any) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) {
          const alts: string[] = [];
          for (let j = 0; j < result.length; j++) {
            const t = (result[j]?.transcript || '').trim();
            if (t && !alts.includes(t)) alts.push(t);
          }
          if (alts.length > 0) finalAlternatives = alts;
        } else {
          interim += result[0]?.transcript || '';
        }
      }
      if (interim && opts.onInterim) opts.onInterim(interim.trim());
      if (finalAlternatives.length > 0) {
        try { recognition.stop(); } catch {}
        finish();
      }
    };
    recognition.onerror = (event: any) => {
      const err = event?.error || 'unknown';
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        if (err === 'not-allowed') syncMicrophonePermission('denied');
        failure = new VoiceCaptureError('not-allowed', err);
      } else if (err === 'no-speech') {
        failure = new VoiceCaptureError('no-speech', err);
      } else if (err === 'network' || err === 'audio-capture') {
        failure = new VoiceCaptureError('network', err);
      } else if (err === 'aborted') {
        failure = failure || new VoiceCaptureError('aborted', err);
      } else {
        failure = new VoiceCaptureError('unknown', err);
      }
    };
    recognition.onend = finish;

    registerStop(() => {
      failure = failure || new VoiceCaptureError('aborted');
      try { recognition.abort(); } catch {}
      finish();
    });

    try {
      recognition.start();
    } catch (err: any) {
      clearTimeout(timer);
      reject(new VoiceCaptureError('unknown', err?.message || 'start failed'));
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Motor 2: WebAudio + /api/voice-stt (one-shot com VAD)
// ─────────────────────────────────────────────────────────────────────────────

function startWebAudioCapture(
  opts: Required<Pick<VoiceCaptureOptions, 'lang' | 'maxAlternatives' | 'timeoutMs'>> & VoiceCaptureOptions,
  registerStop: (stop: () => void) => void
): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    let settled = false;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let processor: any = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    // Estado do VAD (mesmos limiares calibrados do motor contínuo do player)
    const preRoll: Int16Array[] = [];
    const rmsHistory: number[] = [];
    let utteranceChunks: Int16Array[] = [];
    let speechMs = 0;
    let silenceMs = 0;
    let utteranceMs = 0;
    let noiseFloor = 0.0025;
    let sending = false;

    let captureReleased = false;
    const releaseCapture = () => {
      // Solta o microfone assim que a frase fecha: antes ele ficava aberto
      // durante todo o POST/retry do STT (indicador do Android aceso por
      // segundos e AudioFocus preso à toa enquanto só se espera rede).
      if (captureReleased) return;
      captureReleased = true;
      try { if (processor?.port) processor.port.postMessage({ type: 'stop' }); } catch {}
      try { processor?.disconnect?.(); } catch {}
      try { source?.disconnect?.(); } catch {}
      try { stream?.getTracks().forEach((t) => t.stop()); } catch {}
      try { if (ctx && ctx.state !== 'closed') void ctx.close(); } catch {}
    };
    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      releaseCapture();
    };
    const settleResolve = (alts: string[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(alts);
    };
    const settleReject = (err: VoiceCaptureError) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const sendUtterance = (chunks: Int16Array[]) => {
      if (settled || sending) return;
      let total = 0;
      for (const c of chunks) total += c.length;
      if (total < 2400) {
        settleReject(new VoiceCaptureError('no-speech'));
        return;
      }
      sending = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      releaseCapture();
      const merged = new Int16Array(total);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.length;
      }
      const apiBase = voiceSttApiBase(window.location?.protocol || '');
      // /api/voice-stt exige Firebase ID token (mesmo padrão do player).
      // Prazo duro: token/fetch pendurado libera `sending` e a escuta.
      postVoiceSttWithRetry({
          apiBase,
          lang: opts.lang,
          // One-shot: tentativa pendurada não pode segurar 15s x3 antes do
          // fallback nativo. 11s > timeout do servidor (8s no upstream):
          // com 8s dos dois lados o timer local disparava antes do 502
          // chegar e o retry de 5xx nunca rodava (timeout não retenta).
          timeoutMs: 11000,
          body: new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
        })
        .then((r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          // Corpo também com prazo: json pendurado segurava o `sending`.
          return runVoiceSttRequest(() => r.json());
        })
        .then((data: any) => {
          const alts = Array.isArray(data?.alternatives)
            ? data.alternatives.filter((a: any) => typeof a === 'string' && a.trim()).map((a: string) => a.trim())
            : [];
          if (alts.length > 0) settleResolve(alts.slice(0, Math.max(1, opts.maxAlternatives)));
          else settleReject(new VoiceCaptureError('no-speech'));
        })
        .catch(() => settleReject(new VoiceCaptureError('network')))
        .finally(() => { sending = false; });
    };

    const flushIfSpeech = (): boolean => {
      if (speechMs >= 140 && utteranceChunks.length > 0) {
        const toSend = utteranceChunks;
        utteranceChunks = [];
        sendUtterance(toSend);
        return true;
      }
      return false;
    };

    registerStop(() => {
      if (!flushIfSpeech()) settleReject(new VoiceCaptureError('aborted'));
    });

    timeoutTimer = setTimeout(() => {
      if (!flushIfSpeech()) settleReject(new VoiceCaptureError('no-speech'));
    }, opts.timeoutMs);

    const processAudioFrame = (input: Float32Array | null | undefined) => {
      if (settled || sending || !input || input.length === 0 || !ctx) return;
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
      const rms = Math.sqrt(sumSq / input.length);
      const activeRate = ctx.sampleRate || 48000;
      const frameMs = Math.max(16, (input.length / activeRate) * 1000);
      const pcm16 = downsampleTo16kPcm(input, activeRate);

      rmsHistory.push(rms);
      if (rmsHistory.length > 40) rmsHistory.shift();
      if (rmsHistory.length >= 10) {
        const sorted = [...rmsHistory].sort((a, b) => a - b);
        const ambient = sorted[Math.floor(sorted.length * 0.2)];
        noiseFloor = Math.max(0.0018, Math.min(0.018, noiseFloor * 0.92 + ambient * 0.08));
      }
      const threshold = Math.max(0.0055, Math.min(0.036, noiseFloor * 2.1));
      const isSpeech = rms > threshold;
      const maxPreRollChunks = Math.max(4, Math.round(420 / frameMs));

      if (isSpeech) {
        if (utteranceChunks.length === 0) {
          for (const p of preRoll) utteranceChunks.push(p);
          preRoll.length = 0;
        }
        utteranceChunks.push(pcm16);
        speechMs += frameMs;
        utteranceMs += frameMs;
        silenceMs = 0;
        if (utteranceMs >= 4500) flushIfSpeech();
      } else if (utteranceChunks.length > 0) {
        utteranceChunks.push(pcm16);
        utteranceMs += frameMs;
        silenceMs += frameMs;
        // 340ms de silêncio fecha a frase (alinhado ao motor do player:
        // 360ms; busca/comando é curto e cada 100ms aqui é delay puro)
        if (silenceMs >= 340) flushIfSpeech();
      } else {
        noiseFloor = Math.max(0.0018, Math.min(0.012, noiseFloor * 0.94 + rms * 0.06));
        preRoll.push(pcm16);
        if (preRoll.length > maxPreRollChunks) preRoll.shift();
      }
    };

    // Token em paralelo com a fala: o 1º getVoiceIdToken carrega o chunk
    // do Firebase (ida à VPS); sem prefetch isso entrava serial no envio.
    void getVoiceIdToken().catch(() => {});

    (async () => {
      const AudioCtx = (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx || !navigator.mediaDevices?.getUserMedia) {
        settleReject(new VoiceCaptureError('unsupported'));
        return;
      }
      try {
        ctx = (() => {
          try { return new AudioCtx({ latencyHint: 'playback' }); }
          catch { return new AudioCtx(); }
        })();
        if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
      } catch {
        ctx = null;
      }

      try {
        const mobileSafe = isMobileAudioFocusSensitive();
        try {
          // AEC/NS/AGC desligados no mobile: ligados forçam MODE_IN_COMMUNICATION
          // no Android e abafam o áudio do vídeo (mesma lição do motor do player).
          stream = await navigator.mediaDevices.getUserMedia({
            audio: mobileSafe
              ? ({
                  echoCancellation: false,
                  noiseSuppression: false,
                  autoGainControl: false,
                  googEchoCancellation: false,
                  googNoiseSuppression: false,
                  googAutoGainControl: false,
                  googHighpassFilter: false,
                  channelCount: 1
                } as any)
              : { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
          });
        } catch (err: any) {
          if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') throw err;
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      } catch (err: any) {
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
          syncMicrophonePermission('denied');
          settleReject(new VoiceCaptureError('not-allowed'));
        } else {
          settleReject(new VoiceCaptureError('unknown', err?.message));
        }
        return;
      }
      if (settled) {
        // Cancelou aguardando permissão: stream e ctx nasceram depois do
        // cleanup do settle — fechar os dois, senão o ctx vaza aberto.
        try { stream.getTracks().forEach((t) => t.stop()); } catch {}
        try { if (ctx && ctx.state !== 'closed') void ctx.close(); } catch {}
        return;
      }
      if (!ctx) {
        settleReject(new VoiceCaptureError('unsupported'));
        return;
      }

      try {
        const sampleRate = ctx.sampleRate || 48000;
        const bufferSize = sampleRate <= 24000 ? 1024 : 4096;
        source = ctx.createMediaStreamSource(stream);
        const muteGain = ctx.createGain();
        muteGain.gain.value = 1e-9; // silêncio sem congelar o grafo (propagatesSilence)

        processor = await createVoiceWorkletNode(ctx, bufferSize, processAudioFrame);
        if (settled) {
          // Cancelou durante a criação do worklet: releaseCapture já rodou
          // antes de processor existir — encerrar o nó/porta aqui, senão
          // AudioWorkletNode/MessagePort vazam (mesmo padrão do player).
          try { if (processor?.port) processor.port.postMessage({ type: 'stop' }); } catch {}
          try { if (processor?.port) processor.port.onmessage = null; } catch {}
          try { processor?.port?.close?.(); } catch {}
          try { processor?.disconnect?.(); } catch {}
          return;
        }
        if (!processor) {
          const legacy = ctx.createScriptProcessor(bufferSize, 1, 1);
          legacy.onaudioprocess = (e: AudioProcessingEvent) => {
            processAudioFrame(e.inputBuffer.getChannelData(0));
          };
          processor = legacy;
        }
        source.connect(processor);
        processor.connect(muteGain);
        muteGain.connect(ctx.destination);
      } catch (err: any) {
        settleReject(new VoiceCaptureError('unknown', err?.message));
      }
    })();
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Entrada pública: escolhe o motor e faz fallback
// ─────────────────────────────────────────────────────────────────────────────

export function startVoiceCapture(options: VoiceCaptureOptions = {}): VoiceCaptureHandle {
  const opts = {
    lang: options.lang || 'pt-BR',
    maxAlternatives: options.maxAlternatives ?? 5,
    timeoutMs: options.timeoutMs ?? 10000,
    onInterim: options.onInterim,
    preferWebAudio: options.preferWebAudio,
    allowNativeFallback: options.allowNativeFallback,
    preferNative: options.preferNative
  };

  let currentStop: (() => void) | null = null;
  let stopped = false;
  const registerStop = (stop: () => void) => {
    currentStop = stop;
    if (stopped) stop();
  };

  const webSpeech = hasWebSpeech();
  const webAudio = hasWebAudioStt();
  // Sem Web Speech (ou preferWebAudio explícito) o WebAudio vem primeiro
  // mesmo com preferNative: preferNative só desliga a preferência mobile
  // pelo WebAudio, nunca força um motor que não existe no aparelho.
  const useWebAudioFirst =
    webAudio &&
    (!webSpeech || opts.preferWebAudio ||
      (!opts.preferNative && isMobileAudioFocusSensitive()));

  const promise = (async (): Promise<string[]> => {
    if (!webSpeech && !webAudio) throw new VoiceCaptureError('unsupported');
    if (useWebAudioFirst) {
      try {
        return await startWebAudioCapture(opts, registerStop);
      } catch (err) {
        // STT fora do ar: tenta a Web Speech antes de desistir. No mobile
        // só quando quem chamou liberou (busca sem vídeo tocando); dentro
        // do player a disputa de AudioFocus segue proibida. Permissão
        // negada não se resolve trocando de motor.
        if (
          webSpeech &&
          (opts.allowNativeFallback || !isMobileAudioFocusSensitive()) &&
          err instanceof VoiceCaptureError &&
          err.code === 'network'
        ) {
          return startWebSpeechCapture(opts, registerStop);
        }
        throw err;
      }
    }
    try {
      return await startWebSpeechCapture(opts, registerStop);
    } catch (err) {
      if (
        webAudio &&
        err instanceof VoiceCaptureError &&
        (err.code === 'network' || err.code === 'unsupported')
      ) {
        return startWebAudioCapture(opts, registerStop);
      }
      throw err;
    }
  })();

  return {
    promise,
    stop: () => {
      stopped = true;
      currentStop?.();
    }
  };
}
