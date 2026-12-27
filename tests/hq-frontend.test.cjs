/**
 * HQ frontend: contrato com /api/hq/*, trial de 30 min (banner,
 * ativação, contagem, expiração fecha leitor + card Plus), Kids
 * fora, progresso escopado por uid+perfil e leitor.
 * Progresso é simulado de verdade (helper puro via esbuild);
 * o resto é trava estática do contrato combinado com o backend.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf-8');

async function loadProgress() {
  const output = await esbuild.build({
    stdin: {
      contents: "export * from './src/services/hqProgress';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-hq-progress.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

async function loadZoomHelper() {
  const output = await esbuild.build({
    stdin: {
      contents: "export * from './src/services/hqReaderZoom';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const filename = path.join(root, 'tests/virtual-hq-reader-zoom.cjs');
  const compiled = new Module(filename, module);
  compiled.filename = filename;
  compiled.paths = module.paths;
  compiled._compile(output.outputFiles[0].text, filename);
  return compiled.exports;
}

function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('progresso: chave escopa uid + perfil e não mistura contas/perfis', async () => {
  const progress = await loadProgress();
  const storage = fakeStorage();
  const entry = {
    seriesId: 's1', seriesName: 'Série', chapterId: 'c1', chapterName: 'Capítulo 1',
    page: 4, pageCount: 20, updatedAt: 100, completed: false,
  };
  progress.upsertHqProgress(storage, 'uid-a', 'perfil-1', entry);
  assert.equal(progress.readHqProgress(storage, 'uid-a', 'perfil-1').s1.page, 4);
  assert.deepEqual(progress.readHqProgress(storage, 'uid-a', 'perfil-2'), {}, 'outro perfil não vê');
  assert.deepEqual(progress.readHqProgress(storage, 'uid-b', 'perfil-1'), {}, 'outra conta não vê');
  assert.notEqual(
    progress.hqProgressStorageKey('uid-a', 'perfil-1'),
    progress.hqProgressStorageKey('uid-a', 'perfil-2'),
  );
});

test('progresso: continuar lendo ordena, exclui concluído e clampa página', async () => {
  const progress = await loadProgress();
  const storage = fakeStorage();
  progress.upsertHqProgress(storage, 'u', 'p', {
    seriesId: 'velha', seriesName: 'Velha', chapterId: 'c1', chapterName: 'C1',
    page: 1, pageCount: 10, updatedAt: 10, completed: false,
  });
  progress.upsertHqProgress(storage, 'u', 'p', {
    seriesId: 'nova', seriesName: 'Nova', chapterId: 'c2', chapterName: 'C2',
    page: 99, pageCount: 10, updatedAt: 20, completed: false,
  });
  const store = progress.readHqProgress(storage, 'u', 'p');
  assert.equal(store.nova.page, 9, 'página clampada na última');
  assert.equal(store.nova.completed, true, 'última página conclui');
  const list = progress.listHqContinueReading(store);
  assert.deepEqual(list.map((e) => e.seriesId), ['velha'], 'concluído sai do continuar lendo');
  storage.setItem(progress.hqProgressStorageKey('u', 'p'), '{quebrado');
  assert.deepEqual(progress.readHqProgress(storage, 'u', 'p'), {}, 'storage quebrado não derruba');
});

test('contrato: endpoints HQ, debounce, paginação e stale', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /fetchHq<HqHomeResponse>\("\/api\/hq\/home"\)/);
  assert.match(page, /\/api\/hq\/publisher\/\$\{PUBLISHER_IDS\[tab\]\}\?offset=\$\{offset\}&limit=\$\{PAGE_LIMIT\}/);
  assert.match(page, /\/api\/hq\/search\?q=\$\{encodeURIComponent\(term\)\}/);
  assert.match(page, /\/api\/hq\/series\/\$\{encodeURIComponent\(String\(item\.id\)\)\}/);
  assert.match(page, /\/api\/hq\/chapter\/\$\{encodeURIComponent\(String\(chapterId\)\)\}\/ticket/);
  assert.match(page, /\}, 350\);/, 'busca com debounce de 350ms');
  assert.match(page, /Carregar mais/, 'paginação por carregar mais');
  assert.match(page, /home\?\.stale/, 'aviso stale discreto');
  assert.match(page, /Novidades/);
  assert.match(page, /Mais lidos/);
  assert.match(page, /"marvel" \? "Marvel" : "DC"/, 'abas Marvel/DC');
  assert.match(page, /SkeletonCards/, 'skeleton de carregamento');
  assert.match(page, /Tentar de novo/, 'erro com retry');
});

test('gate: clique em ler vai ao servidor (sem gate local); 403 fecha leitor e abre card Plus', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /usePlusFeatureGate\(\{/);
  assert.match(page, /icon: "book"/);
  assert.doesNotMatch(page, /guard\(\(\) => requestChapter/, 'gate local não bloqueia o clique: servidor decide/teste ativa');
  assert.match(page, /void requestChapter\(chapterId, coverUrl, fallback\)/, 'clique em ler pede ticket direto');
  assert.match(page, /user\.getIdToken\(\)/, 'Firebase ID token');
  assert.match(page, /Authorization: `Bearer \$\{token\}`/);
  assert.match(page, /method: "POST"/);
  assert.match(page, /error\.status === 403[\s\S]{0,600}setReader\(null\)[\s\S]{0,400}openOffer\(\)/, '403 fecha o leitor e abre card Plus');
  assert.match(page, /HQ_GENERAL_TRIAL_AVAILABLE/, 'pessoa nova vê o caminho do teste geral, sem card Plus');
  assert.match(page, /error\.status === 401/, '401 honesto');
  assert.match(page, /error\.status === 404/, '404 honesto');
  assert.match(page, /error\.status === 503/, '503 honesto');
  const gate = read('src/components/PlusDownloadGate.tsx');
  assert.match(gate, /icon: "download" \| "book"/, 'gate estendido sem quebrar download');
  assert.match(gate, /DOWNLOAD_COPY[\s\S]*icon: "download"/, 'copy de download intacta');
  assert.match(gate, /useDownloadPlanGate/, 'hook de download segue existindo');
});

test('indisponível honesto: capítulo não legível nunca abre', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /chapter\.readable === true && selectedSeries\.available !== false/);
  assert.match(page, /disabled=\{!readable \|\| openingChapter\}/);
  assert.match(page, /Indisponível/);
  assert.match(page, /pages\.length === 0[\s\S]{0,120}sem páginas legíveis/, 'ticket sem páginas não finge leitura');
});

test('leitor: vertical, preload 3, zoom 1-3x, observer, teclado, anterior/próximo', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /new IntersectionObserver/, 'página atual via IntersectionObserver');
  assert.match(page, /currentPage \+ 3/, 'preload das próximas 3');
  assert.match(page, /Math\.min\(3, Math\.max\(1, value\)\)/, 'zoom limitado 1-3x');
  assert.match(page, /now - last\.at < 320/, 'zoom toque duplo/clique duplo via handleTap');
  assert.match(page, /event\.touches\.length !== 2/, 'zoom pinça');
  assert.match(page, /"PageDown"/, 'TV/teclado rola leitor');
  assert.match(page, /event\.key === "Escape"/, 'Esc fecha');
  assert.match(page, /previousChapterId/);
  assert.match(page, /nextChapterId/);
  assert.match(page, /Recarregar página/, 'erro por página com retry');
  assert.match(page, /Continuar lendo/);
  assert.match(page, /--pi-safe-top/, 'safe-area no leitor/página');
  assert.doesNotMatch(page, /downloadChapter|offlineChapter|baixarCapitulo/i, 'sem offline/download de HQ');
});

test('kids fora: nav/acesso escondidos, redirect home e defesa na página', () => {
  const app = read('src/App.tsx');
  assert.match(app, /'comics'/, "view 'comics'");
  assert.match(app, /const ComicsPage = lazyWithRetry/, 'ComicsPage lazy');
  assert.match(app, /requestedState\.type === 'comics' && kidsLiveRef\.current/, 'navegar pra comics no kids volta home');
  assert.match(app, /activeProfile\.kind === 'kids' && viewState\.type === 'comics'[\s\S]{0,120}navigateTo\(\{ type: 'home' \}, true\)/, 'trocar pra kids em comics volta home');
  const kidsGuards = app.match(/activeProfile\.kind !== 'kids'/g) || [];
  assert.ok(kidsGuards.length >= 4, `desktop/mobile/render/footer escondem no kids (${kidsGuards.length})`);
  assert.match(app, /profileId=\{activeProfile\.id\}/);
  assert.match(app, /isKids=\{activeProfile\.kind === 'kids'\}/);
  assert.match(app, /label: "Quadrinhos", type: "comics"/, 'footer link');
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /if \(isKids\) return null;/, 'defesa na própria página');
  assert.match(page, /if \(isKids\) return;/, 'sem fetch no kids');
});

test('performance: publisher paralelo à home (ids 3/1), card memo e capa priorizada', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /const PUBLISHER_IDS: Record<PublisherTab, number> = \{ marvel: 3, dc: 1 \}/, 'ids conhecidos Marvel=3/DC=1');
  assert.doesNotMatch(page, /if \(isKids \|\| !home\) return;/, 'publisher não espera a home');
  assert.doesNotMatch(page, /findPublisher/, 'sem descoberta de id via home');
  assert.match(page, /publisherInflightRef/, 'dedupe de busca da editora');
  assert.match(page, /const ComicCard = React\.memo\(function ComicCard/, 'ComicCard memoizado');
  assert.match(page, /const ComicRow = React\.memo\(function ComicRow/, 'ComicRow memoizada');
  // Fileira não corta à esquerda: scroll-padding igual ao padding em cada
  // breakpoint, senão o snap-start rola o px pra fora (print PC do Near).
  assert.match(page, /snap-x snap-proximity[^"]*px-4[^"]*scroll-px-4[^"]*sm:px-6 sm:scroll-px-6[^"]*lg:px-10 lg:scroll-px-10/, 'ComicRow com scroll-px = px');
  assert.match(page, /fetchPriority=\{priority \? "high" : "low"\}/, 'fetchPriority nas capas');
  assert.match(page, /decoding="async"/, 'decoding async');
  assert.match(page, /loading=\{priority \? "eager" : "lazy"\}/, 'primeiras capas eager, resto lazy');
  assert.match(page, /priority=\{index < 6\}/, 'prioridade só pros primeiros cards');
  assert.match(page, /content-visibility:auto/, 'cards fora da tela não renderizam');
  // Grade da editora renderiza fora do ramo da home: home lenta/erro não segura a Marvel.
  assert.match(page, /homeLoading && !home[\s\S]*Quadrinhos por editora/, 'editora independente da home');
  assert.doesNotMatch(page, /!activePublisher \?/, 'sem gate de editora vindo da home');
});

test('trial 30min: banner por estado do servidor, quero ver ativa, pessoa nova ativa teste geral', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /fetchHq<HqTrialStatus & \{ success: true \}>\("\/api\/hq\/trial\/status"/, 'status consultado sem ativar');
  assert.match(page, /fetchHq<HqTrialStatus & \{ success: true \}>\("\/api\/hq\/trial\/activate"/, 'quero ver ativa no servidor');
  assert.match(page, /Quero ver — testar 30 minutos/, 'botão da vitrine');
  assert.match(page, /testar a leitura por 30 minutos, uma vez/, 'banner avisa que é uma vez');
  assert.match(page, /kind === "hq-trial-available"/);
  assert.match(page, /trialStatus\.kind === "general-trial-available" && \([\s\S]{0,900}activateGeneralTrial/, 'pessoa nova ativa o teste geral');
  assert.match(page, /import \{ startTrial \} from "\.\.\/hooks\/useSubscription"/, 'teste geral pelo fluxo existente');
  assert.match(page, /kind === "trial-disabled"/, 'admin desligou: banner honesto');
  assert.match(page, /kind !== "plus" && trialStatus\.kind !== "vitalicio"/, 'Plus/vitalício não vê banner de teste');
  assert.match(page, /Teste ativo até às/, 'janela ativa mostra horário');
  assert.match(page, /formatRemaining\(trialStatus\.accessUntil, nowMs\)/, 'contagem regressiva no banner');
});

test('trial 30min: leitor conta o tempo, expiração fecha e pergunta assinar', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /accessUntil: data\.access\?\.accessUntil \?\? null/, 'sessão guarda o fim da janela do ticket');
  assert.match(page, /teste: restam \{formatRemaining\(session\.accessUntil, nowMs\)\}/, 'contagem no cabeçalho do leitor');
  assert.match(page, /window\.setTimeout\(expire, delay\)/, 'timer no fim da janela');
  assert.match(page, /const expire = \(\) => \{[\s\S]{0,200}setReader\(null\);[\s\S]{0,120}openOffer\(\);/, 'expirou: fecha leitor + card Plus');
  assert.match(page, /Seu teste de 30 minutos de leitura acabou/, 'aviso de fim da janela HQ');
  assert.match(page, /Seu teste grátis de 30 minutos acabou/, 'aviso de fim do teste geral');
  assert.match(page, /data\.access\?\.activatedNow/, 'ativação pelo clique em ler é avisada');
});

test('trial 30min: popup quero ver ativa no servidor e admin controla o teste', () => {
  const popup = read('src/components/AppPopup.tsx');
  assert.match(popup, /fetch\("\/api\/hq\/trial\/activate"/, 'clique do popup ativa a janela');
  assert.match(popup, /onOpenComics\?\.\(\)/, 'e navega pra vitrine');
  const admin = read('src/components/admin/AdminHqControl.tsx');
  assert.match(admin, /trialEnabled: boolean/, 'status do painel traz o teste');
  assert.match(admin, /\{ trialEnabled: !status\.trialEnabled \}/, 'toggle grava trialEnabled');
  assert.match(admin, /Teste de 30 minutos dos quadrinhos/, 'rótulo do controle');
  assert.match(admin, /Desligar teste|Desligado: ninguém ativa o teste/, 'semântica do desligar explicada');
});

test('continuar lendo: card contido no mobile, capítulo quebra sem cortar', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /aria-label="Continuar lendo"[\s\S]*grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3/, 'grade 1 coluna contida');
  assert.match(page, /min-h-24 w-full min-w-0 max-w-full items-center gap-3 overflow-hidden/, 'card nunca passa da tela');
  assert.match(page, /\{entry\.chapterName\}\s*<\/span>\s*<span className="mt-0\.5 block text-xs text-neutral-500">\s*Página \{entry\.page \+ 1\} de \{entry\.pageCount\}/, 'capítulo e página em linhas próprias');
  assert.doesNotMatch(page, /block truncate text-xs text-neutral-400">\s*\{entry\.chapterName\}/, 'sem truncate cortando capítulo');
  assert.match(page, /mt-2 block h-1\.5 w-full overflow-hidden/, 'progresso dentro do card');
  assert.match(page, /grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3/, 'lista de capítulos irmã contida');
});

test('continuar lendo: remover item e limpar histórico só da seção/perfil', async () => {
  const progress = await loadProgress();
  const storage = fakeStorage();
  const mk = (seriesId, updatedAt) => progress.upsertHqProgress(storage, 'u', 'p', {
    seriesId, seriesName: seriesId, chapterId: `${seriesId}-c1`, chapterName: 'C1',
    page: 1, pageCount: 10, updatedAt, completed: false,
  });
  mk('hq-1', 1); mk('manga:um', 2); mk('hq-2', 3);
  progress.upsertHqProgress(storage, 'u', 'outro', {
    seriesId: 'hq-1', seriesName: 'hq-1', chapterId: 'c', chapterName: 'C1',
    page: 1, pageCount: 10, updatedAt: 1, completed: false,
  });
  let store = progress.removeHqProgress(storage, 'u', 'p', 'hq-1');
  assert.deepEqual(Object.keys(store).sort(), ['hq-2', 'manga:um'], 'remove só o item');
  store = progress.clearHqProgress(storage, 'u', 'p', (e) => !e.seriesId.startsWith('manga:'));
  assert.deepEqual(Object.keys(store), ['manga:um'], 'limpar quadrinhos não toca mangás');
  assert.ok(progress.readHqProgress(storage, 'u', 'outro')['hq-1'], 'outro perfil intacto');
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /Limpar histórico/, 'botão limpar histórico');
  assert.match(page, /Remover \$\{entry\.seriesName\} do Continuar lendo/, 'remover por item');
  assert.match(page, /<ConfirmModal/, 'confirmação antes de apagar');
  assert.match(page, /sectionOfEntry\(entry\) === section/, 'limpeza escopada na seção (kind persistido manda)');
});

test('spinner só no item clicado (continuar lendo e capítulos)', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /openingChapterId, setOpeningChapterId\] = useState<string \| null>\(null\)/);
  assert.match(page, /setOpeningChapterId\(String\(chapterId\)\)/, 'guarda o id clicado');
  assert.match(page, /openingChapterId === String\(entry\.chapterId\) \? <Loader2/, 'spinner só no card clicado');
  assert.match(page, /openingChapterId === String\(chapter\.id\) \? <Loader2/, 'spinner só no capítulo clicado');
  assert.doesNotMatch(page, /\{openingChapter \? <Loader2/, 'booleano global não acende todos');
});

test('leitor horizontal: folha, swipe, bordas, teclado e modo persistente', async () => {
  const progress = await loadProgress();
  const storage = fakeStorage();
  assert.equal(progress.readHqReaderMode(storage, 'u', 'p'), 'vertical', 'padrão vertical');
  progress.writeHqReaderMode(storage, 'u', 'p', 'horizontal');
  assert.equal(progress.readHqReaderMode(storage, 'u', 'p'), 'horizontal');
  assert.equal(progress.readHqReaderMode(storage, 'u', 'outro'), 'vertical', 'modo por perfil');
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /aria-label="Leitura horizontal, virando a folha"/);
  assert.match(page, /aria-pressed=\{mode === "horizontal"\}/);
  assert.match(page, /writeHqReaderMode\(window\.localStorage, session\.uid, session\.profileId, next\)/, 'escolha persistente');
  assert.match(page, /pi-hq-page-next/, 'transição de folha pra frente');
  assert.match(page, /pi-hq-page-prev/, 'transição de folha pra trás');
  assert.match(page, /onPointerMove/, 'swipe acompanha o dedo');
  assert.match(page, /Math\.abs\(dx\) > 56/, 'limiar do swipe');
  assert.match(page, /aria-label="Próxima página"/, 'borda/botão próxima página');
  assert.match(page, /modeRef\.current === "horizontal" && zoomRef\.current <= 1/, 'setas viram folha no horizontal');
  assert.match(page, /currentPage - 1, currentPage \+ 1, currentPage \+ 2/, 'preload dos dois lados');
  const css = read('src/index.css');
  assert.match(css, /@keyframes pi-hq-page-next/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{\s*\.pi-hq-page-next, \.pi-hq-page-prev \{ animation: none; \}/, 'movimento reduzido desliga a folha');
});

test('pinça dois dedos: listener não passivo nos dois modos', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /root\.addEventListener\("touchmove", onTouchMove, \{ passive: false \}\)/, 'touchmove não passivo');
  assert.match(page, /event\.touches\.length !== 2 \|\| !pinchRef\.current/, 'pinça só com dois dedos');
  assert.match(page, /pinch\.zoom \* \(distance\(event\.touches\) \/ pinch\.distance\)/, 'zoom pela razão da pinça');
  assert.match(page, /gesturestart/, 'Safari não rouba o gesto');
  assert.doesNotMatch(page, /pinch-zoom/, 'browser não dá zoom na página inteira');
});

test('zoom focal: ponto entre os dedos fica entre os dedos, onde quer que estejam', async () => {
  const page = read('src/pages/ComicsPage.tsx');
  // Foco capturado como fração do conteúdo exibido e aplicado no
  // layout novo (useLayoutEffect), nunca em rAF sobre o layout
  // velho — era o scroll clampado no máximo antigo grudando o zoom
  // no canto. Centro é o atual dos dedos, não o do início do gesto.
  assert.match(page, /focal: captureFocalAt\(centerX, centerY\)/, 'foco nasce entre os dedos');
  // Arrasto do swipe não conta duas vezes: focalRect devolve o
  // conteúdo sem dragX, então a captura desconta o dragX do centro
  // (centro está sobre o conteúdo arrastado; alvo do apply é o
  // centro de tela pós-snap).
  assert.match(page, /const captureFocalAt = useCallback\(\(clientX: number, clientY: number\) => \{[\s\S]*?captureFocalPoint\(focalRect\(\), clientX - dragOffset, clientY\)/, 'captura desconta o arrasto do centro');
  assert.match(page, /const focal = captureFocalAt\(clientX, clientY\);/, 'toque duplo/botões na mesma convenção');
  assert.match(page, /useLayoutEffect\(\(\) => \{\s*const pending = pendingFocalRef\.current;/, 'foco aplica depois do layout novo');
  assert.match(page, /centerX: \(event\.touches\[0\]\.clientX \+ event\.touches\[1\]\.clientX\) \/ 2/, 'centro atual dos dedos');
  assert.doesNotMatch(page, /requestAnimationFrame\(\(\) => \{\s*root\.scrollLeft/, 'sem rAF sobre layout velho');
  assert.match(page, /\[overflow-anchor:none\]/, 'âncora do browser não briga com o foco');
  assert.match(page, /displayedImageRect\(box, img\.naturalWidth, img\.naturalHeight\)/, 'letterbox fora da conta no horizontal');
  assert.ok((page.match(/min\(\$\{zoom \* 100\}%, \$\{zoom \* 920\}px\)/g) || []).length >= 2, 'largura contínua nos dois modos, sem salto do teto');
  assert.doesNotMatch(page, /maxWidth: zoom/, 'teto de 920px não some ao passar de 100%');
  assert.match(page, /zoomAtPoint\(effectiveZoom\(\) > 1 \? 1 : 2, x, y\)/, 'toque duplo foca onde tocou');
  assert.match(page, /zoomBy\(0\.25\)/, 'botão/teclado focam no centro da tela');

  // Geometria de verdade: captura num retângulo, layout dobra com
  // padding/margem novos, delta recoloca o ponto sob os dedos.
  const zoomHelper = await loadZoomHelper();
  const before = { left: 8, top: 124, width: 396, height: 594 };
  const focal = zoomHelper.captureFocalPoint(before, 300, 500);
  assert.ok(Math.abs(focal.fx - (300 - 8) / 396) < 1e-9);
  assert.ok(Math.abs(focal.fy - (500 - 124) / 594) < 1e-9);
  // Zoom 2x: conteúdo dobra, topo segue no padding fixo (124) e a
  // margem de centralização some — o retângulo medido já traz isso.
  const after = { left: 8, top: 124, width: 792, height: 1188 };
  const delta = zoomHelper.focalScrollDelta(after, focal, 300, 500);
  const pointAfterScroll = {
    x: after.left + focal.fx * after.width - delta.dx,
    y: after.top + focal.fy * after.height - delta.dy,
  };
  assert.ok(Math.abs(pointAfterScroll.x - 300) < 1e-9, 'ponto volta pra baixo dos dedos (x)');
  assert.ok(Math.abs(pointAfterScroll.y - 500) < 1e-9, 'ponto volta pra baixo dos dedos (y)');
  // Dedos andaram durante a pinça: o ponto acompanha o centro novo.
  const moved = zoomHelper.focalScrollDelta(after, focal, 340, 460);
  assert.ok(Math.abs(after.left + focal.fx * after.width - moved.dx - 340) < 1e-9, 'pan de dois dedos acompanha');
  // Swipe em andamento (dragX=80): retângulo sem arrasto left=8,
  // dedos em 300 sobre o conteúdo arrastado (left visual 88). A
  // fração capturada com o centro descontado é a do ponto real sob
  // os dedos — sem desconto, focava 80/396 ao lado.
  const dragFocal = zoomHelper.captureFocalPoint(before, 300 - 80, 500);
  assert.ok(Math.abs(dragFocal.fx - (300 - 88) / 396) < 1e-9, 'dragX não conta duas vezes no foco');
  // Letterbox: imagem 2:3 numa folha mais alta centra com sobra.
  const shown = zoomHelper.displayedImageRect({ left: 8, top: 124, width: 396, height: 650 }, 800, 1200);
  assert.equal(shown.width, 396);
  assert.equal(shown.height, 594);
  assert.equal(shown.top, 124 + 28);
  assert.deepEqual(
    zoomHelper.displayedImageRect({ left: 0, top: 0, width: 100, height: 100 }, 0, 0),
    { left: 0, top: 0, width: 100, height: 100 },
    'sem tamanho natural, caixa inteira',
  );
  assert.equal(zoomHelper.captureFocalPoint(null, 10, 10), null);
  assert.deepEqual(zoomHelper.focalScrollDelta(null, focal, 0, 0), { dx: 0, dy: 0 });
});

test('imersivo: status bar some lendo, controles voltam no toque', () => {
  const page = read('src/pages/ComicsPage.tsx');
  assert.match(page, /import \{ StatusBar \} from "\.\.\/utils\/statusBar"/);
  assert.match(page, /Capacitor\.isNativePlatform\(\)\) \{\s*void StatusBar\.hide\(\)/, 'app instalado esconde status bar ao ler');
  assert.match(page, /StatusBar\.show\(\)/, 'status bar volta ao fechar');
  // Sem botão de tela cheia: o leitor já entra imersivo (status bar
  // e nav global somem, controles somem sozinhos). O botão antigo
  // era morto no app instalado — o Capacitor cancela
  // requestFullscreen de elemento na hora — e foi removido com o
  // código morto junto, por decisão do dono.
  assert.doesNotMatch(page, /toggleFullscreen|requestFullscreen|fullscreenElement|Maximize|Minimize/, 'sem botão/código de tela cheia');
  assert.doesNotMatch(page, /aria-label=\{[^}]*"Tela cheia"/, 'sem botão tela cheia no cabeçalho');
  assert.match(page, /setControlsVisible\(false\), 3500/, 'controles somem sozinhos');
  assert.match(page, /Toque simples: controles somem\/voltam/, 'toque traz controles de volta');
});

test('leitor imersivo: nav global some e topo desce do furo da câmera', () => {
  const page = read('src/pages/ComicsPage.tsx');
  const app = read('src/App.tsx');
  assert.match(page, /onReaderOpenChangeRef\.current\?\.\(Boolean\(reader\)\)/, 'avisa App ao abrir/fechar');
  assert.match(page, /useEffect\(\(\) => \(\) => onReaderOpenChangeRef\.current\?\.\(false\), \[\]\)/, 'desmontar restaura nav');
  assert.match(app, /onReaderOpenChange=\{setHqReaderOpen\}/);
  assert.ok((app.match(/!hqReaderOpen/g) || []).length >= 3, 'header desktop, topo mobile e bottom nav somem lendo');
  assert.match(page, /max\(var\(--pi-safe-top, 0px\), env\(safe-area-inset-top, 0px\), 2\.25rem\)/, 'piso anti-furo mesmo com status bar oculta');
  assert.ok((page.match(/paddingTop: `calc\(5\.5rem \+ \$\{readerTopInset\}\)`/g) || []).length >= 2, 'vertical e horizontal reservam o topo');
});
