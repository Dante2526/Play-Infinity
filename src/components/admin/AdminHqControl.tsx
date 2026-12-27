import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Globe,
  Loader2,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Trash2,
  XCircle,
} from "lucide-react";
import { adminFetch } from "../../services/adminApi";

/**
 * Controle HQ Now + mangás (aba Saúde): liga/desliga os quadrinhos, as
 * fontes de mangá (Jon/MangaLivre) e o teste de 30 min, troca de
 * domínio sem deploy e limpar cache. Fala só com
 * /api/admin/hq-control (requireAdminAuth no servidor); a config mora
 * em system_settings/hq_settings e vale em até ~1min nas rotas /api/hq.
 * Backend antigo (sem os campos de mangá) não quebra: as fontes só
 * aparecem quando o status traz jonEnabled/mangaEnabled/domínios/health.
 */

interface ProviderHealth {
  provider?: string;
  id?: string;
  name?: string;
  status?: string;
  ok?: boolean;
  healthy?: boolean;
  enabled?: boolean;
  latencyMs?: number | null;
  note?: string;
  error?: string;
}

interface HqControlStatus {
  success: boolean;
  enabled: boolean;
  trialEnabled: boolean;
  siteUrl: string | null;
  graphqlUrl: string | null;
  effectiveSiteUrl: string;
  effectiveGraphqlUrl: string;
  siteUrlSource: "firestore" | "env" | "default";
  graphqlUrlSource: "firestore" | "env" | "default";
  source: "firestore" | "default" | "last-known";
  docExists: boolean | null;
  updatedAt: string | null;
  updatedBy: string | null;
  lastError: string | null;
  health: { status: string; latencyMs: number | null; note?: string; error?: string } | null;
  // Fontes de mangá — opcionais p/ compatibilidade com backend antigo.
  jonEnabled?: boolean;
  mangaEnabled?: boolean;
  kamiEnabled?: boolean;
  orangeEnabled?: boolean;
  oxeEnabled?: boolean;
  kitsuneEnabled?: boolean;
  flixEnabled?: boolean;
  jonSiteUrl?: string | null;
  mangaSiteUrl?: string | null;
  kamiSiteUrl?: string | null;
  orangeSiteUrl?: string | null;
  oxeSiteUrl?: string | null;
  kitsuneSiteUrl?: string | null;
  flixSiteUrl?: string | null;
  effectiveJonSiteUrl?: string | null;
  effectiveMangaSiteUrl?: string | null;
  effectiveKamiSiteUrl?: string | null;
  effectiveOrangeSiteUrl?: string | null;
  effectiveOxeSiteUrl?: string | null;
  effectiveKitsuneSiteUrl?: string | null;
  effectiveFlixSiteUrl?: string | null;
  jonSiteUrlSource?: "firestore" | "env" | "default";
  mangaSiteUrlSource?: "firestore" | "env" | "default";
  kamiSiteUrlSource?: "firestore" | "env" | "default";
  orangeSiteUrlSource?: "firestore" | "env" | "default";
  oxeSiteUrlSource?: "firestore" | "env" | "default";
  kitsuneSiteUrlSource?: "firestore" | "env" | "default";
  flixSiteUrlSource?: "firestore" | "env" | "default";
  healthProviders?: Record<string, ProviderHealth | null> | ProviderHealth[] | null;
  cache: {
    diskFiles: number;
    diskBytes: number;
    diskMaxBytes: number;
    metadataEntries: number | null;
    coverEntries: number | null;
    inflight: number | null;
  };
  actions?: {
    settingsSaved?: boolean;
    domainsChanged?: boolean;
    cacheCleared?: { diskFilesRemoved: number; diskBytesFreed: number; metadataCleared: boolean };
  };
  error?: string;
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** Health de uma fonte em healthProviders (record ou array); null = sem prova. */
function providerHealth(
  healthProviders: HqControlStatus["healthProviders"],
  keys: string[],
): ProviderHealth | null {
  if (!healthProviders) return null;
  const matches = (value: string | undefined) =>
    !!value && keys.some((key) => value.toLowerCase().includes(key));
  if (Array.isArray(healthProviders)) {
    return (
      healthProviders.find((entry) => entry && (matches(entry.provider) || matches(entry.id) || matches(entry.name))) ??
      null
    );
  }
  for (const [key, entry] of Object.entries(healthProviders)) {
    if (entry && (matches(key) || matches(entry.provider) || matches(entry.id) || matches(entry.name))) return entry;
  }
  return null;
}

function healthLine(health: ProviderHealth | null, enabled: boolean): string {
  if (!enabled) return "Desligada pelo painel: os títulos desta fonte somem dos Mangás.";
  if (!health) return "Ligada — sem prova de resposta neste instante.";
  const ok = health.ok ?? health.healthy;
  const parts = [health.status || (ok === true ? "ok" : ok === false ? "falhou" : "sem status")];
  if (health.latencyMs !== null && health.latencyMs !== undefined) parts.push(`${health.latencyMs}ms`);
  const detail = health.error || health.note;
  return `Última checagem: ${parts.join(", ")}${detail ? ` — ${detail}` : ""}.`;
}

const SOURCE_LABEL: Record<string, string> = {
  firestore: "salvo no painel",
  env: "variável do servidor",
  default: "padrão",
};

export function AdminHqControl() {
  const [status, setStatus] = useState<HqControlStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [siteInput, setSiteInput] = useState("");
  const [graphqlInput, setGraphqlInput] = useState("");
  const [jonInput, setJonInput] = useState("");
  const [mangaInput, setMangaInput] = useState("");
  const [kamiInput, setKamiInput] = useState("");
  const [orangeInput, setOrangeInput] = useState("");
  const [oxeInput, setOxeInput] = useState("");
  const [kitsuneInput, setKitsuneInput] = useState("");
  const [flixInput, setFlixInput] = useState("");
  const seqRef = useRef(0);

  const applyStatus = useCallback((data: HqControlStatus) => {
    setStatus(data);
    setSiteInput(data.siteUrl ?? "");
    setGraphqlInput(data.graphqlUrl ?? "");
    setJonInput(data.jonSiteUrl ?? "");
    setMangaInput(data.mangaSiteUrl ?? "");
    setKamiInput(data.kamiSiteUrl ?? "");
    setOrangeInput(data.orangeSiteUrl ?? "");
    setOxeInput(data.oxeSiteUrl ?? "");
    setKitsuneInput(data.kitsuneSiteUrl ?? "");
    setFlixInput(data.flixSiteUrl ?? "");
  }, []);

  const load = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const res = await adminFetch("/api/admin/hq-control", { cache: "no-store" });
      const data = (await res.json()) as HqControlStatus;
      if (seq !== seqRef.current) return;
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao ler o controle do HQ Now.");
      applyStatus(data);
      setError("");
    } catch (err: any) {
      if (seq === seqRef.current) setError(err?.message || "Erro de rede ao ler o controle do HQ Now.");
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, [applyStatus]);

  useEffect(() => {
    void load();
  }, [load]);

  const post = async (action: string, body: Record<string, unknown>, successMessage: string) => {
    if (busy) return;
    setBusy(action);
    setError("");
    setNotice("");
    try {
      const res = await adminFetch("/api/admin/hq-control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = (await res.json()) as HqControlStatus;
      if (!res.ok || !data.success) throw new Error(data.error || "Não foi possível salvar.");
      applyStatus(data);
      let message = successMessage;
      const cleared = data.actions?.cacheCleared;
      if (cleared) {
        message += ` Cache: ${cleared.diskFilesRemoved} arquivo(s) removido(s), ${formatBytes(cleared.diskBytesFreed)} liberados${cleared.metadataCleared ? ", metadados limpos" : ""}.`;
      }
      setNotice(message);
    } catch (err: any) {
      setError(err?.message || "Erro de rede ao salvar.");
    } finally {
      setBusy(null);
    }
  };

  // Backend antigo sem campos de mangá: esconde as fontes (sem quebrar).
  const hasMangaControl =
    status !== null &&
    (status.jonEnabled !== undefined ||
      status.mangaEnabled !== undefined ||
      status.jonSiteUrl !== undefined ||
      status.mangaSiteUrl !== undefined ||
      status.effectiveJonSiteUrl !== undefined ||
      status.effectiveMangaSiteUrl !== undefined ||
      status.healthProviders !== undefined);

  const mangaSources =
    status && hasMangaControl
      ? [
          {
            key: "jon" as const,
            label: "Jon",
            enabled: status.jonEnabled !== false,
            input: jonInput,
            setInput: setJonInput,
            savedUrl: status.jonSiteUrl ?? null,
            effectiveUrl: status.effectiveJonSiteUrl ?? null,
            source: status.jonSiteUrlSource,
            health: providerHealth(status.healthProviders, ["jon"]),
            toggleBody: { jonEnabled: status.jonEnabled === false },
            saveBody: { jonSiteUrl: jonInput.trim() === "" ? null : jonInput.trim() },
            resetBody: { jonSiteUrl: null },
          },
          {
            key: "manga" as const,
            label: "MangaLivre",
            enabled: status.mangaEnabled !== false,
            input: mangaInput,
            setInput: setMangaInput,
            savedUrl: status.mangaSiteUrl ?? null,
            effectiveUrl: status.effectiveMangaSiteUrl ?? null,
            source: status.mangaSiteUrlSource,
            health: providerHealth(status.healthProviders, ["mangalivre", "manga"]),
            toggleBody: { mangaEnabled: status.mangaEnabled === false },
            saveBody: { mangaSiteUrl: mangaInput.trim() === "" ? null : mangaInput.trim() },
            resetBody: { mangaSiteUrl: null },
          },
          {
            key: "kami" as const,
            label: "Kami Sama (Dragon Ball)",
            enabled: status.kamiEnabled !== false,
            input: kamiInput,
            setInput: setKamiInput,
            savedUrl: status.kamiSiteUrl ?? null,
            effectiveUrl: status.effectiveKamiSiteUrl ?? null,
            source: status.kamiSiteUrlSource,
            health: providerHealth(status.healthProviders, ["kamisama", "kami"]),
            toggleBody: { kamiEnabled: status.kamiEnabled === false },
            saveBody: { kamiSiteUrl: kamiInput.trim() === "" ? null : kamiInput.trim() },
            resetBody: { kamiSiteUrl: null },
          },
          {
            key: "orange" as const,
            label: "OrangeManga (mangás gerais)",
            enabled: status.orangeEnabled !== false,
            input: orangeInput,
            setInput: setOrangeInput,
            savedUrl: status.orangeSiteUrl ?? null,
            effectiveUrl: status.effectiveOrangeSiteUrl ?? null,
            source: status.orangeSiteUrlSource,
            health: providerHealth(status.healthProviders, ["orangemanga", "orange"]),
            toggleBody: { orangeEnabled: status.orangeEnabled === false },
            saveBody: { orangeSiteUrl: orangeInput.trim() === "" ? null : orangeInput.trim() },
            resetBody: { orangeSiteUrl: null },
          },
          {
            key: "oxe" as const,
            label: "OxeAnimes/Taiyo (clássicos)",
            enabled: status.oxeEnabled !== false,
            input: oxeInput,
            setInput: setOxeInput,
            savedUrl: status.oxeSiteUrl ?? null,
            effectiveUrl: status.effectiveOxeSiteUrl ?? null,
            source: status.oxeSiteUrlSource,
            health: providerHealth(status.healthProviders, ["oxe"]),
            toggleBody: { oxeEnabled: status.oxeEnabled === false },
            saveBody: { oxeSiteUrl: oxeInput.trim() === "" ? null : oxeInput.trim() },
            resetBody: { oxeSiteUrl: null },
          },
          {
            key: "kitsune" as const,
            label: "KitSuneYako (Death Note/Yu Yu)",
            enabled: status.kitsuneEnabled !== false,
            input: kitsuneInput,
            setInput: setKitsuneInput,
            savedUrl: status.kitsuneSiteUrl ?? null,
            effectiveUrl: status.effectiveKitsuneSiteUrl ?? null,
            source: status.kitsuneSiteUrlSource,
            health: providerHealth(status.healthProviders, ["kitsune"]),
            toggleBody: { kitsuneEnabled: status.kitsuneEnabled === false },
            saveBody: { kitsuneSiteUrl: kitsuneInput.trim() === "" ? null : kitsuneInput.trim() },
            resetBody: { kitsuneSiteUrl: null },
          },
          {
            key: "flix" as const,
            label: "MangaFlix (Dragon Ball/Yu Yu completos)",
            enabled: status.flixEnabled !== false,
            input: flixInput,
            setInput: setFlixInput,
            savedUrl: status.flixSiteUrl ?? null,
            effectiveUrl: status.effectiveFlixSiteUrl ?? null,
            source: status.flixSiteUrlSource,
            health: providerHealth(status.healthProviders, ["mangaflix", "flix"]),
            toggleBody: { flixEnabled: status.flixEnabled === false },
            saveBody: { flixSiteUrl: flixInput.trim() === "" ? null : flixInput.trim() },
            resetBody: { flixSiteUrl: null },
          },
        ]
      : [];

  const domainsDirty =
    status !== null &&
    (siteInput.trim() !== (status.siteUrl ?? "") || graphqlInput.trim() !== (status.graphqlUrl ?? ""));

  return (
    <div className="bg-[#1c1c1e]/60 border border-white/10 backdrop-blur-xl rounded-[28px] p-6 sm:p-8 shadow-xl animate-fade-in mt-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-6">
        <div>
          <div className="flex items-center gap-3">
            <div className="p-2 bg-violet-500/20 text-violet-300 rounded-xl">
              <BookOpen className="w-5 h-5" />
            </div>
            <h3 className="text-2xl font-bold text-white">Controle HQ Now e Mangás</h3>
            {status && (() => {
              // Sem leitura nenhuma (ex.: quota estourada) o "ligado" é
              // só o padrão fail-open — badge não finge certeza.
              const assumed = status.source === "default" && !!status.lastError;
              const statusBadgeKey = assumed ? "assumed" : status.enabled ? "on" : "off";
              return (
                <span
                  key={statusBadgeKey}
                  className={`flex items-center gap-1.5 px-2 py-1 rounded-lg text-xs font-bold pi-admin-status-flip ${
                    assumed
                      ? "bg-amber-500/20 text-amber-300"
                      : status.enabled
                        ? "bg-emerald-500/20 text-emerald-400"
                        : "bg-red-500/20 text-red-400"
                  }`}
                >
                  {assumed ? <AlertTriangle className="w-3.5 h-3.5" /> : status.enabled ? <CheckCircle2 className="w-3.5 h-3.5" /> : <XCircle className="w-3.5 h-3.5" />}
                  {assumed ? "SEM LEITURA — PADRÃO LIGADO" : status.enabled ? "LIGADO" : "DESLIGADO"}
                </span>
              );
            })()}
          </div>
          <p className="text-white/50 text-sm mt-2 ml-12">
            Liga/desliga os quadrinhos, as fontes de mangá e o teste de 30 min, e troca os domínios sem deploy. Vale em até ~1min;
            desligado, o app mostra “temporariamente indisponível” (ninguém lê página nem capa).
          </p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading || busy !== null}
          className="px-4 py-2 bg-white/10 hover:bg-white/15 disabled:opacity-50 text-white font-bold rounded-xl flex items-center justify-center gap-2 transition-all whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? "pi-admin-refresh-spin" : ""}`} />
          Atualizar
        </button>
      </div>

      {error && (
        <div key={error} className="mb-4 p-4 bg-red-500/10 border border-red-500/20 rounded-xl text-red-400 text-sm font-medium flex items-start gap-3 pi-admin-error-shake">
          <AlertTriangle className="w-5 h-5 shrink-0 mt-0.5" />
          <p>{error}</p>
        </div>
      )}
      {notice && (
        <div key={notice} className="mb-4 p-4 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-emerald-300 text-sm font-medium flex items-start gap-3 pi-admin-success-pop">
          <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5" />
          <p>{notice}</p>
        </div>
      )}

      {loading && !status ? (
        <div className="space-y-3 py-4" role="status" aria-label="Lendo configuração do HQ Now">
          <div className="h-16 rounded-xl border border-white/10 bg-white/[0.02] pi-admin-skeleton" />
          <div className="h-24 rounded-xl border border-white/10 bg-white/[0.02] pi-admin-skeleton" />
        </div>
      ) : status ? (
        <div className="flex flex-col gap-6">
          {status.lastError && (
            <p className="text-xs text-amber-300/90 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{status.lastError}</span>
            </p>
          )}

          {/* Liga/desliga */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-white/10 bg-white/[0.02]">
            <div className="text-sm">
              <p className="text-white font-bold">Quadrinhos no app</p>
              <p className="text-white/50 mt-0.5">
                {status.enabled
                  ? status.health
                    ? `GraphQL respondeu (${status.health.status}${status.health.latencyMs !== null ? `, ${status.health.latencyMs}ms` : ""}).`
                    : "Ligado — sem prova de resposta neste instante."
                  : "Desligado pelo painel: /api/hq responde 503 e o catálogo some do app."}
              </p>
            </div>
            <button
              onClick={() =>
                void post(
                  "toggle",
                  { enabled: !status.enabled },
                  status.enabled ? "HQ Now desligado." : "HQ Now ligado.",
                )
              }
              disabled={busy !== null}
              className={`px-4 py-2.5 disabled:opacity-50 text-white font-bold rounded-xl flex items-center justify-center gap-2 transition-all shrink-0 ${
                status.enabled
                  ? "bg-red-500/80 hover:bg-red-500 shadow-lg shadow-red-500/20"
                  : "bg-emerald-500/80 hover:bg-emerald-500 shadow-lg shadow-emerald-500/20"
              }`}
            >
              {busy === "toggle" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Power className="w-4 h-4" />}
              {status.enabled ? "Desligar HQ" : "Ligar HQ"}
            </button>
          </div>

          {/* Teste de 30 min */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-white/10 bg-white/[0.02]">
            <div className="text-sm">
              <p className="text-white font-bold">Teste de 30 minutos dos quadrinhos</p>
              <p className="text-white/50 mt-0.5">
                {status.trialEnabled
                  ? "Ligado: cliente existente (base/legado/expirado) testa a leitura uma vez por 30 min; quem está no teste grátis geral lê dentro dele. Plus/vitalício lê direto."
                  : "Desligado: ninguém ativa o teste e janela/teste geral não liberam HQ — só Plus/vitalício lê. Ticket já emitido vale até vencer (no máximo o fim da janela)."}
              </p>
            </div>
            <button
              onClick={() =>
                void post(
                  "trial-toggle",
                  { trialEnabled: !status.trialEnabled },
                  status.trialEnabled ? "Teste dos quadrinhos desligado." : "Teste dos quadrinhos ligado.",
                )
              }
              disabled={busy !== null}
              className={`px-4 py-2.5 disabled:opacity-50 text-white font-bold rounded-xl flex items-center justify-center gap-2 transition-all shrink-0 ${
                status.trialEnabled
                  ? "bg-red-500/80 hover:bg-red-500 shadow-lg shadow-red-500/20"
                  : "bg-emerald-500/80 hover:bg-emerald-500 shadow-lg shadow-emerald-500/20"
              }`}
            >
              {busy === "trial-toggle" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Power className="w-4 h-4" />}
              {status.trialEnabled ? "Desligar teste" : "Ligar teste"}
            </button>
          </div>

          {/* Domínios */}
          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.02] flex flex-col gap-4">
            <p className="text-white font-bold text-sm flex items-center gap-2">
              <Globe className="w-4 h-4 text-violet-300" /> Domínios do HQ Now
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <label className="flex flex-col gap-1.5 text-xs text-white/50">
                URL do site (só o domínio)
                <input
                  value={siteInput}
                  onChange={(e) => setSiteInput(e.target.value)}
                  placeholder="https://hq-now.com"
                  inputMode="url"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full px-3 py-2.5 rounded-xl bg-black/30 border border-white/10 text-white text-sm font-mono placeholder:text-white/25 focus:outline-none focus:border-violet-400/60"
                />
                <span>
                  Em uso: <span className="text-white/70 font-mono break-all">{status.effectiveSiteUrl}</span>{" "}
                  ({SOURCE_LABEL[status.siteUrlSource]})
                </span>
              </label>
              <label className="flex flex-col gap-1.5 text-xs text-white/50">
                URL do GraphQL (com /graphql)
                <input
                  value={graphqlInput}
                  onChange={(e) => setGraphqlInput(e.target.value)}
                  placeholder="https://admin.hq-now.com/graphql"
                  inputMode="url"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full px-3 py-2.5 rounded-xl bg-black/30 border border-white/10 text-white text-sm font-mono placeholder:text-white/25 focus:outline-none focus:border-violet-400/60"
                />
                <span>
                  Em uso: <span className="text-white/70 font-mono break-all">{status.effectiveGraphqlUrl}</span>{" "}
                  ({SOURCE_LABEL[status.graphqlUrlSource]})
                </span>
              </label>
            </div>
            <p className="text-xs text-white/40">
              Campo vazio = volta pro padrão. Só https, sem IP/localhost.{" "}
              {status.cache.metadataEntries !== null
                ? "Ao trocar de domínio, os metadados em memória são descartados e as capas/páginas são buscadas do novo host."
                : "Ao trocar de domínio, as buscas novas já usam o novo host; metadados em memória expiram em até 5 min."}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() =>
                  void post(
                    "domains",
                    {
                      siteUrl: siteInput.trim() === "" ? null : siteInput.trim(),
                      graphqlUrl: graphqlInput.trim() === "" ? null : graphqlInput.trim(),
                    },
                    "Domínios salvos — já valem pras próximas buscas.",
                  )
                }
                disabled={busy !== null || !domainsDirty}
                className={`px-4 py-2.5 bg-violet-500 hover:bg-violet-600 disabled:opacity-50 text-white font-bold rounded-xl flex items-center gap-2 transition-all shadow-lg shadow-violet-500/20 ${notice.startsWith("Domínios salvos") && busy === null ? "pi-admin-save-glow" : ""}`}
              >
                {busy === "domains" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                Salvar domínios
              </button>
              <button
                onClick={() =>
                  void post("reset", { siteUrl: null, graphqlUrl: null }, "Domínios restaurados pro padrão.")
                }
                disabled={busy !== null || (status.siteUrl === null && status.graphqlUrl === null)}
                className="px-4 py-2.5 bg-white/10 hover:bg-white/15 disabled:opacity-50 text-white font-bold rounded-xl flex items-center gap-2 transition-all"
              >
                {busy === "reset" ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
                Restaurar padrão
              </button>
            </div>
          </div>

          {/* Fontes de mangá (Jon / MangaLivre) */}
          {hasMangaControl ? (
            <div className="p-4 rounded-xl border border-white/10 bg-white/[0.02] flex flex-col gap-4">
              <p className="text-white font-bold text-sm flex items-center gap-2">
                <BookOpen className="w-4 h-4 text-violet-300" /> Fontes de mangá
              </p>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {mangaSources.map((source) => {
                  const dirty = source.input.trim() !== (source.savedUrl ?? "");
                  return (
                    <div key={source.key} className="flex flex-col gap-3 rounded-xl border border-white/10 bg-black/20 p-4">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-white font-bold text-sm flex items-center gap-2">
                          {source.label}
                          <span
                            className={`flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold ${
                              source.enabled ? "bg-emerald-500/20 text-emerald-400" : "bg-red-500/20 text-red-400"
                            }`}
                          >
                            {source.enabled ? <CheckCircle2 className="w-3 h-3" /> : <XCircle className="w-3 h-3" />}
                            {source.enabled ? "LIGADA" : "DESLIGADA"}
                          </span>
                        </p>
                        <button
                          onClick={() =>
                            void post(
                              `${source.key}-toggle`,
                              source.toggleBody,
                              source.enabled ? `${source.label} desligada.` : `${source.label} ligada.`,
                            )
                          }
                          disabled={busy !== null}
                          className={`px-3 py-2 disabled:opacity-50 text-white text-sm font-bold rounded-xl flex items-center justify-center gap-2 transition-all shrink-0 ${
                            source.enabled
                              ? "bg-red-500/80 hover:bg-red-500 shadow-lg shadow-red-500/20"
                              : "bg-emerald-500/80 hover:bg-emerald-500 shadow-lg shadow-emerald-500/20"
                          }`}
                        >
                          {busy === `${source.key}-toggle` ? <Loader2 className="w-4 h-4 animate-spin" /> : <Power className="w-4 h-4" />}
                          {source.enabled ? "Desligar" : "Ligar"}
                        </button>
                      </div>
                      <p className="text-white/50 text-xs">{healthLine(source.health, source.enabled)}</p>
                      <label className="flex flex-col gap-1.5 text-xs text-white/50">
                        URL do site (só o domínio)
                        <input
                          value={source.input}
                          onChange={(e) => source.setInput(e.target.value)}
                          placeholder="https://…"
                          inputMode="url"
                          autoCapitalize="off"
                          autoCorrect="off"
                          spellCheck={false}
                          className="w-full px-3 py-2.5 rounded-xl bg-black/30 border border-white/10 text-white text-sm font-mono placeholder:text-white/25 focus:outline-none focus:border-violet-400/60"
                        />
                        {source.effectiveUrl && (
                          <span>
                            Em uso: <span className="text-white/70 font-mono break-all">{source.effectiveUrl}</span>
                            {source.source ? ` (${SOURCE_LABEL[source.source]})` : ""}
                          </span>
                        )}
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <button
                          onClick={() =>
                            void post(`${source.key}-domain`, source.saveBody, `Domínio da ${source.label} salvo — já vale pras próximas buscas.`)
                          }
                          disabled={busy !== null || !dirty}
                          className="px-3 py-2 bg-violet-500 hover:bg-violet-600 disabled:opacity-50 text-white text-sm font-bold rounded-xl flex items-center gap-2 transition-all shadow-lg shadow-violet-500/20"
                        >
                          {busy === `${source.key}-domain` ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                          Salvar domínio
                        </button>
                        <button
                          onClick={() =>
                            void post(`${source.key}-reset`, source.resetBody, `Domínio da ${source.label} restaurado pro padrão.`)
                          }
                          disabled={busy !== null || source.savedUrl === null}
                          className="px-3 py-2 bg-white/10 hover:bg-white/15 disabled:opacity-50 text-white text-sm font-bold rounded-xl flex items-center gap-2 transition-all"
                        >
                          {busy === `${source.key}-reset` ? <Loader2 className="w-4 h-4 animate-spin" /> : <RotateCcw className="w-4 h-4" />}
                          Restaurar padrão
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="text-xs text-white/40">
                Campo vazio = volta pro padrão. Só https, sem IP/localhost. Desligar uma fonte tira só os títulos
                dela dos Mangás; a outra fonte e os quadrinhos seguem normais.
              </p>
            </div>
          ) : (
            <p className="text-xs text-white/40 flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>Fontes de mangá (Jon/MangaLivre) ainda não disponíveis neste servidor — o controle aparece aqui quando o backend atualizar.</span>
            </p>
          )}

          {/* Cache */}
          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.02] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="text-sm">
              <p className="text-white font-bold">Cache de páginas e capas</p>
              <p className="text-white/50 mt-0.5">
                {status.cache.diskFiles} arquivo(s) · {formatBytes(status.cache.diskBytes)} de{" "}
                {formatBytes(status.cache.diskMaxBytes)}
                {status.cache.metadataEntries !== null
                  ? ` · ${status.cache.metadataEntries} metadado(s) em memória`
                  : " · metadados em memória expiram sozinhos em até 5 min"}
              </p>
              {status.updatedAt && (
                <p className="text-white/35 text-xs mt-1">
                  Última alteração: {new Date(status.updatedAt).toLocaleString()}
                  {status.updatedBy ? ` por ${status.updatedBy}` : ""}
                </p>
              )}
            </div>
            <button
              onClick={() => void post("cache", { clearCache: true }, "Cache limpo.")}
              disabled={busy !== null}
              className="px-4 py-2.5 bg-white/10 hover:bg-white/15 disabled:opacity-50 text-white font-bold rounded-xl flex items-center justify-center gap-2 transition-all shrink-0"
            >
              {busy === "cache" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
              Limpar cache
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
