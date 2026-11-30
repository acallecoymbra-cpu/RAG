import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { FakeEmbedder, InMemoryVectorStore } from '@qakb/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { run, type CliContext, type CliIO, type StoreHandle } from './run.js';

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const DB = 'postgres://u:p@h:5432/d';
const fake = () => new FakeEmbedder({ dimensions: 1024, modelId: 'voyage:voyage-4@1024' });

function io(): CliIO & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return { outLines, errLines, out: (l) => outLines.push(l), err: (l) => errLines.push(l) };
}

const textOf = (r: { content?: unknown }) =>
  ((r.content ?? []) as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n');

/**
 * `qakb mcp` con almacén en memoria y transporte en memoria: la raíz de composición real (entorno,
 * proyectos permitidos, adaptadores, modo degradado, ciclo de vida) sin Postgres ni stdio. El
 * servidor compilado por stdio se prueba en `mcp.int.test.ts`.
 */
describe('qakb mcp (raíz de composición)', () => {
  let dir: string;
  const store = new InMemoryVectorStore();
  let closedPools = 0;
  const poolSizes: (number | undefined)[] = [];
  const handle = (): StoreHandle => ({
    store,
    health: () =>
      Promise.resolve({ extensions: { vector: '0.8.7', unaccent: '1.1' }, missingTables: [] }),
    close: () => {
      closedPools++;
      return Promise.resolve();
    },
  });

  beforeAll(async () => {
    // Dos proyectos en disco y en el índice: demo-bank (permitido) y secreto (NO permitido).
    dir = mkdtempSync(join(tmpdir(), 'qakb-mcp-'));
    for (const id of ['demo-bank', 'secreto']) {
      cpSync(join(repoRoot, 'projects', 'demo-bank'), join(dir, id), { recursive: true });
      const yaml = readFileSync(join(dir, id, 'project.yaml'), 'utf8');
      writeFileSync(join(dir, id, 'project.yaml'), yaml.replace('id: demo-bank', `id: ${id}`));
      const code = await run(
        ['ingest', '--project', id],
        { DATABASE_URL: DB, VOYAGE_API_KEY: 'k' },
        io(),
        { projectsDir: dir, openStore: handle, embedderFactory: fake },
      );
      expect(code).toBe(0);
    }
  }, 60_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  /** Arranca `qakb mcp` y conecta el cliente oficial del SDK. */
  async function start(env: Record<string, string>, args: string[] = []) {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const logs: Record<string, unknown>[] = [];
    const signals = new EventEmitter();
    const t = io();
    const ctx: CliContext = {
      projectsDir: dir,
      openStore: (_url, options) => {
        poolSizes.push(options?.poolSize);
        return handle();
      },
      embedderFactory: fake,
      mcpTransport: serverSide,
      mcpLogDestination: { write: (line: string) => logs.push(JSON.parse(line) as never) },
      signals,
    };
    const exit = run(['mcp', ...args], { DATABASE_URL: DB, ...env }, t, ctx);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientSide);
    return { client, exit, logs, signals, t };
  }

  const allow = { QAKB_MCP_PROJECTS: 'demo-bank', QAKB_DEFAULT_PROJECT: 'demo-bank' };

  it('sin VOYAGE_API_KEY arranca degradado, busca con léxica + ID y cierra limpio al cerrar el cliente', async () => {
    const before = closedPools;
    const { client, exit, logs, t } = await start(allow, ['--pool-size', '3']);
    const summary = await client.callTool({ name: 'project_summary', arguments: {} });
    expect(summary.structuredContent).toMatchObject({
      project: 'demo-bank',
      availableProjects: ['demo-bank'],
      degraded: true,
      indexed: true,
      documents: 97,
    });
    expect((summary.structuredContent as { vias: unknown[] }).vias).toContainEqual({
      via: 'vector',
      available: false,
      reason: 'falta VOYAGE_API_KEY',
    });

    const r = await client.callTool({
      name: 'search_knowledge',
      arguments: { query: 'transferencia de ana.perez@example.com, ver #231 y TC-45' },
    });
    expect(r.isError).toBeFalsy();
    const sc = r.structuredContent as {
      ids: string[];
      results: { externalId: string }[];
      query: string;
    };
    expect(sc.ids).toEqual(['BUG-231', 'TC-45']);
    expect(
      sc.results
        .map((x) => x.externalId)
        .slice(0, 2)
        .sort(),
    ).toEqual(['BUG-231', 'TC-45']);
    expect(sc.query).not.toContain('ana.perez');
    expect(textOf(r)).toContain('Búsqueda PARCIAL');

    await client.close();
    expect(await exit).toBe(0);
    expect(closedPools).toBe(before + 1);
    expect(poolSizes.at(-1)).toBe(3);
    expect(t.outLines).toEqual([]);
    expect(logs[0]).toMatchObject({
      msg: 'servidor MCP team-knowledge listo (stdio)',
      poolSize: 3,
    });
    expect(logs.at(-1)).toMatchObject({ msg: 'servidor MCP cerrado: conexión y pool liberados' });
    const calls = logs.filter((l) => l['msg'] === 'mcp tool call');
    expect(calls.map((l) => l['tool'])).toEqual(['project_summary', 'search_knowledge']);
    expect(JSON.stringify(logs)).not.toContain('ana.perez');
  });

  it('aislamiento: «secreto» existe (disco e índice) pero no está permitido; mismo error que uno inexistente', async () => {
    const { client, exit } = await start(allow);
    const call = (project: string) =>
      client.callTool({ name: 'get_document', arguments: { externalId: 'RN-001', project } });
    const hidden = await call('secreto');
    const missing = await call('no-existe');
    expect(textOf(hidden)).toBe('Proyecto no disponible.');
    expect(hidden).toEqual(missing);
    // El mismo documento sí se lee en el proyecto permitido.
    const allowed = await call('demo-bank');
    expect((allowed.structuredContent as { documents: unknown[] }).documents).toHaveLength(1);
    await client.close();
    expect(await exit).toBe(0);
  });

  it('SIGTERM cierra la conexión y el pool', async () => {
    const before = closedPools;
    const { client, exit, signals, logs } = await start(allow);
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);
    expect(closedPools).toBe(before + 1);
    expect(logs.at(-1)).toMatchObject({ reason: 'SIGTERM' });
    await client.close();
  });

  it('errores de arranque claros (a stderr, sin abrir el pool)', async () => {
    const before = poolSizes.length;
    const cases: [Record<string, string>, string[], string][] = [
      [{}, [], 'QAKB_MCP_PROJECTS: es obligatoria'],
      [
        { QAKB_MCP_PROJECTS: 'demo-bank', QAKB_DEFAULT_PROJECT: 'secreto' },
        [],
        'QAKB_DEFAULT_PROJECT: debe ser uno de',
      ],
      [
        { QAKB_MCP_PROJECTS: 'demo-bank,no-existe', QAKB_DEFAULT_PROJECT: 'demo-bank' },
        [],
        'no-existe',
      ],
      [allow, ['--pool-size', '0'], '--pool-size debe ser un entero entre 1 y 50'],
      [allow, ['--tool-timeout-ms', 'x'], '--tool-timeout-ms debe ser un entero'],
    ];
    for (const [env, args, message] of cases) {
      const t = io();
      const code = await run(['mcp', ...args], { DATABASE_URL: DB, ...env }, t, {
        projectsDir: dir,
        openStore: (_u, o) => (poolSizes.push(o?.poolSize), handle()),
      });
      expect(code, message).toBe(1);
      expect(t.errLines.join('\n')).toContain(message);
      expect(t.outLines).toEqual([]);
    }
    expect(poolSizes.length).toBe(before);
  });

  it('todos los proyectos permitidos deben usar la misma base de datos', async () => {
    const yaml = readFileSync(join(dir, 'secreto', 'project.yaml'), 'utf8');
    const other = join(dir, 'otra-db');
    cpSync(join(dir, 'secreto'), other, { recursive: true });
    writeFileSync(
      join(other, 'project.yaml'),
      `${yaml.replace('id: secreto', 'id: otra-db')}\nstore:\n  databaseUrlEnv: OTRA_DATABASE_URL\n`,
    );
    const t = io();
    const code = await run(
      ['mcp'],
      {
        DATABASE_URL: DB,
        OTRA_DATABASE_URL: 'postgres://x:y@otra:5432/d',
        QAKB_MCP_PROJECTS: 'demo-bank,otra-db',
        QAKB_DEFAULT_PROJECT: 'demo-bank',
      },
      t,
      { projectsDir: dir },
    );
    expect(code).toBe(1);
    expect(t.errLines.join('\n')).toContain('deben usar la misma base de datos');
  });
});

describe('.mcp.json (configuración versionada para clientes MCP)', () => {
  const config = JSON.parse(readFileSync(join(repoRoot, '.mcp.json'), 'utf8')) as {
    mcpServers: Record<string, { type?: string; command: string; args: string[]; env?: object }>;
  };

  it('lanza el servidor compilado con node (no pnpm/npx, que en Windows son shims .cmd)', () => {
    const server = config.mcpServers['team-knowledge'];
    expect(server).toBeDefined();
    expect(server?.type).toBe('stdio');
    expect(server?.command).toBe('node');
    expect(server?.args).toEqual(['apps/cli/dist/main.js', 'mcp']);
    // La ruta es la salida de `pnpm build` de apps/cli (rootDir src → outDir dist).
    expect(existsSync(join(repoRoot, 'apps', 'cli', 'src', 'main.ts'))).toBe(true);
  });

  it('no contiene secretos: las claves y la base de datos salen del entorno o de .env', () => {
    const text = JSON.stringify(config);
    expect(text).not.toMatch(/API_KEY|TOKEN|SECRET|PASSWORD|postgres(ql)?:\/\//i);
  });
});
