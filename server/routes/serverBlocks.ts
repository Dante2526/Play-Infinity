/**
 * Server Blocks — bloqueio de servidor específico para conteúdo específico
 *
 * Permite ao admin bloquear/ignorar um servidor (ex: srv_watchplay) para
 * um filme/série específico (ex: F1: O Filme, TMDB 911430) sem afetar
 * os demais servidores do app.
 *
 * Armazenamento: data/server-blocks.json (file-based, persistente, single-VPS)
 * Em memória: carregado 1x, atualizado em write-through.
 *
 * Endpoints:
 *   GET  /api/server-blocks               — lista todos os blocks (admin UI)
 *   GET  /api/server-blocks?tmdb_id=X     — lista server_keys bloqueados para X
 *   POST /api/admin/server-blocks         — adiciona um block
 *   DELETE /api/admin/server-blocks/:id   — remove um block
 *
 * Auth admin: Firebase ID Token JWT (Authorization: Bearer ou x-admin-token)
 * de admin com e-mail verificado — UID cru nunca é aceito.
 */
import { Router, Request, Response } from "express";
import fs from "fs";
import path from "path";
import { ADDITIONAL_VOD_SERVERS } from '../../src/data/additionalVodServers';

const router = Router();

interface ServerBlock {
  id: string;              // `${tmdbId}_${serverKey}`
  tmdbId: number;
  serverKey: string;       // ex: "srv_byse", "srv_watchplay", "srv_mixdrop", "srv_vip"
  contentType: "movie" | "series";
  title: string;
  reason: string;
  blockedAt: string;       // ISO timestamp
  blockedBy: string;       // admin email
}

const BLOCKS_FILE = path.join(process.cwd(), "data", "server-blocks.json");
const BLOCKS_DIR = path.dirname(BLOCKS_FILE);

// In-memory cache
let _blocks: ServerBlock[] = [];
let _blocksByTmdb: Map<number, Set<string>> = new Map(); // tmdbId → Set<serverKey>
let _loaded = false;
// Cluster PM2 (2 workers): sem sync, block criado num worker era
// invisível no outro até restart — e um save do worker velho
// ressuscitava block removido/apagava block novo. Sync por mtime+size.
let _blocksDiskMtimeMs = 0;
let _blocksDiskSize = -1;

const ADMIN_TOKEN_HEADER = "x-admin-token";

/** Lê o arquivo de blocks do disco e popula o cache em memória */
function loadBlocks(): void {
  let parsedOk = false;
  // Stat ANTES da leitura, assentado só depois do parse: stat depois
  // do parse registrava o mtime/size da versão NOVA gravada no meio
  // da leitura com os blocks da versão VELHA em memória — o sync
  // seguinte via mtime igual e a versão nova nunca era relida.
  // Com o stat pré-leitura, qualquer troca durante a leitura difere
  // no próximo sync e relê (mesmo padrão do sharedFileCache).
  let diskStat: { mtimeMs: number; size: number } | null = null;
  try {
    const stat = fs.statSync(BLOCKS_FILE);
    diskStat = { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch { /* ausente: seed abaixo captura o stat do arquivo criado */ }
  try {
    if (!fs.existsSync(BLOCKS_FILE)) {
      // Cria dir se não existe
      if (!fs.existsSync(BLOCKS_DIR)) {
        fs.mkdirSync(BLOCKS_DIR, { recursive: true });
      }
      // Seed inicial com os blocks hardcoded anteriores
      const seed: ServerBlock[] = [
        {
          id: "911430_srv_watchplay",
          tmdbId: 911430,
          serverKey: "srv_watchplay",
          contentType: "movie",
          title: "F1: O Filme",
          reason: "Versão WatchPlayer estava em inglês; outras fontes têm PT-BR",
          blockedAt: new Date().toISOString(),
          blockedBy: "system-seed",
        },
        {
          id: "969681_srv_watchplay",
          tmdbId: 969681,
          serverKey: "srv_watchplay",
          contentType: "movie",
          title: "Homem-Aranha: Um Novo Dia",
          reason: "Versão WatchPlayer estava em inglês; outras fontes têm PT-BR",
          blockedAt: new Date().toISOString(),
          blockedBy: "system-seed",
        },
      ];
      fs.writeFileSync(BLOCKS_FILE, JSON.stringify(seed, null, 2), "utf-8");
      _blocks = seed;
      try {
        const stat = fs.statSync(BLOCKS_FILE);
        diskStat = { mtimeMs: stat.mtimeMs, size: stat.size };
      } catch { diskStat = null; }
    } else {
      const raw = fs.readFileSync(BLOCKS_FILE, "utf-8");
      const parsed = JSON.parse(raw || "[]");
      _blocks = (Array.isArray(parsed) ? parsed : []).map((b: any) => ({
        ...b,
        blockedBy: sanitizeBlockedBy(b?.blockedBy),
      }));
    }
    parsedOk = true;
  } catch (err) {
    // Parse falhou (escrita concorrente parcial): mantém os blocks em
    // memória e NÃO assenta mtime/size — zerar aqui ressuscitava
    // servidor bloqueado e a versão boa nunca era relida.
    console.warn("[server-blocks] Falha ao carregar:", err);
    if (!_loaded) _blocks = [];
  }
  rebuildBlocksIndex();
  _loaded = true;
  // Só parse ok assenta o stat PRÉ-leitura (nunca um stat novo aqui).
  if (!parsedOk || !diskStat) return;
  _blocksDiskMtimeMs = diskStat.mtimeMs;
  _blocksDiskSize = diskStat.size;
}

function rebuildBlocksIndex(): void {
  _blocksByTmdb.clear();
  for (const b of _blocks) {
    if (!_blocksByTmdb.has(b.tmdbId)) {
      _blocksByTmdb.set(b.tmdbId, new Set());
    }
    _blocksByTmdb.get(b.tmdbId)!.add(b.serverKey);
  }
}

/**
 * Garante cache carregado E sincronizado com o disco. force=true relê
 * sempre (antes de mutar: POST/DELETE/PATCH partem do estado que o
 * outro worker gravou, nunca da cópia velha deste).
 */
function ensureLoaded(force = false): void {
  if (!_loaded) {
    loadBlocks();
    return;
  }
  if (force) {
    loadBlocks();
    return;
  }
  try {
    const stat = fs.statSync(BLOCKS_FILE);
    // !== (não >): arquivo restaurado/trocado com mtime menor e mesmo
    // tamanho também é versão nova; o stat assentado é exato, então
    // igualdade só acontece sem troca.
    if (stat.mtimeMs !== _blocksDiskMtimeMs || stat.size !== _blocksDiskSize) {
      loadBlocks();
    }
  } catch { /* arquivo ausente: mantém memória */ }
}

/**
 * Retorna Set de serverKeys bloqueados para um tmdbId.
 * Usado pelo BYSE para filtrar fontes.
 */
export function getBlockedServerKeysForTmdb(tmdbId: number): Set<string> {
  ensureLoaded();
  return _blocksByTmdb.get(tmdbId) || new Set();
}

/**
 * blockedBy NUNCA pode carregar credencial: versões antigas gravavam o
 * header x-admin-token (ID token do Firebase, válido ~1h) e o GET público
 * devolvia a lista completa — qualquer um lia um token de admin vivo.
 * Sanitiza na carga e na saída: JWT vira "admin", e-mail é preservado.
 */
export function sanitizeBlockedBy(value: unknown): string {
  const v = typeof value === "string" ? value.trim() : "";
  if (!v) return "unknown";
  if (v === "system-seed" || v === "auto-circuit-breaker") return v;
  // JWT (3 segmentos base64url) ou qualquer coisa longa demais p/ e-mail.
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(v) || v.length > 80) return "admin";
  return v;
}

function publicBlock(b: ServerBlock): ServerBlock {
  return { ...b, blockedBy: sanitizeBlockedBy(b.blockedBy) };
}

/** Salva o array atual de blocks no disco (write-through) */
function persistBlocks(): void {
  try {
    if (!fs.existsSync(BLOCKS_DIR)) {
      fs.mkdirSync(BLOCKS_DIR, { recursive: true });
    }
    const tmpFile = `${BLOCKS_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(_blocks.map(publicBlock), null, 2), "utf-8");
    fs.renameSync(tmpFile, BLOCKS_FILE);
    const stat = fs.statSync(BLOCKS_FILE);
    _blocksDiskMtimeMs = stat.mtimeMs;
    _blocksDiskSize = stat.size;
  } catch (err) {
    console.error("[server-blocks] Falha ao persistir:", err);
  }
}

/**
 * Verifica token de admin exigindo validação criptográfica (Firebase ID
 * Token JWT) + e-mail verificado + privilégio comprovado (claim admin,
 * allowlist de e-mails ou doc em "administradores" do UID VERIFICADO).
 *
 * NUNCA aceita UID cru, e-mail em texto puro ou qualquer string como
 * token: antes, se a verificação JWT não autorizava, o helper consultava
 * a coleção administradores com o valor cru do header — quem soubesse/
 * vazasse o UID de um admin (identificador, não segredo) lia a lista
 * completa em GET /api/server-blocks sem JWT nenhum. As mutações
 * /api/admin/* já passam pelo requireAdminAuth global do server.ts;
 * este helper é a única barreira da listagem fora de /api/admin.
 */
async function isAdminToken(req: Request): Promise<boolean> {
  const authHeader = req.header("authorization") || req.header("Authorization");
  const xAdminToken = req.header(ADMIN_TOKEN_HEADER) || req.header("X-Admin-Token");

  let token = "";
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    token = authHeader.slice(7).trim();
  } else if (xAdminToken) {
    token = xAdminToken.trim();
  }

  if (!token) return false;

  // Bypass apenas para a suíte de testes local (nunca em produção, onde o
  // ecosystem fixa NODE_ENV=production). As mutações reais também exigem
  // o requireAdminAuth global, que não tem bypass.
  if (token === "system-seed" && process.env.NODE_ENV !== "production") {
    return true;
  }

  // Só JWT (3 segmentos) segue: UID cru/e-mail/string qualquer morre aqui,
  // antes de qualquer consulta ao Firestore.
  if (token.split(".").length !== 3) return false;

  try {
    const { verifyFirebaseUserToken } = await import("../middlewares/requireAdminAuth");
    const verifiedUser = await verifyFirebaseUserToken(token);
    if (!verifiedUser?.uid || !verifiedUser.emailVerified) return false;

    if (verifiedUser.isAdmin) {
      (req as any).adminUser = verifiedUser;
      return true;
    }
    const adminEmails = [
      "naylanmoreira350@gmail.com",
      "cbeth761@gmail.com",
      ...(process.env.ADMIN_EMAILS || "").split(",").map(e => e.trim().toLowerCase()).filter(Boolean)
    ];
    const userEmail = (verifiedUser.email || "").toLowerCase().trim();
    if (userEmail && adminEmails.includes(userEmail)) {
      (req as any).adminUser = verifiedUser;
      return true;
    }

    // Doc de administradores só pelo UID extraído do JWT verificado —
    // nunca pelo valor cru do header.
    const { getAdminDb } = await import("../firebaseAdmin");
    const adminDb = getAdminDb();
    if (adminDb) {
      const docSnap = await adminDb.collection("administradores").doc(verifiedUser.uid).get();
      if (docSnap.exists) {
        (req as any).adminUser = verifiedUser;
        return true;
      }
    }
    return false;
  } catch (err) {
    console.warn("[server-blocks] Auth check falhou com erro:", err);
    return false;
  }
}

/** Valida serverKey contra whitelist */
const VALID_SERVER_KEYS = new Set([
  ...ADDITIONAL_VOD_SERVERS.map(s=>s.key),
  'srv_saimo',
  "srv_byse", // BYSE HD
  "srv_streamtape",
  "srv_watchplay",
  "srv_mixdrop",
  "srv_vip",
]);

// ============================================================================
// ENDPOINTS
// ============================================================================

/**
 * GET /api/server-blocks
 *   Sem query: retorna todos os blocks (para UI do admin)
 *   ?tmdb_id=X: retorna { tmdbId, blockedServerKeys: string[] } (para VideoPlayerModal)
 */
router.get("/api/server-blocks", async (req: Request, res: Response) => {
  try {
    ensureLoaded();
    const tmdbIdParam = req.query.tmdb_id as string | undefined;
    if (tmdbIdParam) {
      const tmdbId = parseInt(tmdbIdParam, 10);
      if (isNaN(tmdbId)) {
        return res.status(400).json({ error: "tmdb_id inválido" });
      }
      const blocked = _blocksByTmdb.get(tmdbId) || new Set<string>();
      return res.json({
        success: true,
        tmdbId,
        blockedServerKeys: Array.from(blocked),
      });
    }
    // Sem tmdb_id → lista completa é do painel: exige admin (a rota
    // pública ?tmdb_id= continua só com as serverKeys daquele título).
    if (!(await isAdminToken(req))) {
      return res.status(401).json({ error: "Não autorizado" });
    }
    return res.json({
      success: true,
      blocks: _blocks.map(publicBlock),
    });
  } catch (err: any) {
    console.error("[server-blocks] GET error:", err);
    return res.status(500).json({ error: "Erro interno" });
  }
});

/**
 * POST /api/admin/server-blocks
 * Body: { tmdbId, serverKey, contentType, title, reason }
 * Header: Authorization: Bearer <ID token> (ou x-admin-token com o mesmo JWT)
 */
router.post("/api/admin/server-blocks", async (req: Request, res: Response) => {
  try {
    if (!(await isAdminToken(req))) {
      return res.status(401).json({ error: "Não autorizado" });
    }

    const { tmdbId, serverKey, contentType, title, reason } = req.body || {};
    if (typeof tmdbId !== "number" || isNaN(tmdbId)) {
      return res.status(400).json({ error: "tmdbId deve ser número" });
    }
    if (typeof serverKey !== "string" || !VALID_SERVER_KEYS.has(serverKey)) {
      return res.status(400).json({
        error: `serverKey inválido. Válidos: ${Array.from(VALID_SERVER_KEYS).join(", ")}`,
      });
    }
    if (contentType && !["movie", "series"].includes(contentType)) {
      return res.status(400).json({ error: "contentType deve ser 'movie' ou 'series'" });
    }

    ensureLoaded(true);

    const id = `${tmdbId}_${serverKey}`;
    const newBlock: ServerBlock = {
      id,
      tmdbId,
      serverKey,
      contentType: contentType || "movie",
      title: String(title || "").slice(0, 200),
      reason: String(reason || "").slice(0, 500),
      blockedAt: new Date().toISOString(),
      blockedBy: sanitizeBlockedBy((req as any).adminUser?.email || "admin"),
    };

    // Remove block anterior com mesmo id (upsert)
    _blocks = _blocks.filter(b => b.id !== id);
    _blocks.push(newBlock);

    // Atualiza índice em memória
    if (!_blocksByTmdb.has(tmdbId)) {
      _blocksByTmdb.set(tmdbId, new Set());
    }
    _blocksByTmdb.get(tmdbId)!.add(serverKey);

    persistBlocks();

    return res.json({
      success: true,
      block: publicBlock(newBlock),
      totalBlocks: _blocks.length,
    });
  } catch (err: any) {
    console.error("[server-blocks] POST error:", err);
    return res.status(500).json({ error: "Erro interno" });
  }
});

/**
 * DELETE /api/admin/server-blocks/:id
 * Header: x-admin-token
 */
router.delete("/api/admin/server-blocks/:id", async (req: Request, res: Response) => {
  try {
    if (!(await isAdminToken(req))) {
      return res.status(401).json({ error: "Não autorizado" });
    }
    const id = req.params.id;
    if (!id) {
      return res.status(400).json({ error: "id obrigatório" });
    }

    ensureLoaded(true);

    const before = _blocks.length;
    const removed = _blocks.find(b => b.id === id);
    _blocks = _blocks.filter(b => b.id !== id);

    if (_blocks.length === before) {
      return res.status(404).json({ error: "Block não encontrado" });
    }

    rebuildBlocksIndex();

    persistBlocks();

    return res.json({
      success: true,
      removed: removed ? publicBlock(removed) : removed,
      totalBlocks: _blocks.length,
    });
  } catch (err: any) {
    console.error("[server-blocks] DELETE error:", err);
    return res.status(500).json({ error: "Erro interno" });
  }
});

/**
 * PATCH /api/admin/server-blocks/:id
 * Atualiza o motivo de um bloqueio existente
 * Body: { reason: string }
 * Header: x-admin-token
 */
router.patch("/api/admin/server-blocks/:id", async (req: Request, res: Response) => {
  try {
    if (!(await isAdminToken(req))) {
      return res.status(401).json({ error: "Não autorizado" });
    }
    const id = req.params.id;
    if (!id) {
      return res.status(400).json({ error: "id obrigatório" });
    }

    const { reason } = req.body || {};
    ensureLoaded(true);

    const block = _blocks.find(b => b.id === id);
    if (!block) {
      return res.status(404).json({ error: "Block não encontrado" });
    }

    block.reason = typeof reason === "string" ? reason.trim() : "";
    persistBlocks();

    return res.json({
      success: true,
      block: publicBlock(block),
    });
  } catch (err: any) {
    console.error("[server-blocks] PATCH error:", err);
    return res.status(500).json({ error: "Erro interno" });
  }
});

export default router;
