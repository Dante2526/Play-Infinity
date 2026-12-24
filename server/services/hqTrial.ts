/**
 * hqTrial.ts — leitura de HQ no teste de 30 minutos (decisão do dono).
 *
 * Regras (uma janela, sem soma, sem renovação):
 *  - Plus ativo / vitalício / admin verificado: lê direto, sem janela.
 *  - Quem está no teste geral de 30 min (trialUntil/testarAte/etc. via
 *    deriveStatus, ou plano curto do admin tipo "7dias" ainda vigente):
 *    lê HQ DENTRO do mesmo relógio — não ganha janela HQ separada nem
 *    consome a janela única de cliente existente.
 *  - Cliente existente (já foi pagante: base/legado/expirado, inclusive
 *    Plus vencido) sem teste geral ativo: ganha UMA janela HQ de 30 min
 *    por conta, ativada ao clicar em ler/"quero ver". Mora em campos
 *    próprios do doc do usuário (hqTrialUntil/hqTrialUsedAt), gravados
 *    só pelo servidor em transação — as regras do Firestore não deixam
 *    o cliente escrever esses campos. Segunda ativação é idempotente:
 *    devolve a mesma janela, nunca estende.
 *  - Pessoa nova que ainda não ativou o teste geral: HQ NÃO ativa nada
 *    isolado (nem janela HQ, nem o teste geral por ela) — ela ativa o
 *    teste geral pelo fluxo normal e lê HQ dentro dele. Quem só usou o
 *    teste geral e nunca pagou também não ganha janela HQ depois (seria
 *    a janela separada que a regra proíbe, só que atrasada).
 *  - Admin pode desligar o teste (hqSettings.trialEnabled=false): aí
 *    ninguém ativa janela nova e janela/teste geral não liberam HQ —
 *    só Plus/vitalício lê. Ticket já emitido continua valendo até o
 *    vencimento dele (no máximo o fim da janela, ver hqRoutes).
 *  - Perfil Kids fica fora na UI (App/ComicsPage): o servidor não tem
 *    como verificar o perfil ativo, só a conta.
 *
 * Falha ao confirmar plano/conta = 503 próprio (nunca "sem direito"
 * pra quem talvez tenha, nunca libera no escuro).
 */
import { deriveStatus, isAdminEmail, parseTrialTimestamp } from "../../src/utils/subscriptionStatus";
import { isShortTrialPlan } from "../../src/utils/subscriptionHistory";
import { bearerTokenOf } from "./downloadAccess";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth";
import { getAdminDb } from "../firebaseAdmin";

export const HQ_TRIAL_DURATION_MS = 30 * 60 * 1000;

export type HqAccessKind =
  | "plus"
  | "vitalicio"
  | "general-trial"
  | "hq-trial"
  | "hq-trial-available"
  | "hq-trial-used"
  | "general-trial-available"
  | "trial-exhausted"
  | "trial-disabled"
  | "no-doc";

export interface HqAccessDecision {
  kind: HqAccessKind;
  /** Pode ler agora (janela/teste/plano vigente). */
  allowed: boolean;
  /** Cliente existente pode ativar a janela única agora. */
  canActivate: boolean;
  /** Fim do acesso temporário (ms); null p/ Plus/vitalício/sem acesso. */
  accessUntil: number | null;
}

const decision = (
  kind: HqAccessKind,
  allowed: boolean,
  canActivate: boolean,
  accessUntil: number | null,
): HqAccessDecision => ({ kind, allowed, canActivate, accessUntil });

function validMs(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const ms = new Date(value as any).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Já foi cliente pagante? Prova forte (plano gravado no pagamento,
 * Asaas, 1ª assinatura) vale mesmo se tipoAcesso ficou "teste" de um
 * período curto anterior — o webhook não reseta tipoAcesso. Sem prova
 * forte, plano curto do admin (30min/teste/4horas/1dia/7dias) NÃO é
 * cliente pagante, mesmo com assinatura ATIVA/dataExpiracao do teste.
 * Cadastro novo (assinatura INATIVA, tipoAcesso mensal, sem pagamento)
 * também não é.
 */
export function hasPaidHistory(data: Record<string, unknown>): boolean {
  const strongProof = Boolean(
    data.plano === "standard" ||
      data.plano === "plus" ||
      data.asaasPaymentId ||
      data.asaasPaymentDate ||
      data.subscriptionId ||
      data.firstSubscribedAt ||
      data.primeiraAssinaturaEm ||
      (Array.isArray(data.subscriptionHistory) &&
        data.subscriptionHistory.some((e: any) =>
          ["first_subscription", "renewal", "reactivation", "plus_upgrade"].includes(e?.type),
        )),
  );
  if (strongProof) return true;
  if (isShortTrialPlan(String(data.tipoAcesso || data.accessType || ""))) return false;
  return Boolean(
    data.assinatura === "ATIVA" ||
      data.assinatura === "EXPIRADA" ||
      data.subscription === "ACTIVE" ||
      validMs(data.dataExpiracao ?? data.expirationDate) !== null ||
      validMs(data.dataPagamento ?? data.paymentDate) !== null ||
      data.criadoPorAdmin === true,
  );
}

/**
 * Decisão pura a partir do doc Firestore (null = sem doc nas duas
 * coleções). `now` manda nas janelas de teste; Plus/vitalício seguem
 * deriveStatus (relógio real), igual ao download.
 */
export function decideHqAccess(
  data: Record<string, unknown> | null | undefined,
  opts: {
    email?: string | null;
    emailVerified?: boolean;
    now?: number;
    trialEnabled?: boolean;
  } = {},
): HqAccessDecision {
  const now = opts.now ?? Date.now();
  const trialEnabled = opts.trialEnabled !== false;
  // Admin só com e-mail VERIFICADO (mesma regra do download/lease).
  const verifiedAdminEmail =
    opts.emailVerified === true && isAdminEmail(opts.email) ? opts.email : undefined;

  if (!data) {
    const status = deriveStatus({}, verifiedAdminEmail);
    return status.isVitalicio
      ? decision("vitalicio", true, false, null)
      : decision("no-doc", false, false, null);
  }

  const status = deriveStatus(data, verifiedAdminEmail);
  if (status.isVitalicio) return decision("vitalicio", true, false, null);
  if (status.isPlus && status.isPremium) return decision("plus", true, false, null);

  // Teste desligado pelo admin: nenhum caminho de teste libera HQ.
  if (!trialEnabled) return decision("trial-disabled", false, false, null);

  // Teste geral vigente manda: HQ dentro do mesmo relógio, sem
  // consumir a janela única. Plano curto do admin vigente idem
  // (acesso temporário até dataExpiracao, sem prova de pagamento).
  const generalTrialUntil = status.trial.trialUntil;
  if (generalTrialUntil !== null && generalTrialUntil > now) {
    return decision("general-trial", true, false, generalTrialUntil);
  }
  if (
    status.isPremium &&
    isShortTrialPlan(String(data.tipoAcesso || data.accessType || "")) &&
    !hasPaidHistory(data) &&
    status.expiresAt !== null &&
    status.expiresAt > now
  ) {
    return decision("general-trial", true, false, status.expiresAt);
  }

  // Janela HQ já ativada: vigente lê até o fim dela; vencida não renova.
  const hqTrialUntil = parseTrialTimestamp(data.hqTrialUntil);
  if (hqTrialUntil !== null && hqTrialUntil > now) {
    return decision("hq-trial", true, false, hqTrialUntil);
  }
  if (hqTrialUntil !== null || data.hqTrialUsedAt) {
    return decision("hq-trial-used", false, false, null);
  }

  // Cliente existente sem janela usada: pode ativar a única janela.
  if (hasPaidHistory(data)) {
    return decision("hq-trial-available", false, true, null);
  }

  // Nunca pagou: ou ainda tem o teste geral pra ativar (HQ não ativa
  // por ela), ou já usou o teste geral (sem janela HQ separada).
  const hasUsedGeneralTrial = Boolean(
    status.trial.hasUsedTrial || data.trialUsado || data.trialActivatedAt,
  );
  return hasUsedGeneralTrial
    ? decision("trial-exhausted", false, false, null)
    : decision("general-trial-available", false, false, null);
}

export type HqAuthResult =
  | {
      ok: true;
      uid: string;
      kind: HqAccessKind;
      accessUntil: number | null;
      /** true só na chamada que gravou a janela (ativação de verdade). */
      activatedNow: boolean;
      canActivate: false;
    }
  | {
      ok: false;
      uid?: string;
      kind?: HqAccessKind;
      canActivate: boolean;
      status: number;
      code: string;
      error: string;
    };

export interface HqAuthorizeDeps {
  db?: any;
  verifyToken?: (token: string) => Promise<{ uid: string; email?: string; emailVerified?: boolean } | null>;
  now?: () => number;
}

const DENIALS: Partial<Record<HqAccessKind, { code: string; error: string }>> = {
  "hq-trial-used": {
    code: "PLUS_REQUIRED",
    error: "Seu teste de 30 minutos dos quadrinhos já foi usado. A leitura é exclusiva do Plano Plus ou vitalício.",
  },
  "trial-exhausted": {
    code: "PLUS_REQUIRED",
    error: "Seu teste de 30 minutos já foi usado. A leitura dos quadrinhos é exclusiva do Plano Plus ou vitalício.",
  },
  "general-trial-available": {
    code: "HQ_GENERAL_TRIAL_AVAILABLE",
    error: "Você ainda tem seu teste grátis de 30 minutos: ative ele para ler os quadrinhos dentro do teste.",
  },
  "trial-disabled": {
    code: "HQ_TRIAL_DISABLED",
    error: "O teste dos quadrinhos está desligado no momento. A leitura é exclusiva do Plano Plus ou vitalício.",
  },
  "no-doc": {
    code: "PLUS_REQUIRED",
    error: "A leitura dos quadrinhos é exclusiva do Plano Plus ou vitalício.",
  },
  "hq-trial-available": {
    code: "HQ_TRIAL_AVAILABLE",
    error: "Você pode testar a leitura dos quadrinhos por 30 minutos, uma vez.",
  },
};

function toResult(uid: string, d: HqAccessDecision, activatedNow = false): HqAuthResult {
  if (d.allowed) {
    return { ok: true, uid, kind: d.kind, accessUntil: d.accessUntil, activatedNow, canActivate: false };
  }
  const denial = DENIALS[d.kind] || DENIALS["no-doc"]!;
  return {
    ok: false,
    uid,
    kind: d.kind,
    canActivate: d.canActivate,
    status: 403,
    code: denial.code,
    error: denial.error,
  };
}

/**
 * Autoriza leitura de HQ pelo Bearer Firebase.
 * mode "peek": só decide (status/vitrine e pré-checagem do ticket —
 * capítulo indisponível não queima a janela). mode "activate": se for
 * cliente existente elegível, grava a janela única em transação
 * (idempotente: chamadas simultâneas/repetidas devolvem a mesma
 * janela, sem estender) e libera; demais casos decidem sem gravar.
 */
export async function authorizeHqRead(
  req: any,
  opts: { mode: "peek" | "activate"; trialEnabled?: boolean },
  deps: HqAuthorizeDeps = {},
): Promise<HqAuthResult> {
  const token = bearerTokenOf(req);
  if (!token) {
    return { ok: false, canActivate: false, status: 401, code: "AUTH_REQUIRED", error: "Faça login para ler os quadrinhos." };
  }
  const verifyToken = deps.verifyToken || verifyFirebaseUserToken;
  const user = await verifyToken(token).catch(() => null);
  if (!user?.uid) {
    return { ok: false, canActivate: false, status: 401, code: "AUTH_REQUIRED", error: "Faça login para ler os quadrinhos." };
  }
  const now = (deps.now || Date.now)();
  const decideOpts = {
    email: user.email,
    emailVerified: user.emailVerified,
    now,
    trialEnabled: opts.trialEnabled,
  };
  try {
    const db = deps.db ?? getAdminDb();
    if (!db) throw new Error("Firestore indisponível");
    // O doc mora em `usuarios`, ou `users` legado (mesma regra do
    // trial geral/download): a janela grava no doc que o cliente lê.
    let userRef = db.collection("usuarios").doc(user.uid);
    if (!(await userRef.get()).exists) {
      const legacyRef = db.collection("users").doc(user.uid);
      if ((await legacyRef.get()).exists) {
        userRef = legacyRef;
      } else {
        // Sem doc: só admin verificado lê (vitalício); conta órfã não
        // ganha janela nem ressuscita.
        return toResult(user.uid, decideHqAccess(null, decideOpts));
      }
    }

    if (opts.mode === "peek") {
      const snap = await userRef.get();
      return toResult(user.uid, decideHqAccess(snap.exists ? snap.data() : null, decideOpts));
    }

    const outcome = await db.runTransaction(async (transaction: any) => {
      const snap = await transaction.get(userRef);
      const data = snap.exists ? snap.data() : null;
      const d = decideHqAccess(data, decideOpts);
      if (!d.canActivate) return { decision: d, activatedNow: false };
      const untilMs = now + HQ_TRIAL_DURATION_MS;
      transaction.set(
        userRef,
        {
          hqTrialUntil: new Date(untilMs).toISOString(),
          hqTrialUsedAt: new Date(now).toISOString(),
        },
        { merge: true },
      );
      return {
        decision: decision("hq-trial", true, false, untilMs),
        activatedNow: true,
      };
    });
    return toResult(user.uid, outcome.decision, outcome.activatedNow);
  } catch (err) {
    console.warn("[hqTrial] Falha ao confirmar acesso HQ:", (err as any)?.message || err);
    return {
      ok: false,
      uid: user.uid,
      canActivate: false,
      status: 503,
      code: "HQ_AUTH_UNAVAILABLE",
      error: "Não foi possível confirmar seu acesso agora. Tente de novo em instantes.",
    };
  }
}
