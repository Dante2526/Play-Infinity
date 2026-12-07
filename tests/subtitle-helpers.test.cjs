const test = require('node:test');
const assert = require('node:assert/strict');

let helpers;
test.before(async () => {
  helpers = await import('../server/utils/subtitleHelpers.ts');
});

test('rankSubtitleCatResults aceita títulos com ano no nome (Blade Runner 2099, 1917, 1899)', () => {
  const brResults = [
    { href: 'subs/1813/Blade.Runner.2099.S01E01.1080p.WEB.H264-CAKES-HI.html', text: 'Blade.Runner.2099.S01E01.1080p.WEB.H264-CAKES-HI' },
    { href: 'subs/9999/Blade.Runner.2049.2017.1080p.html', text: 'Blade.Runner.2049.2017.1080p' },
  ];
  const rankedBr = helpers.rankSubtitleCatResults(brResults, 'Blade Runner 2099', 'tv', '1', '1');
  assert.equal(rankedBr.length, 1);
  assert.equal(rankedBr[0].href, 'subs/1813/Blade.Runner.2099.S01E01.1080p.WEB.H264-CAKES-HI.html');

  const movie1917 = [
    { href: 'subs/1/1917.2019.1080p.BluRay.html', text: '1917.2019.1080p.BluRay' },
    { href: 'subs/2/Other.Movie.2019.html', text: 'Other.Movie.2019' },
  ];
  const ranked1917 = helpers.rankSubtitleCatResults(movie1917, '1917', 'movie', '1', '1');
  assert.equal(ranked1917.length, 1);
  assert.equal(ranked1917[0].href, 'subs/1/1917.2019.1080p.BluRay.html');
});

test('pickOpenSubtitlesV3Urls prioriza pob (PT-BR) antes de por e bloqueia hosts não confiáveis', () => {
  const urls = helpers.pickOpenSubtitlesV3Urls([
    { lang: 'eng', url: 'https://subs5.strem.io/en/download/file/1' },
    { lang: 'por', url: 'https://subs5.strem.io/en/download/file/2' },
    { lang: 'pob', url: 'https://subs5.strem.io/en/download/file/3' },
    { lang: 'pob', url: 'http://127.0.0.1/evil.srt' },
    { lang: 'pob', url: 'https://evil.example.com/sub.srt' },
  ]);
  assert.deepEqual(urls, [
    'https://subs5.strem.io/en/download/file/3',
    'https://subs5.strem.io/en/download/file/2',
  ]);
});

test('pickOpenSubtitlesV3Urls prefere WEB-DL 23.976fps sobre HDTV 25fps', () => {
  const urls = helpers.pickOpenSubtitlesV3Urls([
    { lang: 'pob', url: 'https://subs5.strem.io/en/download/file/hdtv25', subtitleFileName: 'Show.S01E01.HDTV.srt', fpsMilli: 25000 },
    { lang: 'pob', url: 'https://subs5.strem.io/en/download/file/webdl23', subtitleFileName: 'Show.S01E01.1080p.WEB-DL.srt', fpsMilli: 23976 },
  ]);
  assert.equal(urls[0], 'https://subs5.strem.io/en/download/file/webdl23');
});

test('vttParser busca binária e computeSnapOffsetToSpeech alinham fala em 1 toque', async () => {
  const vtt = await import('../src/utils/vttParser.ts');
  const cues = vtt.parseVtt(
    'WEBVTT\n\n00:00:12.000 --> 00:00:15.000\nSegunda fala\n\n00:00:05.000 --> 00:00:08.000\nPrimeira fala\n'
  );
  // Ordenado por start mesmo se o VTT veio fora de ordem
  assert.equal(cues[0].text, 'Primeira fala');
  assert.equal(vtt.findActiveSubtitleText(cues, 6.2, 0), 'Primeira fala');
  assert.equal(vtt.findActiveSubtitleText(cues, 10.5, 1.8), 'Segunda fala');
  // Ator falou "Segunda fala" em 10.2s, mas cue começava em 12.0s => snap = +1.8s
  assert.equal(vtt.computeSnapOffsetToSpeech(cues, 10.2, 0, 12), 1.8);
});
