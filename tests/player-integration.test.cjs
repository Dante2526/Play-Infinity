const {test}=require('node:test');
const assert=require('node:assert/strict');
const esbuild=require('esbuild');
const Module=require('node:module');
const path=require('node:path');
const compiled=esbuild.buildSync({entryPoints:[path.join(__dirname,'../src/utils/playerIntegration.ts')],bundle:true,platform:'node',format:'cjs',write:false});
const m=new Module(__filename+'.fixture',module);m._compile(compiled.outputFiles[0].text,__filename+'.fixture');
const {isExternalIframePlayer}=m.exports;
test('BYSE wrapper keeps Netflix controls on initial selection and episode transitions',()=>{
 for(const url of ['/api/byse-proxy-iframe?id=213375&s=1&e=1','/api/byse-proxy-iframe?id=213375&s=1&e=2&start=42','https://play-infinity.stream/api/byse-proxy-iframe?fileId=a4cdcik0li1a'])assert.equal(isExternalIframePlayer(url),false);
});
test('existing integrated players keep controls and external players retain pass-through',()=>{
 for(const url of ['/api/streamtape-proxy-iframe?fileId=x','/api/md-stream?url=x','/api/native-player?url=x','/api/watchplayer-stream?id=1'])assert.equal(isExternalIframePlayer(url),false);
 assert.equal(isExternalIframePlayer('https://example.org/embed/1'),true);
 assert.equal(isExternalIframePlayer('/api/byse-proxy-iframe?id=1','https://upns.xyz/embed/1'),true);
});

test('BYSE is primary while explicit choices, saved preferences and admin exclusions are respected',()=>{
 const choose=m.exports.preferredPlaybackServer;
 assert.equal(choose(['srv_streamtape','srv_byse','srv_mixdrop']),'srv_byse');
 assert.equal(choose(['srv_byse','srv_mixdrop'],null,'srv_mixdrop'),'srv_mixdrop');
 assert.equal(choose(['srv_byse','srv_mixdrop'],'srv_byse','srv_mixdrop'),'srv_byse');
 assert.equal(choose(['srv_streamtape','srv_mixdrop'],'blocked'),'srv_streamtape');
});

test('episode advancement remains available independently of the removed Vizer player',()=>{
 const next=m.exports.computeNextEpisode({isSeries:true,season:1,episode:1,totalEpisodes:7,availableSeasons:[1],episodesList:Array.from({length:7},(_,i)=>({episode_number:i+1,name:`Episódio ${i+1}`}))});
 assert.equal(next.episode_number,2);assert.equal(next.seasonNumber,1);assert.equal(next.isNextSeason,false);
});


{
  const nodeTest = require('node:test');
  const assertStrict = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const esbuild = require('esbuild');

  const integrationPath = path.resolve(__dirname, '../src/utils/playerIntegration.ts');
  const compiled = esbuild.buildSync({
    entryPoints: [integrationPath],
    bundle: false,
    write: false,
    format: 'cjs',
    platform: 'node',
  });
  const mod = { exports: {} };
  vm.runInNewContext(compiled.outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require,
    console,
  });
  const { normalizeVisibleServerKey, filterVisibleServers, filterServersWithContent } = mod.exports;
  // Produção roda em vm (outro realm): Array.from traz as chaves pro
  // realm do teste, senão deepStrictEqual reprova por prototype mesmo
  // com as chaves certas (a lista nova é montada dentro do vm).
  const keysOf = (list) => Array.from(list, (srv) => srv.key);

  const sampleServers = [
    { key: 'srv_mixdrop', internalOnly: false },
    { key: 'srv_saimo_hls', internalOnly: false },
    { key: 'srv_saimo_mp4', internalOnly: false },
    { key: 'srv_streamtape', internalOnly: true },
  ];

  nodeTest('normalizeVisibleServerKey rejeita internalOnly e normaliza srv_saimo legado', () => {
    assertStrict.equal(normalizeVisibleServerKey('srv_streamtape', sampleServers), undefined);
    assertStrict.equal(normalizeVisibleServerKey('srv_saimo', sampleServers), 'srv_saimo_hls');
    assertStrict.equal(
      normalizeVisibleServerKey('srv_saimo', [{ key: 'srv_saimo_mp4' }, { key: 'srv_streamtape', internalOnly: true }]),
      'srv_saimo_mp4'
    );
    assertStrict.equal(normalizeVisibleServerKey('srv_mixdrop', sampleServers), 'srv_mixdrop');
    assertStrict.equal(normalizeVisibleServerKey('srv_blocked', sampleServers), undefined);
  });

  nodeTest('filterVisibleServers oculta internalOnly normalmente, mas exibe quando está ativo', () => {
    const withMixdropActive = keysOf(filterVisibleServers(sampleServers, 'srv_mixdrop'));
    assertStrict.deepEqual(withMixdropActive, ['srv_mixdrop', 'srv_saimo_hls', 'srv_saimo_mp4']);

    const withStreamtapeActive = keysOf(filterVisibleServers(sampleServers, 'srv_streamtape'));
    assertStrict.deepEqual(withStreamtapeActive, ['srv_mixdrop', 'srv_saimo_hls', 'srv_saimo_mp4', 'srv_streamtape']);
  });

  nodeTest('filterServersWithContent: seletor só com quem tem o conteúdo (caso Rauls)', () => {
    const servers = [
      { key: 'srv_byse' }, { key: 'srv_mixdrop' }, { key: 'srv_streamtape', internalOnly: true },
      { key: 'srv_saimo_hls' }, { key: 'srv_vidara' }, { key: 'srv_lulu' },
    ];
    const hints = {
      srv_byse: { listed: true, warm: true }, srv_mixdrop: { listed: true, warm: true }, srv_streamtape: { listed: true, warm: true },
    };
    // StreamTape internalOnly aparece com evidência; sem hint, os demais somem.
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_byse', hints, {})),
      ['srv_byse', 'srv_mixdrop', 'srv_streamtape'],
    );
    // Reserva sondada available aparece mesmo sem hint de catálogo.
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_byse', hints, { srv_lulu: { state: 'available' } })),
      ['srv_byse', 'srv_mixdrop', 'srv_streamtape', 'srv_lulu'],
    );
    // Unavailable confirmado sai mesmo listado — nem como ativo:
    // ativo tocando placeholder não é prova (Near 2026-12-30).
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_byse', hints, { srv_mixdrop: { state: 'unavailable' } })),
      ['srv_byse', 'srv_streamtape'],
    );
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_vidara', hints, { srv_vidara: { state: 'unavailable' } })),
      ['srv_byse', 'srv_mixdrop', 'srv_streamtape'],
    );
    // Inconclusivo (unknown) NÃO aparece no seletor (Near 2026-12-25:
    // ou tem ou não tem) — só confirmado/ativo.
    const withInconclusive = filterServersWithContent(servers, 'srv_byse', hints, { srv_saimo_hls: { state: 'unknown' } });
    assertStrict.deepEqual(
      keysOf(withInconclusive),
      ['srv_byse', 'srv_mixdrop', 'srv_streamtape'],
    );
    // internalOnly sem evidência continua oculto.
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_byse', { srv_byse: { listed: true } }, {})),
      ['srv_byse'],
    );
    // Sem evidência nenhuma: só o ativo (sem lista cega no seletor).
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_byse', {}, {})),
      ['srv_byse'],
    );
    // Evidência mas filtro vazio (ativo fora da lista, ninguém com o
    // conteúdo): devolve vazio — regra do dono, nunca volta pra lista
    // completa mostrando servidor sem o episódio (caso Rauls).
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_inexistente', { srv_byse: { listed: false } }, {})),
      [],
    );
    // Ausente e inconclusivo ficam fora; só confirmado/ativo.
    assertStrict.deepEqual(
      keysOf(filterServersWithContent(servers, 'srv_byse',
        { srv_byse: { listed: true }, srv_mixdrop: { listed: false } },
        { srv_saimo_hls: { state: 'unknown' } })),
      ['srv_byse'],
    );
  });

  nodeTest('VideoPlayerModal e NetflixPlayerSkin mantêm StreamTape antes de MixDrop e seletor visível', () => {
    const modalSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
    const skinSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
    // Fase 4: a lista de servidores saiu do modal pra buildPlayerServers.
    const serversSrc = fs.readFileSync(path.resolve(__dirname, '../src/services/playerServers.ts'), 'utf8');
    assertStrict.match(modalSrc, /buildPlayerServers\(/);

    const seriesMixdropIdx = serversSrc.indexOf('key: "srv_mixdrop"');
    const seriesStreamtapeIdx = serversSrc.indexOf('key: "srv_streamtape"');
    assertStrict.ok(seriesMixdropIdx !== -1 && seriesStreamtapeIdx !== -1 && seriesStreamtapeIdx < seriesMixdropIdx);

    const movieMixdropIdx = serversSrc.indexOf('key: "srv_mixdrop"', seriesMixdropIdx + 1);
    const movieStreamtapeIdx = serversSrc.indexOf('key: "srv_streamtape"', seriesStreamtapeIdx + 1);
    assertStrict.ok(movieMixdropIdx !== -1 && movieStreamtapeIdx !== -1 && movieStreamtapeIdx < movieMixdropIdx);

    assertStrict.match(modalSrc, /filterServersWithContent\(servers, selectedServerKey, startupHints\.identity === healthIdentity \? startupHints\.hints : \{\}, serverHealth\.identity === healthIdentity \? serverHealth\.servers : \{\}\)/);
    // Hints do startup publicados em state com identity (merge na expansão),
    // pra evidência de um episódio não vazar pro próximo.
    assertStrict.match(modalSrc, /const mergedHints=demoteDeniedWarm\(identity,startupHintsRef\.current\.identity===identity\?mergeServerHintsPreservingWarm\(startupHintsRef\.current\.hints,result\.hints\):result\.hints\);\s*startupHintsRef\.current=\{identity,hints:mergedHints\};setStartupHints\(startupHintsRef\.current\);/);
    assertStrict.match(modalSrc, /normalizeVisibleServerKey\(selectedServerKey,\s*serversRef\.current\)/);
    assertStrict.match(skinSrc, /scrollWithinContainer\(selectedServerBtnRef\.current/);
  });

  nodeTest('seletor segura skeleton até verificação concluir, sem lista completa nem fallback', () => {
    const modalSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/VideoPlayerModal.tsx'), 'utf8');
    const skinSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/NetflixPlayerSkin.tsx'), 'utf8');
    const audioSrc = fs.readFileSync(path.resolve(__dirname, '../src/components/player/AudioSubtitleModal.tsx'), 'utf8');

    // Modal: loading enquanto identity atual não verificada; lista vazia
    // nesse estado (nenhum botão de servidor exposto).
    // Download offline não espera verificação de rede (só ele aparece);
    // streaming segue skeleton até verificar, sem lista completa.
    assertStrict.match(modalSrc, /serversLoading=\{!isOfflineMediaUrl && selectedServerKey !== "srv_download" && \(startupVerifiedIdentity !== healthIdentity \|\| selectorVerifyingIdentity !== ''\)\}/);
    assertStrict.match(modalSrc, /serversList=\{isOfflineMediaUrl \|\| selectedServerKey === "srv_download"\s*\? \[\{ key: "srv_download"/);
    assertStrict.match(modalSrc, /: startupVerifiedIdentity !== healthIdentity \|\| selectorVerifyingIdentity !== '' \? \[\] : filterServersWithContent\(/);
    // Marca verificado: sucesso, sem selecionado terminal e erro não-cancelado.
    assertStrict.ok((modalSrc.match(/setStartupVerifiedIdentity\(identity\)/g) || []).length >= 3);
    assertStrict.match(modalSrc, /if\(epoch===serverSelectionEpochRef\.current&&!controller\.signal\.aborted\)setStartupVerifiedIdentity\(identity\);/);
    // Expansão tardia não marca antes de concluir (recursão refresh marca no fim).
    assertStrict.match(modalSrc, /if\(!refresh&&remaining\.length\)\{startupExpandedRef\.current=true;return prepareStartup\(targetSeason,targetEpisode,epoch,preferred,remaining,true,userPreferred\);\}[\s\S]{0,120}setStartupVerifiedIdentity\(identity\);/);

    // Skin: carregando => displayAudioServers vazio, sem fallback fixo;
    // serversList definida (mesmo vazia) vence o fallback standalone.
    assertStrict.match(skinSrc, /serversLoading\?: boolean;/);
    assertStrict.match(skinSrc, /if \(serversLoading\) \{\s*return \[\];\s*\}\s*\/\/ serversList definida[\s\S]{0,200}if \(serversList\) \{\s*return serversList;\s*\}/);
    assertStrict.match(skinSrc, /serversLoading=\{serversLoading\}/);

    // Modal de áudio: skeleton animate-pulse sem botões de servidor;
    // legendas continuam renderizando fora do ramo de loading.
    assertStrict.match(audioSrc, /serversLoading \? \(/);
    assertStrict.match(audioSrc, /animate-pulse/);
    assertStrict.match(audioSrc, /Verificando servidores…/);
    const skeletonBlock = audioSrc.slice(audioSrc.indexOf('serversLoading ? ('), audioSrc.indexOf('audioGroups.map'));
    assertStrict.ok(!skeletonBlock.includes('<button'), 'skeleton não pode ter botão de servidor clicável');
    assertStrict.match(audioSrc, /showAudioToggle = !serversLoading/);
    assertStrict.ok(audioSrc.indexOf('Legendas') > audioSrc.indexOf('audioGroups.map'));
  });
}
