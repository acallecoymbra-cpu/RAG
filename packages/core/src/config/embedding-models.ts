/**
 * Catálogo de modelos de embedding con límites VERIFICADOS en la documentación oficial.
 * Fuente: https://docs.voyageai.com/docs/embeddings y https://docs.voyageai.com/reference/embeddings-api
 * Verificado el 2026-11-27 (ADR 0004). Si se añade un modelo, cita la fuente y la fecha.
 */
export interface EmbeddingModelSpec {
  readonly provider: 'voyage';
  readonly model: string;
  /** Valores admitidos por `output_dimension`. */
  readonly supportedDimensions: readonly number[];
  readonly defaultDimensions: number;
  /** Tokens máximos por texto. */
  readonly contextTokens: number;
  /** Textos máximos por petición. */
  readonly maxBatchTexts: number;
  /** Tokens totales máximos por petición. */
  readonly maxBatchTokens: number;
}

/** `output_dimension` admitidos por la familia Voyage 4. */
export const VOYAGE_DIMENSIONS = [256, 512, 1024, 2048] as const;

export const KNOWN_EMBEDDING_MODELS = {
  'voyage-4': {
    provider: 'voyage',
    model: 'voyage-4',
    supportedDimensions: VOYAGE_DIMENSIONS,
    defaultDimensions: 1024,
    contextTokens: 32_000,
    maxBatchTexts: 1000,
    maxBatchTokens: 320_000,
  },
  'voyage-4-lite': {
    provider: 'voyage',
    model: 'voyage-4-lite',
    supportedDimensions: VOYAGE_DIMENSIONS,
    defaultDimensions: 1024,
    contextTokens: 32_000,
    maxBatchTexts: 1000,
    maxBatchTokens: 1_000_000,
  },
  'voyage-4-large': {
    provider: 'voyage',
    model: 'voyage-4-large',
    supportedDimensions: VOYAGE_DIMENSIONS,
    defaultDimensions: 1024,
    contextTokens: 32_000,
    maxBatchTexts: 1000,
    maxBatchTokens: 120_000,
  },
} as const satisfies Record<string, EmbeddingModelSpec>;

export type VoyageModel = keyof typeof KNOWN_EMBEDDING_MODELS;

/**
 * Máximo de dimensiones indexables con HNSW sobre el tipo `vector` de pgvector.
 * Por encima hace falta `halfvec` (hasta 4000), decisión aplazada a la etapa 5 (ADR 0004).
 */
export const MAX_INDEXABLE_DIMENSIONS = 2000;
