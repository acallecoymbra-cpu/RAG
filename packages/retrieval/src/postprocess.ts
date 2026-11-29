import { estimateTokens, type RetrievedChunk, type SourceType } from '@qakb/core';

import { withRanks } from './fusion.js';

export interface PostprocessOptions {
  readonly topK: number;
  /** Máximo de fragmentos por tipo de fuente; un tipo sin entrada no tiene límite. */
  readonly budget?: Readonly<Partial<Record<SourceType, number>>>;
  /** Fragmentos máximos de un mismo documento (deduplicación). */
  readonly maxChunksPerDocument: number;
  /** Tokens máximos (estimados) del conjunto devuelto. */
  readonly maxContextTokens: number;
}

export interface PostprocessReport {
  /** Fragmentos descartados por repetir documento. */
  readonly duplicates: number;
  /** Fragmentos que superaban el presupuesto de su tipo y no entraron ni como relleno. */
  readonly overBudget: number;
  /** Fragmentos que entraron como relleno (sobre el presupuesto, porque faltaban resultados). */
  readonly backfilled: number;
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
 * 2. **Presupuesto por tipo con relleno:** se recorre el ranking respetando `budget`; si al final
 *    faltan resultados para llegar a `topK`, se rellenan con los que se apartaron por presupuesto,
 *    en su orden. El presupuesto evita que un tipo acapare el contexto, pero no deja huecos.
 * 3. **Límite de tokens:** un fragmento que no cabe se salta y se prueba con el siguiente (uno más
 *    corto puede caber).
 *
 * El resultado conserva el orden del ranking y reasigna `rank`. Es una función pura y determinista.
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

  const position = new Map(unique.map((r, i) => [r.chunk.id, i]));
  const perType = new Map<SourceType, number>();
  const selected: RetrievedChunk[] = [];
  const deferred: RetrievedChunk[] = [];
  let tokens = 0;
  let overTokens = 0;
  const tryAdd = (r: RetrievedChunk): boolean => {
    const t = chunkTokens(r);
    if (tokens + t > options.maxContextTokens) {
      overTokens++;
      return false;
    }
    tokens += t;
    selected.push(r);
    perType.set(r.chunk.sourceType, (perType.get(r.chunk.sourceType) ?? 0) + 1);
    return true;
  };

  for (const r of unique) {
    if (selected.length >= options.topK) break;
    const limit = options.budget?.[r.chunk.sourceType];
    if (limit !== undefined && (perType.get(r.chunk.sourceType) ?? 0) >= limit) {
      deferred.push(r);
      continue;
    }
    tryAdd(r);
  }
  let backfilled = 0;
  let attempted = 0;
  for (const r of deferred) {
    if (selected.length >= options.topK) break;
    attempted++;
    if (tryAdd(r)) backfilled++;
  }

  selected.sort((a, b) => (position.get(a.chunk.id) ?? 0) - (position.get(b.chunk.id) ?? 0));
  return {
    results: withRanks(selected),
    report: {
      duplicates,
      // Los que se intentaron como relleno y no cabían ya cuentan en overTokens.
      overBudget: deferred.length - attempted,
      backfilled,
      overTokens,
      tokens,
    },
  };
}
