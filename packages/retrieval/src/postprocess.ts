import { estimateTokens, type Budget, type RetrievedChunk, type SourceType } from '@qakb/core';

import { withRanks } from './fusion.js';

export interface PostprocessOptions {
  readonly topK: number;
  /** Presupuesto por tipo: `min` reserva plazas, `max` es un tope. Un tipo sin entrada no tiene ni cuota ni tope. */
  readonly budget?: Readonly<Budget>;
  /** Fragmentos máximos de un mismo documento (deduplicación). */
  readonly maxChunksPerDocument: number;
  /** Tokens máximos (estimados) del conjunto devuelto. */
  readonly maxContextTokens: number;
}

export interface PostprocessReport {
  /** Fragmentos descartados por repetir documento. */
  readonly duplicates: number;
  /** Fragmentos que entraron por la cuota mínima de su tipo (fase 1). */
  readonly reserved: number;
  /** Fragmentos descartados porque su tipo ya había llegado a `max`. */
  readonly overBudget: number;
  /** Fragmentos que no cabían en el límite de tokens. */
  readonly overTokens: number;
  /** Tokens estimados del resultado. */
  readonly tokens: number;
}

/** Tokens de un fragmento tal y como irá en el contexto (texto y su contexto situacional). */
export function chunkTokens(r: RetrievedChunk): number {
  return estimateTokens(r.chunk.context ? `${r.chunk.context}\n${r.chunk.text}` : r.chunk.text);
}

/**
 * Del ranking final al resultado, en este orden:
 *
 * 1. **Deduplicación por documento:** como mucho `maxChunksPerDocument` fragmentos de cada uno (los
 *    mejor clasificados).
 * 2. **Cuotas (`min`):** recorriendo el ranking, se reservan hasta `min` fragmentos de cada tipo que
 *    tenga candidatos. Así el contexto trae todos los tipos de evidencia aunque uno de ellos
 *    puntúe algo peor. Si un tipo no tiene candidatos suficientes, sus plazas libres quedan para la
 *    fase siguiente.
 * 3. **Ranking general con tope (`max`):** se completa hasta `topK` con los mejores restantes, sin
 *    superar el `max` de ningún tipo.
 * 4. Todo respeta el **límite de tokens**: un fragmento que no cabe se salta y se prueba con el
 *    siguiente (uno más corto puede caber).
 *
 * El resultado conserva el ORDEN DEL RANKING (no el de las fases) y reasigna `rank`. Función pura y
 * determinista.
 */
export function postprocess(
  ranked: readonly RetrievedChunk[],
  options: PostprocessOptions,
): { results: RetrievedChunk[]; report: PostprocessReport } {
  const perDocument = new Map<string, number>();
  let duplicates = 0;
  const unique = ranked.filter((r) => {
    const n = perDocument.get(r.chunk.documentId) ?? 0;
    if (n >= options.maxChunksPerDocument) {
      duplicates++;
      return false;
    }
    perDocument.set(r.chunk.documentId, n + 1);
    return true;
  });

  const budget = options.budget ?? {};
  const position = new Map(unique.map((r, i) => [r.chunk.id, i]));
  const perType = new Map<SourceType, number>();
  const selected = new Set<string>();
  const out: RetrievedChunk[] = [];
  let tokens = 0;
  const overTokens = new Set<string>();
  const count = (t: SourceType) => perType.get(t) ?? 0;
  const tryAdd = (r: RetrievedChunk): boolean => {
    const t = chunkTokens(r);
    if (tokens + t > options.maxContextTokens) {
      overTokens.add(r.chunk.id);
      return false;
    }
    tokens += t;
    selected.add(r.chunk.id);
    out.push(r);
    perType.set(r.chunk.sourceType, count(r.chunk.sourceType) + 1);
    return true;
  };

  // Fase 1: cuotas mínimas, en orden de ranking.
  let reserved = 0;
  for (const r of unique) {
    if (out.length >= options.topK) break;
    const min = budget[r.chunk.sourceType]?.min ?? 0;
    if (count(r.chunk.sourceType) < min && tryAdd(r)) reserved++;
  }

  // Fase 2: ranking general hasta topK, respetando max.
  let overBudget = 0;
  for (const r of unique) {
    if (out.length >= options.topK) break;
    if (selected.has(r.chunk.id)) continue;
    const max = budget[r.chunk.sourceType]?.max;
    if (max !== undefined && count(r.chunk.sourceType) >= max) {
      overBudget++;
      continue;
    }
    tryAdd(r);
  }

  out.sort((a, b) => (position.get(a.chunk.id) ?? 0) - (position.get(b.chunk.id) ?? 0));
  return {
    results: withRanks(out),
    report: { duplicates, reserved, overBudget, overTokens: overTokens.size, tokens },
  };
}
