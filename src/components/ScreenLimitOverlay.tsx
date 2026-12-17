import React, { useRef } from "react";
import { MonitorSmartphone } from "lucide-react";
import { useFocusTrap } from "../hooks/useFocusTrap";
import type { ActiveScreenInfo, PlaybackLeaseBlockReason } from "../services/playbackLease";

/**
 * Overlay do limite de telas simultâneas, sobre a capa do título
 * (nunca tela preta, nunca spinner, nunca paywall inventado):
 *  - blocked: 2º aparelho tentou tocar; "Assistir aqui" faz takeover
 *    explícito (encerra o outro), "Agora não" volta sem tocar. No
 *    Plus, reason=same-profile explica: 2 telas só em perfis
 *    diferentes, e nomeia perfil + aparelho que já está tocando.
 *  - revoked: este aparelho foi encerrado por um takeover; o player
 *    já pausou sem fechar/perder posição e "Continuar aqui" assume
 *    de volta, "Fechar" encerra a reprodução.
 * Foco preso no diálogo (Tab/setas/D-pad via useFocusTrap+SmartTV).
 */
export interface ScreenLimitOverlayProps {
  variant: "blocked" | "revoked";
  title?: string;
  backdropUrl?: string;
  active: ActiveScreenInfo[];
  reason?: PlaybackLeaseBlockReason | null;
  busy?: boolean;
  onTakeover: () => void;
  onDismiss: () => void;
}

export const ScreenLimitOverlay: React.FC<ScreenLimitOverlayProps> = ({
  variant,
  title,
  backdropUrl,
  active,
  reason = null,
  busy = false,
  onTakeover,
  onDismiss,
}) => {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, { active: true, onEscape: onDismiss });

  const other = active[0];
  const otherLabel = other?.label;
  const otherProfile = other?.profileName?.trim();
  const sameProfile = variant === "blocked" && reason === "same-profile";
  const heading = sameProfile
    ? "Este perfil já está assistindo em outro aparelho"
    : variant === "blocked"
      ? "Sua conta já está assistindo em outro aparelho"
      : "Começaram a assistir em outro aparelho";
  const where = otherLabel
    ? otherProfile
      ? `perfil ${otherProfile} em ${otherLabel}`
      : otherLabel
    : null;
  const description = sameProfile
    ? `No plano Plus são 2 telas em perfis diferentes — neste mesmo perfil, só uma por vez.${where ? ` Agora está tocando: ${where}.` : ""} Você pode continuar aqui — o outro aparelho pausa — trocar de perfil ou deixar como está.`
    : variant === "blocked"
      ? where
        ? `Agora está tocando: ${where}. Você pode continuar aqui — o outro aparelho pausa — ou deixar como está.`
        : "Você pode continuar aqui — o outro aparelho pausa — ou deixar como está."
      : "Esta reprodução pausou para a outra tela continuar. Você pode continuar aqui de onde parou.";

  return (
    <div
      className="fixed inset-0 z-[100001] flex items-center justify-center overflow-hidden"
      role="presentation"
    >
      {backdropUrl ? (
        <img
          src={backdropUrl}
          alt=""
          className="absolute inset-0 h-full w-full object-cover"
          onError={(e) => { e.currentTarget.style.display = "none"; }}
        />
      ) : null}
      <div className="absolute inset-0 bg-gradient-to-t from-black via-black/80 to-black/50" />
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-label={heading}
        className="relative z-10 mx-4 w-full max-w-md rounded-3xl border border-white/15 bg-neutral-950/90 p-6 text-center shadow-2xl backdrop-blur-md sm:p-8"
      >
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-orange-600/20 text-orange-400">
          <MonitorSmartphone className="h-7 w-7" />
        </div>
        {title ? (
          <p className="mb-1 truncate text-sm font-semibold text-neutral-300">{title}</p>
        ) : null}
        <h2 className="text-xl font-black leading-tight text-white sm:text-2xl">
          {heading}
        </h2>
        <p className="mt-3 text-sm leading-relaxed text-neutral-300">
          {description}
        </p>
        {active.length > 1 && (
          <ul className="mt-3 space-y-1 text-sm text-neutral-400">
            {active.map((screen, index) => (
              <li key={`${screen.label}-${index}`}>
                {screen.profileName?.trim()
                  ? `Perfil ${screen.profileName.trim()} — ${screen.label}`
                  : screen.label}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-6 flex flex-col gap-3">
          <button
            type="button"
            autoFocus
            disabled={busy}
            onClick={onTakeover}
            className="w-full rounded-full bg-orange-600 px-6 py-3.5 text-base font-bold text-white shadow-[0_0_25px_rgba(234,88,12,0.45)] transition hover:bg-orange-500 focus:outline-none focus:ring-4 focus:ring-orange-400/70 active:scale-95 disabled:opacity-60"
          >
            {variant === "blocked" ? "Assistir aqui" : "Continuar aqui"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onDismiss}
            className="w-full rounded-full bg-white/10 px-6 py-3.5 text-base font-semibold text-white transition hover:bg-white/20 focus:outline-none focus:ring-4 focus:ring-white/40 active:scale-95 disabled:opacity-60"
          >
            {variant === "blocked" ? "Agora não" : "Fechar"}
          </button>
        </div>
      </div>
    </div>
  );
};
