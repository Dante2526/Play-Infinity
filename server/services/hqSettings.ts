/**
 * hqSettings.ts — controle admin do HQ Now (liga/desliga + domínios).
 *
 * Config mora em Firestore `system_settings/hq_settings`
 * ({ enabled, trialEnabled, siteUrl, graphqlUrl, jonEnabled,
 * mangaEnabled, jonSiteUrl, mangaSiteUrl, updatedAt, updatedBy }),
 * lida pelo
 * servidor com cache curto (60s; era 15s e ajudava a drenar a quota de leituras) e FAIL-OPEN: doc ausente, Firestore
 * fora/sem credencial ou timeout = HQ ligado nos domínios padrão/env —
 * erro nosso nunca derruba os quadrinhos de quem pagou. Só um
 * `enabled:false` lido de verdade desliga (rotas /api/hq/* = 503
 * HQ_DISABLED honesto, ver hqRoutes.ts).
 *
 * Domínio salvo vale sem deploy: ao carregar/atualizar, o serviço
 * aplica siteUrl/graphqlUrl em process.env.HQ_NOW_SITE_URL /
 * HQ_NOW_GRAPHQL_URL — é de lá que hqNow.ts lê a cada chamada
 * (hqSiteUrl()/hqGraphqlUrl()), inclusive a allowlist de host de
 * imagem. Campo null/ausente restaura o env original do processo (ou
 * o padrão embutido). Troca de domínio limpa os caches de metadados/
 * capas do hqNow (URL upstream velha não pode sobreviver à troca);
 * o cache de imagens em disco se auto-invalida pela URL guardada.
 */
import fs from "fs";
import path from "path";
import { getAdminDb } from "../firebaseAdmin";
import { hqNowService } from "./hqNow";
import { hqProvidersService } from "./hqProviders";

// Mesmos padrões embutidos do hqNow.ts (DEFAULT_SITE_URL /
// DEFAULT_GRAPHQL_URL) — duplicados aqui pra não acoplar neste arquivo
// que outro agente está otimizando; se o padrão mudar lá, mudar aqui.
const HQ_DEFAULT_SITE_URL = "https://hq-now.com";
const HQ_DEFAULT_GRAPHQL_URL = "https://admin.hq-now.com/graphql";
// Mesmos padrões de hqProviders.ts (DEFAULT_JON/MANGA_SITE_URL).
const JON_DEFAULT_SITE_URL = "https://jondomingues.com";
const MANGA_DEFAULT_SITE_URL = "https://mangalivre.to";
const KAMI_DEFAULT_SITE_URL = "https://leitor.kamisama.com.br";
const ORANGE_DEFAULT_SITE_URL = "https://orangemanga.com";
const OXE_DEFAULT_SITE_URL = "https://oxeanimes.com.br";
const KITSUNE_DEFAULT_SITE_URL = "https://kitsuneyako.com";
const FLIX_DEFAULT_SITE_URL = "https://mangaflix.net";

export const HQ_SETTINGS_DOC = "hq_settings"; // system_settings/hq_settings
const SETTINGS_TTL_MS = 60 * 1000;
// Falha de leitura (quota estourada etc.): não re-tentar a cada TTL —
// backoff igual ao firestoreDocCache, servindo último valor/padrões.
const ERROR_BACKOFF_MS = 5 * 60 * 1000;
const READ_TIMEOUT_MS = 2500;
const WRITE_TIMEOUT_MS = 5000;
const DEFAULT_PAGE_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

export class HqControlError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HqControlError";
    this.status = status;
    this.code = code;
  }
}

export interface HqSettingsSnapshot {
  enabled: boolean;
  /** Teste de 30 min dos quadrinhos (hqTrial.ts): só false explícito desliga. */
  trialEnabled: boolean;
  /** Fontes Jon/MangaLivre (hqProviders.ts): só false explícito desliga. */
  jonEnabled: boolean;
  mangaEnabled: boolean;
  kamiEnabled: boolean;
  orangeEnabled: boolean;
  oxeEnabled: boolean;
  kitsuneEnabled: boolean;
  flixEnabled: boolean;
  jonSiteUrl: string | null;
  mangaSiteUrl: string | null;
  kamiSiteUrl: string | null;
  orangeSiteUrl: string | null;
  oxeSiteUrl: string | null;
  kitsuneSiteUrl: string | null;
  flixSiteUrl: string | null;
  effectiveJonSiteUrl: string;
  effectiveMangaSiteUrl: string;
  effectiveKamiSiteUrl: string;
  effectiveOrangeSiteUrl: string;
  effectiveOxeSiteUrl: string;
  effectiveKitsuneSiteUrl: string;
  effectiveFlixSiteUrl: string;
  jonSiteUrlSource: "firestore" | "env" | "default";
  mangaSiteUrlSource: "firestore" | "env" | "default";
  kamiSiteUrlSource: "firestore" | "env" | "default";
  orangeSiteUrlSource: "firestore" | "env" | "default";
  oxeSiteUrlSource: "firestore" | "env" | "default";
  kitsuneSiteUrlSource: "firestore" | "env" | "default";
  flixSiteUrlSource: "firestore" | "env" | "default";
  /** Domínio salvo no Firestore (null = usando env/padrão). */
  siteUrl: string | null;
  graphqlUrl: string | null;
  /** Domínio que o servidor está usando de fato agora. */
  effectiveSiteUrl: string;
  effectiveGraphqlUrl: string;
  siteUrlSource: "firestore" | "env" | "default";
  graphqlUrlSource: "firestore" | "env" | "default";
  source: "firestore" | "default" | "last-known";
  docExists: boolean | null;
  updatedAt: string | null;
  updatedBy: string | null;
  fetchedAt: number;
  cacheAgeMs: number;
  lastError: string | null;
}

export interface HqCacheStats {
  diskFiles: number;
  diskBytes: number;
  diskMaxBytes: number;
  metadataEntries: number | null;
  coverEntries: number | null;
  inflight: number | null;
}

export interface HqSettingsDeps {
  dbProvider?: () => any | null;
  now?: () => number;
  ttlMs?: number;
  errorBackoffMs?: number;
  readTimeoutMs?: number;
  cacheDir?: string;
  applyEnv?: (siteUrl: string | null, graphqlUrl: string | null) => void;
  applyProviderEnv?: (patch: {
    jonEnabled: boolean;
    mangaEnabled: boolean;
    kamiEnabled: boolean;
    orangeEnabled: boolean;
    oxeEnabled: boolean;
    kitsuneEnabled: boolean;
    flixEnabled: boolean;
    jonSiteUrl: string | null;
    mangaSiteUrl: string | null;
    kamiSiteUrl: string | null;
    orangeSiteUrl: string | null;
    oxeSiteUrl: string | null;
    kitsuneSiteUrl: string | null;
    flixSiteUrl: string | null;
  }) => void;
  clearMetadataCaches?: () => { metadataEntries: number; coverEntries: number } | null;
  metadataStats?: () => { metadataEntries: number; coverEntries: number; inflight: number } | null;
}

/**
 * Só tenta Firestore se há credencial neste processo — sem ela o
 * getAdminDb() inicializa sem auth e a leitura só falharia depois de
 * bater na rede (e em teste/dev poluiria o processo). Sem credencial
 * = fail-open nos padrões, igual a Firestore fora.
 */
function defaultDbProvider(): any | null {
  const hasCredentials =
    !!process.env.FIREBASE_SERVICE_ACCOUNT ||
    !!process.env.GOOGLE_APPLICATION_CREDENTIALS ||
    fs.existsSync(path.join(process.cwd(), "secrets", "firebase-service-account.json")) ||
    fs.existsSync(path.join(process.cwd(), "firebase-service-account.json"));
  if (!hasCredentials) return null;
  return getAdminDb();
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.includes(":");
}

/**
 * Valida domínio definido pelo admin (anti-SSRF/typo): só https, sem
 * credencial, sem IP/localhost/rede interna, sem porta estranha, nunca
 * o nosso próprio domínio (loop). siteUrl é só origem; graphqlUrl
 * precisa de caminho (ex.: /graphql) e nenhum dos dois aceita
 * query/fragmento. Retorna a URL normalizada ou o motivo da recusa.
 */
export function validateHqDomainUrl(
  raw: unknown,
  kind: "site" | "graphql",
): { ok: true; value: string } | { ok: false; error: string } {
  const label = kind === "site" ? "URL do site" : "URL do GraphQL";
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, error: `${label} vazia.` };
  if (text.length > 300) return { ok: false, error: `${label} longa demais.` };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: `${label} inválida — use o formato https://dominio.com${kind === "graphql" ? "/graphql" : ""}.` };
  }
  if (url.protocol !== "https:") return { ok: false, error: `${label} precisa ser https://.` };
  if (url.username || url.password) return { ok: false, error: `${label} não pode conter usuário/senha.` };
  if (url.port && url.port !== "443") return { ok: false, error: `${label} não pode usar porta diferente de 443.` };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, error: `${label} aponta pra host interno/local — recusado.` };
  }
  if (isIpLiteral(host)) return { ok: false, error: `${label} não pode ser IP — use o domínio.` };
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || !/\.[a-z]{2,}$/.test(host)) {
    return { ok: false, error: `${label} com domínio inválido.` };
  }
  if (host === "play-infinity.stream" || host.endsWith(".play-infinity.stream")) {
    return { ok: false, error: `${label} não pode apontar pro próprio Play Infinity.` };
  }
  if (url.search || url.hash) return { ok: false, error: `${label} não pode conter ?query nem #fragmento.` };
  const pathname = url.pathname.replace(/\/+$/, "");
  if (kind === "site" && pathname) {
    return { ok: false, error: "URL do site é só o domínio, sem caminho (ex.: https://hq-now.com)." };
  }
  if (kind === "graphql" && !pathname) {
    return { ok: false, error: "URL do GraphQL precisa do caminho do endpoint (ex.: https://admin.hq-now.com/graphql)." };
  }
  return { ok: true, value: `https://${host}${pathname}` };
}

function validEnvUrl(raw: string | undefined): string | null {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout ${label} (${ms}ms)`)), ms),
    ),
  ]);
}

export function createHqSettingsService(deps: HqSettingsDeps = {}) {
  const dbProvider = deps.dbProvider || defaultDbProvider;
  const now = deps.now || Date.now;
  const ttlMs = deps.ttlMs ?? SETTINGS_TTL_MS;
  const errorBackoffMs = deps.errorBackoffMs ?? ERROR_BACKOFF_MS;
  const readTimeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS;
  // Env original do processo, capturado antes de qualquer aplicação —
  // é pra ele que um campo null restaura.
  const originalSiteEnv = process.env.HQ_NOW_SITE_URL;
  const originalGraphqlEnv = process.env.HQ_NOW_GRAPHQL_URL;
  const originalJonEnv = process.env.HQ_JON_SITE_URL;
  const originalMangaEnv = process.env.HQ_MANGA_SITE_URL;
  const originalKamiEnv = process.env.HQ_KAMI_SITE_URL;
  const originalOrangeEnv = process.env.HQ_ORANGE_SITE_URL;
  const originalOxeEnv = process.env.HQ_OXE_SITE_URL;
  const originalKitsuneEnv = process.env.HQ_KITSUNE_SITE_URL;
  const originalFlixEnv = process.env.HQ_FLIX_SITE_URL;

  const applyEnv =
    deps.applyEnv ||
    ((siteUrl: string | null, graphqlUrl: string | null) => {
      if (siteUrl) process.env.HQ_NOW_SITE_URL = siteUrl;
      else if (originalSiteEnv === undefined) delete process.env.HQ_NOW_SITE_URL;
      else process.env.HQ_NOW_SITE_URL = originalSiteEnv;
      if (graphqlUrl) process.env.HQ_NOW_GRAPHQL_URL = graphqlUrl;
      else if (originalGraphqlEnv === undefined) delete process.env.HQ_NOW_GRAPHQL_URL;
      else process.env.HQ_NOW_GRAPHQL_URL = originalGraphqlEnv;
    });

  // Jon/MangaLivre leem liga/desliga + domínio do env a cada chamada
  // (hqProviders.ts). Com applyEnv injetado (teste) e sem
  // applyProviderEnv, não mexe no env dos provedores.
  const applyProviderEnv =
    deps.applyProviderEnv ||
    (deps.applyEnv
      ? () => {}
      : (patch: {
          jonEnabled: boolean;
          mangaEnabled: boolean;
          kamiEnabled: boolean;
          orangeEnabled: boolean;
          oxeEnabled: boolean;
          kitsuneEnabled: boolean;
          flixEnabled: boolean;
          jonSiteUrl: string | null;
          mangaSiteUrl: string | null;
          kamiSiteUrl: string | null;
          orangeSiteUrl: string | null;
          oxeSiteUrl: string | null;
          kitsuneSiteUrl: string | null;
          flixSiteUrl: string | null;
        }) => {
          process.env.HQ_JON_ENABLED = patch.jonEnabled ? "1" : "0";
          process.env.HQ_MANGA_ENABLED = patch.mangaEnabled ? "1" : "0";
          process.env.HQ_KAMI_ENABLED = patch.kamiEnabled ? "1" : "0";
          process.env.HQ_ORANGE_ENABLED = patch.orangeEnabled ? "1" : "0";
          process.env.HQ_OXE_ENABLED = patch.oxeEnabled ? "1" : "0";
          process.env.HQ_KITSUNE_ENABLED = patch.kitsuneEnabled ? "1" : "0";
          process.env.HQ_FLIX_ENABLED = patch.flixEnabled ? "1" : "0";
          if (patch.jonSiteUrl) process.env.HQ_JON_SITE_URL = patch.jonSiteUrl;
          else if (originalJonEnv === undefined) delete process.env.HQ_JON_SITE_URL;
          else process.env.HQ_JON_SITE_URL = originalJonEnv;
          if (patch.mangaSiteUrl) process.env.HQ_MANGA_SITE_URL = patch.mangaSiteUrl;
          else if (originalMangaEnv === undefined) delete process.env.HQ_MANGA_SITE_URL;
          else process.env.HQ_MANGA_SITE_URL = originalMangaEnv;
          if (patch.kamiSiteUrl) process.env.HQ_KAMI_SITE_URL = patch.kamiSiteUrl;
          else if (originalKamiEnv === undefined) delete process.env.HQ_KAMI_SITE_URL;
          else process.env.HQ_KAMI_SITE_URL = originalKamiEnv;
          if (patch.orangeSiteUrl) process.env.HQ_ORANGE_SITE_URL = patch.orangeSiteUrl;
          else if (originalOrangeEnv === undefined) delete process.env.HQ_ORANGE_SITE_URL;
          else process.env.HQ_ORANGE_SITE_URL = originalOrangeEnv;
          if (patch.oxeSiteUrl) process.env.HQ_OXE_SITE_URL = patch.oxeSiteUrl;
          else if (originalOxeEnv === undefined) delete process.env.HQ_OXE_SITE_URL;
          else process.env.HQ_OXE_SITE_URL = originalOxeEnv;
          if (patch.kitsuneSiteUrl) process.env.HQ_KITSUNE_SITE_URL = patch.kitsuneSiteUrl;
          else if (originalKitsuneEnv === undefined) delete process.env.HQ_KITSUNE_SITE_URL;
          else process.env.HQ_KITSUNE_SITE_URL = originalKitsuneEnv;
          if (patch.flixSiteUrl) process.env.HQ_FLIX_SITE_URL = patch.flixSiteUrl;
          else if (originalFlixEnv === undefined) delete process.env.HQ_FLIX_SITE_URL;
          else process.env.HQ_FLIX_SITE_URL = originalFlixEnv;
        });

  const clearMetadataCaches =
    deps.clearMetadataCaches ||
    (() => {
      const svc: any = hqNowService as any;
      const cleared =
        typeof svc.clearMetadataCaches === "function" ? svc.clearMetadataCaches() : null;
      try {
        const providers = hqProvidersService.clearMetadataCaches();
        if (cleared) {
          cleared.metadataEntries += providers.metadataEntries;
          cleared.coverEntries += providers.coverEntries;
        }
      } catch {
        /* provedores sem cache não travam a limpeza do HQ Now */
      }
      return cleared;
    });
  const metadataStats =
    deps.metadataStats ||
    (() => {
      const svc: any = hqNowService as any;
      const stats = typeof svc.getCacheStats === "function" ? svc.getCacheStats() : null;
      if (stats) {
        try {
          const providers = hqProvidersService.getCacheStats();
          stats.metadataEntries += providers.metadataEntries;
          stats.coverEntries += providers.coverEntries;
          stats.inflight += providers.inflight;
        } catch {
          /* idem */
        }
      }
      return stats;
    });

  const cacheDir = () =>
    deps.cacheDir || process.env.HQ_PAGE_CACHE_DIR || path.join(process.cwd(), "data", "hq-cache");
  const diskMaxBytes = () => {
    const n = Number(process.env.HQ_PAGE_CACHE_MAX_BYTES);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_PAGE_CACHE_MAX_BYTES;
  };

  let cache: { at: number; validForMs: number; snapshot: Omit<HqSettingsSnapshot, "cacheAgeMs"> } | null = null;
  let inflight: Promise<HqSettingsSnapshot> | null = null;
  let lastApplied: { site: string; graphql: string; jon: string; manga: string; kami: string; orange: string; oxe: string; kitsune: string; flix: string } | null = null;

  function effectiveOf(
    siteUrl: string | null,
    graphqlUrl: string | null,
    jonSiteUrl: string | null = null,
    mangaSiteUrl: string | null = null,
    kamiSiteUrl: string | null = null,
    orangeSiteUrl: string | null = null,
    oxeSiteUrl: string | null = null,
    kitsuneSiteUrl: string | null = null,
    flixSiteUrl: string | null = null,
  ) {
    const envSite = validEnvUrl(originalSiteEnv);
    const envGraphql = validEnvUrl(originalGraphqlEnv);
    const envJon = validEnvUrl(originalJonEnv);
    const envManga = validEnvUrl(originalMangaEnv);
    const envKami = validEnvUrl(originalKamiEnv);
    const envOrange = validEnvUrl(originalOrangeEnv);
    const envOxe = validEnvUrl(originalOxeEnv);
    const envKitsune = validEnvUrl(originalKitsuneEnv);
    const envFlix = validEnvUrl(originalFlixEnv);
    return {
      effectiveSiteUrl: siteUrl || envSite || HQ_DEFAULT_SITE_URL,
      effectiveGraphqlUrl: graphqlUrl || envGraphql || HQ_DEFAULT_GRAPHQL_URL,
      siteUrlSource: (siteUrl ? "firestore" : envSite ? "env" : "default") as HqSettingsSnapshot["siteUrlSource"],
      graphqlUrlSource: (graphqlUrl ? "firestore" : envGraphql ? "env" : "default") as HqSettingsSnapshot["graphqlUrlSource"],
      effectiveJonSiteUrl: jonSiteUrl || envJon || JON_DEFAULT_SITE_URL,
      effectiveMangaSiteUrl: mangaSiteUrl || envManga || MANGA_DEFAULT_SITE_URL,
      jonSiteUrlSource: (jonSiteUrl ? "firestore" : envJon ? "env" : "default") as HqSettingsSnapshot["jonSiteUrlSource"],
      mangaSiteUrlSource: (mangaSiteUrl ? "firestore" : envManga ? "env" : "default") as HqSettingsSnapshot["mangaSiteUrlSource"],
      effectiveKamiSiteUrl: kamiSiteUrl || envKami || KAMI_DEFAULT_SITE_URL,
      kamiSiteUrlSource: (kamiSiteUrl ? "firestore" : envKami ? "env" : "default") as HqSettingsSnapshot["kamiSiteUrlSource"],
      effectiveOrangeSiteUrl: orangeSiteUrl || envOrange || ORANGE_DEFAULT_SITE_URL,
      orangeSiteUrlSource: (orangeSiteUrl ? "firestore" : envOrange ? "env" : "default") as HqSettingsSnapshot["orangeSiteUrlSource"],
      effectiveOxeSiteUrl: oxeSiteUrl || envOxe || OXE_DEFAULT_SITE_URL,
      effectiveKitsuneSiteUrl: kitsuneSiteUrl || envKitsune || KITSUNE_DEFAULT_SITE_URL,
      effectiveFlixSiteUrl: flixSiteUrl || envFlix || FLIX_DEFAULT_SITE_URL,
      oxeSiteUrlSource: (oxeSiteUrl ? "firestore" : envOxe ? "env" : "default") as HqSettingsSnapshot["oxeSiteUrlSource"],
      kitsuneSiteUrlSource: (kitsuneSiteUrl ? "firestore" : envKitsune ? "env" : "default") as HqSettingsSnapshot["kitsuneSiteUrlSource"],
      flixSiteUrlSource: (flixSiteUrl ? "firestore" : envFlix ? "env" : "default") as HqSettingsSnapshot["flixSiteUrlSource"],
    };
  }

  /** Aplica domínios no env; troca real limpa metadados/capas velhos. */
  function applySnapshot(snapshot: Omit<HqSettingsSnapshot, "cacheAgeMs">): boolean {
    applyEnv(snapshot.siteUrl, snapshot.graphqlUrl);
    applyProviderEnv({
      jonEnabled: snapshot.jonEnabled,
      mangaEnabled: snapshot.mangaEnabled,
      kamiEnabled: snapshot.kamiEnabled,
      orangeEnabled: snapshot.orangeEnabled,
      oxeEnabled: snapshot.oxeEnabled,
      kitsuneEnabled: snapshot.kitsuneEnabled,
      flixEnabled: snapshot.flixEnabled,
      jonSiteUrl: snapshot.jonSiteUrl,
      mangaSiteUrl: snapshot.mangaSiteUrl,
      kamiSiteUrl: snapshot.kamiSiteUrl,
      orangeSiteUrl: snapshot.orangeSiteUrl,
      oxeSiteUrl: snapshot.oxeSiteUrl,
      kitsuneSiteUrl: snapshot.kitsuneSiteUrl,
      flixSiteUrl: snapshot.flixSiteUrl,
    });
    const changed =
      lastApplied !== null &&
      (lastApplied.site !== snapshot.effectiveSiteUrl ||
        lastApplied.graphql !== snapshot.effectiveGraphqlUrl ||
        lastApplied.jon !== snapshot.effectiveJonSiteUrl ||
        lastApplied.manga !== snapshot.effectiveMangaSiteUrl ||
        lastApplied.kami !== snapshot.effectiveKamiSiteUrl ||
        lastApplied.orange !== snapshot.effectiveOrangeSiteUrl ||
        lastApplied.oxe !== snapshot.effectiveOxeSiteUrl ||
        lastApplied.kitsune !== snapshot.effectiveKitsuneSiteUrl ||
        lastApplied.flix !== snapshot.effectiveFlixSiteUrl);
    lastApplied = {
      site: snapshot.effectiveSiteUrl,
      graphql: snapshot.effectiveGraphqlUrl,
      jon: snapshot.effectiveJonSiteUrl,
      manga: snapshot.effectiveMangaSiteUrl,
      kami: snapshot.effectiveKamiSiteUrl,
      orange: snapshot.effectiveOrangeSiteUrl,
      oxe: snapshot.effectiveOxeSiteUrl,
      kitsune: snapshot.effectiveKitsuneSiteUrl,
      flix: snapshot.effectiveFlixSiteUrl,
    };
    if (changed) {
      try {
        clearMetadataCaches();
      } catch (err: any) {
        console.warn("[hqSettings] Falha ao limpar metadados após troca de domínio:", err?.message || err);
      }
    }
    return changed;
  }

  function buildSnapshot(partial: {
    enabled: boolean;
    trialEnabled: boolean;
    jonEnabled: boolean;
    mangaEnabled: boolean;
    kamiEnabled: boolean;
    orangeEnabled: boolean;
    oxeEnabled: boolean;
    kitsuneEnabled: boolean;
    flixEnabled: boolean;
    jonSiteUrl: string | null;
    mangaSiteUrl: string | null;
    kamiSiteUrl: string | null;
    orangeSiteUrl: string | null;
    oxeSiteUrl: string | null;
    kitsuneSiteUrl: string | null;
    flixSiteUrl: string | null;
    siteUrl: string | null;
    graphqlUrl: string | null;
    source: HqSettingsSnapshot["source"];
    docExists: boolean | null;
    updatedAt: string | null;
    updatedBy: string | null;
    lastError: string | null;
  }): Omit<HqSettingsSnapshot, "cacheAgeMs"> {
    return {
      ...partial,
      ...effectiveOf(partial.siteUrl, partial.graphqlUrl, partial.jonSiteUrl, partial.mangaSiteUrl, partial.kamiSiteUrl, partial.orangeSiteUrl, partial.oxeSiteUrl, partial.kitsuneSiteUrl, partial.flixSiteUrl),
      fetchedAt: now(),
    };
  }

  function defaultsSnapshot(lastError: string | null, docExists: boolean | null) {
    return buildSnapshot({
      enabled: true,
      trialEnabled: true,
      jonEnabled: true,
      mangaEnabled: true,
      kamiEnabled: true,
      orangeEnabled: true,
      oxeEnabled: true,
      kitsuneEnabled: true,
      flixEnabled: true,
      jonSiteUrl: null,
      mangaSiteUrl: null,
      kamiSiteUrl: null,
      orangeSiteUrl: null,
      oxeSiteUrl: null,
      kitsuneSiteUrl: null,
      flixSiteUrl: null,
      siteUrl: null,
      graphqlUrl: null,
      source: "default",
      docExists,
      updatedAt: null,
      updatedBy: null,
      lastError,
    });
  }

  async function load(): Promise<Omit<HqSettingsSnapshot, "cacheAgeMs">> {
    const db = (() => {
      try {
        return dbProvider();
      } catch {
        return null;
      }
    })();
    if (!db) {
      return defaultsSnapshot("Firestore sem credencial neste processo — usando padrões (fail-open).", null);
    }
    try {
      const snap: any = await withTimeout(
        db.collection("system_settings").doc(HQ_SETTINGS_DOC).get(),
        readTimeoutMs,
        "lendo hq_settings",
      );
      if (!snap?.exists) return defaultsSnapshot(null, false);
      const data = (typeof snap.data === "function" ? snap.data() : null) || {};
      const warnings: string[] = [];
      const storedUrl = (raw: unknown, kind: "site" | "graphql"): string | null => {
        if (raw === null || raw === undefined || raw === "") return null;
        const validated = validateHqDomainUrl(raw, kind);
        if (validated.ok === false) {
          warnings.push(`Domínio salvo ignorado: ${validated.error}`);
          return null;
        }
        return validated.value;
      };
      return buildSnapshot({
        // Só false explícito desliga; qualquer outra coisa = ligado.
        enabled: data.enabled !== false,
        trialEnabled: data.trialEnabled !== false,
        jonEnabled: data.jonEnabled !== false,
        mangaEnabled: data.mangaEnabled !== false,
        kamiEnabled: data.kamiEnabled !== false,
        orangeEnabled: data.orangeEnabled !== false,
        oxeEnabled: data.oxeEnabled !== false,
        kitsuneEnabled: data.kitsuneEnabled !== false,
        flixEnabled: data.flixEnabled !== false,
        jonSiteUrl: storedUrl(data.jonSiteUrl, "site"),
        mangaSiteUrl: storedUrl(data.mangaSiteUrl, "site"),
        kamiSiteUrl: storedUrl(data.kamiSiteUrl, "site"),
        orangeSiteUrl: storedUrl(data.orangeSiteUrl, "site"),
        oxeSiteUrl: storedUrl(data.oxeSiteUrl, "site"),
        kitsuneSiteUrl: storedUrl(data.kitsuneSiteUrl, "site"),
        flixSiteUrl: storedUrl(data.flixSiteUrl, "site"),
        siteUrl: storedUrl(data.siteUrl, "site"),
        graphqlUrl: storedUrl(data.graphqlUrl, "graphql"),
        source: "firestore",
        docExists: true,
        updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : null,
        updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : null,
        lastError: warnings.length ? warnings.join(" ") : null,
      });
    } catch (err: any) {
      const raw = String(err?.message || err);
      console.warn("[hqSettings] Falha ao ler hq_settings:", raw);
      const quota = /RESOURCE_EXHAUSTED|quota exceeded/i.test(raw) || err?.code === 8;
      const message = quota
        ? "Quota diária de leituras do Firestore estourada — valendo a última configuração conhecida (ou os padrões, se ainda não houve leitura). Nova tentativa automática em alguns minutos; nada precisa ser feito."
        : `Falha ao ler hq_settings: ${raw}`;
      if (cache) {
        // Último valor conhecido manda (desligado continua desligado
        // em falha transitória); só sem leitura nenhuma é fail-open.
        return { ...cache.snapshot, source: "last-known", fetchedAt: now(), lastError: message };
      }
      return defaultsSnapshot(message, null);
    }
  }

  async function getSettings(force = false): Promise<HqSettingsSnapshot> {
    if (!force && cache && now() - cache.at < cache.validForMs) {
      return { ...cache.snapshot, cacheAgeMs: now() - cache.at };
    }
    if (!inflight) {
      inflight = (async () => {
        try {
          const snapshot = await load();
          applySnapshot(snapshot);
          // Leitura falhou (source default/last-known com erro): segura
          // o backoff inteiro sem bater no Firestore de novo. Doc
          // ausente (sem erro) e aviso de domínio seguem no TTL curto.
          const readFailed = snapshot.source !== "firestore" && !!snapshot.lastError;
          cache = { at: now(), validForMs: readFailed ? errorBackoffMs : ttlMs, snapshot };
          return { ...snapshot, cacheAgeMs: 0 };
        } finally {
          inflight = null;
        }
      })();
    }
    return inflight;
  }

  async function updateSettings(
    patch: {
      enabled?: boolean;
      trialEnabled?: boolean;
      jonEnabled?: boolean;
      mangaEnabled?: boolean;
      kamiEnabled?: boolean;
      orangeEnabled?: boolean;
      oxeEnabled?: boolean;
      kitsuneEnabled?: boolean;
      flixEnabled?: boolean;
      jonSiteUrl?: string | null;
      mangaSiteUrl?: string | null;
      kamiSiteUrl?: string | null;
      orangeSiteUrl?: string | null;
      oxeSiteUrl?: string | null;
      kitsuneSiteUrl?: string | null;
      flixSiteUrl?: string | null;
      siteUrl?: string | null;
      graphqlUrl?: string | null;
    },
    actor: string | null,
  ): Promise<{ snapshot: HqSettingsSnapshot; domainsChanged: boolean }> {
    const current = await getSettings();
    const db = (() => {
      try {
        return dbProvider();
      } catch {
        return null;
      }
    })();
    if (!db) {
      throw new HqControlError(
        503,
        "HQ_SETTINGS_UNAVAILABLE",
        "Não foi possível salvar: Firestore indisponível neste processo. Nada foi alterado.",
      );
    }
    const updatedAt = new Date(now()).toISOString();
    const fields: Record<string, unknown> = { updatedAt, updatedBy: actor };
    if (patch.enabled !== undefined) fields.enabled = patch.enabled;
    if (patch.trialEnabled !== undefined) fields.trialEnabled = patch.trialEnabled;
    if (patch.jonEnabled !== undefined) fields.jonEnabled = patch.jonEnabled;
    if (patch.mangaEnabled !== undefined) fields.mangaEnabled = patch.mangaEnabled;
    if (patch.kamiEnabled !== undefined) fields.kamiEnabled = patch.kamiEnabled;
    if (patch.orangeEnabled !== undefined) fields.orangeEnabled = patch.orangeEnabled;
    if (patch.oxeEnabled !== undefined) fields.oxeEnabled = patch.oxeEnabled;
    if (patch.kitsuneEnabled !== undefined) fields.kitsuneEnabled = patch.kitsuneEnabled;
    if (patch.flixEnabled !== undefined) fields.flixEnabled = patch.flixEnabled;
    if (patch.jonSiteUrl !== undefined) fields.jonSiteUrl = patch.jonSiteUrl;
    if (patch.mangaSiteUrl !== undefined) fields.mangaSiteUrl = patch.mangaSiteUrl;
    if (patch.kamiSiteUrl !== undefined) fields.kamiSiteUrl = patch.kamiSiteUrl;
    if (patch.orangeSiteUrl !== undefined) fields.orangeSiteUrl = patch.orangeSiteUrl;
    if (patch.oxeSiteUrl !== undefined) fields.oxeSiteUrl = patch.oxeSiteUrl;
    if (patch.kitsuneSiteUrl !== undefined) fields.kitsuneSiteUrl = patch.kitsuneSiteUrl;
    if (patch.flixSiteUrl !== undefined) fields.flixSiteUrl = patch.flixSiteUrl;
    if (patch.siteUrl !== undefined) fields.siteUrl = patch.siteUrl;
    if (patch.graphqlUrl !== undefined) fields.graphqlUrl = patch.graphqlUrl;
    try {
      await withTimeout(
        db.collection("system_settings").doc(HQ_SETTINGS_DOC).set(fields, { merge: true }),
        WRITE_TIMEOUT_MS,
        "salvando hq_settings",
      );
    } catch (err: any) {
      throw new HqControlError(
        503,
        "HQ_SETTINGS_UNAVAILABLE",
        `Não foi possível salvar no Firestore (${err?.message || err}). Nada foi alterado.`,
      );
    }
    const snapshot = buildSnapshot({
      enabled: patch.enabled !== undefined ? patch.enabled : current.enabled,
      trialEnabled: patch.trialEnabled !== undefined ? patch.trialEnabled : current.trialEnabled,
      jonEnabled: patch.jonEnabled !== undefined ? patch.jonEnabled : current.jonEnabled,
      mangaEnabled: patch.mangaEnabled !== undefined ? patch.mangaEnabled : current.mangaEnabled,
      kamiEnabled: patch.kamiEnabled !== undefined ? patch.kamiEnabled : current.kamiEnabled,
      orangeEnabled: patch.orangeEnabled !== undefined ? patch.orangeEnabled : current.orangeEnabled,
      oxeEnabled: patch.oxeEnabled !== undefined ? patch.oxeEnabled : current.oxeEnabled,
      kitsuneEnabled: patch.kitsuneEnabled !== undefined ? patch.kitsuneEnabled : current.kitsuneEnabled,
      flixEnabled: patch.flixEnabled !== undefined ? patch.flixEnabled : current.flixEnabled,
      jonSiteUrl: patch.jonSiteUrl !== undefined ? patch.jonSiteUrl : current.jonSiteUrl,
      mangaSiteUrl: patch.mangaSiteUrl !== undefined ? patch.mangaSiteUrl : current.mangaSiteUrl,
      kamiSiteUrl: patch.kamiSiteUrl !== undefined ? patch.kamiSiteUrl : current.kamiSiteUrl,
      orangeSiteUrl: patch.orangeSiteUrl !== undefined ? patch.orangeSiteUrl : current.orangeSiteUrl,
      oxeSiteUrl: patch.oxeSiteUrl !== undefined ? patch.oxeSiteUrl : current.oxeSiteUrl,
      kitsuneSiteUrl: patch.kitsuneSiteUrl !== undefined ? patch.kitsuneSiteUrl : current.kitsuneSiteUrl,
      flixSiteUrl: patch.flixSiteUrl !== undefined ? patch.flixSiteUrl : current.flixSiteUrl,
      siteUrl: patch.siteUrl !== undefined ? patch.siteUrl : current.siteUrl,
      graphqlUrl: patch.graphqlUrl !== undefined ? patch.graphqlUrl : current.graphqlUrl,
      source: "firestore",
      docExists: true,
      updatedAt,
      updatedBy: actor,
      lastError: null,
    });
    const domainsChanged = applySnapshot(snapshot);
    cache = { at: now(), validForMs: ttlMs, snapshot };
    return { snapshot: { ...snapshot, cacheAgeMs: 0 }, domainsChanged };
  }

  async function scanDiskCache(): Promise<{ files: Array<{ name: string; bytes: number }>; bytes: number }> {
    const dir = cacheDir();
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return { files: [], bytes: 0 };
    }
    const files: Array<{ name: string; bytes: number }> = [];
    let bytes = 0;
    for (const name of names) {
      // Só os arquivos que o hqNow grava (hash.bin/.json + .tmp de
      // escrita) — nunca recursivo, nunca symlink, nada além disso.
      if (!/\.(bin|json|tmp)$/.test(name)) continue;
      try {
        const stat = await fs.promises.lstat(path.join(dir, name));
        if (!stat.isFile()) continue;
        files.push({ name, bytes: stat.size });
        bytes += stat.size;
      } catch {
        /* sumiu no meio do scan */
      }
    }
    return { files, bytes };
  }

  async function getCacheStats(): Promise<HqCacheStats> {
    const disk = await scanDiskCache();
    let meta: ReturnType<NonNullable<HqSettingsDeps["metadataStats"]>> = null;
    try {
      meta = metadataStats();
    } catch {
      meta = null;
    }
    return {
      diskFiles: disk.files.length,
      diskBytes: disk.bytes,
      diskMaxBytes: diskMaxBytes(),
      metadataEntries: meta?.metadataEntries ?? null,
      coverEntries: meta?.coverEntries ?? null,
      inflight: meta?.inflight ?? null,
    };
  }

  async function clearCache(): Promise<{
    metadataCleared: boolean;
    metadataEntries: number | null;
    coverEntries: number | null;
    diskFilesRemoved: number;
    diskBytesFreed: number;
  }> {
    let cleared: ReturnType<NonNullable<HqSettingsDeps["clearMetadataCaches"]>> = null;
    try {
      cleared = clearMetadataCaches();
    } catch (err: any) {
      console.warn("[hqSettings] Falha ao limpar metadados:", err?.message || err);
    }
    const dir = cacheDir();
    const disk = await scanDiskCache();
    let removed = 0;
    let freed = 0;
    for (const file of disk.files) {
      try {
        await fs.promises.unlink(path.join(dir, file.name));
        removed++;
        freed += file.bytes;
      } catch {
        /* já removido / em uso — stats seguintes mostram a verdade */
      }
    }
    return {
      metadataCleared: cleared !== null,
      metadataEntries: cleared?.metadataEntries ?? null,
      coverEntries: cleared?.coverEntries ?? null,
      diskFilesRemoved: removed,
      diskBytesFreed: freed,
    };
  }

  return { getSettings, updateSettings, getCacheStats, clearCache };
}

export type HqSettingsService = ReturnType<typeof createHqSettingsService>;

export const hqSettingsService = createHqSettingsService();

/** Payload do GET /api/admin/hq-control (probe só com HQ ligado). */
export async function buildHqControlStatus(
  service: HqSettingsService,
  probe?: () => Promise<unknown>,
  providersProbe?: () => Promise<unknown>,
): Promise<Record<string, unknown>> {
  const [settings, cacheStats] = await Promise.all([service.getSettings(), service.getCacheStats()]);
  let health: unknown = null;
  let healthProviders: unknown = null;
  if (settings.enabled && probe) {
    health = await probe().catch(() => null);
  }
  if (settings.enabled && providersProbe) {
    // Health por fonte (jon/mangalivre): desligada volta OFFLINE com
    // a causa sem sondar; ligada só fica ONLINE com resposta válida.
    healthProviders = await providersProbe().catch(() => null);
  }
  return {
    success: true,
    enabled: settings.enabled,
    trialEnabled: settings.trialEnabled,
    jonEnabled: settings.jonEnabled,
    mangaEnabled: settings.mangaEnabled,
    kamiEnabled: settings.kamiEnabled,
    orangeEnabled: settings.orangeEnabled,
    oxeEnabled: settings.oxeEnabled,
    kitsuneEnabled: settings.kitsuneEnabled,
    flixEnabled: settings.flixEnabled,
    jonSiteUrl: settings.jonSiteUrl,
    mangaSiteUrl: settings.mangaSiteUrl,
    kamiSiteUrl: settings.kamiSiteUrl,
    orangeSiteUrl: settings.orangeSiteUrl,
    oxeSiteUrl: settings.oxeSiteUrl,
    kitsuneSiteUrl: settings.kitsuneSiteUrl,
    flixSiteUrl: settings.flixSiteUrl,
    effectiveJonSiteUrl: settings.effectiveJonSiteUrl,
    effectiveMangaSiteUrl: settings.effectiveMangaSiteUrl,
    effectiveKamiSiteUrl: settings.effectiveKamiSiteUrl,
    effectiveOrangeSiteUrl: settings.effectiveOrangeSiteUrl,
    effectiveOxeSiteUrl: settings.effectiveOxeSiteUrl,
    effectiveKitsuneSiteUrl: settings.effectiveKitsuneSiteUrl,
    effectiveFlixSiteUrl: settings.effectiveFlixSiteUrl,
    jonSiteUrlSource: settings.jonSiteUrlSource,
    mangaSiteUrlSource: settings.mangaSiteUrlSource,
    kamiSiteUrlSource: settings.kamiSiteUrlSource,
    orangeSiteUrlSource: settings.orangeSiteUrlSource,
    oxeSiteUrlSource: settings.oxeSiteUrlSource,
    kitsuneSiteUrlSource: settings.kitsuneSiteUrlSource,
    flixSiteUrlSource: settings.flixSiteUrlSource,
    siteUrl: settings.siteUrl,
    graphqlUrl: settings.graphqlUrl,
    effectiveSiteUrl: settings.effectiveSiteUrl,
    effectiveGraphqlUrl: settings.effectiveGraphqlUrl,
    siteUrlSource: settings.siteUrlSource,
    graphqlUrlSource: settings.graphqlUrlSource,
    source: settings.source,
    docExists: settings.docExists,
    updatedAt: settings.updatedAt,
    updatedBy: settings.updatedBy,
    settingsCacheAgeMs: settings.cacheAgeMs,
    lastError: settings.lastError,
    health,
    healthProviders,
    cache: cacheStats,
  };
}

/**
 * POST /api/admin/hq-control: { enabled?, trialEnabled?, siteUrl?,
 * graphqlUrl?, clearCache? } — siteUrl/graphqlUrl null (ou "") restaura env/padrão.
 * Valida tudo ANTES de gravar; campo desconhecido/tipo errado = 400
 * sem tocar em nada.
 */
export async function applyHqControlUpdate(
  service: HqSettingsService,
  body: unknown,
  actor: string | null,
  probe?: () => Promise<unknown>,
  providersProbe?: () => Promise<unknown>,
): Promise<Record<string, unknown>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HqControlError(400, "HQ_CONTROL_INVALID", "Corpo inválido.");
  }
  const input = body as Record<string, unknown>;
  const allowed = new Set([
    "enabled",
    "trialEnabled",
    "jonEnabled",
    "mangaEnabled",
    "kamiEnabled",
    "orangeEnabled",
    "oxeEnabled",
    "kitsuneEnabled",
    "flixEnabled",
    "jonSiteUrl",
    "mangaSiteUrl",
    "kamiSiteUrl",
    "orangeSiteUrl",
    "oxeSiteUrl",
    "kitsuneSiteUrl",
    "flixSiteUrl",
    "siteUrl",
    "graphqlUrl",
    "clearCache",
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new HqControlError(400, "HQ_CONTROL_INVALID", `Campo desconhecido: ${key}.`);
    }
  }
  const patch: {
    enabled?: boolean;
    trialEnabled?: boolean;
    jonEnabled?: boolean;
    mangaEnabled?: boolean;
    kamiEnabled?: boolean;
    orangeEnabled?: boolean;
    oxeEnabled?: boolean;
    kitsuneEnabled?: boolean;
    flixEnabled?: boolean;
    jonSiteUrl?: string | null;
    mangaSiteUrl?: string | null;
    kamiSiteUrl?: string | null;
    orangeSiteUrl?: string | null;
    oxeSiteUrl?: string | null;
    kitsuneSiteUrl?: string | null;
    flixSiteUrl?: string | null;
    siteUrl?: string | null;
    graphqlUrl?: string | null;
  } = {};
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean") {
      throw new HqControlError(400, "HQ_CONTROL_INVALID", "enabled precisa ser true ou false.");
    }
    patch.enabled = input.enabled;
  }
  if (input.trialEnabled !== undefined) {
    if (typeof input.trialEnabled !== "boolean") {
      throw new HqControlError(400, "HQ_CONTROL_INVALID", "trialEnabled precisa ser true ou false.");
    }
    patch.trialEnabled = input.trialEnabled;
  }
  for (const field of ["jonEnabled", "mangaEnabled", "kamiEnabled", "orangeEnabled", "oxeEnabled", "kitsuneEnabled", "flixEnabled"] as const) {
    if (input[field] === undefined) continue;
    if (typeof input[field] !== "boolean") {
      throw new HqControlError(400, "HQ_CONTROL_INVALID", `${field} precisa ser true ou false.`);
    }
    patch[field] = input[field] as boolean;
  }
  for (const [field, kind] of [
    ["siteUrl", "site"],
    ["graphqlUrl", "graphql"],
    ["jonSiteUrl", "site"],
    ["mangaSiteUrl", "site"],
    ["kamiSiteUrl", "site"],
    ["orangeSiteUrl", "site"],
    ["oxeSiteUrl", "site"],
    ["kitsuneSiteUrl", "site"],
    ["flixSiteUrl", "site"],
  ] as const) {
    if (input[field] === undefined) continue;
    const raw = input[field];
    if (raw === null || (typeof raw === "string" && raw.trim() === "")) {
      patch[field] = null;
      continue;
    }
    if (typeof raw !== "string") {
      throw new HqControlError(400, "HQ_CONTROL_INVALID", `${field} precisa ser texto ou null.`);
    }
    const validated = validateHqDomainUrl(raw, kind);
    if (validated.ok === false) throw new HqControlError(400, "HQ_CONTROL_INVALID", validated.error);
    patch[field] = validated.value;
  }
  if (input.clearCache !== undefined && typeof input.clearCache !== "boolean") {
    throw new HqControlError(400, "HQ_CONTROL_INVALID", "clearCache precisa ser true ou false.");
  }
  const hasPatch = Object.keys(patch).length > 0;
  if (!hasPatch && input.clearCache !== true) {
    throw new HqControlError(
      400,
      "HQ_CONTROL_INVALID",
      "Nada pra fazer: informe enabled, trialEnabled, jonEnabled, mangaEnabled, kamiEnabled, orangeEnabled, oxeEnabled, kitsuneEnabled, flixEnabled, siteUrl, graphqlUrl, jonSiteUrl, mangaSiteUrl, kamiSiteUrl, orangeSiteUrl, oxeSiteUrl, kitsuneSiteUrl, flixSiteUrl ou clearCache.",
    );
  }

  const actions: Record<string, unknown> = {};
  if (hasPatch) {
    const { domainsChanged } = await service.updateSettings(patch, actor);
    actions.settingsSaved = true;
    actions.domainsChanged = domainsChanged;
    if (domainsChanged) actions.metadataClearedOnDomainChange = true;
  }
  if (input.clearCache === true) {
    actions.cacheCleared = await service.clearCache();
  }
  const status = await buildHqControlStatus(service, probe, providersProbe);
  return { ...status, actions };
}
