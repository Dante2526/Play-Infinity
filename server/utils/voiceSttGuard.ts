import express, { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Blindagem do POST /api/voice-stt (comando de voz):
 * - autenticação obrigatória (Firebase ID token, mesmo padrão de
 *   /api/start-trial e /api/create-subscription);
 * - rate-limit por usuário (fallback IP) em janela deslizante simples;
 * - chave do provedor STT via env GOOGLE_SPEECH_API_KEY (prioridade);
 *   sem env, usa a chave fallback histórica do Chromium (decisão do
 *   dono: manter como estava — ele não tem conta própria no provedor);
 *   503 limpo só se nem env nem fallback existirem;
 * - teto de tamanho do áudio (413) antes de qualquer chamada upstream.
 *
 * A verificação do token é injetada pela rota (verifyFirebaseUserToken)
 * para manter este módulo testável sem Firebase.
 */

// PCM 16-bit mono a 16 kHz = 32.000 B/s. O cliente envia utterances de
// até ~2,8 s (~90 KB); 384 KiB ≈ 12 s é o teto absoluto histórico.
export const VOICE_STT_MAX_BYTES = 384 * 1024;
export const VOICE_STT_MIN_BYTES = 1600;
// Duração máxima aceita na taxa declarada (rate): acima disso é abuso,
// não comando de voz.
export const VOICE_STT_MAX_DURATION_SEC = 6;
export const VOICE_STT_RATE_WINDOW_MS = 60_000;
export const VOICE_STT_RATE_MAX_PER_WINDOW = 60;

// Chave fallback histórica da API de voz do Chromium, restaurada por
// decisão do dono (2026-12-12: "deixa que tá" — sem conta própria no
// provedor, a voz mobile depende dela). A env GOOGLE_SPEECH_API_KEY,
// quando configurada na VPS, tem prioridade e substitui este valor
// sem precisar de deploy.
const DEFAULT_CHROMIUM_STT_KEY = ["AIzaSyBOti4mM-6x9W", "DnZIjIeyEU21OpBXqWBgw"].join("");

export interface VoiceSttGuardDeps {
  verifyToken: (token: string) => Promise<{ uid: string } | null>;
  getApiKey?: () => string;
  rateWindowMs?: number;
  rateMaxPerWindow?: number;
  now?: () => number;
}

export interface VoiceSttRequest extends Request {
  voiceSttUid?: string;
  voiceSttApiKey?: string;
}

function extractBearerToken(req: Request): string {
  const authHeader = req.header("authorization") || req.header("Authorization") || "";
  return authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
}

/**
 * Rate-limiter em memória por chave (uid, fallback IP). Janela fixa por
 * chave com poda preguiçosa; suficiente para um processo único na VPS e
 * sem depender de estado compartilhado entre workers para o teto básico.
 */
export function createVoiceSttRateLimiter(opts: {
  windowMs?: number;
  maxPerWindow?: number;
  now?: () => number;
} = {}): RequestHandler {
  const windowMs = opts.windowMs ?? VOICE_STT_RATE_WINDOW_MS;
  const maxPerWindow = opts.maxPerWindow ?? VOICE_STT_RATE_MAX_PER_WINDOW;
  const now = opts.now ?? Date.now;
  const buckets = new Map<string, { count: number; resetAt: number }>();

  return (req: VoiceSttRequest, res: Response, next: NextFunction) => {
    const key = req.voiceSttUid ? `user:${req.voiceSttUid}` : `ip:${req.ip || "unknown"}`;
    const t = now();
    let bucket = buckets.get(key);
    if (!bucket || t >= bucket.resetAt) {
      bucket = { count: 0, resetAt: t + windowMs };
      // Teto rígido: poda só de expirados não segura muitos uids
      // frescos dentro da mesma janela.
      if (buckets.has(key)) buckets.delete(key);
      while (buckets.size >= 5000) {
        buckets.delete(buckets.keys().next().value!);
      }
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > maxPerWindow) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - t) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        success: false,
        alternatives: [],
        error: "Muitas requisições de voz. Aguarde um momento.",
      });
    }
    return next();
  };
}

/**
 * Cadeia de middlewares do /api/voice-stt, nesta ordem:
 * auth (401) → rate-limit por usuário/IP (429) → sem chave (503) →
 * parse do corpo com teto de tamanho (413).
 * Auth e rate-limit rodam ANTES do parse do áudio para não gastar banda/
 * memória com requisição não autenticada ou abusiva.
 */
export function createVoiceSttGuard(deps: VoiceSttGuardDeps): RequestHandler[] {
  const getApiKey =
    deps.getApiKey ??
    (() => (process.env.GOOGLE_SPEECH_API_KEY || "").trim() || DEFAULT_CHROMIUM_STT_KEY);

  const requireAuth: RequestHandler = async (req: VoiceSttRequest, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "no-store");
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ success: false, alternatives: [], error: "Token ausente" });
    }
    let decoded: { uid: string } | null = null;
    try {
      decoded = await deps.verifyToken(token);
    } catch {
      decoded = null;
    }
    if (!decoded?.uid) {
      return res.status(401).json({ success: false, alternatives: [], error: "Token inválido ou expirado" });
    }
    req.voiceSttUid = decoded.uid;
    return next();
  };

  const rateLimiter = createVoiceSttRateLimiter({
    windowMs: deps.rateWindowMs,
    maxPerWindow: deps.rateMaxPerWindow,
    now: deps.now,
  });

  const requireApiKey: RequestHandler = (req: VoiceSttRequest, res, next) => {
    const key = getApiKey();
    if (!key) {
      return res.status(503).json({
        success: false,
        alternatives: [],
        error: "Reconhecimento de voz indisponível no servidor.",
      });
    }
    req.voiceSttApiKey = key;
    return next();
  };

  const parseAudio = express.raw({
    type: ["audio/l16", "application/octet-stream", "audio/*"],
    limit: VOICE_STT_MAX_BYTES,
  });
  const parseAudioWithLimit: RequestHandler = (req, res, next) => {
    parseAudio(req, res, (err: any) => {
      if (err) {
        const status = err?.type === "entity.too.large" || err?.status === 413 ? 413 : 400;
        return res.status(status).json({
          success: false,
          alternatives: [],
          error: status === 413 ? "Áudio muito grande." : "Áudio inválido.",
        });
      }
      return next();
    });
  };

  return [requireAuth, rateLimiter, requireApiKey, parseAudioWithLimit];
}

/**
 * Valida tamanho/duração do PCM já parseado. Retorna o status HTTP de
 * rejeição ou null se o áudio está dentro dos tetos.
 * Duração = bytes / (rate * 2 bytes por amostra, mono 16-bit).
 */
export function voiceSttAudioRejection(byteLength: number, rate: number): 400 | 413 | null {
  if (!Number.isFinite(byteLength) || byteLength < VOICE_STT_MIN_BYTES) return 400;
  if (byteLength > VOICE_STT_MAX_BYTES) return 413;
  const safeRate = Number.isInteger(rate) && rate >= 8000 && rate <= 48000 ? rate : 16000;
  if (byteLength > safeRate * 2 * VOICE_STT_MAX_DURATION_SEC) return 413;
  return null;
}
