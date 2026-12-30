// Pré-busca do próximo episódio (legenda/foto) + coleta da telemetria
// de transição. Lógica pura REAL de produção via _prod-extract.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

const sync = loadProduction("src/utils/subtitleSync.ts", ["serverProvidesOwnSubtitle"]);
const prefetch = loadProduction(
  "src/services/nextEpisodePrefetch.ts",
  ["decideNextEpisodePrefetch", "audioFromPriority"],
  { serverProvidesOwnSubtitle: sync.serverProvidesOwnSubtitle },
);
const shared = loadProduction("src/services/playTelemetryShared.ts", [
  "PLAY_TELEMETRY_SERVERS",
  "TRANSITION_BUCKETS",
  "TRANSITION_BUCKET_MIDPOINT_SEC",
  "TRANSITION_OUTCOMES",
  "TRANSITION_TELEMETRY_SERVERS",
  "normalizeTransitionTelemetryEvent",
  "emptyTransitionDayAggregate",
  "emptyPlayDayAggregate",
  "nonNegInt",
  "sanitizeTransitionDayAggregate",
  "sanitizePlayDayAggregate",
  "applyPlayTelemetryEvent",
  "mergePlayDayAggregates",
  "transitionAvgSec",
  "summarizeTransitions",
  "summarizePlayDay",
  "PLAY_START_BUCKETS",
  "PLAY_BUCKET_MIDPOINT_SEC",
  "PLAY_WORST_SERVER_MIN_ATTEMPTS",
]);

describe("pré-busca do próximo episódio: decisão", () => {
  const base = {
    sourcePrepared: true,
    online: true,
    visible: true,
    subtitleWanted: true,
    selectedServerKey: "srv_byse",
    selectedAudio: "dub",
  };

  test("fonte confirmada + dublado + legenda ligada: pré-busca legenda e foto", () => {
    assert.deepEqual(prefetch.decideNextEpisodePrefetch(base), { subtitle: true, image: true });
  });

  test("sem fonte confirmada não pré-busca à toa", () => {
    assert.deepEqual(
      prefetch.decideNextEpisodePrefetch({ ...base, sourcePrepared: false }),
      { subtitle: false, image: false },
    );
  });

  test("baixado/offline/aba oculta: sem rede", () => {
    for (const extra of [{ downloaded: true }, { online: false }, { visible: false }]) {
      assert.deepEqual(
        prefetch.decideNextEpisodePrefetch({ ...base, ...extra }),
        { subtitle: false, image: false },
      );
    }
  });

  test("economia de dados/2G respeitada como na preparação", () => {
    for (const extra of [{ saveData: true }, { effectiveType: "2g" }, { effectiveType: "slow-2g" }]) {
      assert.deepEqual(
        prefetch.decideNextEpisodePrefetch({ ...base, ...extra }),
        { subtitle: false, image: false },
      );
    }
    assert.equal(prefetch.decideNextEpisodePrefetch({ ...base, effectiveType: "4g" }).subtitle, true);
  });

  test("hardsub/embutida do servidor escolhido: externa nunca sobrepõe", () => {
    // Legendado genérico (Byse) = áudio original: externa PT auto-liga
    // e pré-busca (Near, 2026-12-30). Saimo legendado tem faixa PT.
    assert.deepEqual(
      prefetch.decideNextEpisodePrefetch({ ...base, selectedAudio: "leg" }),
      { subtitle: true, image: true },
    );
    assert.deepEqual(
      prefetch.decideNextEpisodePrefetch({ ...base, selectedServerKey: "srv_saimo_hls", selectedAudio: "leg" }),
      { subtitle: false, image: true },
    );
    // AnimesDigital sem dublado confirmado: conservador, sem externa.
    assert.equal(
      prefetch.decideNextEpisodePrefetch({
        ...base, selectedServerKey: "srv_anidigital", selectedAudio: "unknown",
      }).subtitle,
      false,
    );
    // AnimesDigital dublado confirmado: externa pode pré-buscar.
    assert.equal(
      prefetch.decideNextEpisodePrefetch({
        ...base, selectedServerKey: "srv_anidigital", selectedAudio: "dub",
      }).subtitle,
      true,
    );
  });

  test("usuário não usa legenda: só foto", () => {
    assert.deepEqual(
      prefetch.decideNextEpisodePrefetch({ ...base, subtitleWanted: false }),
      { subtitle: false, image: true },
    );
  });

  test("audioFromPriority mapeia hints", () => {
    assert.equal(prefetch.audioFromPriority(0), "dub");
    assert.equal(prefetch.audioFromPriority(2), "leg");
    assert.equal(prefetch.audioFromPriority(1), "unknown");
    assert.equal(prefetch.audioFromPriority(undefined), "unknown");
  });
});

describe("telemetria de transição: normalização sem dado pessoal", () => {
  test("descarta título/usuário/posição e valida faixa/desfecho", () => {
    assert.deepEqual(
      shared.normalizeTransitionTelemetryEvent({
        kind: "transition", server: "srv_byse", bucket: "1-3s",
        prepared: true, outcome: "playing",
        title: "Série Secreta", userEmail: "a@b.com", positionSec: 42, exactMs: 2100,
      }),
      { kind: "transition", server: "srv_byse", bucket: "1-3s", prepared: true, outcome: "playing" },
    );
    assert.equal(shared.normalizeTransitionTelemetryEvent({
      kind: "transition", server: "srv_byse", bucket: "2100ms", outcome: "playing",
    }), null);
    assert.equal(shared.normalizeTransitionTelemetryEvent({
      kind: "transition", server: "srv_byse", bucket: "1-3s", outcome: "talvez",
    }), null);
    assert.equal(shared.normalizeTransitionTelemetryEvent({
      kind: "transition", server: "https://evil.example", bucket: "1-3s", outcome: "playing",
    }), null);
    // Servidor srv_* desconhecido vira "outro" (teto de chaves).
    assert.equal(shared.normalizeTransitionTelemetryEvent({
      kind: "transition", server: "srv_novo123", bucket: "<1s", outcome: "playing",
    }).server, "srv_outro");
    // Download é servidor legítimo da troca.
    assert.equal(shared.normalizeTransitionTelemetryEvent({
      kind: "transition", server: "srv_download", bucket: "<1s", outcome: "playing",
    }).server, "srv_download");
  });

  test("agrega faixa/servidor/preparado e resume p/ o painel", () => {
    const agg = shared.emptyPlayDayAggregate();
    const now = 1_700_000_000_000;
    const ev = (server, bucket, prepared, outcome = "playing") =>
      shared.applyPlayTelemetryEvent(agg, { kind: "transition", server, bucket, prepared, outcome }, now);
    ev("srv_byse", "1-3s", true);
    ev("srv_byse", "3-6s", true);
    ev("srv_mixdrop", "10-20s", false);
    ev("srv_mixdrop", ">20s", false, "error");
    const summary = shared.summarizePlayDay(agg, "2026-12-17");
    assert.equal(summary.transitions.total, 4);
    assert.equal(summary.transitions.prepared, 2);
    assert.equal(summary.transitions.preparedRate, 50);
    assert.equal(summary.transitions.outcomes.playing, 3);
    assert.equal(summary.transitions.outcomes.error, 1);
    assert.ok(summary.transitions.avgSec > 0);
    const byse = summary.transitions.servers.find((s) => s.key === "srv_byse");
    assert.equal(byse.total, 2);
    assert.equal(byse.prepared, 2);
    assert.equal(byse.label, "BYSE");
    // Transição não contamina plays/falha do Byte.
    assert.equal(summary.plays, 0);
  });

  test("merge/sanitize preservam transições e teto de chaves", () => {
    const a = shared.emptyPlayDayAggregate();
    const b = shared.emptyPlayDayAggregate();
    shared.applyPlayTelemetryEvent(a, { kind: "transition", server: "srv_vip", bucket: "<1s", prepared: true, outcome: "playing" }, 1);
    shared.applyPlayTelemetryEvent(b, { kind: "transition", server: "srv_vip", bucket: "6-10s", prepared: false, outcome: "playing" }, 2);
    const merged = shared.mergePlayDayAggregates(a, b);
    assert.equal(merged.transitions.total, 2);
    assert.equal(merged.transitions.servers.srv_vip.total, 2);
    // Agregado antigo sem transitions (doc anterior) sanitiza p/ zero.
    const legacy = shared.sanitizePlayDayAggregate({ ok: 3, servers: {}, buckets: {} });
    assert.equal(legacy.transitions.total, 0);
    // Chave estranha no doc não volta.
    const dirty = shared.sanitizeTransitionDayAggregate({
      total: 5, prepared: 99,
      servers: { srv_evil: { total: 5 }, srv_vip: { total: 2, prepared: 5, buckets: { "1-3s": 2, hack: 9 } } },
    });
    assert.equal(dirty.prepared, 5);
    assert.equal(dirty.servers.srv_evil, undefined);
    assert.equal(dirty.servers.srv_vip.prepared, 2);
    assert.equal(dirty.servers.srv_vip.buckets.hack, undefined);
  });
});

describe("wiring: preparação pré-busca, troca consome, descarte junto", () => {
  const modal = read("src/components/VideoPlayerModal.tsx");
  const lookup = read("src/hooks/useSubtitleLookup.ts");

  test("prepare com fonte confirmada dispara pré-busca legenda+foto w780", () => {
    assert.match(modal, /decideNextEpisodePrefetch\(\{/);
    assert.match(modal, /prefetchSubtitleLookup\(\{ tmdbId: numericId, season: target\.season, episode: target\.episode \}\)/);
    assert.match(modal, /prefetchTransitionImage\(coverImageUrl\)/);
    assert.match(modal, /image\.tmdb\.org\/t\/p\/w780\$\{targetEp\.still_path\}/);
    // Sem fonte (result.selected vazio) retorna antes da pré-busca.
    assert.match(modal, /if \(!result\.selected\) \{[\s\S]*?return;\s*\}/);
    // Baixado/offline nem prepara (logo, sem rede de pré-busca).
    assert.match(modal, /getOfflineEpisodeIndex\(Number\(id\)\)\[target\.season\]\?\.includes\(target\.episode\)\) return;/);
  });

  test("troca consome cache da legenda; retry manual ignora", () => {
    assert.match(lookup, /export function prefetchSubtitleLookup/);
    assert.match(lookup, /cachedSubtitleLookup\(targetTmdbId, season, episode\)/);
    assert.match(lookup, /const prefetched = !forceRefresh && isSeries/);
    // VTT aquecido no cache HTTP junto do lookup.
    assert.match(lookup, /fetch\(first, \{ priority: "low" \}/);
  });

  test("troca manual de servidor/seek/fechar descartam plano e pré-busca", () => {
    assert.match(modal, /Troca manual de servidor\/alvo: plano e pré-busca caem juntos/);
    assert.ok((modal.match(/discardNextPrefetch\(\);/g) || []).length >= 4);
    assert.match(modal, /clearSubtitlePrefetch\(pre\.tmdbId, pre\.season, pre\.episode\)/);
    assert.match(modal, /clearTransitionImagePrefetch\(pre\.imageUrl\)/);
  });

  test("telemetria sai no finishTransition e lê no Byte", () => {
    assert.match(modal, /sendTransitionTelemetry\(detail\)/);
    const client = read("src/services/playTelemetry.ts");
    assert.match(client, /kind: "transition"/);
    assert.match(client, /\/api\/play-telemetry/);
    const server = read("server/services/playTelemetry.ts");
    assert.match(server, /normalizeTransitionTelemetryEvent\(raw\)/);
    assert.match(server, /day\.transitions = transitions/);
    const widget = read("src/components/AdminMascotWidget.tsx");
    assert.match(widget, /Trocas de episódio hoje/);
    assert.match(widget, /playHealth\.transitions/);
  });
});
