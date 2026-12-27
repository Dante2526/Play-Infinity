const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const esbuild = require('esbuild');

/**
 * Auditoria 2026-12-27 de temporadas por partes (TMDB x fonte).
 * Modelo generalizado em src/utils/tmdbSourceSeasonMapping.ts:
 * split da T1 do TMDB, split por temporada do TMDB (Sabrina), parte
 * final aberta/em exibição (Frieren, Ranma, Wind Breaker, Re:Zero) e
 * absoluto (Steven Universo, Naruto). Black Clover e Lupin mantêm o
 * comportamento anterior (testes dedicados deles seguem valendo).
 *
 * Fora da tabela de propósito, sem modelo limpo/evidência completa:
 * La Casa de Papel (recorte), Apothecary Diaries e Blue Lock
 * (sobreposto), One Piece e Naruto Shippuden (absoluto sem contagens
 * fechadas), Rent-a-Girlfriend e Pokémon (incompletos).
 */

async function compile(relPath) {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: { contents: `export * from './${relPath}';`, resolveDir: root, loader: 'ts' },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false,
  });
  const filename = path.join(root, `tests/virtual-${path.basename(relPath, '.ts')}.cjs`);
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

const sum = list => list.reduce((total, n) => total + n, 0);

// Split fechado: por temporada do TMDB, as partes da fonte.
const SPLIT_CASES = [
  { id: 73223, name: 'Black Clover', parts: [[51, 51, 52, 16]] },
  { id: 96677, name: 'Lupin', parts: [[5, 5]] },
  { id: 79242, name: 'Sabrina', parts: [[11, 9], [8, 8]] }, // TMDB [20,16]
  { id: 95479, name: 'Jujutsu Kaisen', parts: [[24, 23, 12]] },
  { id: 62715, name: 'Dragon Ball Super', parts: [[18, 9, 19, 30, 55]] },
  { id: 127532, name: 'Solo Leveling', parts: [[12, 13]] },
  { id: 207468, name: 'Kaiju No. 8', parts: [[12, 11]] },
  { id: 240411, name: 'Dandadan', parts: [[12, 12]] },
  { id: 205050, name: 'Shangri-La Frontier', parts: [[25, 25]] },
  { id: 204832, name: 'Mashle', parts: [[12, 12]] },
  { id: 105009, name: 'Tokyo Revengers', parts: [[24, 13, 13, 12]] },
];

// Parte final aberta: partes fechadas + resto da T1 do TMDB na
// próxima temporada da fonte. openSample = resto num retrato em
// exibição (a parte aberta absorve qualquer resto, não só esse).
const OPEN_CASES = [
  { id: 209867, name: 'Frieren', parts: [28], openSample: 10 },
  { id: 259140, name: 'Ranma', parts: [12, 12], openSample: 6 },
  { id: 223500, name: 'Wind Breaker', parts: [13], openSample: 7 },
  { id: 65942, name: 'Re:Zero', parts: [25, 25, 16], openSample: 4 },
];

// Absoluto: contagens dos dois lados, fronteiras desencontradas.
const ABSOLUTE_CASES = [
  { id: 61175, name: 'Steven Universo', source: [52, 22, 28, 24, 28], tmdb: [49, 29, 24, 24, 28] },
  { id: 46260, name: 'Naruto', source: [220], tmdb: [52, 52, 54, 62] }, // fonte T1 absoluta
];

function assertPair(map, id, tmdb, source, label) {
  assert.deepEqual(
    map.mapTmdbEpisodeToSource(id, tmdb.season, tmdb.episode), source,
    `${label}: TMDB T${tmdb.season}E${tmdb.episode} -> fonte`,
  );
  assert.deepEqual(
    map.mapSourceEpisodeToTmdb(id, source.season, source.episode), tmdb,
    `${label}: fonte T${source.season}E${source.episode} -> TMDB`,
  );
}

test('split fechado: fronteiras e ida/volta de todos os episódios', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  for (const { id, name, parts } of SPLIT_CASES) {
    let sourceSeason = 1;
    parts.forEach((seasonParts, tmdbIndex) => {
      const tmdbSeason = tmdbIndex + 1;
      let offset = 0;
      for (const partCount of seasonParts) {
        // Primeiro e último episódio de cada parte, nos dois sentidos.
        assertPair(map, id,
          { season: tmdbSeason, episode: offset + 1 },
          { season: sourceSeason, episode: 1 }, name);
        assertPair(map, id,
          { season: tmdbSeason, episode: offset + partCount },
          { season: sourceSeason, episode: partCount }, name);
        // Temporada da fonte mora nesta temporada do TMDB, com offset.
        assert.deepEqual(map.mapSourceSeasonToTmdb(id, sourceSeason), {
          tmdbSeason, episodeOffset: offset, episodeCount: partCount,
        }, `${name}: range fonte T${sourceSeason}`);
        offset += partCount;
        sourceSeason += 1;
      }
      // Ida/volta de TODOS os episódios da temporada do TMDB.
      for (let episode = 1; episode <= offset; episode++) {
        const source = map.mapTmdbEpisodeToSource(id, tmdbSeason, episode);
        assert.deepEqual(
          map.mapSourceEpisodeToTmdb(id, source.season, source.episode),
          { season: tmdbSeason, episode },
          `${name}: volta TMDB T${tmdbSeason}E${episode}`,
        );
      }
    });
    // Temporadas reescritas: contagens do TMDB viram as partes.
    const tmdbSeasons = parts.map((seasonParts, i) => ({
      season_number: i + 1, episode_count: sum(seasonParts),
    }));
    assert.deepEqual(
      map.mapTmdbSeasonsToSource(id, tmdbSeasons).map(s => [s.season_number, s.episode_count]),
      parts.flat().map((count, i) => [i + 1, count]),
      `${name}: temporadas`,
    );
    // Temporada seguinte do TMDB (ainda não conhecida) desloca pelo
    // offset derivado, e o inverso fecha.
    const followingTmdb = parts.length + 1;
    const followingSource = sourceSeason;
    assertPair(map, id,
      { season: followingTmdb, episode: 1 },
      { season: followingSource, episode: 1 }, `${name} seguinte`);
    assert.deepEqual(map.mapSourceSeasonToTmdb(id, followingSource), {
      tmdbSeason: followingTmdb, episodeOffset: 0,
    }, `${name}: range seguinte`);
    // Excedente na última temporada conhecida fica na última parte.
    const lastTmdbSeason = parts.length;
    const lastTotal = sum(parts[parts.length - 1]);
    const lastPart = parts[parts.length - 1][parts[parts.length - 1].length - 1];
    assertPair(map, id,
      { season: lastTmdbSeason, episode: lastTotal + 1 },
      { season: followingSource - 1, episode: lastPart + 1 }, `${name} excedente`);
  }
});

test('Sabrina: split por temporada do TMDB, fronteiras literais', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  // TMDB [20,16] -> fonte [11,9,8,8].
  assertPair(map, 79242, { season: 1, episode: 11 }, { season: 1, episode: 11 }, 'Sabrina');
  assertPair(map, 79242, { season: 1, episode: 12 }, { season: 2, episode: 1 }, 'Sabrina');
  assertPair(map, 79242, { season: 1, episode: 20 }, { season: 2, episode: 9 }, 'Sabrina');
  assertPair(map, 79242, { season: 2, episode: 1 }, { season: 3, episode: 1 }, 'Sabrina');
  assertPair(map, 79242, { season: 2, episode: 8 }, { season: 3, episode: 8 }, 'Sabrina');
  assertPair(map, 79242, { season: 2, episode: 9 }, { season: 4, episode: 1 }, 'Sabrina');
  assertPair(map, 79242, { season: 2, episode: 16 }, { season: 4, episode: 8 }, 'Sabrina');
  assertPair(map, 79242, { season: 3, episode: 1 }, { season: 5, episode: 1 }, 'Sabrina seguinte');
  assert.deepEqual(
    map.mapTmdbSeasonsToSource(79242, [
      { season_number: 1, episode_count: 20 },
      { season_number: 2, episode_count: 16 },
    ]).map(s => [s.season_number, s.episode_count]),
    [[1, 11], [2, 9], [3, 8], [4, 8]],
  );
});

test('parte final aberta: resto cresce na temporada em exibição da fonte', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  for (const { id, name, parts, openSample } of OPEN_CASES) {
    const closedTotal = sum(parts);
    const openSeason = parts.length + 1;
    // Fronteiras das partes fechadas.
    let offset = 0;
    parts.forEach((partCount, i) => {
      assertPair(map, id,
        { season: 1, episode: offset + 1 }, { season: i + 1, episode: 1 }, name);
      assertPair(map, id,
        { season: 1, episode: offset + partCount }, { season: i + 1, episode: partCount }, name);
      assert.deepEqual(map.mapSourceSeasonToTmdb(id, i + 1), {
        tmdbSeason: 1, episodeOffset: offset, episodeCount: partCount,
      }, `${name}: range fonte T${i + 1}`);
      offset += partCount;
    });
    // Primeiro episódio do resto abre a temporada em exibição; ela
    // absorve qualquer resto (retrato e muito além dele).
    assertPair(map, id,
      { season: 1, episode: closedTotal + 1 }, { season: openSeason, episode: 1 }, name);
    assertPair(map, id,
      { season: 1, episode: closedTotal + openSample },
      { season: openSeason, episode: openSample }, name);
    assertPair(map, id,
      { season: 1, episode: closedTotal + 50 }, { season: openSeason, episode: 50 }, name);
    // Range da parte aberta: sem contagem conhecida.
    assert.deepEqual(map.mapSourceSeasonToTmdb(id, openSeason), {
      tmdbSeason: 1, episodeOffset: closedTotal,
    }, `${name}: range aberta`);
    // Ida/volta de todos os episódios do retrato em exibição.
    for (let episode = 1; episode <= closedTotal + openSample; episode++) {
      const source = map.mapTmdbEpisodeToSource(id, 1, episode);
      assert.deepEqual(
        map.mapSourceEpisodeToTmdb(id, source.season, source.episode),
        { season: 1, episode },
        `${name}: volta TMDB T1E${episode}`,
      );
    }
    // Temporadas: retrato em exibição, exatamente no fim da parte
    // fechada (sem temporada aberta vazia) e ainda dentro dela.
    const seasonsOf = count => map.mapTmdbSeasonsToSource(id, [
      { season_number: 1, episode_count: count },
    ]).map(s => [s.season_number, s.episode_count]);
    assert.deepEqual(seasonsOf(closedTotal + openSample),
      [...parts.map((count, i) => [i + 1, count]), [openSeason, openSample]],
      `${name}: temporadas em exibição`);
    assert.deepEqual(seasonsOf(closedTotal),
      parts.map((count, i) => [i + 1, count]),
      `${name}: temporadas no limite fechado`);
    assert.deepEqual(seasonsOf(parts[0] - 1), [[1, parts[0] - 1]],
      `${name}: temporadas cortadas na primeira parte`);
    // Futura T2 do TMDB seria a temporada seguinte à aberta.
    assertPair(map, id,
      { season: 2, episode: 1 }, { season: openSeason + 1, episode: 1 }, `${name} seguinte`);
    assert.deepEqual(map.mapSourceSeasonToTmdb(id, openSeason + 1), {
      tmdbSeason: 2, episodeOffset: 0,
    }, `${name}: range seguinte`);
  }
});

test('absoluto: fronteiras dos dois lados e ida/volta de todos os episódios', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  const coordsOf = (counts, global) => {
    let season = 1;
    let remaining = global;
    while (remaining > counts[season - 1]) {
      remaining -= counts[season - 1];
      season += 1;
    }
    return { season, episode: remaining };
  };
  for (const { id, name, source, tmdb } of ABSOLUTE_CASES) {
    const total = sum(source);
    assert.equal(total, sum(tmdb), `${name}: totais dos dois lados fecham`);
    // Fronteiras: primeiro/último episódio de cada temporada dos
    // dois lados (número global comum).
    const boundaryGlobals = new Set([1, total]);
    for (const counts of [source, tmdb]) {
      let acc = 0;
      for (const count of counts) {
        boundaryGlobals.add(acc + 1);
        acc += count;
        boundaryGlobals.add(acc);
      }
    }
    for (const global of boundaryGlobals) {
      assertPair(map, id, coordsOf(tmdb, global), coordsOf(source, global),
        `${name} global ${global}`);
    }
    // Ida/volta de TODOS os episódios.
    for (let global = 1; global <= total; global++) {
      assertPair(map, id, coordsOf(tmdb, global), coordsOf(source, global),
        `${name} global ${global}`);
    }
    // Temporadas do TMDB reescritas somam nas temporadas da fonte.
    assert.deepEqual(
      map.mapTmdbSeasonsToSource(id, tmdb.map((count, i) => ({
        season_number: i + 1, episode_count: count,
      }))).map(s => [s.season_number, s.episode_count]),
      source.map((count, i) => [i + 1, count]),
      `${name}: temporadas`,
    );
  }
});

test('Steven Universo e Naruto: ranges com segmentos que atravessam o TMDB', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  // Steven fonte T1 (52) atravessa TMDB T1 (49) + T2 E1..3.
  assert.deepEqual(map.mapSourceSeasonToTmdb(61175, 1), {
    tmdbSeason: 1, episodeOffset: 0, episodeCount: 49,
    segments: [
      { sourceEpisodeStart: 1, tmdbSeason: 1, episodeOffset: 0, episodeCount: 49 },
      { sourceEpisodeStart: 50, tmdbSeason: 2, episodeOffset: -49, episodeCount: 3 },
    ],
  });
  // Fonte T2 mora inteira na TMDB T2, offset 3.
  assert.deepEqual(map.mapSourceSeasonToTmdb(61175, 2), {
    tmdbSeason: 2, episodeOffset: 3, episodeCount: 22,
  });
  // Fonte T3 atravessa o fim da TMDB T2 (E26..29) + TMDB T3 inteira.
  assert.deepEqual(map.mapSourceSeasonToTmdb(61175, 3), {
    tmdbSeason: 2, episodeOffset: 25, episodeCount: 4,
    segments: [
      { sourceEpisodeStart: 1, tmdbSeason: 2, episodeOffset: 25, episodeCount: 4 },
      { sourceEpisodeStart: 5, tmdbSeason: 3, episodeOffset: -4, episodeCount: 24 },
    ],
  });
  assert.deepEqual(map.mapSourceSeasonToTmdb(61175, 4), {
    tmdbSeason: 4, episodeOffset: 0, episodeCount: 24,
  });
  assert.deepEqual(map.mapSourceSeasonToTmdb(61175, 5), {
    tmdbSeason: 5, episodeOffset: 0, episodeCount: 28,
  });
  assertPair(map, 61175, { season: 2, episode: 1 }, { season: 1, episode: 50 }, 'Steven');
  assertPair(map, 61175, { season: 2, episode: 4 }, { season: 2, episode: 1 }, 'Steven');
  assertPair(map, 61175, { season: 3, episode: 1 }, { season: 3, episode: 5 }, 'Steven');
  // Seguinte e excedente: T6 = T6; episódio além do conhecido fica
  // na última temporada dos dois lados.
  assertPair(map, 61175, { season: 6, episode: 1 }, { season: 6, episode: 1 }, 'Steven seguinte');
  assertPair(map, 61175, { season: 5, episode: 29 }, { season: 5, episode: 29 }, 'Steven excedente');

  // Naruto fonte T1 absoluta atravessa as 4 temporadas do TMDB.
  assert.deepEqual(map.mapSourceSeasonToTmdb(46260, 1), {
    tmdbSeason: 1, episodeOffset: 0, episodeCount: 52,
    segments: [
      { sourceEpisodeStart: 1, tmdbSeason: 1, episodeOffset: 0, episodeCount: 52 },
      { sourceEpisodeStart: 53, tmdbSeason: 2, episodeOffset: -52, episodeCount: 52 },
      { sourceEpisodeStart: 105, tmdbSeason: 3, episodeOffset: -104, episodeCount: 54 },
      { sourceEpisodeStart: 159, tmdbSeason: 4, episodeOffset: -158, episodeCount: 62 },
    ],
  });
  assertPair(map, 46260, { season: 2, episode: 1 }, { season: 1, episode: 53 }, 'Naruto');
  assertPair(map, 46260, { season: 4, episode: 62 }, { season: 1, episode: 220 }, 'Naruto');
  assertPair(map, 46260, { season: 4, episode: 63 }, { season: 1, episode: 221 }, 'Naruto excedente');
  // Hipotética T5 do TMDB (série encerrada) deslocaria p/ fonte T2
  // pelo offset derivado; o inverso fecha do mesmo jeito.
  assertPair(map, 46260, { season: 5, episode: 1 }, { season: 2, episode: 1 }, 'Naruto seguinte');
  // Temporadas somam numa T1 só de 220.
  assert.deepEqual(
    map.mapTmdbSeasonsToSource(46260, [52, 52, 54, 62].map((count, i) => ({
      season_number: i + 1, episode_count: count,
    }))).map(s => [s.season_number, s.episode_count]),
    [[1, 220]],
  );
});

test('identidade fora da tabela e entradas inválidas', async () => {
  const map = await compile('src/utils/tmdbSourceSeasonMapping');
  // Série comum e id ausente: identidade nos dois sentidos, range null.
  assert.deepEqual(map.mapTmdbEpisodeToSource(1399, 2, 13), { season: 2, episode: 13 });
  assert.deepEqual(map.mapSourceEpisodeToTmdb(1399, 2, 13), { season: 2, episode: 13 });
  assert.equal(map.mapSourceSeasonToTmdb(1399, 2), null);
  assert.deepEqual(map.mapTmdbEpisodeToSource(null, 2, 13), { season: 2, episode: 13 });
  assert.equal(map.mapSourceSeasonToTmdb(null, 2), null);
  const normal = [{ season_number: 1, episode_count: 8 }, { season_number: 2, episode_count: 8 }];
  assert.deepEqual(map.mapTmdbSeasonsToSource(1399, normal), normal);
  // Inválidos não mapeiam (especiais T0 inclusive).
  assert.deepEqual(map.mapTmdbEpisodeToSource(95479, 0, 1), { season: 0, episode: 1 });
  assert.deepEqual(map.mapSourceEpisodeToTmdb(95479, 1, 0), { season: 1, episode: 0 });
  assert.equal(map.mapSourceSeasonToTmdb(95479, 0), null);
  // Especial na lista de temporadas passa intacto, resto mapeia.
  assert.deepEqual(
    map.mapTmdbSeasonsToSource(95479, [
      { season_number: 0, episode_count: 3 },
      { season_number: 1, episode_count: 59 },
    ]).map(s => [s.season_number, s.episode_count]),
    [[0, 3], [1, 24], [2, 23], [3, 12]],
  );
  // Contagem cortada no meio das partes (TMDB ainda cadastrando).
  assert.deepEqual(
    map.mapTmdbSeasonsToSource(95479, [{ season_number: 1, episode_count: 30 }])
      .map(s => [s.season_number, s.episode_count]),
    [[1, 24], [2, 6]],
  );
});

test('integração: grade/stills percorrem trechos e sonda descobre em cadeia', () => {
  const fs2 = require('node:fs');
  const tmdb = fs2.readFileSync(require('node:path').join(__dirname, '..', 'src/services/tmdb.ts'), 'utf8');
  assert.match(tmdb, /rangeSegments\.map\(\(seg\) =>/);
  assert.match(tmdb, /rangeSeg\?\.tmdbSeason/);
  const lookup = fs2.readFileSync(require('node:path').join(__dirname, '..', 'server/routes/encontreiLookup.ts'), 'utf8');
  assert.match(lookup, /Cadeia de descoberta/);
  assert.match(lookup, /hop < 6/);
  const markers = fs2.readFileSync(require('node:path').join(__dirname, '..', 'src/services/creditsMarker.ts'), 'utf8');
  assert.match(markers, /fetchExtraSkipSources\(/);
  assert.match(markers, /"aniskip" \| "publicmetadb"/);
});
