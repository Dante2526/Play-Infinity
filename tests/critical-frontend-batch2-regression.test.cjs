const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

function loadTs(rel, extra = {}) {
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', rel)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    define: { 'import.meta.env.VITE_PROXY_URL': '""' },
    ...extra,
  });
  const m = new Module(__filename, module);
  m._compile(build.outputFiles[0].text, __filename);
  return m.exports;
}

const integration = loadTs('src/utils/playerIntegration.ts');
const vtt = loadTs('src/utils/vttParser.ts');
const startup = loadTs('src/services/playbackStartup.ts');

// playbackHistory importa Firebase/tmdb/favorites: externos + stubs, como
// em tests/episode-grid-resume.test.cjs.
function loadHistory() {
  const build = esbuild.buildSync({
    entryPoints: [path.join(__dirname, '..', 'src/services/playbackHistory.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['firebase/*', './firebase', './tmdb', './favorites'],
  });
  const code = build.outputFiles[0].text;
  const mod = { exports: {} };
  const stubRequire = (id) => {
    if (id.includes('firebase')) return { db: null, auth: null, doc: () => {}, getDoc: async () => ({}), setDoc: async () => {}, updateDoc: async () => {} };
    if (id.includes('tmdb')) return { getDetails: async () => null };
    if (id.includes('favorites')) return { getAllCatalogItems: () => [] };
    return require(id);
  };
  new Function('require', 'module', 'exports', code)(stubRequire, mod, mod.exports);
  return mod.exports;
}
const history = loadHistory();

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// --- Próximo episódio: temporada com buraco --------------------------------

test('computeNextEpisode: [1,2,3,5] assistindo E3 avança para E5, não pula a temporada', () => {
  const episodesList = [1, 2, 3, 5].map((n) => ({ episode_number: n, name: `Ep ${n}` }));
  const next = integration.computeNextEpisode({
    isSeries: true, episode: 3, season: 1, episodesList, availableSeasons: [1, 2],
  });
  assert.equal(next.episode_number, 5);
  assert.equal(next.seasonNumber, 1);
  assert.equal(next.isNextSeason, false);
});

test('computeNextEpisode: próximo disponível ainda não lançado retorna null', () => {
  const future = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const episodesList = [
    { episode_number: 3, name: 'Ep 3' },
    { episode_number: 5, name: 'Ep 5', air_date: future },
  ];
  const next = integration.computeNextEpisode({
    isSeries: true, episode: 3, season: 1, episodesList, availableSeasons: [1, 2],
  });
  assert.equal(next, null);
});

test('computeNextEpisode: fim de temporada salta para a menor temporada maior disponível ([1,3])', () => {
  const episodesList = [1, 2].map((n) => ({ episode_number: n, name: `Ep ${n}` }));
  const next = integration.computeNextEpisode({
    isSeries: true, episode: 2, season: 1, episodesList, availableSeasons: [1, 3],
  });
  assert.equal(next.seasonNumber, 3);
  assert.equal(next.episode_number, 1);
  assert.equal(next.isNextSeason, true);
});

test('maxEpisodeNumber/nextAvailableEpisodeNumber usam o maior/próximo número, não a contagem', () => {
  assert.equal(integration.maxEpisodeNumber([{ episode_number: 1 }, { episode_number: 5 }, { episode_number: 3 }]), 5);
  assert.equal(integration.maxEpisodeNumber([1, 2, 3, 5]), 5);
  assert.equal(integration.maxEpisodeNumber([]), 0);
  assert.equal(integration.maxEpisodeNumber(undefined), 0);
  assert.equal(integration.nextAvailableEpisodeNumber([1, 2, 3, 5], 3), 5);
  assert.equal(integration.nextAvailableEpisodeNumber([1, 2, 3, 5], 5), null);
  assert.equal(integration.nextAvailableEpisodeNumber([], 3), null);
});

test('shouldMarkWatchedOnAdvance: só ended ou avanço com >=90% marca assistido', () => {
  assert.equal(integration.shouldMarkWatchedOnAdvance({ advancing: true, currentTime: 950, duration: 1000 }), true);
  assert.equal(integration.shouldMarkWatchedOnAdvance({ advancing: true, currentTime: 900, duration: 1000 }), true);
  // Espiar o próximo episódio no meio do atual não marca.
  assert.equal(integration.shouldMarkWatchedOnAdvance({ advancing: true, currentTime: 500, duration: 1000 }), false);
  // Voltar nunca marca, mesmo perto do fim.
  assert.equal(integration.shouldMarkWatchedOnAdvance({ advancing: false, currentTime: 990, duration: 1000 }), false);
  // Ended marca independente da posição reportada.
  assert.equal(integration.shouldMarkWatchedOnAdvance({ advancing: false, ended: true, currentTime: 10, duration: 1000 }), true);
  // Sem duração conhecida não dá para afirmar progresso.
  assert.equal(integration.shouldMarkWatchedOnAdvance({ advancing: true, currentTime: 950, duration: 0 }), false);
});

// --- Startup: prioridade de áudio antes de saúde ---------------------------

test('orderStartupCandidates: dublado unknown não perde para legendado available; dublado unavailable perde', () => {
  const hints = {
    srv_dub: { listed: true, warm: true, audioPriority: 0 },
    srv_sub: { listed: true, warm: true, audioPriority: 2 },
  };
  const unknownDub = startup.orderStartupCandidates(
    ['srv_sub', 'srv_dub'],
    { srv_dub: { state: 'unknown' }, srv_sub: { state: 'available' } },
    hints,
  );
  assert.deepEqual(unknownDub, ['srv_dub', 'srv_sub']);

  const deadDub = startup.orderStartupCandidates(
    ['srv_dub', 'srv_sub'],
    { srv_dub: { state: 'unavailable' }, srv_sub: { state: 'available' } },
    hints,
  );
  assert.deepEqual(deadDub, ['srv_sub', 'srv_dub']);
});

test('nextStartupKey: fallback também respeita (audioPriority, saúde)', () => {
  const hints = {
    srv_dub: { listed: true, warm: true, audioPriority: 0 },
    srv_sub: { listed: true, warm: true, audioPriority: 2 },
  };
  const health = { srv_dub: { state: 'unknown' }, srv_sub: { state: 'available' } };
  assert.equal(startup.nextStartupKey(['srv_sub', 'srv_dub'], new Set(), health, hints), 'srv_dub');
  const deadHealth = { srv_dub: { state: 'unavailable' }, srv_sub: { state: 'available' } };
  assert.equal(startup.nextStartupKey(['srv_dub', 'srv_sub'], new Set(), deadHealth, hints), 'srv_sub');
});

test('preparePlaybackStartup: probe tardio é abortado após a seleção e não publica saúde', async () => {
  const input = { id: '84958', type: 'tv', season: 1, episode: 4, keys: ['srv_mixdrop', 'srv_watchplay'], preferred: 'srv_mixdrop' };
  const identity = 'tv:84958:1:4';
  const hints = { srv_mixdrop: { listed: true, warm: true }, srv_watchplay: { listed: true, warm: true } };
  let slowAborted = false;
  const fetcher = async (raw, { signal }) => {
    const url = new URL(raw, 'https://test');
    if (url.pathname.endsWith('candidates')) return Response.json({ identity, servers: hints });
    const key = url.searchParams.get('servers');
    if (key === 'srv_watchplay') {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 60);
        signal.addEventListener('abort', () => { slowAborted = true; clearTimeout(t); reject(new Error('aborted')); }, { once: true });
      });
    }
    return Response.json({ identity, servers: { [key]: { state: 'available', checkedAt: Date.now() } } });
  };
  const published = [];
  const plan = await startup.preparePlaybackStartup(input, new AbortController().signal, (h) => published.push(h), fetcher);
  assert.equal(plan.selected, 'srv_mixdrop');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(slowAborted, true, 'probe tardio recebe abort após Promise.any resolver');
  assert.ok(published.every((h) => !h.srv_watchplay), 'onHealth não é chamado pelo probe tardio');
});

// --- Histórico: identidade, uid, tombstones, poda --------------------------

test('identidade de playback: status do episódio anterior não salva no novo', () => {
  const ep3 = history.playbackIdentityKey(94605, 1, 3);
  const ep4 = history.playbackIdentityKey(94605, 1, 4);
  assert.equal(history.shouldSaveProgressForIdentity(ep3, ep3), true);
  assert.equal(history.shouldSaveProgressForIdentity(ep3, ep4), false);
  assert.equal(history.shouldSaveProgressForIdentity(undefined, ep4), false);
  // Filme sem season/episode tem identidade estável própria.
  assert.equal(
    history.shouldSaveProgressForIdentity(history.playbackIdentityKey(123), history.playbackIdentityKey('123')),
    true,
  );
});

test('shouldSyncForUid: sync só prossegue na mesma conta que agendou', () => {
  assert.equal(history.shouldSyncForUid('uid-a', 'uid-a'), true);
  assert.equal(history.shouldSyncForUid('uid-a', 'uid-b'), false);
  assert.equal(history.shouldSyncForUid('uid-a', null), false);
  assert.equal(history.shouldSyncForUid(null, 'uid-a'), false);
});

test('mergeDeletedStores: por chave vence o maior timestamp (tombstone novo não é apagado por cópia velha)', () => {
  const merged = history.mergeDeletedStores(
    { '1': 100, '2': 500 },
    { '1': 300, '3': 50 },
  );
  assert.deepEqual(merged, { '1': 300, '2': 500, '3': 50 });
});

test('pruneHistoryStore: mantém os mais recentes e devolve os podados p/ tombstone', () => {
  const store = {
    a: { id: 'a', updatedAt: 10 },
    b: { id: 'b', updatedAt: 30 },
    c: { id: 'c', updatedAt: 20 },
  };
  const { store: keptStore, pruned } = history.pruneHistoryStore(store, 2);
  // Chaves canônicas do modelo por episódio: pointer é `<tipo>:<id>`.
  assert.deepEqual(Object.keys(keptStore).sort(), ['movie:b', 'movie:c']);
  assert.deepEqual(pruned.map((i) => i.id), ['a']);
  const untouched = history.pruneHistoryStore(store, 25);
  assert.deepEqual(Object.keys(untouched.store).sort(), ['movie:a', 'movie:b', 'movie:c']);
  assert.deepEqual(untouched.pruned, []);
});

test('findSavedEpisodeResume: episódio concluído (>=96%) não oferece resume', () => {
  const base = {
    id: '94605', tmdbId: 94605, title: 'Arcane', type: 'series', mediaType: 'series',
    season: 1, episode: 3, duration: 2400, serverKey: 'srv_mixdrop', updatedAt: Date.now(),
  };
  const completed = [{ ...base, currentTime: 2350, progressPercent: 97, completed: true }];
  assert.equal(history.findSavedEpisodeResume(completed, { id: 94605, tmdbId: 94605 }, 1, 3), null);
  const inProgress = [{ ...base, currentTime: 840, progressPercent: 35 }];
  assert.deepEqual(
    history.findSavedEpisodeResume(inProgress, { id: 94605, tmdbId: 94605 }, 1, 3),
    { currentTime: 840, serverKey: 'srv_mixdrop' },
  );
});

// --- Legendas: cue longa sobreposta ----------------------------------------

test('findActiveSubtitleText: cue longa sobreposta a >20 falas curtas não some', () => {
  const cues = [{ start: 0, end: 120, text: 'placa longa' }];
  for (let i = 0; i < 40; i++) {
    cues.push({ start: 2 + i * 2, end: 3 + i * 2, text: `fala ${i}` });
  }
  cues.sort((a, b) => a.start - b.start);
  // Em 83s nenhuma fala curta está ativa; só a cue longa cobre o instante.
  assert.equal(vtt.findActiveSubtitleText(cues, 83), 'placa longa');
  // Cues simultâneos são combinados: fala curta + placa longa juntas.
  const combined = vtt.findActiveSubtitleText(cues, 80.5);
  assert.ok(combined.includes('fala 39') && combined.includes('placa longa'));
});

// --- Wiring (complemento): modal/skin usam as guardas acima ----------------

test('wiring: skin carimba identidade no status e guarda o save; modal usa ref e epoch', () => {
  const skin = read('src/components/NetflixPlayerSkin.tsx');
  assert.match(skin, /identity: currentIdentityRef\.current/);
  assert.match(skin, /shouldSaveProgressForIdentity\(playerStatus\.identity, currentIdentity\)/);
  // Escolha manual de legenda mora em useSubtitleCues (Fase 2 da refatoração)
  assert.match(read('src/hooks/useSubtitleCues.ts'), /subtitleManuallyChosenRef/);

  const modal = read('src/components/VideoPlayerModal.tsx');
  // Decisão de suprimir SEEK lê a URL pelo ref (não closure stale) via
  // urlAlreadyCarriesResumeTime — Watch/VIP não honram t e recebem SEEK.
  assert.match(modal, /urlAlreadyCarriesResumeTime\(\s*\n?\s*selectedServerKey, activeIframeUrlRef\.current, target\)/);
  assert.doesNotMatch(modal, /test\(activeIframeUrl \|\| ""\)/);
  assert.match(modal, /extractEpoch !== serverSelectionEpochRef\.current/);
  const seasonHook = read('src/hooks/useSeasonEpisodes.ts');
  assert.match(seasonHook, /maxEpisodeNumber\(filteredSeasonEpisodes\)/);
});
