import React, { useEffect, useState } from "react";
import { Baby, Check, Pencil, Plus, Trash2, User, Volume2, Contrast, X } from "lucide-react";
import {
  PROFILE_AVATARS,
  canChangeProfileKind,
  canCreateProfileKind,
  countProfilesByKind,
  createViewerProfile,
  profileLimitLabel,
  profileLimitsForPlan,
  deleteViewerProfile,
  getActiveProfile,
  listViewerProfiles,
  profileAvatarGradient,
  switchViewerProfile,
  updateViewerProfile,
  type ProfileKind,
  type ProfilePlanStatus,
  type ViewerProfile,
} from "../services/profiles";
import { useSubscription } from "../hooks/useSubscription";
import { PROFILES_UPDATED_EVENT } from "../services/profileScope";
import {
  isNarrationSupported,
  loadAccessibilityPrefs,
  narrateText,
  updateAccessibilityPrefs,
  type AccessibilityPrefs,
} from "../utils/accessibility";
import { SubtitleAppearanceControls } from "./player/SubtitleAppearanceControls";

/** Avatar simples do perfil: inicial sobre gradiente do preset. */
export function ProfileAvatar({
  profile,
  sizeClass = "w-12 h-12 text-lg",
}: {
  profile: ViewerProfile;
  sizeClass?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`${sizeClass} rounded-full bg-gradient-to-tr ${profileAvatarGradient(profile.avatar)} flex items-center justify-center font-black text-white shrink-0 shadow-lg`}
    >
      {(profile.name || "?").trim().charAt(0).toUpperCase() || "?"}
    </span>
  );
}

function useViewerProfiles(): { profiles: ViewerProfile[]; active: ViewerProfile } {
  const [profiles, setProfiles] = useState<ViewerProfile[]>(() => listViewerProfiles());
  const [active, setActive] = useState<ViewerProfile>(() => getActiveProfile());
  useEffect(() => {
    const sync = () => {
      setProfiles(listViewerProfiles());
      setActive(getActiveProfile());
    };
    window.addEventListener(PROFILES_UPDATED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(PROFILES_UPDATED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return { profiles, active };
}

interface ProfileFormState {
  id: string | null;
  name: string;
  kind: ProfileKind;
  avatar: string;
}

const EMPTY_FORM: ProfileFormState = { id: null, name: "", kind: "adult", avatar: "azul" };

function ProfileForm({
  initial,
  profiles,
  planStatus,
  onDone,
  onCancel,
}: {
  initial: ProfileFormState;
  profiles: ViewerProfile[];
  planStatus: ProfilePlanStatus;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState<ProfileFormState>(initial);
  const [error, setError] = useState<string | null>(null);
  const isDefault = form.id === "principal";
  const kindAllowed = (kind: ProfileKind) =>
    form.id
      ? canChangeProfileKind(profiles, form.id, kind, planStatus)
      : canCreateProfileKind(profiles, kind, planStatus);
  const save = () => {
    const saved = form.id
      ? updateViewerProfile(form.id, { name: form.name, kind: form.kind, avatar: form.avatar }, planStatus)
      : createViewerProfile({ name: form.name, kind: form.kind, avatar: form.avatar }, planStatus);
    if (!saved) {
      setError(
        `Não deu para salvar: seu plano inclui ${profileLimitLabel(planStatus)}. ` +
        "Apague um perfil deste tipo para criar outro — os que já existem continuam valendo.",
      );
      return;
    }
    onDone();
  };
  return (
    <div className="space-y-4">
      <label className="block">
        <span className="text-xs font-semibold text-neutral-300">Nome do perfil</span>
        <input
          value={form.name}
          onChange={(e) => setForm({ ...form, name: e.target.value.slice(0, 24) })}
          placeholder={form.kind === "kids" ? "Ex.: Maria" : "Ex.: João"}
          maxLength={24}
          className="mt-1.5 w-full min-h-[48px] rounded-xl bg-black/50 border border-white/15 px-4 text-white placeholder:text-neutral-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
        />
      </label>
      <div role="group" aria-label="Tipo de perfil" className="grid grid-cols-2 gap-2">
        {([
          { kind: "adult" as ProfileKind, label: "Adulto", icon: <User className="w-4 h-4" /> },
          { kind: "kids" as ProfileKind, label: "Criança", icon: <Baby className="w-4 h-4" /> },
        ]).map((opt) => (
          <button
            key={opt.kind}
            type="button"
            disabled={isDefault || !kindAllowed(opt.kind)}
            aria-pressed={form.kind === opt.kind}
            onClick={() => setForm({ ...form, kind: opt.kind })}
            className={`min-h-[48px] rounded-xl border font-bold text-sm flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
              form.kind === opt.kind
                ? "bg-orange-600/20 border-orange-500 text-orange-300"
                : "bg-white/5 border-white/10 text-neutral-300 hover:bg-white/10"
            }`}
          >
            {opt.icon} {opt.label}
          </button>
        ))}
      </div>
      {isDefault && (
        <p className="text-xs text-neutral-400">
          O perfil Principal guarda seu histórico e favoritos atuais, por isso ele é sempre adulto.
        </p>
      )}
      {!isDefault && (!kindAllowed("adult") || !kindAllowed("kids")) && (
        <p className="text-xs text-neutral-400">
          Seu plano inclui {profileLimitLabel(planStatus)} — o tipo que já bateu o limite fica bloqueado aqui.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-red-300 bg-red-500/10 border border-red-500/30 rounded-xl px-3 py-2">
          {error}
        </p>
      )}
      {form.kind === "kids" && !isDefault && (
        <p className="text-xs text-neutral-400">
          No perfil criança só aparecem títulos com classificação até 12 anos quando o TMDB informa a classificação.
        </p>
      )}
      <div role="group" aria-label="Cor do avatar" className="flex flex-wrap gap-2">
        {PROFILE_AVATARS.map((avatar) => (
          <button
            key={avatar.id}
            type="button"
            aria-label={`Avatar ${avatar.label}`}
            aria-pressed={form.avatar === avatar.id}
            onClick={() => setForm({ ...form, avatar: avatar.id })}
            className={`w-11 h-11 rounded-full bg-gradient-to-tr ${avatar.gradient} flex items-center justify-center text-white font-black cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white ${
              form.avatar === avatar.id ? "ring-2 ring-white scale-110" : ""
            }`}
          >
            {(form.name || "?").trim().charAt(0).toUpperCase() || "?"}
          </button>
        ))}
      </div>
      <div className="flex gap-2">
        <button
          type="button"
          onClick={save}
          className="flex-1 min-h-[48px] rounded-xl bg-orange-600 hover:bg-orange-500 text-white font-bold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300"
        >
          {form.id ? "Salvar perfil" : "Criar perfil"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="min-h-[48px] px-5 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-neutral-200 font-semibold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
        >
          Cancelar
        </button>
      </div>
    </div>
  );
}

function ProfileManager({ onSwitched }: { onSwitched?: () => void }) {
  const { profiles, active } = useViewerProfiles();
  // Limite de perfis (decisão do dono 2026-12-17): base/legado/
  // teste (R$ 12,99) = 1 perfil normal + 1 Kids; Plus (R$ 17) =
  // 2 perfis normais + 1 Kids (3 no total);
  // vitalício/admin = quantos quiser. Botão aparece pra todos; no
  // teto, o clique mostra a mensagem honesta do limite. Perfis já
  // criados continuam usáveis/trocáveis/editáveis — nada é
  // confiscado de quem tem mais que o teto. Download segue
  // Plus/vitalício (trava separada, não é esta).
  const { isPremium, isPlus, isVitalicio, loading } = useSubscription();
  const planStatus: ProfilePlanStatus = { isPremium, isPlus, isVitalicio };
  const limits = profileLimitsForPlan(planStatus);
  const counts = countProfilesByKind(profiles);
  const canCreateAdult = canCreateProfileKind(profiles, "adult", planStatus);
  const canCreateKids = canCreateProfileKind(profiles, "kids", planStatus);
  const aboveCap = !limits.unlimited &&
    (counts.adult > (limits.adult ?? 0) || counts.kids > (limits.kids ?? 0));
  const [form, setForm] = useState<ProfileFormState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const onNewProfile = () => {
    if (loading) {
      setNotice("Confirmando seu plano… tenta de novo em instantes.");
      return;
    }
    if (!isPremium && !isVitalicio) {
      setNotice("Criar perfis faz parte dos planos pagos. Seus perfis atuais continuam valendo.");
      return;
    }
    if (!canCreateAdult && !canCreateKids) {
      setNotice(
        `Você já usa os perfis do seu plano: ${profileLimitLabel(planStatus)}. ` +
        "Para criar outro, apague um dos atuais — nada do que já existe é apagado sozinho." +
        (!isPlus && !isVitalicio
          ? " No Plus (R$ 17) são 2 perfis + 1 Kids, com 2 telas ao mesmo tempo em perfis diferentes e downloads offline."
          : ""),
      );
      return;
    }
    setNotice(null);
    setForm({ ...EMPTY_FORM, kind: canCreateAdult ? "adult" : "kids" });
  };

  if (form) {
    return (
      <ProfileForm
        initial={form}
        profiles={profiles}
        planStatus={planStatus}
        onDone={() => setForm(null)}
        onCancel={() => setForm(null)}
      />
    );
  }

  return (
    <div className="space-y-2">
      {profiles.map((profile) => {
        const isActive = profile.id === active.id;
        return (
          <div
            key={profile.id}
            className={`flex items-center gap-3 rounded-2xl border p-3 ${
              isActive ? "bg-orange-600/10 border-orange-500/50" : "bg-white/5 border-white/10"
            }`}
          >
            <button
              type="button"
              onClick={() => {
                switchViewerProfile(profile.id);
                onSwitched?.();
              }}
              aria-label={isActive ? `Perfil atual: ${profile.name}` : `Usar perfil ${profile.name}`}
              aria-current={isActive || undefined}
              className="flex items-center gap-3 flex-1 min-w-0 text-left cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 min-h-[52px]"
            >
              <ProfileAvatar profile={profile} />
              <span className="min-w-0">
                <span className="block font-bold text-white truncate">{profile.name}</span>
                <span className="block text-xs text-neutral-400">
                  {profile.kind === "kids" ? "Criança • até 12 anos" : "Adulto"}
                  {isActive ? " • usando agora" : ""}
                </span>
              </span>
              {isActive && <Check className="w-5 h-5 text-orange-400 shrink-0 ml-auto" aria-hidden="true" />}
            </button>
            <button
              type="button"
              aria-label={`Editar perfil ${profile.name}`}
              onClick={() => setForm({ id: profile.id, name: profile.name, kind: profile.kind, avatar: profile.avatar })}
              className="w-11 h-11 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-neutral-300 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
            >
              <Pencil className="w-4 h-4" />
            </button>
            {profile.id !== "principal" && (
              confirmDeleteId === profile.id ? (
                <button
                  type="button"
                  aria-label={`Confirmar apagar perfil ${profile.name} e seu histórico neste aparelho`}
                  onClick={() => {
                    deleteViewerProfile(profile.id);
                    setConfirmDeleteId(null);
                  }}
                  className="min-h-[44px] px-3 rounded-full bg-red-600 hover:bg-red-500 text-white text-xs font-bold cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
                >
                  Apagar?
                </button>
              ) : (
                <button
                  type="button"
                  aria-label={`Apagar perfil ${profile.name}`}
                  onClick={() => setConfirmDeleteId(profile.id)}
                  className="w-11 h-11 rounded-full bg-white/5 hover:bg-red-500/20 border border-white/10 flex items-center justify-center text-neutral-300 hover:text-red-300 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )
            )}
          </div>
        );
      })}
      <button
        type="button"
        onClick={onNewProfile}
        className="w-full min-h-[52px] rounded-2xl border border-dashed border-white/20 hover:border-orange-500/60 hover:bg-orange-600/10 text-neutral-200 font-bold flex items-center justify-center gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
      >
        <Plus className="w-5 h-5" /> Novo perfil
      </button>
      {notice && (
        <p role="alert" className="text-sm text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-xl px-3 py-2">
          {notice}
        </p>
      )}
      <p className="text-xs text-neutral-500">
        Cada perfil tem seu próprio histórico, favoritos e onde-parei. A troca vale neste aparelho.{" "}
        {limits.unlimited
          ? "No vitalício você cria quantos perfis quiser."
          : aboveCap
            ? `Você tem ${profiles.length} perfis e eles continuam valendo; novos só quando ficar abaixo do limite do plano (${profileLimitLabel(planStatus)}).`
            : `Seu plano inclui ${profileLimitLabel(planStatus)} — você usa ${counts.adult} ${counts.adult === 1 ? "perfil" : "perfis"} e ${counts.kids} Kids.`}
      </p>
    </div>
  );
}

/** Troca rápida de perfil (modal do header). */
export function ProfileSwitcherModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;
  return (
    <div
      className="fixed inset-0 z-[130] flex items-end sm:items-center justify-center bg-black/70 p-3 sm:p-6 animate-fade-in motion-reduce:animate-none"
      role="dialog"
      aria-modal="true"
      aria-label="Trocar de perfil"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md max-h-[88vh] overflow-y-auto rounded-3xl bg-[#161616] border border-white/10 p-5 shadow-2xl animate-in fade-in slide-in-from-bottom-4 duration-200 motion-reduce:animate-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-xl font-black text-white">Quem está assistindo?</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar troca de perfil"
            className="w-11 h-11 rounded-full bg-white/5 hover:bg-white/10 border border-white/10 flex items-center justify-center text-neutral-200 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        <ProfileManager onSwitched={onClose} />
      </div>
    </div>
  );
}

/** Seção de perfis na página do usuário. */
export function ProfileSettingsSection() {
  return (
    <section aria-label="Perfis de visualização" className="mb-10">
      <h3 className="text-xl font-bold text-white mb-4 pl-3 border-l-4 border-orange-500">
        Perfis
      </h3>
      <ProfileManager />
    </section>
  );
}

function AccessibilityToggle({
  label,
  description,
  icon,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  icon: React.ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="bg-white/5 border border-white/5 rounded-2xl p-4 sm:p-5 flex items-center justify-between gap-4">
      <div className="flex items-center gap-4 min-w-0">
        <div className="p-2.5 rounded-xl bg-black/40 border border-white/5 shrink-0">{icon}</div>
        <div className="min-w-0">
          <span className="font-semibold text-neutral-200 block text-sm sm:text-base">{label}</span>
          <span className="text-xs text-neutral-400 block mt-0.5">{description}</span>
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative w-12 h-7 rounded-full transition-colors shrink-0 cursor-pointer disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-400 ${
          checked ? "bg-orange-600" : "bg-neutral-700"
        }`}
      >
        <span
          className={`absolute top-0.5 left-0.5 w-6 h-6 bg-white rounded-full shadow transition-transform ${
            checked ? "translate-x-5" : "translate-x-0"
          }`}
        />
      </button>
    </div>
  );
}

/** Acessibilidade: legenda grande, contraste alto e narração do menu TV. */
export function AccessibilitySettingsSection() {
  const [prefs, setPrefs] = useState<AccessibilityPrefs>(() => loadAccessibilityPrefs());
  const narrationSupported = isNarrationSupported();
  const update = (patch: Partial<AccessibilityPrefs>) => {
    const next = updateAccessibilityPrefs(patch);
    setPrefs(next);
    if (patch.tvNarration) {
      narrateText("Narração do menu ativada", { immediate: true });
    }
  };
  return (
    <section aria-label="Acessibilidade" className="mb-10">
      <h3 className="text-xl font-bold text-white mb-4 pl-3 border-l-4 border-orange-500">
        Acessibilidade
      </h3>
      <div className="space-y-3">
        <div className="bg-white/5 border border-white/5 rounded-2xl p-4 sm:p-5">
          <span className="font-semibold text-neutral-200 block text-sm sm:text-base mb-1">
            Legenda grande
          </span>
          <span className="text-xs text-neutral-400 block mb-3">
            Tamanho e fundo da legenda valem para todos os filmes e séries neste aparelho.
          </span>
          <SubtitleAppearanceControls />
        </div>
        <AccessibilityToggle
          label="Contraste alto"
          description="Textos, bordas e foco mais fortes neste aparelho"
          icon={<Contrast className="w-5 h-5 text-orange-500" />}
          checked={prefs.highContrast}
          onChange={(next) => update({ highContrast: next })}
        />
        <AccessibilityToggle
          label="Narração do menu da TV"
          description={
            narrationSupported
              ? "Lê em voz alta o item focado ao navegar com o controle"
              : "Este aparelho não tem voz de narração disponível"
          }
          icon={<Volume2 className="w-5 h-5 text-orange-500" />}
          checked={prefs.tvNarration}
          disabled={!narrationSupported}
          onChange={(next) => update({ tvNarration: next })}
        />
      </div>
    </section>
  );
}
