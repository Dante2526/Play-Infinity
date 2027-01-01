import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { getAdminMessaging, getAdminDb, getAdminFieldValue } from "../firebaseAdmin";
import { exec as cpExec } from "child_process";
// @ts-ignore - ssh2 é um pacote CJS sem types instalados no projeto
import { Client as SshClient } from "ssh2";
import { getEncontreiResolverStatus } from "../services/encontreiResolver";
import { getVizerCatalogStatus, getEncontreiCatalogStatus } from "../services/catalogueSources";
import { getSaimoCatalogStatus } from "../services/saimoSqliteStore";
import { getAnidigitalCatalogStatus, isAnidigitalSqliteAvailable, getAnidigitalSqliteLoadError, findAnidigitalDb } from "../services/anidigitalSqliteStore";
import { getMeusAnimesCatalogStatus, isMeusAnimesSqliteAvailable, getMeusAnimesSqliteLoadError, findMeusAnimesDb, isMeusAnimesCatalogReady } from "../services/meusanimesSqliteStore";
import { checkVizerHealth } from "../services/vizerDomains";
import { getSentinelStatusShared, requestSentinelCheck, dismissSentinelAlerts, setSentinelPruneConfig, restorePrunedChannel, pruneConfirmedChannelsNow, registerAdminPushToken, sendPushToAdmins } from "../services/adminSentinel";
import { isDelinquentUser } from "../services/dunningWatcher";
import { mergeAuthoritativeUserDocs } from "../services/userDocs";
import { listAllReferralCredits, revokeReferralCreditById } from "../services/referralDiscount";
import { buildPushPayload, isDeadFcmTokenError } from "../services/pushPayload";
import { probeHealthMedia } from "../services/playbackHealth";
import { fetchAdminPlaybackNow } from "../services/playbackLeases";
import { hqNowService } from "../services/hqNow";
import { hqProvidersService } from "../services/hqProviders";
import { applyHqControlUpdate, buildHqControlStatus, HqControlError, hqSettingsService } from "../services/hqSettings";
import { readTextWithCap } from "../utils/httpSecurity";
import { isPrivateOrLocalHost } from "../utils/helpers";
import { classifyAndroidJobs, classifyWorkflowKind, filterVisibleDeployRuns, groupUpdateRuns, isAndroidWorkflow, isDeployWorkflow, isFailureConclusion, isQueuedStatus, pickLatestDeployRun } from "../../src/utils/deployRuns";
import { alternateWwwUrl, escalateProbeBudget, isSameFamilySuccessor, orderProofTitles, runByteRepairLadder, BYTE_BLOCKED_TITLE } from "../services/byteAutoRepair";

export const adminOpsRouter = Router();

/**
 * GET /api/admin/playback-now — aparelhos com player aberto agora
 * (lease vivo), por uid. Protegido por requireAdminAuth em /api/admin.
 * Erro de leitura vira available:false (painel não inventa aparelho).
 */
adminOpsRouter.get("/playback-now", async (_req: Request, res: Response) => {
  try {
    res.json({ success: true, ...(await fetchAdminPlaybackNow()) });
  } catch (err: any) {
    console.warn("[AdminOps] playback-now indisponível:", err?.message || err);
    res.json({ success: true, available: false, byUid: {} });
  }
});

/**
 * Cache do probe de playback do monitor (Vidara/Lulu): abrir/recarregar a
 * aba Saúde não pode martelar o upstream — o Vidara limita por IP (429) e
 * o próprio monitor ajudava a manter o limite fechado. Verde confirmado
 * vale 15min (idade exibida na nota); falha re-sonda após 60s.
 */
const playbackProbeCache = new Map<string, { at: number; result: any }>();
/** Byte auto-reparo: último título de prova que verificou mídia por servidor. */
const lastGoodProofTitle = new Map<string, string>();
const PLAYBACK_PROBE_OK_TTL_MS = 15 * 60 * 1000;
const PLAYBACK_PROBE_FAIL_TTL_MS = 60 * 1000;

/** Tipo da resposta global do fetch (o `Response` deste arquivo é o do Express). */
type FetchResponse = Awaited<ReturnType<typeof fetch>>;

const ORACLE_VPS_HOST = process.env.ORACLE_VPS_HOST || ""; // sem fallback embutido: host só via env
const ORACLE_VPS_PORT = parseInt(process.env.ORACLE_VPS_PORT || "22", 10);
const ORACLE_VPS_USER = process.env.ORACLE_VPS_USER || "ubuntu";
const ORACLE_HEALTH_URL = process.env.ORACLE_HEALTH_URL || "https://play-infinity.stream/api/health";

/**
 * Lê a chave privada SSH da VPS localmente
 */
function getSshPrivateKey(): string | null {
  const possiblePaths = [
    path.join(process.cwd(), "oracle-vps.key"),
    path.join(process.cwd(), "secrets", "oracle-vps.key"),
    "/home/ubuntu/play-infinity/secrets/oracle-vps.key",
    "/home/ubuntu/.ssh/id_rsa",
    "/home/ubuntu/.ssh/id_ed25519",
    "/etc/secrets/oracle-vps.key"
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      try {
        return fs.readFileSync(p, "utf-8");
      } catch (err) {
        console.warn(`[AdminOps] Falha ao ler chave em ${p}:`, err);
      }
    }
  }

  // Fallback para variável de ambiente
  if (process.env.ORACLE_SSH_KEY) {
    return process.env.ORACLE_SSH_KEY;
  }

  return null;
}

/**
 * Executa comandos localmente se estiver rodando dentro da VPS Ubuntu,
 * ou via SSH se estiver rodando em ambiente externo (dev/staging).
 */
async function executeSystemOrSshCommand(command: string, timeoutMs = 25000): Promise<{ stdout: string; stderr: string; code: number }> {
  // Detecta se estamos rodando diretamente no Linux da VPS Oracle
  const isDirectOnVps = process.platform === "linux" && (
    fs.existsSync("/home/ubuntu/play-infinity") ||
    fs.existsSync("/home/ubuntu/.pm2") ||
    process.cwd().includes("/home/ubuntu")
  );

  if (isDirectOnVps) {
    try {
      return await new Promise((resolve) => {
        cpExec(command, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
          resolve({
            stdout: stdout ? stdout.toString() : "",
            stderr: stderr ? stderr.toString() : "",
            code: err ? (typeof err.code === "number" ? err.code : 1) : 0
          });
        });
      });
    } catch (localErr: any) {
      console.warn("[AdminOps] Execução local falhou, tentando fallback SSH:", localErr?.message);
    }
  }

  return executeSshCommand(command, timeoutMs);
}

/**
 * Executa um comando via SSH na VPS Oracle
 */
function executeSshCommand(command: string, timeoutMs = 25000): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    if (!ORACLE_VPS_HOST) {
      return reject(new Error("ORACLE_VPS_HOST não configurado no ambiente do servidor."));
    }
    const privateKey = getSshPrivateKey();
    if (!privateKey) {
      return reject(new Error("Chave SSH (oracle-vps.key) não encontrada no servidor."));
    }

    const conn = new SshClient();
    const timer = setTimeout(() => {
      try { conn.end(); } catch {}
      reject(new Error(`Comando SSH expirou após ${timeoutMs / 1000}s`));
    }, timeoutMs);

    conn.on("ready", () => {
      conn.exec(command, (err: any, stream: any) => {
        if (err) {
          clearTimeout(timer);
          try { conn.end(); } catch {}
          return reject(err);
        }

        let stdout = "";
        let stderr = "";

        stream.on("data", (data: Buffer) => {
          stdout += data.toString();
        });

        stream.stderr.on("data", (data: Buffer) => {
          stderr += data.toString();
        });

        stream.on("close", (code: number) => {
          clearTimeout(timer);
          try { conn.end(); } catch {}
          resolve({ stdout, stderr, code: code || 0 });
        });
      });
    });

    conn.on("error", (err: any) => {
      clearTimeout(timer);
      reject(err);
    });

    try {
      conn.connect({
        host: ORACLE_VPS_HOST,
        port: ORACLE_VPS_PORT,
        username: ORACLE_VPS_USER,
        privateKey,
        readyTimeout: 8000,
        keepaliveInterval: 2000
      });
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
}

/**
 * GET /api/admin/health-check
 * Checa a saúde dos domínios homologados de forma autenticada
 *
 * Cada resultado carrega:
 *  - category: "catalog" (Vizer/Encontrei/Saimo/AnimesDigital), "server"
 *    (provedores de vídeo individuais: MixDrop, Streamtape, Byse, players
 *    embed) ou "api" (TMDB) — o painel agrupa por essa categoria.
 *  - Verde por categoria: card de catálogo/site fica ONLINE quando o site
 *    responde ok (a promessa dele é o site no ar); card de servidor de
 *    vídeo só fica ONLINE com prova de reprodução de título real, e sem
 *    prova é âmbar NAO_CONFIRMADO/SEM_FONTE. Timeout de site/catálogo sem
 *    resposta definitiva é NAO_CONFIRMADO transitório, nunca estado
 *    permanente de site que respondeu ok.
 *  - speedKbps: throughput aproximado de download (KB/s) medido ao ler o
 *    corpo da resposta (até 256KB) — indicativo de "velocidade" do host
 *    servindo a VPS; null quando não há corpo suficiente pra medir.
 */
adminOpsRouter.get("/health-check", async (req: Request, res: Response) => {
  // Probes em paralelo, mas o ramo Byse é sequencial (resolve até 30s
  // + mídia até 10s) e passa do socket global de 30s na VPS saturada:
  // resetava o painel antes da resposta. Sem restore manual.
  req.socket?.setTimeout(90_000);
  // ?fresh=1 fura o cache do probe Vidara/Lulu (refresh manual consciente).
  const freshProbe = req.query.fresh === "1";
  const tmdbApiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY;
  const isProbeTimeout = (error: any) => error?.name === "TimeoutError" || error?.name === "AbortError";

  // Cookie de sessão do encontrei.me (fórum IPS exige login desde out/2026).
  // Sem esse cookie o site redireciona tudo para /login/ — o health check
  // precisa enviá-lo para validar o estado REAL (sessão logada vs login).
  const encontreiCookie = process.env.ENCONTREI_COOKIE || "";

  /**
   * Mede a velocidade aproximada de download lendo até maxBytes do corpo da
   * resposta (com cancelamento do restante). Retorna KB/s, ou null quando o
   * corpo é pequeno/ausente demais pra uma leitura estável.
   */
  async function measureDownloadSpeed(response: FetchResponse, maxBytes = 256 * 1024, maxMs = 4000): Promise<number | null> {
    try {
      const reader = (response as any).body?.getReader?.();
      if (!reader) return null;
      const start = Date.now();
      const deadline = start + maxMs;
      let size = 0;
      while (size < maxBytes && Date.now() < deadline) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
      }
      await reader.cancel().catch(() => {});
      const ms = Date.now() - start;
      // Threshold conservador: páginas HTML comprimidas (br/gzip) chegam em
      // poucos ms — leituras instantâneas são ruído, não throughput real.
      if (size < 16384 || ms < 25) return null;
      return Math.round((size / 1024) / (ms / 1000));
    } catch {
      return null;
    }
  }

  /** Lê até maxBytes do corpo como texto já medindo a velocidade. */
  async function readBodyWithSpeed(response: FetchResponse, maxBytes = 512 * 1024): Promise<{ text: string; speedKbps: number | null }> {
    try {
      const reader = (response as any).body?.getReader?.();
      if (!reader) {
        const { text, exceeded } = await readTextWithCap(response as any, maxBytes);
        return { text: exceeded ? "" : text, speedKbps: null };
      }
      const start = Date.now();
      const chunks: Buffer[] = [];
      let size = 0;
      while (size < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value.subarray(0, maxBytes - size));
        chunks.push(chunk);
        size += chunk.length;
      }
      await reader.cancel().catch(() => {});
      const ms = Date.now() - start;
      const speedKbps = size >= 16384 && ms >= 25 ? Math.round((size / 1024) / (ms / 1000)) : null;
      return { text: Buffer.concat(chunks).toString("utf8"), speedKbps };
    } catch {
      return { text: "", speedKbps: null };
    }
  }

  /**
   * Validação dedicada do encontrei.me:
   * - Envia o cookie de sessão (se configurado via ENCONTREI_COOKIE)
   * - Detecta se caiu na página de login (sessão expirada) mesmo com HTTP 200
   * - Retorna ONLINE apenas se o conteúdo carregou de verdade
   */
  const checkEncontrei = async () => {
    const start = Date.now();
    try {
      const headers: Record<string, string> = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      };
      if (encontreiCookie) {
        headers["Cookie"] = encontreiCookie;
      }

      const response = await fetch("https://encontrei.me", {
        signal: AbortSignal.timeout(8000),
        headers,
        redirect: "follow",
      });
      const latency = Date.now() - start;
      const statusCode = response.status;

      // HTTP OK não basta: sem sessão válida o site redireciona pra /login/
      // e responde 200 com a página de login (falso positivo de "ONLINE").
      const finalUrl = response.url || "";
      const { text: body, speedKbps } = await readBodyWithSpeed(response);
      const pageTitle = (body.match(/<title>([^<]*)<\/title>/) || [""])[1] || "";
      const isLoginPage =
        finalUrl.includes("/login") ||
        body.includes("elUser_login") ||
        /^\s*login\b/i.test(pageTitle);

      if (statusCode >= 200 && statusCode < 400 && !isLoginPage) {
        return {
          name: "Catálogo Encontrei.me",
          url: "https://encontrei.me",
          status: "ONLINE" as const,
          category: "catalog" as const,
          latencyMs: latency,
          statusCode,
          catalog: getEncontreiCatalogStatus(),
          ...(speedKbps ? { speedKbps } : {}),
        };
      }

      return {
        name: "Catálogo Encontrei.me",
        url: "https://encontrei.me",
        status: "OFFLINE" as const,
        category: "catalog" as const,
        latencyMs: latency,
                statusCode,
        catalog: getEncontreiCatalogStatus(),
        error: isLoginPage
          ? (encontreiCookie
              ? "Sessão expirada/inválida: recapturar ENCONTREI_COOKIE (logar no site com \"Manter-me conectado\" + F12 > Network > Cookie)."
              : "ENCONTREI_COOKIE não configurado: site exige login e redireciona para /login/.")
          : `Resposta inválida HTTP ${statusCode}`,
      };
    } catch (error: any) {
      const timeout = isProbeTimeout(error);
      return {
        name: "Catálogo Encontrei.me",
        url: "https://encontrei.me",
        status: (timeout ? "NAO_CONFIRMADO" : "OFFLINE") as "NAO_CONFIRMADO" | "OFFLINE",
        category: "catalog" as const,
        latencyMs: null,
        statusCode: 0,
        catalog: getEncontreiCatalogStatus(),
        ...(timeout
          ? { note: "Timeout ao consultar o site — resultado inconclusivo neste probe; re-sonda automática." }
          : { error: `Possível bloqueio Cloudflare ao IP da VPS: ${error?.message || "fetch falhou"}` }),
      };
    }
  };

  // Use the resolver's domain order; a failed live check never deletes the snapshot.
  const checkVizer = async () => {
    const result: any = await checkVizerHealth();
    // Site/listagem ok já volta ONLINE do checkVizerHealth. Falha de rede/
    // timeout sem resposta definitiva é inconclusiva (âmbar transitório);
    // listagem inválida, HTTP de erro ou domínio novo seguem OFFLINE com causa.
    // Vizer é só descoberta (primário: Encontrei) — o card diz isso pra
    // troca de domínio dele não parecer catálogo quebrado.
    const roleNote = "Fonte de descoberta (estreia/episódio fundo); catálogo primário é o Encontrei.";
    if (result.status === "OFFLINE" && /falha ou timeout/i.test(result.error || "")) {
      const { error, ...rest } = result;
      return { ...rest, status: "NAO_CONFIRMADO" as const, category: "catalog" as const, catalog: getVizerCatalogStatus(), note: `Timeout/falha de rede ao consultar a listagem — resultado inconclusivo neste probe; re-sonda automática. ${roleNote}` };
    }
    return { ...result, category: "catalog" as const, catalog: getVizerCatalogStatus(), note: roleNote };
  };

  const checkSaimo = async () => {
    const start = Date.now();
    try {
      const response = await fetch("https://saimo-tv.pages.dev/movies", {
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        },
        redirect: "follow",
      });
      const latency = Date.now() - start;
      const statusCode = response.status;
      const speedKbps = await measureDownloadSpeed(response);
      return {
        name: "Catálogo Saimo TV",
        url: "https://saimo-tv.pages.dev/movies",
        category: "catalog" as const,
        status: (statusCode >= 200 && statusCode < 400 ? "ONLINE" : "OFFLINE") as "ONLINE" | "OFFLINE",
        latencyMs: latency,
        statusCode,
        catalog: getSaimoCatalogStatus(),
        ...(statusCode >= 200 && statusCode < 400 ? { note: "Site do catálogo no ar — reprodução é provada no card de vídeo/lookup." } : {}),
        ...(speedKbps ? { speedKbps } : {}),
        ...(statusCode >= 400 ? { error: `HTTP ${statusCode}` } : {}),
      };
    } catch (error: any) {
      const timeout = isProbeTimeout(error);
      return {
        name: "Catálogo Saimo TV",
        url: "https://saimo-tv.pages.dev/movies",
        category: "catalog" as const,
        status: (timeout ? "NAO_CONFIRMADO" : "OFFLINE") as "NAO_CONFIRMADO" | "OFFLINE",
        latencyMs: null,
        statusCode: 0,
        catalog: getSaimoCatalogStatus(),
        ...(timeout
          ? { note: "Timeout ao consultar o site — resultado inconclusivo neste probe; re-sonda automática." }
          : { error: error?.message || "fetch falhou" }),
      };
    }
  };

  /**
   * Catálogo AnimesDigital (animes dublado/legendado):
   * - Site + CDN via https://animesdigital.org (mesma origem do resolver)
   * - Stats do catálogo SQLite local (data/anidigital-catalog.db), quando o
   *   runtime suporta node:sqlite e o .db está presente. Enquanto isso não
   *   acontecer, o campo `note` explica o motivo (ex.: Node 20) e o lookup
   *   segue funcionando via live search.
   */
  const checkAnidigital = async () => {
    const catalog = getAnidigitalCatalogStatus();
    let note: string | undefined;
    if (!isAnidigitalSqliteAvailable()) {
      note = `Catálogo SQLite local inativo (${getAnidigitalSqliteLoadError() || "node:sqlite indisponível"}) — lookup via live search.`;
    } else if (!findAnidigitalDb()) {
      note = "anidigital-catalog.db não encontrado no servidor — lookup via live search.";
    } else if (!catalog.episodes) {
      note = "Catálogo SQLite local vazio — lookup via live search.";
    }
    const start = Date.now();
    try {
      const response = await fetch("https://animesdigital.org", {
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        },
        redirect: "follow",
      });
      const latency = Date.now() - start;
      const statusCode = response.status;
      const speedKbps = await measureDownloadSpeed(response);
      const online = statusCode >= 200 && statusCode < 400;
      return {
        name: "Catálogo AnimesDigital",
        url: "https://animesdigital.org",
        category: "catalog" as const,
        status: (online ? "ONLINE" : "OFFLINE") as "ONLINE" | "OFFLINE",
        latencyMs: latency,
        statusCode,
        catalog,
        ...(online || note
          ? { note: [online ? "Site no ar — reprodução é provada no card de vídeo/lookup." : null, note].filter(Boolean).join(" ") }
          : {}),
        ...(speedKbps ? { speedKbps } : {}),
        ...(online ? {} : { error: `HTTP ${statusCode}` }),
      };
    } catch (error: any) {
      const timeout = isProbeTimeout(error);
      return {
        name: "Catálogo AnimesDigital",
        url: "https://animesdigital.org",
        category: "catalog" as const,
        status: (timeout ? "NAO_CONFIRMADO" : "OFFLINE") as "NAO_CONFIRMADO" | "OFFLINE",
        latencyMs: null,
        statusCode: 0,
        catalog,
        ...(timeout || note
          ? { note: [timeout ? "Timeout ao consultar o site — resultado inconclusivo neste probe; re-sonda automática." : null, note].filter(Boolean).join(" ") }
          : {}),
        ...(timeout ? {} : { error: error?.message || "fetch falhou" }),
      };
    }
  };

  /**
   * Catálogo MeusAnimes / MeusDoramas (animes dublado/legendado via Blogger MP4):
   * - Site + API via https://serv01.meusdoramas.club
   * - Stats do catálogo SQLite local (data/meusanimes-catalog.db), com fallback
   *   automático pro modo live quando o .db ainda não está presente.
   */
  const checkMeusAnimes = async () => {
    const catalog = getMeusAnimesCatalogStatus();
    // Trava da sonda (Near, 2026-12-30): sem catálogo, não sonda o site
    // nem o lookup — card honesto aguardando o .db, sem verde de modo live.
    if (!isMeusAnimesCatalogReady()) {
      const cause = !isMeusAnimesSqliteAvailable()
        ? `Catálogo SQLite local inativo (${getMeusAnimesSqliteLoadError() || "node:sqlite indisponível"})`
        : !findMeusAnimesDb()
          ? "meusanimes-catalog.db não encontrado no servidor"
          : "Catálogo SQLite local vazio";
      return {
        name: "Catálogo MeusAnimes",
        url: "https://meusanimes.blog",
        category: "catalog" as const,
        status: "NAO_CONFIRMADO" as const,
        latencyMs: null,
        statusCode: 0,
        catalog,
        note: `${cause} — sonda travada até o catálogo existir; servidor fora do seletor/cascata.`,
      };
    }
    let note: string | undefined;
    const start = Date.now();
    try {
      const response = await fetch("https://serv01.meusdoramas.club/dashboard.php", {
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        },
        redirect: "follow",
      });
      const latency = Date.now() - start;
      const statusCode = response.status;
      const speedKbps = await measureDownloadSpeed(response);
      const online = statusCode >= 200 && statusCode < 400;
      return {
        name: "Catálogo MeusAnimes",
        url: "https://meusanimes.blog",
        category: "catalog" as const,
        status: (online ? "ONLINE" : "OFFLINE") as "ONLINE" | "OFFLINE",
        latencyMs: latency,
        statusCode,
        catalog,
        ...(online || note
          ? { note: [online ? "Site no ar — reprodução é provada no card de vídeo/lookup." : null, note].filter(Boolean).join(" ") }
          : {}),
        ...(speedKbps ? { speedKbps } : {}),
        ...(online ? {} : { error: `HTTP ${statusCode}` }),
      };
    } catch (error: any) {
      const timeout = isProbeTimeout(error);
      return {
        name: "Catálogo MeusAnimes",
        url: "https://meusanimes.blog",
        category: "catalog" as const,
        status: (timeout ? "NAO_CONFIRMADO" : "OFFLINE") as "NAO_CONFIRMADO" | "OFFLINE",
        latencyMs: null,
        statusCode: 0,
        catalog,
        ...(timeout || note
          ? { note: [timeout ? "Timeout ao consultar o site — resultado inconclusivo neste probe; re-sonda automática." : null, note].filter(Boolean).join(" ") }
          : {}),
        ...(timeout ? {} : { error: error?.message || "fetch falhou" }),
      };
    }
  };


  // Prova de reprodução por servidor: título real que o provedor devolve,
  // verificado via /api/playback-health (lookup + prefixo de mídia) — verde
  // só com mídia verificada, nunca homepage 200. Rauls (336108) S1E1
  // dublado confirmado em MixDrop/StreamTape/Byse/Lulu em produção
  // 2026-12-14; VIP/Watch não têm Rauls, testam Duna: Parte Dois (693134)
  // e, sem fonte nele, Breaking Bad (1396) S1E1 antes de SEM_FONTE.
  type ProofTitle = { id: number; type: "movie" | "tv"; name: string; s?: number; e?: number; label: string };
  const RAULS: ProofTitle = { id: 336108, type: "tv", name: "Rauls", s: 1, e: 1, label: "Rauls S1E1" };
  const RAULS_E2: ProofTitle = { ...RAULS, e: 2, label: "Rauls S1E2" };
  const DUNA: ProofTitle = { id: 693134, type: "movie", name: "Duna: Parte Dois", label: "Duna: Parte Dois" };
  const BREAKING: ProofTitle = { id: 1396, type: "tv", name: "Breaking Bad", s: 1, e: 1, label: "Breaking Bad S1E1" };
  const staticTargets: Array<{ name: string; url: string; type: string; category: "server" | "api"; accept403?: boolean; userAgent?: string; antiBotNote?: string; proof?: { serverKey: string; titles: ProofTitle[] } }> = [
    { name: "MixDrop", url: "https://mxdrop.top", type: "html", category: "server", proof: { serverKey: "srv_mixdrop", titles: [RAULS, RAULS_E2] } },
    { name: "Streamtape", url: "https://streamtape.com", type: "html", category: "server", proof: { serverKey: "srv_streamtape", titles: [RAULS, RAULS_E2] } },
    // Byse (bysebuho.com — entrypoint oficial que resolve embed_frame_url rotativo)
    // fica atrás de anti-bot/Cloudflare: um probe simples leva HTTP 403 mesmo com
    // o UA real do player (Chrome 131). 403 = host vivo; timeout/DNS/5xx = offline.
    { name: "Byse", url: "https://bysebuho.com", type: "html", category: "server", accept403: true,
      antiBotNote: "Anti-bot ativo: HTTP 403 é a resposta esperada deste probe — a reprodução usa PoW/tickets e segue normal.",
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      // Dois títulos como os irmãos: só o E1 fazia uma cópia fria/morta
      // pintar o card inteiro de amarelo sem tentar o reserva.
      proof: { serverKey: "srv_byse", titles: [RAULS, RAULS_E2] } },
    { name: "VIP Player", url: "https://myembed.biz", type: "html", category: "server", proof: { serverKey: "srv_vip", titles: [DUNA, BREAKING] } },
    { name: "Watchplayer", url: "https://v2.watchplay.shop", type: "html", category: "server", proof: { serverKey: "srv_watchplay", titles: [DUNA, BREAKING] } },
    { name: "Streamberry (Vidara)", url: "https://streamberry.com.br", type: "html", category: "server", proof: { serverKey: "srv_vidara", titles: [RAULS, RAULS_E2] } },
    { name: "TMDB API", url: `https://api.themoviedb.org/3/configuration?api_key=${tmdbApiKey}`, type: "json", category: "api" }
  ];

  // Health checks dos endpoints de PLAYBACK reais (novos servidores homologados)
  // Testam os endpoints de LOOKUP (disponibilidade) — não o streaming direto.
  // Usam TMDB ID numérico + nome real para evitar 400/403.
  const baseUrl = process.env.PUBLIC_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;
  type PlaybackTarget = {
    name: string;
    url: string;
    category: "playback";
    serverKey: string;
    proofLabel: string;
    // Título de teste que o provedor realmente tem, provado via
    // /api/playback-health (lookup + prefixo de mídia) — verde só com
    // mídia verificada (M6), igual aos servidores individuais.
    health: { id: number; type: "movie" | "tv"; name: string; s?: number; e?: number };
    // Título reserva comprovado: só é sondado quando o primário responde
    // available=false (sem fonte), nunca em erro/timeout — ausência num
    // título não é provedor caído, mas erro não pode ser mascarado.
    fallbacks?: Array<{ url: string; proofLabel: string; health: PlaybackTarget["health"] }>;
  };
  const playbackTargets: PlaybackTarget[] = [
    // Saimo: usa /api/saimo-lookup com id numérico (The Shawshank Redemption = 278);
    // o endpoint lê req.query.id — tmdb_id retornava 400 e marcava OFFLINE à toa.
    // Confirmado available=true dublado em produção em 2026-12-15.
    {
      name: "Saimo (lookup)",
      // 2026-12-29: cópias do 278 estouravam a sonda de mídia 3/3
      // (unknown/timeout em ~7,6s) com lookup available dublado —
      // título de prova lento pintava o card amarelo sem provar queda.
      // Duna: Parte Dois verificou mídia dublada em 1,16s no mesmo
      // dia; 278 fica de reserva.
      url: `${baseUrl}/api/saimo-lookup?type=movie&id=693134`,
      category: "playback",
      serverKey: "srv_saimo_hls",
      proofLabel: "Duna: Parte Dois",
      health: { id: 693134, type: "movie", name: "Duna: Parte Dois" },
      fallbacks: [
        { url: `${baseUrl}/api/saimo-lookup?type=movie&id=278`, proofLabel: "Um Sonho de Liberdade", health: { id: 278, type: "movie", name: "Um Sonho de Liberdade" } },
      ],
    },
    // AnimesDigital: o teste TEM que ser título/episódio que o provedor
    // tem. One Piece S1E1 NÃO tem fonte dublada nele (available=false +
    // playback-health not_in_anidigital_catalog em 2026-12-15; a numeração
    // dublada dele é absoluta e o começo não está no catálogo) — testar
    // E1 deixava o card amarelo permanente sem provar nada. One Piece
    // Ep. 324 dublado e, de reserva, Dragon Ball Z (12971) S1E1 dublado:
    // os dois com mídia verificada (media_verified) em produção na mesma
    // data. (O id antigo, 1399, é Game of Thrones — nunca teve anime.)
    {
      name: "AnimesDigital (lookup)",
      url: `${baseUrl}/api/anidigital-lookup?type=tv&tmdb_id=37854&s=1&e=324&name=One%20Piece`,
      category: "playback",
      serverKey: "srv_anidigital",
      proofLabel: "One Piece Ep. 324",
      health: { id: 37854, type: "tv", name: "One Piece", s: 1, e: 324 },
      fallbacks: [
        { url: `${baseUrl}/api/anidigital-lookup?type=tv&tmdb_id=12971&s=1&e=1&name=Dragon%20Ball%20Z`, proofLabel: "Dragon Ball Z S1E1", health: { id: 12971, type: "tv", name: "Dragon Ball Z", s: 1, e: 1 } },
      ],
    },
    {
      name: "MeusAnimes (lookup)",
      url: `${baseUrl}/api/meusanimes-lookup?type=tv&tmdb_id=73223&s=2&e=1&name=Black%20Clover`,
      category: "playback",
      serverKey: "srv_meusanimes",
      proofLabel: "Black Clover T2E1",
      health: { id: 73223, type: "tv", name: "Black Clover", s: 2, e: 1 },
      fallbacks: [
        { url: `${baseUrl}/api/meusanimes-lookup?type=tv&tmdb_id=37854&s=1&e=1&name=One%20Piece`, proofLabel: "One Piece S1E1", health: { id: 37854, type: "tv", name: "One Piece", s: 1, e: 1 } },
      ],
    },
    // Streamberry Vidara/Lulu: Rauls (TMDB 336108) S1E1 — título do
    // catálogo Streamberry com player VIDARA DUB e LULU DUB. Lulu
    // confirmado available=true dublado em produção 2× em 2026-12-12
    // (8,9s frio / 3,3s). Vidara: extração era paralela e tomava 429 em
    // todos os candidatos no IP da VPS — serializada na mesma data;
    // verde exige available=true + mídia, sem atalho.
    // 2026-12-16: card do Vidara amarelo SEM_FONTE num probe, mas o
    // Rauls S1E1 NÃO saiu do catálogo — lookup seguinte available=true
    // dublado + playback-health media_verified nos dois provedores.
    // Era falha transitória de extração pintada como ausência. Reserva
    // Rauls S1E2 (lookup available dublado + media_verified em
    // Vidara E Lulu na mesma data) no mesmo desenho do Ani: só entra
    // em available=false, nunca em erro/timeout/429.
    {
      name: "Vidara HD (lookup)",
      url: `${baseUrl}/api/streamberry-lookup?provider=vidara&type=tv&id=336108&name=Rauls&s=1&e=1`,
      category: "playback",
      serverKey: "srv_vidara",
      proofLabel: "Rauls S1E1",
      health: { id: 336108, type: "tv", name: "Rauls", s: 1, e: 1 },
      fallbacks: [
        { url: `${baseUrl}/api/streamberry-lookup?provider=vidara&type=tv&id=336108&name=Rauls&s=1&e=2`, proofLabel: "Rauls S1E2", health: { id: 336108, type: "tv", name: "Rauls", s: 1, e: 2 } },
      ],
    },
  ];

  // Encontrei, Vizer, Saimo e AnimesDigital usam validação dedicada (cookie de
  // sessão, detecção de migração de domínio e catálogo SQLite, respectivamente);
  // os demais alvos (servidores de vídeo individuais + TMDB) seguem com fetch
  // simples + medição de velocidade de download.
  // Health checks dos endpoints de playback (novos servidores).
  // ONLINE exige available=true com mídia no lookup E prova de mídia via
  // /api/playback-health no título de teste (M6): lookup available +
  // streamUrl/dub sem mídia verificada é NAO_CONFIRMADO, nunca verde.
  // HTTP 200 com {available:false} NÃO é OFFLINE: o lookup respondeu
  // saudável, só não tem fonte pro título de teste — estado distinto
  // SEM_FONTE (âmbar). OFFLINE fica pra erro/timeout/5xx/corpo inválido e
  // available=true sem mídia. Vidara/Lulu testam Rauls S1E1 (fonte real
  // no catálogo Streamberry) com cache de probe — verde é available=true
  // confirmado, nunca presumido.
  const playbackResults = await Promise.all(
    playbackTargets.map(async (target) => {
      // Trava da sonda: sem catálogo MeusAnimes, a prova de reprodução
      // dele não roda na bateria — card honesto aguardando o .db.
      if (target.serverKey === "srv_meusanimes" && !isMeusAnimesCatalogReady()) {
        return {
          name: target.name,
          url: target.url,
          category: target.category,
          serverKey: target.serverKey,
          status: "NAO_CONFIRMADO" as const,
          latencyMs: null,
          statusCode: 0,
          note: "Sonda travada até o catálogo SQLite existir — servidor fora do seletor/cascata.",
        };
      }
      const cacheable = target.serverKey === "srv_vidara";
      if (cacheable && !freshProbe) {
        const hit = playbackProbeCache.get(target.serverKey);
        if (hit) {
          const ttl = hit.result.status === "ONLINE" ? PLAYBACK_PROBE_OK_TTL_MS : PLAYBACK_PROBE_FAIL_TTL_MS;
          const ageMs = Date.now() - hit.at;
          if (ageMs < ttl) {
            const ageMin = Math.max(1, Math.round(ageMs / 60000));
            return {
              ...hit.result,
              note: [hit.result.note, `Probe confirmado há ${ageMin} min (cache do monitor, re-sonda automática).`]
                .filter(Boolean)
                .join(" "),
            };
          }
        }
      }
      try {
        const start = Date.now();
        const attempts = [{ url: target.url, proofLabel: target.proofLabel, health: target.health }, ...(target.fallbacks || [])];
        let response: Awaited<ReturnType<typeof fetch>> | null = null;
        let body = "";
        let speedKbps: number | null | undefined;
        let lookup: any = null;
        let httpOk = false;
        let proofLabel = target.proofLabel;
        let healthTitle = target.health;
        let usedFallback = false;
        let primaryReason = "";
        // Byte auto-reparo na prova: lookup available mas mídia não
        // provada (unknown/timeout — caso Saimo 2026-12-29) não pinta
        // amarelo direto: re-sonda com orçamento escalado (teto 30s) e,
        // persistindo, troca pro título de prova reserva. Verde só com
        // mídia verificada; 429/erro HTTP nunca chama reserva (martelo
        // no mesmo IP / mascarar queda real).
        let proofState: string | null = null;
        let proofReason = "";
        let lookupCandidate = false;
        const probeMedia = async (title: PlaybackTarget["health"], budgetMs: number) => {
          try {
            const q = new URLSearchParams({
              id: String(title.id), type: title.type, name: title.name,
              servers: target.serverKey, startup: "1",
            });
            if (title.type === "tv") { q.set("s", String(title.s || 1)); q.set("e", String(title.e || 1)); }
            const proofRes = await fetch(`${baseUrl}/api/playback-health?${q}`, {
              signal: AbortSignal.timeout(budgetMs),
              headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
            });
            const proofData: any = await proofRes.json().catch(() => null);
            const verdict = proofData?.servers?.[target.serverKey];
            return {
              state: proofRes.ok && verdict?.state ? verdict.state : "unknown",
              reason: verdict?.reason || `upstream_${proofRes.status}`,
            };
          } catch (proofError: any) {
            return { state: "unknown", reason: proofError?.name === "TimeoutError" ? "timeout" : "network" };
          }
        };
        for (let i = 0; i < attempts.length; i++) {
          response = await fetch(attempts[i].url, {
            redirect: "follow",
            signal: AbortSignal.timeout(cacheable ? 20000 : 10000),
            headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" }
          });
          const read = await readBodyWithSpeed(response);
          body = read.text;
          speedKbps = read.speedKbps;
          lookup = null;
          try { lookup = JSON.parse(body); } catch { /* corpo não-JSON */ }
          httpOk = response.status >= 200 && response.status < 400;
          proofLabel = attempts[i].proofLabel;
          healthTitle = attempts[i].health;
          usedFallback = i > 0;
          if (i === 0) primaryReason = String(lookup?.reason || "");
          const hasMedia = Boolean(lookup?.streamUrl) || lookup?.dub === true || lookup?.leg === true;
          lookupCandidate = httpOk && lookup?.available === true && hasMedia;
          proofState = null; proofReason = "";
          if (lookupCandidate) {
            const baseBudget = cacheable ? 20000 : 15000;
            const first = await probeMedia(healthTitle, baseBudget);
            proofState = first.state; proofReason = first.reason;
            if (proofState === "unknown") {
              const outcome = await runByteRepairLadder(`playback:${target.serverKey}`, [{
                kind: "orcamento-sonda",
                run: async () => {
                  const retry = await probeMedia(healthTitle, escalateProbeBudget(baseBudget, 1, 30000));
                  proofState = retry.state; proofReason = retry.reason;
                  return proofState === "available";
                },
              }]);
              if (!outcome.cured && i < attempts.length - 1) {
                console.log(`[byte-auto-repair] playback:${target.serverKey} titulo-prova: ${proofLabel} nao provou (${proofReason}), tentando reserva`);
                continue;
              }
            }
            break;
          }
          if (!(httpOk && lookup?.available === false && lookup?.reason !== "rate_limited" && i < attempts.length - 1)) break;
        }
        const latency = Date.now() - start;
        const online = lookupCandidate && proofState === "available";
        // Transitório/429 no lookup (available=false com reason): prova
        // inconclusiva, re-sonda — NAO_CONFIRMADO, nunca SEM_FONTE (o
        // título pode existir; foi o amarelo errado do Vidara/Ani em
        // 2026-12-16) nem verde sem mídia.
        const transientLookup = httpOk && lookup?.available === false &&
          (lookup?.reason === "transient" || lookup?.reason === "rate_limited");
        const unproven = (httpOk && lookup?.available === true && !online) || transientLookup;
        // Lookup saudável (HTTP ok + JSON com available booleano) sem fonte
        // pro título de teste: SEM_FONTE, não OFFLINE.
        const semFonte = httpOk && lookup?.available === false && !transientLookup;
        const error = !httpOk
          ? `HTTP ${response!.status}`
          : lookup?.available === true
            ? "lookup available=true mas sem mídia (streamUrl/dub/leg ausentes)"
            : "lookup respondeu sem o campo available (corpo inesperado)";
        const result = {
          name: target.name,
          url: target.url,
          category: target.category,
          serverKey: target.serverKey,
          status: online ? ("ONLINE" as const) : unproven ? ("NAO_CONFIRMADO" as const) : semFonte ? ("SEM_FONTE" as const) : ("OFFLINE" as const),
          latencyMs: latency,
          statusCode: response!.status,
          ...(speedKbps ? { speedKbps } : {}),
          ...(online
            ? {
                note: (() => {
                  const audioLabel = lookup?.dub === true || lookup?.audio === "dub"
                    ? " dublado"
                    : lookup?.leg === true || lookup?.audio === "leg"
                      ? " legendado"
                      : "";
                  return usedFallback
                    ? `Prova de reprodução: ${proofLabel}${audioLabel} com mídia verificada (Byte trocou o título de prova — ${target.proofLabel} ${primaryReason === "transient" ? "não resolveu neste probe (transitório)" : "não provou mídia neste probe"}).`
                    : `Prova de reprodução: ${proofLabel}${audioLabel} com mídia verificada (playback-health).`;
                })(),
              }
            : {}),
          ...(unproven ? { note: transientLookup
            ? lookup?.reason === "rate_limited"
              ? "Upstream limitou o IP da VPS (429) na extração — prova inconclusiva, re-sonda automática após a janela; não é título sem fonte."
              : `Lookup não resolveu o título de teste neste probe (${[target.proofLabel, ...(target.fallbacks || []).map((f) => f.proofLabel)].join(" / ")}) por falha transitória — prova inconclusiva, re-sonda automática; não é título sem fonte.`
            : proofState
              ? `Lookup available, mas mídia não provada no playback-health (${proofLabel}: ${proofState}${proofReason ? `/${proofReason}` : ""}) — reprodução não provada, re-sonda automática.`
              : "available=true, mas sem mídia verificada neste probe (streamUrl/dub/leg ausentes) — reprodução não provada." } : {}),
          ...(semFonte
            ? {
                note: `Lookup respondeu (HTTP 200), mas sem fonte pro título de teste (${[target.proofLabel, ...(target.fallbacks || []).map((f) => f.proofLabel)].join(" / ")}) — provedor no ar, título não confirmado.`,
              }
            : {}),
          ...(online || semFonte || unproven ? {} : { error }),
        };
        if (cacheable) playbackProbeCache.set(target.serverKey, { at: Date.now(), result });
        return result;
      } catch (error: any) {
        const result = {
          name: target.name,
          url: target.url,
          category: target.category,
          serverKey: target.serverKey,
          status: "OFFLINE" as const,
          latencyMs: null,
          statusCode: error.response?.status || 0,
          error: error.message
        };
        if (cacheable) playbackProbeCache.set(target.serverKey, { at: Date.now(), result });
        return result;
      }
    })
  );

  // Prova de reprodução dos servidores individuais. Sem isto eles ficavam
  // amarelos "SEM PROVA" pra sempre: homepage 200 não prova título nenhum
  // (regra do verde verdadeiro), mas ninguém sondava um título real.
  // Resultado cacheado como Vidara/Lulu (verde 15min com idade na nota,
  // falha re-sonda em 60s; ?fresh=1 fura) pra auto-refresh de 60s do
  // painel não martelar PoW/extração dos provedores.
  type ServerProof = { state: "available" | "unavailable" | "unknown"; reason: string; label: string; audio?: string; };
  const proofReasonLabel = (reason: string) =>
    reason === "timeout" ? "probe estourou o prazo"
    : reason === "busy" ? "probe ocupado"
    : reason === "cold_resolution" ? "fonte fria, resolução não aqueceu a tempo"
    : reason === "byse_resolution_failed" ? "resolução Byse falhou (PoW/ticket não entregou mídia verificada)"
    : reason === "byse_resolution_timeout" ? "resolução Byse estourou o prazo"
    : reason === "byse_no_source" ? "sem fonte Byse pro título"
    : reason === "resolver_no_media" ? "resolver não entregou mídia"
    : reason === "lookup_conflicts_catalogue" ? "catálogo lista a fonte, mas o resolver não verificou mídia"
    // upstream_502 aqui é o NOSSO resolver (md-stream/byse-resolve via
    // playback-health) sem fonte verificada — não o upstream direto;
    // chamar de "upstream respondeu" pintava a causa errada no card.
    : reason.startsWith("upstream_") ? `resolver interno respondeu ${reason.slice(9)} (sem fonte verificada neste probe)`
    : reason === "network" ? "falha de rede no probe"
    : reason;
  const runServerProof = async (target: (typeof staticTargets)[number]): Promise<ServerProof | null> => {
    if (!target.proof) return null;
    const cacheKey = "proof:" + target.proof.serverKey;
    const previous = playbackProbeCache.get(cacheKey);
    if (!freshProbe && previous) {
      const ttl = previous.result.state === "available" ? PLAYBACK_PROBE_OK_TTL_MS : PLAYBACK_PROBE_FAIL_TTL_MS;
      if (Date.now() - previous.at < ttl) return previous.result;
    }
    const probeTitle = async (title: ProofTitle, budgetMs = 20000): Promise<ServerProof> => {
      try {
        if (target.proof!.serverKey === "srv_byse") {
          // Byse frio no playback-health é unknown (cold_resolution) e o
          // cache dele trava a re-sonda: resolve de verdade (PoW/ticket)
          // e verifica o prefixo da mídia, sem expor a URL no card.
          const q = new URLSearchParams({ id: String(title.id), name: title.name, s: String(title.s || 1), e: String(title.e || 1) });
          const resolved = await fetch(`${baseUrl}/api/byse-resolve?${q}`, { signal: AbortSignal.timeout(30000) });
          const data: any = await resolved.json().catch(() => null);
          if (!resolved.ok || !data?.success || !data?.proxyUrl) {
            return { state: resolved.status === 404 ? "unavailable" : "unknown", reason: data?.reason || `upstream_${resolved.status}`, label: title.label };
          }
          const media = await probeHealthMedia(baseUrl + data.proxyUrl, AbortSignal.timeout(escalateProbeBudget(10000, budgetMs > 20000 ? 1 : 0, 15000)));
          return { state: media.state, reason: media.reason, label: title.label, audio: "dub" };
        }
        const q = new URLSearchParams({ id: String(title.id), type: title.type, name: title.name, servers: target.proof!.serverKey, startup: "1" });
        if (title.type === "tv") { q.set("s", String(title.s || 1)); q.set("e", String(title.e || 1)); }
        const response = await fetch(`${baseUrl}/api/playback-health?${q}`, { signal: AbortSignal.timeout(budgetMs) });
        const data: any = await response.json().catch(() => null);
        const verdict = data?.servers?.[target.proof!.serverKey];
        if (!response.ok || !verdict?.state) {
          return { state: "unknown", reason: `upstream_${response.status}`, label: title.label };
        }
        return { state: verdict.state, reason: verdict.reason || "", label: title.label, audio: verdict.audio };
      } catch (error: any) {
        return { state: "unknown", reason: error?.name === "TimeoutError" ? "timeout" : "network", label: title.label };
      }
    };
    // Agregação honesta: available encerra; inconclusivo vence ausência
    // (E1 unknown + E2 sem fonte NÃO é SEM_FONTE — a última tentativa
    // mandando sozinha pintava o estado errado). Transitório ganha uma
    // segunda passada nos títulos inconclusivos antes do amarelo: um
    // soluço único do resolver não é prova de nada.
    // Byte auto-reparo: último título que provou vai primeiro; a
    // segunda passada (inconclusivos) usa orçamento escalado com teto.
    const orderedTitles = orderProofTitles(target.proof.titles, lastGoodProofTitle.get(target.proof.serverKey));
    let results: ServerProof[] = [];
    for (let pass = 0; pass < 2; pass++) {
      const titles = pass === 0
        ? orderedTitles
        : orderedTitles.filter((t) => results[target.proof!.titles.indexOf(t)]?.state === "unknown");
      if (!titles.length) break;
      for (const title of titles) {
        const result = await probeTitle(title, escalateProbeBudget(20000, pass, 30000));
        const index = target.proof.titles.indexOf(title);
        results[index] = result;
        if (result.state === "available") break;
      }
      if (results.some((r) => r?.state === "available")) break;
      if (!results.some((r) => r?.state === "unknown")) break;
    }
    const proven = results.find((r) => r?.state === "available");
    const inconclusive = results.find((r) => r?.state === "unknown");
    let last: ServerProof = proven || inconclusive || results.find(Boolean) ||
      { state: "unknown", reason: "network", label: target.proof.titles[0].label };
    if (proven) lastGoodProofTitle.set(target.proof.serverKey, proven.label);
    playbackProbeCache.set(cacheKey, { at: Date.now(), result: last });
    return last;
  };

  const [encontreiResult, vizerResult, saimoResult, anidigitalResult, meusanimesResult, hqResult, hqProvidersResult, ...staticResults] = await Promise.all([
    checkEncontrei(),
    checkVizer(),
    checkSaimo(),
    checkAnidigital(),
    checkMeusAnimes(),
    // HQ Now: probe GraphQL leve/cacheado — ONLINE só com resposta
    // válida, timeout NAO_CONFIRMADO, erro OFFLINE com causa.
    // Desligado pelo painel (Controle HQ Now) não sonda nem fica
    // verde: OFFLINE honesto com a causa, sem bater no upstream.
    (async () => {
      const hqSettings = await hqSettingsService.getSettings().catch(() => null);
      if (hqSettings && hqSettings.enabled === false) {
        return {
          name: "Catálogo HQ Now",
          url: hqSettings.effectiveSiteUrl,
          category: "catalog" as const,
          status: "OFFLINE" as const,
          latencyMs: null,
          statusCode: 503,
          note: "Desligado pelo painel (Controle HQ Now, abaixo) — /api/hq responde 503 HQ_DISABLED.",
        };
      }
      return hqNowService.probeHealth(freshProbe);
    })(),
    // Jon/MangaLivre: probe leve/cacheado por fonte (WP REST
    // categories / lista Madara) — ONLINE só com resposta válida,
    // timeout NAO_CONFIRMADO, desligada pelo painel OFFLINE com a
    // causa sem sondar. HQ desligado desliga as três fontes.
    (async () => {
      const hqSettings = await hqSettingsService.getSettings().catch(() => null);
      if (hqSettings && hqSettings.enabled === false) {
        const disabledCard = (name: string, url: string) => ({
          name,
          url,
          category: "catalog" as const,
          status: "OFFLINE" as const,
          latencyMs: null,
          statusCode: 503,
          note: "Desligado pelo painel (Controle HQ, abaixo) — /api/hq responde 503 HQ_DISABLED.",
        });
        return [
          disabledCard("Fonte Jon", hqSettings.effectiveJonSiteUrl),
          disabledCard("Fonte MangaLivre", hqSettings.effectiveMangaSiteUrl),
          disabledCard("Fonte Kami Sama", hqSettings.effectiveKamiSiteUrl),
          disabledCard("Fonte OrangeManga", hqSettings.effectiveOrangeSiteUrl),
          disabledCard("Fonte OxeAnimes", hqSettings.effectiveOxeSiteUrl),
          disabledCard("Fonte KitSuneYako", hqSettings.effectiveKitsuneSiteUrl),
          disabledCard("Fonte MangaFlix", hqSettings.effectiveFlixSiteUrl),
        ];
      }
      const providers = await hqProvidersService.probeHealthProviders(freshProbe);
      return [providers.jon, providers.mangalivre, providers.kamisama, providers.orangemanga, providers.oxe, providers.kitsune, providers.mangaflix];
    })(),
    ...staticTargets.map(async (target) => {
      try {
        const start = Date.now();
        // Byte auto-reparo no host: redirect manual (sucessor da mesma
        // família só com prova de corpo real, parked nunca) e host
        // alternado www/pelado em erro de rede. Sem prova, segue o
        // estado honesto — host vivo não vira verde sozinho.
        const hostFetch = (url: string) => fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
          headers: { "User-Agent": target.userAgent || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
        });
        let response: Awaited<ReturnType<typeof fetch>>;
        try {
          response = await hostFetch(target.url);
        } catch (hostError: any) {
          const alt = target.category === "server" ? alternateWwwUrl(target.url) : null;
          if (!alt || isProbeTimeout(hostError)) throw hostError;
          console.log(`[byte-auto-repair] ${target.name} host-alternado: ${target.url} -> ${alt}`);
          response = await hostFetch(alt);
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          const dest = location ? new URL(location, target.url) : null;
          await response.body?.cancel().catch(() => {});
          if (dest && (dest.hostname === new URL(target.url).hostname || alternateWwwUrl(target.url) === dest.origin + "/")) {
            response = await hostFetch(dest.toString());
          } else if (dest && target.category === "server" && isSameFamilySuccessor(target.url, dest.toString()) && !(await isPrivateOrLocalHost(dest.hostname))) {
            const candidate = await hostFetch(dest.toString());
            const { text } = candidate.status === 200 ? await readBodyWithSpeed(candidate) : { text: "" };
            const family = dest.hostname.replace(/^www\./, "").split(".")[0];
            if (candidate.status === 200 && text.length > 1000 && !BYTE_BLOCKED_TITLE.test(text) && text.toLowerCase().includes(family)) {
              console.log(`[byte-auto-repair] ${target.name} dominio-sucessor provado: ${dest.origin}`);
              response = candidate;
            } else {
              await candidate.body?.cancel().catch(() => {});
              throw new Error(`${target.name} redirecionou pra domínio sucessor não validado (${dest.hostname}).`);
            }
          } else {
            throw new Error(`${target.name} redirecionou pra host fora da família (${dest?.hostname || "?"}).`);
          }
        }
        const latency = Date.now() - start;
        const speedKbps = await measureDownloadSpeed(response);
        // Homepage 200 (ou 403 anti-bot do Byse) prova só que o HOST
        // responde — não que um título reproduz. Verde (ONLINE) é só com
        // prova de playback (lookup available+mídia); aqui é âmbar
        // NAO_CONFIRMADO. TMDB é API: /configuration 200 prova API+chave.
        const protected403 = !!target.accept403 && response.status === 403;
        const hostUp = (response.status >= 200 && response.status < 400) || protected403;
        const proven = hostUp && target.category === "api";
        const proof = await runServerProof(target);
        // Verde só com mídia verificada de título real (proof) ou API+chave.
        // Sem fonte nos títulos de teste = SEM_FONTE; inconclusivo (timeout/
        // busy/upstream) = NAO_CONFIRMADO com o motivo — nunca verde inventado
        // nem amarelo permanente sem explicação.
        const status = proof?.state === "available" || proven
          ? ("ONLINE" as const)
          : proof?.state === "unavailable"
            ? ("SEM_FONTE" as const)
            : hostUp || proof
              ? ("NAO_CONFIRMADO" as const)
              : ("OFFLINE" as const);
        const proofNote = !proof ? null
          : proof.state === "available"
            ? `Prova de reprodução: ${proof.label} com mídia verificada${proof.audio === "dub" ? " (dublado)" : ""}.`
            : proof.state === "unavailable"
              ? `Sem fonte nos títulos de teste (${target.proof!.titles.map(t => t.label).join(", ")}) — provedor respondeu, título não confirmado.`
              : `Prova inconclusiva em ${target.proof!.titles.map(t => t.label).join(" / ")}: ${proofReasonLabel(proof.reason)} — re-sonda automática.`;
        return {
          name: target.name,
          url: target.url,
          category: target.category,
          status,
          latencyMs: latency,
          statusCode: response.status,
          ...(speedKbps ? { speedKbps } : {}),
          ...(proofNote || protected403
            ? { note: [proofNote, protected403 ? target.antiBotNote : null].filter(Boolean).join(" ") }
            : hostUp && !proven
              ? { note: "Host respondeu, mas este probe não prova reprodução de um título." }
              : {}),
        };
      } catch (error: any) {
        // Homepage fora não derruba quem prova reprodução (e vice-versa):
        // a prova de título real é a verdade do card.
        const proof = await runServerProof(target).catch(() => null);
        if (proof?.state === "available") {
          return {
            name: target.name,
            url: target.url,
            category: target.category,
            status: "ONLINE" as const,
            latencyMs: null,
            statusCode: error.response?.status || 0,
            note: `Prova de reprodução: ${proof.label} com mídia verificada${proof.audio === "dub" ? " (dublado)" : ""} (homepage do host não respondeu neste probe).`,
          };
        }
        const apiTimeout = target.category === "api" && isProbeTimeout(error);
        return {
          name: target.name,
          url: target.url,
          category: target.category,
          status: (apiTimeout ? "NAO_CONFIRMADO" : "OFFLINE") as "NAO_CONFIRMADO" | "OFFLINE",
          latencyMs: null,
          statusCode: error.response?.status || 0,
          ...(apiTimeout
            ? { note: "Timeout ao consultar a API — resultado inconclusivo neste probe; re-sonda automática." }
            : { error: error.message }),
        };
      }
    })
  ]);

  // Cards de catálogo já ficam ONLINE quando o site responde ok (decisão
  // do Near: a promessa desse card é o site no ar). Quando o lookup de
  // playback também provou mídia nesta checagem, a nota registra a prova
  // de reprodução — sem transformar site ok em amarelo permanente.
  const saimoPlayback = playbackResults.find((p) => p.serverKey === "srv_saimo_hls");
  const finalSaimoResult =
    saimoResult.status === "ONLINE" && saimoPlayback?.status === "ONLINE"
      ? {
          ...saimoResult,
          note: "Site no ar. Prova de reprodução confirmada pelo lookup Saimo.",
        }
      : saimoResult;

  const anidigitalPlayback = playbackResults.find((p) => p.serverKey === "srv_anidigital");
  const finalAnidigitalResult = (() => {
    if (anidigitalResult.status !== "ONLINE" || anidigitalPlayback?.status !== "ONLINE") {
      return anidigitalResult;
    }
    const prevNote = (anidigitalResult as any).note as string | undefined;
    const hasSqliteWarning = Boolean(prevNote && /live search/i.test(prevNote));
    return {
      ...anidigitalResult,
      note: [
        "Site no ar. Prova de reprodução confirmada pelo lookup AnimesDigital.",
        hasSqliteWarning ? prevNote!.replace(/^Site no ar[^.]*\.\s*/, "") : null,
      ].filter(Boolean).join(" "),
    };
  })();

  const meusanimesPlayback = playbackResults.find((p) => p.serverKey === "srv_meusanimes");
  const finalMeusAnimesResult = (() => {
    if (meusanimesResult.status !== "ONLINE" || meusanimesPlayback?.status !== "ONLINE") {
      return meusanimesResult;
    }
    const prevNote = (meusanimesResult as any).note as string | undefined;
    const hasSqliteWarning = Boolean(prevNote && /modo live/i.test(prevNote));
    return {
      ...meusanimesResult,
      note: [
        "Site no ar. Prova de reprodução confirmada pelo lookup MeusAnimes.",
        hasSqliteWarning ? prevNote!.replace(/^Site no ar[^.]*\.\s*/, "") : null,
      ].filter(Boolean).join(" "),
    };
  })();

  const results = [encontreiResult, vizerResult, finalSaimoResult, finalAnidigitalResult, finalMeusAnimesResult, hqResult, ...hqProvidersResult, ...staticResults, ...playbackResults];
  res.json({ success: true, timestamp: Date.now(), results });
});

/**
 * GET /api/admin/vps-telemetry
 * Retorna telemetria em tempo real da VPS Oracle e health probes dos serviços
 * (com cache curto de 15s + dedupe single-flight para não disparar múltiplos `pm2 jlist` simultâneos)
 */
const VPS_TELEMETRY_CACHE_TTL_MS = 15_000;
let _vpsTelemetryCache: { at: number; payload: any } | null = null;
let _vpsTelemetryInflight: Promise<any> | null = null;

async function collectVpsTelemetry() {
  const startTime = Date.now();

  // 1. Probe HTTP do Proxy de TV (HTTPS)
  let proxyStatus = {
    online: false,
    latencyMs: 0,
    httpStatus: 0,
    url: ORACLE_HEALTH_URL,
    error: null as string | null
  };

  try {
    const probeStart = Date.now();
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 3500);
    const resp = await fetch(ORACLE_HEALTH_URL, { signal: ctrl.signal });
    clearTimeout(to);
    proxyStatus.latencyMs = Date.now() - probeStart;
    proxyStatus.httpStatus = resp.status;
    proxyStatus.online = resp.ok;
  } catch (err: any) {
    proxyStatus.online = false;
    proxyStatus.error = err?.name === "AbortError" ? "Timeout (3.5s)" : (err?.message || "Inacessível");
  }

  // 2. Probe HTTP do Servidor Web local / público
  const webServerStatus = {
    online: true,
    platform: process.platform,
    nodeVersion: process.version,
    uptimeSeconds: Math.floor(process.uptime()),
    memoryUsageMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
  };

  // 3. Telemetria profunda via SSH na VPS da Oracle
  let vpsHardware = {
    hasSsh: false,
    error: null as string | null,
    ram: {
      totalMb: 0,
      usedMb: 0,
      freeMb: 0,
      buffCacheMb: 0,
      availableMb: 0,
      usedPercent: 0
    },
    swap: {
      totalMb: 0,
      usedMb: 0,
      freeMb: 0,
      usedPercent: 0
    },
    uptime: "",
    loadAverage: [0, 0, 0] as [number, number, number],
    pm2Processes: [] as Array<{
      name: string;
      pmId: number | null;
      pid: number | null;
      status: string;
      memoryMb: number;
      cpuPercent: number;
      restarts: number;
      uptimeString?: string;
    }>
  };

  try {
    const sshCmd = `free -m && echo "===DELIM_UPTIME===" && uptime && echo "===DELIM_PM2===" && sudo -u ubuntu pm2 jlist && echo "===DELIM_PM2_ROOT===" && sudo pm2 jlist`;
    const sshResult = await executeSystemOrSshCommand(sshCmd, 12000);
    vpsHardware.hasSsh = true;

    const parts = sshResult.stdout.split("===DELIM_UPTIME===");
    if (parts.length >= 2) {
      const freeLines = parts[0].trim().split("\n");
      const nextParts = parts[1].split("===DELIM_PM2===");
      const uptimeRaw = (nextParts[0] || "").trim();
      
      const pm2Parts = (nextParts[1] || "").split("===DELIM_PM2_ROOT===");
      const pm2RawUbuntu = (pm2Parts[0] || "").trim();
      const pm2RawRoot = (pm2Parts[1] || "").trim();

      // Parse free -m
      // Mem: total used free shared buff/cache available
      for (const line of freeLines) {
        if (line.startsWith("Mem:")) {
          const cols = line.replace(/Mem:\s+/, "").trim().split(/\s+/).map(Number);
          if (cols.length >= 6) {
            vpsHardware.ram.totalMb = cols[0];
            vpsHardware.ram.usedMb = cols[1];
            vpsHardware.ram.freeMb = cols[2];
            vpsHardware.ram.buffCacheMb = cols[4];
            vpsHardware.ram.availableMb = cols[5];
            vpsHardware.ram.usedPercent = Math.round((cols[1] / (cols[0] || 1)) * 100);
          }
        } else if (line.startsWith("Swap:")) {
          const cols = line.replace(/Swap:\s+/, "").trim().split(/\s+/).map(Number);
          if (cols.length >= 3) {
            vpsHardware.swap.totalMb = cols[0];
            vpsHardware.swap.usedMb = cols[1];
            vpsHardware.swap.freeMb = cols[2];
            vpsHardware.swap.usedPercent = cols[0] > 0 ? Math.round((cols[1] / cols[0]) * 100) : 0;
          }
        }
      }

      // Parse uptime
      vpsHardware.uptime = uptimeRaw;
      const loadMatch = uptimeRaw.match(/load average:\s*([0-9\.]+),\s*([0-9\.]+),\s*([0-9\.]+)/i);
      if (loadMatch) {
        vpsHardware.loadAverage = [
          parseFloat(loadMatch[1]) || 0,
          parseFloat(loadMatch[2]) || 0,
          parseFloat(loadMatch[3]) || 0
        ];
      }

      // Parse PM2
      try {
        let pm2List: any[] = [];
        try {
          const uList = JSON.parse(pm2RawUbuntu);
          if (Array.isArray(uList)) pm2List = pm2List.concat(uList);
        } catch (e) { /* ignore */ }
        
        try {
          const rList = JSON.parse(pm2RawRoot);
          if (Array.isArray(rList)) pm2List = pm2List.concat(rList);
        } catch (e) { /* ignore */ }

        if (pm2List.length > 0) {
          // Dedup por PROCESSO (nome+pid/pm_id), nunca só pelo nome:
          // em cluster (instances:2) os 2 workers têm o mesmo nome e
          // dedupar por nome escondia o 2º worker da telemetria.
          // Mesmo pid nas listas ubuntu/root = mesmo processo visto
          // 2x; pids distintos = workers distintos, ambos exibidos.
          const seen = new Set<string>();
          pm2List = pm2List.filter(app => {
            const identity = app.pid
              ? `${app.name}:pid:${app.pid}`
              : app.pm_id !== undefined && app.pm_id !== null
                ? `${app.name}:pm:${app.pm_id}`
                : `${app.name}:sem-id`;
            const isDuplicate = seen.has(identity);
            seen.add(identity);
            return !isDuplicate;
          });

          vpsHardware.pm2Processes = pm2List.map((app: any) => ({
            name: app.name || "desconhecido",
            pmId: typeof app.pm_id === "number" ? app.pm_id : null,
            pid: typeof app.pid === "number" ? app.pid : null,
            status: app.pm2_env?.status || "offline",
            memoryMb: Math.round((app.monit?.memory || 0) / 1024 / 1024),
            cpuPercent: parseFloat((app.monit?.cpu || 0).toFixed(1)),
            restarts: app.pm2_env?.restart_time || 0
          }));
        }
      } catch (jsonErr: any) {
        console.warn("[AdminOps] Falha geral ao fazer parse do PM2 JSON:", jsonErr.message);
      }
    }
  } catch (sshErr: any) {
    vpsHardware.hasSsh = false;
    vpsHardware.error = sshErr?.message || "Falha na conexão SSH com a VPS";
  }

  return {
    success: true,
    timestamp: new Date().toISOString(),
    queryDurationMs: Date.now() - startTime,
    proxyStatus,
    webServerStatus,
    vpsHardware
  };
}

adminOpsRouter.get("/vps-telemetry", async (_req: Request, res: Response) => {
  const now = Date.now();
  if (_vpsTelemetryCache && now - _vpsTelemetryCache.at < VPS_TELEMETRY_CACHE_TTL_MS) {
    return res.json(_vpsTelemetryCache.payload);
  }
  let inflight = _vpsTelemetryInflight;
  if (!inflight) {
    inflight = collectVpsTelemetry()
      .then((payload) => {
        _vpsTelemetryCache = { at: Date.now(), payload };
        return payload;
      })
      .finally(() => {
        if (_vpsTelemetryInflight === inflight) _vpsTelemetryInflight = null;
      });
    _vpsTelemetryInflight = inflight;
  }
  try {
    const payload = await inflight;
    return res.json(payload);
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err?.message || "Falha ao coletar telemetria da VPS"
    });
  }
});

/**
 * POST /api/admin/vps-action
 * Executa comandos seguros de manutenção e deploy na VPS Oracle
 */
adminOpsRouter.post("/vps-action", async (req: Request, res: Response) => {
  const { action } = req.body || {};

  let commandToRun = "";
  let actionDescription = "";

  switch (action) {
    // Legacy action names now target only the web app, never the video proxy.
    case "restart-all":
    case "reload-all":
    case "restart-app":
    case "reload-app":
      commandToRun = "test -f /home/ubuntu/play-infinity/deploy-tools/reload-app.sh && sudo -n bash -c '(sleep 1; bash /home/ubuntu/play-infinity/deploy-tools/reload-app.sh /home/ubuntu/play-infinity) >> /home/ubuntu/play-infinity/reload.log 2>&1 < /dev/null & echo \"Reload agendado. Consulte reload.log para confirmar o resultado.\"'";
      actionDescription = "Agendar reload da aplicação web; proxy de vídeo preservado";
      break;

    case "restart-proxy":
      // Explicit maintenance action: never part of a normal app deploy/reload.
      commandToRun = "sudo -u ubuntu pm2 restart video-proxy";
      actionDescription = "Reiniciar proxy de TV (interrompe conexões de vídeo ativas)";
      break;

    case "git-pull-build":
      return res.status(409).json({
        success: false,
        error: "Build na pasta ativa desabilitado. Use o botão de deploy via GitHub Actions para preparar uma versão separada."
      });

    default:
      return res.status(400).json({
        success: false,
        error: "Ação inválida. Ações permitidas: restart-all, reload-all, restart-proxy, restart-app, reload-app, git-pull-build."
      });
  }

  try {
    const result = await executeSystemOrSshCommand(commandToRun, 60000);
    return res.json({
      success: result.code === 0,
      action,
      actionDescription,
      stdout: result.stdout,
      stderr: result.stderr,
      code: result.code
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      action,
      actionDescription,
      error: err?.message || "Falha ao executar comando na VPS via SSH"
    });
  }
});

// Cache de /api/admin/github-runs + classificação imutável de runs Android
// concluídos: evita estourar os 60 req/h anônimos da API do GitHub quando
// GITHUB_TOKEN não está configurado na VPS e preserva último snapshot em 403.
interface GithubRunsCacheEntry {
  payload: Record<string, any>;
  expiresAt: number;
  cachedAt: number;
}
const githubRunsCache = new Map<string, GithubRunsCacheEntry>();
const githubRunsInflight = new Map<string, Promise<{ status: number; body: Record<string, any> }>>();
const githubAndroidJobsCache = new Map<number, boolean>();
let githubRateLimitUntil = 0;

function rememberAndroidJobClassification(runId: number, ran: boolean) {
  if (githubAndroidJobsCache.size >= 200) {
    const oldest = githubAndroidJobsCache.keys().next().value;
    if (oldest !== undefined) githubAndroidJobsCache.delete(oldest);
  }
  githubAndroidJobsCache.set(runId, ran);
}

/**
 * GET /api/admin/github-runs
 * Consulta o histórico de execuções do GitHub Actions
 */
adminOpsRouter.get("/github-runs", async (req: Request, res: Response) => {
  const repo = (req.query.repo as string) || process.env.GITHUB_REPOSITORY || "Dante2526/Play-Infinity";
  // Token SÓ do ambiente: query string vaza em log de proxy/histórico.
  const token = process.env.GITHUB_TOKEN || "";

  // Sanitiza repo formato owner/repo
  const cleanRepo = repo.replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, "");
  const parts = cleanRepo.split("/");
  if (parts.length < 2) {
    return res.status(400).json({
      success: false,
      error: "Formato de repositório inválido. Utilize o formato: usuario/nome-do-repositorio (ex: Dante2526/Play-Infinity)"
    });
  }

  const now = Date.now();
  const cached = githubRunsCache.get(cleanRepo);
  const forceFresh = req.query.fresh === "1";

  if (!forceFresh && cached && cached.expiresAt > now) {
    return res.json(cached.payload);
  }

  if (githubRateLimitUntil > now) {
    if (cached) {
      return res.json({ ...cached.payload, stale: true, rateLimited: true });
    }
    const waitMin = Math.max(1, Math.ceil((githubRateLimitUntil - now) / 60000));
    return res.status(403).json({
      success: false,
      error: `Limite de requisições do GitHub atingido (renova em ~${waitMin} min). Configure GITHUB_TOKEN no ambiente do servidor para ampliar o limite.`,
      repo: cleanRepo
    });
  }

  const existingInflight = githubRunsInflight.get(cleanRepo);
  if (existingInflight) {
    const result = await existingInflight;
    return res.status(result.status).json(result.body);
  }

  const [owner, repoName] = parts;
  // per_page maior: runs Android pulados pela trava são filtrados
  // abaixo e não podem esvaziar o histórico visível.
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/runs?per_page=20`;

  const task = (async (): Promise<{ status: number; body: Record<string, any> }> => {
    try {
      const hasToken = Boolean(token && token.trim());
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "PlayInfinity-Admin-Monitor",
        "X-GitHub-Api-Version": "2022-11-28"
      };

      if (hasToken) {
        headers.Authorization = `Bearer ${token.trim()}`;
      }

      const response = await fetch(apiUrl, { signal: AbortSignal.timeout(15000), headers });

      if (!response.ok) {
        const { text: errText } = await readTextWithCap(response, 256 * 1024);
        let errorMsg = `GitHub API retornou status ${response.status}`;
        try {
          const parsed = JSON.parse(errText);
          errorMsg = parsed.message || errorMsg;
        } catch {}

        const remaining = response.headers.get("x-ratelimit-remaining");
        const resetSec = Number(response.headers.get("x-ratelimit-reset") || 0);
        const isRateLimit =
          response.status === 429 ||
          (response.status === 403 && (remaining === "0" || /rate limit/i.test(errorMsg)));

        if (isRateLimit) {
          const resetMs = resetSec > 0 ? resetSec * 1000 : Date.now() + 5 * 60 * 1000;
          githubRateLimitUntil = Math.min(resetMs, Date.now() + 65 * 60 * 1000);
          if (cached) {
            return { status: 200, body: { ...cached.payload, stale: true, rateLimited: true } };
          }
        }

        if (response.status === 404) {
          errorMsg = `Repositório '${cleanRepo}' não encontrado ou é privado. Se for privado, configure GITHUB_TOKEN no ambiente do servidor.`;
        } else if (response.status === 401 || response.status === 403) {
          errorMsg = `Acesso negado ou limite de requisições do GitHub atingido. Configure GITHUB_TOKEN no ambiente do servidor.`;
        }

        return {
          status: response.status,
          body: {
            success: false,
            error: errorMsg,
            repo: cleanRepo
          }
        };
      }

      const data: any = await response.json();
      const allRuns = (data.workflow_runs || []).map((run: any) => {
        const createdAt = new Date(run.created_at).getTime();
        const updatedAt = new Date(run.updated_at).getTime();
        const isCompleted = run.status === "completed";
        const durationSeconds = isCompleted
          ? Math.max(0, Math.floor((updatedAt - createdAt) / 1000))
          : Math.max(0, Math.floor((Date.now() - createdAt) / 1000));

        return {
          id: run.id,
          name: run.name,
          display_title: run.display_title || run.head_commit?.message || "Deploy",
          status: run.status, // queued, in_progress, completed
          conclusion: run.conclusion, // success, failure, cancelled, null
          html_url: run.html_url,
          head_branch: run.head_branch,
          head_sha: run.head_sha || "",
          created_at: run.created_at,
          updated_at: run.updated_at,
          durationSeconds,
          actor: {
            login: run.actor?.login || "desconhecido",
            avatar_url: run.actor?.avatar_url || ""
          },
          commit: {
            message: run.head_commit?.message || "Sem mensagem de commit",
            author: run.head_commit?.author?.name || run.actor?.login || "Autor",
            timestamp: run.head_commit?.timestamp || run.created_at
          }
        };
      });

      // Build Android pulado pela trava não aparece no painel (pedido do
      // Near): prova pelos jobs — build skipped ou decide ainda rodando
      // some; só fica Android que realmente compilou/falhou. Runs concluídos
      // são cacheados (imutáveis) para não queimar a cota do GitHub a cada poll.
      const androidRuns = allRuns.filter((r: any) => isAndroidWorkflow(r.name));
      let uncachedProbes = 0;
      await Promise.all(androidRuns.map(async (run: any) => {
        if (run.status === "completed" && githubAndroidJobsCache.has(run.id)) {
          run.androidBuildRan = githubAndroidJobsCache.get(run.id)!;
          return;
        }
        // Sem GITHUB_TOKEN, runs concluídos rápidos (<=45s) com sucesso já são
        // classificados como pulados pela heurística de filterVisibleDeployRuns
        // sem gastar cota de /jobs.
        if (!hasToken && run.status === "completed" && run.conclusion === "success" && run.durationSeconds <= 45) {
          run.androidBuildRan = null;
          return;
        }
        if (!hasToken && uncachedProbes >= 3) {
          run.androidBuildRan = null;
          return;
        }
        uncachedProbes++;
        try {
          const jobsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/runs/${run.id}/jobs`;
          const jobsRes = await fetch(jobsUrl, { signal: AbortSignal.timeout(15000), headers });
          const classified = jobsRes.ok ? classifyAndroidJobs((await jobsRes.json()).jobs || []) : null;
          run.androidBuildRan = classified;
          if (run.status === "completed" && classified !== null) {
            rememberAndroidJobClassification(run.id, classified);
          }
        } catch {
          run.androidBuildRan = null;
        }
      }));
      const runs = filterVisibleDeployRuns(allRuns).slice(0, 16);
      const latestRun: any = pickLatestDeployRun(runs);
      // Card único: etapa ativa/falha pode ser smoke/Drive/Android do
      // mesmo commit, não só o deploy.
      const latestGroup = groupUpdateRuns(runs)[0] || null;
      // Sem etapa ativa/falha no grupo mais novo, fica no run DESSE
      // grupo — nunca no deploy de commit anterior (auditoria v207).
      const failedStageRun: any = latestGroup?.stages.find((st) => st.state === "failure")?.run || latestGroup?.runs[0] || latestRun;

      // Passos de TODAS as etapas ativas do commit (deploy, smoke, Drive,
      // Android): a barra única do painel soma a fração real de passos de
      // cada uma — consultar só a primeira deixava smoke/Drive sem
      // progresso quando rodavam juntos (pedido do Near, 31/12/2026).
      type ActiveStageDetails = {
        runId: number;
        kind: string;
        currentStepName: string | null;
        steps: Array<{ name: string; status: string; conclusion: string | null }>;
        stepProgress: { doneSteps: number; totalSteps: number; fraction: number; pendingJobs: number };
        estimatedRemainingSeconds: number;
        estimatedProgressPercent: number;
      };
      const activeStages = (latestGroup?.stages || []).filter(
        (st) => st.run && (st.state === "running" || st.state === "queued"),
      );
      const activeStagesDetails: ActiveStageDetails[] = (await Promise.all(
        activeStages.map(async (stage): Promise<ActiveStageDetails | null> => {
          const run: any = stage.run;
          try {
            const jobsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/runs/${run.id}/jobs`;
            const jobsRes = await fetch(jobsUrl, { signal: AbortSignal.timeout(15000), headers });
            if (!jobsRes.ok) return null;
            const jobsData: any = await jobsRes.json();
            // Todos os jobs do run (Android tem decide+build): passos de
            // um job só subestimariam o avanço da etapa.
            const mappedSteps = (jobsData.jobs || []).flatMap((job: any) =>
              (job.steps || []).map((s: any) => ({
                name: s.name,
                status: s.status, // "queued", "in_progress", "completed"
                conclusion: s.conclusion // "success", "failure", null
              })),
            );
            const runningStep = mappedSteps.find((s: any) => s.status === "in_progress");
            const anyJobQueued = (jobsData.jobs || []).some((job: any) => isQueuedStatus(job.status));
            // Progresso por JOB, não por passo solto: Android decide
            // pronto + build na fila (steps []) não é 4/4 da etapa —
            // é metade (um job de dois). Job sem passos vale zero na
            // média, então a barra não salta pra ~95% nem recua quando
            // os passos do build aparecem (auditoria v209).
            const jobs = jobsData.jobs || [];
            const pendingJobs = jobs.filter((job: any) => job.status !== "completed" && !(job.steps?.length)).length;
            const jobFractions = jobs.map((job: any) => {
              const steps = job.steps || [];
              if (job.status === "completed") return 1;
              if (!steps.length) return 0;
              return steps.filter((s: any) => s.status === "completed").length / steps.length;
            });
            const stepProgress = {
              doneSteps: mappedSteps.filter((s: any) => s.status === "completed").length,
              totalSteps: mappedSteps.length,
              fraction: jobFractions.length ? jobFractions.reduce((a: number, b: number) => a + b, 0) / jobFractions.length : 0,
              pendingJobs,
            };
            return {
              runId: run.id,
              kind: stage.kind,
              currentStepName: runningStep?.name || (anyJobQueued || isQueuedStatus(run.status) ? "Aguardando runner do GitHub..." : null),
              steps: mappedSteps,
              stepProgress,
              estimatedRemainingSeconds: 0,
              estimatedProgressPercent: 0
            };
          } catch (jobErr) {
            console.warn("[AdminOps] Falha ao consultar steps do run em progresso:", jobErr);
            return null;
          }
        }),
      )).filter((d): d is ActiveStageDetails => d !== null);
      // Compat: detalhe singular segue sendo o da primeira etapa ativa.
      let activeRunDetails: ActiveStageDetails | null = activeStagesDetails[0] || null;

      // Se a última execução falhou, buscamos os jobs para descobrir o passo exato do erro
      let latestFailedJobStep: string | null = null;
      if (failedStageRun && isFailureConclusion(failedStageRun.conclusion)) {
        try {
          const jobsUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/runs/${failedStageRun.id}/jobs`;
          const jobsRes = await fetch(jobsUrl, { signal: AbortSignal.timeout(15000), headers });
          if (jobsRes.ok) {
            const jobsData: any = await jobsRes.json();
            for (const job of jobsData.jobs || []) {
              if (isFailureConclusion(job.conclusion)) {
                const failedStep = (job.steps || []).find((s: any) => isFailureConclusion(s.conclusion));
                if (failedStep) {
                  latestFailedJobStep = `Etapa com falha: "${failedStep.name}" (Job: ${job.name})`;
                }
              }
            }
          }
        } catch (jobErr) {
          console.warn("[AdminOps] Falha ao consultar jobs do run:", jobErr);
        }
      }

      // Calcular média histórica de deploys com sucesso para estimar tempo restante
      const successfulRuns = runs.filter((r: any) => isDeployWorkflow(r.name) && r.status === "completed" && r.conclusion === "success" && r.durationSeconds >= 20);
      const averageDurationSeconds = successfulRuns.length > 0
        ? Math.round(successfulRuns.reduce((acc: number, r: any) => acc + r.durationSeconds, 0) / successfulRuns.length)
        : 85; // Média de ~85 segundos padrão

      // Previsão de tempo restante é só do deploy (média histórica dele);
      // smoke/Drive/Android não ganham previsão inventada (0 = sem).
      const deployDetails = activeStagesDetails.find((d) => d.kind === "deploy");
      const deployActiveRun: any = activeStages.find((st) => st.kind === "deploy")?.run || null;
      if (deployDetails && deployActiveRun) {
        const elapsed = deployActiveRun.durationSeconds;
        deployDetails.estimatedRemainingSeconds = Math.max(5, averageDurationSeconds - elapsed);
        deployDetails.estimatedProgressPercent = isQueuedStatus(deployActiveRun.status)
          ? 5
          : Math.min(95, Math.max(8, Math.round((elapsed / averageDurationSeconds) * 100)));
      }

      const payload = {
        success: true,
        repo: cleanRepo,
        total_count: data.total_count || runs.length,
        runs,
        latestFailedJobStep,
        averageDurationSeconds,
        activeRunDetails,
        activeStagesDetails
      };
      const isRunning = latestGroup?.overall === "running";
      const ttlMs = isRunning ? 12_000 : (hasToken ? 20_000 : 60_000);
      if (githubRunsCache.size >= 16) {
        const oldest = githubRunsCache.keys().next().value;
        if (oldest !== undefined) githubRunsCache.delete(oldest);
      }
      githubRunsCache.set(cleanRepo, { payload, cachedAt: Date.now(), expiresAt: Date.now() + ttlMs });

      return { status: 200, body: payload };
    } catch (fetchErr: any) {
      if (cached) {
        return { status: 200, body: { ...cached.payload, stale: true } };
      }
      return {
        status: 500,
        body: {
          success: false,
          error: `Falha ao conectar na API do GitHub: ${fetchErr?.message || "Erro desconhecido"}`
        }
      };
    }
  })();

  githubRunsInflight.set(cleanRepo, task);
  try {
    const result = await task;
    return res.status(result.status).json(result.body);
  } finally {
    if (githubRunsInflight.get(cleanRepo) === task) {
      githubRunsInflight.delete(cleanRepo);
    }
  }
});

/**
 * POST /api/admin/github-trigger
 * Dispara um novo workflow_dispatch no GitHub Actions
 */
adminOpsRouter.post("/github-trigger", async (req: Request, res: Response) => {
  const { repo, branch = "main", workflow = "main.yml" } = req.body || {};
  const token = (req.body?.token as string) || process.env.GITHUB_TOKEN || "";

  if (!token || !token.trim()) {
    return res.status(400).json({
      success: false,
      error: "É necessário fornecer um Token de Acesso Pessoal (PAT) do GitHub com permissão 'actions:write' ou 'repo' para disparar deploys automaticamente."
    });
  }

  const cleanRepo = (repo || process.env.GITHUB_REPO || "Dante2526/Play-Infinity").replace(/^https?:\/\/github\.com\//, "").replace(/\/$/, "");
  const [owner, repoName] = cleanRepo.split("/");

  if (!owner || !repoName) {
    return res.status(400).json({
      success: false,
      error: "Repositório inválido. Formato: usuario/repositorio"
    });
  }

  // Tenta primeiro o workflow solicitado (main.yml ou deploy.yml)
  const candidates = [workflow, "main.yml", "deploy.yml"];
  let lastError = "";

  for (const wf of Array.from(new Set(candidates))) {
    const triggerUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/workflows/${encodeURIComponent(wf)}/dispatches`;

    try {
      const response = await fetch(triggerUrl, { signal: AbortSignal.timeout(15000),
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token.trim()}`,
          "User-Agent": "PlayInfinity-Admin-Monitor",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ ref: branch })
      });

      if (response.status === 204) {
        githubRunsCache.delete(cleanRepo);
        return res.json({
          success: true,
          message: `Deploy disparado com sucesso via workflow '${wf}' na branch '${branch}'!`
        });
      }

      const { text: txt } = await readTextWithCap(response, 256 * 1024);
      lastError = `Status ${response.status}: ${txt}`;
    } catch (e: any) {
      lastError = e?.message || "Erro ao conectar com GitHub";
    }
  }

  return res.status(500).json({
    success: false,
    error: `Não foi possível disparar o workflow no GitHub: ${lastError}`
  });
});

/**
 * GET /api/admin/encontrei-status
 * Retorna o estado do circuit breaker do encontrei.me live resolver.
 * Usado pelo painel admin pra mostrar banner vermelho automático quando o cookie expira.
 *
 * Body retornado:
 *   {
 *     success: true,
 *     cookieConfigured: boolean,        // ENCONTREI_COOKIE está no .env?
 *     breakerActive: boolean,           // circuit breaker ativo (cookie expirou)?
 *     breakerUntil: number,             // timestamp ms até quando o breaker tá ativo
 *     breakerMsRemaining: number,       // ms restantes pro breaker expirar
 *     inflightCount: number,            // chamadas AJAX em voo (dedup)
 *     negativeCacheCount: number,      // chaves em negative cache (falhas recentes)
 *     cookieSource: string,            // origem do cookie ("ENCONTREI_COOKIE env" ou "not_set")
 *     timestamp: number                // horário da checagem
 *   }
 *
 * Quando breakerActive === true, o cookie do encontrei.me expirou (redirect pra /login/
 * ou resposta non-JSON). O painel admin deve mostrar um banner vermelho alertando.
 */
adminOpsRouter.get("/encontrei-status", (_req: Request, res: Response) => {
  try {
    const status = getEncontreiResolverStatus();
    res.json({
      success: true,
      ...status,
      timestamp: Date.now(),
    });
  } catch (err: any) {
    console.error("[adminOps] erro em /encontrei-status:", err);
    res.status(500).json({
      success: false,
      error: "Erro interno ao obter status do encontrei resolver",
      details: err?.message || String(err),
    });
  }
});

/**
 * POST /api/admin/delete-bug-image
 * Remove do disco da VPS a imagem anexa de um relatório de bug.
 * Body: { imageUrl: "/uploads/bug_reports/<filename>" }
 * Protegido por requireAdminAuth (app.use("/api/admin", requireAdminAuth)).
 */
adminOpsRouter.post("/delete-bug-image", (req: Request, res: Response) => {
  try {
    const { imageUrl } = req.body;
    if (!imageUrl || typeof imageUrl !== "string") {
      return res.status(400).json({ success: false, error: "imageUrl é obrigatório." });
    }

    // Blindagem: só aceita caminhos dentro de /uploads/bug_reports e sem travessia
    const prefix = "/uploads/bug_reports/";
    if (!imageUrl.startsWith(prefix) || imageUrl.includes("..")) {
      return res.status(400).json({ success: false, error: "Caminho de imagem inválido." });
    }

    const filename = path.basename(imageUrl);
    const filePath = path.join(process.cwd(), "uploads", "bug_reports", filename);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      console.log(`[adminOps] Imagem de bug removida do disco: ${filePath}`);
    }

    res.json({ success: true });
  } catch (error: any) {
    console.error("[adminOps] Erro ao deletar imagem de bug:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/notif-stats
 * Estatísticas de notificações push dos usuários (aba Notificações do painel).
 *
 * Modelagem de 3 estados no Firestore (notifPermission):
 *  - 'granted'   → aceitou (em qualquer dispositivo).
 *  - 'dismissed' → dispensou o modal educativo ("Agora não" / X) — será
 *                  re-promptado nativo após cooldown crescente (7→14→30 dias).
 *  - 'denied'    → navegador/app BLOQUEOU no nível do sistema. Não dá pra
 *                  re-promptar nativo — só modal de instruções (a cada 30d).
 *
 * Stats retornadas:
 *  - total, granted, grantedWithToken (realmente recebem push), dismissed,
 *    denied, notAsked, totalTokens, delinquent.
 *  - Lista por usuário: email, nome, status (4 valores), devices,
 *    lastDunningPushAt, isAdminDevice, notifPromptCount, notifDecidedAt.
 */
// Cache do notif-stats (quota, auditoria 2026-12-27): cada abertura
// da aba varria a coleção inteira (N leituras); 5min de TTL por
// processo + stale-if-error (quota estourada serve o último bom em
// vez de martelar/500). ?refresh=1 fura o cache (botão manual).
const NOTIF_STATS_TTL_MS = 5 * 60 * 1000;
let notifStatsCache: { at: number; payload: any } | null = null;

adminOpsRouter.get("/notif-stats", async (req: Request, res: Response) => {
  try {
    const db = getAdminDb();
    if (!db) {
      return res.status(500).json({ success: false, error: "Firebase Firestore não inicializado" });
    }
    if (req.query.refresh !== "1" && notifStatsCache && Date.now() - notifStatsCache.at < NOTIF_STATS_TTL_MS) {
      return res.json(notifStatsCache.payload);
    }

    // select enxuto: doc do usuário carrega histórico/favoritos
    // grandes; stats só precisam destes campos (leituras = N igual,
    // mas sem baixar o doc inteiro por usuário).
    const statsFields = [
      "email", "nome", "name", "fcmToken", "fcmTokens", "notifPermission",
      "lastDunningPushAt", "isAdminDevice", "notifPromptCount", "notifDecidedAt",
      "tipoAcesso", "accessType", "testarAte", "testarAteEm", "testeExpiracao",
      "trialUntil", "hqTrialUntil", "subscription", "assinatura", "dataExpiracao",
      "expirationDate", "plano", "asaasPaymentId", "asaasPaymentDate",
      "subscriptionId", "firstSubscribedAt", "primeiraAssinaturaEm",
      "subscriptionHistory", "dataPagamento", "paymentDate", "criadoPorAdmin",
    ];
    const [primaryStatsSnap, legacyStatsSnap] = await Promise.all([
      db.collection("usuarios").select(...statsFields).get(),
      db.collection("users").select(...statsFields).get(),
    ]);
    const statsDocs = await mergeAuthoritativeUserDocs(
      db, primaryStatsSnap.docs, legacyStatsSnap.docs, { primaryScanComplete: true },
    );
    const now = Date.now();

    let granted = 0;          // notifPermission === 'granted' (decisão aceita)
    let grantedWithToken = 0; // granted E com ≥1 token FCM (realmente recebem push)
    let dismissed = 0;        // dispensou o modal — re-prompt pendente (cooldown)
    let denied = 0;           // navegador bloqueou — só reativa via settings manuais
    let notAsked = 0;         // sem decisão registrada
    let totalTokens = 0;      // dispositivos únicos somados
    let delinquent = 0;       // ex-assinantes vencidos (público do push de retenção)

    const users: Array<{
      email: string | null; name: string;
      status: "granted" | "dismissed" | "denied" | "not_asked";
      devices: number; lastDunningPushAt: number | null; isAdminDevice: boolean;
      notifPromptCount: number; notifDecidedAt: number | null;
    }> = [];

    statsDocs.forEach((docSnap: any) => {
      const data = docSnap.data() || {};
      const tokens = new Set<string>();
      if (typeof data.fcmToken === "string" && data.fcmToken.trim()) tokens.add(data.fcmToken.trim());
      if (Array.isArray(data.fcmTokens)) {
        for (const t of data.fcmTokens) {
          if (typeof t === "string" && t.trim()) tokens.add(t.trim());
        }
      }
      const devices = tokens.size;

      let status: "granted" | "dismissed" | "denied" | "not_asked" = "not_asked";
      if (data.notifPermission === "granted") { status = "granted"; granted++; if (devices > 0) grantedWithToken++; }
      else if (data.notifPermission === "dismissed") { status = "dismissed"; dismissed++; }
      else if (data.notifPermission === "denied") { status = "denied"; denied++; }
      else notAsked++;

      totalTokens += devices;
      if (status === "granted" && isDelinquentUser(data, now)) delinquent++;

      users.push({
        email: typeof data.email === "string" ? data.email : null,
        name: String(data.nome || data.name || (data.email ? String(data.email).split("@")[0] : "Usuário")),
        status,
        devices,
        lastDunningPushAt: Number(data.lastDunningPushAt) || null,
        isAdminDevice: Boolean(data.isAdminDevice),
        notifPromptCount: Number(data.notifPromptCount) || 0,
        notifDecidedAt: Number(data.notifDecidedAt) || null,
      });
    });

    // Ordena: ativadas → dispensaram (re-prompt pendente) → bloquearam → não perguntados.
    const order = { granted: 0, dismissed: 1, denied: 2, not_asked: 3 } as const;
    users.sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));

    const payload = {
      success: true,
      stats: {
        total: statsDocs.length,
        granted,
        grantedWithToken,
        dismissed,
        denied,
        notAsked,
        totalTokens,
        delinquent,
      },
      users: users.slice(0, 400), // topo ordenado; base de usuários atual é pequena
    };
    notifStatsCache = { at: Date.now(), payload };
    res.json(payload);
  } catch (error: any) {
    // Stale-if-error: quota/rede fora serve o último bom (idade
    // declarada) em vez de erro — e não martela de novo no próximo
    // clique dentro do TTL a partir da falha.
    if (notifStatsCache) {
      notifStatsCache.at = Date.now();
      return res.json({ ...notifStatsCache.payload, stale: true });
    }
    console.error("[adminOps] Erro ao coletar stats de notificações:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/push
 * Dispara notificação push manual via Firebase Cloud Messaging.
 * Body: { title, body, targetEmails? } — sem targetEmails = push global (todos os dispositivos).
 */
adminOpsRouter.post("/push", async (req: Request, res: Response) => {
  try {
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    const targetEmails = req.body?.targetEmails;

    if (!title || !body) {
      return res.status(400).json({ success: false, error: "Título e mensagem são obrigatórios." });
    }
    // Payload FCM tem teto de 4KB: texto gigante derrubava TODOS os
    // lotes com invalid-argument. Barra aqui com erro claro.
    if (title.length > 120 || body.length > 1000) {
      return res.status(400).json({ success: false, error: "Título (máx. 120) ou mensagem (máx. 1000) longa demais para push." });
    }

    const messaging = getAdminMessaging();
    const db = getAdminDb();
    if (!messaging) {
      return res.status(500).json({ success: false, error: "Firebase Messaging não inicializado" });
    }
    if (!db) {
      return res.status(500).json({ success: false, error: "Firebase Firestore não inicializado" });
    }

    // Mapeia token -> documentos dos donos (para limpeza de tokens inválidos após o envio)
    const tokenOwners = new Map<string, any[]>();
    const seenDocs = new Map<string, { ref: any; tokens: string[] }>(); // ref.path -> dono

    let skippedNoPermission = 0;
    const collectTokensFromDocs = (docs: any[]) => {
      docs.forEach((docSnap: any) => {
        const data = docSnap.data();
        // Push manual respeita quem negou/dispensou — token velho no doc
        // (nativo salva até sem permissão) não é consentimento.
        if (data.notifPermission === "denied" || data.notifPermission === "dismissed") {
          skippedNoPermission++;
          return;
        }
        const tokens: string[] = [];
        // Campo legado (string única) + array multi-dispositivo
        if (typeof data.fcmToken === "string" && data.fcmToken) tokens.push(data.fcmToken);
        if (Array.isArray(data.fcmTokens)) {
          for (const t of data.fcmTokens) {
            if (typeof t === "string" && t) tokens.push(t);
          }
        }
        if (tokens.length === 0) return;
        const unique = [...new Set(tokens)];
        seenDocs.set(docSnap.ref.path, { ref: docSnap.ref, tokens: unique });
        for (const token of unique) {
          const owners = tokenOwners.get(token) || [];
          owners.push(docSnap.ref);
          tokenOwners.set(token, owners);
        }
      });
    };

    let notFoundUsers = 0;
    const normalizedTargets = Array.isArray(targetEmails)
      ? [...new Set(targetEmails
          .filter((e: any) => typeof e === "string")
          .map((e: string) => e.trim().toLowerCase())
          .filter(Boolean))]
      : [];
    if (normalizedTargets.length > 0) {
      // Firestore é case-sensitive e o e-mail gravado pode ter
      // maiúsculas (cadastro/Google): consultar por igualdade com o
      // alvo lowercasado nunca casava esses docs e o push não chegava.
      // Varredura com select enxuto + match normalizado dos DOIS
      // lados cobre qualquer caixa gravada/digitada (base pequena;
      // o push global já varre a coleção inteira do mesmo jeito).
      const targetSet = new Set(normalizedTargets);
      const foundEmails = new Set<string>();
      const [primarySnap, legacySnap] = await Promise.all([
        db.collection("usuarios").select("email", "fcmToken", "fcmTokens", "notifPermission").get(),
        db.collection("users").select("email", "fcmToken", "fcmTokens", "notifPermission").get(),
      ]);
      const audienceDocs = await mergeAuthoritativeUserDocs(
        db, primarySnap.docs, legacySnap.docs, { primaryScanComplete: true },
      );
      const matchedDocs: any[] = [];
      audienceDocs.forEach((d: any) => {
        const em = String(d.data()?.email || "").trim().toLowerCase();
        if (em && targetSet.has(em)) {
          foundEmails.add(em);
          matchedDocs.push(d);
        }
      });
      collectTokensFromDocs(matchedDocs);
      notFoundUsers = normalizedTargets.filter((e) => !foundEmails.has(e)).length;
    } else {
      const [primarySnap, legacySnap] = await Promise.all([
        db.collection("usuarios").select("fcmToken", "fcmTokens", "notifPermission").get(),
        db.collection("users").select("fcmToken", "fcmTokens", "notifPermission").get(),
      ]);
      const audienceDocs = await mergeAuthoritativeUserDocs(
        db, primarySnap.docs, legacySnap.docs, { primaryScanComplete: true },
      );
      collectTokensFromDocs(audienceDocs);
    }

    const allTokens = [...tokenOwners.keys()];
    if (allTokens.length === 0) {
      return res.json({ success: true, count: 0, sent: 0, cleanedInvalid: 0, skippedNoPermission, notFoundUsers });
    }

    // Envia em lotes de 500 (limite do sendEachForMulticast)
    let sent = 0;
    let failedBatches = 0;
    let failedDevices = 0;
    const invalidTokens = new Set<string>();
    for (let i = 0; i < allTokens.length; i += 500) {
      const chunk = allTokens.slice(i, i + 500);
      const message = buildPushPayload(title, body, chunk, {
        type: "admin_manual",
        url: "/",
        tag: `admin_manual_${Date.now()}`,
      });
      try {
        const response = await messaging.sendEachForMulticast(message as any);
        sent += response.successCount;
        failedDevices += response.failureCount || 0;
        response.responses.forEach((r: any, idx: number) => {
          if (!r.success && r.error) {
            // Só código que prova morte do token poda (invalid-argument
            // também é payload malformado — podaria todo mundo).
            if (isDeadFcmTokenError(r.error)) {
              invalidTokens.add(chunk[idx]);
            }
          }
        });
      } catch (batchErr: any) {
        // Lote que explode NÃO vira erro total: lotes anteriores já
        // entregaram e reenviar duplicaria p/ eles. Reporta parcial.
        failedBatches++;
        failedDevices += chunk.length;
        console.error("[adminOps] Lote de push manual falhou:", batchErr?.message || batchErr);
      }
    }

    // Limpeza: remove tokens inválidos/expirados dos documentos dos donos
    let cleanedInvalid = 0;
    if (invalidTokens.size > 0) {
      for (const { ref, tokens } of seenDocs.values()) {
        const remaining = tokens.filter((t) => !invalidTokens.has(t));
        if (remaining.length === tokens.length) continue;
        try {
          const update: any = { fcmTokens: remaining };
          if (remaining.length === 0) {
            // Campo legado: apaga de vez quando não sobrou nenhum token
            const FieldValue = getAdminFieldValue();
            if (FieldValue) {
              update.fcmToken = FieldValue.delete();
            } else {
              update.fcmToken = null;
            }
          } else {
            update.fcmToken = remaining[remaining.length - 1];
          }
          await ref.update(update);
          cleanedInvalid++;
        } catch (err: any) {
          console.warn("[adminOps] Falha ao limpar token FCM inválido do usuário", ref.id, err?.message || err);
        }
      }
    }

    res.json({ success: true, count: allTokens.length, sent, failedDevices, failedBatches, cleanedInvalid, skippedNoPermission, notFoundUsers });
  } catch (error: any) {
    console.error("[adminOps] Erro ao disparar push:", error);
    res.status(500).json({ success: false, error: error.message });
  }
});


// Status do Byte nunca pode vir de cache (navegador/WebView/proxy): sem
// isto o painel podia exibir snapshot velho mesmo após bateria nova.
adminOpsRouter.use("/sentinel", (_req: Request, res: Response, next: any) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  next();
});

/**
 * GET /api/admin/sentinel/status
 * Retorna o estado atual do Guardião (Byte), alertas ativos e contadores.
 */
adminOpsRouter.get("/sentinel/status", async (_req: Request, res: Response) => {
  try {
    // Leitura pura do estado compartilhado: na secundária, snapshot da
    // primária (badge idêntico nas duas instâncias); nunca dispara bateria.
    const status = await getSentinelStatusShared();
    res.json({ success: true, status });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * POST /api/admin/sentinel/check-now
 * Dispara uma verificação imediata de todos os canais, bugs e serviços.
 * Checagem MANUAL ("Testar Agora" do painel): NÃO-BLOQUEANTE (a bateria
 * leva mais que os timeouts de socket/proxy; responde pending=true e o
 * painel acompanha pelo status até lastCheckTime avançar), NÃO conta como
 * rodada para o ciclo de 20 min (a dupla verificação só vale entre
 * baterias automáticas) e NÃO dispara push — abrir ou recarregar a página
 * do painel nunca gera verificação nenhuma, apenas leitura de status.
 */
adminOpsRouter.post("/sentinel/check-now", async (req: Request, res: Response) => {
  try {
    const forcePush = req.body?.forcePush === true;
    // Manual: painel fresco sem interferir no ciclo e respeitando a dupla
    // verificação na exibição; push só com forcePush explícito (uso
    // programático via API, nunca pela UI). Na instância secundária a
    // verificação é solicitada à primária (estado compartilhado, letra D)
    // e a resposta diz honestamente se ficou pendente.
    const { status, checkNow } = await requestSentinelCheck(forcePush);
    res.json({ success: true, status, checkNow });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * POST /api/admin/sentinel/dismiss
 * Dispensa alertas em massa por grupo/fonte ou ids (letra E). Semântica:
 * vale para o episódio atual da queda — não ressuscita enquanto o canal
 * continuar fora; se voltar e cair de novo, alerta normalmente. `days`
 * opcional limita a dispensa a X dias.
 * Body: { groupKey?: string, alertIds?: string[], days?: number }
 */
adminOpsRouter.post("/sentinel/dismiss", async (req: Request, res: Response) => {
  try {
    const { groupKey, alertIds, days } = req.body || {};
    if (!groupKey && !(Array.isArray(alertIds) && alertIds.length > 0)) {
      return res.status(400).json({ success: false, error: "Informe groupKey ou alertIds." });
    }
    const adminEmail = (req as any).adminUser?.email;
    const result = await dismissSentinelAlerts({
      groupKey: typeof groupKey === "string" ? groupKey : undefined,
      alertIds: Array.isArray(alertIds) ? alertIds.filter((id: any) => typeof id === "string") : undefined,
      days: typeof days === "number" ? days : undefined,
      by: typeof adminEmail === "string" ? adminEmail : undefined,
    });
    res.json({ success: true, dismissed: result.dismissed, status: result.status });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * POST /api/admin/sentinel/prune-config
 * Configura poda por prazo (letra F, desligada por padrão) e remoção
 * automática de canal morto confirmado (letra H, LIGADA por padrão —
 * autoRemove=false volta ao modo manual). Vale a partir da próxima bateria.
 * Body: { enabled?: boolean, afterDays?: number, autoRemove?: boolean }
 */
adminOpsRouter.post("/sentinel/prune-config", async (req: Request, res: Response) => {
  try {
    const { enabled, afterDays, autoRemove } = req.body || {};
    const result = await setSentinelPruneConfig({
      enabled: typeof enabled === "boolean" ? enabled : undefined,
      afterDays: typeof afterDays === "number" ? afterDays : undefined,
      autoRemove: typeof autoRemove === "boolean" ? autoRemove : undefined,
    });
    res.json({ success: true, config: result.config, status: result.status });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * POST /api/admin/sentinel/prune-now
 * Remove AGORA os canais mortos confirmados (dupla bateria): oculta da
 * lista do cliente via blockedChannelIds + registro reversível, sem
 * esperar a poda por prazo e sem ser só dispensa de alerta.
 * Suspeito/inconclusivo nunca entra. Idempotente.
 * Body: { source?: string, channelIds?: string[] } (sem escopo = todos)
 */
adminOpsRouter.post("/sentinel/prune-now", async (req: Request, res: Response) => {
  try {
    const { source, channelIds } = req.body || {};
    if (source !== undefined && typeof source !== "string") {
      return res.status(400).json({ success: false, error: "source inválido." });
    }
    if (
      channelIds !== undefined &&
      (!Array.isArray(channelIds) || channelIds.length > 1000 || channelIds.some((id: any) => typeof id !== "string"))
    ) {
      return res.status(400).json({ success: false, error: "channelIds inválido." });
    }
    const adminEmail = (req as any).adminUser?.email;
    const result = await pruneConfirmedChannelsNow({
      source: typeof source === "string" && source ? source : undefined,
      channelIds: Array.isArray(channelIds) && channelIds.length > 0 ? channelIds : undefined,
      by: typeof adminEmail === "string" ? adminEmail : undefined,
    });
    if (result.failed) {
      return res.status(503).json({
        success: false,
        pruned: 0,
        error: "Não foi possível ocultar os canais (Firestore indisponível). Tente de novo.",
        status: result.status,
      });
    }
    res.json({ success: true, pruned: result.pruned, channelIds: result.channelIds, status: result.status });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * POST /api/admin/sentinel/pruned/restore
 * Restaura canal podado (remove de blockedChannelIds — reversível).
 * Body: { channelId: string }
 */
adminOpsRouter.post("/sentinel/pruned/restore", async (req: Request, res: Response) => {
  try {
    const channelId = req.body?.channelId;
    if (!channelId || typeof channelId !== "string") {
      return res.status(400).json({ success: false, error: "channelId é obrigatório." });
    }
    const result = await restorePrunedChannel(channelId);
    res.json({ success: result.restored, restored: result.restored, status: result.status });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * POST /api/admin/sentinel/register-token
 * Registra o token FCM do navegador do administrador no Guardião.
 */
adminOpsRouter.post("/sentinel/register-token", async (req: Request, res: Response) => {
  try {
    const { token } = req.body || {};
    const adminEmail = (req as any).adminUser?.email;
    if (!token || typeof token !== "string") {
      return res.status(400).json({ success: false, error: "Token FCM é obrigatório." });
    }
    const ok = await registerAdminPushToken(token, adminEmail);
    res.json({ success: ok });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * POST /api/admin/sentinel/test-push
 * Dispara uma notificação push de teste do Mascote Byte para os administradores.
 */
adminOpsRouter.post("/sentinel/test-push", async (_req: Request, res: Response) => {
  try {
    const count = await sendPushToAdmins({
      id: "test:manual_" + Date.now(),
      category: "system",
      title: "🤖 Byte: Notificações Ativas com Sucesso!",
      message: "O Mascote Guardião está monitorando TV Ao Vivo, Bugs, Scrapers e Deploys.",
      level: "info",
      actionTab: "channels",
      actionUrl: "/admin?tab=channels",
      detectedAt: Date.now(),
    });
    res.json({ success: true, sentCount: count });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

/**
 * Descontos de indicação: quem ganhou R$ 2, de qual indicado, vigência e
 * estado (pendente/aplicado/usado/revogado). Protegido por requireAdminAuth
 * (app.use("/api/admin", requireAdminAuth) no server.ts).
 */
adminOpsRouter.get("/referral-credits", async (_req: Request, res: Response) => {
  try {
    const db = getAdminDb();
    if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
    const credits = await listAllReferralCredits(db, 500);
    const summary = {
      total: credits.length,
      pending: credits.filter((c) => c.status === "pending").length,
      applied: credits.filter((c) => c.status === "applied").length,
      used: credits.filter((c) => c.status === "used").length,
      revoked: credits.filter((c) => c.status === "revoked").length,
      notApplicable: credits.filter((c) => c.status === "not_applicable").length,
    };
    return res.json({ success: true, credits, summary });
  } catch (err: any) {
    console.error("[AdminOps] Erro ao listar créditos de indicação:", err);
    return res.status(500).json({ success: false, error: "Não foi possível listar os descontos de indicação." });
  }
});

adminOpsRouter.post("/referral-credits/:creditId/revoke", async (req: Request, res: Response) => {
  try {
    const db = getAdminDb();
    if (!db) return res.status(503).json({ success: false, error: "Banco de dados indisponível." });
    const creditId = String(req.params.creditId || "");
    if (!/^[a-zA-Z0-9_-]+$/.test(creditId)) {
      return res.status(400).json({ success: false, error: "Crédito inválido." });
    }
    const result = await revokeReferralCreditById(db, creditId);
    if (!result.ok) return res.status(400).json({ success: false, error: result.error });
    return res.json({ success: true });
  } catch (err: any) {
    console.error("[AdminOps] Erro ao revogar crédito de indicação:", err);
    return res.status(500).json({ success: false, error: "Não foi possível revogar o desconto agora." });
  }
});

/**
 * Controle HQ Now: GET status/domínios/cache + POST liga/desliga,
 * troca de domínio validada e limpar cache. Config em Firestore
 * system_settings/hq_settings (ver server/services/hqSettings.ts).
 * Protegido por requireAdminAuth (app.use("/api/admin", ...) no
 * server.ts) — nenhuma rota aqui é pública.
 */
adminOpsRouter.get("/hq-control", async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const status = await buildHqControlStatus(
      hqSettingsService,
      () => hqNowService.probeHealth(false),
      () => hqProvidersService.probeHealthProviders(false),
    );
    return res.json(status);
  } catch (err: any) {
    console.error("[AdminOps] Erro no status do HQ Now:", err?.message || err);
    return res.status(500).json({ success: false, error: "Não foi possível ler o controle do HQ Now." });
  }
});

adminOpsRouter.post("/hq-control", async (req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const actor = (req as any).adminUser?.email || (req as any).adminUser?.uid || null;
    const result = await applyHqControlUpdate(
      hqSettingsService,
      req.body,
      actor,
      () => hqNowService.probeHealth(false),
      () => hqProvidersService.probeHealthProviders(false),
    );
    return res.json(result);
  } catch (err: any) {
    if (err instanceof HqControlError) {
      return res.status(err.status).json({ success: false, code: err.code, error: err.message });
    }
    console.error("[AdminOps] Erro ao atualizar controle do HQ Now:", err?.message || err);
    return res.status(500).json({ success: false, error: "Não foi possível atualizar o controle do HQ Now." });
  }
});
