/** Aliases pt/EN + coleção The Boys: expansão, dedupe canônico, guia sem card falso.
 *  Fixture simula fonte futura p/ Dear Becky só pra provar o mecanismo —
 *  em produção Highland/Butcher/Dear Becky seguem sem fonte (no-source). */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'); const fs = require('node:fs'); const os = require('node:os');
const Module = require('node:module'); const esbuild = require('esbuild'); const express = require('express');
const root = path.resolve(__dirname, '..'); const nativeFetch = global.fetch;
let api, servers = [], bases = {}, cacheDir;
const settings = { enabled: true, trialEnabled: true, jonEnabled: true, mangaEnabled: true };
const json = (data, headers={}) => new Response(JSON.stringify(data), {status:200,headers:{'content-type':'application/json',...headers}});
const norm = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const HQ_ITEMS = { 2927:{name:'The Boys',chapters:72}, 349:{name:'Herogasm',chapters:6}, 777:{name:'Dear Becky',chapters:8} };
const hqRaw = (id) => ({id,name:HQ_ITEMS[id].name,publisherName:'Dynamite',status:'Concluído',hqCover:`https://static.hq-now.com/c${id}.jpg`,synopsis:'s',impressionsCount:1});
const jonPost = {id:9101,date:'2026-11-27T00:00:00',modified:'2026-11-27T00:00:00',slug:'the-boys-querida-becky-1-2021',link:'https://jondomingues.com/the-boys-querida-becky-1-2021/',title:{rendered:'The Boys: Querida Becky #1 (2021) – Ler Online e Download'},excerpt:{rendered:'<p>Sinopse</p>'},content:{rendered:''},categories:[393],featured_media:10101,_embedded:{'wp:featuredmedia':[{source_url:'https://jondomingues.com/wp-content/uploads/becky.webp'}]}};
function makeFakeFetch({ hqDown = false } = {}) {
  return async function fakeFetch(url, options={}) {
    const href = String(url);
    if (href.includes('admin.hq-now.com/graphql')) {
      if (hqDown) throw new Error('HQ Now fora (fixture)');
      const q = JSON.parse(options.body).query;
      const byName = /getHqsByName\(name: ("(?:[^"\\]|\\.)*")\)/.exec(q);
      if (byName) {
        const query = norm(JSON.parse(byName[1]));
        const items = Object.keys(HQ_ITEMS).map(Number)
          .filter((id) => { const name = norm(HQ_ITEMS[id].name); return name.includes(query) || query.includes(name); })
          .map(hqRaw);
        return json({data:{getHqsByName:items}});
      }
      const byId = /getHqsById\(id: (\d+)\)/.exec(q);
      if (byId && HQ_ITEMS[byId[1]]) {
        const id = Number(byId[1]);
        const capitulos = Array.from({length:HQ_ITEMS[id].chapters},(_,i)=>({id:id*1000+i+1,name:`Capítulo ${i+1}`,number:i+1}));
        return json({data:{getHqsById:[{...hqRaw(id),capitulos}]}});
      }
      return json({data:{getHqsById:[]}});
    }
    if (href.startsWith('https://jondomingues.com/wp-json/wp/v2/categories')) return json([
      {id:393,name:'Dynamite',slug:'dynamite',count:1},{id:333,name:'Leitura Online',slug:'leitura-online',count:1},
      {id:370,name:'Mangás',slug:'mangas',count:0}]);
    if (href.startsWith('https://jondomingues.com/wp-json/wp/v2/posts')) return json([jonPost],{'x-wp-totalpages':'1'});
    throw new Error('URL não mockada: '+href);
  };
}
global.__hqAuthorize = async () => ({ok:false,uid:'u2',kind:'hq-trial-used',canActivate:false,status:403,code:'PLUS_REQUIRED',error:'Plus'});
before(async()=>{
  cacheDir = fs.mkdtempSync(path.join(os.tmpdir(),'hq-col-'));
  const out = await esbuild.build({stdin:{contents:[
    "export { createHqRouter } from './server/routes/hqRoutes';",
    "export { createHqNowService } from './server/services/hqNow';",
    "export { createHqProvidersService, mergeProviderItems } from './server/services/hqProviders';",
    "export { expandHqSearchQueries, canonicalHqTitleKey } from './server/services/hqCollections';",
  ].join('\n'),resolveDir:root,loader:'ts'},bundle:true,platform:'node',format:'cjs',packages:'external',write:false,
  plugins:[{name:'stubs',setup(b){b.onResolve({filter:/hqTrial$/},a=>({path:a.path,namespace:'s'}));b.onLoad({filter:/.*/,namespace:'s'},()=>({contents:'export const authorizeHqRead=async(req,opts)=>global.__hqAuthorize(req,opts);',loader:'js'}));}}]});
  const m = new Module(path.join(root,'tests/virtual-hq-col.cjs'),module);
  m.filename = path.join(root,'tests/virtual-hq-col.cjs'); m.paths = module.paths;
  m._compile(out.outputFiles[0].text,m.filename); api = m.exports;
  for (const [name,opts] of [['main',{}],['down',{hqDown:true}]]) {
    const fetchFn = makeFakeFetch(opts);
    const service = api.createHqNowService({fetchFn,cacheDir:path.join(cacheDir,name),metadataTtlMs:60000});
    const providers = api.createHqProvidersService({fetchFn,metadataTtlMs:60000,imageProxy:(k,r,o)=>service.getProxiedImage(k,r,o)});
    const app = express();
    app.use(api.createHqRouter({service,providers,getSettings:async()=>settings}));
    const server = app.listen(0,'127.0.0.1'); await new Promise(r=>server.once('listening',r));
    servers.push(server); bases[name] = 'http://127.0.0.1:'+server.address().port;
  }
});
after(async()=>{ for (const s of servers){ s.closeAllConnections(); await new Promise(r=>s.close(r)); } fs.rmSync(cacheDir,{recursive:true,force:true}); });
const getJson = async (p, base=bases.main) => { const res = await nativeFetch(base+p); return {res, body: await res.json()}; };

test('aliases: expansão pt<->EN dos spin-offs e Herogasm', () => {
  const rapaz = api.expandHqSearchQueries('Rapazinho das Montanhas');
  assert.ok(rapaz.includes('The Boys: Highland Laddie') && rapaz.includes('Highland Laddie'));
  assert.ok(rapaz.includes('O Rapaz Escocês'));
  const escoces = api.expandHqSearchQueries('O Rapaz Escocês');
  assert.ok(escoces.includes('Highland Laddie') && escoces.includes('Rapazinho das Montanhas'));
  const pau = api.expandHqSearchQueries('Pau pra Toda Obra');
  assert.ok(pau.includes('The Boys: Butcher, Baker, Candlestickmaker') && pau.includes('Açougueiro Padeiro'));
  const acougueiro = api.expandHqSearchQueries('Açougueiro Padeiro');
  assert.ok(acougueiro.includes('Butcher, Baker, Candlestickmaker') && acougueiro.includes('Pau pra Toda Obra'));
  assert.ok(api.expandHqSearchQueries('Querida Becky').includes('Dear Becky'));
  assert.ok(api.expandHqSearchQueries('Dear Becky').includes('Querida Becky'));
  assert.ok(api.expandHqSearchQueries('Herogasm').includes('The Boys: Herogasm'));
  const boys = api.expandHqSearchQueries('The Boys');
  assert.equal(boys[0], 'The Boys');
  assert.ok(boys.includes('The Boys: Herogasm'));
  // Expansão segue a ordem de leitura: Herogasm antes de Highland/Butcher.
  assert.ok(boys.indexOf('The Boys: Herogasm') < boys.indexOf('The Boys: Highland Laddie'));
  assert.ok(boys.indexOf('The Boys: Highland Laddie') < boys.indexOf('The Boys: Butcher, Baker, Candlestickmaker'));
  assert.deepEqual(api.expandHqSearchQueries('Batman'), ['Batman']);
});

test('dedupe canônico: mesmo título pt/EN/ano colide, desconhecido não', () => {
  const k = api.canonicalHqTitleKey;
  assert.equal(k('Querida Becky'), k('The Boys: Dear Becky (2020)'));
  assert.equal(k('O Rapaz Escocês'), k('Highland Laddie'));
  assert.equal(k('Pau pra Toda Obra'), k('Butcher, Baker, Candlestickmaker'));
  assert.equal(k('Açougueiro Padeiro'), k('The Boys: Butcher Baker'));
  assert.equal(k('Herogasm'), k('The Boys: Herogasm (2012)'));
  assert.notEqual(k('The Boys'), k('The Boys: Diabolical'));
  assert.notEqual(k('The Boys'), k('Herogasm'));
  const item = (id,name,provider='hqnow') => ({id,name,provider,kind:'comics',publisherId:null,publisherName:null,status:null,available:true,coverUrl:`/api/hq/cover/${id}`});
  const merged = api.mergeProviderItems(
    [item(777,'Dear Becky'), item(777,'Dear Becky')],
    [item('jon:the-boys-querida-becky-2021','The Boys: Querida Becky (2021)','jon')],
  );
  assert.equal(merged.length, 1); assert.equal(merged[0].id, 777);
  // Regressão: título desconhecido mantém regra título+ano.
  const anos = api.mergeProviderItems([item(1,'Batman (1987)')],[item('jon:batman-2011','Batman (2011)','jon')]);
  assert.equal(anos.length, 2);
});

test('coleção The Boys: principal+Herogasm ligados, 3 sem fonte sem card', async () => {
  const {body:list} = await getJson('/api/hq/collections');
  const summary = list.collections.find((c)=>c.slug==='the-boys');
  assert.deepEqual([summary.totalEntries,summary.linkedEntries,summary.missingEntries],[5,2,3]);
  const {res,body} = await getJson('/api/hq/collection/the-boys');
  assert.equal(res.status,200);
  const c = body.collection;
  // Ordem de leitura: principal, Herogasm (#30), Highland (#47), Butcher (#59), Dear Becky (epílogo).
  assert.deepEqual(c.entries.map((e)=>e.key),['the-boys','the-boys-herogasm','the-boys-highland-laddie','the-boys-butcher-baker','the-boys-dear-becky']);
  assert.deepEqual(c.entries.map((e)=>e.order),[1,2,3,4,5]);
  const [principal,herogasm,highland,butcher,becky] = c.entries;
  assert.match(principal.note, /Herogasm depois do #30[\s\S]*Highland Laddie depois do #47[\s\S]*Butcher, Baker, Candlestickmaker depois do #59/);
  assert.match(herogasm.note, /depois do capítulo #30/);
  assert.match(highland.note, /depois do capítulo #47/);
  assert.match(butcher.note, /depois do capítulo #59/);
  assert.match(becky.note, /^Epílogo: leia depois de terminar a série principal/);
  assert.match(c.description, /Herogasm depois do #30[\s\S]*Highland Laddie depois do #47[\s\S]*Butcher, Baker, Candlestickmaker depois do #59[\s\S]*Dear Becky, o epílogo/);
  assert.equal(principal.sourceStatus,'available'); assert.equal(principal.seriesId,2927);
  assert.equal(principal.chapterCount,72); assert.equal(principal.expectedChapters,72);
  assert.equal(principal.item.coverUrl,'/api/hq/cover/2927');
  assert.equal(herogasm.sourceStatus,'available'); assert.equal(herogasm.seriesId,349);
  assert.equal(herogasm.chapterCount,6); assert.equal(herogasm.item.id,349);
  for (const missing of [highland,butcher,becky]) {
    assert.equal(missing.sourceStatus,'no-source');
    assert.equal(missing.available,false);
    assert.equal(missing.seriesId,null); assert.equal(missing.item,null);
    assert.equal(missing.chapterCount,null);
  }
  assert.equal(highland.titlePt,'Rapazinho das Montanhas'); assert.ok(highland.aliases.includes('O Rapaz Escocês'));
  assert.equal(highland.expectedChapters,6);
  assert.equal(butcher.titlePt,'Pau pra Toda Obra'); assert.ok(butcher.aliases.includes('Açougueiro Padeiro'));
  assert.equal(becky.titlePt,'Querida Becky'); assert.equal(becky.expectedChapters,8);
  assert.equal(c.availableEntries,2); assert.equal(c.missingEntries,3);
  assert.ok(!JSON.stringify(body).includes('static.hq-now.com'));
  const notFound = await getJson('/api/hq/collection/inexistente');
  assert.equal(notFound.res.status,404); assert.equal(notFound.body.code,'HQ_COLLECTION_NOT_FOUND');
});

test('busca expandida acha pelo outro idioma, dedupe e aponta a coleção', async () => {
  const {body:becky} = await getJson('/api/hq/search?q='+encodeURIComponent('Querida Becky'));
  assert.ok(becky.expandedQueries.includes('Dear Becky'));
  assert.equal(becky.items[0].id,777); // canônico procurado primeiro
  assert.equal(becky.items.filter((i)=>/becky/i.test(i.name)).length,1); // Jon pt deduplicado
  assert.deepEqual(becky.collections,[{slug:'the-boys',title:'The Boys'}]);
  const {body:herogasm} = await getJson('/api/hq/search?q=Herogasm');
  assert.ok(herogasm.expandedQueries.includes('The Boys: Herogasm'));
  assert.equal(herogasm.items[0].id,349);
  assert.equal(herogasm.items.filter((i)=>/herogasm/i.test(i.name)).length,1);
  const {body:escoces} = await getJson('/api/hq/search?q='+encodeURIComponent('O Rapaz Escocês'));
  assert.ok(escoces.expandedQueries.includes('Highland Laddie'));
  assert.ok(!escoces.items.some((i)=>/highland|escoc/i.test(i.name))); // sem card falso
  assert.deepEqual(escoces.collections,[{slug:'the-boys',title:'The Boys'}]);
  const {body:pau} = await getJson('/api/hq/search?q='+encodeURIComponent('Pau pra Toda Obra'));
  assert.ok(pau.expandedQueries.includes('The Boys: Butcher, Baker, Candlestickmaker'));
  assert.ok(!pau.items.some((i)=>/butcher|pau pra/i.test(i.name)));
  const {body:batman} = await getJson('/api/hq/search?q=Batman');
  assert.equal(batman.expandedQueries,undefined); assert.equal(batman.collections,undefined);
});

test('HQ Now fora: guia degrada honesto e busca Jon segura', async () => {
  const {res,body} = await getJson('/api/hq/collection/the-boys', bases.down);
  assert.equal(res.status,200);
  const c = body.collection;
  assert.equal(c.degraded,true);
  assert.equal(c.entries[0].sourceStatus,'unavailable');
  assert.equal(c.entries[0].seriesId,2927); assert.equal(c.entries[0].item,null);
  assert.equal(c.entries[1].key,'the-boys-herogasm');
  assert.equal(c.entries[1].sourceStatus,'unavailable'); assert.equal(c.entries[1].seriesId,349);
  assert.equal(c.entries[2].key,'the-boys-highland-laddie');
  assert.equal(c.entries[2].sourceStatus,'no-source');
  const {body:search} = await getJson('/api/hq/search?q='+encodeURIComponent('Querida Becky'), bases.down);
  assert.equal(search.degraded,true);
  assert.equal(search.items.length,1); assert.equal(search.items[0].provider,'jon');
});

test('gate HQ_DISABLED vale pra coleção e busca expandida', async () => {
  settings.enabled = false;
  try {
    for (const p of ['/api/hq/collections','/api/hq/collection/the-boys','/api/hq/search?q=Herogasm']) {
      const {res,body} = await getJson(p);
      assert.equal(res.status,503,p); assert.equal(body.code,'HQ_DISABLED',p);
    }
  } finally { settings.enabled = true; }
});
