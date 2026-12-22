// Bateria externa v1.5.111 — itens 4, 5 e 6 (server/legenda).
// 4: restore pós-renovação BYSE ignorava renewalMuted===false (desmute
//    durante a renovação) — core já registrava false nos handlers.
// 5: replace de URI="..." sem /g em saimo/anime (2ª URI da linha vazava
//    direta, sem proxy); irmãos live/watch/byse já usam /g.
// 6: cleanup do useSubtitleLookup abortava o controller mas não chamava
//    deadline.clear() (timer de 18s órfão até o finally da promise).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 4 — executa o trecho de restore extraído da fonte, nos 3 estados.
test('4: restore BYSE reaplica renewalMuted false/true e preserva null', () => {
  const routes = read('server/routes/byseRoutes.ts');
  const m = routes.match(/if\(renewalVolume!==null\) v\.volume=renewalVolume; ([^}]+)\}catch/);
  assert.ok(m, 'trecho de restore volume/muted presente');
  const restoreMuted = new Function('v', 'renewalMuted', m[1]);

  // Desmutou durante a renovação: elemento remutado pelo reload volta
  // a tocar com som (antes: if(renewalMuted) ignorava o false).
  const unmuted = { muted: true };
  restoreMuted(unmuted, false);
  assert.equal(unmuted.muted, false);
  // Mutou/estava mudo: continua mudo.
  const muted = { muted: false };
  restoreMuted(muted, true);
  assert.equal(muted.muted, true);
  // Sem captura (null): não mexe — fallback mudo do autoplay decide.
  const untouched = { muted: true };
  restoreMuted(untouched, null);
  assert.equal(untouched.muted, true);

  // O core registra o desmute durante a renovação (lado que já estava
  // certo) e o restore vem ANTES do playOrMutedFallback, que ainda pode
  // remutar + avisar se o autoplay com som for bloqueado.
  const core = read('server/services/byse/core.ts');
  assert.match(core, /"UNMUTE" && v\) \{ v\.muted = false; if \(renewing && typeof renewalMuted !== "undefined"\) renewalMuted = false; \}/);
  assert.match(core, /"SET_MUTED"\) \{ v\.muted = !!d\.muted; if \(renewing && typeof renewalMuted !== "undefined"\) renewalMuted = !!d\.muted; \}/);
  const iRestore = routes.indexOf(m[1]);
  const iPlay = routes.indexOf('if(!desiredPaused)playOrMutedFallback();else v.pause();', iRestore);
  assert.ok(iPlay > iRestore, 'playOrMutedFallback preservado após o restore');
});

// 5 — a regex extraída da fonte reescreve TODAS as URIs da linha.
for (const rel of ['server/routes/saimoRoutes.ts', 'server/routes/animeStreamRoutes.ts']) {
  test(`5: ${rel} reescreve todas as URI="..." da linha (flag /g)`, () => {
    const src = read(rel);
    const m = src.match(/trimmed\.replace\((\/URI="\(\[\^"\]\+\)"\/[a-z]*),/);
    assert.ok(m, 'replace de URI= presente');
    const literal = m[1];
    const flags = literal.slice(literal.lastIndexOf('/') + 1);
    assert.ok(flags.includes('g'), `flag /g presente (flags=${flags || 'nenhuma'})`);
    // Regex literal inline (criada a cada linha, como nos irmãos): sem
    // reuso stateful de lastIndex entre linhas/chamadas.
    const re = new RegExp('URI="([^"]+)"', flags);
    const line = '#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8",URI="subs.vtt"';
    const out = line.replace(re, (_, uri) => `URI="/proxy?url=${uri}"`);
    assert.equal(out, '#EXT-X-MEDIA:TYPE=AUDIO,URI="/proxy?url=audio.m3u8",URI="/proxy?url=subs.vtt"');
    // 2ª chamada com a mesma regex global não pula match (replace zera
    // lastIndex); linha de URI única segue idêntica ao comportamento antigo.
    assert.equal('#EXT-X-KEY:URI="key.bin"'.replace(re, (_, uri) => `URI="/proxy?url=${uri}"`),
      '#EXT-X-KEY:URI="/proxy?url=key.bin"');
  });
}

// 6 — todo cleanup do efeito principal desarma o deadline.
test('6: cleanup do useSubtitleLookup chama deadline.clear()', () => {
  const src = read('src/hooks/useSubtitleLookup.ts');
  // Cleanup final do efeito (troca de título/episódio/fechar): aborta E
  // desarma o timer de 18s, igual ao cleanup do ramo offline.
  assert.match(src, /return \(\) => \{\n\s+cancelled = true;\n\s+controller\.abort\(\);\n\s+deadline\.clear\(\);\n\s+\};\n\s+\}, \[isOpen, tmdbId/);
  // Nenhum cleanup do arquivo aborta sem clear no mesmo bloco.
  for (const block of src.matchAll(/return \(\) => \{[^}]*controller\.abort\(\);[^}]*\};/g)) {
    assert.ok(block[0].includes('deadline.clear()'), `cleanup sem deadline.clear(): ${block[0]}`);
  }
});

// 4b — irmãos pendingMuted (Saimo/Streamberry/AniDigital): mesmo
// contrato do BYSE, apontado pela segunda opinião NVIDIA. Restore
// reaplica false e os handlers registram a intenção durante a janela
// de captura; sem ação do usuário, o capturado decide (fallback mudo
// do autoplay roda depois do restore e ainda pode remutar).
for (const rel of [
  'server/routes/saimoRoutes.ts',
  'server/services/streamberryResolver.ts',
  'server/services/anidigitalResolver.ts',
]) {
  test(`4b: ${rel} restore pendingMuted !==null + handlers registram intenção`, () => {
    const src = read(rel);
    assert.match(src, /if \(pendingMuted !== null\) v\.muted = pendingMuted;/);
    assert.doesNotMatch(src, /if \(pendingMuted\) v\.muted = true;/);
    assert.match(src, /"UNMUTE" && v\) \{ v\.muted = false; if \(pendingMuted !== null\) pendingMuted = false;/);
    assert.match(src, /"SET_MUTED" && v\) \{\s+v\.muted = !!d\.muted;\s+if \(pendingMuted !== null\) pendingMuted = !!d\.muted;/);
  });
}
