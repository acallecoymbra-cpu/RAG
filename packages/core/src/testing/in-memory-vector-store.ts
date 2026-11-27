import type { Chunk, EmbeddedChunk, QueryFilters, RetrievedChunk } from '../domain/types.js';
import { DimensionMismatchError } from '../errors.js';
import type { SearchOptions, StoreStats, VectorStore } from '../ports/index.js';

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

/** Tokens en minúsculas y sin tildes (aproxima `simple` + `unaccent` de Postgres). */
export function lexicalTokens(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

function matchesFilters(chunk: Chunk, filters: QueryFilters | undefined): boolean {
  if (!filters) return true;
  if (filters.sourceTypes && !filters.sourceTypes.includes(chunk.sourceType)) return false;
  for (const [key, expected] of Object.entries(filters.metadata ?? {})) {
    const actual = chunk.metadata[key];
    const ok = Array.isArray(actual) ? actual.includes(String(expected)) : actual === expected;
    if (!ok) return false;
  }
  return true;
}

/**
 * VectorStore en memoria para tests. Búsqueda vectorial exacta por coseno y léxica por número de
 * términos de la consulta presentes. Desempata por `chunk.id` para ser determinista.
 */
export class InMemoryVectorStore implements VectorStore {
  private readonly projects = new Map<string, Map<string, EmbeddedChunk>>();
  private dimensions: number | undefined;

  private project(projectId: string): Map<string, EmbeddedChunk> {
    let p = this.projects.get(projectId);
    if (!p) {
      p = new Map();
      this.projects.set(projectId, p);
    }
    return p;
  }

  async upsert(projectId: string, chunks: readonly EmbeddedChunk[]): Promise<void> {
    for (const item of chunks) {
      this.dimensions ??= item.embedding.length;
      if (item.embedding.length !== this.dimensions) {
        throw new DimensionMismatchError(
          this.dimensions,
          item.embedding.length,
          'InMemoryVectorStore',
        );
      }
      this.project(projectId).set(item.chunk.id, item);
    }
    return Promise.resolve();
  }

  async deleteByDocument(projectId: string, documentId: string): Promise<number> {
    const p = this.project(projectId);
    let deleted = 0;
    for (const [id, item] of p) {
      if (item.chunk.documentId === documentId) {
        p.delete(id);
        deleted++;
      }
    }
    return Promise.resolve(deleted);
  }

  async searchVector(
    projectId: string,
    embedding: readonly number[],
    options: SearchOptions,
  ): Promise<RetrievedChunk[]> {
    if (this.dimensions !== undefined && embedding.length !== this.dimensions) {
      throw new DimensionMismatchError(this.dimensions, embedding.length, 'InMemoryVectorStore');
    }
    return Promise.resolve(
      this.rank(
        projectId,
        options,
        (item) => cosineSimilarity(embedding, item.embedding),
        'vector',
      ),
    );
  }

  async searchLexical(
    projectId: string,
    text: string,
    options: SearchOptions,
  ): Promise<RetrievedChunk[]> {
    const terms = new Set(lexicalTokens(text));
    return Promise.resolve(
      this.rank(
        projectId,
        options,
        (item) => {
          const tokens = new Set(lexicalTokens(`${item.chunk.context ?? ''} ${item.chunk.text}`));
          let hits = 0;
          for (const t of terms) if (tokens.has(t)) hits++;
          return hits;
        },
        'lexical',
      ).filter((r) => r.score > 0),
    );
  }

  async getDocumentHashes(projectId: string): Promise<Map<string, string>> {
    const hashes = new Map<string, string>();
    for (const item of this.project(projectId).values()) {
      const hash = item.chunk.metadata['documentHash'];
      if (typeof hash === 'string') hashes.set(item.chunk.documentId, hash);
    }
    return Promise.resolve(hashes);
  }

  async stats(projectId: string): Promise<StoreStats> {
    const items = [...this.project(projectId).values()];
    return Promise.resolve({
      documents: new Set(items.map((i) => i.chunk.documentId)).size,
      chunks: items.length,
      embeddingModels: [...new Set(items.map((i) => i.embeddingModel))].sort(),
    });
  }

  private rank(
    projectId: string,
    options: SearchOptions,
    score: (item: EmbeddedChunk) => number,
    matchedBy: 'vector' | 'lexical',
  ): RetrievedChunk[] {
    options.signal?.throwIfAborted();
    return [...this.project(projectId).values()]
      .filter((item) => matchesFilters(item.chunk, options.filters))
      .map((item) => ({ chunk: item.chunk, score: score(item) }))
      .sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id))
      .slice(0, options.topK)
      .map((r, i) => ({
        chunk: r.chunk,
        score: r.score,
        rank: i + 1,
        matchedBy: [matchedBy],
        scores: { [matchedBy]: r.score },
      }));
  }
}
