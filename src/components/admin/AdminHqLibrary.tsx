import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { adminFetch } from "../../services/adminApi";
import { ConfirmModal } from "../ConfirmModal";
import { adminStaggerDelayMs } from "../../utils/adminAnimations";
import { useAdminExitGhosts } from "./useAdminExitGhosts";

/**
 * Biblioteca HQ própria: upload de capítulo (CBZ/CBR/PDF) pelo admin.
 * O arquivo sobe como corpo cru (sem multipart) com metadados na query;
 * o servidor extrai, valida e guarda em data/hq-library (fora do cache
 * e do snapshot). Leitura segue Plus/teste pelo mesmo ticket.
 * Presets The Boys preenchem série/coleção/ordem dos spin-offs.
 */

interface LibraryChapter {
  id: string;
  seriesName: string;
  kind: "comics" | "manga";
  chapterName: string;
  number: number | null;
  order: number;
  collectionKey: string | null;
  format: string;
  originalName: string;
  pageCount: number;
  totalBytes: number;
  uploadedAt: string;
}

interface LibraryStatus {
  success: boolean;
  stats: {
    chapters: number;
    series: number;
    pages: number;
    bytes: number;
    maxBytes: number;
    tools: { cbz: boolean; cbr: boolean; pdf: boolean };
    limits: { maxUploadBytes: number; maxPages: number; maxPageBytes: number };
  };
  chapters: LibraryChapter[];
  error?: string;
}

const PRESETS = [
  {
    label: "The Boys: Highland Laddie",
    seriesName: "The Boys: Highland Laddie",
    collectionKey: "the-boys-highland-laddie",
    expected: 6,
  },
  {
    label: "The Boys: Butcher, Baker, Candlestickmaker",
    seriesName: "The Boys: Butcher, Baker, Candlestickmaker",
    collectionKey: "the-boys-butcher-baker",
    expected: 6,
  },
  {
    label: "The Boys: Dear Becky",
    seriesName: "The Boys: Dear Becky",
    collectionKey: "the-boys-dear-becky",
    expected: 8,
  },
] as const;

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

const inputClass =
  "w-full px-3 py-2.5 rounded-xl bg-black/30 border border-white/10 text-white text-sm placeholder:text-white/25 focus:outline-none focus:border-violet-400/60";

export function AdminHqLibrary() {
  const [status, setStatus] = useState<LibraryStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [seriesName, setSeriesName] = useState("");
  const [kind, setKind] = useState<"comics" | "manga">("comics");
  const [publisherName, setPublisherName] = useState("");
  const [chapterName, setChapterName] = useState("");
  const [number, setNumber] = useState("");
  const [collectionKey, setCollectionKey] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [pendingDelete, setPendingDelete] = useState<LibraryChapter | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await adminFetch("/api/admin/hq-library", { cache: "no-store" });
      const data = (await res.json()) as LibraryStatus;
      if (!res.ok || !data.success) throw new Error(data.error || "Erro ao ler a biblioteca.");
      setStatus(data);
      setError("");
    } catch (err: any) {
      setError(err?.message || "Erro de rede ao ler a biblioteca.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const applyPreset = (preset: (typeof PRESETS)[number]) => {
    setSeriesName(preset.seriesName);
    setCollectionKey(preset.collectionKey);
    setKind("comics");
    setPublisherName("Dynamite");
    const uploaded = status?.chapters.filter((c) => c.collectionKey === preset.collectionKey).length ?? 0;
    const next = Math.min(uploaded + 1, preset.expected);
    setNumber(String(next));
    setChapterName(`Capítulo ${next}`);
    setNotice(
      `${preset.label}: ${uploaded} de ${preset.expected} capítulos na biblioteca. Próximo sugerido: #${next}.`,
    );
  };

  const upload = async () => {
    if (!file || busy) return;
    if (!seriesName.trim()) {
      setError("Informe o nome da série antes de enviar.");
      return;
    }
    setBusy("upload");
    setError("");
    setNotice("");
    try {
      const params = new URLSearchParams({
        seriesName: seriesName.trim(),
        kind,
        publisherName: publisherName.trim(),
        chapterName: chapterName.trim(),
        number: number.trim(),
        order: number.trim(),
        collectionKey: collectionKey.trim(),
      });
      const res = await adminFetch(`/api/admin/hq-library/upload?${params.toString()}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "x-file-name": encodeURIComponent(file.name),
        },
        body: file,
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Upload recusado pelo servidor.");
      setNotice(
        `Capítulo guardado: ${data.chapter.seriesName} — ${data.chapter.chapterName} (${data.chapter.pageCount} páginas, ${formatBytes(data.chapter.totalBytes)}). Já aparece na vitrine e no guia.`,
      );
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      const nextNumber = Number(number);
      if (Number.isFinite(nextNumber) && nextNumber > 0) {
        setNumber(String(nextNumber + 1));
        setChapterName(`Capítulo ${nextNumber + 1}`);
      }
      await load();
    } catch (err: any) {
      setError(err?.message || "Erro de rede no upload.");
    } finally {
      setBusy(null);
    }
  };

  const remove = async (chapter: LibraryChapter) => {
    if (busy) return;
    setBusy(chapter.id);
    setError("");
    setNotice("");
    try {
      const res = await adminFetch(`/api/admin/hq-library/${encodeURIComponent(chapter.id)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Não consegui apagar.");
      setNotice("Capítulo apagado da biblioteca.");
      setPendingDelete(null);
      await load();
    } catch (err: any) {
      setError(err?.message || "Erro de rede ao apagar.");
    } finally {
      setBusy(null);
    }
  };

  const tools = status?.stats.tools;
  const chapters = status?.chapters ?? [];
  const { ghosts: chapterGhosts, ghostIds: chapterGhostIds } = useAdminExitGhosts(chapters);
  const displayedChapters = React.useMemo(() => {
    if (chapterGhosts.length === 0) return chapters;
    const merged = [...chapters];
    [...chapterGhosts].sort((a, b) => a.index - b.index).forEach(({ item, index }) => {
      if (!merged.some((c) => c.id === item.id)) {
        merged.splice(Math.min(index, merged.length), 0, item);
      }
    });
    return merged;
  }, [chapters, chapterGhosts]);
  return (
    <div className="mt-6 rounded-[28px] border border-white/10 bg-[#1c1c1e]/60 p-6 shadow-xl backdrop-blur-xl animate-fade-in sm:p-8">
      <div className="mb-6 flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
        <div>
          <div className="flex items-center gap-3">
            <div className="rounded-xl bg-violet-500/20 p-2 text-violet-300">
              <Upload className="h-5 w-5" />
            </div>
            <h3 className="text-2xl font-bold text-white">Biblioteca HQ própria</h3>
          </div>
          <p className="ml-12 mt-2 text-sm text-white/50">
            Suba um capítulo CBZ/CBR/PDF e ele entra na vitrine com leitura Plus/teste.
            Fica guardado na VPS em <span className="font-mono text-white/70">data/hq-library</span>,
            fora do cache e do snapshot — backup é copiar essa pasta.
          </p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading || busy !== null}
          className="flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-white/10 px-4 py-2 font-bold text-white transition-all hover:bg-white/15 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "pi-admin-refresh-spin" : ""}`} /> Atualizar
        </button>
      </div>

      {error && (
        <div key={error} className="mb-4 flex items-start gap-3 rounded-xl border border-red-500/20 bg-red-500/10 p-4 text-sm font-medium text-red-400 pi-admin-error-shake">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
          <p>{error}</p>
        </div>
      )}
      {notice && (
        <div key={notice} className="mb-4 flex items-start gap-3 rounded-xl border border-emerald-500/20 bg-emerald-500/10 p-4 text-sm font-medium text-emerald-300 pi-admin-success-pop">
          <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0" />
          <p>{notice}</p>
        </div>
      )}

      {status && (
        <p className="mb-5 text-sm text-white/50">
          {status.stats.series} série(s) · {status.stats.chapters} capítulo(s) · {status.stats.pages} página(s) ·{" "}
          {formatBytes(status.stats.bytes)} de {formatBytes(status.stats.maxBytes)} · upload até{" "}
          {formatBytes(status.stats.limits.maxUploadBytes)} por capítulo.
          <span className="mt-1 block text-xs text-white/40">
            Formatos neste servidor: CBZ sempre; CBR {tools?.cbr ? "pronto" : "sem unrar/7z na VPS (converta pra CBZ)"};
            PDF {tools?.pdf ? "pronto" : "sem pdftoppm na VPS (converta pra CBZ)"}.
          </span>
        </p>
      )}

      <div className="mb-5 flex flex-wrap gap-2">
        {PRESETS.map((preset) => (
          <button
            key={preset.collectionKey}
            onClick={() => applyPreset(preset)}
            className={`rounded-full border border-violet-500/30 bg-violet-500/10 px-4 py-2 text-sm font-bold text-violet-200 transition hover:bg-violet-500/20 ${collectionKey === preset.collectionKey ? "pi-admin-chip-pop ring-2 ring-violet-400/50" : ""}`}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <label className="flex flex-col gap-1.5 text-xs text-white/50">
          Nome da série
          <input value={seriesName} onChange={(e) => setSeriesName(e.target.value)} placeholder="The Boys: Dear Becky" className={inputClass} />
        </label>
        <label className="flex flex-col gap-1.5 text-xs text-white/50">
          Editora
          <input value={publisherName} onChange={(e) => setPublisherName(e.target.value)} placeholder="Dynamite" className={inputClass} />
        </label>
        <label className="flex flex-col gap-1.5 text-xs text-white/50">
          Nome do capítulo
          <input value={chapterName} onChange={(e) => setChapterName(e.target.value)} placeholder="Capítulo 1" className={inputClass} />
        </label>
        <div className="grid grid-cols-2 gap-4">
          <label className="flex flex-col gap-1.5 text-xs text-white/50">
            Número / ordem
            <input value={number} onChange={(e) => setNumber(e.target.value)} inputMode="decimal" placeholder="1" className={inputClass} />
          </label>
          <label className="flex flex-col gap-1.5 text-xs text-white/50">
            Tipo
            <select value={kind} onChange={(e) => setKind(e.target.value as "comics" | "manga")} className={inputClass}>
              <option value="comics">Quadrinhos</option>
              <option value="manga">Mangás</option>
            </select>
          </label>
        </div>
        <label className="flex flex-col gap-1.5 text-xs text-white/50 md:col-span-2">
          Chave da coleção (opcional — liga no guia de leitura)
          <input value={collectionKey} onChange={(e) => setCollectionKey(e.target.value)} placeholder="the-boys-dear-becky" className={`${inputClass} font-mono`} />
        </label>
        <label className="flex flex-col gap-1.5 text-xs text-white/50 md:col-span-2">
          Arquivo do capítulo (.cbz, .cbr ou .pdf)
          <input
            ref={fileRef}
            type="file"
            accept=".cbz,.zip,.cbr,.rar,.pdf,application/octet-stream"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2.5 text-sm text-white file:mr-3 file:rounded-lg file:border-0 file:bg-violet-500 file:px-3 file:py-1.5 file:font-bold file:text-white"
          />
          {file && <span>{file.name} · {formatBytes(file.size)}</span>}
        </label>
      </div>

      <button
        onClick={() => void upload()}
        disabled={!file || busy !== null}
        className={`mt-5 flex items-center gap-2 rounded-xl bg-violet-500 px-5 py-3 font-bold text-white shadow-lg shadow-violet-500/20 transition-all hover:bg-violet-600 disabled:opacity-50 ${notice.startsWith("Capítulo guardado") && busy === null ? "pi-admin-save-glow" : ""}`}
      >
        {busy === "upload" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
        Enviar capítulo pra biblioteca
      </button>

      <div className="mt-7">
        <p className="mb-3 flex items-center gap-2 text-sm font-bold text-white">
          <BookOpen className="h-4 w-4 text-violet-300" /> Capítulos guardados
        </p>
        {loading && !status ? (
          <div className="space-y-2 py-2" role="status" aria-label="Lendo biblioteca">
            {[0, 1].map((i) => (
              <div key={i} className="h-14 rounded-xl border border-white/10 bg-white/[0.02] pi-admin-skeleton" />
            ))}
          </div>
        ) : status && displayedChapters.length ? (
          <div className="flex flex-col gap-2">
            {displayedChapters.map((chapter, idx) => (
              <div
                key={chapter.id}
                style={!chapterGhostIds.has(chapter.id) ? { animationDelay: `${adminStaggerDelayMs(idx)}ms` } : undefined}
                className={`flex items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/[0.02] px-4 py-3 ${chapterGhostIds.has(chapter.id) ? "pi-admin-delete-exit" : "pi-admin-row-in"}`}
              >
                <div className="min-w-0 text-sm">
                  <p className="truncate font-bold text-white">
                    {chapter.seriesName} — {chapter.chapterName}
                  </p>
                  <p className="truncate text-xs text-white/45">
                    {chapter.pageCount} páginas · {formatBytes(chapter.totalBytes)} · {chapter.format.toUpperCase()} ·{" "}
                    {new Date(chapter.uploadedAt).toLocaleString()}
                    {chapter.collectionKey ? ` · ${chapter.collectionKey}` : ""}
                  </p>
                </div>
                <button
                  onClick={() => setPendingDelete(chapter)}
                  disabled={busy !== null}
                  className="flex shrink-0 items-center gap-2 rounded-xl bg-red-500/80 px-3 py-2 text-sm font-bold text-white transition hover:bg-red-500 disabled:opacity-50"
                >
                  {busy === chapter.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                  Apagar
                </button>
              </div>
            ))}
          </div>
        ) : (
          <p className="rounded-xl border border-white/10 bg-white/[0.02] px-4 py-6 text-center text-sm text-white/45 pi-admin-empty-in">
            Nenhum capítulo próprio ainda. Suba o primeiro CBZ/CBR/PDF acima.
          </p>
        )}
      </div>
      <ConfirmModal
        isOpen={pendingDelete !== null}
        title="Apagar capítulo da biblioteca?"
        message={pendingDelete ? `"${pendingDelete.seriesName} — ${pendingDelete.chapterName}" sai do disco da VPS e some da vitrine. Não dá pra desfazer.` : ""}
        confirmText="Apagar"
        variant="danger"
        iconType="trash"
        loading={busy !== null}
        onConfirm={() => pendingDelete && void remove(pendingDelete)}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
