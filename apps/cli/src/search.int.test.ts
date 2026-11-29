import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createIdExtractor, loadProjectConfig, type Embedder } from '@qakb/core';
import { FakeEmbedder } from '@qakb/core/testing';
import { retrieve, settingsFromConfig } from '@qakb/retrieval';
import { PgVectorStore } from '@qakb/store';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { run, type CliContext, type CliIO } from './run.js';

/**
 * Criterios de aceptación de la etapa 6 sobre Postgres + pgvector REAL (testcontainers): búsqueda
 * híbrida de punta a punta con FakeEmbedder (sin red), mini golden set, aislamiento entre
 * proyectos, exclusión de deprecated y degradación si el embedder falla.
 */
const repoRoot = join(import.meta.dirname, '..', '..', '..');
const image = /^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m.exec(
  readFileSync(join(repoRoot, 'infra', 'docker-compose.yml'), 'utf8'),
)?.[1];

interface GoldenQuery {
  id: string;
  query: string;
  expect?: string[];
  first?: string;
  absent?: string[];
}
const golden = parseYaml(
  readFileSync(join(repoRoot, 'projects', 'demo-bank', 'golden', 'mini.yaml'), 'utf8'),
) as { topK: number; queries: GoldenQuery[] };

function io(): CliIO & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return { outLines, errLines, out: (l) => outLines.push(l), err: (l) => errLines.push(l) };
}

describe('qakb search sobre Postgres real (etapa 6)', () => {
  let container: StartedPostgreSqlContainer;
  let dir: string;
  let url: string;
  const embedder = new FakeEmbedder({ dimensions: 64 });
  const ctx = (extra: Partial<CliContext> = {}): CliContext => ({
    projectsDir: dir,
    embedderFactory: () => embedder,
    ...extra,
  });
  const env = () => ({ DATABASE_URL: url });
  const search = async (project: string, ...args: string[]) => {
    const t = io();
    const code = await run(['search', '--project', project, ...args], env(), t, ctx());
    return { code, out: t.outLines.join('\n'), err: t.errLines.join('\n') };
  };

  /** Copia demo-bank como `id` con FakeEmbedder (64 dimensiones). */
  function copyDemo(id: string): void {
    mkdirSync(join(dir, id), { recursive: true });
    cpSync(join(repoRoot, 'projects', 'demo-bank', 'corpus'), join(dir, id, 'corpus'), {
      recursive: true,
    });
    const yaml = readFileSync(join(repoRoot, 'projects', 'demo-bank', 'project.yaml'), 'utf8')
      .replace('id: demo-bank', `id: ${id}`)
      .replace(
        /embedder:\n {2}provider: voyage\n {2}model: voyage-4\n {2}dimensions: 1024\n/,
        'embedder: { provider: fake, dimensions: 64 }\n',
      );
    expect(yaml).toContain('provider: fake');
    writeFileSync(join(dir, id, 'project.yaml'), yaml);
  }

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
    dir = mkdtempSync(join(tmpdir(), 'qakb-search-'));
    copyDemo('demo');
    // Segundo proyecto en la MISMA base: solo la carpeta de bugs, con un bug propio.
    copyDemo('otro');
    // Sin reglas de negocio (carpeta vacía: una carpeta inexistente sería un error de la fuente).
    rmSync(join(dir, 'otro', 'corpus', 'business-rules'), { recursive: true });
    mkdirSync(join(dir, 'otro', 'corpus', 'business-rules'));
    writeFileSync(
      join(dir, 'otro', 'corpus', 'bugs', 'BUG-900.md'),
      '---\nid: BUG-900\ntitle: Solo del proyecto otro\nstatus: open\n---\n\nLímite diario exclusivo del proyecto otro.\n',
    );
    for (const id of ['demo', 'otro']) {
      const t = io();
      expect(await run(['ingest', '--project', id], env(), t, ctx()), t.errLines.join('\n')).toBe(
        0,
      );
    }
  });

  afterAll(async () => {
    await container?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  describe('mini golden set (vías léxica y por ID, FakeEmbedder)', () => {
    let store: PgVectorStore;
    beforeAll(() => {
      store = PgVectorStore.fromUrl(url);
    });
    afterAll(async () => {
      await store.close();
    });

    it.each(golden.queries.map((q) => [q.id, q] as const))('%s', async (_id, q) => {
      const { config } = loadProjectConfig({
        projectId: 'demo',
        projectsDir: dir,
        env: {},
        profile: 'dev',
      });
      const result = await retrieve(
        { store, embedder, ids: createIdExtractor(config.ids.patterns) },
        {
          projectId: 'demo',
          query: q.query,
          settings: { ...settingsFromConfig(config), topK: golden.topK },
        },
      );
      const found = result.results.map((r) => r.document?.externalId);
      expect(result.degraded).toEqual([]);
      for (const id of q.expect ?? []) expect(found, `${q.id}: falta ${id}`).toContain(id);
      for (const id of q.absent ?? []) expect(found, `${q.id}: sobra ${id}`).not.toContain(id);
      if (q.first) expect(found[0]).toBe(q.first);
    });
  });

  it('qakb search imprime el contexto delimitado, con citas y resumen de tipos', async () => {
    const { code, out } = await search('demo', 'límite diario de transferencias');
    expect(code).toBe(0);
    expect(out).toContain('Contexto recuperado para: «límite diario de transferencias»');
    expect(out).toMatch(/Tipos encontrados: .*business_rule \(\d+\)/);
    expect(out).toMatch(/<<<DATOS_NO_CONFIABLES nonce=[0-9a-f]{24} n=1>>>/);
    expect(out).toMatch(/\[\d+\] RN-001 · Límite diario de transferencias · business_rule/);
    // RN-001 menciona «RN-001-V1» en su texto; lo que no puede aparecer es la regla obsoleta citada.
    expect(out).not.toMatch(/\] RN-001-V1 ·/);
  });

  it('--explain muestra las vías, la fusión y el postproceso', async () => {
    const { out } = await search('demo', '#231', '--explain');
    expect(out).toContain('--- explain ---');
    expect(out).toContain('IDs de la consulta: BUG-231');
    expect(out).toMatch(/Candidatos: id \d+ · léxica \d+ · vectorial \d+ → fusionados \d+/);
    expect(out).toMatch(/ {2}1\. BUG-231 +bug +vías id/);
  });

  it('--include-deprecated recupera la versión obsoleta; los filtros de tipo se aplican', async () => {
    const withOld = await search('demo', 'límite diario', '--include-deprecated', '--top-k', '20');
    expect(withOld.out).toMatch(/\] RN-001-V1 ·/);
    const onlyBugs = await search('demo', 'transferencia', '--type', 'bug', '--explain');
    const types = [...onlyBugs.out.matchAll(/^ +\d+\. \S+ +(\S+)/gm)].map((m) => m[1]);
    expect(types.length).toBeGreaterThan(0);
    expect(new Set(types)).toEqual(new Set(['bug']));
  });

  it('aislamiento: dos proyectos en la misma base nunca se mezclan', async () => {
    const demo = await search('demo', 'Límite diario exclusivo del proyecto otro', '--explain');
    expect(demo.out).not.toContain('BUG-900');
    const otro = await search('otro', 'exclusivo del proyecto otro', '--explain');
    expect(otro.out).toContain('BUG-900');
    // otro no tiene reglas de negocio: ninguna regla (de demo) puede aparecer citada, ni siquiera
    // buscando su ID exacto (sus stories sí mencionan RN-001 en el texto).
    const rule = await search('otro', 'RN-001 límite diario', '--explain', '--top-k', '50');
    expect(rule.out).not.toMatch(/· business_rule/);
    expect(rule.out).not.toMatch(/^ +\d+\. RN-001 /m);
  });

  it('si el embedder falla, devuelve léxico + ID y lo indica en la salida y en el log', async () => {
    const broken: Embedder = {
      modelId: embedder.modelId,
      dimensions: 64,
      embed: () => Promise.reject(new Error('embedder caído')),
    };
    const t = io();
    const code = await run(
      ['search', '--project', 'demo', 'doble clic #231'],
      env(),
      t,
      ctx({ embedderFactory: () => broken }),
    );
    expect(code).toBe(0);
    const out = t.outLines.join('\n');
    expect(out).toContain('Búsqueda PARCIAL; vías no disponibles: vector (embedder caído).');
    expect(out).toContain('BUG-231');
    expect(t.errLines.join('\n')).toContain('recuperación degradada');
  });

  it('un proyecto sin indexar o con otro modelo falla con un mensaje claro', async () => {
    copyDemo('vacio');
    const empty = await search('vacio', 'algo');
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('no está indexado: ejecuta qakb ingest --project vacio');
    const t = io();
    const other = new FakeEmbedder({ dimensions: 32 });
    const code = await run(
      ['search', '--project', 'demo', 'algo'],
      env(),
      t,
      ctx({ embedderFactory: () => other }),
    );
    expect(code).toBe(1);
    expect(t.errLines.join('\n')).toContain('INDEX_MODEL_MISMATCH');
  });
});
