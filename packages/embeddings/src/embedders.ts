import {
  DimensionMismatchError,
  ExternalServiceError,
  KNOWN_EMBEDDING_MODELS,
  type CallOptions,
  type Embedder,
  type EmbeddingInputType,
  type VoyageModel,
} from '@qakb/core';
import * as z from 'zod';

import { makeBatches } from './batching.js';
import { createJsonClient, type HttpOptions, type JsonClient } from './http.js';

/** Respuesta de /embeddings (Voyage y OpenAI-compatible): validada en la frontera. */
const EmbeddingsResponseSchema = z.object({
  data: z
    .array(z.looseObject({ embedding: z.array(z.number()), index: z.int().nonnegative() }))
    .min(1),
  usage: z.looseObject({ total_tokens: z.number().optional() }).optional(),
});

/** Uso acumulado de un embedder (tokens facturados que informa el proveedor). */
export interface EmbedderUsage {
  requests: number;
  totalTokens: number;
}

interface BaseOptions {
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
  readonly client: JsonClient;
  readonly maxTexts: number;
  readonly maxTokens: number;
  readonly body: (texts: readonly string[], inputType: EmbeddingInputType) => unknown;
}

/** Lógica común: lotes, petición, validación, orden y comprobación de dimensión. */
class HttpEmbedder implements Embedder {
  readonly modelId: string;
  readonly dimensions: number;
  readonly usage: EmbedderUsage = { requests: 0, totalTokens: 0 };
  private readonly options: BaseOptions;

  constructor(options: BaseOptions) {
    this.options = options;
    this.dimensions = options.dimensions;
    this.modelId = `${options.provider}:${options.model}@${options.dimensions}`;
  }

  async embed(
    texts: readonly string[],
    inputType: EmbeddingInputType,
    options?: CallOptions,
  ): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = new Array<number[]>(texts.length);
    const batches = makeBatches(texts, {
      maxTexts: this.options.maxTexts,
      maxTokens: this.options.maxTokens,
    });
    await Promise.all(
      batches.map(async (indexes) => {
        const batch = indexes.map((i) => texts[i] ?? '');
        const raw = await this.options.client.post(
          '/embeddings',
          this.options.body(batch, inputType),
          options?.signal,
        );
        const parsed = EmbeddingsResponseSchema.safeParse(raw);
        if (!parsed.success || parsed.data.data.length !== batch.length) {
          throw new ExternalServiceError(
            this.options.provider,
            'respuesta de embeddings inválida',
            {
              retryable: false,
            },
          );
        }
        this.usage.requests++;
        this.usage.totalTokens += parsed.data.usage?.total_tokens ?? 0;
        for (const item of parsed.data.data) {
          if (item.embedding.length !== this.dimensions) {
            throw new DimensionMismatchError(this.dimensions, item.embedding.length, this.modelId);
          }
          const original = indexes[item.index];
          if (original === undefined) {
            throw new ExternalServiceError(this.options.provider, 'índice de respuesta inválido', {
              retryable: false,
            });
          }
          out[original] = item.embedding;
        }
      }),
    );
    return out;
  }
}

/** Margen sobre los límites de tokens por petición, porque los tokens son estimados. */
const TOKEN_MARGIN = 0.8;

export interface VoyageEmbedderOptions extends HttpOptions {
  readonly apiKey: string;
  readonly model: VoyageModel;
  readonly dimensions: number;
  readonly baseUrl?: string;
}

/**
 * Voyage AI (`POST https://api.voyageai.com/v1/embeddings`, verificado el 2026-11-27):
 * `input_type` query/document, `output_dimension` y `output_dtype: float`. Lotes de como mucho
 * 1.000 textos y el máximo de tokens del modelo (con margen, porque se estiman).
 */
export function createVoyageEmbedder(
  options: VoyageEmbedderOptions,
): Embedder & { usage: EmbedderUsage } {
  const spec = KNOWN_EMBEDDING_MODELS[options.model];
  return new HttpEmbedder({
    provider: 'voyage',
    model: options.model,
    dimensions: options.dimensions,
    maxTexts: spec.maxBatchTexts,
    maxTokens: Math.floor(spec.maxBatchTokens * TOKEN_MARGIN),
    client: createJsonClient(
      'voyage',
      options.baseUrl ?? 'https://api.voyageai.com/v1',
      { authorization: `Bearer ${options.apiKey}` },
      options,
    ),
    body: (texts, inputType) => ({
      input: texts,
      model: options.model,
      input_type: inputType,
      output_dimension: options.dimensions,
      output_dtype: 'float',
    }),
  });
}

export interface OpenAiCompatibleEmbedderOptions extends HttpOptions {
  readonly provider: 'openai' | 'local';
  readonly baseUrl: string;
  readonly model: string;
  readonly dimensions: number;
  readonly apiKey?: string;
  /** Textos por petición. OpenAI: 2.048. Local: 32 (máximo por defecto de TEI). */
  readonly maxTexts: number;
  /** Enviar `dimensions` (solo modelos que lo admiten: text-embedding-3 y posteriores). */
  readonly sendDimensions: boolean;
}

/**
 * `POST /v1/embeddings` compatible con OpenAI: OpenAI (máx. 2.048 entradas y 300.000 tokens por
 * petición, verificado el 2026-11-27), TEI y Ollama (ambos exponen /v1/embeddings). No distingue
 * consulta y documento: el protocolo no lo admite.
 */
export function createOpenAiCompatibleEmbedder(
  options: OpenAiCompatibleEmbedderOptions,
): Embedder & { usage: EmbedderUsage } {
  return new HttpEmbedder({
    provider: options.provider,
    model: options.model,
    dimensions: options.dimensions,
    maxTexts: options.maxTexts,
    maxTokens: Math.floor(300_000 * TOKEN_MARGIN),
    client: createJsonClient(
      options.provider,
      options.baseUrl,
      options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {},
      options,
    ),
    body: (texts) => ({
      input: texts,
      model: options.model,
      encoding_format: 'float',
      ...(options.sendDimensions ? { dimensions: options.dimensions } : {}),
    }),
  });
}
