import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { EmbeddedChunk } from '@qakb/core';
import { FakeChunker, makeDocument } from '@qakb/core/testing';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PgVectorStore, efSearchFor, hnswIndexName } from './pgvector-store.js';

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

  it('búsqueda léxica con una story completa: sin stopwords y en OR (no AND)', async () => {
    const story = 'Como cliente quiero transferir dinero entre mis cuentas';
    const hits = await store.searchLexical('p1', story, { topK: 5 });
    expect(hits.map((h) => h.chunk.documentId)).toContain(docB.id);
    // Regresión: con plainto_tsquery (AND de todos los términos) no habría ningún resultado.
    const and = await pool.query(
      `SELECT count(*)::int AS n FROM chunks
        WHERE project_id = 'p1' AND tsv @@ plainto_tsquery('simple', qakb_unaccent($1))`,
      [story],
    );
    expect(and.rows[0]).toEqual({ n: 0 });
    // Los caracteres de la consulta nunca se interpretan como operadores de tsquery.
    expect(await store.searchLexical('p1', `cliente' | !(:* &`, { topK: 5 })).not.toEqual([]);
  });

  it('cada resultado trae los datos de su documento para citarlo', async () => {
    const [hit] = await store.searchLexical('p1', 'Límite diario', { topK: 1 });
    expect(hit?.document).toEqual({ externalId: 'BUG-231', title: 'Doble clic' });
  });

  it('getDocument: solo lo indexado y activo, con sus fragmentos en orden, aislado por proyecto', async () => {
    const [found, ...rest] = await store.getDocument('p1', 'BUG-231');
    expect(rest).toEqual([]);
    expect(found).toMatchObject({
      id: docA.id,
      projectId: 'p1',
      sourceType: 'bug',
      externalId: 'BUG-231',
      title: 'Doble clic',
      contentHash: docA.contentHash,
      metadata: { severity: 'critical' },
    });
    expect(found?.indexedAt).toBeInstanceOf(Date);
    expect(found?.chunks.map((c) => [c.index, c.text])).toEqual(
      new FakeChunker().chunk(docA).map((c) => [c.index, c.text]),
    );
    expect(await store.getDocument('p1', 'BUG-231', { sourceType: 'user_story' })).toEqual([]);
    expect(await store.getDocument('otro-proyecto', 'BUG-231')).toEqual([]);
    expect(await store.getDocument('p1', 'NO-EXISTE')).toEqual([]);
  });

  it('removeDocument: tombstone conserva la fila marcada; delete la borra', async () => {
    await store.removeDocument('p1', docB.id, 'tombstone');
    expect((await store.getDocumentHashes('p1')).has(docB.id)).toBe(false);
    const row = await pool.query(
      "SELECT status FROM documents WHERE project_id = 'p1' AND id = $1",
      [docB.id],
    );
    expect(row.rows[0]).toEqual({ status: 'deleted' });
    expect(await store.getDocument('p1', 'US-8')).toEqual([]);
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

  it('ref_ids: búsqueda exacta por ID con índice GIN; el propio documento va primero', async () => {
    await store.initIndex('ids', { embeddingModel: 'fake:hash@4', dimensions: 4 });
    const own = makeDocument({ projectId: 'ids', sourceType: 'bug', externalId: 'BUG-231' });
    const mention = makeDocument({
      projectId: 'ids',
      sourceType: 'test_case',
      externalId: 'TC-45',
    });
    const withRefs = (doc: typeof own, refIds: string[]) =>
      embed(doc, 0).map((e) => ({ ...e, chunk: { ...e.chunk, refIds } }));
    await store.replaceDocument('ids', own, withRefs(own, ['BUG-231']), { pipelineVersion: 'v1' });
    await store.replaceDocument('ids', mention, withRefs(mention, ['BUG-231', 'TC-45']), {
      pipelineVersion: 'v1',
    });

    const hits = await store.searchIds('ids', ['BUG-231'], { topK: 5 });
    expect(hits.map((h) => [h.document?.externalId, h.score, h.matchedBy])).toEqual([
      ['BUG-231', 11, ['id']],
      ['TC-45', 1, ['id']],
    ]);
    expect(hits[1]?.chunk.refIds).toEqual(['BUG-231', 'TC-45']);
    expect(await store.searchIds('ids', ['BUG-2'], { topK: 5 })).toEqual([]);
    expect(await store.searchIds('ids', [], { topK: 5 })).toEqual([]);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const plan = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM chunks WHERE ref_ids && ARRAY['BUG-231']::text[]`,
      );
      await client.query('ROLLBACK');
      expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('chunks_ref_ids');
    } finally {
      client.release();
    }
  });

  it('getDocumentStates devuelve hash y versión del pipeline; excludeMetadata excluye deprecated', async () => {
    const states = await store.getDocumentStates('ids');
    expect([...states.values()].map((s) => s.pipelineVersion)).toEqual(['v1', 'v1']);

    const old = makeDocument({
      projectId: 'ids',
      sourceType: 'business_rule',
      externalId: 'RN-001-V1',
      metadata: { status: 'deprecated' },
    });
    const oldChunks = embed(old, 0).map((e) => ({
      ...e,
      chunk: { ...e.chunk, metadata: { status: 'deprecated' }, refIds: ['BUG-231'] },
    }));
    await store.replaceDocument('ids', old, oldChunks);
    expect((await store.getDocumentStates('ids')).get(old.id)?.pipelineVersion).toBe('');

    const all = await store.searchIds('ids', ['BUG-231'], { topK: 10 });
    const active = await store.searchIds('ids', ['BUG-231'], {
      topK: 10,
      filters: { excludeMetadata: { status: ['deprecated'] } },
    });
    expect(all.map((h) => h.document?.externalId)).toContain('RN-001-V1');
    // Los fragmentos sin metadato status (BUG-231, TC-45) NO se excluyen.
    expect(active.map((h) => h.document?.externalId)).toEqual(['BUG-231', 'TC-45']);
  });

  it('HNSW con filtro: un proyecto con el 5 % de los chunks recibe todos los candidatos pedidos', async () => {
    // 950 chunks en «grande» y 50 en «chico» (5 %), dimensión 16, vectores pseudoaleatorios
    // deterministas. Con enable_seqscan = off se obliga a usar el índice HNSW (con tan pocas filas
    // el planificador podría preferir un recorrido secuencial y el test no probaría nada).
    const dims = 16;
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31 - 0.5;
    };
    const vec = () => Array.from({ length: dims }, rand);
    const fill = async (projectId: string, docs: number, perDoc: number) => {
      await store.initIndex(projectId, { embeddingModel: 'fake:rand@16', dimensions: dims });
      for (let d = 0; d < docs; d++) {
        const doc = makeDocument({ projectId, externalId: `US-${d}` });
        const chunks = Array.from({ length: perDoc }, (_, i) => ({
          chunk: {
            id: `${doc.id}#${i}@0000000${i % 10}`,
            documentId: doc.id,
            projectId,
            sourceType: doc.sourceType,
            index: i,
            text: `fragmento ${i}`,
            contentHash: doc.contentHash,
            metadata: {},
          },
          embedding: vec(),
          embeddingModel: 'fake:rand@16',
        }));
        await store.replaceDocument(projectId, doc, chunks);
      }
    };
    await fill('grande', 19, 50);
    await fill('chico', 1, 50);

    const forced = new pg.Pool({
      connectionString: container.getConnectionUri(),
      max: 2,
      options: '-c enable_seqscan=off',
    });
    try {
      const forcedStore = new PgVectorStore(forced);
      const query = vec();
      const hits = await forcedStore.searchVector('chico', query, { topK: 50 });
      expect(hits).toHaveLength(50);
      expect(new Set(hits.map((h) => h.chunk.projectId))).toEqual(new Set(['chico']));

      // El plan usa el índice HNSW parcial de la dimensión 16.
      const client = await forced.connect();
      try {
        await client.query('BEGIN');
        const literal = `[${query.join(',')}]`;
        const plan = await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT c.id FROM chunks c WHERE c.project_id = 'chico' AND c.dims = 16
             ORDER BY (c.embedding::vector(16)) <=> '${literal}'::vector(16) LIMIT 50`,
        );
        expect(plan.rows.map((r) => r['QUERY PLAN']).join('\n')).toContain(hnswIndexName(16));

        // Control: sin escaneo iterativo y con ef_search por defecto (40), la misma consulta
        // devuelve menos de los 50 pedidos. Es el fallo que corrige searchVector.
        await client.query(`SET LOCAL hnsw.iterative_scan = off`);
        await client.query(`SET LOCAL hnsw.ef_search = 40`);
        const naive = await client.query(
          `SELECT c.id FROM chunks c WHERE c.project_id = 'chico' AND c.dims = 16
             ORDER BY (c.embedding::vector(16)) <=> '${literal}'::vector(16) LIMIT 50`,
        );
        await client.query('ROLLBACK');
        expect(naive.rowCount).toBeLessThan(50);
      } finally {
        client.release();
      }
    } finally {
      await forced.end();
    }
  });

  it('efSearchFor: entre 40 (defecto de pgvector) y 1000 (máximo)', () => {
    expect([efSearchFor(10), efSearchFor(50), efSearchFor(5000)]).toEqual([40, 50, 1000]);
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
