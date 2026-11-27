import type { CallOptions, Chunk, Contextualizer, SourceDocument, SourceType } from '@qakb/core';

import { StructuralChunker, type ChunkingConfig } from './chunker.js';

export interface TypeChunkStats {
  readonly documents: number;
  readonly chunks: number;
  readonly minTokens: number;
  readonly avgTokens: number;
  readonly maxTokens: number;
  /** Chunks por encima de `maxTokens` configurado (debería ser 0). */
  readonly overLimit: number;
}

export interface ChunkSummary {
  readonly chunks: number;
  readonly byType: Partial<Record<SourceType, TypeChunkStats>>;
  /** Chunks con prefijo de contexto. */
  readonly withContext: number;
}

export interface ChunkDocumentsOptions extends CallOptions {
  /** Contextualizador; solo se usa para los tipos con `contextualize: true`. */
  readonly contextualizer?: Contextualizer;
}

/**
 * Trocea una lista de documentos y, si se indica, contextualiza los tipos configurados.
 * El orden de salida es el de entrada (determinista).
 */
export async function chunkDocuments(
  documents: readonly SourceDocument[],
  config: ChunkingConfig,
  options: ChunkDocumentsOptions = {},
): Promise<{ chunks: Chunk[]; summary: ChunkSummary }> {
  const chunker = new StructuralChunker(config);
  const chunks: Chunk[] = [];
  const perType = new Map<SourceType, { docs: number; tokens: number[]; over: number }>();

  for (const doc of documents) {
    const settings = chunker.settingsFor(doc.sourceType);
    let docChunks = chunker.chunk(doc);
    if (settings.contextualize && options.contextualizer && docChunks.length > 0) {
      docChunks = await options.contextualizer.contextualize(doc, docChunks, options);
    }
    const stats = perType.get(doc.sourceType) ?? { docs: 0, tokens: [], over: 0 };
    stats.docs++;
    for (const c of docChunks) {
      const tokens = c.tokenCount ?? 0;
      stats.tokens.push(tokens);
      if (tokens > settings.maxTokens) stats.over++;
    }
    perType.set(doc.sourceType, stats);
    chunks.push(...docChunks);
  }

  const byType: Partial<Record<SourceType, TypeChunkStats>> = {};
  for (const [type, s] of [...perType.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const total = s.tokens.reduce((a, b) => a + b, 0);
    byType[type] = {
      documents: s.docs,
      chunks: s.tokens.length,
      minTokens: s.tokens.length > 0 ? Math.min(...s.tokens) : 0,
      avgTokens: s.tokens.length > 0 ? Math.round(total / s.tokens.length) : 0,
      maxTokens: s.tokens.length > 0 ? Math.max(...s.tokens) : 0,
      overLimit: s.over,
    };
  }
  return {
    chunks,
    summary: {
      chunks: chunks.length,
      byType,
      withContext: chunks.filter((c) => c.context !== undefined).length,
    },
  };
}
