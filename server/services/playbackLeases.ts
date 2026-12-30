/**
 * playbackLeases.ts — limite de TELAS SIMULTÂNEAS (reproduções), não de
 * aparelhos logados. Pedido do dono: conta básica logada em celular +
 * notebook + TV livre; só a 2ª reprodução simultânea na mesma conta é
 * barrada. Login/registro de dispositivo NÃO passa por aqui.
 *
 * Desenho:
 *  - Coleção `playback_leases/{uid}` só via Admin SDK (o catch-all das
 *    firestore.rules já nega cliente; nenhuma regra nova é necessária
 *    nem deve ser publicada p/ isto).
 *  - Um doc por conta com o mapa de leases; acquire/heartbeat/release/
 *    takeover rodam em transação lendo usuário (usuarios/users legado)
 *    + leases, podando expirados na mesma transação.
 *  - Lease = uma abertura de reprodução (VOD streaming, Live ou cast
 *    dos Detalhes). O limite conta APARELHOS distintos (deviceId
 *    persistente do deviceSessionService): abas, reload e VOD+Live no
 *    mesmo aparelho não se autobloqueiam. Pausado com player aberto
 *    segura o lease (takeover resolve o aparelho esquecido).
 *  - Plus (decisão do dono 2026-12-17): 2 telas simultâneas SÓ em
 *    perfis diferentes — perfil 1 num aparelho + perfil 2 em outro
 *    (até o mesmo conteúdo) libera; 2 plays no MESMO perfil bloqueia
 *    como base. Base/legado/teste: 1 tela, perfil diferente não
 *    libera segunda (perfil já criado não vira brecha). Kids conta
 *    como perfil. Troca de perfil no mesmo aparelho renova o lease
 *    sem virar segunda tela nem se autobloquear.
 *  - Heartbeat 25s, TTL 75s: fechar/parar libera no release
 *    (best-effort) ou em até ~75s pelo vencimento.
 *  - FAIL-OPEN: erro de Firestore/rede nunca bloqueia reprodução —
 *    só bloqueia a prova positiva (409 SCREEN_LIMIT com os aparelhos
 *    ativos rotulados). Enforcement é do cliente honesto (as rotas de
 *    stream não têm auth/DRM): quem modificar o cliente contorna; o
 *    objetivo é barrar o compartilhamento casual, não DRM.
 */
import { randomUUID } from "node:crypto";
import { deriveStatus, isAdminEmail } from "../../src/utils/subscriptionStatus";
import { bearerTokenOf } from "./downloadAccess";
import { verifyFirebaseUserToken } from "../middlewares/requireAdminAuth";
import { getAdminDb } from "../firebaseAdmin";

// ── Limites por plano: ÚNICO lugar de configuração ──────────────────
// Base/legado/trial = 1, Plus = 2 em perfis diferentes e vitalício
// sem limite de telas (decisões do dono 2026-12-17: vitalício
// "acessa tudo"). Admin também sem limite. Trocar aqui muda tudo,
// sem tocar em cliente nem em rota.
export const SCREEN_LIMIT_BASE = 1;
export const SCREEN_LIMIT_PLUS = 2;
/** null = sem limite de telas simultâneas. */
export const SCREEN_LIMIT_VITALICIO: number | null = null;
/** Heartbeat do cliente (ele lê da resposta; isto é a fonte). */
export const PLAYBACK_LEASE_HEARTBEAT_MS = 25_000;
/** Sem heartbeat por este prazo, o lease expira e a tela libera. */
export const PLAYBACK_LEASE_TTL_MS = 75_000;
/** Teto de leases guardados por aparelho (abas abertas em excesso). */
export const PLAYBACK_LEASES_PER_DEVICE_MAX = 8;

export type PlaybackLeaseKind = "vod" | "live" | "cast";

/**
 * Cache do plano por uid (quota Firestore, auditoria 2026-12-27):
 * heartbeat a cada 25s lia o doc do usuário + o doc de leases =
 * 288 leituras/h por espectador. O plano só muda em pagamento/
 * vencimento: acquire/takeover leem fresco e primam o cache;
 * heartbeat/release usam o cache por até 5min (release nem precisa
 * de plano). Mudança de plano no meio do play vale em ≤5min ou na
 * próxima abertura. Por processo (2 workers = 2 caches, sem custo).
 */
export const LEASE_PLAN_CACHE_TTL_MS = 5 * 60 * 1000;
const leasePlanCache = new Map<string, { limit: number | null; plan: ScreenPlan; distinctProfiles: boolean; at: number }>();
export function cachedLeasePlan(uid: string, now: number) {
  const hit = leasePlanCache.get(uid);
  return hit && now - hit.at < LEASE_PLAN_CACHE_TTL_MS ? hit : null;
}
export function primeLeasePlan(uid: string, value: { limit: number | null; plan: ScreenPlan; distinctProfiles: boolean }, now: number) {
  if (leasePlanCache.size > 5000) leasePlanCache.clear();
  leasePlanCache.set(uid, { ...value, at: now });
}
export type ScreenPlan = "base" | "plus" | "vitalicio" | "admin";

export interface PlaybackLease {
  leaseId: string;
  deviceId: string;
  sessionId: string;
  /** Rótulo amigável do aparelho ("Celular Android (Chrome)", "Smart TV"…). */
  label: string;
  deviceType: string;
  profileId: string;
  /** Nome do perfil p/ o overlay nomear quem está tocando. */
  profileName: string;
  kind: PlaybackLeaseKind;
  startedAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

export type LeaseMap = Record<string, PlaybackLease>;

/**
 * Limite a partir do doc do usuário (null = sem doc nas duas
 * coleções). Mesma leitura de plano do downloadAccess (deriveStatus):
 * Plus só conta com assinatura ativa; Plus vencido volta p/ base.
 * Admin (e-mail da lista) não tem limite (null).
 */
export function screenLimitForUser(
  data: Record<string, unknown> | null | undefined,
  email?: string | null,
  emailVerified?: boolean,
): { limit: number | null; plan: ScreenPlan; distinctProfiles: boolean } {
  // Admin sem limite só com e-mail VERIFICADO: conta criada com o
  // e-mail de um admin (sem provar posse) não ganha tela infinita.
  // O e-mail não verificado também não vai p/ deriveStatus, que
  // trataria admin como vitalício pelo mesmo caminho.
  const verifiedAdmin = emailVerified === true && isAdminEmail(email);
  if (verifiedAdmin) return { limit: null, plan: "admin", distinctProfiles: false };
  const status = deriveStatus(data || {}, verifiedAdmin ? email : undefined);
  if (status.isVitalicio) {
    return { limit: SCREEN_LIMIT_VITALICIO, plan: "vitalicio", distinctProfiles: false };
  }
  if (status.isPlus && status.isPremium) {
    // Plus: 2 telas só em perfis diferentes (decisão do dono).
    return { limit: SCREEN_LIMIT_PLUS, plan: "plus", distinctProfiles: true };
  }
  return { limit: SCREEN_LIMIT_BASE, plan: "base", distinctProfiles: false };
}

/**
 * Perfil normalizado p/ comparar leases: vazio/legado "default" =
 * perfil padrão "principal" (cliente antigo sem profileId conta
 * como Principal, nunca como perfil curinga).
 */
export function normalizeLeaseProfileId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim().slice(0, 64) : "";
  return !id || id === "default" ? "principal" : id;
}

/** Remove leases vencidos (expiresAt <= now) e entradas malformadas. */
export function pruneExpiredLeases(leases: LeaseMap, now: number): LeaseMap {
  const next: LeaseMap = {};
  for (const [id, lease] of Object.entries(leases || {})) {
    if (!lease || typeof lease !== "object") continue;
    if (typeof lease.deviceId !== "string" || !lease.deviceId) continue;
    if (typeof lease.expiresAt !== "number" || lease.expiresAt <= now) continue;
    next[id] = lease;
  }
  return next;
}

/** Aparelhos distintos com lease vivo, do mais antigo p/ o mais novo. */
export function activeLeaseDevices(leases: LeaseMap): Array<{
  deviceId: string;
  label: string;
  deviceType: string;
  profileId: string;
  profileName: string;
  kind: PlaybackLeaseKind;
  startedAt: number;
  lastSeenAt: number;
}> {
  const byDevice = new Map<string, PlaybackLease>();
  for (const lease of Object.values(leases || {})) {
    const current = byDevice.get(lease.deviceId);
    if (!current || lease.lastSeenAt > current.lastSeenAt) {
      byDevice.set(lease.deviceId, lease);
    }
  }
  return [...byDevice.values()]
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((lease) => ({
      deviceId: lease.deviceId,
      label: lease.label || "Outro aparelho",
      deviceType: lease.deviceType || "mobile",
      profileId: normalizeLeaseProfileId(lease.profileId),
      profileName: lease.profileName || "",
      kind: lease.kind,
      startedAt: lease.startedAt,
      lastSeenAt: lease.lastSeenAt,
    }));
}

export type LeaseBlockReason = "limit" | "same-profile";

export interface LeaseAcquireDecision {
  allowed: boolean;
  /** Por que bloqueou (null quando liberou): teto ou mesmo perfil. */
  reason: LeaseBlockReason | null;
  /** Mapa resultante (já podado; gravar mesmo quando bloqueado só se mudou). */
  leases: LeaseMap;
  lease: PlaybackLease | null;
  /** Aparelhos ativos de OUTROS devices (p/ o overlay rotular). */
  activeDevices: ReturnType<typeof activeLeaseDevices>;
  /** Aparelhos encerrados pelo takeover explícito. */
  revokedDeviceIds: string[];
}

/**
 * Decisão pura de acquire/heartbeat/takeover:
 *  - mesmo deviceId sempre entra (renova o lease da sessão ou cria
 *    outro p/ outra aba/VOD+Live) sem contar tela nova — inclusive
 *    trocando de perfil no mesmo aparelho;
 *  - aparelho novo entra se aparelhos distintos < limite E, no Plus
 *    (distinctProfiles), nenhum outro aparelho está no mesmo perfil;
 *  - exceção do mesmo aparelho no Plus: abrir/trocar p/ um perfil que
 *    OUTRO aparelho já está tocando bloqueia (não é autobloqueio, é a
 *    2ª tela no mesmo perfil) — renovação do lease que já estava
 *    naquele perfil nunca é revogada por esta regra;
 *  - takeover explícito encerra primeiro quem está no mesmo perfil,
 *    depois os mais antigos, até caber;
 *  - sem takeover e sem vaga: bloqueado, mapa só podado.
 * `candidate` é o lease novo/renovado já montado por quem chama
 * (leaseId UUID do servidor ou o da sessão conhecida).
 */
export function decideLeaseAcquire(input: {
  leases: LeaseMap;
  candidate: PlaybackLease;
  limit: number | null;
  distinctProfiles?: boolean;
  takeover: boolean;
  now: number;
}): LeaseAcquireDecision {
  const pruned = pruneExpiredLeases(input.leases, input.now);
  const candidate = {
    ...input.candidate,
    profileId: normalizeLeaseProfileId(input.candidate.profileId),
  };
  // Conflito e takeover percorrem TODOS os leases vivos de outros
  // aparelhos, nunca 1 lease deduplicado por aparelho: um aparelho
  // com 2 leases (abas em perfis diferentes) escondia o lease mais
  // antigo atrás do mais recente e liberava a 2ª tela no mesmo
  // perfil (e o takeover revogava o aparelho errado, deixando o
  // conflito vivo). O teto segue contando APARELHOS distintos.
  const allLeases = Object.values(pruned);
  const ownDeviceActive = allLeases.some((l) => l.deviceId === candidate.deviceId);
  const otherLeases = allLeases.filter((l) => l.deviceId !== candidate.deviceId);
  const otherDeviceIds = [...new Set(otherLeases.map((l) => l.deviceId))];
  const deviceCount = otherDeviceIds.length + (ownDeviceActive ? 1 : 0);
  const sameProfileOtherLeases = input.distinctProfiles
    ? otherLeases.filter(
        (l) => normalizeLeaseProfileId(l.profileId) === candidate.profileId,
      )
    : [];
  const sameProfileDeviceIds = new Set(sameProfileOtherLeases.map((l) => l.deviceId));
  // Rótulo p/ o overlay: 1 entrada por aparelho, mas o lease
  // representativo prefere o do perfil em conflito (senão o aviso
  // nomeava o perfil da aba mais recente, não o que barra).
  const otherDevices: ReturnType<typeof activeLeaseDevices> = otherDeviceIds
    .map((deviceId) => {
      const leasesOfDevice = otherLeases.filter((l) => l.deviceId === deviceId);
      const conflicting = leasesOfDevice.filter((l) => sameProfileOtherLeases.includes(l));
      const pool = conflicting.length > 0 ? conflicting : leasesOfDevice;
      const representative = [...pool].sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0];
      return {
        deviceId,
        label: representative.label || "Outro aparelho",
        deviceType: representative.deviceType || "mobile",
        profileId: normalizeLeaseProfileId(representative.profileId),
        profileName: representative.profileName || "",
        kind: representative.kind,
        startedAt: Math.min(...leasesOfDevice.map((l) => l.startedAt)),
        lastSeenAt: representative.lastSeenAt,
      };
    })
    .sort((a, b) => a.startedAt - b.startedAt);
  // Renovação do lease que já tocava neste perfil: nunca revoga.
  const existing = pruned[candidate.leaseId];
  const isRenewalSameProfile = !!existing &&
    existing.deviceId === candidate.deviceId &&
    normalizeLeaseProfileId(existing.profileId) === candidate.profileId;
  const profileConflict = sameProfileOtherLeases.length > 0 && !isRenewalSameProfile;

  const grant = (base: LeaseMap, revokedDeviceIds: string[]): LeaseAcquireDecision => {
    const leases: LeaseMap = { ...base, [candidate.leaseId]: candidate };
    // Teto por aparelho: mantém os mais recentes deste device.
    const own = Object.values(leases)
      .filter((l) => l.deviceId === candidate.deviceId)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt);
    for (const extra of own.slice(PLAYBACK_LEASES_PER_DEVICE_MAX)) {
      delete leases[extra.leaseId];
    }
    return {
      allowed: true, reason: null, leases, lease: candidate,
      activeDevices: otherDevices, revokedDeviceIds,
    };
  };

  const blocked = (reason: LeaseBlockReason): LeaseAcquireDecision => ({
    allowed: false,
    reason,
    leases: pruned,
    lease: null,
    activeDevices: otherDevices,
    revokedDeviceIds: [],
  });

  if (input.limit === null) return grant(pruned, []);
  if (ownDeviceActive && !profileConflict) return grant(pruned, []);
  if (!ownDeviceActive && !profileConflict && deviceCount < input.limit) {
    return grant(pruned, []);
  }

  if (input.takeover) {
    // Encerra primeiro todo aparelho com lease vivo no mesmo perfil
    // (é ele que barra no Plus), depois os mais antigos, até abrir
    // vaga p/ este aparelho. otherDevices já vem do mais antigo
    // (startedAt do lease mais velho de cada aparelho).
    const ordered = [
      ...otherDevices.filter((d) => sameProfileDeviceIds.has(d.deviceId)),
      ...otherDevices.filter((d) => !sameProfileDeviceIds.has(d.deviceId)),
    ];
    const revokedIds = new Set<string>();
    let keptDevices = otherDeviceIds.length;
    for (const device of ordered) {
      const stillConflict = [...sameProfileDeviceIds].some(
        (deviceId) => !revokedIds.has(deviceId),
      );
      if (!stillConflict && (ownDeviceActive || keptDevices < input.limit)) break;
      revokedIds.add(device.deviceId);
      keptDevices -= 1;
    }
    const kept: LeaseMap = {};
    for (const [id, lease] of Object.entries(pruned)) {
      if (!revokedIds.has(lease.deviceId)) kept[id] = lease;
    }
    return grant(kept, [...revokedIds]);
  }

  return blocked(profileConflict ? "same-profile" : "limit");
}

/**
 * Mapa resultante idêntico ao gravado (mesmas chaves, mesmos objetos
 * de lease): poda/release/409 que não muda nada não escreve no
 * Firestore à toa. Objetos vêm por referência de pruneExpiredLeases,
 * então identidade basta — lease renovado é objeto novo.
 */
export function leaseMapUnchanged(before: LeaseMap, after: LeaseMap): boolean {
  const beforeKeys = Object.keys(before || {});
  if (beforeKeys.length !== Object.keys(after || {}).length) return false;
  return beforeKeys.every((id) => after[id] === before[id]);
}

/** Release puro: remove o lease se ele é deste aparelho. */
export function decideLeaseRelease(
  leases: LeaseMap,
  leaseId: string,
  deviceId: string,
  now: number,
): LeaseMap {
  const next = pruneExpiredLeases(leases, now);
  const lease = next[leaseId];
  if (lease && lease.deviceId === deviceId) delete next[leaseId];
  return next;
}

// ── Camada Firestore/HTTP ────────────────────────────────────────────

const cleanText = (value: unknown, max: number): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

export interface LeaseRequestBody {
  deviceId: string;
  sessionId: string;
  leaseId: string;
  label: string;
  deviceType: string;
  profileId: string;
  /** Nome do perfil p/ o overlay nomear quem está tocando. */
  profileName: string;
  kind: PlaybackLeaseKind;
  takeover: boolean;
}

export function parseLeaseRequestBody(body: any): LeaseRequestBody | null {
  const deviceId = cleanText(body?.deviceId, 128);
  if (!deviceId) return null;
  const kindRaw = cleanText(body?.kind, 16);
  const kind: PlaybackLeaseKind =
    kindRaw === "live" || kindRaw === "cast" ? kindRaw : "vod";
  const typeRaw = cleanText(body?.deviceType, 16);
  return {
    deviceId,
    sessionId: cleanText(body?.sessionId, 128),
    leaseId: cleanText(body?.leaseId, 128),
    label: cleanText(body?.label, 80) || "Aparelho",
    deviceType: ["mobile", "desktop", "tv", "tablet"].includes(typeRaw) ? typeRaw : "mobile",
    // Vazio/legado segue vazio até a transação: normalizar aqui p/
    // "principal" fazia cliente antigo (sem profileId) sobrescrever
    // o lease de Kids/2º perfil no heartbeat e levar 409 à toa.
    // Quem resolve é o candidato, com o ownExisting em mãos.
    profileId: cleanText(body?.profileId, 64),
    profileName: cleanText(body?.profileName, 40),
    kind,
    takeover: body?.takeover === true,
  };
}

export type LeaseOperation = "acquire" | "heartbeat" | "release" | "takeover";

export interface LeaseHttpResult {
  status: number;
  body: Record<string, unknown>;
}

const failOpen = (): LeaseHttpResult => ({
  status: 200,
  body: {
    success: true,
    failOpen: true,
    leaseId: null,
    heartbeatMs: PLAYBACK_LEASE_HEARTBEAT_MS,
    ttlMs: PLAYBACK_LEASE_TTL_MS,
  },
});

/**
 * Executa a operação p/ o usuário autenticado. Transação lê usuário +
 * leases e grava o mapa resultante. Qualquer erro de Firestore vira
 * fail-open (200 sem lease): nunca bloquear por falha nossa.
 * Heartbeat de lease desconhecido/revogado tenta readquirir sem
 * takeover: se a vaga segue ocupada por outro aparelho, 409
 * LEASE_REVOKED (o cliente pausa com overlay retomável); se liberou,
 * renova em silêncio (reload/bfcache/sono do aparelho).
 */
export async function runPlaybackLeaseOperation(
  operation: LeaseOperation,
  uid: string,
  email: string | null | undefined,
  input: LeaseRequestBody,
  now: number = Date.now(),
  emailVerified?: boolean,
): Promise<LeaseHttpResult> {
  try {
    const db = getAdminDb();
    if (!db) return failOpen();
    const leaseRef = db.collection("playback_leases").doc(uid);

    const outcome = await db.runTransaction(async (transaction: any) => {
      // Plano decide no servidor, do doc real (usuarios; legado users)
      // — mas heartbeat/release não relêem o doc do usuário a cada
      // 25s (quota): release dispensa plano e heartbeat usa o cache
      // primado no acquire (≤5min). Sem cache, lê fresco como antes.
      const cachedPlan = operation === "heartbeat" ? cachedLeasePlan(uid, now) : null;
      let userSnap: any = null;
      if (operation !== "release" && !cachedPlan) {
        userSnap = await transaction.get(db.collection("usuarios").doc(uid));
        if (!userSnap.exists) {
          const legacy = await transaction.get(db.collection("users").doc(uid));
          if (legacy.exists) userSnap = legacy;
        }
      }
      const leaseSnap = await transaction.get(leaseRef);
      const stored: LeaseMap =
        leaseSnap.exists && leaseSnap.data()?.leases && typeof leaseSnap.data().leases === "object"
          ? leaseSnap.data().leases
          : {};

      if (operation === "release") {
        const next = decideLeaseRelease(stored, input.leaseId, input.deviceId, now);
        // Release que não remove nada (lease já fora/expirado/alheio)
        // não escreve: doc pequeno, mas é escrita à toa a cada fechar.
        if (!leaseMapUnchanged(stored, next)) {
          transaction.set(leaseRef, { leases: next, updatedAt: now });
        }
        return { kind: "released" as const };
      }

      const resolvedPlan = cachedPlan || screenLimitForUser(
        userSnap?.exists ? userSnap.data() : null,
        email,
        emailVerified,
      );
      if (!cachedPlan) primeLeasePlan(uid, resolvedPlan, now);
      const { limit, plan, distinctProfiles } = resolvedPlan;
      const pruned = pruneExpiredLeases(stored, now);
      const existing = input.leaseId ? pruned[input.leaseId] : undefined;
      const ownExisting =
        existing && existing.deviceId === input.deviceId ? existing : undefined;
      // Perfil não informado (vazio/legado "default", cliente antigo)
      // preserva o do lease que está renovando; sem lease conhecido,
      // normaliza p/ Principal. Informado de verdade ("principal",
      // Kids, 2º perfil) sempre vence — troca de perfil é explícita.
      const requestedProfileId =
        input.profileId && input.profileId !== "default"
          ? input.profileId
          : ownExisting?.profileId;
      const candidate: PlaybackLease = {
        // leaseId é sempre do servidor: renova o conhecido desta
        // sessão/aparelho ou gera UUID novo (cliente nunca cunha).
        leaseId: ownExisting?.leaseId || randomUUID(),
        deviceId: input.deviceId,
        sessionId: input.sessionId || ownExisting?.sessionId || "",
        label: input.label,
        deviceType: input.deviceType,
        profileId: normalizeLeaseProfileId(requestedProfileId),
        profileName: input.profileName || ownExisting?.profileName || "",
        kind: input.kind,
        startedAt: ownExisting?.startedAt || now,
        lastSeenAt: now,
        expiresAt: now + PLAYBACK_LEASE_TTL_MS,
      };
      const decision = decideLeaseAcquire({
        leases: stored,
        candidate,
        limit,
        distinctProfiles,
        takeover: operation === "takeover" || input.takeover,
        now,
      });
      // Grava só quando o mapa muda (poda inclusive): 409 repetido do
      // 2º aparelho não vira escrita a cada tentativa/heartbeat.
      // Heartbeat do próprio lease com >40s de TTL restante também
      // não grava (quota de escrita): o próximo heartbeat (25s)
      // renova com folga antes dos 75s — metade das escritas.
      const heartbeatFreshEnough = operation === "heartbeat" && ownExisting
        && decision.allowed && ownExisting.expiresAt - now > 40_000;
      if (!heartbeatFreshEnough && !leaseMapUnchanged(stored, decision.leases)) {
        transaction.set(leaseRef, { leases: decision.leases, updatedAt: now });
      }
      return { kind: "decision" as const, decision, limit, plan, distinctProfiles };
    });

    if (outcome.kind === "released") {
      return { status: 200, body: { success: true, released: true } };
    }
    const { decision, limit, plan, distinctProfiles } = outcome;
    if (!decision.allowed) {
      return {
        status: 409,
        body: {
          success: false,
          code: operation === "heartbeat" ? "LEASE_REVOKED" : "SCREEN_LIMIT",
          error: decision.reason === "same-profile"
            ? "Este perfil já está assistindo em outro aparelho."
            : "Sua conta já está assistindo em outro aparelho.",
          reason: decision.reason,
          limit,
          plan,
          distinctProfiles,
          // Só rótulos: deviceId/leaseId alheios não vazam p/ o cliente.
          active: decision.activeDevices.map((d) => ({
            label: d.label,
            deviceType: d.deviceType,
            profileName: d.profileName,
            kind: d.kind,
            startedAt: d.startedAt,
          })),
          heartbeatMs: PLAYBACK_LEASE_HEARTBEAT_MS,
          ttlMs: PLAYBACK_LEASE_TTL_MS,
        },
      };
    }
    return {
      status: 200,
      body: {
        success: true,
        leaseId: decision.lease?.leaseId || null,
        limit,
        plan,
        distinctProfiles,
        expiresAt: decision.lease?.expiresAt || null,
        heartbeatMs: PLAYBACK_LEASE_HEARTBEAT_MS,
        ttlMs: PLAYBACK_LEASE_TTL_MS,
      },
    };
  } catch (err) {
    // Log sem dados sensíveis: só a mensagem do erro, sem uid/token.
    console.warn("[playbackLeases] Falha (fail-open):", (err as any)?.message || err);
    return failOpen();
  }
}

/**
 * Handler HTTP compartilhado: exige Bearer Firebase válido (401 sem
 * ele — o cliente trata qualquer não-409 como fail-open e segue
 * tocando; só o 409 prova limite). Guest tem conta própria (uid
 * próprio) e passa pelo mesmo caminho.
 */
export async function handlePlaybackLeaseRequest(
  operation: LeaseOperation,
  req: any,
  res: any,
): Promise<void> {
  const token = bearerTokenOf(req);
  const user = token ? await verifyFirebaseUserToken(token).catch(() => null) : null;
  if (!user?.uid) {
    res.status(401).json({ success: false, code: "AUTH_REQUIRED", error: "Faça login para assistir." });
    return;
  }
  const input = parseLeaseRequestBody(req?.body);
  if (!input) {
    res.status(400).json({ success: false, code: "DEVICE_REQUIRED", error: "Aparelho não identificado." });
    return;
  }
  const result = await runPlaybackLeaseOperation(
    operation, user.uid, user.email, input, Date.now(), user.emailVerified,
  );
  res.status(result.status).json(result.body);
}

/**
 * Admin: quem está com player aberto agora (lease vivo), por uid.
 * Só rótulos — leaseId/sessionId nunca saem. Lease pausado conta
 * (player aberto segura a tela); presença de navegação NÃO entra.
 */
export interface AdminPlaybackNowDevice {
  deviceId: string;
  label: string;
  deviceType: string;
  profileName: string;
  kind: PlaybackLeaseKind;
  startedAt: number;
  lastSeenAt: number;
}
export function summarizeAdminPlaybackNow(
  docs: Array<{ uid: string; leases?: unknown }>,
  now: number = Date.now(),
): Record<string, AdminPlaybackNowDevice[]> {
  const byUid: Record<string, AdminPlaybackNowDevice[]> = {};
  for (const doc of docs || []) {
    if (!doc?.uid || !doc.leases || typeof doc.leases !== "object") continue;
    const alive = pruneExpiredLeases(doc.leases as LeaseMap, now);
    const devices = activeLeaseDevices(alive).map((d) => ({
      deviceId: d.deviceId,
      label: d.label,
      deviceType: d.deviceType,
      profileName: d.profileName,
      kind: d.kind,
      startedAt: d.startedAt,
      lastSeenAt: d.lastSeenAt,
    }));
    if (devices.length) byUid[doc.uid] = devices;
  }
  return byUid;
}
export async function fetchAdminPlaybackNow(now: number = Date.now()) {
  const db = getAdminDb();
  if (!db) return { available: false, byUid: {} as Record<string, AdminPlaybackNowDevice[]> };
  // Lease vivo expira em 75s e toda escrita carimba updatedAt:
  // janela de 3min cobre heartbeat que pulou escrita por TTL fresco.
  const snap = await db.collection("playback_leases")
    .where("updatedAt", ">=", now - 3 * 60_000).get();
  const docs = snap.docs.map((d: any) => ({ uid: d.id, leases: d.data()?.leases }));
  return { available: true, byUid: summarizeAdminPlaybackNow(docs, now) };
}
