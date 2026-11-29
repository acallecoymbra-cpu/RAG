import { parseDocumentId, type RetrievedChunk } from '@qakb/core';

/** Vías de búsqueda que se fusionan. */
export type SearchVia = 'id' | 'lexical' | 'vector';

const VIA_ORDER: readonly SearchVia[] = ['id', 'lexical', 'vector'];

/**
 * Comparación por `chunkId` independiente del idioma del sistema (no `localeCompare`): el orden de
 * los empates debe ser el mismo en cualquier máquina.
 */
export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Orden total determinista: puntuación descendente y, a igual puntuación, `chunkId` ascendente. */
export function byScoreThenId(
  a: Pick<RetrievedChunk, 'score' | 'chunk'>,
  b: Pick<RetrievedChunk, 'score' | 'chunk'>,
): number {
  return b.score - a.score || compareIds(a.chunk.id, b.chunk.id);
}

/** Reasigna `rank` (1..n) según el orden actual. */
export function withRanks(results: readonly RetrievedChunk[]): RetrievedChunk[] {
  return results.map((r, i) => ({ ...r, rank: i + 1 }));
}

/**
 * Reciprocal Rank Fusion: `fused(d) = Σ 1 / (k + rank_i(d))` sobre las listas en las que aparece.
 *
 * - Cada lista se reordena antes con `byScoreThenId`, para que el rango no dependa del orden en que
 *   el almacén devolvió los empates.
 * - El resultado conserva las puntuaciones parciales de cada vía, une `matchedBy` y desempata por
 *   `chunkId` (corrección 3 de la etapa 6: determinismo).
 */
export function fuseRrf(
  lists: readonly (readonly RetrievedChunk[])[],
  k: number,
): RetrievedChunk[] {
  const merged = new Map<string, { item: RetrievedChunk; vias: Set<SearchVia>; fused: number }>();
  for (const list of lists) {
    [...list].sort(byScoreThenId).forEach((item, i) => {
      const rank = i + 1;
      const entry = merged.get(item.chunk.id);
      if (!entry) {
        merged.set(item.chunk.id, {
          item: { ...item, scores: { ...item.scores } },
          vias: new Set(item.matchedBy),
          fused: 1 / (k + rank),
        });
        return;
      }
      entry.fused += 1 / (k + rank);
      for (const v of item.matchedBy) entry.vias.add(v);
      entry.item = {
        ...entry.item,
        document: entry.item.document ?? item.document,
        scores: { ...entry.item.scores, ...item.scores },
      };
    });
  }
  const fused = [...merged.values()].map(({ item, vias, fused }) => ({
    ...item,
    score: fused,
    matchedBy: VIA_ORDER.filter((v) => vias.has(v)),
    scores: { ...item.scores, fused },
  }));
  return withRanks(fused.sort(byScoreThenId));
}

/**
 * Prioridad de la búsqueda exacta por ID: los fragmentos del documento cuyo `externalId` es uno de
 * los IDs de la consulta pasan delante, en su orden relativo. «¿Qué dice TC-45?» debe devolver TC-45
 * primero aunque otros fragmentos puntúen más en la fusión.
 */
export function prioritizeOwnIds(
  results: readonly RetrievedChunk[],
  queryIds: readonly string[],
): RetrievedChunk[] {
  if (queryIds.length === 0) return [...results];
  const wanted = new Set(queryIds);
  const isOwn = (r: RetrievedChunk) =>
    wanted.has(r.document?.externalId ?? parseDocumentId(r.chunk.documentId).externalId);
  return withRanks([...results.filter(isOwn), ...results.filter((r) => !isOwn(r))]);
}
