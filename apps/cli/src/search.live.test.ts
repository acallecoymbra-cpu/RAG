import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createIdExtractor, loadProjectConfig } from '@qakb/core';
import { createEmbedder } from '@qakb/embeddings';
import { retrieve, settingsFromConfig } from '@qakb/retrieval';
import { PgVectorStore } from '@qakb/store';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { run, type CliIO } from './run.js';

/**
 * Aceptación de la etapa 6 con un embedder REAL y local (runbook docs/runbooks/embedder-local.md):
 * Ollama con un modelo multilingüe (`bge-m3`, 1024 dimensiones por defecto). Sin red externa ni
 * claves. Proyecto propio (`live-demo`) en un Postgres propio (testcontainers).
 *
 * Variables: QAKB_LIVE_OLLAMA_URL (obligatoria para ejecutarlo; p. ej. http://localhost:11434),
 * QAKB_LIVE_OLLAMA_MODEL (por defecto bge-m3) y QAKB_LIVE_OLLAMA_DIMENSIONS (por defecto 1024).
 * Sin QAKB_LIVE_OLLAMA_URL el test se SALTA de forma explícita: lo indica el nombre del test.
 */
const ollamaUrl = process.env['QAKB_LIVE_OLLAMA_URL'];
const model = process.env['QAKB_LIVE_OLLAMA_MODEL'] ?? 'bge-m3';
const dimensions = Number(process.env['QAKB_LIVE_OLLAMA_DIMENSIONS'] ?? '1024');
const repoRoot = join(import.meta.dirname, '..', '..', '..');
const image = /^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m.exec(
  readFileSync(join(repoRoot, 'infra', 'docker-compose.yml'), 'utf8'),
)?.[1];

const io = (): CliIO & { lines: string[] } => {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l), err: (l) => lines.push(l) };
};

/** User story de transferencia SIN IDs: solo la vía semántica (y la léxica) pueden resolverla. */
const STORY =
  'Como cliente quiero transferir dinero a la cuenta de otra persona indicando su IBAN, sin ' +
  'superar el máximo permitido por día y sin que se cobre dos veces si pulso el botón repetidamente.';

describe.skipIf(!ollamaUrl)(
  `embedder real local (Ollama ${model}, ${dimensions} dimensiones)${ollamaUrl ? '' : ' — OMITIDO: define QAKB_LIVE_OLLAMA_URL'}`,
  () => {
    let container: StartedPostgreSqlContainer;
    let dir: string;
    let url: string;
    const embedderConfig = {
      provider: 'local' as const,
      baseUrl: ollamaUrl ?? 'http://localhost:11434',
      model,
      dimensions,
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
      dir = mkdtempSync(join(tmpdir(), 'qakb-live-'));
      mkdirSync(join(dir, 'live-demo'), { recursive: true });
      cpSync(join(repoRoot, 'projects', 'demo-bank', 'corpus'), join(dir, 'live-demo', 'corpus'), {
        recursive: true,
      });
      const yaml = readFileSync(join(repoRoot, 'projects', 'demo-bank', 'project.yaml'), 'utf8')
        .replace('id: demo-bank', 'id: live-demo')
        .replace(
          /embedder:\n {2}provider: voyage\n {2}model: voyage-4\n {2}dimensions: 1024\n/,
          `embedder: { provider: local, baseUrl: '${embedderConfig.baseUrl}', model: '${model}', dimensions: ${dimensions}, batchSize: 16 }\n`,
        );
      expect(yaml).toContain('provider: local');
      writeFileSync(join(dir, 'live-demo', 'project.yaml'), yaml);
    }, 600_000);

    afterAll(async () => {
      await container?.stop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it('la dimensión real del modelo es la configurada', async () => {
      const [vector] = await createEmbedder(embedderConfig, {}).embed(['límite diario'], 'query');
      expect(vector).toHaveLength(dimensions);
    });

    it('indexa demo-bank con el modelo real', async () => {
      const t = io();
      const code = await run(['ingest', '--project', 'live-demo'], { DATABASE_URL: url }, t, {
        projectsDir: dir,
      });
      expect(code, t.lines.join('\n')).toBe(0);
      expect(t.lines[1]).toMatch(/^ {2}añadidos \d+ · actualizados 0 · borrados 0/);
    }, 600_000);

    it('la story de transferencia (sin IDs) recupera la regla del límite diario, BUG-231 y TC-45', async () => {
      const { config } = loadProjectConfig({
        projectId: 'live-demo',
        projectsDir: dir,
        env: {},
        profile: 'dev',
      });
      const store = PgVectorStore.fromUrl(url);
      try {
        const result = await retrieve(
          {
            store,
            embedder: createEmbedder(config.embedder, {}),
            ids: createIdExtractor(config.ids.patterns),
          },
          { projectId: 'live-demo', query: STORY, settings: settingsFromConfig(config) },
        );
        const found = result.results.map((r) => r.document?.externalId);
        console.info(`[live] top ${found.length}: ${found.join(', ')}`);
        // Diagnóstico: posición de cada documento esperado en cada vía y en la fusión.
        for (const id of ['RN-001', 'BUG-231', 'TC-45']) {
          const pos = (list: readonly { document?: { externalId: string } | undefined }[]) =>
            list.findIndex((r) => r.document?.externalId === id) + 1 || '-';
          const c = result.explain.candidates;
          console.info(
            `[live] ${id}: vectorial ${pos(c.vector)} · léxica ${pos(c.lexical)} · fusión ${pos(result.explain.fused)}`,
          );
        }
        // Salida real de `qakb search --explain` (para el informe; no cambia las aserciones).
        const t = io();
        await run(
          ['search', '--project', 'live-demo', STORY, '--explain'],
          { DATABASE_URL: url },
          t,
          { projectsDir: dir },
        );
        const explain = t.lines.join('\n').split('--- explain ---')[1] ?? '';
        console.info(`[live] --explain${explain}`);
        expect(result.ids).toEqual([]);
        expect(result.degraded).toEqual([]);
        expect(result.explain.candidates.vector.length).toBeGreaterThan(0);
        expect(found).toEqual(expect.arrayContaining(['RN-001', 'BUG-231', 'TC-45']));
      } finally {
        await store.close();
      }
    }, 300_000);
  },
);
