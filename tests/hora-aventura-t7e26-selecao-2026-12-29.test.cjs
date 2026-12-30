const {test}=require('node:test'),assert=require('node:assert/strict'),esbuild=require('esbuild'),Module=require('node:module'),path=require('node:path'),fs=require('node:fs');
const load=(rel)=>{const b=esbuild.buildSync({entryPoints:[path.join(__dirname,rel)],bundle:true,platform:'node',format:'cjs',write:false,external:['express','better-sqlite3'],define:{'import.meta.env.VITE_PROXY_URL':'""'}});const m=new Module(__filename,module);m._compile(b.outputFiles[0].text,__filename);return m.exports;};
const api=load('../src/services/playbackStartup.ts');

// T7E25/E26 medido em produção 2026-12-29: só família Saimo listada,
// health da variante available em ~11,9s, stream E26 502 em ~11s.
// Variante available contava como "alternativa verificada" e cortava
// a única fonte em 8s antes do soleProven.
test('variante Saimo available não corta a única fonte em 8s',()=>{
  const cand=['srv_saimo_hls','srv_saimo_mp4','srv_watchplay'];
  const hints={srv_saimo_hls:{listed:true,warm:false,audioPriority:0},srv_saimo_mp4:{listed:true,warm:false,audioPriority:0}};
  const health={srv_saimo_hls:{state:'available'},srv_saimo_mp4:{state:'available'}};
  assert.equal(api.startupNoMetadataLimit('srv_saimo_hls',cand,new Set(),health,{soleProven:true,hints}),28000);
  assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),health,{hints}),15000,'sem soleProven, única família listada ganha 15s');
  // Outra família available mantém o corte rápido.
  assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',[...cand,'srv_vidara'],new Set(),{...health,srv_vidara:{state:'available'}},{hints}),8000);
});

test('warm do Saimo no catálogo não é prova inventada',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../server/services/catalogueSources.ts'),'utf8');
  assert.ok(!/srv_saimo(_hls|_mp4)? = \{[^}]*warm: true/.test(src),'listado Saimo nasce warm=false');
});

test('orçamento de seleção Saimo divide entre cópias da família',()=>{
  const src=fs.readFileSync(path.join(__dirname,'../server/routes/saimoRoutes.ts'),'utf8');
  assert.match(src,/sameFamilyRemaining/);
  // Carbon 2026-12-29: sem piso de 2,5s (zerava a 6ª+ cópia) e cópia
  // fixada por prova não divide orçamento.
  assert.match(src,/Math\.floor\(usable \/ siblings\)/);
  assert.ok(!/Math\.max\(2500/.test(src));
  assert.match(src,/pinned: streamUrl === pinnedUrl/);
});

test('irmã Saimo verificada corta variante não verificada em 6s (Carbon)',()=>{
  const cand=['srv_saimo_hls','srv_saimo_mp4'];
  const hints={srv_saimo_hls:{listed:true,warm:false,audioPriority:0},srv_saimo_mp4:{listed:true,warm:false,audioPriority:0}};
  const health={srv_saimo_mp4:{state:'available'}};
  assert.equal(api.startupNoMetadataLimit('srv_saimo_hls',cand,new Set(),health,{soleProven:true,hints}),6000);
  assert.equal(api.startupNoMetadataLimit('srv_saimo_mp4',cand,new Set(),health,{soleProven:true,hints}),28000,'a verificada mantém o teto de 28s (Carbon)');
});
