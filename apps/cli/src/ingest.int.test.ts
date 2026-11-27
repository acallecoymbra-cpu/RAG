import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { CallOptions, Embedder, EmbeddingInputType } from '@qakb/core';
import { FakeEmbedder } from '@qakb/core/testing';
import { PgVectorStore } from '@qakb/store';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { run, type CliContext, type CliIO } from './run.js';

/**
 * Criterios de aceptación de la etapa 5, de punta a punta: CLI → ingesta → chunking → embeddings
 * (FakeEmbedder) → PgVectorStore sobre Postgres + pgvector REAL (testcontainers).
 */
const repoRoot = join(import.meta.dirname, '..', '..', '..');
const image = /^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m.exec(
  readFileSync(join(repoRoot, 'infra', 'docker-compose.yml'), 'utf8'),
)?.[1];

function io(): CliIO & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return { outLines, errLines, out: (l) => outLines.push(l), err: (l) => errLines.push(l) };
}

/** Embedder falso que puede simular una caída en la llamada `failAt`. */
class CrashingEmbedder implements Embedder {
  private readonly inner = new FakeEmbedder({ dimensions: 64 });
  calls = 0;
  failAt: number | undefined;
  readonly modelId = this.inner.modelId;
  readonly dimensions = 64;
  async embed(texts: readonly string[], type: EmbeddingInputType, options?: CallOptions) {
    this.calls++;
    if (this.calls === this.failAt) throw new Error('caída simulada a mitad de la ingesta');
    return this.inner.embed(texts, type, options);
  }
}

describe('qakb ingest + doctor sobre Postgres real', () => {
  let container: StartedPostgreSqlContainer;
  let dir: string;
  let url: string;
  const embedder = new CrashingEmbedder();
  const corpus = () => join(dir, 'demo', 'corpus');

  const ctx = (extra: Partial<CliContext> = {}): CliContext => ({
    projectsDir: dir,
    embedderFactory: () => embedder,
    ...extra,
  });
  const env = () => ({ DATABASE_URL: url });
  const ingest = async (...flags: string[]) => {
    const t = io();
    const code = await run(['ingest', '--project', 'demo', ...flags], env(), t, ctx());
    return { code, t, counters: t.outLines[1] ?? t.errLines.join('\n') };
  };

  beforeAll(async () => {
    container = await new PostgreSqlContainer(image ?? '').start();
    url = container.getConnectionUri();
    await runner({
      databaseUrl: url,
      dir: join(repoRoot, 'infra', 'migrations'),
      migrationsTable: 'pgmigrations',
      direction: 'up',
      count: Infinity,
      checkOrder: true,
      log: () => undefined,
    });
    // Proyecto temporal con una COPIA del corpus de demo-bank (los tests lo modifican).
    dir = mkdtempSync(join(tmpdir(), 'qakb-int-'));
    mkdirSync(join(dir, 'demo'), { recursive: true });
    cpSync(join(repoRoot, 'projects', 'demo-bank', 'corpus'), corpus(), { recursive: true });
    const yaml = readFileSync(join(repoRoot, 'projects', 'demo-bank', 'project.yaml'), 'utf8')
      .replace('id: demo-bank', 'id: demo')
      .replace(
        /embedder:\n {2}provider: voyage\n {2}model: voyage-4\n {2}dimensions: 1024\n/,
        'embedder: { provider: fake, dimensions: 64 }\n',
      );
    expect(yaml).toContain('provider: fake');
    writeFileSync(join(dir, 'demo', 'project.yaml'), yaml);
  });

  afterAll(async () => {
    await container?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('1. la primera ingesta indexa todo', async () => {
    const { code, counters } = await ingest();
    expect(code).toBe(0);
    expect(counters).toBe(
      '  añadidos 97 · actualizados 0 · borrados 0 · sin cambios 0 · fallidos 0',
    );
  });

  it('2. la segunda no hace nada', async () => {
    expect((await ingest()).counters).toBe(
      '  añadidos 0 · actualizados 0 · borrados 0 · sin cambios 97 · fallidos 0',
    );
  });

  it('3. modificar un documento actualiza solo ese', async () => {
    const file = join(corpus(), 'bugs', 'BUG-213.md');
    writeFileSync(file, readFileSync(file, 'utf8') + '\nNota añadida en la prueba.\n');
    expect((await ingest()).counters).toBe(
      '  añadidos 0 · actualizados 1 · borrados 0 · sin cambios 96 · fallidos 0',
    );
  });

  it('4. borrar un documento lo elimina del índice', async () => {
    unlinkSync(join(corpus(), 'test-cases', 'TC-54.md'));
    expect((await ingest()).counters).toBe(
      '  añadidos 0 · actualizados 0 · borrados 1 · sin cambios 96 · fallidos 0',
    );
    const store = PgVectorStore.fromUrl(url);
    try {
      expect((await store.getDocumentHashes('demo')).has('demo:test_case:TC-54')).toBe(false);
      expect(
        await store.searchLexical('demo', 'concepto vacío por defecto', { topK: 50 }),
      ).not.toContainEqual(
        expect.objectContaining({
          chunk: expect.objectContaining({ documentId: 'demo:test_case:TC-54' }),
        }),
      );
    } finally {
      await store.close();
    }
  });

  it('5. un fallo a mitad de la ingesta: la siguiente ejecución converge', async () => {
    // Se cambian 40 documentos (3 lotes de 16) y se simula una caída en el segundo lote.
    const cases = readFileSync(
      join(repoRoot, 'projects', 'demo-bank', 'corpus', 'test-cases', 'TC-1.md'),
      'utf8',
    );
    expect(cases).toContain('TC-1');
    const files = ['test-cases', 'user-stories'].flatMap((d) =>
      readdirSync(join(corpus(), d))
        .sort()
        .slice(0, 20)
        .map((f) => join(corpus(), d, f)),
    );
    for (const f of files) writeFileSync(f, readFileSync(f, 'utf8') + '\nCambio masivo.\n');
    embedder.failAt = embedder.calls + 2;
    const t = io();
    await expect(run(['ingest', '--project', 'demo'], env(), t, ctx())).rejects.toThrow(
      'caída simulada',
    );
    embedder.failAt = undefined;

    const store = PgVectorStore.fromUrl(url);
    try {
      expect(await store.lastRun('demo')).toMatchObject({
        status: 'failed',
        counters: { updated: 16 },
      });
    } finally {
      await store.close();
    }
    const resumed = await ingest();
    expect(resumed.counters).toBe(
      '  añadidos 0 · actualizados 24 · borrados 0 · sin cambios 72 · fallidos 0',
    );
    expect((await ingest()).counters).toBe(
      '  añadidos 0 · actualizados 0 · borrados 0 · sin cambios 96 · fallidos 0',
    );
  });

  it('6. cambiar de modelo sin --reindex falla con un mensaje claro; con --reindex reconstruye', async () => {
    const other = new FakeEmbedder({ dimensions: 32, modelId: 'otro:modelo@32' });
    const t = io();
    const code = await run(
      ['ingest', '--project', 'demo'],
      env(),
      t,
      ctx({ embedderFactory: () => other }),
    );
    expect(code).toBe(1);
    expect(t.errLines[0]).toContain(
      "✗ INDEX_MODEL_MISMATCH: El índice del proyecto 'demo' se creó con fake:hash@64 (64 dimensiones)",
    );
    expect(t.errLines[0]).toContain('--reindex');
    // Vuelve al modelo original para el resto de pruebas (reindexación explícita).
    const back = io();
    expect(await run(['ingest', '--project', 'demo', '--reindex'], env(), back, ctx())).toBe(0);
    expect(back.outLines[1]).toBe(
      '  añadidos 96 · actualizados 0 · borrados 0 · sin cambios 0 · fallidos 0',
    );
  });

  it('7. dos ingestas concurrentes: una falla de forma controlada con INDEX_LOCKED', async () => {
    writeFileSync(
      join(corpus(), 'bugs', 'BUG-213.md'),
      readFileSync(join(corpus(), 'bugs', 'BUG-213.md'), 'utf8') + '\nOtra nota.\n',
    );
    const a = io();
    const b = io();
    const codes = await Promise.all([
      run(['ingest', '--project', 'demo'], env(), a, ctx()),
      run(['ingest', '--project', 'demo'], env(), b, ctx()),
    ]);
    expect([...codes].sort()).toEqual([0, 1]);
    const loser = codes[0] === 1 ? a : b;
    expect(loser.errLines[0]).toBe(
      "✗ INDEX_LOCKED: Ya hay una indexación en curso del proyecto 'demo'. Espera a que termine y vuelve a intentarlo.",
    );
  });

  it('8. qakb doctor en verde sobre la base', async () => {
    const t = io();
    const code = await run(['doctor', '--project', 'demo'], env(), t, ctx());
    expect(t.errLines).toEqual([]);
    expect(code).toBe(0);
    expect(t.outLines[2]).toMatch(
      /^✓ Base de datos: conectada; vector 0\.8\.7, unaccent 1\.1; esquema del índice presente\.$/,
    );
    expect(t.outLines[3]).toBe(
      '✓ Índice: fake:hash@64 (64 dimensiones), coincide con la configuración.',
    );
    expect(t.outLines[4]).toMatch(/^ {2}Documentos 96 · chunks \d+$/);
    expect(t.outLines.at(-1)).toMatch(/^✓ Última indexación: succeeded hace 0 min/);
  });
});
