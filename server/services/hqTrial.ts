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
 * pra quem talvez tenha, nunca libera no escuro). Exceções provadas,
 * iguais às do download (quota do Firestore estourada em 2026-12-26
 * travava até o dono em "Não foi possível confirmar seu acesso"):
 * admin verificado decide SEM ler o Firestore; acesso já provado
 * neste processo (Plus/vitalício/teste vigente) usa o último doc bom
 * por até 24h se a leitura falhar, rederivando os vencimentos a cada
 * pedido. Ativar janela nova NUNCA usa doc velho — sem gravar a
 * janela em transação, não há ativação (503 honesto).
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

/** Doc bom reaproveitado sem reler (status/ticket repetidos). */
export const HQ_PLAN_CACHE_TTL_MS = 5 * 60 * 1000;
/** Último doc bom ainda prova acesso se o Firestore cair/quota. */
export const HQ_PLAN_STALE_MS = 24 * 60 * 60 * 1000;
/** Após erro de leitura, não martela o Firestore a cada retry. */
export const HQ_PLAN_ERROR_BACKOFF_MS = 5 * 60 * 1000;

interface HqPlanCacheEntry {
  /** null = só registro de erro (cold start): segura o backoff. */
  data: Record<string, unknown> | null;
  collection: "usuarios" | "users";
  at: number;
  errorAt: number;
}
const hqPlanCache = new Map<string, HqPlanCacheEntry>();

function rememberHqPlan(
  uid: string,
  data: Record<string, unknown>,
  collection: "usuarios" | "users",
  at: number,
): void {
  if (!hqPlanCache.has(uid) && hqPlanCache.size >= 5000) {
    const oldest = hqPlanCache.keys().next().value;
    if (oldest) hqPlanCache.delete(oldest);
  }
  hqPlanCache.set(uid, { data, collection, at, errorAt: 0 });
}

/**
 * Decisão pelo último doc bom, só quando ela LIBERA leitura agora
 * (vencimentos rederivados com `now`: janela/Plus que venceu no meio
 * não continua liberando pelo cache). Negado/canActivate pelo doc
 * velho nunca decide — quem chama relê ou fecha com 503.
 */
function allowedFromCachedPlan(
  uid: string,
  entry: HqPlanCacheEntry,
  decideOpts: Parameters<typeof decideHqAccess>[1],
): HqAuthResult | null {
  if (!entry.data) return null;
  const d = decideHqAccess(entry.data, decideOpts);
  return d.allowed ? toResult(uid, d) : null;
}

const authUnavailable = (uid: string): HqAuthResult => ({
  ok: false,
  uid,
  canActivate: false,
  status: 503,
  code: "HQ_AUTH_UNAVAILABLE",
  error: "Não foi possível confirmar seu acesso agora. Tente de novo em instantes.",
});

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
  // Dono/admin verificado: a regra já decide sem doc. Ler o Firestore
  // antes só fazia a quota estourada travar quem tem direito vitalício
  // (mesmo furo do download corrigido na v1.5.150). Admin NÃO
  // verificado não ganha atalho nenhum.
  if (user.emailVerified === true && isAdminEmail(user.email)) {
    return toResult(user.uid, decision("vitalicio", true, false, null));
  }
  const cached = hqPlanCache.get(user.uid);
  // Atalho fresco só pro acesso já liberado: negado/canActivate relê
  // (upgrade/ativação recém-feita não fica preso no cache).
  if (cached && now - cached.at < HQ_PLAN_CACHE_TTL_MS) {
    const fresh = allowedFromCachedPlan(user.uid, cached, decideOpts);
    if (fresh) return fresh;
  }
  // Erro recente (quota): não martela o Firestore a cada status/
  // ticket — serve o último acesso provado ou fecha com 503.
  if (cached?.errorAt && now - cached.errorAt < HQ_PLAN_ERROR_BACKOFF_MS) {
    if (now - cached.at <= HQ_PLAN_STALE_MS) {
      const stale = allowedFromCachedPlan(user.uid, cached, decideOpts);
      if (stale) return stale;
    }
    return authUnavailable(user.uid);
  }
  try {
    const db = deps.db ?? getAdminDb();
    if (!db) throw new Error("Firestore indisponível");
    // O doc mora em `usuarios`, ou `users` legado (mesma regra do
    // trial geral/download): a janela grava no doc que o cliente lê.
    // Coleção já conhecida pelo cache pula a leitura de descoberta.
    // Entrada só de erro (cold-start, data:null) NÃO conhece a
    // coleção: tratá-la como conhecida pulava o fallback legado e
    // prendia conta users/{uid} em 403 falso após o backoff.
    const hasKnownCollection = Boolean(cached?.data);
    let collection: "usuarios" | "users" = hasKnownCollection ? cached!.collection : "usuarios";
    let userRef = db.collection(collection).doc(user.uid);

    if (opts.mode === "peek") {
      let snap = await userRef.get();
      if (!snap.exists && !hasKnownCollection) {
        const legacyRef = db.collection("users").doc(user.uid);
        const legacySnap = await legacyRef.get();
        if (legacySnap.exists) {
          collection = "users";
          snap = legacySnap;
        }
      }
      const data = snap.exists ? snap.data() : null;
      if (data) rememberHqPlan(user.uid, data, collection, now);
      else hqPlanCache.delete(user.uid); // doc sumiu: cache não ressuscita
      return toResult(user.uid, decideHqAccess(data, decideOpts));
    }

    if (!hasKnownCollection) {
      if (!(await userRef.get()).exists) {
        const legacyRef = db.collection("users").doc(user.uid);
        if ((await legacyRef.get()).exists) {
          collection = "users";
          userRef = legacyRef;
        } else {
          // Sem doc: conta órfã não ganha janela nem ressuscita
          // (admin verificado já saiu pelo atalho acima).
          return toResult(user.uid, decideHqAccess(null, decideOpts));
        }
      }
    }

    const outcome = await db.runTransaction(async (transaction: any) => {
      const snap = await transaction.get(userRef);
      const data = snap.exists ? snap.data() : null;
      const d = decideHqAccess(data, decideOpts);
      if (!d.canActivate) return { decision: d, activatedNow: false, data };
      const untilMs = now + HQ_TRIAL_DURATION_MS;
      const fields = {
        hqTrialUntil: new Date(untilMs).toISOString(),
        hqTrialUsedAt: new Date(now).toISOString(),
      };
      transaction.set(userRef, fields, { merge: true });
      return {
        decision: decision("hq-trial", true, false, untilMs),
        activatedNow: true,
        data: { ...(data || {}), ...fields },
      };
    });
    if (outcome.data) rememberHqPlan(user.uid, outcome.data, collection, now);
    else hqPlanCache.delete(user.uid);
    return toResult(user.uid, outcome.decision, outcome.activatedNow);
  } catch (err) {
    console.warn("[hqTrial] Falha ao confirmar acesso HQ:", (err as any)?.message || err);
    // Quota/Firestore fora: acesso já provado neste processo segue
    // valendo pelo último doc bom (≤24h, vencimento rederivado);
    // sem prova anterior, ou só com janela por ativar, 503 honesto —
    // ativar sem gravar repetiria a janela a cada pedido.
    if (!cached) {
      // Cold start: sem entrada prévia o backoff nunca armava e cada
      // tentativa batia no Firestore com quota estourada.
      if (hqPlanCache.size >= 5000) {
        const oldest = hqPlanCache.keys().next().value;
        if (oldest) hqPlanCache.delete(oldest);
      }
      hqPlanCache.set(user.uid, { data: null, collection: "usuarios", at: 0, errorAt: now });
    } else {
      cached.errorAt = now;
      if (cached.at && now - cached.at <= HQ_PLAN_STALE_MS) {
        const stale = allowedFromCachedPlan(user.uid, cached, decideOpts);
        if (stale) return stale;
      }
    }
    return authUnavailable(user.uid);
  }
}
