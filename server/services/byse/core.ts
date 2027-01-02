import { solveBysePowAsync } from "./pow";
import { HLS_PLAYER_ASSET_URL } from "../../utils/playerAssets";

import { buildSilentPlayerErrorPage } from "../playerErrorPage";
import { SCRUB_CAPTURE_SCRIPT } from "../scrubCaptureScript";
import { buildPlayerAudioNormalizerScript } from "../../utils/playerAudioBoost";
import { ABR_ESTIMATE_EXPRESSION } from "../../utils/playerAbr";
import { readTextWithCap } from "../../utils/httpSecurity";
import { hlsManifestDurationSeconds, hlsVariantUrl, isPlaceholderDuration } from "../placeholderMedia";



/**



 * BYSE Resolver — Porta fiel da PoC validada (23/10/2026).



 *



 * Fluxo server-side (sem iframe, sem frame-busting, sem ads):



 *   1. GET  bysebuho.com/api/videos/{fileId}/embed/details  → embed_frame_url (n1mwq.org)



 *   2. POST n1mwq.org/api/videos/access/challenge            → challenge_id + nonce



 *   3. POST n1mwq.org/api/videos/access/attest               → token + device_id



 *      (ECDSA P-256 sobre o nonce UTF-8, assinatura DER em base64url; upstream também aceita r||s raw)



 *   4. POST n1mwq.org/api/videos/{code}/embed/captcha        → pow_nonce + difficulty (16)



 *   5. PoW: hash custom (porta fiel de pow-DEJGtdh2.js)



 *   6. POST .../embed/captcha/verify                          → clearance (X-Captcha-Token)



 *   7. POST .../embed/playback (X-Embed-Parent: bysebuho.com/e/{code}) → AES-256-GCM



 *   8. key = b64u(key_parts[n-1]) + b64u(key_parts[31-n-1]) (version n, tabela n..20)



 *      → decriptografa JSON com sources[0].url = m3u8 1080p na CDN r66nv9ed.com



 *



 * Cache de 20min (token m3u8 dura ~3h). Dedup de requisições concorrentes.



 */



import crypto from "node:crypto";



import fs from "node:fs";



import path from "node:path";







const BYSE_UA =



  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";







// ─────────────────────────────────────────────────────────────────────────────



// PoW — porta fiel e VALIDADA do pow-DEJGtdh2.js



// ─────────────────────────────────────────────────────────────────────────────



const POW_BE = 512, POW_LT = POW_BE - 1, POW_DR = 2, POW_LR = 2654435761, POW_HR = 2246822519;



const powRotl = (t: number, e: number) => ((t << e) | (t >>> (32 - e))) >>> 0;



const powMul = (t: number, e: number) => Math.imul(t, e) >>> 0;







function powMix(t: Uint32Array) {



  t[0] = (t[0] + t[1]) >>> 0; t[3] = powRotl(t[3] ^ t[0], 16);



  t[2] = (t[2] + t[3]) >>> 0; t[1] = powRotl(t[1] ^ t[2], 12);



  t[0] = (t[0] + t[1]) >>> 0; t[3] = powRotl(t[3] ^ t[0], 8);



  t[2] = (t[2] + t[3]) >>> 0; t[1] = powRotl(t[1] ^ t[2], 7);



}







function powHash(t: Uint8Array): Uint32Array {



  const e = new Uint32Array([1779033703, 3144134277, 1013904242, 2773480762]);



  for (let i = 0; i < t.length; i++) { e[0] = (e[0] + t[i]) >>> 0; e[0] = powRotl(e[0], 7); powMix(e); }



  for (let i = 0; i < 8; i++) powMix(e);



  const r = new Uint32Array(POW_BE);



  for (let i = 0; i < POW_BE; i++) { powMix(e); r[i] = (e[0] ^ e[2]) >>> 0; }



  for (let i = 0; i < POW_DR; i++) {



    for (let s = 0; s < POW_BE; s++) {



      const a = r[s] & POW_LT;



      let c = (r[s] + r[a]) >>> 0;



      c = powRotl(c, 13);



      c = (c ^ powMul(r[(s + 1) & POW_LT], POW_LR)) >>> 0;



      r[s] = c; e[0] = (e[0] ^ c) >>> 0; powMix(e);



    }



  }



  const n = new Uint32Array(8), o = POW_BE / 8;



  for (let i = 0; i < 8; i++) {



    powMix(e);



    let s = e[0];



    const a = i * o;



    for (let c = 0; c < o; c++) {



      const d = r[a + c];



      s = (s + d) >>> 0; s = powRotl(s, 5); s = (s ^ powMul(d, POW_HR)) >>> 0;



    }



    n[i] = (s ^ e[2]) >>> 0;



  }



  return n;



}







function powLeadingZeros(t: Uint32Array): number {



  let e = 0;



  for (let r = 0; r < t.length; r++) {



    const n = t[r];



    if (n === 0) { e += 32; continue; }



    return e + Math.clz32(n);



  }



  return e;



}







function powStrBytes(t: string): Uint8Array {



  const e = new Uint8Array(t.length);



  for (let r = 0; r < t.length; r++) e[r] = t.charCodeAt(r) & 255;



  return e;



}







function solveBysePow(nonce: string, difficulty: number, timeoutMs = 10000): string | null {



  if (difficulty <= 0) return "0";



  const prefix = nonce + ":";



  const start = Date.now();



  let s = 0;



  for (;;) {



    for (let c = 0; c < 1024; c++) {



      if (powLeadingZeros(powHash(powStrBytes(prefix + s))) >= difficulty) return String(s);



      s++;



    }



    if (Date.now() - start > timeoutMs) return null;



  }



}







// ─────────────────────────────────────────────────────────────────────────────



// SESSÃO BYSE (identidade persistente por processo — como o browser faz)



// ─────────────────────────────────────────────────────────────────────────────



const b64u = (buf: Buffer | string) => Buffer.from(buf as string).toString("base64url");







function rndId(len = 22): string {



  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";



  let s = "";



  for (let i = 0; i < len; i++) s += abc[crypto.randomInt(abc.length)];



  return s;



}







interface ByseSession {



  viewerId: string;



  privateKey: crypto.KeyObject;



  publicJwk: { kty: string; crv: string; x: string; y: string };



  attest: { origin: string; token: string; deviceId: string; confidence: number; expiresAt: number } | null;



}



let _session: ByseSession | null = null;







function getByseSession(): ByseSession {



  if (_session) return _session;



  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });



  const jwk = publicKey.export({ format: "jwk" }) as { kty: string; crv: string; x: string; y: string };



  _session = {



    viewerId: rndId(22),



    privateKey,



    publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },



    attest: null,



  };



  return _session;



}







let stableFingerprint: ReturnType<typeof createClientFingerprint> | undefined;



function buildClientFingerprint() { return stableFingerprint ||= createClientFingerprint(); }



function createClientFingerprint() {



  return {



    user_agent: BYSE_UA,



    architecture: "x86", bitness: "64", platform: "Win32", platform_version: "10.0", model: "",



    ua_full_version: "131.0.0.0",



    brand_full_versions: [



      { brand: "Google Chrome", version: "131.0.0.0" },



      { brand: "Chromium", version: "131.0.0.0" },



      { brand: "Not A(Brand", version: "24.0.0.0" },



    ],



    pixel_ratio: 1, screen_width: 1920, screen_height: 1080, color_depth: 24,



    languages: ["pt-BR", "pt", "en"], timezone: "America/Sao_Paulo",



    hardware_concurrency: 8, device_memory: 8, touch_points: 0,



    webgl_vendor: "Google Inc. (NVIDIA)",



    webgl_renderer: "ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0)",



    canvas_hash: b64u(crypto.randomBytes(24)),



    audio_hash: b64u(crypto.randomBytes(24)),



    webgl_params_hash: b64u(crypto.randomBytes(24)),



    fonts_hash: b64u(crypto.randomBytes(24)),



    codecs_hash: b64u(crypto.randomBytes(24)),



    media_devices: b64u(crypto.randomBytes(10)),



    pointer_type: "fine,hover",



    extra: {



      vendor: "Google Inc.",



      appVersion: "5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",



    },



  };



}







async function byseJsonFetch(url: string, opts: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number } = {}) {



  const res = await fetch(url, {



    method: opts.method || "GET",



    redirect: "manual",



    body: opts.body,



    headers: {



      "User-Agent": BYSE_UA,



      Accept: "*/*",



      "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
      "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",



      ...(opts.body ? { "Content-Type": "application/json" } : {}),



      ...(opts.headers || {}),



    },



    signal: AbortSignal.timeout(Math.max(1, Math.min(15000, opts.timeoutMs ?? 15000))),



  });



  if (!res.ok) { let loc = ''; try { const u = new URL(url); loc = ` (${u.hostname}${u.pathname})`; } catch {} throw new Error('BYSE upstream HTTP ' + res.status + loc); }



  const cappedBody = await readTextWithCap(res, 4 * 1024 * 1024);

  if (cappedBody.exceeded) throw new Error("BYSE upstream body too large");

  const text = cappedBody.text;



  let json: unknown = null;



  try { json = JSON.parse(text); } catch { /* resposta não-JSON */ }



  return { status: res.status, json, text };



}







const attestPending = new Map<string, ReturnType<typeof createByseAttest>>();
async function getByseAttest(N1: string, embedUrl: string, timeoutMs?: number) {
  let pending = attestPending.get(N1);
  if (!pending) {
    pending = createByseAttest(N1, embedUrl, timeoutMs).finally(() => { attestPending.delete(N1); });
    attestPending.set(N1, pending);
  }
  return await pending;
}
async function createByseAttest(N1: string, embedUrl: string, timeoutMs?: number) {
  const sess = getByseSession();
  if (sess.attest && sess.attest.origin === N1 && sess.attest.expiresAt > Date.now()) {



    return { token: sess.attest.token, deviceId: sess.attest.deviceId, confidence: sess.attest.confidence };



  }



  const base = { Origin: N1, Referer: embedUrl, Cookie: `byse_viewer_id=${sess.viewerId}` };



  const ch = await byseJsonFetch(`${N1}/api/videos/access/challenge`, { method: "POST", body: "{}", headers: base, timeoutMs });



  if (!ch.json || typeof ch.json !== "object" || !("nonce" in ch.json) || !("challenge_id" in ch.json)) {



    throw new Error(`challenge falhou (${ch.status}): [upstream]`);



  }



  const cj = ch.json as { nonce: string; challenge_id: string };



  const signature = b64u(crypto.sign("sha256", Buffer.from(cj.nonce, "utf8"), sess.privateKey));



  const att = await byseJsonFetch(`${N1}/api/videos/access/attest`, {



    method: "POST",



    body: JSON.stringify({



      viewer_id: "", device_id: "",



      challenge_id: cj.challenge_id,



      nonce: cj.nonce,



      signature,



      public_key: { crv: "P-256", ext: true, key_ops: ["verify"], kty: "EC", x: sess.publicJwk.x, y: sess.publicJwk.y },



      client: buildClientFingerprint(),



      storage: {},



      attributes: { entropy: "high" },



    }),



    headers: base, timeoutMs,
  });



  if (!att.json || typeof att.json !== "object" || !("token" in att.json) || !("device_id" in att.json)) {



    throw new Error(`attest falhou (${att.status}): [upstream]`);



  }



  const aj = att.json as { token: string; device_id: string; confidence?: number };



  const confidence = Number(aj.confidence ?? 0.55);



  sess.attest = { origin: N1, token: aj.token, deviceId: aj.device_id, confidence, expiresAt: Date.now() + 8 * 60 * 1000 };



  return { token: aj.token, deviceId: aj.device_id, confidence };



}







// ─────────────────────────────────────────────────────────────────────────────



// DECRYPT — chave AES via tabela de versões (version n → partes [n, 31-n])



// ─────────────────────────────────────────────────────────────────────────────



function b64uToBuf(s: string): Buffer { return Buffer.from(s, "base64url"); }







function deriveByseKey(playback: any): Buffer | null {



  const parts: string[] = Array.isArray(playback?.key_parts) ? playback.key_parts : [];



  if (parts.length === 0) return null;



  const n = Number(String(playback?.version ?? "").trim());



  let sel: string[];



  if (Number.isInteger(n) && n >= 1 && n <= 20 && n <= parts.length && 31 - n >= 1 && 31 - n <= parts.length) {



    sel = [parts[n - 1], parts[31 - n - 1]];



  } else {



    return null;



  }



  const bufs = sel.filter((p) => typeof p === "string" && p.length > 0).map(b64uToBuf);



  if (bufs.length === 0) return null;



  return Buffer.concat(bufs);



}







function decryptBysePlayback(playback: any): any | null {



  try {



    const key = deriveByseKey(playback);



    const iv = b64uToBuf(String(playback.iv));



    const payload = b64uToBuf(String(playback.payload));



    if (!key || key.length !== 32 || iv.length !== 12 || payload.length <= 16) return null;



    const ct = payload.subarray(0, payload.length - 16);



    const tag = payload.subarray(payload.length - 16);



    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });



    decipher.setAuthTag(tag);



    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);



    return JSON.parse(plain.toString("utf8"));



  } catch {



    return null;



  }



}







// ─────────────────────────────────────────────────────────────────────────────



// RESOLVEDOR PRINCIPAL (com cache + dedup)



// ─────────────────────────────────────────────────────────────────────────────



export interface ByseResolved {



  fileId: string;



  m3u8: string;



  resolvedAt: number;



  expiresAt: number;



}







const byseResolveCache = new Map<string, ByseResolved>();



const byseResolveInflight = new Map<string, { promise: Promise<ByseResolved>; refresh: boolean }>();
// Cache negativo curto (<=60s) so pra falha transitoria (429/5xx):
// sem ele, cada play repete a cadeia inteira (challenge+PoW+captcha)
// contra um upstream em rate-limit/indisponibilidade.
const byseNegativeCache = new Map<string, { message: string; expiresAt: number }>();

/** Status que provam token/arquivo morto: invalidar cache, nunca reusar. */
export function isByseTokenInvalidStatus(status: number | undefined | null): boolean {
  return status === 401 || status === 403 || status === 404 || status === 410;
}

/** Transitório (429/5xx/rede) NÃO vira cache negativo: a próxima
 *  abertura re-resolve de verdade em vez de repetir o soluço por 30s.
 *  Definitivo (401/403/404/410) é tombstone, não negativo. */
export function byseNegativeCacheTtlMs(_status?: number | undefined | null, _requestedMs = 30000): number {
  return 0;
}

/** Status HTTP embutido nas mensagens de erro do resolvedor, se houver. */
export function byseFailureStatus(err: unknown): number | null {
  const message = err instanceof Error ? err.message : String(err || "");
  const match = message.match(/\((\d{3})\)/) || message.match(/HTTP (\d{3})\b/);
  return match ? Number(match[1]) : null;
}


const BYSE_CACHE_TTL = Math.floor(2.5 * 60 * 60 * 1000); // 2h30min (tokens CDN duram ~3h)
export const BYSE_RENEW_BEFORE_MS = 15 * 60 * 1000; // renovar 15min antes de expirar

/**
 * Cluster PM2: só a instância primária roda trabalho de background BYSE
 * (renovação/prewarm), mesmo padrão do adminSentinel. Fora do PM2
 * (NODE_APP_INSTANCE ausente) o processo único é a primária. A secundária
 * recebe os tokens pelo cache compartilhado em disco.
 */
export function isBysePrimaryInstance(env: Record<string, string | undefined> = process.env): boolean {
  const instance = env.NODE_APP_INSTANCE;
  return instance === undefined || instance === "0";
}

const BYSE_SHARED_CACHE_FILE = path.join(process.cwd(), "data", "byse-resolve-cache.json");


let sharedCacheMtimeMs = 0;
let sharedCacheSize = -1;
// Tombstones de invalidação (fileId -> instante): sem eles o outro
// worker re-publicava token morto no próximo persist e a invalidação
// ressuscitava. Persistidos como chaves "__del__:<fileId>" no mesmo
// arquivo (formato legado de entradas continua legível). TTL cobre a
// vida do token (2h30) com folga.
const BYSE_TOMBSTONE_TTL_MS = 3 * 60 * 60 * 1000;
const byseTombstones = new Map<string, number>();
function noteByseTombstone(fileId: string, at = Date.now()) {
  // Teto rigido: refresh/invalidacao enumeravel nao pode fazer
  // tombstones (memoria + arquivo compartilhado) crescerem sem limite.
  if (byseTombstones.has(fileId)) byseTombstones.delete(fileId);
  while (byseTombstones.size >= 5000) {
    byseTombstones.delete(byseTombstones.keys().next().value!);
  }
  byseTombstones.set(fileId, at);
  byseResolveCache.delete(fileId);
}







const isTestEnv = (process.env.NODE_ENV === "test" || process.argv.some(a => a.includes("test"))) && !process.env.TEST_SHARED_CACHE;



function syncFromSharedByseCache(force = false): void {

  if (isTestEnv) return;

  try {



    if (!fs.existsSync(BYSE_SHARED_CACHE_FILE)) return;



    const stat = fs.statSync(BYSE_SHARED_CACHE_FILE);



    if (!force && stat.mtimeMs === sharedCacheMtimeMs && stat.size === sharedCacheSize) return; // !==: mtime menor (restore/skew) mesmo tamanho é versão nova



    // mtime/size só assentam depois do parse (arquivo parcial de outro
    // worker não pode marcar a versão como vista e nunca ser relida).
    const raw = JSON.parse(fs.readFileSync(BYSE_SHARED_CACHE_FILE, "utf8"));
    sharedCacheMtimeMs = stat.mtimeMs;
    sharedCacheSize = stat.size;



    const now = Date.now();



    if (raw && typeof raw === "object") {
      // Tombstones primeiro: invalidação de outro worker apaga a cópia
      // local (se não for mais nova que a invalidação).
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (!k.startsWith("__del__:")) continue;
        const at = typeof v === "number" ? v : 0;
        if (!at || now - at >= BYSE_TOMBSTONE_TTL_MS) continue;
        const fileId = k.slice("__del__:".length);
        const local = byseResolveCache.get(fileId);
        if ((byseTombstones.get(fileId) || 0) < at) {
          // Import respeita o teto de tombstones sem apagar token
          // local mais novo que a invalidação (noteByseTombstone
          // apagaria incondicional).
          if (byseTombstones.has(fileId)) byseTombstones.delete(fileId);
          while (byseTombstones.size >= 5000) {
            byseTombstones.delete(byseTombstones.keys().next().value!);
          }
          byseTombstones.set(fileId, at);
        }
        if (local && (local.resolvedAt || 0) <= at) byseResolveCache.delete(fileId);
      }
      for (const [k, v] of Object.entries(raw as Record<string, ByseResolved>)) {
        if (k.startsWith("__del__:")) continue;
        if (v && typeof v.m3u8 === "string" && typeof v.expiresAt === "number" && v.expiresAt > now
          && (allowedByseMediaUrl(v.m3u8) || isSafeByseMediaCandidate(v.m3u8))) {
          // Token gravado pelo outro worker ja provou o edge la: lembra
          // o host sem descartar o token quente nem refazer PoW.
          try { rememberProvenByseMediaHost(new URL(v.m3u8).hostname); } catch {}
          const tombstoneAt = byseTombstones.get(k) || 0;
          if (tombstoneAt && (v.resolvedAt || 0) <= tombstoneAt) continue;
          const existing = byseResolveCache.get(k);
          // Merge por entrada (resolução mais nova vence), nunca o
          // arquivo inteiro sobrescrevendo o outro worker.
          // Empate de resolvedAt (dois workers no mesmo ms): vence o
          // expiresAt maior — senão o token já renovado era ignorado
          // e a varredura duplicava o PoW (flake do CI no mesmo ms).
          if (!existing || (existing.resolvedAt || 0) < (v.resolvedAt || 0)
            || ((existing.resolvedAt || 0) === (v.resolvedAt || 0) && (existing.expiresAt || 0) < v.expiresAt)) {
            byseResolveCache.set(k, v);
          }
        }
      }
    }

  } catch {



    /* ignora falha transitória de leitura concorrente */



  }



}







/**
 * Sync forçado do cache compartilhado (boot e antes de renovar/prewarm):
 * relê o arquivo mesmo se o mtime não avançou (escritas no mesmo ms entre
 * processos do cluster), para não duplicar PoW de token já renovado.
 */
export function syncByseSharedCache(): void {
  syncFromSharedByseCache(true);
}

function persistSharedByseCache(): void {
  if (isTestEnv) return;
  try {
    // Merge antes de escrever: enxerga entradas/tombstones do outro
    // worker em vez de apagá-los com a foto local.
    syncFromSharedByseCache(true);
    const now = Date.now();
    const serializable: Record<string, ByseResolved | number> = {};
    for (const [k, v] of byseResolveCache.entries()) {
      if (v.expiresAt <= now) continue;
      const tombstoneAt = byseTombstones.get(k) || 0;
      if (tombstoneAt && (v.resolvedAt || 0) <= tombstoneAt) continue;
      serializable[k] = v;
    }
    for (const [fileId, at] of byseTombstones) {
      if (now - at >= BYSE_TOMBSTONE_TTL_MS) { byseTombstones.delete(fileId); continue; }
      const live = serializable[fileId] as ByseResolved | undefined;
      if (!live || (live.resolvedAt || 0) <= at) serializable["__del__:" + fileId] = at;
    }

    fs.mkdirSync(path.dirname(BYSE_SHARED_CACHE_FILE), { recursive: true });

    const tmpFile = `${BYSE_SHARED_CACHE_FILE}.${process.pid}.tmp`;

    fs.writeFileSync(tmpFile, JSON.stringify(serializable));

    fs.renameSync(tmpFile, BYSE_SHARED_CACHE_FILE);

    const persistedStat = fs.statSync(BYSE_SHARED_CACHE_FILE);
    sharedCacheMtimeMs = persistedStat.mtimeMs;
    sharedCacheSize = persistedStat.size;

  } catch {

    /* ignora erro de IO */

  }

}

/**
 * Renova tokens BYSE em background para entradas que expiram em
 * < BYSE_RENEW_BEFORE_MS (15min). Não bloqueia — dispara resoluções
 * assíncronas e ignora erros; falha mantém o token ainda válido em cache.
 * Cluster: só a instância primária renova, e o sync forçado antes da
 * varredura faz ela enxergar (e não duplicar) o que a secundária resolveu.
 * Retorna quantas renovações foram disparadas.
 */
const BYSE_MAX_BACKGROUND_RENEWALS = 3;
let byseBackgroundRenewalsInFlight = 0;
export function renewExpiringByseTokens(): number {
  if (isTestEnv) return 0;
  if (!isBysePrimaryInstance()) return 0;
  syncFromSharedByseCache(true);
  const now = Date.now();
  const threshold = now + BYSE_RENEW_BEFORE_MS;
  let started = 0;
  // Teto de concorrência: varredura com dezenas de tokens vencendo não
  // dispara dezenas de PoW de uma vez (CPU + rate-limit do provedor).
  // Quem não couber entra na próxima varredura (janela de 15min).
  const sorted = [...byseResolveCache.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
  for (const [fileId, cached] of sorted) {
    if (byseBackgroundRenewalsInFlight >= BYSE_MAX_BACKGROUND_RENEWALS) break;
    // Recheca o expiresAt já sincronizado: token renovado pelo outro
    // processo sai da janela e não gera PoW duplicado.
    if (cached.expiresAt <= threshold && cached.expiresAt > now && !byseResolveInflight.has(fileId)) {
      // Dispara renovacao assincrona sem aguardar, registrada no inflight:
      // um refresh explicito durante ela encadeia resolucao nova em vez de
      // receber o job de background, e nao nascem dois PoW pro mesmo arquivo.
      started++;
      byseBackgroundRenewalsInFlight++;
      void startByseResolution(fileId, false, true)
        .catch(() => { /* ignora falha silenciosa */ })
        .finally(() => { byseBackgroundRenewalsInFlight--; });
    }
  }
  return started;
}

/**
 * Pré-aquece múltiplos fileIds BYSE em paralelo (limitado a 3 concorrentes).
 * Pula quem já tem cache válido por mais de 30min (incluindo o que o outro
 * processo do cluster aqueceu — sync forçado antes da varredura).
 */
export async function prewarmByseStreams(fileIds: string[]): Promise<void> {
  if (isTestEnv || !fileIds.length) return;
  syncFromSharedByseCache(true);
  const unique = [...new Set(fileIds.filter(Boolean))];
  const queue = [...unique];
  const running = new Set<Promise<void>>();
  const MAX_CONCURRENT = 3;

  const runOne = async (id: string) => {
    try {
      const cached = byseResolveCache.get(id);
      const now = Date.now();
      // Só pré-aquece se não tem cache válido ou expira em < 30min
      if (!cached || cached.expiresAt <= now + 30 * 60 * 1000) {
        await resolveByseStream(id);
      }
    } catch {
      /* ignora falha individual */
    }
  };

  while (queue.length || running.size) {
    while (queue.length && running.size < MAX_CONCURRENT) {
      const id = queue.shift()!;
      const p = runOne(id).finally(() => running.delete(p));
      running.add(p);
    }
    if (running.size) await Promise.race(running);
  }
}



// ─────────────────────────────────────────────────────────────────────────────
// RETRY ÚNICO TRANSITÓRIO DA CADEIA FRIA
// Uma única segunda tentativa por resolução, só em falha transitória
// (429/5xx/timeout de rede — nunca 401/403/404), com backoff curto e
// orçamento total abaixo do deadline de 45s da rota (byseRoutes): cada
// chamada tem timeout min(15s, restante) e o PoW mantém teto de 10s
// reservando tempo pras etapas pós-PoW. Retry pós-PoW (verify/playback/
// validação HLS) reusa pow_token+solução e clearance já obtidos — PoW
// nunca é refeito; se o PoW estourou o teto, não há retry dele.
// ─────────────────────────────────────────────────────────────────────────────
export const BYSE_RESOLVE_BUDGET_MS = 35000;
const BYSE_STAGE_TIMEOUT_MS = 15000;
const BYSE_POW_TIMEOUT_MS = 10000;

export interface ByseRetryContext {
  deadlineAt: number;
  retryUsed: boolean;
}

/** Backoff curto antes do retry único (300–500ms). */
export function byseRetryBackoffMs(): number {
  return 300 + Math.floor(Math.random() * 200);
}

/** Falha transitória que merece o retry único: 429/5xx ou rede/timeout. */
export function isByseTransientFailure(err: unknown): boolean {
  const status = byseFailureStatus(err);
  if (status !== null) return status === 429 || (status >= 500 && status <= 599);
  const e = err as { name?: unknown; code?: unknown; cause?: { code?: unknown }; message?: unknown } | null;
  const name = String(e?.name || "");
  if (name === "TimeoutError" || name === "AbortError") return true;
  const code = String(e?.cause?.code || e?.code || "");
  if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_)/.test(code)) return true;
  // undici: TypeError "fetch failed" (cause nem sempre exposto)
  return err instanceof TypeError && /fetch failed|network/i.test(String(e?.message || ""));
}

function byseStageTimeoutMs(ctx: ByseRetryContext, cap = BYSE_STAGE_TIMEOUT_MS): number {
  return Math.max(1, Math.min(cap, ctx.deadlineAt - Date.now()));
}

/**
 * Executa uma etapa da cadeia fria com o retry único compartilhado da
 * resolução: a primeira falha transitória (com orçamento sobrando) ganha
 * uma segunda tentativa após backoff curto; qualquer outra falha sobe.
 */
export async function runByseStageWithSingleTransientRetry<T>(
  ctx: ByseRetryContext,
  stage: () => Promise<T>,
): Promise<T> {
  try {
    return await stage();
  } catch (err) {
    if (ctx.retryUsed || !isByseTransientFailure(err)) throw err;
    const delay = byseRetryBackoffMs();
    // Sem tempo pra tentativa + etapas seguintes mínimas, não retenta:
    // estourar o deadline da rota é pior que falhar rápido pro fallback.
    if (Date.now() + delay + 1500 >= ctx.deadlineAt) throw err;
    ctx.retryUsed = true;
    await new Promise((resolve) => setTimeout(resolve, delay));
    return stage();
  }
}

async function resolveByseStreamUncached(fileId: string): Promise<ByseResolved> {
  const ctx: ByseRetryContext = { deadlineAt: Date.now() + BYSE_RESOLVE_BUDGET_MS, retryUsed: false };

  const det = await runByseStageWithSingleTransientRetry(ctx, async () => {
    const r = await byseJsonFetch(
      `https://bysebuho.com/api/videos/${encodeURIComponent(fileId)}/embed/details`,
      { headers: { Origin: "https://bysebuho.com", Referer: `https://bysebuho.com/e/${encodeURIComponent(fileId)}` }, timeoutMs: byseStageTimeoutMs(ctx) },
    );
    if (!r.json || typeof r.json !== "object" || !("embed_frame_url" in r.json)) {
      throw new Error(`embed/details falhou (${r.status}): [upstream]`);
    }
    return r;
  });

  const embedFrameUrl = String((det.json as any).embed_frame_url);
  if (!embedFrameUrl || !/^https:\/\//.test(embedFrameUrl)) {
    throw new Error("embed_frame_url inválido");
  }

  const embedUrl = new URL(embedFrameUrl);
  if (!isAllowedByseEmbedUrl(embedUrl)) {
    if (!isTestEnv) console.warn("[byse] Origem embed_frame_url rejeitada:", embedUrl.hostname);
    throw new Error('Origem BYSE inválida');
  }
  rememberByseEmbedHost(embedUrl.hostname);
  // Host rotativo morto (2026-12-26: ahetxy.org 403 no challenge pra
  // qualquer IP, enquanto n1mwq.org/reserva respondem 200): o
  // embed_frame_url nao e destino unico. Challenge/attest recusado num
  // host cai pros hosts conhecidos e o breaker passa a ser consultado
  // de verdade — antes ele existia mas ninguem lia, e cada probe/play
  // martelava o host morto (17 mil 403 no log).
  let N1 = embedUrl.origin;
  let activeEmbedUrl = embedUrl;
  let attestResult: { token: string; deviceId: string; confidence: number } | null = null;
  let lastAttestError: unknown = null;
  for (const origin of byseCandidateOrigins(embedUrl.hostname)) {
    if (isByseHostBlocked(origin)) continue;
    // Headers: ao cair pro host reserva, o Referer mantem o caminho/query
    // REAIS do embed_frame_url (ex.: /4hs1e/<code>), trocando so a origem.
    // Fabricar /e/<fileId> quebrava captcha/playback no host reserva:
    // challenge/attest genericos passavam, mas as etapas do arquivo
    // validam o Referer contra o embed emitido (2026-12-26).
    const referer = origin === embedUrl.origin ? embedUrl.href : `${origin}${embedUrl.pathname}${embedUrl.search}`;
    try {
      attestResult = await runByseStageWithSingleTransientRetry(ctx, () =>
        getByseAttest(origin, referer, byseStageTimeoutMs(ctx)),
      );
      N1 = origin;
      activeEmbedUrl = new URL(referer);
      break;
    } catch (err) {
      lastAttestError = err;
      if (!isByseHostLevelFailure(err)) throw err;
      recordByseHostFailure(origin);
    }
  }
  if (!attestResult) {
    throw lastAttestError instanceof Error ? lastAttestError : new Error('BYSE hosts em pausa (503)');
  }

  try {
    const { token, deviceId, confidence } = attestResult;

    const sess = getByseSession();
    const fingerprint = { token, viewer_id: sess.viewerId, device_id: deviceId, confidence };
    const cookie = `byse_viewer_id=${sess.viewerId}; byse_device_id=${deviceId}`;

    const cap = await runByseStageWithSingleTransientRetry(ctx, async () => {
      const r = await byseJsonFetch(`${N1}/api/videos/${encodeURIComponent(fileId)}/embed/captcha`, {
        method: "POST",
        body: JSON.stringify({ fingerprint }),
        headers: { Origin: N1, Referer: activeEmbedUrl.href, Cookie: cookie },
        timeoutMs: byseStageTimeoutMs(ctx),
      });
      if (!r.json || typeof r.json !== "object" || !("pow_nonce" in r.json) || typeof (r.json as any).pow_difficulty !== "number") {
        throw new Error(`captcha falhou (${r.status}): [upstream]`);
      }
      return r;
    });

    const cj = cap.json as { pow_nonce: string; pow_difficulty: number; pow_token: string };

    // PoW: teto de 10s, sem retry — se não convergiu, refeito só queimaria
    // CPU e o orçamento. Reserva ~3s pras etapas pós-PoW.
    const powBudgetMs = Math.min(BYSE_POW_TIMEOUT_MS, ctx.deadlineAt - Date.now() - 3000);
    const solution = powBudgetMs >= 1000 ? await solveBysePowAsync(cj.pow_nonce, cj.pow_difficulty, powBudgetMs) : null;
    if (solution === null) {
      throw new Error("PoW não convergiu em 10s");
    }

    // Verify/playback reusam solução e clearance: retry transitório aqui
    // não refaz PoW nem attest.
    const ver = await runByseStageWithSingleTransientRetry(ctx, async () => {
      const r = await byseJsonFetch(`${N1}/api/videos/${encodeURIComponent(fileId)}/embed/captcha/verify`, {
        method: "POST",
        body: JSON.stringify({ pow_token: cj.pow_token, solution, fingerprint }),
        headers: { Origin: N1, Referer: activeEmbedUrl.href, Cookie: cookie },
        timeoutMs: byseStageTimeoutMs(ctx),
      });
      if (!r.json || typeof r.json !== "object" || (r.json as any).status !== "ok" || !(r.json as any).token) {
        throw new Error(`captcha/verify falhou (${r.status}): [upstream]`);
      }
      return r;
    });

    const vj = ver.json as { token: string };

    const pb = await runByseStageWithSingleTransientRetry(ctx, async () => {
      const r = await byseJsonFetch(`${N1}/api/videos/${encodeURIComponent(fileId)}/embed/playback`, {
        method: "POST",
        body: JSON.stringify({ fingerprint }),
        headers: {
          Origin: N1,
          Referer: activeEmbedUrl.href,
          Cookie: cookie,
          "X-Captcha-Token": vj.token,
          "X-Embed-Parent": `https://bysebuho.com/e/${encodeURIComponent(fileId)}`,
        },
        timeoutMs: byseStageTimeoutMs(ctx),
      });
      if (!r.json || typeof r.json !== "object" || !((r.json as any).playback)) {
        throw new Error(`playback falhou (${r.status}): [upstream]`);
      }
      return r;
    });

    const info = decryptBysePlayback((pb.json as any).playback);
    const sources = Array.isArray(info?.sources) ? info.sources : [];
    const quality = (source: any) => Number(String(source.h || source.height || source.quality || source.label || '').match(/\d+/)?.[0] || 0);
    sources.sort((a: any, b: any) => quality(b) - quality(a));

    const rejectedHosts: string[] = [];
    const validateSources = async (): Promise<{ m3u8: string; transient: boolean }> => {
      let transient = false;
      for (const source of sources) {
        let candidate = String(source?.url || '');
        if (!allowedByseMediaUrl(candidate) && !isSafeByseMediaCandidate(candidate)) {
          try { rejectedHosts.push(new URL(candidate).hostname); } catch {}
          continue;
        }
        try {
          const signal = AbortSignal.timeout(byseStageTimeoutMs(ctx, 5000));
          for (let hop = 0; hop < 4; hop++) {
            if (!allowedByseMediaUrl(candidate) && !isSafeByseMediaCandidate(candidate)) throw new Error('host');
            const response = await fetch(candidate, { signal, redirect: 'manual', headers: { 'User-Agent': BYSE_USER_AGENT } });
            if ([301,302,303,307,308].includes(response.status)) {
              const location = response.headers.get('location');
              await response.body?.cancel();
              if (!location) break;
              candidate = new URL(location, candidate).href;
              continue;
            }
            if (!response.ok) {
              if (response.status === 429 || response.status >= 500) transient = true;
              await response.body?.cancel();
              break;
            }
            const reader = response.body?.getReader();
            if (!reader) break;
            let text = '', size = 0;
            const decoder = new TextDecoder();
            try {
              while (size < 512 * 1024) {
                const part = await reader.read(); if (part.done) break;
                const chunk = part.value.subarray(0, 512 * 1024 - size); size += chunk.length;
                text += decoder.decode(chunk,{stream:true});
              }
            } finally { await reader.cancel().catch(()=>{}); }
            if (text.trimStart().startsWith('#EXTM3U')) {
              // Manifesto placeholder anti-cópia (~60s) também começa
              // com #EXTM3U: cachear ele como warm fazia candidates
              // anunciar warm=true e o cliente abrir direto na tela
              // morta sem sondar (log 2027-01-01, CDN do Byse fora).
              // Duração provada curta = cópia morta definitiva: tenta
              // a próxima fonte, nunca cacheia. Sem prova de duração
              // (master sem variante legível), fail-open como antes.
              let duration = hlsManifestDurationSeconds(text);
              if (duration === null) {
                const variant = hlsVariantUrl(text, candidate);
                if (variant && (allowedByseMediaUrl(variant) || isSafeByseMediaCandidate(variant))) {
                  try {
                    const variantResponse = await fetch(variant, { signal, redirect: 'manual', headers: { 'User-Agent': BYSE_USER_AGENT } });
                    if (variantResponse.ok && variantResponse.body) {
                      const variantText = await readTextWithCap(variantResponse, 512 * 1024)
                        .then((r) => r.text).catch(() => '');
                      duration = hlsManifestDurationSeconds(variantText);
                    } else await variantResponse.body?.cancel().catch(() => {});
                  } catch { /* sem prova: fail-open */ }
                }
              }
              if (isPlaceholderDuration(duration)) break;
              // Provado servindo manifesto: edge rotativo entra na
              // allowlist dinamica (proxy/rewrite/segmentos juntos).
              try { rememberProvenByseMediaHost(new URL(candidate).hostname); } catch {}
              return { m3u8: candidate, transient };
            }
            break;
          }
        } catch (err) {
          if (isByseTransientFailure(err)) transient = true;
        }
      }
      return { m3u8: '', transient };
    };

    let validation = await validateSources();
    if (!validation.m3u8 && validation.transient && !ctx.retryUsed) {
      const delay = byseRetryBackoffMs();
      if (Date.now() + delay + 1000 < ctx.deadlineAt) {
        ctx.retryUsed = true;
        await new Promise((resolve) => setTimeout(resolve, delay));
        validation = await validateSources();
      }
    }
    const m3u8 = validation.m3u8;
    if (!m3u8) {
      if (!isTestEnv && rejectedHosts.length) console.warn("[byse] Fontes HLS rejeitadas pela allowlist:", [...new Set(rejectedHosts)].join(", "));
      // Validação só falhou por transitório (429/5xx/rede): o erro carrega
      // o sinal pra seleção não tratar como ausência nem descer de áudio.
      const unavailable = new Error(
        validation.transient
          ? 'Nenhuma fonte HLS BYSE disponível (503)'
          : 'Nenhuma fonte HLS BYSE disponível',
      ) as Error & { transient?: boolean; status?: number; noSource?: boolean };
      // Sem fonte (allowlist/CDN/arquivo) nao e falha do host embed:
      // nao pausa o host bom no breaker.
      unavailable.noSource = true;
      if (validation.transient) { unavailable.transient = true; unavailable.status = 503; }
      throw unavailable;
    }

    recordByseHostSuccess(N1);
    return { fileId, m3u8: String(m3u8), resolvedAt: Date.now(), expiresAt: Date.now() + BYSE_CACHE_TTL };
  } catch (err) {
    // Só a falha final DE HOST conta pro circuit breaker: um 429/5xx que o
    // retry recuperou não pode bloquear o host por 15min, e erro sem
    // fonte (allowlist/CDN/arquivo) ou PoW local nao e falha do host.
    const noSource = !!(err as { noSource?: boolean } | null)?.noSource;
    const powLocal = /pow|proof.of.work/i.test(err instanceof Error ? err.message : String(err || ""));
    if (!noSource && !powLocal) recordByseHostFailure(N1);
    throw err;
  }
}







// A startup probe must not create a new PoW job just to inspect availability.



export function getWarmByseStream(fileId: string) {



  let value = byseResolveCache.get(fileId);



  if (!value || value.expiresAt <= Date.now() + 15000) {



    syncFromSharedByseCache();



    value = byseResolveCache.get(fileId);



  }



  return value && value.expiresAt > Date.now() + 15000 ? value : null;



}



export function hasWarmByseStream(fileId:string){return !!getWarmByseStream(fileId);}







export async function resolveByseStream(fileId: string, refresh = false): Promise<ByseResolved> {



  const cleanId = String(fileId || "").trim();



  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(cleanId)) throw new Error("fileId inválido");



  if (refresh) {



    noteByseTombstone(cleanId);



    persistSharedByseCache();



  } else {



    let cached = byseResolveCache.get(cleanId);



    if (!cached || cached.expiresAt <= Date.now() + BYSE_RENEW_BEFORE_MS) {



      syncFromSharedByseCache();



      cached = byseResolveCache.get(cleanId);



    }



    if (cached && cached.expiresAt > Date.now()) return cached;

    const negative = byseNegativeCache.get(cleanId);
    if (negative && negative.expiresAt > Date.now()) throw new Error(negative.message);
    if (negative) byseNegativeCache.delete(cleanId);

  }



  const inflight = byseResolveInflight.get(cleanId);

  if (inflight) {
    if (!refresh || inflight.refresh) return inflight.promise;
    // Refresh durante job comum/background: encadeia resolucao NOVA ao fim
    // dele em vez de retornar o job em voo (que pode trazer o token morto).
    return inflight.promise.then(
      () => resolveByseStream(cleanId, true),
      () => resolveByseStream(cleanId, true),
    );
  }

  if (byseResolveInflight.size >= 6) {
    // Fila cheia é busy transitório, não ausência: sinal explícito pro pool.
    const busy = new Error('BYSE ocupado') as Error & { busy?: boolean; status?: number };
    busy.busy = true; busy.status = 429;
    throw busy;
  }

  return startByseResolution(cleanId, refresh);

}

function startByseResolution(cleanId: string, refresh: boolean, preserveCacheOnFailure = false): Promise<ByseResolved> {
  const p = resolveByseStreamUncached(cleanId)
    .then((r) => {
      byseNegativeCache.delete(cleanId);
      if (byseResolveCache.size >= 500) byseResolveCache.delete(byseResolveCache.keys().next().value!);
      byseResolveCache.set(cleanId, r);
      if ((byseTombstones.get(cleanId) || 0) < r.resolvedAt) byseTombstones.delete(cleanId);
      persistSharedByseCache();
      return r;
    })
    .catch((err) => {
      const status = byseFailureStatus(err);
      // Token/arquivo morto provado: nada dele fica em cache (memoria nem
      // arquivo compartilhado). Transitório não vira negativo.
      if (!preserveCacheOnFailure && isByseTokenInvalidStatus(status) && !isByseHostLevelFailure(err)) {
        noteByseTombstone(cleanId);
        persistSharedByseCache();
      }
      const negativeTtl = byseNegativeCacheTtlMs(status);
      if (negativeTtl > 0) {
        if (byseNegativeCache.size >= 500) byseNegativeCache.delete(byseNegativeCache.keys().next().value!);
        byseNegativeCache.set(cleanId, {
          message: err instanceof Error ? err.message : String(err),
          expiresAt: Date.now() + negativeTtl,
        });
      }
      if (!isTestEnv) console.warn(`[byse] Falha ao resolver ${cleanId}: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    })
    .finally(() => {
      if (byseResolveInflight.get(cleanId)?.promise === p) byseResolveInflight.delete(cleanId);
    });
  byseResolveInflight.set(cleanId, { promise: p, refresh });
  return p;
}

/**
 * Invalida a resolucao cacheada quando o proxy de midia prova que o m3u8
 * morreu (401/403/404/410). Com `m3u8`, so apaga se ainda for o mesmo -
 * uma renovacao concorrente pode ja ter gravado um token novo valido.
 * Quem chama: rota/proxy que recebe o status do upstream.
 */
export function invalidateByseStream(fileId: string, m3u8?: string, status?: number): boolean {
  if (status !== undefined && !isByseTokenInvalidStatus(status)) return false;
  const cleanId = String(fileId || "").trim();
  const cached = byseResolveCache.get(cleanId);
  if (!cached) return false;
  if (m3u8 && cached.m3u8 !== m3u8) return false;
  noteByseTombstone(cleanId);
  persistSharedByseCache();
  return true;
}







// ─────────────────────────────────────────────────────────────────────────────



// PROXY HLS — allowlist de hosts



// ─────────────────────────────────────────────────────────────────────────────



const BYSE_EMBED_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const BYSE_FORBIDDEN_HOST_RE = /(?:^|\.)(?:localhost|local|internal|lan|home|arpa|invalid|test|example|play-infinity\.stream)$/;
const BYSE_IPV4_RE = /^\d+(?:\.\d+){1,3}$/;
const BYSE_DEFAULT_EMBED_HOSTS = ["n1mwq.org", "fpgvjbo5k8c8rd.org"];
const discoveredByseEmbedHosts = new Set<string>(BYSE_DEFAULT_EMBED_HOSTS);

// Circuit breaker por host BYSE (1 falha PoW = pausa 15min — rotação agressiva)
const byseHostFailures = new Map<string, { count: number; blockedUntil: number }>();
const BYSE_HOST_MAX_FAILURES = 1;
const BYSE_HOST_BLOCK_DURATION = 15 * 60 * 1000; // 15 min

function isByseHostBlocked(host: string): boolean {
  const entry = byseHostFailures.get(host);
  if (!entry) return false;
  if (Date.now() < entry.blockedUntil) return true;
  // Expirou o bloqueio, resetar
  byseHostFailures.delete(host);
  return false;
}

function recordByseHostFailure(host: string): void {
  const entry = byseHostFailures.get(host) || { count: 0, blockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= BYSE_HOST_MAX_FAILURES) {
    entry.blockedUntil = Date.now() + BYSE_HOST_BLOCK_DURATION;
    console.warn(`[BYSE] Host ${host} bloqueado por ${BYSE_HOST_BLOCK_DURATION/60000}min após ${entry.count} falhas`);
  }
  if (!byseHostFailures.has(host)) {
    while (byseHostFailures.size >= 256) {
      byseHostFailures.delete(byseHostFailures.keys().next().value!);
    }
  }
  byseHostFailures.set(host, entry);
}

function recordByseHostSuccess(host: string): void {
  byseHostFailures.delete(host);
}

function getAvailableByseHosts(): string[] {
  const hosts: string[] = [];
  for (const host of discoveredByseEmbedHosts) {
    if (!isByseHostBlocked(host)) hosts.push(host);
  }
  // Priorizar n1mwq.org (mais estável)
  return hosts.sort((a, b) => (a === "n1mwq.org" ? -1 : b === "n1mwq.org" ? 1 : 0));
}

/**
 * Origens candidatas na ordem de tentativa: host do embed_frame_url
 * primeiro, depois os conhecidos. Host rotativo morto nao pode ser
 * destino unico (ahetxy.org 403 em 2026-12-26).
 */
export function byseCandidateOrigins(discoveredHost: string): string[] {
  const hosts = [String(discoveredHost || "").toLowerCase(), ...BYSE_DEFAULT_EMBED_HOSTS];
  return [...new Set(hosts.filter(Boolean))].map((h) => `https://${h}`);
}

/**
 * Falha de HOST (challenge/attest recusado, 429/5xx/rede), nao do
 * arquivo: nao tombstona token quente nem prova ausencia da fonte.
 */
export function isByseHostLevelFailure(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err || "");
  if (/\/api\/videos\/access\/(challenge|attest)/.test(message)) return true;
  const status = byseFailureStatus(err);
  if (status !== null) return status === 403 || status === 429 || (status >= 500 && status <= 599);
  return isByseTransientFailure(err);
}

function rememberByseEmbedHost(hostname: string): void {
  const h = hostname.toLowerCase();
  if (!h || discoveredByseEmbedHosts.has(h)) return;
  if (discoveredByseEmbedHosts.size >= 24) {
    for (const existing of discoveredByseEmbedHosts) {
      if (!BYSE_DEFAULT_EMBED_HOSTS.includes(existing)) {
        discoveredByseEmbedHosts.delete(existing);
        break;
      }
    }
  }
  discoveredByseEmbedHosts.add(h);
}

/** Valida embed_frame_url retornado por bysebuho.com (aceita rotação de domínio mantendo bloqueio SSRF). */
export function isAllowedByseEmbedUrl(url: URL): boolean {
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const h = url.hostname.toLowerCase();
  if (!h || h.includes(":") || BYSE_IPV4_RE.test(h)) return false;
  if (!BYSE_EMBED_HOST_RE.test(h) || BYSE_FORBIDDEN_HOST_RE.test(h)) return false;
  return true;
}

// Edge de CDN rotativo (2026-12-26): o playback descriptografado passou a
// apontar pra edge.<dominio-rotativo>.com, um por titulo, fora da allowlist
// fixa — a cadeia inteira passava e a fonte era rejeitada no fim. Fonte
// vinda do payload apos attest+captcha com forma segura pode ser SONDADA;
// so entra na allowlist dinamica depois de servir #EXTM3U de verdade.
const provenByseMediaHosts = new Map<string, number>();
const BYSE_PROVEN_MEDIA_HOST_TTL_MS = 3 * 60 * 60 * 1000;
const BYSE_PROVEN_MEDIA_HOST_CAP = 64;

function rememberProvenByseMediaHost(hostname: string): void {
  const h = String(hostname || "").toLowerCase();
  if (!h) return;
  if (provenByseMediaHosts.has(h)) provenByseMediaHosts.delete(h);
  while (provenByseMediaHosts.size >= BYSE_PROVEN_MEDIA_HOST_CAP) {
    provenByseMediaHosts.delete(provenByseMediaHosts.keys().next().value!);
  }
  provenByseMediaHosts.set(h, Date.now() + BYSE_PROVEN_MEDIA_HOST_TTL_MS);
}

function isProvenByseMediaHost(hostname: string): boolean {
  const now = Date.now();
  for (const [host, expiresAt] of provenByseMediaHosts) {
    if (expiresAt <= now) { provenByseMediaHosts.delete(host); continue; }
    if (hostname === host || hostname.endsWith("." + host)) return true;
  }
  return false;
}

/** Forma segura pra sondar fonte do payload: https publico, sem
 *  credencial/porta/IP/sufixo privado, TLD alfabetico. Nao prova nada
 *  sozinha — a prova e servir #EXTM3U. */
export function isSafeByseMediaCandidate(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
    const h = url.hostname.toLowerCase();
    if (!h || h.includes(":") || BYSE_IPV4_RE.test(h) || BYSE_FORBIDDEN_HOST_RE.test(h)) return false;
    if (!BYSE_EMBED_HOST_RE.test(h)) return false;
    return /\.[a-z]{2,}$/.test(h);
  } catch { return false; }
}

export function allowedByseMediaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
    const h = url.hostname.toLowerCase();
    if (!h || h.includes(":") || BYSE_IPV4_RE.test(h) || BYSE_FORBIDDEN_HOST_RE.test(h)) return false;
    for (const embedHost of discoveredByseEmbedHosts) {
      if (h === embedHost || h.endsWith("." + embedHost)) return true;
    }
    if (isProvenByseMediaHost(h)) return true;
    return (
      /(^|\.)((r66nv9ed|owphbf24)\.com)$/.test(h) ||
      /(^|\.)sprintcdn\.[a-z0-9-]+$/.test(h) ||
      /(^|[.-])sprintcdn\.[a-z0-9-]+\.[a-z]{2,}$/.test(h) ||
      h === "bysebuho.com" || h.endsWith(".bysebuho.com") ||
      h === "img-place.com" || h.endsWith(".img-place.com")
    );
  } catch { return false; }
}







// ─────────────────────────────────────────────────────────────────────────────



// WRAPPER HTML — hls.js inline (CDN fallback) + protocolo WATCHPLAY



// ─────────────────────────────────────────────────────────────────────────────



export function buildByseWrapperHtml(streamUrl: string, fileId: string, initialTime: number): string {



  return `<!DOCTYPE html>



<html lang="pt-BR">



<head>



<meta charset="utf-8">



<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">



<title>Byse Player</title>



<style>



  html, body { margin: 0; padding: 0; background: #000; overflow: hidden; width: 100%; height: 100%; }



  #container { width: 100%; height: 100%; position: relative; }



  video { width: 100%; height: 100%; object-fit: contain; }



</style>



</head>



<body>



  <div id="container">



    <video id="video" playsinline webkit-playsinline></video>



  </div>



  <script src="${HLS_PLAYER_ASSET_URL}"><\/script>



  <script>



  (function() {



    var v = document.getElementById("video");
    ${buildPlayerAudioNormalizerScript("v")}



    var streamUrl = ${JSON.stringify(streamUrl)};
    window.__PI_SCRUB_SOURCE__ = { url: streamUrl, kind: "hls" };
    ${SCRUB_CAPTURE_SCRIPT}



    var initialSeek = ${Number(initialTime) || 0};



    var fatalReported = false;



    var appliedInitial = false;



    var pausedAt = null, pausedPosition = initialSeek, renewing = false, desiredPaused = false, hasStartedPlayback = false, startupPauseRetries = 0, lastPlayCmdAt = 0;
    /* Alvo/velocidade DURANTE a renovação (fetch+PoW pode levar dezenas
       de segundos): seek/rate do usuário nesse intervalo vencem a
       posição congelada pré-renovação — sem isto o onMeta sobrescrevia
       o seek e o startHls resetava a velocidade p/ 1x. */
    var renewalPosition = null, renewalRate = null;



    /* Só NotAllowedError é autoplay bloqueado: AbortError (play

       interrompido por load/pause/seek) e NotSupportedError (sem fonte

       ainda, ex.: play antes do attachMedia/MSE pronto) NÃO podem forçar

       mute nem avisar WATCHPLAY_AUTOPLAY_MUTED — era auto-mute falso. */

    function playOrMutedFallback() {

      var p = v.play();

      if (p !== undefined) {

        p.then(function() { sendStatus(); }).catch(function(err) {

          if (!err || err.name !== "NotAllowedError") return;

          v.muted = true;

          v.play().then(function() { try { window.parent.postMessage({ type: "WATCHPLAY_AUTOPLAY_MUTED" }, "*"); } catch (e) {} sendStatus(); }).catch(function() {});

        });

      }

    }



    function requestPlay() {



      desiredPaused = false;



      if (renewing) return;



      if (pausedAt !== null && Date.now() - pausedAt > 180000) {



        /* Pausa gravada no fim (pause antes do ended): PLAY depois da

           tela de fim é replay do zero, nunca renovação pro fim. */

        if (v.duration > 10 && pausedPosition >= v.duration - 5) {

          pausedAt = null; pausedPosition = 0;

          try { v.currentTime = 0; } catch (e) {}

        } else {

          initialSeek = pausedPosition; pausedAt = null;

          reportFatal("Byse: renovando após pausa longa", true); return;

        }



      }



      pausedAt = null; lastPlayCmdAt = Date.now(); playOrMutedFallback();



    }







    function applySeek() {



      if (!appliedInitial && v && v.readyState >= 1 && initialSeek >= 0) {



        appliedInitial = true;



        var dur = Number(v.duration) || 0;
        var safeTarget = (dur > 10 && initialSeek >= dur - 5) ? Math.min(initialSeek, dur - 1) : initialSeek;
        if (activeHls && Math.abs((v.currentTime || 0) - safeTarget) < 3) return;
        try { v.currentTime = safeTarget; } catch (e) {}



      }



    }







    function sendStatus() {



      if (!v) return;
      if (renewing) { try { window.parent.postMessage({ type: "WATCHPLAY_STATUS", renewing: true, paused: !!desiredPaused, currentTime: renewalPosition !== null ? renewalPosition : (pausedPosition || v.currentTime || 0), duration: v.duration || 0, buffering:true, readyState: v.readyState || 0, playbackRate: renewalRate || v.playbackRate || 1, muted: !!v.muted, volume: typeof v.volume === "number" ? v.volume : 1 }, "*"); } catch (e) {} return; }



      var dur = v.duration || 0;



      var cur = v.currentTime || 0;



      var bufferedEnd = 0;



      if (v.buffered && v.buffered.length > 0) {



        bufferedEnd = v.buffered.end(v.buffered.length - 1);



      }



      try {



        window.parent.postMessage({



          type: "WATCHPLAY_STATUS",



          currentTime: cur,



          duration: dur,



          paused: !!v.paused, buffering: (v.readyState < 2 && !(v.duration > 0) && !(v.currentTime > 0)) || (v.readyState < 3 && !v.paused),


          muted: !!v.muted,



          volume: typeof v.volume === "number" ? v.volume : 1,



          buffered: bufferedEnd,



          playbackRate: v.playbackRate || 1,



          readyState: v.readyState || 0,

          videoWidth: v.videoWidth || 0,

          videoHeight: v.videoHeight || 0,



        }, "*");



      } catch (e) {}



    }



    setInterval(function() { var _v = document.querySelector("video"); var _slow = document.hidden || (_v && _v.paused && !_v.ended); window.__piStatusTick = (window.__piStatusTick || 0) + 1; if (_slow && window.__piStatusTick % 7 !== 0) return; sendStatus(); }, 300);







    v.addEventListener("loadedmetadata", applySeek);



    v.addEventListener("canplay", function() {
      applySeek();
      if (!desiredPaused && v.paused) playOrMutedFallback();
    });



    v.addEventListener("play", function() {



      applySeek();



      try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PLAYING" }, "*"); } catch (e) {}



    });



    v.addEventListener("pause", function() {



      if (!renewing && !v.ended && !desiredPaused && ((!hasStartedPlayback && startupPauseRetries < 2) || (lastPlayCmdAt > 0 && Date.now() - lastPlayCmdAt < 2200))) { if (!hasStartedPlayback) startupPauseRetries++; setTimeout(function() { if (!desiredPaused && v.paused) requestPlay(); }, 180); return; } if (!renewing) { if (pausedAt === null) pausedAt = Date.now(); pausedPosition = v.currentTime || (!hasStartedPlayback ? initialSeek : 0) || 0; desiredPaused = true; }



      try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_PAUSED" }, "*"); } catch (e) {}



    });



    v.addEventListener("seeked", function() { if (!renewing && v.paused) pausedPosition = v.currentTime; });



    var sustainedPlaySince = 0;
    v.addEventListener("playing", function() { hasStartedPlayback = true; startupPauseRetries = 0; if (!sustainedPlaySince) sustainedPlaySince = Date.now(); });
    v.addEventListener("pause", function() { sustainedPlaySince = 0; });
    /* Reprodução sustentada (>2min) prova fonte saudável: orçamento de
       renovação zera (teto 8 por episódio de falha, não por filme). */
    setInterval(function() {
      if (sustainedPlaySince && Date.now() - sustainedPlaySince > 120000) {
        if (typeof renewalCount !== "undefined") renewalCount = 0;
        if (typeof renewalFailedFatal !== "undefined") renewalFailedFatal = false;
        sustainedPlaySince = Date.now();
      }
    }, 5000);
    v.addEventListener("ended", function() {



      /* Fim não é pausa longa: limpa a posição pra um PLAY/Assistir de

         novo minutos depois não renovar de volta pro fim. */

      pausedAt = null; pausedPosition = 0; desiredPaused = true;



      try { window.parent.postMessage({ type: "WATCHPLAY_VIDEO_ENDED" }, "*"); } catch (e) {}



    });



    v.addEventListener("error", function() {



      if (activeHls) return; /* hls.js/MSE acoplado trata e recupera os erros de mídia; fatal só via Hls.Events.ERROR após os retries. Sem activeHls (HLS nativo Safari) o erro do elemento vai pro gate de renovação da rota (1+ retries na posição; offline fica pendente até o online, sem fatal). */



      reportFatal("Byse: erro de mídia no elemento de vídeo");



    });







    window.addEventListener("message", function(event) {



      if (event.source !== window.parent || !event.data) return;



      var d = event.data;



      if (d.type === "PAUSE" && v) { desiredPaused = true; v.pause(); }



      if (d.type === "PLAY" && v) requestPlay();



      /* Seek explícito (ex.: Assistir de novo = SEEK 0 + PLAY no mesmo

         tick) vence a pausa longa: sem limpar pausedAt/pausedPosition o

         requestPlay seguinte renovava de volta pra posição pausada (o

         fim). Deferido (readyState < 1) rearma appliedInitial, senão o

         alvo nunca era aplicado. */

      if (d.type === "SEEK" && v && typeof d.targetTime === "number" && isFinite(d.targetTime)) { d = Object.assign({}, d, { targetTime: Math.max(0, Math.min(d.targetTime, isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity)) });

        if (d.resumePlay) { desiredPaused = false; pausedAt = null; }
        if (!desiredPaused) pausedAt = null; pausedPosition = d.targetTime;
        if (renewing) renewalPosition = d.targetTime;

        if (v.readyState >= 1) v.currentTime = d.targetTime; else { initialSeek = d.targetTime; appliedInitial = false; }
        if (d.resumePlay && v.paused && !renewing) playOrMutedFallback();

      }



      if (d.type === "SEEK_ABSOLUTE" && v && typeof d.time === "number" && isFinite(d.time)) { d = Object.assign({}, d, { time: Math.max(0, Math.min(d.time, isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity)) });

        if (d.resumePlay) { desiredPaused = false; pausedAt = null; }
        if (!desiredPaused) pausedAt = null; pausedPosition = d.time;
        if (renewing) renewalPosition = d.time;

        if (v.readyState >= 1) v.currentTime = d.time; else { initialSeek = d.time; appliedInitial = false; }
        if (d.resumePlay && v.paused && !renewing) playOrMutedFallback();

      }



      if (d.type === "SEEK_RELATIVE" && v && typeof d.seconds === "number" && isFinite(d.seconds)) { if (d.resumePlay) { desiredPaused = false; pausedAt = null; } if (!desiredPaused) pausedAt = null; var relBase = renewing && renewalPosition !== null ? renewalPosition : (v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0)); var relTarget = Math.max(0, Math.min(typeof d.time === "number" && isFinite(d.time) ? d.time : relBase + d.seconds, isFinite(v.duration) && v.duration > 0 ? v.duration : Infinity)); if (v.readyState >= 1) v.currentTime = relTarget; else { initialSeek = relTarget; appliedInitial = false; } pausedPosition = relTarget; if (renewing) renewalPosition = relTarget; if (d.resumePlay && v.paused && !renewing) playOrMutedFallback(); }



      if (d.type === "SKIP_INTRO" && v) {



        var secIntro = typeof d.seconds === "number" ? d.seconds : 75;



        pausedAt = null;

        /* readyState<1: deferir como SEEK_RELATIVE (base initialSeek

           + appliedInitial=false); currentTime direto era

           sobrescrito pelo applySeek da retomada. */

        var introBase = renewing && renewalPosition !== null ? renewalPosition : (v.readyState >= 1 ? (v.currentTime || 0) : (initialSeek || v.currentTime || 0));

        var introTarget = Math.max(0, Math.min(introBase + secIntro, isFinite(v.duration) && v.duration > 0 ? v.duration - 5 : Infinity));

        if (v.readyState >= 1) v.currentTime = introTarget; else { initialSeek = introTarget; appliedInitial = false; }

        pausedPosition = introTarget;
        if (renewing) renewalPosition = introTarget;



      }



      if (d.type === "SET_MUTED") { v.muted = !!d.muted; if (renewing && typeof renewalMuted !== "undefined") renewalMuted = !!d.muted; }



      if (d.type === "TOGGLE_PLAY") { if (desiredPaused) requestPlay(); else { desiredPaused=true; v.pause(); } }



      if (d.type === "MUTE" && v) { v.muted = true; if (renewing && typeof renewalMuted !== "undefined") renewalMuted = true; }



      if (d.type === "UNMUTE" && v) { v.muted = false; if (renewing && typeof renewalMuted !== "undefined") renewalMuted = false; }



      if (d.type === "SET_VOLUME" && v && typeof d.volume === "number") { v.volume = Math.max(0, Math.min(1, d.volume)); if (!d.preserveMuted) v.muted = (Math.max(0, Math.min(1, d.volume)) === 0); if (renewing && typeof renewalVolume !== "undefined") { renewalVolume = v.volume; renewalMuted = !!v.muted; } sendStatus(); }



      if (d.type === "SET_PLAYBACK_RATE" && v && typeof d.rate === "number") { v.playbackRate = d.rate; if (renewing) renewalRate = d.rate; sendStatus(); }
      if (d.type === "REQUEST_STATUS") sendStatus();



    });







    function reportFatal(reason, resume) {



      if (fatalReported) return;



      fatalReported = true;



      try { window.parent.postMessage({ type: "WATCHPLAY_ERROR", reason: reason, playerFrameUrl: window.location.href }, "*"); } catch (e) {}



    }







    var activeHls;



    window.addEventListener("pagehide",function(){if(activeHls)activeHls.destroy()});



    function startHls() {



      if(activeHls){activeHls.destroy();activeHls=null;}



      if (window.Hls && window.Hls.isSupported()) {



        var hls = new window.Hls({



          enableWorker: true,
          startPosition: initialSeek > 0 ? initialSeek : -1,
          capLevelToPlayerSize: false,
          abrEwmaDefaultEstimate: ${ABR_ESTIMATE_EXPRESSION},
          abrBandWidthFactor: 0.85,
          abrBandWidthUpFactor: 0.7,
          fragLoadingRetryDelay: 500,


          lowLatencyMode: false,



          maxBufferLength: 30,


          maxMaxBufferLength: 60,


          backBufferLength: 30,



          fragLoadingMaxRetry: 4,



          manifestLoadingMaxRetry: 2,



          levelLoadingMaxRetry: 2



        });



        activeHls=hls;



        hls.loadSource(streamUrl);



        hls.attachMedia(v); hls.on(window.Hls.Events.FRAG_LOADED, function() { hls._netFails = 0; hls._mediaFails = 0; });

        hls.on(window.Hls.Events.MANIFEST_PARSED, function() {
          applySeek();
          if (!desiredPaused) playOrMutedFallback();
        });



        hls.on(window.Hls.Events.ERROR, function(evt, data) {



          if (!data || !data.fatal) return;



          switch (data.type) {



            case window.Hls.ErrorTypes.NETWORK_ERROR:



              if (data.details === window.Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||



                  data.details === window.Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT) {



                reportFatal("Byse: manifesto HLS indisponível (CDN offline ou link expirado)");



              } else {



                hls._netFails = (hls._netFails || 0) + 1; if (hls._netFails > 3) { reportFatal("Byse: CDN sem resposta ou link expirado (" + (data.details || "rede") + ")"); } else { setTimeout(function() { try { hls.startLoad(Math.floor(v.currentTime || 0)); } catch (e) {} }, Math.min(4000, 700 * hls._netFails)); }



              }



              break;



            case window.Hls.ErrorTypes.MEDIA_ERROR:



              hls._mediaFails = (hls._mediaFails || 0) + 1; if (hls._mediaFails > 3) { reportFatal("Byse: erro de mídia irrecuperável (" + (data.details || "mídia") + ")"); } else { try { if (hls._mediaFails === 2) hls.swapAudioCodec(); hls.recoverMediaError(); } catch (e) {} }



              break;



            default:



              reportFatal("Byse: erro fatal no player HLS (" + (data.details || "?") + ")");



          }



        });



      } else if (v.canPlayType && v.canPlayType("application/vnd.apple.mpegurl")) {



        v.src = streamUrl;



      } else {



        reportFatal("Byse: navegador sem suporte a HLS");



      }



    }



    startHls();







    playOrMutedFallback();



  })();



  <\/script>



</body>



</html>`;



}







export function notFoundHtml(msg: string): string {



  // Sinal interno invisível: nunca expõe "Byse Indisponível" no iframe — o



  // modal mantém o spinner de carregamento e aciona o fallback silencioso.



  return buildSilentPlayerErrorPage({ reason: "Byse: " + msg.replace(/"/g, "'") });



}







/** Reescreve todas as URLs de um m3u8 para passar pelo nosso proxy. */



export function rewriteM3u8(body: string, playlistUrl: string, proxyPrefix: string | ((url: string) => string)): string {



  const lines = body.split(/\r?\n/);



  const out: string[] = [];



  const proxied = (url: string) => typeof proxyPrefix === "function" ? proxyPrefix(url) : `${proxyPrefix}?url=${encodeURIComponent(url)}`;



  for (const raw of lines) {



    const line = raw.trim();



    if (line === "") { out.push(raw); continue; }



    if (line.startsWith("#")) {



      if (/URI="/i.test(line)) {



        out.push(



          line.replace(/URI="([^"]+)"/gi, (m, uri: string) => {



            try {



              const abs = new URL(uri, playlistUrl).toString();



              if (allowedByseMediaUrl(abs)) return `URI="${proxied(abs)}"`;



            } catch { /* mantém original */ }



            throw new Error("Recurso HLS não autorizado");



          })



        );



      } else { out.push(raw); }



      continue;



    }



    try {



      const abs = new URL(line, playlistUrl).toString();



      if (!allowedByseMediaUrl(abs)) throw new Error("Recurso HLS não autorizado");



      out.push(proxied(abs));



    } catch { throw new Error("Recurso HLS não autorizado"); }



  }



  return out.join("\n");



}







export const BYSE_USER_AGENT = BYSE_UA;



