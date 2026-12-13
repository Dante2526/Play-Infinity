import { Router } from "express";
import crypto from "crypto";
import { recordPlayTelemetryEvent, recordSmokeResult } from "../services/playTelemetry";
import { reportSmokeResultToByte } from "../services/adminSentinel";

/**
 * Byte — saúde do cliente + smoke pós-deploy.
 *
 * POST /api/play-telemetry: evento agregado de play do cliente
 * (sucesso/falha, servidor, faixa de tempo). Sem dado pessoal/título/id —
 * a normalização descarta qualquer campo extra e só contadores por dia
 * são guardados (ver services/playTelemetry). Resposta é sempre 204 p/
 * evento válido ou excedente: telemetria não vira oráculo nem quebra play.
 *
 * POST /api/internal/smoke-result: resultado do smoke pós-deploy
 * (scripts/smoke-post-deploy.cjs). Interno: só loopback (script rodando
 * na VPS) ou Bearer PLAY_SMOKE_TOKEN (workflow externo). Falha vira
 * alerta do Byte + push anti-spam; sucesso limpa o alerta.
 */
const router = Router();

// Teto anti-flood (memória transitória; IP nunca é gravado/logado):
// por IP e global, por minuto. Play real gera poucos eventos/sessão;
// excedente é descartado em silêncio p/ não enviesar o agregado nem
// custar escrita no Firestore.
const PER_IP_PER_MIN = 30;
const GLOBAL_PER_MIN = 600;
const ipHits = new Map<string, { windowStart: number; count: number }>();
let globalWindow = { windowStart: 0, count: 0 };

function telemetryAllowed(ip: string, now: number): boolean {
  if (now - globalWindow.windowStart >= 60_000) {
    globalWindow = { windowStart: now, count: 0 };
  }
  if (globalWindow.count >= GLOBAL_PER_MIN) return false;
  const hit = ipHits.get(ip);
  if (!hit || now - hit.windowStart >= 60_000) {
    if (ipHits.size > 5000) ipHits.clear(); // teto de memória do mapa
    ipHits.set(ip, { windowStart: now, count: 1 });
  } else {
    if (hit.count >= PER_IP_PER_MIN) return false;
    hit.count++;
  }
  globalWindow.count++;
  return true;
}

router.post("/api/play-telemetry", (req, res) => {
  const now = Date.now();
  if (telemetryAllowed(String(req.ip || "unknown"), now)) {
    recordPlayTelemetryEvent(req.body, now);
  }
  res.status(204).end();
});

function isLoopbackRequest(req: any): boolean {
  // Atrás do nginx, req.ip (trust proxy=1) é o IP real do cliente; só
  // processo na própria VPS chamando a porta direto aparece como loopback.
  const ip = String(req.ip || "");
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function hasSmokeToken(req: any): boolean {
  const expected = process.env.PLAY_SMOKE_TOKEN || "";
  if (!expected) return false;
  const header = String(req.headers?.authorization || "");
  const provided = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (!provided || provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

router.post("/api/internal/smoke-result", async (req, res) => {
  if (!isLoopbackRequest(req) && !hasSmokeToken(req)) {
    return res.status(403).json({ success: false, error: "Rota interna." });
  }
  const result = await recordSmokeResult({ ...(req.body || {}), at: Date.now() });
  if (!result) {
    return res.status(400).json({ success: false, error: "Resultado de smoke inválido." });
  }
  // Alerta do Byte (falha) / limpeza (sucesso) — nunca derruba a resposta:
  // smoke é observabilidade, não pode virar falha de deploy.
  reportSmokeResultToByte(result).catch((err) =>
    console.warn("[Smoke] Falha ao reportar resultado ao Byte:", err?.message || err)
  );
  return res.json({ success: true, ok: result.ok });
});

export default router;
