import { useEffect, useState } from "react";
import { isKidsProfileActive } from "../services/profiles";
import { isAllowedForKids, PROFILES_UPDATED_EVENT, type KidsFilterableItem } from "../services/profileScope";
import { isKidsSafe } from "../utils/mediaUtils";

/** Perfil criança ativo? Reage à troca rápida de perfil. */
export function useKidsProfile(): boolean {
  const [kids, setKids] = useState<boolean>(() => isKidsProfileActive());
  useEffect(() => {
    const sync = () => setKids(isKidsProfileActive());
    window.addEventListener(PROFILES_UPDATED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(PROFILES_UPDATED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return kids;
}

/**
 * Filtro de catálogo do perfil criança: só classificação indicativa
 * conhecida até o teto 12 (sem classificação não entra, decisão do
 * dono 2026-12-16) + heurísticas da Área Kids. Fora do
 * perfil criança, devolve a lista intacta.
 */
export function filterForKidsProfile<T extends KidsFilterableItem>(
  list: readonly T[],
  kidsProfile: boolean,
): T[] {
  if (!kidsProfile) return [...list];
  return (list || []).filter(
    (item) => Boolean(item) && isAllowedForKids(item) && isKidsSafe(item),
  );
}
