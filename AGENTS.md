# Diretrizes e Regras do Repositório (Play Infinity)

> **ATENÇÃO PARA TODOS OS AGENTES DE IA (Antigravity, Claude, Copilot, Gemini, etc.):**
> Este arquivo define restrições arquiteturais e de produto mandatória para este projeto. Leia com atenção antes de implementar qualquer alteração relacionada a streaming, players ou servidores de vídeo.

---

## 1. Política Estrita de Servidores de Vídeo (VOD: Filmes, Séries e Animes)

1. **Reprodutores Homologados:**
   Qualquer reprodutor de vídeo que **NÃO** constar na lista negra abaixo pode ser utilizado, adicionado ou testado, desde que homologado pelo dono do projeto.
   Atualmente homologados:
   - **BYSE:** integração própria same-origin autorizada explicitamente pelo dono em 23/10/2026; sem iframe externo do provedor.
   - **WatchPlayer Oficial:** `https://v1.watchplay.shop/...`
   - **VIP Player Dublado PT-BR:** `/api/myembed-stream?id=...`

2. **Proibição Absoluta de Servidores Alternativos (Lista Negra)**
   - **É ESTRITAMENTE PROIBIDO** reintroduzir ou sugerir servidores alternativos como:
     - `Superflix` / `sfapi`
     - `EmbedPlay`
     - `Videasy`
     - `VidLink`
     - `AutoEmbed`
     - `Consumet` / `AnimeFire` (iframes externos não-oficiais)
     - `Starflix` / `Startflix` / `painel-aso.sbs`
     - `Pomfy`
   - **Consulte sempre o arquivo:** [`src/data/serverBlacklist.ts`](./src/data/serverBlacklist.ts).
   - Qualquer domínio, rota ou provedor que conste na lista negra **JAMAIS** deve ser reativado ou reintroduzido no catálogo.

3. **Seletor de Servidores Homologados**
   - O seletor de servidores no reprodutor deve conter exclusivamente os provedores homologados que não estão na lista negra.

4. **Prioridade Mandatória para Conteúdo em Português (Dublado PT-BR / Nacional):**
   - Toda lógica de extração, seleção de servidores, resolução de opções e fallbacks de áudio deve priorizar estritamente opções em **Português do Brasil (Dublado PT-BR)** ou conteúdos nacionais.
   - Opções com áudio original/legendado só devem ser utilizadas caso não exista nenhuma fonte dublada PT-BR disponível nos provedores homologados.
   - Qualquer provedor ou fonte que forneça apenas áudio estrangeiro sem versão em português deve receber a menor prioridade ou ser descartado em favor de fontes com dublagem PT-BR.

---

## 2. Estabilidade do Localhost e Observador de Arquivos (Vite)

- Arquivos em tempo de execução (como banco de dados local `data/*.json`, relatórios em `scratch/`, arquivos temporários `.tmp` e logs) **nunca devem ser observados pelo Vite** (`server.watch.ignored`).
- A gravação desses arquivos não pode causar reloads de página (`[vite] page reload`) enquanto o usuário assiste a um conteúdo.

---

## 3. Conformidade e Verificação Obrigatória

- Ao modificar qualquer componente de player (`VideoPlayerModal.tsx`, `NetflixPlayerSkin.tsx`, `LivePlayerModal.tsx`), execute sempre a validação com `npx tsc --noEmit` antes de concluir a tarefa.
- **PROIBIÇÃO DE TESTE PREMATURO:** NUNCA diga que uma tarefa "está pronta" ou peça para o usuário "testar agora" se você ainda tiver comandos de validação, testes ou processos rodando em segundo plano (background tasks). Você **DEVE** aguardar a conclusão do seu próprio teste/processo e verificar o resultado antes de dar o aval de conclusão para o usuário.

---

## 4. Infraestrutura Geral e Hosting (VPS Oracle Cloud)

> **IMPORTANTE PARA TODOS OS AGENTES: PAREM DE MENCIONAR VERCEL OU RENDER.**  
> O projeto inteiro (frontend, backend e proxy de streaming de TV ao vivo) é hospedado em uma VPS dedicada na **Oracle Cloud Infrastructure (OCI - São Paulo)**.
> NUNCA sugira ao usuário para "atualizar na Vercel" ou "atualizar no Render". Use sempre "VPS Oracle".

1. **Dados da VPS Oracle:**
   - **Host da VPS:** configurado fora do repositório (secret `ORACLE_HOST` no GitHub Actions / variável de ambiente na VPS). Nunca commitar IP, host interno ou credencial neste arquivo.
   - **Domínio Oficial HTTPS:** `https://play-infinity.stream` (SSL Let's Encrypt ativo via Nginx)
   - **Acesso SSH:** somente pela chave de deploy guardada em secret do GitHub Actions (`ORACLE_SSH_KEY`) ou no cofre do dono. Nunca commitar nome/caminho de chave privada nem a própria chave.
   - **Proxy de live:** processo gerenciado por PM2 na VPS (detalhes operacionais fora do repositório).
   - **Endpoint de Saúde:** `https://play-infinity.stream/api/health`

2. **Como o Frontend consome:**
   - No componente `src/components/LivePlayerModal.tsx`:
     ```ts
     const proxyBase = import.meta.env.VITE_PROXY_URL || 'https://play-infinity.stream';
     ```
   - Todo o tráfego de streaming de canais ao vivo é roteado diretamente para a VPS Oracle com HTTPS.

3. **Status Atual:**
   - A VPS na Oracle está **ONLINE, 100% OPERACIONAL e com certificado SSL HTTPS ativo**.
   - Zero limitações de banda para o frontend, backend e TV ao vivo.
   - Veja o documento completo em [`ORACLE_PROXY.md`](./ORACLE_PROXY.md).

---

## 5. Arquitetura de Streaming de VOD (Filmes, Séries e Animes)

- O tráfego de VOD viaja diretamente da **CDN de origem para o navegador do cliente** (não consome banda da VPS Oracle).
- A interface é controlada via `NetflixPlayerSkin.tsx` comunicando-se por `postMessage`.
- O sistema possui **Watchdog em Dois Níveis** (Macro no modal com fallback automático; Micro na skin para buffer suave sem reiniciar o vídeo).
- Os endpoints de backend (`/api/watchplayer-stream` e `/api/anime/hls-proxy`) possuem **timeouts estritos com `AbortController`**, detecção de cancelamento de conexão (`req.on('close')`), sondagem paralela de variantes via `Promise.any` e cache de prefixos funcionais em memória (`watchPlayerWorkingPrefixCache`).
- Consulte a documentação completa e detalhada em [`VOD_ARCHITECTURE.md`](./VOD_ARCHITECTURE.md).

---

## 6. Compilação Android (APK / AAB) e Picture-in-Picture

- O aplicativo mobile é construído usando **Capacitor** integrando o site web.
- A compilação (APK e AAB para Play Store) é orquestrada automaticamente pelo **GitHub Actions** em `.github/workflows/build-android.yml`.
- Modificações no frontend (React/Vite) refletem imediatamente no app sem precisar de atualizações na Play Store (exceto se houver mudanças em permissões ou plugins nativos).
- **Trava inteligente do Build Android:** o app carrega o site remoto (`server.url` no `capacitor.config.ts`), então push só web/servidor/testes/docs NÃO gera APK/AAB — o job `decide` do workflow classifica via `scripts/android-build-needed.cjs` e pula o build. Só builda se tocar `android/**`, `capacitor.config.*`, `public/offline.html` (página local empacotada), `assets/**`, dependência Capacitor/plugin, ou caminho desconhecido (fail-safe). Disparo manual (`workflow_dispatch`) sempre builda.
- Para o Picture-in-Picture (PiP) nativo flutuar no sistema operacional (fora do app), o Capacitor utiliza o plugin local `PiPPlugin` e `MainActivity.java` monitora `onUserLeaveHint`.

---

## 7. Controle de Versão e Lançamento (Play Store)

- **Versionamento Automático:** bump de `versionCode`/`versionName` no `android/app/build.gradle` SÓ quando o build Android for disparar (mudança nativa ou disparo manual pra loja) — aí `versionCode` sobe 1 (nunca reutilizar, subir o piso em `tests/android-version.test.cjs` junto) e `versionName` acompanha a versão web vigente do `package.json`. Envio só web/servidor bumpa apenas o `package.json` e NÃO toca no gradle (senão a trava inteligente dispara Android à toa).
- **Prevenção de Erros na Loja:** A Google Play Console rejeita pacotes com códigos de versão já utilizados. O controle rígido desta numeração é responsabilidade da IA.
- **Autorização Explícita e Inviolável (Ordem Direta do Dono - 08/10/2026):** NUNCA execute `git push` para o GitHub — **em NENHUMA branch** (`main`, `master` ou qualquer outra) — sem ANTES pedir autorização explícita do usuário e receber uma resposta afirmativa direta ("pode fazer", "executa", "envia"). Pushs NÃO autorizados são PROIBIDOS, mesmo que o agente julgue a mudança trivial ou urgente. Pergunte sempre: "Deseja que eu envie para o GitHub Actions para gerar o novo AAB?". Se o usuário não autorizar, o agente deve deixar os commits preparados localmente (ou nem commitar, se o usuário preferir) e o deploy é feito manualmente pelo dono. Esta regra vale para TODOS os agentes de IA trabalhando neste repositório, em qualquer sessão.

---

## 8. Detecção de Player em HTML Sanitizado (Regra do rawHtml)

- Qualquer detecção de player/fonte em HTML que passa pelo nosso sanitizer (ex.: `embedPlayerProxy.ts`) **DEVE operar sobre o HTML ANTES da sanitização** (o `rawHtml`).
- Motivo: o sanitizer injeta JavaScript próprio cujos nomes de player ("bitmovin", "hls", "videojs"...) fazem regexes de detecção darem **falso positivo** contra o nosso próprio código injetado — ocorreu no `probeEmbedPlayer` e foi corrigido com `resolveEmbedPlayerHtmlWithMeta()` que expõe `{html, fellBack, rawHtml}`.
- Nunca escreva regex de detecção contra o HTML pós-sanitização; use o rawHtml ou os metadados que o proxy expõe.

---

## 9. Hierarquia Allowlist vs Blacklist (ADR-0002)

- As listas de domínios autorizados vivem em **fonte única**: `src/data/streamingAllowlist.ts` (compartilhada client/server; `helpers.ts` reexporta).
- Hierarquia em `isServerBlacklisted()`: host **exato** na allowlist vence as **keys** da blacklist; **regex/patterns deliberados** da blacklist vencem a allowlist (banimento explícito do dono nunca é sobrescrito).
- Keys e padrões-string casam por **fronteira de palavra**, nunca por substring crua (o falso positivo "embedplay" → embedplayer2.xyz matou 95% do HLS do Saimo por 7 dias).
- Para banir um domínio allowlisted: adicione regex de família à entrada da blacklist E remova-o da allowlist.
- Detalhes e alternativas descartadas: [`docs/adr/0002-allowlist-vs-blacklist.md`](./docs/adr/0002-allowlist-vs-blacklist.md). Teste de regressão: `tests/blacklist-allowlist-guard.test.cjs`.

---

## 10. Protocolo de Sincronização Entre Sessões/Agentes Paralelos

Várias sessões de IA trabalham neste repositório em paralelo (já aconteceu de uma sessão pushar 8 commits no meio do trabalho de outra, duas vezes no mesmo dia):

1. **Antes de editar qualquer arquivo:** `git fetch origin && git pull --rebase origin main`.
2. **Antes de commitar:** `git fetch origin && git rebase origin/main` (se novos commits chegaram).
3. **Commit cedo, commit por tema:** sessões que acumulam trabalho não-commitado perdem tudo quando o contexto estoura. Um commit por gargalo/feature, com mensagem autocontida.
4. **Arquivos auto-gerados NUNCA são commitados** (ex.: `data/available-tmdb-ids.json` — restaurar com `git checkout HEAD -- <arquivo>` se sujar).
5. **Antes de push:** ver seção 7 (autorização explícita do dono). Credenciais e tokens ficam fora do repositório (secrets do GitHub Actions / ambiente da VPS); nunca documentar fluxo, caminho ou valor de token neste arquivo. Push em `main` dispara deploy automático (GitHub Action `main.yml`) e build Android (`build-android.yml`).

---

## 11. Operação: Smoke Test de Produção e ADRs

- **Smoke test do Saimo VOD:** `node scripts/saimo-smoke-prod.cjs [--n 12] [--prefer hls|mp4] [--ids 1,2] [--json]` — amostra títulos reais do catálogo contra `https://play-infinity.stream`, valida bytes (1 chunk) e retorna exit 1 se a taxa de reproduzíveis cair abaixo de `--min-rate`. Rodar após deploys que toquem streaming, e agendar quando possível (baseline 02/11: 88%). Teria pego o bug do embedplay no dia em que ele entrou.
- **Decisões de arquitetura:** toda decisão que levou >30min de análise ou reverteu decisão anterior ganha um ADR em `docs/adr/` (template em `_template.md`, index no `README.md`). Antes de refazer uma análise de trade-off (ex.: MP4 vs HLS), **leia o ADR correspondente primeiro**.

---

## 12. Memória e Estado das Tarefas (Evitando Amnésia)

- Devido à compactação de histórico em conversas longas, o agente pode perder o contexto de quais tarefas já foram concluídas e sugerir refazê-las.
- **Antes de propor ou iniciar uma nova tarefa:** O agente DEVE SEMPRE consultar o arquivo `walkthrough.md` na raiz do projeto (se existir) ou verificar diretamente no código (via `grep_search`) se a alteração já não foi implementada por uma instância anterior.
- **Após concluir um lote de tarefas:** O agente DEVE atualizar o `walkthrough.md` listando claramente o que foi feito, para que futuras instâncias saibam onde paramos.

---

## 13. Timeouts Rígidos nas Verificações do Antigravity e Anti-Cobrança Repentina

1. **Execuções Síncronas (Zero Spinner "Verificando..."):** Ao executar `run_command`, use SEMPRE `WaitMsBeforeAsync: 10000` para testes, compilações (`npx tsc`), linters e Git. Isso evita que o Antigravity jogue o comando em segundo plano, bloqueie o turno do assistente e deixe a interface travada em "Verificando...".
2. **Timeouts Explícitos Obrigatórios:** Qualquer comando, script em Node, Python ou PowerShell DEVE possuir timeout explícito e encerrar com `process.exit(0)`. É estritamente PROIBIDO deixar scripts com event-loop pendurado.
3. **Controle de Custos e Faturamento da API:** Background tasks que rodam sem parar geram ciclos sucessivos de wake-up e recarregamento massivo de histórico/artifacts, multiplicando os tokens consumidos e gerando custos exorbitantes ("cobrança repentina"). Mantenha os comandos rápidos e diretos.
