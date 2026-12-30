const {test,before,after}=require('node:test');const assert=require('node:assert/strict');
const path=require('node:path'),Module=require('node:module'),crypto=require('node:crypto');const esbuild=require('esbuild'),express=require('express');
let resolveCalls=0;let ticketStore;let api,server,base,mode='ok',calls=[];const nativeFetch=global.fetch;
before(async()=>{
 const root=path.resolve(__dirname,'..');const out=await esbuild.build({stdin:{contents:"export * from './server/routes/byseRoutes';export * from './server/services/byse/tickets';export {isServerBlacklisted} from './src/data/serverBlacklist';",loader:'ts',resolveDir:root},bundle:true,platform:'node',packages:'external',format:'cjs',write:false,plugins:[{name:'fixture',setup(b){b.onResolve({filter:/catalogueSources$/},a=>({path:a.path,namespace:'fixture'}));b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:'export const getByseSources=async()=>[];'}))}}]});
 const m=new Module(path.join(root,'tests/virtual-byse-routes.cjs'),module);m.filename=path.join(root,'tests/virtual-byse-routes.cjs');m.paths=module.paths;m._compile(out.outputFiles[0].text,m.filename);api=m.exports;
 const tickets=api.createByseTickets(crypto.randomBytes(32));ticketStore=tickets;const app=express();app.use(api.createByseRouter({
  tickets:()=>tickets,
  sources:async(id,s,e)=>{calls.push({id,s,e});return [{fileId:'missing',source:'encontrei',audio:'Dublado'},{fileId:'working',source:'vizer',audio:'Dublado'}]},
  resolve:async fileId=>{resolveCalls++;if(fileId==='missing')throw Error('removed');return{fileId,m3u8:'https://r66nv9ed.com/master.m3u8?token=secret',resolvedAt:Date.now(),expiresAt:Date.now()+1200000}},
  fetch:async(url,options)=>{
   calls.push({url,range:options.headers.Range});
   if(mode==='redirect')return new Response(null,{status:302,headers:{location:'https://unrelated.invalid/private'}});
   if(mode==='html')return new Response('<html>advertisement</html>',{headers:{'content-type':'text/html'}});
   if(String(url).includes('master.m3u8'))return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1920x1080\nvariant.m3u8?token=secret',{headers:{'content-type':'application/vnd.apple.mpegurl'}});
   if(String(url).includes('variant.m3u8'))return new Response('#EXTM3U\n#EXT-X-MAP:URI="init.mp4?token=secret"\n'+'#EXTINF:6,\nsegment.ts?token=secret\n'.repeat(500)+'#EXT-X-ENDLIST');
   return new Response(new Uint8Array([0x47,1,2,3]),{status:206,headers:{'content-type':'video/mp2t','content-range':'bytes 0-3/4','content-length':'4'}});
 } }));server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));base='http://127.0.0.1:'+server.address().port;
});
after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r))});
const resolve=async()=>await(await nativeFetch(base+'/api/byse-resolve?id=213375&s=1&e=4')).json();
test('BYSE is unblocked while other prohibited providers remain blocked',()=>{assert.equal(api.isServerBlacklisted('srv_byse'),false);assert.equal(api.isServerBlacklisted('srv_superflix'),true)});
test('JSON route falls back to Vizer for the exact episode and never exposes signed URLs',async()=>{
 calls=[];const data=await resolve();assert.equal(data.fileId,'working');assert.equal(data.source,'vizer');assert.deepEqual(calls[0],{id:213375,s:1,e:4});assert.doesNotMatch(JSON.stringify(data),/secret|r66nv9ed/);
});
test('simulated playback traverses master, 1080p variant, init and segment through opaque same-origin tickets',async()=>{
 const data=await resolve();const master=await(await nativeFetch(base+data.proxyUrl)).text();assert.match(master,/1920x1080/);assert.doesNotMatch(master,/secret|r66nv9ed/);
 const variant=master.split('\n').find(x=>x.startsWith('/api/'));const list=await(await nativeFetch(base+variant)).text();assert.doesNotMatch(list,/secret|r66nv9ed/);
 const init=list.match(/URI="([^"]+)"/)[1];const segment=list.split('\n').find(x=>x.startsWith('/api/'));
 for(const url of [init,segment]){const response=await nativeFetch(base+url,{headers:{Range:'bytes=0-3'}});assert.equal(response.status,206);assert.deepEqual([...new Uint8Array(await response.arrayBuffer())],[0x47,1,2,3]);}
});
test('player uses local HLS library and Netflix messages, carries resume time and has a bounded renewal',async()=>{
 const html=await(await nativeFetch(base+'/api/byse-proxy-iframe?id=213375&s=1&e=4&t=612')).text();assert.match(html,/initialSeek = 612/);assert.match(html,/WATCHPLAY_STATUS/);assert.match(html,/renewalAttempted/);assert.match(html,/byseExhausted/);assert.doesNotMatch(html,/secret|window\.open|<iframe|jsdelivr/);
 assert.equal((await nativeFetch(base+'/api/byse-hls.js')).status,200);
});
test('forged tickets, raw URLs and invalid episode identities are rejected',async()=>{
 assert.equal((await nativeFetch(base+'/api/byse-stream?url=https://r66nv9ed.com/x.ts')).status,400);assert.equal((await nativeFetch(base+'/api/byse-stream?ticket=forged')).status,400);
 const data=await resolve();assert.equal((await nativeFetch(base+data.proxyUrl+'x')).status,400);
});
test('redirects to unrelated hosts and false HTML playlists are never passed to the player',async()=>{
 const data=await resolve();mode='redirect';let response=await nativeFetch(base+data.proxyUrl);assert.equal(response.status,502);
 mode='html';response=await nativeFetch(base+data.proxyUrl);assert.equal(response.status,502);mode='ok';
});
test('proxy ticket works across worker instances sharing a key and rejects a different key',()=>{
 const key=crypto.randomBytes(32),a=api.createByseTickets(key),b=api.createByseTickets(key),c=api.createByseTickets(crypto.randomBytes(32));const ticket=a.seal('https://r66nv9ed.com/x.ts');assert.equal(b.open(ticket),'https://r66nv9ed.com/x.ts');assert.throws(()=>c.open(ticket));
});

test('one-hour pause renews once, restores saved position and respects pause during renewal',async()=>{
 const vm=require('node:vm');
 for(const pauseDuringRenewal of [false,true]){
  const html=await(await nativeFetch(base+'/api/byse-proxy-iframe?fileId=working&t=100')).text();
  const script=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
  let now=1000,release,requests=0,status;const listeners={},winListeners={};const parent={postMessage(){}};
  const emit=k=>{const events=listeners[k]||[];listeners[k]=events.filter(e=>!e.once);for(const e of events)e.fn()};
  const v={currentTime:100,readyState:1,duration:900,paused:true,buffered:{length:0},addEventListener(k,fn,o){(listeners[k]||=[]).push({fn,once:o?.once})},canPlayType:()=>true,play(){this.paused=false;emit('play');return Promise.resolve()},pause(){this.paused=true;emit('pause')}};
  const window={parent,addEventListener:(k,f)=>winListeners[k]=f};
  vm.runInNewContext(script,{window,document:{getElementById:()=>v},Date:{now:()=>now},setInterval:f=>status=f,setTimeout:()=>1,clearTimeout(){},AbortController,fetch:()=>{requests++;return new Promise(r=>release=r)}});
  emit('loadedmetadata');v.currentTime=612;
  const command=type=>winListeners.message({source:parent,data:{type}});
  command('PAUSE');now+=3600000;command('PLAY');command('PLAY');assert.equal(requests,1);
  // Simulate the element losing its clock while expired media is replaced.
  v.currentTime=0;if(pauseDuringRenewal)command('PAUSE');
  release({ok:true,json:async()=>({proxyUrl:'/api/byse-stream?ticket=new'})});
  await new Promise(r=>setImmediate(r));emit('loadedmetadata');
  assert.equal(v.currentTime,612);assert.equal(v.paused,pauseDuringRenewal);status();
 }
});

test('prepared source reuses authenticated ticket without starting resolver and binds episode identity',async()=>{
 const ticket=ticketStore.seal('https://r66nv9ed.com/master.m3u8','working','tv:84958:1:4');
 const before=resolveCalls;const ok=await nativeFetch(base+'/api/byse-proxy-iframe?id=84958&s=1&e=4&prepared='+ticket);assert.equal(resolveCalls,before);assert.equal(ok.status,200);assert.match(await ok.text(),/WATCHPLAY_STATUS/);
 const wrong=await nativeFetch(base+'/api/byse-proxy-iframe?id=84958&s=1&e=3&prepared='+ticket);assert.equal(wrong.status,502);
});

test('a valid cold source taking longer than six seconds is not reported unavailable',async()=>{
 const app=express(),tickets=api.createByseTickets(crypto.randomBytes(32));
 app.use(api.createByseRouter({
  tickets:()=>tickets,
  sources:async()=>[{fileId:'cold-film',source:'vizer',audio:'Dublado'}],
  resolve:async()=>{await new Promise(r=>setTimeout(r,6200));return {fileId:'cold-film',m3u8:'https://r66nv9ed.com/cold.m3u8',resolvedAt:Date.now(),expiresAt:Date.now()+600000}},
  fetch:async()=>new Response('#EXTM3U\n'+'#EXTINF:6,\nsegment.ts\n'.repeat(500)+'#EXT-X-ENDLIST')
 }));
 const local=app.listen(0,'127.0.0.1');await new Promise(r=>local.once('listening',r));
 try{
  const response=await nativeFetch(`http://127.0.0.1:${local.address().port}/api/byse-resolve?id=1400837`,{signal:AbortSignal.timeout(10000)});
  assert.equal(response.status,200);const result=await response.json();assert.equal(result.fileId,'cold-film');assert.equal(result.source,'vizer');
 }finally{local.closeAllConnections();await new Promise(r=>local.close(r));}
});

test('episódio sem fonte no Byse: 404 definitivo, sem segundo scrape de refresh',async()=>{
 const app=express(),tickets=api.createByseTickets(crypto.randomBytes(32));
 let sourceCalls=0;
 app.use(api.createByseRouter({
  tickets:()=>tickets,
  sources:async()=>{sourceCalls++;return []},
  resolve:async()=>{throw Error('should not resolve')},
  fetch:async()=>new Response('x')
 }));
 const local=app.listen(0,'127.0.0.1');await new Promise(r=>local.once('listening',r));
 try{
  const response=await nativeFetch(`http://127.0.0.1:${local.address().port}/api/byse-resolve?id=15260&s=7&e=25`);
  assert.equal(response.status,404,'sem fonte é ausência definitiva, não 502 transitório');
  const body=await response.json();
  assert.equal(body.success,false);
  assert.equal(body.reason,'byse_no_source');
  assert.equal(sourceCalls,1,'discovery vazia não repete scrape com refresh');
  const iframe=await nativeFetch(`http://127.0.0.1:${local.address().port}/api/byse-proxy-iframe?id=15260&s=7&e=25`);
  assert.equal(iframe.status,404);
 }finally{local.closeAllConnections();await new Promise(r=>local.close(r));}
});
