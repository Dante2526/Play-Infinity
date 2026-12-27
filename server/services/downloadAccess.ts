/**
 * downloadAccess.ts — trava do /api/download NO SERVIDOR (decisão do dono).
 *
 * Antes a trava Plus (R$ 17) / vitalício era só no cliente: quem
 * conhecesse um fileId do MixDrop baixava direto por
 * GET /api/download?url=<fileId>, sem login e sem plano.
 *
 * Fluxo:
 *  1. Cliente logado pede POST /api/download-ticket com o ID token
 *     Firebase (Bearer, mesmo mecanismo de /api/start-trial e dos
 *     pagamentos — verifyFirebaseUserToken). O servidor lê o doc do
 *     usuário (usuarios, ou users legado) e decide com a MESMA regra
 *     do cliente (deriveStatus + canDownloadWithPlan): só Plus ATIVO
 *     ou vitalício/admin.
 *  2. Liberado, devolve um ticket assinado (HMAC do PROXY_SECRET já
 *     existente, com prefixo de domínio próprio) amarrado a
 *     uid + fileId + vencimento. O GET /api/download aceita o ticket
 *     (caminho do navegador/TV, que baixa por navegação <a> e não pode
 *     mandar header Authorization) OU o Bearer direto (fetch nativo /
 *     clientes de API). Sem um dos dois: 401. Plano sem direito: 403
 *     com code PLUS_REQUIRED, que o cliente traduz no card do Plus.
 *
 * Trade-offs nomeados (não buraco silencioso):
 *  - Ticket vale DOWNLOAD_TICKET_TTL_MS e é reutilizável nesse prazo
 *    (retomada Range do navegador pede a mesma URL de novo). Quem
 *    receber o link baixa AQUELE arquivo até vencer; revogar o plano
 *    no meio do prazo não cancela ticket já emitido. Amarrar ao IP
 *    quebraria retomada em rede móvel (IP muda) e NAT compartilhado.
 *  - Cast/guest não usam /api/download (cast toca via md-proxy de
 *    streaming, fora deste escopo): nada aqui libera guest.
 *  - Falha de leitura do Firestore = 503 (fecha, mas com código
 *    próprio p/ o cliente não mostrar card do Plus p/ quem é Plus).
 *    Admin verificado decide SEM ler o Firestore (quota estourada não
 *    pode travar o dono) e Plus/vitalício já provado neste processo
 *    usa o último doc bom por até 24h se a leitura falhar (quota),
 *    rederivando o vencimento a cada pedido; sem prova anterior, 503.
 */
import { deriveStatus, isAdminEmail } from "../../src/utils/subscriptionStatus";
import { signProxyUrl, verifyProxySignature } from "../utils/helpers";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth";
import { getAdminDb } from "../firebaseAdmin";

/** Validade do ticket: cobre fila/pausa/retomada sem virar link eterno. */
export const DOWNLOAD_TICKET_TTL_MS = 4 * 60 * 60 * 1000;

export type DownloadAccessReason =
  | "plus"
  | "vitalicio"
  | "base"
  | "expired"
  | "no-doc";

export interface DownloadAccessDecision {
  allowed: boolean;
  reason: DownloadAccessReason;
}

/**
 * Decisão pura a partir do doc Firestore do usuário (null = doc
 * inexistente nas duas coleções). Espelha canDownloadWithPlan do
 * cliente: vitalício/admin sempre; Plus só com assinatura ativa
 * (plano "plus" vencido NÃO baixa); base/legado/trial não baixam.
 */
export function decideDownloadAccess(
  data: Record<string, unknown> | null | undefined,
  email?: string | null,
  emailVerified?: boolean,
): DownloadAccessDecision {
  // Admin só com e-mail VERIFICADO (mesma regra do lease de telas):
  // conta criada com o e-mail de um admin sem provar posse não ganha
  // download vitalício — deriveStatus trataria o e-mail cru como admin.
  const verifiedAdminEmail =
    emailVerified === true && isAdminEmail(email) ? email : undefined;
  if (!data) {
    // Admin sem doc (conta do dono recém-criada) continua vitalício
    // pela regra do deriveStatus; qualquer outro sem doc não baixa.
    const status = deriveStatus({}, verifiedAdminEmail);
    return status.isVitalicio
      ? { allowed: true, reason: "vitalicio" }
      : { allowed: false, reason: "no-doc" };
  }
  const status = deriveStatus(data, verifiedAdminEmail);
  if (status.isVitalicio) return { allowed: true, reason: "vitalicio" };
  if (status.isPlus && status.isPremium) return { allowed: true, reason: "plus" };
  if (status.isPlus && !status.isPremium) return { allowed: false, reason: "expired" };
  return { allowed: false, reason: "base" };
}

export interface DownloadTicketClaims {
  uid: string;
  fileId: string;
  expiresAt: number;
  /** Identidade canônica do título (fallback de cópia morta) ou "". */
  identityKey?: string;
}

/**
 * Identidade canônica assinada no ticket. Sem assinar, quem tinha um
 * ticket de fileId morto trocava tmdbId/s/e/name na query e a rota
 * selecionava cópia de QUALQUER título com o mesmo ticket (auditoria
 * 2026-12-27). O nome entra porque ele alimenta a busca de cópias.
 */
export function downloadIdentityKey(identity: {
  tmdbId: number;
  type: "movie" | "tv";
  season?: number;
  episode?: number;
  name?: string;
} | null | undefined): string {
  if (!identity) return "";
  const name = encodeURIComponent(String(identity.name || "").slice(0, 160));
  return identity.type === "tv"
    ? `tv:${identity.tmdbId}:${identity.season}:${identity.episode}:${name}`
    : `movie:${identity.tmdbId}:${name}`;
}

/**
 * Payload assinado do ticket. Prefixo de domínio separa esta
 * assinatura das outras que usam o mesmo PROXY_SECRET (signProxyUrl
 * assina URLs de proxy): uma assinatura de proxy nunca vira ticket
 * e vice-versa.
 */
export function downloadTicketPayload(claims: DownloadTicketClaims): string {
  return `download-ticket:v2:${claims.uid}:${claims.fileId}:${claims.identityKey || ""}:${claims.expiresAt}`;
}

/**
 * Emite o ticket p/ uid+fileId: `exp.uidBase64url.assinatura`.
 * O uid viaja em claro (não é segredo e sozinho não libera nada) p/
 * a conferência recomputar a assinatura e p/ auditoria do log; sem o
 * PROXY_SECRET não dá p/ forjar p/ outro fileId nem estender o prazo.
 */
export function issueDownloadTicket(
  uid: string,
  fileId: string,
  now: number = Date.now(),
  identityKey = "",
): { ticket: string; expiresAt: number } {
  const expiresAt = now + DOWNLOAD_TICKET_TTL_MS;
  const sig = signProxyUrl(downloadTicketPayload({ uid, fileId, expiresAt, identityKey }));
  const uidPart = Buffer.from(uid, "utf8").toString("base64url");
  return { ticket: `${expiresAt}.${uidPart}.${sig}`, expiresAt };
}

/**
 * Valida o ticket apresentado p/ ESTE fileId: formato, vencimento e
 * assinatura (timing-safe via verifyProxySignature). Devolve os
 * claims quando válido, null quando não — quem chama não precisa
 * distinguir forjado de vencido p/ fora (401 genérico), mas o log
 * pode usar o uid de ticket válido.
 */
export function verifyDownloadTicket(
  ticket: string,
  fileId: string,
  now: number = Date.now(),
  identityKey = "",
): DownloadTicketClaims | null {
  const match = /^(\d{10,16})\.([A-Za-z0-9_-]{1,256})\.([0-9a-f]{64})$/.exec(
    String(ticket || "").trim(),
  );
  if (!match) return null;
  const expiresAt = Number(match[1]);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;
  let uid = "";
  try {
    uid = Buffer.from(match[2], "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!uid) return null;
  const ok = verifyProxySignature(
    downloadTicketPayload({ uid, fileId, expiresAt, identityKey }),
    match[3],
  );
  return ok ? { uid, fileId, expiresAt, identityKey } : null;
}

export type DownloadAuthResult =
  | { ok: true; uid: string; via: "ticket" | "bearer"; reason: DownloadAccessReason | "ticket" }
  | { ok: false; status: number; code: string; error: string };

const authRequired = (): DownloadAuthResult => ({
  ok: false,
  status: 401,
  code: "AUTH_REQUIRED",
  error: "Faça login para baixar.",
});
const plusRequired = (): DownloadAuthResult => ({
  ok: false,
  status: 403,
  code: "PLUS_REQUIRED",
  error: "Download é exclusivo do Plano Plus ou vitalício.",
});
const authUnavailable = (): DownloadAuthResult => ({
  ok: false,
  status: 503,
  code: "DOWNLOAD_AUTH_UNAVAILABLE",
  error: "Não foi possível confirmar seu plano agora. Tente de novo em instantes.",
});

/** Bearer Firebase do header (mesmo formato das outras rotas). */
export function bearerTokenOf(req: any): string {
  const header = req?.header?.("authorization") || req?.header?.("Authorization") || "";
  return typeof header === "string" && header.toLowerCase().startsWith("bearer ")
    ? header.slice(7).trim()
    : "";
}

/** Doc bom reaproveitado sem reler (download repetido/segmentos). */
export const DOWNLOAD_PLAN_CACHE_TTL_MS = 5 * 60 * 1000;
/** Último doc bom ainda prova Plus/vitalício se o Firestore cair/quota. */
export const DOWNLOAD_PLAN_STALE_MS = 24 * 60 * 60 * 1000;
/** Após erro de leitura, não martela o Firestore a cada retry. */
export const DOWNLOAD_PLAN_ERROR_BACKOFF_MS = 5 * 60 * 1000;

interface DownloadPlanCacheEntry {
  data: Record<string, unknown> | null;
  at: number;
  errorAt: number;
  inflight: Promise<DownloadAuthResult> | null;
}
const downloadPlanCache = new Map<string, DownloadPlanCacheEntry>();

function resultFromPlanData(
  uid: string,
  data: Record<string, unknown> | null,
  email?: string | null,
  emailVerified?: boolean,
): DownloadAuthResult {
  const decision = decideDownloadAccess(data, email, emailVerified);
  return decision.allowed
    ? { ok: true, uid, via: "bearer", reason: decision.reason }
    : plusRequired();
}

/**
 * Decide pelo doc do usuário: `usuarios` é o padrão; legado que só
 * existe em `users` decide lá (mesma regra de pagamentos/trial).
 * Banco indisponível/erro de leitura fecha com 503 próprio — nunca
 * libera no escuro, nunca diz "sem Plus" p/ quem talvez seja Plus.
 * Exceções provadas: admin verificado não precisa do doc; Plus/
 * vitalício já lido neste processo usa o último doc bom (≤24h) se a
 * leitura falhar — o vencimento é rederivado, então Plus que venceu
 * no meio não continua baixando pelo cache.
 */
async function decideForUser(uid: string, email?: string | null, emailVerified?: boolean): Promise<DownloadAuthResult> {
  // Dono/admin verificado: a regra já decide sem doc. Ler o Firestore
  // antes só fazia a quota estourada travar quem tem direito vitalício
  // (Harry Potter E2 preso em "Servidor respondeu 503" em 2026-12-26).
  if (emailVerified === true && isAdminEmail(email)) {
    return { ok: true, uid, via: "bearer", reason: "vitalicio" };
  }
  const now = Date.now();
  let entry = downloadPlanCache.get(uid);
  if (entry && now - entry.at < DOWNLOAD_PLAN_CACHE_TTL_MS) {
    const cached = resultFromPlanData(uid, entry.data, email, emailVerified);
    // Só o permitido usa o atalho: negado relê (upgrade acabou de
    // acontecer não pode ficar preso no cache por 5min).
    if (cached.ok) return cached;
  }
  if (entry?.errorAt && now - entry.errorAt < DOWNLOAD_PLAN_ERROR_BACKOFF_MS) {
    if (entry.at && now - entry.at <= DOWNLOAD_PLAN_STALE_MS) {
      const stale = resultFromPlanData(uid, entry.data, email, emailVerified);
      if (stale.ok) return stale;
    }
    return authUnavailable();
  }
  if (entry?.inflight) return entry.inflight;
  if (!entry) {
    if (downloadPlanCache.size >= 5000) {
      const oldest = downloadPlanCache.keys().next().value;
      if (oldest) downloadPlanCache.delete(oldest);
    }
    entry = { data: null, at: 0, errorAt: 0, inflight: null };
    downloadPlanCache.set(uid, entry);
  }
  const current = entry;
  current.inflight = (async (): Promise<DownloadAuthResult> => {
    try {
      const db = getAdminDb();
      if (!db) throw new Error("Firebase Admin não inicializado (db = null)");
      let snap = await db.collection("usuarios").doc(uid).get();
      if (!snap.exists) {
        const legacy = await db.collection("users").doc(uid).get();
        if (legacy.exists) snap = legacy;
      }
      current.data = snap.exists ? snap.data() : null;
      current.at = Date.now();
      current.errorAt = 0;
      return resultFromPlanData(uid, current.data, email, emailVerified);
    } catch (err) {
      current.errorAt = Date.now();
      console.warn("[downloadAccess] Falha ao confirmar plano:", (err as any)?.message || err);
      if (current.at && Date.now() - current.at <= DOWNLOAD_PLAN_STALE_MS) {
        const stale = resultFromPlanData(uid, current.data, email, emailVerified);
        if (stale.ok) return stale;
      }
      return authUnavailable();
    } finally {
      current.inflight = null;
    }
  })();
  return current.inflight;
}

/**
 * Autoriza a EMISSÃO de ticket (POST /api/download-ticket): só Bearer
 * Firebase válido de Plus ativo/vitalício. Sem login = 401 (guest não
 * baixa), sem plano = 403 PLUS_REQUIRED.
 */
export async function authorizeDownloadTicketIssue(req: any): Promise<DownloadAuthResult> {
  const token = bearerTokenOf(req);
  if (!token) return authRequired();
  const user = await verifyFirebaseUserToken(token).catch(() => null);
  if (!user?.uid) return authRequired();
  return decideForUser(user.uid, user.email, user.emailVerified);
}

/**
 * Autoriza o GET /api/download de um fileId: ticket válido amarrado
 * ao arquivo (navegador/TV, retomada Range) OU Bearer de quem tem
 * direito (fetch nativo/API). Ticket inválido/vencido com Bearer
 * válido ainda passa pelo Bearer; sem nenhum dos dois, 401.
 */
export async function authorizeDownloadRequest(
  req: any,
  fileId: string,
  identityKey = "",
): Promise<DownloadAuthResult> {
  const ticket = typeof req?.query?.ticket === "string" ? req.query.ticket : "";
  if (ticket) {
    const claims = verifyDownloadTicket(ticket, fileId, Date.now(), identityKey);
    if (claims) return { ok: true, uid: claims.uid, via: "ticket", reason: "ticket" };
    if (!bearerTokenOf(req)) {
      return {
        ok: false,
        status: 401,
        code: "DOWNLOAD_TICKET_INVALID",
        error: "Link de download expirado. Toque em baixar novamente.",
      };
    }
  }
  return authorizeDownloadTicketIssue(req);
}
