const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function loadMseModule(sandboxGlobals = {}) {
  const engineSrc = fs.readFileSync(path.join(ROOT, 'public', 'mp4-mse-engine.js'), 'utf8');
  const fakeModule = { exports: {} };
  const fakeWindow = Object.assign({}, sandboxGlobals);
  fakeWindow.window = fakeWindow;
  new Function('module', 'window', 'globalThis', engineSrc)(fakeModule, fakeWindow, fakeWindow);
  return fakeModule.exports;
}

const mse = loadMseModule();
const BoxWriter = mse._BoxWriter;

function makeMp4aEntryWithEsds(aot) {
  const w = new BoxWriter();
  w.box('mp4a', (mp4a) => {
    mp4a.raw(new Uint8Array(6)); // reserved
    mp4a.u16(1); // data_reference_index
    mp4a.raw(new Uint8Array(8)); // reserved
    mp4a.u16(2); // channelcount
    mp4a.u16(16); // samplesize
    mp4a.u32(0); // pre_defined + reserved
    mp4a.u32(48000 << 16); // samplerate 16.16
    mp4a.box('esds', (esds) => {
      esds.u32(0); // FullBox version + flags
      // ES_Descriptor (tag 0x03)
      esds.u8(0x03).u8(23).u16(1).u8(0x00);
      // DecoderConfigDescriptor (tag 0x04)
      esds.u8(0x04).u8(15).u8(0x40).u8(0x15).u24(0).u32(128000).u32(128000);
      // DecoderSpecificInfo (tag 0x05): 5-bit AOT + 4-bit freqIdx(3=48kHz) + 4-bit ch(2)
      const b0 = ((aot & 0x1f) << 3) | (3 >> 1);
      const b1 = ((3 & 1) << 7) | (2 << 3);
      esds.u8(0x05).u8(2).u8(b0).u8(b1);
    });
  });
  return w.build();
}

function makeAvc1Entry() {
  const w = new BoxWriter();
  w.box('avc1', (avc1) => {
    avc1.raw(new Uint8Array(6)).u16(1);
    avc1.raw(new Uint8Array(16));
    avc1.u16(1280).u16(720);
    avc1.u32(0x00480000).u32(0x00480000).u32(0).u16(1);
    avc1.raw(new Uint8Array(32));
    avc1.u16(0x0018).u16(0xffff);
    avc1.box('avcC', (avcC) => {
      avcC.u8(1).u8(0x4d).u8(0x40).u8(0x1f).u8(0xff);
      avcC.u8(0xe1).u16(4).raw(new Uint8Array([0x67, 0x4d, 0x40, 0x1f]));
      avcC.u8(1).u16(2).raw(new Uint8Array([0x68, 0xee]));
    });
  });
  return w.build();
}

function makeTrak({ trackId, handler, timescale, sampleEntry, sampleOffset, sampleSize }) {
  const w = new BoxWriter();
  w.box('trak', (trak) => {
    trak.box('tkhd', (tkhd) => {
      tkhd.u32(0x00000003); // flags=3
      tkhd.u32(0).u32(0).u32(trackId).u32(0).u32(timescale);
      tkhd.u32(0).u32(0).u16(0).u16(0).u16(handler === 'soun' ? 0x0100 : 0).u16(0);
      tkhd.matrix();
      tkhd.u32(handler === 'vide' ? (1280 << 16) : 0);
      tkhd.u32(handler === 'vide' ? (720 << 16) : 0);
    });
    trak.box('mdia', (mdia) => {
      mdia.box('mdhd', (mdhd) => {
        mdhd.u32(0).u32(0).u32(0).u32(timescale).u32(timescale).u16(0x55c4).u16(0);
      });
      mdia.box('hdlr', (hdlr) => {
        hdlr.u32(0).u32(0).ascii(handler).u32(0).u32(0).u32(0).u8(0);
      });
      mdia.box('minf', (minf) => {
        minf.box('stbl', (stbl) => {
          stbl.box('stsd', (stsd) => {
            stsd.u32(0).u32(1).raw(sampleEntry);
          });
          stbl.box('stts', (stts) => {
            stts.u32(0).u32(1).u32(1).u32(timescale);
          });
          stbl.box('stsc', (stsc) => {
            stsc.u32(0).u32(1).u32(1).u32(1).u32(1);
          });
          stbl.box('stsz', (stsz) => {
            stsz.u32(0).u32(sampleSize).u32(1);
          });
          stbl.box('stco', (stco) => {
            stco.u32(0).u32(1).u32(sampleOffset);
          });
          if (handler === 'vide') {
            stbl.box('stss', (stss) => {
              stss.u32(0).u32(1).u32(1);
            });
          }
        });
      });
    });
  });
  return w.build();
}

function makeSyntheticMp4(traks) {
  const ftypW = new BoxWriter();
  ftypW.box('ftyp', (f) => f.ascii('isom').u32(0x200).ascii('isomiso2mp41'));
  const ftyp = ftypW.build();

  const moovW = new BoxWriter();
  moovW.box('moov', (moov) => {
    moov.box('mvhd', (mvhd) => {
      mvhd.u32(0).u32(0).u32(0).u32(1000).u32(1000);
      mvhd.u32(0x00010000).u16(0x0100).u16(0).u32(0).u32(0);
      mvhd.matrix();
      mvhd.raw(new Uint8Array(24));
      mvhd.u32(10);
    });
    for (const t of traks) moov.raw(t);
  });
  const moov = moovW.build();

  const mdatW = new BoxWriter();
  mdatW.box('mdat', (mdat) => mdat.raw(new Uint8Array(64)));
  const mdat = mdatW.build();

  const all = new Uint8Array(ftyp.length + moov.length + mdat.length);
  all.set(ftyp, 0);
  all.set(moov, ftyp.length);
  all.set(mdat, ftyp.length + moov.length);
  return { ftyp, moov, all, mdatPayloadOffset: ftyp.length + moov.length + 8 };
}

test('mp4-mse-engine: extrai codec AAC HE-AAC (AOT=5) do esds FullBox e filtra MP4 dual-audio para 1 video + 1 audio', () => {
  const mp4 = makeSyntheticMp4([
    makeTrak({ trackId: 1, handler: 'vide', timescale: 30000, sampleEntry: makeAvc1Entry(), sampleOffset: 0, sampleSize: 16 }),
    makeTrak({ trackId: 2, handler: 'soun', timescale: 48000, sampleEntry: makeMp4aEntryWithEsds(5), sampleOffset: 16, sampleSize: 16 }),
    makeTrak({ trackId: 3, handler: 'soun', timescale: 48000, sampleEntry: makeMp4aEntryWithEsds(2), sampleOffset: 32, sampleSize: 16 }),
  ]);

  const parsed = mse.parseMp4(mp4.moov);
  assert.equal(parsed.tracks.length, 3);
  const audio1 = parsed.tracks.find((t) => t.trackId === 2);
  assert.equal(audio1.codec, 'mp4a.40.5');
  assert.equal(mse.buildMime(parsed), 'video/mp4; codecs="avc1.4d401f, mp4a.40.5"');

  const initSeg = mse.buildInitSegment(parsed, mp4.ftyp);
  const initTop = mse.walkBoxes(initSeg, 0, initSeg.length);
  const moovBox = initTop.find((b) => b.type === 'moov');
  assert.ok(moovBox);
  const moovChildren = mse.walkBoxes(initSeg, moovBox.start + 8, moovBox.end);
  const traksInInit = moovChildren.filter((b) => b.type === 'trak');
  assert.equal(traksInInit.length, 2, 'init segment deve incluir apenas 1 video + 1 audio para evitar mse_sourcebuffer');

  // Fragmento também deve conter no máximo 2 trafs (video + 1 audio)
  const fakeWindowBytes = new Uint8Array(64);
  const frag = mse.buildFragment(parsed, fakeWindowBytes, 0, 0, 1, 1);
  assert.ok(frag);
  const fragTop = mse.walkBoxes(frag.data, 0, frag.data.length);
  const moofBox = fragTop.find((b) => b.type === 'moof');
  const moofChildren = mse.walkBoxes(frag.data, moofBox.start + 8, moofBox.end);
  const trafs = moofChildren.filter((b) => b.type === 'traf');
  assert.equal(trafs.length, 2, 'moof deve emitir traf apenas para as faixas selecionadas');
});

test('mp4-mse-engine: buildMime rejeita áudio não-mp4a (ex: ac-3) para fallback limpo e tick() respeita restoring', () => {
  const mime = mse.buildMime({
    tracks: [
      { kind: 'video', codec: 'avc1.4d401f', sampleEntryType: 'avc1' },
      { kind: 'audio', codec: 'ac-3', sampleEntryType: 'ac-3' },
    ],
  });
  assert.equal(mime, null);

  const src = fs.readFileSync(path.join(ROOT, 'public/mp4-mse-engine.js'), 'utf8');
  // Item 5 (2026-12-22): a exceção por offset de GOP deadlockava o
  // preFetch falho (restoreTime=keyframe anterior, nextWindowStart=
  // ponto cru). tick agora decide por cobertura real (planRestoreTick)
  // e restoring sem pendingRestore segue segurando o scheduler.
  assert.match(
    src,
    /const plan = planRestoreTick\(\{/,
    'tick() com pendingRestore decide por cobertura, sem deadlock de GOP'
  );
  assert.doesNotMatch(
    src,
    /nextWindowStart <= pendingRestore \+ 0\.25\)\) return/,
    'exceção antiga por offset não volta'
  );
  assert.match(
    src,
    /if \(restoring\) return;/,
    'tick() aguarda restoring sem restore pendente'
  );
  assert.match(
    src,
    /function onSeeking\(\)[\s\S]{0,900}cancelPendingRestore\(\);[\s\S]{0,200}if \(restoring\) return;/,
    'onSeeking(): seek explícito cancela restore; espúrio durante restoring é ignorado'
  );
  assert.match(
    src,
    /moovSize\s*>\s*4\s*\*\s*1024\s*\*\s*1024/,
    'MSE deve aceitar moov faststart até 4MB (episódios de 45-65min)'
  );
});

test('MixDrop e StreamTape: cache-bust ?v=8 no MSE engine, load() e retomada/autoplay no mseNative', () => {
  const mixdrop = fs.readFileSync(path.join(ROOT, 'server/routes/mixdrop.ts'), 'utf8');
  const streamtape = fs.readFileSync(path.join(ROOT, 'server/routes/streamtapeRoutes.ts'), 'utf8');

  assert.match(mixdrop, /\/mp4-mse-engine\.js\?v=9/);
  assert.match(streamtape, /\/mp4-mse-engine\.js\?v=9/);

  assert.match(
    mixdrop,
    /el\.src\s*=\s*mseAttachUrl \|\| videoUrl;[\s\S]{0,120}el\.load\(\);[\s\S]{0,4000}playWithMutedFallback\(el,/,
    'MixDrop mseNative deve chamar el.load() e fazer fallback para autoplay mudo'
  );
  assert.match(
    streamtape,
    /hasEverPlayed\s*=\s*false;[\s\S]{0,120}v\.src\s*=\s*streamUrl;[\s\S]{0,120}v\.load\(\);/,
    'StreamTape mseNative deve resetar hasEverPlayed=false e chamar v.load()'
  );
});

test('VideoPlayerModal e PiP: registro único do plugin PiP e retry sem limpar fallbackAttempts nem repetir servidor indisponível', () => {
  const modal = fs.readFileSync(path.join(ROOT, 'src/components/VideoPlayerModal.tsx'), 'utf8');
  const skin = fs.readFileSync(path.join(ROOT, 'src/components/NetflixPlayerSkin.tsx'), 'utf8');
  const live = fs.readFileSync(path.join(ROOT, 'src/components/LivePlayerModal.tsx'), 'utf8');
  const pip = fs.readFileSync(path.join(ROOT, 'src/utils/pipPlugin.ts'), 'utf8');

  assert.match(pip, /registerPlugin<any>\(['"]PiP['"]\)/);
  assert.doesNotMatch(modal, /registerPlugin<any>\(['"]PiP['"]\)/);
  assert.doesNotMatch(skin, /registerPlugin<any>\(['"]PiP['"]\)/);
  assert.doesNotMatch(live, /registerPlugin<any>\(['"]PiP['"]\)/);

  assert.match(
    modal,
    /Possível expiração de token pós-pausa[\s\S]{0,240}handleServerSwitch\(selectedServerKey,\s*true\)/,
    'Retry do mesmo servidor em handleSilentFallback deve passar automatic=true'
  );
  // Retry nao volta p/ quem falhou nesta cascata (tentados+exhausted)
  // e unavailable ranqueia por ultimo (item 12).
  assert.match(
    modal,
    /const failedKeys = new Set<string>\(\[\s*\n\s*\.\.\.fallbackAttemptsRef\.current,/,
    'Botão Tentar novamente exclui servidores ja tentados'
  );
  assert.match(
    modal,
    /!failedKeys\.has\(srv\.key\) &&\s*\n\s*serverContentEvidence\(srv\.key, retryHints, retryHealth\) !== 'absent'/,
    'Retry so considera nao-falhados com conteudo nao-ausente'
  );
  assert.match(
    modal,
    /playbackHealthState\(retryHealth, key\) === 'unavailable' \? 3 : 2/,
    'unavailable e o ultimo no ranking do retry'
  );
});
