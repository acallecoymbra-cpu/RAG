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

  it('se puede revertir y volver a aplicar', async () => {
    await migrate('down', 1);
    const after = await client.query("SELECT 1 FROM pg_extension WHERE extname = 'vector'");
    expect(after.rowCount).toBe(0);
    expect((await migrate('up')).length).toBe(1);
  });
});
