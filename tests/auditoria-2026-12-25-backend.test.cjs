// Auditoria 2026-12-25 (backend): contratos dos itens validados.
// Leitura de fonte, mesmo padrão dos testes de auditoria existentes —
// comportamento do dunning é coberto em notifications-system.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.notEqual(start, -1, `marcador inicial ausente: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start) : src.length;
  assert.notEqual(end, -1, `marcador final ausente: ${endMarker}`);
  return src.slice(start, end);
}

// --- 1) parse-m3u-playlist: admin + anti-SSRF -------------------------------
test('1: parse-m3u-playlist mora em /api/admin, sem rota pública antiga', () => {
  const iptv = read('server/routes/iptv.ts');
  assert.ok(iptv.includes('router.post("/api/admin/parse-m3u-playlist"'));
  assert.ok(!iptv.includes('"/api/parse-m3u-playlist"'), 'rota pública antiga não pode sobrar');
  // A proteção vem do requireAdminAuth global antes dos routers.
  const server = read('server.ts');
  assert.ok(server.includes('app.use("/api/admin", requireAdminAuth)'));
});

test('1: fetch principal e fallback master->main usam fetchWithValidatedRedirects com validateUrl', () => {
  const iptv = read('server/routes/iptv.ts');
  const route = sliceBetween(iptv, 'router.post("/api/admin/parse-m3u-playlist"', '// API 4: Proxy WatchPlay');
  const fetches = route.match(/fetchWithValidatedRedirects\(/g) || [];
  assert.equal(fetches.length, 2, 'principal + fallback, nenhum fetch cru da lista');
  const validateUses = route.match(/validateUrl: validateM3uRedirectUrl/g) || [];
  assert.equal(validateUses.length, 2, 'validateUrl nos dois fetch');
  // validateUrl por salto: http/https e sem credencial embutida
  // (host privado é o checkPrivateHost padrão do helper).
  assert.match(route, /const validateM3uRedirectUrl = \(u: URL\) =>\s*\(u\.protocol === "http:" \|\| u\.protocol === "https:"\) && !u\.username && !u\.password/);
  assert.ok(route.includes('from "../utils/httpSecurity"') || iptv.includes('fetchWithValidatedRedirects'));
});

test('1: host confiável por igualdade/sufixo e conversão GitHub só por hostname exato', () => {
  const iptv = read('server/routes/iptv.ts');
  const route = sliceBetween(iptv, 'router.post("/api/admin/parse-m3u-playlist"', '// API 4: Proxy WatchPlay');
  assert.ok(route.includes('["github.com", "githubusercontent.com", "pastebin.com", "gitlab.com"]'));
  assert.match(route, /parsedUrl\.hostname === host \|\| parsedUrl\.hostname\.endsWith\(`\.\$\{host\}`\)/);
  assert.ok(!route.includes('hostname.includes('), 'trusted host não pode ser includes');
  assert.ok(!route.includes('fetchUrl.includes("github.com")'), 'conversão não pode ser por string includes');
  assert.ok(route.includes('initialUrl.hostname === "github.com" || initialUrl.hostname === "www.github.com"'));
  // Credencial embutida na URL inicial é bloqueada antes do fetch.
  assert.match(route, /if \(initialUrl\.username \|\| initialUrl\.password\)/);
  // Fallback master->main só em host raw exato/sufixo, não por includes.
  assert.ok(route.includes('parsedUrl.hostname === "raw.githubusercontent.com"'));
  assert.ok(!route.includes('fetchUrl.includes("raw.githubusercontent.com")'));
});

// --- 2) dunning: cadastro novo / trial não são inadimplentes ----------------
test('2: dunningWatcher reusa hasPaidHistory e checa todos os campos de trial', () => {
  const dunning = read('server/services/dunningWatcher.ts');
  assert.ok(dunning.includes('import { hasPaidHistory } from "./hqTrial";'));
  assert.ok(dunning.includes('import { parseTrialTimestamp } from "../../src/utils/subscriptionStatus";'));
  for (const field of ['testarAte', 'testarAteEm', 'testeExpiracao', 'trialUntil', 'hqTrialUntil']) {
    assert.ok(dunning.includes(`data.${field},`), `campo ${field} entra na checagem`);
  }
  assert.match(dunning, /trialFields\.some\(\(value\) => \{/);
  assert.match(dunning, /trialUntil !== null && trialUntil > now/);
  assert.doesNotMatch(dunning, /data\.testarAte \?\? data\.testarAteEm/, 'primeiro campo presente não manda sozinho');
  assert.match(dunning, /if \(!hasPaidHistory\(data\)\) return false;/);
});

// --- 3) biblioteca HQ: try/catch na fase inicial e no DELETE ----------------
test('3: upload HQ tem safe decode do x-file-name e try/catch cobrindo uploadTempDir', () => {
  const hq = read('server/routes/hqRoutes.ts');
  const upload = sliceBetween(hq, '"/api/admin/hq-library/upload"', 'let received = 0;');
  // Safe decode com fallback pro texto cru.
  assert.match(upload, /try \{\s*headerName = decodeURIComponent\(rawHeaderName\);\s*\} catch \{\s*headerName = rawHeaderName;/);
  // uploadTempDir dentro de try, catch responde sendError
  // (HqLibraryError com status/code, senão 500).
  assert.match(upload, /try \{[\s\S]*await library\.uploadTempDir\(\)[\s\S]*\} catch \(err\) \{/);
  assert.match(upload, /if \(err instanceof HqLibraryError\) \{\s*sendError\(res, err\.status, err\.code, err\.message\);/);
  assert.ok(upload.includes('sendError(res, 500, "HQ_LIBRARY_ERROR"'));
});

test('3: DELETE da biblioteca HQ envolto em try/catch com sendError', () => {
  const hq = read('server/routes/hqRoutes.ts');
  const del = sliceBetween(hq, 'router.delete("/api/admin/hq-library/:id"');
  assert.match(del, /try \{[\s\S]*await library\.deleteChapter\(/);
  assert.match(del, /\} catch \(err\) \{[\s\S]*err instanceof HqLibraryError[\s\S]*sendError\(res, err\.status, err\.code, err\.message\);/);
  assert.ok(del.includes('sendError(res, 500, "HQ_LIBRARY_ERROR"'));
});

// --- 4) player-diagnostics: admin + body cancel + bucket --------------------
test('4: player-diagnostics mora em /api/admin, sem rota pública antiga', () => {
  const diag = read('server/routes/diagnostics.ts');
  assert.ok(diag.includes('router.get("/api/admin/player-diagnostics"'));
  assert.ok(!diag.includes('"/api/player-diagnostics"'), 'rota pública antiga não pode sobrar');
});

test('4: player-diagnostics cancela o body sempre (finally) e mantém bucket 30/min', () => {
  const diag = read('server/routes/diagnostics.ts');
  const route = sliceBetween(diag, 'router.get("/api/admin/player-diagnostics"', '// Cache de URLs diretas');
  assert.match(route, /\} finally \{\s*(?:\/\/[^\n]*\n\s*)*await headRes\?\.body\?\.cancel\(\)\.catch\(\(\) => undefined\);/);
  const server = read('server.ts');
  const prefixes = sliceBetween(server, 'const scrapingPrefixes = [', '];');
  assert.ok(prefixes.includes('"/admin/player-diagnostics"'), 'prefixo novo mantém o bucket de scraping');
  assert.ok(!prefixes.includes('"/player-diagnostics"'), 'prefixo antigo não pode sobrar');
});

// --- 5) health HQ desligado: cards Kitsune/MangaFlix -------------------------
test('5: disabledCard inclui KitSuneYako e MangaFlix com URLs efetivas e nomes dos cards ativos', () => {
  const adminOps = read('server/routes/adminOps.ts');
  assert.ok(adminOps.includes('disabledCard("Fonte KitSuneYako", hqSettings.effectiveKitsuneSiteUrl)'));
  assert.ok(adminOps.includes('disabledCard("Fonte MangaFlix", hqSettings.effectiveFlixSiteUrl)'));
  // Nomes iguais aos dos cards ativos do probeHealthProviders.
  const providers = read('server/services/hqProviders.ts');
  assert.ok(providers.includes('"Fonte KitSuneYako"'));
  assert.ok(providers.includes('"Fonte MangaFlix"'));
});

// --- 6) upload-bug-image: replace do prefixo com /i --------------------------
test('6: replace do prefixo data URL usa /i, igual à validação', () => {
  const server = read('server.ts');
  assert.ok(server.includes(String.raw`if (!/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(imageBase64))`));
  assert.ok(server.includes(String.raw`imageBase64.replace(/^data:image\/\w+;base64,/i, "")`));
  assert.ok(!server.includes(String.raw`imageBase64.replace(/^data:image\/\w+;base64,/, "")`),
    'replace sem /i não pode sobrar');
});
