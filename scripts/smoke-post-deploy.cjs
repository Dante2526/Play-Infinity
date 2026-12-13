#!/usr/bin/env node
/**
 * Smoke test pós-deploy (Byte — letra I).
 *
 * Valida, SEM reproduzir stream nenhum:
 *   1. GET /api/health — status ok (+ release esperada, com retry curto
 *      p/ drenagem dos workers antigos logo após o reload).
 *   2. GET /api/playback-health?ping=1 — rota de saúde viva.
 *   3. Para 3 títulos conhecidos: GET /api/playback-candidates (quem tem
 *      o conteúdo) + GET /api/playback-health dos servidores listados
 *      (probe interno lê só prefixo de mídia e cancela — não reproduz,
 *      não baixa vídeo, e este script nunca busca URL de mídia/iframe).
 *
 * Resultado: log + (com --report) POST /api/internal/smoke-result, que
 * grava no Byte e alerta/push se falhar. Exit 1 se o smoke falhar — quem
 * chama no deploy usa `|| true` (deploy-release.sh): smoke NUNCA derruba
 * nem reverte deploy, é observabilidade.
 *
 * Uso:
 *   node scripts/smoke-post-deploy.cjs [--base URL] [--release ID]
 *        [--report] [--report-base URL] [--json]
 * Token (report fora da VPS): env PLAY_SMOKE_TOKEN.
 */
'use strict';

// Títulos conhecidos já usados pelo monitor de saúde (adminOps) e
// confirmados com fonte em produção: Saimo (278), AnimesDigital (One
// Piece) e Streamberry Vidara/Lulu (Rauls). Nome vai como o cliente
// manda (discovery de catálogo); id/tipo/episódio são os do catálogo.
const SMOKE_TITLES = [
  { id: 278, type: 'movie', name: 'Um Sonho de Liberdade' },
  { id: 37854, type: 'tv', s: 1, e: 1, name: 'One Piece' },
  { id: 336108, type: 'tv', s: 1, e: 1, name: 'Rauls' },
];

const DEFAULTS = {
  base: process.env.PLAY_INFINITY_PUBLIC_URL || 'https://play-infinity.stream',
  release: '',
  report: false,
  reportBase: '',
  json: false,
  timeoutMs: 20000,
  healthRetries: 6,
  healthRetryDelayMs: 5000,
};

function parseArgs(argv) {
  const out = { ...DEFAULTS };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--base') out.base = String(next() || '').replace(/\/+$/, '');
    else if (a === '--release') out.release = String(next() || '');
    else if (a === '--report') out.report = true;
    else if (a === '--report-base') out.reportBase = String(next() || '').replace(/\/+$/, '');
    else if (a === '--json') out.json = true;
    else if (a === '--timeout-ms') out.timeoutMs = Math.max(3000, parseInt(next(), 10) || DEFAULTS.timeoutMs);
    else if (a === '--help' || a === '-h') {
      console.log('uso: node scripts/smoke-post-deploy.cjs [--base URL] [--release ID] [--report] [--report-base URL] [--json]');
      process.exit(0);
    }
  }
  if (!out.reportBase) out.reportBase = out.base;
  return out;
}

async function fetchJson(fetchImpl, url, timeoutMs) {
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* corpo não-JSON */ }
  return { status: response.status, ok: response.ok, body };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Classifica um título: candidates precisa responder com servidores;
 * health precisa provar ≥1 servidor available p/ "ok" pleno. Tudo
 * unknown = inconclusivo (transitório não é queda — filosofia do Byte);
 * unavailable sem nenhum available = título sem fonte tocável agora.
 */
function classifyTitle(candidates, health) {
  if (!candidates || candidates.status !== 200 || !candidates.body?.servers) {
    return { state: 'error', detail: `candidates HTTP ${candidates?.status ?? 'sem resposta'}` };
  }
  const listed = Object.entries(candidates.body.servers)
    .filter(([, v]) => v && v.listed === true)
    .map(([key]) => key);
  if (listed.length === 0) {
    return { state: 'no_source', detail: 'nenhum servidor listado nos candidates', listed };
  }
  if (!health || health.status !== 200 || !health.body?.servers) {
    return { state: 'error', detail: `playback-health HTTP ${health?.status ?? 'sem resposta'}`, listed };
  }
  const states = Object.values(health.body.servers).map((v) => v?.state);
  if (states.includes('available')) {
    const available = Object.entries(health.body.servers)
      .filter(([, v]) => v?.state === 'available')
      .map(([key]) => key);
    return { state: 'ok', detail: `available: ${available.join(', ')}`, listed };
  }
  if (states.length > 0 && states.every((st) => st === 'unknown')) {
    return { state: 'inconclusive', detail: 'health inconclusivo (transitório)', listed };
  }
  return { state: 'no_source', detail: 'nenhum servidor available no health', listed };
}

/**
 * Roda o smoke. fetchImpl/titles/sleepImpl injetáveis p/ teste
 * determinístico sem rede. Retorna { ok, release, checks }.
 */
async function runSmoke(opts, deps = {}) {
  const fetchImpl = deps.fetchImpl || fetch;
  const titles = deps.titles || SMOKE_TITLES;
  const sleepImpl = deps.sleepImpl || sleep;
  const checks = [];
  const base = String(opts.base || DEFAULTS.base).replace(/\/+$/, '');

  // 1) Health (+ release, com retry p/ drenagem pós-reload)
  let health = null;
  let healthError = '';
  const attempts = opts.release ? Math.max(1, opts.healthRetries || 1) : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      health = await fetchJson(fetchImpl, `${base}/api/health`, opts.timeoutMs);
      healthError = '';
      const releaseOk =
        !opts.release ||
        health.body?.release === opts.release ||
        health.body?.codeRelease === opts.release;
      if (health.status === 200 && health.body?.status === 'ok' && releaseOk) break;
      healthError = !releaseOk
        ? `release ${health.body?.release || '?'} != esperada ${opts.release}`
        : `HTTP ${health.status} status=${health.body?.status || '?'}`;
    } catch (err) {
      health = null;
      healthError = err?.message || 'fetch falhou';
    }
    if (attempt < attempts - 1) await sleepImpl(opts.healthRetryDelayMs || 0);
  }
  const healthOk = Boolean(
    health && health.status === 200 && health.body?.status === 'ok' && !healthError
  );
  checks.push({
    name: 'health',
    ok: healthOk,
    detail: healthOk
      ? `release ${health.body.release || '?'}`
      : healthError || 'health não respondeu ok',
  });

  // 2) Rota playback-health viva (ping, sem probe de mídia)
  try {
    const ping = await fetchJson(fetchImpl, `${base}/api/playback-health?ping=1`, opts.timeoutMs);
    checks.push({
      name: 'playback-health ping',
      ok: ping.status === 200 && ping.body?.status === 'ok',
      detail: `HTTP ${ping.status}`,
    });
  } catch (err) {
    checks.push({ name: 'playback-health ping', ok: false, detail: err?.message || 'fetch falhou' });
  }

  // 3) Candidates + health dos 3 títulos conhecidos (sem reproduzir stream)
  const titleStates = [];
  for (const title of titles) {
    const params = new URLSearchParams({
      id: String(title.id),
      type: title.type,
      name: title.name,
    });
    if (title.type === 'tv') {
      params.set('s', String(title.s || 1));
      params.set('e', String(title.e || 1));
    }
    let candidates = null;
    let healthResult = null;
    try {
      candidates = await fetchJson(
        fetchImpl,
        `${base}/api/playback-candidates?${params}`,
        opts.timeoutMs
      );
    } catch (err) {
      candidates = { status: 0, body: null, error: err?.message };
    }
    const listed =
      candidates?.body?.servers && typeof candidates.body.servers === 'object'
        ? Object.entries(candidates.body.servers)
            .filter(([, v]) => v && v.listed === true)
            .map(([key]) => key)
        : [];
    if (listed.length > 0) {
      // Até 3 servidores listados, preferindo quem o health prova sem
      // depender de cache quente (Byse frio = unknown por desenho).
      const probeServers = [...listed]
        .sort((a, b) => (a === 'srv_byse' ? 1 : 0) - (b === 'srv_byse' ? 1 : 0))
        .slice(0, 3);
      const healthParams = new URLSearchParams({
        id: String(title.id),
        type: title.type,
        name: title.name,
        servers: probeServers.join(','),
      });
      if (title.type === 'tv') {
        healthParams.set('s', String(title.s || 1));
        healthParams.set('e', String(title.e || 1));
      }
      try {
        healthResult = await fetchJson(
          fetchImpl,
          `${base}/api/playback-health?${healthParams}`,
          opts.timeoutMs
        );
      } catch (err) {
        healthResult = { status: 0, body: null, error: err?.message };
      }
    }
    const verdict = classifyTitle(candidates, healthResult);
    titleStates.push(verdict.state);
    checks.push({
      name: `título ${title.name}`,
      // Inconclusivo não reprova o smoke sozinho (transitório ≠ queda);
      // o veredito geral abaixo exige maioria com fonte provada.
      ok: verdict.state === 'ok' || verdict.state === 'inconclusive',
      detail: `${verdict.state}: ${verdict.detail}`,
    });
  }

  // Veredito: health precisa estar ok E pelo menos 2 dos 3 títulos com
  // fonte provada (available). Um título fora do catálogo não reprova;
  // dois sem fonte/erro = degradação real pós-deploy.
  const provenTitles = titleStates.filter((st) => st === 'ok').length;
  const ok = healthOk && provenTitles >= Math.min(2, titles.length);
  return { ok, release: opts.release || health?.body?.release || '', checks, provenTitles };
}

async function reportResult(opts, result, fetchImpl = fetch) {
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.PLAY_SMOKE_TOKEN) {
    headers.Authorization = `Bearer ${process.env.PLAY_SMOKE_TOKEN}`;
  }
  const response = await fetchImpl(`${opts.reportBase}/api/internal/smoke-result`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ok: result.ok,
      release: result.release || undefined,
      checks: result.checks,
    }),
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!response.ok) throw new Error(`report HTTP ${response.status}`);
}

async function main() {
  const opts = parseArgs(process.argv);
  const result = await runSmoke(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`[Smoke] Pós-deploy contra ${opts.base}${result.release ? ` (release ${result.release})` : ''}`);
    for (const check of result.checks) {
      console.log(`[Smoke] ${check.ok ? 'OK  ' : 'FALHA'} ${check.name} — ${check.detail || ''}`);
    }
    console.log(`[Smoke] Resultado: ${result.ok ? 'OK' : 'FALHOU'} (${result.provenTitles}/3 títulos com fonte provada)`);
  }
  if (opts.report) {
    try {
      await reportResult(opts, result);
      if (!opts.json) console.log('[Smoke] Resultado reportado ao Byte.');
    } catch (err) {
      // Report falhar não muda o veredito nem derruba deploy: só avisa.
      console.warn(`[Smoke] Aviso: não foi possível reportar ao Byte (${err?.message || err}).`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[Smoke] Erro inesperado: ${err?.message || err}`);
    process.exit(1);
  });
}

module.exports = { SMOKE_TITLES, classifyTitle, runSmoke, reportResult, parseArgs };
