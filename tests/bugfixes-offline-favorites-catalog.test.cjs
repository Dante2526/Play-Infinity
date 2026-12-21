const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Bug 1 & 5: downloadService aborta downloads ativos, limpa blobs offline e marca status error em falhas', () => {
  const storage = read('src/services/offlineStorage.ts');
  assert.match(storage, /export async function clearAllBlobs\(\)/);

  const dl = read('src/services/downloadService.ts');
  assert.match(dl, /activeDownloadControllers = new Map<string, AbortController>\(\)/);
  // União atual inclui fila ("queued") e download externo ("external").
  assert.match(dl, /export type ActiveDownloadStatus = \"queued\" \| \"retrying\" \| \"starting\" \| \"downloading\" \| \"external\" \| \"completed\" \| \"error\"/);
  assert.match(dl, /activeCtrl\.abort\(\)/);
  assert.match(dl, /trackPendingBlobDelete\(id, deleteBlob\(id\)\)/);
  assert.match(dl, /trackPendingBlobDelete\("\*", clearAllBlobs\(\)\)/);
  assert.match(dl, /fetchDownloadBody\(\{[\s\S]{0,160}url: resolvedUrl,[\s\S]{0,80}signal: abortController\.signal,/);
  assert.match(dl, /status:\s*"error"/);

  const page = read('src/pages/DownloadsPage.tsx');
  assert.match(page, /retainOfflineBlobUrl\(playUrl\)/); // retenção por geração: revogar a anterior matava o <video> em usounca no unmount (mini-player pode seguir tocando)

  const widget = read('src/components/FloatingDownloadWidget.tsx');
  assert.match(widget, /activeDownload\.status === "error"/);

  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /activeIframeUrl\.startsWith\("blob:"\)/);
  assert.match(modal, /_capacitor_file_/);
});

test('Bug 2: playbackHistory aplica sanitizeForFirestore em todos os setDoc de not-found', () => {
  const src = read('src/services/playbackHistory.ts');
  // Garante que nenhuma escrita Firestore envia `historicoReproducao: store` cru (com undefined)
  assert.equal(/historicoReproducao:\s*store\b/.test(src), false);
  // Contrato novo: payload enxuto via historyCloudPayload (que sanitiza
  // por item) + escrita incremental por chave, nunca mapa cru.
  assert.ok(src.includes('historyCloudPayload(result.store)'), 'mapa da nuvem sai enxuto/sanitizado');
  assert.ok(src.includes('diffHistoryCloudMaps'), 'escrita incremental por diff de chaves');
});

test('Bug 3: favorites e /api/track-play isolam movie vs series com o mesmo TMDB ID', () => {
  const fav = read('src/services/favorites.ts');
  assert.match(fav, /const map = new Map<string, CatalogItem>\(\)/);
  assert.match(fav, /const compositeKey = `\$\{normalizedType\}:\$\{item\.id\}`/);
  assert.match(fav, /export const getCatalogItemByTypeAndId/);
  assert.equal(fav.includes("formatImageUrl(details.backdrop_path || details.poster_path, 'original')"), false);

  const catalog = read('server/routes/catalog.ts');
  assert.match(catalog, /tmdb:\$\{safeType\}:\$\{safeTmdbId\}/);
  // Item 6 da bateria: o find inline virou findMostWatchedMatch
  // (chave tipo:tmdbId + adoção de legado sem type só com título
  // batendo); o isolamento movie vs series segue o mesmo contrato.
  assert.match(catalog, /findMostWatchedMatch\(/);
  assert.match(read('src/services/mostWatchedLogic.ts'), /const key = `\$\{type\}:\$\{tmdbId\}`/);
});

test('Bug 4: GlobalCatalogPage e ProviderPage resetam paginação sincronamente sem fetch fantasma', () => {
  const globalCat = read('src/pages/GlobalCatalogPage.tsx');
  assert.match(globalCat, /const prevTypeRef = useRef\(type\)/);
  assert.match(globalCat, /const effectivePage = typeChanged \? 1 : currentPage/);
  // Pager por cursor: a página efetiva (reset síncrono) é a pedida ao
  // pager, e o fetch por página TMDB usa o tipo já trocado — sem
  // fetch fantasma da página/recorte anterior.
  assert.match(globalCat, /pager\.getPage\(effectivePage\)/);
  assert.match(globalCat, /discoverMovies\(pg, genreId/);
  assert.match(globalCat, /discoverSeries\(pg, genreId/);
  assert.doesNotMatch(globalCat, /getPage\(currentPage\)/);

  const provider = read('src/pages/ProviderPage.tsx');
  assert.match(provider, /const prevProviderRef = useRef\(provider\)/);
  assert.match(provider, /const effectivePage = providerChanged \? 1 : currentPage/);
  assert.match(provider, /if \(filterGenre !== 'all'\) setFilterGenre\('all'\)/);
  assert.match(provider, /pager\.getPage\(effectivePage\)/);
  assert.match(provider, /getProviderMovies\(provider, pg,/);
  assert.match(provider, /getProviderSeries\(provider, pg,/);
  assert.doesNotMatch(provider, /getPage\(currentPage\)/);
});
