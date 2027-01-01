import { Router } from "express";
import crypto from "crypto";
import { getAdminDb } from "../firebaseAdmin";
import {
  LOGIN_GUARD_IP_MAX_FAILURES,
  LOGIN_GUARD_MAX_FAILURES,
  guardDecision,
  guardMessage,
  guardRegisterFailure,
} from "../services/loginGuardCore";

/**
 * Guarda de login no servidor: 5 erros (conta+IP) -> 15 min de espera.
 *
 * Honestidade arquitetural: o login continua direto no Firebase Auth
 * (a senha nunca passa pelo nosso servidor). Esta guarda é aplicada
 * pelos nossos clientes (site, app, painel ADM, recuperação) antes de
 * chamar o Firebase e o resultado é reportado aqui, com contador no
 * servidor compartilhado entre os workers do PM2 (Firestore via Admin
 * SDK; memória como reserva se o Firestore falhar — fail-open p/ não
 * trancar cliente legítimo por erro nosso). Quem chamar a API do
 * Firebase por fora dos nossos clientes não passa por aqui: fechar
 * isso de verdade exige App Check/Identity Platform no console do
 * Firebase (decisão/configuração do dono), além do bloqueio próprio
 * do Firebase (auth/too-many-requests), que segue valendo.
 */
const router = Router();

type GuardState = { count: number; windowStart: number; blockedUntil: number };
const memoryStore = new Map<string, GuardState>();

function hashKey(raw: string): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

function keysFor(scope: string, email: string, ip: string) {
  return [
    { id: hashKey(`${scope}:pair:${email}|${ip}`), max: LOGIN_GUARD_MAX_FAILURES, pair: true },
    { id: hashKey(`${scope}:ip:${ip}`), max: LOGIN_GUARD_IP_MAX_FAILURES, pair: false },
  ];
}

async function readState(id: string): Promise<GuardState | null> {
  const db = getAdminDb();
  if (db) {
    try {
      const snap = await Promise.race([
        db.collection("loginGuard").doc(id).get(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2500)),
      ]) as any;
      if (snap?.exists) return snap.data() as GuardState;
      return memoryStore.get(id) || null;
    } catch {
      // Firestore indisponível/sem credencial: memória deste worker.
    }
  }
  return memoryStore.get(id) || null;
}

async function writeState(id: string, state: GuardState | null): Promise<void> {
  if (state) memoryStore.set(id, state);
  else memoryStore.delete(id);
  const db = getAdminDb();
  if (!db) return;
  try {
    const ref = db.collection("loginGuard").doc(id);
    await Promise.race([
      state ? ref.set({ ...state, updatedAt: Date.now() }) : ref.delete(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 2500)),
    ]);
  } catch {
    // Reserva em memória já gravada acima; não trava o login por isso.
  }
}

// Transação quando há Firestore: dois workers não perdem contagem um
// do outro. Sem Firestore, read/write em memória (mesma semântica).
async function mutate(
  id: string,
  fn: (state: GuardState | null) => GuardState | null,
): Promise<GuardState | null> {
  const db = getAdminDb();
  if (db && typeof db.runTransaction === "function") {
    try {
      const ref = db.collection("loginGuard").doc(id);
      const result = await Promise.race([
        db.runTransaction(async (tx: any) => {
          const snap = await tx.get(ref);
          const next = fn(snap?.exists ? (snap.data() as GuardState) : null);
          if (next) tx.set(ref, { ...next, updatedAt: Date.now() });
          else tx.delete(ref);
          return next;
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000)),
      ]) as GuardState | null;
      if (result) memoryStore.set(id, result);
      else memoryStore.delete(id);
      return result;
    } catch {
      // cai pra memória abaixo
    }
  }
  const next = fn(memoryStore.get(id) || null);
  await writeState(id, next);
  return next;
}

function parseBody(req: any) {
  const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 254);
  const scope = req.body?.scope === "reset" ? "reset" : "login";
  const ip = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 64);
  const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  return { email, scope, ip, emailOk };
}

async function decisionFor(scope: string, email: string, ip: string) {
  const now = Date.now();
  let worst = { blocked: false, retryAfterSec: 0, remaining: LOGIN_GUARD_MAX_FAILURES };
  for (const key of keysFor(scope, email, ip)) {
    const decision = guardDecision(await readState(key.id), now, key.max);
    if (decision.blocked && decision.retryAfterSec >= worst.retryAfterSec) worst = decision;
    else if (!worst.blocked && key.pair) worst = decision;
  }
  return worst;
}

router.post("/api/auth/guard/check", async (req, res) => {
  const { email, scope, ip, emailOk } = parseBody(req);
  if (!emailOk) return res.status(400).json({ allowed: false, error: "E-mail inválido" });
  const decision = await decisionFor(scope, email, ip);
  if (decision.blocked) {
    res.setHeader("Retry-After", String(decision.retryAfterSec));
    return res.status(429).json({
      allowed: false,
      retryAfterSec: decision.retryAfterSec,
      error: guardMessage(decision.retryAfterSec),
    });
  }
  return res.json({ allowed: true, remaining: decision.remaining });
});

router.post("/api/auth/guard/report", async (req, res) => {
  const { email, scope, ip, emailOk } = parseBody(req);
  const outcome = String(req.body?.outcome || "");
  if (!emailOk || !["failure", "success", "attempt"].includes(outcome)) {
    return res.status(400).json({ ok: false, error: "Dados inválidos" });
  }
  const now = Date.now();
  if (outcome === "success") {
    // Acertou: zera o contador da conta+IP (o teto por IP fica, é
    // anti-varredura, não punição de quem entrou).
    const pair = keysFor(scope, email, ip)[0];
    await mutate(pair.id, () => null);
    return res.json({ ok: true, blocked: false });
  }
  // failure (login) e attempt (recuperação: cada pedido conta, p/
  // não virar spam de e-mail) incrementam conta+IP e IP.
  let worst = { blocked: false, retryAfterSec: 0, remaining: LOGIN_GUARD_MAX_FAILURES };
  for (const key of keysFor(scope, email, ip)) {
    const next = await mutate(key.id, (state) => guardRegisterFailure(state, now, key.max));
    const decision = guardDecision(next, now, key.max);
    if (decision.blocked && decision.retryAfterSec >= worst.retryAfterSec) worst = decision;
    else if (!worst.blocked && key.pair) worst = decision;
  }
  if (worst.blocked) {
    res.setHeader("Retry-After", String(worst.retryAfterSec));
    return res.status(429).json({
      ok: true,
      blocked: true,
      retryAfterSec: worst.retryAfterSec,
      error: guardMessage(worst.retryAfterSec),
    });
  }
  return res.json({ ok: true, blocked: false, remaining: worst.remaining });
});

export default router;
