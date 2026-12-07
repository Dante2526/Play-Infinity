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
