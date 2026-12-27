import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import { adminFetch } from "../services/adminApi";
import { computeGuardianPanelFit, computeGuardianPanelLayout } from "./guardianPanelLayout";
import {
  Bell,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  X,
  Tv,
  Bug,
  Activity,
  Layers,
  ChevronRight,
  ExternalLink,
  ShieldCheck
} from "lucide-react";

export interface SentinelAlertItem {
  id: string;
  category: "tv" | "bug" | "scraper" | "deploy" | "system";
  title: string;
  message: string;
  level: "info" | "warning" | "error";
  actionTab: "channels" | "bugs" | "health" | "deploy" | "users";
  actionUrl: string;
  detectedAt: number;
}

export interface SentinelStatusData {
  mood: "happy" | "warning" | "alert";
  activeAlerts: SentinelAlertItem[];
  lastCheckTime: number;
  monitoredCounts: {
    channelsTotal: number;
    channelsDown: number;
    channelsSuspect?: number;
    dismissedDown?: number;
    pendingBugs: number;
    cookieOk: boolean;
    vizerOk?: boolean;
    activeAdmins: number;
  };
  badge?: { channelsDown: number; dismissedDown: number; total: number };
  suspects?: Array<{ channelId: string }>;
  instance?: { stale?: boolean; shared?: boolean };
  isProbing: boolean;
  /** Última remoção automática de canais mortos (backend, letra H). */
  autoRemoved?: {
    count: number;
    at: number;
    sources: Array<{ key: string; label: string; count: number }>;
    heldSources?: Array<{ source: string; sourceLabel: string; confirmedDown: number; total: number }>;
  } | null;
  /** Saúde do cliente hoje (telemetria agregada) + último smoke pós-deploy. */
  playHealth?: {
    plays: number;
    failureRate: number;
    worstServer: { label: string; failureRate: number } | null;
    avgStartSec: number | null;
    servers?: Array<{ label: string; attempts: number; failureRate: number; stalls: number; avgStartSec: number | null }>;
    lastSmoke: { ok: boolean; at: number } | null;
    transitions?: {
      total: number;
      preparedRate: number;
      avgSec: number | null;
      servers: Array<{ label: string; total: number; avgSec: number | null }>;
    };
  };
  /** Revalidação de fonte morta da home (backend, letra J). */
  deadSources?: {
    deadTotal: number;
    suspects: number;
    lastCycleAt: number | null;
    degradation: boolean;
  } | null;
}

interface AdminMascotWidgetProps {
  onSelectSection: (section: "users" | "deploy" | "blocks" | "health" | "bugs" | "push" | "channels") => void;
}

// ============================================================================
// Posição arrastável do Byte (persistida por dispositivo via localStorage)
// ============================================================================
const BYTE_POS_STORAGE_KEY = "playinfinity:byteWidgetPos:v1";
const BYTE_EDGE_MARGIN = 10; // px — folga mínima das bordas da tela
const BYTE_DRAG_THRESHOLD = 6; // px — abaixo disso é clique, não arrasto

interface BytePosition {
  x: number;
  y: number;
}

function readSavedPosition(): BytePosition | null {
  try {
    const raw = localStorage.getItem(BYTE_POS_STORAGE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (typeof p?.x !== "number" || typeof p?.y !== "number" || !isFinite(p.x) || !isFinite(p.y)) {
      return null;
    }
    return { x: p.x, y: p.y };
  } catch {
    return null; // storage indisponível (modo privado etc.) — usa o canto padrão
  }
}

function clampToViewport(p: BytePosition, el?: HTMLElement | null): BytePosition {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // Tamanho real do widget; estimativa quando o elemento ainda não existe
  const w = el?.offsetWidth || 104;
  const h = el?.offsetHeight || 48;
  const maxX = Math.max(BYTE_EDGE_MARGIN, vw - w - BYTE_EDGE_MARGIN);
  const maxY = Math.max(BYTE_EDGE_MARGIN, vh - h - BYTE_EDGE_MARGIN);
  return {
    x: Math.min(Math.max(BYTE_EDGE_MARGIN, p.x), maxX),
    y: Math.min(Math.max(BYTE_EDGE_MARGIN, p.y), maxY),
  };
}

function persistPosition(p: BytePosition) {
  try {
    localStorage.setItem(BYTE_POS_STORAGE_KEY, JSON.stringify(p));
  } catch {
    /* storage cheio/indisponível — posição vale só pra sessão atual */
  }
}

export function AdminMascotWidget({ onSelectSection }: AdminMascotWidgetProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [panelClosing, setPanelClosing] = useState(false);
  const closePanel = () => { setPanelClosing(true); setTimeout(() => { setIsOpen(false); setPanelClosing(false); }, 180); };
  const [status, setStatus] = useState<SentinelStatusData | null>(null);
  const [loading, setLoading] = useState(false);
  const [probingNow, setProbingNow] = useState(false);
  const [actionMsg, setActionMsg] = useState("");

  // ===== Byte arrastável: posição, gesto de arrasto e memorização =====
  const asideRef = useRef<HTMLElement | null>(null);
  // null = canto padrão (inferior direito, via classes); objeto = posição custom salva
  const [pos, setPos] = useState<BytePosition | null>(() => {
    const saved = readSavedPosition();
    return saved ? clampToViewport(saved) : null;
  });
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const panelInnerRef = useRef<HTMLDivElement | null>(null);
  const [panelFit, setPanelFit] = useState({ scale: 1, naturalHeight: 0 });
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origLeft: number;
    origTop: number;
    moved: boolean;
    last: BytePosition;
  } | null>(null);
  const swallowClickRef = useRef(false);

  // Re-ajusta na montagem (tamanho real) e quando a janela muda de tamanho/gira
  useEffect(() => {
    setPos((p) => (p ? clampToViewport(p, asideRef.current) : p));
    const onViewportChange = () => {
      setViewport({ width: window.innerWidth, height: window.innerHeight });
      setPos((p) => (p ? clampToViewport(p, asideRef.current) : p));
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("orientationchange", onViewportChange);
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("orientationchange", onViewportChange);
    };
  }, []);

  const beginDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return; // só botão esquerdo
    const aside = asideRef.current;
    if (!aside) return;
    swallowClickRef.current = false; // novo gesto começa limpo
    const rect = aside.getBoundingClientRect();
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      // Sem posição salva o widget fica ancorado por classes (bottom/right):
      // parte da posição real medida na tela na hora do gesto
      origLeft: pos?.x ?? rect.left,
      origTop: pos?.y ?? rect.top,
      moved: false,
      last: pos ?? { x: rect.left, y: rect.top },
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* navegador sem pointer capture — arrasto via move/up ainda funciona */
    }
  };

  const moveDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved) {
      if (Math.abs(dx) < BYTE_DRAG_THRESHOLD && Math.abs(dy) < BYTE_DRAG_THRESHOLD) return;
      d.moved = true;
      setDragging(true);
      setIsOpen(false); // card fecha durante o arrasto
    }
    d.last = clampToViewport({ x: d.origLeft + dx, y: d.origTop + dy }, asideRef.current);
    // Atualiza o DOM direto (sem re-render) pra manter 60fps no arrasto
    const aside = asideRef.current;
    if (aside) {
      aside.style.left = `${d.last.x}px`;
      aside.style.top = `${d.last.y}px`;
      aside.style.right = "auto";
      aside.style.bottom = "auto";
    }
  };

  const endDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (!d.moved) return; // foi um toque/clique comum — deixa o onClick agir
    setDragging(false);
    // O clique sintético disparado logo após soltar não deve abrir o card
    swallowClickRef.current = true;
    const final = clampToViewport(d.last, asideRef.current);
    setPos(final);
    persistPosition(final); // 🧠 memoriza onde o Byte ficou
  };

  const handleWidgetClick = () => {
    if (swallowClickRef.current) {
      swallowClickRef.current = false;
      return;
    }
    if (isOpen) closePanel(); else setIsOpen(true);
  };

  // Duplo clique restaura o canto padrão (inferior direito)
  const handleWidgetDoubleClick = () => {
    swallowClickRef.current = false;
    try {
      localStorage.removeItem(BYTE_POS_STORAGE_KEY);
    } catch {
      /* ignora */
    }
    setPos(null);
    setIsOpen(false);
    // Limpa estilos inline aplicados manualmente durante o último arrasto
    const aside = asideRef.current;
    if (aside) {
      aside.style.left = "";
      aside.style.top = "";
      aside.style.right = "";
      aside.style.bottom = "";
    }
  };

  // Busca status do sentinela
  const fetchStatus = useCallback(async (showLoading = false): Promise<SentinelStatusData | null> => {
    if (showLoading) setLoading(true);
    try {
      const res = await adminFetch("/api/admin/sentinel/status");
      if (res.ok) {
        const data = await res.json();
        if (data.success && data.status) {
          setStatus(data.status);
          return data.status as SentinelStatusData;
        }
      }
    } catch (err) {
      console.warn("[AdminMascotWidget] Falha ao obter status do Sentinela:", err);
    } finally {
      if (showLoading) setLoading(false);
    }
    return null;
  }, []);

  // Força checagem imediata. A bateria é assíncrona no servidor: a
  // resposta vem pending=true e acompanhamos pelo status até
  // lastCheckTime avançar (sem isso o painel ficava com horário velho).
  const handleCheckNow = async () => {
    if (probingNow) return;
    setProbingNow(true);
    const prevCheckTime = status?.lastCheckTime || 0;
    try {
      const res = await adminFetch("/api/admin/sentinel/check-now", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ forcePush: false })
      });
      const data = res.ok ? await res.json().catch(() => null) : null;
      if (data?.success && data.status) setStatus(data.status);
      if (data?.checkNow?.message) setActionMsg(data.checkNow.message);
      if (!data?.checkNow?.pending) return;
      for (let attempt = 0; attempt < 48; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        const fresh = await fetchStatus(false);
        if (fresh && fresh.lastCheckTime > prevCheckTime && !fresh.isProbing) {
          setActionMsg("Verificação concluída.");
          return;
        }
      }
      setActionMsg("Verificação ainda em andamento; o painel atualiza no próximo ciclo de leitura.");
    } catch (err) {
      console.warn("[AdminMascotWidget] Erro ao forçar checagem:", err);
      setActionMsg("Não foi possível iniciar a verificação. Tente de novo.");
    } finally {
      setProbingNow(false);
    }
  };

  useEffect(() => {
    fetchStatus(true);
    const interval = setInterval(() => {
      fetchStatus(false);
    }, 30000); // 30 segundos
    return () => clearInterval(interval);
  }, [fetchStatus]);

  const alerts = status?.activeAlerts || [];
  const alertCount = alerts.length;
  // Verdade na UI: sem status (fetch falhou/401), snapshot velho, canal
  // suspeito/inconclusivo ou queda dispensada NÃO é "100% Online".
  const statusUnknown = !status;
  const statusStale =
    status?.instance?.stale === true ||
    (!!status && status.lastCheckTime > 0 && Date.now() - status.lastCheckTime > 45 * 60 * 1000);
  const suspectCount = status?.suspects?.length ?? status?.monitoredCounts?.channelsSuspect ?? 0;
  const dismissedCount = status?.badge?.dismissedDown ?? status?.monitoredCounts?.dismissedDown ?? 0;
  const rawMood =
    statusUnknown || statusStale
      ? "warning"
      : status!.mood === "happy" && (suspectCount > 0 || dismissedCount > 0)
        ? "warning"
        : status!.mood;

  // Modo noturno automático (00:00 às 06:00) quando está tudo 100% online
  // Permite também testar imediatamente via query param ?byte=sleep ou ?byte=blue
  const isNightHour = (() => {
    try {
      const h = new Date().getHours();
      const params = new URLSearchParams(window.location.search);
      return (h >= 0 && h < 6) || params.get("byte") === "sleep" || params.get("byte") === "blue";
    } catch {
      const h = new Date().getHours();
      return h >= 0 && h < 6;
    }
  })();
  const mood: "happy" | "warning" | "alert" | "sleep" = (rawMood === "happy" && alertCount === 0 && suspectCount === 0 && dismissedCount === 0 && !statusUnknown && !statusStale && isNightHour) ? "sleep" : rawMood;

  // Mantém o Byte dentro da tela quando o balão de alertas aparece/some
  // (a altura do aside muda e o botão pode encostar na borda)
  useEffect(() => {
    setPos((p) => (p ? clampToViewport(p, asideRef.current) : p));
  }, [alertCount, isOpen]);

  // Card expandido sempre dentro da tela, abra pra cima ou pra baixo,
  // com o Byte no canto padrão ou arrastado pra qualquer canto
  const panelLayout = computeGuardianPanelLayout({
    viewportWidth: viewport.width,
    viewportHeight: viewport.height,
    pos,
    asideWidth: asideRef.current?.offsetWidth || 0,
    asideHeight: asideRef.current?.offsetHeight || 0,
  });
  const openUpward = panelLayout.openUpward;

  // Sem rolagem (pedido do Near): mede a altura natural do card e, se
  // passar do espaço livre, reduz o card inteiro proporcionalmente até
  // caber — tudo visível de uma vez, desktop e celular.
  useLayoutEffect(() => {
    if (!isOpen && !panelClosing) return;
    const el = panelInnerRef.current;
    if (!el) return;
    const measure = () => {
      const naturalHeight = el.offsetHeight;
      if (!naturalHeight) return;
      const scale = computeGuardianPanelFit(naturalHeight, panelLayout.maxHeight);
      setPanelFit((prev) =>
        Math.abs(prev.scale - scale) < 0.001 && Math.abs(prev.naturalHeight - naturalHeight) < 1
          ? prev
          : { scale, naturalHeight },
      );
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [isOpen, panelClosing, panelLayout.maxHeight, panelLayout.panelWidth, status, actionMsg, probingNow]);

  // Cores dinâmicas por humor
  const moodColors = {
    happy: {
      aura: "bg-emerald-500/20",
      accent: "#10b981",
      badge: "bg-emerald-500/20 text-emerald-400 border-emerald-500/30",
      glowClass: "filter drop-shadow-[0_0_8px_rgba(16,185,129,0.7)]"
    },
    sleep: {
      aura: "bg-cyan-500/20",
      accent: "#06b6d4",
      badge: "bg-cyan-500/20 text-cyan-300 border-cyan-500/30",
      glowClass: "filter drop-shadow-[0_0_8px_rgba(6,182,212,0.7)]"
    },
    warning: {
      aura: "bg-orange-500/25",
      accent: "#f59e0b",
      badge: "bg-orange-500/20 text-orange-400 border-orange-500/30",
      glowClass: "filter drop-shadow-[0_0_8px_rgba(245,158,11,0.7)]"
    },
    alert: {
      aura: "bg-red-500/30",
      accent: "#ef4444",
      badge: "bg-red-500/20 text-red-400 border-red-500/30",
      glowClass: "filter drop-shadow-[0_0_10px_rgba(239,68,68,0.85)]"
    }
  }[mood];

  return (
    <>
      {/* Botão Flutuante do Mascote (Canto Inferior Direito) */}
      <aside
        ref={asideRef}
        aria-label="Assistente Byte"
        className={`fixed flex flex-col items-end pointer-events-auto select-none ${
          dragging || isOpen ? "z-[70]" : "z-[60]"
        }${pos ? "" : " bottom-3 right-3 sm:bottom-6 sm:right-6"}`}
        style={
          pos
            ? { left: `${pos.x}px`, top: `${pos.y}px`, right: "auto", bottom: "auto" }
            : undefined
        }
      >
        {/* Balão de fala sutil quando recolhido com alertas */}
        {!isOpen && alertCount > 0 && (
          <div
            onClick={() => setIsOpen(true)}
            role="button"
            tabIndex={0}
            className="mb-2 px-3 py-1.5 rounded-2xl bg-[#18181b]/95 border border-red-500/40 text-white text-xs font-semibold shadow-2xl backdrop-blur-md flex items-center gap-1.5 animate-in fade-in slide-in-from-bottom-2 duration-200 motion-reduce:animate-none cursor-pointer max-w-[220px] truncate"
          >
            <span className="w-2 h-2 rounded-full bg-red-500 shrink-0"></span>
            <span className="truncate">{alertCount} {alertCount === 1 ? "alerta pendente!" : "alertas pendentes!"}</span>
          </div>
        )}

        {/* Botão de Pílula com o Mascote */}
        <button
          type="button"
          onPointerDown={beginDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onClick={handleWidgetClick}
          onDoubleClick={handleWidgetDoubleClick}
          style={{ touchAction: "none" }}
          className={`group flex items-center gap-2 p-1.5 sm:gap-2.5 sm:pr-4 rounded-full border shadow-2xl backdrop-blur-xl transition-all duration-300 min-h-[44px] min-w-[44px] sm:min-h-[48px] sm:min-w-[48px] cursor-grab ${
            dragging ? "cursor-grabbing scale-105" : ""
          } ${
            isOpen
              ? "bg-[#1f1f23] border-white/20 scale-105"
              : mood === "alert"
              ? "bg-[#18181b]/90 border-red-500/50 hover:border-red-500 shadow-red-500/20"
              : mood === "warning"
              ? "bg-[#18181b]/90 border-orange-500/40 hover:border-orange-500 shadow-orange-500/20"
              : mood === "sleep"
              ? "bg-[#18181b]/90 border-cyan-500/40 hover:border-cyan-400 shadow-cyan-500/20"
              : "bg-[#18181b]/90 border-emerald-500/30 hover:border-emerald-500 shadow-emerald-500/10"
          }`}
          title="Guardião Byte — clique para o status, arraste para mover, duplo clique volta pro canto padrão"
        >
          {/* Container do Mascote SVG Miniatura */}
          <div className="relative w-9 h-9 sm:w-10 sm:h-10 flex items-center justify-center shrink-0">
            <div className={`absolute inset-0 rounded-full blur-md ${moodColors.aura}`} />
            {alertCount > 0 && (
              <span className="sm:hidden absolute -top-1 -right-1 px-1.5 py-0.2 bg-red-500 text-white font-bold text-[9px] rounded-full shrink-0 z-20">
                {alertCount}
              </span>
            )}
            
            {/* SVG do Mascote */}
            <svg
              className="w-8 h-8 sm:w-9 sm:h-9 relative z-10 transition-transform duration-300 group-hover:scale-110"
              viewBox="0 0 100 100"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              {/* Antena */}
              <line x1="50" y1="22" x2="50" y2="10" stroke="#71717a" strokeWidth="3" strokeLinecap="round" />
              <circle cx="50" cy="8" r="5" fill={moodColors.accent} />

              {/* Orelhas */}
              <rect x="18" y="38" width="6" height="18" rx="3" fill="#3f3f46" />
              <rect x="76" y="38" width="6" height="18" rx="3" fill="#3f3f46" />
              <circle cx="21" cy="47" r="2" fill={moodColors.accent} />
              <circle cx="79" cy="47" r="2" fill={moodColors.accent} />

              {/* Cabeça */}
              <rect x="24" y="22" width="52" height="48" rx="18" fill="#18181b" stroke="#3f3f46" strokeWidth="2.5" />
              {/* Visor */}
              <rect x="29" y="30" width="42" height="30" rx="12" fill="#09090b" stroke="#27272a" strokeWidth="1.5" />

              {/* Expressões dos Olhos */}
              {mood === "alert" ? (
                <g className={moodColors.glowClass}>
                  <circle cx="39" cy="44" r="6" fill="#ef4444" />
                  <path d="M36 41 L42 47 M42 41 L36 47" stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" />
                  <circle cx="61" cy="44" r="6" fill="#ef4444" />
                  <path d="M58 41 L64 47 M64 41 L58 47" stroke="#ffffff" strokeWidth="1.5" strokeLinecap="round" />
                  <ellipse cx="50" cy="53" rx="3.5" ry="4" fill="#ef4444" />
                </g>
              ) : mood === "warning" ? (
                <g className={moodColors.glowClass}>
                  <ellipse cx="40" cy="44" rx="4.5" ry="5.5" fill="#f59e0b" />
                  <circle cx="42" cy="42" r="1.5" fill="#ffffff" />
                  <ellipse cx="60" cy="44" rx="4.5" ry="5.5" fill="#f59e0b" />
                  <circle cx="62" cy="42" r="1.5" fill="#ffffff" />
                  <line x1="46" y1="52" x2="54" y2="52" stroke="#f59e0b" strokeWidth="2" strokeLinecap="round" />
                </g>
              ) : mood === "sleep" ? (
                <g className={moodColors.glowClass}>
                  {/* Olhos Fechados Dormindo */}
                  <path d="M35 44 Q40 48 45 44" stroke="#06b6d4" strokeWidth="2.5" strokeLinecap="round" fill="none" />
                  <path d="M55 44 Q60 48 65 44" stroke="#06b6d4" strokeWidth="2.5" strokeLinecap="round" fill="none" />
                  {/* Zzz sutil */}
                  <text x="68" y="32" fill="#06b6d4" fontSize="9" fontWeight="bold" opacity="0.85">z</text>
                  <text x="74" y="24" fill="#06b6d4" fontSize="11" fontWeight="bold">Z</text>
                </g>
              ) : (
                <g className={moodColors.glowClass}>
                  <ellipse cx="40" cy="44" rx="4.5" ry="6" fill="#10b981" />
                  <circle cx="42" cy="42" r="1.5" fill="#ffffff" />
                  <ellipse cx="60" cy="44" rx="4.5" ry="6" fill="#10b981" />
                  <circle cx="62" cy="42" r="1.5" fill="#ffffff" />
                  <path d="M46 51 Q50 54 54 51" stroke="#10b981" strokeWidth="2" strokeLinecap="round" fill="none" />
                </g>
              )}

              {/* Propulsor Base */}
              <ellipse cx="50" cy="72" rx="8" ry="2.5" fill="#3f3f46" />
              <polygon points="45,74 55,74 50,81" fill={moodColors.accent} opacity="0.85" />
            </svg>
          </div>

          {/* Rótulo de Texto + Indicador */}
          <div className="hidden sm:flex flex-col text-left">
            <div className="flex items-center gap-1.5">
              <span className="text-white font-black text-xs tracking-wide">Byte</span>
              {alertCount > 0 && (
                <span className="px-1.5 py-0.2 bg-red-500 text-white font-bold text-[10px] rounded-full shrink-0">
                  {alertCount}
                </span>
              )}
            </div>
            <span className="text-[10px] text-white/50 leading-tight">
              {mood === "alert" ? "Quedas detectadas" : statusUnknown ? "Sem status" : statusStale ? "Status velho" : mood === "warning" ? "Requer atenção" : mood === "sleep" ? "Modo Noturno (Zzz)" : "100% Online"}
            </span>
          </div>
        </button>

        {/* Modal / Card Expansível do Mascote */}
        {(isOpen || panelClosing) && (
          <div
            style={{
              width: `${panelLayout.panelWidth * panelFit.scale}px`,
              height: panelFit.naturalHeight ? `${panelFit.naturalHeight * panelFit.scale}px` : undefined,
              left: `${panelLayout.offsetLeft + (panelLayout.alignRight ? panelLayout.panelWidth * (1 - panelFit.scale) : 0)}px`,
            }}
            className={`absolute ${panelClosing ? "pi-admin-panel-out" : "animate-in fade-in zoom-in-95 duration-200"} motion-reduce:animate-none ${
              openUpward ? "bottom-14" : "top-14"
            }`}
          >
          <div
            ref={panelInnerRef}
            style={{
              width: `${panelLayout.panelWidth}px`,
              transform: `scale(${panelFit.scale})`,
              transformOrigin: openUpward ? "bottom left" : "top left",
            }}
            className="bg-[#121214]/95 border border-white/15 rounded-2xl p-3 shadow-2xl backdrop-blur-2xl flex flex-col gap-2 overflow-hidden"
          >
            
            {/* Header do Card */}
            <div className="flex items-center justify-between pb-1.5 border-b border-white/10">
              <div className="flex items-center gap-2 min-w-0">
                <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${mood === "alert" ? "bg-red-500 motion-safe:animate-pulse" : mood === "warning" ? "bg-orange-500" : mood === "sleep" ? "bg-cyan-400 motion-safe:animate-pulse" : "bg-emerald-500"}`} />
                <h3 className="text-white font-bold text-sm tracking-wide truncate">
                  Guardião da Plataforma
                </h3>
              </div>
              <button
                type="button"
                onClick={closePanel}
                className="w-7 h-7 rounded-full bg-white/5 hover:bg-white/10 flex items-center justify-center text-white/60 hover:text-white transition-colors shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Miolo compacto SEM rolagem: desktop em 2 colunas
                (telemetria | alertas), celular empilhado e enxuto */}
            <div className={`grid gap-2 ${panelLayout.panelWidth >= 560 ? "grid-cols-[1.15fr_0.85fr]" : "grid-cols-1"}`}>
            {/* Balão de Fala do Mascote */}
            <div className="p-2 rounded-xl bg-white/5 border border-white/10 flex items-start gap-2 min-w-0">
              <div className="w-6 h-6 rounded-lg bg-black/40 border border-white/10 flex items-center justify-center shrink-0">
                <ShieldCheck className={`w-3.5 h-3.5 ${mood === "alert" ? "text-red-400" : mood === "warning" ? "text-orange-400" : mood === "sleep" ? "text-cyan-400" : "text-emerald-400"}`} />
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-white text-[11px] leading-tight font-medium break-words [overflow-wrap:anywhere]">
                  {statusUnknown
                    ? "Não consegui ler meu status agora, chefe — não vou fingir que está tudo bem. Tente Testar Agora ou recarregue o painel."
                    : statusStale
                    ? "Meu último status está velho, chefe — a verificação pode estar parada. Não confie no verde até a próxima bateria."
                    : mood === "sleep"
                    ? "Zzz... Modo Noturno ativo. Sistema calmo e monitorando tudo nos bastidores, chefe!"
                    : alertCount === 0 && suspectCount > 0
                    ? `Sem queda confirmada, chefe, mas ${suspectCount} canal(is) estão inconclusivos/suspeitos — ainda sem prova de que estão no ar.`
                    : alertCount === 0 && dismissedCount > 0
                    ? `Sem alerta visível, chefe, mas ${dismissedCount} canal(is) fora do ar estão dispensados por você.`
                    : alertCount === 0
                    ? "Tudo funcionando perfeitamente, chefe! Todos os canais, bugs e conexões estão sob controle."
                    : alertCount === 1
                    ? "Atenção chefe: encontrei 1 ocorrência que requer sua ação no painel."
                    : `Atenção chefe: encontrei ${alertCount} ocorrências que precisam de atenção no painel.`}
                </p>
                {status?.lastCheckTime ? (
                  <span className="text-[10px] leading-tight text-white/40 block mt-0.5 break-words [overflow-wrap:anywhere]">
                    Última verificação: {new Date(status.lastCheckTime).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}
                  </span>
                ) : null}
                {status?.autoRemoved && status.autoRemoved.count > 0 ? (
                  <span className="text-[10px] leading-tight text-white/40 block mt-0.5 break-words [overflow-wrap:anywhere]">
                    Removi {status.autoRemoved.count} canal(is) morto(s) da lista do cliente
                    {" "}({new Date(status.autoRemoved.at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}).
                  </span>
                ) : null}
                {status?.autoRemoved?.heldSources && status.autoRemoved.heldSources.length > 0 ? (
                  <span className="text-[10px] leading-tight text-amber-300/80 block mt-0.5 break-words [overflow-wrap:anywhere]">
                    Guarda anti-catástrofe segurando: {status.autoRemoved.heldSources.map((h) => `${h.sourceLabel} ${h.confirmedDown}/${h.total}`).join(" · ")} — parece queda da fonte, nada removido em massa.
                  </span>
                ) : null}
                {status?.playHealth && status.playHealth.plays > 0 ? (
                  <span className="text-[10px] leading-tight text-white/40 block mt-0.5 break-words [overflow-wrap:anywhere]">
                    Plays hoje: {status.playHealth.plays} · falha {status.playHealth.failureRate}%
                    {status.playHealth.worstServer
                      ? ` · mais falho: ${status.playHealth.worstServer.label} (${status.playHealth.worstServer.failureRate}%)`
                      : ""}
                    {status.playHealth.avgStartSec !== null
                      ? ` · início médio ~${status.playHealth.avgStartSec}s`
                      : ""}
                  </span>
                ) : null}
                {status?.playHealth?.servers && status.playHealth.servers.length > 0 ? (
                  <span className="grid grid-cols-2 gap-x-2 text-[10px] leading-tight text-white/40 mt-0.5">
                    <span className="col-span-2">Por servidor:</span>
                    {status.playHealth.servers.map((s) => (
                      <span key={s.label} className="break-words [overflow-wrap:anywhere]">
                        {s.label} {s.attempts} · {s.failureRate}% · {s.stalls} stalls{s.avgStartSec !== null ? ` · ~${s.avgStartSec}s` : ""}
                      </span>
                    ))}
                  </span>
                ) : null}
                {status?.playHealth?.transitions && status.playHealth.transitions.total > 0 ? (
                  <span className="text-[10px] leading-tight text-white/40 block mt-0.5 break-words [overflow-wrap:anywhere]">
                    Trocas de episódio hoje: {status.playHealth.transitions.total}
                    {" · "}preparadas {status.playHealth.transitions.preparedRate}%
                    {status.playHealth.transitions.avgSec !== null
                      ? ` · média ~${status.playHealth.transitions.avgSec}s`
                      : ""}
                    {status.playHealth.transitions.servers[0]
                      ? ` · mais trocas: ${status.playHealth.transitions.servers[0].label} (${status.playHealth.transitions.servers[0].total}${status.playHealth.transitions.servers[0].avgSec !== null ? `, ~${status.playHealth.transitions.servers[0].avgSec}s` : ""})`
                      : ""}
                  </span>
                ) : null}
                {status?.playHealth?.lastSmoke ? (
                  <span className="text-[10px] leading-tight text-white/40 block mt-0.5 break-words [overflow-wrap:anywhere]">
                    Smoke pós-deploy: {status.playHealth.lastSmoke.ok ? "OK" : "FALHOU"}
                    {" "}({new Date(status.playHealth.lastSmoke.at).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })})
                  </span>
                ) : null}
                {status?.deadSources?.lastCycleAt ? (
                  <span className="text-[10px] leading-tight text-white/40 block mt-0.5 break-words [overflow-wrap:anywhere]">
                    {status.deadSources.degradation
                      ? "Revalidação da home degradada (provável outage) — nada removido em massa, monitorando."
                      : `Fontes mortas removidas da home: ${status.deadSources.deadTotal} · revalidação ok${status.deadSources.suspects > 0 ? ` · ${status.deadSources.suspects} em confirmação` : ""}`}
                  </span>
                ) : null}
                {actionMsg ? (
                  <span className="text-[10px] leading-tight text-white/40 block mt-0.5 break-words [overflow-wrap:anywhere]">{actionMsg}</span>
                ) : null}
              </div>
            </div>

            {/* Lista de Alertas Ativos */}
            {alerts.length > 0 ? (
              <div className="space-y-1.5 min-w-0">
                {alerts.map((al) => (
                  <div
                    key={al.id}
                    className={`p-2 rounded-xl border transition-all ${
                      al.level === "error"
                        ? "bg-red-500/10 border-red-500/30 text-red-200"
                        : "bg-orange-500/10 border-orange-500/30 text-orange-200"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        {al.category === "tv" ? (
                          <Tv className="w-4 h-4 text-orange-400 shrink-0" />
                        ) : al.category === "bug" ? (
                          <Bug className="w-4 h-4 text-red-400 shrink-0" />
                        ) : (
                          <Activity className="w-4 h-4 text-amber-400 shrink-0" />
                        )}
                        <h4 className="text-[11px] font-bold text-white leading-snug break-words [overflow-wrap:anywhere]">{al.title}</h4>
                      </div>
                      <span className="text-[9px] uppercase px-1.5 py-0.5 rounded bg-black/40 text-white/60 font-mono shrink-0">
                        {al.level}
                      </span>
                    </div>

                    <p className="text-[10px] text-white/70 mt-0.5 leading-tight break-words [overflow-wrap:anywhere]">
                      {al.message}
                    </p>

                    {/* Botão de Salto Rápido para a Aba */}
                    <button
                      type="button"
                      onClick={() => {
                        onSelectSection(al.actionTab);
                        setIsOpen(false);
                      }}
                      className="mt-1 w-full py-1 px-2 rounded-lg bg-white/10 hover:bg-white/20 active:scale-98 text-white font-semibold text-[11px] flex items-center justify-center gap-1 transition-all"
                    >
                      <span>Abrir na Aba {al.actionTab === "channels" ? "TV Ao Vivo" : al.actionTab === "bugs" ? "Bugs" : al.actionTab === "deploy" ? "Deploy" : al.actionTab === "users" ? "Usuários" : "Saúde"}</span>
                      <ChevronRight className="w-3.5 h-3.5 text-orange-400" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              /* Resumo dos Contadores Quando Tudo Está 100% */
              <div className="grid grid-cols-2 gap-1.5 text-xs min-w-0">
                <div className="p-1.5 rounded-xl bg-black/30 border border-white/5 flex flex-col">
                  <span className="text-white/40 text-[10px]">TV Ao Vivo</span>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-white font-bold text-xs">{status ? `${Math.max(0, status.monitoredCounts.channelsTotal - status.monitoredCounts.channelsDown - suspectCount)}/${status.monitoredCounts.channelsTotal} Canais OK` : "Sem status"}</span>
                  </div>
                </div>

                <div className="p-1.5 rounded-xl bg-black/30 border border-white/5 flex flex-col">
                  <span className="text-white/40 text-[10px]">Bugs Pendentes</span>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-white font-bold text-xs">{status ? `${status.monitoredCounts.pendingBugs} Pendentes` : "Sem status"}</span>
                  </div>
                </div>

                <div className="p-1.5 rounded-xl bg-black/30 border border-white/5 flex flex-col">
                  <span className="text-white/40 text-[10px]">Vizer & Encontrei</span>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="text-white font-bold text-xs break-words">{!status ? "Sem status" : status.monitoredCounts.cookieOk && status.monitoredCounts.vizerOk !== false ? "Domínios OK" : "Verificar domínios"}</span>
                  </div>
                </div>

                <div className="p-1.5 rounded-xl bg-black/30 border border-white/5 flex flex-col">
                  <span className="text-white/40 text-[10px]">Dispositivos Admin</span>
                  <div className="flex items-center gap-1.5 mt-0.5">
                    <Bell className="w-3.5 h-3.5 text-purple-400" />
                    <span className="text-white font-bold text-xs">{status ? `${status.monitoredCounts.activeAdmins} Registrado(s)` : "Sem status"}</span>
                  </div>
                </div>
              </div>
            )}

            </div>

            {/* Ação do Rodapé: Testar Agora (Centralizado com tamanho natural) */}
            <div className="flex items-center justify-center pt-1.5 border-t border-white/10">
              <button
                type="button"
                onClick={handleCheckNow}
                disabled={probingNow}
                className="w-auto px-5 py-1.5 rounded-lg bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white font-bold text-xs flex items-center justify-center gap-2 transition-all shadow-md shadow-orange-600/20 active:scale-95 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${probingNow ? "motion-safe:animate-spin" : ""}`} />
                <span>{probingNow ? "Testando..." : "Testar Agora"}</span>
              </button>
            </div>

          </div>
          </div>
        )}
      </aside>
    </>
  );
}
