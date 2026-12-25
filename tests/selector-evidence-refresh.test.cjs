const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');
const compiled = esbuild.buildSync({ entryPoints: [path.join(__dirname, '../src/utils/playerIntegration.ts')], bundle: true, platform: 'node', format: 'cjs', write: false });
const m = new Module(__filename + '.fixture', module);
m._compile(compiled.outputFiles[0].text, __filename + '.fixture');
const { selectorEvidenceProbeKeys, filterServersWithContent, mergeServerHintsPreservingWarm, demoteDeniedWarmHints } = m.exports;

test('seletor sonda quem ficou sem prova na abertura (caso Jogos Vorazes O Final)', () => {
  const now = Date.now();
  const keys = ['srv_byse', 'srv_mixdrop', 'srv_streamtape', 'srv_watchplay', 'srv_vip', 'srv_vidara', 'srv_lulu', 'srv_saimo_hls', 'srv_saimo_mp4'];
  // Abertura: só Saimo Turbo provado; resto unprobed/absent sem health.
  const hints = { srv_saimo_mp4: { listed: true }, srv_mixdrop: { listed: false } };
  const probe = selectorEvidenceProbeKeys(keys, 'srv_saimo_mp4', hints, {}, now);
  assert.deepEqual(probe, keys.filter(k => k !== 'srv_saimo_mp4' && k !== 'srv_byse'));
  // Após refresh com health verificado, seletor mostra os provados.
  const health = Object.fromEntries(['srv_mixdrop', 'srv_streamtape', 'srv_watchplay', 'srv_saimo_hls'].map(k => [k, { state: 'available', checkedAt: now }]));
  health.srv_vip = { state: 'unavailable', checkedAt: now };
  const servers = keys.map(key => ({ key, label: key, internalOnly: key === 'srv_streamtape' }));
  const visible = filterServersWithContent(servers, 'srv_saimo_mp4', hints, health).map(s => s.key);
  for (const k of ['srv_mixdrop', 'srv_streamtape', 'srv_watchplay', 'srv_saimo_hls', 'srv_saimo_mp4']) assert.ok(visible.includes(k), k);
  assert.ok(!visible.includes('srv_vip'));
  // Confirmado/unavailable fresco não re-sonda.
  assert.deepEqual(selectorEvidenceProbeKeys(['srv_mixdrop', 'srv_vip'], 'srv_saimo_mp4', hints, health, now), []);
});

test('abrir modal Áudio+Servidor dispara refresh no modal', () => {
  const skin = fs.readFileSync(path.join(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(skin, /onServersModalOpen\?\.\(\)/);
  assert.match(modal, /onServersModalOpen=\{refreshSelectorEvidence\}/);
  assert.match(modal, /selectorEvidenceProbeKeys\(serversRef\.current/);
});

test('unknown fresco respeita TTL; refresh ao abrir força re-sonda', () => {
  const now = Date.now();
  const freshUnknown = { srv_vip: { state: 'unknown', checkedAt: now } };
  assert.deepEqual(selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, freshUnknown, now), []);
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, freshUnknown, now, { forceUnknown: true }),
    ['srv_vip'],
  );
  const expiredUnknown = { srv_vip: { state: 'unknown', checkedAt: now - 21000 } };
  assert.deepEqual(selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, expiredUnknown, now), ['srv_vip']);
  const freshUnavailable = { srv_vip: { state: 'unavailable', checkedAt: now } };
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_vip'], 'srv_mixdrop', {}, freshUnavailable, now, { forceUnknown: true }),
    [],
  );
});

test('listado frio não é prova no seletor (Harry Potter S1E1: BYSE 502, StreamTape quente)', () => {
  const servers = ['srv_byse', 'srv_mixdrop', 'srv_streamtape'].map(key => ({ key, label: key }));
  const hints = {
    srv_byse: { listed: true, warm: false, audioPriority: 0 },
    srv_mixdrop: { listed: true, warm: true, audioPriority: 0 },
    srv_streamtape: { listed: true, warm: true, audioPriority: 0 },
  };
  assert.deepEqual(
    filterServersWithContent(servers, 'srv_mixdrop', hints, {}).map(s => s.key),
    ['srv_mixdrop', 'srv_streamtape'],
  );
  // Sondado e provado, o frio entra; BYSE frio não sonda por health.
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_byse', 'srv_streamtape'], 'srv_mixdrop',
      { srv_byse: { listed: true, warm: false }, srv_streamtape: { listed: true, warm: false } }, {}, Date.now()),
    ['srv_streamtape'],
  );
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(modal, /byseHint\?\.listed && !byseHint\.warm/);
  // Prewarm do BYSE frio roda em paralelo: refresh não aguarda ele
  // antes de sondar os demais servidores.
  assert.match(modal, /void warmByseAndRefreshHints\(identity/);
  // Google 2026-12-25: health fresco decide e barra o prewarm;
  // abertura x seletor coalescem warmed+fetch numa promise por
  // identity; selected é relido da ref depois do await (não stale).
  assert.match(modal, /freshByseHealthDecides[\s\S]*?state === 'available' \|\| state === 'unavailable'/);
  assert.match(modal, /!freshByseHealthDecides\(identity\)/);
  // Rodada 4: noop síncrono não cria entry/cache; ref atribuído antes
  // do IIFE; health relido pós-await (prewarm e fetch); sucesso só
  // com hint final quente.
  assert.match(modal, /if \(freshByseHealthDecides\(identity\)\) return Promise\.resolve\(\);[\s\S]*?byseWarmRefreshRef\.current = entry;\s*entry\.promise = \(async/);
  assert.match(modal, /await triggerBysePrewarm[\s\S]*?freshByseHealthState\(identity\) === 'unavailable'\) return;/);
  assert.match(modal, /healthIdentityRef\.current === identity && freshByseHealthState\(identity\) !== 'unavailable'/);
  assert.match(modal, /entry\.success = startupHintsRef\.current\.identity === identity &&\s*startupHintsRef\.current\.hints\.srv_byse\?\.warm === true/);
  assert.match(modal, /existing\?\.identity === identity && !existing\.settled\) return existing\.promise;/);
  // Rodada 7: sucesso assentado do coalesce só reutiliza com hint
  // ainda quente e sem negação fresca — warm rebaixado depois do
  // sucesso invalida o cache de 30s e dispara prewarm novo.
  assert.match(modal, /existing\.success && Date\.now\(\) - existing\.at < 30000 &&\s*startupHintsRef\.current\.identity === identity &&\s*startupHintsRef\.current\.hints\.srv_byse\?\.warm === true &&\s*freshByseHealthState\(identity\) !== 'unavailable'\) return existing\.promise;/);
  assert.equal((modal.match(/void warmByseAndRefreshHints\(identity/g) || []).length, 2);
  assert.match(modal, /const selectedNow = selectedServerKeyRef\.current;[\s\S]*?selectedNow !== 'srv_byse'[\s\S]*?selectorEvidenceProbeKeys\([\s\S]*?selectedNow, hints/);
  // Warmed provado não rebaixa com fetch frio de outro worker, e a
  // promoção a warm acontece no resolve, antes do fetch.
  assert.match(modal, /mergeServerHintsPreservingWarm\(current, d\.servers/);
  assert.match(modal, /srv_byse: \{ \.\.\.beforeFetch\.srv_byse, listed: true, warm: true \}/);
  // Noop/abort/failed não ficam cacheados 30s no coalesce.
  assert.match(modal, /if \(!entry\.success && byseWarmRefreshRef\.current === entry\) byseWarmRefreshRef\.current = null;/);
  // Anime não dispara prewarm BYSE pelo refresh do seletor.
  assert.match(modal, /if \(!isAnimeMedia && byseHint\?\.listed/);
  // Rodada 5: hints do coalesce (warm promovido) não são sobrescritos
  // pelo result frio do prepareStartup; fetchCandidates do seletor não
  // ressuscita BYSE negado (health unavailable fresco rebaixa warm).
  assert.match(modal, /mergeServerHintsPreservingWarm\(startupHintsRef\.current\.hints,result\.hints\)/);
  assert.match(modal, /const merged = demoteDeniedWarm\(identity, mergeServerHintsPreservingWarm\(current, d\.servers/);
  // Rodada 6: demote vale pra TODOS os servidores (não só BYSE) e o
  // prepare decide pelo mergedHints reconciliado (selected negado
  // fresco não abre; expansão/warm trigger julgam pelo merged).
  assert.match(modal, /demoteDeniedWarmHints\(hints, healthRef\.current\.identity === identity/);
  assert.match(modal, /demoteStoredHints\(identity,mergedHealth\)/);
  assert.match(modal, /demoteStoredHints\(identity, mergedHealth\)/);
  assert.match(modal, /const selected=result\.selected&&deniedFresh\(result\.selected\)[\s\S]*?serverContentEvidence\(key,mergedHints,healthNow\)==='confirmed'/);
  assert.match(modal, /serverContentEvidence\(key,mergedHints,expansionHealth\)!=='absent'/);
  assert.match(modal, /selected !== 'srv_byse' && mergedHints\.srv_byse\?\.listed/);
});

test('available fresco não re-sonda; warm ausente equivale a frio', () => {
  const now = Date.now();
  const servers = ['srv_mixdrop', 'srv_streamtape', 'srv_vidara'].map(key => ({ key, label: key }));
  const hints = {
    srv_mixdrop: { listed: true, warm: true },
    srv_streamtape: { listed: true }, // warm undefined = frio, sem prova
    srv_vidara: { listed: true, warm: false },
  };
  // Sem health: só o quente aparece; frio e sem-warm sondam.
  assert.deepEqual(
    filterServersWithContent(servers, 'srv_mixdrop', hints, {}).map(s => s.key),
    ['srv_mixdrop'],
  );
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_streamtape', 'srv_vidara'], 'srv_mixdrop', hints, {}, now),
    ['srv_streamtape', 'srv_vidara'],
  );
  // Available fresco prova os dois e dispensa re-sonda (forceUnknown idem).
  const freshAvailable = {
    srv_streamtape: { state: 'available', checkedAt: now },
    srv_vidara: { state: 'available', checkedAt: now },
  };
  assert.deepEqual(
    filterServersWithContent(servers, 'srv_mixdrop', hints, freshAvailable).map(s => s.key),
    ['srv_mixdrop', 'srv_streamtape', 'srv_vidara'],
  );
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_streamtape', 'srv_vidara'], 'srv_mixdrop', hints, freshAvailable, now, { forceUnknown: true }),
    [],
  );
  // Available expirado volta a sondar e some do seletor até provar.
  const expiredAvailable = {
    srv_streamtape: { state: 'available', checkedAt: now - 76000 },
    srv_vidara: { state: 'available', checkedAt: now - 76000 },
  };
  assert.deepEqual(
    selectorEvidenceProbeKeys(['srv_streamtape', 'srv_vidara'], 'srv_mixdrop', hints, expiredAvailable, now),
    ['srv_streamtape', 'srv_vidara'],
  );
});

test('merge de hints não rebaixa warm de nenhum servidor', () => {
  const current = {
    srv_byse: { listed: true, warm: true },
    srv_mixdrop: { listed: true, warm: true },
    srv_streamtape: { listed: true, warm: false },
    srv_vip: { listed: true, warm: true },
  };
  const incoming = {
    srv_byse: { listed: true, warm: false },
    srv_mixdrop: { listed: true, warm: false },
    srv_streamtape: { listed: true, warm: true },
    srv_vip: { listed: false, warm: false },
  };
  const merged = mergeServerHintsPreservingWarm(current, incoming);
  assert.equal(merged.srv_byse.warm, true);
  assert.equal(merged.srv_mixdrop.warm, true);
  assert.equal(merged.srv_streamtape.warm, true);
  // Ausência confirmada não ressuscita warm.
  assert.deepEqual(merged.srv_vip, { listed: false, warm: false });
});

test('demote de warm negado vale pra todos os servidores', () => {
  const now = Date.now();
  const hints = {
    srv_byse: { listed: true, warm: true },
    srv_mixdrop: { listed: true, warm: true },
    srv_streamtape: { listed: true, warm: true },
    srv_vip: { listed: true, warm: true },
  };
  const health = {
    srv_byse: { state: 'unavailable', checkedAt: now },
    srv_mixdrop: { state: 'unavailable', checkedAt: now },
    srv_streamtape: { state: 'available', checkedAt: now },
    srv_vip: { state: 'unavailable', checkedAt: now - 21000 }, // expirado não rebaixa
  };
  const demoted = demoteDeniedWarmHints(hints, health, now);
  assert.equal(demoted.srv_byse.warm, false);
  assert.equal(demoted.srv_mixdrop.warm, false);
  assert.equal(demoted.srv_streamtape.warm, true);
  assert.equal(demoted.srv_vip.warm, true);
  // Sem negação fresca, mesma referência (sem re-render à toa).
  assert.equal(demoteDeniedWarmHints(hints, {}, now), hints);
});
