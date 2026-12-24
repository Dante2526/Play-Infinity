/** Jon backup + MangaLivre: parser/merge/dedupe/fallback/adulto/gate, fetch fake. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'); const fs = require('node:fs'); const os = require('node:os');
const Module = require('node:module'); const esbuild = require('esbuild'); const express = require('express');
const root = path.resolve(__dirname, '..'); const nativeFetch = global.fetch;
let api, server, base, cacheDir;
const settings = { enabled: true, trialEnabled: true, jonEnabled: true, mangaEnabled: true };
const jpeg = () => { const b = Buffer.alloc(80, 7); b[0]=0xff;b[1]=0xd8;b[2]=0xff; return b; };
const json = (data, headers={}) => new Response(JSON.stringify(data), {status:200,headers:{'content-type':'application/json',...headers}});
const html = (body) => new Response(body,{status:200,headers:{'content-type':'text/html'}});
const jonPost = (id,title,slug,categories,content='') => ({id,date:'2026-11-27T00:00:00',modified:'2026-11-27T00:00:00',slug,link:`https://jondomingues.com/${slug}/`,title:{rendered:title},excerpt:{rendered:'<p>Sinopse</p>'},content:{rendered:content},categories,featured_media:id+1000,_embedded:{'wp:featuredmedia':[{source_url:`https://jondomingues.com/wp-content/uploads/cover-${id}.webp`}]}});
const catalog = [
 jonPost(9447,'John Constantine, Hellblazer: Morto na América #4 (2024) – Ler Online e Download','john-constantine-hellblazer-morto-na-america-4-2024',[22,393],'<a href="https://jondomingues.com/ler-online-john-constantine-hellblazer-morto-na-america-4/">Ler</a>'),
 jonPost(9445,'John Constantine, Hellblazer: Morto na América #3 (2024)','john-constantine-hellblazer-morto-na-america-3-2024',[22,393]),
 jonPost(9500,'Batman Ano Um #1 (1987)','batman-ano-um-1-1987',[22]),
];
const reading = jonPost(9449,'John Constantine, Hellblazer: Morto na América #4 (2024) – Leitura','ler-online-john-constantine-hellblazer-morto-na-america-4',[333],
 [1,2].map(n=>`<figure><img src="https://jondomingues.com/wp-content/uploads/pagina-${n}.webp"></figure>`).join(''));
const mangaList = `<div class="page-item-detail"><a href="https://mangalivre.to/manga/one-piece-ptbr/"><img src="https://mangalivre.to/wp-content/uploads/one-piece.webp" alt="One Piece"></a><h3><a href="https://mangalivre.to/manga/one-piece-ptbr/">One Piece</a></h3></div>
<div><a href="https://mangalivre.to/manga/hentai-x/"><img src="https://mangalivre.to/wp-content/uploads/x.webp"></a><h3><a href="https://mangalivre.to/manga/hentai-x/">Hentai X</a></h3><span class="genre">Hentai</span></div>`;
async function fakeFetch(url, options={}) {
 const href=String(url);
 if (href.includes('admin.hq-now.com/graphql')) {
  const q=JSON.parse(options.body).query; const item={id:10,name:'Batman Ano Um',editoraId:1,status:'Em andamento',publisherName:'DC Comics',hqCover:'https://static.hq-now.com/c.jpg',synopsis:'s',impressionsCount:1};
  if(q.includes('getRecentlyUpdatedHqs')&&q.includes('updatedChapters')) return json({data:{getRecentlyUpdatedHqs:[item]}});
  if(q.includes('getHqsByFilters')) return json({data:{getHqsByFilters:[item]}});
  if(q.includes('getHqsByName')) return json({data:{getHqsByName:q.includes('Batman')?[item]:[]}});
  if(q.includes('getHqsById')) return json({data:{getHqsById:[{...item,capitulos:[{id:100,name:'Cap 1',number:1}]}]}});
  if(q.includes('getChapterById')) return json({data:{getChapterById:null}}); // força fallback Jon
  return json({data:{getRecentlyUpdatedHqs:[{id:10}]}});
 }
 if (href.startsWith('https://jondomingues.com/wp-json/wp/v2/categories')) return json([
  {id:22,name:'DC Comics',slug:'dc-comics',count:98},{id:21,name:'Marvel Comics',slug:'marvel-comics',count:67},
  {id:333,name:'Leitura Online',slug:'leitura-online',count:85},{id:370,name:'Mangás',slug:'mangas',count:4},
  {id:393,name:'Hellblazer',slug:'hellblazer',count:4}]);
 if (href.startsWith('https://jondomingues.com/wp-json/wp/v2/posts')) {
  const u=new URL(href);
  if(u.pathname.endsWith('/posts/9449')) return json(reading);
  if(u.searchParams.get('slug')==='ler-online-john-constantine-hellblazer-morto-na-america-4') return json([reading]);
  if((u.searchParams.get('categories')||'').includes('333')) return json([reading]);
  return json(catalog,{'x-wp-totalpages':'1'});
 }
 if (href.startsWith('https://mangalivre.to/manga/one-piece-ptbr/capitulo-1188')) return html(`<div class="reading-content">${[1,2].map(n=>`<img class="wp-manga-chapter-img" data-src="https://mangalivre.to/wp-content/uploads/op-${n}.webp">`).join('')}</div>`);
 if (href.startsWith('https://mangalivre.to/manga/one-piece-ptbr')) return html(`<meta property="og:image" content="https://mangalivre.to/wp-content/uploads/one-piece.webp"><h1>One Piece</h1><div class="summary__content">Piratas</div><a href="https://mangalivre.to/manga-genre/acao/">Ação</a><ul><li class="wp-manga-chapter"><a href="https://mangalivre.to/manga/one-piece-ptbr/capitulo-1188/">Capitulo 1188</a></li><li class="wp-manga-chapter"><a href="https://mangalivre.to/manga/one-piece-ptbr/capitulo-1187/">Capitulo 1187</a></li></ul>`);
 if (href.startsWith('https://mangalivre.to/manga/hentai-x')) return html(`<h1>Hentai X</h1><a href="https://mangalivre.to/manga-genre/hentai/">Hentai</a>`);
 if (href.startsWith('https://mangalivre.to/')) return html(mangaList);
 if (href.includes('/wp-content/uploads/') || href.startsWith('https://static.hq-now.com/')) return new Response(jpeg(),{status:200,headers:{'content-type':'image/jpeg'}});
 throw new Error('URL não mockada: '+href);
}
global.__hqAuthorize = async (req) => req.header('x-test-auth')==='plus'
 ? {ok:true,uid:'u1',kind:'plus',accessUntil:null,activatedNow:false,canActivate:false}
 : {ok:false,uid:'u2',kind:'hq-trial-used',canActivate:false,status:403,code:'PLUS_REQUIRED',error:'Plus'};
before(async()=>{
 cacheDir=fs.mkdtempSync(path.join(os.tmpdir(),'hq-prov-'));
 const out=await esbuild.build({stdin:{contents:[
  "export { createHqRouter } from './server/routes/hqRoutes';",
  "export { createHqNowService } from './server/services/hqNow';",
  "export { createHqProvidersService, parseJonTitle, parseMangaListHtml, isAdultMangaText, mergeProviderItems } from './server/services/hqProviders';",
 ].join('\n'),resolveDir:root,loader:'ts'},bundle:true,platform:'node',format:'cjs',packages:'external',write:false,
 plugins:[{name:'stubs',setup(b){b.onResolve({filter:/hqTrial$/},a=>({path:a.path,namespace:'s'}));b.onLoad({filter:/.*/,namespace:'s'},()=>({contents:'export const authorizeHqRead=async(req,opts)=>global.__hqAuthorize(req,opts);',loader:'js'}));}}]});
 const m=new Module(path.join(root,'tests/virtual-hq-prov.cjs'),module);m.filename=path.join(root,'tests/virtual-hq-prov.cjs');m.paths=module.paths;m._compile(out.outputFiles[0].text,m.filename);api=m.exports;
 const service=api.createHqNowService({fetchFn:fakeFetch,cacheDir,metadataTtlMs:60000});
 const providers=api.createHqProvidersService({fetchFn:fakeFetch,metadataTtlMs:60000,imageProxy:(k,r,o)=>service.getProxiedImage(k,r,o)});
 const app=express();app.use(api.createHqRouter({service,providers,getSettings:async()=>settings}));
 server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port;
});
after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(cacheDir,{recursive:true,force:true});});
const getJson=async(p,init)=>{const res=await nativeFetch(base+p,init);return{res,body:await res.json()};};

test('parsers: título Jon, lista Madara e filtro adulto',()=>{
 assert.equal(api.parseJonTitle('Batman Absoluto #23 (2024) – Ler Online').edition,23);
 assert.equal(api.isAdultMangaText('Hentai'),true); assert.equal(api.isAdultMangaText('Ação'),false);
 const list=api.parseMangaListHtml(mangaList,'https://mangalivre.to');
 assert.ok(list.some(x=>x.slug==='one-piece-ptbr'));
});
test('home/search dedupe HQNow x Jon e Jon-only legível',async()=>{
 const {body:home}=await getJson('/api/hq/home');
 const names=home.recent.map(x=>x.name);
 assert.equal(names.filter(n=>n.includes('Batman Ano Um')).length,1);
 assert.ok(home.recent.some(x=>x.provider==='jon'&&x.kind==='comics'));
 assert.ok(!JSON.stringify(home).includes('jondomingues.com/wp-content'));
 const {body:search}=await getJson('/api/hq/search?q=Hellblazer');
 const jon=search.items.find(x=>x.provider==='jon'); assert.ok(jon);
 const {body:detail}=await getJson('/api/hq/series/'+encodeURIComponent(jon.id));
 assert.equal(detail.series.chapters.length,2);
});
test('ticket/página Jon gated e fallback HQNow->Jon',async()=>{
 const denied=await getJson('/api/hq/chapter/'+encodeURIComponent('jon:9447')+'/ticket',{method:'POST'});
 assert.equal(denied.res.status,403);
 const {body}=await getJson('/api/hq/chapter/'+encodeURIComponent('jon:9447')+'/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(body.chapter.pageCount,2); assert.ok(body.chapter.pages[0].startsWith('/api/hq/page/jon%3A9447/1'));
 const page=await nativeFetch(base+body.chapter.pages[0]); assert.equal(page.status,200);
 await getJson('/api/hq/series/10'); // meta conhecida p/ fallback
 const fb=await getJson('/api/hq/chapter/100/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(fb.body.fallback?.to,'jon'); assert.equal(fb.body.chapter.id,'jon:9500');
});
test('mangá home/série/capítulo, adulto fora, fonte desligada 503',async()=>{
 const {body:home}=await getJson('/api/hq/manga/home');
 assert.ok(home.recent.some(x=>x.id==='manga:one-piece-ptbr'&&x.kind==='manga'));
 assert.ok(!JSON.stringify(home).toLowerCase().includes('hentai'));
 const {body:detail}=await getJson('/api/hq/series/'+encodeURIComponent('manga:one-piece-ptbr'));
 assert.equal(detail.series.chapters[0].id,'manga:one-piece-ptbr:capitulo-1188');
 const {body:ticket}=await getJson('/api/hq/chapter/'+encodeURIComponent(detail.series.chapters[0].id)+'/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(ticket.chapter.pageCount,2);
 const adult=await getJson('/api/hq/series/'+encodeURIComponent('manga:hentai-x'));
 assert.equal(adult.res.status,404);
 settings.mangaEnabled=false;
 const off=await getJson('/api/hq/series/'+encodeURIComponent('manga:one-piece-ptbr')); assert.equal(off.res.status,503);
 settings.mangaEnabled=true; settings.jonEnabled=false;
 const jonOff=await getJson('/api/hq/series/'+encodeURIComponent('jon:hellblazer-2024'));
 assert.equal(jonOff.res.status,503); settings.jonEnabled=true;
});
