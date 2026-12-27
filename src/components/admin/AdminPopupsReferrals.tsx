import React, { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Gift, Loader2, Megaphone, RefreshCw, Save } from "lucide-react";
import { doc, getDoc, setDoc } from "firebase/firestore";
import { db } from "../../services/firebase";
import { adminFetch } from "../../services/adminApi";
import {
  APP_POPUPS_DOC,
  mergeAppPopupsConfig,
  type AppPopupConfig,
} from "../../utils/appPopups";
import type { ClientUser } from "../../types/admin";
import { adminStaggerDelayMs } from "../../utils/adminAnimations";
import { useAdminExitGhosts } from "./useAdminExitGhosts";

interface ReferralCredit {
  id: string;
  referrerId: string;
  referrerName?: string | null;
  referrerEmail?: string | null;
  indicatedId: string;
  indicatedName?: string | null;
  indicatedEmail?: string | null;
  amount: number;
  status: "pending" | "applied" | "used" | "revoked" | "not_applicable";
  grantedAt: string;
  appliedAt?: string | null;
  fullValue?: number | null;
  appliedValue?: number | null;
  validFrom?: string | null;
  validUntil?: string | null;
  usedAt?: string | null;
  revokedAt?: string | null;
  revokeReason?: string | null;
  refundAfterUseAt?: string | null;
}

const STATUS_LABEL: Record<ReferralCredit["status"], { label: string; cls: string }> = {
  pending: { label: "Pendente", cls: "bg-amber-500/15 text-amber-300 border-amber-500/30" },
  applied: { label: "Vigente na próxima fatura", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" },
  used: { label: "Usado", cls: "bg-blue-500/15 text-blue-300 border-blue-500/30" },
  revoked: { label: "Revogado", cls: "bg-red-500/15 text-red-300 border-red-500/30" },
  not_applicable: { label: "Sem mensalidade (vitalício)", cls: "bg-white/10 text-white/60 border-white/20" },
};

const fmtDate = (iso?: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("pt-BR");
};
const fmtMoney = (v?: number | null) =>
  typeof v === "number" ? `R$ ${v.toFixed(2).replace(".", ",")}` : "—";

/**
 * Aba Pop-ups & Indicações: liga/desliga e edita os cards que aparecem ao
 * entrar no app, mostra quem indicou quem e quem está com desconto de
 * R$ 2 vigente/pendente/usado/revogado, com vigência.
 */
export function AdminPopupsReferrals({ usersList }: { usersList: ClientUser[] }) {
  const [popups, setPopups] = useState<AppPopupConfig[]>(() => mergeAppPopupsConfig(null));
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saveError, setSaveError] = useState("");
  const [credits, setCredits] = useState<ReferralCredit[]>([]);
  const [creditsLoading, setCreditsLoading] = useState(true);
  const [creditsError, setCreditsError] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [revokingId, setRevokingId] = useState<string | null>(null);

  useEffect(() => {
    getDoc(doc(db, "system_settings", APP_POPUPS_DOC))
      .then((snap) => setPopups(mergeAppPopupsConfig(snap.exists() ? snap.data() : null)))
      .catch(() => {});
  }, []);

  const loadCredits = useCallback(async () => {
    setCreditsLoading(true);
    setCreditsError("");
    try {
      const res = await adminFetch("/api/admin/referral-credits");
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) throw new Error(data?.error || "Falha ao carregar.");
      setCredits(Array.isArray(data.credits) ? data.credits : []);
    } catch (err: any) {
      setCreditsError(err?.message || "Falha ao carregar os descontos.");
    } finally {
      setCreditsLoading(false);
    }
  }, []);

  useEffect(() => { void loadCredits(); }, [loadCredits]);

  const savePopups = async () => {
    setSaving(true);
    setSaveError("");
    try {
      const nowIso = new Date().toISOString();
      const payload = popups.map((p) => ({ ...p, updatedAt: nowIso }));
      await setDoc(doc(db, "system_settings", APP_POPUPS_DOC), { popups: payload, updatedAt: nowIso }, { merge: true });
      setPopups(payload);
      setSavedAt(new Date().toLocaleTimeString("pt-BR"));
    } catch (err: any) {
      setSaveError(err?.message || "Não foi possível salvar. Confira se está logado como admin.");
    } finally {
      setSaving(false);
    }
  };

  const revokeCredit = async (credit: ReferralCredit) => {
    setRevokingId(credit.id);
    try {
      const res = await adminFetch(`/api/admin/referral-credits/${encodeURIComponent(credit.id)}/revoke`, { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) throw new Error(data?.error || "Falha ao revogar.");
      await loadCredits();
    } catch (err: any) {
      setCreditsError(err?.message || "Falha ao revogar.");
    } finally {
      setRevokingId(null);
    }
  };

  const updatePopup = (id: string, patch: Partial<AppPopupConfig>) =>
    setPopups((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));

  const filteredCredits = useMemo(
    () => credits.filter((c) => statusFilter === "all" || c.status === statusFilter),
    [credits, statusFilter]
  );
  const { ghosts: creditGhosts, ghostIds: creditGhostIds } = useAdminExitGhosts(filteredCredits);
  const displayedCredits = useMemo(() => {
    if (creditGhosts.length === 0) return filteredCredits;
    const merged = [...filteredCredits];
    [...creditGhosts].sort((a, b) => a.index - b.index).forEach(({ item, index }) => {
      if (!merged.some((c) => c.id === item.id)) {
        merged.splice(Math.min(index, merged.length), 0, item);
      }
    });
    return merged;
  }, [filteredCredits, creditGhosts]);
  const counts = useMemo(() => ({
    pending: credits.filter((c) => c.status === "pending").length,
    applied: credits.filter((c) => c.status === "applied").length,
    used: credits.filter((c) => c.status === "used").length,
    revoked: credits.filter((c) => c.status === "revoked").length,
  }), [credits]);

  // Quem indicou quem (árvore já gravada no cadastro de cada cliente).
  const referralPairs = useMemo(
    () => usersList
      .filter((u) => u.referredBy || u.referredByName)
      .map((u) => ({
        indicated: u.name || u.email,
        indicatedEmail: u.email,
        referrer: u.referredByName || u.referredBy,
        root: u.rootReferrerName || null,
        level: typeof u.referralLevel === "number" ? u.referralLevel : null,
      })),
    [usersList]
  );

  return (
    <div className="space-y-8">
      {/* POP-UPS DO APP */}
      <section className="rounded-3xl border border-white/10 bg-white/[0.03] p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
          <h3 className="text-lg font-black text-white flex items-center gap-2">
            <Megaphone className="w-5 h-5 text-orange-400" /> Pop-ups ao entrar no app
          </h3>
          <button
            type="button"
            onClick={savePopups}
            disabled={saving}
            className={`px-4 py-2.5 rounded-xl bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-white text-sm font-bold flex items-center gap-2 cursor-pointer ${savedAt && !saving ? "pi-admin-save-glow" : ""}`}
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
            Salvar pop-ups
          </button>
        </div>
        <p className="text-sm text-white/50 mb-5">
          Habilitado aparece para todos os clientes ao entrar; fechar some naquela sessão e volta na próxima entrada.
          {savedAt && <span key={savedAt} className="text-emerald-300 font-semibold inline-block ml-1 pi-admin-success-pop"> Salvo às {savedAt}.</span>}
        </p>
        {saveError && <p className="mb-4 text-sm text-red-300 pi-admin-error-shake">{saveError}</p>}

        <div className="grid gap-4 lg:grid-cols-2">
          {popups.map((popup) => (
            <div key={popup.id} className={`rounded-2xl border p-4 ${popup.enabled ? "border-orange-500/40 bg-orange-500/[0.04]" : "border-white/10 bg-black/20"}`}>
              <div className="flex items-center justify-between gap-3 mb-3">
                <span className="text-xs font-black uppercase tracking-wider text-white/50">
                  {popup.template === "referral" ? "Indicação (com link do cliente)"
                    : popup.template === "comics" ? "Quadrinhos (botão ativa o teste de 30 min e abre a página de HQ)"
                    : popup.template === "voice" ? "Modo de voz (explicação do assistente; desligar esconde o card)"
                    : popup.template === "news" ? "Exemplo: novidade"
                    : popup.template === "maintenance" ? "Exemplo: manutenção"
                    : popup.template === "plus" ? "Exemplo: Plano Plus"
                    : "Exemplo: aviso livre"}
                </span>
                <button
                  type="button"
                  onClick={() => updatePopup(popup.id, { enabled: !popup.enabled })}
                  className={`relative w-12 h-7 rounded-full transition-colors cursor-pointer shrink-0 ${popup.enabled ? "bg-emerald-500" : "bg-white/15"}`}
                  aria-label={popup.enabled ? "Desabilitar" : "Habilitar"}
                >
                  <span className={`absolute top-1 w-5 h-5 rounded-full bg-white transition-all ${popup.enabled ? "left-6" : "left-1"}`} />
                </button>
              </div>
              <input
                value={popup.title}
                onChange={(e) => updatePopup(popup.id, { title: e.target.value })}
                maxLength={120}
                className="w-full mb-2 rounded-xl bg-black/50 border border-white/10 px-3 py-2.5 text-sm font-bold text-white outline-none focus:border-orange-500/60"
                placeholder="Título"
              />
              <textarea
                value={popup.body}
                onChange={(e) => updatePopup(popup.id, { body: e.target.value })}
                maxLength={600}
                rows={3}
                className="w-full mb-2 rounded-xl bg-black/50 border border-white/10 px-3 py-2.5 text-sm text-white/85 outline-none focus:border-orange-500/60 resize-y"
                placeholder="Texto do pop-up"
              />
              <input
                value={popup.ctaLabel}
                onChange={(e) => updatePopup(popup.id, { ctaLabel: e.target.value })}
                maxLength={40}
                className="w-full rounded-xl bg-black/50 border border-white/10 px-3 py-2.5 text-sm text-white outline-none focus:border-orange-500/60"
                placeholder="Texto do botão"
              />
            </div>
          ))}
        </div>
      </section>

      {/* DESCONTOS DE INDICAÇÃO */}
      <section className="rounded-3xl border border-white/10 bg-white/[0.03] p-5 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
          <h3 className="text-lg font-black text-white flex items-center gap-2">
            <Gift className="w-5 h-5 text-emerald-400" /> Descontos de indicação (R$ 2)
          </h3>
          <button
            type="button"
            onClick={loadCredits}
            className="px-3.5 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-white/80 text-sm font-bold flex items-center gap-2 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${creditsLoading ? "pi-admin-refresh-spin" : ""}`} /> Atualizar
          </button>
        </div>
        <p className="text-sm text-white/50 mb-4">
          Automático: indicado pagou a 1ª mensalidade → indicador ganha R$ 2 na próxima fatura; no mês seguinte volta ao normal.
          {" "}<strong className="text-emerald-300">{counts.applied} vigente(s)</strong>, {counts.pending} pendente(s), {counts.used} usado(s), {counts.revoked} revogado(s).
        </p>

        <div className="flex flex-wrap gap-2 mb-4">
          {[
            ["all", "Todos"], ["applied", "Vigentes"], ["pending", "Pendentes"],
            ["used", "Usados"], ["revoked", "Revogados"], ["not_applicable", "Vitalício"],
          ].map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setStatusFilter(value)}
              className={`px-3 py-1.5 rounded-full text-xs font-bold cursor-pointer transition-colors ${statusFilter === value ? "pi-admin-chip-pop bg-orange-600 text-white" : "bg-white/5 text-white/60 hover:bg-white/10"}`}
            >
              {label}
            </button>
          ))}
        </div>

        {creditsError && <p className="mb-4 text-sm text-red-300 pi-admin-error-shake">{creditsError}</p>}
        {creditsLoading ? (
          <div className="space-y-2 py-2" aria-label="Carregando descontos">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-12 rounded-xl border border-white/10 bg-black/30 pi-admin-skeleton" />
            ))}
          </div>
        ) : displayedCredits.length === 0 ? (
          <p className="text-white/50 text-sm pi-admin-empty-in">Nenhum desconto neste filtro ainda. Quando um indicado pagar a primeira mensalidade, ele aparece aqui sozinho.</p>
        ) : (
          <div className="overflow-x-auto -mx-1 px-1">
            <table className="w-full min-w-[760px] text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wider text-white/40 border-b border-white/10">
                  <th className="py-2 pr-3">Indicador (ganha)</th>
                  <th className="py-2 pr-3">Indicado (pagou)</th>
                  <th className="py-2 pr-3">Desconto</th>
                  <th className="py-2 pr-3">Estado</th>
                  <th className="py-2 pr-3">Vigência</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {displayedCredits.map((credit, idx) => (
                  <tr
                    key={credit.id}
                    style={!creditGhostIds.has(credit.id) ? { animationDelay: `${adminStaggerDelayMs(idx)}ms` } : undefined}
                    className={`border-b border-white/5 align-top ${creditGhostIds.has(credit.id) ? "pi-admin-revoke-exit" : "pi-admin-row-in"}`}
                  >
                    <td className="py-3 pr-3">
                      <div className="font-bold text-white">{credit.referrerName || "—"}</div>
                      <div className="text-xs text-white/45 break-all">{credit.referrerEmail || credit.referrerId}</div>
                    </td>
                    <td className="py-3 pr-3">
                      <div className="font-semibold text-white/90">{credit.indicatedName || "—"}</div>
                      <div className="text-xs text-white/45 break-all">{credit.indicatedEmail || credit.indicatedId}</div>
                      <div className="text-xs text-white/35">pagou em {fmtDate(credit.grantedAt)}</div>
                    </td>
                    <td className="py-3 pr-3 whitespace-nowrap">
                      <span className="font-black text-emerald-300">{fmtMoney(credit.amount)}</span>
                      {credit.fullValue != null && credit.appliedValue != null && (
                        <div className="text-xs text-white/45">{fmtMoney(credit.fullValue)} → {fmtMoney(credit.appliedValue)}</div>
                      )}
                    </td>
                    <td className="py-3 pr-3">
                      <span className={`inline-block px-2 py-1 rounded-full border text-[11px] font-bold ${STATUS_LABEL[credit.status].cls}`}>
                        {STATUS_LABEL[credit.status].label}
                      </span>
                      {credit.revokeReason && <div className="text-xs text-white/40 mt-1">{credit.revokeReason}</div>}
                      {credit.refundAfterUseAt && <div className="text-xs text-amber-300 mt-1">indicado estornou após o uso</div>}
                    </td>
                    <td className="py-3 pr-3 whitespace-nowrap text-white/70">
                      {credit.status === "pending" && "próxima mensalidade"}
                      {credit.status === "applied" && `${fmtDate(credit.validFrom)} até ${fmtDate(credit.validUntil)}`}
                      {credit.status === "used" && `usado em ${fmtDate(credit.usedAt)}`}
                      {credit.status === "revoked" && `revogado em ${fmtDate(credit.revokedAt)}`}
                      {credit.status === "not_applicable" && "sem mensalidade"}
                    </td>
                    <td className="py-3 text-right">
                      {(credit.status === "pending" || credit.status === "applied") && (
                        <button
                          type="button"
                          disabled={revokingId === credit.id}
                          onClick={() => revokeCredit(credit)}
                          className="px-3 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-red-300 text-xs font-bold cursor-pointer disabled:opacity-50"
                        >
                          {revokingId === credit.id ? "Revogando…" : "Revogar"}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* QUEM INDICOU QUEM */}
      <section className="rounded-3xl border border-white/10 bg-white/[0.03] p-5 sm:p-6">
        <h3 className="text-lg font-black text-white flex items-center gap-2 mb-1">
          <CheckCircle2 className="w-5 h-5 text-orange-400" /> Quem indicou quem
        </h3>
        <p className="text-sm text-white/50 mb-4">{referralPairs.length} cliente(s) entraram por indicação.</p>
        {referralPairs.length === 0 ? (
          <p className="text-white/50 text-sm pi-admin-empty-in">Nenhuma indicação registrada ainda.</p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2">
            {referralPairs.slice(0, 200).map((pair, i) => (
              <div
                key={i}
                style={{ animationDelay: `${adminStaggerDelayMs(i)}ms` }}
                className="rounded-xl bg-black/25 border border-white/5 px-3.5 py-2.5 text-sm pi-admin-row-in"
              >
                <span className="font-bold text-white">{pair.referrer}</span>
                <span className="text-white/40"> indicou </span>
                <span className="font-semibold text-white/90">{pair.indicated}</span>
                <div className="text-xs text-white/40 break-all">
                  {pair.indicatedEmail}
                  {pair.root && pair.root !== pair.referrer ? ` · rede de ${pair.root}` : ""}
                  {pair.level != null ? ` · nível ${pair.level}` : ""}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
