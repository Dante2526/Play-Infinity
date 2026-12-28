/**
 * Audiência/lista de usuários no servidor: `usuarios/{uid}` é o doc
 * autoritativo; `users/{uid}` legado só entra quando NÃO existe doc
 * principal do mesmo uid. Sem isto, watchers/painel ou ignoravam a
 * conta legada ou furavam opt-out/estado atual com o doc velho.
 *
 * `primaryScanComplete`: true quando primaryDocs veio de varredura da
 * coleção inteira (ausência na lista = doc principal não existe, sem
 * leitura extra). Em consulta filtrada (where), legado candidato exige
 * conferir a existência do principal, que pode existir fora do filtro
 * (ex.: opt-out) e continua mandando.
 */
export async function mergeAuthoritativeUserDocs(
  db: any,
  primaryDocs: any[],
  legacyDocs: any[],
  opts: { primaryScanComplete?: boolean } = {},
): Promise<any[]> {
  const merged = [...primaryDocs];
  const primaryIds = new Set(primaryDocs.map((d: any) => d.id));
  const checked = new Map<string, boolean>();
  for (const legacyDoc of legacyDocs) {
    if (primaryIds.has(legacyDoc.id)) continue;
    if (!opts.primaryScanComplete) {
      let primaryExists = checked.get(legacyDoc.id);
      if (primaryExists === undefined) {
        primaryExists = (await db.collection("usuarios").doc(legacyDoc.id).get()).exists;
        checked.set(legacyDoc.id, primaryExists);
      }
      if (primaryExists) continue;
    }
    merged.push(legacyDoc);
  }
  return merged;
}
