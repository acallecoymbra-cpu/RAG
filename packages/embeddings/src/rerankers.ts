import {
  ConfigError,
  ExternalServiceError,
  textForIndexing,
  type CallOptions,
  type ProjectConfig,
  type Reranker,
  type RetrievedChunk,
} from '@qakb/core';
import { FakeReranker } from '@qakb/core/testing';
import * as z from 'zod';

import { createJsonClient, type HttpOptions, type JsonClient } from './http.js';

/**
 * Modelo de rerank de Voyage por defecto (verificado el 2026-11-29 en docs.voyageai.com, ADR 0009):
 * `rerank-2.5` está documentado como multilingüe; `rerank-3` es más nuevo, pero su soporte de
 * español no está documentado. Se puede cambiar en `retrieval.rerank.model`.
 */
export const DEFAULT_VOYAGE_RERANK_MODEL = 'rerank-2.5';
/** Límite de Voyage: documentos por petición. */
export const VOYAGE_RERANK_MAX_DOCUMENTS = 1000;
/** Límite por defecto de TEI (`--max-client-batch-size`): textos por petición. */
export const TEI_RERANK_BATCH = 32;

const VoyageRerankResponseSchema = z.object({
  data: z.array(z.looseObject({ index: z.int().nonnegative(), relevance_score: z.number() })),
});
const TeiRerankResponseSchema = z.array(
  z.looseObject({ index: z.int().nonnegative(), score: z.number() }),
);

/** Reordena por la puntuación del modelo (desempate determinista por `chunkId`). */
function reorder(
  candidates: readonly RetrievedChunk[],
  scores: ReadonlyMap<number, number>,
  topK: number,
  provider: string,
): RetrievedChunk[] {
  for (const index of scores.keys()) {
    if (index >= candidates.length) {
      throw new ExternalServiceError(provider, `índice fuera de rango en la respuesta: ${index}`, {
        retryable: false,
      });
    }
  }
  return candidates
    .map((c, i) => ({ c, score: scores.get(i) ?? Number.NEGATIVE_INFINITY }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.c.chunk.id < b.c.chunk.id ? -1 : a.c.chunk.id > b.c.chunk.id ? 1 : 0),
    )
    .slice(0, topK)
    .map(({ c, score }, i) => ({
      ...c,
      score,
      rank: i + 1,
      scores: { ...c.scores, rerank: score },
    }));
}

function parse<T>(schema: z.ZodType<T>, raw: unknown, provider: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ExternalServiceError(provider, 'respuesta de rerank con formato inesperado', {
      retryable: false,
    });
  }
  return parsed.data;
}

export interface VoyageRerankerOptions extends HttpOptions {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
}

/** Reranker de Voyage (`POST /v1/rerank`). Proveedor EXTERNO: el contenido sale de la máquina. */
export function createVoyageReranker(options: VoyageRerankerOptions): Reranker {
  const model = options.model ?? DEFAULT_VOYAGE_RERANK_MODEL;
  const client = createJsonClient(
    'voyage-rerank',
    options.baseUrl ?? 'https://api.voyageai.com/v1',
    { authorization: `Bearer ${options.apiKey}` },
    options,
  );
  return {
    async rerank(query, candidates, topK, callOptions?: CallOptions) {
      if (candidates.length === 0) return [];
      const head = candidates.slice(0, VOYAGE_RERANK_MAX_DOCUMENTS);
      const raw = await client.post(
        '/rerank',
        {
          query,
          documents: head.map((c) => textForIndexing(c.chunk)),
          model,
          top_k: Math.min(topK, head.length),
          truncation: true,
        },
        callOptions?.signal,
      );
      const data = parse(VoyageRerankResponseSchema, raw, 'voyage-rerank').data;
      return reorder(
        head,
        new Map(data.map((d) => [d.index, d.relevance_score])),
        topK,
        'voyage-rerank',
      );
    },
  };
}

export interface TeiRerankerOptions extends HttpOptions {
  /** URL del servidor TEI (sin `/rerank`). */
  readonly baseUrl: string;
  readonly apiKey?: string;
  /** Textos por petición (por defecto, 32: el máximo por defecto de TEI). */
  readonly batchSize?: number;
}

/**
 * Reranker local con Text Embeddings Inference (`POST /rerank`, modelo cross-encoder como
 * `BAAI/bge-reranker-v2-m3`). Envía los candidatos en lotes; las puntuaciones de un cross-encoder
 * son comparables entre lotes.
 */
export function createTeiReranker(options: TeiRerankerOptions): Reranker {
  const client: JsonClient = createJsonClient(
    'tei-rerank',
    options.baseUrl.replace(/\/+$/, ''),
    options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {},
    options,
  );
  const batch = options.batchSize ?? TEI_RERANK_BATCH;
  return {
    async rerank(query, candidates, topK, callOptions?: CallOptions) {
      const scores = new Map<number, number>();
      for (let start = 0; start < candidates.length; start += batch) {
        const slice = candidates.slice(start, start + batch);
        const raw = await client.post(
          '/rerank',
          { query, texts: slice.map((c) => textForIndexing(c.chunk)), truncate: true },
          callOptions?.signal,
        );
        for (const r of parse(TeiRerankResponseSchema, raw, 'tei-rerank')) {
          if (r.index >= slice.length) {
            throw new ExternalServiceError('tei-rerank', `índice fuera de rango: ${r.index}`, {
              retryable: false,
            });
          }
          scores.set(start + r.index, r.score);
        }
      }
      return reorder(candidates, scores, topK, 'tei-rerank');
    },
  };
}

/**
 * Reranker de un proyecto (`retrieval.rerank`). `undefined` si está desactivado: la recuperación usa
 * entonces el orden de la fusión (equivale a `NoopReranker`).
 */
export function createReranker(
  config: ProjectConfig['retrieval']['rerank'],
  env: Readonly<Record<string, string | undefined>>,
  http: HttpOptions = {},
): Reranker | undefined {
  if (!config.enabled) return undefined;
  const key = (name: string): string => {
    const value = env[name];
    if (!value) {
      const issue = `${name}: es obligatoria para el reranker configurado`;
      throw new ConfigError(`Configuración de entorno inválida:\n  - ${issue}`, [issue]);
    }
    return value;
  };
  switch (config.provider) {
    case 'voyage':
      return createVoyageReranker({
        ...http,
        apiKey: key(config.apiKeyEnv ?? 'VOYAGE_API_KEY'),
        ...(config.model ? { model: config.model } : {}),
      });
    case 'tei':
      return createTeiReranker({
        ...http,
        baseUrl: config.baseUrl ?? '',
        ...(config.apiKeyEnv ? { apiKey: key(config.apiKeyEnv) } : {}),
      });
    case 'fake':
      return new FakeReranker();
  }
}
