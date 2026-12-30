const {test}=require('node:test'),assert=require('node:assert/strict'),esbuild=require('esbuild'),Module=require('node:module'),path=require('node:path');
const build=esbuild.buildSync({entryPoints:[path.join(__dirname,'../src/services/playbackStartup.ts')],bundle:true,platform:'node',format:'cjs',write:false,define:{'import.meta.env.VITE_PROXY_URL':'""'}});const m=new Module(__filename,module);m._compile(build.outputFiles[0].text,__filename);const api=m.exports;
const input={id:'84958',type:'tv',season:1,episode:4,keys:['srv_byse','srv_streamtape','srv_mixdrop','srv_watchplay'],preferred:'srv_byse'};
const identity='tv:84958:1:4';
const hint=(listed,warm=true)=>({listed,warm});
function fixture(hints,responses){const calls=[];return {calls,fetch:async(raw,{signal})=>{const url=new URL(raw,'https://test');calls.push(url);if(url.pathname.endsWith('candidates'))return Response.json({identity,servers:hints});const key=url.searchParams.get('servers');const item=responses[key];if(item?.wait)await new Promise((r,j)=>{const t=setTimeout(r,item.wait);signal.addEventListener('abort',()=>{clearTimeout(t);j(Error('aborted'))},{once:true})});return Response.json({identity,servers:{[key]:{state:item?.state||'available',checkedAt:Date.now(),reason:'fixture'}}})}}}

test('content exists on 3 and 4: skip 1 and 2, probe only listed and open fastest',async()=>{
 const f=fixture({srv_byse:{listed:false,warm:false,audioPriority:2},srv_streamtape:{listed:false,warm:true,audioPriority:2},srv_mixdrop:{listed:true,warm:false,audioPriority:0},srv_watchplay:{listed:true,warm:true,audioPriority:0}},{srv_mixdrop:{wait:30},srv_watchplay:{wait:1}});const results=[];
 const plan=await api.preparePlaybackStartup(input,new AbortController().signal,h=>results.push(h),f.fetch);
 assert.equal(plan.selected,'srv_watchplay');assert.deepEqual(new Set(plan.candidates),new Set(['srv_mixdrop','srv_watchplay']));assert.equal(f.calls.length,3);assert.ok(f.calls.slice(1).every(x=>['srv_mixdrop','srv_watchplay'].includes(x.searchParams.get('servers'))));
 await new Promise(r=>setTimeout(r,40));assert.equal(results.at(-1).srv_mixdrop,undefined,'probe tardio é abortado após a seleção e não publica saúde depois');
});
test('cold BYSE never blocks startup: other dubbed hosts first, BYSE kept as fallback; warm BYSE stays #1',async()=>{
 const cold=fixture({srv_byse:hint(true,false),srv_streamtape:hint(true),srv_mixdrop:hint(true)},{});
 const p=await api.preparePlaybackStartup(input,new AbortController().signal,()=>{},cold.fetch);assert.notEqual(p.selected,'srv_byse');assert.notEqual(p.candidates[0],'srv_byse');assert.equal(p.candidates.at(-1),'srv_byse');assert.ok(p.candidates.includes('srv_watchplay'),'reserva não-listada entra nos candidatos');assert.ok(!cold.calls.slice(1).some(x=>x.searchParams.get('servers')==='srv_byse'));assert.ok(cold.calls.slice(1).some(x=>x.searchParams.get('servers')==='srv_watchplay'),'reserva é sondada já na abertura');
 const warm=fixture({srv_byse:hint(true,true),srv_streamtape:hint(true)},{});assert.equal((await api.preparePlaybackStartup(input,new AbortController().signal,()=>{},warm.fetch)).selected,'srv_byse');
});
test('empty stale catalogue remains eligible, failures are not proof of missing content',async()=>{
 const f=fixture({}, {srv_streamtape:{state:'unknown'},srv_mixdrop:{state:'unknown'}});const p=await api.preparePlaybackStartup(input,new AbortController().signal,()=>{},f.fetch);assert.ok(p.candidates.length);assert.ok(f.calls.length<=4,'candidates + até 3 probes (2 primários + slot garantido do recente WatchPlay, item 2)');
});
test('cancelled old episode never publishes health or selects an old source',async()=>{
 const c=new AbortController(),f=fixture({srv_mixdrop:hint(true)}, {srv_mixdrop:{wait:30},srv_byse:{wait:30},srv_streamtape:{wait:30},srv_watchplay:{wait:30}});let published=0;const pending=api.preparePlaybackStartup(input,c.signal,()=>published++,f.fetch);setTimeout(()=>c.abort(),3);await assert.rejects(pending,{name:'AbortError'});assert.equal(published,0);
});
test('wrong episode identity cannot confirm media for this episode',async()=>{
 const f=fixture({srv_mixdrop:hint(true)},{});const fetcher=async(...args)=>{const r=await f.fetch(...args),d=await r.json();d.identity='tv:84958:1:3';return Response.json(d)};let valid=false;await api.preparePlaybackStartup(input,new AbortController().signal,()=>valid=true,fetcher);assert.equal(valid,false);
});


test('fallback tries only the prepared alternatives once, keeping unlisted servers out of this phase',()=>{
 const health={srv_mixdrop:{state:'available'},srv_watchplay:{state:'available'}};const tried=new Set(['srv_watchplay']);assert.equal(api.nextStartupKey(['srv_watchplay','srv_mixdrop'],tried,health),'srv_mixdrop');tried.add('srv_mixdrop');assert.equal(api.nextStartupKey(['srv_watchplay','srv_mixdrop'],tried,health),undefined);
});

test('a ready subtitled copy does not outrank an available dubbed provider',()=>{
 const keys=api.startupOrder(['srv_byse','srv_streamtape'],{srv_byse:{listed:true,warm:true,audioPriority:2},srv_streamtape:{listed:true,warm:true,audioPriority:0}},'srv_byse');assert.deepEqual(keys,['srv_streamtape']);
});

test('definitive probe failures never open an already unavailable provider',async()=>{
 const f=fixture({srv_byse:{listed:false,warm:false,audioPriority:2},srv_streamtape:{listed:true,warm:false,audioPriority:0},srv_mixdrop:{listed:true,warm:false,audioPriority:0}},{srv_streamtape:{state:'unavailable'},srv_mixdrop:{state:'unavailable'},srv_watchplay:{state:'unavailable'}});
 const p=await api.preparePlaybackStartup(input,new AbortController().signal,()=>{},f.fetch);assert.equal(p.selected,undefined);
});

test('five seconds of discovery still leaves a full eight seconds after iframe attachment',()=>{
 const clock=api.createStartupMediaClock();assert.equal(clock.remaining('mixdrop-frame',8000,5000),8000);assert.equal(clock.remaining('mixdrop-frame',8000,6000),7000);assert.equal(clock.remaining('mixdrop-frame',8000,13001),100);assert.equal(clock.remaining('next-frame',8000,14000),8000);
});
test('content-routed MixDrop is never reloaded by a late catalogue file ID',()=>{
 assert.equal(api.shouldReloadMixdropFrame('/api/md-stream?id=674&t=4',false),false);assert.equal(api.shouldReloadMixdropFrame('/api/md-stream?id=674&url=https%3A%2F%2Fmxdrop.top%2Fe%2Fmknjxedxixxo8l3',true),false);assert.equal(api.shouldReloadMixdropFrame(null,false),false);assert.equal(api.shouldReloadMixdropFrame('/api/md-stream?url=legacy',false),true);assert.equal(api.shouldReloadMixdropFrame('/api/md-stream?url=legacy',true),false);
});
test('media budget follows the documented contract per provider/alternative/prepared',()=>{
 // BYSE frio solo (sem alternativa, sem ticket): seleção pode levar 45s.
 assert.equal(api.startupMediaLimit('srv_byse',false,false),45000);
 // StreamTape solo: 8s prazo MSE + 12s nativo/recovery = 20s.
 assert.equal(api.startupMediaLimit('srv_streamtape',false,false),20000);
 // MixDrop solo: seleção entre cópias dos catálogos = 18s.
 assert.equal(api.startupMediaLimit('srv_mixdrop',false,false),18000);
 // StreamTape com alternativa/preparado: 8s MSE + 6s nativo = 14s.
 assert.equal(api.startupMediaLimit('srv_streamtape',true,false),14000);
 assert.equal(api.startupMediaLimit('srv_streamtape',false,true),14000);
 assert.equal(api.startupMediaLimit('srv_streamtape',true,true),14000);
 // BYSE frio com alternativa: 14,5s (resolução PoW/ticket precede o HTML;
 // 12s matava a tentativa que aquecia o cache). Preparado volta a 12s.
 assert.equal(api.startupMediaLimit('srv_byse',true,false),14500);
 assert.equal(api.startupMediaLimit('srv_byse',false,true),12000);
 assert.equal(api.startupMediaLimit('srv_byse',true,true),12000);
 // MixDrop com alternativa/preparado: teto de 12s (fallback rápido).
 assert.equal(api.startupMediaLimit('srv_mixdrop',true,false),12000);
 assert.equal(api.startupMediaLimit('srv_mixdrop',false,true),12000);
 assert.equal(api.startupMediaLimit('srv_mixdrop',true,true),12000);
 // Demais provedores: 12s em qualquer cenário. WatchPlay (reserva):
 // teto de 10s alinhado ao providerTimeout do modal.
 for(const alt of [false,true])for(const prep of [false,true]) {
  assert.equal(api.startupMediaLimit('srv_saimo_mp4',alt,prep),12000);
  assert.equal(api.startupMediaLimit('srv_watchplay',alt,prep),10000);
 }
});

test('MP4-only Saimo hints do not manufacture HLS or legacy duplicate fallback attempts',()=>{
 const hints={srv_saimo:hint(true),srv_saimo_mp4:hint(true)};
 assert.deepEqual(api.startupOrder(['srv_saimo','srv_saimo_hls','srv_saimo_mp4'],hints),['srv_saimo_mp4']);
});

test('a HLS alias that resolved to the same MP4 is not retried as a fresh source',()=>{
 const health={srv_saimo_hls:{state:'available',mediaKind:'mp4'},srv_saimo_mp4:{state:'available',mediaKind:'mp4'}};
 assert.equal(api.nextStartupKey(['srv_saimo_hls','srv_saimo_mp4','srv_streamtape'],new Set(['srv_saimo_hls']),health),'srv_streamtape');
 health.srv_saimo_hls.mediaKind='hls';
 assert.equal(api.nextStartupKey(['srv_saimo_hls','srv_saimo_mp4'],new Set(['srv_saimo_hls']),health),'srv_saimo_mp4');
});

test('cold BYSE (warm=false) skips 10.5s wait when fast dubbed hosts exist, even with saved BYSE preference; warm BYSE stays #1',async()=>{
 const resumeInput={
  id:'84958',
  type:'tv',
  season:1,
  episode:4,
  keys:['srv_byse','srv_saimo_hls','srv_saimo_mp4','srv_mixdrop'],
  preferred:'srv_byse',
  userPreferred:true
 };
 // 1. BYSE frio (warm=false) + alternativas dubladas rápidas listadas -> abre rápido sem travar 10.5s e mantém BYSE no fallback
 const coldWithAlternatives=fixture(
  {srv_byse:hint(true,false),srv_saimo_hls:hint(true,true),srv_saimo_mp4:hint(true,true),srv_mixdrop:hint(true,true)},
  {srv_saimo_hls:{state:'available'},srv_mixdrop:{state:'available'}}
 );
 const coldPlan=await api.preparePlaybackStartup(resumeInput,new AbortController().signal,()=>{},coldWithAlternatives.fetch);
 assert.notEqual(coldPlan.selected,'srv_byse','Cold BYSE must NOT block startup when fast dubbed hosts are listed');
 assert.ok(coldPlan.candidates.includes('srv_byse'),'BYSE remains available in fallback queue');
 assert.equal(coldWithAlternatives.calls[0].searchParams.get('preferred'),'srv_byse');

 // 2. BYSE quente (warm=true, pré-aquecido) -> abre direto no BYSE via Fast-Path (<1s)
 const warmPlan=await api.preparePlaybackStartup(
  resumeInput,
  new AbortController().signal,
  ()=>{},
  fixture({srv_byse:hint(true,true),srv_saimo_hls:hint(true,true),srv_mixdrop:hint(true,true)},{}).fetch
 );
 assert.equal(warmPlan.selected,'srv_byse','Warm BYSE must open immediately as #1');
 assert.equal(warmPlan.candidates[0],'srv_byse');

 // 3. BYSE frio (warm=false) SEM nenhum outro servidor dublado listado -> continua selecionando BYSE
 const coldSolo=await api.preparePlaybackStartup(
  resumeInput,
  new AbortController().signal,
  ()=>{},
  fixture({srv_byse:{listed:true,warm:false,audioPriority:0},srv_saimo_hls:hint(false),srv_saimo_mp4:hint(false),srv_mixdrop:hint(false)},{srv_saimo_hls:{state:'unavailable'},srv_saimo_mp4:{state:'unavailable'}}).fetch
 );
 assert.equal(coldSolo.selected,'srv_byse','Cold BYSE must still be selected when it is the only listed dubbed host');

 // 4. BYSE explicitamente listado APENAS como legendado (audioPriority=2) perde para dublado (audioPriority=0)
 assert.deepEqual(
  api.startupOrder(
   ['srv_byse','srv_saimo_hls'],
   {srv_byse:{listed:true,warm:true,audioPriority:2},srv_saimo_hls:{listed:true,warm:true,audioPriority:0}},
   'srv_byse',
   true
  ),
  // Dublado confirmado vence; preferido explícito legendado segue
  // no fallback (não some, não desce silencioso).
  ['srv_saimo_hls', 'srv_byse']
 );
});

// --- Live-check dos recentes: reserva sondada já na abertura ---------------

test('reserva: startupOrder mantém listados primeiro e reservas na ordem original de keys',()=>{
 // streamtape não-listado com audioPriority 2 sai quando há dublado listado;
 // vidara/lulu (sem hint) entram depois do primário, na ordem de keys.
 assert.deepEqual(
  api.startupOrder(
   ['srv_vidara','srv_mixdrop','srv_lulu','srv_streamtape'],
   {srv_mixdrop:{listed:true,warm:true,audioPriority:0},srv_streamtape:{listed:false,warm:true,audioPriority:2}}
  ),
  ['srv_mixdrop','srv_vidara','srv_lulu']
 );
});

test('reserva sondada em paralelo: listado dublado unavailable + reserva available seleciona a reserva na abertura',async()=>{
 const reserveInput={...input,keys:['srv_mixdrop','srv_streamtape','srv_vidara','srv_vip','srv_anidigital']};
 const f=fixture(
  {srv_mixdrop:{listed:true,warm:false,audioPriority:0},srv_streamtape:{listed:true,warm:false,audioPriority:0}},
  {srv_mixdrop:{state:'unavailable'},srv_streamtape:{state:'unavailable'},srv_vidara:{state:'available'},srv_vip:{state:'available'}}
 );
 const p=await api.preparePlaybackStartup(reserveInput,new AbortController().signal,()=>{},f.fetch);
 const probed=f.calls.slice(1).map(x=>x.searchParams.get('servers'));
 assert.deepEqual(probed,['srv_mixdrop','srv_streamtape','srv_vidara','srv_vip'],'2 primários + 2 reservas em paralelo; a 3ª reserva não é sondada');
 assert.equal(p.selected,'srv_vidara','reserva available assume sem esperar watchdog');
 assert.ok(!p.candidates.includes('srv_anidigital'),'reserva NÃO sondada não entra nos candidates/cascata (só via expansão sondada)');
});

test('listado dublado unknown vence reserva available (PT-BR primeiro)',async()=>{
 const reserveInput={...input,keys:['srv_mixdrop','srv_vidara']};
 const f=fixture(
  {srv_mixdrop:{listed:true,warm:false,audioPriority:0}},
  {srv_mixdrop:{wait:30,state:'available'},srv_vidara:{state:'available'}}
 );
 const p=await api.preparePlaybackStartup(reserveInput,new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_mixdrop','dublado ainda não confirmado não perde pra reserva available');
 assert.deepEqual(p.candidates,['srv_mixdrop','srv_vidara']);
});

test('sem reserva: WatchPlay listado é reserva sem slot garantido de probe (rebaixado 15/12/2026)',async()=>{
 const allListed={...input,keys:['srv_mixdrop','srv_streamtape','srv_watchplay']};
 const f=fixture(
  {srv_mixdrop:hint(true),srv_streamtape:hint(true),srv_watchplay:hint(true)},
  {srv_mixdrop:{state:'available'},srv_streamtape:{state:'available'},srv_watchplay:{state:'available'}}
 );
 const p=await api.preparePlaybackStartup(allListed,new AbortController().signal,()=>{},f.fetch);
 assert.equal(f.calls.length,3,'1 candidates + 2 probes primários; Watch reserva não ganha slot garantido');
 assert.deepEqual(f.calls.slice(1).map(x=>x.searchParams.get('servers')),['srv_mixdrop','srv_streamtape']);
 assert.equal(p.selected,'srv_mixdrop');
 assert.equal(p.candidates.at(-1),'srv_watchplay','Watch continua elegível (listado), por último na cascata');
});

test('família Saimo conta como 1 slot de probe: HLS+MP4 não expulsam os recentes',async()=>{
 const saimoInput={...input,keys:['srv_saimo_hls','srv_saimo_mp4','srv_vidara','srv_vip','srv_mixdrop']};
 const listedDub={listed:true,warm:true,audioPriority:0};
 const f=fixture(
  {srv_saimo_hls:listedDub,srv_saimo_mp4:listedDub,srv_vidara:listedDub,srv_vip:listedDub,srv_mixdrop:listedDub},
  {srv_saimo_hls:{state:'available'},srv_vidara:{state:'available'},srv_vip:{state:'available'}}
 );
 const p=await api.preparePlaybackStartup(saimoInput,new AbortController().signal,()=>{},f.fetch);
 const probed=f.calls.slice(1).map(x=>x.searchParams.get('servers'));
 assert.deepEqual(probed,['srv_saimo_hls','srv_vidara','srv_vip'],'só 1 variante Saimo sondada; recentes ganham os slots');
 assert.ok(p.candidates.includes('srv_saimo_mp4'),'MP4 continua nos candidates pro fallback');
 assert.equal(p.selected,'srv_saimo_hls');
 // Pura: preferência MP4 primeiro sonda MP4, não HLS.
 assert.deepEqual(
  api.startupProbeKeys(['srv_saimo_mp4','srv_saimo_hls','srv_vidara'],[],{}),
  ['srv_saimo_mp4','srv_vidara']
 );
});

test('userPreferred continua primário e selecionado mesmo sem hint de catálogo',async()=>{
 const userInput={...input,keys:['srv_mixdrop','srv_vidara'],preferred:'srv_vidara',userPreferred:true};
 assert.deepEqual(
  api.startupOrder(userInput.keys,{srv_mixdrop:{listed:true,warm:true,audioPriority:0}},'srv_vidara',true),
  ['srv_vidara','srv_mixdrop']
 );
 const f=fixture(
  {srv_mixdrop:{listed:true,warm:true,audioPriority:1}},
  {srv_mixdrop:{state:'available'},srv_vidara:{state:'available'}}
 );
 const p=await api.preparePlaybackStartup(userInput,new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_vidara');
 assert.equal(f.calls[0].searchParams.get('preferred'),'srv_vidara');
});

test('BYSE frio continua fora do probe mesmo com reserva sondável',async()=>{
 const coldInput={...input,keys:['srv_byse','srv_mixdrop','srv_vidara']};
 const f=fixture(
  {srv_byse:{listed:true,warm:false,audioPriority:0},srv_mixdrop:{listed:true,warm:false,audioPriority:0}},
  {srv_mixdrop:{state:'available'},srv_vidara:{state:'available'}}
 );
 const p=await api.preparePlaybackStartup(coldInput,new AbortController().signal,()=>{},f.fetch);
 const probed=f.calls.slice(1).map(x=>x.searchParams.get('servers'));
 assert.deepEqual(probed,['srv_mixdrop','srv_vidara'],'BYSE frio não entra no probe; reserva entra');
 assert.equal(p.selected,'srv_mixdrop');
 assert.ok(p.candidates.includes('srv_byse'),'BYSE frio segue no fallback');
});

test('sem metadados: alternativa verificada encurta a cascata (6s/8s), sem ela mantém 10,5s',()=>{
 const cand=['srv_saimo_mp4','srv_byse','srv_vidara'];
 const health={srv_vidara:{state:'available'}};
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),health),6000,'atual não verificado + alternativa verificada');
 assert.equal(api.startupNoMetadataLimit('srv_vidara',cand,new Set(),{srv_vidara:{state:'available'},srv_byse:{state:'available'}}),8000,'atual verificado + alternativa verificada');
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),{}),7500,'cascata cega com 2+ alternativas encurta');
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',['srv_saimo_mp4','srv_vidara'],new Set(),{}),10500,'última alternativa mantém histórico');
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(['srv_vidara']),health),10500,'alternativa já tentada não conta');
 // BYSE frio (caso Near 2026-12-14): sem alternativa verificada ganha o
 // orçamento frio inteiro; com alternativa verificada o corte rápido vence.
 assert.equal(api.startupNoMetadataLimit('srv_byse',cand,new Set(),{},{coldByse:true}),14500,'BYSE frio cascata cega não morre em 7,5s');
 assert.equal(api.startupNoMetadataLimit('srv_byse',['srv_byse','srv_vidara'],new Set(),{},{coldByse:true}),14500,'BYSE frio última alternativa não morre em 10,5s');
 assert.equal(api.startupNoMetadataLimit('srv_byse',cand,new Set(),health,{coldByse:true}),6000,'alternativa verificada corta BYSE frio em 6s');
 assert.equal(api.startupNoMetadataLimit('srv_byse',cand,new Set(),{}),7500,'BYSE quente mantém cascata rápida');
 // T7E25: atual é a ÚNICA verificada, alternativas unknown — não
 // abandona a fonte provada em 7,5s por reserva sem prova.
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),{srv_saimo_mp4:{state:'available'},srv_byse:{state:'unknown'},srv_vidara:{state:'unknown'}}),10500,'única verificada mantém 10,5s');
 // T7E26 no celular: probe não confirmou a tempo (unknown), mas o
 // catálogo lista só o Saimo — listado é prova, não cascata cega.
 const soleHints={srv_saimo_mp4:{listed:true,warm:true,audioPriority:0}};
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),{srv_saimo_mp4:{state:'unknown'}},{hints:soleHints}),15000,'única listada ganha 15s sem metadados');
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),{},{hints:{...soleHints,srv_vidara:{listed:true,warm:true}}}),8000,'atual warm com outra listada perde a vez em 8s');
 assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),{},{hints:{srv_saimo_mp4:{listed:true,warm:false,audioPriority:0},srv_vidara:{listed:true,warm:true}}}),10500,'listada fria com outra listada mantém 10,5s');
 assert.equal(api.startupMediaLimit('srv_saimo_mp4',true,true,true),28000,'Saimo único provado: teto de mídia 28s cobre 2 seleções (Carbon)');
 assert.equal(api.startupMediaLimit('srv_saimo_mp4',true,true,false),12000,'com alternativa real mantém 12s');
 // Log Harry Potter 2026-12-25: retomada provada única (StreamTape,
 // resume t=1845) cortava sem-metadados em 10,5s apesar do teto de
 // mídia de 20s — soleProven acompanha o teto, sem alternativa provada.
 assert.equal(api.startupNoMetadataLimit('srv_streamtape',['srv_streamtape','srv_saimo','srv_watchplay'],new Set(['srv_mixdrop','srv_vip','srv_byse']),{srv_streamtape:{state:'available'}},{soleProven:true,hints:{srv_streamtape:{listed:true,warm:true}}}),20000,'única provada: sem-metadados acompanha teto de 20s');
 assert.equal(api.startupNoMetadataLimit('srv_mixdrop',cand,new Set(),{},{soleProven:true}),18000,'MixDrop solo mantém 18s');
 assert.equal(api.startupNoMetadataLimit('srv_byse',cand,new Set(),{},{soleProven:true,coldByse:true}),14500,'BYSE frio solo mantém orçamento frio');
 assert.equal(api.startupNoMetadataLimit('srv_byse',cand,new Set(),{},{soleProven:true,coldByse:false}),20000,'BYSE quente solo acompanha teto de 20s');
 assert.equal(api.startupNoMetadataLimit('srv_streamtape',cand,new Set(),{srv_streamtape:{state:'available'},srv_vidara:{state:'available'}},{soleProven:true}),8000,'alternativa verificada ainda corta em 8s');
 // VIP Player faz scrape + manifesto HLS ao vivo: sem alternativa verificada ganha 12s (não morre em 7,5s).
 assert.equal(api.startupNoMetadataLimit('srv_vip',['srv_vip','srv_vidara','srv_lulu'],new Set(),{}),12000,'VIP sem alternativa verificada ganha 12s');
 assert.equal(api.startupNoMetadataLimit('srv_vip',['srv_vip','srv_vidara','srv_lulu'],new Set(),health),6000,'VIP com alternativa verificada segue cortando em 6s');
});

test('causa comum: 4+ falhas pulam cauda inconclusiva pra retomada provada',()=>{
 // Log Harry Potter 2026-12-25: StreamTape/MixDrop/VIP sem metadados
 // + BYSE 502, depois Vidara/Lulu/Saimo/Watch (~60s) todos falhando.
 const cand=['srv_streamtape','srv_mixdrop','srv_vip','srv_byse','srv_vidara','srv_lulu','srv_saimo','srv_watchplay'];
 const attempted=new Set(['srv_streamtape','srv_mixdrop','srv_vip','srv_byse']);
 const health={srv_streamtape:{state:'available'}};
 const hints={srv_streamtape:{listed:true,warm:true}};
 assert.equal(api.shouldSkipInconclusiveTailToProvenRetry(cand,attempted,health,'srv_streamtape',hints),true,'4 falhas + cauda sem prova: retoma provada já');
 assert.equal(api.shouldSkipInconclusiveTailToProvenRetry(cand,new Set(['srv_streamtape','srv_mixdrop','srv_vip']),health,'srv_streamtape',hints),false,'3 falhas ainda tentam a cauda');
 assert.equal(api.shouldSkipInconclusiveTailToProvenRetry(cand,attempted,{...health,srv_vidara:{state:'available',checkedAt:Date.now()}},'srv_streamtape',hints),false,'alternativa available não tentada não é pulada');
 assert.equal(api.shouldSkipInconclusiveTailToProvenRetry(cand,attempted,health,'srv_streamtape',{...hints,srv_lulu:{listed:true,warm:true}}),false,'listada quente não tentada não é pulada');
 assert.equal(api.shouldSkipInconclusiveTailToProvenRetry(cand,attempted,health,undefined,hints),false,'sem provada, sem atalho');
});

test('fonte provada tentada ganha uma retomada antes do erro final',()=>{
 const cand=['srv_saimo_mp4','srv_anidigital','srv_mixdrop'];
 const health={srv_saimo_mp4:{state:'available',checkedAt:Date.now()-3600000},srv_anidigital:{state:'unknown'},srv_mixdrop:{state:'unknown'}};
 const attempted=new Set(cand);
 assert.equal(api.provenSourceRetryKey(cand,attempted,health,new Set()),'srv_saimo_mp4','available da abertura, mesmo expirado, retoma uma vez');
 assert.equal(api.provenSourceRetryKey(cand,attempted,health,new Set(['srv_saimo_mp4'])),undefined,'retomada gasta não repete');
 assert.equal(api.provenSourceRetryKey(cand,new Set(['srv_anidigital']),health,new Set()),undefined,'provada não tentada não é retomada');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{srv_saimo_mp4:{state:'unknown'}},new Set()),undefined,'sem prova, sem retomada');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{srv_saimo_mp4:{state:'unknown'}},new Set(),{srv_saimo_mp4:{listed:true,warm:true}}),'srv_saimo_mp4','listado quente retoma mesmo com probe unknown');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{srv_saimo_mp4:{state:'unknown'}},new Set(),{srv_saimo_mp4:{listed:true}}),'srv_saimo_mp4','única família listada retoma mesmo fria (Hora de Aventura T7E25)');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{srv_saimo_mp4:{state:'unknown'}},new Set(),{srv_saimo_mp4:{listed:true,warm:false}}),'srv_saimo_mp4','listado frio de família única retoma uma vez');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{srv_saimo_mp4:{state:'unknown'}},new Set(),{srv_saimo_mp4:{listed:true,warm:false},srv_mixdrop:{listed:true,warm:false}}),undefined,'outra família listada: frio não retoma por catálogo');
});

test('retomada provada é UMA total: 4 listados falhando não viram 2ª cascata',()=>{
 // Log 2026-12-18: byse/saimo/mixdrop sem metadados, streamtape 502 e
 // depois byse/saimo de novo — cada listado ganhava a própria retomada.
 const cand=['srv_byse','srv_saimo_mp4','srv_mixdrop','srv_streamtape'];
 const hints=Object.fromEntries(cand.map(k=>[k,{listed:true,warm:true,audioPriority:0}]));
 const attempted=new Set(cand);
 assert.equal(api.provenSourceRetryKey(cand,attempted,{},new Set(),hints),'srv_byse','melhor da ordem ganha a única retomada');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{},new Set(['srv_byse']),hints),undefined,'retomada gasta não passa pro próximo listado');
 // Exhausted definitivo e unavailable confirmado ficam fora; a única
 // retomada vai pra próxima fonte provada elegível.
 assert.equal(api.provenSourceRetryKey(cand,attempted,{},new Set(),hints,new Set(['srv_byse'])),'srv_saimo_mp4','exhausted definitivo não rouba a retomada');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{srv_byse:{state:'unavailable'}},new Set(),hints),'srv_saimo_mp4','unavailable confirmado não retoma');
 assert.equal(api.provenSourceRetryKey(cand,attempted,{},new Set(),hints,new Set(cand)),undefined,'todos exhausted definitivos: erro final sem revisita');
 // Retomada explícita de fonte provada (caso Harry Potter S1E2: 4 falharam e
 // retomou srv_lulu com srv_byse ainda listado) ganha 20s em vez de cortar em 8s.
 assert.equal(
   api.startupNoMetadataLimit('srv_lulu', ['srv_lulu', 'srv_vidara', 'srv_byse'], new Set(['srv_vidara']), { srv_lulu: { state: 'available' }, srv_byse: { state: 'available' } }, { hints: { srv_lulu: { listed: true, warm: true }, srv_byse: { listed: true } }, provenRetry: true }),
   20000,
   'retomada provada ganha 20s mesmo com outro candidato listado/available na fila'
 );
});

test('StreamTape/MixDrop frios: prazo cobre a seleção server-side de 18s',()=>{
 const cand=['srv_byse','srv_saimo_mp4','srv_mixdrop','srv_streamtape'];
 const hints=Object.fromEntries(cand.map(k=>[k,{listed:true,warm:false,audioPriority:0}]));
 // Último listado restante (byse/saimo/mixdrop já tentados): era 15s
 // sem metadados contra seleção de 18s — matava antes do 502/HTML.
 const attempted=new Set(['srv_byse','srv_saimo_mp4','srv_mixdrop']);
 assert.equal(api.startupNoMetadataLimit('srv_streamtape',cand,attempted,{},{hints}),15000,'sem coldSelect mantém o histórico');
 assert.equal(api.startupNoMetadataLimit('srv_streamtape',cand,attempted,{},{hints,coldSelect:true}),19000,'frio cobre seleção 18s + metadados');
 assert.equal(api.startupNoMetadataLimit('srv_mixdrop',cand,new Set(['srv_byse']),{},{hints,coldSelect:true}),19000,'MixDrop frio idem (mesmo teto de seleção)');
 // Alternativa VERIFICADA continua cortando rápido, frio ou não.
 const verified={srv_byse:{state:'available'}};
 assert.equal(api.startupNoMetadataLimit('srv_streamtape',cand,new Set(),verified,{hints,coldSelect:true}),6000,'alternativa verificada corta o frio em 6s');
 // Hint warm não é seleção fria: mesmo com coldSelect passado, atual
 // warm com outra listada corta em 8s; única listada warm mantém 15s.
 const warmHints=Object.fromEntries(cand.map(k=>[k,{listed:true,warm:true,audioPriority:0}]));
 assert.equal(api.startupNoMetadataLimit('srv_streamtape',cand,new Set(),{},{hints:warmHints,coldSelect:true}),8000,'warm com outra listada: 8s, não 19s');
 assert.equal(api.startupNoMetadataLimit('srv_mixdrop',cand,new Set(['srv_byse','srv_saimo_mp4','srv_streamtape']),{},{hints:warmHints,coldSelect:true}),15000,'única listada warm restante: 15s, não 19s');
 // Teto de mídia acompanha: sem ele o timer principal matava em 14/12s.
 assert.equal(api.startupMediaLimit('srv_streamtape',true,false,false,true),21000);
 assert.equal(api.startupMediaLimit('srv_mixdrop',true,false,false,true),21000);
 assert.equal(api.startupMediaLimit('srv_streamtape',true,false,true,true),21000,'única listada fria também');
 assert.equal(api.startupMediaLimit('srv_streamtape',true,true,false,true),14000,'preparado (ticket) volta ao teto rápido');
 assert.equal(api.startupMediaLimit('srv_saimo_mp4',true,false,false,true),12000,'coldSelect não vaza pra outros provedores');
 assert.equal(api.COLD_POOL_SELECT_BUDGET_MS,18000,'contrato com o teto das rotas streamtape/md-stream');
});

// --- Seletor × cascata: mesma evidência (caso Near: 3 no seletor, VIP no fallback) ---

test('caso Near: seletor com 3 confirmados não ganha Watch/VIP cegos na cascata',async()=>{
 const keys=['srv_byse','srv_saimo_hls','srv_saimo_mp4','srv_mixdrop','srv_watchplay','srv_vip','srv_vidara','srv_lulu'];
 const dub={listed:true,warm:true,audioPriority:0};
 const hints={srv_byse:{listed:true,warm:false,audioPriority:0},srv_saimo_hls:dub,srv_saimo_mp4:dub,srv_mixdrop:dub};
 const f=fixture(hints,{
  srv_saimo_hls:{wait:1,state:'available'},
  srv_mixdrop:{wait:30,state:'available'},
  srv_watchplay:{wait:30,state:'available'},
  srv_vip:{wait:30,state:'available'},
  srv_vidara:{wait:30,state:'available'},
  srv_lulu:{wait:30,state:'available'},
 });
 const p=await api.preparePlaybackStartup({...input,keys},new AbortController().signal,()=>{},f.fetch);
 // Reserva (VIP/Vidara; Watch por último, sem slot) foi sondada, mas o probe foi abortado quando o Saimo
 // venceu a corrida: sem prova, fora dos candidates — igual ao seletor.
 assert.deepEqual(new Set(p.candidates),new Set(['srv_byse','srv_saimo_hls','srv_saimo_mp4','srv_mixdrop']));
 assert.ok(!p.candidates.includes('srv_watchplay')&&!p.candidates.includes('srv_vip'));
 // Esgotados os confirmados, a cascata NÃO inventa o próximo:
 const attempted=new Set(p.candidates);
 assert.equal(api.nextStartupKey(keys,attempted,{srv_saimo_hls:{state:'available'}},hints),undefined,'reserva não-sondada não entra cega');
 // Expansão sondada: aí sim, com prova, VIP entra (e Watch unavailable não).
 const expansion=fixture({},{srv_watchplay:{state:'unavailable'},srv_vip:{state:'available'},srv_vidara:{state:'available'}});
 const recovered=await api.preparePlaybackStartup({...input,keys:['srv_watchplay','srv_vip','srv_vidara']},new AbortController().signal,()=>{},expansion.fetch);
 assert.equal(recovered.selected,'srv_vip');
 assert.ok(recovered.candidates.includes('srv_vip')&&!recovered.candidates.includes('srv_watchplay'));
});

test('nextStartupKey: inconclusivo entra, ausente nunca, sem evidência mantém histórico',()=>{
 const hints={srv_mixdrop:{listed:true,warm:true,audioPriority:0}};
 const attempted=new Set(['srv_mixdrop']);
 // Probe busy/timeout (unknown) sem catálogo negando: tentativa honesta.
 assert.equal(api.nextStartupKey(['srv_mixdrop','srv_vip'],attempted,{srv_vip:{state:'unknown'}},hints),'srv_vip');
 // Ausência confirmada nunca entra, nem com pool vazio.
 assert.equal(api.nextStartupKey(['srv_mixdrop','srv_vip'],attempted,{srv_vip:{state:'unavailable'}},hints),undefined);
 assert.equal(api.nextStartupKey(['srv_mixdrop','srv_vip'],attempted,{srv_vip:{state:'unknown'}},{...hints,srv_vip:{listed:false,warm:false}}),undefined,'listed=false não é anulado por probe inconclusivo');
 // Probe available vence listed=false (mídia provada agora).
 assert.equal(api.nextStartupKey(['srv_mixdrop','srv_vip'],attempted,{srv_vip:{state:'available'}},{...hints,srv_vip:{listed:false,warm:false}}),'srv_vip');
 // Sem evidência nenhuma: histórico (igual ao seletor sem evidência).
 assert.equal(api.nextStartupKey(['srv_vip','srv_watchplay'],new Set(),{},{}),'srv_vip');
 // Evidência compartilhada seletor/cascata.
 assert.equal(api.serverContentEvidence('srv_vip',hints,{}),'unprobed');
 assert.equal(api.serverContentEvidence('srv_vip',hints,{srv_vip:{state:'unknown'}}),'inconclusive');
 assert.equal(api.serverContentEvidence('srv_mixdrop',hints,{}),'confirmed');
});

test('Bug #13: troca manual zera o plano, mas hints verificados mantêm listado não sondado na cascata',()=>{
 const fs=require('node:fs');
 // Cenário: abertura sondou só MixDrop (available); Byse/Saimo MP4
 // listados no catálogo, fora do orçamento de probe; VIP sem hint.
 const stored={identity,hints:{srv_mixdrop:{listed:true,warm:true,audioPriority:0},srv_byse:{listed:true,warm:false,audioPriority:0},srv_saimo_mp4:{listed:true,warm:true,audioPriority:0}}};
 const health={srv_mixdrop:{state:'available'}};
 const keys=['srv_mixdrop','srv_byse','srv_saimo_mp4','srv_vip'];
 const attempted=new Set(['srv_mixdrop']); // escolhido manualmente, falhou
 // Antes: hints {} + health com 1 sondado => evidência existe e os
 // listados não sondados caíam como 'unprobed' (pool vazio).
 assert.equal(api.nextStartupKey(keys,attempted,health,{}),undefined);
 // Agora: hints verificados (plano zerado) => listado entra confirmado.
 const verified=api.resolveVerifiedHints(null,stored,identity);
 assert.ok(['srv_byse','srv_saimo_mp4'].includes(api.nextStartupKey(keys,attempted,health,verified)));
 // Anti-fantasma intacta: VIP sem hint continua fora sem sondagem.
 assert.deepEqual(api.fallbackEligibleServerKeys(keys,verified,health).sort(),['srv_byse','srv_mixdrop','srv_saimo_mp4'],'Byse listado frio segue na cascata; quem barra é o seletor');
 // Identity de outro episódio não vaza evidência.
 assert.deepEqual(api.resolveVerifiedHints(null,stored,'tv:84958:1:5'),{});
 assert.deepEqual(api.resolveVerifiedHints({identity:'tv:84958:1:3',hints:stored.hints},null,identity),{});
 // Guardado (merge com expansão) vence o plano parcial.
 const merged=api.resolveVerifiedHints({identity,hints:{srv_vip:{listed:false,warm:false}}},{identity,hints:{srv_vip:{listed:true,warm:true}}},identity);
 assert.equal(merged.srv_vip.listed,true);
 // Fiação do modal: troca manual reseta a expansão e o fallback usa
 // os hints verificados, nunca hints vazios com plano zerado.
 const modal=fs.readFileSync(require('node:path').join(__dirname,'../src/components/VideoPlayerModal.tsx'),'utf8');
 assert.match(modal,/if\(!automatic\)\{\s*startupPlanRef\.current=null;[\s\S]{0,400}?startupExpandedRef\.current=false;/);
 assert.ok(!modal.includes('startupPlanRef.current?.hints ?? {}'),'fallback não julga mais só pelo health');
 assert.match(modal,/resolveVerifiedHints<CatalogueHint>\(startupPlanRef\.current, startupHintsRef\.current, healthIdentityRef\.current\)/);
});

// --- Caso Near 2026-12-15: Hora de Aventura T7E25 só existe no Saimo ---
test('T7E25: preferido inconclusivo (Watch unknown) não vence fonte provada (Saimo available)',async()=>{
 const keys=['srv_byse','srv_saimo_hls','srv_saimo_mp4','srv_mixdrop','srv_vip','srv_streamtape','srv_vidara','srv_lulu','srv_watchplay'];
 const hints={
  srv_byse:{listed:false,warm:false,audioPriority:2},
  srv_streamtape:{listed:false,warm:false,audioPriority:2},
  srv_mixdrop:{listed:false,warm:false,audioPriority:2},
  srv_saimo:{listed:true,warm:true,audioPriority:0},
  srv_saimo_mp4:{listed:true,warm:true,audioPriority:0},
 };
 const f=fixture(hints,{
  srv_saimo_mp4:{state:'available'},
  srv_watchplay:{state:'unknown'},
  srv_vip:{state:'unavailable'},
  srv_vidara:{state:'unavailable'},
 });
 const p=await api.preparePlaybackStartup(
  {...input,keys,preferred:'srv_watchplay',userPreferred:true},
  new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_saimo_mp4','fonte provada abre direto, sem queimar 12s no Watch inconclusivo');
 assert.equal(p.candidates[0],'srv_saimo_mp4');
});

test('T7E25: preferido com ausência confirmada (listed=false) não vira primário nem é sondado',async()=>{
 const keys=['srv_byse','srv_saimo_mp4','srv_mixdrop','srv_vip','srv_vidara','srv_watchplay'];
 const hints={
  srv_byse:{listed:false,warm:false,audioPriority:2},
  srv_mixdrop:{listed:false,warm:false,audioPriority:2},
  srv_saimo_mp4:{listed:true,warm:true,audioPriority:0},
 };
 assert.deepEqual(
  api.startupOrder(keys,hints,'srv_mixdrop',true)[0],'srv_saimo_mp4',
  'servidor atual da troca de episódio não ressuscita episódio que ele não tem');
 const f=fixture(hints,{
  srv_saimo_mp4:{state:'available'},
  srv_vip:{state:'unavailable'},
  srv_vidara:{state:'unavailable'},
 });
 const p=await api.preparePlaybackStartup(
  {...input,keys,preferred:'srv_mixdrop',userPreferred:true},
  new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_saimo_mp4');
 assert.ok(!f.calls.slice(1).some(x=>x.searchParams.get('servers')==='srv_mixdrop'),'ausente confirmado fora do probe');
 assert.ok(!p.candidates.includes('srv_mixdrop')&&!p.candidates.includes('srv_byse'));
});

test('preferido inconclusivo sem alternativa provada continua selecionado (manual respeitado)',async()=>{
 const f=fixture(
  {srv_mixdrop:{listed:true,warm:true,audioPriority:0}},
  {srv_mixdrop:{state:'unknown'},srv_vidara:{state:'unknown'}});
 const p=await api.preparePlaybackStartup(
  {...input,keys:['srv_mixdrop','srv_vidara'],preferred:'srv_vidara',userPreferred:true},
  new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_vidara','sem prova de nenhum lado, a preferência manda');
});

test('legendado listado é último recurso: só seleciona com dublado indisponível confirmado',async()=>{
 // Decisão do dono 2026-12-16: dublado morto pode cair pra legendado;
 // dublado inconclusivo/vivo nunca desce.
 const legInput={...input,keys:['srv_mixdrop','srv_lulu']};
 const hints={srv_mixdrop:{listed:true,warm:false,audioPriority:0},srv_lulu:{listed:true,warm:true,audioPriority:2}};
 const dubDead=fixture(hints,{srv_mixdrop:{state:'unavailable'},srv_lulu:{state:'available'}});
 const pDead=await api.preparePlaybackStartup(legInput,new AbortController().signal,()=>{},dubDead.fetch);
 assert.equal(pDead.selected,'srv_lulu');
 // Dublado confirmado indisponível sai da cascata (mesma evidência do
 // seletor: morto confirmado não é re-tentado); quem fica é o legendado.
 assert.deepEqual(pDead.candidates,['srv_lulu']);
 const dubUnknown=fixture(hints,{srv_mixdrop:{state:'unknown'},srv_lulu:{state:'available'}});
 const pUnknown=await api.preparePlaybackStartup(legInput,new AbortController().signal,()=>{},dubUnknown.fetch);
 assert.equal(pUnknown.selected,'srv_mixdrop','dublado inconclusivo não desce pra legendado');
 assert.deepEqual(pUnknown.candidates,['srv_mixdrop','srv_lulu'],'dublado inconclusivo na frente, legendado no fim da cascata');
});

// --- Item 1: fast-path quente (candidates[0] listado+warm+dublado) ---
test('fast-path quente: mixdrop/streamtape/vidara/vip abrem sem probe',async()=>{
 for(const key of ['srv_mixdrop','srv_streamtape','srv_vidara','srv_vip']){
  const f=fixture({
   [key]:{listed:true,warm:true,audioPriority:0},
   srv_saimo_mp4:{listed:true,warm:true,audioPriority:0},
  },{});
  const p=await api.preparePlaybackStartup(
   {...input,keys:[key,'srv_saimo_mp4','srv_watchplay']},
   new AbortController().signal,()=>{},f.fetch);
  assert.equal(p.selected,key,`${key} quente dublado abre direto`);
  assert.equal(f.calls.length,1,`${key}: só candidates, nenhum probe`);
  assert.deepEqual(p.candidates,[key,'srv_saimo_mp4'],'listado segue no fallback; reserva sem prova fora');
 }
 // Lulu removido: mesmo listado+warm+dublado não abre nem é sondado.
 const f=fixture({srv_lulu:{listed:true,warm:true,audioPriority:0},srv_saimo_mp4:{listed:true,warm:true,audioPriority:0}},{srv_saimo_mp4:{state:'available'}});
 const p=await api.preparePlaybackStartup({...input,keys:['srv_lulu','srv_saimo_mp4']},new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_saimo_mp4','Lulu removido não seleciona');
 assert.ok(!f.calls.some(x=>x.searchParams.get('servers')==='srv_lulu'),'Lulu removido não é sondado');
});

test('fast-path quente exige listed+warm+audio0 e exclui saimo/anidigital/watch',async()=>{
 const dub={listed:true,warm:true,audioPriority:0};
 const cases=[
  ['srv_mixdrop',{listed:true,warm:false,audioPriority:0},'frio sonda'],
  ['srv_mixdrop',{listed:true,warm:true,audioPriority:1},'áudio desconhecido sonda'],
  ['srv_mixdrop',{listed:true,warm:true,audioPriority:2},'legendado sonda'],
  ['srv_mixdrop',{warm:true,audioPriority:0},'sem listed sonda'],
  ['srv_saimo_mp4',dub,'Saimo fora do fast-path novo'],
  ['srv_anidigital',dub,'AniDigital fora do fast-path novo'],
  ['srv_watchplay',dub,'Watch (reserva) fora do fast-path novo'],
 ];
 for(const [key,hintValue,label] of cases){
  const f=fixture({[key]:hintValue},{[key]:{state:'available'}});
  const p=await api.preparePlaybackStartup(
   {...input,keys:[key]},new AbortController().signal,()=>{},f.fetch);
  assert.ok(f.calls.length>1,`${label}: probe acontece`);
  assert.equal(p.selected,key);
 }
});

test('fast-path quente: explícito por outro bloqueia, mesmo alvo e continuidade não',async()=>{
 const hints={
  srv_mixdrop:{listed:true,warm:true,audioPriority:0},
  srv_lulu:{listed:true,warm:true,audioPriority:2},
 };
 // Manual legendado explícito: probe decide, fast-path não atropela.
 const manual=fixture(hints,{srv_mixdrop:{state:'unknown'},srv_lulu:{state:'available'}});
 const pManual=await api.preparePlaybackStartup(
  {...input,keys:['srv_mixdrop','srv_lulu'],preferred:'srv_lulu',userPreferred:true},
  new AbortController().signal,()=>{},manual.fetch);
 assert.ok(manual.calls.length>1,'explícito por outro servidor bloqueia o fast-path');
 assert.equal(pManual.selected,'srv_lulu','manual legendado provado é respeitado');
 // Explícito pelo próprio quente: abre direto.
 const same=fixture(hints,{});
 const pSame=await api.preparePlaybackStartup(
  {...input,keys:['srv_mixdrop','srv_lulu'],preferred:'srv_mixdrop',userPreferred:true},
  new AbortController().signal,()=>{},same.fetch);
 assert.equal(same.calls.length,1);
 assert.equal(pSame.selected,'srv_mixdrop');
 // Continuidade legendada é fraca: dublado quente vence sem probe.
 const continuity=fixture(hints,{});
 const pContinuity=await api.preparePlaybackStartup(
  {...input,keys:['srv_mixdrop','srv_lulu'],preferred:'srv_lulu',userPreferred:true,preferenceStrength:'continuity'},
  new AbortController().signal,()=>{},continuity.fetch);
 assert.equal(continuity.calls.length,1,'continuidade não bloqueia dublado quente');
 assert.equal(pContinuity.selected,'srv_mixdrop');
 // Continuidade dublada no mesmo áudio segue na frente (ordem) e sonda.
 const sameAudio=fixture({
  srv_saimo_mp4:{listed:true,warm:true,audioPriority:0},
  srv_mixdrop:{listed:true,warm:true,audioPriority:0},
 },{srv_saimo_mp4:{state:'available'}});
 const pSameAudio=await api.preparePlaybackStartup(
  {...input,keys:['srv_saimo_mp4','srv_mixdrop'],preferred:'srv_saimo_mp4',userPreferred:true,preferenceStrength:'continuity'},
  new AbortController().signal,()=>{},sameAudio.fetch);
 assert.ok(sameAudio.calls.length>1,'continuidade dublada não é atropelada pelo fast-path');
 assert.equal(pSameAudio.selected,'srv_saimo_mp4');
});

test('watchdog: coldSelect do modal respeita hint warm',()=>{
 const fs=require('node:fs');
 const modal=fs.readFileSync(require('node:path').join(__dirname,'../src/components/VideoPlayerModal.tsx'),'utf8');
 assert.match(modal,/const coldSelect=[\s\S]{0,320}?plan\?\.hints\?\.\[selectedServerKey\]\?\.warm!==true/);
});

test('nextStartupKey: unavailable/dedupe Saimo não escondem possível dublado',()=>{
 const hints={
  srv_mixdrop:{listed:true,warm:true,audioPriority:0},
  srv_streamtape:{listed:true,warm:true,audioPriority:0},
  srv_saimo_hls:{listed:true,warm:true,audioPriority:0},
  srv_saimo_mp4:{listed:true,warm:true,audioPriority:0},
  srv_lulu:{listed:true,warm:true,audioPriority:2},
 };
 const keys=['srv_mixdrop','srv_streamtape','srv_lulu','srv_vip'];
 // Dublado confirmado mas unavailable não é dublado vivo: possível
 // dublado inconclusivo tenta antes do legendado confirmado.
 assert.equal(api.nextStartupKey(keys,new Set(['srv_mixdrop']),{
  srv_streamtape:{state:'unavailable'},srv_lulu:{state:'available'},srv_vip:{state:'unknown'},
 },hints),'srv_vip');
 // Variante Saimo da mesma mídia já tentada também não conta.
 assert.equal(api.nextStartupKey(
  ['srv_saimo_hls','srv_saimo_mp4','srv_lulu','srv_vip'],
  new Set(['srv_saimo_hls']),
  {
   srv_saimo_hls:{state:'available',mediaKind:'mp4'},
   srv_saimo_mp4:{state:'available',mediaKind:'mp4'},
   srv_lulu:{state:'available'},srv_vip:{state:'unknown'},
  },hints),'srv_vip');
 // Sem possível dublado utilizável, legendado segue como último recurso.
 assert.equal(api.nextStartupKey(keys,new Set(['srv_mixdrop']),{
  srv_streamtape:{state:'unavailable'},srv_lulu:{state:'available'},srv_vip:{state:'unavailable'},
 },hints),'srv_lulu');
});

test('preparePlaybackStartup preserva inconclusivo como último recurso',async()=>{
 const hints={
  srv_mixdrop:{listed:true,warm:false,audioPriority:0},
  srv_lulu:{listed:true,warm:true,audioPriority:2},
 };
 const f=fixture(hints,{
  srv_mixdrop:{state:'available'},srv_lulu:{state:'available'},srv_vip:{state:'unknown'},
 });
 const p=await api.preparePlaybackStartup(
  {...input,keys:['srv_mixdrop','srv_lulu','srv_vip']},
  new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_mixdrop');
 assert.deepEqual(p.candidates,['srv_mixdrop','srv_lulu','srv_vip']);
 // Confirmado falhou: inconclusivo preservado decide antes do legendado.
 assert.equal(api.nextStartupKey(p.candidates,new Set(['srv_mixdrop']),{
  srv_mixdrop:{state:'available'},srv_lulu:{state:'available'},srv_vip:{state:'unknown'},
 },hints),'srv_vip');
});

test('explicitPreferred possível dublado inconclusivo não perde pra legendado available nem pra listado unknown',async()=>{
 // Legendado available não é oposição a escolha manual com possível
 // dublado: antes preferredProvenOrUnopposed contava qualquer
 // available, derrubava o preferido e eligible.find abria no listado
 // só-confirmado-por-catálogo (health unknown) na frente dele.
 const hints={
  srv_mixdrop:{listed:true,warm:false,audioPriority:1},
  srv_lulu:{listed:true,warm:true,audioPriority:2},
 };
 const f=fixture(hints,{
  srv_mixdrop:{state:'unknown'},srv_vip:{state:'unknown'},srv_lulu:{state:'available'},
 });
 const p=await api.preparePlaybackStartup(
  {...input,keys:['srv_mixdrop','srv_vip','srv_lulu'],preferred:'srv_vip',userPreferred:true},
  new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_vip','manual possível dublado tenta antes de descer pra legendado');
 assert.equal(p.candidates[0],'srv_vip','selecionado é o primeiro da cascata');
});

test('explicitPreferred inconclusivo lidera a cauda inconclusiva, provado dublado segue abrindo',async()=>{
 // T7E25 preservado: dublado available provado abre; mas na cauda de
 // último recurso o preferido inconclusivo vem antes de outro
 // inconclusivo (mesmo com áudio confirmado melhor no probe).
 const hints={srv_mixdrop:{listed:true,warm:false,audioPriority:0}};
 const f=fixture(hints,{
  srv_mixdrop:{state:'available'},
  srv_vip:{state:'unknown'},
  srv_watchplay:{state:'unknown',audio:'dub'},
 });
 const p=await api.preparePlaybackStartup(
  {...input,keys:['srv_mixdrop','srv_watchplay','srv_vip'],preferred:'srv_vip',userPreferred:true},
  new AbortController().signal,()=>{},f.fetch);
 assert.equal(p.selected,'srv_mixdrop','fonte provada continua abrindo (T7E25)');
 assert.deepEqual(p.candidates,['srv_mixdrop','srv_vip','srv_watchplay'],
  'preferido inconclusivo primeiro na cauda');
 // A cascata real chama nextStartupKey, que reordenava por áudio e
 // passava o Watch (dub no probe) na frente do preferido: com o
 // preferred explícito, a cauda mantém a ordem do prepare.
 const health={srv_mixdrop:{state:'available'},srv_vip:{state:'unknown'},srv_watchplay:{state:'unknown',audio:'dub'}};
 assert.equal(api.nextStartupKey(p.candidates,new Set(['srv_mixdrop']),health,hints),'srv_watchplay',
  'sem preferred, a reordenação por áudio segue valendo');
 assert.equal(api.nextStartupKey(p.candidates,new Set(['srv_mixdrop']),health,hints,'srv_vip'),'srv_vip',
  'preferido explícito lidera a cauda inconclusiva na cascata');
 // Confirmado dublado vivo ainda manda: preferido inconclusivo não
 // pula na frente dele, só lidera quando a cauda é liberada.
 assert.equal(api.nextStartupKey(p.candidates,new Set(),health,hints,'srv_vip'),'srv_mixdrop',
  'confirmado dublado vivo antes da cauda');
 // Possível dublado + legendado confirmado: preferido inconclusivo
 // tenta antes do legendado e do outro inconclusivo.
 const legHints={...hints,srv_lulu:{listed:true,warm:true,audioPriority:2}};
 assert.equal(api.nextStartupKey(
  ['srv_mixdrop','srv_lulu','srv_watchplay','srv_vip'],new Set(['srv_mixdrop']),
  {...health,srv_lulu:{state:'available'}},legHints,'srv_vip'),'srv_vip',
  'preferido possível dublado antes de legendado confirmado');
 // Ausência confirmada do preferido nunca ressuscita pela cauda.
 assert.equal(api.nextStartupKey(p.candidates,new Set(['srv_mixdrop']),health,
  {...hints,srv_vip:{listed:false,warm:false}},'srv_vip'),'srv_watchplay',
  'listed=false do preferido não entra');
 // Fiação: o plano guarda a preferência explícita e os callers da
 // cascata passam plan.preferred pro nextStartupKey.
 const fs=require('node:fs');
 const modal=fs.readFileSync(require('node:path').join(__dirname,'../src/components/VideoPlayerModal.tsx'),'utf8');
 assert.match(modal,/preferred:userPreferred&&preferred\?preferred:prevPlan\?\.preferred/);
 assert.match(modal,/nextStartupKey\(planCandidates[^;]*plan\.hints,plan\.preferred\)/);
 assert.match(modal,/shouldSkipInconclusiveTailToProvenRetry\(planCandidates,fallbackAttemptsRef\.current,health,earlyProvenKey,plan\.hints\)/,'causa comum ligada na cascata com plano');
 assert.match(modal,/startupNoMetadataLimit\(selectedServerKey, plan\?\.candidates \?\? \[\], fallbackAttemptsRef\.current, health, \{ coldByse, coldSelect, soleProven, provenRetry: isProvenRetry, hints: plan\?\.hints \}\)/,'soleProven e provenRetry ligados no prazo sem-metadados');
 assert.match(modal,/nextStartupKey\(rankPlaybackServers[\s\S]{0,200}?verifiedHints, planPreferred\)/);
});

test('prefetch candidates paralelo ao lease + signal já abortado não busca', async () => {
  let calls = 0;
  const fetcher = async (url) => {
    calls++;
    const u = new URL(url, 'https://test');
    if (u.pathname.endsWith('/api/playback-candidates')) {
      return { ok: true, json: async () => ({ identity: 'tv:99:1:2', servers: { srv_mixdrop: { listed: true, warm: true, audioPriority: 0 } } }) };
    }
    return { ok: true, json: async () => ({ identity: 'tv:99:1:2', servers: {} }) };
  };
  api.prefetchPlaybackCandidates({ id: '99', type: 'tv', season: 1, episode: 2 }, fetcher);
  const p = await api.preparePlaybackStartup(
    { id: '99', type: 'tv', season: 1, episode: 2, keys: ['srv_mixdrop'] },
    new AbortController().signal, () => {}, fetcher);
  assert.equal(p.selected, 'srv_mixdrop', 'warm dublado do prefetch abre direto');
  assert.equal(calls, 1, 'candidates buscado uma vez só (prefetch), prepare não repete');
  const c = new AbortController(); c.abort();
  await assert.rejects(
    api.preparePlaybackStartup({ id: '100', type: 'movie', season: 1, episode: 1, keys: ['srv_byse'] }, c.signal, () => {}, fetcher),
    { name: 'AbortError' });
  assert.equal(calls, 1, 'signal já abortado não dispara fetch');
  const fs = require('node:fs');
  const app = fs.readFileSync(require('node:path').join(__dirname, '../src/App.tsx'), 'utf8');
  assert.match(app, /prefetchPlaybackCandidates\(\{[\s\S]{0,500}?const lease = await acquirePlaybackLease/,
    'prefetch dispara antes do await do lease');
});
