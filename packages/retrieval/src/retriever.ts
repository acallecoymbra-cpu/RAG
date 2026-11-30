import {
  MAX_QUERY_IDS,
  RetrievalFailedError,
  lexicalTerms,
  type Budget,
  type Embedder,
  type IdExtractor,
  type PiiKind,
  type PiiMasker,
  type ProjectConfig,
  type QueryFilters,
  type Reranker,
  type RetrievedChunk,
  type SourceType,
  type VectorStore,
} from '@qakb/core';

import type { QueryExpander } from './expansion.js';
import { fuseRrf, prioritizeOwnIds, withRanks, type SearchVia } from './fusion.js';
import { postprocess, type PostprocessReport } from './postprocess.js';

/** Parte del pipeline que puede fallar sin tumbar la búsqueda. */
export type DegradableStep = SearchVia | 'rerank' | 'expansion';

export interface Degradation {
  readonly via: DegradableStep;
  readonly reason: string;
}

/** Logger mínimo (compatible con pino). */
export interface RetrievalLogger {
  warn(obj: object, msg: string): void;
}

export interface RetrieverDeps {
  readonly store: VectorStore;
  /** Sin embedder, la vía vectorial no se usa (no cuenta como degradada). */
  readonly embedder?: Embedder;
  /** Sin reranker (o con `NoopReranker`), el orden es el de la fusión. */
  readonly reranker?: Reranker;
  readonly expander?: QueryExpander;
  /** Extractor de IDs del proyecto (`ids.patterns`): el mismo que se usó al indexar. */
  readonly ids: IdExtractor;
  /**
   * Enmascarador de PII para la CONSULTA (entrada no confiable, etapa 7). Se aplica antes de
   * extraer IDs y antes de cualquier proveedor (embedder, expansión, reranker) o log. Los IDs del
   * proyecto están protegidos, así que siguen funcionando. Sin él, la consulta se usa tal cual.
   */
  readonly masker?: PiiMasker;
  readonly logger?: RetrievalLogger;
}

export interface RetrievalSettings {
  readonly topK: number;
  /** Candidatos por vía antes de fusionar. */
  readonly candidates: number;
  readonly rrfK: number;
  /** Candidatos fusionados que se envían al reranker. */
  readonly rerankCandidates: number;
  readonly budget: Readonly<Budget>;
  readonly maxContextTokens: number;
  readonly maxChunksPerDocument: number;
}

export interface RetrieveRequest {
  readonly projectId: string;
  readonly query: string;
  readonly settings: RetrievalSettings;
  /** Filtros opcionales. */
  readonly sourceTypes?: readonly SourceType[];
  readonly tags?: readonly string[];
  readonly module?: string;
  /** Incluir documentos con `status: deprecated` (por defecto se excluyen). */
  readonly includeDeprecated?: boolean;
  readonly signal?: AbortSignal;
}

export interface RetrievalResult {
  readonly projectId: string;
  /** La consulta ENMASCARADA (nunca la original si hay `masker`). */
  readonly query: string;
  /** Cuántos datos personales se enmascararon en la consulta, por tipo (sin valores). */
  readonly queryPii: Readonly<Partial<Record<PiiKind, number>>>;
  readonly results: RetrievedChunk[];
  /** Vías o pasos que fallaron (la búsqueda siguió con el resto). */
  readonly degraded: Degradation[];
  /** IDs canónicos extraídos de la consulta. */
  readonly ids: string[];
  /** Términos de la vía léxica (consulta + expansión). */
  readonly lexicalTerms: string[];
  readonly expansions: string[];
  /** Detalle para `--explain` y para la evaluación. */
  readonly explain: {
    readonly filters: QueryFilters;
    readonly candidates: Readonly<Record<SearchVia, readonly RetrievedChunk[]>>;
    readonly fused: readonly RetrievedChunk[];
    readonly reranked?: readonly RetrievedChunk[];
    readonly postprocess: PostprocessReport;
  };
}

/** Ajustes de recuperación de un proyecto (`retrieval` en project.yaml). */
export function settingsFromConfig(config: ProjectConfig): RetrievalSettings {
  const r = config.retrieval;
  return {
    topK: r.topK,
    candidates: r.candidates,
    rrfK: r.rrfK,
    rerankCandidates: r.rerank.candidates,
    budget: r.budget,
    maxContextTokens: r.maxContextTokens,
    maxChunksPerDocument: r.maxChunksPerDocument,
  };
}

/** Filtros de la consulta: proyecto (lo aplica el store), deprecated fuera salvo que se pida, y opcionales. */
export function buildFilters(request: RetrieveRequest): QueryFilters {
  return {
    ...(request.sourceTypes && request.sourceTypes.length > 0
      ? { sourceTypes: [...request.sourceTypes] }
      : {}),
    ...(request.module !== undefined ? { metadata: { module: request.module } } : {}),
    ...(request.tags && request.tags.length > 0
      ? { metadataAny: { tags: [...request.tags] } }
      : {}),
    ...(request.includeDeprecated ? {} : { excludeMetadata: { status: ['deprecated'] } }),
  };
}

/** Enmascara la consulta con el enmascarador del proyecto (si lo hay). */
export async function maskQuery(
  masker: PiiMasker | undefined,
  query: string,
): Promise<{ query: string; queryPii: Partial<Record<PiiKind, number>> }> {
  if (!masker) return { query, queryPii: {} };
  const { texts, findings } = await masker.mask({ texts: [query] });
  return { query: texts[0] ?? '', queryPii: { ...findings } };
}

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Recuperación híbrida (etapa 6):
 *
 * 1. Filtros obligatorios (proyecto; `deprecated` fuera salvo que se pida) y opcionales.
 * 2. Expansión de la consulta con el LLM (opcional, cacheada; solo amplía la vía léxica).
 * 3. Tres vías EN PARALELO, `candidates` cada una: léxica (términos en OR, `ts_rank_cd`),
 *    vectorial (coseno) y por ID (coincidencia exacta de IDs canónicos).
 * 4. Fusión RRF; los fragmentos del documento cuyo ID se pidió van primero.
 * 5. Reranking opcional de los `rerankCandidates` primeros (y de nuevo la prioridad por ID).
 * 6. Deduplicación por documento, presupuesto por tipo con relleno, límite de tokens y `topK`.
 *
 * Degradación: si falla una vía (el embedder no responde, por ejemplo), la expansión o el reranker,
 * se devuelve lo que dieron las demás, se indica en `degraded` y se registra un aviso. Solo si
 * fallan TODAS las vías que se intentaron se lanza `RetrievalFailedError`.
 */
export async function retrieve(
  deps: RetrieverDeps,
  request: RetrieveRequest,
): Promise<RetrievalResult> {
  const { store, embedder, reranker, expander, logger } = deps;
  const { projectId, settings } = request;
  // Primero el enmascarado: a partir de aquí solo existe la consulta enmascarada.
  const { query, queryPii } = await maskQuery(deps.masker, request.query);
  const signal = request.signal ? { signal: request.signal } : {};
  const filters = buildFilters(request);
  const degraded: Degradation[] = [];
  const degrade = (via: DegradableStep, error: unknown) => {
    const d = { via, reason: reasonOf(error) };
    degraded.push(d);
    logger?.warn({ projectId, ...d }, 'recuperación degradada: se continúa sin este paso');
  };

  let expansions: string[] = [];
  if (expander) {
    try {
      expansions = await expander.expand(query, signal);
    } catch (error) {
      degrade('expansion', error);
    }
  }
  const ids = deps.ids.extract(query).slice(0, MAX_QUERY_IDS);
  const terms = lexicalTerms([query, ...expansions].join(' '));
  const options = { topK: settings.candidates, filters, ...signal };

  const attempts: { via: SearchVia; run: () => Promise<RetrievedChunk[]> }[] = [];
  if (terms.length > 0) {
    attempts.push({
      via: 'lexical',
      run: () => store.searchLexical(projectId, terms.join(' '), options),
    });
  }
  if (embedder) {
    attempts.push({
      via: 'vector',
      run: async () => {
        const [vector] = await embedder.embed([query], 'query', signal);
        if (!vector) throw new Error('el embedder no devolvió ningún vector');
        return store.searchVector(projectId, vector, options);
      },
    });
  }
  if (ids.length > 0) {
    attempts.push({ via: 'id', run: () => store.searchIds(projectId, ids, options) });
  }

  const settled = await Promise.allSettled(attempts.map((a) => a.run()));
  const candidates: Record<SearchVia, RetrievedChunk[]> = { id: [], lexical: [], vector: [] };
  settled.forEach((s, i) => {
    const via = attempts[i]?.via;
    if (via === undefined) return;
    if (s.status === 'fulfilled') candidates[via] = s.value;
    else degrade(via, s.reason);
  });
  if (attempts.length > 0 && settled.every((s) => s.status === 'rejected')) {
    throw new RetrievalFailedError(
      degraded.filter((d) => d.via !== 'expansion' && d.via !== 'rerank'),
    );
  }

  const fused = prioritizeOwnIds(
    fuseRrf([candidates.id, candidates.lexical, candidates.vector], settings.rrfK),
    ids,
  );

  let ranked: RetrievedChunk[] = fused;
  let reranked: RetrievedChunk[] | undefined;
  if (reranker && fused.length > 0) {
    const head = fused.slice(0, settings.rerankCandidates);
    try {
      reranked = prioritizeOwnIds(await reranker.rerank(query, head, head.length, signal), ids);
      // Lo que no se envió al reranker sigue detrás, en el orden de la fusión.
      ranked = withRanks([...reranked, ...fused.slice(settings.rerankCandidates)]);
    } catch (error) {
      degrade('rerank', error);
    }
  }

  const { results, report } = postprocess(ranked, {
    topK: settings.topK,
    budget: settings.budget,
    maxChunksPerDocument: settings.maxChunksPerDocument,
    maxContextTokens: settings.maxContextTokens,
  });

  return {
    projectId,
    query,
    queryPii,
    results,
    degraded,
    ids,
    lexicalTerms: terms,
    expansions,
    explain: {
      filters,
      candidates,
      fused,
      ...(reranked ? { reranked } : {}),
      postprocess: report,
    },
  };
}
