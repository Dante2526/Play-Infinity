// Near, 2026-12-30: "a versão legendada já vem com legendas ligadas".
// Legendado genérico (áudio original) liga a externa PT sozinho, mesmo
// com preferência desligada; hardsub/faixa própria não duplica;
// dublado respeita a preferência, sem forçar.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadProduction } = require("./_prod-extract.cjs");

const sync = loadProduction("src/utils/subtitleSync.ts", [
  "serverProvidesOwnSubtitle",
  "subtitleAutoEnabled",
]);
const prefetch = loadProduction(
  "src/services/nextEpisodePrefetch.ts",
  ["decideNextEpisodePrefetch"],
  { serverProvidesOwnSubtitle: sync.serverProvidesOwnSubtitle },
);
const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf-8");

test("legendado genérico liga a externa PT mesmo com pref desligada", () => {
  for (const serverKey of ["srv_byse", "srv_mixdrop", "srv_streamtape", "srv_vip", "srv_watchplay"]) {
    assert.equal(
      sync.subtitleAutoEnabled({ serverKey, audio: "leg", preferredEnabled: false, isAnime: false }),
      true,
      serverKey,
    );
    assert.equal(sync.serverProvidesOwnSubtitle({ serverKey, audio: "leg" }), false, serverKey);
  }
});

test("hardsub/faixa própria não duplica legenda externa", () => {
  // Saimo legendado seleciona faixa PT do manifesto.
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_saimo_hls", audio: "leg", preferredEnabled: true }), false);
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_saimo_mp4", audio: "leg" }), false);
  // Anime hardsub, inclusive áudio ainda desconhecido.
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_anidigital", audio: "leg" }), false);
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_meusanimes", audio: "unknown", isAnime: true }), false);
  // Faixa embutida conhecida vence qualquer áudio.
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_byse", audio: "leg", hasEmbeddedSubtitle: true }), false);
});

test("dublado respeita a preferência, sem forçar", () => {
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_byse", audio: "dub", preferredEnabled: false }), false);
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_byse", audio: "dub", preferredEnabled: true }), true);
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_byse", audio: "dub", isAnime: false }), false);
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_byse", audio: "unknown", isAnime: true }), true);
  assert.equal(sync.subtitleAutoEnabled({ serverKey: "srv_byse", audio: "unknown", preferredEnabled: false, isAnime: true }), false);
});

test("próximo episódio legendado pré-busca a externa; hardsub não", () => {
  const base = { sourcePrepared: true, online: true, visible: true, subtitleWanted: false };
  assert.equal(
    prefetch.decideNextEpisodePrefetch({ ...base, selectedServerKey: "srv_byse", selectedAudio: "leg" }).subtitle,
    true,
  );
  assert.equal(
    prefetch.decideNextEpisodePrefetch({ ...base, selectedServerKey: "srv_saimo_hls", selectedAudio: "leg" }).subtitle,
    false,
  );
  assert.equal(
    prefetch.decideNextEpisodePrefetch({ ...base, selectedServerKey: "srv_byse", selectedAudio: "dub" }).subtitle,
    false,
  );
});

test("skin passa o áudio confirmado do servidor ativo pro auto da legenda", () => {
  const skin = read("src/components/NetflixPlayerSkin.tsx");
  // v199 bug4: audio vem do modal (activeServerAudio) com trava
  // estavel; a serversList (que esvazia no skeleton) e so fallback.
  assert.match(skin, /activeServerAudio \?\? serversList\?\.find\(srv => srv\.key === activeServerKey\)\?\.audio/);
  assert.match(skin, /activeAudio: stableAudio\.audio/);
  const hook = read("src/hooks/useSubtitleCues.ts");
  assert.match(hook, /subtitleAutoEnabled\(\{/);
  // Escolha manual no contexto continua vencendo o auto.
  assert.match(hook, /subtitleManualChoicesRef\.current\.get\(subtitleContextKey\) \?\?/);
});
