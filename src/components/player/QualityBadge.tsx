import React from "react";

// Badge de qualidade/CAM reutilizável (top bar da skin, cards, etc.).
// CAM/TS/HDTS = gravação de cinema: aviso âmbar honesto, não esconder.
// Sem qualidade conhecida e sem CAM, não renderiza nada.

interface QualityBadgeProps {
  /** Ex.: "4K", "2160p", "1080p", "FHD", "720p", "HD", "480p", "CAM". */
  quality?: string | null;
  isCam?: boolean;
  className?: string;
}

function normalizeQuality(quality?: string | null): { label: string; isCam: boolean } | null {
  const raw = (quality || "").trim().toUpperCase();
  if (!raw) return null;
  if (/\b(CAM|HDTS|TS|TELESYNC)\b/.test(raw)) return { label: "CAM", isCam: true };
  if (raw.includes("2160") || raw.includes("4K") || raw.includes("UHD")) return { label: "4K", isCam: false };
  if (raw.includes("1080") || raw.includes("FHD") || raw.includes("FULL")) return { label: "1080p", isCam: false };
  if (raw.includes("720") || raw === "HD") return { label: "720p", isCam: false };
  if (raw.includes("480") || raw === "SD") return { label: "480p", isCam: false };
  // Rótulo curto desconhecido (ex.: "HDR") passa como veio; texto longo não é badge.
  return raw.length <= 6 ? { label: raw, isCam: false } : null;
}

export const QualityBadge = React.memo(function QualityBadge({
  quality,
  isCam = false,
  className = "",
}: QualityBadgeProps) {
  const normalized = normalizeQuality(quality);
  const cam = isCam || normalized?.isCam;
  if (!cam && !normalized) return null;
  const label = cam ? "CAM" : normalized!.label;
  return (
    <span
      role="img"
      aria-label={
        cam
          ? "Qualidade CAM: gravação de cinema, imagem e áudio reduzidos"
          : `Qualidade de vídeo ${label}`
      }
      title={cam ? "Gravação de cinema (CAM) — qualidade reduzida" : `Qualidade ${label}`}
      className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-black uppercase tracking-wider border shrink-0 ${
        cam
          ? "bg-amber-500/20 text-amber-300 border-amber-500/50"
          : "bg-white/10 text-white/90 border-white/25"
      } ${className}`}
    >
      {label}
    </span>
  );
});
