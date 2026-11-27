/** Nombre del paquete. */
export const packageName = '@qakb/chunking' as const;

export {
  CHARS_PER_TOKEN,
  TOKEN_SAFETY_MARGIN,
  charsForTokens,
  clampToTokens,
  estimateTokens,
  tokenBudget,
} from './tokens.js';
export {
  packBlocks,
  packLabeled,
  paragraphs,
  splitSections,
  type LabeledBlock,
  type PackedPiece,
  type Section,
} from './split.js';
export {
  CHUNKER_VERSION,
  DEFAULT_CHUNKING,
  StructuralChunker,
  textForIndexing,
  type ChunkingConfig,
  type ChunkingSettings,
} from './chunker.js';
export {
  CONTEXT_PROMPT_VERSION,
  LlmContextualizer,
  MAX_CONTEXT_TOKENS,
  contextCacheKey,
  createLimiter,
  type ContextualizerStats,
  type LlmContextualizerOptions,
} from './contextualizer.js';
export { FileKeyValueCache } from './file-cache.js';
export {
  chunkDocuments,
  type ChunkDocumentsOptions,
  type ChunkSummary,
  type TypeChunkStats,
} from './chunk-documents.js';
