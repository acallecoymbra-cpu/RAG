/**
 * @qakb/retrieval: recuperación híbrida (léxica + vectorial + por ID), fusión RRF, reranking
 * opcional, filtros, presupuesto por tipo y contexto con citas (etapa 6, ADR 0009).
 * Solo depende de los puertos de @qakb/core.
 */
import type { Reranker, RetrievedChunk } from '@qakb/core';

import { withRanks } from './fusion.js';

export const packageName = '@qakb/retrieval' as const;

export {
  EXPANSION_PROMPT_VERSION,
  LlmQueryExpander,
  type LlmQueryExpanderOptions,
  type QueryExpander,
} from './expansion.js';
export {
  CLOSE_MARKER,
  OPEN_MARKER,
  citation,
  escapeDelimiters,
  formatContext,
  type FormatOptions,
  type FormattableResult,
} from './format.js';
export {
  byScoreThenId,
  compareIds,
  fuseRrf,
  prioritizeOwnIds,
  withRanks,
  type SearchVia,
} from './fusion.js';
export {
  chunkTokens,
  postprocess,
  type PostprocessOptions,
  type PostprocessReport,
} from './postprocess.js';
export {
  buildFilters,
  maskQuery,
  retrieve,
  settingsFromConfig,
  type DegradableStep,
  type Degradation,
  type RetrievalLogger,
  type RetrievalResult,
  type RetrievalSettings,
  type RetrieveRequest,
  type RetrieverDeps,
} from './retriever.js';

/** Reranker por defecto: no reordena (devuelve los `topK` primeros en el orden recibido). */
export class NoopReranker implements Reranker {
  rerank(
    _query: string,
    candidates: readonly RetrievedChunk[],
    topK: number,
  ): Promise<RetrievedChunk[]> {
    return Promise.resolve(withRanks(candidates.slice(0, topK)));
  }
}
