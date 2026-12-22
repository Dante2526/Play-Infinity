// Caçada 2026-12-22, item 21 (Byte/Live servidor): a sonda tem que
// sondar a mesma forma que o cliente toca (custom mesclado com catálogo
// fresco, proxy/referer/UA, embed vivo conta), 401/408/502/503 e
// transitórios de CDN são inconclusivos (nunca morte/remoção) e online
// exige segmento recente, não só playlist. Executa o fonte real de
// liveChannelProbe.ts (transpilado) e confere o wiring do Sentinela.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

function loadTsModule(relPath, extraGlobals = {}) {
  let ts;
  try {
    ts = require("typescript");
  } catch {
    return null;
  }
  const source = fs.readFileSync(path.join(ROOT, relPath), "utf-8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, {
    exports,
    console,
    URL,
    TextDecoder,
    AbortSignal,
    setTimeout,
    clearTimeout,
    process: { env: { PORT: "3000" } },
    ...extraGlobals,
  });
  return exports;
}

// Fetch global do módulo (resolveLocalProxy) é programável por teste.
let resolverFetch = async () => {
  throw new Error("resolverFetch não programado");
};
const probeMod = loadTsModule("server/services/liveChannelProbe.ts", {
  fetch: (url, opts) => resolverFetch(url, opts),
});
const liveData = loadTsModule("src/data/liveChannels.ts");

const skipIfNoTs = (t) => {
  if (!probeMod) {
    t.skip("typescript ausente (sem node_modules) — no CI esta unidade executa");
    return true;
  }
  return false;
};

describe("item 21: forma do cliente (proxy/referer/UA)", () => {
  test("externo com referer/UA ou isProxy vai pelo live-stream-proxy igual ao cliente", (t) => {
    if (skipIfNoTs(t)) return;
    assert.equal(
      probeMod.clientFormProbeUrl({
        url: "https://cdn.example.com/live.m3u8?tok=1",
        referer: "https://origem.example.com/",
        userAgent: "Agente X",
      }),
      "/api/live-stream-proxy?url=" +
        encodeURIComponent("https://cdn.example.com/live.m3u8?tok=1") +
        "&referer=" + encodeURIComponent("https://origem.example.com/") +
        "&agente=" + encodeURIComponent("Agente X")
    );
    assert.match(
      probeMod.clientFormProbeUrl({ url: "https://cdn.example.com/a.m3u8", isProxy: true }),
      /^\/api\/live-stream-proxy\?url=/
    );
    // Direto sem headers e rota interna ficam como o cliente toca.
    assert.equal(
      probeMod.clientFormProbeUrl({ url: "https://cdn.example.com/a.m3u8" }),
      "https://cdn.example.com/a.m3u8"
    );
    assert.equal(
      probeMod.clientFormProbeUrl({ url: "/api/external-channel?name=X", referer: "https://r/" }),
      "/api/external-channel?name=X"
    );
  });

  test("probeChannelServers sonda a forma do cliente, não a CDN crua", async (t) => {
    if (skipIfNoTs(t)) return;
    const probed = [];
    const res = await probeMod.probeChannelServers(
      [{ url: "https://cdn.example.com/live.m3u8", referer: "https://origem.example.com/", userAgent: "Agente X" }],
      async (url, timeout) => {
        probed.push({ url, timeout });
        return { online: true, statusCode: 200 };
      }
    );
    assert.equal(res.online, true);
    assert.match(probed[0].url, /^\/api\/live-stream-proxy\?url=/);
    assert.match(probed[0].url, /referer=/);
    assert.match(probed[0].url, /agente=/);
    assert.ok(probed[0].timeout >= 8000, "orçamento cobre a cadeia do proxy");
  });

  test("mescla custom+catálogo fresco: token/headers novos vencem a cópia salva", (t) => {
    if (skipIfNoTs(t) || !liveData) return;
    const catalogue = [{
      name: "Servidor 1",
      url: "https://cdn.example.com/live.m3u8?tok=NOVO",
      referer: "https://origem.example.com/",
      userAgent: "Agente Novo",
    }];
    const customStale = [{
      name: "Servidor 1",
      url: "https://cdn.example.com/live.m3u8?tok=VELHO",
    }];
    const merged = liveData.mergeCustomLiveServers(catalogue, customStale);
    assert.equal(merged[0].url, "https://cdn.example.com/live.m3u8?tok=NOVO");
    assert.equal(merged[0].referer, "https://origem.example.com/");
    // E a sonda dessa lista efetiva usa proxy+referer/UA frescos.
    assert.match(probeMod.clientFormProbeUrl(merged[0]), /tok%3DNOVO/);
    assert.match(probeMod.clientFormProbeUrl(merged[0]), /agente=Agente%20Novo/);
  });
});

describe("item 21: transitório de CDN nunca é morte", () => {
  test("401/403/408/429/500/502/503/504 e rede são inconclusivos; 404 é conclusivo", async (t) => {
    if (skipIfNoTs(t)) return;
    for (const status of [401, 403, 408, 429, 500, 502, 503, 504]) {
      const res = await probeMod.probeChannelServers(
        [{ url: "https://cdn.example.com/live.m3u8" }],
        async () => ({ online: false, statusCode: status })
      );
      assert.equal(res.online, false, `HTTP ${status}`);
      assert.equal(res.inconclusive, true, `HTTP ${status} inconclusivo, não morte`);
      assert.equal(res.statusCode, status);
    }
    const network = await probeMod.probeChannelServers(
      [{ url: "https://cdn.example.com/live.m3u8" }],
      async () => ({ online: false, statusCode: 0, error: "fetch failed" })
    );
    assert.equal(network.inconclusive, true, "erro de rede transitório é inconclusivo");

    const dead = await probeMod.probeChannelServers(
      [{ url: "https://cdn.example.com/live.m3u8" }],
      async () => ({ online: false, statusCode: 404 })
    );
    assert.equal(dead.online, false);
    assert.equal(dead.inconclusive, undefined, "404 segue morte conclusiva");

    // Mix morto conclusivo + transitório = inconclusivo (não remove).
    const mixed = await probeMod.probeChannelServers(
      [
        { url: "https://a.example.com/live.m3u8" },
        { url: "https://b.example.com/live.m3u8" },
      ],
      async (url) => url.includes("a.example")
        ? { online: false, statusCode: 404 }
        : { online: false, statusCode: 503 }
    );
    assert.equal(mixed.inconclusive, true);

    // Xtream pulado (provedor fora) + resto morto = inconclusivo:
    // a alternativa não sondada pode tocar quando o provedor voltar.
    const skipped = await probeMod.probeChannelServers(
      [
        { url: "/api/iptv/123" },
        { url: "https://cdn.example.com/live.m3u8" },
      ],
      async () => ({ online: false, statusCode: 404 }),
      true
    );
    assert.equal(skipped.online, false);
    assert.equal(skipped.inconclusive, true);
    assert.equal(skipped.reason, "provider-down-skip");
  });

  test("502 agregado do resolver local é conclusivo; 502/503 sem veredito é inconclusivo", async (t) => {
    if (skipIfNoTs(t)) return;
    const neverProbe = async () => { throw new Error("não deveria sondar alvo"); };

    // Nosso resolver sondou todas as fontes em profundidade: success:false.
    resolverFetch = async () => ({
      ok: false, status: 502,
      json: async () => ({ success: false, error: "sem fontes utilizáveis" }),
    });
    const aggregated = await probeMod.probeChannelServers(
      [{ url: "/api/external-channel?name=X" }], neverProbe
    );
    assert.equal(aggregated.online, false);
    assert.equal(aggregated.inconclusive, undefined, "502 agregado do resolver é veredito");
    assert.equal(aggregated.statusCode, 502);

    // 502 de gateway/nginx (sem corpo do resolver) não prova nada.
    resolverFetch = async () => ({
      ok: false, status: 502,
      json: async () => { throw new Error("html"); },
    });
    const gateway = await probeMod.probeChannelServers(
      [{ url: "/api/external-channel?name=X" }], neverProbe
    );
    assert.equal(gateway.inconclusive, true, "502 sem veredito do resolver é inconclusivo");

    resolverFetch = async () => ({
      ok: false, status: 503,
      json: async () => ({ success: false, error: "indisponível" }),
    });
    const unavailable = await probeMod.probeChannelServers(
      [{ url: "/api/external-channel?name=X" }], neverProbe
    );
    assert.equal(unavailable.inconclusive, true, "503 do resolver é inconclusivo");

    resolverFetch = async () => ({
      ok: false, status: 404,
      json: async () => ({ success: false, error: "Fonte não encontrada" }),
    });
    const absent = await probeMod.probeChannelServers(
      [{ url: "/api/saimo-source?channel=x&source=1" }], neverProbe
    );
    assert.equal(absent.inconclusive, undefined, "404 do saimo-source é fonte ausente");
  });

  test("alvo resolvido do proxy local é sondado (proxy assinado, como o cliente)", async (t) => {
    if (skipIfNoTs(t)) return;
    resolverFetch = async (url) => {
      assert.match(String(url), /^http:\/\/127\.0\.0\.1:3000\/api\/external-channel/);
      return {
        ok: true, status: 200,
        json: async () => ({ success: true, url: "/api/live-stream-proxy?tok=abc&referer=r" }),
      };
    };
    const probed = [];
    const res = await probeMod.probeChannelServers(
      [{ url: "/api/external-channel?name=X" }],
      async (url) => { probed.push(url); return { online: true, statusCode: 200 }; }
    );
    assert.equal(res.online, true);
    assert.deepEqual(probed, ["/api/live-stream-proxy?tok=abc&referer=r"]);
  });
});

describe("item 21: embed custom vivo conta", () => {
  test("HLS morto + embed vivo = online; embed negado = inconclusivo; stub = morto", async (t) => {
    if (skipIfNoTs(t)) return;
    const servers = [
      { url: "https://cdn.example.com/live.m3u8" },
      { url: "https://embed.example.com/canal", isEmbed: true },
    ];
    const deadHls = async () => ({ online: false, statusCode: 404 });

    const saved = await probeMod.probeChannelServers(servers, deadHls, false, {
      probeEmbed: async () => ({ online: true, statusCode: 200 }),
    });
    assert.equal(saved.online, true, "embed vivo salva o canal");

    const denied = await probeMod.probeChannelServers(servers, deadHls, false, {
      probeEmbed: async () => ({
        online: false, inconclusive: true, reason: "embed-denied", statusCode: 403,
      }),
    });
    assert.equal(denied.online, false);
    assert.equal(denied.inconclusive, true, "embed negado nunca remove");

    const stub = await probeMod.probeChannelServers(servers, deadHls, false, {
      probeEmbed: async () => ({ online: false, statusCode: 200, error: "Embed sem player" }),
    });
    assert.equal(stub.online, false);
    assert.equal(stub.inconclusive, undefined, "todas as alternativas mortas = morto");
  });

  test("embed-only: vivo online, negado inconclusivo, sem probe injetado unknown", async (t) => {
    if (skipIfNoTs(t)) return;
    const only = [{ url: "https://embed.example.com/canal", isEmbed: true }];
    const neverProbe = async () => { throw new Error("não deveria sondar HLS"); };

    const alive = await probeMod.probeChannelServers(only, neverProbe, false, {
      probeEmbed: async () => ({ online: true, statusCode: 200 }),
    });
    assert.equal(alive.online, true);

    const denied = await probeMod.probeChannelServers(only, neverProbe, false, {
      probeEmbed: async () => ({
        online: false, inconclusive: true, reason: "embed-denied", statusCode: 403,
      }),
    });
    assert.equal(denied.inconclusive, true);
    assert.equal(denied.unknown, undefined);

    const unprobed = await probeMod.probeChannelServers(only, neverProbe);
    assert.equal(unprobed.unknown, true, "sem probe de embed: unknown, nunca online/morto");
  });
});

describe("item 21: online exige segmento recente", () => {
  const mediaPlaylist = (segments, extra = "") =>
    "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:100\n" + extra +
    segments.map((s) => `#EXTINF:6.0,\n${s}\n`).join("");
  const tsBytes = () => {
    const buf = new Uint8Array(376);
    buf[0] = 0x47; buf[188] = 0x47;
    return buf;
  };
  const fakeFetch = (routes) => async (url) => {
    const key = String(url);
    for (const [pattern, make] of routes) {
      if (key.includes(pattern)) return make();
    }
    return new Response("not found", { status: 404 });
  };

  test("playlist viva + segmento TS recente vivo = online", async (t) => {
    if (skipIfNoTs(t)) return;
    const res = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["live.m3u8", () => new Response(mediaPlaylist(["seg100.ts", "seg101.ts"]), { status: 200 })],
        ["seg101.ts", () => new Response(tsBytes(), { status: 206, headers: { "content-type": "video/mp2t" } })],
      ]) }
    );
    assert.equal(res.online, true);
  });

  test("playlist viva + segmentos 404 = morto; segmento 502 = inconclusivo", async (t) => {
    if (skipIfNoTs(t)) return;
    const dead = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["live.m3u8", () => new Response(mediaPlaylist(["seg100.ts"]), { status: 200 })],
      ]) }
    );
    assert.equal(dead.online, false);
    assert.equal(dead.inconclusive, undefined, "segmento 404 em todas as recentes é morte");
    assert.equal(dead.statusCode, 404);

    const transient = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["live.m3u8", () => new Response(mediaPlaylist(["seg100.ts"]), { status: 200 })],
        ["seg100.ts", () => new Response("bad gateway", { status: 502 })],
      ]) }
    );
    assert.equal(transient.online, false);
    assert.equal(transient.inconclusive, true, "segmento 502 é transitório, não morte");
  });

  test("playlist 503 inconclusiva; 200 HTML morto; ENDLIST stale inconclusivo", async (t) => {
    if (skipIfNoTs(t)) return;
    const unavailable = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: async () => new Response("oops", { status: 503 }) }
    );
    assert.equal(unavailable.inconclusive, true);

    const html = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: async () => new Response("<html>login</html>", { status: 200 }) }
    );
    assert.equal(html.online, false);
    assert.equal(html.inconclusive, undefined);

    const ended = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["live.m3u8", () => new Response(mediaPlaylist(["seg1.ts"], "") + "#EXT-X-ENDLIST\n", { status: 200 })],
      ]) }
    );
    assert.equal(ended.inconclusive, true);
    assert.equal(ended.reason, "stale");
  });

  test("master: primeira variante morta não mata se outra toca", async (t) => {
    if (skipIfNoTs(t)) return;
    const master =
      "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n" +
      "#EXT-X-STREAM-INF:BANDWIDTH=2000000\nhigh.m3u8\n";
    const res = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/master.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["master.m3u8", () => new Response(master, { status: 200 })],
        ["low.m3u8", () => new Response("gone", { status: 404 })],
        ["high.m3u8", () => new Response(mediaPlaylist(["seg9.ts"]), { status: 200 })],
        ["seg9.ts", () => new Response(tsBytes(), { status: 200 })],
      ]) }
    );
    assert.equal(res.online, true);
  });

  test("chave AES morta não declara online; chave 403 é inconclusiva", async (t) => {
    if (skipIfNoTs(t)) return;
    const playlist = mediaPlaylist(
      ["seg1.ts"],
      '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n'
    );
    const deadKey = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["live.m3u8", () => new Response(playlist, { status: 200 })],
        ["seg1.ts", () => new Response(new Uint8Array(64).fill(7), { status: 200 })],
      ]) }
    );
    assert.equal(deadKey.online, false);
    assert.equal(deadKey.inconclusive, undefined, "chave 404 é morte conclusiva");

    const forbiddenKey = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["live.m3u8", () => new Response(playlist, { status: 200 })],
        ["key.bin", () => new Response("no", { status: 403 })],
        ["seg1.ts", () => new Response(new Uint8Array(64).fill(7), { status: 200 })],
      ]) }
    );
    assert.equal(forbiddenKey.inconclusive, true, "chave 403 é anti-bot inconclusivo");

    // Chave viva + segmento cifrado (sem magic) = online.
    const encrypted = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: fakeFetch([
        ["live.m3u8", () => new Response(playlist, { status: 200 })],
        ["key.bin", () => new Response(new Uint8Array(16).fill(3), { status: 200 })],
        ["seg1.ts", () => new Response(new Uint8Array(256).fill(7), { status: 200 })],
      ]) }
    );
    assert.equal(encrypted.online, true);
  });

  test("forma proxy: playlist e segmento relativos vão via 127.0.0.1 (sem hairpin)", async (t) => {
    if (skipIfNoTs(t)) return;
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      if (String(url).includes("tok=playlist")) {
        return new Response(
          mediaPlaylist(["/api/live-stream-proxy?tok=segmento&is_segment=true"]),
          { status: 200 }
        );
      }
      return new Response(tsBytes(), { status: 200 });
    };
    const res = await probeMod.probeLivePlaylistUrl(
      "/api/live-stream-proxy?tok=playlist", 5000, { fetchImpl }
    );
    assert.equal(res.online, true);
    assert.ok(seen.every((u) => u.startsWith("http://127.0.0.1:3000/")), seen.join(","));
  });

  test("redirect para IP privado é bloqueado conclusivo (anti-SSRF)", async (t) => {
    if (skipIfNoTs(t)) return;
    const res = await probeMod.probeLivePlaylistUrl(
      "https://cdn.example.com/live.m3u8", 5000,
      { fetchImpl: async () => new Response(null, {
          status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" },
        }) }
    );
    assert.equal(res.online, false);
    assert.equal(res.inconclusive, undefined);
    assert.match(res.error, /Bloqueado/);
  });
});

describe("item 21: wiring do Sentinela (mescla fresca em todos os irmãos)", () => {
  const sentinel = fs.readFileSync(
    path.join(ROOT, "server", "services", "adminSentinel.ts"), "utf-8"
  );

  test("servidores efetivos via mergeCustomLiveServers + identidade pré-rename", () => {
    assert.match(sentinel, /function effectiveLiveServers\(/);
    assert.match(sentinel, /mergeCustomLiveServers\(/);
    assert.match(sentinel, /liveChannelNameFromExternalId\(customId\)/);
    assert.match(sentinel, /liveChannelIdentityKey\(ch\.name\)/);
    // Nenhum irmão sonda/conta a cópia custom crua substituindo o
    // catálogo (o lookup dentro de effectiveLiveServers é a mescla).
    assert.doesNotMatch(
      sentinel,
      /customServersMap\[ch\.id\][\s\S]{0,160}:\s*ch\.servers/,
      "custom cru não substitui o catálogo em nenhum caminho"
    );
    assert.doesNotMatch(
      sentinel,
      /opts\.customServersMap\[ch\.id\] && opts\.customServersMap\[ch\.id\]\.length > 0/,
      "re-sondagem pré-remoção também usa a lista efetiva"
    );
  });

  test("bateria, retentativa, pré-remoção e diferida usam sonda composta + embed", () => {
    const calls = sentinel.match(/probeChannelServers\([^)]*probeByteSignal[^)]*probeChannelOptions\)/g) || [];
    assert.ok(calls.length >= 4, `esperava >=4 chamadas compostas, achei ${calls.length}`);
    assert.match(sentinel, /async function probeByteSignal\(/);
    assert.match(sentinel, /probeLivePlaylistUrl\(url, timeoutMs/);
    assert.match(sentinel, /probeEmbedPlayer\(url\)/);
    assert.match(sentinel, /reason: result\.status === "denied" \? "embed-denied"/);
    // Embed-only é sondável na bateria e na pré-remoção.
    assert.doesNotMatch(sentinel, /servers\.some\(\(s\) => s\.url && !s\.isEmbed\)/);
    assert.doesNotMatch(sentinel, /servers\.some\(\(s\) => s\.url && !\(s as any\)\.isEmbed\)/);
  });

  test("re-sondagem diferida re-resolve catálogo/custom frescos", () => {
    assert.match(sentinel, /freshById/);
    assert.match(sentinel, /effectiveLiveServers\(ch, customServersMap\)/);
    assert.match(sentinel, /Canal fora do catálogo fresco/);
  });

  test("guarda anti-catástrofe conta pela mesma lista efetiva", () => {
    assert.match(
      sentinel,
      /channelSourceInfo\(effectiveLiveServers\(ch, customServersMap\)\)\.key/
    );
  });
});
