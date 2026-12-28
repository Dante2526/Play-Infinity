import fs from "fs";
import path from "path";
import { getAdminMessaging, getAdminDb, getAdminFieldValue } from "../firebaseAdmin";
import { buildPushPayload, isDeadFcmTokenError, isPrimaryPushInstance } from "./pushPayload";
import { selectNewEpisodeRecipients } from "./newEpisodeAudience";
import { mergeAuthoritativeUserDocs } from "./userDocs";
import { readCatalogOverlay, atomicWriteJsonSync, type OverlayEpisode } from "./catalogueSync";

const DATA_DIR = path.join(process.cwd(), "data");
const CATALOG_PATH = path.join(DATA_DIR, "encontrei-catalog.json");
const PUBLIC_CATALOG_PATH = path.join(process.cwd(), "public", "data", "encontrei-catalog.json");
const STATE_PATH = path.join(DATA_DIR, "catalog-state.json");

interface CatalogEpisode {
  episode_id?: number;
  serie_id?: number;
  season?: number;
  episode?: number;
  tmdb_id?: number;
  audio?: string;
  [key: string]: any;
}

interface CatalogSeries {
  serie_id?: number;
  slug?: string;
  [key: string]: any;
}

interface CatalogData {
  movies?: any[];
  series?: CatalogSeries[];
  episodes?: CatalogEpisode[];
}

/**
 * Deriva um nome legível da série a partir do slug do catálogo.
 * Ex: "presidente-curtis-dublado" -> "Presidente Curtis"
 */
function prettySeriesNameFromSlug(slug: string): string {
  const cleaned = String(slug || "")
    .replace(/-(dublado|legendado|nacional)$/i, "")
    .replace(/-/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned
    .split(" ")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Contagem de episódios por tmdb_id do catálogo base + overlay runtime do
 * sync (episódios descobertos/verificados fora do snapshot). Overlay só
 * soma episódio que o base ainda não tem — sem dupla contagem quando o
 * snapshot oficial alcança a descoberta. Pura/testável.
 */
export interface CatalogMaxEpisode {
  season: number;
  episode: number;
  /** Ordem comparável S*100000+E. */
  order: number;
}

export function catalogEpisodeOrder(season: number, episode: number): number {
  return season * 100000 + episode;
}

export function countEpisodesWithOverlay(
  episodes: CatalogEpisode[],
  overlayEpisodes: OverlayEpisode[],
): {
  counts: Record<string, number>;
  tmdbToSerieId: Map<number, number>;
  maxEpisodes: Record<string, CatalogMaxEpisode>;
} {
  const counts: Record<string, number> = {};
  const tmdbToSerieId = new Map<number, number>();
  const maxEpisodes: Record<string, CatalogMaxEpisode> = {};
  const seen = new Set<string>();
  const noteMax = (tmdbId: number, season: unknown, episode: unknown) => {
    const s = Number(season);
    const e = Number(episode);
    if (!Number.isInteger(s) || s < 1 || !Number.isInteger(e) || e < 1) return;
    const order = catalogEpisodeOrder(s, e);
    const prev = maxEpisodes[tmdbId];
    if (!prev || order > prev.order) maxEpisodes[tmdbId] = { season: s, episode: e, order };
  };
  for (const ep of episodes) {
    if (typeof ep.tmdb_id === "number" && ep.tmdb_id > 0) {
      // Dublado+legendado do MESMO episódio são 2 linhas no catálogo base:
      // contar linhas fazia a chegada da 2ª cópia virar "episódio novo".
      const key =
        typeof ep.season === "number" && typeof ep.episode === "number"
          ? `${ep.tmdb_id}:${ep.season}:${ep.episode}`
          : typeof ep.episode_id === "number"
            ? `${ep.tmdb_id}:id:${ep.episode_id}`
            : null;
      if (key) {
        if (seen.has(key)) {
          if (!tmdbToSerieId.has(ep.tmdb_id) && typeof ep.serie_id === "number") {
            tmdbToSerieId.set(ep.tmdb_id, ep.serie_id);
          }
          continue;
        }
        seen.add(key);
      }
      counts[ep.tmdb_id] = (counts[ep.tmdb_id] || 0) + 1;
      noteMax(ep.tmdb_id, ep.season, ep.episode);
      if (!tmdbToSerieId.has(ep.tmdb_id) && typeof ep.serie_id === "number") {
        tmdbToSerieId.set(ep.tmdb_id, ep.serie_id);
      }
    }
  }
  for (const ep of overlayEpisodes || []) {
    const key = `${ep.tmdb_id}:${ep.season}:${ep.episode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    counts[ep.tmdb_id] = (counts[ep.tmdb_id] || 0) + 1;
    noteMax(ep.tmdb_id, ep.season, ep.episode);
    if (!tmdbToSerieId.has(ep.tmdb_id) && typeof ep.serie_id === "number") {
      tmdbToSerieId.set(ep.tmdb_id, ep.serie_id);
    }
  }
  return { counts, tmdbToSerieId, maxEpisodes };
}

export interface CatalogWatcherState {
  counts: Record<string, number>;
  maxEpisodes: Record<string, CatalogMaxEpisode>;
}

/**
 * Estado persistido: v2 {counts, maxEpisodes}; legado era só o mapa de
 * contagens. Legado sem maxEpisodes = baseline de episódio máximo
 * desconhecida (primeiro ciclo v2 só estabelece, sem push).
 */
export function parseCatalogWatcherState(raw: unknown): CatalogWatcherState {
  if (!raw || typeof raw !== "object") return { counts: {}, maxEpisodes: {} };
  const obj = raw as Record<string, any>;
  if (obj.counts && typeof obj.counts === "object") {
    const maxEpisodes: Record<string, CatalogMaxEpisode> = {};
    if (obj.maxEpisodes && typeof obj.maxEpisodes === "object") {
      for (const [id, value] of Object.entries(obj.maxEpisodes)) {
        const season = Number((value as any)?.season);
        const episode = Number((value as any)?.episode);
        if (Number.isInteger(season) && season >= 1 && Number.isInteger(episode) && episode >= 1) {
          maxEpisodes[id] = { season, episode, order: catalogEpisodeOrder(season, episode) };
        }
      }
    }
    return { counts: obj.counts, maxEpisodes };
  }
  return { counts: obj as Record<string, number>, maxEpisodes: {} };
}

/**
 * Séries com episódio NOVO de verdade: contagem subiu E o episódio
 * máximo avançou além do anterior conhecido. Backfill de episódios
 * antigos (contagem sobe, máximo igual) não vira push de "novo"; série
 * nova no catálogo (sem baseline) também não. O episódio anunciado é
 * o máximo exato presente no catálogo/overlay.
 */
export function detectUpdatedSeries(
  current: CatalogWatcherState,
  previous: CatalogWatcherState,
): Array<{ tmdbId: number; season: number; episode: number }> {
  const updated: Array<{ tmdbId: number; season: number; episode: number }> = [];
  for (const tmdbIdStr of Object.keys(current.counts)) {
    const currentCount = current.counts[tmdbIdStr];
    const previousCount = previous.counts[tmdbIdStr] || 0;
    if (!(currentCount > previousCount && previousCount > 0)) continue;
    const currentMax = current.maxEpisodes[tmdbIdStr];
    const previousMax = previous.maxEpisodes[tmdbIdStr];
    // Sem máximo conhecido dos dois lados não dá pra distinguir
    // backfill de episódio novo: estabelece baseline sem anunciar.
    if (!currentMax || !previousMax) continue;
    if (currentMax.order <= previousMax.order) continue;
    updated.push({
      tmdbId: parseInt(tmdbIdStr, 10),
      season: currentMax.season,
      episode: currentMax.episode,
    });
  }
  return updated;
}

export function startCatalogWatcher() {
  // Cluster PM2 (2 instâncias): sem esta guarda as duas detectam o mesmo
  // episódio e o push sai duplicado para todo mundo.
  if (!isPrimaryPushInstance()) {
    console.log("[CatalogWatcher] Instância secundária: watcher de episódios desativado (só a primária envia push).");
    return;
  }
  console.log("[CatalogWatcher] Iniciando serviço de monitoramento automático de novos episódios...");
  
  // Roda a cada 60 minutos
  setInterval(() => {
    checkCatalogUpdates();
  }, 60 * 60 * 1000);

  // Roda também na inicialização
  setTimeout(() => checkCatalogUpdates(), 10000); // 10s após boot
}

async function checkCatalogUpdates() {
  try {
    const activeCatalogPath = fs.existsSync(CATALOG_PATH) ? CATALOG_PATH : PUBLIC_CATALOG_PATH;
    const overlay = readCatalogOverlay();

    if (!fs.existsSync(activeCatalogPath) && overlay.episodes.length === 0) {
      console.warn("[CatalogWatcher] Arquivo encontrei-catalog.json não encontrado.");
      return;
    }

    const catalogData: CatalogData = fs.existsSync(activeCatalogPath)
      ? JSON.parse(fs.readFileSync(activeCatalogPath, "utf-8"))
      : { episodes: [], series: [] };

    // IMPORTANTE: contagem por tmdb_id — mesmo espaço de IDs usado no array "favoritos"
    // dos usuários no Firestore. (A versão anterior lia um campo `seriesId` inexistente,
    // o que fazia o watcher nunca detectar nenhuma atualização.)
    // Base + overlay runtime do sync: episódio novo descoberto/verificado
    // pelo sync conta como novidade real, sem esperar snapshot novo.
    const { counts: currentCounts, tmdbToSerieId, maxEpisodes: currentMaxEpisodes } =
      countEpisodesWithOverlay(catalogData.episodes || [], overlay.episodes);
    const currentState: CatalogWatcherState = {
      counts: currentCounts,
      maxEpisodes: currentMaxEpisodes,
    };

    // Ler estado antigo (v2 com episódio máximo; legado só contagens)
    let previousState: CatalogWatcherState = { counts: {}, maxEpisodes: {} };
    if (fs.existsSync(STATE_PATH)) {
      try {
        previousState = parseCatalogWatcherState(
          JSON.parse(fs.readFileSync(STATE_PATH, "utf-8")),
        );
      } catch {
        previousState = { counts: {}, maxEpisodes: {} }; // corrompido: baseline sem push
      }
    }
    const previousCounts = previousState.counts;

    // Guarda anti-catástrofe: catálogo que encolhe >50% de uma vez é
    // arquivo quebrado/trocado, não remoção real — mantém baseline e não
    // anuncia nada (senão o próximo arquivo bom viraria flood de push).
    const totalOf = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
    const previousTotal = totalOf(previousCounts);
    if (previousTotal > 1000 && totalOf(currentCounts) < previousTotal * 0.5) {
      console.warn(`[CatalogWatcher] Catálogo encolheu demais (${previousTotal} -> ${totalOf(currentCounts)} eps) — mantendo baseline, sem push.`);
      return;
    }

    // Episódio novo de verdade: contagem subiu E o episódio máximo
    // avançou (backfill antigo não anuncia; episódio anunciado é o
    // máximo exato presente no catálogo/overlay).
    const updatedSeries = detectUpdatedSeries(currentState, previousState);

    if (updatedSeries.length > 0) {
      console.log(`[CatalogWatcher] Detectados novos episódios para ${updatedSeries.length} séries (TMDB: ${updatedSeries.map((s) => s.tmdbId).join(", ")}). Disparando Push...`);
      const failedTmdbIds = await sendNotificationsForUpdatedSeries(updatedSeries, catalogData, tmdbToSerieId);
      // Série cujo push falhou (Firebase fora/erro de consulta) NÃO consome
      // o episódio: volta contagem E máximo dela ao baseline p/
      // re-detectar no próximo ciclo. As que enviaram salvam normal.
      for (const tmdbId of failedTmdbIds) {
        if (previousCounts[tmdbId] !== undefined) currentCounts[tmdbId] = previousCounts[tmdbId];
        if (previousState.maxEpisodes[tmdbId]) {
          currentMaxEpisodes[tmdbId] = previousState.maxEpisodes[tmdbId];
        } else {
          delete currentMaxEpisodes[tmdbId];
        }
      }
    }

    // Salvar o novo estado v2 (atômico: outro worker nunca lê parcial)
    atomicWriteJsonSync(STATE_PATH, currentState);

  } catch (error) {
    console.error("[CatalogWatcher] Erro ao checar catálogo:", error);
  }
}

async function sendNotificationsForUpdatedSeries(
  updatedSeries: Array<{ tmdbId: number; season: number; episode: number }>,
  catalogData: CatalogData,
  tmdbToSerieId: Map<number, number>
): Promise<number[]> {
  const updatedTmdbIds = updatedSeries.map((s) => s.tmdbId);
  const db = getAdminDb();
  const messaging = getAdminMessaging();

  if (!db || !messaging) {
    console.warn("[CatalogWatcher] Firebase Admin indisponível: push de novos episódios adiado p/ próximo ciclo.");
    return [...updatedTmdbIds];
  }
  const failedTmdbIds: number[] = [];

  // Mapa serie_id -> nome legível da série (via slug do catálogo)
  const seriesNameBySerieId = new Map<number, string>();
  for (const s of catalogData.series || []) {
    if (typeof s.serie_id === "number" && s.slug) {
      seriesNameBySerieId.set(s.serie_id, prettySeriesNameFromSlug(s.slug));
    }
  }

  for (const { tmdbId, season: newSeason, episode: newEpisode } of updatedSeries) {
    try {
      // 1. Resolver o nome da série para o texto da notificação
      const serieId = tmdbToSerieId.get(tmdbId);
      const seriesName = serieId ? (seriesNameBySerieId.get(serieId) || "") : "";
      const seriesLabel = seriesName || "sua série favorita";

      // 2. Audiência DIRECIONADA (item 8), nunca broadcast: quem
      // favorita (array legado "favoritos") OU assiste a série
      // (array "seriesAssistindo", gravado pelo cliente a partir do
      // histórico/assistidos; ausente em cliente antigo = só
      // favoritos, como antes). Duas consultas indexadas, sem
      // varrer a coleção.
      // favoritos (principal legado) + favoritosTodosPerfis (união
      // plana de todos os perfis, gravada pelo cliente) +
      // seriesAssistindo. favoritosPorPerfil aninhado não é
      // consultável por array-contains — o campo plano cobre.
      // usuarios + legado users (principal autoritativo): conta
      // legada favoritando/assistindo também recebe o push.
      const audienceFields = ["favoritos", "favoritosTodosPerfis", "seriesAssistindo"];
      const snapshots = await Promise.all(
        audienceFields.flatMap((field) => [
          db.collection("usuarios").where(field, "array-contains", tmdbId).get(),
          db.collection("users").where(field, "array-contains", tmdbId).get(),
        ]),
      );
      const primaryDocs = snapshots.filter((_, i) => i % 2 === 0).flatMap((s: any) => s.docs);
      const legacyDocs = snapshots.filter((_, i) => i % 2 === 1).flatMap((s: any) => s.docs);
      const audienceDocs = await mergeAuthoritativeUserDocs(db, primaryDocs, legacyDocs);

      const candidateDocs: Array<{ id: string; data: any; ref?: any }> =
        audienceDocs.map((docSnap: any) => ({ id: docSnap.id, data: docSnap.data(), ref: docSnap.ref }));
      if (candidateDocs.length === 0) continue;

      // 3. Seleção final confere cada doc (assiste/favorita de fato +
      // preferência ligada), deduplica usuário/token. Contadores
      // agregados para log — nenhum dado pessoal.
      const recipients = selectNewEpisodeRecipients(candidateDocs, tmdbId);
      const uniqueTokens = recipients.tokens;
      if (uniqueTokens.length === 0) {
        console.log(`[CatalogWatcher] Sem destinatários p/ TMDB ${tmdbId} (pref desligada: ${recipients.skippedByPref}, não assiste: ${recipients.skippedNotWatching}).`);
        continue;
      }

      const title = `Novo Episódio! 🍿`;
      const body = seriesName
        ? `T${newSeason}:E${newEpisode} de "${seriesName}" acaba de ficar disponível. Vem assistir no Play Infinity!`
        : `Acabou de sair um episódio inédito de uma série que você acompanha. Vem assistir!`;

      // 4. Enviar PUSH em lotes de 500 (limite do sendEachForMulticast),
      // reaproveitando o payload/canal existentes (sem custo novo).
      // Clique abre a série (url+tmdbId) e a tag é por série: episódio de
      // outra série não substitui esta notificação na bandeja.
      const deadTokens = new Set<string>();
      let sentOk = 0;
      let chunkFailures = 0;
      for (let i = 0; i < uniqueTokens.length; i += 500) {
        const chunk = uniqueTokens.slice(i, i + 500);
        try {
          const response = await messaging.sendEachForMulticast(
            buildPushPayload(title, body, chunk, {
              type: "new_episode",
              tmdbId: String(tmdbId),
              season: String(newSeason),
              episode: String(newEpisode),
              url: `/?pushTmdbId=${tmdbId}`,
              tag: `new_episode_${tmdbId}`,
            }) as any
          );
          sentOk += response.successCount;
          response.responses?.forEach((r: any, idx: number) => {
            if (!r?.success && isDeadFcmTokenError(r?.error)) deadTokens.add(chunk[idx]);
          });
        } catch (chunkErr) {
          chunkFailures++;
          console.warn(`[CatalogWatcher] Lote de push falhou (TMDB ${tmdbId}):`, (chunkErr as Error)?.message || chunkErr);
        }
      }
      // Poda de token morto nos docs dos donos (só código que prova morte).
      if (deadTokens.size > 0) {
        const seenDocIds = new Set<string>();
        for (const docSnap of candidateDocs) {
          const refKey = docSnap.ref?.path || docSnap.id;
          if (!docSnap.ref || seenDocIds.has(refKey)) continue;
          seenDocIds.add(refKey);
          const owned = [
            ...(typeof docSnap.data?.fcmToken === "string" ? [docSnap.data.fcmToken] : []),
            ...(Array.isArray(docSnap.data?.fcmTokens) ? docSnap.data.fcmTokens : []),
          ].filter((t: any) => typeof t === "string" && t.trim());
          const remaining = [...new Set(owned)].filter((t) => !deadTokens.has(t));
          if (remaining.length === [...new Set(owned)].length) continue;
          const update: any = { fcmTokens: remaining };
          if (remaining.length === 0) {
            const FieldValue = getAdminFieldValue();
            update.fcmToken = FieldValue ? FieldValue.delete() : null;
          } else {
            update.fcmToken = remaining[remaining.length - 1];
          }
          await docSnap.ref.update(update).catch(() => undefined);
        }
      }
      // Nenhum lote entregou e houve falha transitória: re-tenta no
      // próximo ciclo em vez de consumir o episódio em silêncio.
      if (sentOk === 0 && chunkFailures > 0) failedTmdbIds.push(tmdbId);
      console.log(`[CatalogWatcher] Push direcionado: ${recipients.eligibleUsers} usuários/${uniqueTokens.length} dispositivos (TMDB ID: ${tmdbId}, Série: ${seriesLabel}; pref desligada: ${recipients.skippedByPref}).`);

    } catch (err) {
      console.error(`[CatalogWatcher] Erro ao notificar série TMDB ${tmdbId}:`, err);
      failedTmdbIds.push(tmdbId);
    }
  }
  return failedTmdbIds;
}
