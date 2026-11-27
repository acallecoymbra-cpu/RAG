import { randomUUID } from 'node:crypto';

import {
  DimensionMismatchError,
  IndexLockedError,
  InvalidArgumentError,
  MAX_INDEXABLE_DIMENSIONS,
  type Chunk,
  type DeletedDocumentMode,
  type EmbeddedChunk,
  type IndexMeta,
  type IndexRunRecord,
  type Metadata,
  type QueryFilters,
  type RetrievedChunk,
  type SearchOptions,
  type SourceDocument,
  type SourceType,
  type StoreStats,
  type VectorStore,
} from '@qakb/core';
import pg from 'pg';

/** Literal de pgvector (`[0.1,0.2,…]`) a partir de un vector. */
export function toVectorLiteral(values: readonly number[]): string {
  for (const v of values) {
    if (!Number.isFinite(v))
      throw new InvalidArgumentError('El vector contiene valores no finitos');
  }
  return `[${values.join(',')}]`;
}

/** Dimensión validada como entero seguro para interpolar en SQL (índices parciales por dimensión). */
function safeDims(dims: number): number {
  if (!Number.isInteger(dims) || dims < 1 || dims > MAX_INDEXABLE_DIMENSIONS) {
    throw new InvalidArgumentError(`Dimensión no indexable: ${dims}`);
  }
  return dims;
}

/** Nombre del índice HNSW parcial de una dimensión. */
export const hnswIndexName = (dims: number) => `chunks_embedding_hnsw_${safeDims(dims)}`;

interface ChunkRow {
  project_id: string;
  id: string;
  document_id: string;
  idx: number;
  source_type: SourceType;
  text: string;
  context: string | null;
  content_hash: string;
  token_count: number | null;
  metadata: Metadata;
  score: number;
}

function rowToChunk(row: ChunkRow): Chunk {
  return {
    id: row.id,
    documentId: row.document_id,
    projectId: row.project_id,
    sourceType: row.source_type,
    index: row.idx,
    text: row.text,
    ...(row.context !== null ? { context: row.context } : {}),
    contentHash: row.content_hash,
    ...(row.token_count !== null ? { tokenCount: row.token_count } : {}),
    metadata: row.metadata,
  };
}

/** Condiciones SQL de los filtros, con parámetros a partir de `start`. */
function filterSql(
  filters: QueryFilters | undefined,
  start: number,
): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (filters?.sourceTypes) {
    params.push(filters.sourceTypes);
    parts.push(`c.source_type = ANY($${start + params.length - 1}::text[])`);
  }
  for (const [key, value] of Object.entries(filters?.metadata ?? {})) {
    // jsonb @>: igualdad para escalares y "contiene" para listas (["a","b"] @> "a").
    params.push(key, JSON.stringify(value));
    const k = start + params.length - 2;
    parts.push(`(c.metadata -> $${k}) @> $${k + 1}::jsonb`);
  }
  return { sql: parts.map((p) => ` AND ${p}`).join(''), params };
}

/**
 * Adaptador `VectorStore` sobre PostgreSQL + pgvector (ADR 0007).
 *
 * - Una transacción por documento (`replaceDocument`): documento, borrado de chunks viejos e
 *   inserción de los nuevos, o nada.
 * - Vectores en una columna `vector` sin dimensión fija; un índice HNSW parcial de expresión por
 *   dimensión (`(embedding::vector(D)) vector_cosine_ops WHERE dims = D`). Las consultas repiten
 *   el mismo cast y predicado para que el planificador use el índice.
 * - Búsqueda léxica con la columna generada `tsv` (`simple` + `unaccent`).
 * - Bloqueo de indexación por proyecto con `pg_try_advisory_lock` (sin espera).
 */
export class PgVectorStore implements VectorStore {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  /** Crea un store con su propio pool a partir de una URL de conexión. */
  static fromUrl(connectionString: string): PgVectorStore {
    return new PgVectorStore(new pg.Pool({ connectionString, max: 5 }));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  /** Conexión, extensiones y tablas (para `qakb doctor`). */
  health(): Promise<DatabaseHealth> {
    return checkDatabase(this.pool);
  }

  private async tx<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async insertChunks(
    client: pg.PoolClient,
    projectId: string,
    chunks: readonly EmbeddedChunk[],
  ): Promise<void> {
    for (const { chunk, embedding, embeddingModel } of chunks) {
      await client.query(
        `INSERT INTO chunks (project_id, id, document_id, idx, source_type, text, context, content_hash,
                             token_count, metadata, embedding, dims, embedding_model)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::vector, $12, $13)
         ON CONFLICT (project_id, id) DO UPDATE SET
           document_id = EXCLUDED.document_id, idx = EXCLUDED.idx, source_type = EXCLUDED.source_type,
           text = EXCLUDED.text, context = EXCLUDED.context, content_hash = EXCLUDED.content_hash,
           token_count = EXCLUDED.token_count, metadata = EXCLUDED.metadata,
           embedding = EXCLUDED.embedding, dims = EXCLUDED.dims, embedding_model = EXCLUDED.embedding_model`,
        [
          projectId,
          chunk.id,
          chunk.documentId,
          chunk.index,
          chunk.sourceType,
          chunk.text,
          chunk.context ?? null,
          chunk.contentHash,
          chunk.tokenCount ?? null,
          JSON.stringify(chunk.metadata),
          toVectorLiteral(embedding),
          embedding.length,
          embeddingModel,
        ],
      );
    }
  }

  async upsert(projectId: string, chunks: readonly EmbeddedChunk[]): Promise<void> {
    await this.tx((client) => this.insertChunks(client, projectId, chunks));
  }

  async deleteByDocument(projectId: string, documentId: string): Promise<number> {
    const res = await this.pool.query(
      'DELETE FROM chunks WHERE project_id = $1 AND document_id = $2',
      [projectId, documentId],
    );
    return res.rowCount ?? 0;
  }

  async replaceDocument(
    projectId: string,
    document: SourceDocument,
    chunks: readonly EmbeddedChunk[],
  ): Promise<void> {
    const meta = await this.getIndexMeta(projectId);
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
    await this.tx(async (client) => {
      await client.query(
        `INSERT INTO documents (project_id, id, source_type, external_id, classification, title,
                                content_hash, metadata, uri, status, indexed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', now())
         ON CONFLICT (project_id, id) DO UPDATE SET
           source_type = EXCLUDED.source_type, external_id = EXCLUDED.external_id,
           classification = EXCLUDED.classification, title = EXCLUDED.title,
           content_hash = EXCLUDED.content_hash, metadata = EXCLUDED.metadata, uri = EXCLUDED.uri,
           status = 'active', indexed_at = now()`,
        [
          projectId,
          document.id,
          document.sourceType,
          document.externalId,
          document.classification,
          document.title,
          document.contentHash,
          JSON.stringify(document.metadata),
          document.uri ?? null,
        ],
      );
      await client.query('DELETE FROM chunks WHERE project_id = $1 AND document_id = $2', [
        projectId,
        document.id,
      ]);
      await this.insertChunks(client, projectId, chunks);
    });
  }

  async removeDocument(
    projectId: string,
    documentId: string,
    mode: DeletedDocumentMode,
  ): Promise<void> {
    await this.tx(async (client) => {
      if (mode === 'delete') {
        await client.query('DELETE FROM documents WHERE project_id = $1 AND id = $2', [
          projectId,
          documentId,
        ]);
      } else {
        await client.query('DELETE FROM chunks WHERE project_id = $1 AND document_id = $2', [
          projectId,
          documentId,
        ]);
        await client.query(
          `UPDATE documents SET status = 'deleted', indexed_at = now() WHERE project_id = $1 AND id = $2`,
          [projectId, documentId],
        );
      }
    });
  }

  async getDocumentHashes(projectId: string): Promise<Map<string, string>> {
    const res = await this.pool.query<{ id: string; content_hash: string }>(
      `SELECT id, content_hash FROM documents WHERE project_id = $1 AND status = 'active'`,
      [projectId],
    );
    return new Map(res.rows.map((r) => [r.id, r.content_hash]));
  }

  async getIndexMeta(projectId: string): Promise<IndexMeta | undefined> {
    const res = await this.pool.query<{ embedding_model: string; dimensions: number }>(
      'SELECT embedding_model, dimensions FROM project_index_meta WHERE project_id = $1',
      [projectId],
    );
    const row = res.rows[0];
    return row ? { embeddingModel: row.embedding_model, dimensions: row.dimensions } : undefined;
  }

  /** Crea (si no existe) el índice HNSW parcial de una dimensión. */
  private async ensureHnswIndex(client: pg.PoolClient, dims: number): Promise<void> {
    const d = safeDims(dims);
    await client.query(
      `CREATE INDEX IF NOT EXISTS ${hnswIndexName(d)} ON chunks
         USING hnsw ((embedding::vector(${d})) vector_cosine_ops) WHERE dims = ${d}`,
    );
  }

  async initIndex(projectId: string, meta: IndexMeta): Promise<void> {
    await this.tx(async (client) => {
      await client.query(
        `INSERT INTO project_index_meta (project_id, embedding_model, dimensions)
         VALUES ($1, $2, $3) ON CONFLICT (project_id) DO NOTHING`,
        [projectId, meta.embeddingModel, safeDims(meta.dimensions)],
      );
      await this.ensureHnswIndex(client, meta.dimensions);
    });
  }

  async resetIndex(projectId: string, meta: IndexMeta): Promise<void> {
    await this.tx(async (client) => {
      await client.query('DELETE FROM documents WHERE project_id = $1', [projectId]);
      await client.query(
        `INSERT INTO project_index_meta (project_id, embedding_model, dimensions, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (project_id) DO UPDATE SET embedding_model = EXCLUDED.embedding_model,
           dimensions = EXCLUDED.dimensions, updated_at = now()`,
        [projectId, meta.embeddingModel, safeDims(meta.dimensions)],
      );
      await this.ensureHnswIndex(client, meta.dimensions);
    });
  }

  async startRun(
    projectId: string,
    info: { embeddingModel: string; reindex: boolean },
  ): Promise<string> {
    const id = randomUUID();
    await this.pool.query(
      `INSERT INTO index_runs (id, project_id, status, embedding_model, reindex)
       VALUES ($1, $2, 'running', $3, $4)`,
      [id, projectId, info.embeddingModel, info.reindex],
    );
    return id;
  }

  async finishRun(
    runId: string,
    result: Pick<IndexRunRecord, 'status' | 'counters' | 'errors'>,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE index_runs SET status = $2, counters = $3, errors = $4, finished_at = now() WHERE id = $1`,
      [runId, result.status, JSON.stringify(result.counters), JSON.stringify(result.errors)],
    );
  }

  async lastRun(projectId: string): Promise<IndexRunRecord | undefined> {
    const res = await this.pool.query<{
      id: string;
      project_id: string;
      started_at: Date;
      finished_at: Date | null;
      status: IndexRunRecord['status'];
      embedding_model: string;
      reindex: boolean;
      counters: IndexRunRecord['counters'];
      errors: IndexRunRecord['errors'];
    }>(`SELECT * FROM index_runs WHERE project_id = $1 ORDER BY started_at DESC, id DESC LIMIT 1`, [
      projectId,
    ]);
    const r = res.rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      projectId: r.project_id,
      startedAt: r.started_at,
      ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
      status: r.status,
      embeddingModel: r.embedding_model,
      reindex: r.reindex,
      counters: r.counters,
      errors: r.errors,
    };
  }

  async withProjectLock<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const key = `qakb:index:${projectId}`;
    try {
      const res = await client.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [key],
      );
      if (!res.rows[0]?.locked) throw new IndexLockedError(projectId);
      try {
        return await task();
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
      }
    } finally {
      client.release();
    }
  }

  async searchVector(
    projectId: string,
    embedding: readonly number[],
    options: SearchOptions,
  ): Promise<RetrievedChunk[]> {
    const d = safeDims(embedding.length);
    const filters = filterSql(options.filters, 4);
    return this.tx(async (client) => {
      // Con filtros, el índice aproximado filtra DESPUÉS; el escaneo iterativo (pgvector >= 0.8)
      // sigue buscando hasta reunir topK resultados.
      await client.query('SET LOCAL hnsw.iterative_scan = strict_order');
      const res = await client.query<ChunkRow>(
        `SELECT c.project_id, c.id, c.document_id, c.idx, c.source_type, c.text, c.context,
                c.content_hash, c.token_count, c.metadata,
                1 - ((c.embedding::vector(${d})) <=> $2::vector(${d})) AS score
           FROM chunks c JOIN documents doc ON doc.project_id = c.project_id AND doc.id = c.document_id
          WHERE c.project_id = $1 AND c.dims = ${d} AND doc.status = 'active'${filters.sql}
          ORDER BY (c.embedding::vector(${d})) <=> $2::vector(${d}), c.id
          LIMIT $3`,
        [projectId, toVectorLiteral(embedding), options.topK, ...filters.params],
      );
      return res.rows.map((row, i) => ({
        chunk: rowToChunk(row),
        score: Number(row.score),
        rank: i + 1,
        matchedBy: ['vector' as const],
        scores: { vector: Number(row.score) },
      }));
    });
  }

  async searchLexical(
    projectId: string,
    text: string,
    options: SearchOptions,
  ): Promise<RetrievedChunk[]> {
    const filters = filterSql(options.filters, 4);
    // Términos en OR: plainto_tsquery los une con AND; para recuperar candidatos interesa OR.
    const res = await this.pool.query<ChunkRow>(
      `WITH q AS (
         SELECT NULLIF(replace(plainto_tsquery('simple', qakb_unaccent($2))::text, ' & ', ' | '), '')::tsquery AS query
       )
       SELECT c.project_id, c.id, c.document_id, c.idx, c.source_type, c.text, c.context,
              c.content_hash, c.token_count, c.metadata, ts_rank_cd(c.tsv, q.query) AS score
         FROM chunks c
         JOIN documents doc ON doc.project_id = c.project_id AND doc.id = c.document_id, q
        WHERE c.project_id = $1 AND doc.status = 'active' AND q.query IS NOT NULL
          AND c.tsv @@ q.query${filters.sql}
        ORDER BY score DESC, c.id
        LIMIT $3`,
      [projectId, text, options.topK, ...filters.params],
    );
    return res.rows.map((row, i) => ({
      chunk: rowToChunk(row),
      score: Number(row.score),
      rank: i + 1,
      matchedBy: ['lexical' as const],
      scores: { lexical: Number(row.score) },
    }));
  }

  async stats(projectId: string): Promise<StoreStats> {
    const docs = await this.pool.query<{ source_type: SourceType; n: string }>(
      `SELECT source_type, count(*) AS n FROM documents WHERE project_id = $1 AND status = 'active'
        GROUP BY source_type`,
      [projectId],
    );
    const chunks = await this.pool.query<{ source_type: SourceType; n: string }>(
      'SELECT source_type, count(*) AS n FROM chunks WHERE project_id = $1 GROUP BY source_type',
      [projectId],
    );
    const models = await this.pool.query<{ embedding_model: string }>(
      'SELECT DISTINCT embedding_model FROM chunks WHERE project_id = $1 ORDER BY 1',
      [projectId],
    );
    const byType: Partial<Record<SourceType, { documents: number; chunks: number }>> = {};
    for (const r of docs.rows) byType[r.source_type] = { documents: Number(r.n), chunks: 0 };
    for (const r of chunks.rows) {
      const t = (byType[r.source_type] ??= { documents: 0, chunks: 0 });
      t.chunks = Number(r.n);
    }
    return {
      documents: docs.rows.reduce((n, r) => n + Number(r.n), 0),
      chunks: chunks.rows.reduce((n, r) => n + Number(r.n), 0),
      embeddingModels: models.rows.map((r) => r.embedding_model),
      byType,
    };
  }
}

/** Estado de la base de datos para `qakb doctor`. */
export interface DatabaseHealth {
  /** Versión instalada de cada extensión necesaria (undefined si falta). */
  readonly extensions: Readonly<Record<'vector' | 'unaccent', string | undefined>>;
  /** Tablas del esquema del índice que faltan (migraciones sin aplicar). */
  readonly missingTables: readonly string[];
}

export const INDEX_TABLES = ['documents', 'chunks', 'index_runs', 'project_index_meta'] as const;

/** Comprueba conexión, extensiones y tablas. Lanza si no puede conectar. */
export async function checkDatabase(pool: pg.Pool): Promise<DatabaseHealth> {
  const ext = await pool.query<{ extname: 'vector' | 'unaccent'; extversion: string }>(
    "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'unaccent')",
  );
  const versions = Object.fromEntries(ext.rows.map((r) => [r.extname, r.extversion]));
  const tables = await pool.query<{ name: string; exists: boolean }>(
    `SELECT t AS name, to_regclass('public.' || t) IS NOT NULL AS exists FROM unnest($1::text[]) AS t`,
    [INDEX_TABLES],
  );
  return {
    extensions: { vector: versions['vector'], unaccent: versions['unaccent'] },
    missingTables: tables.rows.filter((r) => !r.exists).map((r) => r.name),
  };
}
