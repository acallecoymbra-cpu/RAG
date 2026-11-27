import { join } from 'node:path';
import { parseArgs } from 'node:util';

import {
  AppError,
  BaseEnvSchema,
  type LlmClient,
  type ProjectConfig,
  ConfigError,
  externalProviders,
  ProfileSchema,
  loadEnv,
  loadProjectConfig,
} from '@qakb/core';
import { FileKeyValueCache, LlmContextualizer, chunkDocuments } from '@qakb/chunking';
import { FakeLlm } from '@qakb/core/testing';
import { ingestProject } from '@qakb/ingest';
import { createAnthropicLlmClient } from '@qakb/llm';

export interface CliIO {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Opciones de entorno de ejecución que no vienen de argv (inyectables en tests). */
export interface CliContext {
  /** Carpeta de proyectos. Por defecto, `projects` del directorio actual. */
  projectsDir?: string;
  /** Construye el LLM del proyecto (tests). Por defecto, Anthropic o FakeLlm según `llm.provider`. */
  llmFactory?: (
    llm: NonNullable<ProjectConfig['llm']>,
    env: Readonly<Record<string, string | undefined>>,
  ) => LlmClient;
}

/** LLM por defecto según la configuración: Anthropic (modelo masivo) o el fake determinista. */
function defaultLlm(
  llm: NonNullable<ProjectConfig['llm']>,
  env: Readonly<Record<string, string | undefined>>,
): LlmClient {
  return llm.provider === 'anthropic' ? createAnthropicLlmClient(llm, env, 'bulk') : new FakeLlm();
}

const defaultIO: CliIO = { out: (l) => console.log(l), err: (l) => console.error(l) };

const USAGE = [
  'Uso: qakb <comando> [opciones]',
  '',
  'Comandos disponibles:',
  '  doctor [--project <id>]   Valida el entorno y, si se indica, projects/<id>/project.yaml',
  '  ingest --project <id> --dry-run [--contextualize] [--projects-dir <ruta>]',
  '                            Lee, normaliza, enmascara y trocea el corpus sin escribir nada y',
  '                            muestra documentos y chunks por tipo, PII, marcados y errores.',
  '                            --contextualize genera el contexto con el LLM (tiene coste; usa la caché)',
].join('\n');

/** Ejecuta la CLI y devuelve el código de salida (sin llamar a process.exit, para poder testearla). */
export async function run(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: CliIO = defaultIO,
  context: CliContext = {},
): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'doctor':
      return Promise.resolve(doctor(rest, env, io, context));
    case 'ingest':
      return ingest(rest, env, io, context);
    case undefined:
    case '--help':
    case '-h':
      io.out(USAGE);
      return command === undefined ? 1 : 0;
    default:
      io.err(`Comando desconocido: ${command}\n\n${USAGE}`);
      return 1;
  }
}

function doctor(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: CliIO,
  context: CliContext,
): number {
  let projectId: string | undefined;
  try {
    ({
      values: { project: projectId },
    } = parseArgs({ args: [...args], options: { project: { type: 'string' } }, strict: true }));
  } catch (error) {
    io.err(`✗ ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 1;
  }

  try {
    const config = loadEnv(BaseEnvSchema, env);
    io.out(`✓ Entorno válido (perfil ${config.QAKB_PROFILE}, log ${config.LOG_LEVEL}).`);
    if (projectId === undefined) return 0;

    const project = loadProjectConfig({
      projectId,
      profile: config.QAKB_PROFILE,
      env,
      ...(context.projectsDir ? { projectsDir: context.projectsDir } : {}),
    });
    const external = externalProviders(project.config);
    io.out(
      `✓ Proyecto '${project.config.id}' válido en el perfil ${project.profile}: ` +
        `${project.config.sources.length} fuentes, embedder ${project.config.embedder.provider}` +
        ` (${project.config.embedder.dimensions} dimensiones), proveedores externos: ` +
        `${external.length > 0 ? external.join(', ') : 'ninguno'}.`,
    );
    return 0;
  } catch (error) {
    if (error instanceof AppError) {
      io.err(
        `✗ ${error instanceof ConfigError ? error.message : `${error.code}: ${error.message}`}`,
      );
      return 1;
    }
    throw error;
  }
}

async function ingest(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: CliIO,
  context: CliContext,
): Promise<number> {
  let values: {
    project?: string | undefined;
    'dry-run'?: boolean | undefined;
    'projects-dir'?: string | undefined;
    contextualize?: boolean | undefined;
  };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        project: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'projects-dir': { type: 'string' },
        contextualize: { type: 'boolean' },
      },
      strict: true,
    }));
  } catch (error) {
    io.err(`✗ ${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return 1;
  }
  if (values.project === undefined) {
    io.err(`✗ Falta --project <id>.\n\n${USAGE}`);
    return 1;
  }
  if (!values['dry-run']) {
    io.err('✗ La ingesta con escritura en el almacén llega en la etapa 5. Usa --dry-run.');
    return 1;
  }

  try {
    // El dry-run no necesita base de datos: solo el perfil.
    const profile = loadEnv(BaseEnvSchema.pick({ QAKB_PROFILE: true }), env).QAKB_PROFILE;
    const project = loadProjectConfig({
      projectId: values.project,
      profile: ProfileSchema.parse(profile),
      env,
      ...((values['projects-dir'] ?? context.projectsDir)
        ? { projectsDir: values['projects-dir'] ?? context.projectsDir }
        : {}),
    });
    const { summary, failures, documents } = await ingestProject(project);

    io.out(
      `Ingesta (dry-run) del proyecto '${project.config.id}', perfil ${project.profile}: no se escribe nada.`,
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
      `PII: ${summary.maskedDocuments} documentos enmascarados` +
        (findings ? ` (${findings})` : ''),
    );
    io.out(`Marcados como posible inyección de prompts: ${summary.flaggedDocuments}`);
    for (const doc of documents) {
      const rules = doc.metadata['injectionRules'];
      if (Array.isArray(rules)) io.out(`  - ${doc.id} (${rules.join(', ')})`);
    }
    io.out(`Errores: ${summary.failures}`);
    for (const f of failures) io.out(`  - ${f.sourceId}: ${f.location}: ${f.reason}`);

    // Chunking (y contextualización solo si se pide y hay tipos con contextualize: true).
    const { config } = project;
    const wantsContext = Object.values(config.chunking).some((c) => c.contextualize);
    let contextualizer: LlmContextualizer | undefined;
    if (values.contextualize && wantsContext && config.llm) {
      const llm = (context.llmFactory ?? defaultLlm)(config.llm, env);
      contextualizer = new LlmContextualizer({
        llm,
        model: config.llm.provider === 'anthropic' ? config.llm.bulkModel : 'fake-llm',
        cache: new FileKeyValueCache(join(config.contextualization.cacheDir, config.id, 'context')),
        projectId: config.id,
        maxCalls: config.contextualization.maxCallsPerRun,
        concurrency: config.contextualization.concurrency,
      });
    }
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
    if (values.contextualize && !wantsContext) {
      io.out('Contextualización: ningún tipo tiene contextualize: true en project.yaml.');
    } else if (contextualizer) {
      const s = contextualizer.stats;
      io.out(
        `Contextualización: ${s.calls} llamadas al LLM, ${s.cacheHits} desde caché, ` +
          `${s.skippedByBudget} sin contexto por el límite de llamadas, ${s.failures} fallos.`,
      );
    }
    return summary.failures > 0 ? 1 : 0;
  } catch (error) {
    if (error instanceof AppError) {
      io.err(
        `✗ ${error instanceof ConfigError ? error.message : `${error.code}: ${error.message}`}`,
      );
      return 1;
    }
    throw error;
  }
}
