import type { ClientUser } from "../types/admin";
import { isAdminEmail } from "./subscriptionStatus";

/**
 * "Assistindo Agora" = lease de reproducao VIVO (player aberto agora,
 * /api/admin/playback-now), nunca presenca/lastActive: atividade nos
 * ultimos 5min so prova que o app esteve aberto, nao que assiste.
 * Fonte unica do contador (adminUsersService), do modal (AdminPage)
 * e da tag da lista (AdminUsersList) — antes contador/modal contavam
 * presenca e a lista chamava a mesma pessoa de "Ativo agora".
 * Admin fora, como sempre. Presenca recente segue existindo na lista
 * como "Ativo agora", rotulo distinto.
 */
export function isWatchingNow(user: {
  email?: string | null;
  playbackNowDevices?: readonly unknown[] | null;
}): boolean {
  return !isAdminEmail(user.email) && (user.playbackNowDevices?.length ?? 0) > 0;
}

/** Presenca recente (app aberto nos ultimos 5min), sem lease: rotulo
 * "Ativo agora" na lista — nunca "Assistindo agora". Admin fora. */
export function isRecentlyActive(
  user: { email?: string | null; lastActive?: string | null },
  now: number = Date.now(),
): boolean {
  if (isAdminEmail(user.email) || !user.lastActive) return false;
  const t = new Date(user.lastActive).getTime();
  return Number.isFinite(t) && now - t <= 5 * 60 * 1000;
}

export function countWatchingNow(
  users: readonly { email?: string | null; playbackNowDevices?: readonly unknown[] | null }[],
): number {
  return users.filter(isWatchingNow).length;
}

export type ExpirationFilterType = "all" | "active" | "expiring_soon" | "expired";

export type ClientExpirationStatus = "vitalicio" | "expired" | "expiring_soon" | "active";

// Classifica o estado de vencimento de um cliente
export function getClientExpirationStatus(client: ClientUser, now: number = Date.now()): ClientExpirationStatus {
  if (client.accessType === "vitalicio") return "vitalicio";

  if (client.expirationDate) {
    const d = new Date(client.expirationDate);
    if (!isNaN(d.getTime())) {
      if (d.getFullYear() >= 2099) return "vitalicio";

      const diff = d.getTime() - now;
      if (diff <= 0) {
        return "expired";
      }
      // Vencendo em até 2 dias (48 horas)
      if (diff <= 2 * 24 * 60 * 60 * 1000) {
        return "expiring_soon";
      }
      return "active";
    }
  }

  if (client.subscription !== "ACTIVE") {
    return "expired";
  }

  return "active";
}

// Contadores para os filtros de vencimento
export function countExpirationFilters(usersList: ClientUser[], now: number = Date.now()) {
  let active = 0;
  let expiringSoon = 0;
  let expired = 0;

  usersList.forEach(u => {
    const status = getClientExpirationStatus(u, now);
    if (status === "expired") {
      expired++;
    } else if (status === "expiring_soon") {
      expiringSoon++;
    } else {
      active++;
    }
  });

  return {
    all: usersList.length,
    active,
    expiringSoon,
    expired
  };
}

// Lista de clientes filtrada (busca, rede de indicação e vencimento)
export function filterAdminUsers(
  usersList: ClientUser[],
  searchTerm: string,
  selectedNetworkRoot: string,
  expirationFilter: ExpirationFilterType,
  now: number = Date.now(),
): ClientUser[] {
  const q = searchTerm.toLowerCase();

  return usersList.filter(u => {
    const matchesSearch = (
      !q ||
      (u.name && u.name.toLowerCase().includes(q)) ||
      (u.email && u.email.toLowerCase().includes(q)) ||
      (u.accessType && u.accessType.toLowerCase().includes(q)) ||
      (u.referredByName && u.referredByName.toLowerCase().includes(q)) ||
      (u.rootReferrerName && u.rootReferrerName.toLowerCase().includes(q)) ||
      (u.referralCode && u.referralCode.toLowerCase().includes(q)) ||
      (u.historySummary?.joinedMonthLabel && u.historySummary.joinedMonthLabel.toLowerCase().includes(q)) ||
      (u.historySummary?.lastPaymentOriginLabel && u.historySummary.lastPaymentOriginLabel.toLowerCase().includes(q)) ||
      (u.historySummary?.monthsWithoutRenewal?.some(m => m.toLowerCase().includes(q)))
    );
    if (!matchesSearch) return false;

    if (selectedNetworkRoot !== "all") {
      const matchesNetwork = u.rootReferrer === selectedNetworkRoot || u.id === selectedNetworkRoot;
      if (!matchesNetwork) return false;
    }

    if (expirationFilter !== "all") {
      const status = getClientExpirationStatus(u, now);
      if (expirationFilter === "expired") {
        return status === "expired";
      }
      if (expirationFilter === "expiring_soon") {
        return status === "expiring_soon";
      }
      if (expirationFilter === "active") {
        return status === "active" || status === "vitalicio";
      }
    }

    return true;
  });
}

// Mapeia o tamanho das redes de amigos e ancestrais
export function buildReferralCounts(usersList: ClientUser[]) {
  const counts = new Map<string, { direct: number; network: number; active: number; trial: number }>();
  usersList.forEach(u => {
    if (u.referredBy) {
      const c = counts.get(u.referredBy) || { direct: 0, network: 0, active: 0, trial: 0 };
      c.direct += 1;
      counts.set(u.referredBy, c);
    }
    if (Array.isArray(u.referralChain)) {
      u.referralChain.forEach(ancestorId => {
        const c = counts.get(ancestorId) || { direct: 0, network: 0, active: 0, trial: 0 };
        c.network += 1;
        if (u.subscription === "ACTIVE") c.active += 1;
        if (u.referralStatus === "trial" || u.accessType === "30min") c.trial += 1;
        counts.set(ancestorId, c);
      });
    }
  });
  return counts;
}

// Lista agregada das redes com amigos originais (raízes)
export function buildReferralNetworks(usersList: ClientUser[]) {
  const map = new Map<string, { rootId: string; rootName: string; total: number; active: number; trial: number }>();
  usersList.forEach(u => {
    if (u.rootReferrer) {
      const rootId = u.rootReferrer;
      const rootName = u.rootReferrerName || "Amigo";
      const current = map.get(rootId) || { rootId, rootName, total: 0, active: 0, trial: 0 };
      current.total += 1;
      if (u.subscription === "ACTIVE") current.active += 1;
      if (u.referralStatus === "trial" || u.accessType === "30min") current.trial += 1;
      map.set(rootId, current);
    }
  });
  return Array.from(map.values()).sort((a, b) => b.total - a.total);
}

export function buildCredentialWhatsAppMessage(user: {name?: string, email: string, password?: string, expirationDate: string, monthlyFee?: string}) {
  // Sem emoji nem marcação: no rascunho aberto pelo wa.me eles já viraram
  // "?" no aparelho do dono. Texto e pontuação simples chegam intactos.
  const name = user.name?.trim();
  const greeting = name ? `Olá, ${name}!` : "Olá!";
  return `${greeting}\n\n` +
    `Seu acesso ao Play Infinity já está liberado.\n\n` +
    `Dados de acesso:\n` +
    `Site: https://play-infinity.stream\n` +
    `App Android: https://play.google.com/store/apps/details?id=com.playinfinity.app\n` +
    `E-mail: ${user.email}\n` +
    (user.password ? `Senha: ${user.password}\n` : "") +
    (user.monthlyFee ? `Mensalidade: ${user.monthlyFee}\n` : "") +
    `Vencimento: ${user.expirationDate}\n\n` +
    `É só abrir o site ou o app e entrar com seu e-mail e senha.\n` +
    `Guarde esses dados e não compartilhe sua senha.\n\n` +
    `Qualquer dúvida, é só me chamar por aqui. Bom filme!`;
}

// Helper para parsing flexivel de moeda (aceita 20, 20,5, 20.5, 100, etc)
export function parseCurrencyInput(val: string): number {
  if (!val) return 0;
  const clean = val.replace(/[^\d.,]/g, '').trim();
  if (!clean) return 0;
  if (clean.includes(',')) {
    const normalized = clean.replace(/\./g, '').replace(',', '.');
    const n = parseFloat(normalized);
    return isNaN(n) || n < 0 ? 0 : n;
  }
  const n = parseFloat(clean);
  return isNaN(n) || n < 0 ? 0 : n;
}

export function formatCurrencyDisplay(num: number): string {
  return num.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatIsoToLocalInput(isoStr?: string) {
  if (!isoStr) return "";
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return "";
  }
}
