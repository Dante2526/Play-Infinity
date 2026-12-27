import { doc, getDoc } from "firebase/firestore";
import { db } from "./firebase";

/**
 * Leitura compartilhada do doc do usuário no boot (quota Firestore,
 * auditoria 2026-12-27): perfis, histórico, favoritos, assistidos e
 * notificações lidas chamavam getDoc do MESMO doc em paralelo no
 * login = 5 leituras (10 se caísse no legado `users`). Aqui a
 * primeira chamada lê e as demais reusam a mesma promise/resultado
 * por 10s — janela do boot, curta o bastante pra nenhum merge
 * trabalhar com dado velho de verdade (todos os merges são por
 * timestamp/tombstone de qualquer forma). Erro não fica cacheado.
 */
export interface UserDocCloudResult {
  exists: boolean;
  data: Record<string, any> | null;
}

const TTL_MS = 10_000;
let cached: { uid: string; at: number; promise: Promise<UserDocCloudResult> } | null = null;

export function fetchUserDocShared(uid: string): Promise<UserDocCloudResult> {
  const now = Date.now();
  if (cached && cached.uid === uid && now - cached.at < TTL_MS) return cached.promise;
  const promise = (async (): Promise<UserDocCloudResult> => {
    let snap = await getDoc(doc(db, "usuarios", uid));
    if (!snap.exists()) snap = await getDoc(doc(db, "users", uid));
    return { exists: snap.exists(), data: snap.exists() ? (snap.data() as Record<string, any>) : null };
  })();
  cached = { uid, at: now, promise };
  promise.catch(() => { if (cached?.promise === promise) cached = null; });
  return promise;
}

/** Só p/ testes: zera o cache entre cenários. */
export function __resetUserDocSharedCacheForTests(): void { cached = null; }
