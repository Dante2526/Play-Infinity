// Guardas determinísticas (sem rede, sem esbuild): auto-mute só em
// NotAllowedError, Range nunca em manifesto/206 nunca invalida,
// token Watch absoluto com origin validado, playerFrameUrl em todo
// postMessage de erro (janela de transição <3s do modal).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r+/g, "");

// Extrai uma função exportada pura e avalia (helpers sem dependências).
function extractFn(src, name) {
  const start = src.indexOf(`export function ${name}`);
  assert.ok(start >= 0, `função ${name} não encontrada`);
  let i = src.indexOf("{", start), depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) {
      const code = src.slice(start, j + 1).replace(/^export /, "")
        .replace(/\(([^)]*)\)\s*:\s*[\w<>| ]+\{/, (m, params) =>
          `(${params.split(",").map((x) => x.split(":")[0].trim().replace("?","")).join(", ")}) {`);
      return eval(`(${code.replace(`function ${name}`, `function ${name}`)})`);
    }
  }
  throw new Error(`função ${name} sem fechamento`);
}

test("byse: auto-mute só NotAllowedError, applySeek usa activeHls", () => {
  const s = read("server/services/byse/core.ts");
  assert.match(s, /function playOrMutedFallback\(\)/);
  assert.match(s, /err\.name !== "NotAllowedError"/);
  // muted=true só no fallback e no comando MUTE explícito
  assert.equal((s.match(/v\.muted = true/g) || []).length, 2);
  assert.match(s, /if \(activeHls && Math\.abs\(\(v\.currentTime \|\| 0\) - safeTarget\) < 3\)/);
  assert.doesNotMatch(s, /typeof hls !== "undefined"/);
});

test("byse: replay pós-fim não renova pro fim; seek deferido rearma", () => {
  const s = read("server/services/byse/core.ts");
  assert.match(s, /pausedPosition >= v\.duration - 5/);
  assert.match(s, /addEventListener\("ended"[\s\S]{0,300}pausedAt = null; pausedPosition = 0/);
  // Pausa longa: seek com desiredPaused NÃO limpa pausedAt (senão o
  // resume renovava pro fim); só atualiza a posição pausada. Sem
  // pausa desejada, limpa. Mesmo contrato no SEEK.
  assert.match(s, /d\.type === "SEEK_ABSOLUTE"[\s\S]{0,300}if \(!desiredPaused\) pausedAt = null; pausedPosition = d\.time/);
  assert.match(s, /d\.type === "SEEK" &&[\s\S]{0,300}if \(!desiredPaused\) pausedAt = null; pausedPosition = d\.targetTime/);
  assert.ok((s.match(/appliedInitial = false/g) || []).length >= 3); // declaração + SEEK + SEEK_ABSOLUTE
  assert.match(s, /initialSeek >= 0/);
});

test("nenhum wrapper força mute em catch cego de play()", () => {
  const files = [
    "server/services/byse/core.ts", "server/routes/saimoRoutes.ts",
    "server/routes/watchplayerRoutes.ts", "server/routes/nativePlayerRoutes.ts",
    "server/routes/streamtapeRoutes.ts", "server/routes/animeStreamRoutes.ts",
    "server/routes/mixdrop.ts", "server/routes/myembedRoutes.ts",
    "server/services/streamberryResolver.ts", "server/services/anidigitalResolver.ts",
  ];
  for (const f of files) {
    const s = read(f);
    for (const m of s.matchAll(/\.catch\(function\((\w*)\)\s*\{([\s\S]{0,240}?)\bmuted = true/g)) {
      assert.ok(m[1], `${f}: catch cego força mute`);
      assert.match(m[2], /NotAllowedError/, `${f}: mute sem checar NotAllowedError`);
    }
  }
});

test("range: manifesto nunca recebe Range (streamberry/anidigital)", () => {
  const sb = extractFn(read("server/routes/streamberryRoutes.ts"), "streamberryUpstreamRangeHeader");
  const ad = extractFn(read("server/routes/anidigitalRoutes.ts"), "anidigitalUpstreamRangeHeader");
  for (const fn of [sb, ad]) {
    assert.equal(fn("https://cdn.example/master.m3u8?sig=x", "bytes=0-0"), undefined);
    assert.equal(fn("https://cdn.example/playlist.m3u", "bytes=0-0"), undefined);
    assert.equal(fn("https://cdn.example/seg.ts", "bytes=0-99"), "bytes=0-99");
    assert.equal(fn("https://cdn.example/seg.ts", undefined), undefined);
  }
  for (const f of ["server/routes/streamberryRoutes.ts", "server/routes/anidigitalRoutes.ts"]) {
    assert.doesNotMatch(read(f), /\.Range = req\.headers\.range/);
    assert.match(read(f), /status === 206[\s\S]{0,400}fetchUpstream\(false\)/);
  }
  // peek de probe truncado
  const peek = extractFn(read("server/routes/streamberryRoutes.ts"), "isStreamberryManifestPeek");
  assert.equal(peek("#"), true);
  assert.equal(peek("#EXTM3U\n#EXTINF:6,"), true);
  assert.equal(peek("#EXTINF:6,"), false);
  // byse-stream idem
  const byse = read("server/routes/byseRoutes.ts");
  assert.match(byse, /includeRange && range && !\/\\\.m3u8/);
  assert.match(byse, /upstream\.status !== 206\) invalidateByseStream/);
});

test("206 nunca invalida cache (streamberry/anidigital)", () => {
  const sb = read("server/routes/streamberryRoutes.ts");
  assert.match(sb, /function invalidateStreamberryDeadMedia[\s\S]{0,200}if \(status === 206\) return;/);
  const ad = read("server/routes/anidigitalRoutes.ts");
  for (const m of ad.matchAll(/invalidateAnidigitalByMediaUrl\(targetUrl, (?:upstream|retry)\.status\)/g)) {
    const before = ad.slice(Math.max(0, m.index - 260), m.index);
    assert.ok(/!== 206/.test(before), "invalidação sem guarda 206");
  }
});

test("watch: origin validado por allowlist, token absoluto no JSON", () => {
  const derive = extractFn(read("server/services/watchHlsProxy.ts"), "deriveWatchRequestOrigin");
  assert.equal(derive("play-infinity.stream", "https", "http"), "https://play-infinity.stream");
  assert.equal(derive("www.play-infinity.stream", "https"), "https://www.play-infinity.stream");
  assert.equal(derive("localhost:5173", undefined, "http"), "http://localhost:5173");
  assert.equal(derive("evil.example.com", "https"), "");
  assert.equal(derive("play-infinity.stream.evil.com", "https"), "");
  assert.equal(derive('x";alert(1)', "https"), "");
  assert.equal(derive("", "https"), "");
  // callers passam origin
  assert.match(read("server/routes/watchplayerRoutes.ts"), /deepRewriteWatchStreamUrls\(signData, \{ page: targetUrl, origin: requestOrigin \}\)/);
  assert.match(read("server/routes/iptv.ts"), /origin: deriveWatchRequestOrigin\(/);
  assert.match(read("server/services/watchHlsProxy.ts"), /watchHlsProxyUrl\(\{ u: clean, p: ctx\.page \}, ctx\.origin\)/);
});

test("todo postMessage de erro carrega playerFrameUrl", () => {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  for (const file of walk(path.join(root, "server")).filter((f) => f.endsWith(".ts"))) {
    const s = fs.readFileSync(file, "utf8").replace(/\r+/g, "");
    for (const m of s.matchAll(/type:\s*["']WATCHPLAY_(?:UNAVAILABLE|ERROR)["']/g)) {
      const window = s.slice(m.index, m.index + 320);
      // playerErrorPage injeta payload.playerFrameUrl dinamicamente;
      // byseRoutes só acrescenta byseExhausted ao objeto do core (que já tem).
      if (file.endsWith("playerErrorPage.ts") || file.endsWith("byseRoutes.ts")) continue;
      assert.match(window, /playerFrameUrl/, `${path.relative(root, file)}: erro sem playerFrameUrl perto de ${window.slice(0, 80)}`);
    }
  }
  assert.match(read("server/services/playerErrorPage.ts"), /payload\.playerFrameUrl = window\.location\.href/);
  const wp = read("server/routes/watchplayerRoutes.ts");
  for (const reason of ["no_sources", "timeout_no_stream", "video_playback_error",
    "av_sync_persistent_freeze", "art_error", "cdn_404", "stream_error"]) {
    assert.match(wp, new RegExp(`reason: "${reason}", playerFrameUrl: window\\.location\\.href`));
  }
});

test("saimo: manifesto extensionless octet-stream 206 é peeked e rebuscado", () => {
  const s = read("server/routes/saimoRoutes.ts");
  const peek = extractFn(s, "isSaimoManifestPeek");
  assert.equal(peek("#"), true);
  assert.equal(peek("#EXTM3U\n#EXT-X-VERSION:3"), true);
  assert.equal(peek("\x00\x00\x00\x18ftypmp42"), false);
  assert.match(s, /isSaimoManifestPeek\(peekBuf\.toString\("utf-8"\)\)/);
  assert.match(s, /peekLen <= 8192/);
});
