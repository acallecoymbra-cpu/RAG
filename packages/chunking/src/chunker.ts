import {
  ChunkSchema,
  chunkId,
  contentHash,
  type Chunk,
  type Chunker,
  type ProjectConfig,
  type SourceDocument,
  type SourceType,
} from '@qakb/core';

import {
  apiSpec,
  businessRule,
  sectionsWithOverlap,
  userStory,
  wholeOrSections,
  type Piece,
  type StrategyContext,
} from './strategies.js';
import { estimateTokens, tokenBudget } from './tokens.js';

export type ChunkingConfig = ProjectConfig['chunking'];
export type ChunkingSettings = NonNullable<ChunkingConfig[SourceType]>;

/** Valores por defecto de `project.yaml` para un tipo sin configuración propia. */
export const DEFAULT_CHUNKING: ChunkingSettings = {
  strategy: 'structural',
  maxTokens: 512,
  overlapTokens: 64,
  contextualize: false,
};

/** Versión de las reglas de troceado; forma parte de los metadatos de cada chunk. */
export const CHUNKER_VERSION = 'chunk-v1';

const STRUCTURAL: Record<SourceType, (doc: SourceDocument, ctx: StrategyContext) => Piece[]> = {
  user_story: userStory,
  test_case: (doc, ctx) => wholeOrSections(doc, ctx),
  bug: (doc, ctx) => wholeOrSections(doc, ctx),
  business_rule: businessRule,
  api_spec: apiSpec,
  test_code: (doc, ctx) => wholeOrSections(doc, ctx),
};

/**
 * Chunker por tipo de fuente (estrategia `structural`) con fallback por secciones con solape
 * (estrategia `fixed`). Función pura: el mismo documento produce los mismos chunks e IDs.
 *
 * - user_story: la story completa; si no cabe, un chunk por criterio de aceptación.
 * - test_case, bug, test_code: el artefacto completo; si no cabe, por secciones con el título.
 * - business_rule: la regla con cabecera de estado, versión y vigencia.
 * - api_spec: un chunk por endpoint (método + ruta + parámetros + respuestas).
 */
export class StructuralChunker implements Chunker {
  private readonly config: ChunkingConfig;

  constructor(config: ChunkingConfig = {}) {
    this.config = config;
  }

  settingsFor(type: SourceType): ChunkingSettings {
    return this.config[type] ?? DEFAULT_CHUNKING;
  }

  chunk(document: SourceDocument): readonly Chunk[] {
    if (document.text.trim() === '') return [];
    const settings = this.settingsFor(document.sourceType);
    const ctx: StrategyContext = {
      budget: tokenBudget(settings.maxTokens),
      overlapTokens: settings.overlapTokens,
    };
    const pieces =
      settings.strategy === 'fixed'
        ? sectionsWithOverlap(document, ctx)
        : STRUCTURAL[document.sourceType](document, ctx);

    return pieces
      .map((p) => ({ ...p, text: p.text.trim() }))
      .filter((p) => p.text !== '')
      .map((piece, index) => {
        const hash = contentHash(piece.text);
        return ChunkSchema.parse({
          id: chunkId(document.id, index, hash),
          documentId: document.id,
          projectId: document.projectId,
          sourceType: document.sourceType,
          index,
          text: piece.text,
          contentHash: hash,
          tokenCount: estimateTokens(piece.text),
          metadata: {
            ...document.metadata,
            ...piece.meta,
            documentHash: document.contentHash,
            strategy: settings.strategy,
            chunkerVersion: CHUNKER_VERSION,
          },
        });
      });
  }
}

/**
 * Texto que se usa para embeber y para la búsqueda léxica: el contexto (si lo hay) delante del
 * texto. El texto original se conserva aparte en `chunk.text` para citarlo tal cual.
 */
export function textForIndexing(chunk: Pick<Chunk, 'text' | 'context'>): string {
  return chunk.context ? `${chunk.context}\n\n${chunk.text}` : chunk.text;
}
