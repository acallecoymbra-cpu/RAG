/** Nombre del paquete. */
export const packageName = '@qakb/embeddings' as const;

export {
  backoffMs,
  createJsonClient,
  createLimiter,
  createRateLimiter,
  isRetryableStatus,
  type HttpOptions,
  type JsonClient,
} from './http.js';
export { makeBatches } from './batching.js';
export {
  createOpenAiCompatibleEmbedder,
  createVoyageEmbedder,
  type EmbedderUsage,
  type OpenAiCompatibleEmbedderOptions,
  type VoyageEmbedderOptions,
} from './embedders.js';
export { createEmbedder, embedderModelId } from './factory.js';
export {
  DEFAULT_VOYAGE_RERANK_MODEL,
  TEI_RERANK_BATCH,
  VOYAGE_RERANK_MAX_DOCUMENTS,
  createReranker,
  createTeiReranker,
  createVoyageReranker,
  type TeiRerankerOptions,
  type VoyageRerankerOptions,
} from './rerankers.js';
