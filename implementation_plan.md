# Plano de Correção - 4 Pontos Críticos de Produção (Release 2c8ceb3)

## Resumo dos Problemas

| # | Problema | Impacto | Arquivo Principal |
|---|----------|---------|-------------------|
| 1 | StreamTape com fileId="hide" (41x 404) | Fallback desperdiçado | `server/routes/encontreiLookup.ts` L2294 |
| 2 | VIP Player playerflix.ink 100% bloqueado | 1.223 bloqueios + 751 no_valid_sources | `server/routes/videoScrapers.ts` L4082-4115 |
| 3 | BYSE PoW/anti-bot (502 em fpgvjbo5k8c8rd.org) | Stream falha após 30s | `server/services/byse/core.ts` |
| 4 | Saimo Live TV quedas pontuais | 6+4+17 falhas isoladas | `server/routes/videoScrapers.ts` (live proxy) |

---

## 1. StreamTape fileId="hide" - Correção Cirúrgica

**Causa Raiz**: Linha 2294 em `encontreiLookup.ts` retorna `streamtape` do `bestMovie.servers?.streamtape` **sem** passar por `cleanCatalogFileId()`. O catálogo pode conter valores inválidos ("hide", "hidden", "none", etc.) que `cleanCatalogFileId` rejeita (retorna `null`), mas o código usa `|| ""` que converte `null` para string vazia, **não** filtra o valor ruim.

**Evidência**: `cleanCatalogFileId` em L973-977 rejeita `/^(hide|hidden|none|null|undefined|false|off|0)$/i`.

**Fix**: Aplicar `cleanCatalogFileId` em **todos** os campos `streamtape`, `doodstream`, `byse` antes de usar `|| ""` ou `|| fallback`.

**Linhas a corrigir**:
- L2213 (episódios): `streamtape` e `doodstream`
- L2296-2297 (filmes): `streamtape` e `doodstream`

---

## 2. VIP Player playerflix.ink - Circuit Breaker Agressivo

**Causa Raiz**: O circuit breaker em `videoScrapers.ts` L4082-4115 só ativa após **3 falhas consecutivas** (10 min). Em produção, playerflix.ink está **100% bloqueado** (Cloudflare/anti-bot), então cada request gasta 6s timeout + 6s fallback = 12s de latência antes de tentar myembed.biz.

**Fix**: 
1. Reduzir threshold de 3 para **1 falha** (já que está 100% bloqueado)
2. Aumentar pausa de 10min para **30min** (evita re-tentar domínio morto)
3. Adicionar **skip imediato** se `playerflix.ink` estiver na blocklist persistente (arquivo `data/server-blocks.json`)

**Linhas a corrigir**: L4084-4115

---

## 3. BYSE PoW/anti-bot - Host Rotation + Timeout Reduzido ✅ CONCLUÍDO

**Causa Raiz**: `fpgvjbo5k8c8rd.org` (host padrão em `BYSE_DEFAULT_EMBED_HOSTS` L897) agora exige desafio PoW que não converge em 30s. O proxy HLS não tem timeout agressivo nem rotação de host automática.

**Fix aplicado**:
1. ✅ **Timeout PoW reduzido** de 30s para 10s (`solveBysePow` em `core.ts` L171 e `pow.ts` L120)
2. ✅ **Circuit breaker agressivo**: 1 falha = pausa 15min por host (`BYSE_HOST_MAX_FAILURES = 1` em `core.ts` L905)
3. ✅ **Registro de falha em todos os estágios**: attest, captcha, PoW, verify, playback, HLS probe
4. ✅ **Registro de sucesso** ao obter m3u8 válido (`recordByseHostSuccess` em `core.ts` L807)
5. ✅ **Rotação automática**: `getAvailableByseHosts()` prioriza `n1mwq.org` e pula hosts bloqueados

**Arquivos alterados**: `server/services/byse/core.ts`, `server/services/byse/pow.ts`

---

## 4. Saimo Live TV - Healthcheck + Failover de Origem

**Causa Raiz**: Origens específicas falhando (`aponteiecair.lat`, `138.204.86.4:8080`, `s25-cloudfront-net.lat`). O live proxy não tem healthcheck prévio nem failover automático entre múltiplas origens do mesmo canal.

**Fix**:
1. Adicionar **healthcheck HEAD** (2s timeout) antes de proxyar stream ao vivo
2. Manter **lista de origens por canal** (múltiplas URLs) com failover round-robin
3. Circuit breaker por origem (3 falhas = pausa 5min)
4. Métricas de latência por origem para priorizar a mais rápida

**Arquivo**: `server/routes/videoScrapers.ts` (live-stream-proxy)

---

## Ordem de Execução (Prioridade)

1. **P1 - StreamTape hide** (simples, alto impacto, 5 min)
2. **P1 - VIP Player circuit breaker** (alto impacto, 10 min)
3. **P2 - BYSE PoW timeout/rotation** (médio, 20 min)
4. **P2 - Saimo Live healthcheck** (médio, 20 min)

---

## Verificação Pós-Fix

```bash
# 1. StreamTape: verificar que cleanCatalogFileId é chamado em todos streamtape/doodstream/byse
grep -n "cleanCatalogFileId.*streamtape" server/routes/encontreiLookup.ts

# 2. VIP: verificar threshold=1 e blocklist persistente
grep -n "__playerflixFailStreak\|__playerflixBlockedUntil" server/routes/videoScrapers.ts

# 3. BYSE: verificar timeout e rotação de host
grep -n "timeout\|AbortSignal" server/services/byse/core.ts

# 4. Smoke test rápido
node scripts/smoke-routes.mjs
```

---

## Próximo Passo

Aguardando aprovação para executar as correções na ordem acima.