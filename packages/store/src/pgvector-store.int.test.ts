import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { EmbeddedChunk } from '@qakb/core';
import { FakeChunker, makeDocument } from '@qakb/core/testing';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PgVectorStore, hnswIndexName } from './pgvector-store.js';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const composeImage = () =>
  /^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m.exec(
    readFileSync(join(repoRoot, 'infra', 'docker-compose.yml'), 'utf8'),
  )?.[1] ?? '';

describe('PgVectorStore (Postgres + pgvector real)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool;
  let store: PgVectorStore;

  const unit = (dims: number, hot: number) =>
    Array.from({ length: dims }, (_, i) => (i === hot ? 1 : 0));

  const docA = makeDocument({
    externalId: 'BUG-231',
    sourceType: 'bug',
    title: 'Doble clic',
    text: 'Un doble clic en Transferir duplica la transferencia.\n\nLímite diario de 6.000 €.',
    metadata: { tags: ['pagos', 'web'], severity: 'critical' },
  });
  const docB = makeDocument({
    externalId: 'US-8',
    sourceType: 'user_story',
    text: 'Como cliente quiero iniciar sesión con usuario y contraseña.',
    metadata: { tags: ['auth'] },
  });
  const embed = (doc: typeof docA, hot: number, dims = 4): EmbeddedChunk[] =>
    new FakeChunker().chunk(doc).map((chunk, i) => ({
      chunk,
      embedding: unit(dims, (hot + i) % dims),
      embeddingModel: `fake:hash@${dims}`,
    }));

  beforeAll(async () => {
    container = await new PostgreSqlContainer(composeImage()).start();
    await runner({
      databaseUrl: container.getConnectionUri(),
      dir: join(repoRoot, 'infra', 'migrations'),
      migrationsTable: 'pgmigrations',
      direction: 'up',
      count: Infinity,
      checkOrder: true,
      log: () => undefined,
    });
    pool = new pg.Pool({ connectionString: container.getConnectionUri(), max: 6 });
    store = new PgVectorStore(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it('initIndex crea el índice HNSW parcial de la dimensión y guarda el modelo', async () => {
    await store.initIndex('p1', { embeddingModel: 'fake:hash@4', dimensions: 4 });
    expect(await store.getIndexMeta('p1')).toEqual({
      embeddingModel: 'fake:hash@4',
      dimensions: 4,
    });
    const idx = await pool.query<{ indexdef: string }>(
      'SELECT indexdef FROM pg_indexes WHERE indexname = $1',
      [hnswIndexName(4)],
    );
    expect(idx.rows[0]?.indexdef).toContain(
      'USING hnsw (((embedding)::vector(4)) vector_cosine_ops)',
    );
    expect(idx.rows[0]?.indexdef).toContain('WHERE (dims = 4)');
  });

  it('replaceDocument guarda documento y chunks en una transacción y sustituye los anteriores', async () => {
    await store.replaceDocument('p1', docA, embed(docA, 0));
    await store.replaceDocument('p1', docB, embed(docB, 2));
    await store.replaceDocument('p1', docA, embed(docA, 0));
    expect(await store.stats('p1')).toEqual({
      documents: 2,
      chunks: 3,
      embeddingModels: ['fake:hash@4'],
      byType: { bug: { documents: 1, chunks: 2 }, user_story: { documents: 1, chunks: 1 } },
    });
    expect(await store.getDocumentHashes('p1')).toEqual(
      new Map([
        [docA.id, docA.contentHash],
        [docB.id, docB.contentHash],
      ]),
    );
  });

  it('una dimensión distinta se rechaza y no deja nada a medias', async () => {
    await expect(store.replaceDocument('p1', docA, embed(docA, 0, 3))).rejects.toMatchObject({
      code: 'DIMENSION_MISMATCH',
    });
    // Un vector de otra dimensión dentro del mismo documento tampoco pasa, y nada cambia.
    const mixed = embed(docA, 0).map((e, i) => (i === 1 ? { ...e, embedding: [1, 0] } : e));
    await expect(store.replaceDocument('p1', docA, mixed)).rejects.toMatchObject({
      code: 'DIMENSION_MISMATCH',
    });
    // Sin índice inicializado no se puede guardar nada.
    await expect(store.replaceDocument('p-sin-meta', docA, embed(docA, 0))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect((await store.stats('p-sin-meta')).documents).toBe(0);
    expect((await store.stats('p1')).chunks).toBe(3);
  });

  it('búsqueda vectorial por coseno con filtros, aislada por proyecto', async () => {
    const hits = await store.searchVector('p1', unit(4, 0), { topK: 3 });
    expect(hits[0]).toMatchObject({ rank: 1, matchedBy: ['vector'] });
    expect(hits[0]?.chunk.documentId).toBe(docA.id);
    expect(hits[0]?.score).toBeCloseTo(1, 6);

    const stories = await store.searchVector('p1', unit(4, 0), {
      topK: 3,
      filters: { sourceTypes: ['user_story'] },
    });
    expect(stories.map((h) => h.chunk.sourceType)).toEqual(['user_story']);
    const tagged = await store.searchVector('p1', unit(4, 0), {
      topK: 5,
      filters: { metadata: { tags: 'pagos', severity: 'critical' } },
    });
    expect(new Set(tagged.map((h) => h.chunk.documentId))).toEqual(new Set([docA.id]));
    expect(await store.searchVector('otro', unit(4, 0), { topK: 3 })).toEqual([]);
  });

  it('la consulta vectorial usa el índice HNSW parcial', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const plan = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM chunks c WHERE c.project_id = 'p1' AND c.dims = 4
           ORDER BY (c.embedding::vector(4)) <=> '[1,0,0,0]'::vector(4) LIMIT 3`,
      );
      await client.query('ROLLBACK');
      expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(hnswIndexName(4));
    } finally {
      client.release();
    }
  });

  it('búsqueda léxica sin tildes ni mayúsculas, con términos en OR', async () => {
    const hits = await store.searchLexical('p1', 'LIMITE diario', { topK: 5 });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.chunk.text).toContain('Límite diario');
    expect(hits[0]?.matchedBy).toEqual(['lexical']);
    const either = await store.searchLexical('p1', 'contraseña transferencia', { topK: 5 });
    expect(new Set(either.map((h) => h.chunk.documentId))).toEqual(new Set([docA.id, docB.id]));
    expect(await store.searchLexical('p1', '   ', { topK: 5 })).toEqual([]);
  });

  it('removeDocument: tombstone conserva la fila marcada; delete la borra', async () => {
    await store.removeDocument('p1', docB.id, 'tombstone');
    expect((await store.getDocumentHashes('p1')).has(docB.id)).toBe(false);
    const row = await pool.query(
      "SELECT status FROM documents WHERE project_id = 'p1' AND id = $1",
      [docB.id],
    );
    expect(row.rows[0]).toEqual({ status: 'deleted' });
    expect(await store.searchLexical('p1', 'contraseña', { topK: 5 })).toEqual([]);
    await store.removeDocument('p1', docB.id, 'delete');
    expect((await pool.query('SELECT 1 FROM documents WHERE id = $1', [docB.id])).rowCount).toBe(0);
  });

  it('ejecuciones: startRun, finishRun y lastRun', async () => {
    const id = await store.startRun('p1', { embeddingModel: 'fake:hash@4', reindex: false });
    expect((await store.lastRun('p1'))?.status).toBe('running');
    await store.finishRun(id, {
      status: 'succeeded',
      counters: { added: 1, updated: 0, deleted: 0, unchanged: 2, failed: 0 },
      errors: [],
    });
    expect(await store.lastRun('p1')).toMatchObject({
      id,
      status: 'succeeded',
      counters: { added: 1, unchanged: 2 },
      reindex: false,
    });
    expect(await store.lastRun('nunca')).toBeUndefined();
  });

  it('advisory lock: una segunda indexación simultánea falla con INDEX_LOCKED', async () => {
    const other = new PgVectorStore(
      new pg.Pool({ connectionString: container.getConnectionUri(), max: 2 }),
    );
    try {
      let release: () => void = () => undefined;
      const holding = store.withProjectLock('p1', () => new Promise<void>((r) => (release = r)));
      await new Promise((r) => setTimeout(r, 100));
      await expect(other.withProjectLock('p1', () => Promise.resolve())).rejects.toMatchObject({
        code: 'INDEX_LOCKED',
      });
      expect(await other.withProjectLock('p2', () => Promise.resolve('ok'))).toBe('ok');
      release();
      await holding;
      expect(await other.withProjectLock('p1', () => Promise.resolve('libre'))).toBe('libre');
    } finally {
      await other.close();
    }
  });

  it('resetIndex borra el proyecto y prepara otra dimensión', async () => {
    await store.resetIndex('p1', { embeddingModel: 'otro@8', dimensions: 8 });
    expect(await store.getIndexMeta('p1')).toEqual({ embeddingModel: 'otro@8', dimensions: 8 });
    expect((await store.stats('p1')).documents).toBe(0);
    const idx = await pool.query('SELECT 1 FROM pg_indexes WHERE indexname = $1', [
      hnswIndexName(8),
    ]);
    expect(idx.rowCount).toBe(1);
    await store.replaceDocument('p1', docA, embed(docA, 0, 8));
    const hits = await store.searchVector('p1', unit(8, 0), { topK: 1 });
    expect(hits[0]?.chunk.documentId).toBe(docA.id);
  });
});
