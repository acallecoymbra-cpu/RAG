import {
  ExternalServiceError,
  IndexModelMismatchError,
  MassDeleteBlockedError,
  REF_IDS_VERSION,
  chunkRefIds,
  createIdExtractor,
  parseDocumentId,
  sha256Hex,
  textForIndexing,
  type CallOptions,
  type Chunk,
  type Chunker,
  type Contextualizer,
  type Embedder,
  type IndexRunCounters,
  type IndexRunRecord,
  type LoadedProject,
  type ProjectConfig,
  type SourceDocument,
  type SourceType,
  type VectorStore,
} from '@qakb/core';

import { ingestProject, type IngestOptions, type IngestSummary } from './ingest.js';

export interface IndexProjectOptions extends CallOptions {
  readonly store: VectorStore;
  readonly embedder: Embedder;
  readonly chunker: Chunker;
  /** Se usa solo para los tipos con `chunking.<tipo>.contextualize: true`. */
  readonly contextualizer?: Contextualizer;
  /** Reconstruye el índice desde cero (obligatorio si cambia el modelo de embeddings). */
  readonly reindex?: boolean;
  /** Solo procesa documentos actualizados desde esta fecha; en este modo NO se borra nada. */
  readonly since?: Date;
  /** Permite borrar más de `store.maxDeleteRatio` de los documentos de una fuente. */
  readonly allowMassDelete?: boolean;
  /** Documentos por lote de embeddings. Por defecto, 16. */
  readonly batchDocuments?: number;
  /** Opciones de la ingesta (conectores y enmascarador alternativos, para tests). */
  readonly ingest?: IngestOptions;
}

export interface IndexReport {
  readonly runId: string;
  readonly counters: IndexRunCounters;
  readonly errors: IndexRunRecord['errors'];
  readonly ingest: IngestSummary;
  /** Motivo por el que no se borraron documentos ausentes (si aplica). */
  readonly deletionsSkipped?: string;
}

/**
 * Versión del pipeline de un tipo de fuente: código del chunking (y de la contextualización, si el
 * tipo la usa), de la extracción de IDs y hash de la configuración del proyecto que afecta a sus
 * chunks (`ids.patterns` con sus formas canónicas y `chunking.<tipo>`). Se guarda por documento: si
 * cambia, la ingesta incremental reprocesa el documento aunque su contenido no haya cambiado
 * (corrección b de la etapa 6). Cambiar un patrón de ID reprocesa todo; cambiar el chunking de un
 * tipo, solo ese tipo.
 */
export function pipelineVersion(
  config: ProjectConfig,
  sourceType: SourceType,
  chunker: Chunker,
  contextualizer?: Contextualizer,
): string {
  const chunking = config.chunking[sourceType];
  const contextualized = chunking?.contextualize === true && contextualizer !== undefined;
  const fingerprint = JSON.stringify({
    chunker: chunker.version ?? 'sin-version',
    refIds: REF_IDS_VERSION,
    ids: config.ids.patterns,
    chunking: chunking ?? null,
    contextualizer: contextualized ? (contextualizer.version ?? 'sin-version') : null,
  });
  return `pipe-v1:${sha256Hex(fingerprint).slice(0, 16)}`;
}

/** Textos de los metadatos de un documento (escalares de texto y listas), para extraer IDs. */
function metadataTexts(doc: SourceDocument): string[] {
  return Object.values(doc.metadata).flatMap((v) =>
    typeof v === 'string' ? [v] : Array.isArray(v) ? v : [],
  );
}

/** Fecha de última modificación de un documento en la fuente, si se conoce. */
function updatedAt(doc: SourceDocument): number | undefined {
  const candidates = [doc.updatedAt, doc.metadata['updated'], doc.metadata['updatedAt']];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const t = Date.parse(c);
      if (!Number.isNaN(t)) return t;
    }
  }
  return undefined;
}

/**
 * Indexación incremental, idempotente y reanudable (ADR 0007).
 *
 * 1. Bloqueo exclusivo del proyecto (otra indexación simultánea falla con `INDEX_LOCKED`).
 * 2. Sin mezclar modelos: si el índice usa otro modelo o dimensión, `INDEX_MODEL_MISMATCH` salvo
 *    con `reindex`, que borra el índice del proyecto y lo reconstruye.
 * 3. Ingesta (etapa 3) y comparación de hashes con el almacén: los documentos sin cambios se
 *    omiten; los nuevos o modificados se trocean, se contextualizan (si procede), se embeben por
 *    lotes y se guardan con UNA transacción por documento.
 * 4. Los documentos que ya no están en la fuente se borran (o se marcan, según
 *    `store.deletedDocuments`). No se borra nada con `since` ni si la ingesta tuvo errores: un
 *    documento ilegible no debe desaparecer del índice.
 * 5. Cada ejecución queda en `index_runs`. Si se interrumpe, lo ya confirmado se queda y la
 *    siguiente ejecución completa lo pendiente sin duplicar (los hashes deciden).
 *
 * Un fallo reintentable del embedder (ya reintentado por el adaptador) marca como fallidos los
 * documentos de ese lote y la ejecución continúa; cualquier otro error detiene la ejecución.
 */
export async function indexProject(
  project: LoadedProject,
  options: IndexProjectOptions,
): Promise<IndexReport> {
  const { config } = project;
  const { store, embedder } = options;
  const projectId = config.id;
  const meta = { embeddingModel: embedder.modelId, dimensions: embedder.dimensions };
  const reindex = options.reindex ?? false;
  const ids = createIdExtractor(config.ids.patterns);

  return store.withProjectLock(projectId, async () => {
    const current = await store.getIndexMeta(projectId);
    if (reindex) {
      await store.resetIndex(projectId, meta);
    } else if (!current) {
      await store.initIndex(projectId, meta);
    } else if (
      current.embeddingModel !== meta.embeddingModel ||
      current.dimensions !== meta.dimensions
    ) {
      throw new IndexModelMismatchError(projectId, current, meta);
    }

    const runId = await store.startRun(projectId, { embeddingModel: meta.embeddingModel, reindex });
    const counters = { added: 0, updated: 0, deleted: 0, unchanged: 0, failed: 0 };
    const errors: { location: string; reason: string }[] = [];
    let status: IndexRunRecord['status'] = 'failed';
    let deletionsSkipped: string | undefined;
    let ingestSummary: IngestSummary | undefined;

    try {
      const ingest = await ingestProject(project, {
        ...options.ingest,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      ingestSummary = ingest.summary;
      for (const f of ingest.failures) {
        errors.push({ location: `${f.sourceId}: ${f.location}`, reason: f.reason });
        counters.failed++;
      }

      const since = options.since?.getTime();
      const candidates =
        since === undefined
          ? ingest.documents
          : ingest.documents.filter((d) => {
              const t = updatedAt(d);
              return t === undefined || t >= since;
            });
      const versions = new Map<SourceType, string>();
      const versionFor = (type: SourceType): string => {
        let v = versions.get(type);
        if (v === undefined) {
          v = pipelineVersion(config, type, options.chunker, options.contextualizer);
          versions.set(type, v);
        }
        return v;
      };
      const existing = await store.getDocumentStates(projectId);
      const pending = candidates.filter((d) => {
        const state = existing.get(d.id);
        if (
          state?.contentHash === d.contentHash &&
          state.pipelineVersion === versionFor(d.sourceType)
        ) {
          counters.unchanged++;
          return false;
        }
        return true;
      });
      if (since !== undefined) counters.unchanged += ingest.documents.length - candidates.length;

      // Borrados previstos, calculados ANTES de escribir nada: el freno contra borrados masivos
      // aborta la ejecución completa sin tocar el índice.
      let toDelete: string[] = [];
      if (since !== undefined) {
        deletionsSkipped = 'modo --since: no se ve la fuente completa';
      } else if (ingest.failures.length > 0) {
        deletionsSkipped = 'la ingesta tuvo errores: no se borra ningún documento por precaución';
      } else {
        const present = new Set(ingest.documents.map((d) => d.id));
        toDelete = [...existing.keys()].filter((id) => !present.has(id));
        const perType = new Map<string, { indexed: number; toDelete: number }>();
        for (const id of existing.keys()) {
          const type = parseDocumentId(id).sourceType;
          const entry = perType.get(type) ?? { indexed: 0, toDelete: 0 };
          entry.indexed++;
          if (!present.has(id)) entry.toDelete++;
          perType.set(type, entry);
        }
        const maxRatio = config.store.maxDeleteRatio;
        const violations = [...perType.entries()]
          .filter(([, v]) => v.toDelete > 0 && v.toDelete / v.indexed > maxRatio)
          .map(([sourceType, v]) => ({ sourceType, ...v }))
          .sort((a, b) => a.sourceType.localeCompare(b.sourceType));
        if (violations.length > 0 && !options.allowMassDelete) {
          throw new MassDeleteBlockedError(projectId, maxRatio, violations);
        }
      }

      const size = options.batchDocuments ?? 16;
      for (let i = 0; i < pending.length; i += size) {
        options.signal?.throwIfAborted();
        const group = pending.slice(i, i + size);
        const prepared: { doc: SourceDocument; chunks: readonly Chunk[] }[] = [];
        for (const doc of group) {
          let chunks = options.chunker.chunk(doc);
          if (config.chunking[doc.sourceType]?.contextualize && options.contextualizer) {
            chunks = await options.contextualizer.contextualize(doc, chunks, options);
          }
          const docTexts = metadataTexts(doc);
          chunks = chunks.map((c) => ({
            ...c,
            refIds: chunkRefIds(ids, doc.externalId, [c.context ?? '', c.text, ...docTexts]),
          }));
          prepared.push({ doc, chunks });
        }

        const texts = prepared.flatMap((p) => p.chunks.map(textForIndexing));
        let vectors: number[][];
        try {
          vectors = await embedder.embed(texts, 'document', options);
        } catch (error) {
          if (error instanceof ExternalServiceError && error.retryable) {
            for (const p of prepared) {
              counters.failed++;
              errors.push({ location: p.doc.id, reason: error.message });
            }
            continue;
          }
          throw error;
        }

        let offset = 0;
        for (const { doc, chunks } of prepared) {
          const embedded = chunks.map((chunk, j) => ({
            chunk,
            embedding: vectors[offset + j] ?? [],
            embeddingModel: embedder.modelId,
          }));
          offset += chunks.length;
          await store.replaceDocument(projectId, doc, embedded, {
            ...options,
            pipelineVersion: versionFor(doc.sourceType),
          });
          if (existing.has(doc.id)) counters.updated++;
          else counters.added++;
        }
      }

      for (const id of toDelete) {
        await store.removeDocument(projectId, id, config.store.deletedDocuments, options);
        counters.deleted++;
      }
      status = 'succeeded';
    } catch (error) {
      errors.push({
        location: '(ejecución)',
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      await store.finishRun(runId, { status, counters, errors });
    }

    return {
      runId,
      counters,
      errors,
      ingest: ingestSummary,
      ...(deletionsSkipped ? { deletionsSkipped } : {}),
    };
  });
}
