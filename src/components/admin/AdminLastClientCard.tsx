import React from "react";
import { X, Check, Copy, Eye, EyeOff, Send } from "lucide-react";

export interface LastCreatedUser {
  name?: string;
  email: string;
  password?: string;
  expirationDate: string;
  monthlyFee?: string;
}

interface AdminLastClientCardProps {
  user: LastCreatedUser;
  copiedField: string | null;
  showPassword: boolean;
  onDismiss: () => void;
  onCopyCredentialText: (text: string, fieldName: string) => void;
  onTogglePassword: () => void;
  onShareWhatsApp: () => void;
  onCopyFullCredential: () => void;
}

// Card presentacional do último cliente cadastrado (Fase 2 da refatoração):
// estado e handlers de copiar/compartilhar continuam no AdminPage.
export function AdminLastClientCard({
  user,
  copiedField,
  showPassword,
  onDismiss,
  onCopyCredentialText,
  onTogglePassword,
  onShareWhatsApp,
  onCopyFullCredential,
}: AdminLastClientCardProps) {
  return (
<div className="pi-admin-created-in mt-6 sm:mt-8 bg-gradient-to-br from-green-500/15 via-emerald-950/25 to-black/70 border border-green-500/30 backdrop-blur-xl rounded-2xl sm:rounded-[28px] p-4 sm:p-6 lg:p-7 shadow-2xl relative animate-fade-in overflow-hidden">
  {/* Botão Fechar / Dispensar */}
  <button
    type="button"
    onClick={onDismiss}
    className="absolute top-3 right-3 sm:top-5 sm:right-5 p-2 rounded-xl text-white/50 hover:text-white hover:bg-white/10 transition-colors"
    title="Dispensar credenciais"
    aria-label="Dispensar credenciais"
  >
    <X className="w-5 h-5" />
  </button>

  {/* Cabeçalho */}
  <div className="flex items-start gap-3 pr-10 mb-3">
    <div className="p-2 sm:p-2.5 bg-green-500/20 text-green-400 rounded-xl sm:rounded-2xl shrink-0 mt-0.5 border border-green-500/30">
      <Check className="w-5 h-5 pi-admin-copy-check" />
    </div>
    <div className="min-w-0">
      <h3 className="text-base sm:text-lg font-bold text-green-400 leading-snug">
        Credenciais do Último Cliente Cadastrado
      </h3>
      <p className="text-white/60 text-xs sm:text-sm mt-0.5 leading-relaxed">
        Envie o acesso pronto no WhatsApp ou copie os dados individualmente.
      </p>
    </div>
  </div>

  {/* Grid dos Dados do Cliente */}
  <div className="bg-black/60 border border-white/10 rounded-xl sm:rounded-2xl p-3.5 sm:p-4 my-3.5 divide-y divide-white/5 space-y-2.5 sm:space-y-3 font-sans">
    {/* Nome */}
    {user.name && (
      <div className="flex items-center justify-between gap-2 pt-1 first:pt-0">
        <span className="text-white/50 text-xs shrink-0">Nome</span>
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-white font-medium text-xs sm:text-sm truncate">
            {user.name}
          </span>
          <button
            type="button"
            onClick={() => onCopyCredentialText(user.name!, "name")}
            className="p-1.5 rounded-lg text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
            title="Copiar Nome"
          >
            {copiedField === "name" ? <Check className="w-4 h-4 text-green-400 pi-admin-copy-check" /> : <Copy className="w-4 h-4" />}
          </button>
        </div>
      </div>
    )}

    {/* E-mail */}
    <div className="flex items-center justify-between gap-2 pt-2.5">
      <span className="text-white/50 text-xs shrink-0">E-mail</span>
      <div className="flex items-center gap-1.5 min-w-0 max-w-[75%] sm:max-w-none">
        <span className="text-orange-400 font-mono text-xs sm:text-sm font-semibold truncate break-all select-all">
          {user.email}
        </span>
        <button
          type="button"
          onClick={() => onCopyCredentialText(user.email, "email")}
          className="p-1.5 rounded-lg text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
          title="Copiar E-mail"
        >
          {copiedField === "email" ? <Check className="w-4 h-4 text-green-400 pi-admin-copy-check" /> : <Copy className="w-4 h-4" />}
        </button>
      </div>
    </div>

    {/* Senha */}
    <div className="flex items-center justify-between gap-2 pt-2.5">
      <span className="text-white/50 text-xs shrink-0">Senha</span>
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="text-orange-400 font-mono text-xs sm:text-sm font-semibold select-all">
          {showPassword ? user.password : "••••••••"}
        </span>
        <button
          type="button"
          onClick={onTogglePassword}
          className="p-1.5 rounded-lg text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
          title={showPassword ? "Ocultar Senha" : "Ver Senha"}
        >
          {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
        {user.password && (
          <button
            type="button"
            onClick={() => onCopyCredentialText(user.password!, "password")}
            className="p-1.5 rounded-lg text-white/40 hover:text-white hover:bg-white/10 transition-colors shrink-0 min-h-[36px] min-w-[36px] flex items-center justify-center"
            title="Copiar Senha"
          >
            {copiedField === "password" ? <Check className="w-4 h-4 text-green-400 pi-admin-copy-check" /> : <Copy className="w-4 h-4" />}
          </button>
        )}
      </div>
    </div>

    {/* Mensalidade (se houver) */}
    {user.monthlyFee && (
      <div className="flex items-center justify-between gap-2 pt-2.5">
        <span className="text-white/50 text-xs shrink-0">Mensalidade</span>
        <span className="text-emerald-400 font-semibold text-xs sm:text-sm">
          {user.monthlyFee}
        </span>
      </div>
    )}

    {/* Vencimento */}
    <div className="flex items-center justify-between gap-2 pt-2.5">
      <span className="text-white/50 text-xs shrink-0">Vencimento</span>
      <span className="text-white/80 font-mono text-xs sm:text-sm text-right">
        {user.expirationDate}
      </span>
    </div>
  </div>

  {/* Botões de Ação Rápida */}
  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
    <button
      type="button"
      onClick={onShareWhatsApp}
      className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-emerald-600 hover:bg-emerald-500 active:scale-[0.98] text-white text-xs sm:text-sm font-bold rounded-xl sm:rounded-2xl shadow-lg shadow-emerald-900/30 transition-all min-h-[44px]"
    >
      <Send className="w-4 h-4" />
      <span>Enviar no WhatsApp</span>
    </button>
    <button
      type="button"
      onClick={onCopyFullCredential}
      className="w-full flex items-center justify-center gap-2 px-4 py-3 bg-white/10 hover:bg-white/15 active:scale-[0.98] border border-white/15 text-white text-xs sm:text-sm font-bold rounded-xl sm:rounded-2xl transition-all min-h-[44px]"
    >
      {copiedField === "full_message" ? (
        <>
          <Check className="w-4 h-4 text-green-400 pi-admin-copy-check" />
          <span className="text-green-400">Mensagem Copiada!</span>
        </>
      ) : (
        <>
          <Copy className="w-4 h-4 text-white/70" />
          <span>Copiar Mensagem Pronta</span>
        </>
      )}
    </button>
  </div>
</div>
  );
}
