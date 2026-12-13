import React, { useEffect, useState } from "react";
import { AlertTriangle, Plane, X } from "lucide-react";
import { getTravelWarnings, renewTravelItem } from "../services/smartDownloads";
import { useDownloadPlanGate } from "./PlusDownloadGate";
import { useKidsProfile } from "../hooks/useKidsProfile";
import { isDownloadVisibleToProfile, readActiveProfileId } from "../services/profileScope";

/**
 * Aviso do modo viagem (7): download offline vencendo em até 3 dias
 * ou já expirado. Aparece fora da página de downloads para o usuário
 * ver antes de viajar; dispensar vale só para esta sessão (o aviso
 * volta na próxima abertura se ainda estiver vencendo). Sem spinner.
 */
export function TravelExpiryBanner({
  onNavigateToDownloads,
}: {
  onNavigateToDownloads?: () => void;
}) {
  const { guardDownload, downloadGateModal } = useDownloadPlanGate();
  const kidsProfile = useKidsProfile();
  const [allWarnings, setWarnings] = useState(() => getTravelWarnings());
  // Título de viagem de outro perfil não aparece no perfil criança.
  const warnings = allWarnings.filter((w) =>
    isDownloadVisibleToProfile(w.item.profileId, readActiveProfileId(), kidsProfile),
  );
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const sync = () => setWarnings(getTravelWarnings());
    window.addEventListener("playinfinity:travel_expiring", sync);
    window.addEventListener("playinfinity:travel_queue_updated", sync);
    window.addEventListener("playinfinity:downloads_updated", sync);
    return () => {
      window.removeEventListener("playinfinity:travel_expiring", sync);
      window.removeEventListener("playinfinity:travel_queue_updated", sync);
      window.removeEventListener("playinfinity:downloads_updated", sync);
    };
  }, []);

  if (dismissed || warnings.length === 0) return null;
  const expired = warnings.filter((w) => w.status === "expired");
  const first = warnings[0].item;

  return (
    <div className="fixed bottom-24 sm:bottom-8 left-4 right-4 sm:left-auto sm:right-8 sm:max-w-sm z-[90] bg-[#161616] border border-amber-500/40 rounded-2xl p-4 shadow-2xl text-white">
      <div className="flex items-start gap-3">
        <div className="p-2 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-400 shrink-0">
          <Plane className="w-4 h-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="font-bold text-sm flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            {expired.length > 0
              ? "Download de viagem expirado"
              : "Download de viagem vencendo"}
          </p>
          <p className="text-xs text-neutral-400 mt-1 leading-relaxed">
            {expired.length > 0
              ? `“${first.title}” expirou e saiu do aparelho. Renove quando estiver online para baixar de novo.`
              : `“${first.title}” vence em até 3 dias. Ele renova sozinho quando você estiver online.`}
            {warnings.length > 1 ? ` (+${warnings.length - 1} outro${warnings.length > 2 ? "s" : ""})` : ""}
          </p>
          <div className="flex items-center gap-2 mt-3">
            <button
              type="button"
              onClick={() => {
                // Expirado = baixar de novo (trava do Plus); vencendo com
                // blob só estende a validade, sem download novo.
                const renew = () => { void renewTravelItem(first.id, { manual: true }); };
                if (warnings[0].status === "expired") guardDownload(renew);
                else renew();
              }}
              className="px-3 py-1.5 rounded-xl bg-orange-600 hover:bg-orange-500 text-white text-xs font-bold transition-all cursor-pointer"
            >
              Renovar agora
            </button>
            {onNavigateToDownloads && (
              <button
                type="button"
                onClick={onNavigateToDownloads}
                className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-all cursor-pointer"
              >
                Ver downloads
              </button>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          className="p-1.5 rounded-lg bg-white/5 hover:bg-white/10 text-neutral-400 hover:text-white transition-all cursor-pointer shrink-0"
          aria-label="Dispensar aviso do modo viagem"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      {downloadGateModal}
    </div>
  );
}

export default TravelExpiryBanner;
