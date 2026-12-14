// Bug #9: setupInitialServer sobrescrevia targetUrl com
// buildBalancedMixdropUrl(undefined, ...) — descartava o fileId ja
// resolvido (backend re-resolvia o catalogo) e, com o modal ja montado
// trocando de episodio, a closure velha de season/episode fazia
// sameEpisode=false -> time:0 -> ?t= removido (MSE de 0:00).
// Irmao: buildMixdropFallbackUrl sem alvo usava a closure antiga na
// troca de episodio/temporada (contexto s/e do episodio anterior).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('setup: montagem final preserva fid resolvido e reaplica ?t=', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  assert.doesNotMatch(src, /targetUrl = buildBalancedMixdropUrl\(undefined, targetSeason, targetEpisode\)/);
  assert.match(src, /let initialMixdropFid: string \| null = null;/);
  assert.equal((src.match(/initialMixdropFid = fid;/g) || []).length, 2);
  assert.match(src, /const fid = initialMixdropFid \|\| mixdropFileIdsRef\.current\[fidKey\] \|\| urlFid;/);
  assert.match(
    src,
    /targetUrl = withResumeTimeParam\(\s*buildBalancedMixdropUrl\(fid, targetSeason, targetEpisode\) \|\| targetUrl,\s*lastKnownTimeRef\.current,\s*\);/,
  );
});

test('setup: fid extraido da URL nao aceita id fabricado (tt/digitos)', () => {
  const src = read('src/components/VideoPlayerModal.tsx');
  assert.match(src, /!\/\^tt\\d\+\$\/\.test\(m\[1\]\) && !\/\^\\d\+\$\/\.test\(m\[1\]\)/);
});

test('irmao: fallback recebe episodio-alvo, nao closure velha', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /buildMixdropFallbackUrl = useCallback\(\(targetSeason = season, targetEpisode = episode\)/);
  assert.match(modal, /buildBalancedMixdropUrl\(undefined, targetSeason, targetEpisode\)!/);
  const nav = read('src/hooks/useEpisodeNavigation.ts');
  assert.doesNotMatch(nav, /buildMixdropFallbackUrl\(\)/);
  assert.match(nav, /buildMixdropFallbackUrl\(season, newEpisode\)/);
  assert.match(nav, /buildMixdropFallbackUrl\(newSeason, targetEpisode\)/);
});
