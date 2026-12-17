/**
 * Regressões da auditoria front (itens 7, 8, 13 + baixos):
 *  7. useSubscription: await do legado/retry da conta anterior aplicava
 *     status (e cache com uid novo) sobre a conta nova.
 *  8. ReportBugModal: fechar no sucesso cancelava o timer sem zerar o
 *     formulário — reabrir (outro título) continuava em "sucesso".
 * 13. useSeasonEpisodes: resolvedAsMovie fora das deps; catalog-season
 *     com resolvedId tt… e sem AbortController.
 * Baixos: saga local sem filtro de lançamento futuro; cache da agenda
 * sem escopo conta/perfil; voz com URL fixa em vez de getApiBaseUrl.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function compileModule(entry) {
  const output = await esbuild.build({
    stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, 'tests/virtual-auditoria-front.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('7: useSubscription checa geração após cada await e no applyStatus', () => {
  const src = read('src/hooks/useSubscription.ts');
  assert.match(src, /const applyStatus = \(data: any, gen: number\) => \{\s*if \(disposed \|\| gen !== authGeneration\) return;/);
  // Legado: guarda entre o getDoc e o applyStatus/bloco sem-doc.
  assert.match(src, /const legacySnap = await getDoc\(doc\(db, "users", targetUser\.uid\)\);[\s\S]{0,400}?if \(disposed \|\| gen !== authGeneration\) return;\s*if \(legacySnap\.exists\(\)\) \{\s*applyStatus\(legacySnap\.data\(\), gen\);/);
  // Retry do listener com erro: mesma guarda.
  assert.match(src, /const retrySnap = await getDoc\(docFn\(db, "usuarios", targetUser\.uid\)\);\s*if \(disposed \|\| gen !== authGeneration\) return;/);
  // Nenhum applyStatus sem geração sobrou.
  assert.doesNotMatch(src, /applyStatus\((data|legacySnap\.data\(\)|retrySnap\.data\(\)|dataRef\.current)\);/);
  // Reconcile: inflight é por conta.
  const rec = read('src/services/subscriptionReconcile.ts');
  assert.match(rec, /if \(inflight && inflightUid === user\.uid\) return inflight;/);
});

test('8: ReportBugModal zera sucesso/formulário ao fechar e ao trocar de título', () => {
  const src = read('src/components/ReportBugModal.tsx');
  assert.match(src, /const resetForm = \(\) => \{[\s\S]*?setSuccess\(false\);[\s\S]*?setDescription\(''\);[\s\S]*?setImageFile\(null\);[\s\S]*?setError\(null\);/);
  assert.match(src, /const handleClose = \(\) => \{[\s\S]*?if \(isSubmitting\) return;[\s\S]*?if \(success\) \{\s*resetForm\(\);/);
  // Troca de título/episódio com o modal montado reseta.
  assert.match(src, /lastIdentityRef\.current !== identity[\s\S]*?resetForm\(\);/);
  // Submit que resolve após reset não pousa sucesso no formulário novo.
  assert.match(src, /if \(formGenRef\.current !== submitGen\) return;\s*setSuccess\(true\);/);
  // Timer de sucesso também zera tudo (via resetForm), não só parte.
  assert.match(src, /successTimerRef\.current = setTimeout\(\(\) => \{\s*resetForm\(\);\s*onClose\(\);/);
});

test('13: useSeasonEpisodes deps, id numérico e AbortController', () => {
  const src = read('src/hooks/useSeasonEpisodes.ts');
  assert.match(src, /\}, \[isOpen, isSeries, resolvedAsMovie, seriesDetails, tmdbId, resolvedId, season\]\);/);
  assert.match(src, /catalog-season\?tmdb_id=\$\{numericId\}/);
  assert.doesNotMatch(src, /catalog-season\?tmdb_id=\$\{resolvedId\}/);
  assert.match(src, /new AbortController\(\)/);
  assert.match(src, /signal: controller\?\.signal/);
  assert.match(src, /return \(\) => \{ controller\?\.abort\(\); \};/);
  // Contagem conhecida não vaza entre títulos.
  assert.match(src, /useEffect\(\(\) => \{\s*setKnownSeasonCounts\(\{\}\);\s*\}, \[numericId\]\);/);
  // Irmão DetailsPage: mesmo fetch com abort + id numérico validado.
  const details = read('src/pages/DetailsPage.tsx');
  assert.match(details, /Number\.isInteger\(numericTmdbId\)/);
  assert.match(details, /catalog-season\?tmdb_id=\$\{numericTmdbId\}/);
});

test('baixo: saga local não oferece sequência ainda não lançada', async () => {
  const { isFutureReleaseDate } = await compileModule('src/utils/releaseDate.ts');
  assert.equal(isFutureReleaseDate('2027-01-01', '2026-12-17'), true);
  assert.equal(isFutureReleaseDate('2026-12-17', '2026-12-17'), false);
  assert.equal(isFutureReleaseDate('2020-05-01', '2026-12-17'), false);
  assert.equal(isFutureReleaseDate('', '2026-12-17'), false);
  assert.equal(isFutureReleaseDate(undefined, '2026-12-17'), false);
  const src = read('src/hooks/useNextMovieInfo.ts');
  // As duas vias (coleção oficial e saga local) usam o mesmo filtro.
  assert.equal((src.match(/isFutureReleaseDate\(/g) || []).length >= 2, true);
  assert.match(src, /details && isFutureReleaseDate\(details\.release_date\)/);
});

test('baixo: cache da agenda escopado por conta+perfil+favoritos', async () => {
  const { scheduleCacheSignature, scheduleCacheMatches, SCHEDULE_CACHE_TTL_MS } =
    await compileModule('src/utils/scheduleCache.ts');
  const now = 1_000_000_000_000;
  const cache = (uid, profile, ids, savedAt = now) => ({
    savedAt, episodes: [{ id: 'e1' }], signature: scheduleCacheSignature(ids, uid, profile),
  });
  assert.equal(scheduleCacheMatches(cache('uidA', 'principal', [2, 1]), [1, 2], 'uidA', 'principal', now), true);
  // Mesmos ids, outra conta: não vaza.
  assert.equal(scheduleCacheMatches(cache('uidA', 'principal', [1, 2]), [1, 2], 'uidB', 'principal', now), false);
  // Mesmos ids, outro perfil: não vaza.
  assert.equal(scheduleCacheMatches(cache('uidA', 'principal', [1, 2]), [1, 2], 'uidA', 'kids1', now), false);
  // Favoritos diferentes: não casa.
  assert.equal(scheduleCacheMatches(cache('uidA', 'principal', [1, 2]), [1, 3], 'uidA', 'principal', now), false);
  // Boot pré-Auth (guest) e gravação pré-login não quebram o mesmo escopo.
  assert.equal(scheduleCacheMatches(cache('uidA', 'principal', [1]), [1], null, 'principal', now), true);
  assert.equal(scheduleCacheMatches(cache(null, 'principal', [1]), [1], 'uidA', 'principal', now), true);
  // Assinatura antiga (só ids) e cache vencido são rejeitados.
  assert.equal(scheduleCacheMatches({ savedAt: now, episodes: [], signature: '1,2' }, [1, 2], 'uidA', 'principal', now), false);
  assert.equal(scheduleCacheMatches(cache('uidA', 'principal', [1], now - SCHEDULE_CACHE_TTL_MS), [1], 'uidA', 'principal', now), false);
  // Os três pontos do contrato usam o helper (calendário, sino, leitura).
  for (const rel of ['src/components/ReleaseCalendarPage.tsx', 'src/services/notifications.ts', 'src/services/favorites.ts']) {
    assert.match(read(rel), /scheduleCache(Signature|Matches)/, rel);
  }
  assert.doesNotMatch(read('src/components/ReleaseCalendarPage.tsx'), /signature: \[\.\.\.favoriteIds\]/);
  assert.doesNotMatch(read('src/services/notifications.ts'), /signature: \[\.\.\.favoriteIds\]/);
});

test('baixo: voz usa getApiBaseUrl, sem URL fixa no hook', () => {
  const src = read('src/hooks/usePlayerVoiceAssistant.ts');
  assert.match(src, /import \{ getApiBaseUrl \} from '\.\.\/utils\/apiBaseUrl';/);
  assert.match(src, /const apiBase = getApiBaseUrl\(\);/);
  assert.doesNotMatch(src, /play-infinity\.stream/);
  // file: também não tem same-origin — fonte única cobre.
  assert.match(read('src/utils/apiBaseUrl.ts'), /protocol === 'file:'/);
  assert.match(read('src/utils/voiceCapture.ts'), /getApiBaseUrl\(\)/);
});
