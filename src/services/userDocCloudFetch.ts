import { doc, getDoc, type DocumentReference } from "firebase/firestore";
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
  /** Coleção onde o doc mora ("usuarios" ou legado "users"); null se nenhum. */
  collection: "usuarios" | "users" | null;
}

/**
 * Coleção conhecida por uid (sessão): conta legada mora SÓ em
 * `users/{uid}` e todo leitor prefere `usuarios/{uid}` — um setDoc
 * merge direto em `usuarios` criava doc SOMBRA parcial (só
 * favoritos/HQ/notificações) que escondia assinatura/perfis do doc
 * legado e derrubava o acesso pago (auditoria 2026-12-28, crítico).
 * Escrita de sync resolve a coleção aqui e aborta se nenhum doc
 * existe (não ressuscita conta removida nem cria sombra).
 */
const knownCollection = new Map<string, "usuarios" | "users">();

export function rememberUserDocCollection(uid: string, collection: "usuarios" | "users"): void {
  if (uid) knownCollection.set(uid, collection);
}

export async function resolveUserDocCollection(
  uid: string,
): Promise<"usuarios" | "users" | null> {
  const known = knownCollection.get(uid);
  if (known) return known;
  const snap = await getDoc(doc(db, "usuarios", uid));
  if (snap.exists()) { rememberUserDocCollection(uid, "usuarios"); return "usuarios"; }
  const legacy = await getDoc(doc(db, "users", uid));
  if (legacy.exists()) { rememberUserDocCollection(uid, "users"); return "users"; }
  return null;
}

/** Ref do doc REAL do usuário, ou null se nenhum existe (não escrever). */
export async function resolveUserDocRef(uid: string): Promise<DocumentReference | null> {
  const collection = await resolveUserDocCollection(uid);
  return collection ? doc(db, collection, uid) : null;
}

const TTL_MS = 10_000;
let cached: { uid: string; at: number; promise: Promise<UserDocCloudResult> } | null = null;

export function fetchUserDocShared(uid: string): Promise<UserDocCloudResult> {
  const now = Date.now();
  if (cached && cached.uid === uid && now - cached.at < TTL_MS) return cached.promise;
  const promise = (async (): Promise<UserDocCloudResult> => {
    let collection: "usuarios" | "users" = "usuarios";
    let snap = await getDoc(doc(db, "usuarios", uid));
    if (!snap.exists()) { collection = "users"; snap = await getDoc(doc(db, "users", uid)); }
    if (snap.exists()) rememberUserDocCollection(uid, collection);
    return {
      exists: snap.exists(),
      data: snap.exists() ? (snap.data() as Record<string, any>) : null,
      collection: snap.exists() ? collection : null,
    };
  })();
  cached = { uid, at: now, promise };
  promise.catch(() => { if (cached?.promise === promise) cached = null; });
  return promise;
}

/** Só p/ testes: zera o cache entre cenários. */
export function __resetUserDocSharedCacheForTests(): void { cached = null; knownCollection.clear(); }
