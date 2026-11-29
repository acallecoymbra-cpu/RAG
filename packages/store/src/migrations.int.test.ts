import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { runner } from 'node-pg-migrate';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const migrationsDir = join(repoRoot, 'infra', 'migrations');

/** El tag de la imagen se lee de docker-compose.yml, la única fuente de verdad. */
function composeImage(): string {
  const compose = readFileSync(join(repoRoot, 'infra', 'docker-compose.yml'), 'utf8');
  const image = compose.match(/^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m)?.[1];
  if (!image) throw new Error('No se encontró la imagen de pgvector en infra/docker-compose.yml');
  return image;
}

describe('migraciones SQL (Postgres + pgvector real en contenedor)', () => {
  let container: StartedPostgreSqlContainer;
  let client: pg.Client;

  const migrate = (direction: 'up' | 'down', count = Infinity) =>
    runner({
      databaseUrl: container.getConnectionUri(),
      dir: migrationsDir,
      migrationsTable: 'pgmigrations',
      direction,
      count,
      checkOrder: true,
      log: () => undefined,
    });

  beforeAll(async () => {
    container = await new PostgreSqlContainer(composeImage()).start();
    client = new pg.Client({ connectionString: container.getConnectionUri() });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
    await container?.stop();
  });

  it('crea las extensiones vector y unaccent', async () => {
    const applied = await migrate('up');
    expect(applied.length).toBeGreaterThan(0);

    const { rows } = await client.query<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname IN ('vector', 'unaccent') ORDER BY extname",
    );
    expect(rows.map((r) => r.extname)).toEqual(['unaccent', 'vector']);
  });

  it('las extensiones funcionan', async () => {
    const accent = await client.query<{ v: string }>("SELECT unaccent('Canción Ñandú') AS v");
    expect(accent.rows[0]?.v).toBe('Cancion Nandu');

    const distance = await client.query<{ d: number }>(
      "SELECT '[1,0,0]'::vector <=> '[0,1,0]'::vector AS d",
    );
    expect(distance.rows[0]?.d).toBeCloseTo(1, 6);
  });

  it('es idempotente: una segunda ejecución no aplica nada', async () => {
    expect(await migrate('up')).toEqual([]);
  });

  it('crea el esquema del índice (0002) con la columna tsv generada', async () => {
    const tables = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'
         AND table_name IN ('documents', 'chunks', 'index_runs', 'project_index_meta') ORDER BY 1`,
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual([
      'chunks',
      'documents',
      'index_runs',
      'project_index_meta',
    ]);
    const unaccented = await client.query<{ v: string }>("SELECT qakb_unaccent('Límite') AS v");
    expect(unaccented.rows[0]?.v).toBe('Limite');
  });

  it('crea ref_ids con índice GIN y pipeline_version (0003)', async () => {
    const cols = await client.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE (table_name, column_name) IN (('chunks', 'ref_ids'), ('documents', 'pipeline_version'))
        ORDER BY 1`,
    );
    expect(cols.rows).toEqual([
      { table_name: 'chunks', column_name: 'ref_ids', data_type: 'ARRAY' },
      { table_name: 'documents', column_name: 'pipeline_version', data_type: 'text' },
    ]);
    const idx = await client.query("SELECT 1 FROM pg_indexes WHERE indexname = 'chunks_ref_ids'");
    expect(idx.rowCount).toBe(1);
  });

  it('down deshace una migración cada vez; down de todo y up vuelven al estado completo', async () => {
    const refIds = () =>
      client.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name = 'chunks' AND column_name = 'ref_ids'",
      );
    await migrate('down', 1);
    expect((await refIds()).rowCount).toBe(0);
    const chunks = await client.query("SELECT to_regclass('public.chunks') AS t");
    expect(chunks.rows[0]).toEqual({ t: 'chunks' });

    await migrate('down', 1);
    const noTables = await client.query("SELECT to_regclass('public.chunks') AS t");
    expect(noTables.rows[0]).toEqual({ t: null });
    const vector = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
    expect(vector.rowCount).toBe(1);

    await migrate('down', Infinity);
    const after = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
    expect(after.rowCount).toBe(0);
    expect((await migrate('up')).length).toBe(3);
    expect((await refIds()).rowCount).toBe(1);
  });
});
