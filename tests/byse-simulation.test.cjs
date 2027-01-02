const {test,beforeEach,afterEach}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto'),fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),vm=require('node:vm');
const esbuild=require('esbuild');
const nativeFetch=global.fetch;let api;
beforeEach(async()=>{
 const root=path.resolve(__dirname,'..');
 const out=await esbuild.build({stdin:{contents:"export * from './server/services/byse/core'; export * from './server/services/byse/pow';",resolveDir:root,loader:'ts'},bundle:true,platform:'node',format:'cjs',write:false});
 const m=new Module(path.join(root,'tests/virtual-byse.cjs'),module);m.filename=path.join(root,'tests/virtual-byse.cjs');m.paths=module.paths;m._compile(out.outputFiles[0].text,m.filename);api=m.exports;
});
afterEach(()=>{global.fetch=nativeFetch});
function chain({tamper=false,foreign=false,alternatives=false,sourceUrl=null}={}){
 const calls=[];calls.reqs=[];let nonce='simulation-nonce';
 global.fetch=async(raw,opts)=>{
  const url=new URL(raw);calls.push(url.pathname);calls.reqs.push({url:url.href,method:opts?.method||'GET',headers:opts?.headers||{}});
  // Regra real do upstream (provada na VPS 2026-12-26): Accept com
  // application/json dispara 403 no challenge, mesmo com sec-ch-* coerentes;
  // Accept */* passa. A simulacao recusa igual pra regressao nao voltar.
  if(url.pathname.endsWith('/challenge')&&String(opts?.headers?.Accept||'').includes('application/json'))return new Response('blocked',{status:403});
  if(url.pathname.endsWith('/details'))return Response.json({embed_frame_url:'https://n1mwq.org/e/simulation'});
  if(url.pathname.endsWith('/challenge'))return Response.json({nonce,challenge_id:'challenge'});
  // Manifesto de episodio real: duracao total bem acima do limiar
  // placeholder anti-copia (120s, v213) — manifesto de 6s e copia morta.
  if(url.pathname.endsWith('.m3u8')) return url.pathname.includes('bad') ? new Response('down',{status:503}) : new Response('#EXTM3U\n'+'#EXTINF:10,\npart.ts\n'.repeat(180));
  const data=JSON.parse(opts.body||'{}');
  if(url.pathname.endsWith('/attest')){
   const pub=crypto.createPublicKey({key:data.public_key,format:'jwk'});
   assert.equal(crypto.verify('sha256',Buffer.from(nonce),pub,Buffer.from(data.signature,'base64url')),true);
   return Response.json({token:'attest',device_id:'device',confidence:.55});
  }
  if(url.pathname.endsWith('/captcha'))return Response.json({pow_nonce:'nonce',pow_difficulty:0,pow_token:'pow'});
  if(url.pathname.endsWith('/verify')){assert.equal(data.solution,'0');return Response.json({status:'ok',token:'clearance'})}
  assert.equal(opts.headers['X-Captcha-Token'],'clearance');
  const parts=Array.from({length:32},()=>crypto.randomBytes(16));const key=Buffer.concat([parts[0],parts[29]]);const iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  const ct=Buffer.concat([cipher.update(JSON.stringify({sources:alternatives?[{h:720,url:'https://r66nv9ed.com/master.m3u8'},{h:1080,url:'https://r66nv9ed.com/bad.m3u8'}]:[{url:sourceUrl||(foreign?'https://unrelated.invalid/master.m3u8':'https://r66nv9ed.com/master.m3u8')}]})),cipher.final()]);
  const payload=Buffer.concat([ct,cipher.getAuthTag()]);if(tamper)payload[0]^=1;
  return Response.json({playback:{version:1,key_parts:parts.map(b=>b.toString('base64url')),iv:iv.toString('base64url'),payload:payload.toString('base64url')}});
 };return calls;
}
test('simulated full chain verifies a real ECDSA signature, captcha clearance and AES-GCM playback',async()=>{
 const calls=chain();const result=await api.resolveByseStream('episode4');assert.equal(result.m3u8,'https://r66nv9ed.com/master.m3u8');assert.equal(calls.length,7);
});
test('simultaneous viewers share the complete resolution; refresh obtains a new result',async()=>{
 const calls=chain();await Promise.all(Array.from({length:12},()=>api.resolveByseStream('episode4')));assert.equal(calls.length,7);
 await api.resolveByseStream('episode4');assert.equal(calls.length,7);await api.resolveByseStream('episode4',true);assert.equal(calls.length,12);
});
test('tampered encrypted payload cannot become playable media',async()=>{chain({tamper:true});await assert.rejects(api.resolveByseStream('episode4'),/Nenhuma fonte HLS/)});
test('decrypted foreign media URL is rejected',async()=>{chain({foreign:true});await assert.rejects(api.resolveByseStream('episode4'),/Nenhuma fonte HLS/)});
test('JSON errors and removed files do not produce successful playback or permanent failure cache',async()=>{
 global.fetch=async()=>new Response('Unavailable',{status:404});await assert.rejects(api.resolveByseStream('episode4'));
 chain();assert.ok((await api.resolveByseStream('episode4')).m3u8);
});
test('master, relative variant, keys and init segments stay behind the HLS proxy',()=>{
 const text='#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-MAP:URI="init.mp4"\nvariant/index.m3u8';
 const result=api.rewriteM3u8(text,'https://r66nv9ed.com/path/master.m3u8','/api/byse-stream');assert.equal((result.match(/\/api\/byse-stream\?url=/g)||[]).length,3);
});
test('unknown segment and encryption key hosts are rejected instead of returned to the browser',()=>{
 for(const body of ['#EXTM3U\nhttps://unrelated.invalid/ad.ts','#EXTM3U\n#EXT-X-KEY:URI="https://unrelated.invalid/key"'])assert.throws(()=>api.rewriteM3u8(body,'https://r66nv9ed.com/master.m3u8','/api/byse-stream'),/não autorizado/);
});
test('catalogue contains real BYSE movie and episode mappings without network access',()=>{
 const d=JSON.parse(fs.readFileSync(path.resolve(__dirname,'../data/encontrei-catalog.json')));const movies=d.movies.filter(x=>x.servers?.byse),eps=d.episodes.filter(x=>x.servers?.byse);
 assert.equal(movies.length,6694);assert.equal(eps.length,27670);assert.ok(eps.every(x=>x.tmdb_id&&x.season&&x.episode));
 const seen=new Map();for(const ep of eps){const key=`${ep.tmdb_id}:${ep.season}:${ep.episode}`;if(!seen.has(key))seen.set(key,ep.servers.byse)}assert.ok(seen.size>20000);
});
test('real PoW vector is solved in a worker while the main event loop remains responsive',async()=>{
 let beats=0;const timer=setInterval(()=>beats++,10);try{assert.equal(await api.solveBysePowAsync('8a955406a383e64aa0c521333dd07fdc',16,10000),'27717');assert.ok(beats>2)}finally{clearInterval(timer)}
});
test('PoW rejects invalid work and expires expensive jobs without inline fallback',async()=>{
 assert.equal(await api.solveBysePowAsync('n',NaN),null);assert.equal(await api.solveBysePowAsync('n',99),null);assert.equal(await api.solveBysePowAsync('n',24,1),null);
});
test('native HLS wrapper responds to Netflix skin commands and emits playback status without provider scripts',()=>{
 const html=api.buildByseWrapperHtml('/api/byse-stream?ticket=opaque','episode4',100);
 assert.doesNotMatch(html,/window\.open|<iframe|https:\/\/.*<script/);assert.match(html,/src="\/api\/player-assets\/hls-[^"]+\.js"/);
 const listeners={},messages=[],winListeners={};const parent={postMessage:x=>messages.push(x)};
 const v={currentTime:0,readyState:1,duration:900,paused:true,muted:false,volume:1,buffered:{length:0},addEventListener:(k,f)=>(listeners[k]||=[]).push(f),canPlayType:()=>true,play(){this.paused=false;return Promise.resolve()},pause(){this.paused=true}};
 const window={parent,addEventListener:(k,f)=>winListeners[k]=f,location:{href:'http://fixture/'}};const intervals=[];
 const script=[...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];vm.runInNewContext(script,{window,document:{getElementById:()=>v,querySelector:()=>v,hidden:false},setInterval:(f,ms)=>{intervals.push([ms,f]);return intervals.length},clearInterval:()=>{},setTimeout:()=>0});
 listeners.loadedmetadata[0]();assert.equal(v.currentTime,100);
 const command=data=>winListeners.message({source:parent,data});command({type:'PAUSE'});assert.equal(v.paused,true);command({type:'SEEK_ABSOLUTE',time:300});assert.equal(v.currentTime,300);command({type:'SET_MUTED',muted:true});assert.equal(v.muted,true);
 // Status pausado é throttled (1 a cada 7 ticks de 300ms): emite em <=7.
 const status=intervals.find(([ms])=>ms===300)[1];for(let i=0;i<7&&!messages.length;i++)status();
 assert.equal(messages.at(-1).type,'WATCHPLAY_STATUS');
});

test('higher-quality HLS failure falls back to the next valid source',async()=>{
 const calls=chain({alternatives:true});const result=await api.resolveByseStream('fallbackVideo');
 assert.equal(result.m3u8,'https://r66nv9ed.com/master.m3u8');
 assert.ok(calls.indexOf('/bad.m3u8')<calls.indexOf('/master.m3u8'));
});

test('rotated BYSE embed_frame_url domain resolves cleanly and re-attests per origin',async()=>{
 let embedUrl='https://fpgvjbo5k8c8rd.org/4hs1e/9cki45cvicof';
 const origins=[];
 const origChain=chain();
 const baseFetch=global.fetch;
 global.fetch=async(raw,opts)=>{
  const url=new URL(raw);
  if(url.pathname.endsWith('/details'))return Response.json({embed_frame_url:embedUrl});
  if(url.pathname.endsWith('/attest'))origins.push(url.origin);
  return baseFetch(raw,opts);
 };
 const first=await api.resolveByseStream('9cki45cvicof');
 assert.equal(first.m3u8,'https://r66nv9ed.com/master.m3u8');
 assert.equal(api.allowedByseMediaUrl('https://fpgvjbo5k8c8rd.org/path/master.m3u8'),true);
 assert.equal(api.allowedByseMediaUrl('https://edge2-waw-sprintcdn.novocdn.com/master.m3u8'),true);
 // Rotação de domínio em runtime dispara novo attest para a nova origem
 embedUrl='https://next-byse-edge.org/x1/ep2';
 const second=await api.resolveByseStream('ep2');
 assert.equal(second.m3u8,'https://r66nv9ed.com/master.m3u8');
 assert.deepEqual(origins,['https://fpgvjbo5k8c8rd.org','https://next-byse-edge.org']);
 assert.equal(api.allowedByseMediaUrl('https://next-byse-edge.org/seg.ts'),true);
 assert.ok(origChain.length>=0);
});

test('embed_frame_url and media allowlist reject SSRF, private hosts and invalid domains',async()=>{
 for(const bad of [
  'http://fpgvjbo5k8c8rd.org/e/x',
  'https://127.0.0.1/e/x',
  'https://169.254.169.254/latest/meta-data',
  'https://localhost/e/x',
  'https://internal.local/e/x',
  'https://unrelated.invalid/e/x',
  'https://user:pass@fpgvjbo5k8c8rd.org/e/x',
  'https://fpgvjbo5k8c8rd.org:8443/e/x',
  'https://play-infinity.stream/api/health'
 ]){
  assert.equal(api.isAllowedByseEmbedUrl(new URL(bad)),false,`deveria rejeitar ${bad}`);
  global.fetch=async()=>Response.json({embed_frame_url:bad});
  await assert.rejects(api.resolveByseStream('ssrfCheck'),/Origem BYSE inválida|embed_frame_url inválido/);
 }
 assert.equal(api.allowedByseMediaUrl('https://evil.com/video.m3u8'),false);
 assert.equal(api.allowedByseMediaUrl('https://edge-sprintcdn.evil.invalid/video.m3u8'),false);
 assert.equal(api.allowedByseMediaUrl('https://127.0.0.1/video.m3u8'),false);
});

test('cadeia completa com host morto: headers coerentes no host reserva (challenge/attest/captcha/verify/playback)',async()=>{
 // Simulação pedida 2026-12-26: embed_frame_url rotacionou pro host morto
 // (403 no challenge); a cadeia inteira tem que fechar no host reserva
 // com Origin/Referer/Cookie coerentes em TODAS as etapas, sem stream.
 const calls=chain();const baseFetch=global.fetch;
 global.fetch=async(raw,opts)=>{
  const url=new URL(raw);
  if(url.pathname.endsWith('/details')){calls.reqs.push({url:url.href,method:opts?.method||'GET',headers:opts?.headers||{}});return Response.json({embed_frame_url:'https://ahetxy.org/4hs1e/episode4?x=1'});}
  if(url.hostname==='ahetxy.org'){calls.reqs.push({url:url.href,method:opts?.method||'GET',headers:opts?.headers||{}});return new Response('blocked',{status:403});}
  return baseFetch(raw,opts);
 };
 const result=await api.resolveByseStream('episode4');
 assert.equal(result.m3u8,'https://r66nv9ed.com/master.m3u8');
 const byStage={};
 for(const r of calls.reqs){const u=new URL(r.url);byStage[u.pathname.split('/').pop()]=r;}
 // details: Origin+Referer do bysebuho
 assert.equal(byStage.details.headers.Origin,'https://bysebuho.com');
 assert.equal(byStage.details.headers.Referer,'https://bysebuho.com/e/episode4');
 for(const stage of ['challenge','attest','captcha','verify','playback']){
  const r=byStage[stage];assert.ok(r,`etapa ${stage} nao chamada`);
  const u=new URL(r.url);
  assert.equal(u.origin,'https://n1mwq.org',`${stage} fora do host reserva`);
  assert.equal(r.headers.Origin,'https://n1mwq.org',`${stage} Origin`);
  // Referer preserva caminho/query reais do embed, nao /e/<fileId> fabricado
  assert.equal(r.headers.Referer,'https://n1mwq.org/4hs1e/episode4?x=1',`${stage} Referer`);
  assert.match(r.headers.Cookie,/byse_viewer_id=/,`${stage} Cookie viewer`);
  assert.equal(r.headers['Sec-Fetch-Site'],'same-origin',`${stage} Sec-Fetch-Site`);
  assert.match(r.headers['sec-ch-ua'],/Chrome";v="131"/,`${stage} sec-ch-ua`);
  assert.match(r.headers['User-Agent'],/Chrome\/131/,`${stage} UA`);
 }
 assert.match(byStage.captcha.headers.Cookie,/byse_device_id=device/);
 assert.equal(byStage.playback.headers['X-Captcha-Token'],'clearance');
 assert.equal(byStage.playback.headers['X-Embed-Parent'],'https://bysebuho.com/e/episode4');
});

test('Accept sem application/json em toda a cadeia (regra real do anti-bot)',async()=>{
 // Regressao v1.5.144: sec-ch-* entraram mas o Accept application/json ficou
 // e o challenge real seguiu 403. Nenhuma etapa pode mandar esse Accept.
 const calls=chain();const result=await api.resolveByseStream('episode4');
 assert.equal(result.m3u8,'https://r66nv9ed.com/master.m3u8');
 const stages=calls.reqs.filter(r=>/\/(details|challenge|attest|captcha|verify|playback)$/.test(new URL(r.url).pathname));
 assert.ok(stages.length>=6,`etapas da cadeia: ${stages.length}`);
 for(const r of stages){
  const stage=new URL(r.url).pathname.split('/').pop();
  assert.equal(r.headers.Accept,'*/*',`${stage} Accept`);
  assert.doesNotMatch(String(r.headers.Accept),/application\/json/,`${stage} Accept json`);
 }
});

test('edge rotativo fora da allowlist resolve apos prova #EXTM3U e entra na dinamica',async()=>{
 // Regressao 2026-12-26: playback apontava pra edge.<rotativo>.com e a
 // allowlist fixa rejeitava a fonte no fim da cadeia inteira.
 chain({sourceUrl:'https://edge.vjvfkrvw.com/master.m3u8'});
 const result=await api.resolveByseStream('edgeVideo');
 assert.equal(result.m3u8,'https://edge.vjvfkrvw.com/master.m3u8');
 assert.equal(api.allowedByseMediaUrl('https://edge.vjvfkrvw.com/seg.ts'),true);
 assert.equal(api.allowedByseMediaUrl('https://cdn.edge.vjvfkrvw.com/seg.ts'),true);
 // Vizinho nao provado continua fora; formas inseguras nem sondam.
 assert.equal(api.allowedByseMediaUrl('https://edge.outro-rotativo.com/seg.ts'),false);
 for(const bad of ['http://edge.vjvfkrvw.com/m.m3u8','https://127.0.0.1/m.m3u8','https://edge.local/m.m3u8','https://user:pass@edge.vjvfkrvw.com/m.m3u8','https://edge.vjvfkrvw.com:8443/m.m3u8','https://play-infinity.stream/m.m3u8'])
  assert.equal(api.isSafeByseMediaCandidate(bad),false,`forma insegura: ${bad}`);
});

test('falha sem fonte nao pausa o host embed no breaker',async()=>{
 // Foreign (allowlist) + edge 503: erro sem fonte nao e falha do host;
 // resolucao boa logo em seguida tem que fechar, sem pausa de 15min.
 chain({sourceUrl:'https://edge.q2f77zys.com/bad.m3u8'});
 await assert.rejects(api.resolveByseStream('noSourceVideo'),/Nenhuma fonte HLS/);
 chain();
 const result=await api.resolveByseStream('noSourceVideo');
 assert.equal(result.m3u8,'https://r66nv9ed.com/master.m3u8');
});
