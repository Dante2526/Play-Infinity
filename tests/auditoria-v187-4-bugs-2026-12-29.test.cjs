const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

test("upload HQ: createWriteStream com listener error, drain/end rejeitam, 500 honesto", () => {
  const s = read("server/routes/hqRoutes.ts");
  assert.match(s, /out\.on\("error", \(err\) => \{ writeError = err; \}\)/);
  assert.match(s, /waitDrain/);
  assert.match(s, /HQ_LIBRARY_ERROR", "Erro interno ao gravar o upload\."/);
  assert.doesNotMatch(s, /out\.once\("drain", resolve\)/);
});

test("probeLiveStreamUrl: externa e mpd com redirect validado anti-SSRF", () => {
  const s = read("server/routes/iptv.ts");
  assert.match(s, /isInternalLoopback[\s\S]*fetchWithValidatedRedirects\(urlToProbe/);
  assert.match(s, /fetchWithValidatedRedirects\(data\.mpd_url/);
  assert.doesNotMatch(s, /const response = await fetch\(urlToProbe/);
  assert.doesNotMatch(s, /const mpdRes = await fetch\(data\.mpd_url/);
});

test("HQ/mangá: biblioteca local servida com fontes fora e sem 500 falso", () => {
  const s = read("server/routes/hqRoutes.ts");
  assert.match(s, /const localOnly = library\.listItems\("comics"\)/);
  assert.match(s, /const localOnly = library\.listItems\("manga"\)/);
  assert.match(s, /const localOnly = library\.search\(q, "manga"\)/);
  assert.match(s, /enabledReasons\.find/);
  assert.doesNotMatch(s, /handleError\(res, mangaEnabledOf\(req\) \? mangaResult\.reason : jonResult\.reason\)/);
});

test("bodies cancelados em redirect/erro e Location malformado vira upstream", () => {
  const hq = read("server/services/hqProviders.ts");
  assert.match(hq, /redirecionou com Location inválido/);
  assert.ok(hq.includes("await response.body?.cancel?.()"));
  const watch = read("server/routes/watchplayerRoutes.ts");
  assert.ok(watch.includes("await signRes.body?.cancel?.()"));
  const ani = read("server/routes/anidigitalRoutes.ts");
  assert.ok(ani.split("await upstream.body?.cancel?.()").length - 1 >= 2);
});
