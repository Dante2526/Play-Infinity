import { Router } from "express";
import { getAdminDb } from "../firebaseAdmin.js";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth.js";

export const userOpsRouter = Router();

userOpsRouter.post("/api/start-trial", async (req, res) => {
  const authHeader = req.header("authorization") || req.header("Authorization");
  let token = "";
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.slice(7).trim();
  }

  if (!token) {
    return res.status(401).json({ success: false, error: "Token ausente" });
  }

  try {
    const decodedUser = await verifyFirebaseUserToken(token);
    if (!decodedUser) {
      return res.status(401).json({ success: false, error: "Token inválido ou expirado" });
    }

    const db = getAdminDb();
    if (!db) {
      return res.status(500).json({ success: false, error: "Banco de dados indisponível" });
    }

    // O trial mora no doc que o cliente lê: `usuarios`, ou `users` legado.
    // Criar um doc parcial em `usuarios` p/ quem só existe em `users`
    // escondia perfil/histórico do doc legado (cliente prefere usuarios).
    let userRef = db.collection("usuarios").doc(decodedUser.uid);
    if (!(await userRef.get()).exists) {
      const legacyRef = db.collection("users").doc(decodedUser.uid);
      if ((await legacyRef.get()).exists) {
        userRef = legacyRef;
      } else {
        // Conta Auth sem doc (removida/órfã): trial não ressuscita conta.
        return res.status(404).json({ success: false, error: "Conta não encontrada." });
      }
    }

    // Transação: duas chamadas simultâneas liam trialUsado=false e as duas
    // ativavam (a segunda estendia o teste). A checagem cobre também os
    // campos legados de trial — quem testou antes de existir trialUsado
    // ganhava um segundo teste.
    const outcome = await db.runTransaction(async (transaction: any) => {
      const snap = await transaction.get(userRef);
      const userData = snap.data() || {};

      const tipoAcesso = String(userData.tipoAcesso || userData.accessType || "").toLowerCase();
      const expMs = new Date(userData.dataExpiracao || userData.expirationDate || 0).getTime();
      const isPremiumNow =
        tipoAcesso === "vitalicio" || tipoAcesso === "vitalício" ||
        ((userData.assinatura === "ATIVA" || userData.subscription === "ACTIVE") &&
          (!Number.isFinite(expMs) || expMs === 0 || expMs > Date.now()));
      if (isPremiumNow) return { status: 400, error: "Assinatura já está ativa." };

      const alreadyUsed = Boolean(
        userData.trialUsado ||
        userData.trialUntil || userData.testeExpiracao ||
        userData.testarAte || userData.testarAteEm || userData.trialActivatedAt
      );
      if (alreadyUsed) {
        return { status: 400, error: "Teste de 30 minutos já foi utilizado." };
      }

      const untilIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      transaction.set(userRef, {
        testeExpiracao: untilIso,
        trialUntil: untilIso,
        trialUsado: true,
        trialActivatedAt: new Date().toISOString(),
        referralStatus: "trial",
      }, { merge: true });
      return { status: 200, trialUntil: untilIso };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json({ success: false, error: outcome.error });
    }
    return res.json({ success: true, trialUntil: outcome.trialUntil });
  } catch (err) {
    console.error("[startTrial] Erro:", err);
    return res.status(500).json({ success: false, error: "Erro interno ao ativar teste." });
  }
});
