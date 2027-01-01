import "./server/utils/loadEnvironment";
import express from "express";
import path from "path";
import fs from "fs";
import os from "os";
import v8 from "v8";
import { Readable } from "stream";
import * as cheerio from "cheerio";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import crypto from "crypto";
import { isServerBlacklisted } from "./src/data/serverBlacklist";
import { WatchedItem, mostWatchedMemoryCache, scheduleAsyncSaveMostWatched, INITIAL_MOST_WATCHED } from "./server/services/mostWatched";
import { animeDirectStreamCache, vixsrcStreamCache, liveChunkCache, liveVariantRefreshCache, seasonAvailabilityCache } from "./server/utils/caches";
import { sanitizeString, checkTrackPlayRateLimit, isSuperflixDetected, isPrivateOrLocalIp, isPrivateOrLocalHost, validateSafeUrl, validateSafeUrlAsync, ALLOWED_STREAMING_DOMAINS, isAllowedLiveStreamingDomain, timingSafeCompare, signProxyUrl, verifyProxySignature } from "./server/utils/helpers";
import { initializeApp } from "firebase/app";
import { getFirestore, doc, setDoc, getDoc } from "firebase/firestore";
import { verifyFirebaseUserToken } from "./server/middlewares/requireAdminAuth";
import { checkVipSeason, checkVizerSeason } from "./server/routes/encontreiLookup";
import { configureServerLifecycle } from "./server/utils/serverLifecycle";
import { readBytesWithCap, readJsonWithCap, fetchWithValidatedRedirects } from "./server/utils/httpSecurity";
import { startCatalogWatcher } from "./server/services/catalogWatcher";
import { startAdminSentinel, reportDeadSourceDegradationToByte } from "./server/services/adminSentinel";
import { startDeadSourceRevalidation } from "./server/services/deadSourceRevalidation";
import { startNewReleasesWatcher } from "./server/services/newReleasesWatcher";
import { startDunningWatcher } from "./server/services/dunningWatcher";

// In-memory store for episodes received via webhook/endpoint
// Interface e armazenamento dos Mais Assistidos pelos usuários

/**
 * Utilitário de sanitização para strings de entrada da API
 */


import { subtitlesRouter } from "./server/routes/subtitlesRoutes";
import paymentsRouter from "./server/routes/payments";
import watchplayerRouter from "./server/routes/watchplayerRoutes";
import checkSeasonRouter from "./server/routes/checkSeasonRoutes";
import myembedRouter from "./server/routes/myembedRoutes";
import animeStreamRouter from "./server/routes/animeStreamRoutes";
import liveStreamProxyRouter from "./server/routes/liveStreamProxy";
import playerRedirectsRouter from "./server/routes/playerRedirects";

import catalogRouter from "./server/routes/catalog";
import diagnosticsRouter from "./server/routes/diagnostics";
import mixdropRouter from "./server/routes/mixdrop";
import playbackHealthRouter from "./server/routes/playbackHealth";
import playTelemetryRouter from "./server/routes/playTelemetry";
import castRouter from "./server/routes/cast";
import authGuardRouter from "./server/routes/authGuardRoutes";
import tmdbProxyRouter from "./server/routes/tmdbProxy";
import trailerRouter from "./server/routes/trailerRoutes";
import skipMarkerRouter from "./server/routes/skipMarkerRoutes";
import externalRouter from "./server/routes/externalRoutes";
import saimoLiveRouter from "./server/routes/saimoLiveRoutes";
import { hqLibraryAdminRouter, hqRouter } from "./server/routes/hqRoutes";
import { startSaimoLiveTokenWatcher } from "./server/services/saimoLiveTokenWatcher";
import { startSaimoSyncCron } from "./server/services/saimoCatalogScraper";
import { startCatalogSyncCron } from "./server/services/catalogueSync";
import { renewExpiringByseTokens, syncByseSharedCache } from "./server/services/byse/core";
import { startByseTopWatchedPrewarm } from "./server/services/byse/prewarmTopWatched";
import { warmHqNowCache } from "./server/services/hqNow";
import { hqSettingsService } from "./server/services/hqSettings";
import { logDownloadTelemetry, downloadProviderOf } from "./server/services/downloadPrepare";
import { compressionMiddleware } from "./server/utils/compression";

export const app = express();
// Gzip textual (assets/JSON/HTML) antes de qualquer rota; stream e
// manifesto nunca entram (allowlist de content-type no middleware).
app.use(compressionMiddleware);
// subtitlesRouter NÃO monta aqui: antes ele rodava antes de helmet,
// trust proxy e globalLimiter (/api/subtitles, /api/subtitle-file e
// /api/voice-stt sem headers de segurança, sem teto global e com os
// limiters próprios chaveados pelo IP do proxy, não do cliente).
// Ele monta logo após o globalLimiter, abaixo.
const PORT = Number(process.env.PORT || 3000);

// Configuração Firebase (Backend JS SDK bypass para Firestore)
export let db: any = null;
try {
  const fbConfig = {
    apiKey: process.env.VITE_FIREBASE_API_KEY || "AIzaSyAvv3XgTuTfUHUH8pRdRJ8XiH98uCUcSAs",
    authDomain: process.env.VITE_FIREBASE_AUTH_DOMAIN || "play-infinity-63eaa.firebaseapp.com",
    projectId: process.env.VITE_FIREBASE_PROJECT_ID || "play-infinity-63eaa",
    storageBucket: process.env.VITE_FIREBASE_STORAGE_BUCKET || "play-infinity-63eaa.firebasestorage.app",
    messagingSenderId: process.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "341774996820",
    appId: process.env.VITE_FIREBASE_APP_ID || "1:341774996820:web:871c91206a157cce6ce4c1",
  };
  const fbApp = initializeApp(fbConfig);
  db = getFirestore(fbApp);
  console.log("[Firebase] Backend conectado ao Firestore.");
} catch (e) {
  console.warn("[Firebase] Aviso: Falha ao inicializar no backend.", e);
}

// Rejeição de background (watcher/upstream) é recuperável: só loga e
// o worker segue — derrubar por isso criaria loop de restart no PM2
// a cada ciclo de um upstream fora do ar. Escolha nomeada.
process.on("unhandledRejection", (reason) => {
  console.log("[Process Warning] Background promise rejection:", reason?.toString().substring(0, 50));
});

// uncaughtException = estado do processo desconhecido: manter o
// worker vivo servindo tráfego (comportamento anterior) é o risco.
// Encerra gracioso — para de aceitar, drena o que der em até 15s —
// e sai com código 1 p/ o PM2 (cluster, 2 workers) recriar este
// worker enquanto o outro segue atendendo.
let httpServerRef: any = null;
let fatalShutdownStarted = false;
process.on("uncaughtException", (err) => {
  console.error("[Process Guard] uncaughtException — encerrando worker p/ o PM2 recriar:", err);
  if (fatalShutdownStarted) process.exit(1);
  fatalShutdownStarted = true;
  if (!httpServerRef) process.exit(1);
  const forceExit = setTimeout(() => process.exit(1), 15000);
  forceExit.unref();
  try {
    httpServerRef.close(() => process.exit(1));
    httpServerRef.closeIdleConnections?.();
  } catch {
    process.exit(1);
  }
});

  // Immediate healthcheck endpoint
  app.get("/api/health", (_req, res) => {
    // Release é o sinal de deploy novo para o frontend (WebUpdateBanner):
    // nunca pode vir de cache heurístico de navegador/WebView/proxy.
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.json({ status: "ok", release: process.env.APP_RELEASE_ID || "development",
      codeRelease: process.env.NODE_ENV === 'production' && typeof __dirname !== 'undefined'
        ? path.basename(path.resolve(__dirname, '..')) : 'development',
      timestamp: new Date().toISOString() });
  });

  const PLAY_STORE_APP_URL = "https://play.google.com/store/apps/details?id=com.playinfinity.app";

  // Rota de Informações de Versão do App Nativo
  // Nota: latestVersionCode fica em 0 para impedir que bundles antigos em cache no WebView
  // disparem falso positivo (installedVersionCode < latestVersionCode) antes da Play Store
  // aprovar uma nova release. A detecção real é feita pela Play In-App Updates API no aparelho.
  app.get("/api/app-version", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    const versionData = {
      minNativeVersionCode: 0,
      latestVersionCode: 0,
      latestVersionName: "",
      playStoreUrl: PLAY_STORE_APP_URL,
      changelog: "Melhorias no player, comando de voz no celular, Chromecast, downloads offline e novos canais ao vivo."
    };

    res.json(versionData);
  });

  // Rota legada /app.apk: redireciona links antigos direto para a Google Play Store oficial
  app.get("/app.apk", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.redirect(302, PLAY_STORE_APP_URL);
  });

  // Configuração necessária para ambientes atrás de proxy/Load Balancer (como Cloud Run)
  // Isso diz ao Express para confiar no cabeçalho X-Forwarded-For fornecido pelo proxy
  // para identificar o IP real do usuário. Fixes express-rate-limit warnings.
  app.set('trust proxy', 1);

  // Redirecionamento canônico automático: caso o usuário acesse pelo subdomínio onrender.com
  app.use((req, res, next) => {
    const host = req.headers.host || '';
    if (host.includes('onrender.com')) {
      const canonicalHost = 'play-infinity.stream';
      return res.redirect(301, `https://${canonicalHost}${(req.originalUrl || '/').replace(/^[/\\]{2,}/, '/')}`);
    }
    next();
  });

  // Hardening de Segurança via HTTP Headers
  // Frameguard 'sameorigin' previne clickjacking na UI, mas não afeta os iframes (players) injetados
  // CSP permissiva libera players e imagens, mas barra XSS externo
  const isProd = process.env.NODE_ENV === 'production';

  // Cabeçalhos comuns às duas políticas
  const commonHelmet = {
    frameguard: { action: 'sameorigin' as const },
    hsts: isProd ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false,
    crossOriginResourcePolicy: { policy: "cross-origin" as const },
    crossOriginEmbedderPolicy: false as const,
    crossOriginOpenerPolicy: false as const,
    originAgentCluster: false as const
  };

  // 1) CSP restritiva: apenas para o app (HTML/JS próprios) fora de /api
  const appHelmet = helmet({
    ...commonHelmet,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", "https://www.googletagmanager.com", "https://challenges.cloudflare.com", "https://turnstile.cloudflare.com", "https://apis.google.com", "https://www.gstatic.com", "https://*.firebaseapp.com", "https://cdn.jsdelivr.net"],
        workerSrc: ["'self'", "blob:"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
        connectSrc: ["'self'", "ws:", "wss:", "https:", "http:"],
        fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
        frameSrc: ["'self'", "https:", "http:"],
        mediaSrc: ["'self'", "blob:", "https:", "http:"],
        objectSrc: ["'none'"],
        ...(isProd ? { upgradeInsecureRequests: [] } : {})
      }
    }
  });

  // 2) Páginas de player em /api/* (watchplayer-stream, myembed-stream, mixdrop...)
  //    carregam <base>, CSS e scripts de terceiros: uma CSP restritiva as quebra por completo.
  const playerHelmet = helmet({ ...commonHelmet, contentSecurityPolicy: false });

  app.use((req, res, next) =>
    req.path.startsWith("/api/") ? playerHelmet(req, res, next) : appHelmet(req, res, next)
  );

  // Upload Route (Deve vir antes do limitador de 10kb)
  app.use('/api/upload-bug-image', express.json({ limit: '10mb' }));

  // Rate limit anti-spam: 5 uploads de print por hora por IP
  const bugUploadLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Muitos envios de imagem em pouco tempo. Tente novamente mais tarde.' }
  });

  // Helper para validação estrita de magic bytes de imagens (CWE-434 / CWE-79)
  function detectImageMimeAndExtension(buffer: Buffer): { mime: string; ext: string } | null {
    if (buffer.length < 8) return null;

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return { mime: "image/png", ext: ".png" };
    }

    // JPEG: FF D8 FF
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      return { mime: "image/jpeg", ext: ".jpg" };
    }

    // GIF: GIF87a ou GIF89a
    if (
      buffer[0] === 0x47 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x38 &&
      (buffer[4] === 0x37 || buffer[4] === 0x39) &&
      buffer[5] === 0x61
    ) {
      return { mime: "image/gif", ext: ".gif" };
    }

    // WEBP: RIFF....WEBP
    if (
      buffer.length >= 12 &&
      buffer[0] === 0x52 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x46 &&
      buffer[8] === 0x57 &&
      buffer[9] === 0x45 &&
      buffer[10] === 0x42 &&
      buffer[11] === 0x50
    ) {
      return { mime: "image/webp", ext: ".webp" };
    }

    return null;
  }

  app.post('/api/upload-bug-image', bugUploadLimiter, (req, res) => {
    try {
      const { imageBase64 } = req.body;
      if (!imageBase64) {
        return res.status(400).json({ error: 'Dados da imagem incompletos.' });
      }

      // Valida: precisa ser data URL de imagem (PNG/JPG/GIF/WEBP)
      if (!/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(imageBase64)) {
        return res.status(400).json({ error: 'Formato inválido. Apenas imagens PNG, JPG, GIF ou WEBP.' });
      }

      // Criar a pasta se não existir
      const uploadDir = path.join(process.cwd(), 'uploads', 'bug_reports');
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }

      // Converter o base64
      const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/i, "");
      const buffer = Buffer.from(base64Data, 'base64');

      // Valida tamanho real pós-decode: máximo 5MB (mesmo limite prometido na UI)
      if (buffer.length > 5 * 1024 * 1024) {
        return res.status(400).json({ error: 'A imagem excede o limite de 5MB.' });
      }

      // Validação estrita de magic bytes para impedir injeção de scripts/HTML disfarçados
      const detected = detectImageMimeAndExtension(buffer);
      if (!detected) {
        return res.status(400).json({ error: 'Arquivo inválido: o conteúdo não corresponde a uma imagem autêntica.' });
      }

      // Gera nome com UUID criptográfico seguro e extensão restrita pelo MIME real
      // Ignora qualquer nome arbitrário fornecido pelo cliente para mitigar Path Traversal e Stored XSS
      const safeFilename = `${crypto.randomUUID()}${detected.ext}`;
      const filePath = path.join(uploadDir, safeFilename);

      fs.writeFileSync(filePath, buffer);

      res.json({ success: true, url: `/uploads/bug_reports/${safeFilename}`, filename: safeFilename });
    } catch (err: any) {
      console.error('[Upload API] Erro:', err);
      res.status(500).json({ error: 'Erro ao processar imagem no servidor.' });
    }
  });

  // Limite rigoroso de payload para as outras rotas para mitigar ataques de exaustão de memória
  app.use(express.json({ limit: '10kb' }));
  app.use(express.urlencoded({ extended: true, limit: '10kb' }));

  // Pasta estática para uploads com cabeçalhos de segurança (sandbox e nosniff)
  app.use('/uploads', express.static(path.join(process.cwd(), 'uploads'), {
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    }
  }));

  // ========================================================
  // PROTEÇÃO CONTRA DDOS (Camada de Aplicação)
  // ========================================================
  // Sub-requisições internas do próprio servidor (playbackHealth faz fetch
  // a http://127.0.0.1:PORT para /api/md-stream, /api/myembed-stream etc.)
  // compartilhavam o IP 127.0.0.1 num único balde: zapeando ~10 episódios
  // seguidos (ou 2-3 usuários simultâneos) estourava o scraperLimiter de
  // 30 req/min → health recebia 429 → servidores "indisponíveis". Loopback
  // só é alcançável por processos na própria VPS (nginx anexa o IP real no
  // X-Forwarded-For; conexões externas diretas têm o IP do cliente), então
  // isentar essas chamadas não abre brecha para clientes externos.
  const isLoopback = (req: any) => req.ip === "127.0.0.1" || req.ip === "::1" || req.ip === "::ffff:127.0.0.1";

  // Limite Global: Protege a renderização estática e recursos sem travar o usuário
  const globalLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minuto
    max: 600, // Reduzido de 3000 para 600 (protege melhor a RAM sem quebrar assets)
    message: "Muitas requisições deste IP, tente novamente em um minuto.",
    standardHeaders: true,
    legacyHeaders: false,
    skip: isLoopback,
  });

  // Limite para API geral (busca, metadados)
  const apiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minuto
    max: 150, // Reduzido de 1200 para 150
    message: { success: false, error: "Limite de requisições excedido. A proteção anti-DDoS bloqueou este endereço temporariamente." },
    standardHeaders: true,
    legacyHeaders: false,
    skip: isLoopback,
  });

  // Limite restrito para rotas de scraping (evita abuso e drenagem do proxy/backend)
  const scraperLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minuto
    max: 30, // Apenas 30 requisições por minuto para endpoints de scraping
    message: { success: false, error: "Limite de scraping excedido. Aguarde um instante." },
    standardHeaders: true,
    legacyHeaders: false,
    skip: isLoopback,
  });

  // Lookups leves de catálogo/disponibilidade (índice local + cache +
  // dedup, sem scraping pesado por chamada): bucket próprio. No bucket
  // compartilhado de 30/min do scraper, abrir Detalhes (catalog-season
  // por temporada + check-season + series-seasons + encontrei-lookup)
  // e zapear episódios estourava o limite e o PLAY (md-stream/
  // watchplayer) tomava 429 = servidor "indisponível" falso.
  const lookupLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 120,
    message: { success: false, error: "Limite de consultas excedido. Aguarde um instante." },
    standardHeaders: true,
    legacyHeaders: false,
    skip: isLoopback,
  });

  // Limite dedicado por IP para streaming de TV ao vivo (/api/live-stream-proxy)
  // e proxy de MP4 do MixDrop (/api/md-proxy).
  // Permite até 600 requisições por minuto por IP (suficiente para zapping rápido,
  // múltiplos chunks HLS e Range requests de MP4 do player de vídeo).
  // Bug anterior: /api/md-proxy caía no apiLimiter (150 req/min) e o player
  // estourava o limite em 1 minuto de playback → "waiting (buffer esgotado)".
  const liveStreamLimiter = rateLimit({
    windowMs: 1 * 60 * 1000, // 1 minuto
    max: 600,
    message: "Limite de taxa para streaming excedido. Aguarde um instante.",
    standardHeaders: true,
    legacyHeaders: false,
    skip: isLoopback,
  });

  // CORS do download: no app normal é same-origin, mas shell local
  // (capacitor://localhost, offline.html) é cross-origin — sem
  // preflight/ACAO o POST do ticket e o GET com Range morrem em
  // TypeError antes de qualquer HTTP, e sem Expose-Headers o
  // Content-Range da sonda é ilegível. Ticket continua exigindo
  // Bearer+Plus; CORS não libera nada sozinho.
  app.use(["/api/download", "/api/download-ticket", "/api/download-prepare"], (req, res, next) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Range, Authorization, Content-Type");
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Range, Content-Length, Accept-Ranges, Content-Disposition",
    );
    if (req.method === "OPTIONS") return res.status(204).end();
    return next();
  });

  // Telemetria mínima do download (2026-12-29): uma linha por
  // requisição de bytes — provedor, etapa (sonda/segmento/inteiro/
  // preparo), status e tempo até fechar. Sem URL/token/fileId/PII:
  // a próxima falha no aparelho tem log nosso, não só print.
  app.use("/api/download", (req, res, next) => {
    const startedAt = Date.now();
    let telemetryLogged = false;
    const logOnce = (closed: boolean) => {
      if (telemetryLogged) return;
      telemetryLogged = true;
      const range = String(req.headers.range || "");
      const stage = req.headers["x-download-prepare"] ? "prepare-warm"
        : range === "bytes=0-0" ? "probe"
        : range ? "segment" : "full";
      logDownloadTelemetry({
        provider: downloadProviderOf(String(req.query.url || "")),
        stage: closed && !res.writableFinished ? `${stage}-closed` : stage,
        status: res.statusCode, ms: Date.now() - startedAt,
      });
    };
    // finish não dispara quando o aparelho reseta: close cobre a
    // tentativa que morre no tramo cliente↔nginx (sem isso a
    // telemetria era cega exatamente no relato do Frisco King).
    res.on("finish", () => logOnce(false));
    res.on("close", () => logOnce(true));
    return next();
  });

  // Aplica limitação global a todo o servidor
  app.use(globalLimiter);

  // Legendas + voice-STT depois de helmet/trust proxy/globalLimiter e
  // ANTES do dispatch /api (apiLimiter de 150/min estrangularia o
  // subtitle-file/STT, que têm limiters próprios calibrados). O
  // express.json de 10kb acima não toca o áudio (audio/l16 não é
  // JSON): o express.raw do guard do STT segue recebendo o corpo cru.
  app.use(subtitlesRouter);

  // Serve arquivos estáticos do frontend (precisa vir ANTES dos proxies para evitar interceptação do /assets)
  if (process.env.NODE_ENV === "production") {
    const distPath = path.join(process.cwd(), "dist");
    // Union of hashed assets from retained releases: open tabs can still load
    // lazy chunks after new workers start serving requests.
    if (process.env.APP_ASSET_DIR) {
      app.use('/assets', express.static(process.env.APP_ASSET_DIR, {
        maxAge: '1y', immutable: true, index: false
      }));
    }
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath, {
        maxAge: "30d",
        setHeaders: (res, filePath) => {
          // Arquivos HTML e manifestos nunca devem ser cacheados permanentemente para refletir atualizações na hora.
          // NOVO: usar no-store em vez de max-age=0 pra evitar browsers mobile
          // que reusam index.html antigo e quebram com assets novos (hash mudou).
          if (filePath.endsWith(".html") || filePath.endsWith("metadata.json")) {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
            res.setHeader("Pragma", "no-cache");
            res.setHeader("Expires", "0");
          } else if (filePath.includes("/assets/")) {
            // Assets do Vite com hash de versão (ex: index-CCLh_Jfm.js) têm cache longo e imutável
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else if (/\.(js|json|webmanifest)$/i.test(filePath)) {
            // Arquivos públicos SEM hash (firebase-messaging-sw.js,
            // manifest.json, mp4-mse-engine.js, worklets): o maxAge de 30d
            // do express.static segurava o service worker e scripts por um
            // mês após o deploy. no-cache = revalida via ETag a cada uso.
            res.setHeader("Cache-Control", "no-cache, must-revalidate");
          }
        }
      }));
    }
  }

  // Prefixos de scraping que fazem requisições pesadas e devem ter limite restrito
  const scrapingPrefixes = [
    "/watchplayer-stream",
    "/myembed-stream",
    "/byse-resolve",
    "/byse-proxy-iframe",
    "/md-stream", // ex-/mixdrop-stream (renomeado p/ driblar adblockers) — precisa continuar com limite restrito
    "/bolodechocolate",
    "/stream-proxy",
    "/streamberry-lookup",
    "/streamberry-proxy-iframe",
    // Rotas pesadas que caíam no limite geral de 150/min apesar de
    // dispararem scraping/fan-out upstream por chamada (chamadas
    // internas de loopback do playback-health são isentas):
    "/streamtape-resolve",
    "/saimo-lookup",
    "/anidigital-lookup",
    "/meusanimes-lookup",
    "/extract-player",
    "/admin/player-diagnostics",
    "/find-cast-source",
    "/native-player",
    "/anime-stream",
    "/vixsrc-stream",
    "/embed-probe",
    // Busca oficial no YouTube quando o TMDB só tem trailer em inglês
    // (cache positivo de 7 dias no servidor; scraping é só no miss).
    "/trailer-youtube-pt"
  ];

  app.use("/api", (req, res, next) => {
    // Rotas de proxy de vídeo/MP4/HLS precisam de limite mais alto para suportar
    // buffer rápido e múltiplas Range requests do player.
    // Inclui:
    //   /live-stream-proxy  → HLS chunks de TV ao vivo
    //   /md-proxy           → MP4 Range requests do MixDrop (player faz 5-10/min)
    //   /anime/hls-proxy    → HLS de anime
    if (
      req.path.startsWith("/live-stream-proxy") ||
      req.path.startsWith("/anime/hls-proxy") ||
      req.path.startsWith("/saimo-hls-segment") ||
      req.path.startsWith("/anidigital-stream") ||
      req.path.startsWith("/anidigital-segment") ||
      req.path.startsWith("/meusanimes-stream") ||
      req.path.startsWith("/streamberry-hls") ||
      req.path.startsWith("/md-proxy") ||
      req.path.startsWith("/byse-stream") ||
      req.path.startsWith("/byse-hls.js") ||
      req.path === "/download" ||
      req.path.startsWith("/streamtape-stream") ||
      req.path.startsWith("/watch-hls") ||
      req.path.startsWith("/streamtape-proxy-iframe") ||
      // HQ: página/capa são imagem em sequência (capítulo = dezenas de
      // páginas + grade de capas) — bucket de streaming, não o de API.
      req.path.startsWith("/hq/page/") ||
      req.path.startsWith("/hq/cover/")
    ) {
      return liveStreamLimiter(req, res, next);
    }

    // Lookups leves: bucket próprio (não compete com o play).
    if (
      req.path.startsWith("/check-season") ||
      req.path.startsWith("/series-seasons-available") ||
      req.path.startsWith("/series/available-episodes") ||
      req.path.startsWith("/catalog-season") ||
      req.path.startsWith("/encontrei-lookup") ||
      // HQ metadados/ticket: cache+dedupe no servidor; bucket de lookup
      // (o de scraping, 30/min, estrangularia virar capítulo/buscar).
      req.path.startsWith("/hq/")
    ) {
      return lookupLimiter(req, res, next);
    }

    // Aplica o limite baixo (30 req/min) nas rotas de scraping pesadas
    if (scrapingPrefixes.some(prefix => req.path.startsWith(prefix))) {
      return scraperLimiter(req, res, next);
    }

    // Restante da API (catalog, admin, health, metadados) cai no limite normal da API (150 req/min)
    return apiLimiter(req, res, next);
  });

  // Rota explícita para a página de privacidade pública (obrigatória para Google Play Console)
  // Serve diretamente o HTML estático autônomo para garantir 100% de disponibilidade a bots e humanos
  app.get(["/privacy", "/privacidade", "/politica-de-privacidade"], (req, res, next) => {
    const distStaticPath = path.join(process.cwd(), "dist", "privacidade.html");
    const publicStaticPath = path.join(process.cwd(), "public", "privacidade.html");
    if (fs.existsSync(distStaticPath)) {
      return res.sendFile(distStaticPath);
    }
    if (fs.existsSync(publicStaticPath)) {
      return res.sendFile(publicStaticPath);
    }
    const distPath = path.join(process.cwd(), "dist");
    if (fs.existsSync(distPath)) {
      res.sendFile(path.join(distPath, "index.html"));
    } else {
      next();
    }
  });

  // ========================================================

  // API 1: Extract player from external page URL (e.g. encontrei.info, etc.)
  import iptvRouter from "./server/routes/iptv";
import encontreiLookupRouter from "./server/routes/encontreiLookup";
import bolodechocolateRouter from "./server/routes/bolodechocolate";
import nativePlayerRouter from "./server/routes/nativePlayerRoutes";
import serverBlocksRouter from "./server/routes/serverBlocks";
import byseRouter from "./server/routes/byseRoutes";
import streamtapeRouter from "./server/routes/streamtapeRoutes";
import { saimoRouter } from "./server/routes/saimoRoutes";
import { anidigitalRouter } from "./server/routes/anidigitalRoutes";
import { meusanimesRouter } from "./server/routes/meusanimesRoutes";
import { streamberryRouter } from "./server/routes/streamberryRoutes";

import { adminOpsRouter } from "./server/routes/adminOps";
import { requireAdminAuth } from './server/middlewares/requireAdminAuth';
import { userOpsRouter } from './server/routes/userOps.js';
import { passwordVaultRouter, runPasswordVaultBootMigration } from './server/routes/passwordVaultRoutes';
import { playbackLeaseRouter } from './server/routes/playbackLeaseRoutes';

// Middleware de Proteção Estrita: exige autenticação Firebase e privilégios de
// Admin para QUALQUER rota /api/admin/* — montado ANTES dos routers abaixo
// porque o iptvRouter define /api/admin/iptv-streams e /api/admin/probe-channel
// (sem isso, o Express responderia essas rotas antes do auth rodar, deixando-as
// públicas — vulnerabilidade de rotas admin sem autenticação + SSRF cego).
app.use("/api/admin", requireAdminAuth);

  app.use(iptvRouter);
app.use(encontreiLookupRouter);
app.use(bolodechocolateRouter);
app.use(nativePlayerRouter);
app.use(byseRouter);
app.use(streamtapeRouter);

app.use(saimoRouter);
app.use(anidigitalRouter);
app.use(meusanimesRouter);
app.use(streamberryRouter);
app.use(serverBlocksRouter);
app.use("/api/admin", adminOpsRouter);
app.use(userOpsRouter);
app.use(passwordVaultRouter);
// Limite de telas simultâneas: acquire/heartbeat/release/takeover
// autenticados (fail-open em erro nosso; só 409 bloqueia).
app.use(playbackLeaseRouter);

// Routers extraídos do server.ts: montados APÓS helmet, express.json e rate limiters
app.use(paymentsRouter);
app.use(animeStreamRouter);
app.use(watchplayerRouter);
app.use(checkSeasonRouter);
app.use(myembedRouter);
app.use(liveStreamProxyRouter);
app.use(playerRedirectsRouter);
app.use(catalogRouter);
app.use(diagnosticsRouter);
app.use(mixdropRouter);
app.use(playbackHealthRouter);
app.use(playTelemetryRouter);
app.use(castRouter);
app.use(authGuardRouter);
// TMDB Proxy com cache LRU de 15 min + dedup de requests inflight — substitui a
// rota antiga inline (sem cache) que ficava no fim deste arquivo.
app.use(tmdbProxyRouter);
app.use(trailerRouter);
// Marcadores extras via servidor: AniSkip (mapeamento TMDB->MAL) e
// PublicMetaDB (API key só no servidor). Sempre 200 {segments:[]|[...]}.
app.use(skipMarkerRouter);
// Canais externos "Saimo-style": catálogo texto populado pelo scraper
// (canais-saimo.pages.dev) + resolução com fallback de fontes + redirect 302
// (proxy assinado para http:// / referer — Mixed Content).
app.use(externalRouter);
app.use(saimoLiveRouter);
app.use(hqLibraryAdminRouter);
app.use(hqRouter);

  // Em produção, isso pode ser útil, mas no ambiente DEV rouba os assets do Vite!
  if (process.env.NODE_ENV === "production") {
    app.get("/assets/:file", async (req, res, next) => {
      const file = req.params.file;
      // Fallback de asset do Watch servido na NOSSA origem: nome estrito
      // (sem ../, %2f, query disfarçada), MIME FORÇADO pela extensão
      // (nunca o Content-Type do upstream — .js com text/html virava XSS
      // same-origin), nosniff + CSP sandbox (SVG com script inerte até
      // em navegação direta) e redirect só dentro do host do Watch.
      const ASSET_MIME: Record<string, string> = {
        ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
      };
      const ext = file ? Object.keys(ASSET_MIME).find((e) => file.toLowerCase().endsWith(e)) : undefined;
      if (file && ext && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(file) && !file.includes("..")) {
        try {
          const upstreamRes = await fetchWithValidatedRedirects(
            `https://v2.watchplay.shop/assets/${encodeURIComponent(file)}`,
            {
              timeoutMs: 8000,
              validateUrl: (u) => u.protocol === "https:" && u.hostname.toLowerCase() === "v2.watchplay.shop",
              headers: {
                "Referer": "https://v2.watchplay.shop/",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
              },
            },
          );
          if (upstreamRes.ok) {
            const { bytes, exceeded } = await readBytesWithCap(upstreamRes, 8 * 1024 * 1024);
            if (!exceeded) {
              // Corpo HTML disfarçado de asset (página de erro/challenge
              // do upstream com 200) não é servido na nossa origem.
              const head = Buffer.from(bytes.subarray(0, 512)).toString("utf8").trimStart().toLowerCase();
              const looksHtml = head.startsWith("<!doctype html") || head.startsWith("<html");
              // Sem exceção p/ .svg: SVG de verdade começa com <svg/<?xml,
              // nunca com HTML — a exceção servia página de erro/challenge
              // do upstream como image/svg+xml na nossa origem.
              if (!looksHtml) {
                res.setHeader("Content-Type", ASSET_MIME[ext]);
                res.setHeader("X-Content-Type-Options", "nosniff");
                res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
                res.setHeader("Cache-Control", "public, max-age=86400");
                return res.send(Buffer.from(bytes));
              }
            }
          } else {
            try { await upstreamRes.body?.cancel(); } catch {}
          }
        } catch (e) {}
      }
      return next();
    });
  }
  app.get(["/serie/:id/:season/:episode", "/filme/:id"], async (req, res) => {
    const { id, season, episode } = req.params;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id || ""))) return res.status(400).send("Invalid id");
    const type = req.path.startsWith("/serie") ? "tv" : "movie";
    const clampEp = (v: any) => Math.min(10000, Math.max(1, Math.floor(Number(v) || 1)));
    const resumeT = Math.floor(Number(req.query.t) || 0);
    return res.redirect(`/api/myembed-stream?id=${encodeURIComponent(id)}&type=${type}&s=${clampEp(season)}&e=${clampEp(episode)}${resumeT > 0 ? `&t=${resumeT}` : ""}`);
  });

  // Cache em memória para verificação de episódios disponíveis
  // API: Verificador em tempo real de episódios disponíveis nos servidores homologados
  // scraperLimiter na própria rota (fetch externo por chamada):
  // /inc/Ajax.php está fora do dispatch /api (só tinha o global de
  // 600/min) e /api/playerflix-ajax caía no apiLimiter de 150/min.
  // Não entra em scrapingPrefixes p/ não contar 2x no mesmo balde.
  app.get(["/inc/Ajax.php", "/api/playerflix-ajax"], scraperLimiter, async (req, res) => {
    try {
      // Só os parâmetros conhecidos atravessam (query crua permitia
      // injetar parâmetro arbitrário no Ajax upstream) e a chamada
      // tem deadline + corpo limitado (antes: pendurava sem teto).
      const allowed = new URLSearchParams();
      for (const key of ["type", "id", "season", "episode"]) {
        const value = req.query[key];
        if (typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value)) {
          allowed.set(key, value);
        }
      }
      const targetUrl = `https://playerflix.ink/inc/Ajax.php?${allowed.toString()}`;
      const ajaxRes = await fetch(targetUrl, {
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Referer": "https://playerflix.ink/",
          "X-Requested-With": "XMLHttpRequest"
        }
      });
      const data = await readJsonWithCap(ajaxRes, 2 * 1024 * 1024);
      if (!data) return res.status(502).json({ status: false, error: "Resposta inválida do player VIP" });

      // Sanitiza opções para garantir apenas servidores permitidos
      if (data && data.data && Array.isArray(data.data.options)) {
        data.data.options = data.data.options.filter((opt: any) => {
          const embedUrl = String(opt?.embed || "").toLowerCase();
          return !!embedUrl && !isServerBlacklisted(embedUrl) && !embedUrl.includes("byse") && !embedUrl.includes("streamberry") && !embedUrl.includes("embedmovies");
        });
      }

      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      return res.json(data);
    } catch (err: any) {
      console.error("[VIP Player Ajax Proxy Error]:", err);
      return res.status(500).json({ status: false, error: "Erro ao buscar opções do player VIP" });
    }
  });

  async function startServer() {
    if (process.env.NODE_ENV !== "production") {
      const viteName = "vite";
      const { createServer: createViteServer } = await import(viteName);
      const vite = await createViteServer({
        server: {
          middlewareMode: true,
          watch: {
            ignored: ['**/data/**','**/scratch/**','**/*.tmp*','**/*.log','**/.system_generated/**','**/*.md','**/uploads/**'],
          },
        },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } else {
      const distPath = path.join(process.cwd(), "dist");
      if (fs.existsSync(distPath)) {
        app.get("*", (req, res) => {
          // Asset/API inexistente não é rota SPA: devolver index.html 200
          // para chunk velho de aba aberta vira erro de MIME e mascara o
          // 404; para /api/* quebra o parse JSON do cliente.
          if (req.path.startsWith("/api/") || req.path.startsWith("/assets/") || /\.[a-z0-9]{2,5}$/i.test(req.path)) {
            res.setHeader("Cache-Control", "no-store");
            return res.status(404).json({ error: "Não encontrado" });
          }
          res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
          res.setHeader("Pragma", "no-cache");
          res.setHeader("Expires", "0");
          res.sendFile(path.join(distPath, "index.html"));
        });
      }
    }
  // API: Extrator Direto da EmbedPlayAPI (Permanentemente desativado - na blacklist)
  app.use((err: any, req: any, res: any, next: any) => { 
    console.error("Global Express Error:", err); 
    if (!res.headersSent) {
      res.status(500).send("Erro interno do servidor.");
    }
  });

    const server = app.listen(PORT, process.env.APP_BIND_HOST || "0.0.0.0", () => {
      console.log(`\n  ➜  Local:   http://localhost:${PORT}`);
      try {
        const os = require("os");
        const interfaces = os.networkInterfaces();
        for (const name of Object.keys(interfaces)) {
          for (const iface of interfaces[name]) {
            if ((iface.family === "IPv4" || iface.family === 4) && !iface.internal) {
              console.log(`  ➜  Network: http://${iface.address}:${PORT}`);
            }
          }
        }
      } catch (e) { /* ignore */ }
      console.log("");
    });
    httpServerRef = server;
    configureServerLifecycle(server);
    server.setTimeout(30000);
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    if (process.env.APP_PROBE !== "1") {
      startCatalogWatcher();
      startAdminSentinel();
      // Revalidação de fonte morta da home (Byte letra J): só primária,
      // degradação reportada ao Sentinela (alerta agregado anti-spam).
      startDeadSourceRevalidation(reportDeadSourceDegradationToByte);
      // Sync do catálogo externo de canais (Saimo) no boot + cron 6h.
      // APP_PROBE=1 pula (mesma condição dos demais services de background).
      startSaimoSyncCron();
      // Sync incremental Encontrei/Vizer (6–12h, só primária) + snapshot
      // runtime de IDs; secundárias só aplicam o overlay em disco.
      startCatalogSyncCron();
      startSaimoLiveTokenWatcher();
      // Push de lançamentos (filmes/séries novas) para usuários com notif ON.
      startNewReleasesWatcher();
      // Push de retenção (saudação) para ex-assinantes inadimplentes.
      startDunningWatcher();
      // Cofre de senhas: migra o legado em texto puro p/ criptografado
      // (idempotente; sem PASSWORD_ENCRYPTION_KEY não toca em nada).
      void runPasswordVaultBootMigration();

      // BYSE: sync do cache compartilhado no boot (cluster PM2: o outro
      // processo pode ter tokens quentes/renovados em disco).
      syncByseSharedCache();

      // BYSE: renovação proativa de tokens (limiar de 15min no core;
      // check imediato no boot + a cada 2 min, só instância primária)
      renewExpiringByseTokens();
      setInterval(() => renewExpiringByseTokens(), 2 * 60 * 1000).unref();

      // BYSE: prewarm dos top mais assistidos (fileIds resolvidos via
      // getByseSources; a cada 10 min, só instância primária)
      startByseTopWatchedPrewarm();

      // HQ: aquece home+editoras no boot (só se ligado no admin) pra
      // primeira abertura não pagar o upstream frio de 1,2–7,1s.
      void hqSettingsService.getSettings()
        .then((s) => (s.enabled ? warmHqNowCache() : null))
        .catch(() => null);
    }
  }

  startServer().catch(err => console.error("Server start error:", err));

