import { describe, expect, it } from 'vitest';

import { ErrorCode } from '../errors.js';
import type { EmbeddedChunk } from '../domain/types.js';
import { FakeEmbedder } from './fake-embedder.js';
import {
  FakeChunker,
  FakeCiProvider,
  FakeClock,
  FakeContextualizer,
  FakeLlm,
  FakePiiMasker,
  FakeReranker,
  FakeSourceConnector,
  FakeTicketTracker,
  InMemoryKeyValueCache,
  SequentialIdGenerator,
  makeDocument,
} from './fakes.js';
import { InMemoryVectorStore, cosineSimilarity, lexicalTokens } from './in-memory-vector-store.js';

const norm = (v: readonly number[]) => Math.hypot(...v);

describe('FakeEmbedder', () => {
  it('produce vectores reproducibles, normalizados y de la dimensión configurada', async () => {
    const a = new FakeEmbedder({ dimensions: 256 });
    const b = new FakeEmbedder({ dimensions: 256 });
    const [v1, v2] = await a.embed(['hola', 'adiós'], 'document');
    const [w1] = await b.embed(['hola'], 'document');
    expect(v1).toHaveLength(256);
    expect(norm(v1 ?? [])).toBeCloseTo(1, 10);
    expect(w1).toEqual(v1);
    expect(v2).not.toEqual(v1);
    expect(a.modelId).toBe('fake:hash@256');
    expect(a.calls).toEqual([{ texts: ['hola', 'adiós'], inputType: 'document' }]);
  });

  it('el vector depende del tipo de entrada y del modelo', () => {
    const e = new FakeEmbedder({ dimensions: 8 });
    expect(e.vectorFor('x', 'query')).not.toEqual(e.vectorFor('x', 'document'));
    expect(new FakeEmbedder({ dimensions: 8, modelId: 'otro' }).vectorFor('x')).not.toEqual(
      e.vectorFor('x'),
    );
  });

  it('usa 1024 dimensiones por defecto y rechaza dimensiones inválidas', () => {
    expect(new FakeEmbedder().dimensions).toBe(1024);
    expect(() => new FakeEmbedder({ dimensions: 0 })).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidArgument }),
    );
  });

  it('respeta la cancelación', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      new FakeEmbedder().embed(['x'], 'query', { signal: controller.signal }),
    ).rejects.toThrow();
  });
});

describe('InMemoryVectorStore', () => {
  const chunker = new FakeChunker();
  const doc = makeDocument({
    externalId: 'US-7',
    text: 'Transferencia entre cuentas propias.\n\nEl límite diario es de 3000 euros.',
    metadata: { tags: ['pagos'], priority: 1 },
  });
  const other = makeDocument({ externalId: 'BUG-1', sourceType: 'bug', text: 'Login falla.' });

  const embedded = (vectors: number[][]): EmbeddedChunk[] =>
    [...chunker.chunk(doc), ...chunker.chunk(other)].map((chunk, i) => ({
      chunk,
      embedding: vectors[i] ?? [0, 0, 1],
      embeddingModel: 'fake',
    }));

  async function seeded(): Promise<InMemoryVectorStore> {
    const store = new InMemoryVectorStore();
    await store.upsert(
      'demo-bank',
      embedded([
        [1, 0, 0],
        [0.8, 0.2, 0],
        [0, 1, 0],
      ]),
    );
    return store;
  }

  it('busca por coseno con filtros y desempate determinista', async () => {
    const store = await seeded();
    const results = await store.searchVector('demo-bank', [1, 0, 0], { topK: 2 });
    expect(results.map((r) => r.chunk.index)).toEqual([0, 1]);
    expect(results[0]).toMatchObject({ rank: 1, matchedBy: ['vector'], score: 1 });

    const bugs = await store.searchVector('demo-bank', [1, 0, 0], {
      topK: 5,
      filters: { sourceTypes: ['bug'] },
    });
    expect(bugs.map((r) => r.chunk.sourceType)).toEqual(['bug']);

    const tagged = await store.searchVector('demo-bank', [1, 0, 0], {
      topK: 5,
      filters: { metadata: { tags: 'pagos', priority: 1 } },
    });
    expect(tagged).toHaveLength(2);
    const none = await store.searchVector('demo-bank', [1, 0, 0], {
      topK: 5,
      filters: { metadata: { priority: 2 } },
    });
    expect(none).toEqual([]);
  });

  it('getDocument: documento activo y sus fragmentos en orden; filtra por tipo y proyecto', async () => {
    const store = new InMemoryVectorStore();
    const embed = (d: typeof doc) =>
      chunker.chunk(d).map((chunk) => ({ chunk, embedding: [1, 0, 0], embeddingModel: 'fake' }));
    await store.initIndex('demo-bank', { embeddingModel: 'fake', dimensions: 3 });
    await store.replaceDocument('demo-bank', doc, embed(doc));
    await store.replaceDocument('demo-bank', other, embed(other));
    const [found, ...rest] = await store.getDocument('demo-bank', 'US-7');
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ id: doc.id, externalId: 'US-7', sourceType: doc.sourceType });
    expect(found?.chunks.map((c) => c.index)).toEqual([0, 1]);
    expect(await store.getDocument('demo-bank', 'US-7', { sourceType: 'bug' })).toEqual([]);
    expect(await store.getDocument('otro', 'US-7')).toEqual([]);
    expect(await store.getDocument('demo-bank', 'NO-1')).toEqual([]);
    await store.removeDocument('demo-bank', other.id, 'tombstone');
    expect(await store.getDocument('demo-bank', 'BUG-1')).toEqual([]);
  });

  it('busca léxicamente sin distinguir tildes ni mayúsculas', async () => {
    const store = await seeded();
    const results = await store.searchLexical('demo-bank', 'LÍMITE diario', { topK: 5 });
    expect(results).toHaveLength(1);
    expect(results[0]?.chunk.text).toContain('límite diario');
    expect(results[0]?.scores.lexical).toBe(2);
  });

  it('búsqueda léxica con una story completa: términos en OR, sin stopwords', async () => {
    const store = await seeded();
    const results = await store.searchLexical(
      'demo-bank',
      'Como cliente quiero transferir dinero entre mis cuentas',
      { topK: 5 },
    );
    // Solo «cuentas» coincide; con AND (plainto_tsquery) no habría ningún resultado.
    expect(results.map((r) => r.chunk.text)).toEqual(['Transferencia entre cuentas propias.']);
    expect(results[0]?.scores.lexical).toBe(1);
  });

  it('excludeMetadata excluye por valor y no excluye fragmentos sin ese metadato', async () => {
    const store = await seeded();
    const all = await store.searchVector('demo-bank', [1, 0, 0], { topK: 5 });
    const noPagos = await store.searchVector('demo-bank', [1, 0, 0], {
      topK: 5,
      filters: { excludeMetadata: { tags: ['pagos'] } },
    });
    expect(all).toHaveLength(3);
    expect(noPagos.map((r) => r.chunk.sourceType)).toEqual(['bug']);
    const noPriority1 = await store.searchVector('demo-bank', [1, 0, 0], {
      topK: 5,
      filters: { excludeMetadata: { priority: [1], status: ['deprecated'] } },
    });
    expect(noPriority1).toHaveLength(1);
  });

  it('searchIds: coincidencia exacta; el propio documento antes que quien lo menciona', async () => {
    const store = new InMemoryVectorStore();
    const items = [...chunker.chunk(doc), ...chunker.chunk(other)].map((chunk) => ({
      chunk: { ...chunk, refIds: chunk.documentId === other.id ? ['BUG-1'] : ['BUG-1', 'US-7'] },
      embedding: [1, 0, 0],
      embeddingModel: 'fake',
    }));
    await store.upsert('demo-bank', items);
    const hits = await store.searchIds('demo-bank', ['BUG-1'], { topK: 5 });
    expect(hits.map((h) => [h.chunk.documentId, h.score, h.matchedBy])).toEqual([
      [other.id, 11, ['id']],
      [doc.id, 1, ['id']],
      [doc.id, 1, ['id']],
    ]);
    expect(await store.searchIds('demo-bank', ['BUG-12'], { topK: 5 })).toEqual([]);
    expect(await store.searchIds('demo-bank', [], { topK: 5 })).toEqual([]);
  });

  it('aísla proyectos, borra por documento y da estadísticas', async () => {
    const store = await seeded();
    expect(await store.searchVector('otro', [1, 0, 0], { topK: 5 })).toEqual([]);
    expect(await store.stats('demo-bank')).toEqual({
      documents: 2,
      chunks: 3,
      embeddingModels: ['fake'],
      byType: { user_story: { documents: 0, chunks: 2 }, bug: { documents: 0, chunks: 1 } },
    });
    expect((await store.getDocumentHashes('demo-bank')).get(doc.id)).toBe(doc.contentHash);
    expect(await store.deleteByDocument('demo-bank', doc.id)).toBe(2);
    expect((await store.stats('demo-bank')).chunks).toBe(1);
  });

  it('rechaza vectores de otra dimensión', async () => {
    const store = await seeded();
    await expect(store.searchVector('demo-bank', [1, 0], { topK: 1 })).rejects.toMatchObject({
      code: ErrorCode.DimensionMismatch,
    });
    const [first] = embedded([]);
    if (!first) throw new Error('fixture vacía');
    await expect(
      store.upsert('demo-bank', [{ ...first, embedding: [1, 0] }]),
    ).rejects.toMatchObject({ code: ErrorCode.DimensionMismatch });
  });

  it('utilidades: coseno y tokens', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(lexicalTokens('Canción, Ñandú-42')).toEqual(['cancion', 'nandu', '42']);
  });
});

describe('fakes de utilidades e integraciones', () => {
  it('FakeClock y SequentialIdGenerator son deterministas', () => {
    const clock = new FakeClock('2026-11-27T00:00:00.000Z');
    clock.advance(1000);
    expect(clock.now().toISOString()).toBe('2026-11-27T00:00:01.000Z');
    expect(new FakeClock().now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
    const ids = new SequentialIdGenerator('x');
    expect([ids.next(), ids.next()]).toEqual(['x-1', 'x-2']);
    expect(new SequentialIdGenerator().next()).toBe('id-1');
  });

  it('FakeSourceConnector recorre los documentos en orden', async () => {
    const connector = new FakeSourceConnector('stories', 'user_story', [
      { externalId: 'a', title: 'A', text: '1' },
      { externalId: 'b', title: 'B', text: '2' },
    ]);
    const seen: string[] = [];
    for await (const d of connector.list()) seen.push(d.externalId);
    expect(seen).toEqual(['a', 'b']);
    expect(connector.sourceId).toBe('stories');
  });

  it('FakePiiMasker enmascara sin devolver los valores', async () => {
    const masker = new FakePiiMasker();
    const result = await masker.mask({
      texts: ['Escribe a ana@banco.es o llama al +34 600 111 222', 'Título sin PII'],
    });
    expect(result.texts).toEqual(['Escribe a [EMAIL] o llama al [PHONE]', 'Título sin PII']);
    expect(result.findings).toEqual({ email: 1, phone: 1 });
    expect(masker.version).toBe('fake-pii-v1');
    expect(JSON.stringify(result)).not.toContain('ana@banco.es');
  });

  it('FakeChunker trocea por párrafos con IDs deterministas', () => {
    const doc = makeDocument({ text: 'Uno.\n\n\nDos dos.' });
    const chunks = new FakeChunker().chunk(doc);
    expect(chunks.map((c) => c.text)).toEqual(['Uno.', 'Dos dos.']);
    expect(chunks[1]?.id).toMatch(/^demo-bank:user_story:US-1#1@[0-9a-f]{8}$/);
    expect(new FakeChunker().chunk(doc)).toEqual(chunks);
  });

  it('FakeContextualizer añade el título como contexto', async () => {
    const ctx = new FakeContextualizer();
    const doc = makeDocument();
    const [chunk] = await ctx.contextualize(doc, new FakeChunker().chunk(doc));
    expect(chunk?.context).toBe('Documento: Documento de prueba');
    expect(ctx.calls).toBe(1);
  });

  it('FakeReranker ordena por términos coincidentes', async () => {
    const store = new InMemoryVectorStore();
    const doc = makeDocument({ text: 'pagos con tarjeta\n\nlogin con usuario' });
    await store.upsert(
      'demo-bank',
      new FakeChunker().chunk(doc).map((chunk, i) => ({
        chunk,
        embedding: i === 0 ? [1, 0] : [0.9, 0.1],
        embeddingModel: 'fake',
      })),
    );
    const candidates = await store.searchVector('demo-bank', [1, 0], { topK: 2 });
    const reranked = await new FakeReranker().rerank('login usuario', candidates, 1);
    expect(reranked).toHaveLength(1);
    expect(reranked[0]).toMatchObject({ rank: 1, score: 1, scores: { rerank: 1 } });
    expect(reranked[0]?.chunk.text).toBe('login con usuario');
    expect((await new FakeReranker().rerank('', candidates, 2))[0]?.score).toBe(0);
  });

  it('FakeLlm responde lo registrado, hace eco y trunca por maxTokens', async () => {
    const llm = new FakeLlm().respond('hola', 'buenos días');
    const a = await llm.complete({ messages: [{ role: 'user', content: 'hola' }], maxTokens: 10 });
    expect(a).toMatchObject({ text: 'buenos días', model: 'fake-llm', stopReason: 'end_turn' });
    const b = await llm.complete({
      model: 'm',
      messages: [{ role: 'user', content: 'uno dos tres' }],
      maxTokens: 2,
    });
    expect(b).toMatchObject({ text: '[fake] uno', model: 'm', stopReason: 'max_tokens' });
    expect(b.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(llm.requests).toHaveLength(2);
  });

  it('los fakes de tracker y CI solo crean borradores', async () => {
    const tracker = new FakeTicketTracker([
      { id: '1', type: 'Bug', title: 't', description: 'd', state: 'New', fields: {} },
    ]);
    expect((await tracker.getWorkItem('1'))?.title).toBe('t');
    expect(await tracker.getWorkItem('2')).toBeUndefined();
    expect(await tracker.createDraft({ type: 'Bug', title: 'x', description: 'y' })).toEqual({
      draftId: 'draft-1',
      status: 'pending_approval',
    });
    expect(tracker.drafts).toHaveLength(1);

    const ci = new FakeCiProvider([{ id: 'r1', status: 'succeeded' }]);
    expect((await ci.getRun('r1'))?.status).toBe('succeeded');
    expect(await ci.getRun('r2')).toBeUndefined();
    expect((await ci.requestRun({ pipeline: 'e2e', ref: 'main' })).status).toBe('pending_approval');
    expect(ci.requested).toHaveLength(1);
  });
});

describe('InMemoryKeyValueCache', () => {
  it('guarda valores y cuenta aciertos y fallos', async () => {
    const cache = new InMemoryKeyValueCache();
    expect(await cache.get('k')).toBeUndefined();
    await cache.set('k', 'v');
    expect(await cache.get('k')).toBe('v');
    expect({ hits: cache.hits, misses: cache.misses }).toEqual({ hits: 1, misses: 1 });
  });
});

describe('InMemoryVectorStore: documentos, índice, ejecuciones y bloqueo', () => {
  const doc = makeDocument({ externalId: 'BUG-9', sourceType: 'bug', text: 'Uno.\n\nDos.' });
  const embedded = (dims: number): EmbeddedChunk[] =>
    new FakeChunker().chunk(doc).map((chunk) => ({
      chunk,
      embedding: Array.from({ length: dims }, () => 1),
      embeddingModel: 'fake',
    }));

  it('replaceDocument sustituye los chunks y registra el hash; removeDocument borra o marca', async () => {
    const store = new InMemoryVectorStore();
    await store.initIndex('p', { embeddingModel: 'fake', dimensions: 3 });
    await store.replaceDocument('p', doc, embedded(3));
    await store.replaceDocument('p', doc, embedded(3).slice(0, 1));
    expect((await store.stats('p')).chunks).toBe(1);
    expect((await store.getDocumentHashes('p')).get(doc.id)).toBe(doc.contentHash);
    expect((await store.stats('p')).byType).toEqual({ bug: { documents: 1, chunks: 1 } });

    await store.removeDocument('p', doc.id, 'tombstone');
    expect(await store.getDocumentHashes('p')).toEqual(new Map());
    expect((await store.stats('p')).chunks).toBe(0);
    await store.replaceDocument('p', doc, embedded(3));
    await store.removeDocument('p', doc.id, 'delete');
    await store.removeDocument('p', 'no-existe', 'delete');
    expect((await store.stats('p')).documents).toBe(0);
  });

  it('replaceDocument exige un índice inicializado', async () => {
    await expect(
      new InMemoryVectorStore().replaceDocument('p', doc, embedded(3)),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('replaceDocument rechaza otra dimensión sin tocar nada', async () => {
    const store = new InMemoryVectorStore();
    await store.initIndex('p', { embeddingModel: 'fake', dimensions: 3 });
    await store.replaceDocument('p', doc, embedded(3));
    await expect(store.replaceDocument('p', doc, embedded(4))).rejects.toMatchObject({
      code: 'DIMENSION_MISMATCH',
    });
    expect((await store.stats('p')).chunks).toBe(2);
  });

  it('metadatos del índice, reset y ejecuciones', async () => {
    const store = new InMemoryVectorStore();
    expect(await store.getIndexMeta('p')).toBeUndefined();
    await store.initIndex('p', { embeddingModel: 'a', dimensions: 3 });
    await store.replaceDocument('p', doc, embedded(3));
    await store.resetIndex('p', { embeddingModel: 'b', dimensions: 4 });
    expect(await store.getIndexMeta('p')).toEqual({ embeddingModel: 'b', dimensions: 4 });
    expect((await store.stats('p')).chunks).toBe(0);

    const id = await store.startRun('p', { embeddingModel: 'b', reindex: true });
    expect((await store.lastRun('p'))?.status).toBe('running');
    await store.finishRun(id, {
      status: 'succeeded',
      counters: { added: 1, updated: 0, deleted: 0, unchanged: 0, failed: 0 },
      errors: [],
    });
    expect(await store.lastRun('p')).toMatchObject({ status: 'succeeded', reindex: true });
    expect(store.allRuns()).toHaveLength(1);
    expect(await store.lastRun('otro')).toBeUndefined();
  });

  it('withProjectLock: una segunda indexación simultánea falla con INDEX_LOCKED', async () => {
    const store = new InMemoryVectorStore();
    let release: () => void = () => undefined;
    const first = store.withProjectLock('p', () => new Promise<void>((r) => (release = r)));
    await expect(store.withProjectLock('p', () => Promise.resolve())).rejects.toMatchObject({
      code: 'INDEX_LOCKED',
    });
    expect(await store.withProjectLock('otro', () => Promise.resolve(7))).toBe(7);
    release();
    await first;
    expect(await store.withProjectLock('p', () => Promise.resolve('libre'))).toBe('libre');
  });
});
