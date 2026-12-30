/**
 * Auditoria v199 — bugs 1, 3 e 5.
 * 1: check-season seguia redirect no escuro (SSRF, corpo sem cancel,
 *    timer manual vazando nos returns).
 * 3: extract-player devolvia playerUrl/availablePlayers sem validar
 *    protocolo/blacklist/superflix.
 * 5: body sem cancel em streamberry/externalCatalog/mixdrop.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { loadProduction } = require('./_prod-extract.cjs');

// normalizeExtractedPlayerUrl real, com os detectores reais injetados
// via fonte (blacklist/superflix têm testes próprios; aqui o contrato
// é o helper chamar os dois e barrar protocolo/credencial).
const diag = loadProduction('server/routes/diagnostics.ts', ['normalizeExtractedPlayerUrl'], {
  isServerBlacklisted: (u) => /vidlink|embedplay(?!er)/i.test(u),
  isSuperflixDetected: (content, url) => /superflix|sfapi/i.test(`${content} ${url}`),
});

test('bug3: playerUrl só http/https, sem blacklist/superflix/credencial', () => {
  const base = 'https://playerflix.ink/filme/123';
  assert.equal(diag.normalizeExtractedPlayerUrl('https://v2.watchplay.shop/movie/1', base), 'https://v2.watchplay.shop/movie/1');
  assert.equal(diag.normalizeExtractedPlayerUrl('/embed/abc', base), 'https://playerflix.ink/embed/abc');
  assert.equal(diag.normalizeExtractedPlayerUrl('//cdn.example.com/embed/1', base), 'https://cdn.example.com/embed/1');
  assert.equal(diag.normalizeExtractedPlayerUrl('javascript:alert(1)', base), undefined);
  assert.equal(diag.normalizeExtractedPlayerUrl('data:text/html,<script>1</script>', base), undefined);
  assert.equal(diag.normalizeExtractedPlayerUrl('https://superflixapi.top/embed/1', base), undefined);
  assert.equal(diag.normalizeExtractedPlayerUrl('https://cdn.example.com/sfapi/embed/1', base), undefined);
  assert.equal(diag.normalizeExtractedPlayerUrl('https://vidlink.pro/embed/1', base), undefined);
  assert.equal(diag.normalizeExtractedPlayerUrl('https://user:pass@cdn.example.com/embed/1', base), undefined);
  assert.equal(diag.normalizeExtractedPlayerUrl('', base), undefined);
  assert.equal(diag.normalizeExtractedPlayerUrl(undefined, base), undefined);
});

test('bug3: toda estratégia e a saída passam pela normalização', () => {
  const src = read('server/routes/diagnostics.ts');
  // iframe, container, script, pré-Ajax, opções do Ajax e trava final.
  assert.ok((src.match(/normalizeExtractedPlayerUrl\(/g) || []).length >= 7);
  assert.match(src, /availablePlayers = availablePlayers/);
  assert.doesNotMatch(src, /playerUrl = src;/);
  assert.doesNotMatch(src, /playerUrl = match\[0\];/);
});

test('bug1: check-season usa redirect validado, sem fetch manual/timer solto', () => {
  const src = read('server/routes/checkSeasonRoutes.ts');
  assert.match(src, /fetchWithValidatedRedirects\(url, \{/);
  assert.match(src, /checkPrivateHost: isPrivateOrLocalHost/);
  assert.match(src, /validateUrl: isAllowedCheckSeasonUrl/);
  assert.match(src, /validateSafeUrlAsync\(candidate\.href\)/);
  assert.match(src, /isServerBlacklisted\(candidate\.href\)/);
  assert.match(src, /timeoutMs: 8000/);
  // Sem o caminho antigo: fetch direto no Location nem timer manual.
  assert.doesNotMatch(src, /fetch\(redirectedUrl/);
  assert.doesNotMatch(src, /const timeoutId = setTimeout/);
  assert.doesNotMatch(src, /redirect: "manual"/);
});

test('bug5: body cancel nos pontos streamberry/externalCatalog/mixdrop', () => {
  const streamberry = read('server/routes/streamberryRoutes.ts');
  assert.match(streamberry, /invalidateStreamberryDeadMedia\(upstream\.status, targetUrl\);\s*\n\s*try \{ await upstream\.body\?\.cancel\(\); \} catch \{\}/);
  assert.match(streamberry, /invalidateStreamberryDeadMedia\(retry\.status, targetUrl\);\s*\n\s*try \{ await retry\.body\?\.cancel\(\); \} catch \{\}/);

  const external = read('server/services/externalCatalog.ts');
  assert.match(external, /if \(res\.status < 200 \|\| res\.status >= 400\) \{ try \{ await res\.body\?\.cancel\(\); \} catch \{\} return false; \}/);
  assert.match(external, /Status fora de 2xx\/3xx: corpo não lido prende a conexão\.\s*\n\s*try \{ await res\.body\?\.cancel\(\); \} catch \{\}/);

  const mixdrop = read('server/routes/mixdrop.ts');
  assert.match(mixdrop, /logMixdropFailure\("embed", upstream\.status\); try \{ await upstream\.body\?\.cancel\(\); \} catch \{\}/);
});
