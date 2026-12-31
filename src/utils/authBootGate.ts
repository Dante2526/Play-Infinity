/**
 * Gate de boot da sessão (relato 2026-12-30: verificando/deploy,
 * caía na tela de login e apertar Entrar voltava).
 *
 * O onAuthStateChanged pode entregar null ANTES de a sessão
 * persistida restaurar (o useSubscription já tratava isso com
 * authStateReady; o App não — marcava inicializado e mostrava o
 * login com a sessão ainda viva). Null de boot de quem estava
 * logado é transitório até authStateReady() assentar: não é
 * logout, não derruba player, não limpa local e não abre login.
 * Logout real (já houve usuário nesta execução) nunca é adiado.
 */
export function shouldDeferBootNull(input: {
  userUid: string | null;
  previousUid: string | null;
  wasLoggedIn: boolean;
  authReadySettled: boolean;
}): boolean {
  return (
    input.userUid === null &&
    input.previousUid === null &&
    input.wasLoggedIn &&
    !input.authReadySettled
  );
}

/**
 * Teto duro do boot: só destrava p/ login se o Auth travar de vez.
 * 8s estourava em deploy/rede móvel e mostrava login p/ sessão
 * válida; quem nunca logou não espera à toa.
 */
export function authBootTimeoutMs(wasLoggedIn: boolean): number {
  return wasLoggedIn ? 30_000 : 3_500;
}

/**
 * Revogação só com ausência provada nos TRÊS docs (principal,
 * legado e administradores — o AuthModal já checava os três, o
 * listener de revogação só dois) e fora da lista de admin.
 * Erro de leitura não entra aqui: quem chama trata como
 * inconclusivo e mantém a sessão.
 */
export function shouldRevokeAccount(input: {
  primaryExists: boolean;
  legacyExists: boolean;
  adminDocExists: boolean;
  isAdmin: boolean;
}): boolean {
  return (
    !input.primaryExists &&
    !input.legacyExists &&
    !input.adminDocExists &&
    !input.isAdmin
  );
}
