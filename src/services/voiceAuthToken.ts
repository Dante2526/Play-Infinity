/**
 * Token de autenticação para o POST /api/voice-stt.
 *
 * Módulo LEVE de propósito: quem captura voz (hook do player, busca por voz,
 * comandos do Live) importa daqui, nunca de `./firebase` direto. Importar o
 * Firebase no grafo desses módulos inicializa Auth/Firestore/Storage no load
 * (FetchProvider exige `fetch` global) — quebra harness VM dos testes e pesa
 * o caminho do player. O Firebase só é carregado sob demanda, no primeiro
 * envio de utterance, quando o app já está de pé.
 */

export type VoiceIdTokenProvider = () => Promise<string>;

let injectedProvider: VoiceIdTokenProvider | null = null;
let firebaseAuthPromise: Promise<any> | null = null;

/**
 * Injeção de dependência (testes e, se um dia precisar, um provedor próprio
 * do app). Sem injeção, usa o Firebase Auth carregado dinamicamente.
 */
export function setVoiceIdTokenProvider(provider: VoiceIdTokenProvider | null): void {
  injectedProvider = provider;
}

export async function getVoiceIdToken(): Promise<string> {
  if (injectedProvider) {
    try {
      return (await injectedProvider()) || '';
    } catch {
      return '';
    }
  }
  try {
    if (!firebaseAuthPromise) {
      firebaseAuthPromise = import('./firebase').then((mod) => mod.auth);
    }
    const auth = await firebaseAuthPromise;
    return auth?.currentUser ? await auth.currentUser.getIdToken() : '';
  } catch {
    // Sem Firebase disponível (harness, ambiente sem fetch): degrada para
    // "sem autenticação" — quem chama entra em cooldown, a escuta não quebra.
    firebaseAuthPromise = null;
    return '';
  }
}
