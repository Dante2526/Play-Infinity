const test=require('node:test');const assert=require('node:assert');const fs=require('node:fs');
const read=p=>fs.readFileSync(p,'utf8');
test('IntroDB via servidor, sem chamada direta CORS',()=>{
 assert.ok(!read('src/services/creditsMarker.ts').includes('https://api.introdb.app'));
 assert.ok(read('src/services/skipMarkerExtraSources.ts').includes('"introdb"'));
 assert.ok(read('server/routes/skipMarkerRoutes.ts').includes('/api/skip-markers/introdb'));
 assert.ok(read('server/services/skipMarkerSources.ts').includes('parseIntroDbSegments'));
});
test('diff vazio nao escreve timestamp (historico+assistidos)',()=>{
 for(const f of ['src/services/playbackHistory.ts','src/services/watchedEpisodes.ts']){
   const s=read(f);assert.ok(s.includes('diffArgs'));assert.ok(s.includes('if (args.length) await (updateDoc'));
 }
});
test('TMDB images silencioso e curto',()=>{
 const s=read('src/services/tmdb.ts');
 assert.ok((s.match(/silent: true, timeoutMs: 4000/g)||[]).length>=2);
});
test('graca MSE sourcebuffer 9s',()=>{
 assert.ok(read('src/components/VideoPlayerModal.tsx').includes('sourcebuffer|append_failed'));
});
