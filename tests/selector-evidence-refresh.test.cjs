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
  assert.match(skin, /serversModalOpenRef\.current\?\.\(\)/);
  assert.match(modal, /onServersModalOpen=\{handleServersModalOpen\}/);
  assert.match(modal, /onServersModalClose=\{handleServersModalClose\}/);
  assert.match(modal, /selectorEvidenceProbeKeys\(\s*\n\s*serversRef\.current/);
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
  // Prewarm do BYSE frio roda em paralelo às sondas, mas o skeleton
  // só cai com a decisão dele assentada (Near, 2026-12-25: nada de
  // servidor aparecendo depois da lista).
  assert.match(modal, /let byseDecision: Promise<boolean> \| null = null;/);
  assert.match(modal, /byseDecisionBounded\(\)/);
  // BYSE frio conhecido dispara ANTES de aguardar candidates/sondas
  // (paralelo de verdade; serial somava o resolve ao skeleton).
  assert.match(modal, /startByseDecision\(\); \/\/ em voo em paralelo[\s\S]*?await Promise\.all\(\[fetchCandidates\(\), probeKeys\(firstKeys\)\]\)/);
  // Google 2026-12-25: health fresco decide e barra o prewarm;
  // abertura x seletor coalescem warmed+fetch numa promise por
  // identity; selected é relido da ref depois do await (não stale).
  assert.match(modal, /freshByseHealthDecides[\s\S]*?state === 'available' \|\| state === 'unavailable'/);
  assert.match(modal, /!freshByseHealthDecides\(identity\)/);
  // Rodada 4: noop síncrono não cria entry/cache; ref atribuído antes
  // do IIFE; health relido pós-await (prewarm e fetch); sucesso só
  // com hint final quente.
  assert.match(modal, /if \(freshByseHealthDecides\(identity\)\) \{ demoteByseWarmIfUnavailable\(identity\); return Promise\.resolve\(true\); \}[\s\S]*?byseWarmRefreshRef\.current = entry;\s*entry\.promise = \(async/);
  assert.match(modal, /await triggerBysePrewarm[\s\S]*?if \(demoteByseWarmIfUnavailable\(identity\)\) return true;/);
  assert.match(modal, /healthIdentityRef\.current === identity && freshByseHealthState\(identity\) !== 'unavailable'/);
  assert.match(modal, /entry\.success = !denied && startupHintsRef\.current\.identity === identity &&\s*startupHintsRef\.current\.hints\.srv_byse\?\.warm === true/);
  assert.match(modal, /existing\?\.identity === identity && !existing\.settled\) return existing\.promise;/);
  // Rodada 7: sucesso assentado do coalesce só reutiliza com hint
  // ainda quente e sem negação fresca — warm rebaixado depois do
  // sucesso invalida o cache de 30s e dispara prewarm novo.
  assert.match(modal, /existing\.success && Date\.now\(\) - existing\.at < 30000 &&\s*startupHintsRef\.current\.identity === identity &&\s*startupHintsRef\.current\.hints\.srv_byse\?\.warm === true &&\s*freshByseHealthState\(identity\) !== 'unavailable'\) return existing\.promise;/);
  assert.equal((modal.match(/void warmByseAndRefreshHints\(identity/g) || []).length, 1); // só o background da abertura; seletor aguarda
  assert.match(modal, /const selectedNow = selectedServerKeyRef\.current;[\s\S]*?selectedNow !== 'srv_byse'/); assert.match(modal, /selectorEvidenceProbeKeys\(\s*\n\s*serversRef\.current\.map\(srv => srv\.key\),\s*\n\s*selectedServerKeyRef\.current,/);
  // Warmed provado não rebaixa com fetch frio de outro worker, e a
  // promoção a warm acontece no resolve, antes do fetch.
  assert.match(modal, /mergeServerHintsPreservingWarm\(current, d\.servers/);
  assert.match(modal, /srv_byse: \{ \.\.\.beforeFetch\.srv_byse, listed: true, warm: true \}/);
  // Noop/abort/failed não ficam cacheados 30s no coalesce.
  assert.match(modal, /if \(!entry\.success && byseWarmRefreshRef\.current === entry\) byseWarmRefreshRef\.current = null;/);
  // Anime não dispara prewarm BYSE pelo refresh do seletor.
  assert.match(modal, /\(!isAnimeMedia && byseHint\?\.listed/);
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

test('seletor segura skeleton até confirmação de todos (Near, 2026-12-25)', () => {
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  // Estado verificando por identity alimenta serversLoading e zera a
  // lista: nada de MixDrop/StreamTape primeiro e VIP/Watch depois.
  assert.match(modal, /const \[selectorVerifyingIdentity, setSelectorVerifyingIdentity\]/);
  assert.match(modal, /serversLoading=\{[^}]*selectorVerifyingIdentity !== ''/);
  assert.match(modal, /selectorVerifyingIdentity !== '' \? \[\] : filterServersWithContent/);
  // Throttle só pula com verificação CONCLUÍDA recente; em voo mantém
  // skeleton sem duplicar sondas.
  assert.match(modal, /previous\.identity === identity && !previous\.settled/);
  assert.match(modal, /previous\.settled && now - previous\.at < 30000/);
  // Candidates e sondas em paralelo (serial somava os prazos).
  assert.match(modal, /await Promise\.all\(\[fetchCandidates\(\), probeKeys\(firstKeys\)\]\)/);
  // Erro não arma throttle: lista parcial não vira final por 30s.
  assert.match(modal, /complete = candidatesOk && firstProbesOk && remainingProbesOk && extraProbesOk && byseOk/);
  assert.match(modal, /run\.at = complete \? Date\.now\(\) : 0;/);
  // Skeleton só limpa na corrida vigente assentada.
  assert.match(modal, /run\.settled = true;[\s\S]*?selectorRefreshRef\.current === run/);
});

test('troca manual autoplaya; wrapper MP4 re-tenta play após seek (Near, 2026-12-25)', () => {
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  assert.match(modal, /const wasPausedManual = automatic/);
  for (const file of ['server/routes/streamtapeRoutes.ts', 'server/routes/mixdrop.ts']) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(src, /var seekApplied = false;/, file);
    assert.match(src, /addEventListener\('seeked', startPlayback\)/, file);
    assert.doesNotMatch(src, /addEventListener\('canplay', startPlayback, \{ once: true \}\)/, file);
    // Listener de autoplay desarma ao tocar: seek/canplay futuro não
    // re-dispara play por cima de pausa posterior.
    assert.match(src, /var disarmStartPlayback = function \(\) \{/, file);
    assert.match(src, /removeEventListener\('seeked', startPlayback\)/, file);
    assert.match(src, /addEventListener\('playing', disarmStartPlayback\)/, file);
  }
});


test('Google rodada 2: throttle identity, BYSE retry, mudo inicial MixDrop', () => {
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  // Throttle só com evidência ainda completa: hint novo/health
  // expirado/BYSE indeciso furam os 30s.
  assert.match(modal, /const evidenceIncomplete = byseUndecided \|\| selectorEvidenceProbeKeys\(/);
  assert.match(modal, /now - previous\.at < 30000 && !evidenceIncomplete/);
  // Identity trocada no meio invalida candidates/sonda (não retorna
  // sucesso descartado) e não arma throttle.
  assert.match(modal, /d\?\.identity !== identity \|\| healthIdentityRef\.current !== identity\) return false;/);
  assert.doesNotMatch(modal, /if \(healthIdentityRef\.current !== identity\) return true;/);
  // Identity nova com verificação em voo também verifica sob skeleton.
  assert.match(modal, /selectorRefreshKeyRef\.current !== `\$\{healthIdentity\}:\$\{selectedServerKey\}`\) \{\s*refreshSelectorEvidence\(\);/);
  // BYSE sem decisão (failed/discarded) não completa: reabrir tenta
  // de novo; warm reporta decisão booleana.
  assert.match(modal, /byseOk,/);
  assert.match(modal, /if \(warmed !== 'warmed'\) \{[\s\S]*?warm: false[\s\S]*?return demoteByseWarmIfUnavailable\(identity\) \|\| freshByseHealthDecides\(identity\);/);
  assert.match(modal, /return entry\.success \|\| denied \|\| freshByseHealthDecides\(identity\);/);
  // Hint revelado pelo fetch do warm é sondado antes do skeleton cair.
  assert.match(modal, /for \(let round = 0; round < 3; round\+\+\)/);
  // MixDrop: retry usa o mesmo attemptPlay com fallback mudo e
  // restaura volume/mudo salvos sem desmutar fallback acionado.
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  assert.match(mix, /var mutedFallbackEngaged = false;/);
  assert.match(mix, /var attemptPlay = function \(\) \{/);
  assert.match(mix, /if \(el\.paused\) attemptPlay\(\);/);
  assert.doesNotMatch(mix, /var retry = el\.play\(\);/);
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  assert.match(tape, /var mutedFallbackEngaged = false;/);
  assert.match(tape, /if \(!nativePrefsTouched\.rate\) v\.playbackRate = savedRate;\s*if \(!nativePrefsTouched\.volume\) v\.volume = savedVolume;\s*if \(!nativePrefsTouched\.muted && !mutedFallbackEngaged\) v\.muted = savedMuted;/);
});

test('Google rodada 3: prefs pausado, mutedFallback sem vazar, aviso mudo 1x no retry', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  // 1) MixDrop pausado restaura prefs ANTES de retornar: load()
  // resetou o rate e play manual depois tocava em 1x/volume errado.
  const attempt = mix.slice(mix.indexOf('var attemptPlay = function'), mix.indexOf('var startPlayback = function'));
  assert.ok(attempt.indexOf('restorePrefs();') < attempt.indexOf('if (wasPaused || userPauseIntent)'), 'prefs antes da pausa');
  assert.match(mix, /if \(!mseNativePrefsTouched\.volume\) el\.volume = savedVolume;\s*if \(!mseNativePrefsTouched\.muted && !mutedFallbackEngaged\) el\.muted = savedMuted;/);
  // StreamTape irmão: prefs restauram inclusive pausado, rate/volume
  // sempre (fallback mudo só segura o muted).
  assert.match(tape, /if \(!nativePrefsTouched\.rate\) v\.playbackRate = savedRate;\s*if \(!nativePrefsTouched\.volume\) v\.volume = savedVolume;\s*if \(!nativePrefsTouched\.muted && !mutedFallbackEngaged\) v\.muted = savedMuted;/);
  // 2) mutedFallbackEngaged engajado e ainda mudo atravessa o
  // mseNative (rodada 13): zerar perdia o banner do play nativo
  // mudo; rate/volume restauram por propriedade de qualquer forma.
  assert.match(tape, /var savedMuted = !!v\.muted;[\s\S]*?mutedFallbackEngaged = mutedFallbackEngaged && savedMuted;\s*hasEverPlayed = false;/);
  // Banner não reseta no mseNative (rodada 5): mesmo episódio de mute.
  assert.doesNotMatch(tape.slice(tape.indexOf('var savedMuted = !!v.muted;'), tape.indexOf('hasEverPlayed = false;')), /mutedWarningPosted = false;/);
  // 3) Retry concorrente não duplica play nem aviso: guarda em voo
  // nos dois wrappers e aviso mudo 1x por episódio de mute.
  assert.match(mix, /var playInFlight = false;/);
  assert.match(mix, /var playWithMutedFallback = function \(el, playFn, manual, onMutedFail, onSuccess, resumeMutedFallback, abortRetryCount\)/);
  assert.match(tape, /var autoPlayInFlight = false;/);
  assert.match(tape, /var playWithMutedFallback = function \(manual, resumeMutedFallback, abortRetryCount\)/);
  assert.match(mix, /var autoplayMutedWarningPosted = false;/);
  assert.match(mix, /var postAutoplayMutedWarningOnce = function \(el\)/);
  assert.match(tape, /var postAutoplayMutedWarningOnce = function/);
  // Desmutar manual rearma o aviso nos dois (banner pode voltar se
  // um fallback mudo novo acontecer de verdade).
  assert.match(mix, /if \(!e\.data\.muted\) \{ manualUnmutePending = (playInFlight|autoPlayInFlight);[\s\S]*?mutedFallbackEngaged = false; autoplayMutedWarningPosted = false; \} else \{ manualUnmutePending = false; mutedFallbackEngaged = false; \}/);
  assert.match(tape, /d\.type === "UNMUTE"[\s\S]*?mutedWarningPosted = false;/);
  assert.match(tape, /if \(!d\.muted\) \{ manualUnmutePending = (playInFlight|autoPlayInFlight);[\s\S]*?mutedFallbackEngaged = false; mutedWarningPosted = false; \} else \{ manualUnmutePending = false; mutedFallbackEngaged = false; \}/);
});

test('Google rodada 4: re-mute, prefs retry em voo, wasPaused vivo, BYSE unavailable decide', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  // 1+2) Prefs restauram uma vez e nunca com play em voo; comando
  // manual pós-captura cancela a restauração — retry não re-muta
  // quem ativou o som nem desfaz volume/rate manual.
  const attempt = mix.slice(mix.indexOf('var attemptPlay = function'), mix.indexOf('var startPlayback = function'));
  assert.ok(attempt.indexOf('restorePrefs();') < attempt.indexOf('playWithMutedFallback(el,'), 'prefs antes do play (mesmo em voo, por propriedade)');
  assert.match(mix, /var restorePrefs = function \(\) \{[\s\S]{0,600}if \(prefsRestored\) return;\s*prefsRestored = true;/);
  assert.match(mix, /case "setMuted":\s*mseNativePrefsTouched\.muted = true;/);
  assert.match(tape, /var restorePrefs = function \(\) \{\s*if \(prefsRestored\) return;\s*prefsRestored = true;/);
  assert.match(tape, /d\.type === "UNMUTE"[^}]*nativePrefsTouched\.muted = true;/);
  assert.match(tape, /d\.type === "SET_VOLUME"[^}]*nativePrefsTouched\.volume = true;/);
  // 3) wasPaused é estado vivo do wrapper, não closure congelado:
  // play manual depois da captura limpa e a fonte toca.
  assert.match(mix, /var wasPaused = false;/);
  // Rodada 7: startPaused cru é stale (PLAY antes do fallback limpa
  // a intenção viva); capture usa só userPauseIntent.
  assert.match(mix, /wasPaused = !preservedManualPlay && \(userPauseIntent \|\|/);
  assert.doesNotMatch(mix, /wasPaused = startPaused/);
  assert.match(mix, /case "PLAY":\s*if \(!v \|\| v\.isConnected === false\) break;\s*userPauseIntent = false;\s*wasPaused = false;/);
  assert.match(mix, /if \(v\.paused\) wasPaused = false;/);
  assert.match(mix, /if \(e\.data\.resumePlay\) \{ userPauseIntent = false; wasPaused = false; \}/);
  // 4) BYSE unavailable fresco decide completo e rebaixa warm em
  // todos os caminhos (noop, prewarm falho, race e fetch), sem
  // cachear sucesso quente nem repetir skeleton a cada abertura.
  assert.match(modal, /const demoteByseWarmIfUnavailable = \(identity: string\) => \{/);
  assert.match(modal, /if \(freshByseHealthDecides\(identity\)\) \{ demoteByseWarmIfUnavailable\(identity\); return Promise\.resolve\(true\); \}/);
  assert.match(modal, /if \(warmed !== 'warmed'\) \{[\s\S]*?return demoteByseWarmIfUnavailable\(identity\) \|\|/);
  assert.match(modal, /return entry\.success \|\| denied \|\| freshByseHealthDecides\(identity\);/);
  assert.match(modal, /demoteStoredHints\(identity, healthNow\);\s*const hintsNow/);
});

test('Google rodada 5: prefs por propriedade, banner som, in-flight PLAY', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const [src, touched] of [[mix, 'mseNativePrefsTouched'], [tape, 'nativePrefsTouched']]) {
    // 1) Prefs por propriedade: touched é objeto rate/volume/muted,
    // reset na captura do fallback e restore só do não-mexido.
    assert.match(src, new RegExp('var ' + touched + ' = \\{ rate: false, volume: false, muted: false \\};'));
    assert.match(src, new RegExp(touched + ' = \\{ rate: false, volume: false, muted: false \\};'));
    assert.doesNotMatch(src, new RegExp(touched + ' = true;'));
    assert.match(src, new RegExp('if \\(\\!' + touched + '\\.rate\\)'));
    assert.match(src, new RegExp('if \\(\\!' + touched + '\\.volume\\)'));
    assert.match(src, new RegExp('if \\(\\!' + touched + '\\.muted && !mutedFallbackEngaged\\)'));
    // 2) Banner só com vídeo mudo e tocando; desmute rearma.
    assert.match(src, /WarningPosted \|\| [^)]*!\w+\.muted \|\| \w+\.paused/);
    // 3) Som: fallback mudo marca engaged + touched.muted (restore
    // não desmuta) e desmute manual limpa engaged.
    assert.match(src, new RegExp('if \\(!\\w+\\.muted\\) mutedFallbackEngaged = true;[\\s\\S]{0,200}' + touched + '\\.muted = true;'));
    assert.match(src, /mutedFallbackEngaged = false; (autoplayMutedWarningPosted|mutedWarningPosted) = false;/);
    // 4+5) PLAY/TOGGLE pelo helper único em voo, com intenção
    // pendente e retry com som; pausa cancela pendente.
    assert.match(src, /var pendingManualPlay = (null|false);/);
    assert.match(src, /pendingManualPlay = (\{|true)/);
    assert.match(src, /pendingManualPlay = (null|false);/);
  }
  // MixDrop: engaged compartilhado (ready/PLAY/TOGGLE/overlay/MSE),
  // nenhum play direto fora do helper/healer.
  assert.match(mix, /var mutedFallbackEngaged = false;/);
  assert.equal((mix.match(/var mutedFallbackEngaged/g) || []).length, 1, 'engaged único compartilhado');
  assert.match(mix, /case "PLAY":[\s\S]{0,400}playWithMutedFallback\(v, function \(\) \{ return v\.play\(\); \}, true/);
  assert.match(mix, /playWithMutedFallback\(v, function \(\) \{ return art \? art\.play\(\) : v\.play\(\); \}, true/);
  assert.match(mix, /case "PAUSE":\s*userPauseIntent = true;\s*pendingManualPlay = null;/);
  assert.match(mix, /case "MUTE":/);
  assert.match(mix, /case "UNMUTE":/);
  // StreamTape: PLAY/TOGGLE/tryAutoPlay no mesmo helper; banner não
  // reseta no mseNative.
  assert.match(tape, /d\.type === "PLAY" && v\) \{ userPaused = false; recovery\.setPaused\(false\); playWithMutedFallback\(true\); \}/);
  assert.match(tape, /function tryAutoPlay\(\) \{[\s\S]{0,200}playWithMutedFallback\(false\);/);
  assert.match(tape, /d\.type === "PAUSE" && v\) \{ userPaused = true; pendingManualPlay = false;/);
});

test('Google rodada 6: prefs já tocando, callbacks pendentes mesclam, status final, onSuccess sem pausa', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  // 1) Prefs restauram mesmo já tocando: startPlayback/disarm chamam
  // restorePrefs sem depender de el.paused/attemptPlay (playing
  // desarmava os listeners e rate/volume salvos se perdiam).
  assert.match(mix, /restorePrefs\(\);\s*\/\/ userPauseIntent relido aqui/);
  assert.match(mix, /var disarmStartPlayback = function \(\) \{\s*restorePrefs\(\);/);
  assert.match(tape, /var disarmStartPlayback = function \(\) \{[\s\S]{0,300}restorePrefs\(\);/);
  assert.match(tape, /restorePrefs\(\);\s*tryAutoPlay\(\);/);
  // 2) PLAY pendente mescla callbacks (overlay + skin no mesmo voo
  // não se sobrescrevem) e adoção no retry com som também mescla.
  assert.match(mix, /var prevPending = hasLivePending\(\) \? pendingManualPlay : null;/);
  assert.match(mix, /onMutedFail: chainCb\(prevPending && prevPending\.onMutedFail, onMutedFail\)/);
  assert.match(mix, /onSuccess: chainCb\(prevPending && prevPending\.onSuccess, onSuccess\)/);
  assert.match(mix, /onMutedFail = chainAdopt\(adoptOriginalLive \? onMutedFail : null, pending\.onMutedFail\);/);
  assert.match(mix, /onSuccess = chainAdopt\(adoptOriginalLive \? onSuccess : null, pending\.onSuccess\);/);
  // 3) Status só no desfecho: retry pendente não reporta pausado
  // intermediário nos dois wrappers.
  assert.match(mix, /var willRetry = !!\(pendingLive && !userPauseIntent && pending\.el\.paused\);/);
  assert.match(mix, /if \(!willRetry\) \{[\s\S]{0,700}try \{ sendStatus\(\); \} catch \(e\) \{\}/);
  assert.match(tape, /if \(\(pending \|\| pendingAuto\) && !userPaused && v && v\.isConnected !== false && v\.paused\) \{[\s\S]{0,600}playWithMutedFallback\(!!\(pending \|\| \(!isStaleFlight\(\) && manual\)\)\);/);
  assert.doesNotMatch(tape, /if \(manual\) \{ try \{ sendStatus\(\); \} catch \(e\) \{\} \}/);
  // 4) onSuccess só tocando de fato: pausa durante o voo não remove
  // overlay nem declara sucesso; pendente idem.
  assert.match(mix, /if \(ok && !userPauseIntent && isLiveEl\(el\) && !el\.paused && onSuccess && !flightRecord\.callbacksPreserved && !isStaleFlight\(\)\) onSuccess\(\);/);
  assert.match(mix, /pendingLive && !userPauseIntent && !pending\.el\.paused && pending\.onSuccess/);
  assert.doesNotMatch(mix, /if \(ok && onSuccess\) onSuccess\(\);/);
});

test('Google rodada 7: banner abort, pending el morto, wasPaused startPaused, refresh fechado', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  const skin = fs.readFileSync(path.join(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
  for (const src of [mix, tape]) {
    // 1) AbortError (seek/load) não é bloqueio de autoplay: sem
    // banner/overlay, com retry limitado ao assentar canplay/seeked;
    // retry do fallback mudo retoma mudo (banner só se tocar).
    assert.match(src, /var armAbortRetry = function \(resumeMuted\)/);
    assert.match(src, /retries >= 2/);
    assert.match(src, /addEventListener\('canplay', retry\)/);
    assert.match(src, /addEventListener\('seeked', retry\)/);
    assert.match(src, /err\.name === "AbortError" && [^)]*!hasLiveManualPending\(\)/);
    assert.match(src, /armAbortRetry\(true\)/);
    assert.match(src, /armAbortRetry\(false\)/);
    assert.match(src, /if \(resumeMutedFallback && \w+\.muted && mutedFallbackEngaged\) attemptMuted\(\);/);
    // Banner só em elemento vivo, mudo e tocando.
    assert.match(src, /isConnected === false \|\| !\w+\.muted \|\| \w+\.paused/);
  }
  // Overlay do MixDrop não aparece em AbortError do play mudo.
  assert.match(mix, /var fail = !aborted && onMutedFail && !userPauseIntent && isLiveEl\(el\) && el\.paused && !hasLivePending\(\);/);
  // 2) Pendente em elemento removido não retrya nem declara sucesso.
  assert.match(mix, /var isLiveEl = function \(candidate\) \{ return !!candidate && candidate\.isConnected !== false; \};/);
  assert.match(mix, /if \(!isLiveEl\(el\)\) return;/);
  assert.match(mix, /var pendingLive = !!\(pending && isLiveEl\(pending\.el\)\);/);
  assert.match(mix, /var willRetry = !!\(pendingLive && !userPauseIntent && pending\.el\.paused\);/);
  // 3) wasPaused/ready usam a intenção viva, nunca startPaused cru:
  // PLAY antes do fallback/ready não é re-pausado.
  assert.match(mix, /wasPaused = !preservedManualPlay && \(userPauseIntent \|\|/);
  assert.doesNotMatch(mix, /wasPaused = startPaused/);
  assert.match(mix, /if \(userPauseIntent\) \{ art\.pause\(\); return; \}/);
  assert.doesNotMatch(mix, /req\.query\.paused === '1'\} \|\| userPauseIntent/);
  // 4) Refresh não dispara com seletor fechado nem player fechado:
  // skin avisa abrir/fechar, modal guarda o estado e gateia refresh
  // e o efeito de troca de identity.
  assert.match(skin, /serversModalCloseRef\.current\?\.\(\)/);
  assert.match(modal, /const selectorOpenRef = useRef\(false\);/);
  assert.match(modal, /if \(!isOpenRef\.current \|\| !selectorOpenRef\.current\) \{ setSelectorVerifyingIdentity\(''\); return; \}/);
  assert.match(modal, /const handleServersModalOpen = useCallback\(\(\) => \{\s*selectorOpenRef\.current = true;\s*refreshSelectorEvidence\(\);/);
  assert.match(modal, /const handleServersModalClose = useCallback\(\(\) => \{\s*selectorOpenRef\.current = false;/);
  assert.match(modal, /if \(!selectorOpenRef\.current\) \{/);
});

test('Google rodada 8: armAbortRetry ready, pending manual adotado, pending lido antes do done', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const src of [mix, tape]) {
    // 1) Já pronto (readyState>=3 sem seek) não desiste do retry:
    // o teto de 400ms re-tenta; desistir deixava a fonte pausada.
    assert.doesNotMatch(src, /if \(!\w+\.seeking && \w+\.readyState >= 3\) return;/);
    assert.match(src, /readyState >= 2 && !\w+\.seeking\) retry\(\);/);
    // Retry armado não duplica tentativa nova já em voo.
    assert.match(src, /!(playInFlight|autoPlayInFlight) &&/);
    // Intenção manual adotada vira a da tentativa.
    assert.match(src, /manual = true;[\s\S]{0,900}attempt\(true\);/);
  }
  // 2) Pending manual adotado manda no elemento/playFn (reattach
  // trocou o <video> durante o voo) e pendente morto não bloqueia
  // o fallback mudo do elemento vivo.
  assert.match(mix, /var pendingAdopt = pendingManualPlay;/);
  assert.match(mix, /isLiveEl\(pendingAdopt\.el\)/);
  assert.match(mix, /el = pending\.el;\s*playFn = pending\.playFn;\s*manual = true;/);
  assert.match(mix, /if \(pendingAdopt && !isLiveEl\(pendingAdopt\.el\)\) pendingManualPlay = null;/);
  // Retry pendente em outro elemento pausa o atual.
  assert.match(mix, /if \(pending\.el !== el && el && !el\.paused\)/);
  // 3) Pending lido ANTES do done() no catch síncrono do play mudo:
  // done consome o pendente (e pode iniciar o retry manual), reler
  // depois armava abort retry duplicado por cima do retry em voo.
  assert.match(mix, /var abortSync = e && e\.name === "AbortError" && !hasLiveManualPending\(\);[\s\S]{0,120}absorbAutoPendingOnMutedFail\(\);\s*var failSync =/);
  assert.match(mix, /done\(false\);\s*if \(abortSync\) armAbortRetry\(true\);/);
  assert.doesNotMatch(mix, /if \(abortSync && !pendingManualPlay\) armAbortRetry/);
});

test('Google rodada 9: adoção pending novo, re-muta desmute, pending morto', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const src of [mix, tape]) {
    // 1) Pending novo durante o retry adotado também adota: sem
    // pending novo não há loop (adoção consome o pendente) e o
    // attemptMuted não re-muta por cima do PLAY novo.
    assert.doesNotMatch(src, /!isManualRetry && pending/);
    assert.match(src, /manualUnmutePending = false;\s*manual = true;\s*syncActivePlayFlight\(\);\s*attempt\(true\);/);
    // 2) Desmute manual durante o voo: retry COM som 1x (flag
    // consumida) antes do fallback mudo; abort-retry armado
    // retoma com som se desmutou enquanto esperava.
    assert.match(src, /var manualUnmutePending = false;/);
    assert.match(src, /if \(manualUnmutePending && (isLiveEl\(el\) && |v\.isConnected !== false && )?!\w+\.muted\) \{\s*manualUnmutePending = false;/);
    assert.match(src, /var resume = resumeMuted && \w+\.muted && mutedFallbackEngaged;/);
    assert.match(src, /manualUnmutePending = (playInFlight|autoPlayInFlight);/);
    // 3) Pending morto não suprime onMutedFail/abort-retry.
    assert.match(src, /var hasLiveManualPending = function \(\) \{/);
    assert.doesNotMatch(src, /&& !pendingManualPlay[)&]/);
  }
  // Desmute limpa pending em elemento morto (MixDrop) e o pending
  // morto é descartado na adoção sem bloquear o vivo.
  assert.match(mix, /manualUnmutePending = (playInFlight|autoPlayInFlight);\s*if \(pendingManualPlay && pendingManualPlay\.el && pendingManualPlay\.el\.isConnected === false\) pendingManualPlay = null;/);
  assert.match(mix, /if \(pendingManualPlay && !isLiveEl\(pendingManualPlay\.el\)\) pendingManualPlay = null;/);
  assert.match(tape, /if \(pendingManualPlay && v\.isConnected === false\) pendingManualPlay = false;/);
});


test('Google rodada 10: unmute vaza, onMutedFail morto, guardas modal, loading identity', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  const skin = fs.readFileSync(path.join(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
  for (const src of [mix, tape]) {
    // 1) Desmute só marca durante o voo e o settle limpa: flag fora
    // de voo vazava pro próximo PLAY duplicando tentativa com som.
    assert.doesNotMatch(src, /manualUnmutePending = true;/);
    assert.match(src, /manualUnmutePending = (playInFlight|autoPlayInFlight);/);
    assert.match(src, /var done = function \((?:ok)?\) \{\s*(playInFlight|autoPlayInFlight) = false;[\s\S]{0,600}manualUnmutePending = false;/);
    // 2) Desmute durante o voo mudo: tentativa com som antes do
    // terminal (overlay/pausado), consumindo a flag.
    assert.match(src, /manualUnmutePending && [\s\S]{0,160}!hasLiveManualPending\(\)\) \{\s*manualUnmutePending = false;\s*manual = true;\s*syncActivePlayFlight\(\);\s*attempt\(true\);/);
    // 3) Retry abort superseded por voo novo preserva intenção.
    assert.match(src, /(playInFlight|autoPlayInFlight) && [\s\S]{0,200}(pendingManualPlay = true|playWithMutedFallback\(el, playFn, manual, onMutedFail, onSuccess\))/);
  }
  // Teto do abort-retry é terminal pro onMutedFail; automática com
  // callback durante voo enfileira em vez de descartar.
  assert.match(mix, /if \(retries >= 2\) \{[\s\S]{0,1600}else onMutedFail\(\);/);
  assert.match(mix, /if \(manual \|\| onMutedFail \|\| onSuccess\) \{/);
  // 4) Guardas do modal estáveis: callbacks em refs, efeito só do
  // abrir/fechar; troca identity/selected re-verifica pela chave.
  assert.match(skin, /const serversModalOpenRef = useRef\(onServersModalOpen\);/);
  assert.match(skin, /\}, \[showAudioSubtitleModal\]\);/);
  assert.doesNotMatch(skin, /\}, \[showAudioSubtitleModal, onServersModalOpen, onServersModalClose\]\);/);
  assert.match(modal, /const selectorRefreshKeyRef = useRef\(''\);/);
  assert.match(modal, /selectorRefreshKeyRef\.current = `\$\{identity\}:\$\{selectedServerKeyRef\.current\}`;/);
  // 5) Loading identity: verifying antigo com seletor fechado limpa
  // (não bloqueia lista/voz da identity atual); decisão BYSE tem
  // teto e completo re-checa evidência tardia.
  assert.match(modal, /if \(selectorVerifyingIdentity && selectorVerifyingIdentity !== healthIdentity\) \{\s*setSelectorVerifyingIdentity\(''\);/);
  assert.match(modal, /Promise\.race\(\[\s*decision,\s*new Promise<boolean>/);
  assert.match(modal, /lateKeys\.length === 0 && !lateByseUndecided/);
});

test('Google rodada 11: guardas desconectado, banner pending, onMutedFail morto, selected refresh', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  const skin = fs.readFileSync(path.join(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
  // 1) Guardas desconectado: entrada do helper StreamTape, topo do
  // attemptMuted nos dois, adoção pending antes do !muted e
  // SET_VOLUME desmutando limpa pending morto nos dois.
  assert.match(tape, /var playWithMutedFallback = function \(manual, resumeMutedFallback, abortRetryCount\) \{\s*if \(!v \|\| v\.isConnected === false\) return;/);
  assert.match(mix, /var attemptMuted = function \(\) \{\s*(?:\/\/[^\n]*\n\s*)*if \(!isLiveEl\(el\)\) \{ done\(false\); return; \}/);
  assert.match(tape, /var attemptMuted = function \(\) \{\s*if \(v\.isConnected === false\) \{ done\(\); return; \}/);
  assert.match(tape, /if \(pendingManualPlay && v\.isConnected === false\) pendingManualPlay = false;[\s\S]{0,600}if \(pendingManualPlay && v\.isConnected !== false\) \{/);
  assert.match(tape, /if \(manualUnmutePending && v\.isConnected !== false && !v\.muted\)/);
  assert.match(tape, /SET_VOLUME[\s\S]{0,400}if \(v\.isConnected === false\) pendingManualPlay = false;/);
  assert.match(mix, /case "PLAY":\s*if \(!v \|\| v\.isConnected === false\) break;/);
  assert.match(mix, /if \(v && v\.isConnected !== false\) \{/);
  // Enqueue não mescla callback de pending morto; callback do voo
  // original morto não mescla no retry/adoção vivos.
  assert.match(mix, /var prevPending = hasLivePending\(\) \? pendingManualPlay : null;/);
  assert.match(mix, /var originalLive = isLiveEl\(el\) && !flightRecord\.callbacksPreserved && !isStaleFlight\(\);/);
  assert.match(mix, /chainDone\(originalLive \? onMutedFail : null, pending\.onMutedFail\)/);
  assert.match(mix, /var adoptOriginalLive = isLiveEl\(el\);/);
  assert.match(mix, /chainAdopt\(adoptOriginalLive \? onMutedFail : null, pending\.onMutedFail\)/);
  // 2) Banner com pending vivo em outro elemento pausado não posta
  // nem consome o flag: quem decide é o retry pendente.
  assert.match(mix, /pendingManualPlay\.el !== el &&\s*pendingManualPlay\.el\.isConnected !== false && pendingManualPlay\.el\.paused\) return;/);
  // 3) onMutedFail só em elemento vivo e pausado (sync e async).
  assert.match(mix, /var failSync = !abortSync && onMutedFail && !userPauseIntent && isLiveEl\(el\) && el\.paused && !hasLivePending\(\);/);
  assert.match(mix, /var fail = !aborted && onMutedFail && !userPauseIntent && isLiveEl\(el\) && el\.paused && !hasLivePending\(\);/);
  // 4) Selected refresh: coalesce não marca a chave nova (efeito
  // reavalia ao assentar), unknown fresco fura o throttle, fechar
  // limpa o verifying e o scroll espera a lista pós-skeleton.
  const coalesceAt = modal.indexOf('previous.identity === identity && !previous.settled');
  const keyAt = modal.indexOf("selectorRefreshKeyRef.current = `${identity}:${selectedServerKeyRef.current}`;", coalesceAt);
  assert.ok(coalesceAt > 0 && keyAt > coalesceAt, 'chave gravada só depois do coalesce');
  assert.match(modal, /selectorEvidenceProbeKeys\(\s*serversRef\.current\.map\(srv => srv\.key\), selectedServerKeyRef\.current, hintsNow, healthNow, now,\s*\{ forceUnknown: true \},/);
  assert.match(modal, /const handleServersModalClose = useCallback\(\(\) => \{\s*selectorOpenRef\.current = false;[\s\S]{0,300}setSelectorVerifyingIdentity\(''\);/);
  assert.match(skin, /serversScrolledForOpenRef/);
  assert.match(skin, /if \(!showAudioSubtitleModal \|\| serversLoading \|\| serversScrolledForOpenRef\.current\) return;/);
  assert.match(skin, /\}, \[showAudioSubtitleModal, serversLoading, serversList\]\);/);
});


test('Google rodada 12: armAbortRetry órfão geração, pending já mudo', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const src of [mix, tape]) {
    // 1) Retry armado tem geração e dono: só a mais recente vive,
    // voo novo consome a armada (desarma + herda intenção/teto) e
    // pausa invalida desarmando listeners/timer de verdade.
    assert.match(src, /var abortRetryGeneration = 0;/);
    assert.match(src, /var armedAbortRetry = null;/);
    assert.match(src, /var invalidateAbortRetry = function \(\) \{\s*abortRetryGeneration\+\+;[\s\S]{0,200}armed\.disarm\(\)/);
    assert.match(src, /var generation = \+\+abortRetryGeneration;/);
    assert.match(src, /if \(generation !== abortRetryGeneration\) return;/);
    assert.match(src, /armedAbortRetry = \{\s*generation: generation,/);
    assert.match(src, /var disarm = function \(\) \{\s*if \(retryTimer\) \{ clearTimeout\(retryTimer\); retryTimer = null; \}/);
    assert.match(src, /retryTimer = setTimeout\(function \(\) \{[\s\S]{0,200}generation === abortRetryGeneration/);
    assert.match(src, /var armedRetry = armedAbortRetry;[\s\S]{0,300}abortRetryGeneration\+\+;[\s\S]{0,200}armedRetry\.disarm\(\)/);
    assert.match(src, /if \(!callerManual\) abortRetryCount = Math\.max\(abortRetryCount \|\| 0, \(armedRetry\.retries \|\| 0\) \+ 1\);/);
    assert.match(src, /invalidateAbortRetry\(\);/);
    // 2) Pending já mudo adota (sem exigir !muted): gesto manual
    // não cai no attemptMuted ligando fallback/banner por mudo do
    // usuário; banner só se o mudo for do fallback e tocar.
    assert.doesNotMatch(src, /pendingAdopt\.el !== el \|\| !pendingAdopt\.el\.muted/);
    assert.doesNotMatch(src, /if \(pendingManualPlay && v\.isConnected !== false && !v\.muted\)/);
    assert.match(src, /if \(\w+\.muted && mutedFallbackEngaged\) postAutoplayMutedWarningOnce\(/);
  }
  // Callbacks vivos do retry armado mesclam no voo que o consome
  // (MixDrop); adoção do pending mudo consome o pendente.
  assert.match(mix, /onMutedFail = chainArmed\(armedRetry\.onMutedFail, onMutedFail\);/);
  assert.match(mix, /onSuccess = chainArmed\(armedRetry\.onSuccess, onSuccess\);/);
  assert.match(mix, /if \(pendingAdopt && pendingAdopt\.manual && isLiveEl\(pendingAdopt\.el\)\) \{\s*var pending = pendingAdopt;\s*pendingManualPlay = null;/);
  assert.match(tape, /if \(pendingManualPlay && v\.isConnected !== false\) \{\s*pendingManualPlay = false;/);
});


test('Google rodada 13: aviso MSE→nativo, armed na troca de fonte, pending manual flag', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const src of [mix, tape]) {
    // 1) Fallback mudo engajado na fase MSE e ainda mudo segue
    // engajado no nativo: play nativo mudo posta o banner.
    assert.match(src, /mutedFallbackEngaged = mutedFallbackEngaged && savedMuted;/);
    // 2) Troca de fonte: geração da fonte sobe, armed da fase MSE
    // invalida e voo velho que rejeita depois do load não arma
    // retry nem cai no attemptMuted na fonte nova.
    assert.match(src, /var playSourceGeneration = 0;/);
    assert.match(src, /playSourceGeneration\+\+;/);
    assert.match(src, /var flightSourceGeneration = playSourceGeneration;/);
    assert.match(src, /var isStaleFlight = function \(\) \{ return flightSourceGeneration !== playSourceGeneration; \};/);
    assert.match(src, /if \(isStaleFlight\(\)\) \{ done\((false)?\); return; \}/);
    assert.match(src, /sourceGeneration: flightSourceGeneration,/);
    assert.match(src, /if \(flightSourceGeneration !== playSourceGeneration\) return;/);
    // Abort só espera pending MANUAL; automática absorve/arma.
    assert.match(src, /hasLiveManualPending/);
    assert.doesNotMatch(src, /AbortError" && !hasLivePending\(\)/);
  }
  // Intenção manual armada/pending preserva no fallback; pending
  // só automático da fase velha cai e wasPaused respeita o manual.
  assert.match(mix, /var preservedManualPlay = !!\(pendingManualPlay && pendingManualPlay\.manual &&/);
  assert.match(mix, /if \(armedAbortRetry && armedAbortRetry\.manual && armedAbortRetry\.el &&/);
  assert.match(mix, /invalidateAbortRetry\(\);\s*if \(pendingManualPlay && !pendingManualPlay\.manual\) pendingManualPlay = null;/);
  assert.match(mix, /wasPaused = !preservedManualPlay && \(userPauseIntent \|\|/);
  assert.match(tape, /if \(armedAbortRetry && armedAbortRetry\.manual && v\.isConnected !== false\) pendingManualPlay = true;[\s\S]{0,400}invalidateAbortRetry\(\);\s*pendingAutoPlay = false;/);
  // 3) Pending guarda manual: automática com callback não vira
  // gesto no done, na adoção, no teto nem no retry em voo.
  assert.match(mix, /manual: !!\(manual \|\| \(prevPending && prevPending\.manual\)\),/);
  assert.match(mix, /playWithMutedFallback\(pending\.el, pending\.playFn, !!\(pending\.manual \|\| \(originalLive && manual\)\),/);
  assert.match(mix, /if \(pendingAdopt && pendingAdopt\.manual && isLiveEl\(pendingAdopt\.el\)\)/);
  assert.doesNotMatch(mix, /playWithMutedFallback\(el, playFn, true, onMutedFail, onSuccess\)/);
  assert.match(mix, /var absorbAutoPending = function \(\)/);
  assert.match(mix, /if \(abortSync\) absorbAutoPending\(\);/);
  assert.match(mix, /if \(retryAbort\) absorbAutoPending\(\);/);
  // StreamTape irmão: automática em voo enfileira separada, done
  // retrya com o manual de verdade e pausa limpa as duas.
  assert.match(tape, /var pendingAutoPlay = false;/);
  assert.match(tape, /if \(manual\) pendingManualPlay = true; else pendingAutoPlay = true;/);
  assert.match(tape, /playWithMutedFallback\(!!\(pending \|\| \(!isStaleFlight\(\) && manual\)\)\);/);
  assert.match(tape, /pendingManualPlay = false; pendingAutoPlay = false; invalidateAbortRetry\(\);/);
});


test('Google rodada 14: play manual em voo no fallback MSE→nativo', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const src of [mix, tape]) {
    // Voo ativo registrado (não só booleano), sincronizado nas
    // mutações (armed herdado/adoção/desmute) e limpo no done.
    assert.match(src, /var activePlayFlight = null;/);
    assert.match(src, /activePlayFlight = flightRecord;/);
    assert.match(src, /var syncActivePlayFlight = function \(\) \{/);
    assert.match(src, /if \(activePlayFlight === flightRecord\) activePlayFlight = null;/);
    assert.ok((src.match(/syncActivePlayFlight\(\);/g) || []).length >= 4);
    // Fallback preserva manual em voo como pending manual;
    // pausa depois do gesto não ressuscita.
    assert.match(src, /activePlayFlight && activePlayFlight\.manual && !user(PauseIntent|Paused)/);
  }
  // MixDrop: descriptor expõe el/playFn/callbacks, fallback mescla
  // callbacks no pending manual (wasPaused respeita) e o done
  // stale não mescla os originais de novo.
  assert.match(mix, /var flightRecord = \{ el: el, playFn: playFn, manual: !!manual, onMutedFail: onMutedFail, onSuccess: onSuccess, callbacksPreserved: false \};/);
  assert.match(mix, /onMutedFail: chainActive\(activePlayFlight\.onMutedFail, prevPendingForActive && prevPendingForActive\.onMutedFail\),/);
  assert.match(mix, /onSuccess: chainActive\(activePlayFlight\.onSuccess, prevPendingForActive && prevPendingForActive\.onSuccess\),/);
  assert.match(mix, /activePlayFlight\.callbacksPreserved = true;\s*preservedManualPlay = true;/);
  assert.match(mix, /var originalLive = isLiveEl\(el\) && !flightRecord\.callbacksPreserved && !isStaleFlight\(\);/);
  assert.match(mix, /onSuccess && !flightRecord\.callbacksPreserved && !isStaleFlight\(\)\) onSuccess\(\);/);
  assert.match(mix, /wasPaused = !preservedManualPlay && \(userPauseIntent \|\|/);
  // StreamTape irmão: manual em voo vira pendingManualPlay antes
  // de invalidar o armed/limpar a automática — done stale retrya
  // como manual, sem sendStatus pausado prematuro.
  assert.match(tape, /if \(activePlayFlight && activePlayFlight\.manual && !userPaused && v\.isConnected !== false\) pendingManualPlay = true;\s*invalidateAbortRetry\(\);\s*pendingAutoPlay = false;/);
  assert.match(tape, /var flightRecord = \{ manual: !!manual \};/);
});

test('Google rodada 15: pending órfão, prevPending preservado e selected pela ref', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  // 1) Pending órfão sem voo consumido/mesclado na entrada do voo
  // novo (antes só o armedAbortRetry era consumido): MixDrop mescla
  // manual/callbacks do pendente vivo e limpa o pendente; StreamTape
  // promove manual órfão e supersede a automática órfã.
  assert.match(mix, /if \(hasLivePending\(\)\) \{\s*var orphanPending = pendingManualPlay;\s*pendingManualPlay = null;\s*manual = manual \|\| !!orphanPending\.manual;/);
  assert.match(mix, /onMutedFail = chainOrphan\(orphanPending\.onMutedFail, onMutedFail\);\s*onSuccess = chainOrphan\(orphanPending\.onSuccess, onSuccess\);\s*syncActivePlayFlight\(\);/);
  assert.match(tape, /if \(pendingManualPlay \|\| pendingAutoPlay\) \{\s*manual = manual \|\| !!pendingManualPlay;\s*pendingManualPlay = false;\s*pendingAutoPlay = false;\s*syncActivePlayFlight\(\);\s*\}/);
  // Consumo do órfão vem ANTES do consumo do armed nos dois wrappers
  // (voo novo nasce sem pending vivo p/ Abort/NotAllowed/attemptMuted).
  assert.ok(mix.indexOf('var orphanPending') < mix.indexOf('var armedRetry = armedAbortRetry;'));
  assert.ok(tape.indexOf('manual = manual || !!pendingManualPlay;') < tape.indexOf('var armedRetry = armedAbortRetry;'));
  // 2) prevPendingForActive só se preservado de verdade (automático
  // velho/morto não encadeia callbacks) e closure fallback usa
  // locais capturados, não o mutável activePlayFlight.
  assert.match(mix, /var prevPendingForActive = preservedManualPlay \? pendingManualPlay : null;/);
  assert.match(mix, /var activeFlightEl = activePlayFlight\.el;\s*var activeFlightPlayFn = activePlayFlight\.playFn;/);
  assert.match(mix, /playFn: preservedManualPlay \? pendingManualPlay\.playFn : \(activeFlightPlayFn \|\| function \(\) \{ return activeFlightEl\.play\(\); \}\),/);
  assert.doesNotMatch(mix, /function \(\) \{ return activePlayFlight\.el\.play\(\); \}/);
  // 3) refreshSelectorEvidence testa srv_download pela ref, igual ao
  // resto da função (closure stale não sai cedo nem vaza sondas).
  assert.match(modal, /if \(!id \|\| selectedServerKeyRef\.current === 'srv_download'\) \{/);
  assert.doesNotMatch(modal, /if \(!id \|\| selectedServerKey === 'srv_download'\)/);
});

test('Google rodada 16: teto abort-retry avança, resumeMuted preservado, callback stale não vaza', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const src of [mix, tape]) {
    // 1) Armed guarda resumeMuted; quem consome na entrada
    // (startPlayback/tryAutoPlay ouvem o evento antes do retry)
    // conta a tentativa (retries + 1 — teto avança até o terminal)
    // e preserva resumeMuted se quem chamou não definiu.
    assert.match(src, /retries: retries, resumeMuted: !!resumeMuted, disarm: disarm,/);
    assert.match(src, /if \(!callerManual\) abortRetryCount = Math\.max\(abortRetryCount \|\| 0, \(armedRetry\.retries \|\| 0\) \+ 1\);/);
    assert.match(src, /if \(resumeMutedFallback === undefined\) resumeMutedFallback = !!armedRetry\.resumeMuted;/);
    assert.doesNotMatch(src, /abortRetryCount = Math\.max\(abortRetryCount \|\| 0, armedRetry\.retries \|\| 0\);/);
    // Re-armar por cima de retry anterior também não perde o
    // resume mudo dele.
    assert.match(src, /resumeMuted = resumeMuted \|\| !!previousRetry\.resumeMuted;/);
    // Retry pelo próprio evento segue contando retries + 1 e
    // retomando mudo só com fallback engajado.
    assert.match(src, /var resume = resumeMuted && \w+\.muted && mutedFallbackEngaged;/);
  }
  assert.match(mix, /playWithMutedFallback\(el, playFn, manual, onMutedFail, onSuccess, resume, retries \+ 1\);/);
  assert.match(tape, /playWithMutedFallback\(manual, resume, retries \+ 1\);/);
  // 2) Done de voo stale (pausa impediu preservar no fallback
  // MSE→nativo) não dispara onSuccess nem encadeia callbacks do
  // voo cancelado no pending do PLAY nativo novo.
  assert.match(mix, /if \(ok && !userPauseIntent && isLiveEl\(el\) && !el\.paused && onSuccess && !flightRecord\.callbacksPreserved && !isStaleFlight\(\)\) onSuccess\(\);/);
  assert.match(mix, /var originalLive = isLiveEl\(el\) && !flightRecord\.callbacksPreserved && !isStaleFlight\(\);/);
  assert.match(mix, /chainDone\(originalLive \? onMutedFail : null, pending\.onMutedFail\)/);
  assert.match(mix, /chainDone\(originalLive \? onSuccess : null, pending\.onSuccess\)/);
});

test('Google rodada 17: gesto manual novo não herda teto do abort-retry armado', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  for (const src of [mix, tape]) {
    // callerManual é o manual de quem chamou, capturado ANTES do
    // pending órfão promover o voo (órfão preservado é continuação
    // e conta a tentativa; gesto novo zera o teto herdado).
    assert.match(src, /var callerManual = !!manual;/);
    assert.ok(src.indexOf('var callerManual') < src.indexOf('var armedRetry = armedAbortRetry;'));
    // O +1 do armed consumido na entrada só roda pra chamada
    // automática preemptando o retry no evento (rodada 16); PLAY/
    // overlay/SEEK resume manual nasce com abortRetryCount próprio
    // (0), então um AbortError dele ainda arma retry em vez de
    // desistir já no teto retries >= 2.
    assert.match(src, /if \(!callerManual\) abortRetryCount = Math\.max\(abortRetryCount \|\| 0, \(armedRetry\.retries \|\| 0\) \+ 1\);/);
    assert.doesNotMatch(src, /^\s*abortRetryCount = Math\.max\(abortRetryCount \|\| 0, \(armedRetry\.retries \|\| 0\) \+ 1\);/m);
    // Intenção/callbacks/resumeMuted do armed seguem herdados —
    // só o teto não passa pro gesto novo.
    assert.match(src, /manual = manual \|\| armedRetry\.manual;/);
    assert.match(src, /if \(resumeMutedFallback === undefined\) resumeMutedFallback = !!armedRetry\.resumeMuted;/);
  }
  assert.ok(mix.indexOf('var callerManual') < mix.indexOf('var orphanPending'));
  assert.ok(tape.indexOf('var callerManual') < tape.indexOf('manual = manual || !!pendingManualPlay;'));
});

test('Google rodada 18: manual rebaixado, pendente automático no desmute, mute manual desarma fallback', () => {
  const mix = fs.readFileSync(path.join(__dirname, '../server/routes/mixdrop.ts'), 'utf8');
  const tape = fs.readFileSync(path.join(__dirname, '../server/routes/streamtapeRoutes.ts'), 'utf8');
  // 1) Voo manual vivo não rebaixa pra automático no done só
  // porque o pendente é automático: MixDrop propaga manual do voo
  // original vivo (não stale/preservado); StreamTape idem, senão o
  // retry que falhasse nunca mandava o sendStatus do PLAY original
  // e um fallback MSE→nativo no retry perdia intenção/callbacks.
  assert.match(mix, /playWithMutedFallback\(pending\.el, pending\.playFn, !!\(pending\.manual \|\| \(originalLive && manual\)\),/);
  assert.doesNotMatch(mix, /playWithMutedFallback\(pending\.el, pending\.playFn, !!pending\.manual,/);
  assert.match(tape, /playWithMutedFallback\(!!\(pending \|\| \(!isStaleFlight\(\) && manual\)\)\);/);
  assert.doesNotMatch(tape, /playWithMutedFallback\(!!pending\);/);
  for (const src of [mix, tape]) {
    // 2) Pendente só automático não bloqueia o retry com som do
    // desmute manual no attemptMuted (sync e async): só pendente
    // MANUAL assume o desfecho, igual ao attempt.
    assert.doesNotMatch(src, /manualUnmutePending && [^\n]*!hasLivePending\(\)/);
    assert.strictEqual((src.match(/manualUnmutePending && [^\n]*!hasLiveManualPending\(\)/g) || []).length, 2);
    // 3) Mute manual desarma o fallback e o aviso só posta com o
    // fallback engajado (guarda central + resolve do attemptMuted):
    // mudo pedido pelo usuário não gera WATCHPLAY_AUTOPLAY_MUTED.
    assert.match(src, /if \(!mutedFallbackEngaged \|\| (autoplayMutedWarningPosted|mutedWarningPosted)/);
    assert.match(src, /if \(mutedFallbackEngaged\) postAutoplayMutedWarningOnce\(/);
    assert.doesNotMatch(src, /\{ postAutoplayMutedWarningOnce\(/);
    assert.doesNotMatch(src, /^\s*postAutoplayMutedWarningOnce\(/m);
    assert.match(src, /if \(!\w+\.muted\) mutedFallbackEngaged = true;/);
    assert.doesNotMatch(src, /^\s*mutedFallbackEngaged = true;/m);
  }
  // Falha terminal do mudo com pendente automático no mesmo
  // elemento absorve o pendente (callbacks encadeados, onMutedFail
  // 1x) em vez de outra rodada attempt→attemptMuted bloqueada;
  // pendente manual/outro elemento/pausa o done decide.
  assert.match(mix, /var absorbAutoPendingOnMutedFail = function \(\) \{\s*if \(!hasLivePending\(\) \|\| pendingManualPlay\.manual \|\| pendingManualPlay\.el !== el \|\| userPauseIntent \|\| !isLiveEl\(el\) \|\| !el\.paused\) return false;\s*absorbAutoPending\(\);/);
  assert.strictEqual((mix.match(/absorbAutoPendingOnMutedFail\(\);/g) || []).length, 2);
  // StreamTape: pendente automático cai na falha terminal do mudo
  // (sync e async), sem tocar no pendente manual nem no da fonte
  // nativa (voo stale sai antes).
  assert.strictEqual((tape.match(/pendingAutoPlay = false;/g) || []).length >= 4, true);
  assert.match(tape, /if \(abortSync \|\| !\(e && e\.name === "AbortError"\)\) pendingAutoPlay = false;/);
  assert.match(tape, /if \(retryAbort \|\| !\(err && err\.name === "AbortError"\)\) pendingAutoPlay = false;/);
  // MUTE / SET_MUTED(true) / SET_VOLUME(0) desarmam nos dois
  // wrappers (MixDrop: art e v no SET_VOLUME).
  assert.match(mix, /case "MUTE":\s*manualUnmutePending = false;\s*mutedFallbackEngaged = false;/);
  assert.strictEqual((mix.match(/\} else \{ manualUnmutePending = false; mutedFallbackEngaged = false; \}/g) || []).length, 3);
  assert.match(tape, /d\.type === "MUTE" && v\) \{ manualUnmutePending = false; mutedFallbackEngaged = false;/);
  assert.strictEqual((tape.match(/\} else \{ manualUnmutePending = false; mutedFallbackEngaged = false; \}/g) || []).length, 2);
});

test('Google rodada 19: warmByse decide igual no retorno normal e no catch', () => {
  const modal = fs.readFileSync(path.join(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
  const warm = modal.slice(
    modal.indexOf('const warmByseAndRefreshHints'),
    modal.indexOf('episodeNavRef.current = { episodeNumbers'),
  );
  // Decisão final única: identity trocada não decide nem cacheia a
  // antiga; unavailable fresco rebaixa warm antes de julgar sucesso.
  assert.match(warm, /const settleByseDecision = \(\) => \{\s*if \(healthIdentityRef\.current !== identity\) \{ entry\.success = false; return false; \}\s*const denied = demoteByseWarmIfUnavailable\(identity\);/);
  // Sucesso cacheável (coalesce 30s) só com hint final quente e sem
  // negação — inclusive quando exceção veio depois da promoção a
  // warm e o catch assenta a decisão.
  assert.match(warm, /entry\.success = !denied && startupHintsRef\.current\.identity === identity &&\s*startupHintsRef\.current\.hints\.srv_byse\?\.warm === true &&\s*freshByseHealthState\(identity\) !== 'unavailable';/);
  // Health fresco available/unavailable decide mesmo sem sucesso
  // quente, no retorno normal e no catch: seletor não repete
  // skeleton/verificação com BYSE já decidido.
  assert.match(warm, /return entry\.success \|\| denied \|\| freshByseHealthDecides\(identity\);/);
  assert.strictEqual((warm.match(/return settleByseDecision\(\);/g) || []).length, 2);
  assert.match(warm, /\} catch \{ return settleByseDecision\(\); \} finally \{/);
  assert.doesNotMatch(warm, /return entry\.success \|\| demoteByseWarmIfUnavailable\(identity\);/);
  assert.doesNotMatch(warm, /\} catch \{ return demoteByseWarmIfUnavailable\(identity\); \}/);
  // Sem sucesso quente, finally continua limpando o coalesce:
  // decisão por health não vira cache de sucesso por 30s.
  assert.match(warm, /if \(!entry\.success && byseWarmRefreshRef\.current === entry\) byseWarmRefreshRef\.current = null;/);
});
