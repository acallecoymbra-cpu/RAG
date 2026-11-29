import { join } from 'node:path';
import { parseArgs } from 'node:util';

import {
  FileKeyValueCache,
  LlmContextualizer,
  StructuralChunker,
  chunkDocuments,
} from '@qakb/chunking';
import {
  AppError,
  BaseEnvSchema,
  ConfigError,
  ProfileSchema,
  assertProjectSecrets,
  missingSecrets,
  externalProviders,
  loadEnv,
  loadProjectConfig,
  type Embedder,
  type LlmClient,
  type LoadedProject,
  type ProjectConfig,
  type VectorStore,
} from '@qakb/core';
import { FakeLlm } from '@qakb/core/testing';
import { createEmbedder, embedderModelId } from '@qakb/embeddings';
import { indexProject, ingestProject } from '@qakb/ingest';
import { createAnthropicLlmClient } from '@qakb/llm';
import { PgVectorStore, type DatabaseHealth } from '@qakb/store';

type Env = Readonly<Record<string, string | undefined>>;

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Almacén abierto por la CLI: el VectorStore, su estado (doctor) y cómo cerrarlo. */
export interface StoreHandle {
  readonly store: VectorStore;
  health(): Promise<DatabaseHealth>;
  close(): Promise<void>;
}

/** Dependencias inyectables (tests). Por defecto, los adaptadores reales. */
export interface CliContext {
  /** Carpeta de proyectos. Por defecto, `projects` del directorio actual. */
  projectsDir?: string;
  /** Construye el LLM del proyecto. Por defecto, Anthropic o FakeLlm según `llm.provider`. */
  llmFactory?: (llm: NonNullable<ProjectConfig['llm']>, env: Env) => LlmClient;
  /** Construye el embedder. Por defecto, `createEmbedder` (Voyage, OpenAI, local o fake). */
  embedderFactory?: (embedder: ProjectConfig['embedder'], env: Env) => Embedder;
  /** Abre el almacén. Por defecto, `PgVectorStore` con la URL de `store.databaseUrlEnv`. */
  openStore?: (databaseUrl: string) => StoreHandle;
  /** Reloj (tests). */
  now?: () => Date;
}

const defaultIO: CliIO = { out: (l) => console.log(l), err: (l) => console.error(l) };

function defaultLlm(llm: NonNullable<ProjectConfig['llm']>, env: Env): LlmClient {
  return llm.provider === 'anthropic' ? createAnthropicLlmClient(llm, env, 'bulk') : new FakeLlm();
}

function defaultOpenStore(databaseUrl: string): StoreHandle {
  const store = PgVectorStore.fromUrl(databaseUrl);
  return { store, health: () => store.health(), close: () => store.close() };
}

const USAGE = [
  'Uso: qakb <comando> [opciones]',
  '',
  'Comandos disponibles:',
  '  doctor [--project <id>]   Valida el entorno; con --project, también project.yaml y la base de',
  '                            datos: conexión, extensiones, modelo del índice, conteos y última ejecución',
  '  ingest --project <id> [--reindex] [--since <fecha>] [--contextualize] [--allow-mass-delete]',
  '                            Indexa de forma incremental (solo lo que cambió) en pgvector. Aborta si',
  '                            iba a borrar más de store.maxDeleteRatio de una fuente (salvo --allow-mass-delete)',
  '  ingest --project <id> --dry-run [--contextualize]',
  '                            Lee, normaliza, enmascara y trocea sin escribir nada',
  '',
  'Opciones comunes: --projects-dir <ruta> (por defecto, ./projects)',
].join('\n');

/** Ejecuta la CLI y devuelve el código de salida (sin llamar a process.exit, para poder testearla). */
export async function run(
  argv: readonly string[],
  env: Env,
  io: CliIO = defaultIO,
  context: CliContext = {},
): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case 'doctor':
        return await doctor(rest, env, io, context);
      case 'ingest':
        return await ingest(rest, env, io, context);
      case undefined:
      case '--help':
      case '-h':
        io.out(USAGE);
        return command === undefined ? 1 : 0;
      default:
        io.err(`Comando desconocido: ${command}\n\n${USAGE}`);
        return 1;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`✗ ${error.message}\n\n${USAGE}`);
      return 1;
    }
    if (error instanceof AppError) {
      io.err(
        `✗ ${error instanceof ConfigError ? error.message : `${error.code}: ${error.message}`}`,
      );
      return 1;
    }
    throw error;
  }
}

class UsageError extends Error {}

function parse<T extends Record<string, { type: 'string' | 'boolean' }>>(
  args: readonly string[],
  options: T,
) {
  try {
    return parseArgs({ args: [...args], options, strict: true }).values;
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

function loadProject(
  id: string,
  profile: unknown,
  env: Env,
  dir: string | undefined,
): LoadedProject {
  return loadProjectConfig({
    projectId: id,
    profile: ProfileSchema.parse(profile),
    env,
    ...(dir ? { projectsDir: dir } : {}),
  });
}

function databaseUrl(config: ProjectConfig, env: Env): string {
  const url = env[config.store.databaseUrlEnv];
  if (!url) {
    const issue = `${config.store.databaseUrlEnv}: es obligatoria para usar el almacén`;
    throw new ConfigError(`Configuración de entorno inválida:\n  - ${issue}`, [issue]);
  }
  return url;
}

function ago(from: Date, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `hace ${hours} h` : `hace ${Math.round(hours / 24)} días`;
}

async function doctor(
  args: readonly string[],
  env: Env,
  io: CliIO,
  context: CliContext,
): Promise<number> {
  const values = parse(args, { project: { type: 'string' }, 'projects-dir': { type: 'string' } });
  const config = loadEnv(BaseEnvSchema, env);
  io.out(`✓ Entorno válido (perfil ${config.QAKB_PROFILE}, log ${config.LOG_LEVEL}).`);
  if (values.project === undefined) return 0;

  const project = loadProject(
    values.project,
    config.QAKB_PROFILE,
    env,
    values['projects-dir'] ?? context.projectsDir,
  );
  const external = externalProviders(project.config);
  io.out(
    `✓ Proyecto '${project.config.id}' válido en el perfil ${project.profile}: ` +
      `${project.config.sources.length} fuentes, embedder ${project.config.embedder.provider}` +
      ` (${project.config.embedder.dimensions} dimensiones), proveedores externos: ` +
      `${external.length > 0 ? external.join(', ') : 'ninguno'}.`,
  );

  let ok = true;
  const missing = missingSecrets(project.config, env);
  if (missing.length > 0) {
    ok = false;
    for (const m of missing)
      io.err(`✗ Falta ${m.env}: es obligatoria porque ${m.reason} (${m.field}).`);
  } else if (project.config.embedder.provider !== 'fake') {
    io.out('✓ Claves de los proveedores configurados presentes.');
  }
  const handle = (context.openStore ?? defaultOpenStore)(databaseUrl(project.config, env));
  try {
    let health: DatabaseHealth;
    try {
      health = await handle.health();
    } catch (error) {
      io.err(
        `✗ Base de datos: no se puede conectar (${error instanceof Error ? error.name : 'error'}).`,
      );
      return 1;
    }
    const { vector, unaccent } = health.extensions;
    if (!vector || !unaccent || health.missingTables.length > 0) {
      ok = false;
      io.err(
        `✗ Base de datos: ${!vector ? 'falta la extensión vector; ' : ''}${!unaccent ? 'falta la extensión unaccent; ' : ''}` +
          `${health.missingTables.length > 0 ? `faltan tablas (${health.missingTables.join(', ')}): ejecuta pnpm db:migrate` : ''}`.trim(),
      );
    } else {
      io.out(
        `✓ Base de datos: conectada; vector ${vector}, unaccent ${unaccent}; esquema del índice presente.`,
      );
    }
    if (!vector || !unaccent || health.missingTables.length > 0) return 1;

    const store = handle.store;
    const id = project.config.id;
    const configured = embedderModelId(project.config.embedder);
    const meta = await store.getIndexMeta(id);
    if (!meta) {
      io.out(`⚠ Índice: el proyecto aún no se ha indexado (modelo configurado ${configured}).`);
    } else if (
      meta.embeddingModel !== configured ||
      meta.dimensions !== project.config.embedder.dimensions
    ) {
      ok = false;
      io.err(
        `✗ Índice: creado con ${meta.embeddingModel} (${meta.dimensions} dimensiones) y la configuración usa ${configured}. ` +
          'Ejecuta qakb ingest con --reindex.',
      );
    } else {
      io.out(
        `✓ Índice: ${meta.embeddingModel} (${meta.dimensions} dimensiones), coincide con la configuración.`,
      );
    }

    const stats = await store.stats(id);
    io.out(`  Documentos ${stats.documents} · chunks ${stats.chunks}`);
    for (const [type, s] of Object.entries(stats.byType ?? {}).sort()) {
      io.out(
        `  ${type.padEnd(14)} ${String(s.documents).padStart(3)} documentos · ${String(s.chunks).padStart(4)} chunks`,
      );
    }
    if (stats.embeddingModels.length > 1) {
      ok = false;
      io.err(
        `✗ Hay vectores de varios modelos: ${stats.embeddingModels.join(', ')}. Ejecuta --reindex.`,
      );
    }

    const last = await store.lastRun(id);
    if (!last) {
      io.out('⚠ Última indexación: ninguna.');
    } else {
      const c = last.counters;
      const line =
        `Última indexación: ${last.status} ${ago(last.finishedAt ?? last.startedAt, (context.now ?? (() => new Date()))())} ` +
        `(añadidos ${c.added}, actualizados ${c.updated}, borrados ${c.deleted}, sin cambios ${c.unchanged}, fallidos ${c.failed}).`;
      if (last.status === 'succeeded') io.out(`✓ ${line}`);
      else {
        ok = false;
        io.err(`✗ ${line} Vuelve a ejecutar qakb ingest: completará lo pendiente.`);
      }
    }
    return ok ? 0 : 1;
  } finally {
    await handle.close();
  }
}

async function ingest(
  args: readonly string[],
  env: Env,
  io: CliIO,
  context: CliContext,
): Promise<number> {
  const values = parse(args, {
    project: { type: 'string' },
    'dry-run': { type: 'boolean' },
    'projects-dir': { type: 'string' },
    contextualize: { type: 'boolean' },
    reindex: { type: 'boolean' },
    since: { type: 'string' },
    'allow-mass-delete': { type: 'boolean' },
  });
  if (values.project === undefined) throw new UsageError('Falta --project <id>.');
  if (values['dry-run'] && (values.reindex || values.since !== undefined)) {
    throw new UsageError('--reindex y --since no tienen sentido con --dry-run.');
  }
  let since: Date | undefined;
  if (values.since !== undefined) {
    since = new Date(values.since);
    if (Number.isNaN(since.getTime()))
      throw new UsageError(`Fecha inválida en --since: '${values.since}' (usa AAAA-MM-DD).`);
  }

  const profile = loadEnv(BaseEnvSchema.pick({ QAKB_PROFILE: true }), env).QAKB_PROFILE;
  const project = loadProject(
    values.project,
    profile,
    env,
    values['projects-dir'] ?? context.projectsDir,
  );
  const { config } = project;

  const wantsContext = Object.values(config.chunking).some((c) => c.contextualize);
  // Las claves se exigen solo si el comando va a usar los proveedores (no en un dry-run simple).
  if (!values['dry-run']) assertProjectSecrets(config, env);
  else if (values.contextualize && wantsContext && config.llm?.provider === 'anthropic') {
    assertProjectSecrets({ ...config, embedder: { provider: 'fake', dimensions: 1 } }, env);
  }
  let contextualizer: LlmContextualizer | undefined;
  if (values.contextualize && wantsContext && config.llm) {
    contextualizer = new LlmContextualizer({
      llm: (context.llmFactory ?? defaultLlm)(config.llm, env),
      model: config.llm.provider === 'anthropic' ? config.llm.bulkModel : 'fake-llm',
      cache: new FileKeyValueCache(join(config.contextualization.cacheDir, config.id, 'context')),
      projectId: config.id,
      maxCalls: config.contextualization.maxCallsPerRun,
      concurrency: config.contextualization.concurrency,
    });
  }
  const contextLine = () => {
    if (values.contextualize && !wantsContext) {
      io.out('Contextualización: ningún tipo tiene contextualize: true en project.yaml.');
    } else if (contextualizer) {
      const s = contextualizer.stats;
      io.out(
        `Contextualización: ${s.calls} llamadas al LLM, ${s.cacheHits} desde caché, ` +
          `${s.skippedByBudget} sin contexto por el límite de llamadas, ${s.failures} fallos.`,
      );
    }
  };

  if (!values['dry-run']) {
    const embedder = (context.embedderFactory ?? createEmbedder)(config.embedder, env);
    const handle = (context.openStore ?? defaultOpenStore)(databaseUrl(config, env));
    try {
      const report = await indexProject(project, {
        store: handle.store,
        embedder,
        chunker: new StructuralChunker(config.chunking),
        ...(contextualizer ? { contextualizer } : {}),
        reindex: values.reindex ?? false,
        allowMassDelete: values['allow-mass-delete'] ?? false,
        ...(since ? { since } : {}),
      });
      const c = report.counters;
      io.out(
        `Indexación del proyecto '${config.id}' (perfil ${project.profile}, ${embedder.modelId}` +
          `${values.reindex ? ', reindexación completa' : ''}${since ? `, desde ${values.since}` : ''}):`,
      );
      io.out(
        `  añadidos ${c.added} · actualizados ${c.updated} · borrados ${c.deleted} · sin cambios ${c.unchanged} · fallidos ${c.failed}`,
      );
      io.out(`  ejecución ${report.runId}`);
      if (report.deletionsSkipped) io.out(`  sin borrados: ${report.deletionsSkipped}`);
      contextLine();
      io.out(`Errores: ${report.errors.length}`);
      for (const e of report.errors) io.out(`  - ${e.location}: ${e.reason}`);
      return c.failed > 0 ? 1 : 0;
    } finally {
      await handle.close();
    }
  }

  // Dry-run: no necesita base de datos ni claves del embedder.
  const { summary, failures, documents } = await ingestProject(project);
  io.out(
    `Ingesta (dry-run) del proyecto '${config.id}', perfil ${project.profile}: no se escribe nada.`,
  );
  io.out(`Documentos: ${summary.documents}`);
  for (const [type, n] of Object.entries(summary.byType).sort())
    io.out(`  ${type.padEnd(14)} ${n}`);
  io.out(
    `Por fuente: ${Object.entries(summary.bySource)
      .map(([id, n]) => `${id} ${n}`)
      .join(', ')}`,
  );
  const findings = Object.entries(summary.findings)
    .sort()
    .map(([kind, n]) => `${kind} ${n}`)
    .join(', ');
  io.out(
    `PII: ${summary.maskedDocuments} documentos enmascarados` + (findings ? ` (${findings})` : ''),
  );
  io.out(`Marcados como posible inyección de prompts: ${summary.flaggedDocuments}`);
  for (const doc of documents) {
    const rules = doc.metadata['injectionRules'];
    if (Array.isArray(rules)) io.out(`  - ${doc.id} (${rules.join(', ')})`);
  }
  io.out(`Errores: ${summary.failures}`);
  for (const f of failures) io.out(`  - ${f.sourceId}: ${f.location}: ${f.reason}`);

  const chunked = await chunkDocuments(documents, config.chunking, {
    ...(contextualizer ? { contextualizer } : {}),
  });
  io.out(`Chunks: ${chunked.summary.chunks} (con contexto: ${chunked.summary.withContext})`);
  for (const [type, st] of Object.entries(chunked.summary.byType)) {
    io.out(
      `  ${type.padEnd(14)} ${String(st.chunks).padStart(3)} chunks de ${String(st.documents).padStart(2)} docs · ` +
        `tokens mín/media/máx ${st.minTokens}/${st.avgTokens}/${st.maxTokens}` +
        (st.overLimit > 0 ? ` · ${st.overLimit} por encima del límite` : ''),
    );
  }
  contextLine();
  return summary.failures > 0 ? 1 : 0;
}
