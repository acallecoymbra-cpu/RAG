import {
  ExternalServiceError,
  ProjectConfigSchema,
  type CallOptions,
  type Embedder,
  type EmbeddingInputType,
  type ListOptions,
  type LoadedProject,
  type RawSourceDocument,
  type SourceConnector,
} from '@qakb/core';
import {
  FakeChunker,
  FakeContextualizer,
  FakeEmbedder,
  InMemoryVectorStore,
} from '@qakb/core/testing';
import { describe, expect, it } from 'vitest';

import { indexProject, pipelineVersion } from './index-project.js';

/** Fuente mutable: los tests añaden, cambian y borran documentos entre ejecuciones. */
class MutableSource implements SourceConnector {
  readonly sourceId = 'bugs';
  readonly sourceType = 'bug' as const;
  docs = new Map<string, RawSourceDocument>();
  errors: { location: string; reason: string }[] = [];

  set(id: string, text: string, extra: Partial<RawSourceDocument> = {}): void {
    this.docs.set(id, {
      externalId: id,
      location: `bugs/${id}.md`,
      title: `Bug ${id}`,
      text,
      ...extra,
    });
  }

  async *list(options?: ListOptions): AsyncIterable<RawSourceDocument> {
    for (const e of this.errors) options?.onError?.(e);
    for (const id of [...this.docs.keys()].sort()) {
      const doc = this.docs.get(id);
      if (doc) yield await Promise.resolve(doc);
    }
  }
}

/** Embedder que falla en la llamada `failAt` (con el error dado) y delega en un FakeEmbedder. */
class FlakyEmbedder implements Embedder {
  readonly inner: FakeEmbedder;
  calls = 0;
  failAt: number | undefined;
  error: Error = new Error('caída simulada del proceso');

  constructor(dimensions = 8, modelId?: string) {
    this.inner = new FakeEmbedder({ dimensions, ...(modelId ? { modelId } : {}) });
  }
  get modelId() {
    return this.inner.modelId;
  }
  get dimensions() {
    return this.inner.dimensions;
  }
  async embed(texts: readonly string[], type: EmbeddingInputType, options?: CallOptions) {
    this.calls++;
    if (this.calls === this.failAt) throw this.error;
    return this.inner.embed(texts, type, options);
  }
}

function project(overrides: Record<string, unknown> = {}): LoadedProject {
  const config = ProjectConfigSchema.parse({
    id: 'mem',
    name: 'Memoria',
    sources: [
      {
        id: 'bugs',
        type: 'bug',
        classification: 'synthetic',
        connector: { kind: 'filesystem', path: 'x' },
        pii: { enabled: false },
      },
    ],
    embedder: { provider: 'fake', dimensions: 8 },
    ...overrides,
  });
  return { config, dir: '.', file: 'mem', profile: 'dev' };
}

function setup(n = 5) {
  const source = new MutableSource();
  for (let i = 1; i <= n; i++)
    source.set(`BUG-${i}`, `Texto del bug ${i}.\n\nSegundo párrafo ${i}.`);
  const store = new InMemoryVectorStore();
  const embedder = new FlakyEmbedder();
  const run = (extra: Partial<Parameters<typeof indexProject>[1]> = {}, p = project()) =>
    indexProject(p, {
      store,
      embedder,
      chunker: new FakeChunker(),
      batchDocuments: 2,
      ingest: { connectors: { bugs: source } },
      ...extra,
    });
  return { source, store, embedder, run };
}

describe('indexProject: incremental e idempotente', () => {
  it('la primera indexa todo, la segunda no hace nada, modificar actualiza solo ese, borrar lo elimina', async () => {
    const { source, store, run } = setup();
    const first = await run();
    expect(first.counters).toEqual({ added: 5, updated: 0, deleted: 0, unchanged: 0, failed: 0 });
    expect(await store.stats('mem')).toMatchObject({ documents: 5, chunks: 10 });

    const second = await run();
    expect(second.counters).toEqual({ added: 0, updated: 0, deleted: 0, unchanged: 5, failed: 0 });

    source.set('BUG-3', 'Texto cambiado.');
    const third = await run();
    expect(third.counters).toEqual({ added: 0, updated: 1, deleted: 0, unchanged: 4, failed: 0 });
    expect((await store.stats('mem')).chunks).toBe(9);

    source.docs.delete('BUG-5');
    const fourth = await run();
    expect(fourth.counters).toEqual({ added: 0, updated: 0, deleted: 1, unchanged: 4, failed: 0 });
    expect((await store.getDocumentHashes('mem')).has('mem:bug:BUG-5')).toBe(false);

    const runs = store.allRuns();
    expect(runs).toHaveLength(4);
    expect(runs.every((r) => r.status === 'succeeded')).toBe(true);
  });

  it('tombstone: el documento borrado queda marcado y vuelve si reaparece', async () => {
    const { source, store, run } = setup(2);
    const p = project({ store: { deletedDocuments: 'tombstone' } });
    await run({}, p);
    source.docs.delete('BUG-2');
    expect((await run({ allowMassDelete: true }, p)).counters.deleted).toBe(1);
    expect((await store.stats('mem')).documents).toBe(1);
    source.set('BUG-2', 'Texto del bug 2.\n\nSegundo párrafo 2.');
    expect((await run({}, p)).counters.added).toBe(1);
  });
});

describe('indexProject: fallos y convergencia', () => {
  it('un fallo a mitad deja la ejecución en failed y la siguiente converge al estado correcto', async () => {
    const { store, embedder, run } = setup(7);
    embedder.failAt = 3; // lotes de 2: fallan los documentos 5 y 6
    await expect(run()).rejects.toThrow('caída simulada');
    expect(store.allRuns().at(-1)).toMatchObject({
      status: 'failed',
      counters: { added: 4 },
      errors: [{ location: '(ejecución)', reason: 'caída simulada del proceso' }],
    });
    expect((await store.stats('mem')).documents).toBe(4);

    embedder.failAt = undefined;
    const resumed = await run();
    expect(resumed.counters).toEqual({ added: 3, updated: 0, deleted: 0, unchanged: 4, failed: 0 });

    // Estado final idéntico a una indexación completa desde cero.
    const fresh = setup(7);
    await fresh.run();
    expect(await store.getDocumentHashes('mem')).toEqual(
      await fresh.store.getDocumentHashes('mem'),
    );
    expect((await store.stats('mem')).chunks).toBe((await fresh.store.stats('mem')).chunks);
  });

  it('un fallo reintentable del embedder marca su lote como fallido y la ejecución sigue', async () => {
    const { store, embedder, run } = setup(5);
    embedder.failAt = 2;
    embedder.error = new ExternalServiceError('voyage', 'límite de peticiones (429)', {
      status: 429,
      retryable: true,
    });
    const report = await run();
    expect(report.counters).toEqual({ added: 3, updated: 0, deleted: 0, unchanged: 0, failed: 2 });
    expect(report.errors.map((e) => e.location)).toEqual(['mem:bug:BUG-3', 'mem:bug:BUG-4']);
    expect(store.allRuns().at(-1)?.status).toBe('succeeded');
    embedder.failAt = undefined;
    expect((await run()).counters).toMatchObject({ added: 2, unchanged: 3 });
  });

  it('si la ingesta tiene errores, no se borra ningún documento', async () => {
    const { source, run } = setup(3);
    await run();
    source.docs.delete('BUG-1');
    source.errors = [{ location: 'bugs/roto.md', reason: 'front-matter inválido' }];
    const report = await run();
    expect(report.counters).toMatchObject({ deleted: 0, failed: 1 });
    expect(report.deletionsSkipped).toContain('errores');
  });
});

describe('indexProject: freno contra borrados masivos', () => {
  it('fuente vacía: aborta sin borrar ni escribir nada', async () => {
    const { source, store, run } = setup(5);
    await run();
    source.docs.clear();
    await expect(run()).rejects.toMatchObject({
      code: 'MASS_DELETE_BLOCKED',
      violations: [{ sourceType: 'bug', toDelete: 5, indexed: 5 }],
      message: expect.stringContaining('--allow-mass-delete'),
    });
    expect((await store.stats('mem')).documents).toBe(5);
    expect(store.allRuns().at(-1)?.status).toBe('failed');
  });

  it('fuente que devuelve la mitad: aborta, y no aplica tampoco las altas ni los cambios', async () => {
    const { source, store, run } = setup(6);
    await run();
    for (const id of ['BUG-1', 'BUG-2', 'BUG-3']) source.docs.delete(id);
    source.set('BUG-4', 'Cambiado');
    source.set('BUG-9', 'Nuevo');
    await expect(run()).rejects.toMatchObject({
      code: 'MASS_DELETE_BLOCKED',
      violations: [{ sourceType: 'bug', toDelete: 3, indexed: 6 }],
    });
    expect((await store.stats('mem')).documents).toBe(6);
    expect((await store.getDocumentHashes('mem')).has('mem:bug:BUG-9')).toBe(false);
  });

  it('con --allow-mass-delete borra lo que falta', async () => {
    const { source, store, run } = setup(4);
    await run();
    source.docs.clear();
    source.set('BUG-9', 'Único');
    const report = await run({ allowMassDelete: true });
    expect(report.counters).toMatchObject({ added: 1, deleted: 4 });
    expect((await store.stats('mem')).documents).toBe(1);
  });

  it('el umbral es configurable y por debajo de él se borra normalmente', async () => {
    const { source, run } = setup(5);
    await run();
    source.docs.delete('BUG-1');
    source.docs.delete('BUG-2');
    const p = project({ store: { maxDeleteRatio: 0.5 } });
    expect((await run({}, p)).counters.deleted).toBe(2);
  });
});

describe('indexProject: fuente desaparecida (regresión)', () => {
  it('si la carpeta de una fuente no existe, no se borra nada del índice', async () => {
    const { store, run } = setup(3);
    await run();
    // Sin conector inyectado, el conector real apunta a una carpeta que no existe.
    const report = await indexProject(project(), {
      store,
      embedder: new FlakyEmbedder(),
      chunker: new FakeChunker(),
    });
    expect(report.counters).toEqual({ added: 0, updated: 0, deleted: 0, unchanged: 0, failed: 1 });
    expect(report.errors[0]?.reason).toBe('la carpeta de la fuente no existe');
    expect(report.deletionsSkipped).toContain('errores');
    expect((await store.stats('mem')).documents).toBe(3);
  });
});

describe('indexProject: modelos, reindexación, --since y concurrencia', () => {
  it('cambiar de modelo sin reindex falla con un mensaje claro; con reindex reconstruye', async () => {
    const { source, store, run } = setup(3);
    await run();
    const other = new FlakyEmbedder(16, 'otro:modelo@16');
    await expect(run({ embedder: other })).rejects.toMatchObject({
      code: 'INDEX_MODEL_MISMATCH',
      message: expect.stringContaining('--reindex'),
    });
    const rebuilt = await run({ embedder: other, reindex: true });
    expect(rebuilt.counters.added).toBe(3);
    expect(await store.getIndexMeta('mem')).toEqual({
      embeddingModel: 'otro:modelo@16',
      dimensions: 16,
    });
    expect((await store.stats('mem')).embeddingModels).toEqual(['otro:modelo@16']);
    expect(store.allRuns().at(-1)?.reindex).toBe(true);
    expect(source.docs.size).toBe(3);
  });

  it('--since solo procesa lo actualizado desde la fecha y no borra nada', async () => {
    const { source, run } = setup(0);
    source.set('BUG-1', 'Viejo', { metadata: { updated: '2026-01-01' } });
    source.set('BUG-2', 'Nuevo', { metadata: { updated: '2026-11-20' } });
    source.set('BUG-3', 'Sin fecha');
    const report = await run({ since: new Date('2026-11-01') });
    expect(report.counters).toEqual({ added: 2, updated: 0, deleted: 0, unchanged: 1, failed: 0 });
    expect(report.deletionsSkipped).toContain('--since');
  });

  it('dos indexaciones simultáneas: la segunda falla con INDEX_LOCKED', async () => {
    const { run } = setup(4);
    const results = await Promise.allSettled([run(), run()]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.status === 'rejected' && rejected.reason).toMatchObject({
      code: 'INDEX_LOCKED',
    });
  });

  it('contextualiza solo los tipos configurados', async () => {
    const { store, run } = setup(2);
    const ctx = new FakeContextualizer();
    await run(
      { contextualizer: ctx },
      project({ llm: { provider: 'fake' }, chunking: { bug: { contextualize: true } } }),
    );
    expect(ctx.calls).toBe(2);
    const hits = await store.searchLexical('mem', 'Documento', { topK: 10 });
    expect(hits.length).toBeGreaterThan(0);
  });
});

describe('indexProject: IDs referenciados y versión del pipeline (etapa 6)', () => {
  const withCanonical = (extra: Record<string, unknown> = {}) =>
    project({
      ids: {
        patterns: [
          { pattern: String.raw`\b[A-Z][A-Z0-9]{1,9}-\d+\b` },
          { pattern: String.raw`#(\d+)\b`, canonical: 'BUG-$1' },
        ],
      },
      ...extra,
    });

  it('cada chunk guarda sus IDs canónicos y la búsqueda por ID pone primero el propio documento', async () => {
    const source = new MutableSource();
    source.set('BUG-231', 'Doble clic duplica la transferencia.');
    source.set('BUG-7', 'Parecido a #231.\n\nAfecta a TC-45.', { metadata: { related: ['US-8'] } });
    const store = new InMemoryVectorStore();
    await indexProject(withCanonical(), {
      store,
      embedder: new FakeEmbedder({ dimensions: 8 }),
      chunker: new FakeChunker(),
      ingest: { connectors: { bugs: source } },
    });

    const hits = await store.searchIds('mem', ['BUG-231'], { topK: 10 });
    expect(hits.map((h) => [h.chunk.id.split('#')[0], h.score])).toEqual([
      ['mem:bug:BUG-231', 11],
      ['mem:bug:BUG-7', 1],
    ]);
    const bug7 = await store.searchIds('mem', ['BUG-7'], { topK: 10 });
    expect(bug7.map((h) => h.chunk.refIds)).toEqual([
      ['BUG-231', 'BUG-7', 'US-8'],
      ['BUG-7', 'TC-45', 'US-8'],
    ]);
  });

  it('cambiar un patrón de ID en project.yaml reprocesa los documentos aunque su contenido no cambie', async () => {
    const { run } = setup(3);
    expect((await run({}, withCanonical())).counters.added).toBe(3);
    expect((await run({}, withCanonical())).counters.unchanged).toBe(3);

    const changed = withCanonical({
      ids: { patterns: [{ pattern: String.raw`#(\d+)\b`, canonical: 'TICKET-$1' }] },
    });
    expect((await run({}, changed)).counters).toEqual({
      added: 0,
      updated: 3,
      deleted: 0,
      unchanged: 0,
      failed: 0,
    });
    expect((await run({}, changed)).counters.unchanged).toBe(3);
  });

  it('cambiar la versión del código de chunking también reprocesa', async () => {
    const { run } = setup(2);
    await run();
    class ChunkerV2 extends FakeChunker {
      override readonly version = 'fake-chunk-v2';
    }
    expect((await run({ chunker: new ChunkerV2() })).counters.updated).toBe(2);
  });

  it('la versión depende solo de lo que afecta al tipo: chunking de bug no cambia la de test_case', () => {
    const base = withCanonical().config;
    const other = withCanonical({ chunking: { bug: { maxTokens: 300 } } }).config;
    const chunker = new FakeChunker();
    expect(pipelineVersion(other, 'bug', chunker)).not.toBe(pipelineVersion(base, 'bug', chunker));
    expect(pipelineVersion(other, 'test_case', chunker)).toBe(
      pipelineVersion(base, 'test_case', chunker),
    );
    // La contextualización solo cuenta si el tipo la tiene activada.
    const ctx = new FakeContextualizer();
    expect(pipelineVersion(base, 'bug', chunker, ctx)).toBe(pipelineVersion(base, 'bug', chunker));
  });
});
