/** Jon backup + MangaLivre: parser/merge/dedupe/fallback/adulto/gate, fetch fake. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path'); const fs = require('node:fs'); const os = require('node:os');
const Module = require('node:module'); const esbuild = require('esbuild'); const express = require('express');
const root = path.resolve(__dirname, '..'); const nativeFetch = global.fetch;
let api, server, base, cacheDir;
const settings = { enabled: true, trialEnabled: true, jonEnabled: true, mangaEnabled: true, kamiEnabled: true, orangeEnabled: true, oxeEnabled: true, kitsuneEnabled: true, flixEnabled: true };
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
 if (href.startsWith('https://leitor.kamisama.com.br/manga/dragon-ball-super/ajax/chapters')) return html(`<ul>${[104,103,1].map(n=>`<li class="wp-manga-chapter"><a href="https://leitor.kamisama.com.br/manga/dragon-ball-super/capitulo-${n}/">Capítulo ${n}</a></li>`).join('')}</ul>`);
 if (href.startsWith('https://leitor.kamisama.com.br/manga/dragon-ball-super/capitulo-104')) return html(`<div class="reading-content">${[1,2,3].map(n=>`<img class="wp-manga-chapter-img" data-src="https://leitor.kamisama.com.br/wp-content/uploads/db-${n}.webp">`).join('')}</div>`);
 if (href.startsWith('https://leitor.kamisama.com.br/manga/dragon-ball-super')) return html(`<meta property="og:image" content="https://leitor.kamisama.com.br/wp-content/uploads/db-super.webp"><h1>Dragon Ball Super</h1><div class="summary__content">Goku</div>`);
 if (href.includes('leitor.kamisama.com.br/wp-content/uploads/')) return new Response(jpeg(),{status:200,headers:{'content-type':'image/jpeg'}});
 if (href.startsWith('https://leitor.kamisama.com.br/')) return html(`<div class="page-item-detail"><a href="https://leitor.kamisama.com.br/manga/dragon-ball-super/"><img src="https://leitor.kamisama.com.br/wp-content/uploads/db-super.webp" alt="Dragon Ball Super"></a><h3><a href="https://leitor.kamisama.com.br/manga/dragon-ball-super/">Dragon Ball Super</a></h3></div>`);
 if (href.startsWith('https://api.orangemanga.com/api/catalog/home')) return json({
  feed:[{manga:{slug:'vagabond',title:'Vagabond',origin:'manga_jp',status:'hiatus',genres:[{name:'Seinen'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/vagabond.jpg'}}],
  trending:[{slug:'one-piece',title:'One Piece',origin:'manga_jp',genres:[{name:'Ação'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/op.jpg'}],
  ranking:[{slug:'vagabond',title:'Vagabond',origin:'manga_jp',genres:[{name:'Seinen'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/vagabond.jpg'},
           {slug:'novel-x',title:'Novel X',origin:'novel',genres:[{name:'Fantasia'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/n.jpg'},
           {slug:'adult-x',title:'Adult X',origin:'manhwa_kr',genres:[{name:'Hentai'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/a.jpg'}]});
 if (href.startsWith('https://api.orangemanga.com/api/catalog/mangas/vagabond/chapters/327')) return json({
  manga:{slug:'vagabond',title:'Vagabond',origin:'manga_jp',genres:[{name:'Seinen'}]},
  chapter:{number:327,title:'Capítulo 327',pages:[1,2].map(n=>({imageUrl:`https://orangemanga-storage.rocketstudio.tech/pages/vagabond-${n}.jpg`}))},
  prevChapterNumber:326,nextChapterNumber:null});
 if (href.startsWith('https://api.orangemanga.com/api/catalog/mangas/vagabond')) return json({
  manga:{slug:'vagabond',title:'Vagabond',origin:'manga_jp',status:'hiatus',synopsis:'Musashi',genres:[{name:'Seinen'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/vagabond.jpg'},
  chapters:[{number:327,title:'Capítulo 327',pageCount:2},{number:326,title:'Capítulo 326',pageCount:0},{number:325.5,title:'Capítulo 325.5',pageCount:1}]});
 if (href.startsWith('https://api.orangemanga.com/api/catalog/mangas/adult-x')) return json({
  manga:{slug:'adult-x',title:'Adult X',origin:'manhwa_kr',genres:[{name:'Hentai'}]},chapters:[]});
 if (href.startsWith('https://api.orangemanga.com/api/catalog/mangas')) {
  const u=new URL(href); const q=(u.searchParams.get('search')||'').toLowerCase();
  const items=q.includes('vagabond')?[{slug:'vagabond',title:'Vagabond',origin:'manga_jp',genres:[{name:'Seinen'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/vagabond.jpg'}]
   :q.includes('one piece')?[{slug:'one-piece',title:'One Piece',origin:'manga_jp',genres:[{name:'Ação'}],coverUrl:'https://orangemanga-storage.rocketstudio.tech/covers/op.jpg'}]:[];
  return json({items,total:items.length||1144});
 }
 if (href.startsWith('https://orangemanga-storage.rocketstudio.tech/')) return new Response(jpeg(),{status:200,headers:{'content-type':'image/jpeg'}});

 const NARUTO='82a9889d-d852-42ec-965d-082dc6a57afe', ADULT='282ac252-c4bd-45bf-a007-9ed1d1199046';
 const CH1='c99b125b-ca35-46b7-b0d6-89f9c5e74dab', CH2='d60032eb-f61a-4cc6-afd5-c07c805cacdf';
 const oxeCard=(uuid,name,extra='')=>`<a href="/manga/taiyo_${uuid}"><img src="/api/manga-img?w=400&amp;u=${encodeURIComponent('https://cdn.taiyo.moe/medias/'+uuid+'/covers/c.jpg')}" alt="${name}"><span>OxeTaiyo</span><span>Mangá</span><h3>${name}</h3><span>Finalizado • Cap. 700 • Ação ${extra}</span></a>`;
 if (href.startsWith('https://oxeanimes.com.br/read/taiyo_'+CH1)) return html([1,2].map(n=>`<img src="https://cdn.taiyo.moe/medias/${NARUTO}/chapters/${CH1}/p${n}.jpg">`).join(''));
 if (href.startsWith('https://oxeanimes.com.br/manga/taiyo_'+NARUTO)) return html(`<meta property="og:description" content="Ninja"><h1>Naruto</h1><img src="https://cdn.taiyo.moe/medias/${NARUTO}/covers/c.jpg"><a href="/read/taiyo_${CH1}">Começar a Ler (Capítulo 1 )</a><a href="/read/taiyo_${CH1}">Capítulo 1</a><a href="/read/taiyo_${CH2}">Capítulo 2</a>`);
 if (href.startsWith('https://oxeanimes.com.br/manga/taiyo_'+ADULT)) return html(`<h1>Adult Oxe</h1><img class="adult-cover" src="https://cdn.taiyo.moe/medias/${ADULT}/covers/c.jpg"><a href="/read/taiyo_${CH1}">Capítulo 1</a>`);
 if (href.startsWith('https://oxeanimes.com.br/mangas')) {
  const u=new URL(href); const q=(u.searchParams.get('q')||'').toLowerCase();
  if (q.includes('naruto')) return html(oxeCard(NARUTO,'Naruto')+oxeCard(ADULT,'Adult Oxe','+18 EROTICA'));
  return html(oxeCard(NARUTO,'Naruto'));
 }
 if (href.startsWith('https://cdn.taiyo.moe/')) return new Response(jpeg(),{status:200,headers:{'content-type':'image/jpeg'}});
 const kitCard=(slug,name,extra='')=>`<article class="inkra-catalog-card"><a class="inkra-catalog-card__media" href="https://kitsuneyako.com/manga/${slug}/"><img src="https://kitsuneyako.com/wp-content/uploads/${slug}.jpg" alt="${name}"><span class="inkra-catalog-card__badge">Completa</span></a><div class="inkra-catalog-card__body"><h3><a href="https://kitsuneyako.com/manga/${slug}/">${name}</a></h3><span>${extra}</span></div></article>`;
 if (href.startsWith('https://kitsuneyako.com/death-note-capitulo-01/')) return html([1,2].map(n=>`<img src="https://cdn.kitsuneyako.com/manga/death-note/chapter-01/00${n}.webp">`).join(''));
 if (href.startsWith('https://kitsuneyako.com/manga/death-note/')) return html(`<meta property="og:description" content="Caderno"><meta property="og:image" content="https://kitsuneyako.com/wp-content/uploads/death-note.jpg"><h1>Death Note</h1><a href="https://kitsuneyako.com/genres/suspense/">Suspense</a><a href="https://kitsuneyako.com/death-note-capitulo-01/">Capítulo 01</a><a href="https://kitsuneyako.com/death-note-capitulo-02/">Capítulo 02</a>`);
 if (href.startsWith('https://kitsuneyako.com/manga/adult-kit/')) return html(`<h1>Adult Kit</h1><a href="https://kitsuneyako.com/genres/adulto/">Adulto</a><a href="https://kitsuneyako.com/adult-kit-capitulo-01/">Capítulo 01</a>`);
 if (href.startsWith('https://kitsuneyako.com/')) {
  const u=new URL(href); const q=(u.searchParams.get('s')||'').toLowerCase();
  if (q.includes('death')) return html(kitCard('death-note','Death Note')+kitCard('adult-kit','Adult Kit','Adulto'));
  return html(kitCard('death-note','Death Note'));
 }
 if (href.startsWith('https://cdn.kitsuneyako.com/')) return new Response(jpeg(),{status:200,headers:{'content-type':'image/jpeg'}});
 const FLIX_YY='6511f16fae08773cd434782f', FLIX_DB='6511f194ae08773cd4350544', FLIX_ADULT='aaaaaaaaaaaaaaaaaaaaaaaa';
 const flixWork=(id,name)=>({_id:id,name,description:'Sinopse',poster:{default_url:'https://static.mangaflix.net/posters/'+id+'.jpg'},genres:['g1']});
 if (href.startsWith('https://api.mangaflix.net/v1/genres')) return json({data:[{_id:'g1',name:'Shounen',adult:false},{_id:'g2',name:'Hentai',adult:true}]});
 if (href.startsWith('https://api.mangaflix.net/v1/search/mangas')) {
  const u=new URL(href); const q=(u.searchParams.get('query')||'').toLowerCase();
  const works=q.includes('yu yu')?[flixWork(FLIX_YY,'Yu Yu Hakusho'),{_id:FLIX_ADULT,name:'Adult Flix',poster:{default_url:'https://static.mangaflix.net/posters/a.jpg'},genres:['g2']}]
   :q.includes('dragon')?[flixWork(FLIX_DB,'Dragon Ball')]:[];
  return json({data:{works}});
 }
 if (href.startsWith('https://api.mangaflix.net/v1/mangas/'+FLIX_YY)) return json({data:{...flixWork(FLIX_YY,'Yu Yu Hakusho'),chapters:[175,59,58].map(n=>({_id:'c'+n,name:'',number:String(n),number_of_pages:2}))}});
 if (href.startsWith('https://api.mangaflix.net/v1/mangas/'+FLIX_DB)) return json({data:{...flixWork(FLIX_DB,'Dragon Ball'),chapters:[520,1].map(n=>({_id:'d'+n,name:'',number:String(n),number_of_pages:2}))}});
 if (href.startsWith('https://api.mangaflix.net/v1/mangas/'+FLIX_ADULT)) return json({data:{_id:FLIX_ADULT,name:'Adult Flix',genres:['g2'],chapters:[{_id:'a1',name:'',number:'1',number_of_pages:1}]}});
 if (href.startsWith('https://api.mangaflix.net/v1/chapters/')) return json({data:{images:[2,1].map(n=>({default_url:'https://cdn.mangaflix.net/p'+n+'.jpg',order:n}))}});
 if (href.startsWith('https://cdn.mangaflix.net/')||href.startsWith('https://static.mangaflix.net/')) return new Response(jpeg(),{status:200,headers:{'content-type':'image/jpeg'}});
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
test('capa Madara: widget não herda capa do vizinho e thumb não rebaixa',()=>{
 const widget=`<div class="row"><div class="popular-item-wrap"><div class="popular-img"><a title="Colorist" href="https://mangalivre.to/manga/colorist-ptbr/"><img src="https://mangalivre.to/wp-content/uploads/Colorist-75x106.webp" alt="Colorist"></a></div><h5><a href="https://mangalivre.to/manga/colorist-ptbr/">Colorist</a></h5></div>
 <div class="popular-item-wrap"><div class="popular-img"><a title="Boruto" href="https://mangalivre.to/manga/boruto-two-blue-vortex-ptbr/"><img src="https://mangalivre.to/wp-content/uploads/Boruto-75x106.webp" alt="Boruto"></a></div><h5><a href="https://mangalivre.to/manga/boruto-two-blue-vortex-ptbr/">Boruto: Two Blue Vortex</a></h5></div></div>
 <div class="page-item-detail"><a href="https://mangalivre.to/manga/boruto-two-blue-vortex-ptbr/"><img src="https://mangalivre.to/wp-content/uploads/Boruto-350x476.webp" alt="Boruto"></a><h3><a href="https://mangalivre.to/manga/boruto-two-blue-vortex-ptbr/">Boruto: Two Blue Vortex</a></h3></div>
 <div class="row"><div class="popular-item-wrap"><h5><a href="https://mangalivre.to/manga/sem-capa-ptbr/">Sem Capa</a></h5></div></div>`;
 const list=api.parseMangaListHtml(widget,'https://mangalivre.to');
 assert.match(list.find(x=>x.slug==='boruto-two-blue-vortex-ptbr').coverUpstream,/Boruto-350x476/);
 assert.equal(list.find(x=>x.slug==='sem-capa-ptbr').coverUpstream,null);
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

test('Kami Sama: Dragon Ball na busca, capítulos via ajax, ticket e desligada 503',async()=>{
 const {body:search}=await getJson('/api/hq/manga/search?q='+encodeURIComponent('Dragon Ball'));
 const kami=search.items.find(x=>x.id==='kami:dragon-ball-super');
 assert.ok(kami); assert.equal(kami.provider,'kamisama');
 const {body:detail}=await getJson('/api/hq/series/'+encodeURIComponent(kami.id));
 assert.equal(detail.series.chapters.length,3);
 assert.equal(detail.series.chapters[0].id,'kami:dragon-ball-super:capitulo-104');
 const {body:ticket}=await getJson('/api/hq/chapter/'+encodeURIComponent(detail.series.chapters[0].id)+'/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(ticket.chapter.pageCount,3);
 const page=await nativeFetch(base+ticket.chapter.pages[0]); assert.equal(page.status,200);
 settings.kamiEnabled=false;
 const off=await getJson('/api/hq/series/'+encodeURIComponent(kami.id)); assert.equal(off.res.status,503);
 settings.kamiEnabled=true;
});

test('OrangeManga: faltante na busca/home, novel/adulto fora, ticket/página e desligada 503',async()=>{
 const {body:search}=await getJson('/api/hq/manga/search?q=Vagabond');
 const orange=search.items.find(x=>x.id==='orange:vagabond');
 assert.ok(orange); assert.equal(orange.provider,'orangemanga');
 assert.ok(!JSON.stringify(search).includes('rocketstudio.tech'));
 const {body:home}=await getJson('/api/hq/manga/home');
 assert.ok(home.recent.some(x=>x.id==='orange:vagabond'));
 assert.ok(!home.popular.some(x=>x.id==='orange:novel-x'||x.id==='orange:adult-x'));
 // One Piece já vem do MangaLivre: Orange não duplica o título.
 const {body:op}=await getJson('/api/hq/manga/search?q='+encodeURIComponent('One Piece'));
 assert.equal(op.items.filter(x=>x.name==='One Piece').length,1);
 assert.equal(op.items.find(x=>x.name==='One Piece').provider,'mangalivre');
 const {body:detail}=await getJson('/api/hq/series/'+encodeURIComponent(orange.id));
 assert.deepEqual(detail.series.chapters.map(c=>c.id),['orange:vagabond:327','orange:vagabond:325.5']);
 const denied=await getJson('/api/hq/chapter/'+encodeURIComponent('orange:vagabond:327')+'/ticket',{method:'POST'});
 assert.equal(denied.res.status,403);
 const {body:ticket}=await getJson('/api/hq/chapter/'+encodeURIComponent('orange:vagabond:327')+'/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(ticket.chapter.pageCount,2);
 assert.equal(ticket.previousChapterId,'orange:vagabond:326');
 const page=await nativeFetch(base+ticket.chapter.pages[0]); assert.equal(page.status,200);
 const adult=await getJson('/api/hq/series/'+encodeURIComponent('orange:adult-x'));
 assert.equal(adult.res.status,404);
 settings.orangeEnabled=false;
 const off=await getJson('/api/hq/series/'+encodeURIComponent(orange.id)); assert.equal(off.res.status,503);
 const {body:offSearch}=await getJson('/api/hq/manga/search?q=Vagabond');
 assert.ok(!offSearch.items.some(x=>x.provider==='orangemanga'));
 settings.orangeEnabled=true;
});

test('OxeAnimes/Taiyo: Naruto na busca/home, adulto fora, ticket/página e desligada 503',async()=>{
 const NARUTO='82a9889d-d852-42ec-965d-082dc6a57afe', ADULT='282ac252-c4bd-45bf-a007-9ed1d1199046';
 const CH1='c99b125b-ca35-46b7-b0d6-89f9c5e74dab';
 const {body:search}=await getJson('/api/hq/manga/search?q=Naruto');
 const oxe=search.items.find(x=>x.id==='oxe:'+NARUTO);
 assert.ok(oxe); assert.equal(oxe.provider,'oxe');
 assert.ok(!search.items.some(x=>x.id==='oxe:'+ADULT));
 assert.ok(!JSON.stringify(search).includes('cdn.taiyo.moe'));
 const {body:home}=await getJson('/api/hq/manga/home');
 assert.ok(home.recent.some(x=>x.id==='oxe:'+NARUTO));
 const {body:detail}=await getJson('/api/hq/series/'+encodeURIComponent(oxe.id));
 assert.equal(detail.series.chapters.length,2);
 assert.equal(detail.series.chapters[0].number,2);
 const denied=await getJson('/api/hq/chapter/'+encodeURIComponent('oxe:'+NARUTO+':'+CH1)+'/ticket',{method:'POST'});
 assert.equal(denied.res.status,403);
 const {body:ticket}=await getJson('/api/hq/chapter/'+encodeURIComponent('oxe:'+NARUTO+':'+CH1)+'/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(ticket.chapter.pageCount,2);
 const page=await nativeFetch(base+ticket.chapter.pages[0]); assert.equal(page.status,200);
 const adult=await getJson('/api/hq/series/'+encodeURIComponent('oxe:'+ADULT));
 assert.equal(adult.res.status,404);
 settings.oxeEnabled=false;
 const off=await getJson('/api/hq/series/'+encodeURIComponent(oxe.id)); assert.equal(off.res.status,503);
 const {body:offSearch}=await getJson('/api/hq/manga/search?q=Naruto');
 assert.ok(!offSearch.items.some(x=>x.provider==='oxe'));
 settings.oxeEnabled=true;
});

test('KitSuneYako: Death Note na busca/home, adulto fora, ticket/página e desligada 503',async()=>{
 const {body:search}=await getJson('/api/hq/manga/search?q='+encodeURIComponent('Death Note'));
 const kit=search.items.find(x=>x.id==='kitsune:death-note');
 assert.ok(kit); assert.equal(kit.provider,'kitsune');
 assert.ok(!search.items.some(x=>x.id==='kitsune:adult-kit'));
 assert.ok(!JSON.stringify(search).includes('cdn.kitsuneyako.com'));
 const {body:home}=await getJson('/api/hq/manga/home');
 assert.ok(home.recent.some(x=>x.id==='kitsune:death-note'));
 const {body:detail}=await getJson('/api/hq/series/'+encodeURIComponent(kit.id));
 assert.deepEqual(detail.series.chapters.map(c=>c.id),['kitsune:death-note:2','kitsune:death-note:1']);
 const denied=await getJson('/api/hq/chapter/'+encodeURIComponent('kitsune:death-note:1')+'/ticket',{method:'POST'});
 assert.equal(denied.res.status,403);
 const {body:ticket}=await getJson('/api/hq/chapter/'+encodeURIComponent('kitsune:death-note:1')+'/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(ticket.chapter.pageCount,2);
 assert.equal(ticket.nextChapterId,'kitsune:death-note:2');
 const page=await nativeFetch(base+ticket.chapter.pages[0]); assert.equal(page.status,200);
 const adult=await getJson('/api/hq/series/'+encodeURIComponent('kitsune:adult-kit'));
 assert.equal(adult.res.status,404);
 settings.kitsuneEnabled=false;
 const off=await getJson('/api/hq/series/'+encodeURIComponent(kit.id)); assert.equal(off.res.status,503);
 const {body:offSearch}=await getJson('/api/hq/manga/search?q='+encodeURIComponent('Death Note'));
 assert.ok(!offSearch.items.some(x=>x.provider==='kitsune'));
 settings.kitsuneEnabled=true;
});

test('MangaFlix: Yu Yu cap 59 e Dragon Ball na busca/home, adulto fora, ticket/página e desligada 503',async()=>{
 const {body:search}=await getJson('/api/hq/manga/search?q='+encodeURIComponent('Yu Yu Hakusho'));
 const flix=search.items.find(x=>x.provider==='mangaflix');
 assert.ok(flix); assert.equal(flix.name,'Yu Yu Hakusho');
 assert.ok(!search.items.some(x=>x.name==='Adult Flix'));
 assert.ok(!JSON.stringify(search).includes('mangaflix.net'));
 const {body:dbSearch}=await getJson('/api/hq/manga/search?q='+encodeURIComponent('Dragon Ball'));
 assert.ok(dbSearch.items.some(x=>x.provider==='mangaflix'&&x.name==='Dragon Ball'));
 const {body:home}=await getJson('/api/hq/manga/home');
 assert.ok(home.recent.some(x=>x.provider==='mangaflix'));
 const {body:detail}=await getJson('/api/hq/series/'+encodeURIComponent(flix.id));
 assert.deepEqual(detail.series.chapters.map(c=>c.number),[175,59,58]);
 const cap59=detail.series.chapters.find(c=>c.number===59).id;
 const denied=await getJson('/api/hq/chapter/'+encodeURIComponent(cap59)+'/ticket',{method:'POST'});
 assert.equal(denied.res.status,403);
 const {body:ticket}=await getJson('/api/hq/chapter/'+encodeURIComponent(cap59)+'/ticket',{method:'POST',headers:{'x-test-auth':'plus'}});
 assert.equal(ticket.chapter.pageCount,2);
 assert.equal(ticket.nextChapterId,detail.series.chapters[0].id);
 const page=await nativeFetch(base+ticket.chapter.pages[0]); assert.equal(page.status,200);
 const adult=await getJson('/api/hq/series/'+encodeURIComponent('flix:aaaaaaaaaaaaaaaaaaaaaaaa'));
 assert.equal(adult.res.status,404);
 settings.flixEnabled=false;
 const off=await getJson('/api/hq/series/'+encodeURIComponent(flix.id)); assert.equal(off.res.status,503);
 const {body:offSearch}=await getJson('/api/hq/manga/search?q='+encodeURIComponent('Yu Yu Hakusho'));
 assert.ok(!offSearch.items.some(x=>x.provider==='mangaflix'));
 settings.flixEnabled=true;
});
