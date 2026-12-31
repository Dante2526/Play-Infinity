import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { gzipSync } from "node:zlib";
import type { Request, Response, Router } from "express";
import { acceptsGzip } from "./compression";

/**
 * Assets de player same-origin (hls.js + Artplayer), servidos da nossa
 * origem a partir das dependências exatas do package.json — sem CDN
 * (jsdelivr) nos wrappers próprios: sem dependência de terceiro, sem
 * origem extra na CSP e sem risco de a CDN servir bytes diferentes.
 *
 * URL com hash de conteúdo (/api/player-assets/hls-1.7.2-<hash>.js):
 * o nome muda se e somente se os bytes mudarem, então a resposta é
 * imutável por 1 ano. O gzip é pré-computado uma vez no boot (custo
 * de CPU pago uma vez por worker, não por request) e o ETag é por
 * variante (cru/gzip têm ETags distintos).
 *
 * Compat: /api/byse-hls.js continua existindo (wrappers saimo/byse/
 * streamberry/anidigital e páginas já abertas apontam pra ela), mas
 * com Cache-Control: no-cache + ETag — revalida sempre e recebe 304
 * enquanto os bytes forem os mesmos, nunca fica preso numa versão
 * velha do hls.js depois de um bump.
 */

// require pode existir sem .resolve (bundle de teste com stub): so usa
// se resolve de verdade; senao createRequire a partir da raiz do projeto.
const req =
  typeof require !== "undefined" && typeof (require as any).resolve === "function"
    ? require
    : createRequire(
        typeof import.meta !== "undefined" && (import.meta as any).url
          ? (import.meta as any).url
          : `${process.cwd()}/package.json`,
      );

export interface PlayerAsset {
  /** Nome do arquivo na URL (com versão + hash de conteúdo). */
  fileName: string;
  /** URL same-origin pronta para <script src>. */
  url: string;
  /** sha256 completo (hex) dos bytes crus. */
  hash: string;
  body: Buffer;
  gzipBody: Buffer;
}

function loadPlayerAsset(
  packagePath: string,
  baseName: string,
  version: string
): PlayerAsset {
  let resolved: string;
  try {
    resolved = req.resolve(packagePath);
  } catch {
    // Bundle de teste compila p/ pseudo-arquivo sem nodeModulePaths:
    // resolve a partir da raiz do projeto (cwd), onde node_modules mora.
    resolved = createRequire(`${process.cwd()}/package.json`).resolve(packagePath);
  }
  const body = readFileSync(resolved);
  const hash = createHash("sha256").update(body).digest("hex");
  const fileName = `${baseName}-${version}-${hash.slice(0, 20)}.js`;
  return {
    fileName,
    url: `/api/player-assets/${fileName}`,
    hash,
    body,
    gzipBody: gzipSync(body, { level: 9 }),
  };
}

export const HLS_PLAYER_ASSET = loadPlayerAsset(
  "hls.js/dist/hls.min.js",
  "hls",
  "1.7.2"
);
export const ARTPLAYER_ASSET = loadPlayerAsset(
  "artplayer/dist/artplayer.js",
  "artplayer",
  "5.1.7"
);

export const HLS_PLAYER_ASSET_URL = HLS_PLAYER_ASSET.url;
export const ARTPLAYER_ASSET_URL = ARTPLAYER_ASSET.url;

const PLAYER_ASSETS_BY_FILE = new Map<string, PlayerAsset>([
  [HLS_PLAYER_ASSET.fileName, HLS_PLAYER_ASSET],
  [ARTPLAYER_ASSET.fileName, ARTPLAYER_ASSET],
]);

const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
const COMPAT_CACHE_CONTROL = "no-cache";

function sendPlayerAsset(
  asset: PlayerAsset,
  cacheControl: string,
  request: Request,
  res: Response
): void {
  const gzip = acceptsGzip(request.headers["accept-encoding"]);
  const etag = gzip ? `"${asset.hash}-gzip"` : `"${asset.hash}"`;

  res.setHeader("Content-Type", "application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", cacheControl);
  res.setHeader("ETag", etag);
  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Script aberto direto na aba é inerte (não afeta <script src>).
  res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");

  const ifNoneMatch = String(request.headers["if-none-match"] || "");
  if (
    ifNoneMatch
      .split(",")
      .map((value) => value.trim())
      .some((value) => value === etag || value === "*")
  ) {
    res.status(304).end();
    return;
  }

  const body = gzip ? asset.gzipBody : asset.body;
  if (gzip) res.setHeader("Content-Encoding", "gzip");
  res.setHeader("Content-Length", String(body.length));
  if (request.method === "HEAD") {
    res.end();
    return;
  }
  res.end(body);
}

/**
 * Registra as rotas dos assets num router já montado (byseRoutes):
 * - GET/HEAD /api/player-assets/<arquivo-com-hash> (immutable)
 * - GET/HEAD /api/byse-hls.js (compat, no-cache + ETag)
 * Nome fora do registro é 404 — nunca serve arquivo arbitrário.
 */
export function registerPlayerAssetRoutes(router: Router): void {
  router.get("/api/player-assets/:file", (request, res) => {
    const asset = PLAYER_ASSETS_BY_FILE.get(String(request.params.file || ""));
    if (!asset) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    sendPlayerAsset(asset, IMMUTABLE_CACHE_CONTROL, request, res);
  });

  router.get("/api/byse-hls.js", (request, res) => {
    sendPlayerAsset(HLS_PLAYER_ASSET, COMPAT_CACHE_CONTROL, request, res);
  });
}
