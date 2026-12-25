const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('encontreiLookup check-playable-batch isola verificação de filme e série com mesmo TMDB ID', () => {
  const content = fs.readFileSync(path.join(__dirname, '../server/routes/encontreiLookup.ts'), 'utf-8');
  const batch = fs.readFileSync(path.join(__dirname, '../server/services/playableBatch.ts'), 'utf-8');

  // Cache de sonda tipado (positivo/negativo + dedupe inflight) no núcleo puro
  assert.match(content, /const _playableProbeCache = new PlayableProbeCache\(\);/);
  assert.match(batch, /export function getProbeCacheKey\(id: number, type\?: string, season\?: unknown, episode\?: unknown\)/);
  assert.match(batch, /if \(type === "movie"\) return `movie:\$\{id\}`;/);
  assert.match(batch, /const base = type === "tv" \|\| type === "series" \? "tv" : "any";/);

  // Evidência local por tipo: filme só confirma filme, série só confirma série
  assert.match(content, /const types: BatchType\[\] = item\.type \? \[item\.type\] : \["movie", "tv"\];/);
  assert.match(content, /const key = exactEpisode && type === \"tv\" \? `\$\{type\}:\$\{item\.id\}:\$\{season\}:\$\{episode\}` : `\$\{type\}:\$\{item\.id\}`/);
  assert.match(content, /playableMovieIds = confirmedItems\.filter\(\(i\) => i\.type === "movie"\)/);
  assert.match(content, /playableSeriesIds = confirmedItems\.filter\(\(i\) => i\.type === "tv"\)/);

  // Sonda grava/lê pela chave tipada (com alvo S/E quando informado)
  assert.match(content, /_playableProbeCache\.run\([\s\S]{0,200}?getProbeCacheKey\(item\.id, item\.type, item\.season, item\.episode\) \+ \(exactEpisode \? \":exact\" : \"\"\)/);
});

test('episodeAvailability checkPlayableBatch usa chave tipada e separa playableMovieIds de playableSeriesIds', () => {
  const content = fs.readFileSync(path.join(__dirname, '../src/services/episodeAvailability.ts'), 'utf-8');

  // 1. clientPlayableCache com expiração (negativo de estreia expira)
  assert.match(
    content,
    /const\s+clientPlayableCache\s*=\s*new\s+Map<string,\s*\{ playable: boolean; expires: number \}>\(\);/,
    'clientPlayableCache deve usar chave string com TTL'
  );

  // 2. Helper getClientPlayableCacheKey deve existir
  assert.match(
    content,
    /function\s+getClientPlayableCacheKey\s*\(id:\s*number,\s*type\?:\s*string\)/,
    'Deve implementar getClientPlayableCacheKey'
  );

  // 3. Deve verificar movieSet e seriesSet de acordo com o tipo
  assert.match(
    content,
    /const\s+movieSet\s*=\s*new\s+Set<number>\(data\.playableMovieIds\s*\|\|\s*\[\]\);/,
    'Deve ler playableMovieIds da resposta'
  );
  assert.match(
    content,
    /const\s+seriesSet\s*=\s*new\s+Set<number>\(data\.playableSeriesIds\s*\|\|\s*\[\]\);/,
    'Deve ler playableSeriesIds da resposta'
  );
  assert.match(
    content,
    /if\s*\(\s*isMovie\s*\)\s*\{[\s\S]*?isPlayable\s*=\s*movieSet\.has\(item\.id\);[\s\S]*?\}\s*else\s+if\s*\(\s*isTv\s*\)\s*\{[\s\S]*?isPlayable\s*=\s*seriesSet\.has\(item\.id\);/m,
    'Deve testar pertinência contra o set do tipo correspondente'
  );
});
