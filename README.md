# Play Infinity

Aplicativo de streaming de filmes, séries, animes e TV ao vivo, com prioridade
para conteúdo dublado em português brasileiro (PT-BR). Roda na web, como PWA
e como app Android (Capacitor), com backend próprio e painel administrativo.

## Stack

- **Frontend:** React 19, Vite, TypeScript, Tailwind CSS, hls.js, Motion, Lucide
- **Backend:** Node.js 24, Express, TypeScript (bundle com esbuild)
- **Dados e autenticação:** Firebase Auth, Cloud Firestore, Firebase Cloud Messaging
- **Mobile:** Capacitor (Android), com Picture-in-Picture e Chromecast
- **Pagamentos:** Asaas
- **Catálogo/metadados:** TMDB e catálogos próprios em SQLite/JSON
- **Infraestrutura:** VPS Oracle Cloud (São Paulo), Nginx, PM2 e Cloudflare Worker como proxy auxiliar
- **CI/CD:** GitHub Actions (validação, deploy na VPS e build Android)

## Como rodar em desenvolvimento

Pré-requisitos: Node.js 24 (ver `.nvmrc`) e npm.

```bash
npm ci
cp .env.example .env   # preencha os valores localmente; nunca commite o .env
npm run dev
```

O servidor de desenvolvimento sobe o backend Express com o frontend Vite.
Para validar tipos e rodar a suíte completa de testes:

```bash
npm run lint   # tsc --noEmit
npm test       # node --test tests/*.test.cjs
```

Build de produção e execução do bundle:

```bash
npm run build
npm start
```

## Deploy

O deploy é feito pelo GitHub Actions:

- `.github/workflows/main.yml` — em push para `main`/`master`: instala
  dependências, roda `npm run lint` e `npm test`, compila e publica na VPS
  Oracle via SSH, com verificação de host key (`known_hosts`).
- `.github/workflows/build-android.yml` — gera APK/AAB Android e publica o
  APK de instalação direta na VPS quando os secrets de deploy existem.

Secrets necessários no GitHub Actions (somente nomes; valores fora do repo):
`ORACLE_HOST`, `ORACLE_USER`, `ORACLE_SSH_KEY`.

> **Regra do projeto:** nenhum `git push` sem autorização explícita e direta
> do dono, porque push na `main` dispara deploy e build Android. Ver
> `AGENTS.md`.

## Variáveis de ambiente

Copie `.env.example` para `.env` e preencha localmente. Principais nomes
(sem valores):

| Grupo | Variáveis |
| --- | --- |
| Servidor | `PORT`, `NODE_ENV`, `PUBLIC_BASE_URL`, `PROXY_SECRET`, `WEBHOOK_SECRET`, `ADMIN_EMAILS` |
| TMDB | `TMDB_API_KEY`, `VITE_TMDB_API_KEY` |
| Firebase (browser) | `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_VAPID_KEY` |
| Firebase (servidor) | `FIREBASE_SERVICE_ACCOUNT` |
| Pagamentos | `ASAAS_API_KEY`, `ASAAS_ENVIRONMENT`, `ASAAS_WEBHOOK_TOKEN` |
| Anti-bot | `VITE_CLOUDFLARE_TURNSTILE_SITE_KEY`, `CLOUDFLARE_TURNSTILE_SECRET_KEY` |
| Proxy/streaming | `VITE_PROXY_URL`, `WORKER_PROXY_URL`, `NIXPLAY_PROXY_EXTRA_HOSTS`, `EMBED_PLAYER_EXTRA_HOSTS` |
| Xtream (TV ao vivo) | `XTREAM_HOST`, `XTREAM_USER`, `XTREAM_PASS` — obrigatórias em produção; sem elas as rotas Xtream respondem 503 |
| VPS Oracle | `ORACLE_VPS_HOST`, `ORACLE_VPS_PORT`, `ORACLE_VPS_USER`, `ORACLE_SSH_KEY`, `ORACLE_HEALTH_URL` |
| Catálogos | `ENCONTREI_COOKIE`, `EXTERNAL_CATALOG_DIR`, `ENABLE_SAIMO_AUTO_SYNC` |

Nunca commite valores reais, chaves privadas ou cookies de sessão. O único
arquivo de ambiente versionado além do template é `.env.production`, que
contém apenas variável pública de browser (`VITE_*`).

## Estrutura do repositório

```text
src/            Frontend React (páginas, componentes do player, serviços)
server/         Backend Express (rotas, serviços, middlewares, utilitários)
server.ts       Entrada do servidor
android/        Projeto Android do Capacitor
worker/         Cloudflare Worker (proxy auxiliar)
data/           Catálogos e estado gerado (JSON versionado; .db é artefato)
scripts/        Scrapers, builds de catálogo, smoke tests e deploy
tests/          Suíte de testes (node:test)
docs/           Documentação, ADRs e auditorias
.github/        Workflows de CI/CD
```

## Documentação complementar

- `AGENTS.md` — regras de produto e operação (servidores homologados,
  blacklist, prioridade PT-BR, autorização de push)
- `VOD_ARCHITECTURE.md` — arquitetura de reprodução VOD
- `docs/playback-health.md` — sondagem de disponibilidade por conteúdo
- `docs/adr/` — decisões de arquitetura
- `INFRAESTRUTURA_ORACLE_E_CLOUDFLARE.md` e `ORACLE_PROXY.md` — infraestrutura
