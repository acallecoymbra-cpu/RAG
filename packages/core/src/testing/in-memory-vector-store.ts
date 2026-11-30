import { randomUUID } from 'node:crypto';

import type {
  Chunk,
  EmbeddedChunk,
  QueryFilters,
  RetrievedChunk,
  SourceDocument,
} from '../domain/types.js';
import { parseDocumentId } from '../domain/ids.js';
import { ID_OWN_BONUS } from '../domain/ref-ids.js';
import { lexicalTerms, lexicalTokens } from '../domain/lexical.js';
import { DimensionMismatchError, IndexLockedError, InvalidArgumentError } from '../errors.js';
import type {
  DeletedDocumentMode,
  GetDocumentOptions,
  IndexedDocumentState,
  StoredDocument,
  IndexMeta,
  ReplaceDocumentOptions,
  IndexRunRecord,
  SearchOptions,
  StoreStats,
  VectorStore,
} from '../ports/index.js';

/** Similitud coseno entre dos vectores de igual dimensión. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

export { lexicalTokens };

function matchesFilters(chunk: Chunk, filters: QueryFilters | undefined): boolean {
  if (!filters) return true;
  if (filters.sourceTypes && !filters.sourceTypes.includes(chunk.sourceType)) return false;
  for (const [key, expected] of Object.entries(filters.metadata ?? {})) {
    const actual = chunk.metadata[key];
    const ok = Array.isArray(actual) ? actual.includes(String(expected)) : actual === expected;
    if (!ok) return false;
  }
  for (const [key, anyOf] of Object.entries(filters.metadataAny ?? {})) {
    const actual = chunk.metadata[key];
    const values = Array.isArray(actual) ? actual : typeof actual === 'string' ? [actual] : [];
    if (!anyOf.some((v) => values.includes(v))) return false;
  }
  for (const [key, excluded] of Object.entries(filters.excludeMetadata ?? {})) {
    const actual = chunk.metadata[key];
    if (actual === undefined) continue;
    const values: unknown[] = Array.isArray(actual) ? actual : [actual];
    if (excluded.some((e) => values.includes(Array.isArray(actual) ? String(e) : e))) return false;
  }
  return true;
}

interface ProjectState {
  readonly chunks: Map<string, EmbeddedChunk>;
  readonly documents: Map<
    string,
    { document: SourceDocument; status: 'active' | 'deleted'; pipelineVersion: string }
  >;
  meta?: IndexMeta;
}

/**
 * VectorStore en memoria para tests. Búsqueda vectorial exacta por coseno y léxica por número de
 * términos de la consulta presentes. Desempata por `chunk.id` para ser determinista. Implementa
 * también documentos, metadatos del índice, ejecuciones y bloqueo, con la misma semántica que el
 * adaptador de Postgres (transacción por documento, sin mezclar modelos).
 */
export class InMemoryVectorStore implements VectorStore {
  private readonly projects = new Map<string, ProjectState>();
  private readonly runs = new Map<string, IndexRunRecord>();
  private readonly locks = new Set<string>();
  private dimensions: number | undefined;

  private project(projectId: string): ProjectState {
    let p = this.projects.get(projectId);
    if (!p) {
      p = { chunks: new Map(), documents: new Map() };
      this.projects.set(projectId, p);
    }
    return p;
  }

  private checkDimensions(items: readonly EmbeddedChunk[]): void {
    for (const item of items) {
      this.dimensions ??= item.embedding.length;
      if (item.embedding.length !== this.dimensions) {
        throw new DimensionMismatchError(
          this.dimensions,
          item.embedding.length,
          'InMemoryVectorStore',
        );
      }
    }
  }

  async upsert(projectId: string, chunks: readonly EmbeddedChunk[]): Promise<void> {
    this.checkDimensions(chunks);
    for (const item of chunks) this.project(projectId).chunks.set(item.chunk.id, item);
  }

  async deleteByDocument(projectId: string, documentId: string): Promise<number> {
    const p = this.project(projectId);
    let deleted = 0;
    for (const [id, item] of p.chunks) {
      if (item.chunk.documentId === documentId) {
        p.chunks.delete(id);
        deleted++;
      }
    }
    return deleted;
  }

  async replaceDocument(
    projectId: string,
    document: SourceDocument,
    chunks: readonly EmbeddedChunk[],
    options?: ReplaceDocumentOptions,
  ): Promise<void> {
    // Validar todo ANTES de modificar: equivale a la transacción del adaptador real.
    const meta = this.project(projectId).meta;
    if (!meta) {
      throw new InvalidArgumentError(
        `replaceDocument: el proyecto '${projectId}' no tiene índice inicializado (initIndex)`,
      );
    }
    for (const c of chunks) {
      if (c.embedding.length !== meta.dimensions) {
        throw new DimensionMismatchError(meta.dimensions, c.embedding.length, 'replaceDocument');
      }
    }
    this.checkDimensions(chunks);
    await this.deleteByDocument(projectId, document.id);
    const p = this.project(projectId);
    for (const item of chunks) p.chunks.set(item.chunk.id, item);
    p.documents.set(document.id, {
      document,
      status: 'active',
      pipelineVersion: options?.pipelineVersion ?? '',
    });
  }

  async removeDocument(
    projectId: string,
    documentId: string,
    mode: DeletedDocumentMode,
  ): Promise<void> {
    await this.deleteByDocument(projectId, documentId);
    const p = this.project(projectId);
    const entry = p.documents.get(documentId);
    if (!entry) return;
    if (mode === 'delete') p.documents.delete(documentId);
    else p.documents.set(documentId, { ...entry, status: 'deleted' });
  }

  async getIndexMeta(projectId: string): Promise<IndexMeta | undefined> {
    return this.project(projectId).meta;
  }

  async initIndex(projectId: string, meta: IndexMeta): Promise<void> {
    this.project(projectId).meta = meta;
  }

  async resetIndex(projectId: string, meta: IndexMeta): Promise<void> {
    this.projects.set(projectId, { chunks: new Map(), documents: new Map(), meta });
    this.dimensions = undefined;
  }

  async startRun(
    projectId: string,
    info: { embeddingModel: string; reindex: boolean },
  ): Promise<string> {
    const id = randomUUID();
    this.runs.set(id, {
      id,
      projectId,
      startedAt: new Date(),
      status: 'running',
      embeddingModel: info.embeddingModel,
      reindex: info.reindex,
      counters: { added: 0, updated: 0, deleted: 0, unchanged: 0, failed: 0 },
      errors: [],
    });
    return id;
  }

  async finishRun(
    runId: string,
    result: Pick<IndexRunRecord, 'status' | 'counters' | 'errors'>,
  ): Promise<void> {
    const run = this.runs.get(runId);
    if (run) this.runs.set(runId, { ...run, ...result, finishedAt: new Date() });
  }

  async lastRun(projectId: string): Promise<IndexRunRecord | undefined> {
    return [...this.runs.values()].filter((r) => r.projectId === projectId).at(-1);
  }

  /** Todas las ejecuciones (para aserciones). */
  allRuns(): IndexRunRecord[] {
    return [...this.runs.values()];
  }

  async withProjectLock<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    if (this.locks.has(projectId)) throw new IndexLockedError(projectId);
    this.locks.add(projectId);
    try {
      return await task();
    } finally {
      this.locks.delete(projectId);
    }
  }

  async searchVector(
    projectId: string,
    embedding: readonly number[],
    options: SearchOptions,
  ): Promise<RetrievedChunk[]> {
    if (this.dimensions !== undefined && embedding.length !== this.dimensions) {
      throw new DimensionMismatchError(this.dimensions, embedding.length, 'InMemoryVectorStore');
    }
    return this.rank(
      projectId,
      options,
      (item) => cosineSimilarity(embedding, item.embedding),
      'vector',
    );
  }

  async searchLexical(
    projectId: string,
    text: string,
    options: SearchOptions,
  ): Promise<RetrievedChunk[]> {
    const terms = new Set(lexicalTerms(text));
    return this.rank(
      projectId,
      options,
      (item) => {
        const tokens = new Set(lexicalTokens(`${item.chunk.context ?? ''} ${item.chunk.text}`));
        let hits = 0;
        for (const t of terms) if (tokens.has(t)) hits++;
        return hits;
      },
      'lexical',
    ).filter((r) => r.score > 0);
  }

  async searchIds(
    projectId: string,
    ids: readonly string[],
    options: SearchOptions,
  ): Promise<RetrievedChunk[]> {
    const wanted = new Set(ids);
    if (wanted.size === 0) return [];
    return this.rank(
      projectId,
      options,
      (item) => {
        const own = wanted.has(parseDocumentId(item.chunk.documentId).externalId)
          ? ID_OWN_BONUS
          : 0;
        const mentions = (item.chunk.refIds ?? []).filter((id) => wanted.has(id)).length;
        return mentions === 0 && own === 0 ? 0 : own + mentions;
      },
      'id',
    ).filter((r) => r.score > 0);
  }

  async getDocumentStates(projectId: string): Promise<Map<string, IndexedDocumentState>> {
    const states = new Map<string, IndexedDocumentState>();
    for (const [id, entry] of this.project(projectId).documents) {
      if (entry.status === 'active') {
        states.set(id, {
          contentHash: entry.document.contentHash,
          pipelineVersion: entry.pipelineVersion,
        });
      }
    }
    return states;
  }

  async getDocumentHashes(projectId: string): Promise<Map<string, string>> {
    const p = this.project(projectId);
    const hashes = new Map<string, string>();
    for (const [id, entry] of p.documents) {
      if (entry.status === 'active') hashes.set(id, entry.document.contentHash);
    }
    // Chunks insertados con upsert sin su documento: se usa el hash guardado en sus metadatos.
    for (const item of p.chunks.values()) {
      const hash = item.chunk.metadata['documentHash'];
      if (typeof hash === 'string' && !p.documents.has(item.chunk.documentId)) {
        hashes.set(item.chunk.documentId, hash);
      }
    }
    return hashes;
  }

  async getDocument(
    projectId: string,
    externalId: string,
    options: GetDocumentOptions = {},
  ): Promise<StoredDocument[]> {
    const p = this.project(projectId);
    const out: StoredDocument[] = [];
    for (const { document, status } of p.documents.values()) {
      if (status !== 'active' || document.externalId !== externalId) continue;
      if (options.sourceType !== undefined && document.sourceType !== options.sourceType) continue;
      const chunks = [...p.chunks.values()]
        .map((c) => c.chunk)
        .filter((c) => c.documentId === document.id)
        .sort((a, b) => a.index - b.index);
      out.push({
        id: document.id,
        projectId,
        sourceType: document.sourceType,
        externalId: document.externalId,
        title: document.title,
        ...(document.uri !== undefined ? { uri: document.uri } : {}),
        metadata: document.metadata,
        contentHash: document.contentHash,
        chunks,
      });
    }
    return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async stats(projectId: string): Promise<StoreStats> {
    const p = this.project(projectId);
    const items = [...p.chunks.values()];
    const byType: Record<string, { documents: number; chunks: number }> = {};
    const docIds = new Set(items.map((i) => i.chunk.documentId));
    for (const entry of p.documents.values()) {
      if (entry.status !== 'active') continue;
      docIds.add(entry.document.id);
      const t = (byType[entry.document.sourceType] ??= { documents: 0, chunks: 0 });
      t.documents++;
    }
    for (const item of items) {
      const t = (byType[item.chunk.sourceType] ??= { documents: 0, chunks: 0 });
      t.chunks++;
    }
    return {
      documents: docIds.size,
      chunks: items.length,
      embeddingModels: [...new Set(items.map((i) => i.embeddingModel))].sort(),
      byType,
    };
  }

  private rank(
    projectId: string,
    options: SearchOptions,
    score: (item: EmbeddedChunk) => number,
    matchedBy: 'vector' | 'lexical' | 'id',
  ): RetrievedChunk[] {
    options.signal?.throwIfAborted();
    return [...this.project(projectId).chunks.values()]
      .filter((item) => matchesFilters(item.chunk, options.filters))
      .map((item) => ({ chunk: item.chunk, score: score(item) }))
      .sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id))
      .slice(0, options.topK)
      .map((r, i) => {
        const doc = this.project(projectId).documents.get(r.chunk.documentId)?.document;
        return {
          chunk: r.chunk,
          score: r.score,
          rank: i + 1,
          matchedBy: [matchedBy],
          scores: { [matchedBy]: r.score },
          ...(doc
            ? {
                document: {
                  externalId: doc.externalId,
                  title: doc.title,
                  ...(doc.uri !== undefined ? { uri: doc.uri } : {}),
                },
              }
            : {}),
        };
      });
  }
}
