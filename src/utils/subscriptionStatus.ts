/**
 * Status da assinatura do usuário — derivado puramente do documento Firestore,
 * sem dependências Firebase/React. Compartilhado entre:
 *  - useSubscription() (hook React que escuta onSnapshot do doc do usuário)
 *  - PaywallModal.handleCheckPayment() (botão "verificar pagamento" após PIX)
 *
 * Histórico (relatório #11): o handleCheckPayment checava 3 campos inexistentes
 * (assinatura === 'premium', isPremium === true, assinaturaStatus === 'ACTIVE')
 * enquanto o webhook do Asaas só escreve assinatura === 'ATIVA' | 'INATIVA' e o
 * deriveStatus checava subscription === 'ACTIVE' || assinatura === 'ATIVA'.
 * O botão de verificação nunca confirmava premium mesmo após pagamento
 * confirmado. A solução é chamar deriveStatus() em ambos os caminhos.
 */

import { safeLocalStorage } from "./safeStorage";

export const TRIAL_DURATION_MS = 30 * 60 * 1000; // 30 minutos

/**
 * E-mails administrativos (donos do sistema). Qualquer um deles recebe
 * isPremium + isVitalicio IMEDIATAMENTE true, sem passar por verificação de
 * data de expiração — resolve a "cobrança fantasma" para o dono após deploys
 * e recarregamentos, em que o doc do Firestore ainda nem resolveu a sessão.
 * Mantido em sincronia com as listas de App.tsx / AdminPage.tsx.
 */
export const ADMIN_EMAILS = ["naylanmoreira350@gmail.com", "cbeth761@gmail.com"];

/** Normaliza e checa se o e-mail pertence à lista administrativa. */
export function isAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return ADMIN_EMAILS.includes(email.trim().toLowerCase());
}

/**
 * Cache local síncrono do status de assinatura (anti-flash de cobrança).
 *
 * Problema que resolve: após reload/deploy, o useSubscription nasce com
 * isPremium=false enquanto Firebase Auth + Firestore resolvem a sessão
 * (loading=true). Componentes que só checam !isPremium renderizam o
 * paywall por alguns segundos até o onSnapshot confirmar ATIVA — o famoso
 * "paywall piscando" para clientes em dia e para o dono.
 *
 * Solução: o último status confirmado pelo Firestore é espelhado no
 * localStorage; no próximo boot do hook o valor é lido SINCRONAMENTE antes
 * do primeiro render, então isPremium já nasce true para quem era Premium.
 * O onSnapshot continua sendo a fonte da verdade e sobrescreve/corrige o
 * cache em segundos (inclusive rebaixando para false se expirou/revogou).
 */
export const SUBSCRIPTION_CACHE_KEY = "playinfinity_cached_subscription";

/** Janela de validade do cache (7 dias): evita premium "eterno" offline. */
export const SUBSCRIPTION_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface CachedSubscription {
  isPremium: boolean;
  isPlus: boolean;
  isVitalicio: boolean;
  savedAt: number;
  /** Dono do cache: status de outra conta no mesmo aparelho não vale
   *  (trava de download/smart lia o cache sem saber de quem era). */
  uid?: string | null;
  /** Vencimento da assinatura (ms) quando conhecido: cache gravado
   *  antes de vencer não pode seguir "premium" depois do vencimento
   *  só porque o TTL de 7 dias ainda não acabou. */
  expiresAt?: number | null;
}

/** Lê o cache de forma segura; retorna null se ausente, malformado ou expirado. */
export function readCachedSubscription(): CachedSubscription | null {
  try {
    const raw = safeLocalStorage.getItem(SUBSCRIPTION_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedSubscription>;
    if (
      typeof parsed.isPremium !== "boolean" ||
      typeof parsed.savedAt !== "number" ||
      !isFinite(parsed.savedAt)
    ) {
      return null;
    }
    // Cache vencido não confia mais — deixa o estado nascer "limpo"
    // (o onSnapshot resolve em segundos e regrava um cache fresco).
    if (Date.now() - parsed.savedAt > SUBSCRIPTION_CACHE_TTL_MS) return null;
    const expiresAt = typeof parsed.expiresAt === "number" && isFinite(parsed.expiresAt)
      ? parsed.expiresAt
      : null;
    const isVitalicio = parsed.isVitalicio === true;
    // Vencimento conhecido já passou: premium cai na leitura, mesmo
    // offline/sem snapshot novo (Plus expirado não baixa pelo cache).
    const expired = !isVitalicio && expiresAt !== null && expiresAt <= Date.now();
    return {
      isPremium: parsed.isPremium && !expired,
      // Plus vencido não segue Plus pelo cache (sem graça pós-vencimento).
      isPlus: parsed.isPlus === true && !expired,
      isVitalicio,
      savedAt: parsed.savedAt,
      uid: typeof parsed.uid === "string" && parsed.uid ? parsed.uid : null,
      expiresAt,
    };
  } catch {
    return null;
  }
}

/** Espelha o último status derivado do Firestore no localStorage. */
export function writeCachedSubscription(status: {
  isPremium: boolean;
  isPlus: boolean;
  isVitalicio: boolean;
  uid?: string | null;
  expiresAt?: number | null;
}): void {
  try {
    safeLocalStorage.setItem(
      SUBSCRIPTION_CACHE_KEY,
      JSON.stringify({ ...status, savedAt: Date.now() } satisfies CachedSubscription)
    );
  } catch {
    /* Smart TV pode recusar quota — cache é best-effort */
  }
}

/** Limpa o cache (chamado no signout e na troca/revogação de conta). */
export function clearCachedSubscription(): void {
  try {
    safeLocalStorage.removeItem(SUBSCRIPTION_CACHE_KEY);
  } catch {
    /* best-effort */
  }
}

export interface TrialStatus {
  /** Timestamp (ms) até quando o teste de 30 min está liberado (null = nunca ativou) */
  trialUntil: number | null;
  isTrialActive: boolean;
  hasUsedTrial: boolean;
  /** true = pode ativar o teste de 30 min (conta sem trial anterior e sem Premium ativo) */
  canUseTrial: boolean;
}

export const NO_TRIAL: TrialStatus = {
  trialUntil: null,
  isTrialActive: false,
  hasUsedTrial: false,
  canUseTrial: false,
};

export interface DerivedUserStatus {
  isPremium: boolean;
  trial: TrialStatus;
  isPlus: boolean;
  isVitalicio: boolean;
  /** Vencimento (ms) da assinatura paga; null p/ vitalício/admin/sem data. */
  expiresAt: number | null;
}

export function parseTrialTimestamp(value: any): number | null {
  if (value === undefined || value === null || value === "") return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.getTime();
}

/**
 * Deriva o status completo de assinatura a partir do documento Firestore do
 * usuário. Espelha exatamente o que o webhook Asaas (server/routes/payments.ts)
 * escreve: assinatura "ATIVA" em pagamento confirmado, "INATIVA" em revogação.
 * O cliente escreve "EXPIRADA" quando detecta vencimento passado no doc.
 *
 * isPremium = explicitamente ativo (assinatura "ATIVA" ou subscription "ACTIVE")
 * E data de expiração (se houver) ainda no futuro. O ano 2099 é sentinel para
 * assinaturas vitalícias/perpétuas — não deve expirar por relógio.
 *
 * PRIORIDADE ABSOLUTA (bypass de expiração): administradores (email na lista
 * ADMIN_EMAILS, via parâmetro opcional `email`) e vitalícios
 * (tipoAcesso/accessType === "vitalicio") são Premium na hora, sem checagem
 * de data — evita cobrança fantasma para o dono e vitalícios após reload.
 */
export function deriveStatus(data: any, email?: string | null): DerivedUserStatus {
  const isAdmin = isAdminEmail(email);

  // Vitalício: campo em português (tipoAcesso) ou inglês (accessType),
  // com ou sem acento ("vitalicio" / "vitalício").
  const isVitalicio =
    data.tipoAcesso === "vitalicio" ||
    data.tipoAcesso === "vitalício" ||
    data.accessType === "vitalicio" ||
    data.accessType === "vitalício" ||
    isAdmin;

  const isExplicitlyActive = data.subscription === "ACTIVE" || data.assinatura === "ATIVA";
  const expDateStr = data.dataExpiracao || data.expirationDate;
  let isExpired = false;

  if (expDateStr) {
    const expDate = new Date(expDateStr);
    if (!isNaN(expDate.getTime()) && expDate.getFullYear() < 2099) {
      isExpired = expDate.getTime() <= Date.now();
    }
  }

  // Admin e vitalício NUNCA passam pela verificação de expiração.
  const isPremium = isAdmin || isVitalicio || (isExplicitlyActive && !isExpired);

  const trialUntil = parseTrialTimestamp(
    data.testarAte ?? data.testarAteEm ?? data.testeExpiracao ?? data.trialUntil
  );
  const hasUsedTrial = trialUntil !== null;
  const isTrialActive = hasUsedTrial && trialUntil! > Date.now();

  const isPlus = data.plano === "plus";
  const expDate = expDateStr ? new Date(expDateStr) : null;
  const expiresAt = !isVitalicio && expDate && !isNaN(expDate.getTime()) && expDate.getFullYear() < 2099
    ? expDate.getTime()
    : null;

  return {
    isPremium,
    expiresAt,
    trial: {
      trialUntil,
      isTrialActive,
      hasUsedTrial,
      canUseTrial: !hasUsedTrial && !isPremium,
    },
    isPlus,
    isVitalicio,
  };
}

/** Estado mínimo p/ decidir se uma reprodução pode começar. */
export interface PlaybackAccessState {
  subscriptionLoading: boolean;
  isPremium: boolean;
  isTrialActive: boolean;
  isDevEnvironment: boolean;
}

/**
 * Acesso CONFIRMADO (premium/vitalício/admin via isPremium, trial vigente
 * ou ambiente dev). É o critério que o VOD usa em openPlayer/App.tsx.
 */
export function hasConfirmedPlaybackAccess(state: PlaybackAccessState): boolean {
  return state.isDevEnvironment || state.isPremium || state.isTrialActive;
}

/**
 * Pode INICIAR a reprodução: acesso confirmado OU assinatura ainda
 * resolvendo (loading) — abertura otimista idêntica à do VOD, p/ quem é
 * premium nunca ver cobrança fantasma no boot. Se o loading resolver sem
 * acesso confirmado, o App fecha o player na hora e abre o paywall
 * (sem graça pós-vencimento, decisão do dono 2026-12-16).
 * Usado pela trava do Live (openLiveChannel/zapping) com o MESMO critério
 * do VOD: sem premium/trial e fora do loading, não reproduz — sessão
 * que começou com acesso NÃO continua após o vencimento.
 */
export function canStartPlayback(state: PlaybackAccessState): boolean {
  return hasConfirmedPlaybackAccess(state) || state.subscriptionLoading;
}

export type PlaybackCutDecision = "keep" | "cut-now" | "wait-unverified";

/**
 * Reprodução já aberta (VOD ou Live) quando o acesso some:
 * - acesso confirmado ou assinatura ainda resolvendo: mantém;
 * - sem acesso com verificação CONFIRMADA (snapshot decidiu — inclui
 *   vencimento no meio da sessão): corta na hora, sem graça;
 * - sem acesso mas verificação inconclusiva ('unverified': snapshot
 *   nunca chegou): espera a janela de verificação — ausência de prova
 *   não é prova de vencimento, e cortar aqui era cobrança fantasma
 *   em rede lenta. Se o snapshot confirmar sem acesso, vira cut-now.
 */
export function playbackCutDecision(
  state: PlaybackAccessState & { accessState?: string },
): PlaybackCutDecision {
  if (hasConfirmedPlaybackAccess(state) || state.subscriptionLoading) return "keep";
  return state.accessState === "unverified" ? "wait-unverified" : "cut-now";
}
