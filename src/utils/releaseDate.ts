/** Sequência anunciada e ainda não lançada não tem fonte: oferecer o
 * card só terminava em erro de reprodução. Data ausente/malformada não
 * bloqueia (desconhecido ≠ futuro). */
export function isFutureReleaseDate(
  releaseDate: unknown,
  today: string = new Date().toISOString().slice(0, 10),
): boolean {
  const value = String(releaseDate || '');
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && value > today;
}
