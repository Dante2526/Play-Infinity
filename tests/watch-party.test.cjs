// Watch party (assistir junto): código não adivinhável, sala sem
// e-mail/senha, decisão pura de sincronização do convidado, publish
// do anfitrião, servidor "quando possível" e wiring modal/App/regras.
// Lógica pura em src/services/watchPartyLogic.ts; loader com fallback
// esbuild -> bun -> import direto do .ts (sem bun também roda).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
let party;

before(async () => {
  const entry = 'src/services/watchPartyLogic';
  try {
    const esbuild = require('esbuild');
    const out = await esbuild.build({
      stdin: { contents: `export * from './${entry}';`, resolveDir: root, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false,
    });
    const mod = { exports: {} };
    new Function('module', 'exports', out.outputFiles[0].text)(mod, mod.exports);
    party = mod.exports;
  } catch {
    try {
      const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'playinfinity-bun-')), 'bundle.cjs');
      execFileSync('bun', ['build', path.join(root, `${entry}.ts`), '--target=node', '--format=cjs', `--outfile=${tmp}`], { stdio: 'pipe' });
      delete require.cache[tmp];
      party = require(tmp);
    } catch {
      party = await import(pathToFileURL(path.join(root, `${entry}.ts`)).href);
    }
  }
});

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const T0 = 1_700_000_000_000;
const media = { mediaType: 'series', tmdbId: 42, title: 'Série Teste', backdropUrl: 'https://image.tmdb.org/t/p/w780/x.jpg' };
const state = (extra = {}) => ({
  rev: 3, paused: false, positionSec: 600, durationSec: 2700,
  season: 2, episode: 5, serverKey: 'srv_byse', updatedAtMs: T0, ...extra,
});
const room = (extra = {}) => ({
  code: 'ABCD-EFGH-JKLM', hostUid: 'host-uid', hostName: 'Anfitrião',
  media, state: state(), participants: [], updatedAtMs: T0,
  expiresAtMs: T0 + party.WATCH_PARTY_TTL_MS, ...extra,
});
const local = (extra = {}) => ({
  season: 2, episode: 5, serverKey: 'srv_byse', positionSec: 600,
  paused: false, hasPlayed: true, durationSec: 2700, ...extra,
});
const decide = (extra = {}) => party.decideGuestSync({
  room: room(), receivedAtMs: T0, nowMs: T0 + 1000, localMedia: media,
  local: local({ positionSec: 601 }), forceSync: false,
  serverFollowAllowed: true, lastSeekAtMs: 0,
  attemptedTitleKey: '', attemptedEpisodeKey: '', attemptedServerKey: '',
  ...extra,
});

// ── Código: 60 bits, formato ditável, normalização ───────────────────

test('código: 12 símbolos de alfabeto de 32 (60 bits), sem I/O/0/1', () => {
  assert.equal(party.PARTY_CODE_ALPHABET.length, 32);
  assert.equal(party.PARTY_CODE_LENGTH, 12);
  for (const ch of 'IO01') assert.ok(!party.PARTY_CODE_ALPHABET.includes(ch), ch);
  const code = party.generatePartyCode((n) => new Uint8Array(Array.from({ length: n }, (_, i) => i * 37 + 11)));
  assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
  assert.equal(party.isValidPartyCode(code), true);
  // Bytes determinísticos => código determinístico (CSPRNG injetado).
  assert.equal(code, party.generatePartyCode((n) => new Uint8Array(Array.from({ length: n }, (_, i) => i * 37 + 11))));
});

test('código: normaliza digitação e rejeita inválido', () => {
  assert.equal(party.normalizePartyCode('abcd efgh jklm'), 'ABCD-EFGH-JKLM');
  assert.equal(party.normalizePartyCode('ABCDEFGHJKLM'), 'ABCD-EFGH-JKLM');
  assert.equal(party.normalizePartyCode('ABCD-EFGH-JKL'), null, 'curto');
  assert.equal(party.normalizePartyCode('ABCD-EFGH-JKL0'), null, '0 fora do alfabeto');
  assert.equal(party.normalizePartyCode(''), null);
  assert.equal(party.normalizePartyCode(null), null);
});

test('link: só origem http(s); parse do ?party=', () => {
  assert.equal(
    party.buildPartyLink('https://play-infinity.stream', 'ABCD-EFGH-JKLM'),
    'https://play-infinity.stream/?party=ABCD-EFGH-JKLM',
  );
  assert.equal(party.buildPartyLink('capacitor://localhost', 'ABCD-EFGH-JKLM'), null);
  assert.equal(party.parsePartyCodeFromSearch('?party=abcd-efgh-jklm&x=1'), 'ABCD-EFGH-JKLM');
  assert.equal(party.parsePartyCodeFromSearch('?ref=abc'), null);
  assert.equal(party.parsePartyCodeFromSearch(''), null);
});

// ── Privacidade: sala sem e-mail/senha ───────────────────────────────

test('documento da sala: sem e-mail/senha, só anfitrião como participante', () => {
  const doc = party.buildRoomDocument({
    hostUid: 'host-uid', hostName: 'Near', media, state: state({ rev: 1 }), nowMs: T0,
  });
  const serialized = JSON.stringify(doc);
  assert.ok(!serialized.includes('@'), 'nenhum e-mail');
  assert.ok(!/senha|password|email/i.test(serialized));
  assert.deepEqual(Object.keys(doc.participants), ['host-uid']);
  assert.equal(doc.participants['host-uid'].role, 'host');
});

test('sanitize: descarta campos estranhos, e-mail vira genérico, URL só https', () => {
  const clean = party.sanitizeWatchRoom({
    hostUid: 'host-uid', hostName: 'host@example.com', email: 'host@example.com', senha: 'segredo',
    media: { ...media, imageUrl: 'javascript:alert(1)', extra: 'x' },
    state: state({ positionSec: 999_999, serverKey: 'https://evil.example/x' }),
    participants: {
      'host-uid': { name: 'host@example.com', role: 'guest', joinedAtMs: T0, lastSeenMs: T0, email: 'a@b.c' },
      'guest-uid': { name: 'Maria', role: 'host', joinedAtMs: T0, lastSeenMs: T0 },
    },
    updatedAt: { seconds: T0 / 1000 },
    expiresAt: T0 + 60_000,
  }, 'ABCD-EFGH-JKLM');
  assert.ok(clean);
  assert.equal(clean.hostName, 'Anfitrião');
  assert.equal(clean.media.imageUrl, undefined);
  assert.equal(clean.state.positionSec, 86_400, 'clamp');
  assert.equal(clean.state.serverKey, '', 'serverKey fora do padrão é descartado');
  assert.equal(clean.participants[0].role, 'host', 'papel vem do uid, não do documento');
  assert.equal(clean.participants[0].name, 'Anfitrião');
  assert.equal(clean.participants[1].role, 'guest');
  assert.equal(clean.participants[1].name, 'Maria');
  assert.ok(!JSON.stringify(clean).includes('@'));
  assert.ok(!JSON.stringify(clean).includes('segredo'));
  assert.equal(party.sanitizeWatchRoom({ hostUid: 'x' }, 'ABCD-EFGH-JKLM'), null);
  assert.equal(party.sanitizeWatchRoom(room(), 'codigo-invalido'), null);
});

test('nome de exibição: e-mail nunca, teto e genérico', () => {
  assert.equal(party.sanitizeDisplayName('a@b.com', 'Convidado'), 'Convidado');
  assert.equal(party.sanitizeDisplayName('  Maria   Silva ', 'Convidado'), 'Maria Silva');
  assert.equal(party.sanitizeDisplayName('', 'Convidado'), 'Convidado');
  assert.equal(party.sanitizeDisplayName('x'.repeat(80), 'Convidado').length, 40);
});

// ── Anfitrião: publish só em ação/heartbeat ──────────────────────────

test('publish: ação publica, reprodução estável não, heartbeat publica', () => {
  const base = {
    previous: state(), previousMediaKey: party.mediaIdentityKey(media),
    local: local(), localMediaKey: party.mediaIdentityKey(media), nowMs: T0 + 1000,
  };
  assert.equal(party.shouldPublishHostState({ ...base, previous: null }).reason, 'initial');
  assert.equal(party.shouldPublishHostState({ ...base, local: local({ positionSec: 601 }) }).publish, false);
  assert.equal(party.shouldPublishHostState({ ...base, local: local({ paused: true, positionSec: 601 }) }).reason, 'play-pause');
  assert.equal(party.shouldPublishHostState({ ...base, local: local({ positionSec: 900 }) }).reason, 'seek');
  assert.equal(party.shouldPublishHostState({ ...base, local: local({ episode: 6, positionSec: 0 }) }).reason, 'episode');
  assert.equal(party.shouldPublishHostState({ ...base, local: local({ serverKey: 'srv_vidara', positionSec: 601 }) }).reason, 'server');
  assert.equal(party.shouldPublishHostState({ ...base, localMediaKey: 'movie:tmdb:7' }).reason, 'media');
  assert.equal(
    party.shouldPublishHostState({ ...base, nowMs: T0 + party.WATCH_PARTY_HEARTBEAT_MS, local: local({ positionSec: 610 }) }).reason,
    'heartbeat',
  );
  // Pausado estável: sem publish até o heartbeat (posição não anda).
  const pausedPrev = state({ paused: true });
  assert.equal(party.shouldPublishHostState({
    ...base, previous: pausedPrev, local: local({ paused: true }), nowMs: T0 + 5000,
  }).publish, false);
});

// ── Convidado: seguir o anfitrião ────────────────────────────────────

test('extrapolação: tocando avança pelo recebimento local, pausado congela, teto na duração', () => {
  assert.equal(party.extrapolatedPosition(state(), T0, T0 + 5000), 605);
  assert.equal(party.extrapolatedPosition(state({ paused: true }), T0, T0 + 5000), 600);
  assert.equal(party.extrapolatedPosition(state({ positionSec: 2699 }), T0, T0 + 60_000), 2700);
});

test('sync: em dia não faz nada; drift corrige com seek; host pausado pausa no ponto', () => {
  assert.deepEqual(decide().actions, []);
  assert.equal(decide().status, 'synced');
  const drift = decide({ local: local({ positionSec: 580 }) });
  assert.deepEqual(drift.actions, [{ type: 'seek', positionSec: 601 }]);
  const paused = decide({
    room: room({ state: state({ paused: true, positionSec: 600 }) }),
    local: local({ positionSec: 610, paused: false }),
  });
  assert.deepEqual(paused.actions, [{ type: 'seek', positionSec: 600 }, { type: 'pause' }]);
  const resume = decide({ local: local({ positionSec: 601, paused: true }) });
  assert.deepEqual(resume.actions, [{ type: 'play' }], 'host controla: convidado pausado retoma');
});

test('sync: cooldown anti-briga com buffering; entrada força tolerância exata', () => {
  const cooling = decide({ local: local({ positionSec: 580 }), lastSeekAtMs: T0 + 1000 - 1000 });
  assert.deepEqual(cooling.actions, [], 'seek recente: espera');
  const joining = decide({ local: local({ positionSec: 599, hasPlayed: false, durationSec: 0 }), forceSync: true });
  assert.deepEqual(joining.actions, [{ type: 'seek', positionSec: 601 }], 'drift de 2s na entrada corrige');
  const joiningClose = decide({ local: local({ positionSec: 600.5 }), forceSync: true });
  assert.deepEqual(joiningClose.actions, [], 'perto o bastante não seeka');
  const joiningRepeat = decide({
    local: local({ positionSec: 500 }), forceSync: true, lastSeekAtMs: T0 + 1000 - 500,
  });
  assert.deepEqual(joiningRepeat.actions, [], 'entrada também tem cooldown (curto), sem metralhadora de seek');
});

test('sync: título/episódio/servidor têm prioridade e dedupe anti-loop', () => {
  const otherTitle = { mediaType: 'movie', tmdbId: 7, title: 'Outro' };
  assert.deepEqual(decide({ localMedia: otherTitle }).actions, [{ type: 'switch-title' }]);
  assert.deepEqual(
    decide({ localMedia: otherTitle, attemptedTitleKey: party.mediaIdentityKey(media) }).actions,
    [],
    'já tentou trocar p/ este título',
  );
  assert.deepEqual(
    decide({ local: local({ episode: 4, positionSec: 10 }) }).actions,
    [{ type: 'switch-episode', season: 2, episode: 5 }],
  );
  assert.deepEqual(
    decide({ local: local({ serverKey: 'srv_vidara', positionSec: 601 }) }).actions,
    [{ type: 'switch-server', serverKey: 'srv_byse' }],
  );
  const attempted = `${party.mediaIdentityKey(media)}:s2e5:srv_byse`;
  assert.deepEqual(
    decide({ local: local({ serverKey: 'srv_vidara', positionSec: 601 }), attemptedServerKey: attempted }).actions,
    [],
    'fallback já levou p/ outro servidor: fica e sincroniza posição',
  );
  assert.deepEqual(
    decide({ local: local({ serverKey: 'srv_vidara', positionSec: 601 }), serverFollowAllowed: false }).actions,
    [],
    'servidor do host sem o conteúdo aqui: mantém o próprio',
  );
});

test('sync: anfitrião ausente não arrasta; sala expirada encerra', () => {
  const stale = decide({
    nowMs: T0 + party.WATCH_PARTY_STALE_MS + 60_000,
    local: local({ positionSec: 100 }),
  });
  assert.deepEqual(stale.actions, []);
  assert.equal(stale.status, 'host-away');
  const expired = decide({ room: room({ expiresAtMs: T0 - 1 }) });
  assert.equal(expired.status, 'expired');
  assert.deepEqual(expired.actions, []);
});

test('servidor quando possível: elegível + evidência de conteúdo', () => {
  const base = {
    hostServerKey: 'srv_byse', localServerKey: 'srv_vidara',
    eligibleServerKeys: ['srv_byse', 'srv_vidara'], hintsVerified: false,
  };
  assert.equal(party.canFollowServer(base), true, 'sem evidência: tenta, fallback protege');
  assert.equal(party.canFollowServer({ ...base, eligibleServerKeys: ['srv_vidara'] }), false, 'bloqueado/inexistente');
  assert.equal(party.canFollowServer({ ...base, healthState: 'unavailable' }), false);
  assert.equal(party.canFollowServer({ ...base, hintsVerified: true, hintListed: false }), false, 'verificado sem conteúdo');
  assert.equal(party.canFollowServer({ ...base, hintsVerified: true, hintListed: true }), true);
  assert.equal(party.canFollowServer({ ...base, hintsVerified: true, hintListed: false, healthState: 'available' }), true);
  assert.equal(party.canFollowServer({ ...base, localServerKey: 'srv_byse' }), false, 'já está nele');
});

// ── Wiring: modal/App/regras, sem spinner novo ───────────────────────

test('wiring: modal com prop opcional + painel; App consome ?party=', () => {
  const modal = read('src/components/VideoPlayerModal.tsx');
  assert.match(modal, /initialPartyCode\?: string/);
  assert.match(modal, /<WatchPartyPanel party=\{watchParty\} ui=\{watchPartyUi\} \/>/);
  // Botão na fileira superior da skin, não overlay sobre o X.
  assert.match(modal, /topBarExtra=\{!isMiniPlayer && !isNativePiP \? <WatchPartyTopButton party=\{watchParty\} ui=\{watchPartyUi\} \/> : undefined\}/);
  assert.match(modal, /useWatchParty\(\{/);
  const app = read('src/App.tsx');
  assert.match(app, /parsePartyCodeFromSearch\(window\.location\.search\)/);
  assert.match(app, /initialPartyCode=\{playerModal\.partyCode\}/);
  const panel = read('src/components/player/WatchPartyPanel.tsx');
  assert.ok(!panel.includes('animate-spin'), 'sem spinner novo');
  assert.match(panel, /Criar sala/);
  assert.match(panel, /Copiar código/);
  assert.match(panel, /Copiar link/);
  assert.match(panel, /Sair da sala|Encerrar sala/);
  // Geometria do botão = vizinhos da barra superior (44px, ícone 20/24).
  assert.match(panel, /WatchPartyTopButton/);
  assert.match(panel, /min-h-\[44px\] min-w-\[44px\][^"]*rounded-full hover:bg-white\/10/);
  assert.match(panel, /<Users className="w-5 h-5 sm:w-6 sm:h-6 stroke-\[1\.8\]/);
  assert.ok(!panel.includes('min-h-[36px]'), 'sem pílula desalinhada');
  const topBar = read('src/components/player/SkinTopBar.tsx');
  assert.match(topBar, /extraRight\?: React\.ReactNode/);
  assert.ok(topBar.indexOf('{extraRight}') < topBar.indexOf('onToggleFullscreen();'), 'botão antes do fullscreen/X');
});

test('regras: get sem list, host escreve estado, convidado só a própria entrada', () => {
  const rules = read('firestore.rules');
  assert.match(rules, /match \/watch_rooms\/\{code\}/);
  assert.match(rules, /allow list: if false;/);
  assert.match(rules, /resource\.data\.hostUid == request\.auth\.uid/);
  assert.match(rules, /affectedKeys\(\)\.hasOnly\(\["participants"\]\)/);
  assert.match(rules, /state\.rev > resource\.data\.state\.rev/);
  assert.match(rules, /participants\.size\(\) <= 20/);
  const partyRules = rules.slice(rules.indexOf('match /watch_rooms'), rules.indexOf('match /system_settings'));
  assert.ok(!/email|senha/.test(partyRules.replace(/e-mail\/senha nunca entram/, '')), 'sala sem e-mail/senha nas regras');
});

test('glue: Firestore realtime, sem e-mail no payload, degrada com erro tipado', () => {
  const glue = read('src/services/watchParty.ts');
  assert.match(glue, /onSnapshot\(/);
  assert.match(glue, /getRandomValues/);
  assert.ok(!/currentUser\.email|user\.email/.test(glue), 'e-mail nunca entra na sala');
  const hook = read('src/hooks/useWatchParty.ts');
  assert.match(hook, /decideGuestSync\(/);
  assert.match(hook, /shouldPublishHostState\(/);
});

test('chat: sanitização limita tamanho e remove controle', () => {
  assert.equal(party.sanitizeChatText('  oi sala  '), 'oi sala');
  assert.equal(party.sanitizeChatText('a\u0000b\u001fc'), 'abc');
  assert.equal(party.sanitizeChatText('x'.repeat(600)).length, party.WATCH_PARTY_CHAT_MAX_CHARS);
  assert.equal(party.sanitizeChatText('   '), '');
  assert.equal(party.sanitizeChatText(42), '');
});

test('chat: mensagem inválida é descartada, nome nunca é e-mail', () => {
  assert.equal(party.sanitizeChatMessage('id1', { uid: '', text: 'oi' }), null);
  assert.equal(party.sanitizeChatMessage('id1', { uid: 'u1', text: '  ' }), null);
  const msg = party.sanitizeChatMessage('id1', {
    uid: 'u1', name: 'alguem@exemplo.com', text: 'oi', createdAt: { seconds: 1700000000 },
  });
  assert.equal(msg.name, 'Convidado');
  assert.equal(msg.createdAtMs, 1700000000000);
});

test('chat: ordenação antiga->nova, dedupe e janela limitada', () => {
  const mk = (id, at) => ({ id, uid: 'u', name: 'N', text: id, createdAtMs: at });
  const ordered = party.orderChatMessages([mk('c', 3), mk('a', 1), mk('b', 2), mk('b', 0)]);
  assert.deepEqual(ordered.map((m) => m.id), ['a', 'b', 'c']);
  const many = Array.from({ length: 80 }, (_, i) => mk(`m${i}`, i + 1));
  const windowed = party.orderChatMessages(many);
  assert.equal(windowed.length, party.WATCH_PARTY_CHAT_HISTORY_LIMIT);
  assert.equal(windowed[0].id, 'm30');
  // Pendente (sem timestamp) vai pro fim, não some.
  assert.equal(party.orderChatMessages([mk('p', 0), mk('a', 1)]).at(-1).id, 'p');
});

test('chat: anti-spam por intervalo mínimo e texto vazio', () => {
  assert.equal(party.canSendChatMessage({ text: 'oi', nowMs: 1000, lastSentAtMs: 0 }).ok, true);
  const fast = party.canSendChatMessage({ text: 'oi', nowMs: 1200, lastSentAtMs: 1000 });
  assert.equal(fast.ok, false);
  assert.equal(fast.reason, 'too-fast');
  assert.equal(party.canSendChatMessage({ text: 'oi', nowMs: 2000, lastSentAtMs: 1000 }).ok, true);
  assert.equal(party.canSendChatMessage({ text: '  ', nowMs: 2000, lastSentAtMs: 0 }).reason, 'empty');
});

test('chat: regras só participante, campos fechados, imutável', () => {
  const rules = read('firestore.rules');
  assert.match(rules, /match \/messages\/\{messageId\}/);
  assert.match(rules, /request\.auth\.uid in partyRoom\(\)\.participants/);
  assert.match(rules, /hasOnly\(\["uid", "name", "text", "createdAt", "expiresAt"\]\)/);
  assert.match(rules, /request\.resource\.data\.text\.size\(\) <= 500/);
  assert.match(rules, /allow update, delete: if false;/);
  assert.match(rules, /match \/system_settings\/\{docId\}/);
  const glue = read('src/services/watchParty.ts');
  assert.match(glue, /subscribeWatchChat/);
  assert.match(glue, /orderBy\("createdAt", "desc"\)/);
});
