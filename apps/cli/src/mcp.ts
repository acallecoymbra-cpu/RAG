import { join } from 'node:path';

import type { Transport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { FileKeyValueCache } from '@qakb/chunking';
import {
  ConfigError,
  McpEnvSchema,
  ProfileSchema,
  createIdExtractor,
  createLogger,
  loadEnv,
  loadProjectConfig,
  missingSecrets,
  type ProjectConfig,
} from '@qakb/core';
import { createEmbedder, createReranker } from '@qakb/embeddings';
import { queryMaskerFor } from '@qakb/ingest';
import {
  KnowledgeService,
  createKnowledgeServer,
  type ProjectRuntime,
  type Via,
} from '@qakb/mcp-knowledge';
import { LlmQueryExpander } from '@qakb/retrieval';

import type { CliContext, StoreHandle } from './run.js';

type Env = Readonly<Record<string, string | undefined>>;

/** Versión que anuncia el servidor (`serverInfo.version`). */
export const MCP_SERVER_VERSION = '0.7.0';

export interface McpServeOptions {
  readonly projectsDir?: string;
  readonly poolSize: number;
  readonly maxConcurrent: number;
  readonly toolTimeoutMs: number;
}

/** Destino del log (compatible con pino). */
export interface LogDestination {
  write(line: string): unknown;
}

/** Señales del proceso (inyectables en tests). */
export interface SignalSource {
  once(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

/** Dependencias específicas de `qakb mcp` (tests). Por defecto, stdio y el proceso real. */
export interface McpContext {
  /** Transporte del servidor. Por defecto, stdio del proceso. */
  readonly mcpTransport?: Transport;
  /** Destino del log de auditoría. Por defecto, stderr (stdout es solo del protocolo). */
  readonly mcpLogDestination?: LogDestination;
  readonly signals?: SignalSource;
}

/** Qué paso deja inutilizable cada secreto ausente. */
const VIA_BY_FIELD: Readonly<Record<string, Via>> = {
  'embedder.apiKeyEnv': 'vector',
  'retrieval.rerank.apiKeyEnv': 'rerank',
  'llm.apiKeyEnv': 'expansion',
};

/** Construye el runtime de un proyecto permitido. Sin una clave, ese paso queda no disponible. */
function projectRuntime(
  config: ProjectConfig,
  env: Env,
  store: StoreHandle['store'],
  context: CliContext,
): ProjectRuntime {
  const unavailable: { via: Via; reason: string }[] = [];
  for (const secret of missingSecrets(config, env)) {
    const via = VIA_BY_FIELD[secret.field];
    if (via && !unavailable.some((u) => u.via === via)) {
      unavailable.push({ via, reason: `falta ${secret.env}` });
    }
  }
  const off = (via: Via) => unavailable.some((u) => u.via === via);
  const embedder = off('vector')
    ? undefined
    : (context.embedderFactory ?? createEmbedder)(config.embedder, env);
  const reranker = off('rerank')
    ? undefined
    : (context.rerankerFactory ?? createReranker)(config.retrieval.rerank, env);
  const expansion = config.retrieval.queryExpansion;
  const llm = config.llm;
  const expander =
    expansion.enabled && llm && !off('expansion') && context.llmFactory
      ? new LlmQueryExpander({
          llm: context.llmFactory(llm, env),
          cache: new FileKeyValueCache(join(config.contextualization.cacheDir, config.id, 'query')),
          ...(llm.provider === 'anthropic' ? { model: llm.bulkModel } : {}),
          maxTerms: expansion.maxTerms,
        })
      : undefined;
  return {
    config,
    store,
    ...(embedder ? { embedder } : {}),
    ...(reranker ? { reranker } : {}),
    ...(expander ? { expander } : {}),
    masker: queryMaskerFor(config),
    ids: createIdExtractor(config.ids.patterns),
    unavailable: unavailable.filter((u) => u.via !== 'expansion' || expansion.enabled),
  };
}

/**
 * `qakb mcp`: raíz de composición del servidor MCP `team-knowledge` (etapa 7).
 *
 * 1. Valida el entorno (`QAKB_MCP_PROJECTS`, `QAKB_DEFAULT_PROJECT`) y carga SOLO los proyectos
 *    permitidos. Todos deben usar la misma base de datos: un único pool para el servidor.
 * 2. Construye los adaptadores de cada proyecto. Sin una clave, arranca degradado (léxica + ID).
 * 3. Sirve por stdio hasta que el cliente cierra (fin de stdin), o hasta SIGINT/SIGTERM; entonces
 *    cierra la conexión y el pool. Nada se escribe en stdout salvo el protocolo; el log va a stderr.
 */
export async function serveMcp(
  env: Env,
  options: McpServeOptions,
  context: CliContext & McpContext,
  openStore: (databaseUrl: string, poolSize: number) => StoreHandle,
): Promise<number> {
  const mcpEnv = loadEnv(McpEnvSchema, env);
  const profile = ProfileSchema.parse(mcpEnv.QAKB_PROFILE);
  const projectsDir = options.projectsDir ?? context.projectsDir;
  const configs = mcpEnv.QAKB_MCP_PROJECTS.map(
    (projectId) =>
      loadProjectConfig({
        projectId,
        profile,
        env,
        ...(projectsDir ? { projectsDir } : {}),
      }).config,
  );
  const urls = new Set(
    configs.map((c) => {
      const url = env[c.store.databaseUrlEnv];
      if (!url) {
        const issue = `${c.store.databaseUrlEnv}: es obligatoria para el proyecto '${c.id}'`;
        throw new ConfigError(`Configuración de entorno inválida:\n  - ${issue}`, [issue]);
      }
      return url;
    }),
  );
  if (urls.size > 1) {
    const issue =
      'store.databaseUrlEnv: todos los proyectos de QAKB_MCP_PROJECTS deben usar la misma base de datos (un pool por servidor)';
    throw new ConfigError(`Configuración inválida:\n  - ${issue}`, [issue]);
  }
  const [databaseUrl] = [...urls];
  const logger = createLogger({
    level: mcpEnv.LOG_LEVEL,
    name: 'mcp',
    destination: context.mcpLogDestination ?? process.stderr,
  });

  const handle = openStore(databaseUrl ?? '', options.poolSize);
  const runtimes = new Map(
    configs.map((c) => [c.id, projectRuntime(c, env, handle.store, context)] as const),
  );
  const service = new KnowledgeService({
    projects: runtimes,
    defaultProject: mcpEnv.QAKB_DEFAULT_PROJECT,
    audit: logger,
    maxConcurrent: options.maxConcurrent,
    toolTimeoutMs: options.toolTimeoutMs,
  });

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  const server = serveStdio(
    () => {
      const instance = createKnowledgeServer(service, { version: MCP_SERVER_VERSION });
      instance.server.onclose = () => resolveClosed();
      return instance;
    },
    {
      ...(context.mcpTransport ? { transport: context.mcpTransport } : {}),
      onerror: (error) => logger.warn({ error: error.message }, 'error del transporte MCP'),
    },
  );
  const signals = context.signals ?? process;
  let reason = 'fin de stdin';
  const onSignal = (name: 'SIGINT' | 'SIGTERM') => () => {
    reason = name;
    resolveClosed();
  };
  const onSigint = onSignal('SIGINT');
  const onSigterm = onSignal('SIGTERM');
  signals.once('SIGINT', onSigint);
  signals.once('SIGTERM', onSigterm);
  // Respaldo: el transporte stdio del SDK cierra al llegar el fin de stdin, pero si el cliente
  // muere antes de completar el arranque no hay instancia fijada que avise.
  const onStdinEnd = () => resolveClosed();
  const stdin = context.mcpTransport ? undefined : process.stdin;
  stdin?.once('end', onStdinEnd);

  logger.info(
    {
      projects: [...runtimes.keys()],
      defaultProject: mcpEnv.QAKB_DEFAULT_PROJECT,
      poolSize: options.poolSize,
      maxConcurrent: options.maxConcurrent,
      toolTimeoutMs: options.toolTimeoutMs,
      unavailable: Object.fromEntries(
        [...runtimes].map(([id, rt]) => [id, rt.unavailable.map((u) => `${u.via}: ${u.reason}`)]),
      ),
    },
    'servidor MCP team-knowledge listo (stdio)',
  );

  await closed;
  signals.off('SIGINT', onSigint);
  signals.off('SIGTERM', onSigterm);
  stdin?.off('end', onStdinEnd);
  await server.close();
  await handle.close();
  logger.info({ reason }, 'servidor MCP cerrado: conexión y pool liberados');
  return 0;
}
