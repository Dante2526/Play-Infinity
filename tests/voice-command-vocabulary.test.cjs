const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

async function compileParser() {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: {
      contents: `export * from './src/utils/voiceCommandParser.ts';`,
      resolveDir: root,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false
  });
  const filename = path.join(root, 'tests/virtual-parser.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

test('seek livre: quantidade em dígitos/extenso, segundos/minutos, padrão 10s', async () => {
  const { parseVoiceCommand } = await compileParser();
  const seek = (phrase) => {
    const cmd = parseVoiceCommand(phrase);
    return cmd && [cmd.action, cmd.seekSeconds];
  };
  assert.deepEqual(seek('volta 30 segundos'), ['SEEK_REWIND', 30]);
  assert.deepEqual(seek('avança 2 minutos'), ['SEEK_FORWARD', 120]);
  assert.deepEqual(seek('volta trinta segundos'), ['SEEK_REWIND', 30]);
  assert.deepEqual(seek('avanca dois minutos'), ['SEEK_FORWARD', 120]);
  assert.deepEqual(seek('volta quarenta e cinco segundos'), ['SEEK_REWIND', 45]);
  assert.deepEqual(seek('avança sessenta segundos'), ['SEEK_FORWARD', 60]);
  assert.deepEqual(seek('pula 45'), ['SEEK_FORWARD', 45]);
  assert.deepEqual(seek('menos um minuto'), ['SEEK_REWIND', 60]);
  assert.deepEqual(seek('mais 15 segundos'), ['SEEK_FORWARD', 15]);
  assert.deepEqual(seek('volta meio minuto'), ['SEEK_REWIND', 30]);
  assert.deepEqual(seek('volta um minuto e meio'), ['SEEK_REWIND', 90]);
  assert.deepEqual(seek('avançar'), ['SEEK_FORWARD', 10]);
  assert.deepEqual(seek('voltar'), ['SEEK_REWIND', 10]);
  assert.deepEqual(seek('Infinity volta 30 segundos'), ['SEEK_REWIND', 30]);
  assert.deepEqual(seek('infinito avança dois minutos'), ['SEEK_FORWARD', 120]);
  // Vizinhos não são roubados pelo seek livre
  assert.equal(parseVoiceCommand('pula abertura')?.action, 'SKIP_INTRO');
  assert.equal(parseVoiceCommand('mais alto')?.action, 'VOLUME_UP');
  assert.equal(parseVoiceCommand('menos som')?.action, 'VOLUME_DOWN');
  assert.equal(parseVoiceCommand('volta o filme')?.action, 'PLAY');
});

test('vai pra metade / volta pro começo como fração da duração', async () => {
  const { parseVoiceCommand } = await compileParser();
  assert.equal(parseVoiceCommand('vai pra metade')?.action, 'SEEK_TO_FRACTION');
  assert.equal(parseVoiceCommand('vai pra metade')?.seekFraction, 0.5);
  assert.equal(parseVoiceCommand('pula pro meio')?.seekFraction, 0.5);
  assert.equal(parseVoiceCommand('volta pro começo')?.seekFraction, 0);
});

test('legenda on/off, áudio dublado/legendado, fechar player, episódio N, velocidade', async () => {
  const { parseVoiceCommand } = await compileParser();
  assert.equal(parseVoiceCommand('liga a legenda')?.action, 'SUBTITLES_ON');
  assert.equal(parseVoiceCommand('coloca legenda')?.action, 'SUBTITLES_ON');
  assert.equal(parseVoiceCommand('desliga a legenda')?.action, 'SUBTITLES_OFF');
  assert.equal(parseVoiceCommand('tira a legenda')?.action, 'SUBTITLES_OFF');
  assert.equal(parseVoiceCommand('sem legenda')?.action, 'SUBTITLES_OFF');

  assert.equal(parseVoiceCommand('coloca dublado')?.action, 'AUDIO_DUBBED');
  assert.equal(parseVoiceCommand('áudio dublado')?.action, 'AUDIO_DUBBED');
  assert.equal(parseVoiceCommand('quero legendado')?.action, 'AUDIO_SUBTITLED');
  assert.equal(parseVoiceCommand('áudio original')?.action, 'AUDIO_SUBTITLED');

  assert.equal(parseVoiceCommand('fecha o player')?.action, 'CLOSE_PLAYER');
  assert.equal(parseVoiceCommand('sair do filme')?.action, 'CLOSE_PLAYER');
  assert.equal(parseVoiceCommand('fechar tela cheia')?.action, 'EXIT_FULLSCREEN');
  assert.equal(parseVoiceCommand('fechar mini player')?.action, 'EXIT_MINI_PLAYER');

  assert.equal(parseVoiceCommand('episódio 5')?.action, 'GO_TO_EPISODE');
  assert.equal(parseVoiceCommand('episódio 5')?.episode, 5);
  assert.equal(parseVoiceCommand('vai pro episódio vinte e cinco')?.episode, 25);
  assert.equal(parseVoiceCommand('Infinity episódio cinco')?.episode, 5);
  assert.equal(parseVoiceCommand('próximo episódio')?.action, 'NEXT_EPISODE');

  assert.equal(parseVoiceCommand('velocidade 0,5')?.playbackRate, 0.5);
  assert.equal(parseVoiceCommand('meia velocidade')?.playbackRate, 0.5);
  assert.equal(parseVoiceCommand('velocidade normal')?.playbackRate, 1);
  assert.equal(parseVoiceCommand('velocidade 1.5')?.playbackRate, 1.5);
  assert.equal(parseVoiceCommand('um e meio')?.playbackRate, 1.5);
  assert.equal(parseVoiceCommand('velocidade dois')?.playbackRate, 2);
  assert.equal(parseVoiceCommand('2x')?.playbackRate, 2);
  assert.equal(parseVoiceCommand('velocidade dois')?.action, 'SET_SPEED');
});

test('mudo é direcional: desmutar nunca muta, mutar nunca desmuta', async () => {
  const { parseVoiceCommand } = await compileParser();
  for (const phrase of ['tira do mudo', 'tirar do mudo', 'desmuta', 'desmutar', 'ativar som', 'volta o som', 'liga o som']) {
    assert.equal(parseVoiceCommand(phrase)?.action, 'UNMUTE', phrase);
  }
  for (const phrase of ['mudo', 'muta', 'silencia', 'silenciar', 'sem som', 'tira o som']) {
    assert.equal(parseVoiceCommand(phrase)?.action, 'MUTE', phrase);
  }
});

test('confiança: limiar por ação rejeita hipótese fraca e prefere alternativa que passa', async () => {
  const { parseBestVoiceAlternative, minConfidenceForAction, meetsConfidenceThreshold } = await compileParser();
  assert.ok(minConfidenceForAction('CLOSE_PLAYER') > minConfidenceForAction('PAUSE'));
  assert.ok(minConfidenceForAction('NEXT_EPISODE') > minConfidenceForAction('PAUSE'));
  // Confiança ausente/0 (Android/interim) não bloqueia
  assert.equal(meetsConfidenceThreshold('CLOSE_PLAYER', undefined), true);
  assert.equal(meetsConfidenceThreshold('CLOSE_PLAYER', 0), true);
  assert.equal(meetsConfidenceThreshold('CLOSE_PLAYER', 0.4), false);

  const rejected = parseBestVoiceAlternative([
    { transcript: 'Infinity fecha o player', confidence: 0.4 }
  ]);
  assert.equal(rejected.command, null);
  assert.equal(rejected.lowConfidenceCommand?.action, 'CLOSE_PLAYER');
  assert.equal(rejected.wakeDetected, true);

  const recovered = parseBestVoiceAlternative([
    { transcript: 'Infinity fecha o player', confidence: 0.4 },
    { transcript: 'Infinity pausar', confidence: 0.9 }
  ]);
  assert.equal(recovered.command?.action, 'PAUSE');

  const unknown = parseBestVoiceAlternative([
    { transcript: 'Infinity próximo episódio', confidence: 0 }
  ]);
  assert.equal(unknown.command?.action, 'NEXT_EPISODE');

  // Strings puras (motor WebAudio/STT) continuam funcionando
  const plain = parseBestVoiceAlternative(['Infinity volta 30 segundos']);
  assert.equal(plain.command?.action, 'SEEK_REWIND');
  assert.equal(plain.command?.seekSeconds, 30);
});

test('telemetria agregada sucesso/falha sem guardar transcrição', async () => {
  const { recordVoiceTelemetry, VOICE_TELEMETRY_STORAGE_KEY } = await compileParser();
  const store = new Map();
  const storage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v))
  };
  recordVoiceTelemetry(storage, 'PAUSE', 'success');
  recordVoiceTelemetry(storage, 'PAUSE', 'success');
  recordVoiceTelemetry(storage, 'UNMATCHED', 'failure');
  const telemetry = JSON.parse(store.get(VOICE_TELEMETRY_STORAGE_KEY));
  assert.deepEqual(telemetry.PAUSE, { success: 2, failure: 0 });
  assert.deepEqual(telemetry.UNMATCHED, { success: 0, failure: 1 });
  assert.equal(recordVoiceTelemetry(null, 'PAUSE', 'success'), null);
});

test('hook/skin: sem log de transcrição, feedback não-entendi, cue e execução das ações novas', () => {
  const root = path.resolve(__dirname, '..');
  const hookSrc = fs.readFileSync(path.join(root, 'src/hooks/usePlayerVoiceAssistant.ts'), 'utf8');
  const skinSrc = fs.readFileSync(path.join(root, 'src/components/NetflixPlayerSkin.tsx'), 'utf8');

  assert.ok(!hookSrc.includes('console.log'), 'hook must not console.log transcripts');
  assert.match(hookSrc, /Não entendi/);
  assert.match(hookSrc, /navigator\.vibrate/);
  assert.match(hookSrc, /playVoiceCue\('wake'\)/);
  assert.match(hookSrc, /confidence: typeof res\[k\]\?\.confidence/);
  assert.match(hookSrc, /trackVoiceOutcome\(command\.action, 'success'\)/);
  assert.match(hookSrc, /onCommandRef\.current\(command\.action, command\.label, command\)/);

  for (const action of ['UNMUTE', 'GO_TO_EPISODE', 'CLOSE_PLAYER', 'SEEK_TO_FRACTION', 'SUBTITLES_ON', 'SUBTITLES_OFF', 'AUDIO_DUBBED', 'SET_SPEED']) {
    assert.match(skinSrc, new RegExp(`case '${action}':`), action);
  }
  assert.match(skinSrc, /command\?\.seekSeconds \?\? 10/);
  assert.match(skinSrc, /chooseSubtitle\("on"\)/);
  assert.match(skinSrc, /onServerChange\(target\.key\)/);
  assert.match(skinSrc, /SET_PLAYBACK_RATE/);
  assert.match(skinSrc, /onEpisodeChange\?\.\(targetEpisode\)/);
});
