import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { FakeEmbedder } from '@qakb/core/testing';
import { runner } from 'node-pg-migrate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { run, type CliIO } from './run.js';

/**
 * Aceptación de la etapa 7: el servidor COMPILADO (`node apps/cli/dist/main.js mcp`) como proceso
 * hijo por stdio, contra Postgres + pgvector real (testcontainers). Requiere `pnpm build` antes
 * (en CI lo hace el job de integración).
 *
 * - `demo`: embedder `fake` (sin red): las tres vías.
 * - `demo-voyage`: indexado con Voyage (FakeEmbedder con su modelId) pero el hijo NO recibe
 *   VOYAGE_API_KEY: arranca degradado (léxica + ID).
 * El hijo se lanza desde una carpeta SIN `.env` y con un entorno mínimo explícito.
 */
const repoRoot = join(import.meta.dirname, '..', '..', '..');
const mainJs = join(repoRoot, 'apps', 'cli', 'dist', 'main.js');
const image = /^\s*image:\s*(pgvector\/pgvector:\S+)\s*$/m.exec(
  readFileSync(join(repoRoot, 'infra', 'docker-compose.yml'), 'utf8'),
)?.[1];

const io = (): CliIO & { lines: string[] } => {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l), err: (l) => lines.push(l) };
};

interface RpcMessage {
  jsonrpc: string;
  id?: number;
  method?: string;
  result?: Record<string, unknown>;
  error?: unknown;
}

describe('servidor MCP compilado por stdio (proceso hijo, Postgres real)', () => {
  let container: StartedPostgreSqlContainer;
  let dir: string;
  let url: string;

  const childEnv = () => ({
    ...getDefaultEnvironment(),
    DATABASE_URL: url,
    QAKB_MCP_PROJECTS: 'demo,demo-voyage',
    QAKB_DEFAULT_PROJECT: 'demo',
    LOG_LEVEL: 'info',
  });
  const args = () => [mainJs, 'mcp', '--projects-dir', dir, '--max-concurrent', '2'];

  function copyDemo(id: string, embedder?: string): void {
    mkdirSync(join(dir, id), { recursive: true });
    cpSync(join(repoRoot, 'projects', 'demo-bank', 'corpus'), join(dir, id, 'corpus'), {
      recursive: true,
    });
    let yaml = readFileSync(
      join(repoRoot, 'projects', 'demo-bank', 'project.yaml'),
      'utf8',
    ).replace('id: demo-bank', `id: ${id}`);
    if (embedder) {
      yaml = yaml.replace(
        /embedder:\n {2}provider: voyage\n {2}model: voyage-4\n {2}dimensions: 1024\n/,
        `${embedder}\n`,
      );
      expect(yaml).toContain(embedder);
    }
    writeFileSync(join(dir, id, 'project.yaml'), yaml);
  }

  beforeAll(async () => {
    expect(existsSync(mainJs), `falta ${mainJs}: ejecuta pnpm build antes`).toBe(true);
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
    // Carpeta de trabajo del hijo: sin .env.
    dir = mkdtempSync(join(tmpdir(), 'qakb-mcp-int-'));
    copyDemo('demo', 'embedder: { provider: fake, dimensions: 64 }');
    copyDemo('demo-voyage');
    const fake64 = new FakeEmbedder({ dimensions: 64 });
    const voyage = new FakeEmbedder({ dimensions: 1024, modelId: 'voyage:voyage-4@1024' });
    for (const [id, embedder] of [
      ['demo', fake64],
      ['demo-voyage', voyage],
    ] as const) {
      const t = io();
      const code = await run(
        ['ingest', '--project', id],
        { DATABASE_URL: url, VOYAGE_API_KEY: 'solo-para-indexar-en-el-test' },
        t,
        { projectsDir: dir, embedderFactory: () => embedder },
      );
      expect(code, t.lines.join('\n')).toBe(0);
    }
  }, 300_000);

  afterAll(async () => {
    await container?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('initialize → tools/list → search_knowledge: stdout solo lleva JSON-RPC y el fin de stdin lo cierra limpio', async () => {
    const child = spawn(process.execPath, args(), {
      cwd: dir,
      env: childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const messages: RpcMessage[] = [];
    const waiters = new Map<number, (m: RpcMessage) => void>();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => (stderr += d));
    child.stdout.on('data', (d: string) => {
      stdout += d;
      const lines = stdout.split('\n');
      for (const line of lines.slice(messages.length, -1)) {
        const m = JSON.parse(line) as RpcMessage;
        messages.push(m);
        if (m.id !== undefined) waiters.get(m.id)?.(m);
      }
    });
    const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    const request = (id: number, method: string, params: object = {}) => {
      const reply = new Promise<RpcMessage>((resolve) => waiters.set(id, resolve));
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return reply;
    };

    const init = await request(1, 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'raw-test', version: '1.0.0' },
    });
    expect(init.result).toMatchObject({
      protocolVersion: '2025-11-25',
      serverInfo: { name: 'team-knowledge' },
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    const list = await request(2, 'tools/list');
    const tools = (list.result?.['tools'] ?? []) as { name: string; annotations: object }[];
    expect(tools.map((t) => t.name)).toEqual([
      'search_knowledge',
      'get_document',
      'project_summary',
    ]);
    const call = await request(3, 'tools/call', {
      name: 'search_knowledge',
      arguments: { query: '¿Qué pasa si pulso dos veces Transferir? Ver #231' },
    });
    const result = call.result as {
      isError?: boolean;
      content: { text: string }[];
      structuredContent: { results: { externalId: string; matchedBy: string[] }[]; nonce: string };
    };
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent.results[0]?.externalId).toBe('BUG-231');
    expect(result.content[0]?.text).toContain(
      `<<<DATOS_NO_CONFIABLES nonce=${result.structuredContent.nonce} n=1>>>`,
    );

    // Fin de stdin (la señal fiable también en Windows): el servidor cierra y sale con 0.
    child.stdin.end();
    expect(await exit).toBe(0);

    // stdout: SOLO mensajes JSON-RPC, uno por línea (ni logs ni avisos).
    const lines = stdout.split('\n').filter((l) => l !== '');
    expect(lines.length).toBe(3);
    for (const line of lines) {
      expect((JSON.parse(line) as RpcMessage).jsonrpc).toBe('2.0');
    }
    // stderr: log JSON de pino, con auditoría y cierre limpio.
    const logs = stderr
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logs.map((l) => l['msg'])).toEqual(
      expect.arrayContaining([
        'servidor MCP team-knowledge listo (stdio)',
        'mcp tool call',
        'servidor MCP cerrado: conexión y pool liberados',
      ]),
    );
    expect(logs[0]).toMatchObject({
      unavailable: { demo: [], 'demo-voyage': ['vector: falta VOYAGE_API_KEY'] },
    });
  }, 120_000);

  it('cliente oficial (StdioClientTransport) negocia 2026-07-28; sin clave, project_summary avisa del modo degradado', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: args(),
      env: childEnv(),
      cwd: dir,
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'stdio-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    await client.connect(transport);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
      const summary = await client.callTool({
        name: 'project_summary',
        arguments: { project: 'demo-voyage' },
      });
      expect(summary.structuredContent).toMatchObject({ project: 'demo-voyage', degraded: true });
      const full = await client.callTool({ name: 'project_summary', arguments: {} });
      expect(full.structuredContent).toMatchObject({ project: 'demo', degraded: false });

      const degraded = await client.callTool({
        name: 'search_knowledge',
        arguments: { query: 'límite diario de transferencias TC-45', project: 'demo-voyage' },
      });
      const sc = degraded.structuredContent as {
        results: { externalId: string; matchedBy: string[] }[];
        degraded: { via: string; reason: string }[];
      };
      expect(sc.results[0]?.externalId).toBe('TC-45');
      expect(sc.results.every((r) => !r.matchedBy.includes('vector'))).toBe(true);
      expect(sc.degraded).toEqual([{ via: 'vector', reason: 'falta VOYAGE_API_KEY' }]);

      const hidden = await client.callTool({
        name: 'search_knowledge',
        arguments: { query: 'límite', project: 'demo-bank' },
      });
      expect(hidden.isError).toBe(true);
    } finally {
      await client.close();
    }
  }, 120_000);
});
