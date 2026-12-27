/**
 * Pop-ups/cards do app controlados pelo painel admin.
 *
 * Config mora em `system_settings/app_popups` (leitura p/ autenticado,
 * escrita só admin — regra já publicada). Sem config salva valem os
 * templates abaixo: indicação, quadrinhos e modo de voz ligados (pedido do dono), os
 * demais são exemplos desligados que o admin habilita e edita quando quiser.
 *
 * Frequência: aparece ao entrar no app; fechar some naquela sessão
 * (sessionStorage) e volta na próxima entrada — sem reabrir na navegação.
 */

export type AppPopupTemplate = "referral" | "comics" | "voice" | "news" | "maintenance" | "plus" | "custom";

export interface AppPopupConfig {
  id: string;
  template: AppPopupTemplate;
  enabled: boolean;
  title: string;
  body: string;
  ctaLabel: string;
  /** Muda quando o admin salva: popup editado volta a aparecer na sessão. */
  updatedAt?: string;
}

export const APP_POPUPS_DOC = "app_popups";

export const DEFAULT_APP_POPUPS: AppPopupConfig[] = [
  {
    id: "indicacao",
    template: "referral",
    enabled: true,
    title: "Indique e ganhe R$ 2 de desconto",
    body: "Convide amigos pelo seu link. Quando a pessoa se cadastrar por ele e pagar a primeira mensalidade, você ganha R$ 2,00 de desconto na sua próxima mensalidade. Automático, sem precisar pedir.",
    ctaLabel: "Copiar meu link",
  },
  {
    id: "quadrinhos",
    template: "comics",
    enabled: true,
    title: "Novidade: Quadrinhos Marvel e DC",
    body: "Agora você lê quadrinhos da Marvel e da DC direto no Play Infinity. Cliente Play Infinity pode testar a leitura por 30 minutos, uma vez — o teste começa ao tocar em Quero ver. Quem está no teste grátis de 30 minutos também lê dentro dele. Depois, a leitura é do Plano Plus, por R$ 17/mês no Pix, ou do vitalício.",
    ctaLabel: "Quero ver",
  },
  {
    id: "voz",
    template: "voice",
    enabled: true,
    title: "Novidade: controle por voz",
    body: "Toque no microfone do player ou da busca e fale o comando: “pausar”, “continuar”, “avança 30 segundos”, “próximo episódio”, “pular abertura” ou o nome do filme, série ou canal. Com a permissão do microfone concedida, você também pode dizer “Infinity” para chamar o assistente. É opcional: sem microfone (como em muitas TVs) o app funciona normal pelo toque ou controle remoto.",
    ctaLabel: "Entendi",
  },
  {
    id: "novidade",
    template: "news",
    enabled: false,
    title: "Novidade no Play Infinity",
    body: "Conte aqui a novidade para os clientes. Edite este texto no painel admin antes de habilitar.",
    ctaLabel: "Entendi",
  },
  {
    id: "manutencao",
    template: "maintenance",
    enabled: false,
    title: "Manutenção programada",
    body: "Avise aqui o dia e o horário da manutenção. Edite este texto no painel admin antes de habilitar.",
    ctaLabel: "Entendi",
  },
  {
    id: "plus",
    template: "plus",
    enabled: false,
    title: "Conheça o Plano Plus",
    body: "Downloads offline, 2 telas simultâneas em perfis diferentes e mais perfis para a família. Edite este texto no painel admin antes de habilitar.",
    ctaLabel: "Entendi",
  },
  {
    id: "aviso",
    template: "custom",
    enabled: false,
    title: "Aviso importante",
    body: "Escreva aqui o aviso para todos os clientes. Edite este texto no painel admin antes de habilitar.",
    ctaLabel: "Entendi",
  },
];

const TEMPLATES: AppPopupTemplate[] = ["referral", "comics", "voice", "news", "maintenance", "plus", "custom"];

/** Mescla a config salva sobre os templates (campo inválido cai no padrão). */
export function mergeAppPopupsConfig(raw: any): AppPopupConfig[] {
  const saved: any[] = Array.isArray(raw?.popups) ? raw.popups : [];
  return DEFAULT_APP_POPUPS.map((def) => {
    const found = saved.find((p) => p && p.id === def.id);
    if (!found) return { ...def };
    return {
      id: def.id,
      template: TEMPLATES.includes(found.template) ? found.template : def.template,
      enabled: typeof found.enabled === "boolean" ? found.enabled : def.enabled,
      title: typeof found.title === "string" && found.title.trim() ? found.title.slice(0, 120) : def.title,
      body: typeof found.body === "string" && found.body.trim() ? found.body.slice(0, 600) : def.body,
      ctaLabel: typeof found.ctaLabel === "string" && found.ctaLabel.trim() ? found.ctaLabel.slice(0, 40) : def.ctaLabel,
      updatedAt: typeof found.updatedAt === "string" ? found.updatedAt : undefined,
    };
  });
}

export function popupDismissKey(uid: string, popup: AppPopupConfig): string {
  return `pi_popup_dismissed_${uid}_${popup.id}_${popup.updatedAt || "v1"}`;
}

/** Popups habilitados que ainda não foram fechados nesta sessão. */
export function visibleAppPopups(
  popups: AppPopupConfig[],
  uid: string,
  isDismissed: (key: string) => boolean
): AppPopupConfig[] {
  return popups.filter((p) => p.enabled && !isDismissed(popupDismissKey(uid, p)));
}
