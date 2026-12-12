const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const Module = require('node:module');

async function compileModule(entry) {
  const root = path.resolve(__dirname, '..');
  const output = await esbuild.build({
    stdin: {
      contents: `export * from './${entry}';`,
      resolveDir: root,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    write: false
  });
  const filename = path.join(root, 'tests/virtual-live-voice.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

const CHANNELS = [
  { id: 'globo', name: 'Globo HD' },
  { id: 'globonews', name: 'GloboNews' },
  { id: 'record', name: 'Record TV' },
  { id: 'sbt', name: 'SBT' },
  { id: 'sportv', name: 'SporTV' },
  { id: 'sportv2', name: 'SporTV 2' },
  { id: 'premiere', name: 'Premiere' },
  { id: 'premiere2', name: 'Premiere 2' },
  { id: 'espn', name: 'ESPN' },
  { id: 'cartoon', name: 'Cartoon Network' },
  { id: 'telecine', name: 'Telecine Premium' }
];

test('live: próximo/anterior canal (com e sem wake-word)', async () => {
  const { parseLiveVoiceCommand } = await compileModule('src/utils/liveVoiceCommands.ts');
  assert.equal(parseLiveVoiceCommand('próximo canal', CHANNELS)?.action, 'NEXT_CHANNEL');
  assert.equal(parseLiveVoiceCommand('Infinity próximo canal', CHANNELS)?.action, 'NEXT_CHANNEL');
  assert.equal(parseLiveVoiceCommand('passa o canal', CHANNELS)?.action, 'NEXT_CHANNEL');
  assert.equal(parseLiveVoiceCommand('canal anterior', CHANNELS)?.action, 'PREV_CHANNEL');
  assert.equal(parseLiveVoiceCommand('volta o canal', CHANNELS)?.action, 'PREV_CHANNEL');
});

test('live: mudo é direcional (ligar ≠ desligar, sem toggle)', async () => {
  const { parseLiveVoiceCommand } = await compileModule('src/utils/liveVoiceCommands.ts');
  assert.equal(parseLiveVoiceCommand('mudo', CHANNELS)?.action, 'MUTE_ON');
  assert.equal(parseLiveVoiceCommand('silenciar', CHANNELS)?.action, 'MUTE_ON');
  assert.equal(parseLiveVoiceCommand('tirar o som', CHANNELS)?.action, 'MUTE_ON');
  assert.equal(parseLiveVoiceCommand('tirar do mudo', CHANNELS)?.action, 'MUTE_OFF');
  assert.equal(parseLiveVoiceCommand('ativar o som', CHANNELS)?.action, 'MUTE_OFF');
  assert.equal(parseLiveVoiceCommand('voltar o som', CHANNELS)?.action, 'MUTE_OFF');
});

test('live: tela cheia, sair da tela cheia, voltar e fechar não colidem', async () => {
  const { parseLiveVoiceCommand } = await compileModule('src/utils/liveVoiceCommands.ts');
  assert.equal(parseLiveVoiceCommand('tela cheia', CHANNELS)?.action, 'FULLSCREEN');
  assert.equal(parseLiveVoiceCommand('sair da tela cheia', CHANNELS)?.action, 'EXIT_FULLSCREEN');
  assert.equal(parseLiveVoiceCommand('voltar', CHANNELS)?.action, 'BACK');
  assert.equal(parseLiveVoiceCommand('fechar', CHANNELS)?.action, 'CLOSE');
  assert.equal(parseLiveVoiceCommand('fechar o player', CHANNELS)?.action, 'CLOSE');
});

test('live: canal por nome com prefixo e nome pelado', async () => {
  const { parseLiveVoiceCommand } = await compileModule('src/utils/liveVoiceCommands.ts');
  assert.equal(parseLiveVoiceCommand('coloca na Globo', CHANNELS)?.channelId, 'globo');
  assert.equal(parseLiveVoiceCommand('canal Record', CHANNELS)?.channelId, 'record');
  assert.equal(parseLiveVoiceCommand('muda pra SporTV 2', CHANNELS)?.channelId, 'sportv2');
  assert.equal(parseLiveVoiceCommand('Globo', CHANNELS)?.channelId, 'globo');
  assert.equal(parseLiveVoiceCommand('Premiere 2', CHANNELS)?.channelId, 'premiere2');
  // Sem número, prefere o canal principal às variantes numeradas/news
  assert.equal(parseLiveVoiceCommand('Premiere', CHANNELS)?.channelId, 'premiere');
});

test('live: match tolerante a transcrição do STT (apelidos fonéticos)', async () => {
  const { parseLiveVoiceCommand, matchLiveChannelByName } = await compileModule('src/utils/liveVoiceCommands.ts');
  assert.equal(parseLiveVoiceCommand('coloca no esporte tv', CHANNELS)?.channelId, 'sportv');
  assert.equal(parseLiveVoiceCommand('premier', CHANNELS)?.channelId, 'premiere');
  assert.equal(parseLiveVoiceCommand('esse be te', CHANNELS)?.channelId, 'sbt');
  assert.equal(parseLiveVoiceCommand('cartum', CHANNELS)?.channelId, 'cartoon');
  assert.equal(parseLiveVoiceCommand('tele cine', CHANNELS)?.channelId, 'telecine');
  assert.equal(matchLiveChannelByName('globo news', CHANNELS)?.channel.id, 'globonews');
  // Acento/caixa/qualidade não importam
  assert.equal(matchLiveChannelByName('GLOBO hd', CHANNELS)?.channel.id, 'globo');
});

test('live: frase sem comando/canal não troca de canal', async () => {
  const { parseLiveVoiceCommand } = await compileModule('src/utils/liveVoiceCommands.ts');
  assert.equal(parseLiveVoiceCommand('que jogo bom esse de hoje a noite', CHANNELS), null);
  assert.equal(parseLiveVoiceCommand('coloca no canal que nao existe xyz', CHANNELS), null);
  assert.equal(parseLiveVoiceCommand('', CHANNELS), null);
});

test('live: alternativas — comando explícito em hipótese secundária vence', async () => {
  const { parseBestLiveVoiceAlternative } = await compileModule('src/utils/liveVoiceCommands.ts');
  const cmd = parseBestLiveVoiceAlternative(['proximo canau', 'próximo canal'], CHANNELS);
  assert.equal(cmd?.action, 'NEXT_CHANNEL');
  const byName = parseBestLiveVoiceAlternative(['coloca na globo', 'coloca na grobo'], CHANNELS);
  assert.equal(byName?.channelId, 'globo');
});

test('busca: limpeza do termo falado sem mutilar título', async () => {
  const { cleanVoiceSearchQuery, pickVoiceSearchQuery } = await compileModule('src/utils/voiceCapture.ts');
  assert.equal(cleanVoiceSearchQuery('buscar por Avatar'), 'Avatar');
  assert.equal(cleanVoiceSearchQuery('pesquisar Harry Potter'), 'Harry Potter');
  assert.equal(cleanVoiceSearchQuery('coloca no SporTV'), 'SporTV');
  assert.equal(cleanVoiceSearchQuery('quero assistir Loki'), 'Loki');
  assert.equal(cleanVoiceSearchQuery('Avatar'), 'Avatar');
  // Título que começa com substantivo parecido com verbo fica intacto
  assert.equal(cleanVoiceSearchQuery('Busca Implacável'), 'Busca Implacável');
  assert.equal(pickVoiceSearchQuery(['', '  ', 'buscar por Duna']), 'Duna');
  assert.equal(pickVoiceSearchQuery([]), '');
});

test('captura: downsample 48k→16k e base da API STT', async () => {
  const { downsampleTo16kPcm, voiceSttApiBase } = await compileModule('src/utils/voiceCapture.ts');
  const input = new Float32Array(4800).fill(0.5);
  const out = downsampleTo16kPcm(input, 48000);
  assert.equal(out.length, 1600);
  assert.ok(out[0] > 16000 && out[0] < 17000);
  assert.equal(downsampleTo16kPcm(new Float32Array(0), 48000).length, 0);
  assert.equal(voiceSttApiBase('https:'), '');
  assert.equal(voiceSttApiBase('capacitor:'), 'https://play-infinity.stream');
});

test('integração: fallback WebAudio/STT e mic na home/live sem remontar o video', () => {
  const root = path.resolve(__dirname, '..');
  const capture = fs.readFileSync(path.join(root, 'src/utils/voiceCapture.ts'), 'utf8');
  assert.match(capture, /\/api\/voice-stt/);
  assert.match(capture, /maxAlternatives/);
  assert.match(capture, /voice-capture-worklet\.js/);

  const hook = fs.readFileSync(path.join(root, 'src/hooks/useVoiceSearch.ts'), 'utf8');
  assert.match(hook, /startVoiceCapture/);
  assert.match(hook, /maxAlternatives: 5/);

  const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.match(app, /Buscar por voz/);
  assert.match(app, /initialQuery=\{voiceSearch\.query\}/);

  const live = fs.readFileSync(path.join(root, 'src/components/LivePlayerModal.tsx'), 'utf8');
  assert.match(live, /parseBestLiveVoiceAlternative/);
  assert.match(live, /Comando de voz do canal ao vivo/);
  // O <video> do Live continua sem key (mini player não remonta)
  assert.doesNotMatch(live, /<video[^>]*\bkey=/);
});
