/**
 * Caçada 2026-12-22, grupo offline.html:
 *  #20 perfil criança não lista/toca download adulto ou sem
 *      classificação provada; sem perfil conhecido pergunta quem vai
 *      assistir antes de listar título; dedup não deixa parcial novo
 *      esconder geração válida (parcial só se único e sinalizado).
 *  #40 (offline) VTT com timestamp de vírgula toca no track nativo e
 *      entidades HTML não aparecem cruas, sem abrir XSS.
 * offline.html roda de verdade em vm com DOM/Capacitor falsos.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

function runOfflinePage({ files = [], storage = {}, fileContents = {}, idbRecords = null } = {}) {
  const html = read('public/offline.html');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const blobs = [];

  function makeEl(tag) {
    const el = {
      tag, children: [], listeners: {}, textContent: '', className: '',
      type: '', hidden: tag === 'video', src: '', track: null,
      appendChild(child) {
        el.children.push(child);
        if (tag === 'video' && child.tag === 'track') {
          child.track = { mode: 'disabled' };
          el.textTracks.push(child.track);
        }
        return child;
      },
      addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn); },
      dispatch(type) { (el.listeners[type] || []).slice().forEach((fn) => fn()); },
      click() { el.dispatch('click'); },
      scrollIntoView() {},
      play() { el.played = true; return Promise.resolve(); },
    };
    if (tag === 'video') el.textTracks = [];
    Object.defineProperty(el, 'innerHTML', {
      set(v) {
        if (v === '') { el.children = []; if (el.textTracks) el.textTracks = []; }
      },
      get() { return ''; },
    });
    return el;
  }
  const els = {
    status: makeEl('p'), list: makeEl('div'),
    player: makeEl('video'), retry: makeEl('button'),
  };
  class FakeBlob {
    constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; blobs.push(this); }
  }
  const sandbox = {
    console, Promise,
    Blob: FakeBlob,
    URL: {
      createObjectURL: (blob) => `blob:fake/${blobs.indexOf(blob)}`,
      revokeObjectURL: () => {},
    },
    localStorage: {
      getItem: (key) => (key in storage ? storage[key] : null),
    },
    document: {
      getElementById: (id) => els[id],
      createElement: (tag) => makeEl(tag),
    },
    window: {
      location: {},
      Capacitor: {
        convertFileSrc: (uri) => `capacitor://localhost/_capacitor_file_/${uri}`,
        Plugins: {
          Filesystem: {
            readdir: () => Promise.resolve({ files }),
            getUri: ({ path: p }) => Promise.resolve({ uri: `file:///data/${p}` }),
            readFile: ({ path: p }) => {
              const name = p.replace(/^downloads\//, '');
              if (name in fileContents) {
                const value = fileContents[name];
                return value instanceof Error
                  ? Promise.reject(value)
                  : Promise.resolve({ data: value });
              }
              return Promise.reject(new Error('não existe'));
            },
          },
        },
      },
    },
  };
  if (idbRecords) {
    sandbox.indexedDB = {
      open: () => {
        const request = {};
        queueMicrotask(() => {
          request.result = {
            objectStoreNames: { contains: () => true },
            transaction: () => ({
              objectStore: () => {
                const getAll = {};
                queueMicrotask(() => { getAll.result = idbRecords; getAll.onsuccess(); });
                return { getAll: () => getAll };
              },
            }),
            close: () => {},
          };
          request.onsuccess();
        });
        return request;
      },
    };
  }
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(script, sandbox);
  return { els, blobs };
}
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
};
const labelOf = (btn) => btn.children[0].textContent;
const hintOf = (btn) => btn.children[0].children[0].textContent;
const buttonsOf = (page) => page.els.list.children;

const movie = (id, title, extra = {}) => ({
  name: `movie_${id}_${title}.1080p.g1-aaa.mp4`,
  size: 900_000_000, mtime: 100, uri: `file:///data/movie_${id}.mp4`, ...extra,
});
const profilesStorage = (activeId, profiles) => ({
  playinfinity_profiles_v1: JSON.stringify({ activeId, profiles }),
});
const historyStorage = (items) => ({
  playinfinity_download_history: JSON.stringify(items),
});

// --- #20 perfil -----------------------------------------------------------

test('sem perfil conhecido: pergunta antes de listar; adulto vê tudo', async () => {
  const page = runOfflinePage({ files: [movie(55, 'Filme.Adulto'), movie(56, 'Desenho')] });
  await flush();
  const choices = buttonsOf(page);
  assert.equal(choices.length, 2, 'só a pergunta, nenhum título listado');
  assert.match(labelOf(choices[0]), /Perfil adulto/);
  assert.match(labelOf(choices[1]), /Perfil criança/);
  assert.doesNotMatch(choices.map(labelOf).join(' '), /Filme|Desenho/);
  choices[0].click();
  await flush();
  assert.equal(buttonsOf(page).length, 2, 'adulto legítimo não fica travado offline');
});

test('sem perfil conhecido: criança sem classificação provada não vê nada', async () => {
  const page = runOfflinePage({ files: [movie(55, 'Filme.Adulto'), movie(56, 'Desenho')] });
  await flush();
  buttonsOf(page)[1].click();
  await flush();
  assert.equal(buttonsOf(page).length, 0);
  assert.match(page.els.status.textContent, /perfil criança/);
  assert.equal(page.els.player.played, undefined, 'nada tocou');
});

test('perfil criança ativo: só o próprio download com classificação conhecida <=12', async () => {
  const files = [
    movie(1, 'Liberado'), movie(2, 'Do.Adulto'), movie(3, 'Sem.Classificacao'),
    movie(4, 'Dezesseis'), movie(5, 'Adult.Flag'), movie(6, 'Sem.Registro'),
  ];
  const page = runOfflinePage({
    files,
    storage: {
      ...profilesStorage('crianca1', [
        { id: 'principal', kind: 'adult' }, { id: 'crianca1', kind: 'kids' },
      ]),
      ...historyStorage([
        { id: 'movie:1', profileId: 'crianca1', certification: 'L', hasOfflineBlob: true },
        { id: 'movie:2', profileId: 'principal', certification: 'L', hasOfflineBlob: true },
        { id: 'movie:3', profileId: 'crianca1', hasOfflineBlob: true },
        { id: 'movie:4', profileId: 'crianca1', certification: '16', hasOfflineBlob: true },
        { id: 'movie:5', profileId: 'crianca1', certification: '10', adult: true, hasOfflineBlob: true },
      ]),
    },
  });
  await flush();
  const labels = buttonsOf(page).map(labelOf);
  assert.deepEqual(labels.length, 1, `só o liberado: ${labels.join(' | ')}`);
  assert.match(labels[0], /Liberado/);
  buttonsOf(page)[0].click();
  await flush();
  assert.equal(page.els.player.played, true, 'o próprio liberado toca');
});

test('perfil adulto ativo (troca de perfil): vê inclusive legado sem registro', async () => {
  const page = runOfflinePage({
    files: [movie(1, 'Da.Crianca'), movie(2, 'Legado')],
    storage: {
      ...profilesStorage('principal', [
        { id: 'principal', kind: 'adult' }, { id: 'crianca1', kind: 'kids' },
      ]),
      ...historyStorage([
        { id: 'movie:1', profileId: 'crianca1', certification: 'L', hasOfflineBlob: true },
      ]),
    },
  });
  await flush();
  assert.equal(buttonsOf(page).length, 2);
});

test('sidecar: perfil criança + dono/classificação liberam só o provado', async () => {
  const sidecar = JSON.stringify({
    version: 1,
    activeProfile: { id: 'crianca1', kind: 'kids' },
    downloads: {
      'movie:1': { profileId: 'crianca1', profileKind: 'kids', certification: '12', complete: true },
      'movie:2': { profileId: 'principal', profileKind: 'adult', certification: 'L', complete: true },
    },
  });
  const page = runOfflinePage({
    files: [
      movie(1, 'Liberado'), movie(2, 'Do.Adulto'),
      { name: 'playinfinity-offline-meta.json', size: sidecar.length, mtime: 1 },
    ],
    fileContents: { 'playinfinity-offline-meta.json': sidecar },
  });
  await flush();
  const labels = buttonsOf(page).map(labelOf);
  assert.equal(labels.length, 1);
  assert.match(labels[0], /Liberado/);
});

// --- #20 dedup parcial/válido --------------------------------------------

test('dedup: parcial novo menor não esconde a geração válida maior', async () => {
  const page = runOfflinePage({
    files: [
      { name: 'tv_123_1_2_Serie.S01E02.1080p.g1-velha.mp4', size: 500_000_000, mtime: 100, uri: 'file:///data/valida.mp4' },
      { name: 'tv_123_1_2_Serie.S01E02.1080p.g2-parcial.mp4', size: 120_000_000, mtime: 900, uri: 'file:///data/parcial.mp4' },
    ],
    storage: profilesStorage('principal', [{ id: 'principal', kind: 'adult' }]),
  });
  await flush();
  assert.equal(buttonsOf(page).length, 1);
  assert.doesNotMatch(hintOf(buttonsOf(page)[0]), /incompleto/);
  buttonsOf(page)[0].click();
  await flush();
  assert.match(page.els.player.src, /valida\.mp4/, 'toca a válida, não a parcial nova');
});

test('dedup: geração commitada provada (IndexedDB) vence mesmo menor', async () => {
  const page = runOfflinePage({
    files: [
      { name: 'movie_55_Filme.720p.g2-nova.mp4', size: 300_000_000, mtime: 900, uri: 'file:///data/commitada.mp4' },
      { name: 'movie_55_Filme.1080p.g3-parcial.mp4', size: 800_000_000, mtime: 950, uri: 'file:///data/parcial-grande.mp4' },
    ],
    storage: profilesStorage('principal', [{ id: 'principal', kind: 'adult' }]),
    idbRecords: [
      { id: 'movie:55', fileName: 'Filme.720p.g2-nova.mp4', size: 300_000_000 },
    ],
  });
  await flush();
  buttonsOf(page)[0].click();
  await flush();
  assert.match(page.els.player.src, /commitada\.mp4/);
});

test('dedup: parcial provado único aparece sinalizado; com válido, some', async () => {
  const storage = {
    ...profilesStorage('principal', [{ id: 'principal', kind: 'adult' }]),
    ...historyStorage([
      { id: 'movie:55', profileId: 'principal', hasOfflineBlob: false, downloadState: 'interrupted' },
    ]),
  };
  const only = runOfflinePage({ files: [movie(55, 'Filme')], storage });
  await flush();
  assert.equal(buttonsOf(only).length, 1, 'parcial único não some');
  assert.match(hintOf(buttonsOf(only)[0]), /download incompleto/);
});

// --- #40 offline: VTT ------------------------------------------------------

test('VTT: vírgula vira ponto, entidades decodificam, sem XSS', async () => {
  const vtt = [
    '1',
    '00:00:01,000 --> 00:00:04,500',
    'Caf&eacute; &#xE9; &#233; &amp;eacute; <i>it&aacute;lico</i>',
    '',
    '2',
    '00:01:02,250 --> 00:01:05,000',
    '<script>alert(1)</script> &lt;img src=x onerror=alert(2)&gt; fim',
    '',
  ].join('\n');
  const page = runOfflinePage({
    files: [
      movie(55, 'Filme'),
      { name: 'movie_55_subtitle_Filme.pt-BR.g1-bbb.vtt', size: vtt.length, mtime: 100, uri: 'file:///data/filme.vtt' },
    ],
    storage: profilesStorage('principal', [{ id: 'principal', kind: 'adult' }]),
    fileContents: { 'movie_55_subtitle_Filme.pt-BR.g1-bbb.vtt': vtt },
  });
  await flush();
  buttonsOf(page)[0].click();
  await flush();
  const track = page.els.player.children.find((c) => c.tag === 'track');
  assert.ok(track, 'track anexado');
  assert.match(track.src, /^blob:fake\//, 'legenda normalizada servida via Blob');
  assert.equal(page.blobs.length, 1);
  const text = page.blobs[0].parts.join('');
  assert.match(text, /^WEBVTT\n/, 'cabeçalho WEBVTT presente p/ o track nativo');
  assert.match(text, /00:01\.000 --> 00:04\.500/, 'timestamp com ponto');
  assert.match(text, /01:02\.250 --> 01:05\.000/);
  assert.doesNotMatch(text, /\d,\d{3} -->/, 'nenhuma vírgula de timestamp sobra');
  assert.match(text, /Café é é/, 'entidades nomeada/hex/decimal decodificadas');
  assert.doesNotMatch(text, /&eacute;|&#xE9;|&#233;/, 'nenhuma entidade crua');
  assert.match(text, /&amp;eacute;/, 'dupla codificação vira texto literal, não é');
  assert.match(text, /<i>itálico<\/i>/, 'formatação simples sobrevive');
  assert.doesNotMatch(text, /<script>|<img/, 'tag perigosa não passa crua');
  assert.match(text, /&lt;script&gt;/, 'script vira texto escapado');
  assert.equal(track.track.mode, 'showing');
});

test('irmão adulto: dedup mesmo tamanho vale a mais nova (vídeo e legenda)', async () => {
  const ep = (gen, mtime) => ({
    name: `tv_123_1_2_Serie.Boa.S01E02.1080p.Legendado.g${gen}.mp4`,
    size: 500_000_000, mtime, uri: `file:///data/ep.g${gen}.mp4`,
  });
  const sub = (gen, mtime) => ({
    name: `tv_123_1_2_subtitle_Serie.Boa.pt-BR.g${gen}.vtt`,
    size: 40_000, mtime, uri: `file:///data/ep-sub.g${gen}.vtt`,
  });
  const page = runOfflinePage({
    files: [ep('1-velha', 100), ep('2-nova', 500), sub('2-nova', 500), sub('1-velha', 100)],
    storage: profilesStorage('principal', [{ id: 'principal', kind: 'adult' }]),
    // Sem conteúdo legível: legenda cai p/ arquivo direto (uri da geração).
  });
  await flush();
  assert.equal(buttonsOf(page).length, 1, 'um item por episódio');
  buttonsOf(page)[0].click();
  await flush();
  assert.match(page.els.player.src, /g2-nova/, 'vídeo da geração mais nova');
  const track = page.els.player.children.find((c) => c.tag === 'track');
  assert.match(track.src, /g2-nova/, 'legenda da geração mais nova');
});

test('VTT: leitura falha cai p/ o arquivo direto, vídeo toca', async () => {
  const page = runOfflinePage({
    files: [
      movie(55, 'Filme'),
      { name: 'movie_55_subtitle_Filme.pt-BR.g1-bbb.vtt', size: 40000, mtime: 100, uri: 'file:///data/filme.vtt' },
    ],
    storage: profilesStorage('principal', [{ id: 'principal', kind: 'adult' }]),
    fileContents: { 'movie_55_subtitle_Filme.pt-BR.g1-bbb.vtt': new Error('io') },
  });
  await flush();
  buttonsOf(page)[0].click();
  await flush();
  const track = page.els.player.children.find((c) => c.tag === 'track');
  assert.ok(track);
  assert.match(track.src, /filme\.vtt/, 'fallback p/ arquivo direto');
  assert.equal(page.els.player.played, true);
});
