import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BookOpen, Check, Copy, Gift, Megaphone, Mic, Share2, Sparkles, Wrench, X } from "lucide-react";
import { doc, getDoc, updateDoc } from "firebase/firestore";
import { auth, db } from "../services/firebase";
import { buildReferralLink, generateReferralCode } from "../services/referralService";
import { resolveUserDocRef } from "../services/userDocCloudFetch";
import {
  APP_POPUPS_DOC,
  mergeAppPopupsConfig,
  popupDismissKey,
  visibleAppPopups,
  type AppPopupConfig,
} from "../utils/appPopups";

/**
 * Pop-ups habilitados pelo admin, ao entrar no app. Fechar some na sessão
 * e volta na próxima entrada. O de indicação já traz o link do próprio
 * cliente (mesmo código das Configurações) p/ copiar/compartilhar, e o
 * estado do desconto dele (pendente/aplicado) quando existir. O de
 * quadrinhos leva pra página de HQ pelo CTA (onOpenComics do App) e
 * o clique em "Quero ver" ativa o teste HQ de 30 min no servidor
 * (POST /api/hq/trial/activate, best-effort): cliente existente ganha
 * a janela única; Plus/vitalício/teste geral/pessoa nova não consomem
 * nada — quem decide é o servidor. Kids nem vê o popup (enabled do
 * App já exclui o perfil).
 */
export function AppPopup({ uid, enabled, onOpenComics }: { uid: string | null; enabled: boolean; onOpenComics?: () => void }) {
  const [queue, setQueue] = useState<AppPopupConfig[]>([]);
  const [referralCode, setReferralCode] = useState("");
  const [discountSummary, setDiscountSummary] = useState<any>(null);
  const [copied, setCopied] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const loadedForRef = useRef<string | null>(null);

  useEffect(() => {
    if (!uid || !enabled || loadedForRef.current === uid) return;
    loadedForRef.current = uid;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        // Retry da sincronização do desconto (PUT que falhou antes etc.).
        auth.currentUser?.getIdToken()
          .then((token) => fetch("/api/referral/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: "{}",
          }))
          .catch(() => {});

        const userRef = await resolveUserDocRef(uid).catch(() => null);
        const [configSnap, userSnap] = await Promise.all([
          getDoc(doc(db, "system_settings", APP_POPUPS_DOC)).catch(() => null),
          userRef ? getDoc(userRef).catch(() => null) : Promise.resolve(null),
        ]);
        if (cancelled) return;
        const popups = mergeAppPopupsConfig(configSnap?.exists() ? configSnap.data() : null);
        const visible = visibleAppPopups(popups, uid, (key) => {
          try { return sessionStorage.getItem(key) === "1"; } catch { return false; }
        });
        if (!visible.length) return;

        const userData = userSnap?.exists() ? userSnap.data() : null;
        if (visible.some((p) => p.template === "referral")) {
          const code = userData?.referralCode
            || generateReferralCode(userData?.nome || userData?.name, userData?.email, uid);
          setReferralCode(code);
          if (!userData?.referralCode) {
            if (userRef) updateDoc(userRef, { referralCode: code }).catch(() => {});
          }
          setDiscountSummary(userData?.referralDiscountSummary || null);
        }
        if (!cancelled) setQueue(visible);
      } catch {
        // Popup é cosmético: falha de leitura nunca trava a entrada.
      }
    }, 1200);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [uid, enabled]);

  const current = queue[0] || null;

  const close = useCallback(() => {
    if (!current || !uid) return;
    try { sessionStorage.setItem(popupDismissKey(uid, current), "1"); } catch { /* sessão sem storage */ }
    setLeaving(true);
    window.setTimeout(() => {
      setQueue((prev) => prev.slice(1));
      setLeaving(false);
      setCopied(false);
    }, 180);
  }, [current, uid]);

  useEffect(() => {
    if (!current) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current, close]);

  if (!current || !enabled) return null;

  const isReferral = current.template === "referral";
  const isComics = current.template === "comics";
  const link = referralCode ? buildReferralLink(referralCode) : "";
  const Icon = isReferral ? Gift
    : isComics ? BookOpen
    : current.template === "voice" ? Mic
    : current.template === "maintenance" ? Wrench
    : current.template === "plus" ? Sparkles
    : Megaphone;

  const openComics = async () => {
    close();
    // Ativa o teste HQ antes de navegar (teto de 1,2s) pra vitrine já
    // nascer com a contagem certa; se falhar/demorar, clicar num
    // capítulo ativa do mesmo jeito no servidor.
    try {
      const token = await auth.currentUser?.getIdToken();
      if (token) {
        await Promise.race([
          fetch("/api/hq/trial/activate", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: "{}",
          }),
          new Promise((resolve) => window.setTimeout(resolve, 1200)),
        ]);
      }
    } catch { /* best-effort */ }
    onOpenComics?.();
  };

  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch { /* clipboard indisponível: link segue visível p/ copiar manual */ }
  };

  const shareWhatsApp = () => {
    if (!link) return;
    const msg = encodeURIComponent(
      `Assista a filmes, séries, doramas e animes em alta definição no Play Infinity!\n\nAcesse pelo meu link e teste grátis por 30 minutos:\n${link}`
    );
    window.open(`https://api.whatsapp.com/send?text=${msg}`, "_blank", "noopener,noreferrer");
  };

  const discountNote = isReferral && discountSummary
    ? discountSummary.applied > 0
      ? "Seu desconto de R$ 2 já está aplicado na sua próxima mensalidade. 🎉"
      : discountSummary.pending > 0
        ? `Você tem ${discountSummary.pending} desconto(s) de R$ 2 aguardando a próxima mensalidade.`
        : null
    : null;

  return createPortal(
    <div
      className={`fixed inset-0 z-[95] flex items-end sm:items-center justify-center p-4 bg-black/70 backdrop-blur-sm ${leaving ? "pi-admin-backdrop-out" : "animate-fade-in"}`}
      role="dialog"
      aria-modal="true"
      aria-label={current.title}
      onClick={close}
    >
      <div
        className={`relative w-full max-w-md rounded-[28px] border ${isComics ? "border-purple-500/30" : "border-orange-500/25"} bg-[#141414] p-6 sm:p-7 shadow-2xl ${leaving ? "pi-admin-modal-out" : "pi-admin-modal-in"}`}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={close}
          aria-label="Fechar"
          className="absolute top-4 right-4 p-2 rounded-full text-white/50 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>

        <div className="flex items-start gap-4">
          <div className={`p-3 rounded-2xl shrink-0 ${isComics ? "bg-purple-500/15 text-purple-300" : "bg-orange-500/15 text-orange-400"}`}>
            <Icon className="w-6 h-6" />
          </div>
          <div className="min-w-0 pr-6">
            <h3 className="text-lg sm:text-xl font-black text-white leading-snug">{current.title}</h3>
            <p className="mt-2 text-sm text-neutral-400 leading-relaxed">{current.body}</p>
          </div>
        </div>

        {discountNote && (
          <p className="mt-4 rounded-xl bg-emerald-500/10 border border-emerald-500/25 px-3.5 py-2.5 text-sm font-semibold text-emerald-300">
            {discountNote}
          </p>
        )}

        {isReferral && link && (
          <>
            <div className="mt-5 bg-black/60 border border-white/10 rounded-xl px-3.5 py-2.5 text-xs text-white/80 font-mono truncate select-all">
              {link}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={copyLink}
                className="px-4 py-3 bg-orange-500 hover:bg-orange-600 active:scale-95 text-white rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer min-h-[48px]"
              >
                {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {copied ? "Copiado!" : current.ctaLabel}
              </button>
              <button
                type="button"
                onClick={shareWhatsApp}
                className="px-4 py-3 bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer min-h-[48px]"
              >
                <Share2 className="w-4 h-4" />
                WhatsApp
              </button>
            </div>
          </>
        )}

        {isComics && (
          <button
            type="button"
            onClick={() => void openComics()}
            className="mt-5 w-full px-4 py-3 bg-purple-600 hover:bg-purple-500 active:scale-95 text-white rounded-xl text-sm font-bold transition-all flex items-center justify-center gap-1.5 cursor-pointer min-h-[48px]"
          >
            <BookOpen className="w-4 h-4" />
            {current.ctaLabel}
          </button>
        )}

        <button
          type="button"
          onClick={close}
          className="mt-4 w-full px-4 py-3 rounded-xl bg-white/5 hover:bg-white/10 text-white/80 text-sm font-bold transition-colors cursor-pointer min-h-[48px]"
        >
          {isReferral || isComics ? "Agora não" : current.ctaLabel}
        </button>
        {queue.length > 1 && (
          <p className="mt-3 text-center text-[11px] text-white/35">
            {queue.length - 1} aviso(s) a seguir
          </p>
        )}
      </div>
    </div>,
    document.body
  );
}
