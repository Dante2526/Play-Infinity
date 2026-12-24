import React, { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { BookOpen, Crown, Download, WifiOff, X } from "lucide-react";
import { useSubscription } from "../hooks/useSubscription";
import { auth } from "../services/firebase";
import { readActiveProfileId, readActiveProfileKind } from "../services/profileScope";
import { DOWNLOAD_PLUS_REQUIRED_EVENT } from "../services/downloadService";
import {
  PLUS_MONTHLY_FEE_TEXT,
  decideDownloadGate,
  type DownloadGateDecision,
} from "../services/downloadPlanGate";

// Paywall em modo upgrade (plano Plus) só carrega quando o cliente
// aceita a oferta — o chunk continua fora do caminho inicial.
const PaywallModal = lazy(() =>
  import("./PaywallModal").then((m) => ({ default: m.PaywallModal })),
);

/**
 * Trava do download por plano (decisão do dono): o botão aparece para
 * todos; só Plus (R$ 17) ou vitalício baixa. Quem não é, ao clicar,
 * vê o card oferecendo o Plus — CTA abre o PaywallModal em modo
 * upgrade (fluxo Asaas existente, plan "plus").
 *
 * Uso: const { guardDownload, downloadGateModal } = useDownloadPlanGate();
 *      onClick={() => guardDownload(() => baixarDeVerdade())}
 *      e renderizar {downloadGateModal} na página.
 *
 * Loading da assinatura: a ação fica guardada e resolve sozinha
 * quando o plano confirmar — nem baixa, nem mostra card errado, e o
 * timeout de segurança do useSubscription garante que não trava.
 */
export interface PlusFeatureGateCopy {
  /** Rótulo p/ aria: "Download exclusivo do Plano Plus". */
  ariaLabel: string;
  /** Título do card, ex.: "Baixar é do" (+ Plano Plus em gradiente). */
  titlePrefix: string;
  description: React.ReactNode;
  perk: string;
  icon: "download" | "book";
}

const DOWNLOAD_COPY: PlusFeatureGateCopy = {
  ariaLabel: "Download exclusivo do Plano Plus",
  titlePrefix: "Baixar é do",
  description: (
    <>
      Com o Plus você baixa filmes e episódios e assiste{" "}
      <strong className="text-zinc-200">offline, sem internet</strong> — no
      avião, na estrada, onde quiser. Seu plano atual continua valendo
      para assistir online.
    </>
  ),
  perk: "Plus também libera um 2º perfil e 2 telas em perfis diferentes",
  icon: "download",
};

/**
 * Gate genérico de feature Plus (hoje só download): mesma
 * decisão/pending/card, só muda a copy. guard executa a ação se
 * Plus ativo/vitalício, mostra o card se não, e espera o plano
 * confirmar se ainda estiver carregando.
 */
export function usePlusFeatureGate(
  copy: PlusFeatureGateCopy = DOWNLOAD_COPY,
  opts?: { downloadOfferEvent?: boolean },
): {
  guard: (action: () => void | Promise<void>) => void;
  decision: DownloadGateDecision;
  gateModal: React.ReactNode;
  /** Abre o mesmo card quando o servidor nega (403) uma ação já tentada. */
  openOffer: () => void;
} {
  const { isPremium, isPlus, isVitalicio, loading } = useSubscription();
  const [showOffer, setShowOffer] = useState(false);
  const [showPaywall, setShowPaywall] = useState(false);
  const [paywallMounted, setPaywallMounted] = useState(false);
  const pendingActionRef = useRef<{
    action: () => void | Promise<void>;
    at: number;
    profileId: string;
    profileKind: "adult" | "kids";
    accountUid: string | null;
  } | null>(null);
  const decisionRef = useRef<DownloadGateDecision>("pending");

  const openOffer = useCallback(() => setShowOffer(true), []);
  const decision = decideDownloadGate({ loading, isPremium, isPlus, isVitalicio });
  decisionRef.current = decision;

  const guard = useCallback((action: () => void | Promise<void>) => {
    const current = decisionRef.current;
    if (current === "allowed") {
      void action();
    } else if (current === "blocked-plan") {
      setShowOffer(true);
    } else {
      // Plano ainda confirmando: guarda a intenção; o efeito abaixo
      // executa ou oferece assim que o status resolver.
      pendingActionRef.current = {
        action,
        at: Date.now(),
        profileId: readActiveProfileId(),
        profileKind: readActiveProfileKind(),
        accountUid: auth.currentUser?.uid ?? null,
      };
    }
  }, []);

  // Servidor negou o download (403 PLUS_REQUIRED: plano vencido/
  // revogado ou cache local desatualizado): mesmo card da trava
  // local. Só o gate de download escuta — perfis não abrem por isto.
  useEffect(() => {
    if (!opts?.downloadOfferEvent) return;
    // Item 39: download AUTOMÁTICO negado pelo servidor (smart/viagem)
    // nunca abre o card sozinho — oferta só nasce de clique do usuário.
    const onPlusRequired = (event: Event) => {
      if ((event as CustomEvent)?.detail?.userInitiated === false) return;
      setShowOffer(true);
    };
    window.addEventListener(DOWNLOAD_PLUS_REQUIRED_EVENT, onPlusRequired);
    return () => window.removeEventListener(DOWNLOAD_PLUS_REQUIRED_EVENT, onPlusRequired);
  }, [opts?.downloadOfferEvent]);

  useEffect(() => {
    if (decision === "pending" || !pendingActionRef.current) return;
    const pending = pendingActionRef.current;
    pendingActionRef.current = null;
    // Intenção velha (troca de título/página durante a confirmação do
    // plano) não baixa o título anterior: o timeout de segurança do
    // useSubscription resolve em ~8s, 15s é teto generoso.
    if (Date.now() - pending.at > 15_000) return;
    // Intenção não atravessa troca de perfil/conta: download pedido
    // no adulto não nasce no kids (nem na conta seguinte).
    if (pending.profileId !== readActiveProfileId() ||
        pending.profileKind !== readActiveProfileKind() ||
        pending.accountUid !== (auth.currentUser?.uid ?? null)) {
      return;
    }
    const action = pending.action;
    if (decision === "allowed") {
      void action();
    } else {
      setShowOffer(true);
    }
  }, [decision]);

  const gateModal = (
    <>
      {showOffer && (
        <div
          className="fixed inset-0 z-[100] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label={copy.ariaLabel}
        >
          <button
            type="button"
            aria-label="Fechar oferta do Plano Plus"
            className="absolute inset-0 bg-black/80 backdrop-blur-md cursor-pointer animate-fade-in motion-reduce:animate-none"
            onClick={() => setShowOffer(false)}
          />
          <div className="relative w-full max-w-sm rounded-3xl bg-zinc-900 border border-purple-500/30 shadow-[0_0_50px_rgba(168,85,247,0.15)] p-6 text-center animate-in fade-in zoom-in-95 duration-200 motion-reduce:animate-none">
            <button
              type="button"
              onClick={() => setShowOffer(false)}
              className="absolute top-3 right-3 p-2 rounded-full bg-black/40 text-zinc-400 hover:text-white hover:bg-black/60 transition-colors cursor-pointer"
              aria-label="Fechar"
            >
              <X size={18} />
            </button>
            <div className="mx-auto w-14 h-14 rounded-2xl bg-gradient-to-br from-purple-500 to-blue-600 p-[2px] mb-4 shadow-lg shadow-purple-500/20">
              <div className="w-full h-full rounded-2xl bg-zinc-900 flex items-center justify-center">
                {copy.icon === "book" ? (
                  <BookOpen className="text-purple-400 w-7 h-7" />
                ) : (
                  <Download className="text-purple-400 w-7 h-7" />
                )}
              </div>
            </div>
            <h2 className="text-xl font-black text-white mb-2">
              {copy.titlePrefix}{" "}
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-blue-400">
                Plano Plus
              </span>
            </h2>
            <p className="text-sm text-zinc-400 leading-relaxed mb-5">{copy.description}</p>
            <div className="flex items-center justify-center gap-2 text-xs text-zinc-400 mb-5">
              {copy.icon === "book" ? (
                <Crown size={14} className="text-amber-400 shrink-0" />
              ) : (
                <WifiOff size={14} className="text-emerald-400 shrink-0" />
              )}
              <span>{copy.perk}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setShowOffer(false);
                setPaywallMounted(true);
                setShowPaywall(true);
              }}
              className="group relative w-full py-3.5 rounded-xl font-bold text-base overflow-hidden transition-all shadow-lg shadow-purple-600/20 cursor-pointer"
            >
              <div className="absolute inset-0 bg-gradient-to-r from-purple-600 to-blue-600 transition-all group-hover:scale-[1.02]" />
              <span className="relative flex items-center justify-center gap-2 text-white">
                Quero o Plus por R$ {PLUS_MONTHLY_FEE_TEXT}/mês <Crown size={18} />
              </span>
            </button>
            <button
              type="button"
              onClick={() => setShowOffer(false)}
              className="mt-3 w-full py-2.5 rounded-xl text-sm font-semibold text-zinc-400 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
            >
              Agora não
            </button>
          </div>
        </div>
      )}
      {/* Mantido montado apos a 1a abertura: desmontar junto com o
          fechamento cortava a animacao de saida do PaywallModal. */}
      {paywallMounted && (
        <Suspense fallback={null}>
          <PaywallModal isOpen={showPaywall} plan="plus" onClose={() => setShowPaywall(false)} />
        </Suspense>
      )}
    </>
  );

  return { guard, decision, gateModal, openOffer };
}

export function useDownloadPlanGate(): {
  guardDownload: (action: () => void | Promise<void>) => void;
  decision: DownloadGateDecision;
  downloadGateModal: React.ReactNode;
} {
  const { guard, decision, gateModal } = usePlusFeatureGate(DOWNLOAD_COPY, { downloadOfferEvent: true });
  return { guardDownload: guard, decision, downloadGateModal: gateModal };
}
